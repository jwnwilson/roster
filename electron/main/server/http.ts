import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { WebSocketServer } from 'ws'
import type { MethodSpec, CallContext } from '../core/methods'
import type { PendingConfirmations } from '../core/confirm'
import type { ShellPort } from '../core/ports'
import { ConfirmationRequired, webConfirm } from './confirm'
import type { EventHub } from './events'
import { CSRF_HEADER, type AuthGate } from './authRoutes'

/** Largest JSON body accepted. Images travel by path, so this only bounds chat text and drafts. */
const MAX_BODY_BYTES = 20 * 1024 * 1024
/** The header a browser sends back with the token from a confirmation-required reply. */
export const CONFIRMATION_HEADER = 'x-roster-confirmation'

export interface RosterServerOptions {
  methods: Readonly<Record<string, MethodSpec>>
  events: EventHub
  confirmations: PendingConfirmations
  /** What the server does for the core that has no browser equivalent. */
  shell: ShellPort
  /** Built renderer, served for every path that is not the API. */
  rendererDir: string
  /** The app's version, answered at /api/version for the browser's footer. */
  version: string
  /** Host names a request may arrive under (DNS-rebinding guard). */
  allowedHosts: readonly string[]
  /** Origins a browser may call from. A request from any other origin is refused. */
  allowedOrigins: readonly string[]
  /** Answers Notion's redirect while a sign-in is open. */
  oauthRoute: (request: IncomingMessage, response: ServerResponse) => boolean
  /** Sign-in. Absent, the server is open to whoever can reach it: the local app. */
  auth?: AuthGate
  /**
   * Whether terminals are served. Off while sign-in is on: a shell on the
   * server's machine is not something to hand to every signed-in person.
   */
  terminals?: boolean
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

/**
 * The browser's transport for the core method table.
 *
 * - `POST /rpc/<channel>` with `{ "args": [...] }` runs an invoke method and
 *   answers `{ "result": ... }`, or `{ "error": ... }` with a status.
 * - A confirmation-required answer is 409 with a token; the same call resent
 *   with the token header runs it.
 * - `GET /events` upgrades to a WebSocket that carries broadcasts out and
 *   fire-and-forget calls (terminal input, resize) in, in order.
 * - Anything else is the built renderer.
 */
export function createRosterServer(options: RosterServerOptions): {
  server: Server
  close(): Promise<void>
} {
  const rendererRoot = resolve(options.rendererDir)
  const allowedHosts = new Set(options.allowedHosts)
  const allowedOrigins = new Set(options.allowedOrigins)
  const terminalsOn = options.terminals ?? true

  const ctxFor = (presented: string | undefined, owner: string | null = null): CallContext => ({
    confirm: webConfirm(options.confirmations, presented),
    shell: options.shell,
    events: options.events,
    owner,
  })

  /** A request from a page that is not ours, or under an unexpected host name, is refused. */
  const refused = (request: IncomingMessage): boolean => {
    if (!allowedHosts.has(request.headers.host ?? '')) return true
    const origin = request.headers.origin
    return origin !== undefined && !allowedOrigins.has(origin)
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((cause: unknown) => {
      if (!response.headersSent) sendJson(response, 500, { error: messageOf(cause) })
      else response.end()
    })
  })

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (refused(request)) return sendJson(response, 403, { error: 'Request refused.' })
    const url = new URL(request.url ?? '/', 'http://roster.local')

    if (options.auth && (await options.auth.route(request, response, url))) return
    if (url.pathname === '/api/session') {
      const session = options.auth?.sessionOf(request) ?? null
      return sendJson(response, 200, {
        auth: options.auth !== undefined,
        authenticated: options.auth === undefined || session !== null,
        email: session?.email ?? null,
        csrf: session?.csrf ?? null,
        terminals: terminalsOn,
      })
    }

    if (url.pathname.startsWith('/rpc/')) {
      if (request.method !== 'POST') return sendJson(response, 405, { error: 'Use POST.' })
      const channel = decodeURIComponent(url.pathname.slice('/rpc/'.length))
      if (!terminalsOn && channel.startsWith('pty:')) {
        return sendJson(response, 403, { error: 'Terminals are off while sign-in is on.' })
      }
      let owner: string | null = null
      if (options.auth) {
        const session = options.auth.sessionOf(request)
        if (!session) return sendJson(response, 401, { error: 'Sign in first.' })
        if (request.headers[CSRF_HEADER] !== session.csrf) {
          return sendJson(response, 403, { error: 'The request did not come from this session.' })
        }
        owner = session.email
      }
      return rpc(request, response, channel, owner)
    }
    if (url.pathname === '/api/version') return sendJson(response, 200, { version: options.version })
    if (options.oauthRoute(request, response)) return
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return sendJson(response, 405, { error: 'Method not allowed.' })
    }
    return serveRenderer(response, url.pathname)
  }

  async function rpc(request: IncomingMessage, response: ServerResponse, channel: string, owner: string | null): Promise<void> {
    const spec = options.methods[channel]
    if (!spec) return sendJson(response, 404, { error: `Unknown method ${channel}.` })
    if (!String(request.headers['content-type'] ?? '').startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Send JSON.' })
    }

    const args = await readArgs(request)
    if (args === null) return sendJson(response, 400, { error: 'The body is not a JSON object with an args array.' })

    const presented = request.headers[CONFIRMATION_HEADER]
    try {
      const result = await spec.run(ctxFor(typeof presented === 'string' ? presented : undefined, owner), ...args)
      return sendJson(response, 200, { result: result ?? null })
    } catch (cause) {
      if (cause instanceof ConfirmationRequired) {
        return sendJson(response, 409, { error: 'confirmation-required', ...cause.prompt })
      }
      return sendJson(response, 500, { error: messageOf(cause) })
    }
  }

  const sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://roster.local')
    if (url.pathname !== '/events' || refused(request) || (options.auth && !options.auth.sessionOf(request))) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      options.events.attach(ws, (call) => {
        if (!terminalsOn && call.channel.startsWith('pty:')) return log(`[events] terminals are off: ${call.channel}`)
        const spec = options.methods[call.channel]
        if (!spec) return log(`[events] unknown channel ${call.channel}`)
        if (spec.kind !== 'send') return log(`[events] ${call.channel} is a request; send it to /rpc`)
        // Synchronous up to the first await, so messages from one tab stay in order.
        void Promise.resolve(spec.run(ctxFor(undefined), ...call.args)).catch((cause: unknown) =>
          log(`[events] ${call.channel}: ${messageOf(cause)}`),
        )
      })
    })
  })

  async function serveRenderer(response: ServerResponse, pathname: string): Promise<void> {
    const relative = decodeURIComponent(pathname).replace(/^\/+/, '') || 'index.html'
    const file = resolve(rendererRoot, relative)
    if (file !== rendererRoot && !file.startsWith(rendererRoot + sep)) {
      return sendJson(response, 404, { error: 'Not found.' })
    }
    try {
      await sendFile(response, file)
      return
    } catch {
      // Not a file. A client-side route such as /agents has none; the app shell answers it.
    }
    if (extname(relative) !== '') return sendJson(response, 404, { error: 'Not found.' })
    try {
      await sendFile(response, resolve(rendererRoot, 'index.html'))
    } catch {
      sendJson(response, 404, { error: 'The renderer is not built.' })
    }
  }

  async function sendFile(response: ServerResponse, file: string): Promise<void> {
    const body = await readFile(file)
    response.writeHead(200, {
      'Content-Type': CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': body.length,
      'X-Content-Type-Options': 'nosniff',
    })
    response.end(body)
  }

  return {
    server,
    close: () =>
      new Promise<void>((resolveClose) => {
        options.events.closeAll()
        sockets.close()
        server.close(() => resolveClose())
        server.closeIdleConnections()
      }),
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(body))
}

/** The `args` array of a request body, or null when the body is not one. */
async function readArgs(request: IncomingMessage): Promise<unknown[] | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new Error('The request is too large.')
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return []
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return null
    const args = (parsed as Record<string, unknown>)['args']
    if (args === undefined) return []
    return Array.isArray(args) ? args : null
  } catch {
    return null
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function log(line: string): void {
  process.stderr.write(`${line}\n`)
}
