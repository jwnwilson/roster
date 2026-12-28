/**
 * The composition root: builds every store, manager and service Roster runs
 * on, and the table of methods the renderer may call.
 *
 * It is shared by every host. The desktop app passes Electron's shell, its
 * window fan-out and its keychain; the browser server passes HTTP and
 * WebSocket equivalents. Nothing here imports Electron, so the same graph runs
 * under either shell (see tests/main/core/boundary.test.ts).
 */
import { CHANNELS } from '../../../shared/ipc'
import type { Agent, RunnerStatus, SetupState } from '../../../shared/types'
import { BROWSER_MCP_SERVERS } from '../../../shared/mcp'
import { rosterMethods, type MethodSpec, type RosterServices } from '../core/methods'
import type { EventSink, ShellPort } from '../core/ports'
import { openDatabase, type Db } from '../core/db'
import { PtyManager } from '../pty/manager'
import { allRunners, getRunner, piRunner, registerCustomRunners, setPiSignInOpener, warmUpRunners } from '../runners/registry'
import { SessionManager } from '../sessions/manager'
import { Scheduler } from '../sessions/scheduler'
import { ScheduleStore } from '../core/store/schedules'
import { TaskMentions } from '../sessions/mentions'
import { startStallSweeper } from './stallSweep'
import { AgentStore } from '../core/store/agents'
import { McpStore } from '../core/store/mcp'
import { ProjectStore } from '../core/store/projects'
import { ProjectRepoStore } from '../core/store/projectRepos'
import { SessionStore } from '../core/store/sessions'
import { TaskStore } from '../core/store/tasks'
import { PlanStore } from '../core/store/plans'
import { NotionSettingsStore } from '../core/store/notionSettings'
import { PlanFlow } from '../sessions/planFlow'
import { NotionMcpAuth } from '../notion/mcpAuth'
import { NotionMcpClient, type CallbackListenerFactory } from '../notion/mcpClient'
import { NotionMcpPages } from '../notion/mcpPages'
import { NotionPush } from '../notion/sync'
import type { SecretBox } from '../notion/secretBox'
import { SkillStore } from '../core/store/skills'
import { ProjectNotesStore } from '../core/store/projectNotes'
import { UsageStore } from '../core/store/usage'
import { databasePath, mcpConfigPath } from '../core/store/paths'
import { seedIfEmpty } from '../core/store/seed'
import { installBundledSkills } from '../core/store/bundledSkills'
import { seedBoardIfEmpty } from '../core/store/seedBoard'
import { prepareFirstRun, dismissSetup, markPermissionsReviewed } from '../core/store/firstRun'
import { selectVoiceEngine, type VoiceEngineSelection } from '../voice/engine'
import { VoiceModelStore } from '../voice/modelStore'
import { ClaudeTokenStore, claudeTokenPath, claudeTokenStore, setClaudeTokenStore } from '../auth/claudeToken'

/** What a host supplies. Everything else is decided here, once. */
export interface RosterHostOptions {
  /** Where events go: the desktop fans them out to windows, the server to sockets. */
  events: EventSink
  /** What the shell does for the core: open links, move files to the Trash. */
  shell: ShellPort
  /** Seals Notion credentials at rest. */
  secretBox: SecretBox
  /** Folder-based bundled skills, copied into the library on every launch. */
  bundledSkillsDir: string
  /** Where voice model files are kept. */
  voiceModelsDir: string
  /**
   * Origin Notion redirects back to. Omitted, the desktop's loopback default
   * applies.
   */
  notionRedirectBase?: string
  /** Hosts that receive the Notion redirect themselves pass their listener here. */
  notionCallbackListener?: CallbackListenerFactory
  /** Shell-only wiring for voice model files, e.g. a custom Electron protocol. */
  onVoiceModels?: (models: VoiceModelStore) => void
}

/** What the host hands back. */
export interface RosterHost {
  /** Every method the renderer may call, keyed by channel. */
  readonly methods: Readonly<Record<string, MethodSpec>>
  /** The session manager, for the shell-only features that hang off it. */
  readonly sessionManager: SessionManager
  dispose(): void
}

/** Re-detected on every ask, so a `/login` done in a terminal shows up without a restart. */
async function detectRunners(): Promise<Map<string, RunnerStatus>> {
  const detected = await Promise.all(allRunners().map(async (runner) => [runner.id, await runner.detect()] as const))
  return new Map(detected)
}

/** Adds servers to every agent's `mcp_servers`, keeping what each already has. */
async function grantServers(agents: AgentStore, names: readonly string[]): Promise<void> {
  for (const agent of agents.findAll()) {
    const missing = names.filter((name) => !agent.mcpServers.includes(name))
    if (missing.length > 0) await agents.update(agent.id, { mcpServers: [...agent.mcpServers, ...missing] })
  }
}

/**
 * Builds the whole app over the host's shell. Resolves once every store is
 * open and every watcher is running; a call that arrives earlier throws.
 */
export async function startRoster(options: RosterHostOptions): Promise<RosterHost> {
  const { events } = options

  let runners = new Map<string, RunnerStatus>()
  let db: Db | null = null
  let sessionStore: SessionStore | null = null
  let usageStore: UsageStore | null = null
  let projectStore: ProjectStore | null = null
  let projectRepoStore: ProjectRepoStore | null = null
  let taskStore: TaskStore | null = null
  let manager: SessionManager | null = null
  let scheduler: Scheduler | null = null
  let planStore: PlanStore | null = null
  let scheduleStore: ScheduleStore | null = null
  let planFlow: PlanFlow | null = null
  let mentions: TaskMentions | null = null
  let stallSweeper: { stop(): void } | null = null
  let notionSettings: NotionSettingsStore | null = null
  let notionPush: NotionPush | null = null
  let notionAuth: NotionMcpAuth | null = null
  let notionMcp: NotionMcpClient | null = null
  let voiceSelection: VoiceEngineSelection = { engine: 'off', reason: 'Voice input is not initialised.' }
  let voiceModels: VoiceModelStore | null = null

  /**
   * What first-run setup decided, held for the renderer to ask for. Defaults
   * to "nothing to offer", so a window opening before startup has finished
   * never flashes a setup card at an established user.
   */
  let setup: SetupState = {
    permissionsReviewed: true,
    pending: false,
    startingAgentId: null,
    seededAgentIds: [],
    noRunner: false,
  }

  const agentStore = new AgentStore(() => runners)
  const skillStore = new SkillStore((path) => options.shell.trash(path))
  const projectNotesStore = new ProjectNotesStore()
  const mcpStore = new McpStore()
  const ptyManager = new PtyManager()

  const requireManager = (): SessionManager => {
    if (!manager) throw new Error('session manager is not initialised')
    return manager
  }
  const requirePlans = (): PlanStore => {
    if (!planStore) throw new Error('plan store is not initialised')
    return planStore
  }
  const requirePlanFlow = (): PlanFlow => {
    if (!planFlow) throw new Error('plan flow is not initialised')
    return planFlow
  }
  const requireSessions = (): SessionStore => {
    if (!sessionStore) throw new Error('session store is not initialised')
    return sessionStore
  }
  const requireMentions = (): TaskMentions => {
    if (!mentions) throw new Error('task mentions are not initialised')
    return mentions
  }
  const requireProjects = (): ProjectStore => {
    if (!projectStore) throw new Error('project store is not initialised')
    return projectStore
  }
  const requireProjectRepos = (): ProjectRepoStore => {
    if (!projectRepoStore) throw new Error('project repository store is not initialised')
    return projectRepoStore
  }
  const requireNotionSettings = (): NotionSettingsStore => {
    if (!notionSettings) throw new Error('notion settings are not initialised')
    return notionSettings
  }
  const requireNotionPages = (): NotionMcpPages => {
    if (!notionMcp) throw new Error('Connect Notion before using it.')
    return new NotionMcpPages(notionMcp)
  }
  const requireNotionAuth = (): NotionMcpAuth => {
    if (!notionAuth) throw new Error('Notion authorization is not initialised')
    return notionAuth
  }
  const requireVoiceModels = (): VoiceModelStore => {
    if (!voiceModels) throw new Error('Voice model storage is not initialised')
    return voiceModels
  }
  const requireTasks = (): TaskStore => {
    if (!taskStore) throw new Error('task store is not initialised')
    return taskStore
  }

  await seedIfEmpty(mcpConfigPath())
  // Every launch, not only the first: a release that adds a skill reaches
  // existing libraries too. Never overwrites a skill the user has changed.
  await installBundledSkills(options.bundledSkillsDir)

  // The token store must exist before detection: Claude's status depends on it.
  setClaudeTokenStore(new ClaudeTokenStore(claudeTokenPath(), options.secretBox))
  // Detect first: an agent's status depends on whether its runner is usable,
  // and first-run seeding will only point agents at a CLI that is installed.
  runners = await detectRunners()
  await agentStore.load()
  voiceSelection = selectVoiceEngine()
  voiceModels = new VoiceModelStore(options.voiceModelsDir)
  options.onVoiceModels?.(voiceModels)
  // Pi's sign-in page opens in the person's browser through the host's shell.
  setPiSignInOpener((url) => {
    void options.shell.openExternal(url).catch(() => {})
  })
  voiceModels.onProgress((progress) => events.broadcast(CHANNELS.voiceModelProgress, progress))

  // Seeds the starter roster, once ever, on a genuinely fresh install.
  // Starter agents go on Pi, which works out of the box; the other harnesses
  // are a choice the user makes per agent.
  const piOnly = new Map([...runners].filter(([id]) => id === 'pi'))
  setup = await prepareFirstRun(agentStore, piOnly, { pi: await piRunner().defaultModel() })
  await skillStore.load()
  await mcpStore.load()
  // Every install gets a browser, not only fresh ones. The first time they
  // appear, every agent is given them — after that, which agents keep a
  // browser is the user's call and is never touched again.
  const browsers = await mcpStore.ensure(BROWSER_MCP_SERVERS)
  if (browsers.length > 0) await grantServers(agentStore, browsers)
  await projectNotesStore.load()

  // Bring your own CLI: agents naming a custom command get a runner.
  registerCustomRunners(agentStore.findAll())
  await warmUpRunners()

  db = openDatabase(databasePath())
  sessionStore = new SessionStore(db)
  // A runner lives only in this process. Do not leave a session claiming it
  // is actively running after the process that owned its runner has exited.
  sessionStore.recoverInterruptedRuns()
  usageStore = new UsageStore(db)
  usageStore.backfillCodex(agentStore.findAll())
  projectStore = new ProjectStore(db)
  projectRepoStore = new ProjectRepoStore(db)
  // Agent ids resolve to display names through the agent store, since agents
  // live in agent.toml rather than in this database.
  taskStore = new TaskStore(db, (id) => agentStore.findById(id)?.name ?? null)
  notionSettings = new NotionSettingsStore(db)
  notionAuth = new NotionMcpAuth(db, options.secretBox, options.notionRedirectBase)
  notionMcp = new NotionMcpClient(notionAuth, options.notionCallbackListener)
  seedBoardIfEmpty(projectStore, taskStore, agentStore.findAll())

  planStore = new PlanStore(db)
  scheduleStore = new ScheduleStore(db)

  manager = new SessionManager(
    agentStore,
    sessionStore,
    skillStore,
    mcpStore,
    usageStore,
    { tasks: taskStore, projects: projectStore, repos: projectRepoStore },
    planStore,
    projectNotesStore,
    notionMcp,
    scheduleStore,
  )
  scheduler = new Scheduler({
    store: scheduleStore,
    sessions: manager,
    tasks: taskStore,
    agents: agentStore,
    projects: projectStore,
    // A session the sweep opens on a task is shown on the board straight away,
    // as a mention-opened one is.
    onAttached: (link) =>
      events.broadcast(CHANNELS.tasksEvent, { type: 'task-session', taskId: link.taskId, link }),
  })
  scheduler.start()
  planFlow = new PlanFlow(planStore, manager, (id) => agentStore.findById(id)?.cwd ?? null)

  manager.subscribe((event) => events.broadcast(CHANNELS.sessionsEvent, event))
  // One bridge, so a task an agent changes mid-turn reaches the board the
  // same way one the user dragged does.
  taskStore.subscribe((event) => events.broadcast(CHANNELS.tasksEvent, event))
  // The same bridge for plans: an agent revising one mid-turn has to reach an
  // open modal, and a second window has to see it too.
  planStore.subscribe((event) => events.broadcast(CHANNELS.plansEvent, event))
  // Mentioning an agent in a task's thread opens a session for it. The
  // attachment is broadcast on the board's own channel, since the task
  // detail panel is what shows it.
  mentions = new TaskMentions(
    () => agentStore.findAll(),
    sessionStore,
    taskStore,
    manager,
    (link) => events.broadcast(CHANNELS.tasksEvent, { type: 'task-session', taskId: link.taskId, link }),
  )
  // Tasks left in progress or review with nobody moving them: nudge the
  // session that owns them, or flag them for a person. See core/stallSweep.
  stallSweeper = startStallSweeper({
    tasks: taskStore,
    sessions: sessionStore,
    agents: agentStore,
    runs: manager,
  })
  // A second subscriber: a status move or a comment on an imported task is
  // written to the Notion page it came from. Silent for tasks that did not
  // come from Notion, which is most of them.
  notionPush = new NotionPush(
    taskStore,
    notionSettings,
    () => (notionAuth?.status().state === 'connected' ? requireNotionPages() : null),
  )
  taskStore.subscribe((event) => {
    if (event.type === 'task-updated') notionPush?.taskChanged(event.task.id)
    if (event.type === 'comment') notionPush?.commentAdded(event.taskId, event.comment)
  })
  // Notes have the same two writers the board has — the person editing them
  // and any agent holding the memory tools — so a change has to reach an open
  // editor, and the watch is also what keeps the copy the brief reads current
  // when NOTES.md is edited outside Roster.
  projectNotesStore.watch((projectId, notes) =>
    events.broadcast(CHANNELS.projectsNotesChanged, { projectId, notes }),
  )
  ptyManager.onData((sessionId, data) => events.broadcast(CHANNELS.ptyData, { sessionId, data }))
  ptyManager.onExit((sessionId, code) => events.broadcast(CHANNELS.ptyExit, { sessionId, code }))
  agentStore.watch((agents: Agent[]) => {
    registerCustomRunners(agents)
    events.broadcast(CHANNELS.agentsChanged, agents)
  })

  const services: RosterServices = {
    agents: agentStore,
    skills: skillStore,
    mcp: mcpStore,
    projectNotes: projectNotesStore,
    pty: ptyManager,
    sessions: requireSessions,
    manager: requireManager,
    usage: () => usageStore,
    projects: requireProjects,
    projectRepos: requireProjectRepos,
    tasks: requireTasks,
    mentions: requireMentions,
    plans: requirePlans,
    planFlow: requirePlanFlow,
    notionSettings: requireNotionSettings,
    notionAuth: requireNotionAuth,
    notionClient: () => notionMcp,
    notionPages: requireNotionPages,
  }

  // Methods the core table does not own: runners, first-run setup and voice.
  // They are host-neutral, so every host serves them.
  const invoke = (run: MethodSpec['run']): MethodSpec => ({ kind: 'invoke', run })
  const hostMethods: Record<string, MethodSpec> = {
    [CHANNELS.runnersList]: invoke(async () => {
      // Re-detected on every ask, so a `/login` done in a terminal shows up
      // without restarting Roster.
      const before = runners.get('pi')?.ready
      runners = await detectRunners()
      if (runners.get('pi')?.ready !== before) await agentStore.load()
      return [...runners.values()]
    }),
    // The token itself never goes back to the renderer: only whether one is saved.
    [CHANNELS.claudeTokenStatus]: invoke(async () => ({ stored: await claudeTokenStore().has() })),
    [CHANNELS.claudeTokenSave]: invoke(async (_c, token: string) => {
      await claudeTokenStore().save(token)
      runners = await detectRunners()
      await agentStore.load()
      return { stored: true }
    }),
    [CHANNELS.claudeTokenClear]: invoke(async () => {
      await claudeTokenStore().clear()
      runners = await detectRunners()
      await agentStore.load()
      return { stored: false }
    }),
    [CHANNELS.runnersCheckModels]: invoke((_c, _runnerId: string, providerId: string) =>
      piRunner().checkModels(providerId),
    ),
    [CHANNELS.runnersModels]: invoke((_c, runnerId: string) => getRunner(runnerId)?.models() ?? []),
    [CHANNELS.voiceStatus]: invoke(async () => {
      if (voiceSelection.engine === 'off') {
        return { engine: 'off', available: false, reason: voiceSelection.reason }
      }
      return {
        engine: 'transformers',
        available: true,
        model: await requireVoiceModels().status(),
      }
    }),
    [CHANNELS.voiceModelDownload]: invoke(() => requireVoiceModels().download()),
    [CHANNELS.voiceModelCancel]: invoke(() => requireVoiceModels().cancelDownload()),
    [CHANNELS.voiceModelDelete]: invoke(() => requireVoiceModels().delete()),
    [CHANNELS.setupState]: invoke(() => setup),
    [CHANNELS.setupDismiss]: invoke(async () => {
      setup = await dismissSetup()
      return setup
    }),
    [CHANNELS.setupReviewPermissions]: invoke(async () => {
      setup = await markPermissionsReviewed(agentStore)
      return setup
    }),
  }

  return {
    methods: { ...rosterMethods(services), ...hostMethods },
    sessionManager: requireManager(),
    dispose(): void {
      scheduler?.stop()
      scheduler = null
      stallSweeper?.stop()
      stallSweeper = null
      ptyManager.disposeAll()
      agentStore.dispose()
      skillStore.dispose()
      mcpStore.dispose()
      projectNotesStore.dispose()
      notionPush?.dispose()
      db?.close()
    },
  }
}
