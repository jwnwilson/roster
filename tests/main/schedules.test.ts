import { afterEach, describe, expect, test } from 'vitest'
import { openDatabase, type Db } from '@main/core/db'
import { ScheduleStore } from '@main/core/store/schedules'

/** Scheduled messages: the table, and what it means for a schedule to be due. */

let db: Db | null = null

afterEach(() => {
  db?.close()
  db = null
})

function store(now = 1_000_000): ScheduleStore {
  db = openDatabase(':memory:')
  return new ScheduleStore(db, () => now)
}

const BASE = {
  agentId: 'agent-a',
  originSessionId: 'session-1',
  target: 'this_session' as const,
  sessionId: 'session-1',
  message: 'check the PR',
  intervalMinutes: null,
}

describe('ScheduleStore', () => {
  test('a new schedule is active, unrun, and carries its first run time', () => {
    const s = store()
    const created = s.create({ ...BASE, nextRunAt: 5_000 })

    expect(created).toMatchObject({
      agentId: 'agent-a',
      originSessionId: 'session-1',
      target: 'this_session',
      sessionId: 'session-1',
      status: 'active',
      nextRunAt: 5_000,
      runCount: 0,
      lastRunAt: null,
      intervalMinutes: null,
      checkSessions: {},
      createdAt: 1_000_000,
    })
  })

  test('due returns only active schedules whose run time has arrived', () => {
    const s = store()
    const early = s.create({ ...BASE, nextRunAt: 100 })
    s.create({ ...BASE, nextRunAt: 9_000 })

    expect(s.due(500).map((x) => x.id)).toEqual([early.id])
  })

  test('a one-off that has run is done and never due again', () => {
    const s = store()
    const once = s.create({ ...BASE, nextRunAt: 100 })

    s.recordRun(once.id, { at: 200, nextRunAt: null, status: 'done', error: null })

    expect(s.findById(once.id)).toMatchObject({ status: 'done', runCount: 1, lastRunAt: 200 })
    expect(s.due(10_000)).toEqual([])
  })

  test('a recurring run moves the next run forward and keeps the schedule active', () => {
    const s = store()
    const repeat = s.create({ ...BASE, intervalMinutes: 5, nextRunAt: 100 })

    s.recordRun(repeat.id, { at: 100, nextRunAt: 400, status: 'active', error: null })

    expect(s.findById(repeat.id)).toMatchObject({ status: 'active', nextRunAt: 400, runCount: 1 })
    expect(s.due(399)).toEqual([])
    expect(s.due(400).map((x) => x.id)).toEqual([repeat.id])
  })

  test('check-in sessions are stored per agent and read back', () => {
    const s = store()
    const sweep = s.create({ ...BASE, target: 'agents_with_active_tasks', sessionId: null, nextRunAt: 100 })

    s.recordRun(sweep.id, {
      at: 100,
      nextRunAt: null,
      status: 'done',
      error: null,
      checkSessions: { 'agent-b': 'session-b' },
    })

    expect(s.findById(sweep.id)?.checkSessions).toEqual({ 'agent-b': 'session-b' })
  })

  test('only the agent that created a schedule can cancel it', () => {
    const s = store()
    const mine = s.create({ ...BASE, nextRunAt: 100 })

    expect(s.cancel(mine.id, 'someone-else')).toBe(false)
    expect(s.cancel(mine.id, 'agent-a')).toBe(true)
    expect(s.findById(mine.id)?.status).toBe('cancelled')
    expect(s.cancel(mine.id, 'agent-a')).toBe(false)
  })

  test('active counts and lists exclude finished and cancelled schedules', () => {
    const s = store()
    const a = s.create({ ...BASE, nextRunAt: 100 })
    s.create({ ...BASE, nextRunAt: 200 })
    const gone = s.create({ ...BASE, nextRunAt: 300 })
    s.cancel(gone.id, 'agent-a')

    expect(s.countActiveByAgent('agent-a')).toBe(2)
    expect(s.listActiveByAgent('agent-a').map((x) => x.id)).toContain(a.id)
    expect(s.listActiveByAgent('agent-a')).toHaveLength(2)
    expect(s.listActiveByAgent('agent-b')).toEqual([])
  })
})
