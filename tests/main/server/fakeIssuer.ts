import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

/**
 * A stand-in for an Auth0 tenant: discovery, a JWKS, and a token endpoint
 * that signs real RS256 ID tokens. Tests set what the next exchange returns.
 */
export interface FakeIssuer {
  /** e.g. http://127.0.0.1:50123/ */
  issuer: string
  /** The next exchange's answer. */
  next: { email: string; email_verified: boolean; nonce: string; withhold: boolean }
  /** The form the server last posted to the token endpoint. */
  lastExchange: URLSearchParams | null
  clientId: string
  close(): Promise<void>
}

export async function startFakeIssuer(clientId: string): Promise<FakeIssuer> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const kid = 'test-key'
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }
  const state: FakeIssuer = {
    issuer: '',
    next: { email: '', email_verified: true, nonce: '', withhold: false },
    lastExchange: null,
    clientId,
    close: async () => undefined,
  }

  const sign_ = (claims: Record<string, unknown>): string => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
    const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')
    return `${header}.${payload}.${signature}`
  }

  const json = (response: ServerResponse, body: unknown, status = 200): void => {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  }

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', state.issuer)
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(response, {
        issuer: state.issuer,
        authorization_endpoint: `${state.issuer}authorize`,
        token_endpoint: `${state.issuer}oauth/token`,
        jwks_uri: `${state.issuer}.well-known/jwks.json`,
      })
    }
    if (url.pathname === '/.well-known/jwks.json') return json(response, { keys: [jwk] })
    if (url.pathname === '/oauth/token' && request.method === 'POST') {
      let body = ''
      request.on('data', (chunk: Buffer) => (body += chunk))
      request.on('end', () => {
        state.lastExchange = new URLSearchParams(body)
        if (state.next.withhold) return json(response, { error: 'invalid_grant' }, 400)
        const now = Math.floor(Date.now() / 1000)
        const id_token = sign_({
          iss: state.issuer,
          aud: clientId,
          sub: 'auth0|1',
          iat: now,
          exp: now + 300,
          nonce: state.next.nonce,
          email: state.next.email,
          email_verified: state.next.email_verified,
        })
        json(response, { id_token, access_token: 'access-secret', token_type: 'Bearer' })
      })
      return
    }
    response.writeHead(404).end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  state.issuer = `http://127.0.0.1:${port}/`
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  return state
}
