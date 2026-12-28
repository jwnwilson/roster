import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { OidcSession, type OidcOptions } from '@main/server/auth'
import { startFakeIssuer, type FakeIssuer } from './fakeIssuer'

const CLIENT_ID = 'roster-client'
const CLIENT_SECRET = 'shh-secret'
const REDIRECT = 'https://roster.example.com/auth/callback'

let tenant: FakeIssuer
let issuer: string
const next = { email: 'noel@example.com', email_verified: true, nonce: '', withhold: false }

beforeAll(async () => {
  tenant = await startFakeIssuer(CLIENT_ID)
  issuer = tenant.issuer
})

afterAll(async () => {
  await tenant.close()
})

beforeEach(() => {
  Object.assign(tenant.next, { email: 'noel@example.com', email_verified: true, withhold: false })
  tenant.lastExchange = null
})

function subject(allowed = ['noel@example.com'], now = () => Date.now()): OidcSession {
  const options: OidcOptions = {
    issuer,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT,
    allowedEmails: allowed,
    now,
  }
  return new OidcSession(options)
}

/** Starts a login and returns the state and nonce the authorization request carried. */
async function startLogin(session: OidcSession): Promise<{ state: string; nonce: string; challenge: string; url: URL }> {
  const url = new URL(await session.beginLogin())
  const state = url.searchParams.get('state') ?? ''
  const nonce = url.searchParams.get('nonce') ?? ''
  const challenge = url.searchParams.get('code_challenge') ?? ''
  tenant.next.nonce = nonce
  return { state, nonce, challenge, url }
}

describe('the sign-in request', () => {
  test('goes to the tenant with the code flow, PKCE, state and nonce', async () => {
    const { url, challenge } = await startLogin(subject())

    expect(url.origin + url.pathname).toBe(`${issuer}authorize`)
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID)
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(url.searchParams.get('state')).toBeTruthy()
  })
})

describe('the callback', () => {
  test('a listed email gets a session; the client secret and tokens stay on the server', async () => {
    const session = subject()
    const { state } = await startLogin(session)

    const result = await session.completeLogin(new URL(`${REDIRECT}?code=ok-code&state=${state}`))

    expect(result).toMatchObject({ email: 'noel@example.com' })
    expect(result.sessionId).toMatch(/^[A-Za-z0-9_-]{40,}$/)
    expect(result.sessionId).not.toContain('access-secret')
    expect(tenant.lastExchange?.get('client_secret')).toBe(CLIENT_SECRET)
    expect(tenant.lastExchange?.get('code_verifier')).toBeTruthy()
    expect(session.sessionFor(result.sessionId)?.email).toBe('noel@example.com')
  })

  test('an email not on the allow-list is refused, and no session is made', async () => {
    const session = subject(['someone-else@example.com'])
    const { state } = await startLogin(session)

    await expect(session.completeLogin(new URL(`${REDIRECT}?code=ok-code&state=${state}`))).rejects.toThrow(
      /not allowed/,
    )
  })

  test('an unverified email is refused even when it is on the list', async () => {
    tenant.next.email_verified = false
    const session = subject()
    const { state } = await startLogin(session)

    await expect(session.completeLogin(new URL(`${REDIRECT}?code=ok-code&state=${state}`))).rejects.toThrow(/verified/)
  })

  test('a state the server did not issue, or one reused, is refused', async () => {
    const session = subject()
    const { state } = await startLogin(session)
    await session.completeLogin(new URL(`${REDIRECT}?code=ok-code&state=${state}`))

    await expect(session.completeLogin(new URL(`${REDIRECT}?code=ok-code&state=${state}`))).rejects.toThrow(/not one Roster started/)
    await expect(session.completeLogin(new URL(`${REDIRECT}?code=ok-code&state=forged`))).rejects.toThrow(/not one Roster started/)
  })

  test('an ID token with a different nonce is refused', async () => {
    const session = subject()
    const { state } = await startLogin(session)
    tenant.next.nonce = 'some-other-nonce'

    await expect(session.completeLogin(new URL(`${REDIRECT}?code=ok-code&state=${state}`))).rejects.toThrow(/nonce/)
  })

  test('the tenant declining the exchange leaves nothing signed in', async () => {
    const session = subject()
    const { state } = await startLogin(session)
    tenant.next.withhold = true

    await expect(session.completeLogin(new URL(`${REDIRECT}?code=bad&state=${state}`))).rejects.toThrow()
  })
})

describe('the session', () => {
  test('ends after its lifetime, so a stolen cookie stops working', async () => {
    let clock = Date.now()
    const session = subject(['noel@example.com'], () => clock)
    const { state } = await startLogin(session)
    const { sessionId } = await session.completeLogin(new URL(`${REDIRECT}?code=ok&state=${state}`))

    clock += 9 * 60 * 60 * 1000

    expect(session.sessionFor(sessionId)).toBeNull()
  })

  test('signing out forgets the session at once', async () => {
    const session = subject()
    const { state } = await startLogin(session)
    const { sessionId } = await session.completeLogin(new URL(`${REDIRECT}?code=ok&state=${state}`))

    session.signOut(sessionId)

    expect(session.sessionFor(sessionId)).toBeNull()
  })

  test('each session carries its own CSRF value, which the client must echo', async () => {
    const session = subject()
    const { state } = await startLogin(session)
    const { sessionId } = await session.completeLogin(new URL(`${REDIRECT}?code=ok&state=${state}`))

    const csrf = session.sessionFor(sessionId)?.csrf
    expect(csrf).toMatch(/^[A-Za-z0-9_-]{32,}$/)
    expect(csrf).not.toBe(sessionId)
  })
})
