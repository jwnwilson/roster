import type { Agent, Task } from '../../../shared/types'
import type { Schedule, ScheduleStatus, ScheduleStore } from '../store/schedules'
import { failedNote, sentNote, skippedNote, type ScheduleNote } from './scheduleNotes'

/** How often the scheduler looks for due work. Fine enough for a five-minute floor. */
export const TICK_MS = 15_000

/** The author a scheduled message is recorded under, so it is not read as the person's own. */
export const SCHEDULER_AUTHOR = 'Scheduler'

/** The title of the check-in session a board sweep opens for an agent. */
export const CHECK_SESSION_TITLE = 'Scheduled check'

/** The parts of the session manager the scheduler drives. */
export interface SchedulerSessions {
  create(agentId: string, title?: string): { id: string }
  enqueue(
    sessionId: string,
    prompt: string,
    options?: { author?: string; recordPrompt?: boolean },
  ): void
  noteSchedule(sessionId: string, note: ScheduleNote): void
  hasSession(sessionId: string): boolean
  isRunning(sessionId: string): boolean
}

export interface SchedulerDeps {
  store: ScheduleStore
  sessions: SchedulerSessions
  tasks: { findAll(): Task[] }
  agents: { findById(id: string): Agent | null }
  now?: () => number
}

interface Outcome {
  status: ScheduleStatus
  error: string | null
  checkSessions?: Record<string, string>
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
          : this.deliverToActiveAgents(schedule)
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
      ...(outcome.checkSessions ? { checkSessions: outcome.checkSessions } : {}),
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

  /**
   * The board sweep: one check-in per agent that holds in-flight work.
   *
   * Each agent's check-in session is reused run to run. A repeat that finds
   * the agent still busy skips that agent rather than queueing behind it.
   */
  private deliverToActiveAgents(schedule: Schedule): Outcome {
    const byAgent = new Map<string, Task[]>()
    for (const task of this.deps.tasks.findAll()) {
      if (task.status !== 'in_progress' && task.status !== 'in_review') continue
      if (!task.assigneeId) continue
      byAgent.set(task.assigneeId, [...(byAgent.get(task.assigneeId) ?? []), task])
    }

    const checkSessions = { ...schedule.checkSessions }
    const recurring = schedule.intervalMinutes !== null
    const skipped: string[] = []

    for (const [agentId, tasks] of byAgent) {
      if (!this.deps.agents.findById(agentId)) continue

      let sessionId = checkSessions[agentId]
      if (!sessionId || !this.deps.sessions.hasSession(sessionId)) {
        sessionId = this.deps.sessions.create(agentId, CHECK_SESSION_TITLE).id
        checkSessions[agentId] = sessionId
      } else if (recurring && this.deps.sessions.isRunning(sessionId)) {
        this.deps.sessions.noteSchedule(
          sessionId,
          skippedNote(schedule, 'the check-in was still running'),
        )
        skipped.push(agentId)
        continue
      }

      this.deliver(sessionId, schedule, checkInPrompt(schedule.message, tasks))
    }

    return {
      status: 'active',
      error: skipped.length > 0 ? `skipped ${skipped.length} busy agent(s)` : null,
      checkSessions,
    }
  }
}

/** The message, followed by the work the agent is holding, so it knows what to report on. */
export function checkInPrompt(message: string, tasks: Task[]): string {
  const lines = tasks.map((task) => `- ${task.id} ${task.title} [${task.status}]`)
  return [message, '', 'Your tasks in progress or in review:', ...lines].join('\n')
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
