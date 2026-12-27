import { existsSync } from 'node:fs'
import { connect } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Agent, Approval } from '@shared/types'
import { MEMORY_SERVER, PLANS_SERVER, ROSTER_SERVER, TASKS_SERVER } from '@shared/mcp'
import type { McpLaunchSpec, StartOptions } from '@main/runners/types'
// Type only, so naming it here cannot load the module before the mocks below.
import type { McpBridge as Bridge } from '@main/runners/mcpBridge'
import type { SendOptions } from '@main/sessions/manager'

const runnerStub = {
  id: 'codex',
  detect: vi.fn(),
  models: vi.fn().mockResolvedValue([]),
  run: vi.fn(),
  respondToApproval: vi.fn(),
}

vi.mock('@main/runners/registry', () => ({
  getRunner: () => runnerStub,
  registerCustomRunners: vi.fn(),
  warmUpRunners: vi.fn(),
  allRunners: () => [runnerStub],
  isBuiltinRunner: () => true,
}))

/** The Claude path needs the SDK runtime the tests do not have. */
vi.mock('@main/runners/handoffTool', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@main/runners/handoffTool')>()),
  createRosterMcpServer: vi.fn().mockResolvedValue({ fake: 'roster' }),
}))

const { openDatabase } = await import('@main/core/db')
const { SessionStore } = await import('@main/core/store/sessions')
const { UsageStore } = await import('@main/core/store/usage')
const { ProjectStore } = await import('@main/core/store/projects')
const { TaskStore } = await import('@main/core/store/tasks')
const { PlanStore } = await import('@main/core/store/plans')
const { ProjectNotesStore } = await import('@main/core/store/projectNotes')
const { CodexRunner } = await import('@main/runners/codex')
const { McpBridge } = await import('@main/runners/mcpBridge')
const { ClaudeRunner } = await import('@main/runners/claude')
const { SessionManager } = await import('@main/sessions/manager')

function agent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 'codey',
    name: 'Codex Agent',
    runner: 'codex',
    model: 'gpt-5.5',
    cwd: '/work/api',
    cwdLabel: '~/work/api',
    systemPrompt: '',
    skills: [],
    mcpServers: [],
    hidden: false,
    status: 'idle',
    ...overrides,
  }
}

let agents: Agent[]
let home: string
let manager: InstanceType<typeof SessionManager>
let plans: InstanceType<typeof PlanStore>
let sessions: InstanceType<typeof SessionStore>
let started: StartOptions | null

/** The tools the bridge was serving while the turn was running. */
let served: { name: string; annotations: Record<string, unknown> }[]
let bridgeAddress: string | null
/**
 * The reply to a `propose_plan` call made from inside a turn.
 *
 * Module-level, matching `started`/`served`/`bridgeAddress` above: a
 * function-local `let` reassigned only from inside a nested closure hits a
 * control-flow narrowing bug in this project's pinned TypeScript 7 compiler,
 * which reports the post-call read as type `never`. Module scope sidesteps
 * it, and costs nothing extra since it is reset per test in `beforeEach`.
 */
let callResult: { isError?: boolean; content: { text: string }[] } | null

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'roster-codexsession-'))
  process.env['ROSTER_HOME'] = home
  agents = [agent(), agent({ id: 'other', name: 'Other Agent' })]
  started = null
  served = []
  bridgeAddress = null
  callResult = null

  Object.setPrototypeOf(runnerStub, CodexRunner.prototype)
  runnerStub.run.mockReset()
  runnerStub.run.mockImplementation((_prompt: string, options: StartOptions) => {
    started = options
    return (async function* () {
      // Read the tool list from inside the turn: the bridge only exists
      // while one is running, which is the behaviour worth pinning down.
      const spec = options.mcpServers[ROSTER_SERVER]
      if (spec) {
        bridgeAddress = spec.env['ROSTER_MCP_SOCKET'] ?? null
        served = await listOverBridge(spec)
      }
      yield { kind: 'done' as const, runnerSessionId: 'thread-1' }
    })()
  })

  const db = openDatabase(':memory:')
  plans = new PlanStore(db)
  sessions = new SessionStore(db)
  manager = new SessionManager(
    {
      findAll: () => agents,
      findById: (id: string) => agents.find((entry) => entry.id === id) ?? null,
    } as never,
    sessions,
    { findAll: () => [] } as never,
    { findAll: () => [] } as never,
    new UsageStore(db),
    { tasks: new TaskStore(db, () => null), projects: new ProjectStore(db) },
    plans,
    new ProjectNotesStore(),
  )
})

afterEach(async () => {
  delete process.env['ROSTER_HOME']
  await rm(home, { recursive: true, force: true })
})

/** Speaks the bridge's own protocol, as the stdio child would. */
function listOverBridge(
  spec: McpLaunchSpec,
): Promise<{ name: string; annotations: Record<string, unknown> }[]> {
  return new Promise((resolve, reject) => {
    const socket = connect(spec.env['ROSTER_MCP_SOCKET'] ?? '')
    let buffer = ''
    socket.on('error', reject)
    socket.on('data', (chunk) => {
      buffer += chunk.toString()
      if (!buffer.includes('\n')) return
      socket.destroy()
      resolve(
        (JSON.parse(buffer.slice(0, buffer.indexOf('\n'))) as { tools: never[] }).tools ?? [],
      )
    })
    socket.on('connect', () =>
      socket.write(`${JSON.stringify({ id: 1, op: 'list', token: spec.env['ROSTER_MCP_TOKEN'] })}\n`),
    )
  })
}

async function run(agentId = 'codey', options: SendOptions = {}): Promise<void> {
  const session = manager.create(agentId, 'Work')
  await manager.send(session.id, 'go', options)
}

/**
 * Calls one tool over the bridge, as the stdio child would.
 *
 * The bridge's `answer()` (mcpBridge.ts) spreads the handler's result
 * straight into the reply — `{ id, ...result }` — so `content` and
 * `isError` sit at the top level of the JSON line. There is no `.result`
 * wrapper to unwrap, unlike `list`'s `.tools`.
 */
function callOverBridge(
  spec: McpLaunchSpec,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; content: { text: string }[] }> {
  return new Promise((resolve, reject) => {
    const socket = connect(spec.env['ROSTER_MCP_SOCKET'] ?? '')
    let buffer = ''
    socket.on('error', reject)
    socket.on('data', (chunk) => {
      buffer += chunk.toString()
      if (!buffer.includes('\n')) return
      socket.destroy()
      resolve(JSON.parse(buffer.slice(0, buffer.indexOf('\n'))))
    })
    socket.on('connect', () =>
      socket.write(
        `${JSON.stringify({
          id: 1,
          op: 'call',
          name,
          args,
          token: spec.env['ROSTER_MCP_TOKEN'],
        })}\n`,
      ),
    )
  })
}

describe('a Codex agent’s MCP servers', () => {
  test('include Roster’s own, launched as a stdio server it can spawn', async () => {
    await run()

    const spec = started?.mcpServers[ROSTER_SERVER]
    expect(spec?.command).toBe(process.execPath)
    expect(spec?.args[0]).toMatch(/mcpStdio\./)
    expect(spec?.env['ELECTRON_RUN_AS_NODE']).toBe('1')
  })

  test('registers the shared roster tools, including child-session closure', async () => {
    await run()

    expect(served.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['list_agents', 'open_session', 'close_session', 'request_user_decision']),
    )
  })

  test('marks no roster tool destructive, child-session archiving included', async () => {
    await run()

    expect(served.find((tool) => tool.name === 'close_session')?.annotations).toMatchObject({
      destructiveHint: false,
      openWorldHint: false,
    })
    for (const tool of served) {
      expect(tool.annotations).toMatchObject({ destructiveHint: false, openWorldHint: false })
    }
  })
})

describe('a Codex agent asking Roster for a decision', () => {
  test('shows the existing question UI state and returns the selected answer to the MCP call', async () => {
    const approvals: Approval[] = []
    manager.subscribe((event) => {
      if (event.type !== 'approval') return
      approvals.push(event.approval)
      // A renderer can answer from the same event turn (for example, a
      // one-click option). The resolver must already be registered then.
      manager.respondToApproval(event.sessionId, event.approval.id, {
        approved: true,
        answers: { 'Which cache?': 'Redis' },
      })
    })

    runnerStub.run.mockImplementation((_prompt: string, options: StartOptions) =>
      (async function* () {
        const spec = options.mcpServers[ROSTER_SERVER]
        if (!spec) throw new Error('Roster MCP server was not configured')
        callResult = await callOverBridge(spec, 'request_user_decision', {
          questions: [
            {
              question: 'Which cache?',
              header: 'Cache',
              multi_select: false,
              options: [
                { label: 'Redis', description: 'Use Redis.' },
                { label: 'SQLite', description: 'Use SQLite.' },
              ],
            },
          ],
        })
        yield { kind: 'done' as const, runnerSessionId: 'thread-1' }
      })(),
    )

    const session = manager.create('codey', 'Ask')
    const turn = manager.send(session.id, 'ask first')
    await turn

    expect(approvals).toHaveLength(1)
    expect(approvals[0]?.questions?.[0]).toMatchObject({ question: 'Which cache?', header: 'Cache' })
    expect(callResult?.isError).toBeUndefined()
    expect(callResult?.content[0]?.text).toContain('Redis')
    expect(sessions.messages(session.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'tool',
          tool: 'request_user_decision',
          input: expect.stringContaining('Which cache?'),
          output: expect.stringContaining('Redis'),
        }),
      ]),
    )
    expect(manager.pendingApprovals(session.id)).toEqual([])
  })
})

describe('which of Roster’s tools a Codex agent gets', () => {
  test('is decided by its own mcp_servers, exactly as it is for Claude', async () => {
    agents = [agent({ mcpServers: [TASKS_SERVER, PLANS_SERVER] }), agents[1] as Agent]

    await run()

    const names = served.map((tool) => tool.name)
    expect(names).toContain('list_tasks')
    expect(names).toContain('record_pull_request')
    // Not enabled, so not offered — there is nothing to refuse it.
    expect(names).not.toContain('remember')
  })

  test('serves the roster affordances when no optional integrations are enabled', async () => {
    await run()

    expect(served.map((tool) => tool.name).sort()).toEqual([
      'close_session',
      'list_agents',
      'open_session',
      'rename_session',
      'request_user_decision',
      'send_message',
      'test_local_desktop',
    ])
  })

  test('excludes the project notes when the session is filed under no project', async () => {
    agents = [agent({ mcpServers: [MEMORY_SERVER] }), agents[1] as Agent]

    await run()

    expect(served.map((tool) => tool.name)).not.toContain('recall')
  })
})

describe('a Codex agent in plan mode', () => {
  test('is given propose_plan even when it has not enabled the plans server', async () => {
    // Arrange
    agents = [agent({ mcpServers: [] })]

    // Act
    await run('codey', { planMode: true })

    // Assert
    expect(served.map((tool) => tool.name)).toContain('propose_plan')
  })

  test('gets neither plan tool on an ordinary turn with no plans server', async () => {
    agents = [agent({ mcpServers: [] })]

    await run('codey')

    expect(served.map((tool) => tool.name)).not.toContain('propose_plan')
    expect(served.map((tool) => tool.name)).not.toContain('record_pull_request')
  })

  test('keeps the plan tools for a build turn, whose plan still reads as a draft when the gate runs', async () => {
    // The build turn is not a plan-mode turn. Without this the agent could
    // never report its pull request, and settleBuild would cycle the plan
    // back to draft — the exact trap this work closes.
    //
    // `capture` below leaves the plan at its default status, 'draft' — this
    // is deliberate, not an oversight. In the real flow, planFlow.approve()
    // enqueues the build turn before it marks the plan 'building', so the
    // gate in planToolsFor always sees a draft plan at this point. If that
    // gate were ever narrowed to check `status === 'building'` instead of
    // "a plan exists for this session", this test would fail — that is
    // exactly the regression it exists to catch.
    agents = [agent({ mcpServers: [] })]
    const session = manager.create('codey', 'Work')
    plans.capture({ sessionId: session.id, agentId: 'codey', body: '# Done\n' })

    await manager.send(session.id, 'build it')

    expect(served.map((tool) => tool.name)).toContain('record_pull_request')
  })
})

describe('a Codex agent presenting a plan', () => {
  test('a propose_plan call over the real socket lands a plan in the store', async () => {
    // Arrange
    agents = [agent({ mcpServers: [] })]
    runnerStub.run.mockImplementation((_prompt: string, options: StartOptions) => {
      return (async function* () {
        const spec = options.mcpServers[ROSTER_SERVER]
        if (spec) {
          callResult = await callOverBridge(spec, 'propose_plan', {
            plan: '# Cache the board\n\nWhy and how.',
          })
        }
        yield { kind: 'done' as const, runnerSessionId: 'thread-1' }
      })()
    })
    const session = manager.create('codey', 'Work')

    // Act
    await manager.send(session.id, 'research it', { planMode: true })

    // Assert
    expect(callResult?.isError).toBeFalsy()
    expect(plans.listBySession(session.id).map((plan) => plan.title)).toEqual(['Cache the board'])
  })

  test('leaves a tool row carrying the plan id, which is the only way in from the transcript', async () => {
    // Codex plans never reach the capture site in `handle`, because
    // normalizeCodex drops MCP tool events. Without a row of its own the plan
    // is written and then unreachable: the renderer opens a plan only from a
    // message or an approval carrying `planId`, and Codex raises neither.
    // Arrange
    agents = [agent({ mcpServers: [] })]
    runnerStub.run.mockImplementation((_prompt: string, options: StartOptions) => {
      return (async function* () {
        const spec = options.mcpServers[ROSTER_SERVER]
        if (spec) await callOverBridge(spec, 'propose_plan', { plan: '# Cache it\n\nHow.' })
        yield { kind: 'done' as const, runnerSessionId: 'thread-1' }
      })()
    })
    const session = manager.create('codey', 'Work')

    // Act
    await manager.send(session.id, 'research it', { planMode: true })

    // Assert
    const [plan] = plans.listBySession(session.id)
    const rows = sessions.messages(session.id).filter((message) => message.kind === 'tool')
    expect(plan).toBeDefined()
    expect(rows.map((row) => row.planId)).toContain(plan?.id)
    expect(rows.map((row) => row.args)).toContain('Cache it')
  })

  test('produces a plan indistinguishable from a Claude one', async () => {
    // The visualisation reads no runner field, which is what makes this
    // work for Codex without a single renderer change.
    agents = [agent({ mcpServers: [] })]
    runnerStub.run.mockImplementation((_prompt: string, options: StartOptions) => {
      return (async function* () {
        const spec = options.mcpServers[ROSTER_SERVER]
        if (spec) await callOverBridge(spec, 'propose_plan', { plan: '# A plan\n\nBody.' })
        yield { kind: 'done' as const, runnerSessionId: 'thread-1' }
      })()
    })
    const session = manager.create('codey', 'Work')

    await manager.send(session.id, 'research it', { planMode: true })

    const [plan] = plans.listBySession(session.id)
    expect(plan).toMatchObject({ status: 'draft', version: 1, title: 'A plan' })
    expect(plan?.prUrl).toBeUndefined()
  })
})

describe('the bridge’s lifetime', () => {
  test('ends with the turn, so no turn leaves a socket behind', async () => {
    await run()

    expect(bridgeAddress).not.toBeNull()
    expect(existsSync(bridgeAddress as string)).toBe(false)
  })

  test('ends even when the turn failed', async () => {
    runnerStub.run.mockImplementation((_prompt: string, options: StartOptions) => {
      bridgeAddress = options.mcpServers[ROSTER_SERVER]?.env['ROSTER_MCP_SOCKET'] ?? null
      return (async function* () {
        yield { kind: 'done' as const, runnerSessionId: '' }
        throw new Error('the CLI fell over')
      })()
    })

    await run()

    expect(bridgeAddress).not.toBeNull()
    expect(existsSync(bridgeAddress as string)).toBe(false)
  })
})

describe('a Claude agent', () => {
  test('is still given the servers in process, not a socket', async () => {
    Object.setPrototypeOf(runnerStub, ClaudeRunner.prototype)
    agents = [agent({ runner: 'claude' }), agents[1] as Agent]

    await run()

    expect(started?.mcpServers[ROSTER_SERVER]).toBeUndefined()
    expect(started?.inProcessMcpServers?.[ROSTER_SERVER]).toBeDefined()
  })
})

describe('a bridge that cannot be closed', () => {
  /**
   * A close that fails really does leave its directory behind — that is the
   * situation being simulated — so the test takes it away itself rather than
   * leaving one in the temp directory per run.
   */
  function refuseToClose(): { restore: () => Promise<void> } {
    const leaked: string[] = []
    const spy = vi
      .spyOn(McpBridge.prototype, 'close')
      .mockImplementationOnce(async function (this: Bridge) {
        leaked.push(this.dir)
        throw new Error('permission denied')
      })

    return {
      restore: async () => {
        spy.mockRestore()
        for (const dir of leaked) await rm(dir, { recursive: true, force: true })
      },
    }
  }

  test('does not leave the session reading as streaming for good', async () => {
    // Tearing the bridge down is the first thing the turn's `finally` does,
    // so a rejection there would skip every cleanup after it — the same
    // wedge the `try` was widened to prevent in the first place.
    const failing = refuseToClose()

    const session = manager.create('codey', 'Work')
    await manager.send(session.id, 'go')
    await failing.restore()

    expect(manager.isStreaming(session.id)).toBe(false)
  })

  test('still lets the turn finish and be recorded', async () => {
    const failing = refuseToClose()
    const written: string[] = []
    const original = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string) => {
      written.push(String(chunk))
      return true
    }) as typeof process.stderr.write

    const session = manager.create('codey', 'Work')
    try {
      await manager.send(session.id, 'go')
    } finally {
      process.stderr.write = original
      await failing.restore()
    }

    // Reported rather than swallowed, and the turn reached its end state.
    expect(written.join('')).toContain('could not close the bridge')
    expect(manager.isStreaming(session.id)).toBe(false)
  })
})

describe('the fixed local desktop test over the Codex bridge', () => {
  for (const planMode of [false, true]) {
    test(planMode ? 'cannot execute in plan mode' : 'routes through the app confirmation callback with the bound agent name', async () => {
      const execute = vi.fn().mockResolvedValue({ expected: 'proof', observed: 'proof', screenshot: 'data:image/png;base64,cHJvb2Y=' })
      manager.testLocalDesktop = execute
      runnerStub.run.mockImplementation((_prompt: string, options: StartOptions) => (async function* () {
        callResult = await callOverBridge(options.mcpServers[ROSTER_SERVER]!, 'test_local_desktop', {})
        yield { kind: 'done' as const, runnerSessionId: 'thread-1' }
      })())
      await run('codey', { planMode })
      if (planMode) {
        expect(execute).not.toHaveBeenCalled()
        expect(callResult?.isError).toBe(true)
      } else {
        expect(execute).toHaveBeenCalledWith('Codex Agent')
        expect(callResult?.content[0]?.text).toContain('Read back: proof')
      }
    })
  }
})
