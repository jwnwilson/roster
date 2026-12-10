/**
 * Domain types shared between the main process and the renderer.
 * The preload bridge speaks exactly these shapes.
 */

/* -------------------------------------------------------------------------
 * Status vocabulary — used on agents, sessions, and grid cards alike.
 * `error` is defined in the design handoff but unused by its demo data; we
 * reach it when an agent's runner is missing or not authenticated.
 * ---------------------------------------------------------------------- */
export const STATUSES = ['running', 'approval', 'done', 'idle', 'error'] as const
export type Status = (typeof STATUSES)[number]

/* -------------------------------------------------------------------------
 * Runners — an agent is backed by a CLI running on the user's own account.
 * ---------------------------------------------------------------------- */
export const BUILTIN_RUNNERS = ['pi', 'claude', 'codex', 'gemini'] as const
export type BuiltinRunnerId = (typeof BUILTIN_RUNNERS)[number]
export type RunnerId = BuiltinRunnerId | (string & {})

/** Which provider label a runner presents in the picker. */
export type ProviderName = 'Anthropic' | 'OpenAI' | 'Google' | string

export type AuthKind = 'subscription' | 'api-key' | 'none'

export interface RunnerStatus {
  id: RunnerId
  provider: ProviderName
  /** Binary resolved on PATH. */
  installed: boolean
  /** Usable right now: installed and authenticated. */
  ready: boolean
  auth: AuthKind
  /** Absolute path to the binary, resolved once so spawning cannot miss it. */
  path?: string
  /** Version string when detectable. */
  version?: string
  /** Human-readable reason when not ready, surfaced in the config rail. */
  detail?: string
}

export interface ModelInfo {
  id: string
  /** Rendered right-aligned in the model list, e.g. "$3 / $15". */
  price: string
  /**
   * False when the model's provider is not signed in yet. Such a model can
   * still be chosen: the agent asks to sign in the first time it runs.
   * Absent means signed in.
   */
  signedIn?: boolean
  /** The provider's display name, for grouping, e.g. "OpenAI". */
  provider?: string
  /**
   * Why the signed-in account cannot use this model, when Roster has seen it
   * refused. Such a model is greyed out and cannot be picked.
   */
  unavailable?: string
}

/**
 * Providers whose models are listed even before they are signed in, so the
 * common choices are one click away. Any other model is found by searching.
 */
export const FEATURED_PROVIDERS = ['anthropic', 'openai-codex', 'openai', 'xai', 'google'] as const

/* -------------------------------------------------------------------------
 * Agents — configuration lives in <cwd>/agent.toml.
 * ---------------------------------------------------------------------- */
export interface Agent {
  id: string
  name: string
  runner: RunnerId
  model: string
  cwd: string
  /** cwd with the home directory collapsed to ~, for display. */
  cwdLabel: string
  systemPrompt: string
  skills: string[]
  mcpServers: string[]
  /**
   * Kept off the sidebar roster and the agent grid. Hiding is a view control
   * only: a hidden agent is still assignable, still a handoff target, and
   * still spends.
   */
  hidden: boolean
  /**
   * Run tools without the approval banner. Questions to the user and plan
   * review still ask, whatever this is set to.
   */
  autoApprove?: boolean
  /**
   * Run shell commands without the approval banner, and nothing else. Other
   * tools still ask unless auto approve is on.
   */
  allowShell?: boolean
  /**
   * Run MCP tools without the approval banner. Built-in tools still ask unless
   * auto approve is on.
   */
  allowMcp?: boolean
  /**
   * The project a new session on this agent is filed under when the caller
   * names none. Null when the agent has no default, and ignored at session
   * time if it names a project that has since been archived or deleted.
   */
  defaultProjectId?: string | null
  /** Only present when runner is not a builtin. */
  custom?: CustomRunnerSpec
  /** Derived, not persisted. */
  status: Status
  /** Populated when status is 'error'. */
  statusDetail?: string
}

export interface CustomRunnerSpec {
  command: string
  args: string[]
}

/* -------------------------------------------------------------------------
 * Sessions and messages — persisted in SQLite.
 * ---------------------------------------------------------------------- */
export type SessionOrigin = 'you' | 'agent'

export interface Session {
  id: string
  agentId: string
  title: string
  /**
   * What you call this session, given by hand from the config rail. Null
   * until somebody names it — every session that predates naming is in that
   * state, and so is every one nobody has got round to. `sessionLabel` in
   * shared/sessions.ts is what turns either state into something to render.
   */
  name?: string | null
  origin: SessionOrigin
  /** Display name of the agent that opened this session, when origin is 'agent'. */
  from?: string
  /** Agent + session this one was spawned from, for the "back to X" pill. */
  spawnedFrom?: SessionRef
  status: Status
  /** The runner's own session id, used for resume and fork. */
  runnerSessionId?: string
  /**
   * The project this session's work belongs to, assigned by hand from the
   * config rail. Null until someone says — nothing infers it.
   */
  projectId?: string | null
  /**
   * The task this session was opened from, when it was opened by mentioning
   * its agent in a task's comment thread. Null for an ordinary session, and
   * null again if that task is later deleted — the transcript outlives it.
   */
  taskId?: string | null
  /** The last time Roster automatically asked this task session to check in. */
  lastNudgedAt?: number | null
  /**
   * When this session was put away, or null while it is active. An archived
   * session keeps its transcript, plans and spend, and is listed only in the
   * archived view until it is restored.
   */
  archivedAt?: number | null
  /**
   * The directory this session's turns run in, fixed when the first one
   * started. Null until then, and for every session that predates it.
   *
   * Never rewritten. A resumed Codex thread inherits its directory from the
   * stored session and cannot be moved, so an answer that could change under
   * a live session would mean one thing under Claude and another under Codex.
   */
  workspaceRoot?: string | null
  createdAt: number
}

export interface SessionRef {
  agentId: string
  sessionId: string
  label: string
}

export type MessageKind = 'text' | 'tool' | 'spawn' | 'handoff' | 'schedule'

export interface BaseMessage {
  id: string
  sessionId: string
  kind: MessageKind
  createdAt: number
}

export interface TextMessage extends BaseMessage {
  kind: 'text'
  role: 'user' | 'assistant'
  /** Display label: "you" or the agent's name. */
  who: string
  text: string
}

export interface ToolMessage extends BaseMessage {
  kind: 'tool'
  tool: string
  /** One line, for the collapsed row. See summariseArgs. */
  args: string
  /**
   * Everything the tool was called with, as JSON, when that is more than the
   * summary. A question's options live only here. Absent for a tool whose
   * arguments the summary already shows in full.
   */
  input?: string
  output: string
  /**
   * Pictures the tool returned, as data URLs the chat can show. Stored with
   * the message, so they survive a reload. Absent when there are none.
   */
  images?: string[]
  isError: boolean
  /** Milliseconds; formatted as "1.2s" at render time. */
  durationMs?: number
  /**
   * The plan this call proposed, when it was an ExitPlanMode.
   *
   * Stored on the message rather than looked up, so the transcript can still
   * offer the plan long after the approval banner has gone and after a
   * reload. Messages are persisted as JSON, so this costs no migration.
   */
  planId?: string
}

export interface SpawnMessage extends BaseMessage {
  kind: 'spawn'
  /** Display name of the agent that opened this session. */
  from: string
  text: string
  to?: SessionRef
}

export interface HandoffMessage extends BaseMessage {
  kind: 'handoff'
  links: HandoffLink[]
}

export interface HandoffLink extends SessionRef {
  status: Status
}

/**
 * What happened to a scheduled message, as the session records it.
 *
 * `scheduled` when the agent asks for one, `sent` when its message is handed
 * to the agent, `skipped` when a repeat found the session busy, `failed` when
 * it cannot run, and `cancelled` when the agent stops it.
 */
export type ScheduleEvent = 'scheduled' | 'sent' | 'skipped' | 'failed' | 'cancelled'

/**
 * A scheduled message in the transcript, so what an agent is waiting on, and
 * what the scheduler sent it, is in the conversation rather than in a timer
 * nobody can see.
 */
export interface ScheduleMessage extends BaseMessage {
  kind: 'schedule'
  event: ScheduleEvent
  scheduleId: string
  /** Markdown: the detail for this event, e.g. the message that was sent. */
  text: string
}

export type Message = TextMessage | ToolMessage | SpawnMessage | HandoffMessage | ScheduleMessage

/* -------------------------------------------------------------------------
 * Approvals — raised by the runner, resolved by the user.
 * ---------------------------------------------------------------------- */
export interface Approval {
  id: string
  sessionId: string
  toolName: string
  /** The exact command, shown in monospace in the banner. */
  command: string
  /**
   * Present when the agent is asking rather than acting.
   *
   * A question reaches Roster as a permission request: the tool carries an
   * `answers` field the permission step is expected to fill in, so answering
   * and allowing are the same act. Approvals with questions are answered in
   * the transcript rather than allowed or denied in the banner.
   */
  questions?: Question[]
  /** Set when the tool was ExitPlanMode: the plan it proposed, already captured. */
  planId?: string
  status: 'pending' | 'approved' | 'denied'
  createdAt: number
  decidedAt?: number
}

export interface QuestionOption {
  /** Shown on the button; one to five words. */
  label: string
  /** What choosing it means. */
  description: string
}

export interface Question {
  question: string
  /** A short chip above the question, twelve characters or fewer. */
  header: string
  /** Several options may be chosen, rather than exactly one. */
  multiSelect: boolean
  options: QuestionOption[]
}

/* -------------------------------------------------------------------------
 * Usage — drives the token/spend readouts and the context-window bar.
 * ---------------------------------------------------------------------- */
/**
 * What filled the context window at the last model request of a turn.
 *
 * The three parts are the breakdown the hover card shows. Free space is
 * whatever the model's window leaves over, so it is not stored.
 */
export interface ContextUsage {
  /** Prompt tokens that were not served from cache. */
  freshTokens: number
  /** Prompt tokens served from, or written to, the prompt cache. */
  cachedTokens: number
  /** Tokens the last reply generated, which the next request will resend. */
  outputTokens: number
  /**
   * The window the runner says the model has, when it says. Preferred over
   * the table in shared/models, which knows only the models Roster ships with.
   */
  windowTokens?: number | null
}

export interface Usage {
  sessionId: string
  inputTokens: number
  outputTokens: number
  /** Every token consumed, cache included; see the runner event of the same name. */
  totalTokens: number
  /** How full the window was at the last request. Null when the runner did not say. */
  context?: ContextUsage | null
  /** Cache hits are a subset of Codex input tokens. */
  cachedInputTokens?: number
  /** Whether this is provider-billed, an API-equivalent estimate, or unknown. */
  costType?: CostType
  /** Model used to calculate an estimate, retained for historic stability. */
  model?: string | null
  /** Version of the rate table used to calculate an estimate. */
  rateTableVersion?: string | null
  costUsd: number
}

export type CostType = 'actual' | 'estimated' | 'unavailable'

/** What one agent has spent, summed across its sessions. */
export interface AgentUsage {
  tokens: number
  costUsd: number
  hasEstimatedCost?: boolean
  hasUnavailableCost?: boolean
}

/**
 * The bucket sessions land in when nobody has assigned them a project.
 *
 * A real key rather than null, so the rollup is one flat map and the Spend
 * screen can label it without a second code path.
 */
export const NO_PROJECT = 'none'

/** Every rollup the Spend screen needs, in one round trip. */
export interface SpendSummary {
  byAgent: Record<string, AgentUsage>
  /** Keyed by project id, or NO_PROJECT. */
  byProject: Record<string, AgentUsage>
}

/* -------------------------------------------------------------------------
 * Projects and tasks — the shared board, persisted in SQLite.
 * ---------------------------------------------------------------------- */

/** The four kanban columns, in board order. */
export const BOARD_STATUSES = ['todo', 'in_progress', 'in_review', 'done'] as const
export type BoardStatus = (typeof BOARD_STATUSES)[number]

/**
 * Every status a task can hold.
 *
 * Backlog comes first and is deliberately not a column: it is where an idea
 * lives before anyone is ready to schedule it. Anything that renders the
 * board wants BOARD_STATUSES; anything that lets someone choose a status
 * wants this.
 */
export const TASK_STATUSES = ['backlog', ...BOARD_STATUSES, 'archived'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

/**
 * The column that is only shown on request. Archived work is put away: it
 * leaves the board and the backlog unless "show archived" is ticked, and
 * moving a card back to a column restores it.
 */
export const ARCHIVED_STATUS = 'archived' as const

/** Columns the board can show: the four kanban columns, plus Archived on request. */
export type ColumnStatus = BoardStatus | typeof ARCHIVED_STATUS

/** Most urgent first, which is also the order the priority select shows. */
export const TASK_PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const
export type TaskPriority = (typeof TASK_PRIORITIES)[number]

/**
 * A named grouping of work.
 *
 * Still not an owner of agents — it labels tasks and sessions rather than
 * holding them. It does now name the repositories its work happens in, which
 * live in `project_repos` rather than on this row: a project may have none,
 * one, or several, and which of them a turn runs in is answered by
 * `resolveWorkspace`, not by a field here.
 */
export interface Project {
  id: string
  name: string
  /**
   * The agent that takes this project's tasks when they have no owner: the
   * board sweep opens its session. Null when none is chosen.
   */
  defaultAgentId: string | null
  /** One of PROJECT_COLORS; drawn as the dot beside the name. */
  color: string
  description: string
  createdAt: number
  /**
   * When it was archived, or null while it is active.
   *
   * Archiving takes a project out of every picker and takes its work off the
   * board, but keeps the row and everything pointing at it — so restoring it
   * brings the whole grouping back.
   */
  archivedAt: number | null
}

/**
 * A checkout a project's work happens in.
 *
 * Position 0 is the **primary**: the directory a turn runs in, the terminal
 * opens in, and a plan would branch from. The rest are reachable — an agent
 * working on the API can read the protobuf definitions it has to match —
 * without being the place it is standing.
 *
 * A row here is a pointer, never the directory itself. Removing one, or
 * deleting the project it belongs to, removes Roster's note of the checkout
 * and leaves the checkout alone.
 */
export interface ProjectRepo {
  id: string
  projectId: string
  /** Absolute and normalised; see `canonicalPath`. */
  path: string
  /** `path` with the home directory collapsed to ~, for display. */
  pathLabel: string
  /** What to call it in the brief and the picker. Defaults to basename(path). */
  name: string
  /** One line on what this repository is, for the brief. May be empty. */
  description: string
  position: number
  /**
   * Derived, never persisted: whether the path is still there, and whether it
   * still looks like a checkout.
   *
   * A repository that has been moved or deleted is shown and marked, not
   * hidden — dropping it silently would read as "this project has one repo",
   * which is a different and wrong claim.
   */
  exists: boolean
  isRepository: boolean
}

export interface Task {
  /** Human-readable key, e.g. "ROS-101" — this is the primary key. */
  id: string
  title: string
  /** Markdown. Written by people and by agents. */
  description: string
  status: TaskStatus
  priority: TaskPriority
  /** An agent id, or null when nobody has picked it up. */
  assigneeId: string | null
  projectId: string | null
  labels: string[]
  createdAt: number
  updatedAt: number
}

/**
 * One entry in a task's thread. `isSystem` splits the two tabs: History is
 * generated by the store when something changes, Comments is what people and
 * agents actually wrote. Keeping them in one table means one ordering.
 */
export interface TaskComment {
  id: string
  taskId: string
  author: string
  tone: 'you' | 'agent'
  text: string
  isSystem: boolean
  createdAt: number
}

/**
 * A session opened by mentioning an agent on a task. One per agent per task,
 * which the database enforces.
 *
 * Deliberately minimal — the agent's name and status are derived in the
 * renderer from the roster it already holds.
 */
export interface TaskSessionLink {
  taskId: string
  agentId: string
  sessionId: string
  createdAt: number
}

/* -------------------------------------------------------------------------
 * Skills and MCP servers.
 * ---------------------------------------------------------------------- */
export interface Skill {
  name: string
  /** Absolute path to the skill folder, inside the library. */
  path: string
  /**
   * Where the folder really is, when the skill was added from elsewhere.
   * Roster links rather than copies, so editing through Roster edits the
   * user's own file and removing the skill only removes the link.
   */
  linkedFrom?: string
  /**
   * Set when the skill has no frontmatter, so no runner will load it.
   *
   * Only ever true for a linked skill. Roster repairs its own copies on load,
   * but a linked skill's SKILL.md lives in a repo the user maintains and
   * writing into someone else's checkout is not Roster's call — so it is
   * reported instead, where the person who owns the file can fix it.
   */
  needsFrontmatter?: boolean
  files: string[]
  lastEditedMs: number
}

/**
 * A configured server. Which agents use it is not stored here — that lives in
 * each agent's `mcp_servers`, so there is exactly one place it can be wrong.
 */
export interface McpServer {
  name: string
  command: string
  /**
   * Passed to the server process on launch. Most real servers need at least
   * one — a token, a connection string — and without these Roster could
   * start them but never authenticate them.
   */
  env: Record<string, string>
  /**
   * Roster runs this one itself, in-process. There is no command to launch
   * and no environment to set, so the only thing to decide is which agents
   * may use it. See shared/mcp.ts.
   */
  builtin?: boolean
  /** Roster supplies the transport and OAuth; this server has no editable command. */
  managed?: boolean
  /** What the server is for. Only built-ins carry one; the rest show their command. */
  description?: string
}

export interface RegistryEntry {
  name: string
  description: string
  author: string
  category: string
  /**
   * The launch command, when it is not `@modelcontextprotocol/server-<name>`.
   *
   * That pattern held for the reference servers and holds for nothing else —
   * Notion's is published by Notion, under its own name. An entry without
   * this one falls back to the pattern.
   */
  command?: string
}

/* -------------------------------------------------------------------------
 * Grid card previews — the last few lines of an agent's most recent session.
 * ---------------------------------------------------------------------- */
export interface TranscriptLine {
  /** Display label: "you", the agent's name, or "tool". */
  who: string
  /** Which colour the label takes, per the handoff's role colouring. */
  role: 'user' | 'agent' | 'tool'
  text: string
}

/* -------------------------------------------------------------------------
 * Updates — Roster is distributed as an unsigned DMG, so it cannot replace
 * itself the way a signed app can. It checks GitHub Releases, fetches the
 * build for this machine's architecture, and opens it for you to drag across.
 * ---------------------------------------------------------------------- */
export type UpdateState =
  | { status: 'idle' }
  | { status: 'checking' }
  /** Nothing newer published, or the check could not reach GitHub. */
  | { status: 'current' }
  | { status: 'available'; version: string; notes: string; url: string }
  | { status: 'downloading'; version: string; percent: number }
  | { status: 'ready'; version: string; path: string }
  | { status: 'error'; message: string }

/* -------------------------------------------------------------------------
 * Plans — what an agent proposes in plan mode, kept as a document rather
 * than as one line of a transcript.
 *
 * The body is not here. It lives at ~/roster/plans/<id>/v<N>.md, one file per
 * version, because a plan is something you read, keep and answer, and this
 * app's posture is that state like that is a file you own.
 * ---------------------------------------------------------------------- */

/**
 * Where a plan has got to.
 *
 * `draft` is the only state that is waiting on you, and `closed` is the only
 * one waiting on nobody: a plan the agent abandoned because a newer one
 * replaced it. The rest are waiting on the agent.
 */
export type PlanStatus = 'draft' | 'revising' | 'building' | 'in_review' | 'closed'

export interface Plan {
  id: string
  /** The session that proposed it — the same one that revises and builds it. */
  sessionId: string
  agentId: string
  /** The plan's opening heading, as the approval banner already shows it. */
  title: string
  status: PlanStatus
  /** Bumped each time the agent rewrites it; the current file is v<version>.md. */
  version: number
  /** The branch the agent was told to build on. Set when it is approved. */
  branch?: string
  /** Reported by the agent once it has opened the pull request. */
  prUrl?: string
  createdAt: number
  updatedAt: number
}

/** A plan and the Markdown of its current version. */
export interface PlanDocument {
  plan: Plan
  body: string
}

/**
 * One note on a plan. Mirrors TaskComment deliberately — the same columns and
 * the same tones, so a thread reads the same on a plan as it does on a task.
 */
export interface PlanComment {
  id: string
  planId: string
  author: string
  tone: 'you' | 'agent'
  text: string
  /**
   * The passage of the plan this note is about, quoted.
   *
   * A quotation rather than a line number or an offset: the agent rewrites
   * the plan between versions, so any positional anchor would point at the
   * wrong words by the time it was read. Absent means the note is about the
   * plan as a whole.
   */
  quote?: string
  /** The version it was written against, so it keeps its meaning after a rewrite. */
  version: number
  createdAt: number
}

/* -------------------------------------------------------------------------
 * First-run setup — what a brand-new install is offered before it has a
 * roster of its own.
 *
 * Derived in the main process from a marker file, never from "the roster is
 * empty": a user who deletes every agent has an empty roster and must not be
 * handed a new one.
 * ---------------------------------------------------------------------- */
export interface SetupState {
  /** The first-run card is still worth showing. */
  pending: boolean
  /**
   * The agent to start with — the Tech Lead. Null once it has been deleted,
   * or when nothing could be seeded.
   */
  startingAgentId: string | null
  /** Agents seeded on first run, in the order they were created. */
  seededAgentIds: string[]
  /** No CLI Roster can drive was installed, so nothing was seeded. */
  noRunner: boolean
  /**
   * The engine runs but no model provider is signed in. Derived live, not
   * stored: it is true until a sign-in succeeds, whatever the marker says.
   * Absent means false.
   */
  needsSignIn?: boolean
  /**
   * The permissions card has been dealt with, so it stays away. False on a
   * fresh or upgraded install until the first session has shown it.
   */
  permissionsReviewed: boolean
}

/* -------------------------------------------------------------------------
 * Provider sign-in — signing a model provider in from the welcome card or
 * the provider list, outside any conversation.
 * ---------------------------------------------------------------------- */

export type SignInMethod = 'oauth' | 'api_key'

export interface SignInMethodInfo {
  method: SignInMethod
  label: string
  description: string
}

/** A model provider Pi knows, with whether this machine is signed in to it. */
export interface ProviderSummary {
  id: string
  name: string
  signedIn: boolean
  /** Signed in with an account subscription rather than an API key. */
  subscription: boolean
  /** The ways in, account sign-in first. Providers with none are not listed. */
  methods: SignInMethodInfo[]
}

/** One question the sign-in flow asks, answered through `signIn.answer`. */
export interface SignInPrompt {
  id: string
  /** The question, with the options that answer it. */
  question: Question
  /** True for a password or API key: typed, but never shown back. */
  secret: boolean
}

/** What a sign-in in progress tells the window while it runs. */
export type SignInEvent =
  | { type: 'prompt'; prompt: SignInPrompt }
  | { type: 'notice'; text: string }
  | { type: 'prompt-closed'; id: string }

/** How a sign-in ended. The message says what to do next when it failed. */
export type SignInResult = { ok: true } | { ok: false; message: string }

/** The answer to a prompt: approved with `answers`, or refused. */
export interface SignInAnswer {
  approved: boolean
  answers?: Record<string, string>
}
