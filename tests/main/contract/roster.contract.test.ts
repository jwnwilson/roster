import { createServer } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { WebSocket } from 'ws'
import { startRoster, type RosterHost } from '@main/host/roster'
import type { CallContext } from '@main/core/methods'
import type { EventSink, ShellPort } from '@main/core/ports'
import type { SecretBox } from '@main/notion/secretBox'
import { startRosterServer, type RunningRosterServer } from '@main/server/start'
import { createPreloadApi, type PreloadIpc } from '../../../electron/preload/api'
import { createWebApi, type SocketLike } from '../../../src/platform/webApi'
import type { RosterApi } from '@shared/ipc'

/**
 * One set of method cases, run twice: once through the desktop's wiring (the
 * preload API over the same handler table Electron registers with ipcMain),
 * and once through the browser's wiring (the web client over the real server).
 * Both must give the same answers.
 */

interface Subject {
  api: RosterApi
  /** Answers the next destructive question the way the person would. */
  answer: { approve: boolean }
  /** Resolves once the transport can carry events. */
  ready: Promise<void>
  close(): Promise<void>
}

const stubShell: ShellPort = {
  openExternal: async () => undefined,
  showItemInFolder: () => undefined,
  trash: async () => undefined,
  openPath: async () => '',
}

const secretBox: SecretBox = {
  encrypt: (value) => `sealed:${Buffer.from(value).toString('base64')}`,
  decrypt: (value) => Buffer.from(value.replace('sealed:', ''), 'base64').toString(),
}

const bundledSkillsDir = resolve('resources/skills')

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolvePort(port))
    })
  })
}

/** The desktop wiring: handlers keyed by channel, as registerIpc registers them, and a bus for broadcasts. */
async function desktopSubject(home: string): Promise<Subject> {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const answer = { approve: true }
  const events: EventSink = {
    broadcast(channel, payload) {
      for (const listener of listeners.get(channel) ?? []) listener(payload)
    },
  }
  const host: RosterHost = await startRoster({
    events,
    shell: stubShell,
    secretBox,
    bundledSkillsDir,
    voiceModelsDir: join(home, 'voice-models'),
  })
  const context = (): CallContext => ({ confirm: { confirm: async () => answer.approve }, shell: stubShell, events })
  const ipc: PreloadIpc = {
    invoke: async (channel, ...args) => {
      const spec = host.methods[channel]
      if (!spec) throw new Error(`No handler registered for '${channel}'`)
      return spec.run(context(), ...args)
    },
    send: (channel, ...args) => {
      void host.methods[channel]?.run(context(), ...args)
    },
    on: (channel, listener) => {
      const set = listeners.get(channel) ?? new Set()
      set.add(listener)
      listeners.set(channel, set)
      return () => set.delete(listener)
    },
  }
  return {
    api: createPreloadApi(ipc),
    answer,
    ready: Promise.resolve(),
    close: async () => host.dispose(),
  }
}

/** The browser wiring: the web client against the real server, with a real socket. */
async function webSubject(): Promise<Subject> {
  const port = await freePort()
  const renderer = await mkdtemp(join(tmpdir(), 'roster-contract-ui-'))
  await writeFile(join(renderer, 'index.html'), '<!doctype html>')
  const running: RunningRosterServer = await startRosterServer({
    host: '127.0.0.1',
    port,
    publicOrigin: `http://localhost:${port}`,
    rendererDir: renderer,
    version: '0.0.0-contract',
  })
  const answer = { approve: true }
  let opened: Promise<void> = Promise.resolve()
  // Once the test has closed the server, the client's reconnects get an inert
  // socket: nothing listens any more, and the retries must stop with the test.
  let closed = false
  const inert: SocketLike = { onopen: null, onmessage: null, onclose: null, send: () => undefined, close: () => undefined }
  let live: WebSocket | null = null
  const api = createWebApi({
    origin: `http://127.0.0.1:${port}`,
    confirm: async () => answer.approve,
    askFolder: async () => null,
    tabs: { open: () => null, navigate: () => undefined, discard: () => undefined },
    createSocket: (url) => {
      if (closed) return inert
      const socket = new WebSocket(url, { headers: { origin: `http://localhost:${port}` } })
      live = socket
      socket.on('error', () => undefined)
      opened = new Promise<void>((resolveOpen) => socket.once('open', () => resolveOpen()))
      return socket as unknown as SocketLike
    },
    reconnectMs: 50,
  })
  // The client opens its socket as it is created, so the open promise is already set.
  return {
    api,
    answer,
    ready: opened,
    close: async () => {
      closed = true
      live?.close()
      await running.close()
      await rm(renderer, { recursive: true, force: true })
    },
  }
}

/** Resolves with the next broadcast on a subscription that matches. */
function nextEvent<T>(subscribe: (listener: (payload: T) => void) => () => void, match: (payload: T) => boolean): Promise<T> {
  return new Promise((resolveEvent) => {
    const stop = subscribe((payload) => {
      if (!match(payload)) return
      stop()
      resolveEvent(payload)
    })
  })
}

const SUBJECTS = {
  desktop: (home: string) => desktopSubject(home),
  web: () => webSubject(),
} as const

describe.each(Object.keys(SUBJECTS) as Array<keyof typeof SUBJECTS>)('the %s adapter', (name) => {
  let home: string
  let subject: Subject
  const previousHome = process.env['ROSTER_HOME']

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), `roster-contract-${name}-`))
    process.env['ROSTER_HOME'] = home
    subject = await SUBJECTS[name](home)
    await subject.ready
  }, 60_000)

  afterAll(async () => {
    await subject?.close()
    if (previousHome === undefined) delete process.env['ROSTER_HOME']
    else process.env['ROSTER_HOME'] = previousHome
    await rm(home, { recursive: true, force: true })
  })

  const api = (): RosterApi => subject.api

  test('answers the seeded roster', async () => {
    const agents = await api().agents.list()

    expect(agents.map((agent) => agent.name)).toEqual(expect.arrayContaining(['Tech Lead']))
    expect(await api().agents.get('no-such-agent')).toBeNull()
  }, 30_000)

  test('reports the runners and the first-run state', async () => {
    const runners = await api().runners.list()
    const setup = await api().setup.state()

    expect(runners.map((runner) => runner.id)).toContain('pi')
    expect(setup).toEqual(expect.objectContaining({ pending: expect.any(Boolean) }))
  }, 30_000)

  test('creates a project, updates it and lists it', async () => {
    const created = await api().projects.create({ name: `Contract ${name}`, color: '#34d399' })
    const renamed = await api().projects.update(created.id, { description: 'checked' })

    expect(renamed).toMatchObject({ id: created.id, description: 'checked' })
    expect((await api().projects.list()).map((project) => project.id)).toContain(created.id)
  })

  test('refuses a change that names an unknown agent, with the reason', async () => {
    const project = await api().projects.create({ name: `Refused ${name}`, color: '#60a5fa' })

    await expect(api().projects.update(project.id, { defaultAgentId: 'ghost' })).rejects.toThrow(/no agent "ghost"/)
  })

  test('a change reaches the event subscribers', async () => {
    const project = await api().projects.create({ name: `Event ${name}`, color: '#f472b6' })

    const received = nextEvent<{ type: string }>(
      (listener) => api().tasks.onEvent(listener),
      (event) => event.type === 'projects',
    )
    await api().projects.setArchived(project.id, true)

    expect(await received).toMatchObject({ type: 'projects' })
  })

  test('a destructive call changes nothing when the person declines', async () => {
    const project = await api().projects.create({ name: `Declined ${name}`, color: '#a78bfa' })
    await api().projects.setArchived(project.id, true)
    subject.answer.approve = false

    expect(await api().projects.remove(project.id)).toBe(false)
    expect((await api().projects.list()).map((p) => p.id)).toContain(project.id)
  })

  test('a destructive call removes the thing when the person approves', async () => {
    const project = await api().projects.create({ name: `Approved ${name}`, color: '#fb7185' })
    await api().projects.setArchived(project.id, true)
    subject.answer.approve = true

    expect(await api().projects.remove(project.id)).toBe(true)
    expect((await api().projects.list()).map((p) => p.id)).not.toContain(project.id)
  })

  test('a task is created, moved and commented on', async () => {
    const task = await api().tasks.create({ title: `Contract task ${name}` })

    const moved = await api().tasks.apply(task.id, { field: 'status', value: 'in_progress' })
    const comment = await api().tasks.comment(task.id, 'noted')

    expect(moved.status).toBe('in_progress')
    expect(comment).toMatchObject({ text: 'noted' })
    expect(await api().tasks.comments(task.id)).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'noted' })]))
  })

  test('a terminal streams what is typed into it', async () => {
    const session = `contract-${name}-${Date.now()}`
    const info = await api().pty.open(session, home, { cols: 80, rows: 24 })
    expect(info.cwd).toBe(home)

    const output = nextEvent<{ sessionId: string; data: string }>(
      (listener) => api().pty.onData(listener),
      (event) => event.sessionId === session && /contract-ok/.test(event.data),
    )
    api().pty.write(session, 'echo contract-ok\n')

    await expect(output).resolves.toMatchObject({ sessionId: session })
    api().pty.close(session)
  }, 20_000)

  test('opens a session with the default title when only the agent is named', async () => {
    const session = await api().sessions.create('tech-lead')

    expect(session).toMatchObject({ agentId: 'tech-lead', title: 'New session' })
    await api().sessions.remove(session.id).catch(() => undefined)
  })

  test('lists the skills the library holds', async () => {
    expect(Array.isArray(await api().skills.list())).toBe(true)
  })
})
