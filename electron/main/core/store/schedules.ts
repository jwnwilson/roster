import { randomUUID } from 'node:crypto'
import type { Db } from '../../db'

/**
 * Where a scheduled message lands.
 *
 * `this_session` writes into the session the agent scheduled it from, so the
 * agent picks up with the context it already has. `agents_with_active_tasks`
 * is the board sweep: every agent with a task in progress or in review gets
 * a check-in listing its work.
 */
export type ScheduleTarget = 'this_session' | 'agents_with_active_tasks'

export type ScheduleStatus = 'active' | 'done' | 'cancelled' | 'failed'

export interface Schedule {
  id: string
  /** The agent that created it. Only that agent may list or cancel it. */
  agentId: string
  target: ScheduleTarget
  /** The session that asked for it. Where its transcript notes go. */
  originSessionId: string
  /** The session a `this_session` schedule writes into; null otherwise. */
  sessionId: string | null
  message: string
  /** Null for a one-off. */
  intervalMinutes: number | null
  nextRunAt: number
  lastRunAt: number | null
  runCount: number
  status: ScheduleStatus
  lastError: string | null
  /**
   * For `agents_with_active_tasks`: the check-in session each agent was last
   * given, keyed by agent id. Reused run to run so a repeating sweep does not
   * open a new session every five minutes.
   */
  checkSessions: Record<string, string>
  createdAt: number
}

export interface NewSchedule {
  agentId: string
  originSessionId: string
  target: ScheduleTarget
  sessionId: string | null
  message: string
  intervalMinutes: number | null
  nextRunAt: number
}

export interface RunOutcome {
  at: number
  /** Null leaves the next run where it was; pair with status 'done' or 'failed'. */
  nextRunAt: number | null
  status: ScheduleStatus
  error: string | null
  checkSessions?: Record<string, string>
}

/** Recurring schedules repeat no faster than this. Keeps a sweep from spending the user's subscription. */
export const MIN_INTERVAL_MINUTES = 5

/** How far ahead a schedule may be set: thirty days. */
export const MAX_SCHEDULE_MINUTES = 60 * 24 * 30

/** Active schedules one agent may hold at once. */
export const MAX_ACTIVE_SCHEDULES_PER_AGENT = 20

interface ScheduleRow {
  id: string
  agent_id: string
  origin_session_id: string
  target: ScheduleTarget
  session_id: string | null
  message: string
  interval_minutes: number | null
  next_run_at: number
  last_run_at: number | null
  run_count: number
  status: ScheduleStatus
  last_error: string | null
  check_sessions: string
  created_at: number
}

/** Scheduled messages, persisted so they survive a restart. */
export class ScheduleStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: NewSchedule): Schedule {
    const id = randomUUID()
    this.db
      .prepare(
        `INSERT INTO schedules
           (id, agent_id, origin_session_id, target, session_id, message,
            interval_minutes, next_run_at, status, check_sessions, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', '{}', ?)`,
      )
      .run(
        id,
        input.agentId,
        input.originSessionId,
        input.target,
        input.sessionId,
        input.message,
        input.intervalMinutes,
        input.nextRunAt,
        this.now(),
      )
    const created = this.findById(id)
    if (!created) throw new Error('schedule vanished after insert')
    return created
  }

  findById(id: string): Schedule | null {
    const row = this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as
      | ScheduleRow
      | undefined
    return row ? toSchedule(row) : null
  }

  listActiveByAgent(agentId: string): Schedule[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM schedules WHERE agent_id = ? AND status = 'active' ORDER BY next_run_at, created_at",
      )
      .all(agentId) as ScheduleRow[]
    return rows.map(toSchedule)
  }

  countActiveByAgent(agentId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM schedules WHERE agent_id = ? AND status = 'active'")
      .get(agentId) as { n: number }
    return row.n
  }

  /** Active schedules whose first or next run has come due. */
  due(now: number): Schedule[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM schedules WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at, created_at",
      )
      .all(now) as ScheduleRow[]
    return rows.map(toSchedule)
  }

  recordRun(id: string, outcome: RunOutcome): void {
    this.db
      .prepare(
        `UPDATE schedules
            SET last_run_at   = ?,
                run_count     = run_count + 1,
                next_run_at   = COALESCE(?, next_run_at),
                status        = ?,
                last_error    = ?,
                check_sessions = COALESCE(?, check_sessions)
          WHERE id = ?`,
      )
      .run(
        outcome.at,
        outcome.nextRunAt,
        outcome.status,
        outcome.error,
        outcome.checkSessions ? JSON.stringify(outcome.checkSessions) : null,
        id,
      )
  }

  /** Cancels one of the agent's own active schedules. False when there was nothing to cancel. */
  cancel(id: string, agentId: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE schedules SET status = 'cancelled' WHERE id = ? AND agent_id = ? AND status = 'active'",
      )
      .run(id, agentId)
    return result.changes > 0
  }
}

function toSchedule(row: ScheduleRow): Schedule {
  return {
    id: row.id,
    agentId: row.agent_id,
    originSessionId: row.origin_session_id,
    target: row.target,
    sessionId: row.session_id,
    message: row.message,
    intervalMinutes: row.interval_minutes,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    runCount: row.run_count,
    status: row.status,
    lastError: row.last_error,
    checkSessions: JSON.parse(row.check_sessions) as Record<string, string>,
    createdAt: row.created_at,
  }
}
