import { Fragment, useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/shallow'
import type { Agent, Approval, Session } from '@shared/types'
import { EXIT_PLAN_MODE } from '@shared/plans'
import { isSessionNamed, sessionLabel } from '@shared/sessions'
import { sessionNeedsAttention, statusColor } from '@shared/status'
import { taskStatusColor } from '@shared/tasks'
import { contextUsed, contextWindowFor, splitModel, windowFraction } from '@shared/models'
import { ContextRing } from '@/components/ContextRing'
import { resolveWorkspace, type Workspace } from '@shared/workspace'
import { AssistantChatPane } from '@/chat/AssistantChatPane'
import { EditAgentModal } from './EditAgentModal'
import { SessionNameInput } from './SessionName'
import { SessionWorkflowLink } from './SessionWorkflowLink'
import { PlanModal } from './PlanModal'
import { messageFor } from '@/lib/errors'
import { flowEdges, sessionsByTask } from '@/state/workflow'
import { SectionLabel, Segmented, Select, StatusDot } from '@/components/primitives'
import { platformCapabilities } from '@/platform/capabilities'
import { TerminalPane } from '@/terminal/TerminalPane'
import { ESTIMATE_EXPLANATION, formatUsageCost } from '@/state/format'
import {
  agentStatus,
  NO_SESSIONS,
  reduceSessionEvent,
  projectOptionLabel,
  projectPickerProjects,
  selectCurrentAgent,
  useRoster,
  type PaneMode,
} from '@/state/store'

/** The "no project" option value, distinct from a real project id. */
const NO_PROJECT = 'none'

const MODES = [
  { value: 'chat' as const, label: 'Chat' },
  { value: 'terminal' as const, label: 'Terminal' },
]

/** A terminal is a shell on the machine running Roster; a browser with sign-in on is not offered one. */
function modesFor(): typeof MODES {
  return platformCapabilities().terminals ? MODES : MODES.filter((mode) => mode.value !== 'terminal')
}

export function AgentDetail() {
  const agent = useRoster(selectCurrentAgent)
  const go = useRoster((s) => s.go)

  if (!agent) {
    return (
      <div className="flex h-full items-center justify-center text-md text-dim">
        That agent is no longer on disk.{' '}
        <button
          type="button"
          onClick={() => go('grid')}
          className="ml-[6px] cursor-pointer border-0 bg-transparent p-0 font-ui text-md text-accent-light underline"
        >
          Back to agents
        </button>
      </div>
    )
  }

  return <AgentDetailBody agent={agent} />
}

function AgentDetailBody({ agent }: { agent: Agent }) {
  const openEdit = useRoster((s) => s.openEdit)
  const go = useRoster((s) => s.go)
  const mode = useRoster((s) => s.mode)
  const planMode = useRoster((s) => s.planMode)
  const togglePlanMode = useRoster((s) => s.togglePlanMode)
  const setMode = useRoster((s) => s.setMode)
  const sessions = useRoster(useShallow((s) => s.sessions[agent.id] ?? NO_SESSIONS))
  const activeId = useRoster((s) => s.sess[agent.id])
  const messages = useRoster(useShallow((s) => (activeId ? (s.messages[activeId] ?? []) : [])))
  const streaming = useRoster((s) => (activeId ? (s.streaming[activeId] ?? false) : false))
  const queuedCount = useRoster((s) => (activeId ? (s.queued[activeId] ?? 0) : 0))
  const activity = useRoster((s) => (activeId ? s.activity[activeId] : undefined))
  const suggestion = useRoster((s) => (activeId ? s.suggestions[activeId] : undefined))
  const approvals = useRoster(
    useShallow((s) => (activeId ? (s.approvals[activeId] ?? []) : [])),
  )
  const setSessions = useRoster((s) => s.setSessions)
  const setMessages = useRoster((s) => s.setMessages)
  const setUsage = useRoster((s) => s.setUsage)
  const setApprovals = useRoster((s) => s.setApprovals)
  const selectSession = useRoster((s) => s.selectSession)
  const setNamingSession = useRoster((s) => s.setNamingSession)
  const editOpen = useRoster((s) => s.editOpen)
  const openPlanId = useRoster((s) => s.openPlanId)
  const status = useRoster((s) => agentStatus(s, agent))
  const streamingSessions = useRoster((s) => s.streaming)
  const [sessionError, setSessionError] = useState<string | null>(null)

  // Sessions come from SQLite, not from the agent config, so they load per
  // agent rather than at startup.
  useEffect(() => {
    let cancelled = false
    void window.roster.sessions.listByAgent(agent.id).then((loaded) => {
      if (!cancelled) setSessions(agent.id, loaded)
    })
    return () => {
      cancelled = true
    }
  }, [agent.id, setSessions])

  useEffect(() => {
    if (!activeId) return
    let cancelled = false

    void window.roster.sessions.messages(activeId).then((loaded) => {
      if (!cancelled) setMessages(activeId, loaded)
    })
    // Usage is persisted, so a reopened session shows its real totals.
    void window.roster.sessions.usage(activeId).then((loaded) => {
      if (!cancelled && loaded) setUsage(activeId, loaded)
    })
    // An approval lives in the main process for as long as the agent is
    // blocked on it. Without this, reloading the window loses the question
    // while the agent is still waiting for its answer.
    void window.roster.sessions.pendingApprovals(activeId).then((loaded) => {
      if (cancelled || loaded.length === 0) return
      // Only when this window knows of none. While it is open the live events
      // are the truth, and a reply that arrived during this round trip would
      // otherwise be replaced by the answer to a question already gone.
      if ((useRoster.getState().approvals[activeId] ?? []).length > 0) return
      setApprovals(activeId, loaded)
    })

    return () => {
      cancelled = true
    }
  }, [activeId, setMessages, setUsage, setApprovals])

  // Opening an agent from the sidebar or a card body names no session, which
  // used to leave the tab strip full and the pane empty. The newest is the
  // one the grid previews, so it is the one to land on.
  useEffect(() => {
    if (activeId !== undefined || sessions.length === 0) return

    const newest = sessions[sessions.length - 1]
    if (newest) selectSession(agent.id, newest.id)
  }, [activeId, sessions, agent.id, selectSession])

  const active = sessions.find((s) => s.id === activeId) ?? null
  // Split rather than "whichever came first": a question is answered in the
  // transcript and a command in the banner, so an agent blocked on both needs
  // both, and a question queued behind a command must not go unasked.
  const questioning = approvals.find((approval) => approval.questions !== undefined) ?? null
  const pending = approvals.find((approval) => approval.questions === undefined) ?? null
  const asking = questioning?.questions ?? null

  function respondToQuestion(answers: Record<string, string>): void {
    if (!questioning || !activeId) return
    void window.roster.sessions.respondToApproval(activeId, questioning.id, true, answers)
  }

  async function newSession(): Promise<void> {
    const created = await window.roster.sessions.create(agent.id)
    setSessions(agent.id, [...sessions, created])
    selectSession(agent.id, created.id)
    // The nudge. The session already exists and the composer already works;
    // this only puts the cursor where a name would go.
    setNamingSession(created.id)
  }

  /**
   * Puts a session away. No confirmation: nothing is lost, and it can be
   * restored from the archived view.
   *
   * Refused by the main process while a turn is running; the tab is disabled
   * then, so that refusal only comes back if the turn started in the gap.
   * Spend and the grid's preview lines both counted this session's history,
   * so they are re-read once it has gone from the list.
   */
  async function archiveSession(sessionId: string): Promise<void> {
    setSessionError(null)

    try {
      await window.roster.sessions.archive(sessionId)

      // The same event the broadcast will carry, applied now so the tab strip
      // stops showing a session that is no longer listed. Applying it twice
      // is safe.
      useRoster.setState((state) =>
        reduceSessionEvent(state, { type: 'session-archived', sessionId, agentId: agent.id }),
      )

      const [spend, transcripts] = await Promise.all([
        window.roster.sessions.spendSummary(),
        window.roster.sessions.recentByAgent(),
      ])
      useRoster.getState().setSpend(spend)
      useRoster.getState().setTranscripts(transcripts)
    } catch (cause) {
      setSessionError(messageFor(cause))
    }
  }

  return (
    <div className="flex h-full flex-col">
      {/* Not a drag region — the title bar above moves the window. */}
      <header className="flex h-header flex-none items-center gap-[10px] border-b border-line px-[18px]">
        <div className="flex flex-1 items-center gap-[10px]">
          <button
            type="button"
            onClick={() => go('grid')}
            className="cursor-pointer border-0 bg-transparent p-0 font-ui text-md text-dim hover:text-ink"
            data-hoverable
          >
            Agents
          </button>
          <span aria-hidden className="text-line-hover-strong">
            /
          </span>
          <StatusDot status={status} size={7} />
          <span className="font-semibold">{agent.name}</span>
          <span className="font-mono text-sm text-dim-2">{agent.model}</span>

          <div className="ml-auto">
            <Segmented
              ariaLabel="Pane"
              options={modesFor()}
              value={mode}
              onChange={(value: PaneMode) => setMode(value)}
            />
          </div>
        </div>
      </header>

      <SessionTabs
        sessions={sessions}
        activeId={activeId ?? null}
        onSelect={(id) => selectSession(agent.id, id)}
        onNew={() => void newSession()}
        onArchive={(id) => void archiveSession(id)}
        streaming={streamingSessions}
      />

      {sessionError === null ? null : (
        <p
          role="alert"
          className="m-0 flex-none border-b border-line bg-sunken px-[18px] py-[6px] text-md text-error"
        >
          {sessionError}
        </p>
      )}

      {/* The banner is for commands only; a question is answered where it was
          asked. With both pending, both are shown. */}
      {pending && activeId ? <ApprovalBanner sessionId={activeId} approval={pending} /> : null}

      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {!active ? (
            <EmptyPane onNew={() => void newSession()} />
          ) : mode === 'chat' ? (
            <AssistantChatPane
              sessionId={active.id}
              agentName={agent.name}
              messages={messages}
              isStreaming={streaming}
              queuedCount={queuedCount}
              streamingText={activity ?? `${agent.name} is working…`}
              skillsLine={`skills: ${agent.skills.join(', ') || 'none'}`}
              {...(suggestion !== undefined && !streaming ? { suggestion } : {})}
              shell={{
                agentName: agent.name,
                runner: agent.runner,
                allowShell: agent.allowShell === true,
                autoApprove: agent.autoApprove === true,
                onEdit: openEdit,
              }}
              {...(asking !== null && questioning?.sessionId === active.id
                ? { questions: asking }
                : {})}
              onAnswer={respondToQuestion}
              // Allowed, not denied: the tool's own answer for this is that
              // nobody replied, which is truer than an error.
              onSkipQuestions={() => respondToQuestion({})}
              planMode={planMode[active.id] === true}
              onTogglePlanMode={() => togglePlanMode(active.id)}
              onSend={(prompt) =>
                void window.roster.sessions.send(active.id, prompt, {
                  planMode: planMode[active.id] === true,
                })
              }
              onCancel={() => void window.roster.sessions.cancel(active.id)}
            />
          ) : (
            // Opened where the turn runs, not where the agent defaults to.
            // Until now the two agreed only because both read the same field;
            // once a project can move the turn, reading agent.cwd here would
            // put the shell in a different repository from the agent.
            <SessionTerminal agent={agent} session={active} />
          )}
        </div>

        <ConfigRail agent={agent} />
      </div>

      {editOpen ? <EditAgentModal agent={agent} /> : null}
      {/* Plans belong to a session, so this is where they are read. */}
      {openPlanId === null ? null : <PlanModal />}
    </div>
  )
}

interface SessionTabsProps {
  sessions: readonly Session[]
  activeId: string | null
  onSelect: (id: string) => void
  onNew: () => void
  onArchive: (id: string) => void
  /** Which sessions have a turn in flight, which cannot be archived yet. */
  streaming: Record<string, boolean>
}

function SessionTabs({ sessions, activeId, onSelect, onNew, onArchive, streaming }: SessionTabsProps) {
  return (
    <div className="flex flex-none items-stretch gap-[4px] overflow-x-auto border-b border-line bg-sunken px-[12px] py-[6px]">
      {sessions.map((session) => (
        <SessionTab
          key={session.id}
          session={session}
          active={session.id === activeId}
          onSelect={() => onSelect(session.id)}
          onArchive={() => onArchive(session.id)}
          running={streaming[session.id] === true}
        />
      ))}

      <button
        type="button"
        onClick={onNew}
        className="flex cursor-pointer items-center rounded-pill border border-dashed border-line-dashed bg-transparent px-[11px] py-[5px] font-ui text-md whitespace-nowrap text-dim hover:border-[#55596a] hover:text-ink-3"
        data-hoverable
      >
        + New session
      </button>
    </div>
  )
}

interface SessionTabProps {
  session: Session
  active: boolean
  onSelect: () => void
  onArchive: () => void
  running: boolean
}

/**
 * One tab. Its archive control is a sibling of the tab rather than a child of
 * it — a button inside a button is not valid, and a click on it must not also
 * select the tab it sits in. It stays out of the way until the tab is hovered
 * or something in it has focus, so the strip does not read as a row of close
 * buttons.
 *
 * Archiving is not a way to destroy anything, so the control is an archive
 * and not a delete; permanent deletion is only in the archived view.
 */
function SessionTab({ session, active, onSelect, onArchive, running }: SessionTabProps) {
  const needsAttention = sessionNeedsAttention(session.status)
  const naming = useRoster((s) => s.namingSessionId === session.id)
  const setNamingSession = useRoster((s) => s.setNamingSession)
  const named = isSessionNamed(session)

  // The first click selects a tab; a second click on the open one is what
  // names it. That keeps selecting a tab from ever opening a text box.
  function onLabelClick(): void {
    if (active) setNamingSession(session.id, true)
    else onSelect()
  }

  return (
    <div
      className={`group flex items-center rounded-pill border pr-[6px] whitespace-nowrap hover:bg-[#1a1c23] ${
        needsAttention
          ? active
            ? 'border-amber bg-amber-surface text-amber-text'
            : 'border-amber-line-card bg-amber-surface text-amber-text'
          : active
            ? 'border-line-active bg-[#1c1e26] text-ink'
            : 'border-transparent bg-transparent text-muted-2'
      }`}
    >
      {naming ? (
        <SessionNameInput key={session.id} session={session} />
      ) : (
        <button
          type="button"
          aria-current={active ? 'true' : undefined}
          onClick={onLabelClick}
          title={active ? (named ? 'Click to rename' : 'Click to name this session') : undefined}
          className="flex cursor-pointer items-center gap-[8px] border-0 bg-transparent px-[11px] py-[5px] font-ui text-inherit"
          data-hoverable
        >
          <span
            aria-hidden
            className="text-sm"
            style={{
              color: session.origin === 'agent' ? 'var(--color-accent-light)' : 'var(--color-faint)',
            }}
          >
            {session.origin === 'agent' ? '↳' : '•'}
          </span>
          <span className="text-md font-medium">{sessionLabel(session)}</span>
          <span className="text-xs text-faint">{session.from ?? 'you'}</span>
          {needsAttention ? <span className="text-xs font-medium text-amber">needs you</span> : null}
          <StatusDot status={session.status} />
        </button>
      )}

      {naming ? null : (
        <button
          type="button"
          aria-label={`Archive session ${sessionLabel(session)}`}
          title={running ? 'Stop it first' : 'Archive session'}
          disabled={running}
          onClick={onArchive}
          className="cursor-pointer rounded-full border-0 bg-transparent px-[5px] py-0 font-ui text-md leading-none text-faint opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-ink-3 disabled:cursor-not-allowed disabled:opacity-40"
          data-hoverable
        >
          ×
        </button>
      )}
    </div>
  )
}

interface ApprovalBannerProps {
  sessionId: string
  approval: Approval
}

function ApprovalBanner({ sessionId, approval }: ApprovalBannerProps) {
  const setPlanMode = useRoster((s) => s.setPlanMode)
  const openPlan = useRoster((s) => s.openPlan)
  const isPlan = approval.toolName === EXIT_PLAN_MODE
  const planId = approval.planId

  // A plan, a question or a sign-in needs a fresh answer every time; only a
  // plain "may I run this tool" can be granted for the rest of the session.
  const grantable = !isPlan && planId === undefined && approval.toolName !== 'sign_in'

  function allowForSession(): void {
    void window.roster.sessions.allowForSession(sessionId, approval.id)
  }

  function respond(approved: boolean): void {
    void window.roster.sessions.respondToApproval(sessionId, approval.id, approved)
    // Approving the plan is the moment the agent is meant to start work, so
    // the next turn must not refuse to edit. Denying keeps planning.
    if (isPlan && approved) setPlanMode(sessionId, false)
  }

  return (
    <div className="flex flex-none items-center gap-[12px] border-b border-amber-line bg-amber-surface px-[18px] py-[10px]">
      <span aria-hidden className="h-[6px] w-[6px] flex-none rounded-full bg-amber" />
      <p className="m-0 min-w-0 flex-1 truncate text-lg text-amber-text">
        {isPlan ? (
          <>
            Waiting on you — agent has a plan: <span className="font-mono">{approval.command}</span>
          </>
        ) : (
          <>
            Waiting on you — agent wants to run{' '}
            <span className="font-mono">{approval.command}</span>
          </>
        )}
      </p>
      <div className="flex flex-none items-center gap-[8px]">
        {planId === undefined ? null : (
          <button
            type="button"
            onClick={() => openPlan(planId)}
            className="min-w-[104px] cursor-pointer whitespace-nowrap rounded-chip border border-amber-line bg-transparent px-[16px] py-[6px] font-ui text-lg text-amber-text hover:border-amber"
            data-hoverable
          >
            Review plan
          </button>
        )}
        <button
          type="button"
          onClick={() => respond(false)}
          className="min-w-[104px] cursor-pointer whitespace-nowrap rounded-chip border border-line-hover-strong bg-transparent px-[16px] py-[6px] font-ui text-lg text-ink-4 hover:border-[#55596a]"
          data-hoverable
        >
          {isPlan ? 'Keep planning' : 'Deny'}
        </button>
        {grantable ? (
          <button
            type="button"
            onClick={allowForSession}
            title={`Approve, and don't ask again about ${approval.toolName} in this session`}
            className="cursor-pointer whitespace-nowrap rounded-chip border border-amber-line bg-transparent px-[16px] py-[6px] font-ui text-lg text-amber-text hover:border-amber"
            data-hoverable
          >
            Allow {approval.toolName} for session
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => respond(true)}
          className="min-w-[104px] cursor-pointer whitespace-nowrap rounded-chip border-0 bg-amber px-[16px] py-[6px] font-ui text-lg font-semibold text-amber-ink hover:bg-amber-hover"
          data-hoverable
        >
          {isPlan ? 'Start work' : 'Approve'}
        </button>
      </div>
    </div>
  )
}

function EmptyPane({ onNew }: { onNew: () => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-[10px]">
      <p className="m-0 text-md text-dim">No sessions on this agent yet.</p>
      <button
        type="button"
        onClick={onNew}
        className="cursor-pointer rounded-chip border-0 bg-accent px-[11px] py-[5px] font-ui text-md font-semibold text-white hover:bg-accent-hover"
      >
        New session
      </button>
    </div>
  )
}

function ConfigRail({ agent }: { agent: Agent }) {
  const go = useRoster((s) => s.go)
  const openEdit = useRoster((s) => s.openEdit)
  const activeId = useRoster((s) => s.sess[agent.id])

  // Pi names a model `provider/id`. The provider gets its own row above the
  // model so the rail reads runner → provider → model, and the id is shown
  // bare. Bare ids (Claude, Codex) have no provider and no row.
  const { provider, model } = splitModel(agent.model)
  const before: RailRowSpec[] = [
    { key: 'Runner', value: agent.runner },
    ...(provider === null ? [] : [{ key: 'Provider', value: provider }]),
    { key: 'Model', value: model },
  ]
  const after: RailRowSpec[] = [
    { key: 'Config', value: 'agent.toml' },
    // Whole names, so a server is never cut in half across two lines.
    { key: 'MCP', value: agent.mcpServers.join(', '), items: agent.mcpServers },
  ]

  return (
    <aside className="flex w-rail flex-none flex-col gap-[18px] overflow-y-auto border-l border-line bg-rail px-[16px] pt-[16px] pb-[24px]">
      <section className="flex flex-col gap-[9px]">
        <div className="flex items-center">
          <SectionLabel>Configuration</SectionLabel>
          <button
            type="button"
            onClick={openEdit}
            className="ml-auto cursor-pointer rounded-sm border border-line-input bg-transparent px-[9px] py-[2px] font-ui text-sm text-ink-3 hover:border-[#55596a]"
            data-hoverable
          >
            Edit
          </button>
        </div>
        {before.map((row) => (
          <RailRow key={row.key} row={row} />
        ))}
        <WorkingIn agent={agent} sessionId={activeId ?? null} />
        {after.map((row) => (
          <RailRow key={row.key} row={row} />
        ))}
        {agent.status === 'error' ? (
          <p className="m-0 text-base leading-[1.5] text-error">{agent.statusDetail}</p>
        ) : null}
      </section>

      {/* Its own section rather than a row of Configuration: a dropdown reads
          as out of place among the text rows above. Per session, so it is
          absent when no session is open. */}
      {activeId === undefined ? null : <SessionProject sessionId={activeId} />}

      <section className="flex flex-col gap-[9px]">
        <div className="flex items-center">
          <SectionLabel>Skills</SectionLabel>
          <button
            type="button"
            onClick={() => go('skills')}
            className="ml-auto cursor-pointer border-0 bg-transparent p-0 font-ui text-sm text-accent-light"
          >
            Manage
          </button>
        </div>
        {agent.skills.length === 0 ? (
          <p className="m-0 text-md text-dim">None enabled.</p>
        ) : (
          agent.skills.map((skill) => (
            <div
              key={skill}
              className="flex items-center gap-[8px] rounded-chip border border-line bg-card px-[9px] py-[6px]"
            >
              <span aria-hidden className="h-[5px] w-[5px] rounded-[1.5px] bg-accent" />
              <span className="text-md text-ink-3">{skill}</span>
            </div>
          ))
        )}
      </section>

      <SessionTasks />
      {/* Under the task, because it is the same question widened: not what
          this session answers but who else is answering it. */}
      <SessionWorkflowLink />
      <SessionCard />
    </aside>
  )
}

interface RailRowSpec {
  key: string
  value: string
  /**
   * A list shown as whole names, wrapping between them. Given instead of
   * `value` for a row such as MCP servers.
   */
  items?: readonly string[]
}

function RailRow({ row }: { row: RailRowSpec }) {
  return (
    <div className="flex items-baseline gap-[10px]">
      <span className="w-[74px] flex-none text-base text-dim">{row.key}</span>
      {row.items === undefined ? (
        // Model ids and paths have no spaces to wrap on, so they break anywhere
        // rather than overflow the narrow rail.
        <span className="min-w-0 flex-1 break-all font-mono text-md text-ink-2">{row.value}</span>
      ) : (
        <span className="min-w-0 flex-1 font-mono text-md text-ink-2">
          {row.items.length === 0
            ? 'none'
            : row.items.map((item, index) => (
                <Fragment key={item}>
                  {index === 0 ? null : ', '}
                  {/* Each name is one unit: the line breaks between names, never
                      inside one. A name wider than the rail is the only one
                      allowed to break, and only because it cannot fit at all. */}
                  <span className="inline-block max-w-full [overflow-wrap:anywhere]">{item}</span>
                </Fragment>
              ))}
        </span>
      )}
    </div>
  )
}

/**
 * Every task this session is working on, in the rail beside the transcript.
 *
 * A session a mention opened carries its task; the sessions it handed the
 * work to carry none, so the task is found by walking the handoff chain — the
 * same walk the Workflow canvas and the task's own sessions make, so all three
 * agree. A chain can serve more than one task, and each is listed.
 *
 * The task's title comes from the board when it has been read; the key comes
 * off the session chain, so the link survives a board not yet loaded.
 *
 * Above the Session card deliberately: what the session is about reads
 * before what it has cost. Absent for a session no task has ever touched.
 */
function SessionTasks() {
  const agentId = useRoster((s) => s.agentId)
  const activeId = useRoster((s) => (agentId ? s.sess[agentId] : undefined))
  // Every session, not this agent's: the chain runs across agents.
  const sessions = useRoster(useShallow((s) => Object.values(s.sessions).flat()))
  const tasks = useRoster(useShallow((s) => s.tasks))
  const go = useRoster((s) => s.go)
  const openTask = useRoster((s) => s.openTask)

  const linkedIds = useMemo(() => {
    if (activeId === undefined) return []
    const byTask = sessionsByTask(sessions, flowEdges(sessions))
    return [...byTask].filter(([, members]) => members.has(activeId)).map(([taskId]) => taskId)
  }, [sessions, activeId])

  if (linkedIds.length === 0) return null

  return (
    <section className="flex flex-col gap-[9px]">
      <SectionLabel>Tasks</SectionLabel>
      {linkedIds.map((taskId) => {
        const task = tasks.find((candidate) => candidate.id === taskId) ?? null
        return (
          <button
            key={taskId}
            type="button"
            aria-label={`Open ${taskId}`}
            // The task first, so the board is already showing it when the screen
            // changes rather than for one frame showing no modal at all.
            onClick={() => {
              openTask(taskId)
              go('tasks')
            }}
            className="flex cursor-pointer flex-col gap-[5px] rounded-field border border-line bg-card p-[11px] text-left hover:border-line-hover-strong"
            data-hoverable
          >
            <div className="flex items-center gap-[7px]">
              <span
                aria-hidden
                className="h-[6px] w-[6px] flex-none rounded-full"
                style={{
                  background: task ? taskStatusColor(task.status) : 'var(--color-muted-2)',
                }}
              />
              <span className="font-mono text-base text-dim">{taskId}</span>
            </div>
            {task ? <span className="text-md leading-[1.45] text-ink-2">{task.title}</span> : null}
          </button>
        )
      })}
    </section>
  )
}

function SessionCard() {
  const agentId = useRoster((s) => s.agentId)
  const activeId = useRoster((s) => (agentId ? s.sess[agentId] : undefined))
  const usage = useRoster((s) => (activeId ? s.usage[activeId] : undefined))
  const model = useRoster((s) => s.agents.find((a) => a.id === agentId)?.model ?? '')

  // Zeros here would read as "this session has cost nothing", which is a
  // different claim from "no session is open".
  if (activeId === undefined) {
    return (
      <section className="flex flex-col gap-[9px]">
        <SectionLabel>Session</SectionLabel>
        <div className="rounded-field border border-line bg-card p-[11px] text-base text-dim">
          No session open.
        </div>
      </section>
    )
  }

  // The same figure the grid cards show — cache included, which on Claude is
  // most of a turn.
  const tokens = usage?.totalTokens ?? 0
  // Occupancy is what the window held at the last request. The turn total
  // above adds every request together, so it would overstate the fill.
  const context = usage?.context ?? null
  // The runner's own figure first: it knows its models, and the table does not.
  const windowTokens = context?.windowTokens ?? contextWindowFor(model)
  // Asked here rather than trusted from a stored fraction, which cannot
  // distinguish "window unknown" from "window empty".
  const fraction = context === null ? null : windowFraction(windowTokens, contextUsed(context))

  return (
    <section className="flex flex-col gap-[9px]">
      <SectionLabel>Session</SectionLabel>
      <div className="flex flex-col gap-[7px] rounded-field border border-line bg-card p-[11px]">
        <div className="flex items-baseline">
          <span className="text-base text-dim">Tokens</span>
          <span className="ml-auto font-mono text-md">{tokens.toLocaleString()}</span>
        </div>
        <div className="flex items-baseline">
          <span className="text-base text-dim">Spend</span>
          <span
            className="ml-auto font-mono text-md text-amber"
            title={usage?.costType === 'estimated' ? ESTIMATE_EXPLANATION : undefined}
          >
            {formatUsageCost(
              usage?.costUsd ?? 0,
              usage?.costType === 'estimated',
              usage?.costType === 'unavailable',
            )}
          </span>
        </div>
        <div className="flex items-center gap-[9px]">
          <span className="text-base text-dim">Context</span>
          {windowTokens === null ? (
            // No wheel at all: an empty one reads as "plenty of room left",
            // which is a claim Roster cannot make about a model it does not know.
            <span className="ml-auto text-xs text-faint-2">window unknown for {model}</span>
          ) : fraction === null || context === null ? (
            // Sessions run before this was recorded have no figure to draw.
            <span className="ml-auto text-xs text-faint-2">not reported yet</span>
          ) : (
            <span className="ml-auto flex items-center gap-[7px]">
              <span className="text-xs text-faint-2">{Math.round((1 - fraction) * 100)}% free</span>
              <ContextRing
                free={1 - fraction}
                windowTokens={windowTokens}
                context={context}
                model={model}
              />
            </span>
          )}
        </div>
      </div>

    </section>
  )
}

/**
 * Where this session's turns actually run, and what else they can reach.
 *
 * The whole safety story for moving a turn off `agent.cwd`. The first time
 * somebody adds a repository to a project, every session filed under it
 * moves — that is the point of the feature and also a surprise, and without
 * this row the surprise arrives as "my agent edited a different repository
 * and did not say".
 */
/**
 * Where a session runs, with the project's repositories fetched on demand.
 *
 * A project nobody has opened holds no list, so the first consumer asks for
 * one. Shared by the rail and the terminal because the two must agree: a
 * shell opening somewhere other than where the turn runs is the bug this
 * whole row exists to prevent.
 */
function useSessionWorkspace(agent: Agent, session: Session): Workspace {
  const projectId = session.projectId ?? null
  const repos = useRoster(useShallow((s) => (projectId ? s.projectRepos[projectId] : undefined)))
  const setProjectRepos = useRoster((s) => s.setProjectRepos)

  useEffect(() => {
    if (projectId === null || repos !== undefined) return
    let cancelled = false

    void window.roster.projects.repos
      .list(projectId)
      .then((list) => {
        if (!cancelled) setProjectRepos(projectId, list)
      })
      // A caller that cannot read the list falls back to the agent's own
      // directory, which is where the turn would have run anyway. Nothing
      // here is worth interrupting a session over.
      .catch(() => {})

    return () => {
      cancelled = true
    }
  }, [projectId, repos, setProjectRepos])

  return resolveWorkspace({ agent, session, repos: repos ?? [] })
}

function SessionTerminal({ agent, session }: { agent: Agent; session: Session }) {
  const workspace = useSessionWorkspace(agent, session)

  return (
    <TerminalPane
      sessionId={session.id}
      cwd={workspace.root}
      cwdLabel={workspace.rootLabel}
    />
  )
}

/**
 * Where turns run. Shown in Configuration in place of the agent's default
 * directory; with no session open, the default is all there is to show.
 */
function WorkingIn({ agent, sessionId }: { agent: Agent; sessionId: string | null }) {
  const session = useRoster((s) =>
    sessionId === null
      ? null
      : ((s.sessions[agent.id] ?? NO_SESSIONS).find((candidate) => candidate.id === sessionId) ??
        null),
  )

  if (session === null) {
    return (
      <div className="flex flex-col gap-[5px]">
        <span className="text-base text-dim">Working in</span>
        <span className="font-mono text-md break-all text-ink-2">{agent.cwdLabel}</span>
        <span className="text-xs text-faint-2">the agent’s default directory</span>
      </div>
    )
  }
  return <WorkspaceRow agent={agent} session={session} />
}

function WorkspaceRow({ agent, session }: { agent: Agent; session: Session }) {
  const workspace = useSessionWorkspace(agent, session)
  const others = workspace.additional

  return (
    <div className="flex flex-col gap-[5px]">
      <span className="text-base text-dim">Working in</span>
      <span className="font-mono text-md break-all text-ink-2" title={workspace.root}>
        {workspace.rootLabel}
      </span>

      {workspace.source === 'agent' ? (
        <span className="text-xs text-faint-2">the agent’s default directory</span>
      ) : workspace.source === 'session' ? (
        // Worth saying, because it is why changing the project's primary
        // appears to do nothing for this session.
        <span className="text-xs text-faint-2">fixed when this session started</span>
      ) : (
        <span className="text-xs text-faint-2">this project’s primary repository</span>
      )}

      {others.length > 0 ? (
        <span className="text-xs text-faint-2">
          {/* Stated per runner rather than promised in general: the Claude SDK
              has no read-only mode for these, and a guarantee Roster cannot
              keep on its default runner is worse than an honest sentence. */}
          also reachable: {workspace.additionalLabels.join(', ')}
          {agent.runner === 'pi' || agent.runner === 'claude'
            ? ' — the agent can write to these'
            : agent.runner === 'codex'
              ? ' — read-only under Codex'
              : ' — not available to this runner'}
        </span>
      ) : null}
    </div>
  )
}

/**
 * Which project this session's work belongs to.
 *
 * Nothing infers it — the roster's own agents share working directories, so
 * a cwd says nothing about which piece of work a session is. This is the one
 * place a session gets a project, and it is what the Agents Grid filter
 * reads.
 */
function SessionProject({ sessionId }: { sessionId: string }) {
  const agentId = useRoster((s) => s.agentId)
  const current = useRoster((s) =>
    (agentId ? (s.sessions[agentId] ?? NO_SESSIONS) : NO_SESSIONS).find(
      (session) => session.id === sessionId,
    ),
  )
  // The session's own project stays listed even once archived, so a session
  // filed under one does not read as unfiled.
  const projectOptions = useRoster(
    useShallow((s) => projectPickerProjects(s, current?.projectId ?? null)),
  )
  const replaceSession = useRoster((s) => s.replaceSession)

  if (projectOptions.length === 0) return null

  async function choose(value: string): Promise<void> {
    const projectId = value === NO_PROJECT ? null : value
    const updated = await window.roster.sessions.setProject(sessionId, projectId)

    replaceSession(updated)
  }

  return (
    <section className="flex flex-col gap-[9px]">
      <SectionLabel>Project</SectionLabel>
      <Select
        ariaLabel="Session project"
        value={current?.projectId ?? NO_PROJECT}
        onChange={(value) => void choose(value)}
        options={[
          { value: NO_PROJECT, label: 'No project' },
          ...projectOptions.map((project) => ({
            value: project.id,
            label: projectOptionLabel(project),
          })),
        ]}
      />
    </section>
  )
}
