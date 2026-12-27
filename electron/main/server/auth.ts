import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'

/** How long a sign-in may take between the redirect out and the callback back. */
const LOGIN_WINDOW_MS = 10 * 60 * 1000
/** How long a browser stays signed in before it must sign in again. */
const SESSION_MS = 8 * 60 * 60 * 1000

export interface OidcOptions {
  /** The tenant's issuer, e.g. https://tenant.eu.auth0.com/ (with the trailing slash). */
  issuer: string
  clientId: string
  clientSecret: string
  /** Where the tenant sends the person back. Must be registered with the tenant. */
  redirectUri: string
  /** Lower-cased. Only these emails may hold a session. */
  allowedEmails: readonly string[]
  /** Injected so tests can move the clock. */
  now?: () => number
  fetch?: typeof fetch
}

export interface SessionView {
  email: string
  /** Echoed by the client in a header on every state-changing request. */
  csrf: string
}

interface Pending {
  nonce: string
  verifier: string
  expiresAt: number
}

interface Stored extends SessionView {
  expiresAt: number
}

interface Discovery {
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
}

/**
 * Sign-in for the browser server, held entirely on the server.
 *
 * The authorization code flow runs here, with PKCE, state and a nonce. The
 * tokens come back to the server and are checked here; the browser receives
 * only an opaque session id in an HttpOnly cookie, and a CSRF value that the
 * server issued with the session.
 *
 * Sessions live in this process. A restart signs everyone out, which is the
 * safe direction and is recorded in the deployment notes.
 */
export class OidcSession {
  private readonly pending = new Map<string, Pending>()
  private readonly sessions = new Map<string, Stored>()
  private discovered: Promise<Discovery> | null = null
  private readonly now: () => number
  private readonly doFetch: typeof fetch

  constructor(private readonly options: OidcOptions) {
    this.now = options.now ?? Date.now
    this.doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  }

  /** The tenant's sign-in page, with a fresh state, nonce and PKCE challenge. */
  async beginLogin(): Promise<string> {
    this.sweep()
    const { authorization_endpoint: endpoint } = await this.discover()
    const state = randomBytes(32).toString('base64url')
    const nonce = randomBytes(32).toString('base64url')
    const verifier = randomBytes(48).toString('base64url')
    this.pending.set(state, { nonce, verifier, expiresAt: this.now() + LOGIN_WINDOW_MS })

    const url = new URL(endpoint)
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.options.clientId,
      redirect_uri: this.options.redirectUri,
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString()
    return url.toString()
  }

  /**
   * The tenant's redirect back. Checks the state, exchanges the code, verifies
   * the ID token, and only then creates a session, for an allowed email.
   */
  async completeLogin(callback: URL): Promise<{ sessionId: string; email: string }> {
    const state = callback.searchParams.get('state') ?? ''
    const login = this.pending.get(state)
    // Single-use: the state is spent whether the rest succeeds or not.
    this.pending.delete(state)
    if (!login || login.expiresAt < this.now()) {
      throw new Error('This sign-in is not one Roster started, or it has expired. Start again.')
    }
    const code = callback.searchParams.get('code')
    if (!code) throw new Error('The sign-in came back without a code. Start again.')

    const idToken = await this.exchange(code, login.verifier)
    const claims = await this.verifyIdToken(idToken, login.nonce)

    if (claims.email_verified !== true) {
      throw new Error('This account has no verified email address, so Roster cannot check it.')
    }
    const email = String(claims.email ?? '').toLowerCase()
    if (!this.options.allowedEmails.includes(email)) {
      throw new Error('This account is not allowed to use Roster.')
    }

    const sessionId = randomBytes(32).toString('base64url')
    const csrf = randomBytes(32).toString('base64url')
    this.sessions.set(sessionId, { email, csrf, expiresAt: this.now() + SESSION_MS })
    return { sessionId, email }
  }

  /** The session behind a cookie value, or null when there is none or it has ended. */
  sessionFor(sessionId: string | undefined): SessionView | null {
    if (!sessionId) return null
    const stored = this.sessions.get(sessionId)
    if (!stored) return null
    if (stored.expiresAt < this.now()) {
      this.sessions.delete(sessionId)
      return null
    }
    return { email: stored.email, csrf: stored.csrf }
  }

  signOut(sessionId: string | undefined): void {
    if (sessionId) this.sessions.delete(sessionId)
  }

  private async discover(): Promise<Discovery> {
    this.discovered ??= this.doFetch(`${this.options.issuer}.well-known/openid-configuration`).then(async (response) => {
      if (!response.ok) throw new Error('The sign-in provider could not be reached. Try again shortly.')
      return (await response.json()) as Discovery
    })
    try {
      return await this.discovered
    } catch (cause) {
      this.discovered = null
      throw cause
    }
  }

  private async exchange(code: string, verifier: string): Promise<string> {
    const { token_endpoint: endpoint } = await this.discover()
    const response = await this.doFetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.options.redirectUri,
        client_id: this.options.clientId,
        client_secret: this.options.clientSecret,
        code_verifier: verifier,
      }),
    })
    if (!response.ok) throw new Error('The sign-in provider did not accept this sign-in. Start again.')
    const body = (await response.json()) as { id_token?: unknown }
    if (typeof body.id_token !== 'string') throw new Error('The sign-in provider returned no identity.')
    return body.id_token
  }

  /** Checks the signature (RS256 against the tenant's keys) and the claims that matter here. */
  private async verifyIdToken(token: string, nonce: string): Promise<Record<string, unknown>> {
    const parts = token.split('.')
    if (parts.length !== 3) throw new Error('The identity token is malformed.')
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string]
    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as { alg?: string; kid?: string }
    if (header.alg !== 'RS256') throw new Error('The identity token is not signed with RS256.')

    const { jwks_uri: jwksUri } = await this.discover()
    const jwks = (await (await this.doFetch(jwksUri)).json()) as { keys: Array<Record<string, unknown>> }
    const jwk = jwks.keys.find((key) => key.kid === header.kid)
    if (!jwk) throw new Error('The identity token is signed with a key the tenant does not publish.')

    const valid = verify(
      'RSA-SHA256',
      Buffer.from(`${headerPart}.${payloadPart}`),
      createPublicKey({ key: jwk, format: 'jwk' } as Parameters<typeof createPublicKey>[0]),
      Buffer.from(signaturePart, 'base64url'),
    )
    if (!valid) throw new Error('The identity token signature does not match.')

    const claims = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as Record<string, unknown>
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (claims.iss !== this.options.issuer) throw new Error('The identity token is from a different issuer.')
    if (!audience.includes(this.options.clientId)) throw new Error('The identity token is for a different application.')
    if (typeof claims.exp !== 'number' || claims.exp * 1000 < this.now()) throw new Error('The identity token has expired.')
    if (claims.nonce !== nonce) throw new Error('The identity token nonce does not match this sign-in.')
    return claims
  }

  private sweep(): void {
    const now = this.now()
    for (const [state, login] of this.pending) if (login.expiresAt < now) this.pending.delete(state)
    for (const [id, session] of this.sessions) if (session.expiresAt < now) this.sessions.delete(id)
  }
}
