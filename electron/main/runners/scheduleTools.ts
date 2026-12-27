import { z } from 'zod'
import { SCHEDULE_SERVER } from '../../../shared/mcp'
import {
  MAX_SCHEDULE_MINUTES,
  MIN_INTERVAL_MINUTES,
  type Schedule,
  type ScheduleTarget,
} from '../core/store/schedules'

/**
 * Scheduled messages, as an agent sees them.
 *
 * Bound to one agent and one session when the session manager builds it, so
 * an agent can only ever schedule into its own session, and can only list or
 * cancel its own schedules. Nothing an agent passes in can reach another's.
 */
export interface ScheduleTools {
  /** Creates a schedule. Throws with a message an agent can act on when refused. */
  create(input: {
    target: ScheduleTarget
    message: string
    startAt: number
    intervalMinutes: number | null
  }): Schedule
  list(): Schedule[]
  /** True when the schedule was the caller's and was active. */
  cancel(id: string): boolean
}

/**
 * Every tool this server registers, as the SDK namespaces them.
 *
 * Exported so the runner's allowlist cannot drift from what is registered: a
 * missing name blocks on the approval gate forever, with no error.
 */
export const SCHEDULE_TOOL_NAMES = [
  'mcp__schedule__schedule_message',
  'mcp__schedule__list_schedules',
  'mcp__schedule__cancel_schedule',
] as const

const TARGETS = ['this_session', 'agents_with_active_tasks'] as const

type ToolFactory = typeof import('@anthropic-ai/claude-agent-sdk').tool

const text = (body: string, isError = false) => ({
  content: [{ type: 'text' as const, text: body }],
  ...(isError ? { isError: true } : {}),
})

const MINUTE = 60_000

/**
 * The tool definitions, given a factory to build them with.
 *
 * `now` is injectable so the timing rules can be tested without a clock.
 */
export function buildScheduleTools(
  tools: ScheduleTools,
  tool: ToolFactory,
  now: () => number = Date.now,
) {
  const scheduleMessage = tool(
    'schedule_message',
    [
      'Send a message to yourself later, or on a repeat, without waiting for a person.',
      'Use it to check on something you are waiting for: a CI run, a PR review, another agent’s handoff, a deploy.',
      'Set delay_minutes or at for the first run, and every_minutes to repeat (minimum 5).',
      'Each run arrives as a message in the session you scheduled it from, so you keep your context.',
      'Use target "agents_with_active_tasks" to nudge every agent that has a task in progress or in review; each gets a check-in listing its tasks.',
      'Keep schedules tight: stop a repeat with cancel_schedule once what you were watching is finished.',
    ].join(' '),
    {
      message: z
        .string()
        .min(1)
        .describe(
          'What to send when it fires, written as an instruction to the agent, e.g. "Check whether PR #12 has merged. If it has, mark ROS-7 done; if not, say what is blocking it."',
        ),
      target: z
        .enum(TARGETS)
        .optional()
        .describe(
          'this_session (default) sends to the session you are in now. agents_with_active_tasks sends a check-in to every agent with a task in progress or in review.',
        ),
      delay_minutes: z
        .number()
        .int()
        .min(0)
        .max(MAX_SCHEDULE_MINUTES)
        .optional()
        .describe('Minutes from now until the first run.'),
      at: z
        .string()
        .optional()
        .describe('When the first run happens, as an ISO 8601 time with offset, e.g. 2026-05-01T09:00:00+01:00. Use instead of delay_minutes.'),
      every_minutes: z
        .number()
        .int()
        .min(MIN_INTERVAL_MINUTES)
        .max(MAX_SCHEDULE_MINUTES)
        .optional()
        .describe(`Repeat every N minutes, at least ${MIN_INTERVAL_MINUTES}. Leave out for a one-off.`),
    },
    async (args) => {
      const target: ScheduleTarget = args.target ?? 'this_session'
      const timing = resolveStart(args, now())
      if ('error' in timing) return text(timing.error, true)

      try {
        const schedule = tools.create({
          target,
          message: args.message,
          startAt: timing.startAt,
          intervalMinutes: args.every_minutes ?? null,
        })
        const when = new Date(schedule.nextRunAt).toISOString()
        const repeat = schedule.intervalMinutes
          ? `, then every ${schedule.intervalMinutes} minutes`
          : ', once'
        const where =
          target === 'this_session'
            ? 'into this session'
            : 'to every agent with a task in progress or in review'
        return text(
          `Scheduled ${schedule.id} for ${when}${repeat}, ${where}. Cancel it with cancel_schedule.`,
        )
      } catch (cause) {
        return text(messageOf(cause), true)
      }
    },
  )

  const listSchedules = tool(
    'list_schedules',
    'List your active scheduled messages, with when each next runs. Use it before scheduling a duplicate.',
    {},
    async () => {
      const active = tools.list()
      if (active.length === 0) return text('You have no active schedules.')
      const lines = active.map((schedule) => {
        const repeat = schedule.intervalMinutes ? `every ${schedule.intervalMinutes} min` : 'once'
        const last = schedule.lastError ? ` Last run: ${schedule.lastError}.` : ''
        return `- ${schedule.id} · ${schedule.target} · ${repeat} · next ${new Date(schedule.nextRunAt).toISOString()} · runs ${schedule.runCount}.${last} "${schedule.message}"`
      })
      return text(lines.join('\n'))
    },
  )

  const cancelSchedule = tool(
    'cancel_schedule',
    'Stop one of your active scheduled messages. It will not fire again.',
    {
      id: z.string().min(1).describe('The schedule id, as returned by schedule_message or list_schedules.'),
    },
    async (args) => {
      return tools.cancel(args.id)
        ? text(`Cancelled ${args.id}.`)
        : text(`No active schedule "${args.id}" belongs to you.`, true)
    },
  )

  return [scheduleMessage, listSchedules, cancelSchedule]
}

/**
 * The first run time the arguments ask for, or why they cannot be honoured.
 *
 * Exactly one way to say when: `at` or `delay_minutes`. Neither means now,
 * which for a repeat is the first run and for a one-off is "send it straight
 * away". Both at once is refused rather than guessed.
 */
export function resolveStart(
  args: { at?: string | undefined; delay_minutes?: number | undefined; every_minutes?: number | undefined },
  nowMs: number,
): { startAt: number } | { error: string } {
  if (args.at !== undefined && args.delay_minutes !== undefined) {
    return { error: 'Give either at or delay_minutes, not both.' }
  }

  if (args.at !== undefined) {
    const startAt = Date.parse(args.at)
    if (Number.isNaN(startAt)) {
      return { error: `"${args.at}" is not an ISO 8601 time. Try 2026-05-01T09:00:00+01:00.` }
    }
    if (startAt < nowMs - MINUTE) {
      return { error: `${args.at} is in the past. Give a time after now.` }
    }
    return { startAt: Math.max(startAt, nowMs) }
  }

  if (args.delay_minutes !== undefined) {
    return { startAt: nowMs + args.delay_minutes * MINUTE }
  }

  return { startAt: nowMs }
}

/**
 * The in-process MCP server for an agent's schedules.
 *
 * Created lazily with the SDK's own factory, as the other servers are, so the
 * module graph does not pull in the SDK for callers that only read definitions.
 */
export async function createScheduleMcpServer(tools: ScheduleTools): Promise<unknown> {
  const { createSdkMcpServer, tool } = await import('@anthropic-ai/claude-agent-sdk')

  return createSdkMcpServer({
    name: SCHEDULE_SERVER,
    version: '1.0.0',
    tools: buildScheduleTools(tools, tool),
  })
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
