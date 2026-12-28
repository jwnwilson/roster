import { describe, expect, test, vi } from 'vitest'
import { createWebApi, type SocketLike } from '@/platform/webApi'
import { installPlatform } from '@/platform/install'
import type { RosterApi } from '@shared/ipc'

/** A socket the test drives by hand: it opens, delivers frames, and drops when told. */
class FakeSocket implements SocketLike {
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  readonly sent: string[] = []
  open(): void {
    this.onopen?.({})
  }
  emit(channel: string, payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ channel, payload }) })
  }
  drop(): void {
    this.onclose?.({})
  }
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.drop()
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function harness(overrides: Partial<Parameters<typeof createWebApi>[0]> = {}) {
  const sockets: FakeSocket[] = []
  const urls: string[] = []
  const fetch = vi.fn<typeof globalThis.fetch>(async () => json(200, { result: null }))
  const api: RosterApi = createWebApi({
    origin: 'http://localhost:7878',
    fetch,
    createSocket: (url) => {
      urls.push(url)
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket
    },
    confirm: vi.fn(async () => true),
    askFolder: vi.fn(async () => null),
    tabs: { open: vi.fn(() => null), navigate: vi.fn(), discard: vi.fn() },
    reconnectMs: 10,
    ...overrides,
  })
  return { api, fetch, sockets, urls }
}

describe('requests', () => {
  test('posts the arguments to the channel and returns the result', async () => {
    const { api, fetch } = harness()
    fetch.mockResolvedValueOnce(json(200, { result: [{ name: 'Tech Lead' }] }))

    const agents = await api.agents.list()

    expect(agents).toEqual([{ name: 'Tech Lead' }])
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:7878/rpc/agents%3Alist',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'content-type': 'application/json' }),
        body: JSON.stringify({ args: [] }),
      }),
    )
  })

  test('sends the same arguments the preload sends', async () => {
    const { api, fetch } = harness()

    await api.sessions.create('agent-1', 'Plan', null)

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ args: ['agent-1', 'Plan', null] })
  })

  test('turns a failed request into an error carrying the server message', async () => {
    const { api, fetch } = harness()
    fetch.mockResolvedValueOnce(json(500, { error: 'no agent "x"' }))

    await expect(api.agents.get('x')).rejects.toThrow('no agent "x"')
  })
})

describe('a destructive call', () => {
  const asked = {
    error: 'confirmation-required',
    token: 'tok-1',
    message: 'Delete "Alpha"?',
    detail: 'Gone for good.',
    confirmLabel: 'Delete',
  }

  test('asks the person, then resends the same call with the token when approved', async () => {
    const confirm = vi.fn(async () => true)
    const { api, fetch } = harness({ confirm })
    fetch.mockResolvedValueOnce(json(409, asked)).mockResolvedValueOnce(json(200, { result: true }))

    const removed = await api.projects.remove('p1')

    expect(removed).toBe(true)
    expect(confirm).toHaveBeenCalledWith({ message: 'Delete "Alpha"?', detail: 'Gone for good.', confirmLabel: 'Delete' })
    const retry = fetch.mock.calls[1]?.[1] as RequestInit
    expect((retry.headers as Record<string, string>)['x-roster-confirmation']).toBe('tok-1')
    expect(JSON.parse(String(retry.body))).toEqual({ args: ['p1'] })
  })

  test('changes nothing and resolves false when cancelled, as the desktop does', async () => {
    const confirm = vi.fn(async () => false)
    const { api, fetch } = harness({ confirm })
    fetch.mockResolvedValueOnce(json(409, asked))

    const removed = await api.projects.remove('p1')

    expect(removed).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  test('does not loop when the server keeps refusing the token', async () => {
    const confirm = vi.fn(async () => true)
    const { api, fetch } = harness({ confirm })
    fetch.mockImplementation(async () => json(409, asked))

    await expect(api.projects.remove('p1')).rejects.toThrow('confirmation was not accepted')
    expect(confirm).toHaveBeenCalledTimes(2)
  })
})

describe('events', () => {
  test('connects one socket to the same origin and delivers frames to their channel only', async () => {
    const { api, sockets, urls } = harness()
    const sessions = vi.fn()
    const tasks = vi.fn()
    api.sessions.onEvent(sessions)
    api.tasks.onEvent(tasks)

    expect(urls).toEqual(['ws://localhost:7878/events'])
    sockets[0]?.emit('sessions:event', { type: 'status', sessionId: 's1' })

    expect(sessions).toHaveBeenCalledWith({ type: 'status', sessionId: 's1' })
    expect(tasks).not.toHaveBeenCalled()
  })

  test('stops delivering once the subscription is removed', () => {
    const { api, sockets } = harness()
    const listener = vi.fn()
    const stop = api.agents.onChanged(listener)
    stop()

    sockets[0]?.emit('agents:changed', [])

    expect(listener).not.toHaveBeenCalled()
  })

  test('reopens the socket after it drops', async () => {
    const { api, sockets, urls } = harness({ reconnectMs: 1 })
    const listener = vi.fn()
    api.agents.onChanged(listener)

    sockets[0]?.drop()
    await new Promise((resolve) => setTimeout(resolve, 20))
    sockets[1]?.emit('agents:changed', [{ id: 'a' }])

    expect(urls).toHaveLength(2)
    expect(listener).toHaveBeenCalledWith([{ id: 'a' }])
  })
})

describe('terminal input', () => {
  test('goes over the socket in the order typed', () => {
    const { api, sockets } = harness()
    sockets[0]?.open()

    api.pty.write('s1', 'l')
    api.pty.write('s1', 's')
    api.pty.resize('s1', { cols: 100, rows: 30 })

    expect(sockets[0]?.sent.map((frame) => JSON.parse(frame))).toEqual([
      { channel: 'pty:write', args: ['s1', 'l'] },
      { channel: 'pty:write', args: ['s1', 's'] },
      { channel: 'pty:resize', args: ['s1', { cols: 100, rows: 30 }] },
    ])
  })

  test('holds what is typed until the socket opens, then sends it in order', () => {
    const { api, sockets } = harness()

    api.pty.write('s1', 'a')
    api.pty.write('s1', 'b')
    expect(sockets[0]?.sent).toEqual([])

    sockets[0]?.open()

    expect(sockets[0]?.sent.map((frame) => JSON.parse(frame).args[1])).toEqual(['a', 'b'])
  })
})

describe('what a browser cannot do', () => {
  test('desktop-only checks say so instead of failing silently', async () => {
    const { api } = harness()

    await expect(api.desktop.check()).rejects.toThrow('only available in the desktop app')
  })

  test('voice reports itself off, without asking the server', async () => {
    const { api, fetch } = harness()

    const status = await api.voice.status()

    expect(status).toMatchObject({ engine: 'off', available: false })
    expect(fetch).not.toHaveBeenCalled()
  })

  test('the folder picker is asked for as a path, and a cancelled question gives none', async () => {
    const askFolder = vi.fn(async () => '/work/api')
    const { api } = harness({ askFolder })

    expect(await api.dialog.chooseDirectory('/work')).toBe('/work/api')
    expect(askFolder).toHaveBeenCalledWith('/work')
  })

  test('window controls do nothing rather than fail', () => {
    const { api } = harness()

    expect(() => {
      api.window.minimize()
      api.window.maximize()
      api.window.close()
    }).not.toThrow()
  })

  test('reads the version from the server for the footer', async () => {
    const { api, fetch } = harness()
    fetch.mockResolvedValueOnce(json(200, { version: '0.1.116' }))

    expect(await api.update.version()).toBe('0.1.116')
  })
})

describe('Notion sign-in', () => {
  test('opens the tab on the click and points it at the URL the server answers with', async () => {
    const tab = { location: { href: '' } }
    const tabs = { open: vi.fn(() => tab), navigate: vi.fn(), discard: vi.fn() }
    const { api, fetch } = harness({ tabs })
    fetch.mockResolvedValueOnce(json(200, { result: 'https://mcp.notion.com/authorize' }))

    await api.notion.beginAuth()

    expect(tabs.open).toHaveBeenCalledOnce()
    expect(tabs.navigate).toHaveBeenCalledWith('https://mcp.notion.com/authorize', tab)
    expect(tabs.discard).not.toHaveBeenCalled()
  })

  test('closes the tab it opened when sign-in cannot start', async () => {
    const tab = {}
    const tabs = { open: vi.fn(() => tab), navigate: vi.fn(), discard: vi.fn() }
    const { api, fetch } = harness({ tabs })
    fetch.mockResolvedValueOnce(json(500, { error: 'Connect Notion before using it.' }))

    await expect(api.notion.beginAuth()).rejects.toThrow('Connect Notion')
    expect(tabs.discard).toHaveBeenCalledWith(tab)
    expect(tabs.navigate).not.toHaveBeenCalled()
  })
})

describe('installPlatform', () => {
  const session = (body: unknown) => vi.fn(async () => json(200, body)) as unknown as typeof fetch

  test('keeps the preload bridge when the desktop app already provided one', async () => {
    const preload = {} as RosterApi
    const target: { roster?: RosterApi } = { roster: preload }

    await installPlatform({ target, origin: 'http://localhost:7878', fetch: session({ auth: false, authenticated: true, csrf: null }) })

    expect(target.roster).toBe(preload)
  })

  test('installs the browser bridge when there is none', async () => {
    const target: { roster?: RosterApi } = {}

    await installPlatform({ target, origin: 'http://localhost:7878', fetch: session({ auth: false, authenticated: true, csrf: null }) })

    expect(target.roster?.agents.list).toEqual(expect.any(Function))
  })

  test('sends a visitor who is not signed in to sign-in, and installs nothing', async () => {
    const target: { roster?: RosterApi } = {}
    const redirect = vi.fn()

    await installPlatform({ target, origin: 'http://localhost:7878', fetch: session({ auth: true, authenticated: false, csrf: null }), redirect })

    expect(redirect).toHaveBeenCalledWith('/auth/login')
    expect(target.roster).toBeUndefined()
  })

  test('gives the bridge the session CSRF value, which every request then carries', async () => {
    const target: { roster?: RosterApi } = {}
    const fetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/api/session')
        ? json(200, { auth: true, authenticated: true, email: 'noel@example.com', csrf: 'csrf-1' })
        : json(200, { result: [] }),
    ) as unknown as typeof globalThis.fetch

    await installPlatform({ target, origin: 'http://localhost:7878', fetch })
    await target.roster?.agents.list()

    const call = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.find((c) => String(c[0]).includes('/rpc/'))
    expect((call?.[1] as RequestInit).headers).toMatchObject({ 'x-roster-csrf': 'csrf-1' })
  })
})
