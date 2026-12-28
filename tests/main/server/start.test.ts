import { createServer } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { WebSocket } from 'ws'
import { OAuthRedirects } from '@main/server/callback'
import { allowedOrigins, startRosterServer, type RunningRosterServer } from '@main/server/start'

/**
 * The whole browser server over a real roster under a temporary ROSTER_HOME:
 * the same stores and method table the desktop registers, behind HTTP.
 */

let home: string
let renderer: string
let running: RunningRosterServer | null = null
let port: number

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

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'roster-server-home-'))
  renderer = await mkdtemp(join(tmpdir(), 'roster-server-ui-'))
  await writeFile(join(renderer, 'index.html'), '<!doctype html><title>Roster</title>')
  process.env['ROSTER_HOME'] = home
  port = await freePort()
})

afterEach(async () => {
  await running?.close()
  running = null
  delete process.env['ROSTER_HOME']
  await rm(home, { recursive: true, force: true })
  await rm(renderer, { recursive: true, force: true })
})

async function boot(): Promise<string> {
  running = await startRosterServer({
    host: '127.0.0.1',
    port,
    publicOrigin: `http://localhost:${port}`,
    rendererDir: renderer,
    version: '0.0.0-test',
  })
  return running.url
}

function rpc(channel: string, args: unknown[] = []): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/rpc/${encodeURIComponent(channel)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` },
    body: JSON.stringify({ args }),
  })
}

describe('startRosterServer', () => {
  test('serves the app and answers the core over HTTP, backed by the roster under ROSTER_HOME', async () => {
    await boot()

    const page = await fetch(`http://127.0.0.1:${port}/`)
    const agents = (await (await rpc('agents:list')).json()) as { result: Array<{ name: string }> }

    expect(await page.text()).toContain('<title>Roster</title>')
    expect(agents.result.map((agent) => agent.name)).toEqual(expect.arrayContaining(['Tech Lead']))
  }, 60_000)

  test('keeps a project it created in the database under ROSTER_HOME', async () => {
    await boot()

    await rpc('projects:create', [{ name: 'Gamma', color: '#f59e0b' }])
    const projects = (await (await rpc('projects:list')).json()) as { result: Array<{ name: string }> }

    expect(projects.result.map((project) => project.name)).toContain('Gamma')
  }, 60_000)

})

describe('a terminal over the browser', () => {
  test('opens over HTTP, takes typing over the socket in order, and streams its output back', async () => {
    await boot()
    const socket = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers: { origin: `http://localhost:${port}` } })
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    const output = new Promise<string>((resolve, reject) => {
      let seen = ''
      const timer = setTimeout(() => reject(new Error(`no output; saw ${seen.slice(-200)}`)), 15_000)
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as { channel: string; payload: { data?: string } }
        if (frame.channel !== 'pty:data') return
        seen += frame.payload.data ?? ''
        if (/browser-pty-ok/.test(seen)) {
          clearTimeout(timer)
          resolve(seen)
        }
      })
    })

    const opened = await rpc('pty:open', ['session-1', home, { cols: 80, rows: 24 }])
    expect(opened.status).toBe(200)
    socket.send(JSON.stringify({ channel: 'pty:write', args: ['session-1', 'echo browser-pty-ok\n'] }))

    expect(await output).toMatch(/browser-pty-ok/)
    socket.close()
  }, 30_000)
})

describe('allowedOrigins', () => {
  test('accepts the public origin and both loopback names of the port', () => {
    expect(allowedOrigins({ publicOrigin: 'https://roster.example.com', port: 7878 })).toEqual({
      hosts: ['roster.example.com', 'localhost:7878', '127.0.0.1:7878'],
      origins: ['https://roster.example.com', 'http://localhost:7878', 'http://127.0.0.1:7878'],
    })
  })
})

describe('OAuthRedirects', () => {
  test('hands the redirect to the open attempt and settles it when handled', async () => {
    const redirects = new OAuthRedirects('http://localhost:7878')
    let handled = ''
    const listener = await redirects.listen({
      path: '/notion/mcp-oauth',
      timeoutMs: 60_000,
      handle: async (callbackUrl) => {
        handled = callbackUrl
      },
    })
    expect(listener.redirectUrl).toBe('http://localhost:7878/notion/mcp-oauth')

    const { createServer: createHttp } = await import('node:http')
    const app = createHttp((request, response) => {
      if (!redirects.route(request, response)) response.writeHead(404).end()
    })
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', () => resolve()))
    const { port: appPort } = app.address() as { port: number }
    const page = await fetch(`http://127.0.0.1:${appPort}/notion/mcp-oauth?code=abc&state=s`)
    await listener.done
    app.close()

    expect(page.status).toBe(200)
    expect(handled).toBe('http://localhost:7878/notion/mcp-oauth?code=abc&state=s')
  })
})
