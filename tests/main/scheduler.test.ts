import { describe, expect, test } from 'vitest'
import { openDatabase } from '@main/db'
import { ScheduleStore, type ScheduleTarget } from '@main/store/schedules'
import { Scheduler, CHECK_SESSION_TITLE, SCHEDULER_AUTHOR } from '@main/sessions/scheduler'
import type { Agent, Task, TaskStatus } from '@shared/types'

/** The scheduler, against a real schedule table and recorded sessions. */

const MIN = 60_000

function task(id: string, status: TaskStatus, assigneeId: string | null, title = `title ${id}`): Task {
  return {
    id,
    title,
    description: '',
    status,
    priority: 'medium',
    assigneeId,
    projectId: null,
    labels: [],
    createdAt: 0,
    updatedAt: 0,
  }
}

function harness(opts: { tasks?: Task[]; agents?: string[]; busy?: string[]; createFails?: boolean } = {}) {
  let clock = 1_000_000
  const db = openDatabase(':memory:')
  const store = new ScheduleStore(db, () => clock)
  const agents = new Set(opts.agents ?? ['agent-a', 'agent-b'])
  const busy = new Set(opts.busy ?? [])
  const failCreate = opts.createFails === true
  const existing = new Set<string>()
  const prompts: { sessionId: string; prompt: string; author?: string; recordPrompt?: boolean }[] = []
  const notes: { sessionId: string; event: string; text: string }[] = []
  const created: { agentId: string; id: string }[] = []
  let seq = 0

  const scheduler = new Scheduler({
    store,
    now: () => clock,
    tasks: { findAll: () => opts.tasks ?? [] },
    agents: { findById: (id) => (agents.has(id) ? ({ id, name: id } as Agent) : null) },
    sessions: {
      create: (agentId) => {
        if (failCreate) throw new Error('no such agent')
        const id = `new-${++seq}`
        created.push({ agentId, id })
        existing.add(id)
        return { id }
      },
      enqueue: (sessionId, prompt, options) => {
        prompts.push({
          sessionId,
          prompt,
          ...(options?.author ? { author: options.author } : {}),
          ...(options?.recordPrompt !== undefined ? { recordPrompt: options.recordPrompt } : {}),
        })
      },
      noteSchedule: (sessionId, note) => {
        notes.push({ sessionId, event: note.event, text: note.text })
      },
      hasSession: (id) => existing.has(id) || id.startsWith('s-'),
      isRunning: (id) => busy.has(id),
    },
  })

  return {
    store,
    scheduler,
    prompts,
    notes,
    created,
    existing,
    busy,
    advance: (ms: number) => (clock += ms),
    close: () => db.close(),
  }
}

function at(target: ScheduleTarget, overrides: Partial<Parameters<ScheduleStore['create']>[0]> = {}) {
  return {
    agentId: 'agent-a',
    originSessionId: 'origin-1',
    target,
    sessionId: target === 'this_session' ? 's-1' : null,
    message: 'check the PR',
    intervalMinutes: null,
    nextRunAt: 1_000_000,
    ...overrides,
  }
}

describe('this-session schedules', () => {
  test('a one-off sends its message into the session once, as the Scheduler', () => {
    const h = harness()
    const s = h.store.create(at('this_session'))

    expect(h.scheduler.tick()).toBe(1)

    expect(h.prompts).toEqual([
      { sessionId: 's-1', prompt: 'check the PR', author: SCHEDULER_AUTHOR, recordPrompt: false },
    ])
    expect(h.notes.map((n) => n.event)).toEqual(['sent'])
    expect(h.store.findById(s.id)?.status).toBe('done')
    expect(h.scheduler.tick()).toBe(0)
    h.close()
  })

  test('nothing fires before its time', () => {
    const h = harness()
    h.store.create(at('this_session', { nextRunAt: 1_000_000 + 10 * MIN }))

    expect(h.scheduler.tick()).toBe(0)
    h.advance(10 * MIN)
    expect(h.scheduler.tick()).toBe(1)
    h.close()
  })

  test('a repeat keeps running on its interval', () => {
    const h = harness()
    const s = h.store.create(at('this_session', { intervalMinutes: 5 }))

    h.scheduler.tick()
    h.advance(5 * MIN)
    h.scheduler.tick()

    expect(h.prompts).toHaveLength(2)
    expect(h.store.findById(s.id)).toMatchObject({ status: 'active', runCount: 2 })
    h.close()
  })

  test('a repeat that finds its session busy is skipped, not queued behind it', () => {
    const h = harness({ busy: ['s-1'] })
    const s = h.store.create(at('this_session', { intervalMinutes: 5 }))

    h.scheduler.tick()

    expect(h.prompts).toEqual([])
    expect(h.store.findById(s.id)).toMatchObject({
      status: 'active',
      lastError: 'skipped: the session was still busy',
    })
    h.close()
  })

  test('a schedule whose session has been deleted fails instead of firing forever', () => {
    const h = harness()
    const s = h.store.create(at('this_session', { sessionId: 'gone' }))
    h.scheduler.tick()

    expect(h.prompts).toEqual([])
    expect(h.store.findById(s.id)).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('no longer exists'),
    })
    h.close()
  })
})

describe('board sweep (agents_with_active_tasks)', () => {
  test('each agent with in-flight work gets one check-in listing its tasks', () => {
    const h = harness({
      tasks: [
        task('ROS-1', 'in_progress', 'agent-a', 'First'),
        task('ROS-2', 'in_review', 'agent-a', 'Second'),
        task('ROS-3', 'todo', 'agent-b'),
        task('ROS-4', 'in_progress', 'agent-b'),
        task('ROS-5', 'in_progress', null),
      ],
    })
    h.store.create(at('agents_with_active_tasks', { message: 'Report status.' }))

    h.scheduler.tick()

    expect(h.created.map((c) => c.agentId).sort()).toEqual(['agent-a', 'agent-b'])
    const forA = h.prompts.find((p) => p.sessionId === h.created.find((c) => c.agentId === 'agent-a')!.id)!
    expect(forA.author).toBe(SCHEDULER_AUTHOR)
    expect(forA.prompt).toBe(
      ['Report status.', '', 'Your tasks in progress or in review:', '- ROS-1 First [in_progress]', '- ROS-2 Second [in_review]'].join('\n'),
    )
    h.close()
  })

  test('agents with nothing in flight are not sent anything, and no session is opened for them', () => {
    const h = harness({ tasks: [task('ROS-3', 'todo', 'agent-b')] })
    h.store.create(at('agents_with_active_tasks'))

    h.scheduler.tick()

    expect(h.created).toEqual([])
    expect(h.prompts).toEqual([])
    h.close()
  })

  test('a repeat reuses each agent’s check-in session instead of opening a new one', () => {
    const h = harness({ tasks: [task('ROS-1', 'in_progress', 'agent-a')] })
    const s = h.store.create(at('agents_with_active_tasks', { intervalMinutes: 5 }))

    h.scheduler.tick()
    h.advance(5 * MIN)
    h.scheduler.tick()

    expect(h.created).toHaveLength(1)
    expect(h.prompts.map((p) => p.sessionId)).toEqual([h.created[0]!.id, h.created[0]!.id])
    expect(h.store.findById(s.id)?.checkSessions).toEqual({ 'agent-a': h.created[0]!.id })
    h.close()
  })

  test('a repeat skips an agent still busy in its check-in, and says so', () => {
    const h = harness({ tasks: [task('ROS-1', 'in_progress', 'agent-a')] })
    const s = h.store.create(at('agents_with_active_tasks', { intervalMinutes: 5 }))
    h.scheduler.tick()
    const sessionId = h.created[0]!.id
    h.prompts.length = 0

    h.busy.add(sessionId)
    h.advance(5 * MIN)
    h.scheduler.tick()

    expect(h.prompts).toEqual([])
    expect(h.store.findById(s.id)).toMatchObject({
      status: 'active',
      lastError: 'skipped 1 busy agent(s)',
    })
    h.close()
  })
})

describe('failure', () => {
  test('an error while firing is recorded on the schedule and the schedule keeps going', () => {
    const h = harness({ tasks: [task('ROS-1', 'in_progress', 'agent-a')], createFails: true })
    const s = h.store.create(at('agents_with_active_tasks', { intervalMinutes: 5 }))

    h.scheduler.tick()

    expect(h.store.findById(s.id)).toMatchObject({ status: 'active', lastError: 'no such agent' })
    h.close()
  })

  test('the check-in title is stable', () => {
    expect(CHECK_SESSION_TITLE).toBe('Scheduled check')
  })
})
