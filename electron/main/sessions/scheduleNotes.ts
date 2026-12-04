import type { ScheduleEvent } from '../../../shared/types'
import type { Schedule } from '../store/schedules'

/**
 * What a scheduled message writes into a session's transcript.
 *
 * Kept as plain data so the schedule tools and the scheduler write the same
 * wording, and so a test can read it without a session manager.
 */
export interface ScheduleNote {
  event: ScheduleEvent
  scheduleId: string
  /** Markdown. */
  text: string
}

/** How often a schedule fires, in words. */
export function cadenceOf(schedule: Pick<Schedule, 'intervalMinutes'>): string {
  return schedule.intervalMinutes ? `every ${schedule.intervalMinutes} min` : 'once'
}

/** A time as the person reads it: local, short. */
export function clockOf(ms: number): string {
  return new Date(ms).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })
}

export function scheduledNote(schedule: Schedule): ScheduleNote {
  const where =
    schedule.target === 'this_session'
      ? 'this session'
      : 'every agent with a task in progress or in review'
  return {
    event: 'scheduled',
    scheduleId: schedule.id,
    text: `${cadenceOf(schedule)}, first run ${clockOf(schedule.nextRunAt)}, to ${where}.\n\n${schedule.message}`,
  }
}

export function cancelledNote(scheduleId: string): ScheduleNote {
  return { event: 'cancelled', scheduleId, text: 'Cancelled by the agent. It will not run again.' }
}

export function sentNote(schedule: Schedule, prompt: string): ScheduleNote {
  return {
    event: 'sent',
    scheduleId: schedule.id,
    text: `Run ${schedule.runCount + 1}, sent to the agent:\n\n${prompt}`,
  }
}

export function skippedNote(schedule: Schedule, reason: string): ScheduleNote {
  return {
    event: 'skipped',
    scheduleId: schedule.id,
    text: `Run ${schedule.runCount + 1} skipped: ${reason}.`,
  }
}

export function failedNote(schedule: Schedule, reason: string): ScheduleNote {
  return {
    event: 'failed',
    scheduleId: schedule.id,
    text: `Could not run: ${reason}. The schedule has stopped.`,
  }
}
