import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { AgentDetail } from '@/screens/AgentDetail'
import { useRoster } from '@/state/store'
import type { Session } from '@shared/types'
import { anAgent, aProject, aSession, aTask } from './factories'
import { installRosterApi } from './rosterApi'

// xterm needs a real canvas and devicePixelRatio, which jsdom does not
// provide. The terminal pane is verified against a live shell in the built
// app instead; here it only needs to be something AgentDetail can render.
vi.mock('@/terminal/TerminalPane', () => ({
  TerminalPane: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="terminal-pane">terminal for {sessionId}</div>
  ),
}))

/**
 * AgentDetail refetches its sessions on mount, so the bridge stub has to
 * serve them or the effect overwrites whatever the test seeded.
 */
function withSessions(sessions: Session[]): void {
  installRosterApi({ sessions: { listByAgent: vi.fn().mockResolvedValue(sessions) } })
  useRoster.setState({
    sessions: { debugging: sessions },
    ...(sessions[0] ? { sess: { debugging: sessions[0].id } } : {}),
  })
}

const INITIAL = useRoster.getState()

const AGENT = anAgent({ id: 'debugging', name: 'Debugging Agent' })

beforeEach(() => {
  useRoster.setState(INITIAL, true)
  installRosterApi()
  useRoster.setState({ agents: [AGENT], agentId: 'debugging', loaded: true })
})

describe('AgentDetail — chrome', () => {
  test('shows the breadcrumb, agent name, and model', async () => {
    render(<AgentDetail />)

    expect(screen.getByRole('button', { name: 'Agents' })).toBeInTheDocument()
    expect(await screen.findByText('Debugging Agent')).toBeInTheDocument()
    // Shown twice by design: the breadcrumb and the config rail's Model row.
    expect(screen.getAllByText('claude-opus-5')).toHaveLength(2)
  })

  test('offers a way back when the agent is gone from disk', async () => {
    useRoster.setState({ agentId: 'deleted' })
    render(<AgentDetail />)

    expect(screen.getByText(/no longer on disk/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Back to agents' }))
    expect(useRoster.getState().screen).toBe('grid')
  })

  test('switches between the chat and terminal panes', async () => {
    const user = userEvent.setup()
    withSessions([aSession({ id: 's1' })])
    render(<AgentDetail />)

    await user.click(screen.getByRole('tab', { name: 'Terminal' }))
    expect(useRoster.getState().mode).toBe('terminal')

    await user.click(screen.getByRole('tab', { name: 'Chat' }))
    expect(useRoster.getState().mode).toBe('chat')
  })
})

describe('AgentDetail — sessions', () => {
  test('prompts to create one when the agent has none', async () => {
    render(<AgentDetail />)
    expect(await screen.findByText('No sessions on this agent yet.')).toBeInTheDocument()
  })

  test('marks the active session tab', async () => {
    withSessions([aSession({ id: 's1', title: 'First' }), aSession({ id: 's2', title: 'Second' })])
    useRoster.setState({ sess: { debugging: 's2' } })
    render(<AgentDetail />)

    const active = await screen.findByRole('button', { name: /^Second/ })
    expect(active).toHaveAttribute('aria-current', 'true')
  })

  test('switching tabs changes the selected session', async () => {
    const user = userEvent.setup()
    withSessions([aSession({ id: 's1', title: 'First' }), aSession({ id: 's2', title: 'Second' })])
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: /^Second/ }))
    expect(useRoster.getState().sess['debugging']).toBe('s2')
  })

  test('shows the origin of an agent-opened session', async () => {
    withSessions([aSession({ id: 's1', origin: 'agent', from: 'Architect Agent' })])
    render(<AgentDetail />)

    const tab = await screen.findByRole('button', { name: /^Session leak/ })
    expect(within(tab).getByText('↳')).toBeInTheDocument()
    expect(within(tab).getByText('Architect Agent')).toBeInTheDocument()
  })

  test('labels an approval tab as needing the user and opens its command controls', async () => {
    const user = userEvent.setup()
    withSessions([
      aSession({ id: 's1', title: 'Ordinary work' }),
      aSession({ id: 's2', title: 'Force push', status: 'approval' }),
    ])
    useRoster.setState({
      approvals: {
        s2: [
          {
            id: 'a2',
            sessionId: 's2',
            toolName: 'Bash',
            command: 'git push --force',
            status: 'pending',
            createdAt: 0,
          },
        ],
      },
    })
    render(<AgentDetail />)

    const tab = await screen.findByRole('button', { name: /Force push.*needs you/i })
    expect(tab.parentElement).toHaveClass('border-amber-line-card')

    tab.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByText('git push --force')).toBeInTheDocument()
  })

  test('opens question controls from an approval tab using the same attention status', async () => {
    const user = userEvent.setup()
    withSessions([
      aSession({ id: 's1', title: 'Ordinary work' }),
      aSession({ id: 's2', title: 'Choose cache', status: 'approval' }),
    ])
    useRoster.setState({
      approvals: {
        s2: [
          {
            id: 'a2',
            sessionId: 's2',
            toolName: 'AskUserQuestion',
            command: 'Which cache backend?',
            questions: [
              {
                question: 'Which cache backend?',
                header: 'Cache',
                multiSelect: false,
                options: [{ label: 'Redis', description: 'Distributed' }],
              },
            ],
            status: 'pending',
            createdAt: 0,
          },
        ],
      },
    })
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: /Choose cache.*needs you/i }))
    expect(await screen.findByRole('button', { name: /Redis/ })).toBeInTheDocument()
  })

  test('does not add the attention label to sessions that are not awaiting approval', async () => {
    withSessions([
      aSession({ id: 's1', status: 'running' }),
      aSession({ id: 's2', status: 'done' }),
      aSession({ id: 's3', status: 'idle' }),
    ])
    render(<AgentDetail />)

    expect(await screen.findAllByRole('button', { name: /^Session leak/ })).toHaveLength(3)
    expect(screen.queryByText('needs you')).not.toBeInTheDocument()
  })
})

describe('AgentDetail — archiving a session', () => {
  test('offers Archive on each tab, not Delete', async () => {
    withSessions([aSession({ id: 's1', title: 'First' })])
    render(<AgentDetail />)

    expect(await screen.findByRole('button', { name: 'Archive session First' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Delete session/ })).not.toBeInTheDocument()
  })

  test('archives straight away, with no confirmation, and drops the tab', async () => {
    const archive = vi.fn().mockResolvedValue(aSession({ id: 's1', archivedAt: 1 }))
    installRosterApi({ sessions: { archive, listByAgent: vi.fn().mockResolvedValue([aSession({ id: 's1' }), aSession({ id: 's2', title: 'Kept' })]) } })
    useRoster.setState({ sessions: { debugging: [aSession({ id: 's1', title: 'First' }), aSession({ id: 's2', title: 'Kept' })] }, sess: { debugging: 's1' } })
    render(<AgentDetail />)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Archive session First' }))

    await waitFor(() => expect(archive).toHaveBeenCalledWith('s1'))
    await waitFor(() =>
      expect(useRoster.getState().sessions['debugging']?.map((session) => session.id)).toEqual(['s2']),
    )
  })

  test('falls back to another session when the open one is archived', async () => {
    const user = userEvent.setup()
    withSessions([aSession({ id: 's1', title: 'First' }), aSession({ id: 's2', title: 'Second' })])
    installRosterApi({
      sessions: {
        archive: vi.fn().mockResolvedValue(aSession({ id: 's1', archivedAt: 1 })),
        listByAgent: vi.fn().mockResolvedValue([aSession({ id: 's1', title: 'First' }), aSession({ id: 's2', title: 'Second' })]),
      },
    })
    useRoster.setState({ sess: { debugging: 's1' } })
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Archive session First' }))

    await waitFor(() => expect(useRoster.getState().sess['debugging']).toBe('s2'))
  })

  test('is disabled with a reason while a turn is running', async () => {
    withSessions([aSession({ id: 's1', title: 'Busy' })])
    useRoster.setState({ streaming: { s1: true } })
    render(<AgentDetail />)

    const button = await screen.findByRole('button', { name: 'Archive session Busy' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('title', 'Stop it first')
  })

  test('says why when the archive is refused', async () => {
    const archive = vi.fn().mockRejectedValue(new Error('Stop it first'))
    withSessions([aSession({ id: 's1', title: 'Racing' })])
    installRosterApi({ sessions: { archive, listByAgent: vi.fn().mockResolvedValue([aSession({ id: 's1', title: 'Racing' })]) } })
    render(<AgentDetail />)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Archive session Racing' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Stop it first')
  })
})

describe('AgentDetail — approval banner', () => {
  const APPROVAL = {
    id: 'a1',
    sessionId: 's1',
    toolName: 'Bash',
    command: 'git push --force origin fix/session-leak',
    status: 'pending' as const,
    createdAt: 0,
  }

  beforeEach(() => {
    withSessions([aSession({ id: 's1', status: 'approval' })])
    useRoster.setState({ approvals: { s1: [APPROVAL] } })
  })

  test('names the exact command awaiting approval', async () => {
    render(<AgentDetail />)

    expect(await screen.findByText(/Waiting on you/)).toBeInTheDocument()
    expect(screen.getByText('git push --force origin fix/session-leak')).toBeInTheDocument()
  })

  test('Approve answers the runner affirmatively', async () => {
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Approve' }))

    expect(window.roster.sessions.respondToApproval).toHaveBeenCalledWith('s1', 'a1', true)
  })

  test('Deny answers negatively', async () => {
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Deny' }))

    expect(window.roster.sessions.respondToApproval).toHaveBeenCalledWith('s1', 'a1', false)
  })

  test('Allow for session approves and remembers the tool', async () => {
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Allow Bash for session' }))

    expect(window.roster.sessions.allowForSession).toHaveBeenCalledWith('s1', 'a1')
  })

  test('offers no session grant for a sign-in', async () => {
    useRoster.setState({ approvals: { s1: [{ ...APPROVAL, toolName: 'sign_in', command: 'pi auth login openai' }] } })
    render(<AgentDetail />)

    expect(await screen.findByText(/Waiting on you/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /for session/ })).not.toBeInTheDocument()
  })

  test('the command text gives way before the buttons do', async () => {
    render(<AgentDetail />)

    const message = (await screen.findByText(/Waiting on you/)).closest('p')
    expect(message).toHaveClass('truncate', 'min-w-0', 'flex-1')

    const group = screen.getByRole('button', { name: 'Approve' }).parentElement
    expect(group).toHaveClass('flex-none', 'flex')
  })

  test('Deny and Approve are wide enough to read and hit comfortably', async () => {
    render(<AgentDetail />)

    for (const name of ['Deny', 'Approve']) {
      const button = await screen.findByRole('button', { name })
      expect(button).toHaveClass('min-w-[104px]', 'whitespace-nowrap', 'px-[16px]', 'py-[6px]', 'text-lg')
    }
  })

  test('the session grant never wraps its tool name', async () => {
    render(<AgentDetail />)

    const grant = await screen.findByRole('button', { name: 'Allow Bash for session' })
    expect(grant).toHaveClass('whitespace-nowrap', 'text-lg')
  })

  test('no banner when nothing is pending', async () => {
    useRoster.setState({ approvals: {} })
    render(<AgentDetail />)

    await waitFor(() => expect(screen.queryByText(/Waiting on you/)).not.toBeInTheDocument())
  })
})

describe('AgentDetail — answering a question', () => {
  const ASKING = {
    id: 'a1',
    sessionId: 's1',
    // Codex asks through Roster's MCP tool, not Claude's native question
    // tool. The renderer must key off structured questions, never this name.
    toolName: 'request_user_decision',
    command: 'Which cache backend?',
    questions: [
      {
        question: 'Which cache backend?',
        header: 'Cache',
        multiSelect: false,
        options: [
          { label: 'Redis', description: 'Distributed' },
          { label: 'None', description: 'Skip it' },
        ],
      },
    ],
    status: 'pending' as const,
    createdAt: 0,
  }

  beforeEach(() => {
    withSessions([aSession({ id: 's1', status: 'approval' })])
    useRoster.setState({ approvals: { s1: [ASKING] } })
  })

  test('the options are in the transcript, not the banner', async () => {
    render(<AgentDetail />)

    expect(await screen.findByRole('button', { name: /Redis/ })).toBeInTheDocument()
    // Approve/Deny is the wrong shape for a question — approving without an
    // answer only tells the agent nobody replied.
    expect(screen.queryByText(/Waiting on you/)).not.toBeInTheDocument()
  })

  test('a question still waiting is found again after a reload', async () => {
    // The store is empty on a fresh window, but the agent is still blocked
    // on the question. Nothing used to ask the main process for it, so the
    // turn simply looked dead.
    useRoster.setState({ approvals: {} })
    installRosterApi({
      sessions: {
        listByAgent: vi.fn().mockResolvedValue([aSession({ id: 's1', status: 'approval' })]),
        pendingApprovals: vi.fn().mockResolvedValue([ASKING]),
      },
    })

    render(<AgentDetail />)

    expect(await screen.findByRole('button', { name: /Redis/ })).toBeInTheDocument()
  })

  test('a question waiting behind another approval is still asked', async () => {
    const command = {
      id: 'a0',
      sessionId: 's1',
      toolName: 'Bash',
      command: 'git push',
      status: 'pending' as const,
      createdAt: 0,
    }
    useRoster.setState({ approvals: { s1: [command, ASKING] } })

    render(<AgentDetail />)

    // Only approvals[0] used to be read, so a question queued behind a
    // command was never put to the user at all.
    expect(await screen.findByRole('button', { name: /Redis/ })).toBeInTheDocument()
    expect(screen.getByText(/Waiting on you/)).toBeInTheDocument()
  })

  test('the banner answers the command, not the question', async () => {
    const command = {
      id: 'a0',
      sessionId: 's1',
      toolName: 'Bash',
      command: 'git push',
      status: 'pending' as const,
      createdAt: 0,
    }
    useRoster.setState({ approvals: { s1: [command, ASKING] } })
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Approve' }))

    expect(window.roster.sessions.respondToApproval).toHaveBeenCalledWith('s1', 'a0', true)
  })

  test('clicking an option answers the pending approval', async () => {
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: /Redis/ }))

    expect(window.roster.sessions.respondToApproval).toHaveBeenCalledWith('s1', 'a1', true, {
      'Which cache backend?': 'Redis',
    })
  })

  test('Skip allows the call with nothing filled in', async () => {
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Skip' }))

    expect(window.roster.sessions.respondToApproval).toHaveBeenCalledWith('s1', 'a1', true, {})
  })

  test('an approval with no questions still uses the banner', async () => {
    useRoster.setState({
      approvals: { s1: [{ ...ASKING, toolName: 'Bash', command: 'git push', questions: undefined }] },
    })
    render(<AgentDetail />)

    expect(await screen.findByText(/Waiting on you/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Redis/ })).not.toBeInTheDocument()
  })
})

describe('AgentDetail — approving a plan', () => {
  const PLAN = {
    id: 'a1',
    sessionId: 's1',
    toolName: 'ExitPlanMode',
    command: '## Fix the connection pool leak',
    status: 'pending' as const,
    createdAt: 0,
  }

  beforeEach(() => {
    withSessions([aSession({ id: 's1', status: 'approval' })])
    useRoster.setState({ approvals: { s1: [PLAN] }, planMode: { s1: true } })
  })

  test('reads as a plan rather than as a command to run', async () => {
    render(<AgentDetail />)

    expect(await screen.findByText(/agent has a plan/)).toBeInTheDocument()
    expect(screen.getByText('## Fix the connection pool leak')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start work' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Keep planning' })).toBeInTheDocument()
  })

  test('starting work takes the session out of plan mode', async () => {
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Start work' }))

    // Otherwise the next turn would still refuse to edit, and the agent would
    // re-plan the work it was just told to start.
    expect(window.roster.sessions.respondToApproval).toHaveBeenCalledWith('s1', 'a1', true)
    expect(useRoster.getState().planMode['s1']).toBe(false)
  })

  test('keeping planning leaves plan mode on', async () => {
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Keep planning' }))

    expect(window.roster.sessions.respondToApproval).toHaveBeenCalledWith('s1', 'a1', false)
    expect(useRoster.getState().planMode['s1']).toBe(true)
  })

  test('offers to read the plan properly when there is one to read', async () => {
    useRoster.setState({ approvals: { s1: [{ ...PLAN, planId: 'plan-1' }] } })
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Review plan' }))

    expect(useRoster.getState().openPlanId).toBe('plan-1')
  })

  test('answering a plan it never captured is unchanged', async () => {
    render(<AgentDetail />)

    // A plan from before this feature, or from a runner that has no plan
    // mode: the old two-button banner is still the whole of it.
    expect(await screen.findByRole('button', { name: 'Start work' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Review plan' })).not.toBeInTheDocument()
  })

  test('mounts the plan modal once one is open', async () => {
    installRosterApi({
      plans: {
        read: vi.fn().mockResolvedValue({
          plan: {
            id: 'plan-1',
            sessionId: 's1',
            agentId: 'debugging',
            title: 'Fix the pool leak',
            status: 'draft',
            version: 1,
            createdAt: 0,
            updatedAt: 0,
          },
          body: '## Steps\n\n- reproduce\n',
        }),
        comments: vi.fn().mockResolvedValue([]),
      },
      sessions: { listByAgent: vi.fn().mockResolvedValue([aSession({ id: 's1' })]) },
    })
    useRoster.setState({ openPlanId: 'plan-1' })

    render(<AgentDetail />)

    expect(await screen.findByRole('heading', { name: 'Steps' })).toBeInTheDocument()
  })
})

describe('AgentDetail — config rail', () => {
  test('lists the agent configuration', async () => {
    render(<AgentDetail />)

    expect(await screen.findByText('Runner')).toBeInTheDocument()
    expect(screen.getByText('claude')).toBeInTheDocument()
    expect(screen.getByText('~/work/api')).toBeInTheDocument()
    expect(screen.getByText('filesystem')).toBeInTheDocument()
  })

  test('splits a Pi model into its provider and its model name', async () => {
    useRoster.setState({
      agents: [anAgent({ runner: 'pi', model: 'anthropic/claude-sonnet-4-5' })],
    })
    render(<AgentDetail />)

    expect(await screen.findByText('Provider')).toBeInTheDocument()
    expect(screen.getByText('anthropic')).toBeInTheDocument()
    // The rail's Model row carries the bare id, not the prefixed key.
    expect(screen.getByText('claude-sonnet-4-5')).toBeInTheDocument()
  })

  test('omits the Provider row when the model names no provider', async () => {
    render(<AgentDetail />)

    expect(await screen.findByText('Runner')).toBeInTheDocument()
    expect(screen.queryByText('Provider')).toBeNull()
  })

  test('surfaces why an agent cannot run', async () => {
    useRoster.setState({
      agents: [
        anAgent({ status: 'error', statusDetail: 'not signed in — run `claude auth login`' }),
      ],
    })
    render(<AgentDetail />)

    expect(await screen.findByText(/not signed in/)).toBeInTheDocument()
  })

  test('Edit opens the modal with a draft snapshot', async () => {
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Edit' }))

    expect(useRoster.getState().editOpen).toBe(true)
    expect(useRoster.getState().draft?.model).toBe('claude-opus-5')
  })

  test('Manage jumps to the Skills screen', async () => {
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Manage' }))
    expect(useRoster.getState().screen).toBe('skills')
  })
})

describe('AgentDetail — usage readout', () => {
  test('shows persisted tokens and spend for the open session', async () => {
    withSessions([aSession({ id: 's1' })])
    useRoster.setState({
      usage: {
        s1: {
          sessionId: 's1',
          inputTokens: 100_000,
          outputTokens: 18_402,
          totalTokens: 118402,
          costUsd: 1.24,
          context: { freshTokens: 18_000, cachedTokens: 100_000, outputTokens: 0 },
        },
      },
    })
    render(<AgentDetail />)

    expect(await screen.findByText('118,402')).toBeInTheDocument()
    expect(screen.getByText('$1.24')).toBeInTheDocument()
    // Derived from the model's window, not from a number stored at turn time
    // that goes stale the moment the agent's model changes. 118k of 1M used.
    expect(screen.getByText('88% free')).toBeInTheDocument()
    // The hover card names the parts of what is in use.
    expect(screen.getByText('Cached')).toBeInTheDocument()
    expect(screen.getByText('100,000')).toBeInTheDocument()
  })

  test('uses the window occupancy, not the turn total, for the wheel', async () => {
    // Turn totals add up every request in the turn, so a long agentic turn
    // would show a nearly full window while the window is far from full.
    withSessions([aSession({ id: 's1' })])
    useRoster.setState({
      usage: {
        s1: {
          sessionId: 's1',
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 900_000,
          costUsd: 0,
          context: { freshTokens: 10_000, cachedTokens: 0, outputTokens: 0 },
        },
      },
    })
    render(<AgentDetail />)

    expect(await screen.findByText('99% free')).toBeInTheDocument()
  })

  test('says so rather than drawing a bar for a model it cannot size', async () => {
    // Codex serves whatever slugs are in the user's models_cache.json, so an
    // unknown window is routine. An empty bar would read as "plenty of room".
    withSessions([aSession({ id: 's1' })])
    useRoster.setState({
      agents: [anAgent({ id: 'debugging', model: 'gpt-6-unreleased' })],
      usage: {
        s1: {
          sessionId: 's1',
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 900_000,
          costUsd: 0.1,
        },
      },
    })
    render(<AgentDetail />)

    expect(
      await screen.findByText('window unknown for gpt-6-unreleased'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/% free/)).not.toBeInTheDocument()
  })

  test('counts the cached tokens, matching the grid card', async () => {
    withSessions([aSession({ id: 's1' })])
    useRoster.setState({
      usage: {
        s1: {
          sessionId: 's1',
          inputTokens: 18,
          outputTokens: 297,
          totalTokens: 77_913,
          costUsd: 0.94,
        },
      },
    })
    render(<AgentDetail />)

    // Not 315 — the rail used to disagree with the grid about the same turn.
    expect(await screen.findByText('77,913')).toBeInTheDocument()
  })

  test('labels an unavailable Codex estimate rather than rendering zero spend', async () => {
    withSessions([aSession({ id: 's1' })])
    useRoster.setState({
      usage: { s1: { sessionId: 's1', inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0, costType: 'unavailable' } },
    })
    render(<AgentDetail />)

    expect(await screen.findByText('Estimate unavailable')).toBeInTheDocument()
  })

  test('opens on the newest session rather than none', async () => {
    // The sidebar and the card body name no session, so the pane used to
    // come up empty beside a tab strip full of them. Deliberately not using
    // withSessions, which pre-selects one and would hide this.
    const sessions = [aSession({ id: 'old' }), aSession({ id: 'newest' })]
    installRosterApi({ sessions: { listByAgent: vi.fn().mockResolvedValue(sessions) } })
    useRoster.setState({ sessions: { debugging: sessions }, sess: {} })
    render(<AgentDetail />)

    await waitFor(() => expect(useRoster.getState().sess['debugging']).toBe('newest'))
  })

  test('says no session is open rather than showing zeros', async () => {
    installRosterApi({ sessions: { listByAgent: vi.fn().mockResolvedValue([]) } })
    useRoster.setState({ sessions: { debugging: [] }, sess: {} })
    render(<AgentDetail />)

    expect(await screen.findByText('No session open.')).toBeInTheDocument()
    expect(screen.queryByText(/% free/)).not.toBeInTheDocument()
  })

  test('uses the window the runner reported for a model the table does not know', async () => {
    // Pi agents name their models Pi's way, and the runner knows the window
    // better than Roster's table does.
    withSessions([aSession({ id: 's1' })])
    useRoster.setState({
      agents: [anAgent({ id: 'debugging', model: 'anthropic/claude-opus-5-5' })],
      usage: {
        s1: {
          sessionId: 's1',
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 10_000,
          costUsd: 0,
          context: { freshTokens: 10_000, cachedTokens: 0, outputTokens: 0, windowTokens: 1_000_000 },
        },
      },
    })
    render(<AgentDetail />)

    expect(await screen.findByText('99% free')).toBeInTheDocument()
  })

  test('says the window is not reported before a turn has recorded one', async () => {
    // A figure drawn from nothing would read as a full wheel of free space.
    withSessions([aSession({ id: 's1' })])
    render(<AgentDetail />)

    expect(await screen.findByText('not reported yet')).toBeInTheDocument()
    expect(screen.queryByText(/% free/)).not.toBeInTheDocument()
  })
})

describe('AgentDetail — activity indicator', () => {
  test('shows what the agent is doing while a turn runs', async () => {
    withSessions([aSession({ id: 's1' })])
    useRoster.setState({ streaming: { s1: true }, activity: { s1: 'Running pytest -k leak …' } })
    render(<AgentDetail />)

    expect(await screen.findByText('Running pytest -k leak …')).toBeInTheDocument()
  })

  test('falls back to a generic line before any activity is reported', async () => {
    withSessions([aSession({ id: 's1' })])
    useRoster.setState({ streaming: { s1: true } })
    render(<AgentDetail />)

    expect(await screen.findByText('Debugging Agent is working…')).toBeInTheDocument()
  })

  test('shows nothing once the turn is over', async () => {
    withSessions([aSession({ id: 's1' })])
    useRoster.setState({ streaming: { s1: false } })
    render(<AgentDetail />)

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument(),
    )
  })
})

describe('AgentDetail — filing a session under a project', () => {
  const SESSION = aSession({ id: 's1', agentId: 'debugging', title: 'Pool leak' })

  test('offers no picker until projects exist', async () => {
    withSessions([SESSION])
    render(<AgentDetail />)

    await waitFor(() => expect(screen.getByText('Pool leak')).toBeInTheDocument())
    expect(screen.queryByLabelText('Session project')).not.toBeInTheDocument()
  })

  test('shows the session as unfiled by default', async () => {
    withSessions([SESSION])
    useRoster.setState({ projects: [aProject({ id: 'p1', name: 'API reliability' })] })
    render(<AgentDetail />)

    expect(await screen.findByLabelText('Session project')).toHaveValue('none')
  })

  test('shows the project a session is already filed under', async () => {
    withSessions([{ ...SESSION, projectId: 'p1' }])
    useRoster.setState({ projects: [aProject({ id: 'p1', name: 'API reliability' })] })
    render(<AgentDetail />)

    expect(await screen.findByLabelText('Session project')).toHaveValue('p1')
  })

  test('filing it writes through and updates the session', async () => {
    const user = userEvent.setup()
    const filed = { ...SESSION, projectId: 'p1' }
    installRosterApi({
      sessions: {
        listByAgent: vi.fn().mockResolvedValue([SESSION]),
        setProject: vi.fn().mockResolvedValue(filed),
      },
    })
    useRoster.setState({
      sessions: { debugging: [SESSION] },
      sess: { debugging: 's1' },
      projects: [aProject({ id: 'p1', name: 'API reliability' })],
    })
    render(<AgentDetail />)

    await user.selectOptions(await screen.findByLabelText('Session project'), 'p1')

    await waitFor(() =>
      expect(window.roster.sessions.setProject).toHaveBeenCalledWith('s1', 'p1'),
    )
    await waitFor(() =>
      expect(useRoster.getState().sessions['debugging']?.[0]?.projectId).toBe('p1'),
    )
  })

  test('unfiling sends null rather than the sentinel', async () => {
    const user = userEvent.setup()
    const filed = { ...SESSION, projectId: 'p1' }
    installRosterApi({
      sessions: {
        listByAgent: vi.fn().mockResolvedValue([filed]),
        setProject: vi.fn().mockResolvedValue(SESSION),
      },
    })
    useRoster.setState({
      sessions: { debugging: [filed] },
      sess: { debugging: 's1' },
      projects: [aProject({ id: 'p1', name: 'API reliability' })],
    })
    render(<AgentDetail />)

    await user.selectOptions(await screen.findByLabelText('Session project'), 'none')

    await waitFor(() =>
      expect(window.roster.sessions.setProject).toHaveBeenCalledWith('s1', null),
    )
  })
})

describe('AgentDetail — finding a question again', () => {
  const QUESTIONS = [
    {
      question: 'Which cache backend?',
      header: 'Cache',
      multiSelect: false,
      options: [
        { label: 'Redis', description: 'Distributed' },
        { label: 'None', description: 'Skip it' },
      ],
    },
  ]

  const ASKING = {
    id: 'a1',
    sessionId: 's1',
    toolName: 'request_user_decision',
    command: 'Which cache backend?',
    questions: QUESTIONS,
    status: 'pending' as const,
    createdAt: 0,
  }

  /** The row the question left in the transcript when it was asked. */
  const ASKED_ROW = {
    id: 'm1',
    sessionId: 's1',
    kind: 'tool' as const,
    tool: 'request_user_decision',
    args: 'Which cache backend?',
    input: JSON.stringify({ questions: QUESTIONS }),
    output: '',
    isError: false,
    createdAt: 0,
  }

  beforeEach(() => {
    withSessions([aSession({ id: 's1', status: 'approval' })])
    useRoster.setState({ messages: { s1: [ASKED_ROW] } })
  })

  test('the row it left offers to bring the question back', async () => {
    useRoster.setState({ approvals: { s1: [ASKING] } })
    render(<AgentDetail />)

    expect(await screen.findByRole('button', { name: 'Show question' })).toBeInTheDocument()
  })

  test('clicking it scrolls the question into view', async () => {
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView')
    useRoster.setState({ approvals: { s1: [ASKING] } })
    render(<AgentDetail />)

    // fireEvent rather than userEvent: assistant-ui re-renders the row
    // between userEvent's pointerdown and its click, so the click lands on a
    // node that is no longer there.
    fireEvent.click(await screen.findByRole('button', { name: 'Show question' }))

    // The card sits below a transcript that may be long; the whole point is
    // getting back to it without hunting.
    expect(scrollIntoView).toHaveBeenCalled()
    scrollIntoView.mockRestore()
  })

  test('offers nothing once the question has been answered', async () => {
    // The agent has already been told; there is nothing left to answer.
    useRoster.setState({ approvals: { s1: [] } })
    render(<AgentDetail />)

    await screen.findByText('request_user_decision')
    expect(screen.queryByRole('button', { name: 'Show question' })).not.toBeInTheDocument()
  })

  test('offers nothing on a row that never asked anything', async () => {
    useRoster.setState({
      approvals: { s1: [ASKING] },
      messages: {
        s1: [
          {
            id: 'm2',
            sessionId: 's1',
            kind: 'tool' as const,
            tool: 'Bash',
            args: 'git push',
            output: 'done',
            isError: false,
            createdAt: 0,
          },
        ],
      },
    })
    render(<AgentDetail />)

    await screen.findByText('Bash')
    expect(screen.queryByRole('button', { name: 'Show question' })).not.toBeInTheDocument()
  })
})

describe('AgentDetail — the task a session answers', () => {
  const TASK = aTask({
    id: 'ROS-1',
    title: 'Fix connection pool leak on 504',
    status: 'in_progress',
  })

  test('says nothing about a task for an ordinary session', async () => {
    withSessions([aSession({ id: 'session-1' })])
    useRoster.setState({ tasks: [TASK] })
    render(<AgentDetail />)

    await screen.findByText('Debugging Agent')
    // A session opened from the sidebar answers no task, so the rail should
    // read exactly as it did before this existed.
    expect(screen.queryByRole('button', { name: /^Open ROS/ })).not.toBeInTheDocument()
  })

  test('names the task a mention opened the session from', async () => {
    withSessions([aSession({ id: 'session-1', taskId: 'ROS-1' })])
    useRoster.setState({ tasks: [TASK] })
    render(<AgentDetail />)

    const link = await screen.findByRole('button', { name: 'Open ROS-1' })
    expect(within(link).getByText('ROS-1')).toBeInTheDocument()
    expect(within(link).getByText('Fix connection pool leak on 504')).toBeInTheDocument()
  })

  test('opens the task on the board when the link is clicked', async () => {
    withSessions([aSession({ id: 'session-1', taskId: 'ROS-1' })])
    useRoster.setState({ tasks: [TASK] })
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Open ROS-1' }))

    const state = useRoster.getState()
    expect(state.screen).toBe('tasks')
    expect(state.openTaskId).toBe('ROS-1')
  })

  test('still names the task when the board has not been loaded', async () => {
    withSessions([aSession({ id: 'session-1', taskId: 'ROS-1' })])
    // The key lives on the session itself, so the link survives a board the
    // renderer has not read yet.
    useRoster.setState({ tasks: [] })
    render(<AgentDetail />)

    expect(await screen.findByRole('button', { name: 'Open ROS-1' })).toBeInTheDocument()
  })
})

describe('AgentDetail — every task the session is working on', () => {
  const ROS_1 = aTask({ id: 'ROS-1', title: 'Fix connection pool leak on 504' })
  const ROS_2 = aTask({ id: 'ROS-2', title: 'Review the migration plan' })

  test('lists the task of a session handed the work by a mention-opened session', async () => {
    // The handed-off session carries no task of its own; its chain does.
    withSessions([
      aSession({
        id: 'session-2',
        origin: 'agent',
        spawnedFrom: { agentId: 'debugging', sessionId: 'session-1', label: 'Debugging Agent' },
      }),
      aSession({ id: 'session-1', taskId: 'ROS-1' }),
    ])
    useRoster.setState({ tasks: [ROS_1, ROS_2] })
    render(<AgentDetail />)

    const link = await screen.findByRole('button', { name: 'Open ROS-1' })
    expect(within(link).getByText('Fix connection pool leak on 504')).toBeInTheDocument()
  })

  test('lists every task on the chain, and no task from another chain', async () => {
    withSessions([
      aSession({
        id: 'session-2',
        origin: 'agent',
        spawnedFrom: { agentId: 'debugging', sessionId: 'session-1', label: 'Debugging Agent' },
      }),
      aSession({ id: 'session-1', taskId: 'ROS-1' }),
      aSession({ id: 'session-9', taskId: 'ROS-2' }),
    ])
    useRoster.setState({ tasks: [ROS_1, ROS_2] })
    render(<AgentDetail />)

    expect(await screen.findByRole('button', { name: 'Open ROS-1' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open ROS-2' })).not.toBeInTheDocument()
  })

  test('opens a listed task on the board', async () => {
    withSessions([aSession({ id: 'session-1', taskId: 'ROS-1' })])
    useRoster.setState({ tasks: [ROS_1] })
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'Open ROS-1' }))

    expect(useRoster.getState().screen).toBe('tasks')
    expect(useRoster.getState().openTaskId).toBe('ROS-1')
  })
})

describe('AgentDetail — the flow a session belongs to', () => {
  const TASK = aTask({ id: 'ROS-1', title: 'Fix connection pool leak', projectId: 'proj-a' })

  /** A session handed the work from `root`, which lives on another agent. */
  const HANDED_TO = aSession({
    id: 'session-1',
    origin: 'agent',
    spawnedFrom: { agentId: 'architect', sessionId: 'root', label: 'Architect Agent' },
  })

  function withParent(parent: Session): void {
    useRoster.setState((s) => ({ sessions: { ...s.sessions, architect: [parent] } }))
  }

  test('says nothing for a session standing on its own', async () => {
    withSessions([aSession({ id: 'session-1' })])
    render(<AgentDetail />)

    await screen.findByText('Debugging Agent')
    expect(screen.queryByRole('button', { name: 'View workflow' })).not.toBeInTheDocument()
  })

  test('opens the graph filtered to the task a mention opened the session from', async () => {
    // Arrange
    withSessions([aSession({ id: 'session-1', taskId: 'ROS-1' })])
    useRoster.setState({ tasks: [TASK] })
    const user = userEvent.setup()
    render(<AgentDetail />)

    // Act
    await user.click(await screen.findByRole('button', { name: 'View workflow' }))

    // Assert
    const state = useRoster.getState()
    expect(state.screen).toBe('grid')
    expect(state.gridView).toBe('workflow')
    expect(state.workflowTaskId).toBe('ROS-1')
    expect(state.projectFilter).toBe('proj-a')
  })

  test('finds the task from a session the work was handed to', async () => {
    // A handed-off session carries no task of its own, so the only way to
    // the flow is back up the chain.
    withSessions([HANDED_TO])
    withParent(aSession({ id: 'root', agentId: 'architect', taskId: 'ROS-1' }))
    useRoster.setState({ tasks: [TASK] })
    const user = userEvent.setup()
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: 'View workflow' }))

    expect(useRoster.getState().workflowTaskId).toBe('ROS-1')
  })

  test('says why there is no workflow when no task started the chain', async () => {
    withSessions([HANDED_TO])
    withParent(aSession({ id: 'root', agentId: 'architect' }))
    render(<AgentDetail />)

    expect(await screen.findByRole('button', { name: 'View workflow' })).toBeDisabled()
    expect(screen.getByText(/No task opened this chain/)).toBeInTheDocument()
  })
})

describe('AgentDetail — naming a session', () => {
  const UNNAMED = aSession({ id: 's1', agentId: 'debugging', title: 'New session' })

  // The name lives in the session's tab: the first click on a tab selects it,
  // a second click on the open one names it. The rail holds no name box.
  const tabNamed = (name: string) => screen.findByRole('button', { name: new RegExp(`^${name}`) })

  test('a named session is listed by its name, not by what opened it', async () => {
    withSessions([{ ...UNNAMED, name: 'Pool leak on 504' }])
    render(<AgentDetail />)

    // Anchored: the tab's own archive control is labelled "Archive session
    // <name>", so an unanchored match finds both of them.
    expect(await tabNamed('Pool leak on 504')).toBeInTheDocument()
    // "New session" is what every session is created as; showing it on a tab
    // that has been named would be showing the wrong one of the two facts.
    expect(screen.queryByText('New session')).not.toBeInTheDocument()
  })

  test('an unnamed session still reads as something, and says it can be named', async () => {
    withSessions([UNNAMED])
    render(<AgentDetail />)

    // The tab still reads as something — the title it was created with.
    expect(await screen.findByText('New session')).toBeInTheDocument()
    expect(await tabNamed('New session')).toHaveAttribute('title', 'Click to name this session')
  })

  test('a named session says it can be renamed, in the tab', async () => {
    withSessions([{ ...UNNAMED, name: 'Pool leak on 504' }])
    render(<AgentDetail />)

    expect(await tabNamed('Pool leak on 504')).toHaveAttribute('title', 'Click to rename')
  })

  test('the session panel no longer carries a name box', async () => {
    withSessions([UNNAMED])
    render(<AgentDetail />)

    await tabNamed('New session')
    expect(screen.queryByText('Name this session')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Session name')).not.toBeInTheDocument()
  })

  test('selecting a tab that is not open does not open its name box', async () => {
    const user = userEvent.setup()
    const other = aSession({ id: 's2', agentId: 'debugging', title: 'Second' })
    withSessions([UNNAMED, other])
    render(<AgentDetail />)

    await user.click(await tabNamed('Second'))

    expect(useRoster.getState().sess['debugging']).toBe('s2')
    expect(useRoster.getState().namingSessionId).toBeNull()
  })

  test('naming one writes through and relabels it everywhere', async () => {
    const user = userEvent.setup()
    const named = { ...UNNAMED, name: 'Pool leak on 504' }
    installRosterApi({
      sessions: {
        listByAgent: vi.fn().mockResolvedValue([UNNAMED]),
        setName: vi.fn().mockResolvedValue(named),
      },
    })
    useRoster.setState({ sessions: { debugging: [UNNAMED] }, sess: { debugging: 's1' } })
    render(<AgentDetail />)

    await user.click(await tabNamed('New session'))
    await user.type(screen.getByLabelText('Session name'), 'Pool leak on 504{Enter}')

    await waitFor(() =>
      expect(window.roster.sessions.setName).toHaveBeenCalledWith('s1', 'Pool leak on 504'),
    )
    await waitFor(() =>
      expect(useRoster.getState().sessions['debugging']?.[0]?.name).toBe('Pool leak on 504'),
    )
    expect(await tabNamed('Pool leak on 504')).toBeInTheDocument()
  })

  test('a name that is only whitespace leaves the session unnamed', async () => {
    const user = userEvent.setup()
    installRosterApi({
      sessions: {
        listByAgent: vi.fn().mockResolvedValue([UNNAMED]),
        setName: vi.fn().mockResolvedValue(UNNAMED),
      },
    })
    useRoster.setState({ sessions: { debugging: [UNNAMED] }, sess: { debugging: 's1' } })
    render(<AgentDetail />)

    await user.click(await tabNamed('New session'))
    await user.type(screen.getByLabelText('Session name'), '   {Enter}')

    // Never blocking: the box closes, the session carries on unnamed, and
    // nothing is written that would have to be undone.
    await waitFor(() => expect(screen.queryByLabelText('Session name')).not.toBeInTheDocument())
    expect(await tabNamed('New session')).toBeInTheDocument()
    expect(window.roster.sessions.setName).not.toHaveBeenCalled()
  })

  test('clicking away saves what was typed rather than discarding it', async () => {
    const user = userEvent.setup()
    const named = { ...UNNAMED, name: 'Pool leak' }
    installRosterApi({
      sessions: {
        listByAgent: vi.fn().mockResolvedValue([UNNAMED]),
        setName: vi.fn().mockResolvedValue(named),
      },
    })
    useRoster.setState({ sessions: { debugging: [UNNAMED] }, sess: { debugging: 's1' } })
    render(<AgentDetail />)

    await user.click(await tabNamed('New session'))
    await user.type(screen.getByLabelText('Session name'), 'Pool leak')
    await user.tab()

    await waitFor(() => expect(window.roster.sessions.setName).toHaveBeenCalledWith('s1', 'Pool leak'))
    // Once only: Enter closes the box, and a close that also fired blur
    // would write the same name twice.
    expect(window.roster.sessions.setName).toHaveBeenCalledTimes(1)
  })

  test('Escape abandons the edit and keeps the name it had', async () => {
    const user = userEvent.setup()
    const named = { ...UNNAMED, name: 'Pool leak on 504' }
    installRosterApi({
      sessions: {
        listByAgent: vi.fn().mockResolvedValue([named]),
        setName: vi.fn().mockResolvedValue(named),
      },
    })
    useRoster.setState({ sessions: { debugging: [named] }, sess: { debugging: 's1' } })
    render(<AgentDetail />)

    await user.click(await tabNamed('Pool leak on 504'))
    await user.type(screen.getByLabelText('Session name'), ' rewritten{Escape}')

    expect(window.roster.sessions.setName).not.toHaveBeenCalled()
    expect(await tabNamed('Pool leak on 504')).toBeInTheDocument()
  })

  test('a failed write says so rather than showing a name nothing holds', async () => {
    const user = userEvent.setup()
    installRosterApi({
      sessions: {
        listByAgent: vi.fn().mockResolvedValue([UNNAMED]),
        setName: vi.fn().mockRejectedValue(new Error('unknown session "s1"')),
      },
    })
    useRoster.setState({ sessions: { debugging: [UNNAMED] }, sess: { debugging: 's1' } })
    render(<AgentDetail />)

    await user.click(await tabNamed('New session'))
    await user.type(screen.getByLabelText('Session name'), 'Pool leak{Enter}')

    expect(await screen.findByText(/unknown session/)).toBeInTheDocument()
    expect(useRoster.getState().sessions['debugging']?.[0]?.name).toBeNull()
  })

  test('opening a new session asks for its name straight away', async () => {
    const user = userEvent.setup()
    const created = aSession({ id: 's2', agentId: 'debugging', title: 'New session' })
    installRosterApi({
      sessions: {
        listByAgent: vi.fn().mockResolvedValue([UNNAMED]),
        create: vi.fn().mockResolvedValue(created),
      },
    })
    useRoster.setState({ sessions: { debugging: [UNNAMED] }, sess: { debugging: 's1' } })
    render(<AgentDetail />)

    await user.click(await screen.findByRole('button', { name: '+ New session' }))

    // The nudge: the box is open and waiting, but it does not take the caret.
    // The composer sets autoFocus={false}, so grabbing focus here would put
    // the first thing typed at a brand-new agent into the name field.
    const box = await screen.findByLabelText('Session name')
    expect(box).not.toHaveFocus()
    expect(useRoster.getState().namingSessionId).toBe('s2')
  })

  test('naming a session deliberately does take the caret', async () => {
    const user = userEvent.setup()
    installRosterApi({
      sessions: { listByAgent: vi.fn().mockResolvedValue([UNNAMED]) },
    })
    useRoster.setState({ sessions: { debugging: [UNNAMED] }, sess: { debugging: 's1' } })
    render(<AgentDetail />)

    await user.click(await tabNamed('New session'))

    // Asked for, rather than offered: here the caret is the whole point.
    expect(await screen.findByLabelText('Session name')).toHaveFocus()
  })
})

describe('AgentDetail — the configuration rail', () => {
  const SESSION = aSession({ id: 's1', agentId: 'debugging', title: 'Pool leak' })

  function configuration(): HTMLElement {
    const heading = screen.getByText('Configuration')
    return heading.closest('section') as HTMLElement
  }

  test('says where the session works, in place of the default directory', async () => {
    withSessions([SESSION])
    render(<AgentDetail />)

    const rail = configuration()
    expect(await within(rail).findByText('Working in')).toBeInTheDocument()
    expect(within(rail).queryByText('Default dir')).not.toBeInTheDocument()
  })

  test('shows the default directory under Working in when no session is open', () => {
    useRoster.setState({ sessions: { debugging: [] }, sess: {} })
    render(<AgentDetail />)

    const rail = configuration()
    expect(within(rail).getByText('Working in')).toBeInTheDocument()
    expect(within(rail).getByText('the agent’s default directory')).toBeInTheDocument()
  })

  test('the project picker sits in its own section below Configuration', async () => {
    withSessions([SESSION])
    useRoster.setState({ projects: [aProject({ id: 'p1', name: 'API reliability' })] })
    render(<AgentDetail />)

    const picker = await screen.findByLabelText('Session project')
    expect(picker).toHaveValue('none')
    // Not one of the text rows: a dropdown there reads as out of place.
    expect(configuration()).not.toContainElement(picker)
    const section = screen.getByText('Project').closest('section') as HTMLElement
    expect(section).toContainElement(picker)
    expect(configuration().compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  test('MCP server names wrap between whole names, never inside one', async () => {
    withSessions([SESSION])
    useRoster.setState({
      agents: [{ ...AGENT, mcpServers: ['chrome-devtools', 'notion'] }],
    })
    render(<AgentDetail />)

    const rail = configuration()
    const value = within(rail).getByText('MCP').nextElementSibling as HTMLElement
    expect(value).toHaveTextContent('chrome-devtools, notion')
    // Each name is its own unit, so a hyphen is never a place to break it.
    const name = within(value).getByText('chrome-devtools')
    expect(name).toHaveClass('inline-block')
    expect(name).toHaveClass('[overflow-wrap:anywhere]')
    expect(value).not.toHaveClass('break-all')
  })
})

