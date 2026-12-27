import type { Agent, Message, Task } from '../../../shared/types'
import type { SessionStore } from '../core/store/sessions'
import type { TaskStore } from '../core/store/tasks'
import {
  sweepStalls,
  type StallMemory,
  type StallPorts,
  type StallSession,
} from '../core/stallSweep'

/** How often the sweeper looks at the board. */
export const STALL_SWEEP_INTERVAL_MS = 5 * 60_000

/** The name Roster writes under when it posts to the board or nudges a session. */
export const ROSTER_AUTHOR = 'Roster'

/** The parts of the app the sweeper reads and writes, and no more. */
export interface StallSweepDeps {
  tasks: TaskStore
  sessions: SessionStore
  agents: { findById(id: string): Agent | null }
  /** The session manager, for whether a turn is running and for starting one. */
  runs: {
    isStreaming(sessionId: string): boolean
    enqueue(sessionId: string, prompt: string, options: { author: string }): void
  }
}

/**
 * The sweeper's ports, backed by the real stores.
 *
 * Roster's own notes on a task are marked system comments here, so the review
 * rule never mistakes one of its check-ins for a reviewer's comment.
 */
export function stallPorts(deps: StallSweepDeps): StallPorts {
  const { tasks, sessions, agents, runs } = deps

  return {
    watched: () =>
      tasks
        .findAll()
        .filter((task: Task) => task.status === 'in_progress' || task.status === 'in_review')
        .map((task) => ({ id: task.id, title: task.title, status: task.status, updatedAt: task.updatedAt })),

    comments: (taskId) =>
      tasks.comments(taskId).map((comment) => ({
        id: comment.id,
        author: comment.author,
        isSystem: comment.isSystem || comment.author === ROSTER_AUTHOR,
        createdAt: comment.createdAt,
      })),

    linkedSession: (taskId): StallSession | null => {
      const link = sessions.linksForTask(taskId)[0]
      if (!link) return null
      return {
        sessionId: link.sessionId,
        agentName: agents.findById(link.agentId)?.name ?? link.agentId,
        running: runs.isStreaming(link.sessionId),
        lastReplyAt: lastReplyAt(sessions.messages(link.sessionId)),
      }
    },

    nudge: (sessionId, text) => runs.enqueue(sessionId, text, { author: ROSTER_AUTHOR }),

    flag: (taskId, label, note) => {
      tasks.apply(taskId, { field: 'addLabel', value: label }, { name: ROSTER_AUTHOR, tone: 'agent' })
      tasks.comment(taskId, { author: ROSTER_AUTHOR, tone: 'agent', text: note })
    },
  }
}

/** When a session last produced output: an assistant's text or a tool call. */
function lastReplyAt(messages: Message[]): number | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message) continue
    if (message.kind === 'tool') return message.createdAt
    if (message.kind === 'text' && message.role === 'assistant') return message.createdAt
  }
  return null
}

/**
 * Runs the sweeper on a timer, in the main process.
 *
 * Memory lives here, so a restart forgets what it had nudged. That costs at
 * most one extra check-in per stalled task, which is the safe direction. The
 * timer is unref'd so it never keeps the app alive on its own.
 */
export function startStallSweeper(
  deps: StallSweepDeps,
  intervalMs: number = STALL_SWEEP_INTERVAL_MS,
): { sweepNow(): void; stop(): void } {
  const ports = stallPorts(deps)
  const memory = new Map<string, StallMemory>()

  const sweepNow = (): void => {
    try {
      sweepStalls(Date.now(), ports, memory)
    } catch (cause) {
      // A failed pass must not stop the next one; the board stays usable.
      process.stderr.write(`[stall-sweeper] ${cause instanceof Error ? cause.message : String(cause)}\n`)
    }
  }

  const timer = setInterval(sweepNow, intervalMs)
  timer.unref()

  return {
    sweepNow,
    stop: () => clearInterval(timer),
  }
}
