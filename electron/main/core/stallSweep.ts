/**
 * The stall sweeper's rules, with no Electron and no stores in sight.
 *
 * Every read and every write goes through StallPorts, so the rules can be
 * exercised against a fake board and the Electron adapter stays a thin layer
 * of wiring (see desktop/stallSweep.ts).
 *
 * The sweeper never attaches a session to a task. It only nudges the session
 * a task already has, and it only alerts a person about a task that has none.
 */

/** A task idle this long, with no reply from its session, counts as stalled. */
export const STALL_IDLE_MS = 30 * 60_000

/** The least time between two nudges to the same task. */
export const NUDGE_COOLDOWN_MS = 30 * 60_000

/** After this many unanswered nudges the task is flagged for a person. */
export const MAX_UNANSWERED_NUDGES = 3

export const NEEDS_INPUT_LABEL = 'needs-input'
export const NO_SESSION_LABEL = 'no-session'

export interface StallTask {
  id: string
  title: string
  status: string
  updatedAt: number
}

export interface StallComment {
  id: string
  author: string
  isSystem: boolean
  createdAt: number
}

export interface StallSession {
  sessionId: string
  /** The name the session's agent goes by on the board, to tell its comments from others'. */
  agentName: string
  /** A turn is in flight right now. A running session is never stalled. */
  running: boolean
  /** When the session last produced output, or null if it never has. */
  lastReplyAt: number | null
}

export interface StallPorts {
  /** Tasks the sweeper looks at: in progress or in review. */
  watched(): StallTask[]
  comments(taskId: string): StallComment[]
  /** The session a task is linked to, if any. */
  linkedSession(taskId: string): StallSession | null
  /** Sends the session a check-in, which starts its turn. */
  nudge(sessionId: string, text: string): void
  /** Puts a label on the task and leaves a note on it saying why. */
  flag(taskId: string, label: string, note: string): void
}

/**
 * What the sweeper remembers about one task between sweeps.
 *
 * Held by the caller, so a process that restarts starts fresh. That costs at
 * most one extra check-in per stalled task, which is the safe direction.
 */
export interface StallMemory {
  /** The state seen at the last sweep. An unchanged state inside the cooldown is skipped. */
  fingerprint: string
  nudges: number
  lastNudgeAt: number | null
  /** The reviewer comment a review nudge was already sent for. */
  nudgedCommentId: string | null
  /** A flag for a person has been raised and not yet answered. */
  flagged: boolean
}

export type StallAction =
  | { kind: 'nudge'; taskId: string; reason: 'idle' | 'review' }
  | { kind: 'flag'; taskId: string; label: string }

const WATCHED_STATUSES = new Set(['in_progress', 'in_review'])

function blankMemory(): StallMemory {
  return { fingerprint: '', nudges: 0, lastNudgeAt: null, nudgedCommentId: null, flagged: false }
}

/**
 * One pass over the board. Returns what it did, so the caller can log it and
 * tests can assert on it. `memory` is updated in place.
 */
export function sweepStalls(
  now: number,
  ports: StallPorts,
  memory: Map<string, StallMemory>,
): StallAction[] {
  const actions: StallAction[] = []

  for (const task of ports.watched()) {
    if (!WATCHED_STATUSES.has(task.status)) continue

    const session = ports.linkedSession(task.id)
    const comments = ports.comments(task.id)
    const last = comments.at(-1)
    const fingerprint = [
      task.status,
      session?.sessionId ?? '',
      session?.running ?? false,
      task.updatedAt,
      session?.lastReplyAt ?? 0,
      comments.length,
      last?.id ?? '',
    ].join('|')

    const previous = memory.get(task.id) ?? blankMemory()

    // A busy session is working, not stalled.
    if (session?.running) {
      memory.set(task.id, { ...previous, fingerprint })
      continue
    }

    // Nothing has changed since the last check, and the cooldown has not run out.
    const inCooldown = previous.lastNudgeAt !== null && now - previous.lastNudgeAt < NUDGE_COOLDOWN_MS
    if (fingerprint === previous.fingerprint && inCooldown) continue

    // A reply from the session since our last nudge ends that episode, so the
    // count starts again from zero.
    const answered =
      session !== null &&
      previous.lastNudgeAt !== null &&
      session.lastReplyAt !== null &&
      session.lastReplyAt > previous.lastNudgeAt
    const state: StallMemory = answered
      ? { ...previous, nudges: 0, flagged: false, lastNudgeAt: null }
      : previous

    const cooled = state.lastNudgeAt === null || now - state.lastNudgeAt >= NUDGE_COOLDOWN_MS
    const idleSince = Math.max(task.updatedAt, session?.lastReplyAt ?? 0)
    const idle = now - idleSince >= STALL_IDLE_MS

    let next = state

    if (session === null) {
      if (idle && !state.flagged) {
        ports.flag(
          task.id,
          NO_SESSION_LABEL,
          'Roster: this task has no session linked to it and has been idle. ' +
            'Link a session to it, move it to todo, or leave it as it is.',
        )
        actions.push({ kind: 'flag', taskId: task.id, label: NO_SESSION_LABEL })
        next = { ...state, flagged: true }
      }
    } else if (task.status === 'in_review') {
      const ownerLast = comments
        .filter((c) => !c.isSystem && c.author === session.agentName)
        .at(-1)?.createdAt ?? 0
      const reviewer = comments
        .filter((c) => !c.isSystem && c.author !== session.agentName)
        .at(-1)

      if (reviewer && reviewer.createdAt > ownerLast && reviewer.id !== state.nudgedCommentId && cooled) {
        ports.nudge(
          session.sessionId,
          `${reviewer.author} commented on this task after your last reply. ` +
            'Reply with comment_on_task, then unlink_session if you are finished with it.',
        )
        actions.push({ kind: 'nudge', taskId: task.id, reason: 'review' })
        next = { ...state, nudgedCommentId: reviewer.id, lastNudgeAt: now }
      }
    } else if (idle) {
      if (state.nudges >= MAX_UNANSWERED_NUDGES) {
        if (!state.flagged) {
          ports.flag(
            task.id,
            NEEDS_INPUT_LABEL,
            `Roster: ${MAX_UNANSWERED_NUDGES} check-ins to this task's session went unanswered. ` +
              'It needs input from a person.',
          )
          actions.push({ kind: 'flag', taskId: task.id, label: NEEDS_INPUT_LABEL })
          next = { ...state, flagged: true }
        }
      } else if (cooled) {
        ports.nudge(
          session.sessionId,
          'Roster check-in: this task has been idle. If you are still on it, post a progress ' +
            'comment with comment_on_task. If you are blocked, say what you need. If you are ' +
            'finished, move it on and unlink_session.',
        )
        actions.push({ kind: 'nudge', taskId: task.id, reason: 'idle' })
        next = { ...state, nudges: state.nudges + 1, lastNudgeAt: now }
      }
    }

    memory.set(task.id, { ...next, fingerprint })
  }

  return actions
}
