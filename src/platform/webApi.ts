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
  type RosterApi,
  type SendOptions,
  type ImportTaskInput,
  type TaskChange,
} from '@shared/ipc'
import type { NotionStatusMap } from '@shared/notion'
import type { PermissionKind, PermissionReport } from '@shared/permissions'
import type { VoiceStatus } from '@shared/voice'

/** The header that carries a confirmation token back to the server. */
export const CONFIRMATION_HEADER = 'x-roster-confirmation'
/** The header that echoes the session's CSRF value. Must match the server's `CSRF_HEADER`. */
export const CSRF_HEADER = 'x-roster-csrf'

/** What the server asks the person before a destructive call goes ahead. */
export interface ConfirmationPrompt {
  message: string
  detail: string
  confirmLabel: string
}

/**
 * The browser tabs the client opens. A handle is whatever the shell uses to
 * address a tab, so the client never touches the window itself.
 */
export interface BrowserTabs {
  /** Opens a blank tab. Called inside the click that asked for it. */
  open(): unknown
  /** Points a tab at a URL, or opens a new one when the tab is gone. */
  navigate(url: string, tab: unknown): void
  /** Closes a tab that will not be used. */
  discard(tab: unknown): void
}

/** The part of a WebSocket the client uses; a test can stand in for it. */
export interface SocketLike {
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: unknown) => void) | null
  send(data: string): void
  close(): void
}

export interface WebApiOptions {
  /** Where the server is, e.g. http://localhost:7878. */
  origin: string
  /** Asks the person a destructive question. Resolves true only for the affirmative answer. */
  confirm: (prompt: ConfirmationPrompt) => Promise<boolean>
  /** Asks for a folder path, standing in for the desktop's folder picker. */
  askFolder: (current?: string) => Promise<string | null>
  /** Opens and points the browser tabs the client needs; the browser shell supplies them. */
  tabs: BrowserTabs
  fetch?: typeof fetch
  /** Opens the events socket for a URL. Defaults to the platform's WebSocket. */
  createSocket?: (url: string) => SocketLike
  /** Milliseconds before a dropped events socket is reopened. */
  reconnectMs?: number
  /** The session's CSRF value, sent on every request when sign-in is on. */
  csrf?: string
}

/** Frames queued while the socket is down; more than this and the oldest go. */
const MAX_QUEUED_FRAMES = 1_000

/** One events socket per tab, shared by every subscription. */
class EventChannel {
  private socket: SocketLike | null = null
  private ready = false
  private readonly queued: string[] = []
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>()

  constructor(
    private readonly url: string,
    private readonly create: (url: string) => SocketLike,
    private readonly reconnectMs: number,
  ) {
    this.open()
  }

  subscribe(channel: string, listener: (payload: unknown) => void): () => void {
    const set = this.listeners.get(channel) ?? new Set()
    set.add(listener)
    this.listeners.set(channel, set)
    return () => {
      set.delete(listener)
    }
  }

  /** Sent in the order given; held until the socket is open. */
  send(channel: string, args: unknown[]): void {
    const frame = JSON.stringify({ channel, args })
    if (this.ready && this.socket) {
      this.socket.send(frame)
      return
    }
    this.queued.push(frame)
    if (this.queued.length > MAX_QUEUED_FRAMES) this.queued.shift()
  }

  private open(): void {
    const socket = this.create(this.url)
    this.socket = socket
    socket.onopen = () => {
      this.ready = true
      for (const frame of this.queued.splice(0)) socket.send(frame)
    }
    socket.onmessage = (event) => {
      const frame = parseFrame(event.data)
      if (!frame) return
      for (const listener of this.listeners.get(frame.channel) ?? []) listener(frame.payload)
    }
    socket.onclose = () => {
      this.ready = false
      this.socket = null
      setTimeout(() => this.open(), this.reconnectMs)
    }
  }
}

function parseFrame(data: unknown): { channel: string; payload: unknown } | null {
  try {
    // A text frame arrives as a string; a Node socket may hand over a Buffer of the same text.
    const parsed = JSON.parse(String(data)) as { channel?: unknown; payload?: unknown }
    return typeof parsed.channel === 'string' ? { channel: parsed.channel, payload: parsed.payload } : null
  } catch {
    return null
  }
}

/**
 * The browser's RosterApi: the same surface the preload exposes, carried over
 * HTTP for requests and one WebSocket for events and terminal input.
 *
 * Methods that only a desktop can do are present so the renderer type-checks,
 * and they answer with what a browser can say about them.
 */
export function createWebApi(options: WebApiOptions): RosterApi {
  const fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const origin = options.origin.replace(/\/+$/, '')
  const confirm = options.confirm
  const askFolder = options.askFolder
  const tabs = options.tabs
  const events = new EventChannel(
    `${origin.replace(/^http/, 'ws')}/events`,
    options.createSocket ?? defaultSocket,
    options.reconnectMs ?? 1_000,
  )

  /** A request to one channel. A confirmation answer is asked, then resent with its token. */
  async function rpc<T>(channel: string, ...args: unknown[]): Promise<T> {
    return call<T>(channel, args, undefined, false)
  }

  async function call<T>(channel: string, args: unknown[], token: string | undefined, retried: boolean): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (token !== undefined) headers[CONFIRMATION_HEADER] = token
    if (options.csrf !== undefined) headers[CSRF_HEADER] = options.csrf
    const response = await fetchFn(`${origin}/rpc/${encodeURIComponent(channel)}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ args }),
    })
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>

    if (response.status === 409 && body['error'] === 'confirmation-required') {
      // Every destructive call answers a boolean. Cancel changes nothing, so
      // it resolves false exactly as the desktop does.
      const approved = await confirm({
        message: String(body['message']),
        detail: String(body['detail']),
        confirmLabel: String(body['confirmLabel']),
      })
      if (!approved) return false as T
      if (retried) throw new Error('The confirmation was not accepted. Try again.')
      return call<T>(channel, args, String(body['token']), true)
    }
    if (!response.ok) throw new Error(typeof body['error'] === 'string' ? body['error'] : `Request failed (${response.status})`)
    return body['result'] as T
  }

  const unavailable = (what: string) => (): Promise<never> =>
    Promise.reject(new Error(`${what} is only available in the desktop app.`))

  const api: RosterApi = {
    files: {
      readImage: (path) => rpc(CHANNELS.filesReadImage, path),
    },
    desktop: {
      check: unavailable('Desktop checks'),
      requestAccessibility: unavailable('Desktop checks'),
      test: unavailable('Desktop checks'),
    },
    window: {
      // A browser tab has no window to minimise, maximise or close.
      minimize: () => undefined,
      maximize: () => undefined,
      close: () => undefined,
    },
    runners: {
      list: () => rpc(CHANNELS.runnersList),
      models: (runnerId) => rpc(CHANNELS.runnersModels, runnerId),
      checkModels: (runnerId, providerId) => rpc(CHANNELS.runnersCheckModels, runnerId, providerId),
    },
    agents: {
      list: () => rpc(CHANNELS.agentsList),
      get: (id) => rpc(CHANNELS.agentsGet, id),
      create: (input: NewAgentInput) => rpc(CHANNELS.agentsCreate, input),
      update: (id, patch: AgentPatch) => rpc(CHANNELS.agentsUpdate, id, patch),
      onChanged: (listener) => events.subscribe(CHANNELS.agentsChanged, listener as (payload: unknown) => void),
    },
    sessions: {
      listByAgent: (agentId) => rpc(CHANNELS.sessionsListByAgent, agentId),
      recentByAgent: () => rpc(CHANNELS.sessionsRecentByAgent),
      listAll: () => rpc(CHANNELS.sessionsListAll),
      create: (agentId, title, projectId) => rpc(CHANNELS.sessionsCreate, agentId, title, projectId),
      messages: (sessionId) => rpc(CHANNELS.sessionsMessages, sessionId),
      usage: (sessionId) => rpc(CHANNELS.sessionsUsage, sessionId),
      spendSummary: () => rpc(CHANNELS.sessionsSpendSummary),
      send: (sessionId, prompt, sendOptions?: SendOptions) => rpc(CHANNELS.sessionsSend, sessionId, prompt, sendOptions),
      cancel: (sessionId) => rpc(CHANNELS.sessionsCancel, sessionId),
      remove: (sessionId) => rpc(CHANNELS.sessionsDelete, sessionId),
      archive: (sessionId) => rpc(CHANNELS.sessionsArchive, sessionId),
      restore: (sessionId) => rpc(CHANNELS.sessionsRestore, sessionId),
      listArchived: () => rpc(CHANNELS.sessionsListArchived),
      setProject: (sessionId, projectId) => rpc(CHANNELS.sessionsSetProject, sessionId, projectId),
      setName: (sessionId, name) => rpc(CHANNELS.sessionsSetName, sessionId, name),
      respondToApproval: (sessionId, approvalId, approved, answers) =>
        rpc(CHANNELS.sessionsRespondToApproval, sessionId, approvalId, approved, answers),
      pendingApprovals: (sessionId) => rpc(CHANNELS.sessionsPendingApprovals, sessionId),
      allowForSession: (sessionId, approvalId) => rpc(CHANNELS.sessionsAllowForSession, sessionId, approvalId),
      onEvent: (listener) => events.subscribe(CHANNELS.sessionsEvent, listener as (payload: unknown) => void),
    },
    voice: {
      // Speech input runs on the desktop, where the model files can be loaded.
      status: (): Promise<VoiceStatus> =>
        Promise.resolve({ engine: 'off', available: false, reason: 'Voice input runs in the desktop app.' }),
      downloadModel: unavailable('Voice input'),
      cancelModelDownload: () => Promise.resolve(),
      deleteModel: unavailable('Voice input'),
      onModelProgress: () => () => undefined,
    },
    pty: {
      open: (sessionId, cwd, size: PtySize) => rpc(CHANNELS.ptyOpen, sessionId, cwd, size),
      // Typing and resizing are ordered frames on the socket, not requests.
      write: (sessionId, data) => events.send(CHANNELS.ptyWrite, [sessionId, data]),
      resize: (sessionId, size: PtySize) => events.send(CHANNELS.ptyResize, [sessionId, size]),
      close: (sessionId) => events.send(CHANNELS.ptyClose, [sessionId]),
      onData: (listener) => events.subscribe(CHANNELS.ptyData, listener as (payload: unknown) => void),
      onExit: (listener) => events.subscribe(CHANNELS.ptyExit, listener as (payload: unknown) => void),
    },
    skills: {
      list: () => rpc(CHANNELS.skillsList),
      read: (path) => rpc(CHANNELS.skillsRead, path),
      write: (path, contents) => rpc(CHANNELS.skillsWrite, path, contents),
      create: (name) => rpc(CHANNELS.skillsCreate, name),
      link: (directory) => rpc(CHANNELS.skillsLink, directory),
      createFile: (skillName, relativePath) => rpc(CHANNELS.skillsCreateFile, skillName, relativePath),
      createFolder: (skillName, relativePath) => rpc(CHANNELS.skillsCreateFolder, skillName, relativePath),
      reveal: (name) => rpc(CHANNELS.skillsReveal, name),
      remove: (skillName, relativePath) => rpc(CHANNELS.skillsRemove, skillName, relativePath),
      removeSkill: (skillName) => rpc(CHANNELS.skillsRemoveSkill, skillName),
    },
    mcp: {
      list: () => rpc(CHANNELS.mcpList),
      setEnabled: (server, agentId, enabled) => rpc(CHANNELS.mcpSetEnabled, server, agentId, enabled),
      install: (name, command) => rpc(CHANNELS.mcpInstall, name, command),
      save: (name, command, env) => rpc(CHANNELS.mcpSave, name, command, env),
    },
    notion: {
      authStatus: () => rpc(CHANNELS.notionAuthStatus),
      beginAuth: async () => {
        // The tab is opened synchronously, inside the click, so a popup blocker
        // allows it. The server answers with the URL, which the tab navigates to.
        const tab = tabs.open()
        let url: string
        try {
          url = await rpc<string>(CHANNELS.notionBeginAuth)
        } catch (cause) {
          tabs.discard(tab)
          throw cause
        }
        tabs.navigate(url, tab)
      },
      clearAuth: () => rpc(CHANNELS.notionClearAuth),
      importTask: (input: ImportTaskInput) => rpc(CHANNELS.notionImportTask, input),
      statusMap: () => rpc(CHANNELS.notionStatusMap),
      saveStatusMap: (map: NotionStatusMap) => rpc(CHANNELS.notionSaveStatusMap, map),
    },
    projects: {
      list: () => rpc(CHANNELS.projectsList),
      create: (input: NewProjectInput) => rpc(CHANNELS.projectsCreate, input),
      update: (id, patch: ProjectPatch) => rpc(CHANNELS.projectsUpdate, id, patch),
      setArchived: (id, archived) => rpc(CHANNELS.projectsSetArchived, id, archived),
      remove: (id) => rpc(CHANNELS.projectsDelete, id),
      readNotes: (id) => rpc(CHANNELS.projectsReadNotes, id),
      writeNotes: (id, contents) => rpc(CHANNELS.projectsWriteNotes, id, contents),
      onNotesChanged: (listener) => events.subscribe(CHANNELS.projectsNotesChanged, listener as (payload: unknown) => void),
      repos: {
        list: (projectId) => rpc(CHANNELS.projectsReposList, projectId),
        add: (input: NewProjectRepoInput) => rpc(CHANNELS.projectsReposAdd, input),
        update: (id, patch: ProjectRepoPatch) => rpc(CHANNELS.projectsReposUpdate, id, patch),
        remove: (id) => rpc(CHANNELS.projectsReposRemove, id),
        reorder: (projectId, orderedIds) => rpc(CHANNELS.projectsReposReorder, projectId, orderedIds),
      },
    },
    tasks: {
      list: () => rpc(CHANNELS.tasksList),
      create: (input: NewTaskInput) => rpc(CHANNELS.tasksCreate, input),
      apply: (taskId, change: TaskChange) => rpc(CHANNELS.tasksApply, taskId, change),
      remove: (taskId) => rpc(CHANNELS.tasksDelete, taskId),
      comments: (taskId) => rpc(CHANNELS.tasksComments, taskId),
      comment: (taskId, text) => rpc(CHANNELS.tasksComment, taskId, text),
      sessions: (taskId) => rpc(CHANNELS.tasksSessions, taskId),
      onEvent: (listener) => events.subscribe(CHANNELS.tasksEvent, listener as (payload: unknown) => void),
    },
    plans: {
      listBySession: (sessionId) => rpc(CHANNELS.plansListBySession, sessionId),
      read: (planId) => rpc(CHANNELS.plansRead, planId),
      comments: (planId) => rpc(CHANNELS.plansComments, planId),
      submit: (planId, text, quote) => rpc(CHANNELS.plansSubmit, planId, text, quote),
      approve: (planId) => rpc(CHANNELS.plansApprove, planId),
      onEvent: (listener) => events.subscribe(CHANNELS.plansEvent, listener as (payload: unknown) => void),
    },
    claudeToken: {
      status: () => rpc(CHANNELS.claudeTokenStatus),
      save: (token) => rpc(CHANNELS.claudeTokenSave, token),
      clear: () => rpc(CHANNELS.claudeTokenClear),
    },
    setup: {
      state: () => rpc(CHANNELS.setupState),
      dismiss: () => rpc(CHANNELS.setupDismiss),
      reviewPermissions: () => rpc(CHANNELS.setupReviewPermissions),
    },
    permissions: {
      // macOS privacy permissions do not exist in a browser.
      status: (): Promise<PermissionReport> =>
        Promise.resolve({ screen: 'not-applicable', accessibility: 'not-applicable', microphone: 'not-applicable' }),
      request: (kind: PermissionKind) => api.permissions.status().then((report) => ({ ...report, [kind]: 'not-applicable' })),
      openSettings: unavailable('Permissions'),
    },
    update: {
      // The browser always runs the build the server serves; there is nothing to install.
      check: () => Promise.resolve(),
      download: () => Promise.resolve(),
      install: () => Promise.resolve(),
      version: async () => {
        const response = await fetchFn(`${origin}/api/version`)
        const body = (await response.json()) as { version?: string }
        return body.version ?? ''
      },
      onStatus: () => () => undefined,
    },
    dialog: {
      // A browser has no native picker, so the person types the path in an in-app question.
      chooseDirectory: (current) => askFolder(current),
    },
  }

  return api
}

function defaultSocket(url: string): SocketLike {
  return new globalThis.WebSocket(url) as unknown as SocketLike
}
