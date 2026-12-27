import { createServer } from 'node:net'
import { request } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { WebSocket } from 'ws'
import { PendingConfirmations } from '@main/core/confirm'
import type { MethodSpec } from '@main/core/methods'
import { EventHub } from '@main/server/events'
import { createRosterServer } from '@main/server/http'
import type { ShellPort } from '@main/core/ports'

/** A free loopback port, so the allowed host names can be fixed before listening. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
  })
}

const shell: ShellPort = {
  openExternal: vi.fn(async () => undefined),
  showItemInFolder: vi.fn(),
  trash: vi.fn(async () => undefined),
  openPath: vi.fn(async () => ''),
}

let dir: string
let port: number
let origin: string
let events: EventHub
let deleted: string[]
let writes: string[]
let close: (() => Promise<void>) | null = null

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roster-http-'))
  await writeFile(join(dir, 'index.html'), '<!doctype html><title>Roster</title>')
  await writeFile(join(dir, 'app.js'), 'console.log(1)')
  port = await freePort()
  origin = `http://127.0.0.1:${port}`
  events = new EventHub()
  deleted = []
  writes = []
})

afterEach(async () => {
  await close?.()
  close = null
  await rm(dir, { recursive: true, force: true })
})

/** A method table the tests can drive without a database. */
function methods(): Record<string, MethodSpec> {
  return {
    'projects:list': {
      kind: 'invoke',
      run: () => [{ name: 'Alpha' }],
    },
    'projects:delete': {
      kind: 'invoke',
      run: async (ctx, id: string) => {
        const ok = await ctx.confirm.confirm({ message: `Delete "${id}"?`, detail: 'Gone.', confirmLabel: 'Delete' })
        if (!ok) return false
        deleted.push(id)
        return true
      },
    },
    'pty:write': {
      kind: 'send',
      run: (_ctx, sessionId: string, data: string) => {
        writes.push(`${sessionId}:${data}`)
      },
    },
    'boom:now': {
      kind: 'invoke',
      run: () => {
        throw new Error('it broke')
      },
    },
  }
}

async function start(overrides: { terminals?: boolean } = {}): Promise<void> {
  const app = createRosterServer({
    methods: methods(),
    events,
    confirmations: new PendingConfirmations(),
    shell,
    rendererDir: dir,
    version: '9.9.9',
    allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`],
    allowedOrigins: [origin, `http://localhost:${port}`],
    oauthRoute: () => false,
    ...overrides,
  })
  await new Promise<void>((resolve) => app.server.listen(port, '127.0.0.1', () => resolve()))
  close = app.close
}

function rpc(channel: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${origin}/rpc/${encodeURIComponent(channel)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, ...headers },
    body: JSON.stringify(body),
  })
}

describe('RPC over HTTP', () => {
  test('runs an invoke method and answers its result', async () => {
    await start()

    const response = await rpc('projects:list', { args: [] })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ result: [{ name: 'Alpha' }] })
  })

  test('refuses a channel the table does not have', async () => {
    await start()

    const response = await rpc('nope:nothing', { args: [] })

    expect(response.status).toBe(404)
  })

  test('reports a method failure as an error, not a crash', async () => {
    await start()

    const response = await rpc('boom:now', { args: [] })

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'it broke' })
  })

  test('needs a JSON body with an args array', async () => {
    await start()

    const wrongType = await fetch(`${origin}/rpc/projects:list`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', origin },
      body: '{}',
    })
    const badArgs = await rpc('projects:list', { args: 'not-an-array' })

    expect(wrongType.status).toBe(415)
    expect(badArgs.status).toBe(400)
  })

  test('refuses a request from another page, even one that knows the channel', async () => {
    await start()

    const response = await rpc('projects:list', { args: [] }, { origin: 'https://evil.example' })

    expect(response.status).toBe(403)
  })

  test('refuses a request under a host name it was not served on (DNS rebinding)', async () => {
    await start()

    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/rpc/projects%3Alist', method: 'POST', headers: { 'content-type': 'application/json', host: 'evil.example' } },
        (res) => { res.resume(); resolve(res.statusCode ?? 0) },
      )
      req.once('error', reject)
      req.end(JSON.stringify({ args: [] }))
    })

    expect(status).toBe(403)
  })
})

describe('confirmation for a destructive call', () => {
  test('is asked first: nothing is removed and the browser gets a token', async () => {
    await start()

    const response = await rpc('projects:delete', { args: ['p1'] })

    expect(response.status).toBe(409)
    const body = (await response.json()) as { error: string; token: string; message: string; confirmLabel: string }
    expect(body).toMatchObject({ error: 'confirmation-required', message: 'Delete "p1"?', confirmLabel: 'Delete' })
    expect(body.token).toEqual(expect.any(String))
    expect(deleted).toEqual([])
  })

  test('runs once the same call comes back with its token', async () => {
    await start()
    const asked = (await (await rpc('projects:delete', { args: ['p1'] })).json()) as { token: string }

    const confirmed = await rpc('projects:delete', { args: ['p1'] }, { 'x-roster-confirmation': asked.token })

    expect(await confirmed.json()).toEqual({ result: true })
    expect(deleted).toEqual(['p1'])
  })

  test('a token is single-use', async () => {
    await start()
    const asked = (await (await rpc('projects:delete', { args: ['p1'] })).json()) as { token: string }
    await rpc('projects:delete', { args: ['p1'] }, { 'x-roster-confirmation': asked.token })

    const replay = await rpc('projects:delete', { args: ['p1'] }, { 'x-roster-confirmation': asked.token })

    expect(replay.status).toBe(409)
    expect(deleted).toEqual(['p1'])
  })

  test('a token confirms only the action it was issued for', async () => {
    await start()
    const asked = (await (await rpc('projects:delete', { args: ['p1'] })).json()) as { token: string }

    const other = await rpc('projects:delete', { args: ['p2'] }, { 'x-roster-confirmation': asked.token })

    expect(other.status).toBe(409)
    expect(deleted).toEqual([])
  })
})

describe('the renderer', () => {
  test('serves the built files', async () => {
    await start()

    const page = await fetch(`${origin}/`)
    const script = await fetch(`${origin}/app.js`)

    expect(page.headers.get('content-type')).toContain('text/html')
    expect(await page.text()).toContain('<title>Roster</title>')
    expect(script.headers.get('content-type')).toContain('javascript')
  })

  test('says which version it is serving', async () => {
    await start()

    const response = await fetch(`${origin}/api/version`)

    expect(await response.json()).toEqual({ version: '9.9.9' })
  })

  test('answers a client-side route with the app shell', async () => {
    await start()

    const response = await fetch(`${origin}/agents/tech-lead`)

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('<title>Roster</title>')
  })

  test('never serves a file outside the renderer directory', async () => {
    await start()

    // %2f survives URL parsing, so the decoded path reaches the directory guard.
    const response = await fetch(`${origin}/..%2f..%2f..%2f..%2fetc%2fpasswd`)

    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain('root:')
  })
})

describe('terminals when they are off', () => {
  test('a terminal call is refused over HTTP, and the page is told terminals are off', async () => {
    await start({ terminals: false })

    const refused = await rpc('pty:write', { args: ['s1', 'ls'] })
    const session = (await (await fetch(`${origin}/api/session`)).json()) as { terminals: boolean }

    expect(refused.status).toBe(403)
    expect(session.terminals).toBe(false)
    expect(writes).toEqual([])
  })

  test('terminal frames on the socket are dropped, so typing does not reach a shell', async () => {
    await start({ terminals: false })
    const socket = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers: { origin } })
      ws.once('open', () => resolve(ws))
      ws.once('error', reject)
    })

    socket.send(JSON.stringify({ channel: 'pty:write', args: ['s1', 'rm -rf'] }))
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(writes).toEqual([])
    socket.close()
  })

  test('other methods still run, so the rest of the app works', async () => {
    await start({ terminals: false })

    expect((await rpc('projects:list', { args: [] })).status).toBe(200)
  })
})

describe('the events socket', () => {
  function connect(headers: Record<string, string> = { origin }): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers })
      socket.once('open', () => resolve(socket))
      socket.once('error', reject)
    })
  }

  function nextFrame(socket: WebSocket): Promise<unknown> {
    return new Promise((resolve) => socket.once('message', (raw) => resolve(JSON.parse(raw.toString()))))
  }

  test('carries broadcasts to every open tab', async () => {
    await start()
    const first = await connect()
    const second = await connect()

    const received = Promise.all([nextFrame(first), nextFrame(second)])
    events.broadcast('tasks:event', { type: 'projects', projects: [] })

    expect(await received).toEqual([
      { channel: 'tasks:event', payload: { type: 'projects', projects: [] } },
      { channel: 'tasks:event', payload: { type: 'projects', projects: [] } },
    ])
    first.close()
    second.close()
  })

  test('runs fire-and-forget calls from one tab in the order they were sent', async () => {
    await start()
    const socket = await connect()

    for (const data of ['a', 'b', 'c']) {
      socket.send(JSON.stringify({ channel: 'pty:write', args: ['s1', data] }))
    }
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(writes).toEqual(['s1:a', 's1:b', 's1:c'])
    socket.close()
  })

  test('refuses a socket opened from another page', async () => {
    await start()

    await expect(connect({ origin: 'https://evil.example' })).rejects.toThrow()
  })
})
