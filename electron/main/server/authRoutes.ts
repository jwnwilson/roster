import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OidcSession, SessionView } from './auth'

/** The cookie that carries the session id. Its value means nothing without the server's table. */
export const SESSION_COOKIE = 'roster_session'
/** The header a client echoes the CSRF value in on state-changing requests. */
export const CSRF_HEADER = 'x-roster-csrf'

/** What the HTTP layer needs from sign-in: who is asking, and the auth routes. */
export interface AuthGate {
  sessionOf(request: IncomingMessage): SessionView | null
  /** Answers /api/session and /auth/*; true when it did. */
  route(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>
}

export function createAuthGate(options: { oidc: OidcSession; publicOrigin: string }): AuthGate {
  const secure = options.publicOrigin.startsWith('https:')
  const cookieAttributes = `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`

  const sessionIdOf = (request: IncomingMessage): string | undefined => {
    const header = request.headers.cookie ?? ''
    for (const part of header.split(';')) {
      const [name, ...value] = part.trim().split('=')
      if (name === SESSION_COOKIE) return decodeURIComponent(value.join('='))
    }
    return undefined
  }

  return {
    sessionOf: (request) => options.oidc.sessionFor(sessionIdOf(request)),

    async route(request, response, url) {
      if (request.method !== 'GET') return false

      if (url.pathname === '/api/session') {
        const session = options.oidc.sessionFor(sessionIdOf(request))
        send(response, 200, {
          auth: true,
          authenticated: session !== null,
          email: session?.email ?? null,
          csrf: session?.csrf ?? null,
        })
        return true
      }

      if (url.pathname === '/auth/login') {
        const location = await options.oidc.beginLogin()
        response.writeHead(302, { Location: location, 'Cache-Control': 'no-store' }).end()
        return true
      }

      if (url.pathname === '/auth/callback') {
        try {
          const { sessionId } = await options.oidc.completeLogin(new URL(request.url ?? '/', options.publicOrigin))
          response.writeHead(302, {
            Location: '/',
            'Set-Cookie': `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}; ${cookieAttributes}`,
            'Cache-Control': 'no-store',
          })
          response.end()
        } catch (cause) {
          // The reason is shown on the page; no session and no cookie are created.
          page(response, 403, 'Roster did not sign you in', cause instanceof Error ? cause.message : String(cause))
        }
        return true
      }

      if (url.pathname === '/auth/logout') {
        options.oidc.signOut(sessionIdOf(request))
        response.writeHead(302, {
          Location: '/',
          'Set-Cookie': `${SESSION_COOKIE}=; ${cookieAttributes}; Max-Age=0`,
          'Cache-Control': 'no-store',
        })
        response.end()
        return true
      }

      return false
    },
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(body))
}

function page(response: ServerResponse, status: number, title: string, detail: string): void {
  const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
  response
    .writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    .end(`<!doctype html><meta charset="utf-8"><title>${escape(title)}</title><body style="font:15px system-ui;margin:4rem auto;max-width:32rem;padding:0 1rem"><h1 style="font-size:1.25rem">${escape(title)}</h1><p>${escape(detail)}</p><p><a href="/">Back to Roster</a></p></body>`)
}
