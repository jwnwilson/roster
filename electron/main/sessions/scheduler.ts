import type { Agent, Project, Task, TaskSessionLink } from '../../../shared/types'
import type { Schedule, ScheduleStatus, ScheduleStore } from '../store/schedules'
import { failedNote, sentNote, skippedNote, type ScheduleNote } from './scheduleNotes'

/** How often the scheduler looks for due work. Fine enough for a five-minute floor. */
export const TICK_MS = 15_000

/** The author a scheduled message is recorded under, so it is not read as the person's own. */
export const SCHEDULER_AUTHOR = 'Scheduler'

/** The parts of the session manager the scheduler drives. */
export interface SchedulerSessions {
  enqueue(
    sessionId: string,
    prompt: string,
    options?: { author?: string; recordPrompt?: boolean },
  ): void
  noteSchedule(sessionId: string, note: ScheduleNote): void
  hasSession(sessionId: string): boolean
  isRunning(sessionId: string): boolean
  /**
   * The session an agent already holds on a task. `needsYou` is set while it
   * carries a "needs you" banner: it is waiting on the user, and the sweep
   * leaves it alone.
   */
  taskSession(
    taskId: string,
    agentId: string,
  ): { id: string; archived: boolean; needsYou: boolean } | null
  /** Opens a session on a task for an agent, filed under the task's project. */
  openTaskSession(agentId: string, task: Task): { id: string }
  /** Brings an archived session back, so a task being worked is never left unprompted. */
  restoreSession(sessionId: string): void
}

export interface SchedulerDeps {
  store: ScheduleStore
  sessions: SchedulerSessions
  tasks: { findAll(): Task[] }
  agents: { findById(id: string): Agent | null }
  projects: { findById(id: string): Project | null }
  /** Told when the sweep attaches a new session to a task, so the board can show it. */
  onAttached?: (link: TaskSessionLink) => void
  now?: () => number
}

interface Outcome {
  status: ScheduleStatus
  error: string | null
}

const MINUTE = 60_000

/**
 * Fires scheduled messages when they come due.
 *
 * Runs in the main process beside the session manager, because a turn can
 * only be started there. A schedule is a row: the scheduler finds the rows
 * that are due, delivers each one, and records when it next runs. Recurring
 * schedules are measured from the run that just happened, so a laptop asleep
 * for a day wakes to one catch-up run rather than a backlog of them.
 */
export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly now: () => number

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? Date.now
  }

  start(intervalMs = TICK_MS): void {
    if (this.timer) return
    this.timer = setInterval(() => this.tick(), intervalMs)
    // Never the reason the process stays alive.
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Fires everything due at this moment. Returns how many schedules ran. */
  tick(): number {
    const now = this.now()
    const due = this.deps.store.due(now)
    for (const schedule of due) this.fire(schedule, now)
    return due.length
  }

  private fire(schedule: Schedule, now: number): void {
    const interval = schedule.intervalMinutes
    const nextRunAt = interval === null ? null : now + interval * MINUTE

    let outcome: Outcome
    try {
      outcome =
        schedule.target === 'this_session'
          ? this.deliverToSession(schedule, interval !== null)
          : this.deliverToActiveTasks(schedule, now)
    } catch (cause) {
      outcome = { status: 'active', error: messageOf(cause) }
    }

    // A one-off that has run is done; a failed run with nowhere to go is failed.
    const status: ScheduleStatus =
      outcome.status === 'failed' ? 'failed' : nextRunAt === null ? 'done' : 'active'

    this.deps.store.recordRun(schedule.id, {
      at: now,
      nextRunAt: status === 'active' ? nextRunAt : null,
      status,
      error: outcome.error,
    })

    // A failure is written where the person will look for it: the session
    // that asked for the schedule, which may differ from the one it targeted.
    if (status === 'failed' && outcome.error) {
      this.deps.sessions.noteSchedule(schedule.originSessionId, failedNote(schedule, outcome.error))
    }
  }

  private deliverToSession(schedule: Schedule, recurring: boolean): Outcome {
    const sessionId = schedule.sessionId
    if (!sessionId || !this.deps.sessions.hasSession(sessionId)) {
      return {
        status: 'failed',
        error: 'the session this was scheduled from no longer exists',
      }
    }

    // A repeat that lands on a busy session is skipped, not queued: queued
    // repeats pile up behind a long turn and then all arrive at once.
    if (recurring && this.deps.sessions.isRunning(sessionId)) {
      const reason = 'the session was still busy'
      this.deps.sessions.noteSchedule(sessionId, skippedNote(schedule, reason))
      return { status: 'active', error: `skipped: ${reason}` }
    }

    this.deliver(sessionId, schedule, schedule.message)
    return { status: 'active', error: null }
  }

  /**
   * The board sweep: every task in progress or in review is prompted in its
   * own session, so the work moves or the blocker gets written down.
   *
   * A task that already has a session is prompted there. A task without one
   * gets a new session, opened with its owner (see ownerOf). A task with no
   * owner at all is reported on the schedule rather than guessed at.
   */
  private deliverToActiveTasks(schedule: Schedule, now: number): Outcome {
    const recurring = schedule.intervalMinutes !== null
    const busy: string[] = []
    const unowned: string[] = []
    const failed: string[] = []
    const waiting: string[] = []
    let prompted = 0

    for (const task of this.deps.tasks.findAll()) {
      if (task.status !== 'in_progress' && task.status !== 'in_review') continue

      const agentId = this.ownerOf(task)
      if (!agentId) {
        unowned.push(task.id)
        continue
      }

      // A session waiting on the user is not prompted and not replaced; the
      // user answers it first, and the sweep picks the task up afterwards.
      if (this.deps.sessions.taskSession(task.id, agentId)?.needsYou) {
        waiting.push(task.id)
        continue
      }

      // One task's failure must not stop the rest from being prompted.
      let sessionId: string
      try {
        sessionId = this.sessionFor(task, agentId, now)
      } catch (cause) {
        failed.push(`${task.id} (${messageOf(cause)})`)
        continue
      }
      if (recurring && this.deps.sessions.isRunning(sessionId)) {
        busy.push(task.id)
        this.deps.sessions.noteSchedule(sessionId, skippedNote(schedule, 'the session was still busy'))
        continue
      }

      this.deliver(sessionId, schedule, progressPrompt(schedule.message, task))
      prompted += 1
    }

    const reported: string[] = []
    if (waiting.length > 0) reported.push(`waiting on you: ${waiting.join(', ')}`)
    if (busy.length > 0) reported.push(`skipped ${busy.length} busy (${busy.join(', ')})`)
    if (unowned.length > 0) {
      reported.push(`no owner, so not prompted: ${unowned.join(', ')}`)
    }
    if (failed.length > 0) reported.push(`could not open a session for ${failed.join(', ')}`)
    return {
      status: 'active',
      error: reported.length > 0 ? `prompted ${prompted}; ${reported.join('; ')}` : null,
    }
  }

  /**
   * Who takes a task's session: the default agent of its project, or failing
   * that the task's assignee. Null when neither exists or the agent is gone.
   *
   * The project default comes first, so a project can route its work to one
   * agent. An assignee who is not that agent keeps any session they already
   * hold, but the sweep prompts the default agent's session.
   */
  private ownerOf(task: Task): string | null {
    const projectDefault = task.projectId
      ? this.deps.projects.findById(task.projectId)?.defaultAgentId ?? null
      : null
    const candidate = projectDefault ?? task.assigneeId
    return candidate && this.deps.agents.findById(candidate) ? candidate : null
  }

  /** The session the owner holds on the task, opened and linked if there is none yet. */
  private sessionFor(task: Task, agentId: string, now: number): string {
    const existing = this.deps.sessions.taskSession(task.id, agentId)
    if (existing) {
      if (existing.archived) this.deps.sessions.restoreSession(existing.id)
      return existing.id
    }

    const opened = this.deps.sessions.openTaskSession(agentId, task)
    this.deps.onAttached?.({ taskId: task.id, agentId, sessionId: opened.id, createdAt: now })
    return opened.id
  }

  /**
   * Hands a message to a session and says so in its transcript.
   *
   * The note carries the text, so the prompt is recorded once — as the note —
   * rather than again as a user message. Attributed to the scheduler, so it
   * is never read as the person's own words.
   */
  private deliver(sessionId: string, schedule: Schedule, prompt: string): void {
    this.deps.sessions.noteSchedule(sessionId, sentNote(schedule, prompt))
    this.deps.sessions.enqueue(sessionId, prompt, {
      author: SCHEDULER_AUTHOR,
      recordPrompt: false,
    })
  }
}

/**
 * What a task's session is asked to do: the sweep's message, then the task,
 * then what is expected of it in its current column.
 */
export function progressPrompt(message: string, task: Task): string {
  const expectation =
    task.status === 'in_review'
      ? 'It is In Review. Check the review and continue useful work. Do not approve or merge: review gates remain in force.'
      : 'It is In Progress. Make progress if you can: continue the work. If you are blocked, leave a comment with the blocker or the next step, and update the status.'
  return [message, '', `${task.id} — ${task.title} [${task.status}]`, expectation].join('\n')
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
