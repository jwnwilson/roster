import { DesktopPrototype } from '../desktop/prototype'
import { LocalDesktopTestWindow } from '../desktop/testWindow'
import { join } from 'node:path'
import { DesktopDiagnostics } from '../desktop/diagnostics'
import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import type { EventSink } from '../core/ports'
import { rosterMethods, type CallContext, type RosterServices } from '../core/methods'
import { desktopAppInfo, desktopConfirm, desktopEvents, desktopSecretBox, desktopShell } from '../desktop/ports'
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
  SpendSummary,
} from '../../../shared/types'
import type { NotionStatusMap } from '../../../shared/notion'
import { openDatabase, type Db } from '../core/db'
import { PtyManager } from '../pty/manager'
import { allRunners, getRunner, piRunner, registerCustomRunners, setPiSignInOpener, warmUpRunners } from '../runners/registry'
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
import { ScheduleStore } from '../core/store/schedules'
import { TaskMentions } from '../sessions/mentions'
import { startStallSweeper } from '../desktop/stallSweep'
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
import { NotionMcpClient } from '../notion/mcpClient'
import { NotionMcpPages } from '../notion/mcpPages'
import { NotionPush } from '../notion/sync'
import { SkillStore } from '../core/store/skills'
import { ProjectNotesStore } from '../core/store/projectNotes'
import { UsageStore } from '../core/store/usage'
import { Updater, shouldCheckForUpdatesOnLaunch } from '../update/updater'
import { databasePath, mcpConfigPath } from '../core/store/paths'
import { seedIfEmpty } from '../core/store/seed'
import { bundledSkillsSource, installBundledSkills } from '../core/store/bundledSkills'
import { seedBoardIfEmpty } from '../core/store/seedBoard'
import { dismissSetup, markPermissionsReviewed, prepareFirstRun } from '../core/store/firstRun'
import { systemPermissionsFor } from '../desktop/permissions'
import { isPermissionKind } from '../../../shared/permissions'
import { selectVoiceEngine, type VoiceEngineSelection } from '../voice/engine'
import { VoiceModelStore } from '../voice/modelStore'
import { registerVoiceModelProtocol } from '../desktop/voiceModelProtocol'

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

const agentStore = new AgentStore(() => runners)
const skillStore = new SkillStore((path) => desktopShell.trash(path))
const projectNotesStore = new ProjectNotesStore()
const mcpStore = new McpStore()
const ptyManager = new PtyManager()

/** Where events go. The desktop shell fans them out to every window. */
const events: EventSink = desktopEvents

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
  voiceModels = new VoiceModelStore(join(desktopAppInfo.userDataDir(), 'voice-models'))
  registerVoiceModelProtocol(voiceModels)
  // Pi's sign-in page opens in the person's browser through the desktop shell.
  setPiSignInOpener((url) => {
    void desktopShell.openExternal(url).catch(() => {})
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
  notionAuth = new NotionMcpAuth(db, desktopSecretBox)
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
      events.broadcast(CHANNELS.tasksEvent, { type: 'task-session', taskId: link.taskId, link }),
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
  agentStore.watch((agents) => {
    registerCustomRunners(agents)
    events.broadcast(CHANNELS.agentsChanged, agents)
  })

  // ROSTER_RELEASE_URL points the check at a stand-in release, which is the
  // only way to exercise the offer/download path before one is published.
  const releaseUrl = process.env['ROSTER_RELEASE_URL']

  updater = new Updater({
    currentVersion: desktopAppInfo.version(),
    arch: process.arch,
    downloadDir: desktopAppInfo.downloadsDir(),
    fetch: globalThis.fetch,
    ...(releaseUrl ? { releaseUrl } : {}),
  })
  updater.subscribe((state) => events.broadcast(CHANNELS.updateStatus, state))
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
  if (!shouldCheckForUpdatesOnLaunch(desktopAppInfo.isPackaged(), process.env['ROSTER_UPDATE_CHECK'])) return
  void updater?.check({ silent: true })
}

export function registerIpc(): void {
  // The shell's side of the core: what the method table reads and writes.
  // Each getter throws while starting, so an early call fails loudly.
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

  // Every core method is registered once, here, on the desktop transport.
  // The browser server will register the same table over HTTP.
  for (const [channel, spec] of Object.entries(rosterMethods(services))) {
    const ctx = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): CallContext => ({
      confirm: desktopConfirm(e.sender),
      shell: desktopShell,
      events,
    })
    if (spec.kind === 'invoke') {
      ipcMain.handle(channel, (e, ...args: unknown[]) => spec.run(ctx(e), ...args))
    } else {
      ipcMain.on(channel, (e, ...args: unknown[]) => {
        void spec.run(ctx(e), ...args)
      })
    }
  }

  // Desktop-only: the window chrome, native dialogs, the OS permission prompts,
  // the updater and first-run setup. None of these belong in the core.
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
    if (runners.get('pi')?.ready !== before) await agentStore.load()
    return [...runners.values()]
  })
  ipcMain.handle(CHANNELS.runnersCheckModels, (_e, _runnerId: string, providerId: string) =>
    piRunner().checkModels(providerId),
  )
  ipcMain.handle(CHANNELS.runnersModels, (_e, runnerId: string) =>
    getRunner(runnerId)?.models() ?? [],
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
  ipcMain.handle(CHANNELS.setupState, () => setup)
  ipcMain.handle(CHANNELS.setupDismiss, async () => {
    setup = await dismissSetup()
    return setup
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

  ipcMain.handle(CHANNELS.updateVersion, () => desktopAppInfo.version())
  ipcMain.handle(CHANNELS.updateCheck, () => requireUpdater().check())
  ipcMain.handle(CHANNELS.updateDownload, () => requireUpdater().download())

  ipcMain.handle(CHANNELS.updateInstall, async () => {
    const state = requireUpdater().current()
    if (state.status !== 'ready') return

    // Opening the DMG mounts it and brings up its window; the user drags
    // Roster across. An unsigned build cannot replace itself in place.
    const error = await desktopShell.openPath(state.path)
    // openPath reports failure by returning a message rather than throwing,
    // so a silent no-op here would look like nothing happened.
    if (error) desktopShell.showItemInFolder(state.path)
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
