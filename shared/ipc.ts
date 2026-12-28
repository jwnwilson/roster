import type { DesktopReport, DesktopTestResult } from './desktop'
import type { PermissionKind, PermissionReport } from './permissions'
import type {
  Agent,
  Approval,
  Customisation,
  McpServer,
  Message,
  ModelInfo,
  Plan,
  PlanComment,
  PlanDocument,
  Project,
  ProjectRepo,
  RunnerStatus,
  Session,
  SetupState,
  Skill,
  Status,
  Task,
  TaskComment,
  TaskSessionLink,
  TranscriptLine,
  SpendSummary,
  UpdateState,
  Usage,
} from './types'
import type { NotionAuthStatus, NotionStatusMap } from './notion'
import type { VoiceModelProgress, VoiceModelStatus, VoiceStatus } from './voice'
import type { NewCustomisationInput } from './customise'

/**
 * The contract exposed on `window.roster`. The renderer may only reach the
 * main process through these calls — no node, no fs, no child processes.
 */
export interface RosterApi {
  files: {
    /**
     * An image on disk, as a data URL, for a chat message that points at it.
     * Resolves null when the path is not an image Roster will show.
     */
    readImage(path: string): Promise<string | null>
  }
  desktop: {
    check(): Promise<DesktopReport>
    requestAccessibility(): Promise<void>
    test(): Promise<DesktopTestResult>
  }
  window: {
    minimize(): void
    maximize(): void
    close(): void
  }
  runners: {
    list(): Promise<RunnerStatus[]>
    models(runnerId: string): Promise<ModelInfo[]>
    /**
     * Probes a signed-in provider's models with a one-word request each and
     * returns the list again, with the ones the account is refused marked.
     */
    checkModels(runnerId: string, providerId: string): Promise<ModelInfo[]>
  }
  agents: {
    list(): Promise<Agent[]>
    get(id: string): Promise<Agent | null>
    create(input: NewAgentInput): Promise<Agent>
    update(id: string, patch: AgentPatch): Promise<Agent>
    /** Fires when an agent.toml changes on disk, including external edits. */
    onChanged(listener: (agents: Agent[]) => void): () => void
  }
  sessions: {
    listByAgent(agentId: string): Promise<Session[]>
    /** Every session grouped by agent, for the grid's chip rows. */
    listAll(): Promise<Record<string, Session[]>>
    /** Last few lines of each agent's most recent session, for the grid cards. */
    recentByAgent(): Promise<Record<string, TranscriptLine[]>>
    /**
     * Opens a session. `projectId` files it explicitly — omitted, the agent's
     * own default project decides, and null means none either way.
     */
    create(agentId: string, title?: string, projectId?: string | null): Promise<Session>
    messages(sessionId: string): Promise<Message[]>
    usage(sessionId: string): Promise<Usage | null>
    /**
     * Every spend rollup in one trip: totals per agent (for the grid cards
     * and the sidebar) and per project (for the Spend screen).
     */
    spendSummary(): Promise<SpendSummary>
    send(sessionId: string, prompt: string, options?: SendOptions): Promise<void>
    cancel(sessionId: string): Promise<void>
    /**
     * Confirms, then deletes the session outright: its transcript, its usage,
     * its plans and the link any task held to it all go with it. A turn in
     * flight is stopped first, and its terminal is killed.
     *
     * The confirmation happens in the main process, so a caller in the
     * renderer cannot skip it; a dismissal resolves false rather than
     * rejecting.
     */
    remove(sessionId: string): Promise<boolean>
    /**
     * Puts a session away. It leaves its agent's list, the sidebar and the
     * grid, but its transcript, plans, spend and task link all stay. Refused
     * with "Stop it first" while a turn is running.
     */
    archive(sessionId: string): Promise<Session>
    /** Brings an archived session back into its agent's list. */
    restore(sessionId: string): Promise<Session>
    /** Every archived session, most recently archived first. */
    listArchived(): Promise<Session[]>
    /** Files the session under a project, or under none. */
    setProject(sessionId: string, projectId: string | null): Promise<Session>
    /**
     * Names the session, or clears the name with null. A name that is blank
     * once trimmed clears it too — an unnamed session is a state the app
     * renders, not an error it refuses.
     */
    setName(sessionId: string, name: string | null): Promise<Session>
    /**
     * Answers a pending approval. `answers` is only for a question: it is
     * keyed by question text and reaches the tool as its own input, so
     * answering and allowing are one call.
     */
    respondToApproval(
      sessionId: string,
      approvalId: string,
      approved: boolean,
      answers?: Record<string, string>,
    ): Promise<void>
    pendingApprovals(sessionId: string): Promise<Approval[]>
    /**
     * Approves this one and every later request for the same tool in this
     * session, until the session is stopped or Roster restarts.
     */
    allowForSession(sessionId: string, approvalId: string): Promise<void>
    /** Live turn events: messages, status, usage, approvals. */
    onEvent(listener: (event: SessionEventPayload) => void): () => void
  }
  /** Speech-to-text for the chat composer; never starts an agent turn itself. */
  voice: {
    status(): Promise<VoiceStatus>
    downloadModel(): Promise<VoiceModelStatus>
    cancelModelDownload(): Promise<void>
    deleteModel(): Promise<void>
    onModelProgress(listener: (progress: VoiceModelProgress) => void): () => void
  }
  pty: {
    open(sessionId: string, cwd: string, size: PtySize): Promise<PtyInfo>
    write(sessionId: string, data: string): void
    resize(sessionId: string, size: PtySize): void
    close(sessionId: string): void
    onData(listener: (payload: { sessionId: string; data: string }) => void): () => void
    onExit(listener: (payload: { sessionId: string; code: number }) => void): () => void
  }
  skills: {
    list(): Promise<Skill[]>
    read(path: string): Promise<string>
    write(path: string, contents: string): Promise<void>
    create(name: string): Promise<Skill>
    /**
     * Adds a folder the user already has as a skill. Linked, not copied, so
     * it stays the same file on disk.
     */
    link(directory: string): Promise<Skill>
    /** Creates a file inside a skill; resolves to its absolute path. */
    createFile(skillName: string, relativePath: string): Promise<string>
    createFolder(skillName: string, relativePath: string): Promise<string>
    /** Opens the skill folder in the OS file manager. */
    reveal(name: string): Promise<void>
    /**
     * Confirms, then moves the target to the Trash. Resolves false when the
     * user cancels. Confirmation happens in the main process, so it cannot
     * be skipped by a caller in the renderer.
     */
    remove(skillName: string, relativePath: string): Promise<boolean>
    removeSkill(skillName: string): Promise<boolean>
  }
  mcp: {
    list(): Promise<McpServer[]>
    /** Adds or removes the server from that agent's `mcp_servers`. */
    setEnabled(server: string, agentId: string, enabled: boolean): Promise<Agent>
    install(name: string, command: string): Promise<McpServer[]>
    /** Replaces a configured server's launch command and environment. */
    save(name: string, command: string, env: Record<string, string>): Promise<McpServer[]>
  }
  notion: {
    authStatus(): Promise<NotionAuthStatus>
    /** Opens Notion in the default browser and returns once approval is pending. */
    beginAuth(): Promise<void>
    /** Forgets the local credential. Imported tasks keep their page link. */
    clearAuth(): Promise<void>
    /**
     * Puts one Notion page on the board. A page already imported comes back
     * as it is, so pasting the same link twice is not a second task.
     */
    importTask(input: ImportTaskInput): Promise<ImportedTask>
    /** What each Roster status is called in Notion. */
    statusMap(): Promise<NotionStatusMap>
    saveStatusMap(map: NotionStatusMap): Promise<NotionStatusMap>
  }
  /**
   * Customised copies of Roster (plan 1f098a). Creating one clones main in
   * the background; progress arrives through onChanged, not the promise.
   */
  customisations: {
    list(): Promise<Customisation[]>
    /** Refused, with the reason, unless acknowledged and named. */
    create(input: NewCustomisationInput): Promise<Customisation>
    /** Runs provisioning again for a failed copy. */
    retry(id: string): Promise<Customisation>
    /** Fires with the whole list whenever a copy changes, each step included. */
    onChanged(listener: (copies: Customisation[]) => void): () => void
  }
  projects: {
    /** Every project, archived ones included — the renderer splits them. */
    list(): Promise<Project[]>
    create(input: NewProjectInput): Promise<Project>
    update(id: string, patch: ProjectPatch): Promise<Project>
    /**
     * Puts a project away, or brings it back. Nothing it grouped is lost,
     * which is why this rather than remove is the everyday verb.
     */
    setArchived(id: string, archived: boolean): Promise<Project>
    /** Resolves false when the confirmation dialog was dismissed. */
    remove(id: string): Promise<boolean>
    /**
     * The project's NOTES.md — what it knows that is not a task. Resolves an
     * empty string when nobody has written any yet.
     */
    readNotes(id: string): Promise<string>
    /** Replaces the whole file, as the editor does. Agents only ever append. */
    writeNotes(id: string, contents: string): Promise<void>
    /**
     * Fires when a project's notes change: an agent appending mid-turn, or an
     * edit made in another editor. Without it an open notes editor would show
     * a file that has since moved on.
     */
    onNotesChanged(listener: (payload: ProjectNotesPayload) => void): () => void
    /**
     * The repositories a project's work happens in, primary first.
     *
     * Read-only from an agent's point of view: there are no MCP tools here,
     * and there should not be — letting an agent point its own project at a
     * new directory would be the sharpest privilege escalation in the app.
     */
    repos: {
      list(projectId: string): Promise<ProjectRepo[]>
      /** Resolves the existing row when the project already names that path. */
      add(input: NewProjectRepoInput): Promise<ProjectRepo[]>
      update(id: string, patch: ProjectRepoPatch): Promise<ProjectRepo[]>
      remove(id: string): Promise<ProjectRepo[]>
      /** Ids primary-first. Any left out keep their order at the end. */
      reorder(projectId: string, orderedIds: string[]): Promise<ProjectRepo[]>
    }
  }
  tasks: {
    list(): Promise<Task[]>
    create(input: NewTaskInput): Promise<Task>
    /**
     * The only way a task changes. The actor is decided in the main process,
     * so a renderer cannot log a change as though an agent made it.
     */
    apply(taskId: string, change: TaskChange): Promise<Task>
    /** Resolves false when the confirmation dialog was dismissed. */
    remove(taskId: string): Promise<boolean>
    comments(taskId: string): Promise<TaskComment[]>
    comment(taskId: string, text: string): Promise<TaskComment>
    /**
     * Sessions attached to this task — one per agent that has been mentioned
     * on it, oldest first.
     */
    sessions(taskId: string): Promise<TaskSessionLink[]>
    /** Live board changes — including ones an agent made mid-turn. */
    onEvent(listener: (event: TaskEventPayload) => void): () => void
  }
  plans: {
    /** Every plan this session has proposed, oldest first. */
    listBySession(sessionId: string): Promise<Plan[]>
    /** The plan and the Markdown of its current version. */
    read(planId: string): Promise<PlanDocument>
    comments(planId: string): Promise<PlanComment[]>
    /**
     * Add a note and send it back to the agent, which revises the plan.
     *
     * The actor is decided in the main process, so a renderer cannot file a
     * note as though an agent had written it.
     *
     * `quote` is the passage of the plan the note is about, when you selected
     * one before writing it.
     */
    submit(planId: string, text: string, quote?: string): Promise<Plan>
    /** Accept it: the agent builds it in a worktree and opens a pull request. */
    approve(planId: string): Promise<Plan>
    /** Live plan changes — a revision arriving, or a note from either side. */
    onEvent(listener: (event: PlanEventPayload) => void): () => void
  }
  setup: {
    /** Whether the first-run card is still worth showing, and what it offers. */
    state(): Promise<SetupState>
    /** Puts the card away for good. Resolves the state it leaves behind. */
    dismiss(): Promise<SetupState>
    /** Records that the permissions card was dealt with in a session. */
    reviewPermissions(): Promise<SetupState>
  }
  permissions: {
    /** What macOS says about each permission Roster and its sessions use. */
    status(): Promise<PermissionReport>
    /** Asks for one permission where macOS allows asking, then reports again. */
    request(kind: PermissionKind): Promise<PermissionReport>
    /** Opens the System Settings pane for one permission. */
    openSettings(kind: PermissionKind): Promise<void>
  }
  update: {
    /** Look for a newer release; the result arrives on onStatus. */
    check(): Promise<void>
    /** Fetch the build found by the last check. */
    download(): Promise<void>
    /** Open the downloaded installer. */
    install(): Promise<void>
    /** The running app's version, for the sidebar footer. */
    version(): Promise<string>
    onStatus(listener: (state: UpdateState) => void): () => void
  }

  dialog: {
    /** Native directory picker; resolves null when cancelled. */
    chooseDirectory(current?: string): Promise<string | null>
  }
}

/** Per-turn choices, decided at send time rather than in agent.toml. */
export interface SendOptions {
  /**
   * Research and propose only. The runner refuses edits for the whole turn
   * and the agent ends by proposing a plan, which arrives as an approval.
   */
  planMode?: boolean
}

/** What the Notion modal sends when someone pastes a task link. */
export interface ImportTaskInput {
  url: string
  projectId: string | null
}

/** The task a pasted link became, and whether this call is what made it. */
export interface ImportedTask {
  task: Task
  created: boolean
}

export interface NewProjectInput {
  name: string
  color: string
  description?: string
  defaultAgentId?: string | null
}

export type ProjectPatch = Partial<Pick<Project, 'name' | 'color' | 'description' | 'defaultAgentId'>>

export interface NewProjectRepoInput {
  projectId: string
  /** Normalised by the store before it is stored; see `canonicalPath`. */
  path: string
  /** Defaults to the directory's own name when omitted or blank. */
  name?: string
  description?: string
}

/**
 * The path is deliberately absent: re-pointing a repository is indistinguishable
 * from removing it and adding another, and doing it in place would silently
 * move every session that had resolved a workspace from the old path.
 */
export type ProjectRepoPatch = Partial<Pick<ProjectRepo, 'name' | 'description'>>

export interface NewTaskInput {
  title: string
  description?: string
  status?: Task['status']
  priority?: Task['priority']
  assigneeId?: string | null
  projectId?: string | null
  labels?: string[]
}

/** One field of one task, changing. Mirrors the store's own TaskChange. */
export type TaskChange =
  | { field: 'status'; value: Task['status'] }
  | { field: 'priority'; value: Task['priority'] }
  | { field: 'assignee'; value: string | null }
  | { field: 'project'; value: string | null }
  | { field: 'title'; value: string }
  | { field: 'description'; value: string }
  | { field: 'addLabel'; value: string }
  | { field: 'removeLabel'; value: string }

/**
 * What the main process broadcasts when a plan changes.
 *
 * Mirrors TaskEventPayload: the store's own event union, republished to every
 * window so an open plan updates while the agent is still rewriting it.
 */
export type PlanEventPayload =
  | { type: 'plan-updated'; plan: Plan }
  | { type: 'comment'; planId: string; comment: PlanComment }

/** One project's notes, as they now stand on disk. */
export interface ProjectNotesPayload {
  projectId: string
  notes: string
}

export type TaskEventPayload =
  | { type: 'task-created'; task: Task }
  | { type: 'task-updated'; task: Task }
  | { type: 'task-deleted'; taskId: string }
  | { type: 'comment'; taskId: string; comment: TaskComment }
  | { type: 'task-session'; taskId: string; link: TaskSessionLink }
  | { type: 'projects'; projects: Project[] }
  // Repositories reach the config rail and the workspace, not just the modal
  // that edits them, so a change in one window has to reach the others.
  | { type: 'project-repos'; projectId: string; repos: ProjectRepo[] }

export interface AgentPatch {
  /**
   * A new display name. The id never changes with it — everything that points
   * at an agent points at the id, so a rename leaves attribution alone.
   */
  name?: string
  runner?: string
  model?: string
  systemPrompt?: string
  skills?: string[]
  mcpServers?: string[]
  cwd?: string
  hidden?: boolean
  /** Run tools without the approval banner. */
  autoApprove?: boolean
  /** Run shell commands without the approval banner. */
  allowShell?: boolean
  /** Run MCP tools without the approval banner. */
  allowMcp?: boolean
  /** Null clears the default; omitted leaves it as it is. */
  defaultProjectId?: string | null
}

export interface NewAgentInput {
  name: string
  runner: string
  model: string
  systemPrompt: string
  skills: string[]
  /**
   * The project this agent works on. Omitted gives it a scratch folder of its
   * own at ~/roster/workspace/<id>, rather than one shared with every agent.
   */
  cwd?: string
  mcpServers?: string[]
  /** Run tools without the approval banner. Omitted means off. */
  autoApprove?: boolean
  /** Run shell commands without the approval banner. Omitted means off. */
  allowShell?: boolean
  /** Run MCP tools without the approval banner. Omitted means off. */
  allowMcp?: boolean
  /** The project this agent's sessions are filed under. Null for none. */
  defaultProjectId?: string | null
}

export interface PtySize {
  cols: number
  rows: number
}

export interface PtyInfo {
  shell: string
  cwd: string
  /** Output so far, replayed when a pane is reopened. */
  history: string
}

/**
 * Mirrors SessionManager's event union across the IPC boundary, plus the one
 * event the manager cannot raise: a session being deleted is not part of a
 * turn, so it is broadcast by the handler that removed it.
 */
export type SessionEventPayload =
  | { type: 'message'; sessionId: string; message: Message }
  | { type: 'message-updated'; sessionId: string; message: Message }
  | { type: 'status'; sessionId: string; status: Status }
  | { type: 'usage'; sessionId: string; usage: Usage }
  | { type: 'approval'; sessionId: string; approval: Approval }
  | { type: 'approval-resolved'; sessionId: string; approvalId: string }
  | { type: 'streaming'; sessionId: string; active: boolean }
  | { type: 'queued'; sessionId: string; count: number }
  | { type: 'activity'; sessionId: string; text: string }
  | { type: 'suggestion'; sessionId: string; text: string | null }
  | { type: 'session-deleted'; sessionId: string; agentId: string }
  | { type: 'session-archived'; sessionId: string; agentId: string }
  | { type: 'session-restored'; session: Session }
  | { type: 'session-renamed'; session: Session }

/** Channel names, kept in one place so main and preload cannot drift. */
export const CHANNELS = {
  desktopCheck: 'desktop:check',
  desktopRequestAccessibility: 'desktop:request-accessibility',
  desktopTest: 'desktop:test',
  windowMinimize: 'window:minimize',
  windowMaximize: 'window:maximize',
  windowClose: 'window:close',

  filesReadImage: 'files:readImage',

  runnersList: 'runners:list',
  runnersModels: 'runners:models',
  runnersCheckModels: 'runners:checkModels',

  agentsList: 'agents:list',
  agentsGet: 'agents:get',
  agentsCreate: 'agents:create',
  agentsUpdate: 'agents:update',
  agentsChanged: 'agents:changed',

  sessionsListByAgent: 'sessions:listByAgent',
  sessionsRecentByAgent: 'sessions:recentByAgent',
  sessionsListAll: 'sessions:listAll',
  sessionsCreate: 'sessions:create',
  sessionsMessages: 'sessions:messages',
  sessionsUsage: 'sessions:usage',
  sessionsSpendSummary: 'sessions:spendSummary',
  sessionsSend: 'sessions:send',
  sessionsCancel: 'sessions:cancel',
  sessionsDelete: 'sessions:delete',
  sessionsArchive: 'sessions:archive',
  sessionsRestore: 'sessions:restore',
  sessionsListArchived: 'sessions:listArchived',
  sessionsRespondToApproval: 'sessions:respondToApproval',
  sessionsPendingApprovals: 'sessions:pendingApprovals',
  sessionsAllowForSession: 'sessions:allowForSession',
  sessionsEvent: 'sessions:event',

  voiceStatus: 'voice:status',
  voiceModelDownload: 'voice:modelDownload',
  voiceModelCancel: 'voice:modelCancel',
  voiceModelDelete: 'voice:modelDelete',
  voiceModelProgress: 'voice:modelProgress',

  ptyOpen: 'pty:open',
  ptyWrite: 'pty:write',
  ptyResize: 'pty:resize',
  ptyClose: 'pty:close',
  ptyData: 'pty:data',
  ptyExit: 'pty:exit',

  skillsList: 'skills:list',
  skillsRead: 'skills:read',
  skillsWrite: 'skills:write',
  skillsCreate: 'skills:create',
  skillsLink: 'skills:link',
  skillsCreateFile: 'skills:createFile',
  skillsCreateFolder: 'skills:createFolder',
  skillsRemove: 'skills:remove',
  skillsRemoveSkill: 'skills:removeSkill',
  skillsReveal: 'skills:reveal',

  mcpList: 'mcp:list',
  mcpSetEnabled: 'mcp:setEnabled',
  mcpInstall: 'mcp:install',
  mcpSave: 'mcp:save',

  sessionsSetProject: 'sessions:setProject',
  sessionsSetName: 'sessions:setName',

  notionImportTask: 'notion:importTask',
  notionStatusMap: 'notion:statusMap',
  notionSaveStatusMap: 'notion:saveStatusMap',
  notionAuthStatus: 'notion:authStatus',
  notionBeginAuth: 'notion:beginAuth',
  notionClearAuth: 'notion:clearAuth',

  projectsList: 'projects:list',
  projectsCreate: 'projects:create',
  projectsUpdate: 'projects:update',
  projectsSetArchived: 'projects:setArchived',
  projectsDelete: 'projects:delete',
  projectsReadNotes: 'projects:readNotes',
  projectsWriteNotes: 'projects:writeNotes',
  projectsNotesChanged: 'projects:notesChanged', // broadcast, not invoke

  customisationsList: 'customisations:list',
  customisationsCreate: 'customisations:create',
  customisationsRetry: 'customisations:retry',
  customisationsChanged: 'customisations:changed', // broadcast, not invoke
  projectsReposList: 'projects:repos:list',
  projectsReposAdd: 'projects:repos:add',
  projectsReposUpdate: 'projects:repos:update',
  projectsReposRemove: 'projects:repos:remove',
  projectsReposReorder: 'projects:repos:reorder',

  plansListBySession: 'plans:listBySession',
  plansRead: 'plans:read',
  plansComments: 'plans:comments',
  plansSubmit: 'plans:submit',
  plansApprove: 'plans:approve',
  plansEvent: 'plans:event', // broadcast, not invoke

  tasksList: 'tasks:list',
  tasksCreate: 'tasks:create',
  tasksApply: 'tasks:apply',
  tasksDelete: 'tasks:delete',
  tasksComments: 'tasks:comments',
  tasksComment: 'tasks:comment',
  tasksSessions: 'tasks:sessions',
  tasksEvent: 'tasks:event', // broadcast, not invoke

  setupState: 'setup:state',
  setupDismiss: 'setup:dismiss',
  setupReviewPermissions: 'setup:review-permissions',
  permissionsStatus: 'permissions:status',
  permissionsRequest: 'permissions:request',
  permissionsOpenSettings: 'permissions:open-settings',

  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  updateVersion: 'update:version',
  updateStatus: 'update:status', // broadcast, not invoke

  dialogChooseDirectory: 'dialog:chooseDirectory',
} as const
