import type { DesktopTestResult } from '../../../shared/desktop'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type {
  Agent,
  Approval,
  Message,
  ProjectRepo,
  Question,
  ContextUsage,
  Session,
  Task,
  ToolMessage,
  Usage,
} from '../../../shared/types'
import {
  isBuiltinMcpServer,
  MEMORY_SERVER,
  NOTION_SERVER,
  PLANS_SERVER,
  ROSTER_SERVER,
  SCHEDULE_SERVER,
  TASKS_SERVER,
} from '../../../shared/mcp'
import { EXIT_PLAN_MODE, planFromToolInput } from '../../../shared/plans'
import type { AgentStore } from '../core/store/agents'
import type { McpStore } from '../core/store/mcp'
import type { SessionStore } from '../core/store/sessions'
import { enabledSkillsFor } from '../core/store/bundledSkills'
import type { SkillStore } from '../core/store/skills'
import type { UsageStore } from '../core/store/usage'
import type { TaskStore } from '../core/store/tasks'
import type { ProjectStore } from '../core/store/projects'
import type { PlanStore } from '../core/store/plans'
import type { ProjectNotesStore } from '../core/store/projectNotes'
import {
  MAX_ACTIVE_SCHEDULES_PER_AGENT,
  type ScheduleStore,
  type ScheduleTarget,
} from '../core/store/schedules'
import { getRunner } from '../runners/registry'
import type {
  ApprovalDecision,
  EnabledSkill,
  McpLaunchSpec,
  RunnerEvent,
} from '../runners/types'
import { ClaudeRunner } from '../runners/claude'
import { CodexRunner } from '../runners/codex'
import { McpBridge, type ProxiedMcpTools } from '../runners/mcpBridge'
import {
  builtinToolDefinitions,
  type BuiltinToolDefinition,
  type BuiltinToolSet,
} from '../runners/toolDefinitions'
import { PiRunner } from '../runners/pi/runner'
import { SIGN_IN_TOOL } from '../runners/pi/signIn'
import { createRosterMcpServer, type RosterTools } from '../runners/handoffTool'
import { createTasksMcpServer, type TaskTools } from '../runners/taskTools'
import { createPlansMcpServer, type PlanTools } from '../runners/planTools'
import { createMemoryMcpServer, type MemoryTools } from '../runners/memoryTools'
import { createScheduleMcpServer, type ScheduleTools } from '../runners/scheduleTools'
import { SUGGESTION_PROMPT, cleanSuggestion } from './suggestion'
import { describeActivity, THINKING } from './activity'
import { cancelledNote, scheduledNote, type ScheduleNote } from './scheduleNotes'
import { resolveSessionProject } from './defaultProject'
import { resolveWorkspace, samePath, type Workspace } from '../core/sessions/workspace'
import { buildProjectBrief } from './projectBrief'
import type { ProjectRepoStore } from '../core/store/projectRepos'
import { estimateCodexCost } from '../core/costs/codex'

/** Per-turn choices the caller makes, rather than the agent's configuration. */
export interface SendOptions {
  /** Research and propose only; see StartOptions.planMode. */
  planMode?: boolean
  /**
   * Whether to record the prompt as a user message. Defaults to true.
   *
   * False when the transcript already shows it. A handed-off session opens
   * with a spawn message carrying the brief, attributed to the agent that
   * wrote it; recording it again would print it twice and put another
   * agent's words under "you".
   */
  recordPrompt?: boolean
  /** The transcript label for an automated prompt; manual prompts remain “you”. */
  author?: string
  /**
   * How many agent-to-agent messages deep this turn is. Zero for anything a
   * person started. A message from another agent carries its sender's hop
   * plus one, so MAX_AGENT_MESSAGE_HOPS bounds a chain however it is answered.
   */
  agentHops?: number
  /**
   * The hidden turn that proposes the person's next message. Its prose is
   * never written to the transcript, and it runs in planning mode so it cannot act.
   */
  suggestion?: boolean
}

/** The outcome of sending a message into another session. */
export type MessageResult =
  | { ok: true; recipient: string; queued: boolean }
  | { ok: false; reason: string }

/**
 * How many handoffs deep Roster will keep starting turns by itself.
 *
 * Every agent holding the roster tools can hand work on, including one that
 * was handed work — so A→B→A is a loop that spends the user's subscription
 * with nobody watching. Past this depth the session is still opened and the
 * brief is still recorded; it just waits for a person to press send.
 */
export const MAX_HANDOFF_DEPTH = 3

/**
 * How many agent-to-agent messages may follow one another without a person.
 *
 * Two agents answering each other's messages would otherwise run for as long
 * as the subscription lasts, exactly as an unbounded handoff chain would. Past
 * this the send is refused and the sender is told to hand it to a person.
 */
export const MAX_AGENT_MESSAGE_HOPS = 5

/** Everything the manager emits so the renderer can follow a live turn. */
export type SessionEvent =
  | { type: 'message'; sessionId: string; message: Message }
  | { type: 'message-updated'; sessionId: string; message: Message }
  | { type: 'status'; sessionId: string; status: Session['status'] }
  | { type: 'usage'; sessionId: string; usage: Usage }
  | { type: 'approval'; sessionId: string; approval: Approval }
  | { type: 'approval-resolved'; sessionId: string; approvalId: string }
  | { type: 'streaming'; sessionId: string; active: boolean }
  /** How many submitted turns are waiting behind the one in flight. */
  | { type: 'queued'; sessionId: string; count: number }
  /** What the agent is doing right now, for the streaming indicator. */
  | { type: 'activity'; sessionId: string; text: string }
  /** A proposed next message, or null when there is none to show. */
  | { type: 'suggestion'; sessionId: string; text: string | null }
  | { type: 'session-deleted'; sessionId: string; agentId: string }
  /** Put away: out of its agent's list until it is restored. */
  | { type: 'session-archived'; sessionId: string; agentId: string }
  /** Brought back: the session as it now stands, ready to list again. */
  | { type: 'session-restored'; session: Session }
  /** The session as it now stands, after an agent gave it a name. */
  | { type: 'session-renamed'; session: Session }

/**
 * Streamed prose arrives token by token. Writing and broadcasting each one
 * would mean a SQLite write and a React render per token; the buffer flushes
 * on a short interval instead, so cost is bounded by time rather than by how
 * fast the model talks.
 */
const FLUSH_INTERVAL_MS = 60

/**
 * How long `stop` waits for a turn to finish writing before going ahead
 * without it.
 *
 * Long enough that an unwinding stream is never cut short, short enough that
 * a runner ignoring its abort signal cannot wedge a delete for good.
 */
const STOP_TIMEOUT_MS = 10_000

/** What archiving says when a turn is still writing to the session. */
export const STOP_FIRST = 'Stop it first'

/** Unref'd, so a stop that is still waiting can never hold the process open. */
function afterStopTimeout(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, STOP_TIMEOUT_MS).unref()
  })
}

interface ActiveRun {
  abort: AbortController
  /** Tool messages awaiting their result, keyed by the runner's tool id. */
  toolMessages: Map<string, Message>
  /** When each of those calls started, so its row can report how long it took. */
  toolStartedAt: Map<string, number>
  /** Approvals raised during this run. */
  approvals: Map<string, Approval>
  /** Pending calls to Roster's own decision tool, keyed by approval id. */
  decisionResolvers: Map<string, (decision: ApprovalDecision) => void>
  /** Transcript rows for those calls, updated when the user responds. */
  decisionMessages: Map<string, ToolMessage>
  runnerId: string
  model: string
  /** Window occupancy at the turn's latest request, if the runner sent one. */
  context?: ContextUsage
  /** Prose received but not yet written or broadcast. */
  pendingText: string
  flushTimer: NodeJS.Timeout | null
  /**
   * Settles once the turn has finished writing, not merely once the stream
   * has stopped. `stop` waits on this, so that a caller about to delete the
   * session knows nothing else will write to it.
   */
  done: Promise<void>
  finish: () => void
  /** True for the hidden suggestion turn; see SendOptions.suggestion. */
  suggestion: boolean
  /** The suggestion's raw text, accumulated rather than written. */
  suggestionText: string
  /** Set when a person's message overtook this suggestion. */
  discarded: boolean
}

/**
 * Drives one turn of an agent: resolves its runner, streams events, persists
 * everything to SQLite, and republishes to the renderer.
 *
 * This is the only place that knows a turn is in progress — the stores hold
 * finished state, the runner holds none.
 */

/** The questions a Roster decision asked, as stored with its request. */
function questionsOf(message: ToolMessage): Question[] {
  try {
    const parsed = JSON.parse(message.input ?? '{}') as { questions?: unknown }
    return Array.isArray(parsed.questions) ? (parsed.questions as Question[]) : []
  } catch {
    return []
  }
}

/** A stored, unanswered decision, shaped the way the banner and card expect. */
function decisionApproval(message: ToolMessage): Approval {
  return {
    id: message.id,
    sessionId: message.sessionId,
    toolName: 'request_user_decision',
    command: message.args,
    questions: questionsOf(message),
    status: 'pending',
    createdAt: message.createdAt,
  }
}

/** The turn that resumes after a decision: each question with its answer. */
function answeredPrompt(questions: Question[], answers: Record<string, string>): string {
  const lines = questions.map((q) => `- ${q.question}: ${answers[q.question] ?? '(no answer)'}`)
  return [
    'The user answered your questions. The app restarted while you were waiting, so carry on from where you left off:',
    ...lines,
  ].join('\n')
}

export class SessionManager {
  /** Installed by the app; the callback must confirm before executing. */
  testLocalDesktop?: (agentName: string) => Promise<DesktopTestResult>
  private active = new Map<string, ActiveRun>()
  private listeners = new Set<(event: SessionEvent) => void>()
  /** Turns Roster owes a session once its current one ends, in send order. */
  private queued = new Map<string, Array<{ prompt: string; options: SendOptions }>>()
  /** The agent-message hop each session's most recent turn started at. See SendOptions.agentHops. */
  private turnHops = new Map<string, number>()
  /**
   * The last project brief each session was sent, so an unchanged one is not
   * sent twice. See withProjectBrief.
   *
   * Dropped when a session is stopped, which is also how a delete unwinds a
   * turn. A session that simply ends holds one brief until the app closes.
   */
  private lastBrief = new Map<string, string>()

  /**
   * Tools the user allowed for the rest of a session, by session id. In
   * memory on purpose: "this session" ends when the session is stopped or
   * Roster quits, and a standing grant should not outlive what it was for.
   */
  private allowedForSession = new Map<string, Set<string>>()

  constructor(
    private readonly agents: AgentStore,
    private readonly sessions: SessionStore,
    private readonly skills: SkillStore,
    private readonly mcp: McpStore,
    private readonly usage: UsageStore,
    /**
     * The shared task board. Optional because handing an agent the task
     * tools is a separate concern from running a turn — a manager without
     * one simply exposes no task tools.
     */
    private readonly board?: {
      tasks: TaskStore
      projects: ProjectStore
      /**
       * The repositories each project names. Optional like the rest: without
       * it every turn falls back to `agent.cwd`, which is what Roster did
       * before a project could own a directory.
       */
      repos?: ProjectRepoStore
    },
    /**
     * Where plans are kept. Optional for the same reason as the board: a
     * manager without one runs turns exactly as before and captures nothing.
     */
    private readonly plans?: PlanStore,
    /**
     * Each project's NOTES.md. Optional like the others: without it the brief
     * carries only the board, and no agent is offered the memory tools.
     */
    private readonly notes?: ProjectNotesStore,
    /** Shared hosted-Notion client, delivered to runners through a local proxy. */
    private readonly notion?: ProxiedMcpTools,
    /**
     * Scheduled messages. Optional like the rest: without it no agent is
     * offered the schedule tools. With it, every agent has them — scheduling
     * is not opt-in, the way handoff is not.
     */
    private readonly schedules?: ScheduleStore,
  ) {}

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: SessionEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  /* ---- session lifecycle ------------------------------------------------ */

  /**
   * Opens a session on an agent.
   *
   * `projectId` files it explicitly; left out, the agent's default project
   * decides. See resolveSessionProject for what happens to a default that no
   * longer resolves.
   */
  create(agentId: string, title = 'New session', projectId?: string | null, owner?: string | null): Session {
    const resolved = resolveSessionProject({
      ...(projectId !== undefined ? { explicit: projectId } : {}),
      agent: this.agents.findById(agentId),
      ...(this.board ? { projects: this.board.projects } : {}),
    })

    return this.sessions.create({ agentId, title, origin: 'you', projectId: resolved, owner: owner ?? null })
  }

  /**
   * Opens a session on another agent — how one agent hands work to another.
   *
   * Both sides are recorded: the new session gets a spawn message naming its
   * origin, and the handing-off session gets a handoff message linking to it.
   * Then the receiving agent's turn is started with the brief as its prompt,
   * which is what makes this a handoff rather than a note left on a desk.
   *
   * `started` is false when the chain has hit MAX_HANDOFF_DEPTH: the session
   * exists and holds the brief, but nothing runs until a person sends it.
   */
  handOff(input: {
    fromAgentId: string
    fromSessionId: string
    toAgentId: string
    title: string
    brief: string
  }): { session: Session; label: string; started: boolean } {
    const from = this.agents.findById(input.fromAgentId)
    const to = this.agents.findById(input.toAgentId)
    const fromLabel = from ? `${from.name} · ${input.title}` : input.title
    const toLabel = to ? `${to.name} · ${input.title}` : input.title

    const session = this.sessions.create({
      agentId: input.toAgentId,
      title: input.title,
      origin: 'agent',
      from: { agentId: input.fromAgentId, sessionId: input.fromSessionId, label: fromLabel },
      // Nobody names a project when handing work over, so the receiving
      // agent's own default decides — exactly as it does for a session opened
      // from the Agent screen.
      projectId: resolveSessionProject({
        agent: to,
        ...(this.board ? { projects: this.board.projects } : {}),
      }),
    })

    // The receiving session opens with why it exists and a way back.
    this.record(session.id, {
      sessionId: session.id,
      kind: 'spawn',
      from: from?.name ?? 'another agent',
      text: input.brief,
      to: {
        agentId: input.fromAgentId,
        sessionId: input.fromSessionId,
        label: fromLabel,
      },
    })

    // The handing-off session gets a pill linking forward.
    this.record(input.fromSessionId, {
      sessionId: input.fromSessionId,
      kind: 'handoff',
      links: [
        {
          agentId: input.toAgentId,
          sessionId: session.id,
          label: toLabel,
          status: session.status,
        },
      ],
    })

    // The brief travels as the prompt, not only as the spawn message: the
    // runner is handed exactly one string, so anything not in there is not
    // in the conversation. `recordPrompt` keeps the spawn the single copy.
    // The prompt also names the session that opened this one and this
    // session's own id, so the receiving agent can reply with send_message.
    // The transcript keeps only the brief; the header is for the model.
    const prompt =
      `You were opened by ${from?.name ?? 'another agent'} (session ${input.fromSessionId}). ` +
      `Your session id is ${session.id}. ` +
      `To reply, call send_message with session_id ${input.fromSessionId}.\n\n${input.brief}`

    const started = this.handoffDepth(session.id) <= MAX_HANDOFF_DEPTH
    if (started) this.enqueue(session.id, prompt, { recordPrompt: false })

    return { session, label: toLabel, started }
  }

  /**
   * How many handoffs stand between this session and the one a person opened.
   *
   * Walked rather than stored: `spawnedFrom` already records each link, so
   * the chain is derivable and there is nothing to migrate or keep in step.
   * The walk is bounded by MAX_HANDOFF_DEPTH, so a cycle written into the
   * database by hand cannot spin here.
   */
  private handoffDepth(sessionId: string): number {
    let depth = 0
    let current = this.sessions.findById(sessionId)

    while (current?.spawnedFrom !== undefined && depth <= MAX_HANDOFF_DEPTH) {
      depth += 1
      current = this.sessions.findById(current.spawnedFrom.sessionId)
    }

    return depth
  }

  /**
   * Sends a message from one session into another session, as its next turn.
   *
   * The text reaches the recipient as a note from the sending agent, carrying
   * the sender's session id so the recipient can reply. A busy recipient
   * takes it behind its current turn rather than refusing.
   *
   * Refused rather than thrown: the sender is an agent that needs a reason
   * it can read. Targets must be live sessions other than the sender's own.
   */
  messageSession(input: {
    fromAgentId: string
    fromSessionId: string
    toSessionId: string
    text: string
  }): MessageResult {
    if (input.toSessionId === input.fromSessionId) {
      return { ok: false, reason: 'A session cannot send a message to itself.' }
    }

    const to = this.sessions.findById(input.toSessionId)
    if (!to) return { ok: false, reason: `No session with id "${input.toSessionId}".` }

    const toAgent = this.agents.findById(to.agentId)
    const recipient = `${toAgent?.name ?? 'agent'} · ${to.name ?? to.title}`
    if (to.archivedAt !== null) {
      return { ok: false, reason: `${recipient} is archived, so it cannot take messages.` }
    }

    const hops = (this.turnHops.get(input.fromSessionId) ?? 0) + 1
    if (hops > MAX_AGENT_MESSAGE_HOPS) {
      return {
        ok: false,
        reason:
          `Agent messages have gone back and forth ${MAX_AGENT_MESSAGE_HOPS} times without a person. ` +
          'Stop here and ask a person to take it from this point.',
      }
    }

    const from = this.sessions.findById(input.fromSessionId)
    const fromAgent = this.agents.findById(input.fromAgentId)
    const fromName = fromAgent?.name ?? 'another agent'
    const queued = this.isStreaming(to.id)

    this.enqueue(
      to.id,
      `Message from ${fromName} (session ${input.fromSessionId}):\n\n${input.text}\n\n` +
        `To reply, send to session ${input.fromSessionId}.`,
      {
        author: `${fromName} · ${from?.name ?? from?.title ?? 'session'}`,
        agentHops: hops,
      },
    )

    return { ok: true, recipient, queued }
  }

  isStreaming(sessionId: string): boolean {
    return this.active.has(sessionId)
  }

  /**
   * Puts away, or brings back, a session a person chose to archive.
   *
   * Archiving is refused while a turn is in flight: the transcript is still
   * being written, and a session that vanishes mid-turn leaves the user
   * wondering where its answer went. Restoring is always allowed.
   */
  setArchived(sessionId: string, archived: boolean): Session {
    if (archived && this.active.has(sessionId)) throw new Error(STOP_FIRST)
    return this.applyArchive(sessionId, archived)
  }

  /**
   * Archives a session an agent opened, for the agent that opened it.
   *
   * Scoped to direct children: an agent cannot put away its own session, an
   * ancestor, a sibling, or anything it did not open. A child that is already
   * archived is not "open" to it either, so it reads as not found.
   *
   * Throws STOP_FIRST for a child with a turn in flight, which the tool
   * reports back to the agent as an error.
   */
  archiveChildSession(callerSessionId: string, sessionId: string): boolean {
    const child = this.sessions.findById(sessionId)
    if (!child || child.spawnedFrom?.sessionId !== callerSessionId) return false
    if (child.archivedAt !== null && child.archivedAt !== undefined) return false

    this.setArchived(sessionId, true)
    return true
  }

  private applyArchive(sessionId: string, archived: boolean): Session {
    const session = this.sessions.setArchived(sessionId, archived)
    this.emit(
      archived
        ? { type: 'session-archived', sessionId, agentId: session.agentId }
        : { type: 'session-restored', session },
    )
    return session
  }

  /**
   * An agent naming its own session. Returns the stored name, or null when
   * normalisation left nothing to store. Broadcast so every window's tab
   * picks the name up without waiting for a reload.
   */
  private renameSession(sessionId: string, name: string): string | null {
    const renamed = this.sessions.setName(sessionId, name)
    this.emit({ type: 'session-renamed', session: renamed })
    return renamed.name ?? null
  }

  /* ---- running a turn --------------------------------------------------- */

  /**
   * Runs a prompt now, or as soon as the turn in flight ends.
   *
   * Every turn used to originate from someone pressing send, so refusing one
   * while another was live was the whole of the story. Roster now starts
   * turns of its own — revising a plan, building an approved one — and it
   * cannot ask the person who clicked to wait for the agent to fall quiet
   * first.
   *
   * Queued turns remain distinct and run in FIFO order. A person may have
   * written a useful follow-up while the agent was still working; replacing
   * it would silently lose that instruction.
   * Nothing awaits this, so a failure is recorded on the session rather than
   * thrown into a promise no one is holding.
   */
  enqueue(sessionId: string, prompt: string, options: SendOptions = {}): void {
    if (this.active.has(sessionId)) {
      // A person's message overtakes a suggestion still being written; the
      // suggestion is worth nothing once they have said something else.
      const running = this.active.get(sessionId)
      if (running?.suggestion && options.suggestion !== true) {
        running.discarded = true
        running.abort.abort()
      }
      const queue = this.queued.get(sessionId) ?? []
      queue.push({ prompt, options })
      this.queued.set(sessionId, queue)
      this.emit({ type: 'queued', sessionId, count: queue.length })
      return
    }

    void this.send(sessionId, prompt, options).catch((cause: unknown) => {
      // A session that has gone has nowhere to show an error; anything else
      // belongs in its transcript where it can be seen.
      if (!this.sessions.findById(sessionId)) return
      this.failTurn(sessionId, cause instanceof Error ? cause.message : String(cause))
    })
  }

  async send(sessionId: string, prompt: string, options: SendOptions = {}): Promise<void> {
    if (this.active.has(sessionId)) throw new Error('this session is already running')

    const session = this.sessions.findById(sessionId)
    if (!session) throw new Error(`unknown session "${sessionId}"`)

    const agent = this.agents.findById(session.agentId)
    if (!agent) throw new Error(`unknown agent "${session.agentId}"`)

    this.turnHops.set(sessionId, options.agentHops ?? 0)

    const runner = getRunner(agent.runner)
    if (!runner) {
      this.failTurn(sessionId, `no runner is registered for "${agent.runner}"`)
      return
    }

    this.closeOpenDecisions(sessionId)

    // The user's own message is persisted before the run, so it survives a
    // crash mid-turn. Skipped when the transcript already carries the prompt;
    // see SendOptions.recordPrompt.
    if (options.recordPrompt !== false) {
      this.record(sessionId, {
        sessionId,
        kind: 'text',
        role: 'user',
        who: options.author ?? 'you',
        text: prompt,
      })
    }

    let finish = (): void => {}
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })

    const run: ActiveRun = {
      abort: new AbortController(),
      toolMessages: new Map(),
      toolStartedAt: new Map(),
      approvals: new Map(),
      decisionResolvers: new Map(),
      decisionMessages: new Map(),
      runnerId: agent.runner,
      model: agent.model,
      pendingText: '',
      flushTimer: null,
      done,
      finish,
      suggestion: options.suggestion === true,
      suggestionText: '',
      discarded: false,
    }
    this.active.set(sessionId, run)

    /** Set only for a runner that reaches Roster's tools from another process. */
    let bridge: McpBridge | null = null
    let notionBridge: McpBridge | null = null

    // The try opens here rather than at the runner call: the MCP servers
    // below are built with await, and a throw there used to escape send()
    // with the run still in `active` and its `done` promise unresolved —
    // which is precisely what stop() waits on before a session is deleted.
    try {
      // The suggestion turn is hidden: no status, streaming or activity.
      if (!run.suggestion) {
        this.setStatus(sessionId, 'running')
        this.emit({ type: 'streaming', sessionId, active: true })
        this.emit({ type: 'activity', sessionId, text: THINKING })
      }

      // Which of Roster's own tools this agent holds is decided once, here,
      // and the same answer serves both runners. How they are delivered is
      // all that differs below.
      const toolSet = this.builtinToolsFor(agent, session, options.planMode === true)

      let inProcessMcpServers: Record<string, unknown> | undefined
      let builtinTools: BuiltinToolDefinition[] | undefined
      let mcpServers = this.mcpServersFor(agent)

      if (runner instanceof PiRunner) {
        // Pi runs inside Roster and takes tools as plain functions, so the
        // definitions are handed over directly — no MCP layer at all.
        builtinTools = builtinToolDefinitions(toolSet, agent.id)
      } else if (runner instanceof ClaudeRunner) {
        // Claude runs inside Roster, so it is handed the servers themselves.
        runner.onApprovalNeeded = (event) => this.raiseApproval(sessionId, run, event)
        inProcessMcpServers = await inProcessServersFor(toolSet, agent.id)
      } else if (runner instanceof CodexRunner) {
        // `codex exec` is a separate process, and an in-process server cannot
        // be given to one. It gets a real stdio MCP server instead, which
        // calls straight back into these same tools. See mcpBridge.ts.
        bridge = await McpBridge.start(builtinToolDefinitions(toolSet, agent.id))
        mcpServers = { ...mcpServers, [ROSTER_SERVER]: bridge.launchSpec() }
      }

      // Notion is always proxied, including for Claude. That keeps the hosted
      // MCP OAuth token inside this process rather than copying it into a
      // runner configuration or a child environment.
      //
      // Optional, though: Notion not being connected — or the OS keychain that
      // holds its token refusing — is a reason to work without Notion, not to
      // lose the whole turn. Say so in the transcript and carry on.
      if (agent.mcpServers.includes(NOTION_SERVER)) {
        try {
          if (!this.notion) throw new Error('Notion is unavailable in this build.')
          notionBridge = await McpBridge.proxy(this.notion)
          mcpServers = { ...mcpServers, [NOTION_SERVER]: notionBridge.launchSpec() }
        } catch (cause) {
          this.record(sessionId, {
            sessionId,
            kind: 'text',
            role: 'assistant',
            who: 'roster',
            text: notionSkippedNotice(cause),
          })
        }
      }

      // Resolved once per turn but *pinned* on the first, so a session cannot
      // be moved out from under a runner that has already started. See
      // resolveWorkspace.
      const workspace = resolveWorkspace({ agent, session, repos: this.reposFor(session) })
      this.sessions.pinWorkspace(session.id, workspace.root)

      const stream = runner.run(this.withProjectBrief(session, prompt, workspace), {
        cwd: workspace.root,
        ...(workspace.additional.length > 0 ? { additionalRoots: workspace.additional } : {}),
        model: agent.model,
        systemPrompt: agent.systemPrompt,
        skills: this.skillsFor(agent),
        mcpServers,
        signal: run.abort.signal,
        ...(options.planMode === true ? { planMode: true } : {}),
        // Never on a planning turn: that one is research only, and an agent
        // that may run tools unasked could write its way past the plan.
        ...(agent.autoApprove && options.planMode !== true ? { autoApprove: true } : {}),
        ...(agent.allowShell && options.planMode !== true ? { allowShell: true } : {}),
        ...(agent.allowMcp && options.planMode !== true ? { allowMcp: true } : {}),
        ...(inProcessMcpServers ? { inProcessMcpServers } : {}),
        ...(builtinTools ? { builtinTools } : {}),
        onApproval: (event) => this.raiseApproval(sessionId, run, event),
        onApprovalWithdrawn: (approvalId) => this.withdrawApproval(sessionId, run, approvalId),
        ...(session.runnerSessionId !== undefined ? { resumeFrom: session.runnerSessionId } : {}),
      })

      for await (const event of stream) this.handle(sessionId, run, event)
    } catch (cause) {
      // A failed suggestion is simply no suggestion; it must not mark the session as errored.
      if (!run.suggestion) this.failTurn(sessionId, cause instanceof Error ? cause.message : String(cause))
    } finally {
      this.cancelDecisionTools(sessionId, run)
      // First, and before anything else this turn writes: the bridge is the
      // one door another process holds into this session's stores, and a turn
      // that has ended must not still be reachable through it.
      //
      // Caught rather than awaited plainly. This whole `try` was opened where
      // it is because a throw before the runner call used to escape send()
      // with the run still in `active` and its `done` promise unresolved; a
      // rejection here — `rm` on a directory that has become unwritable is
      // the realistic one — would do the same thing from the other end, and
      // leave the session reading as streaming for good. Nothing above can
      // act on it, so it is reported and the turn is cleaned up regardless.
      try {
        await bridge?.close()
        await notionBridge?.close()
      } catch (cause) {
        process.stderr.write(
          `[mcp] could not close the bridge for session ${sessionId}: ${describeCause(cause)}\n`,
        )
      }
      // Whatever is still buffered belongs to this turn, not the next.
      this.flushText(sessionId, run)
      this.active.delete(sessionId)
      // Decided before the status moves on, since it reads whether the turn ended cleanly.
      // Only for a turn a person started. A scheduled run or an agent's message
      // has nobody waiting on the proposal, and would double its cost.
      const personTurn =
        options.recordPrompt !== false && options.author === undefined && (options.agentHops ?? 0) === 0
      const suggest = !run.suggestion && personTurn && this.wantsSuggestion(sessionId, run)
      if (run.suggestion) {
        this.emit({
          type: 'suggestion',
          sessionId,
          text: run.discarded ? null : cleanSuggestion(run.suggestionText),
        })
      } else {
        this.emit({ type: 'streaming', sessionId, active: false })
        if (this.sessions.findById(sessionId)?.status === 'running') {
          this.setStatus(sessionId, 'done')
        }
        // Only when nothing is waiting: approving a plan queues the build behind
        // the planning turn, and settling here would cancel it before it ran.
        if (!this.queued.has(sessionId)) this.settleBuild(sessionId)
      }
      // Last, and after every write above: anyone waiting on this turn is
      // waiting to be sure the session is no longer being written to.
      run.finish()
      if (suggest) {
        this.enqueue(sessionId, SUGGESTION_PROMPT, {
          recordPrompt: false,
          suggestion: true,
          planMode: true,
        })
      }
      this.drain(sessionId)
    }
  }

  /**
   * The prompt as the agent actually receives it: what the project already
   * knows, then what was said to it.
   *
   * Only for a session somebody filed under a project. An unfiled one is sent
   * exactly what it was sent before, which is also why this returns the
   * prompt rather than an empty string — there is no brief to prepend.
   *
   * Deliberately not recorded: the brief is prompt context, not transcript,
   * and writing it into `messages` would put a wall of generated text in the
   * user's chat every turn.
   */
  private withProjectBrief(session: Session, prompt: string, workspace: Workspace): string {
    const board = this.board
    const projectId = session.projectId
    if (!board || projectId === null || projectId === undefined) return prompt

    // A project row can be deleted while a session still names it. Nothing to
    // say is not a turn to fail.
    const project = board.projects.findById(projectId)
    if (!project) return prompt

    const filed = board.tasks.findAll().filter((task) => task.projectId === projectId)

    // The notes sit at the top of the brief, under the same budget: an agent
    // that has not enabled the memory server still reads what the project
    // decided, it simply cannot add to it. `body` rather than `read`, so the
    // starter block Roster wrote for the reader is not paid for every turn.
    const notes = this.notes?.body(projectId) ?? ''

    // `samePath`, not ===: the workspace root may have come from the session
    // pin or from agent.cwd and be spelled differently from the row naming
    // the same directory. When none match, none is marked — the turn really
    // is running outside every repository the project lists.
    const repos = this.reposFor(session).map((repo) => ({
      name: repo.name,
      pathLabel: repo.pathLabel,
      description: repo.description,
      isCurrent: samePath(repo.path, workspace.root),
    }))

    const brief = buildProjectBrief({
      project,
      tasks: filed,
      comments: filed.flatMap((task) => board.tasks.comments(task.id)),
      agentName: (agentId) => this.agents.findById(agentId)?.name ?? null,
      ...(notes.trim() === '' ? {} : { notes }),
      ...(repos.length === 0 ? {} : { repos }),
    })

    if (this.hasAlreadyRead(session, brief)) return prompt

    this.lastBrief.set(session.id, brief)
    return `${brief}\n\n${prompt}`
  }

  /**
   * Whether this exact brief is already in front of the agent.
   *
   * A turn resumes the runner's own thread, so a brief sent on an earlier
   * turn is still there to be read. Sending it again would spend the budget
   * a second time on text the model already has — and it is the sessions
   * that run longest, which is to say the ones the brief is for, that would
   * pay most. A brief that has *changed* is sent, because that is news.
   *
   * Only when there is a thread to have kept it: without a runner session
   * the next turn starts cold, and what it was sent last time went nowhere.
   */
  private hasAlreadyRead(session: Session, brief: string): boolean {
    if (session.runnerSessionId === undefined) return false
    return this.lastBrief.get(session.id) === brief
  }

  /**
   * Hands a plan back when its build turn ended without a pull request.
   *
   * The agent may have refused, run out of road, or simply stopped. Whatever
   * the reason, a plan left marked as building is a dead end: that state
   * offers neither comments nor approval, so there is no way to answer it.
   * Better to say what happened and put it back in your hands.
   */
  private settleBuild(sessionId: string): void {
    const plans = this.plans
    if (!plans) return

    const building = plans
      .listBySession(sessionId)
      .find((plan) => plan.status === 'building' && plan.prUrl === undefined)
    if (!building) return

    plans.comment(building.id, {
      author: this.agentNameFor(sessionId),
      tone: 'agent',
      text: 'The build ended without opening a pull request.',
    })
    // The branch is kept, so approving again continues the same work rather
    // than starting a second one beside it.
    plans.setStatus(building.id, 'draft')
  }

  /**
   * Starts whatever was queued behind the turn that just ended.
   *
   * Deliberately not awaited: the queued turn is its own turn, and the
   * caller of send() is owed only the one it asked for.
   */
  private drain(sessionId: string): void {
    const queue = this.queued.get(sessionId) ?? []
    const next = queue.shift()
    if (!next) return

    if (queue.length === 0) this.queued.delete(sessionId)
    else this.queued.set(sessionId, queue)
    this.emit({ type: 'queued', sessionId, count: queue.length })
    this.enqueue(sessionId, next.prompt, next.options)
  }

  cancel(sessionId: string): void {
    this.active.get(sessionId)?.abort.abort()
  }

  /**
   * Brings a session to a halt and waits for it to get there.
   *
   * `cancel` only raises the signal; the turn goes on writing until the
   * runner's stream unwinds. Deleting a session in that window would leave
   * the tail of a turn inserting rows against an id that has gone, so this
   * is what a delete waits on. The queued turn is dropped too — resuming a
   * session somebody is stopping is never what was meant.
   *
   * Resolves immediately when nothing is running, including for a session
   * that does not exist.
   *
   * The wait is bounded. A runner that never honours its abort signal would
   * otherwise hold the caller for good — the delete waiting on this would
   * never return and the control that asked for it would read as dead. Past
   * the timeout the delete goes ahead: a turn still unwinding then finds its
   * session gone, which `enqueue` already treats as nothing to report.
   */
  async stop(sessionId: string): Promise<void> {
    if (this.queued.delete(sessionId)) this.emit({ type: 'queued', sessionId, count: 0 })
    // A delete stops the turn first, so this is also where what the manager
    // remembers about a session stops outliving it.
    this.lastBrief.delete(sessionId)
    this.allowedForSession.delete(sessionId)

    const run = this.active.get(sessionId)
    if (!run) return

    run.abort.abort()
    await Promise.race([run.done, afterStopTimeout()])
  }

  /* ---- event handling ---------------------------------------------------- */

  private handle(sessionId: string, run: ActiveRun, event: RunnerEvent): void {
    switch (event.kind) {
      case 'text':
        if (run.suggestion) {
          run.suggestionText += event.delta
          return
        }
        this.bufferAssistantText(sessionId, run, event.delta)
        return

      case 'tool': {
        // Anything said before the tool call belongs above it in the
        // transcript, so flush before writing the tool row.
        this.flushText(sessionId, run)
        // The same plan also arrives through the approval callback, in no
        // guaranteed order. Capture is idempotent, so whichever gets here
        // first creates it and the other simply finds it.
        const proposed =
          event.name === EXIT_PLAN_MODE ? planFromToolInput(event.input) : null
        const planId = proposed === null ? null : this.capturePlan(sessionId, proposed)

        const message = this.record(sessionId, {
          sessionId,
          kind: 'tool',
          tool: event.name,
          args: event.args,
          ...(event.input !== undefined ? { input: event.input } : {}),
          ...(planId !== null ? { planId } : {}),
          output: '',
          isError: false,
        })
        run.toolMessages.set(event.id, message)
        run.toolStartedAt.set(event.id, Date.now())
        this.emit({
          type: 'activity',
          sessionId,
          text: describeActivity(event.name, event.args),
        })
        return
      }

      case 'result': {
        const message = run.toolMessages.get(event.id)
        if (!message || message.kind !== 'tool') return

        // The tool row was written when the call started; fill in its result
        // and how long it took, which the row shows on its right.
        const startedAt = run.toolStartedAt.get(event.id)
        const updated: Message = {
          ...message,
          output: event.output,
          ...(event.images !== undefined && event.images.length > 0 ? { images: event.images } : {}),
          isError: event.isError,
          ...(startedAt !== undefined ? { durationMs: Date.now() - startedAt } : {}),
        }
        run.toolMessages.delete(event.id)
        run.toolStartedAt.delete(event.id)
        this.sessions.update(updated)
        this.emit({ type: 'message-updated', sessionId, message: updated })
        // Back to thinking unless another tool is still running.
        if (run.toolMessages.size === 0) {
          this.emit({ type: 'activity', sessionId, text: THINKING })
        }
        return
      }

      case 'approval':
        // Raised through the runner callback, not the stream, so nothing here.
        return

      case 'context':
        run.context = event.context
        return

      case 'usage': {
        const estimated = run.runnerId === 'codex'
          ? estimateCodexCost({
              model: run.model,
              inputTokens: event.inputTokens,
              cachedInputTokens: event.cachedInputTokens,
              outputTokens: event.outputTokens,
            })
          : null
        const usage: Usage = {
          sessionId,
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          totalTokens: event.totalTokens,
          ...(event.cachedInputTokens !== undefined ? { cachedInputTokens: event.cachedInputTokens } : {}),
          costUsd: estimated?.costUsd ?? event.costUsd,
          costType: estimated?.costType ?? 'actual',
          model: estimated?.model ?? null,
          rateTableVersion: estimated?.rateTableVersion ?? null,
          context: event.context ?? run.context ?? null,
        }
        // Persist as well as emit, or the totals vanish on reload.
        this.usage.record(usage)
        this.emit({ type: 'usage', sessionId, usage })
        return
      }

      case 'session':
      case 'done':
        if (event.runnerSessionId !== '') {
          this.sessions.attachRunnerSession(sessionId, event.runnerSessionId)
        }
        return

      case 'error':
        if (run.suggestion) return
        this.failTurn(sessionId, event.message)
        return
    }
  }

  /**
   * Buffers a delta and schedules a flush. Deltas that arrive within the
   * interval are written and broadcast together.
   */
  private bufferAssistantText(sessionId: string, run: ActiveRun, delta: string): void {
    run.pendingText += delta
    if (run.flushTimer !== null) return

    run.flushTimer = setTimeout(() => {
      run.flushTimer = null
      this.flushText(sessionId, run)
    }, FLUSH_INTERVAL_MS)
  }

  /** Writes and broadcasts whatever prose has accumulated. */
  private flushText(sessionId: string, run: ActiveRun): void {
    if (run.flushTimer !== null) {
      clearTimeout(run.flushTimer)
      run.flushTimer = null
    }

    const pending = run.pendingText
    if (pending === '') return
    run.pendingText = ''
    this.appendAssistantText(sessionId, pending)
  }

  /**
   * Assistant prose arrives as many small deltas. Rather than one message per
   * delta, they coalesce into the run's current assistant message.
   */
  private appendAssistantText(sessionId: string, delta: string): void {
    const agentName = this.agentNameFor(sessionId)
    const existing = this.sessions.messages(sessionId).at(-1)

    // The agent's own message only: a note Roster wrote (`who: 'roster'`)
    // sits between turns' prose and must not have the reply glued onto it.
    if (existing?.kind === 'text' && existing.role === 'assistant' && existing.who !== 'roster') {
      const updated: Message = { ...existing, text: existing.text + delta }
      // Persist as well as emit: the emitted text is what the open window
      // shows, the stored text is what a reload shows, and they must agree.
      this.sessions.update(updated)
      this.emit({ type: 'message-updated', sessionId, message: updated })
      return
    }

    this.record(sessionId, {
      sessionId,
      kind: 'text',
      role: 'assistant',
      who: agentName,
      text: delta,
    })
  }

  private raiseApproval(
    sessionId: string,
    run: ActiveRun,
    event: Extract<RunnerEvent, { kind: 'approval' }>,
  ): void {
    // Already allowed for this session: answer for the user, without a
    // banner. Only plain permission requests — a question, a plan or a
    // sign-in is asking for something a standing "yes" cannot supply.
    if (isSessionGrantable(event) && this.allowedForSession.get(sessionId)?.has(event.toolName)) {
      getRunner(run.runnerId)?.respondToApproval(event.id, { approved: true })
      return
    }

    const planId = event.plan === undefined ? null : this.capturePlan(sessionId, event.plan)

    const approval: Approval = {
      id: event.id,
      sessionId,
      toolName: event.toolName,
      command: event.command,
      ...(event.questions !== undefined ? { questions: event.questions } : {}),
      ...(planId !== null ? { planId } : {}),
      status: 'pending',
      createdAt: Date.now(),
    }

    run.approvals.set(event.id, approval)
    this.setStatus(sessionId, 'approval')
    this.emit({ type: 'approval', sessionId, approval })
  }

  respondToApproval(sessionId: string, approvalId: string, decision: ApprovalDecision): void {
    const run = this.active.get(sessionId)
    if (!run) {
      this.answerRestoredDecision(sessionId, approvalId, decision)
      return
    }

    const resolveDecision = run.decisionResolvers.get(approvalId)
    if (resolveDecision) {
      run.decisionResolvers.delete(approvalId)
      resolveDecision(decision)
      this.completeDecisionTool(sessionId, run, approvalId, decision)
    } else {
      const runner = getRunner(run.runnerId)
      runner?.respondToApproval(approvalId, decision)
    }

    run.approvals.delete(approvalId)
    this.emit({ type: 'approval-resolved', sessionId, approvalId })
    // The agent resumes work the moment it is answered.
    if (run.approvals.size === 0) this.setStatus(sessionId, 'running')
  }

  /**
   * Answers a decision left open by a restart. Nothing is blocked on it any
   * more, so the answer goes back to the agent as the next turn, on the same
   * thread, rather than into a tool call that no longer exists.
   */
  private answerRestoredDecision(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
  ): void {
    const message = this.sessions.openDecisions(sessionId).find((m) => m.id === approvalId)
    if (!message) return

    const answers = decision.answers ?? {}
    const completed: ToolMessage = {
      ...message,
      output: decision.approved ? JSON.stringify({ answers }) : decision.reason ?? 'Denied',
      isError: !decision.approved,
    }
    this.sessions.update(completed)
    this.emit({ type: 'message-updated', sessionId, message: completed })
    this.emit({ type: 'approval-resolved', sessionId, approvalId })

    const prompt = decision.approved
      ? answeredPrompt(questionsOf(message), answers)
      : `The user did not answer your question${decision.reason ? `: ${decision.reason}` : '.'}`
    // The answer is already in the transcript, in the decision row itself.
    this.enqueue(sessionId, prompt, { recordPrompt: false })
  }

  /**
   * A new turn is the person moving on. A decision still open from before a
   * restart closes as unanswered, rather than staying offered for ever.
   */
  private closeOpenDecisions(sessionId: string): void {
    for (const message of this.sessions.openDecisions(sessionId)) {
      const closed: ToolMessage = {
        ...message,
        output: 'The conversation moved on before you answered.',
        isError: true,
      }
      this.sessions.update(closed)
      this.emit({ type: 'message-updated', sessionId, message: closed })
      this.emit({ type: 'approval-resolved', sessionId, approvalId: message.id })
    }
  }

  /** Takes an approval off the banner that the runner no longer needs answered. */
  private withdrawApproval(sessionId: string, run: ActiveRun, approvalId: string): void {
    if (!run.approvals.delete(approvalId)) return
    this.emit({ type: 'approval-resolved', sessionId, approvalId })
    if (run.approvals.size === 0 && this.sessions.findById(sessionId)?.status === 'approval') {
      this.setStatus(sessionId, 'running')
    }
  }

  /**
   * Approves one request and remembers its tool, so later requests for the
   * same tool in this session go through without asking.
   */
  allowForSession(sessionId: string, approvalId: string): void {
    const approval = this.active.get(sessionId)?.approvals.get(approvalId)
    if (!approval) return

    if (isSessionGrantable(approval)) {
      const allowed = this.allowedForSession.get(sessionId) ?? new Set<string>()
      allowed.add(approval.toolName)
      this.allowedForSession.set(sessionId, allowed)
    }
    this.respondToApproval(sessionId, approvalId, { approved: true })
  }

  pendingApprovals(sessionId: string): Approval[] {
    const run = this.active.get(sessionId)
    if (run) return [...run.approvals.values()]
    // No turn is live, so nothing is blocked in memory. A Roster decision
    // the agent was waiting on before a restart is still in the transcript:
    // put it back in front of the person.
    return this.sessions.openDecisions(sessionId).map(decisionApproval)
  }

  /* ---- helpers ----------------------------------------------------------- */

  private record(sessionId: string, message: Parameters<SessionStore['append']>[0]): Message {
    const stored = this.sessions.append(message)
    this.emit({ type: 'message', sessionId, message: stored })
    return stored
  }

  /**
   * Whether a finished turn should be followed by a suggestion. Only after a
   * clean reply that ends in the agent's prose, and only when nothing is
   * waiting: a queued message of the person's always comes first.
   */
  private wantsSuggestion(sessionId: string, run: ActiveRun): boolean {
    if (run.abort.signal.aborted || this.queued.has(sessionId)) return false
    if (this.sessions.findById(sessionId)?.status !== 'running') return false
    const last = this.sessions.messages(sessionId).at(-1)
    return last?.kind === 'text' && last.role === 'assistant' && last.who !== 'roster'
  }

  private setStatus(sessionId: string, status: Session['status']): void {
    this.sessions.updateStatus(sessionId, status)
    this.emit({ type: 'status', sessionId, status })
  }

  /**
   * The plan tools for this agent, or nothing.
   *
   * Three ways in, because plan mode has to work without ceremony:
   *
   * - the agent enabled "plans", the ordinary opt-in;
   * - this is a planning turn — for a Claude agent plan mode needs no MCP
   *   server at all, so demanding one here would make the toggle appear to
   *   work and do nothing;
   * - the session already has a plan, which is what carries the *build*
   *   turn. That turn is not plan mode, and without this clause an agent
   *   could propose a plan it was then unable to report a pull request for,
   *   leaving settleBuild to cycle it back to draft forever.
   *
   * That third clause checks "any plan exists for this session" rather than
   * "the plan is building", and must stay that way. `planFlow.approve()`
   * calls `manager.enqueue()` before it sets the plan's status to
   * 'building' (planFlow.ts): enqueue calls `send` directly when nothing is
   * already active, and `send` runs synchronously up to its first `await` —
   * which is after this gate is evaluated. So at the moment the build turn's
   * tools are decided, the plan it is for still reads 'draft'. Narrowing
   * this to a status check would silently drop `record_pull_request` from
   * the build turn whenever it starts immediately, and only appear to work
   * when a turn happened to already be running and the send was queued
   * instead — a timing-dependent bug, not a simplification.
   */
  private planToolsFor(
    agent: Agent,
    session: Session,
    planMode: boolean,
  ): PlanTools | undefined {
    const plans = this.plans
    if (!plans) return undefined

    const enabled =
      agent.mcpServers.includes(PLANS_SERVER) ||
      planMode ||
      // Any plan on the session, not `status === 'building'` — see the
      // ordering note in this method's doc comment above.
      plans.listBySession(session.id).length > 0
    if (!enabled) return undefined

    return {
      propose: (body, options) => {
        const plan = plans.capture({
          sessionId: session.id,
          agentId: agent.id,
          body,
          ...(options?.supersedeReason === undefined
            ? {}
            : { supersedeReason: options.supersedeReason }),
        })
        // The transcript row is written here rather than left to `handle`,
        // which writes it for Claude's ExitPlanMode. normalizeCodex drops MCP
        // tool events, so for a Codex agent that capture site can never fire,
        // and the renderer opens a plan only from a message or an approval
        // carrying `planId`. Without this row the plan is stored and then
        // unreachable. Writing it here covers a Claude agent calling
        // propose_plan as well, which it may now do in plan mode.
        this.record(session.id, {
          sessionId: session.id,
          kind: 'tool',
          tool: 'propose_plan',
          args: plan.title,
          planId: plan.id,
          output: '',
          isError: false,
        })
        return plan
      },
      // The handler refuses to overwrite a plan that has moved past your
      // review, and this is how it knows. Read through the store on every
      // call rather than captured once, because the status changes underneath
      // a long turn.
      current: () => plans.listBySession(session.id).at(-1) ?? null,
      recordPullRequest: (planId, input) => plans.recordPullRequest(planId, input),
    }
  }

  /**
   * Records a plan the agent just proposed, and says which one it is.
   *
   * Returns null when this manager has no plan store, or when the session has
   * gone — capturing a plan is worth nothing next to finishing the turn.
   *
   * Also when the store refuses it, which is how ExitPlanMode is kept from
   * doing what propose_plan is gated against. This path carries no reason and
   * has nowhere to put one: an agent asked to leave plan mode again while its
   * last plan is out being built would otherwise reset that plan to a draft,
   * still showing the branch and pull request it had picked up. Leaving the
   * plan alone and the tool row unlinked is the honest outcome, and it must
   * not take the turn down with it.
   */
  private capturePlan(sessionId: string, body: string): string | null {
    const session = this.sessions.findById(sessionId)
    if (!this.plans || !session) return null

    try {
      return this.plans.capture({ sessionId, agentId: session.agentId, body }).id
    } catch {
      return null
    }
  }

  private failTurn(sessionId: string, message: string): void {
    this.record(sessionId, {
      sessionId,
      kind: 'text',
      role: 'assistant',
      who: 'roster',
      text: message,
    })
    this.setStatus(sessionId, 'error')
  }

  /** Fraction of the model's context window consumed, 0..1. */
  usageFor(sessionId: string): Usage | null {
    return this.usage.forSession(sessionId)
  }

  private agentNameFor(sessionId: string): string {
    const session = this.sessions.findById(sessionId)
    if (!session) return 'agent'
    return this.agents.findById(session.agentId)?.name ?? 'agent'
  }

  /**
   * Every built-in tool set this agent holds for this session.
   *
   * The one place the gating is decided, so a Claude agent and a Codex agent
   * with the same agent.toml get exactly the same tools. Handoff is always
   * there; the rest are opt-in through the agent's own `mcp_servers`, which
   * is the control the MCP screen offers.
   */
  private builtinToolsFor(agent: Agent, session: Session, planMode: boolean): BuiltinToolSet {
    const roster: RosterTools = {
      ...(!planMode && this.testLocalDesktop ? { testLocalDesktop: () => this.testLocalDesktop!(agent.name) } : {}),
      listAgents: () => this.agents.findAll(),
      openSession: ({ toAgentId, title, brief }) => {
        const result = this.handOff({
          fromAgentId: agent.id,
          fromSessionId: session.id,
          toAgentId,
          title,
          brief,
        })
        return { sessionId: result.session.id, label: result.label, started: result.started }
      },
      closeSession: async (childSessionId) => this.archiveChildSession(session.id, childSessionId),
      requestUserDecision: (questions) => this.requestUserDecision(session.id, questions),
      renameSession: (name) => this.renameSession(session.id, name),
      messageSession: ({ toSessionId, text }) =>
        this.messageSession({
          fromAgentId: agent.id,
          fromSessionId: session.id,
          toSessionId,
          text,
        }),
    }

    // The board is opt-in per agent, like any other MCP server. An agent that
    // does not enable it is never given the tools at all, so there is nothing
    // for it to be refused. The project's notes are opt-in the same way — and
    // additionally only where there is a project, since which notes an agent
    // may reach is decided by the session rather than by an argument it could
    // pass. Reporting a pull request is opt-in too: without it a plan still
    // gets built, Roster simply never learns where the work landed.
    const tasks = this.taskToolsFor(agent, session)
    const plans = this.planToolsFor(agent, session, planMode)
    const memory = this.memoryToolsFor(agent, session)
    const schedule = this.scheduleToolsFor(agent, session)

    return {
      roster,
      ...(tasks ? { tasks } : {}),
      ...(plans ? { plans } : {}),
      ...(memory ? { memory } : {}),
      ...(schedule ? { schedule } : {}),
    }
  }

  /**
   * Whether a session is mid-turn right now. The scheduler reads this to skip
   * a repeat rather than queue it behind a turn that is still going.
   */
  isRunning(sessionId: string): boolean {
    return this.active.has(sessionId)
  }

  /** The session an agent already holds on a task, whether or not it is archived. */
  taskSession(
    taskId: string,
    agentId: string,
  ): { id: string; archived: boolean; needsYou: boolean } | null {
    const session = this.sessions.findByTask(taskId, agentId)
    if (!session) return null
    return {
      id: session.id,
      archived: session.archivedAt !== null,
      // The same condition the "needs you" banner shows on.
      needsYou: session.status === 'approval',
    }
  }

  /**
   * Opens a session on a task for an agent, filed under the task's project.
   * Used by the board sweep when a task has nobody working it yet.
   */
  openTaskSession(agentId: string, task: Task): { id: string } {
    return this.sessions.create({
      agentId,
      title: `${task.id} — ${task.title}`,
      origin: 'you',
      taskId: task.id,
      projectId: task.projectId,
    })
  }

  restoreSession(sessionId: string): void {
    this.sessions.setArchived(sessionId, false)
  }

  /**
   * Writes a scheduled-message row into a session's transcript, so what the
   * schedule is doing is visible in the conversation it belongs to. A session
   * that has gone has nowhere to show it, so that is a quiet no-op.
   */
  noteSchedule(sessionId: string, note: ScheduleNote): void {
    if (!this.hasSession(sessionId)) return
    this.record(sessionId, {
      sessionId,
      kind: 'schedule',
      event: note.event,
      scheduleId: note.scheduleId,
      text: note.text,
    })
  }

  /** Whether a session exists and has not been archived. */
  hasSession(sessionId: string): boolean {
    const session = this.sessions.findById(sessionId)
    return session !== null && !session.archivedAt
  }

  /**
   * The schedule tools for this agent, bound to the session it is running in.
   *
   * A this_session schedule is written against this session's id, so a later
   * run lands in the conversation that asked for it. The per-agent cap is
   * enforced here, where the count is known, rather than trusted to the agent.
   */
  private scheduleToolsFor(agent: Agent, session: Session): ScheduleTools | undefined {
    const store = this.schedules
    if (!store) return undefined

    return {
      create: (input) => {
        if (store.countActiveByAgent(agent.id) >= MAX_ACTIVE_SCHEDULES_PER_AGENT) {
          throw new Error(
            `You already have ${MAX_ACTIVE_SCHEDULES_PER_AGENT} active schedules. Cancel one with cancel_schedule before adding another.`,
          )
        }
        const target: ScheduleTarget = input.target
        const schedule = store.create({
          agentId: agent.id,
          originSessionId: session.id,
          target,
          sessionId: target === 'this_session' ? session.id : null,
          message: input.message,
          intervalMinutes: input.intervalMinutes,
          nextRunAt: input.startAt,
        })
        this.noteSchedule(session.id, scheduledNote(schedule))
        return schedule
      },
      list: () => store.listActiveByAgent(agent.id),
      cancel: (id) => {
        const existing = store.findById(id)
        const cancelled = store.cancel(id, agent.id)
        if (cancelled && existing) {
          this.noteSchedule(existing.originSessionId, cancelledNote(id))
        }
        return cancelled
      },
    }
  }

  /**
   * Turns a Roster MCP decision call into the same pending approval the
   * renderer already understands. The tool promise is the gate: its runner
   * cannot continue until respondToApproval settles it.
   */
  private requestUserDecision(
    sessionId: string,
    questions: Question[],
  ): Promise<{ approved: boolean; answers: Record<string, string> }> {
    const run = this.active.get(sessionId)
    if (!run) return Promise.resolve({ approved: false, answers: {} })

    const id = randomUUID()
    const approval: Approval = {
      id,
      sessionId,
      toolName: 'request_user_decision',
      command: questions[0]?.question ?? 'User decision',
      questions,
      status: 'pending',
      createdAt: Date.now(),
    }

    return new Promise((resolve) => {
      run.decisionResolvers.set(id, (decision) =>
        resolve({ approved: decision.approved, answers: decision.answers ?? {} }),
      )
      const message = this.record(sessionId, {
        sessionId,
        kind: 'tool',
        tool: 'request_user_decision',
        args: approval.command,
        input: JSON.stringify({ questions }),
        output: '',
        isError: false,
      }) as ToolMessage
      run.decisionMessages.set(id, message)
      // Register the resolver before the synchronous event emission. A test
      // harness (or a future renderer shortcut) may answer immediately; if
      // it did so first, the tool promise would otherwise wait forever.
      run.approvals.set(id, approval)
      this.setStatus(sessionId, 'approval')
      this.emit({ type: 'approval', sessionId, approval })
    })
  }

  /**
   * A stopped or failed turn cannot leave an MCP tool waiting for a person
   * who can no longer answer it. Resolve just Roster's own calls here; a
   * runner owns any of its native approvals.
   */
  private cancelDecisionTools(sessionId: string, run: ActiveRun): void {
    for (const [id, resolve] of run.decisionResolvers) {
      const decision = { approved: false, reason: 'The turn ended before you answered.' }
      resolve(decision)
      this.completeDecisionTool(sessionId, run, id, decision)
      run.approvals.delete(id)
      this.emit({ type: 'approval-resolved', sessionId, approvalId: id })
    }
    run.decisionResolvers.clear()

    // Whatever the runner was still asking is moot once the turn is over —
    // it has already answered its own gate. Left here, the banner would ask
    // about a tool call that no longer exists, and the session would read as
    // waiting for you for good.
    for (const id of run.approvals.keys()) {
      this.emit({ type: 'approval-resolved', sessionId, approvalId: id })
    }
    run.approvals.clear()

    if (run.approvals.size === 0 && this.sessions.findById(sessionId)?.status === 'approval') {
      this.setStatus(sessionId, 'running')
    }
  }

  /** Completes the durable transcript row that opened a Roster decision. */
  private completeDecisionTool(
    sessionId: string,
    run: ActiveRun,
    approvalId: string,
    decision: ApprovalDecision,
  ): void {
    const message = run.decisionMessages.get(approvalId)
    if (!message) return
    run.decisionMessages.delete(approvalId)

    const updated: ToolMessage = {
      ...message,
      output: decision.approved ? JSON.stringify({ answers: decision.answers ?? {} }) : decision.reason ?? 'Denied',
      isError: !decision.approved,
    }
    this.sessions.update(updated)
    this.emit({ type: 'message-updated', sessionId, message: updated })
  }

  /**
   * The board, bound to this agent.
   *
   * Every change routes through TaskStore.apply with the agent as the actor,
   * so what an agent does to a task is logged and broadcast exactly as a
   * person's drag would be.
   *
   * Absent when no task store was supplied, and absent when the agent has not
   * enabled the built-in "tasks" server — that is the control over which
   * agents may change the board.
   */
  private taskToolsFor(agent: Agent, session: Session): TaskTools | undefined {
    const board = this.board
    if (!board) return undefined
    if (!agent.mcpServers.includes(TASKS_SERVER)) return undefined
    const { tasks, projects } = board

    const actor = { name: agent.name, tone: 'agent' as const }

    return {
      list: () => tasks.findAll(),
      find: (taskId) => tasks.findById(taskId),
      comments: (taskId) => tasks.comments(taskId),
      projectName: (projectId) => projects.findById(projectId)?.name ?? null,
      isArchivedProject: (projectId) => projects.findById(projectId)?.archivedAt != null,
      agentName: (agentId) => this.agents.findById(agentId)?.name ?? null,
      sessionProjectId: session.projectId ?? null,
      create: (input) =>
        tasks.create({
          title: input.title,
          description: input.description,
          priority: input.priority,
          projectId: input.projectId,
        }),
      update: (taskId, patch) => {
        // One call, one field at a time — so each change gets its own
        // History line rather than one line standing for several.
        let latest = tasks.findById(taskId)
        if (patch.status !== undefined) {
          latest = tasks.apply(taskId, { field: 'status', value: patch.status }, actor).task
        }
        if (patch.priority !== undefined) {
          latest = tasks.apply(taskId, { field: 'priority', value: patch.priority }, actor).task
        }
        if (patch.assignee !== undefined) {
          latest = tasks.apply(taskId, { field: 'assignee', value: patch.assignee }, actor).task
        }
        if (patch.addLabel !== undefined) {
          latest = tasks.apply(taskId, { field: 'addLabel', value: patch.addLabel }, actor).task
        }
        if (patch.removeLabel !== undefined) {
          latest = tasks.apply(
            taskId,
            { field: 'removeLabel', value: patch.removeLabel },
            actor,
          ).task
        }
        if (!latest) throw new Error(`unknown task "${taskId}"`)
        return latest
      },
      comment: (taskId, text) => {
        tasks.comment(taskId, { author: agent.name, tone: 'agent', text })
      },
      linkCaller: (taskId) => {
        const displaced = this.sessions.findById(session.id)?.taskId ?? null
        const previous =
          this.sessions.linksForTask(taskId).find((link) => link.sessionId !== session.id)
            ?.sessionId ?? null

        const result = this.sessions.linkTask(session.id, taskId)
        if (!result.ok) {
          return {
            ok: false,
            reason:
              `This agent already has session ${result.conflictSessionId} on ${taskId}, ` +
              'and that one is the session working it.',
          }
        }

        return {
          ok: true,
          previousSessionId: previous,
          replacedTaskId: displaced !== taskId ? displaced : null,
        }
      },
      unlinkCaller: () => {
        const current = this.sessions.findById(session.id)?.taskId ?? null
        this.sessions.linkTask(session.id, null)
        return current
      },
      linkedSessions: (taskId) =>
        this.sessions.linksForTask(taskId).map((link) => ({
          sessionId: link.sessionId,
          agentName: this.agents.findById(link.agentId)?.name ?? link.agentId,
        })),
    }
  }

  /**
   * The project's notes, bound to this session's project.
   *
   * Absent when no notes store was supplied, when the session is not filed
   * under a project, and when the agent has not enabled the built-in
   * "memory" server — that last is the control the TODO calls an option, and
   * the same one that already decides who may change the board.
   *
   * `remember` is bound to the agent's own name, so a line in NOTES.md always
   * says who wrote it and an agent cannot sign as somebody else.
   */
  private memoryToolsFor(agent: Agent, session: Session): MemoryTools | undefined {
    const notes = this.notes
    const projectId = session.projectId
    if (!notes || projectId === null || projectId === undefined) return undefined
    if (!agent.mcpServers.includes(MEMORY_SERVER)) return undefined

    return {
      // `body`, like the brief: a file holding nothing but the starter has no
      // notes yet, and saying so beats reading Roster's own words back.
      recall: () => notes.body(projectId),
      remember: (note) => notes.append(projectId, { author: agent.name, note }),
    }
  }

  /**
   * Only the skills this agent has enabled, as identity for the runner.
   *
   * Deliberately does not read any SKILL.md. Claude never needs the text — it
   * loads the skill itself — so reading one here would put file I/O in front
   * of every turn for the benefit of the runner that does not take it.
   */
  /**
   * The repositories of the project this session is filed under.
   *
   * Empty for an unfiled session, and for a manager built without a repo
   * store — in both cases resolveWorkspace falls through to `agent.cwd`,
   * which is what Roster did before a project could own a directory.
   *
   * Archived projects still answer. Archiving is a view control, and a
   * session that is running should not relocate because somebody tidied a
   * picker.
   */
  private reposFor(session: Session): readonly ProjectRepo[] {
    const repos = this.board?.repos
    const projectId = session.projectId
    if (!repos || projectId === null || projectId === undefined) return []

    return repos.listByProject(projectId)
  }

  private skillsFor(agent: Agent): EnabledSkill[] {
    return enabledSkillsFor(agent.skills, this.skills.findAll()).map((skill) => ({
      name: skill.name,
      path: resolve(skill.path),
    }))
  }

  /**
   * The servers this agent's `mcp_servers` names, resolved to launch specs.
   *
   * agent.toml is the only thing that decides this; mcp.json just says how to
   * start each server. A name with no entry there is a misconfiguration that
   * would otherwise vanish silently, so it is reported.
   */
  private mcpServersFor(agent: Agent): Record<string, McpLaunchSpec> {
    const configured = new Map(this.mcp.findAll().map((server) => [server.name, server]))

    const resolved: [string, McpLaunchSpec][] = []
    for (const name of agent.mcpServers) {
      // Built-ins run in-process; there is no command to launch.
      if (isBuiltinMcpServer(name)) continue
      // A Roster-managed proxy is added per turn above. It is intentionally
      // not read from mcp.json: legacy commands and static tokens must never
      // win over the hosted OAuth connection.
      if (name === NOTION_SERVER) continue

      const server = configured.get(name)
      if (!server) {
        process.stderr.write(
          `[mcp] agent "${agent.id}" enables "${name}", which is not in mcp.json\n`,
        )
        continue
      }
      const [command = '', ...args] = server.command.split(/\s+/)
      resolved.push([name, { command, args, env: server.env }])
    }

    return Object.fromEntries(resolved)
  }
}

/**
 * The same tool sets, as in-process SDK servers.
 *
 * Only a runner living in this process can be handed these, which today is
 * Claude alone. Each server is created from the same `build*Tools` functions
 * the stdio bridge reads, so the two paths cannot offer different tools.
 */
async function inProcessServersFor(
  set: BuiltinToolSet,
  currentAgentId: string,
): Promise<Record<string, unknown>> {
  const servers: Record<string, unknown> = {
    [ROSTER_SERVER]: await createRosterMcpServer(set.roster, currentAgentId),
  }

  if (set.tasks) servers[TASKS_SERVER] = await createTasksMcpServer(set.tasks, currentAgentId)
  if (set.memory) servers[MEMORY_SERVER] = await createMemoryMcpServer(set.memory)
  if (set.plans) servers[PLANS_SERVER] = await createPlansMcpServer(set.plans)
  if (set.schedule) servers[SCHEDULE_SERVER] = await createScheduleMcpServer(set.schedule)

  return servers
}

function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** Exported for tests that need a deterministic id. */
export function newSessionId(): string {
  return randomUUID()
}

/**
 * What the transcript says when Notion is left out of a turn.
 *
 * The raw causes are opaque — "Unauthorized" reads as the model provider
 * failing, and the keychain one as Notion being broken — so each is named for
 * what it is and what fixes it.
 */
export function notionSkippedNotice(cause: unknown): string {
  const detail = cause instanceof Error ? cause.message : String(cause)
  const why = /unauthori[sz]ed|401/i.test(detail)
    ? 'Notion is not connected'
    : /credential storage|keychain/i.test(detail)
      ? 'macOS did not let Roster read its saved Notion login (Keychain access was refused)'
      : `Notion could not be reached (${detail})`
  return `${why}, so this turn runs without Notion. Connect it under MCP servers → notion, or turn notion off for this agent.`
}

/**
 * Whether an approval is the kind a standing "allow for this session" can
 * answer: a plain permission to run a tool, not a question, a plan or a
 * sign-in.
 */
export function isSessionGrantable(approval: {
  toolName: string
  questions?: readonly unknown[]
  plan?: string
  planId?: string
}): boolean {
  return (
    approval.questions === undefined &&
    approval.plan === undefined &&
    approval.planId === undefined &&
    approval.toolName !== SIGN_IN_TOOL &&
    approval.toolName !== EXIT_PLAN_MODE
  )
}
