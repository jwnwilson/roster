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
import { requestConfirmation, requestFolder } from './ask'

/** The header that carries a confirmation token back to the server. */
export const CONFIRMATION_HEADER = 'x-roster-confirmation'

/** What the server asks the person before a destructive call goes ahead. */
export interface ConfirmationPrompt {
  message: string
  detail: string
  confirmLabel: string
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
  fetch?: typeof fetch
  /** Opens the events socket for a URL. */
  createSocket?: (url: string) => SocketLike
  /** Asks the person a destructive question. Resolves true only for the affirmative answer. */
  confirm?: (prompt: ConfirmationPrompt) => Promise<boolean>
  /** Asks for a folder path, standing in for the desktop's folder picker. */
  askFolder?: (current?: string) => Promise<string | null>
  /** Points a tab opened on the click at the URL, or opens one when there is none. */
  openWindow?: (url: string, pending: Window | null) => void
  /** Milliseconds before a dropped events socket is reopened. */
  reconnectMs?: number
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
  if (typeof data !== 'string') return null
  try {
    const parsed = JSON.parse(data) as { channel?: unknown; payload?: unknown }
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
  const confirm = options.confirm ?? requestConfirmation
  const askFolder = options.askFolder ?? requestFolder
  const openWindow = options.openWindow ?? defaultOpenWindow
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
        // Opened synchronously, inside the click, so a popup blocker allows it.
        // The server answers with the URL, which the tab then navigates to.
        const pending = openPendingWindow()
        let url: string
        try {
          url = await rpc<string>(CHANNELS.notionBeginAuth)
        } catch (cause) {
          pending?.close()
          throw cause
        }
        openWindow(url, pending)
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

/** Opened on the click so the browser allows it; the URL fills it in later. */
function openPendingWindow(): Window | null {
  return typeof window === 'undefined' ? null : window.open('about:blank', '_blank')
}

function defaultOpenWindow(url: string, pending: Window | null): void {
  if (pending) pending.location.href = url
  else if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener')
}

function defaultSocket(url: string): SocketLike {
  return new WebSocket(url) as unknown as SocketLike
}
