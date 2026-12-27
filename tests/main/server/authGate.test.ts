import { createServer } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { WebSocket } from 'ws'
import { startRosterServer, type RunningRosterServer } from '@main/server/start'
import { startFakeIssuer, type FakeIssuer } from './fakeIssuer'

/**
 * Sign-in at the HTTP edge, end to end: the real server, the real routes, and
 * a fake tenant. Nothing that holds data is reachable without a session.
 */

const CLIENT_ID = 'roster-web'
const CLIENT_SECRET = 'shh-secret'
const ALLOWED = 'noel@example.com'
const TEAM = 'team@example.com'

let tenant: FakeIssuer
let home: string
let renderer: string
let port: number
let origin: string
let running: RunningRosterServer | null = null

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port: chosen } = probe.address() as { port: number }
      probe.close(() => resolve(chosen))
    })
  })
}

beforeAll(async () => {
  tenant = await startFakeIssuer(CLIENT_ID)
})

afterAll(async () => {
  await tenant.close()
})

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'roster-gate-home-'))
  renderer = await mkdtemp(join(tmpdir(), 'roster-gate-ui-'))
  await writeFile(join(renderer, 'index.html'), '<!doctype html><title>Roster</title>')
  process.env['ROSTER_HOME'] = home
  port = await freePort()
  origin = `http://localhost:${port}`
  Object.assign(tenant.next, { email: ALLOWED, email_verified: true, nonce: '', withhold: false })
  tenant.lastExchange = null

  running = await startRosterServer({
    host: '127.0.0.1',
    port,
    publicOrigin: origin,
    rendererDir: renderer,
    version: '0.0.0-gate',
    issuer: tenant.issuer,
    clientSecret: CLIENT_SECRET,
    auth: { domain: 'tenant.example', clientId: CLIENT_ID, clientSecretFile: '/unused', allowedEmails: [ALLOWED, TEAM] },
  })
})

afterEach(async () => {
  await running?.close()
  running = null
  delete process.env['ROSTER_HOME']
  await rm(home, { recursive: true, force: true })
  await rm(renderer, { recursive: true, force: true })
})

const base = (): string => `http://127.0.0.1:${port}`

interface SignedIn {
  cookie: string
  csrf: string
}

/** Drives sign-in as the browser does. Returns the session, or the refusal the callback gave. */
async function signIn(email = ALLOWED): Promise<SignedIn | { status: number; body: string }> {
  tenant.next.email = email
  const login = await fetch(`${base()}/auth/login`, { redirect: 'manual', headers: { origin } })
  const authorize = new URL(login.headers.get('location') ?? '')
  tenant.next.nonce = authorize.searchParams.get('nonce') ?? ''
  const state = authorize.searchParams.get('state') ?? ''

  const callback = await fetch(`${base()}/auth/callback?code=ok&state=${encodeURIComponent(state)}`, {
    redirect: 'manual',
    headers: { origin },
  })
  if (callback.status !== 302) return { status: callback.status, body: await callback.text() }
  const cookie = (callback.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const session = (await (await fetch(`${base()}/api/session`, { headers: { cookie } })).json()) as { csrf: string }
  return { cookie, csrf: session.csrf }
}

function isSignedIn(who: SignedIn | { status: number; body: string }): who is SignedIn {
  return 'csrf' in who
}

function rpc(channel: string, headers: Record<string, string> = {}, args: unknown[] = []): Promise<Response> {
  return fetch(`${base()}/rpc/${encodeURIComponent(channel)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, ...headers },
    body: JSON.stringify({ args }),
  })
}

describe('without a session', () => {
  test('the API refuses a request; the page itself still loads so the app can ask who is signed in', async () => {
    expect((await rpc('agents:list')).status).toBe(401)
    expect(await (await fetch(`${base()}/api/session`)).json()).toMatchObject({ auth: true, authenticated: false })
    expect((await fetch(`${base()}/`)).status).toBe(200)
  }, 30_000)

  test('the live event socket is refused', async () => {
    await expect(
      new Promise((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers: { origin } })
        socket.once('open', () => resolve('opened'))
        socket.once('error', reject)
      }),
    ).rejects.toThrow()
  }, 30_000)

  test('starting sign-in sends the person to the tenant, not to a page of ours', async () => {
    const login = await fetch(`${base()}/auth/login`, { redirect: 'manual', headers: { origin } })

    expect(login.status).toBe(302)
    expect(login.headers.get('location')?.startsWith(`${tenant.issuer}authorize?`)).toBe(true)
  }, 30_000)
})

describe('signing in', () => {
  test('a listed email gets an HttpOnly session cookie, and no token reaches the browser', async () => {
    tenant.next.email = ALLOWED
    const login = await fetch(`${base()}/auth/login`, { redirect: 'manual', headers: { origin } })
    const authorize = new URL(login.headers.get('location') ?? '')
    tenant.next.nonce = authorize.searchParams.get('nonce') ?? ''
    const callback = await fetch(
      `${base()}/auth/callback?code=ok&state=${encodeURIComponent(authorize.searchParams.get('state') ?? '')}`,
      { redirect: 'manual', headers: { origin } },
    )

    const setCookie = callback.headers.get('set-cookie') ?? ''
    expect(callback.status).toBe(302)
    expect(setCookie).toMatch(/^roster_session=/)
    expect(setCookie).toMatch(/HttpOnly/)
    expect(setCookie).toMatch(/SameSite=Lax/)
    expect(setCookie).not.toMatch(/Secure/)
    expect(setCookie).not.toContain('access-secret')
    expect(await callback.text()).not.toContain('access-secret')
  }, 30_000)

  test('the signed-in browser can use the API with its CSRF value', async () => {
    const who = await signIn()
    if (!isSignedIn(who)) throw new Error('sign-in should have succeeded')

    const session = (await (await fetch(`${base()}/api/session`, { headers: { cookie: who.cookie } })).json()) as {
      authenticated: boolean
      email: string
    }
    const reply = await rpc('agents:list', { cookie: who.cookie, 'x-roster-csrf': who.csrf })

    expect(session).toMatchObject({ authenticated: true, email: ALLOWED })
    expect(reply.status).toBe(200)
  }, 30_000)

  test('an email not on the allow-list is refused at the callback, and no session is made', async () => {
    const result = await signIn('stranger@example.com')

    expect(result).toMatchObject({ status: 403 })
    expect((result as { body: string }).body).toContain('not allowed to use Roster')
  }, 30_000)

  test('a POST without the CSRF value is refused, even with a valid session', async () => {
    const who = await signIn()
    if (!isSignedIn(who)) throw new Error('sign-in should have succeeded')

    expect((await rpc('agents:list', { cookie: who.cookie })).status).toBe(403)
    expect((await rpc('agents:list', { cookie: who.cookie, 'x-roster-csrf': 'wrong' })).status).toBe(403)
  }, 30_000)

  test('the event socket opens for a signed-in browser', async () => {
    const who = await signIn()
    if (!isSignedIn(who)) throw new Error('sign-in should have succeeded')

    const opened = await new Promise<string>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers: { origin, cookie: who.cookie } })
      socket.once('open', () => {
        socket.close()
        resolve('opened')
      })
      socket.once('error', reject)
    })
    expect(opened).toBe('opened')
  }, 30_000)
})

describe('terminals while sign-in is on', () => {
  test('a signed-in person cannot open a terminal, and the page is told so', async () => {
    const who = await signIn()
    if (!isSignedIn(who)) throw new Error('sign-in should have succeeded')

    const opened = await rpc('pty:open', { cookie: who.cookie, 'x-roster-csrf': who.csrf }, ['s1', '/tmp', { cols: 80, rows: 24 }])
    const session = (await (await fetch(`${base()}/api/session`, { headers: { cookie: who.cookie } })).json()) as { terminals: boolean }

    expect(opened.status).toBe(403)
    expect(session.terminals).toBe(false)
  }, 30_000)
})

describe('signing out', () => {
  test('ends the session at once: the old cookie no longer opens the API', async () => {
    const who = await signIn()
    if (!isSignedIn(who)) throw new Error('sign-in should have succeeded')

    const out = await fetch(`${base()}/auth/logout`, { redirect: 'manual', headers: { cookie: who.cookie } })
    expect(out.headers.get('set-cookie')).toMatch(/Max-Age=0/)

    expect((await rpc('agents:list', { cookie: who.cookie, 'x-roster-csrf': who.csrf })).status).toBe(401)
  }, 30_000)
})

describe('sessions in a shared store', () => {
  test('a session is recorded against the person who created it, and the default list shows only that person’s', async () => {
    const noel = await signIn()
    const team = await signIn(TEAM)
    if (!isSignedIn(noel) || !isSignedIn(team)) throw new Error('both sign-ins should have succeeded')

    const created = await rpc('sessions:create', { cookie: noel.cookie, 'x-roster-csrf': noel.csrf }, ['tech-lead', 'Mine'])
    const { result } = (await created.json()) as { result: { id: string; owner: string } }
    const sessionId = result.id
    expect(result.owner).toBe(ALLOWED)

    const noelGrid = (await (await rpc('sessions:listAll', { cookie: noel.cookie, 'x-roster-csrf': noel.csrf })).json()) as {
      result: Record<string, Array<{ id: string }>>
    }
    const teamGrid = (await (await rpc('sessions:listAll', { cookie: team.cookie, 'x-roster-csrf': team.csrf })).json()) as {
      result: Record<string, Array<{ id: string }>>
    }

    expect(noelGrid.result['tech-lead']?.map((s) => s.id)).toContain(sessionId)
    expect(teamGrid.result['tech-lead']?.map((s) => s.id) ?? []).not.toContain(sessionId)
  }, 30_000)
})
