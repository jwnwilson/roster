import { describe, expect, test } from 'vitest'
import {
  buildScheduleTools,
  resolveStart,
  SCHEDULE_TOOL_NAMES,
  type ScheduleTools,
} from '@main/runners/scheduleTools'
import { builtinToolDefinitions } from '@main/runners/toolDefinitions'
import { SCHEDULE_SERVER } from '@shared/mcp'
import type { Schedule } from '@main/core/store/schedules'

/** The schedule tools an agent sees, and the timing rules behind schedule_message. */

const NOW = Date.UTC(2026, 4, 1, 9, 0, 0)
const MIN = 60_000

interface ToolResult {
  isError?: boolean
  content: { text: string }[]
}
type Handler = (args: never) => Promise<ToolResult>

function fakeFactory() {
  const built = new Map<string, Handler>()
  const factory = ((name: string, _d: string, _s: unknown, handler: Handler) => {
    built.set(name, handler)
    return { name }
  }) as never
  return { built, factory }
}

function schedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sch-1',
    agentId: 'agent-a',
    originSessionId: 's-1',
    target: 'this_session',
    sessionId: 's-1',
    message: 'check',
    intervalMinutes: null,
    nextRunAt: NOW,
    lastRunAt: null,
    runCount: 0,
    status: 'active',
    lastError: null,
    checkSessions: {},
    createdAt: NOW,
    ...overrides,
  }
}

function fakeTools(): ScheduleTools & { created: unknown[]; cancelled: string[] } {
  const created: unknown[] = []
  const cancelled: string[] = []
  return {
    created,
    cancelled,
    create: (input) => {
      created.push(input)
      return schedule({
        nextRunAt: input.startAt,
        intervalMinutes: input.intervalMinutes,
        target: input.target,
      })
    },
    list: () => [schedule({ intervalMinutes: 5 })],
    cancel: (id) => {
      cancelled.push(id)
      return id === 'sch-1'
    },
  }
}

describe('resolveStart', () => {
  test('no timing means now', () => {
    expect(resolveStart({}, NOW)).toEqual({ startAt: NOW })
  })

  test('delay_minutes counts from now', () => {
    expect(resolveStart({ delay_minutes: 15 }, NOW)).toEqual({ startAt: NOW + 15 * MIN })
  })

  test('an ISO time is used as given', () => {
    const at = new Date(NOW + 2 * 60 * MIN).toISOString()
    expect(resolveStart({ at }, NOW)).toEqual({ startAt: Date.parse(at) })
  })

  test('an ISO time a moment ago is treated as now rather than refused', () => {
    const at = new Date(NOW - 30_000).toISOString()
    expect(resolveStart({ at }, NOW)).toEqual({ startAt: NOW })
  })

  test('an ISO time well in the past is refused', () => {
    const at = new Date(NOW - 10 * MIN).toISOString()
    expect(resolveStart({ at }, NOW)).toMatchObject({ error: expect.stringContaining('in the past') })
  })

  test('an unparseable time is refused with an example', () => {
    expect(resolveStart({ at: 'tomorrow morning' }, NOW)).toMatchObject({
      error: expect.stringContaining('ISO 8601'),
    })
  })

  test('both at and delay_minutes is refused rather than guessed', () => {
    expect(
      resolveStart({ at: new Date(NOW + MIN).toISOString(), delay_minutes: 1 }, NOW),
    ).toEqual({ error: 'Give either at or delay_minutes, not both.' })
  })
})

describe('schedule_message', () => {
  test('creates a this-session schedule and reports when it runs', async () => {
    const tools = fakeTools()
    const { built, factory } = fakeFactory()
    buildScheduleTools(tools, factory, () => NOW)

    const result = (await built.get('schedule_message')!({
      message: 'check CI',
      delay_minutes: 10,
    } as never)) as ToolResult

    expect(tools.created).toEqual([
      { target: 'this_session', message: 'check CI', startAt: NOW + 10 * MIN, intervalMinutes: null },
    ])
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toContain('2026-05-01T09:10:00.000Z')
    expect(result.content[0]!.text).toContain('once')
  })

  test('a repeat carries its interval through', async () => {
    const tools = fakeTools()
    const { built, factory } = fakeFactory()
    buildScheduleTools(tools, factory, () => NOW)

    const result = (await built.get('schedule_message')!({
      message: 'sweep',
      target: 'agents_with_active_tasks',
      every_minutes: 5,
    } as never)) as ToolResult

    expect(tools.created).toEqual([
      { target: 'agents_with_active_tasks', message: 'sweep', startAt: NOW, intervalMinutes: 5 },
    ])
    expect(result.content[0]!.text).toContain('every 5 minutes')
    expect(result.content[0]!.text).toContain('to every agent with a task')
  })

  test('a refused schedule comes back as an error the agent can read', async () => {
    const tools = fakeTools()
    tools.create = () => {
      throw new Error('You already have 20 active schedules.')
    }
    const { built, factory } = fakeFactory()
    buildScheduleTools(tools, factory, () => NOW)

    const result = (await built.get('schedule_message')!({ message: 'x' } as never)) as ToolResult

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe('You already have 20 active schedules.')
  })

  test('a bad time is refused before reaching the store', async () => {
    const tools = fakeTools()
    const { built, factory } = fakeFactory()
    buildScheduleTools(tools, factory, () => NOW)

    const result = (await built.get('schedule_message')!({ message: 'x', at: 'soon' } as never)) as ToolResult

    expect(result.isError).toBe(true)
    expect(tools.created).toEqual([])
  })
})

describe('list_schedules and cancel_schedule', () => {
  test('lists the caller’s active schedules', async () => {
    const { built, factory } = fakeFactory()
    buildScheduleTools(fakeTools(), factory, () => NOW)

    const result = (await built.get('list_schedules')!({} as never)) as ToolResult

    expect(result.content[0]!.text).toContain('sch-1')
    expect(result.content[0]!.text).toContain('every 5 min')
  })

  test('cancelling someone else’s or a finished schedule is an error', async () => {
    const tools = fakeTools()
    const { built, factory } = fakeFactory()
    buildScheduleTools(tools, factory, () => NOW)

    const ok = (await built.get('cancel_schedule')!({ id: 'sch-1' } as never)) as ToolResult
    const refused = (await built.get('cancel_schedule')!({ id: 'sch-9' } as never)) as ToolResult

    expect(ok.isError).toBeUndefined()
    expect(refused.isError).toBe(true)
    expect(tools.cancelled).toEqual(['sch-1', 'sch-9'])
  })
})

describe('registration', () => {
  test('every agent is offered the schedule tools, under the schedule server', () => {
    const tools = fakeTools()
    const defined = builtinToolDefinitions(
      { roster: { listAgents: () => [], openSession: () => ({}), closeSession: async () => false, requestUserDecision: async () => ({}), renameSession: () => null } as never, schedule: tools },
      'agent-a',
    )
    const scheduleTools = defined.filter((tool) => tool.server === SCHEDULE_SERVER)

    expect(scheduleTools.map((tool) => tool.name)).toEqual(['schedule_message', 'list_schedules', 'cancel_schedule'])
    expect(SCHEDULE_TOOL_NAMES).toEqual(scheduleTools.map((tool) => `mcp__${SCHEDULE_SERVER}__${tool.name}`))
  })
})
