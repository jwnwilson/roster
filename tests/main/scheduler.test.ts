import { describe, expect, test } from 'vitest'
import { openDatabase } from '@main/core/db'
import { ScheduleStore, type ScheduleTarget } from '@main/core/store/schedules'
import { Scheduler, SCHEDULER_AUTHOR } from '@main/sessions/scheduler'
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
    projects: { findById: () => null },
    sessions: {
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
      taskSession: () => null,
      openTaskSession: () => ({ id: 'unused' }),
      restoreSession: () => undefined,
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
