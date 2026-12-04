import { describe, expect, test } from 'vitest'
import {
  MAX_UNANSWERED_NUDGES,
  NEEDS_INPUT_LABEL,
  NO_SESSION_LABEL,
  NUDGE_COOLDOWN_MS,
  sweepStalls,
  type StallComment,
  type StallMemory,
  type StallPorts,
  type StallSession,
  type StallTask,
} from '@main/core/stallSweep'

const MIN = 60_000
const NOW = 10_000_000_000

/** A small fake board the sweeper reads and writes through its ports. */
function board(init: {
  task?: Partial<StallTask>
  comments?: StallComment[]
  session?: StallSession | null
}) {
  const task: StallTask = {
    id: 'ROS-1',
    title: 'Work',
    status: 'in_progress',
    updatedAt: NOW - 60 * MIN,
    ...init.task,
  }
  let session = init.session === undefined ? null : init.session
  let comments = init.comments ?? []
  const nudges: Array<{ sessionId: string; text: string }> = []
  const flags: Array<{ taskId: string; label: string }> = []

  const ports: StallPorts = {
    watched: () => [task],
    comments: () => comments,
    linkedSession: () => session,
    nudge: (sessionId, text) => nudges.push({ sessionId, text }),
    flag: (taskId, label) => flags.push({ taskId, label }),
  }

  return {
    ports,
    nudges,
    flags,
    task,
    setSession: (next: StallSession | null) => (session = next),
    setComments: (next: StallComment[]) => (comments = next),
  }
}

const idleSession = (overrides: Partial<StallSession> = {}): StallSession => ({
  sessionId: 's1',
  agentName: 'Debugging Agent',
  running: false,
  lastReplyAt: NOW - 60 * MIN,
  ...overrides,
})

describe('stall sweeper: in progress with a linked session', () => {
  test('does nothing while the task is recently active', () => {
    const b = board({ task: { updatedAt: NOW - 5 * MIN }, session: idleSession({ lastReplyAt: NOW - 5 * MIN }) })

    const actions = sweepStalls(NOW, b.ports, new Map())

    expect(actions).toEqual([])
    expect(b.nudges).toHaveLength(0)
  })

  test('nudges the session once after the idle threshold', () => {
    const b = board({ session: idleSession() })
    const memory = new Map<string, StallMemory>()

    sweepStalls(NOW, b.ports, memory)

    expect(b.nudges).toHaveLength(1)
    expect(b.nudges[0]?.sessionId).toBe('s1')
    expect(memory.get('ROS-1')?.nudges).toBe(1)
  })

  test('a running session is left alone', () => {
    const b = board({ session: idleSession({ running: true }) })

    sweepStalls(NOW, b.ports, new Map())

    expect(b.nudges).toHaveLength(0)
  })

  test('no second nudge inside the cooldown, and no work at all when nothing changed', () => {
    const b = board({ session: idleSession() })
    const memory = new Map<string, StallMemory>()

    sweepStalls(NOW, b.ports, memory)
    sweepStalls(NOW + 5 * MIN, b.ports, memory)

    expect(b.nudges).toHaveLength(1)
  })

  test('nudges again once the cooldown has passed and the session is still silent', () => {
    const b = board({ session: idleSession() })
    const memory = new Map<string, StallMemory>()

    sweepStalls(NOW, b.ports, memory)
    sweepStalls(NOW + NUDGE_COOLDOWN_MS + MIN, b.ports, memory)

    expect(b.nudges).toHaveLength(2)
  })

  test('after the nudge cap it raises needs-input once, and does not keep nudging', () => {
    const b = board({ session: idleSession() })
    const memory = new Map<string, StallMemory>()

    for (let i = 0; i < MAX_UNANSWERED_NUDGES + 3; i += 1) {
      sweepStalls(NOW + i * (NUDGE_COOLDOWN_MS + MIN), b.ports, memory)
    }

    expect(b.nudges).toHaveLength(MAX_UNANSWERED_NUDGES)
    expect(b.flags).toEqual([{ taskId: 'ROS-1', label: NEEDS_INPUT_LABEL }])
  })

  test('a reply from the session resets the count, so it can be nudged again later', () => {
    const b = board({ session: idleSession() })
    const memory = new Map<string, StallMemory>()

    sweepStalls(NOW, b.ports, memory)
    // The agent answers after the first nudge.
    b.setSession(idleSession({ lastReplyAt: NOW + 2 * MIN }))
    sweepStalls(NOW + 40 * MIN, b.ports, memory)

    // The reply starts a new episode: this nudge is the first of it, not the
    // second of the old one, so the cap is not used up by the old episode.
    expect(b.nudges).toHaveLength(2)
    expect(memory.get('ROS-1')?.nudges).toBe(1)
  })
})

describe('stall sweeper: in review', () => {
  const reviewComment = (createdAt: number): StallComment => ({
    id: 'c-review',
    author: 'Review Agent',
    isSystem: false,
    createdAt,
  })

  test('nudges the owner when a reviewer has commented since the owner last replied', () => {
    const b = board({
      task: { status: 'in_review', updatedAt: NOW - 60 * MIN },
      session: idleSession({ lastReplyAt: NOW - 50 * MIN }),
      comments: [reviewComment(NOW - 20 * MIN)],
    })

    sweepStalls(NOW, b.ports, new Map())

    expect(b.nudges).toHaveLength(1)
  })

  test('does not nudge when the owner has already answered the reviewer', () => {
    const b = board({
      task: { status: 'in_review', updatedAt: NOW - 60 * MIN },
      session: idleSession({ lastReplyAt: NOW - 10 * MIN }),
      comments: [
        reviewComment(NOW - 20 * MIN),
        { id: 'c-owner', author: 'Debugging Agent', isSystem: false, createdAt: NOW - 10 * MIN },
      ],
    })

    sweepStalls(NOW, b.ports, new Map())

    expect(b.nudges).toHaveLength(0)
  })

  test('nudges for a given reviewer comment only once', () => {
    const b = board({
      task: { status: 'in_review', updatedAt: NOW - 60 * MIN },
      session: idleSession({ lastReplyAt: NOW - 50 * MIN }),
      comments: [reviewComment(NOW - 20 * MIN)],
    })
    const memory = new Map<string, StallMemory>()

    sweepStalls(NOW, b.ports, memory)
    sweepStalls(NOW + NUDGE_COOLDOWN_MS + MIN, b.ports, memory)

    expect(b.nudges).toHaveLength(1)
  })
})

describe('stall sweeper: no linked session', () => {
  test('alerts the user once per stall, and never attaches a session', () => {
    const b = board({ session: null })
    const memory = new Map<string, StallMemory>()

    sweepStalls(NOW, b.ports, memory)
    sweepStalls(NOW + 2 * NUDGE_COOLDOWN_MS, b.ports, memory)

    expect(b.flags).toEqual([{ taskId: 'ROS-1', label: NO_SESSION_LABEL }])
    expect(b.nudges).toHaveLength(0)
  })

  test('does not alert a task that is only recently touched', () => {
    const b = board({ task: { updatedAt: NOW - 2 * MIN }, session: null })

    sweepStalls(NOW, b.ports, new Map())

    expect(b.flags).toHaveLength(0)
  })
})

describe('stall sweeper: tasks it does not watch', () => {
  test('ignores tasks outside in progress and in review', () => {
    const b = board({ task: { status: 'todo' }, session: idleSession() })

    sweepStalls(NOW, b.ports, new Map())

    expect(b.nudges).toHaveLength(0)
  })
})
