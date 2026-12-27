import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { openDatabase, type Db } from '@main/core/db'
import { SessionStore } from '@main/core/store/sessions'
import { TaskStore } from '@main/core/store/tasks'
import { startStallSweeper, type StallSweepDeps } from '@main/desktop/stallSweep'
import { NEEDS_INPUT_LABEL, NO_SESSION_LABEL, STALL_IDLE_MS } from '@main/core/stallSweep'
import type { Agent } from '@shared/types'

const MIN = 60_000
const START = Date.UTC(2026, 11, 4, 12, 0, 0)

let db: Db
let sessions: SessionStore
let tasks: TaskStore
let enqueued: Array<{ sessionId: string; prompt: string; author: string }>
let running: Set<string>

const AGENT: Agent = {
  id: 'debugging',
  name: 'Debugging Agent',
  runner: 'claude',
  model: 'm',
  cwd: '/w',
  cwdLabel: '~/w',
  systemPrompt: '',
  skills: [],
  mcpServers: ['tasks'],
  hidden: false,
  status: 'idle',
}

function deps(): StallSweepDeps {
  return {
    tasks,
    sessions,
    agents: { findById: (id) => (id === AGENT.id ? AGENT : null) },
    runs: {
      isStreaming: (id) => running.has(id),
      enqueue: (sessionId, prompt, options) => enqueued.push({ sessionId, prompt, author: options.author }),
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: START })
  db = openDatabase(':memory:')
  sessions = new SessionStore(db)
  tasks = new TaskStore(db)
  enqueued = []
  running = new Set()
})

afterEach(() => {
  vi.useRealTimers()
})

/** A task in progress, linked to a session whose agent last replied at START. */
function linkedTask(status: 'in_progress' | 'in_review' = 'in_progress') {
  const task = tasks.create({ title: 'Work', description: '', priority: 'medium', projectId: null })
  tasks.apply(task.id, { field: 'status', value: status }, { name: 'Me', tone: 'you' })
  const session = sessions.create({ agentId: AGENT.id, title: 'Work', origin: 'you' })
  sessions.linkTask(session.id, task.id)
  sessions.append({ sessionId: session.id, kind: 'text', role: 'assistant', who: AGENT.name, text: 'On it.' } as never)
  return { task, session }
}

describe('the stall sweeper, on real stores', () => {
  test('nudges an idle linked session as Roster', () => {
    const { session } = linkedTask()
    vi.setSystemTime(START + STALL_IDLE_MS + MIN)

    startStallSweeper(deps(), 60 * MIN).sweepNow()

    expect(enqueued).toHaveLength(1)
    expect(enqueued[0]).toMatchObject({ sessionId: session.id, author: 'Roster' })
  })

  test('leaves a session that is running alone', () => {
    const { session } = linkedTask()
    running.add(session.id)
    vi.setSystemTime(START + STALL_IDLE_MS + MIN)

    startStallSweeper(deps(), 60 * MIN).sweepNow()

    expect(enqueued).toHaveLength(0)
  })

  test('flags a stalled task with no session, and says so on the board', () => {
    const task = tasks.create({ title: 'Loose', description: '', priority: 'medium', projectId: null })
    tasks.apply(task.id, { field: 'status', value: 'in_progress' }, { name: 'Me', tone: 'you' })
    vi.setSystemTime(START + STALL_IDLE_MS + MIN)

    startStallSweeper(deps(), 60 * MIN).sweepNow()

    const after = tasks.findById(task.id)
    expect(after?.labels).toContain(NO_SESSION_LABEL)
    expect(tasks.comments(task.id).some((c) => c.author === 'Roster')).toBe(true)
    // It never attaches a session itself.
    expect(sessions.linksForTask(task.id)).toHaveLength(0)
  })

  test("Roster's own flag note does not read as a reviewer comment", () => {
    const { task } = linkedTask('in_review')
    vi.setSystemTime(START + STALL_IDLE_MS + MIN)
    tasks.comment(task.id, { author: 'Roster', tone: 'agent', text: 'Roster: a note.' })

    startStallSweeper(deps(), 60 * MIN).sweepNow()

    expect(enqueued).toHaveLength(0)
  })

  test('a session that never answers is flagged for a person after the cap', () => {
    const { task } = linkedTask()
    const sweeper = startStallSweeper(deps(), 60 * MIN)

    for (let i = 0; i < 5; i += 1) {
      vi.setSystemTime(START + STALL_IDLE_MS + MIN + i * 31 * MIN)
      sweeper.sweepNow()
    }

    expect(enqueued).toHaveLength(3)
    expect(tasks.findById(task.id)?.labels).toContain(NEEDS_INPUT_LABEL)
  })

  test('runs on its interval, and stops when told', () => {
    const { session } = linkedTask()
    const sweeper = startStallSweeper(deps(), 5 * MIN)

    vi.setSystemTime(START + STALL_IDLE_MS + MIN)
    vi.advanceTimersByTime(5 * MIN)
    expect(enqueued.map((e) => e.sessionId)).toEqual([session.id])

    sweeper.stop()
    vi.setSystemTime(START + 10 * STALL_IDLE_MS)
    vi.advanceTimersByTime(60 * MIN)
    expect(enqueued).toHaveLength(1)
  })
})
