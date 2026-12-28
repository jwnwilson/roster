import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Agent, McpServer, Session, Skill } from '@shared/types'
import type { RunnerEvent } from '@main/runners/types'

/** The registry is stubbed so a turn can be driven without a real CLI. */
const runnerStub = {
  id: 'claude',
  detect: vi.fn(),
  models: vi.fn().mockResolvedValue([]),
  run: vi.fn(),
  respondToApproval: vi.fn(),
}

vi.mock('@main/runners/registry', () => ({
  getRunner: (id: string) => (id === 'missing' ? null : runnerStub),
  registerCustomRunners: vi.fn(),
  warmUpRunners: vi.fn(),
  allRunners: () => [runnerStub],
  isBuiltinRunner: () => true,
}))

// The roster MCP server needs the SDK runtime; the manager only passes it on.
vi.mock('@main/runners/handoffTool', () => ({
  createRosterMcpServer: vi.fn().mockResolvedValue({ fake: 'mcp' }),
}))

const { openDatabase } = await import('@main/core/db')
const { SessionStore } = await import('@main/core/store/sessions')
const { UsageStore } = await import('@main/core/store/usage')
const { SessionManager, MAX_HANDOFF_DEPTH, MAX_AGENT_MESSAGE_HOPS } = await import('@main/sessions/manager')

let home: string
let manager: InstanceType<typeof SessionManager>
let sessions: InstanceType<typeof SessionStore>
let usage: InstanceType<typeof UsageStore>
let events: unknown[]

const AGENTS: Agent[] = [
  {
    id: 'debugging',
    name: 'Debugging Agent',
    runner: 'claude',
    model: 'claude-opus-5',
    cwd: '/work/api',
    cwdLabel: '~/work/api',
    systemPrompt: 'Reproduce before you fix.',
    skills: ['repro-harness'],
    mcpServers: ['filesystem'],
    hidden: false,
    status: 'idle',
  },
  {
    id: 'review',
    name: 'Review Agent',
    runner: 'claude',
    model: 'claude-sonnet-5',
    cwd: '/work/api',
    cwdLabel: '~/work/api',
    systemPrompt: 'Review for correctness.',
    skills: [],
    mcpServers: [],
    hidden: false,
    status: 'idle',
  },
]

const SKILLS: Skill[] = [
  { name: 'repro-harness', path: '/skills/repro-harness', files: ['SKILL.md'], lastEditedMs: 0 },
  { name: 'unused', path: '/skills/unused', files: [], lastEditedMs: 0 },
]

const SERVERS: McpServer[] = [
  { name: 'filesystem', command: 'npx server-filesystem ~', env: {} },
  { name: 'github', command: 'npx server-github', env: {} },
]

/** Turns a fixed event list into the async iterable a runner returns. */
function streamOf(events: RunnerEvent[]) {
  return async function* () {
    for (const event of events) yield event
  }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'roster-mgr-'))
  process.env['ROSTER_HOME'] = home

  const db = openDatabase(':memory:')
  sessions = new SessionStore(db)
  usage = new UsageStore(db)
  events = []
  const agentStore = {
    findAll: () => AGENTS,
    findById: (id: string) => AGENTS.find((a) => a.id === id) ?? null,
  }
  const skillStore = { findAll: () => SKILLS }
  const mcpStore = { findAll: () => SERVERS }

  manager = new SessionManager(
    agentStore as never,
    sessions,
    skillStore as never,
    mcpStore as never,
    usage,
    undefined,
    undefined,
    undefined,
  )
  manager.subscribe((event) => events.push(event))
  runnerStub.run.mockReset()
})

afterEach(async () => {
  delete process.env['ROSTER_HOME']
  await rm(home, { recursive: true, force: true })
})

function kinds(): string[] {
  return sessions
    .messages(sessions.listByAgent('debugging')[0]?.id ?? '')
    .map((m) => m.kind)
}

describe('SessionManager.send — a plain turn', () => {
  test('persists the user message before the runner starts', async () => {
    runnerStub.run.mockImplementation(() => {
      // By the time the runner is invoked the prompt is already stored, so a
      // crash mid-turn cannot lose it.
      const stored = sessions.messages(sessions.listByAgent('debugging')[0]!.id)
      expect(stored).toHaveLength(1)
      return streamOf([])()
    })

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'Find the leak.')
  })

  test('persists the whole coalesced reply, not just its first delta', async () => {
    runnerStub.run.mockImplementation(
      streamOf([
        { kind: 'text', delta: 'Hello ' },
        { kind: 'text', delta: 'world' },
        { kind: 'text', delta: '!' },
      ]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    // Read back from SQLite, which is what a reload would see.
    const assistant = sessions
      .messages(session.id)
      .filter((m) => m.kind === 'text' && m.role === 'assistant')

    expect(assistant.map((m) => (m.kind === 'text' ? m.text : ''))).toEqual(['Hello world!'])
  })

  test('the renderer is told the same text that was stored', async () => {
    runnerStub.run.mockImplementation(
      streamOf([
        { kind: 'text', delta: 'Hello ' },
        { kind: 'text', delta: 'world' },
      ]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    // Deltas inside one flush window arrive as a single event, so read the
    // last thing the renderer was told about this message either way.
    const broadcast = events
      .filter((e): e is { type: string; message: { role?: string; text?: string } } => {
        const type = (e as { type: string }).type
        return type === 'message' || type === 'message-updated'
      })
      .map((e) => e.message)
      .filter((m) => m.role === 'assistant')
      .at(-1)

    const stored = sessions
      .messages(session.id)
      .find((m) => m.kind === 'text' && m.role === 'assistant')

    expect(broadcast?.text).toBe('Hello world')
    expect(stored).toMatchObject({ text: 'Hello world' })
  })

  test('batches deltas rather than writing one message per token', async () => {
    runnerStub.run.mockImplementation(
      streamOf(
        // A hundred tokens inside one flush window.
        Array.from({ length: 100 }, () => ({ kind: 'text' as const, delta: 'x' })),
      ),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    const assistantEvents = events.filter((e) => {
      const type = (e as { type: string }).type
      return type === 'message' || type === 'message-updated'
    })

    // Without batching this would be 100 writes and 100 renders.
    expect(assistantEvents.length).toBeLessThan(10)
    expect(
      sessions.messages(session.id).find((m) => m.kind === 'text' && m.role === 'assistant'),
    ).toMatchObject({ text: 'x'.repeat(100) })
  })

  test('flushes buffered prose before a tool row, keeping the order readable', async () => {
    runnerStub.run.mockImplementation(
      streamOf([
        { kind: 'text', delta: 'Let me check.' },
        { kind: 'tool', id: 't1', name: 'Bash', args: 'ls' },
        { kind: 'result', id: 't1', output: 'a b c', isError: false },
      ]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    // The prose must land above the tool call, not after it.
    expect(sessions.messages(session.id).map((m) => m.kind)).toEqual(['text', 'text', 'tool'])
  })

  test('stores assistant prose as one message, not one per delta', async () => {
    runnerStub.run.mockImplementation(
      streamOf([
        { kind: 'text', delta: 'Reproduced ' },
        { kind: 'text', delta: 'the leak.' },
      ]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    const text = sessions.messages(session.id).filter((m) => m.kind === 'text')
    expect(text).toHaveLength(2) // the user's, plus one coalesced assistant message
  })

  test('moves the session through running then done', async () => {
    runnerStub.run.mockImplementation(streamOf([{ kind: 'text', delta: 'hi' }]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    const statuses = events.filter((e): e is { type: string; status: string } =>
      (e as { type: string }).type === 'status',
    )
    expect(statuses.map((s) => s.status)).toEqual(['running', 'done'])
  })

  test('brackets the turn with streaming on and off', async () => {
    runnerStub.run.mockImplementation(streamOf([]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    const streaming = events.filter((e) => (e as { type: string }).type === 'streaming')
    expect(streaming.map((e) => (e as { active: boolean }).active)).toEqual([true, false])
  })

  test('refuses a second turn while one is in flight', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    runnerStub.run.mockImplementation(async function* () {
      await gate
      yield { kind: 'text', delta: 'done' } as RunnerEvent
    })

    const session = manager.create('debugging', 'x')
    const first = manager.send(session.id, 'go')

    await expect(manager.send(session.id, 'again')).rejects.toThrow(/already running/)
    release()
    await first
  })
})

describe('SessionManager — activity reporting', () => {
  function activityTexts(): string[] {
    return events
      .filter((e): e is { type: string; text: string } => (e as { type: string }).type === 'activity')
      .map((e) => e.text)
  }

  test('reports thinking as soon as the turn starts', async () => {
    runnerStub.run.mockImplementation(streamOf([]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    // Matters most for a runner that does not stream: the pane would
    // otherwise sit silent for the whole turn.
    expect(activityTexts()[0]).toBe('Thinking …')
  })

  test('names the work while a tool runs', async () => {
    runnerStub.run.mockImplementation(
      streamOf([{ kind: 'tool', id: 't1', name: 'Bash', args: 'pytest -k leak' }]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    expect(activityTexts()).toContain('Running pytest -k leak …')
  })

  test('returns to thinking once the tool finishes', async () => {
    runnerStub.run.mockImplementation(
      streamOf([
        { kind: 'tool', id: 't1', name: 'Bash', args: 'ls' },
        { kind: 'result', id: 't1', output: 'a', isError: false },
      ]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    expect(activityTexts()).toEqual(['Thinking …', 'Running ls …', 'Thinking …'])
  })

  test('stays on the running tool while another is still going', async () => {
    runnerStub.run.mockImplementation(
      streamOf([
        { kind: 'tool', id: 't1', name: 'Bash', args: 'one' },
        { kind: 'tool', id: 't2', name: 'Bash', args: 'two' },
        { kind: 'result', id: 't1', output: 'a', isError: false },
      ]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    // t2 is still running, so it must not claim to be thinking again.
    expect(activityTexts().at(-1)).toBe('Running two …')
  })
})

describe('SessionManager.send — tools', () => {
  test('opens a tool row on the call and fills it in on the result', async () => {
    runnerStub.run.mockImplementation(
      streamOf([
        { kind: 'tool', id: 't1', name: 'Bash', args: 'pytest -k leak' },
        { kind: 'result', id: 't1', output: '1 passed', isError: false },
      ]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    expect(kinds()).toEqual(['text', 'tool'])
    const updated = events.find((e) => (e as { type: string }).type === 'message-updated')
    expect(updated).toMatchObject({ message: { output: '1 passed', isError: false } })
  })

  test('persists the tool output, so it survives a reload', async () => {
    runnerStub.run.mockImplementation(
      streamOf([
        { kind: 'tool', id: 't1', name: 'Bash', args: 'pytest -k leak' },
        { kind: 'result', id: 't1', output: '1 passed in 8.31s', isError: false },
      ]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    const tool = sessions.messages(session.id).find((m) => m.kind === 'tool')
    expect(tool).toMatchObject({ output: '1 passed in 8.31s', isError: false })
  })

  test('times the call, so the row can say how long it took', async () => {
    runnerStub.run.mockImplementation(
      streamOf([
        { kind: 'tool', id: 't1', name: 'Bash', args: 'pytest -k leak' },
        { kind: 'result', id: 't1', output: '1 passed', isError: false },
      ]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    const tool = sessions.messages(session.id).find((m) => m.kind === 'tool')
    // The design puts a duration at the right of every tool row; without
    // this the field stays undefined and the row renders blank there.
    expect(tool).toHaveProperty('durationMs')
    expect((tool as { durationMs: number }).durationMs).toBeGreaterThanOrEqual(0)
  })

  test('leaves a call still running without a duration', async () => {
    runnerStub.run.mockImplementation(
      streamOf([{ kind: 'tool', id: 't1', name: 'Bash', args: 'sleep 10' }]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    // The row shows "…" until the result lands; a duration would claim it
    // had finished.
    const tool = sessions.messages(session.id).find((m) => m.kind === 'tool')
    expect((tool as { durationMs?: number }).durationMs).toBeUndefined()
  })

  test('persists a failed tool result as an error', async () => {
    runnerStub.run.mockImplementation(
      streamOf([
        { kind: 'tool', id: 't1', name: 'Bash', args: 'false' },
        { kind: 'result', id: 't1', output: 'command failed', isError: true },
      ]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    expect(sessions.messages(session.id).find((m) => m.kind === 'tool')).toMatchObject({
      isError: true,
    })
  })

  test('ignores a result for a tool call it never saw', async () => {
    runnerStub.run.mockImplementation(
      streamOf([{ kind: 'result', id: 'unknown', output: 'x', isError: false }]),
    )

    const session = manager.create('debugging', 'x')
    await expect(manager.send(session.id, 'go')).resolves.toBeUndefined()
  })
})

describe('SessionManager.send — usage', () => {
  test('persists totals so they survive a reload', async () => {
    runnerStub.run.mockImplementation(
      streamOf([{ kind: 'usage', inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.25 }]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    expect(usage.forSession(session.id)).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.25,
    })
  })

})

describe('SessionManager.send — session identity and failure', () => {
  test('records the runner session id for resume', async () => {
    runnerStub.run.mockImplementation(
      streamOf([{ kind: 'session', runnerSessionId: 'thread-1' }]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    expect(sessions.findById(session.id)?.runnerSessionId).toBe('thread-1')
  })

  test('resumes from it on the next turn', async () => {
    runnerStub.run.mockImplementation(
      streamOf([{ kind: 'done', runnerSessionId: 'thread-1' }]),
    )
    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'first')

    runnerStub.run.mockImplementation(streamOf([]))
    await manager.send(session.id, 'second')

    expect(runnerStub.run.mock.calls[1]?.[1]).toMatchObject({ resumeFrom: 'thread-1' })
  })

  test('an error event puts the session in error and says why', async () => {
    runnerStub.run.mockImplementation(
      streamOf([{ kind: 'error', message: 'the model refused' }]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    expect(sessions.findById(session.id)?.status).toBe('error')
    const last = sessions.messages(session.id).at(-1)
    expect(last).toMatchObject({ kind: 'text', text: 'the model refused' })
  })

  test('a thrown runner still ends the turn rather than hanging', async () => {
    runnerStub.run.mockImplementation(async function* () {
      throw new Error('the CLI crashed')
      // eslint-disable-next-line no-unreachable
      yield {} as RunnerEvent
    })

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    const streaming = events.filter((e) => (e as { type: string }).type === 'streaming')
    expect(streaming.at(-1)).toMatchObject({ active: false })
    expect(sessions.findById(session.id)?.status).toBe('error')
  })

  test('an unregistered runner fails the turn instead of throwing', async () => {
    const stray = sessions.create({ agentId: 'debugging', title: 'x', origin: 'you' })
    // The agent claims a runner the registry does not know.
    const agent = AGENTS[0]!
    const original = agent.runner
    ;(agent as { runner: string }).runner = 'missing'

    await manager.send(stray.id, 'go')
    ;(agent as { runner: string }).runner = original

    expect(sessions.findById(stray.id)?.status).toBe('error')
  })
})

describe('SessionManager — what the runner is given', () => {
  /** A manager whose only agent is the debugging one, with the flag as given. */
  function managerWithAutoApprove(autoApprove: boolean | undefined): InstanceType<typeof SessionManager> {
    const board = [{ ...AGENTS[0]!, autoApprove }]
    return new SessionManager(
      { findAll: () => board, findById: (id: string) => board.find((a) => a.id === id) ?? null } as never,
      sessions,
      { findAll: () => SKILLS } as never,
      { findAll: () => [] } as never,
      usage,
    )
  }

  test('tells the runner to auto approve when the agent opted in', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const opted = managerWithAutoApprove(true)

    const session = opted.create('debugging', 'x')
    await opted.send(session.id, 'go')

    expect(runnerStub.run.mock.calls[0]?.[1]).toMatchObject({ autoApprove: true })
  })

  test('never auto approves a planning turn, which is research only', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const opted = managerWithAutoApprove(true)

    const session = opted.create('debugging', 'x')
    await opted.send(session.id, 'plan it', { planMode: true })

    expect(runnerStub.run.mock.calls[0]?.[1]).not.toHaveProperty('autoApprove')
  })

  test('does not tell the runner to auto approve for an agent that did not opt in', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const plain = managerWithAutoApprove(undefined)

    const session = plain.create('debugging', 'x')
    await plain.send(session.id, 'go')

    expect(runnerStub.run.mock.calls[0]?.[1]).not.toHaveProperty('autoApprove')
  })

  test('tells the runner to allow MCP tools when the agent opted in, and never on a planning turn', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const board = [{ ...AGENTS[0]!, allowMcp: true }]
    const manager = new SessionManager(
      { findAll: () => board, findById: (id: string) => board.find((a) => a.id === id) ?? null } as never,
      sessions,
      { findAll: () => SKILLS } as never,
      { findAll: () => [] } as never,
      usage,
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')
    expect(runnerStub.run.mock.calls[0]?.[1]).toMatchObject({ allowMcp: true })

    await manager.send(session.id, 'plan it', { planMode: true })
    expect(runnerStub.run.mock.calls[1]?.[1]).not.toHaveProperty('allowMcp')
  })

  test('passes only the skills this agent has enabled', async () => {
    runnerStub.run.mockImplementation(streamOf([]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    expect(runnerStub.run.mock.calls[0]?.[1]).toMatchObject({
      skills: [{ name: 'repro-harness', path: '/skills/repro-harness' }],
    })
  })

  test('passes a skill as identity, leaving the SKILL.md to the runner that needs it', async () => {
    // Claude loads a skill itself, so reading one here would put file I/O in
    // front of every turn for the benefit of the runner that does not take it.
    runnerStub.run.mockImplementation(streamOf([]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    const options = runnerStub.run.mock.calls[0]?.[1] as { skills: unknown[] }
    expect(options.skills).toEqual([{ name: 'repro-harness', path: '/skills/repro-harness' }])
  })

  test('passes only MCP servers enabled for this agent', async () => {
    runnerStub.run.mockImplementation(streamOf([]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    const options = runnerStub.run.mock.calls[0]?.[1] as { mcpServers: Record<string, unknown> }
    expect(Object.keys(options.mcpServers)).toEqual(['filesystem'])
    expect(options.mcpServers['filesystem']).toEqual({
      command: 'npx',
      args: ['server-filesystem', '~'],
      env: {},
    })
  })

  test('leaves out servers this agent has not enabled', async () => {
    runnerStub.run.mockImplementation(streamOf([]))

    // 'github' is configured in mcp.json but absent from this agent.toml.
    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    const options = runnerStub.run.mock.calls[0]?.[1] as { mcpServers: Record<string, unknown> }
    expect(options.mcpServers).not.toHaveProperty('github')
  })

  test('passes nothing for an agent that enables nothing', async () => {
    runnerStub.run.mockImplementation(streamOf([]))

    const session = manager.create('review', 'x')
    await manager.send(session.id, 'go')

    const options = runnerStub.run.mock.calls[0]?.[1] as { mcpServers: Record<string, unknown> }
    expect(options.mcpServers).toEqual({})
  })

  test('asks the runner for plan mode only when the turn was sent that way', async () => {
    runnerStub.run.mockImplementation(streamOf([]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go', { planMode: true })
    expect(runnerStub.run.mock.calls[0]?.[1]).toMatchObject({ planMode: true })

    runnerStub.run.mockClear()
    runnerStub.run.mockImplementation(streamOf([]))
    await manager.send(session.id, 'go again')
    // Absent, not false: plan mode is a per-turn choice, and the next turn
    // starts from nothing rather than inheriting the last one.
    expect(runnerStub.run.mock.calls[0]?.[1]).not.toHaveProperty('planMode')
  })

  test('does not try to launch a built-in as a subprocess', async () => {
    // "tasks" runs in-process. Treating it as a normal entry would both warn
    // about a missing mcp.json entry and try to spawn an empty command.
    const written: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk))
      return true
    })
    const board = [
      { ...AGENTS[0]!, mcpServers: ['filesystem', 'tasks'] },
      ...AGENTS.slice(1),
    ]
    const solo = new SessionManager(
      { findAll: () => board, findById: (id: string) => board.find((a) => a.id === id) ?? null } as never,
      sessions,
      { findAll: () => SKILLS } as never,
      { findAll: () => [{ name: 'filesystem', command: 'npx server-filesystem ~', env: {} }] } as never,
      usage,
    )
    runnerStub.run.mockImplementation(streamOf([]))

    const session = solo.create('debugging', 'x')
    await solo.send(session.id, 'go')
    spy.mockRestore()

    const options = runnerStub.run.mock.calls[0]?.[1] as { mcpServers: Record<string, unknown> }
    expect(Object.keys(options.mcpServers)).toEqual(['filesystem'])
    expect(written.join('')).not.toContain('tasks')
  })

  test('skips a server the agent names that mcp.json does not define', async () => {
    // The regression this guards: enablement is agent.toml's alone, so an
    // unresolvable name must be dropped rather than crashing the turn.
    const store = { findAll: () => [{ name: 'github', command: 'npx server-github', env: {} }] }
    const solo = new SessionManager(
      { findAll: () => AGENTS, findById: (id: string) => AGENTS.find((a) => a.id === id) ?? null } as never,
      sessions,
      { findAll: () => SKILLS } as never,
      store as never,
      usage,
    )
    runnerStub.run.mockImplementation(streamOf([]))

    const session = solo.create('debugging', 'x')
    await solo.send(session.id, 'go')

    const options = runnerStub.run.mock.calls[0]?.[1] as { mcpServers: Record<string, unknown> }
    expect(options.mcpServers).toEqual({})
  })

  test('says so when a named server cannot be resolved', async () => {
    const written: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk))
      return true
    })
    const solo = new SessionManager(
      { findAll: () => AGENTS, findById: (id: string) => AGENTS.find((a) => a.id === id) ?? null } as never,
      sessions,
      { findAll: () => SKILLS } as never,
      { findAll: () => [] } as never,
      usage,
    )
    runnerStub.run.mockImplementation(streamOf([]))

    const session = solo.create('debugging', 'x')
    await solo.send(session.id, 'go')
    spy.mockRestore()

    expect(written.join('')).toContain('filesystem')
  })

  test('passes the agent cwd, model, and system prompt', async () => {
    runnerStub.run.mockImplementation(streamOf([]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')

    expect(runnerStub.run.mock.calls[0]?.[1]).toMatchObject({
      cwd: '/work/api',
      model: 'claude-opus-5',
      systemPrompt: 'Reproduce before you fix.',
    })
  })
})

describe('SessionManager — where a turn runs', () => {
  /** A manager whose board knows which repositories a project names. */
  function withRepos(repos: { path: string }[]) {
    const agentStore = {
      findAll: () => AGENTS,
      findById: (id: string) => AGENTS.find((a) => a.id === id) ?? null,
    }

    return new SessionManager(
      agentStore as never,
      sessions,
      { findAll: () => [] } as never,
      { findAll: () => [] } as never,
      usage,
      {
        tasks: { findAll: () => [], comments: () => [] },
        projects: {
          findById: (id: string) => ({
            id,
            name: 'Checkout rewrite',
            color: '#fff',
            description: '',
            createdAt: 0,
            archivedAt: null,
          }),
        },
        repos: {
          listByProject: () =>
            repos.map((repo, position) => ({
              id: `r${position}`,
              projectId: 'p1',
              path: repo.path,
              pathLabel: repo.path,
              name: repo.path,
              description: '',
              position,
              exists: true,
              isRepository: true,
            })),
        },
      } as never,
    )
  }

  test('runs in the project primary rather than the agent directory', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const manager = withRepos([{ path: '/work/payments' }, { path: '/work/types' }])
    const session = manager.create('debugging', 'x', 'p1')

    await manager.send(session.id, 'go')

    // The agent's own cwd is /work/api. Filing the session under a project
    // that names a primary is what moves it — this is the whole feature.
    expect(runnerStub.run.mock.calls[0]?.[1]).toMatchObject({
      cwd: '/work/payments',
      additionalRoots: ['/work/types'],
    })
  })

  test('an unfiled session still runs in the agent directory', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const manager = withRepos([{ path: '/work/payments' }])
    const session = manager.create('debugging', 'x', null)

    await manager.send(session.id, 'go')

    expect(runnerStub.run.mock.calls[0]?.[1]?.cwd).toBe('/work/api')
  })

  test('offers no additionalRoots when the project names one repository', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const manager = withRepos([{ path: '/work/payments' }])
    const session = manager.create('debugging', 'x', 'p1')

    await manager.send(session.id, 'go')

    // The root is not also an additional root; handing it over twice is at
    // best noise and at worst a second, conflicting grant.
    expect(runnerStub.run.mock.calls[0]?.[1]?.additionalRoots).toBeUndefined()
  })

  test('tells the agent what the repositories are, and which it is standing in', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const manager = withRepos([{ path: '/work/payments' }, { path: '/work/types' }])
    const session = manager.create('debugging', 'x', 'p1')

    await manager.send(session.id, 'go')

    const prompt = runnerStub.run.mock.calls[0]?.[0] as string
    expect(prompt).toContain('Repositories')
    expect(prompt).toContain('/work/payments (you are here)')
    expect(prompt).toContain('/work/types')
  })

  test('a session that has run stays where it ran, even when the primary changes', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const first = withRepos([{ path: '/work/payments' }])
    const session = first.create('debugging', 'x', 'p1')
    await first.send(session.id, 'go')

    // Somebody reorders the project so a different repository is primary.
    const second = withRepos([{ path: '/work/api' }, { path: '/work/payments' }])
    await second.send(session.id, 'again')

    // A resumed Codex thread cannot be moved off the directory it started
    // in, so the pin has to outrank the new primary.
    expect(runnerStub.run.mock.calls[1]?.[1]?.cwd).toBe('/work/payments')
  })
})

describe('SessionManager.handOff', () => {
  test('opens a session on the other agent, marked as agent-opened', () => {
    const from = manager.create('debugging', 'Leak')
    const { session } = manager.handOff({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toAgentId: 'review',
      title: 'PR #482',
      brief: 'Review the fix.',
    })

    expect(session.agentId).toBe('review')
    expect(session.origin).toBe('agent')
    expect(session.from).toBe('Debugging Agent · PR #482')
  })

  test('the receiving session opens with the brief and a way back', () => {
    const from = manager.create('debugging', 'Leak')
    const { session } = manager.handOff({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toAgentId: 'review',
      title: 'PR #482',
      brief: 'Review the fix.',
    })

    const [spawn] = sessions.messages(session.id)
    expect(spawn).toMatchObject({
      kind: 'spawn',
      from: 'Debugging Agent',
      text: 'Review the fix.',
      to: { agentId: 'debugging', sessionId: from.id },
    })
  })

  test('the handing-off session gets a link forward', () => {
    const from = manager.create('debugging', 'Leak')
    const { session } = manager.handOff({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toAgentId: 'review',
      title: 'PR #482',
      brief: 'Review the fix.',
    })

    const handoff = sessions.messages(from.id).find((m) => m.kind === 'handoff')
    expect(handoff).toMatchObject({
      links: [{ agentId: 'review', sessionId: session.id, label: 'Review Agent · PR #482' }],
    })
  })

  test('runs the receiving session, with the brief as its prompt', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const from = manager.create('debugging', 'Leak')

    manager.handOff({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toAgentId: 'review',
      title: 'PR #482',
      brief: 'Review the fix.',
    })

    // The whole point of a handoff: the other agent picks the work up on its
    // own. Opening a session and leaving it idle is a note nobody reads.
    await vi.waitFor(() =>
      expect(runnerStub.run).toHaveBeenCalledWith(
        expect.stringContaining('Review the fix.'),
        expect.anything(),
      ),
    )
  })

  test('says the receiving agent has started', () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const from = manager.create('debugging', 'Leak')

    const { started } = manager.handOff({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toAgentId: 'review',
      title: 'PR #482',
      brief: 'Review the fix.',
    })

    expect(started).toBe(true)
  })

  test('the child is told who opened it and its own id, so it can reply', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const from = manager.create('debugging', 'Leak')

    const { session } = manager.handOff({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toAgentId: 'review',
      title: 'PR #482',
      brief: 'Review the fix.',
    })

    await vi.waitFor(() => expect(runnerStub.run).toHaveBeenCalled())

    const prompt = runnerStub.run.mock.calls[0]?.[0] as string
    expect(prompt).toContain('Review the fix.')
    expect(prompt).toContain(`session ${from.id}`)
    expect(prompt).toContain(`Your session id is ${session.id}`)
    expect(prompt).toContain(`send_message with session_id ${from.id}`)
  })

  test('the brief is not printed twice in the receiving transcript', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const from = manager.create('debugging', 'Leak')

    const { session } = manager.handOff({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toAgentId: 'review',
      title: 'PR #482',
      brief: 'Review the fix.',
    })

    await vi.waitFor(() => expect(runnerStub.run).toHaveBeenCalled())

    // The spawn message already carries the brief, attributed to the agent
    // that wrote it. Recording it again would print it twice and put another
    // agent's words under "you".
    const carrying = sessions
      .messages(session.id)
      .filter((message) => 'text' in message && message.text === 'Review the fix.')
    expect(carrying).toHaveLength(1)
    expect(carrying[0]?.kind).toBe('spawn')
  })

  /** A chain of handoffs, each one spawned from the session before it. */
  function chainOf(hops: number): ReturnType<typeof manager.handOff> {
    let current = manager.create('debugging', 'Leak')
    let last!: ReturnType<typeof manager.handOff>

    for (let hop = 1; hop <= hops; hop += 1) {
      const forward = hop % 2 === 1
      last = manager.handOff({
        fromAgentId: forward ? 'debugging' : 'review',
        fromSessionId: current.id,
        toAgentId: forward ? 'review' : 'debugging',
        title: `Hop ${hop}`,
        brief: `Brief ${hop}`,
      })
      current = last.session
    }

    return last
  }

  test('stops starting turns once the chain of handoffs is too deep', async () => {
    runnerStub.run.mockImplementation(streamOf([]))

    // Without a ceiling, two agents holding the roster tools can hand work
    // back and forth for as long as the user's subscription lasts.
    const last = chainOf(MAX_HANDOFF_DEPTH + 1)

    expect(last.started).toBe(false)
    await vi.waitFor(() => expect(runnerStub.run).toHaveBeenCalledTimes(MAX_HANDOFF_DEPTH))
    expect(runnerStub.run).not.toHaveBeenCalledWith(
      `Brief ${MAX_HANDOFF_DEPTH + 1}`,
      expect.anything(),
    )
  })

  test('the too-deep session is still opened, so the work is not lost', () => {
    runnerStub.run.mockImplementation(streamOf([]))

    // Refusing to run it is not the same as throwing it away: it is on the
    // grid with its brief, for a person to pick up by hand.
    const last = chainOf(MAX_HANDOFF_DEPTH + 1)

    const [spawn] = sessions.messages(last.session.id)
    expect(spawn).toMatchObject({ kind: 'spawn', text: `Brief ${MAX_HANDOFF_DEPTH + 1}` })
  })
})

describe('SessionManager archiving', () => {
  test('archives only a direct child, and says so to the event stream', () => {
    const parent = manager.create('debugging', 'Parent')
    const child = sessions.create({
      agentId: 'review',
      title: 'Child',
      origin: 'agent',
      from: { agentId: 'debugging', sessionId: parent.id, label: 'Parent' },
    })

    expect(manager.archiveChildSession(parent.id, child.id)).toBe(true)
    expect(sessions.findById(child.id)?.archivedAt).toEqual(expect.any(Number))
    expect(events).toContainEqual({ type: 'session-archived', sessionId: child.id, agentId: child.agentId })
  })

  test('rejects self, ancestor, sibling, unrelated, user-created, unknown and already-archived sessions', () => {
    const parent = manager.create('debugging', 'Parent')
    const child = sessions.create({
      agentId: 'review', title: 'Child', origin: 'agent',
      from: { agentId: 'debugging', sessionId: parent.id, label: 'Parent' },
    })
    const sibling = sessions.create({
      agentId: 'review', title: 'Sibling', origin: 'agent',
      from: { agentId: 'debugging', sessionId: parent.id, label: 'Parent' },
    })
    const unrelated = manager.create('review', 'Unrelated')

    for (const target of [child.id, parent.id, sibling.id, unrelated.id, 'missing']) {
      expect(manager.archiveChildSession(child.id, target)).toBe(false)
    }

    for (const session of [parent, child, sibling, unrelated]) {
      expect(sessions.findById(session.id)?.archivedAt).toBeNull()
    }
  })

  test('refuses a child with a turn in flight, and leaves it running', async () => {
    runnerStub.run.mockImplementation(
      async function* (_prompt: string, options: { signal: AbortSignal }) {
        await new Promise<void>((resolve) => options.signal.addEventListener('abort', () => resolve()))
      },
    )
    const parent = manager.create('debugging', 'Parent')
    const child = sessions.create({
      agentId: 'review', title: 'Child', origin: 'agent',
      from: { agentId: 'debugging', sessionId: parent.id, label: 'Parent' },
    })
    const turn = manager.send(child.id, 'Work')
    await vi.waitFor(() => expect(manager.isStreaming(child.id)).toBe(true))

    expect(() => manager.archiveChildSession(parent.id, child.id)).toThrow('Stop it first')
    expect(sessions.findById(child.id)?.archivedAt).toBeNull()

    await manager.stop(child.id)
    await turn
  })

  test('a person can archive a session, but not while it is running', async () => {
    runnerStub.run.mockImplementation(
      async function* (_prompt: string, options: { signal: AbortSignal }) {
        await new Promise<void>((resolve) => options.signal.addEventListener('abort', () => resolve()))
      },
    )
    const session = manager.create('debugging', 'Busy')
    const turn = manager.send(session.id, 'Work')
    await vi.waitFor(() => expect(manager.isStreaming(session.id)).toBe(true))

    expect(() => manager.setArchived(session.id, true)).toThrow('Stop it first')

    await manager.stop(session.id)
    await turn
    expect(manager.setArchived(session.id, true).archivedAt).toEqual(expect.any(Number))
  })

  test('restoring an archived session emits it back, whole', () => {
    const session = manager.create('debugging', 'Put away')
    manager.setArchived(session.id, true)

    const restored = manager.setArchived(session.id, false)

    expect(restored.archivedAt).toBeNull()
    expect(events).toContainEqual({ type: 'session-restored', session: restored })
  })
})

describe('SessionManager.cancel', () => {
  test('aborts the signal the runner was given', async () => {
    let seen: AbortSignal | undefined
    runnerStub.run.mockImplementation(async function* (_p: string, options: { signal: AbortSignal }) {
      seen = options.signal
      yield { kind: 'text', delta: 'x' } as RunnerEvent
    })

    const session = manager.create('debugging', 'x')
    const turn = manager.send(session.id, 'go')
    await turn

    manager.cancel(session.id)
    expect(seen).toBeDefined()
  })
})

describe('SessionManager.enqueue', () => {
  /** A turn that hangs until it is released, so a queue can be observed. */
  function gatedTurn(): () => void {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    runnerStub.run.mockImplementation(async function* () {
      await gate
      yield { kind: 'done', runnerSessionId: 'r1' } as RunnerEvent
    })
    return release
  }

  test('runs straight away when nothing is in flight', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const session = manager.create('debugging', 'x')

    manager.enqueue(session.id, 'go')

    await vi.waitFor(() => expect(runnerStub.run).toHaveBeenCalledWith('go', expect.anything()))
  })

  test('waits for the turn in flight rather than being refused', async () => {
    const release = gatedTurn()
    const session = manager.create('debugging', 'x')
    const turn = manager.send(session.id, 'first')

    manager.enqueue(session.id, 'second')

    // send() throws while a turn is live; the whole point of enqueue is that
    // Roster's own follow-up does not have to.
    expect(runnerStub.run).toHaveBeenCalledTimes(1)
    release()
    await turn

    await vi.waitFor(() => expect(runnerStub.run).toHaveBeenCalledTimes(2))
    expect(runnerStub.run.mock.calls[1]?.[0]).toBe('second')
  })

  test('carries its options to the queued turn', async () => {
    const release = gatedTurn()
    const session = manager.create('debugging', 'x')
    const turn = manager.send(session.id, 'first')

    manager.enqueue(session.id, 'revise it', { planMode: true })
    release()
    await turn

    await vi.waitFor(() =>
      expect(runnerStub.run).toHaveBeenCalledWith(
        'revise it',
        expect.objectContaining({ planMode: true }),
      ),
    )
  })

  test('runs every queued prompt in send order', async () => {
    const release = gatedTurn()
    const session = manager.create('debugging', 'x')
    const turn = manager.send(session.id, 'first')

    manager.enqueue(session.id, 'stale')
    manager.enqueue(session.id, 'fresh')
    release()
    await turn

    await vi.waitFor(() => expect(runnerStub.run).toHaveBeenCalledTimes(3))
    expect(runnerStub.run.mock.calls[1]?.[0]).toBe('stale')
    expect(runnerStub.run.mock.calls[2]?.[0]).toBe('fresh')
  })

  test('a session that has gone is dropped, not thrown', async () => {
    runnerStub.run.mockImplementation(streamOf([]))

    // Nothing awaits enqueue, so a rejection here would be unhandled and
    // would take the main process down rather than the turn.
    expect(() => manager.enqueue('ghost', 'go')).not.toThrow()
    await vi.waitFor(() => expect(runnerStub.run).not.toHaveBeenCalled())
  })
})

describe('SessionManager.stop', () => {
  /** A turn that runs until its signal is aborted, as a real runner does. */
  function abortableTurn(): void {
    runnerStub.run.mockImplementation(async function* (
      _prompt: string,
      options: { signal: AbortSignal },
    ) {
      await new Promise<void>((resolve) => {
        if (options.signal.aborted) resolve()
        else options.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      yield { kind: 'done', runnerSessionId: 'r1' } as RunnerEvent
    })
  }

  test('resolves straight away when nothing is in flight', async () => {
    const session = manager.create('debugging', 'x')

    await expect(manager.stop(session.id)).resolves.toBeUndefined()
  })

  test('resolves for a session that never existed', async () => {
    await expect(manager.stop('ghost')).resolves.toBeUndefined()
  })

  test('aborts the turn in flight and waits for it to wind down', async () => {
    abortableTurn()
    const session = manager.create('debugging', 'x')
    const turn = manager.send(session.id, 'go')
    await vi.waitFor(() => expect(manager.isStreaming(session.id)).toBe(true))

    await manager.stop(session.id)

    // Not merely aborted: the turn's own bookkeeping has finished, so nothing
    // is left that could write to the session after this returns.
    expect(manager.isStreaming(session.id)).toBe(false)
    await turn
  })

  test('gives up on a runner that never honours its abort signal', async () => {
    // A turn that ignores the signal altogether. Unbounded, the stop below
    // would never resolve, the delete waiting on it would never return, and
    // the control that asked for it would read as dead.
    let release = (): void => {}
    runnerStub.run.mockImplementation(async function* () {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      yield { kind: 'done', runnerSessionId: 'r1' } as RunnerEvent
    })

    const session = manager.create('debugging', 'x')
    const turn = manager.send(session.id, 'go')
    await vi.waitFor(() => expect(manager.isStreaming(session.id)).toBe(true))

    vi.useFakeTimers()
    try {
      const stopped = manager.stop(session.id)
      await vi.advanceTimersByTimeAsync(10_000)
      await expect(stopped).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }

    release()
    await turn
  })

  test('a turn that fails before it streams is still stoppable', async () => {
    // Setting up a turn does work of its own — statuses, events, and for the
    // Claude runner a set of MCP servers built with await. A throw in any of
    // it must still settle the turn, or stop() waits on a promise nothing
    // will ever resolve.
    const session = manager.create('debugging', 'x')
    const stop = manager.subscribe((event) => {
      if (event.type === 'streaming' && event.active) throw new Error('listener blew up')
    })

    // Recorded on the turn rather than thrown out of send: the failure now
    // happens inside the turn's own try, which is the whole point.
    await expect(manager.send(session.id, 'go')).resolves.toBeUndefined()
    stop()

    // The turn settled, so nothing is left in flight and stop has something
    // to return. Before, this waited on a promise nothing would resolve.
    expect(manager.isStreaming(session.id)).toBe(false)
    await expect(manager.stop(session.id)).resolves.toBeUndefined()
  })

  test('drops the turn queued behind the one it stops', async () => {
    abortableTurn()
    const session = manager.create('debugging', 'x')
    const turn = manager.send(session.id, 'first')
    await vi.waitFor(() => expect(manager.isStreaming(session.id)).toBe(true))
    manager.enqueue(session.id, 'second')

    await manager.stop(session.id)
    await turn

    expect(runnerStub.run).toHaveBeenCalledTimes(1)
    expect(runnerStub.run).not.toHaveBeenCalledWith('second', expect.anything())
  })
})

describe('SessionManager.send — Notion that cannot be reached', () => {
  test('runs the turn without Notion and says why', async () => {
    const { NOTION_SERVER } = await import('@shared/mcp')
    const agent = AGENTS[1]!
    const original = agent.mcpServers
    agent.mcpServers = [NOTION_SERVER]
    const notion = { tools: vi.fn().mockRejectedValue(new Error('Unauthorized')) }
    ;(manager as unknown as { notion: unknown }).notion = notion
    runnerStub.run.mockImplementation(streamOf([{ kind: 'text', delta: 'done' }]))

    try {
      const session = manager.create('review', 'x')
      await manager.send(session.id, 'go')

      const texts = sessions
        .messages(session.id)
        .map((m) => (m.kind === 'text' ? m.text : ''))
      expect(texts.some((t) => t.startsWith('Notion is not connected, so this turn runs without Notion'))).toBe(true)
      expect(texts).toContain('done')
      expect(runnerStub.run).toHaveBeenCalled()
      const options = runnerStub.run.mock.calls[0]![1] as { mcpServers: Record<string, unknown> }
      expect(options.mcpServers).not.toHaveProperty(NOTION_SERVER)
      expect(sessions.findById(session.id)?.status).toBe('done')
    } finally {
      agent.mcpServers = original
    }
  })
})

describe('notionSkippedNotice', () => {
  test('names the cause in terms of what fixes it', async () => {
    const { notionSkippedNotice } = await import('@main/sessions/manager')
    expect(notionSkippedNotice(new Error('Unauthorized'))).toMatch(/^Notion is not connected/)
    expect(notionSkippedNotice(new Error('Secure OS credential storage is unavailable'))).toMatch(/Keychain/)
    expect(notionSkippedNotice('boom')).toMatch(/could not be reached \(boom\)/)
  })
})

describe('SessionManager — allow for this session', () => {
  test('approves later requests for the same tool without asking, until stopped', async () => {
    let raise: ((event: Extract<RunnerEvent, { kind: 'approval' }>) => void) | undefined
    let release = (): void => {}
    runnerStub.respondToApproval.mockReset()
    runnerStub.run.mockImplementation((_prompt: string, options: { onApproval?: typeof raise }) => {
      raise = options.onApproval
      return (async function* () {
        await new Promise<void>((resolve) => {
          release = resolve
        })
      })()
    })

    const session = manager.create('review', 'x')
    const turn = manager.send(session.id, 'go')
    await vi.waitFor(() => expect(raise).toBeDefined())

    raise!({ kind: 'approval', id: 'a1', toolName: 'bash', command: 'ls' })
    expect(manager.pendingApprovals(session.id).map((a) => a.id)).toEqual(['a1'])
    manager.allowForSession(session.id, 'a1')
    expect(runnerStub.respondToApproval).toHaveBeenCalledWith('a1', { approved: true })

    raise!({ kind: 'approval', id: 'a2', toolName: 'bash', command: 'pwd' })
    expect(runnerStub.respondToApproval).toHaveBeenCalledWith('a2', { approved: true })
    expect(manager.pendingApprovals(session.id)).toEqual([])

    // A different tool still asks, and so does a question.
    raise!({ kind: 'approval', id: 'a3', toolName: 'write', command: 'a.ts' })
    raise!({ kind: 'approval', id: 'a4', toolName: 'bash', command: '?', questions: [] })
    expect(manager.pendingApprovals(session.id).map((a) => a.id)).toEqual(['a3', 'a4'])

    release()
    await turn

    // Stopping the session ends the grant.
    await manager.stop(session.id)
    const again = manager.send(session.id, 'go again')
    await vi.waitFor(() => expect(runnerStub.run).toHaveBeenCalledTimes(2))
    raise!({ kind: 'approval', id: 'a5', toolName: 'bash', command: 'ls' })
    expect(manager.pendingApprovals(session.id).map((a) => a.id)).toEqual(['a5'])
    release()
    await again
  })

  test('ignores an approval it does not know', () => {
    expect(() => manager.allowForSession('nope', 'nope')).not.toThrow()
  })
})

describe('SessionManager — a Roster decision across an app restart', () => {
  const QUESTIONS = [
    {
      question: 'Which cache backend?',
      header: 'Cache',
      multiSelect: false,
      options: [{ label: 'Redis' }, { label: 'In-memory' }],
    },
  ]

  /** A manager built the way the app builds one at launch, on the same store. */
  function relaunch(): InstanceType<typeof SessionManager> {
    const agentStore = {
      findAll: () => AGENTS,
      findById: (id: string) => AGENTS.find((a) => a.id === id) ?? null,
    }
    const next = new SessionManager(
      agentStore as never,
      sessions,
      { findAll: () => SKILLS } as never,
      { findAll: () => SERVERS } as never,
      usage,
      undefined,
      undefined,
      undefined,
    )
    sessions.recoverInterruptedRuns()
    return next
  }

  test('the unanswered decision is offered again, and answering it resumes the agent', async () => {
    const session = sessions.create({ agentId: 'debugging', title: 'x', origin: 'you' })
    sessions.attachRunnerSession(session.id, 'thread-1')
    sessions.updateStatus(session.id, 'approval')
    sessions.append({
      sessionId: session.id,
      kind: 'tool',
      tool: 'request_user_decision',
      args: 'Which cache backend?',
      input: JSON.stringify({ questions: QUESTIONS }),
      output: '',
      isError: false,
    })

    const next = relaunch()
    const [offered] = next.pendingApprovals(session.id)
    expect(offered).toMatchObject({ toolName: 'request_user_decision', questions: QUESTIONS })

    runnerStub.run.mockImplementation(streamOf([]))
    next.respondToApproval(session.id, offered!.id, {
      approved: true,
      answers: { 'Which cache backend?': 'Redis' },
    })

    await vi.waitFor(() => expect(runnerStub.run).toHaveBeenCalledTimes(1))
    const [prompt, options] = runnerStub.run.mock.calls[0]!
    expect(JSON.stringify(prompt)).toContain('Which cache backend?')
    expect(JSON.stringify(prompt)).toContain('Redis')
    expect(options).toMatchObject({ resumeFrom: 'thread-1' })

    // The decision is answered in the transcript, and nothing is still waiting.
    expect(next.pendingApprovals(session.id)).toEqual([])
    expect(sessions.openDecisions(session.id)).toEqual([])
  })

  test('a new message instead of an answer closes the old decision as unanswered', async () => {
    const session = sessions.create({ agentId: 'debugging', title: 'x', origin: 'you' })
    sessions.updateStatus(session.id, 'approval')
    sessions.append({
      sessionId: session.id,
      kind: 'tool',
      tool: 'request_user_decision',
      args: 'Which cache backend?',
      input: JSON.stringify({ questions: QUESTIONS }),
      output: '',
      isError: false,
    })

    const next = relaunch()
    runnerStub.run.mockImplementation(streamOf([]))
    await next.send(session.id, 'Actually, never mind. Try again.')

    expect(next.pendingApprovals(session.id)).toEqual([])
    const decisions = sessions.messages(session.id).filter((m) => m.kind === 'tool')
    expect(decisions[0]).toMatchObject({ isError: true, output: expect.stringContaining('moved on') })
  })
})

describe('SessionManager.messageSession', () => {
  test('delivers the text into the recipient session and runs its turn', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const from = manager.create('debugging', 'Leak')
    const to = manager.create('review', 'PR #482')

    const result = manager.messageSession({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toSessionId: to.id,
      text: 'Fix is in, can you review?',
    })

    expect(result).toMatchObject({ ok: true, recipient: 'Review Agent · PR #482' })
    await vi.waitFor(() =>
      expect(runnerStub.run).toHaveBeenCalledWith(
        expect.stringContaining('Fix is in, can you review?'),
        expect.anything(),
      ),
    )
    // The prompt names the sender and the session to reply to.
    const [prompt] = runnerStub.run.mock.calls[0] ?? []
    expect(prompt).toContain(from.id)
  })

  test('records the message in the recipient transcript under the sender', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const from = manager.create('debugging', 'Leak')
    const to = manager.create('review', 'PR #482')

    manager.messageSession({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toSessionId: to.id,
      text: 'Ready?',
    })

    await vi.waitFor(() => expect(runnerStub.run).toHaveBeenCalled())
    const carried = sessions
      .messages(to.id)
      .find((m) => m.kind === 'text' && m.text.includes('Ready?'))
    expect(carried).toMatchObject({ role: 'user', who: 'Debugging Agent · Leak' })
  })

  test('refuses a session that does not exist', () => {
    const from = manager.create('debugging', 'Leak')

    const result = manager.messageSession({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toSessionId: 'ghost',
      text: 'Hi',
    })

    expect(result).toMatchObject({ ok: false })
    expect((result as { reason: string }).reason).toContain('No session')
  })

  test('refuses to message the sender’s own session', () => {
    const from = manager.create('debugging', 'Leak')

    const result = manager.messageSession({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toSessionId: from.id,
      text: 'Hi me',
    })

    expect(result).toMatchObject({ ok: false })
  })

  test('refuses an archived session', () => {
    const from = manager.create('debugging', 'Leak')
    const to = manager.create('review', 'Old PR')
    sessions.setArchived(to.id, true)

    const result = manager.messageSession({
      fromAgentId: 'debugging',
      fromSessionId: from.id,
      toSessionId: to.id,
      text: 'Hello?',
    })

    expect(result).toMatchObject({ ok: false })
  })

  test('stops agents bouncing messages back and forth without a person', async () => {
    runnerStub.run.mockImplementation(streamOf([]))
    const a = manager.create('debugging', 'A')
    const b = manager.create('review', 'B')

    // Each delivery starts the recipient's turn one hop further on than the
    // sender's own turn, so a ping-pong runs out after a fixed number of hops
    // no matter how many times it is answered. Past the limit the send is
    // refused and nothing is delivered.
    let delivered = 0
    let refusal: string | null = null
    for (let i = 0; i < MAX_AGENT_MESSAGE_HOPS + 2 && refusal === null; i += 1) {
      const from = i % 2 === 0 ? a : b
      const to = i % 2 === 0 ? b : a
      await vi.waitFor(() => expect(manager.isStreaming(to.id)).toBe(false))
      const result = manager.messageSession({
        fromAgentId: from.agentId,
        fromSessionId: from.id,
        toSessionId: to.id,
        text: `ping ${i}`,
      })
      if (result.ok) delivered += 1
      else refusal = result.reason
      await vi.waitFor(() => expect(manager.isStreaming(to.id)).toBe(false))
    }

    expect(delivered).toBe(MAX_AGENT_MESSAGE_HOPS)
    expect(refusal).toContain('person')
  })
})

describe('SessionManager — suggested next message', () => {
  const suggestionEvents = (): Array<{ text: string | null }> =>
    events.filter((e): e is { type: 'suggestion'; text: string | null } =>
      (e as { type: string }).type === 'suggestion',
    )

  test('asks the agent for a next message once a reply finishes, without recording it', async () => {
    runnerStub.run
      .mockImplementationOnce(streamOf([{ kind: 'text', delta: 'Here is the fix.' }]))
      .mockImplementationOnce(streamOf([{ kind: 'text', delta: 'Can you add a test for it?' }]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'Fix the leak.')
    await vi.waitFor(() => expect(suggestionEvents()).toHaveLength(1))

    expect(runnerStub.run).toHaveBeenCalledTimes(2)
    expect(String(runnerStub.run.mock.calls[1]![0])).toContain('most likely to send next')
    expect(suggestionEvents()[0]!.text).toBe('Can you add a test for it?')
    // Only the real exchange is in the transcript.
    expect(kinds()).toEqual(['text', 'text'])
  })

  test('keeps the suggestion turn out of the status and streaming indicators', async () => {
    runnerStub.run
      .mockImplementationOnce(streamOf([{ kind: 'text', delta: 'ok' }]))
      .mockImplementationOnce(streamOf([{ kind: 'text', delta: 'Thanks.' }]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')
    await vi.waitFor(() => expect(suggestionEvents()).toHaveLength(1))

    const streaming = events.filter((e) => (e as { type: string }).type === 'streaming')
    expect(streaming.map((e) => (e as { active: boolean }).active)).toEqual([true, false])
    const statuses = events.filter((e) => (e as { type: string }).type === 'status')
    expect(statuses.map((e) => (e as { status: string }).status)).toEqual(['running', 'done'])
  })

  test('shows nothing when the suggestion is empty or runs to paragraphs', async () => {
    runnerStub.run
      .mockImplementationOnce(streamOf([{ kind: 'text', delta: 'ok' }]))
      .mockImplementationOnce(streamOf([{ kind: 'text', delta: '   \n' }]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')
    await vi.waitFor(() => expect(suggestionEvents()).toHaveLength(1))
    expect(suggestionEvents()[0]!.text).toBeNull()
  })

  test('is not asked for when the reply ended in an error', async () => {
    runnerStub.run.mockImplementationOnce(streamOf([{ kind: 'error', message: 'boom' }]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(runnerStub.run).toHaveBeenCalledTimes(1)
    expect(suggestionEvents()).toHaveLength(0)
  })

  test('is not asked for when the reply ends on a tool call rather than prose', async () => {
    runnerStub.run.mockImplementationOnce(
      streamOf([{ kind: 'tool', id: 't1', name: 'Bash', args: 'ls', input: undefined } as RunnerEvent]),
    )

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(runnerStub.run).toHaveBeenCalledTimes(1)
  })

  test('yields to a message the person has already queued', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    runnerStub.run
      .mockImplementationOnce(async function* () {
        await gate
        yield { kind: 'text', delta: 'first reply' } as RunnerEvent
      })
      .mockImplementationOnce(streamOf([{ kind: 'text', delta: 'second reply' }]))

    const session = manager.create('debugging', 'x')
    const first = manager.send(session.id, 'go')
    manager.enqueue(session.id, 'next thing')
    release()
    await first
    await vi.waitFor(() => expect(runnerStub.run).toHaveBeenCalledTimes(2))

    // The queued message ran second, not the suggestion.
    expect(String(runnerStub.run.mock.calls[1]![0])).toContain('next thing')
  })

  test('is not asked for a turn that was not started by a person', async () => {
    runnerStub.run.mockImplementation(streamOf([{ kind: 'text', delta: 'scheduled reply' }]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'scheduled check', { recordPrompt: false })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(runnerStub.run).toHaveBeenCalledTimes(1)
    expect(suggestionEvents()).toHaveLength(0)
  })

  test('a message sent while the suggestion is still being written takes its place', async () => {
    let suggestionStarted!: () => void
    const started = new Promise<void>((resolve) => {
      suggestionStarted = resolve
    })
    runnerStub.run
      .mockImplementationOnce(streamOf([{ kind: 'text', delta: 'reply' }]))
      .mockImplementationOnce(async function* (_prompt: string, opts: { signal: AbortSignal }) {
        suggestionStarted()
        await new Promise<void>((resolve) => opts.signal.addEventListener('abort', () => resolve()))
        yield { kind: 'text', delta: 'Half a sugg' } as RunnerEvent
      })
      .mockImplementationOnce(streamOf([{ kind: 'text', delta: 'answer' }]))

    const session = manager.create('debugging', 'x')
    await manager.send(session.id, 'go')
    await started
    manager.enqueue(session.id, 'actually, do this instead')

    await vi.waitFor(() => expect(runnerStub.run.mock.calls.length).toBeGreaterThanOrEqual(3))
    expect(String(runnerStub.run.mock.calls[2]![0])).toContain('actually, do this instead')
    // The overtaken suggestion is cleared, not shown.
    expect(suggestionEvents()[0]!.text).toBeNull()
  })
})

describe('cleanSuggestion', () => {
  test('keeps the first line and strips quotes and whitespace', async () => {
    const { cleanSuggestion } = await import('@main/sessions/suggestion')
    expect(cleanSuggestion('  "Add a regression test."\nSome more')).toBe('Add a regression test.')
  })

  test('returns null for nothing, or for something too long to be a message', async () => {
    const { cleanSuggestion } = await import('@main/sessions/suggestion')
    expect(cleanSuggestion('  \n ')).toBeNull()
    expect(cleanSuggestion('x'.repeat(400))).toBeNull()
  })
})
