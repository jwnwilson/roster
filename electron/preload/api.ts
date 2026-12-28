import {
  CHANNELS,
  type AgentPatch,
  type PtySize,
  type RosterApi,
  type SessionEventPayload,
  type PlanEventPayload,
  type ProjectNotesPayload,
  type TaskEventPayload,
} from '../../shared/ipc'
import type { Agent, UpdateState } from '../../shared/types'
import type { PermissionKind } from '../../shared/permissions'

/**
 * The transport the preload API talks over. Electron's ipcRenderer satisfies
 * it; so does the contract test, which runs the same surface against the core.
 */
export interface PreloadIpc {
  // Electron types invoke's result as any; the RosterApi signatures give each call its type.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  invoke(channel: string, ...args: unknown[]): Promise<any>
  send(channel: string, ...args: unknown[]): void
  /** Listens for a broadcast; returns how to stop listening. */
  on(channel: string, listener: (payload: unknown) => void): () => void
}

/** Builds the RosterApi the renderer sees, over whatever transport the shell provides. */
export function createPreloadApi(ipc: PreloadIpc): RosterApi {
  /** Subscribes to a broadcast channel and returns its unsubscribe. */
  function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
    return ipc.on(channel, (payload) => listener(payload as T))
  }

const api: RosterApi = {
  desktop: {
    check: () => ipc.invoke(CHANNELS.desktopCheck),
    requestAccessibility: () => ipc.invoke(CHANNELS.desktopRequestAccessibility),
    test: () => ipc.invoke(CHANNELS.desktopTest),
  },
  window: {
    minimize: () => ipc.send(CHANNELS.windowMinimize),
    maximize: () => ipc.send(CHANNELS.windowMaximize),
    close: () => ipc.send(CHANNELS.windowClose),
  },

  files: {
    readImage: (path) => ipc.invoke(CHANNELS.filesReadImage, path),
  },

  claudeToken: {
    status: () => ipc.invoke(CHANNELS.claudeTokenStatus),
    save: (token: string) => ipc.invoke(CHANNELS.claudeTokenSave, token),
    clear: () => ipc.invoke(CHANNELS.claudeTokenClear),
  },

  runners: {
    list: () => ipc.invoke(CHANNELS.runnersList),
    models: (runnerId) => ipc.invoke(CHANNELS.runnersModels, runnerId),
    checkModels: (runnerId, providerId) =>
      ipc.invoke(CHANNELS.runnersCheckModels, runnerId, providerId),
  },

  agents: {
    list: () => ipc.invoke(CHANNELS.agentsList),
    get: (id) => ipc.invoke(CHANNELS.agentsGet, id),
    create: (input) => ipc.invoke(CHANNELS.agentsCreate, input),
    update: (id, patch: AgentPatch) => ipc.invoke(CHANNELS.agentsUpdate, id, patch),
    onChanged: (listener: (agents: Agent[]) => void) =>
      subscribe(CHANNELS.agentsChanged, listener),
  },

  sessions: {
    listByAgent: (agentId) => ipc.invoke(CHANNELS.sessionsListByAgent, agentId),
    recentByAgent: () => ipc.invoke(CHANNELS.sessionsRecentByAgent),
    listAll: () => ipc.invoke(CHANNELS.sessionsListAll),
    create: (agentId, title, projectId) =>
      ipc.invoke(CHANNELS.sessionsCreate, agentId, title, projectId),
    messages: (sessionId) => ipc.invoke(CHANNELS.sessionsMessages, sessionId),
    usage: (sessionId) => ipc.invoke(CHANNELS.sessionsUsage, sessionId),
    spendSummary: () => ipc.invoke(CHANNELS.sessionsSpendSummary),
    send: (sessionId, prompt, options) =>
      ipc.invoke(CHANNELS.sessionsSend, sessionId, prompt, options),
    cancel: (sessionId) => ipc.invoke(CHANNELS.sessionsCancel, sessionId),
    remove: (sessionId) => ipc.invoke(CHANNELS.sessionsDelete, sessionId),
    archive: (sessionId) => ipc.invoke(CHANNELS.sessionsArchive, sessionId),
    restore: (sessionId) => ipc.invoke(CHANNELS.sessionsRestore, sessionId),
    listArchived: () => ipc.invoke(CHANNELS.sessionsListArchived),
    setProject: (sessionId, projectId) =>
      ipc.invoke(CHANNELS.sessionsSetProject, sessionId, projectId),
    setName: (sessionId, name) => ipc.invoke(CHANNELS.sessionsSetName, sessionId, name),
    respondToApproval: (sessionId, approvalId, approved, answers) =>
      ipc.invoke(
        CHANNELS.sessionsRespondToApproval,
        sessionId,
        approvalId,
        approved,
        answers,
      ),
    pendingApprovals: (sessionId) =>
      ipc.invoke(CHANNELS.sessionsPendingApprovals, sessionId),
    allowForSession: (sessionId, approvalId) =>
      ipc.invoke(CHANNELS.sessionsAllowForSession, sessionId, approvalId),
    onEvent: (listener: (event: SessionEventPayload) => void) =>
      subscribe(CHANNELS.sessionsEvent, listener),
  },

  voice: {
    status: () => ipc.invoke(CHANNELS.voiceStatus),
    downloadModel: () => ipc.invoke(CHANNELS.voiceModelDownload),
    cancelModelDownload: () => ipc.invoke(CHANNELS.voiceModelCancel),
    deleteModel: () => ipc.invoke(CHANNELS.voiceModelDelete),
    onModelProgress: (listener) => subscribe(CHANNELS.voiceModelProgress, listener),
  },

  pty: {
    open: (sessionId, cwd, size: PtySize) =>
      ipc.invoke(CHANNELS.ptyOpen, sessionId, cwd, size),
    write: (sessionId, data) => ipc.send(CHANNELS.ptyWrite, sessionId, data),
    resize: (sessionId, size: PtySize) => ipc.send(CHANNELS.ptyResize, sessionId, size),
    close: (sessionId) => ipc.send(CHANNELS.ptyClose, sessionId),
    onData: (listener) => subscribe(CHANNELS.ptyData, listener),
    onExit: (listener) => subscribe(CHANNELS.ptyExit, listener),
  },

  skills: {
    list: () => ipc.invoke(CHANNELS.skillsList),
    read: (path) => ipc.invoke(CHANNELS.skillsRead, path),
    write: (path, contents) => ipc.invoke(CHANNELS.skillsWrite, path, contents),
    create: (name) => ipc.invoke(CHANNELS.skillsCreate, name),
    link: (directory) => ipc.invoke(CHANNELS.skillsLink, directory),
    createFile: (skillName, relativePath) =>
      ipc.invoke(CHANNELS.skillsCreateFile, skillName, relativePath),
    createFolder: (skillName, relativePath) =>
      ipc.invoke(CHANNELS.skillsCreateFolder, skillName, relativePath),
    reveal: (name) => ipc.invoke(CHANNELS.skillsReveal, name),
    remove: (skillName, relativePath) =>
      ipc.invoke(CHANNELS.skillsRemove, skillName, relativePath),
    removeSkill: (skillName) => ipc.invoke(CHANNELS.skillsRemoveSkill, skillName),
  },

  mcp: {
    list: () => ipc.invoke(CHANNELS.mcpList),
    setEnabled: (server, agentId, enabled) =>
      ipc.invoke(CHANNELS.mcpSetEnabled, server, agentId, enabled),
    install: (name, command) => ipc.invoke(CHANNELS.mcpInstall, name, command),
    save: (name, command, env) => ipc.invoke(CHANNELS.mcpSave, name, command, env),
  },

  notion: {
    authStatus: () => ipc.invoke(CHANNELS.notionAuthStatus),
    beginAuth: () => ipc.invoke(CHANNELS.notionBeginAuth),
    clearAuth: () => ipc.invoke(CHANNELS.notionClearAuth),
    importTask: (input) => ipc.invoke(CHANNELS.notionImportTask, input),
    statusMap: () => ipc.invoke(CHANNELS.notionStatusMap),
    saveStatusMap: (map) => ipc.invoke(CHANNELS.notionSaveStatusMap, map),
  },

  projects: {
    list: () => ipc.invoke(CHANNELS.projectsList),
    create: (input) => ipc.invoke(CHANNELS.projectsCreate, input),
    update: (id, patch) => ipc.invoke(CHANNELS.projectsUpdate, id, patch),
    setArchived: (id, archived) =>
      ipc.invoke(CHANNELS.projectsSetArchived, id, archived),
    remove: (id) => ipc.invoke(CHANNELS.projectsDelete, id),
    readNotes: (id) => ipc.invoke(CHANNELS.projectsReadNotes, id),
    writeNotes: (id, contents) =>
      ipc.invoke(CHANNELS.projectsWriteNotes, id, contents),
    onNotesChanged: (listener) =>
      subscribe<ProjectNotesPayload>(CHANNELS.projectsNotesChanged, listener),
    repos: {
      list: (projectId) => ipc.invoke(CHANNELS.projectsReposList, projectId),
      add: (input) => ipc.invoke(CHANNELS.projectsReposAdd, input),
      update: (id, patch) => ipc.invoke(CHANNELS.projectsReposUpdate, id, patch),
      remove: (id) => ipc.invoke(CHANNELS.projectsReposRemove, id),
      reorder: (projectId, orderedIds) =>
        ipc.invoke(CHANNELS.projectsReposReorder, projectId, orderedIds),
    },
  },

  tasks: {
    list: () => ipc.invoke(CHANNELS.tasksList),
    create: (input) => ipc.invoke(CHANNELS.tasksCreate, input),
    apply: (taskId, change) => ipc.invoke(CHANNELS.tasksApply, taskId, change),
    remove: (taskId) => ipc.invoke(CHANNELS.tasksDelete, taskId),
    comments: (taskId) => ipc.invoke(CHANNELS.tasksComments, taskId),
    comment: (taskId, text) => ipc.invoke(CHANNELS.tasksComment, taskId, text),
    sessions: (taskId) => ipc.invoke(CHANNELS.tasksSessions, taskId),
    onEvent: (listener) => subscribe<TaskEventPayload>(CHANNELS.tasksEvent, listener),
  },

  plans: {
    listBySession: (sessionId: string) => ipc.invoke(CHANNELS.plansListBySession, sessionId),
    read: (planId: string) => ipc.invoke(CHANNELS.plansRead, planId),
    comments: (planId: string) => ipc.invoke(CHANNELS.plansComments, planId),
    submit: (planId: string, text: string, quote?: string) =>
      ipc.invoke(CHANNELS.plansSubmit, planId, text, quote),
    approve: (planId: string) => ipc.invoke(CHANNELS.plansApprove, planId),
    onEvent: (listener) => subscribe<PlanEventPayload>(CHANNELS.plansEvent, listener),
  },

  setup: {
    state: () => ipc.invoke(CHANNELS.setupState),
    dismiss: () => ipc.invoke(CHANNELS.setupDismiss),
    reviewPermissions: () => ipc.invoke(CHANNELS.setupReviewPermissions),
  },

  permissions: {
    status: () => ipc.invoke(CHANNELS.permissionsStatus),
    request: (kind: PermissionKind) => ipc.invoke(CHANNELS.permissionsRequest, kind),
    openSettings: (kind: PermissionKind) => ipc.invoke(CHANNELS.permissionsOpenSettings, kind),
  },

  update: {
    check: () => ipc.invoke(CHANNELS.updateCheck),
    download: () => ipc.invoke(CHANNELS.updateDownload),
    install: () => ipc.invoke(CHANNELS.updateInstall),
    version: () => ipc.invoke(CHANNELS.updateVersion),
    onStatus: (listener: (state: UpdateState) => void) =>
      subscribe(CHANNELS.updateStatus, listener),
  },

  dialog: {
    chooseDirectory: (current) => ipc.invoke(CHANNELS.dialogChooseDirectory, current),
  },
}

  return api
}
