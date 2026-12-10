import { DesktopPrototype } from '../desktop/prototype'
import { LocalDesktopTestWindow } from '../desktop/testWindow'
import { join } from 'node:path'
import { DesktopDiagnostics } from '../desktop/diagnostics'
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron'
import {
  CHANNELS,
  type AgentPatch,
  type NewAgentInput,
  type NewProjectInput,
  type NewProjectRepoInput,
  type NewTaskInput,
  type ProjectPatch,
  type ProjectRepoPatch,
  type PtySize,
  type SendOptions,
  type ImportTaskInput,
  type TaskChange,
} from '../../../shared/ipc'
import type {
  PlanDocument,
  ProjectRepo,
  RunnerStatus,
  Session,
  SetupState,
  SignInAnswer,
  SignInMethod,
  SpendSummary,
} from '../../../shared/types'
import type { NotionStatusMap } from '../../../shared/notion'
import { openDatabase, type Db } from '../db'
import { PtyManager } from '../pty/manager'
import { readChatImage } from '../images/readChatImage'
import { allRunners, getRunner, piRunner, registerCustomRunners, warmUpRunners } from '../runners/registry'
import { PiSignInFlow } from '../runners/pi/signInFlow'
import { BROWSER_MCP_SERVERS } from '../../../shared/mcp'

/** Adds servers to every agent's `mcp_servers`, keeping what each already has. */
async function grantServers(agents: AgentStore, names: readonly string[]): Promise<void> {
  for (const agent of agents.findAll()) {
    const missing = names.filter((name) => !agent.mcpServers.includes(name))
    if (missing.length > 0) await agents.update(agent.id, { mcpServers: [...agent.mcpServers, ...missing] })
  }
}

/** Every harness Roster offers, detected once so the picker and agent status agree. */
async function detectRunners(): Promise<Map<string, RunnerStatus>> {
  const detected = await Promise.all(allRunners().map(async (runner) => [runner.id, await runner.detect()] as const))
  return new Map(detected)
}
import { SessionManager } from '../sessions/manager'
import { Scheduler } from '../sessions/scheduler'
import { ScheduleStore } from '../store/schedules'
import { removeSession } from '../sessions/remove'
import { sessionLabel } from '../../../shared/sessions'
import { TaskMentions } from '../sessions/mentions'
import { startStallSweeper } from '../desktop/stallSweep'
import { AgentStore } from '../store/agents'
import { McpStore, withServer } from '../store/mcp'
import { ProjectStore } from '../store/projects'
import { ProjectRepoStore } from '../store/projectRepos'
import { SessionStore } from '../store/sessions'
import { TaskStore } from '../store/tasks'
import { PlanStore } from '../store/plans'
import { NotionSettingsStore } from '../store/notionSettings'
import { PlanFlow } from '../sessions/planFlow'
import { type SecretBox } from '../notion/secretBox'
import { NotionMcpAuth } from '../notion/mcpAuth'
import { NotionMcpClient } from '../notion/mcpClient'
import { NotionMcpPages } from '../notion/mcpPages'
import { importNotionTask } from '../notion/importTask'
import { NotionPush } from '../notion/sync'
import { SkillStore } from '../store/skills'
import { ProjectNotesStore } from '../store/projectNotes'
import { UsageStore } from '../store/usage'
import { Updater, shouldCheckForUpdatesOnLaunch } from '../update/updater'
import { databasePath, mcpConfigPath } from '../store/paths'
import { seedIfEmpty } from '../store/seed'
import { bundledSkillsSource, installBundledSkills } from '../store/bundledSkills'
import { seedBoardIfEmpty } from '../store/seedBoard'
import { dismissSetup, markPermissionsReviewed, prepareFirstRun } from '../store/firstRun'
import { systemPermissionsFor } from '../permissions/electronDeps'
import { isPermissionKind } from '../../../shared/permissions'
import { selectVoiceEngine, type VoiceEngineSelection } from '../voice/engine'
import { VoiceModelStore } from '../voice/modelStore'
import { registerVoiceModelProtocol } from '../voice/modelProtocol'

const desktop = new DesktopDiagnostics()
const permissions = systemPermissionsFor({
  check: () => desktop.check(),
  requestAccessibility: () => desktop.requestAccessibility(),
})
const desktopTest = new DesktopPrototype(() => new LocalDesktopTestWindow(), (nonce) => desktop.typeTest(nonce))
let desktopConfirmationPending = false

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
 * What first-run setup decided, held for the renderer to ask for.
 *
 * Defaults to "nothing to offer", so a window opening before initStores has
 * finished never flashes a setup card at an established user.
 */
let setup: SetupState = {
  permissionsReviewed: true,
  pending: false,
  startingAgentId: null,
  seededAgentIds: [],
  noRunner: false,
}

/**
 * Built lazily, because app.getVersion() and the downloads path are only
 * meaningful once Electron is ready.
 */
let updater: Updater | null = null

function requireUpdater(): Updater {
  if (!updater) throw new Error('updater is not initialised')
  return updater
}

/** Everything the renderer asks for is done by the person at the keyboard. */
const YOU = { name: 'You', tone: 'you' } as const

/** What Spend reads before the database is open. */
const EMPTY_SPEND: SpendSummary = { byAgent: {}, byProject: {} }

const agentStore = new AgentStore(() => runners)

/** Signing a provider in from the welcome card, outside any conversation. */
const signIn = new PiSignInFlow({
  login: (providerId, method, interaction, signal) =>
    piRunner().login(providerId, method, interaction, signal),
  openUrl: (url) => void shell.openExternal(url),
  emit: (event) => broadcast(CHANNELS.signInEvent, event),
  afterSignIn: async () => {
    // Pi is re-read now, so the agents' "not signed in" states clear at once.
    const before = runners.get('pi')?.ready
    runners = await detectRunners()
    if (runners.get('pi')?.ready !== before) await agentStore.reload()
  },
})

/**
 * The first-run state as the window should see it. Engine and sign-in are
 * read live, because a sign-in can happen long after the marker was written.
 */
function withLiveSetup(state: SetupState): SetupState {
  const pi = runners.get('pi')
  return {
    ...state,
    noRunner: state.noRunner || pi?.installed === false,
    needsSignIn: pi?.installed === true && !pi.ready,
  }
}
const skillStore = new SkillStore()
const projectNotesStore = new ProjectNotesStore()
const mcpStore = new McpStore()
const ptyManager = new PtyManager()

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload)
  }
}

/** Throws rather than returning undefined, so a wiring mistake is loud. */
function requireManager(): SessionManager {
  if (!manager) throw new Error('session manager is not initialised')
  return manager
}

function requirePlans(): PlanStore {
  if (!planStore) throw new Error('plan store is not initialised')
  return planStore
}

function requirePlanFlow(): PlanFlow {
  if (!planFlow) throw new Error('plan flow is not initialised')
  return planFlow
}

function requireSessions(): SessionStore {
  if (!sessionStore) throw new Error('session store is not initialised')
  return sessionStore
}

/** Permanent removal, reached only from the archived view. */
async function deleteSession(sessionId: string): Promise<Session | null> {
  const removed = await removeSession(
    {
      sessions: requireSessions(),
      plans: requirePlans(),
      stopTurn: (id) => requireManager().stop(id),
      closeTerminal: (id) => ptyManager.close(id),
    },
    sessionId,
  )
  if (removed) {
    broadcast(CHANNELS.sessionsEvent, {
      type: 'session-deleted',
      sessionId,
      agentId: removed.agentId,
    })
  }
  return removed
}

function requireMentions(): TaskMentions {
  if (!mentions) throw new Error('task mentions are not initialised')
  return mentions
}

function requireProjects(): ProjectStore {
  if (!projectStore) throw new Error('project store is not initialised')
  return projectStore
}

function requireProjectRepos(): ProjectRepoStore {
  if (!projectRepoStore) throw new Error('project repository store is not initialised')
  return projectRepoStore
}

/**
 * Re-reads one project's repositories, tells every window, and answers the
 * caller with the same list.
 *
 * Both halves matter: the window that made the change needs the answer to
 * render, and the others need it because the config rail and the session
 * workspace read this list too — not only the modal that edits it.
 */
function broadcastRepos(projectId: string): ProjectRepo[] {
  const repos = requireProjectRepos().listByProject(projectId)
  broadcast(CHANNELS.tasksEvent, { type: 'project-repos', projectId, repos })
  return repos
}

function requireNotionSettings(): NotionSettingsStore {
  if (!notionSettings) throw new Error('notion settings are not initialised')
  return notionSettings
}

function requireNotionPages(): NotionMcpPages {
  if (!notionMcp) throw new Error('Connect Notion before using it.')
  return new NotionMcpPages(notionMcp)
}

function requireNotionAuth(): NotionMcpAuth {
  if (!notionAuth) throw new Error('Notion authorization is not initialised')
  return notionAuth
}

function requireVoiceModels(): VoiceModelStore {
  if (!voiceModels) throw new Error('Voice model storage is not initialised')
  return voiceModels
}

const electronSecretBox: SecretBox = {
  encrypt: (value) => {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('Secure OS credential storage is unavailable; Notion cannot be connected.')
    }
    return safeStorage.encryptString(value).toString('base64')
  },
  decrypt: (value) => safeStorage.decryptString(Buffer.from(value, 'base64')),
}

function requireTasks(): TaskStore {
  if (!taskStore) throw new Error('task store is not initialised')
  return taskStore
}

export async function initStores(): Promise<void> {
  await seedIfEmpty(mcpConfigPath())
  // Every launch, not only the first: a release that adds a skill reaches
  // existing libraries too. Never overwrites a skill the user has changed.
  await installBundledSkills(bundledSkillsSource(app.isPackaged, process.resourcesPath, process.cwd()))

  // Detect first: an agent's status depends on whether its runner is usable,
  // and first-run seeding will only point agents at a CLI that is installed.
  runners = await detectRunners()
  await agentStore.load()
  voiceSelection = selectVoiceEngine()
  voiceModels = new VoiceModelStore(join(app.getPath('userData'), 'voice-models'))
  registerVoiceModelProtocol(voiceModels)
  voiceModels.onProgress((progress) => broadcast(CHANNELS.voiceModelProgress, progress))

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
  // is actively running after the app that owned its runner has exited.
  sessionStore.recoverInterruptedRuns()
  usageStore = new UsageStore(db)
  usageStore.backfillCodex(agentStore.findAll())
  projectStore = new ProjectStore(db)
  projectRepoStore = new ProjectRepoStore(db)
  // Agent ids resolve to display names through the agent store, since agents
  // live in agent.toml rather than in this database.
  taskStore = new TaskStore(db, (id) => agentStore.findById(id)?.name ?? null)
  notionSettings = new NotionSettingsStore(db)
  notionAuth = new NotionMcpAuth(db, electronSecretBox)
  notionMcp = new NotionMcpClient(notionAuth)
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
      broadcast(CHANNELS.tasksEvent, { type: 'task-session', taskId: link.taskId, link }),
  })
  scheduler.start()
  manager.testLocalDesktop = async (agentName) => {
    if (desktopConfirmationPending) throw new Error('A desktop test confirmation is already pending.')
    desktopConfirmationPending = true
    try {
      const { response } = await dialog.showMessageBox({
        type: 'question', title: 'Run local desktop test?',
        message: `${agentName} wants to test local keyboard control.`,
        detail: 'Roster will open a disposable window, type a fixed test phrase, and return that window’s screenshot and read-back text to the agent. Leave the test window focused; close it to stop.',
        buttons: ['Cancel', 'Run test'], defaultId: 0, cancelId: 0,
      })
      if (response !== 1) throw new Error('User declined desktop test.')
      return await desktopTest.run()
    } finally { desktopConfirmationPending = false }
  }
  planFlow = new PlanFlow(planStore, manager, (id) => agentStore.findById(id)?.cwd ?? null)

  manager.subscribe((event) => broadcast(CHANNELS.sessionsEvent, event))
  // One bridge, so a task an agent changes mid-turn reaches the board the
  // same way one the user dragged does.
  taskStore.subscribe((event) => broadcast(CHANNELS.tasksEvent, event))
  // The same bridge for plans: an agent revising one mid-turn has to reach an
  // open modal, and a second window has to see it too.
  planStore.subscribe((event) => broadcast(CHANNELS.plansEvent, event))
  // Mentioning an agent in a task's thread opens a session for it. The
  // attachment is broadcast on the board's own channel, since the task
  // detail panel is what shows it.
  mentions = new TaskMentions(
    () => agentStore.findAll(),
    sessionStore,
    taskStore,
    manager,
    (link) => broadcast(CHANNELS.tasksEvent, { type: 'task-session', taskId: link.taskId, link }),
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
    broadcast(CHANNELS.projectsNotesChanged, { projectId, notes }),
  )
  ptyManager.onData((sessionId, data) => broadcast(CHANNELS.ptyData, { sessionId, data }))
  ptyManager.onExit((sessionId, code) => broadcast(CHANNELS.ptyExit, { sessionId, code }))
  agentStore.watch((agents) => {
    registerCustomRunners(agents)
    broadcast(CHANNELS.agentsChanged, agents)
  })

  // ROSTER_RELEASE_URL points the check at a stand-in release, which is the
  // only way to exercise the offer/download path before one is published.
  const releaseUrl = process.env['ROSTER_RELEASE_URL']

  updater = new Updater({
    currentVersion: app.getVersion(),
    arch: process.arch,
    downloadDir: app.getPath('downloads'),
    fetch: globalThis.fetch,
    ...(releaseUrl ? { releaseUrl } : {}),
  })
  updater.subscribe((state) => broadcast(CHANNELS.updateStatus, state))
}

/**
 * The check that runs on launch.
 *
 * Silent, so a laptop that happens to be offline says nothing rather than
 * opening with an error. Skipped in development, where the running version
 * comes from package.json and there is no installed bundle to replace —
 * ROSTER_UPDATE_CHECK=1 forces it for testing the flow; 0 suppresses it for
 * local packaged development launched through Launch Services.
 */
export function checkForUpdatesOnLaunch(): void {
  if (!shouldCheckForUpdatesOnLaunch(app.isPackaged, process.env['ROSTER_UPDATE_CHECK'])) return
  void updater?.check({ silent: true })
}

export function registerIpc(): void {
  ipcMain.handle(CHANNELS.desktopCheck, () => desktop.check())
  ipcMain.handle(CHANNELS.desktopRequestAccessibility, () => desktop.requestAccessibility())
  ipcMain.handle(CHANNELS.desktopTest, () => desktopTest.run())
  ipcMain.on(CHANNELS.windowMinimize, (e) => BrowserWindow.fromWebContents(e.sender)?.minimize())
  ipcMain.on(CHANNELS.windowMaximize, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win) return
    win.isMaximized() ? win.unmaximize() : win.maximize()
  })
  ipcMain.on(CHANNELS.windowClose, (e) => BrowserWindow.fromWebContents(e.sender)?.close())

  // Re-detected on every ask, so a `/login` done in a terminal shows up
  // without restarting Roster.
  ipcMain.handle(CHANNELS.runnersList, async () => {
    const before = runners.get('pi')?.ready
    runners = await detectRunners()
    if (runners.get('pi')?.ready !== before) await agentStore.reload()
    return [...runners.values()]
  })
  ipcMain.handle(CHANNELS.runnersCheckModels, (_e, _runnerId: string, providerId: string) =>
    piRunner().checkModels(providerId),
  )
  ipcMain.handle(CHANNELS.runnersModels, (_e, runnerId: string) =>
    getRunner(runnerId)?.models() ?? [],
  )

  ipcMain.handle(CHANNELS.agentsList, () => agentStore.findAll())
  ipcMain.handle(CHANNELS.agentsGet, (_e, id: string) => agentStore.findById(id))
  ipcMain.handle(CHANNELS.agentsCreate, (_e, input: NewAgentInput) =>
    agentStore.create({
      ...input,
      // cwd deliberately not defaulted here: an omitted one means "a folder of
      // its own", and only the store knows the id that folder is named for.
      mcpServers: input.mcpServers ?? [],
    }),
  )
  ipcMain.handle(CHANNELS.agentsUpdate, (_e, id: string, patch: AgentPatch) =>
    agentStore.update(id, patch),
  )

  ipcMain.handle(CHANNELS.sessionsListByAgent, (_e, agentId: string) =>
    requireSessions().listByAgent(agentId),
  )
  ipcMain.handle(CHANNELS.sessionsRecentByAgent, () => requireSessions().recentByAgent())
  ipcMain.handle(CHANNELS.sessionsListAll, () => requireSessions().listAll())
  ipcMain.handle(
    CHANNELS.sessionsCreate,
    (_e, agentId: string, title?: string, projectId?: string | null) =>
      requireManager().create(agentId, title, projectId),
  )
  ipcMain.handle(CHANNELS.sessionsMessages, (_e, sessionId: string) =>
    requireSessions().messages(sessionId),
  )
  ipcMain.handle(CHANNELS.sessionsUsage, (_e, sessionId: string) =>
    usageStore?.forSession(sessionId) ?? null,
  )
  ipcMain.handle(CHANNELS.sessionsSpendSummary, () => usageStore?.summary() ?? EMPTY_SPEND)
  ipcMain.handle(
    CHANNELS.sessionsSend,
    (_e, sessionId: string, prompt: string, options?: SendOptions) =>
      requireManager().enqueue(sessionId, prompt, options ?? {}),
  )
  ipcMain.handle(CHANNELS.voiceStatus, async () => {
    if (voiceSelection.engine === 'off') {
      return { engine: 'off', available: false, reason: voiceSelection.reason }
    }
    return {
      engine: 'transformers',
      available: true,
      model: await requireVoiceModels().status(),
    }
  })
  ipcMain.handle(CHANNELS.voiceModelDownload, () => requireVoiceModels().download())
  ipcMain.handle(CHANNELS.voiceModelCancel, () => requireVoiceModels().cancelDownload())
  ipcMain.handle(CHANNELS.voiceModelDelete, () => requireVoiceModels().delete())
  ipcMain.handle(CHANNELS.sessionsCancel, (_e, sessionId: string) =>
    requireManager().cancel(sessionId),
  )

  // Archive is the way to put a session away. Permanent deletion is the
  // archived view's job, so it refuses a session that is still active: a
  // session has to be archived, and so not running, before it can go.
  ipcMain.handle(CHANNELS.sessionsArchive, (_e, sessionId: string) =>
    requireManager().setArchived(sessionId, true),
  )
  ipcMain.handle(CHANNELS.sessionsRestore, (_e, sessionId: string) =>
    requireManager().setArchived(sessionId, false),
  )
  ipcMain.handle(CHANNELS.sessionsListArchived, () => requireSessions().listArchived())

  ipcMain.handle(CHANNELS.sessionsDelete, async (e, sessionId: string) => {
    const session = requireSessions().findById(sessionId)
    if (!session) return false
    if (session.archivedAt === null || session.archivedAt === undefined) {
      throw new Error('Archive the session before deleting it.')
    }

    // A transcript is the record of turns that cost real money, so deleting
    // it asks first, as deleting a task or a skill does.
    const confirmed = await confirmDelete(
      e,
      // What the user calls it, which is what the row they clicked says.
      sessionLabel(session),
      'Its transcript, its plans and its spend are deleted with it. This ' +
        'permanently removes the session and cannot be undone.',
    )
    if (!confirmed) return false

    const removed = await deleteSession(sessionId)
    if (!removed) return false
    return true
  })
  ipcMain.handle(
    CHANNELS.sessionsRespondToApproval,
    (
      _e,
      sessionId: string,
      approvalId: string,
      approved: boolean,
      answers?: Record<string, string>,
    ) =>
      requireManager().respondToApproval(sessionId, approvalId, {
        approved,
        ...(answers !== undefined ? { answers } : {}),
      }),
  )
  ipcMain.handle(CHANNELS.sessionsPendingApprovals, (_e, sessionId: string) =>
    requireManager().pendingApprovals(sessionId),
  )
  ipcMain.handle(CHANNELS.sessionsAllowForSession, (_e, sessionId: string, approvalId: string) =>
    requireManager().allowForSession(sessionId, approvalId),
  )

  ipcMain.handle(CHANNELS.ptyOpen, (_e, sessionId: string, cwd: string, size: PtySize) =>
    ptyManager.open(sessionId, cwd, size),
  )
  ipcMain.on(CHANNELS.ptyWrite, (_e, sessionId: string, data: string) =>
    ptyManager.write(sessionId, data),
  )
  ipcMain.on(CHANNELS.ptyResize, (_e, sessionId: string, size: PtySize) =>
    ptyManager.resize(sessionId, size),
  )
  ipcMain.on(CHANNELS.ptyClose, (_e, sessionId: string) => ptyManager.close(sessionId))

  ipcMain.handle(CHANNELS.skillsList, () => skillStore.findAll())
  ipcMain.handle(CHANNELS.skillsRead, (_e, path: string) => skillStore.read(path))
  ipcMain.handle(CHANNELS.skillsWrite, (_e, path: string, contents: string) =>
    skillStore.write(path, contents),
  )

  ipcMain.handle(CHANNELS.skillsCreate, (_e, name: string) => skillStore.create(name))
  ipcMain.handle(CHANNELS.skillsLink, (_e, directory: string) => skillStore.link(directory))
  ipcMain.handle(CHANNELS.skillsCreateFile, (_e, skill: string, path: string) =>
    skillStore.createFile(skill, path),
  )
  ipcMain.handle(CHANNELS.skillsCreateFolder, (_e, skill: string, path: string) =>
    skillStore.createFolder(skill, path),
  )
  ipcMain.handle(CHANNELS.skillsReveal, (_e, name: string) => {
    const path = skillStore.pathOf(name)
    // Nothing to reveal is not an error; the folder may have just been deleted.
    if (path !== null) shell.showItemInFolder(path)
  })

  ipcMain.handle(
    CHANNELS.skillsRemove,
    async (e, skill: string, path: string) => {
      const confirmed = await confirmDelete(e, path, 'This moves it to the Trash.')
      if (!confirmed) return false
      await skillStore.remove(skill, path)
      return true
    },
  )

  ipcMain.handle(CHANNELS.skillsRemoveSkill, async (e, skill: string) => {
    // A linked skill lives in a folder of the user's own; removing it removes
    // only the link, so the dialog must not threaten their files.
    const linked = skillStore.findAll().find((s) => s.name === skill)?.linkedFrom

    const confirmed = await confirmDelete(
      e,
      skill,
      linked === undefined
        ? 'The whole skill and everything in it moves to the Trash. Agents using it will lose it.'
        : `Only the link is removed — ${linked} stays where it is. Agents using it will lose it.`,
      linked === undefined ? 'Delete' : 'Remove',
    )
    if (!confirmed) return false
    await skillStore.removeSkill(skill)
    return true
  })

  ipcMain.handle(CHANNELS.mcpList, () => mcpStore.findAll())
  ipcMain.handle(
    CHANNELS.mcpSetEnabled,
    async (_e, server: string, agentId: string, enabled: boolean) => {
      // Enablement is a property of the agent, so this is an agent.toml edit.
      const agent = agentStore.findById(agentId)
      if (!agent) throw new Error(`unknown agent "${agentId}"`)

      return agentStore.update(agentId, {
        mcpServers: withServer(agent.mcpServers, server, enabled),
      })
    },
  )
  ipcMain.handle(CHANNELS.mcpInstall, (_e, name: string, command: string) =>
    mcpStore.install(name, command),
  )
  ipcMain.handle(
    CHANNELS.mcpSave,
    (_e, name: string, command: string, env: Record<string, string>) =>
      mcpStore.save(name, command, env),
  )

  ipcMain.handle(CHANNELS.sessionsSetProject, (_e, sessionId: string, projectId: string | null) =>
    requireSessions().setProject(sessionId, projectId),
  )
  // The store normalizes and rejects an unknown id, so the handler stays a
  // pass-through: one place decides what a name is.
  ipcMain.handle(CHANNELS.sessionsSetName, (_e, sessionId: string, name: string | null) =>
    requireSessions().setName(sessionId, name),
  )

  ipcMain.handle(CHANNELS.filesReadImage, (_e, path: string) => readChatImage(path))

  ipcMain.handle(CHANNELS.notionAuthStatus, () => requireNotionAuth().status())
  ipcMain.handle(CHANNELS.notionBeginAuth, async () => {
    if (!notionMcp) throw new Error('Notion authorization is not initialised')
    const url = await notionMcp.beginAuthorization()
    await shell.openExternal(url)
  })
  ipcMain.handle(CHANNELS.notionClearAuth, () => {
    // The transport outlives the credential otherwise, and agents proxying
    // through it would keep using a workspace the user just disconnected.
    notionMcp?.close()
    requireNotionAuth().clear()
  })

  ipcMain.handle(CHANNELS.notionImportTask, (_e, input: ImportTaskInput) =>
    importNotionTask(requireNotionPages(), requireTasks(), requireNotionSettings(), input),
  )
  ipcMain.handle(CHANNELS.notionStatusMap, () => requireNotionSettings().statusMap())
  ipcMain.handle(CHANNELS.notionSaveStatusMap, (_e, map: NotionStatusMap) => {
    requireNotionSettings().saveStatusMap(map)
    return requireNotionSettings().statusMap()
  })

  ipcMain.handle(CHANNELS.projectsList, () => requireProjects().findAll())
  // A default agent has to be a real one: the sweep would otherwise open
  // sessions for an id no agent answers to.
  const requireKnownAgent = (agentId: string | null | undefined): void => {
    if (agentId && !agentStore.findById(agentId)) {
      throw new Error(`no agent "${agentId}" to use as the default`)
    }
  }
  ipcMain.handle(CHANNELS.projectsCreate, (_e, input: NewProjectInput) => {
    requireKnownAgent(input.defaultAgentId)
    return requireProjects().create(input)
  })
  ipcMain.handle(CHANNELS.projectsUpdate, (_e, id: string, patch: ProjectPatch) => {
    requireKnownAgent(patch.defaultAgentId)
    return requireProjects().update(id, patch)
  })
  ipcMain.handle(CHANNELS.projectsSetArchived, (_e, id: string, archived: boolean) => {
    const project = requireProjects().setArchived(id, archived)
    // Archiving takes a project's work off the board and out of every picker,
    // so every window needs the new list — not just the one that clicked.
    broadcast(CHANNELS.tasksEvent, { type: 'projects', projects: requireProjects().findAll() })
    return project
  })

  ipcMain.handle(CHANNELS.projectsDelete, async (e, id: string) => {
    const project = requireProjects().findById(id)
    if (!project) return false

    // Archiving is the reversible everyday verb; this is the one that cannot
    // be taken back, so it asks first — as removing a skill does.
    const confirmed = await confirmDelete(
      e,
      project.name,
      'Its tasks and sessions are kept — they only lose the grouping. This cannot be undone.',
    )
    if (!confirmed) return false

    requireProjects().delete(id)
    // Deleting a project changes every card that referenced it, so the board
    // needs the new list as well as the detached tasks.
    broadcast(CHANNELS.tasksEvent, { type: 'projects', projects: requireProjects().findAll() })
    return true
  })

  /**
   * The repositories a project names.
   *
   * Every mutation answers with the whole list rather than the row it
   * touched: `remove` and `reorder` both renumber their siblings, so a
   * caller holding one row would be holding a stale position the moment it
   * returned. The list is also broadcast, because the config rail and the
   * workspace read it — not only the modal that edited it.
   */
  ipcMain.handle(CHANNELS.projectsReposList, (_e, projectId: string) =>
    requireProjectRepos().listByProject(projectId),
  )

  ipcMain.handle(CHANNELS.projectsReposAdd, (_e, input: NewProjectRepoInput) => {
    requireProjectRepos().add(input)
    return broadcastRepos(input.projectId)
  })

  ipcMain.handle(CHANNELS.projectsReposUpdate, (_e, id: string, patch: ProjectRepoPatch) => {
    const repo = requireProjectRepos().update(id, patch)
    return broadcastRepos(repo.projectId)
  })

  ipcMain.handle(CHANNELS.projectsReposRemove, (_e, id: string) => {
    // `remove` answers with the project the row belonged to, because once it
    // is deleted there is nothing left to ask which list to re-broadcast.
    const projectId = requireProjectRepos().remove(id)
    return projectId === null ? [] : broadcastRepos(projectId)
  })

  ipcMain.handle(
    CHANNELS.projectsReposReorder,
    (_e, projectId: string, orderedIds: string[]) => {
      requireProjectRepos().reorder(projectId, orderedIds)
      return broadcastRepos(projectId)
    },
  )

  ipcMain.handle(CHANNELS.projectsReadNotes, (_e, id: string) => projectNotesStore.read(id))
  ipcMain.handle(CHANNELS.projectsWriteNotes, (_e, id: string, contents: string) =>
    projectNotesStore.write(id, contents),
  )

  ipcMain.handle(CHANNELS.tasksList, () => requireTasks().findAll())
  ipcMain.handle(CHANNELS.tasksCreate, (_e, input: NewTaskInput) => requireTasks().create(input))
  ipcMain.handle(CHANNELS.tasksApply, (_e, taskId: string, change: TaskChange) => {
    // The actor is decided here, never sent from the renderer — otherwise a
    // change could be logged as though an agent had made it.
    return requireTasks().apply(taskId, change, YOU).task
  })
  ipcMain.handle(CHANNELS.tasksDelete, async (e, taskId: string) => {
    const task = requireTasks().findById(taskId)
    if (!task) return false

    // A task has no archive to fall back on the way a project does, and its
    // comments and history go with it through the foreign key — so this asks
    // first, as deleting a project or a skill does.
    const confirmed = await confirmDelete(
      e,
      task.title,
      'Its comments and history go with it. This cannot be undone.',
    )
    if (!confirmed) return false

    requireTasks().delete(taskId)
    return true
  })
  ipcMain.handle(CHANNELS.tasksComments, (_e, taskId: string) => requireTasks().comments(taskId))
  ipcMain.handle(CHANNELS.tasksComment, (_e, taskId: string, text: string) => {
    const comment = requireTasks().comment(taskId, {
      author: YOU.name,
      tone: YOU.tone,
      text,
    })

    // Deliberately not awaited: a turn runs for as long as the agent takes,
    // and posting a comment must not wait for it. A failure reaches the
    // thread as a comment rather than as a rejection here.
    void requireMentions().dispatch(taskId, text)

    return comment
  })

  ipcMain.handle(CHANNELS.tasksSessions, (_e, taskId: string) =>
    requireSessions().linksForTask(taskId),
  )

  ipcMain.handle(CHANNELS.plansListBySession, (_e, sessionId: string) =>
    requirePlans().listBySession(sessionId),
  )
  ipcMain.handle(CHANNELS.plansRead, (_e, planId: string): PlanDocument => {
    const plans = requirePlans()
    const plan = plans.findById(planId)
    if (!plan) throw new Error(`unknown plan "${planId}"`)
    return { plan, body: plans.body(planId) }
  })
  ipcMain.handle(CHANNELS.plansComments, (_e, planId: string) => requirePlans().comments(planId))
  // Both of these start a turn on the session that wrote the plan; the
  // sequencing around a still-blocked ExitPlanMode lives in PlanFlow.
  ipcMain.handle(CHANNELS.plansSubmit, (_e, planId: string, text: string, quote?: string) =>
    requirePlanFlow().submit(planId, text, quote),
  )
  ipcMain.handle(CHANNELS.plansApprove, (_e, planId: string) => requirePlanFlow().approve(planId))

  ipcMain.handle(CHANNELS.setupState, () => withLiveSetup(setup))
  ipcMain.handle(CHANNELS.setupDismiss, async () => {
    setup = await dismissSetup()
    return withLiveSetup(setup)
  })

  ipcMain.handle(CHANNELS.signInProviders, () => piRunner().providers())
  ipcMain.handle(CHANNELS.signInStart, (_e, providerId: unknown, method: unknown) => {
    if (typeof providerId !== 'string' || providerId === '') {
      return { ok: false, message: 'Choose a model provider to sign in to.' }
    }
    if (method !== 'oauth' && method !== 'api_key') {
      return { ok: false, message: 'Choose how to sign in.' }
    }
    return signIn.start(providerId, method as SignInMethod)
  })
  ipcMain.handle(CHANNELS.signInCancel, () => signIn.cancel())
  ipcMain.handle(CHANNELS.signInAnswer, (_e, promptId: unknown, answer: SignInAnswer) => {
    if (typeof promptId !== 'string') return
    signIn.answer(promptId, answer)
  })
  ipcMain.handle(CHANNELS.setupReviewPermissions, async () => {
    setup = await markPermissionsReviewed(agentStore)
    return setup
  })
  ipcMain.handle(CHANNELS.permissionsStatus, () => permissions.status())
  // The renderer is untrusted input, so a kind is checked here as well as in
  // the service: nothing but the three named permissions can be asked for.
  ipcMain.handle(CHANNELS.permissionsRequest, (_e, kind: unknown) => {
    if (!isPermissionKind(kind)) throw new Error('Unknown permission.')
    return permissions.request(kind)
  })
  ipcMain.handle(CHANNELS.permissionsOpenSettings, (_e, kind: unknown) => {
    if (!isPermissionKind(kind)) throw new Error('Unknown permission.')
    return permissions.openSettings(kind)
  })

  ipcMain.handle(CHANNELS.updateVersion, () => app.getVersion())
  ipcMain.handle(CHANNELS.updateCheck, () => requireUpdater().check())
  ipcMain.handle(CHANNELS.updateDownload, () => requireUpdater().download())

  ipcMain.handle(CHANNELS.updateInstall, async () => {
    const state = requireUpdater().current()
    if (state.status !== 'ready') return

    // Opening the DMG mounts it and brings up its window; the user drags
    // Roster across. An unsigned build cannot replace itself in place.
    const error = await shell.openPath(state.path)
    // openPath reports failure by returning a message rather than throwing,
    // so a silent no-op here would look like nothing happened.
    if (error) shell.showItemInFolder(state.path)
  })

  ipcMain.handle(CHANNELS.dialogChooseDirectory, async (e, current?: string) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const options: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory'],
      ...(current !== undefined && current !== '' ? { defaultPath: current } : {}),
    }

    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)

    return result.canceled ? null : (result.filePaths[0] ?? null)
  })
}

/**
 * Asks before destroying something. Lives in the main process so a caller in
 * the renderer cannot skip it, and defaults to Cancel so that dismissing the
 * dialog never deletes anything.
 */
async function confirmDelete(
  event: Electron.IpcMainInvokeEvent,
  name: string,
  detail: string,
  verb = 'Delete',
): Promise<boolean> {
  const win = BrowserWindow.fromWebContents(event.sender)
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: ['Cancel', verb],
    defaultId: 0,
    cancelId: 0,
    message: `${verb} "${name}"?`,
    detail,
  }

  const result = win
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options)

  return result.response === 1
}

export function disposeStores(): void {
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
}
