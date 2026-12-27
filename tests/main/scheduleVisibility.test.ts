import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Agent, Message } from '@shared/types'
import type { RunnerEvent } from '@main/runners/types'

/**
 * Scheduled messages in the transcript, through the real session manager.
 *
 * The runner is stubbed so no CLI is spent; everything else — the store, the
 * schedule tools, the scheduler and the message table — is the real code.
 */

const runnerStub = {
  id: 'claude',
  detect: vi.fn(),
  models: vi.fn().mockResolvedValue([]),
  run: vi.fn(),
  respondToApproval: vi.fn(),
}

vi.mock('@main/runners/registry', () => ({
  getRunner: () => runnerStub,
  registerCustomRunners: vi.fn(),
  warmUpRunners: vi.fn(),
  allRunners: () => [runnerStub],
  isBuiltinRunner: () => true,
}))

const { openDatabase } = await import('@main/core/db')
const { SessionStore } = await import('@main/core/store/sessions')
const { UsageStore } = await import('@main/core/store/usage')
const { TaskStore } = await import('@main/core/store/tasks')
const { ScheduleStore } = await import('@main/core/store/schedules')
const { SessionManager } = await import('@main/sessions/manager')
const { Scheduler } = await import('@main/sessions/scheduler')
const { builtinToolDefinitions } = await import('@main/runners/toolDefinitions')

const AGENTS: Agent[] = ['dev', 'rev', 'idle'].map((id) => ({
  id,
  name: id,
  runner: 'claude',
  model: 'm',
  cwd: '/w',
  cwdLabel: '~/w',
  systemPrompt: '',
  skills: [],
  mcpServers: [],
  hidden: false,
  status: 'idle',
}))

const streamOf = (events: RunnerEvent[]) => async function* () {
  for (const event of events) yield event
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

interface Rig {
  sessions: InstanceType<typeof SessionStore>
  tasks: InstanceType<typeof TaskStore>
  schedules: InstanceType<typeof ScheduleStore>
  manager: InstanceType<typeof SessionManager>
  scheduler: InstanceType<typeof Scheduler>
  close: () => void
}

function rig(): Rig {
  const db = openDatabase(':memory:')
  const sessions = new SessionStore(db)
  const tasks = new TaskStore(db, (id) => AGENTS.find((a) => a.id === id)?.name ?? null)
  const schedules = new ScheduleStore(db)
  const agentStore = {
    findAll: () => AGENTS,
    findById: (id: string) => AGENTS.find((a) => a.id === id) ?? null,
  }
  const manager = new SessionManager(
    agentStore as never,
    sessions,
    { findAll: () => [] } as never,
    { findAll: () => [] } as never,
    new UsageStore(db),
    { tasks, projects: { findAll: () => [], findById: () => null } as never } as never,
    undefined,
    undefined,
    undefined,
    schedules,
  )
  const scheduler = new Scheduler({
    store: schedules,
    sessions: manager,
    tasks,
    agents: agentStore,
    projects: { findById: () => null },
  })
  return { sessions, tasks, schedules, manager, scheduler, close: () => db.close() }
}

/** The schedule tool, as the agent in this session would be handed it. */
function scheduleTool(r: Rig, agentId: string, sessionId: string, name: string) {
  const session = r.sessions.findById(sessionId)!
  const agent = AGENTS.find((a) => a.id === agentId)!
  const tools = (r.manager as unknown as {
    builtinToolsFor(a: Agent, s: unknown, plan: boolean): unknown
  }).builtinToolsFor(agent, session, false)
  const def = builtinToolDefinitions(tools as never, agentId).find((d) => d.name === name)!
  return def.handler as unknown as (args: unknown, extra: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }>
}

function schedulesIn(r: Rig, sessionId: string) {
  return r.sessions.messages(sessionId).filter((m): m is Extract<Message, { kind: 'schedule' }> => m.kind === 'schedule')
}

let r: Rig

beforeEach(() => {
  r = rig()
  runnerStub.run.mockReset()
})

afterEach(() => {
  r.close()
})

describe('a schedule the agent asks for', () => {
  test('is written into the asking session as a scheduled row, with its time and message', async () => {
    const session = r.manager.create('dev', 'watch CI')
    const schedule = scheduleTool(r, 'dev', session.id, 'schedule_message')

    const reply = await schedule({ message: 'Check the CI run.', delay_minutes: 10 }, {})
    expect(reply.isError).toBeFalsy()

    const rows = schedulesIn(r, session.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.event).toBe('scheduled')
    expect(rows[0]!.text).toContain('Check the CI run.')
    expect(rows[0]!.text).toContain('once')
    expect(rows[0]!.scheduleId).toBe(r.schedules.listActiveByAgent('dev')[0]!.id)
  })

  test('a refused schedule writes nothing into the transcript', async () => {
    const session = r.manager.create('dev', 'x')
    const schedule = scheduleTool(r, 'dev', session.id, 'schedule_message')

    const reply = await schedule({ message: 'x', at: 'soon' }, {})

    expect(reply.isError).toBe(true)
    expect(schedulesIn(r, session.id)).toEqual([])
  })

  test('cancelling it is written into the session that asked for it', async () => {
    const session = r.manager.create('dev', 'x')
    await scheduleTool(r, 'dev', session.id, 'schedule_message')({ message: 'x', every_minutes: 5 }, {})
    const id = r.schedules.listActiveByAgent('dev')[0]!.id

    const cancel = scheduleTool(r, 'dev', session.id, 'cancel_schedule')
    await cancel({ id }, {})

    const events = schedulesIn(r, session.id).map((m) => m.event)
    expect(events).toEqual(['scheduled', 'cancelled'])
  })
})

describe('a schedule that runs', () => {
  test('is written as sent, carrying the message, and the agent is not handed a second copy as the person', async () => {
    runnerStub.run.mockImplementation(streamOf([{ kind: 'text', delta: 'ok' }]))
    const session = r.manager.create('dev', 'watch PR')
    r.schedules.create({
      agentId: 'dev',
      originSessionId: session.id,
      target: 'this_session',
      sessionId: session.id,
      message: 'Check PR #12.',
      intervalMinutes: null,
      nextRunAt: Date.now() - 1,
    })

    r.scheduler.tick()
    await settle()

    const rows = schedulesIn(r, session.id)
    expect(rows.map((m) => m.event)).toEqual(['sent'])
    expect(rows[0]!.text).toContain('Check PR #12.')
    expect(rows[0]!.text.startsWith('Idle checker: ')).toBe(true)
    expect(rows[0]!.text).not.toMatch(/Run \d/)

    const userTurns = r.sessions
      .messages(session.id)
      .filter((m) => m.kind === 'text' && m.role === 'user')
    expect(userTurns).toEqual([])
    expect(runnerStub.run).toHaveBeenCalledTimes(1)
  })

  test('a repeat that finds the session busy posts nothing, and the agent is not run', () => {
    const session = r.manager.create('dev', 'long turn')
    r.schedules.create({
      agentId: 'dev',
      originSessionId: session.id,
      target: 'this_session',
      sessionId: session.id,
      message: 'ping',
      intervalMinutes: 5,
      nextRunAt: Date.now() - 1,
    })
    ;(r.manager as unknown as { active: Map<string, unknown> }).active.set(session.id, {
      abort: new AbortController(),
    })

    r.scheduler.tick()

    expect(schedulesIn(r, session.id)).toEqual([])
    expect(runnerStub.run).not.toHaveBeenCalled()
    ;(r.manager as unknown as { active: Map<string, unknown> }).active.delete(session.id)
  })

  test('a board sweep opens a session for a task with none, and writes the sent row there', async () => {
    runnerStub.run.mockImplementation(streamOf([{ kind: 'text', delta: 'ack' }]))
    const task = r.tasks.create({ title: 'Build the scheduler', status: 'in_progress', assigneeId: 'dev' })
    const origin = r.manager.create('rev', 'tech lead')
    r.schedules.create({
      agentId: 'rev',
      originSessionId: origin.id,
      target: 'agents_with_active_tasks',
      sessionId: null,
      message: 'Make progress.',
      intervalMinutes: 5,
      nextRunAt: Date.now() - 1,
    })

    r.scheduler.tick()
    await settle()

    const opened = r.sessions.findByTask(task.id, 'dev')
    expect(opened).not.toBeNull()
    const rows = schedulesIn(r, opened!.id)
    expect(rows.map((m) => m.event)).toEqual(['sent'])
    expect(rows[0]!.text).toContain('Build the scheduler')
    expect(schedulesIn(r, origin.id)).toEqual([])
  })

  test('a schedule whose session has gone is reported in the session that asked for it', () => {
    const origin = r.manager.create('dev', 'origin')
    r.schedules.create({
      agentId: 'dev',
      originSessionId: origin.id,
      target: 'this_session',
      sessionId: 'deleted-session',
      message: 'x',
      intervalMinutes: 5,
      nextRunAt: Date.now() - 1,
    })

    r.scheduler.tick()

    const rows = schedulesIn(r, origin.id)
    expect(rows.map((m) => m.event)).toEqual(['failed'])
    expect(rows[0]!.text).toContain('no longer exists')
  })
})
