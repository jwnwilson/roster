/**
 * The methods the renderer can call, as one table the core owns.
 *
 * Each entry is keyed by its IPC channel (shared/ipc CHANNELS) and receives a
 * per-call context and the arguments the caller sent. A shell registers the
 * table with its own transport: the desktop shell with ipcMain, the browser
 * server with HTTP. What a method does is decided here, once.
 *
 * Nothing in this file may import Electron. Anything a method needs from the
 * outside arrives through `RosterServices` (what the shell has built) or
 * `CallContext` (what the shell supplies for this one call).
 */
import { CHANNELS, type AgentPatch, type NewAgentInput, type NewProjectInput, type NewProjectRepoInput, type NewTaskInput, type ProjectPatch, type ProjectRepoPatch, type PtySize, type SendOptions, type ImportTaskInput, type TaskChange } from '../../../shared/ipc'
import type { PlanDocument, ProjectRepo, Session, SpendSummary } from '../../../shared/types'
import type { NotionStatusMap } from '../../../shared/notion'
import { sessionLabel } from '../../../shared/sessions'
import type { AgentStore } from './store/agents'
import type { McpStore } from './store/mcp'
import { withServer } from './store/mcp'
import type { ProjectNotesStore } from './store/projectNotes'
import type { ProjectStore } from './store/projects'
import type { ProjectRepoStore } from './store/projectRepos'
import type { SessionStore } from './store/sessions'
import type { TaskStore } from './store/tasks'
import type { PlanStore } from './store/plans'
import type { NotionSettingsStore } from './store/notionSettings'
import type { SkillStore } from './store/skills'
import type { UsageStore } from './store/usage'
import { removeSession } from './sessions/remove'
import { importNotionTask } from './notion/importTask'
import { readChatImage } from './images/readChatImage'
import { confirmDestructive } from './confirm'
import type { ConfirmPort, EventSink, ShellPort } from './ports'
import type { NotionAuthPort, NotionClientPort, PlanFlowPort, SessionRuns, TaskMentionsPort, Terminals } from './services'
import type { NotionPages } from './notion/pages'

/** Per call: who is asking, and the shell's way of asking them a question. */
export interface CallContext {
  readonly confirm: ConfirmPort
  readonly shell: ShellPort
  readonly events: EventSink
  /**
   * The signed-in person making the call, when sign-in is on. Null on the
   * desktop and for background work. New sessions record it, and the default
   * session lists show only that person's sessions.
   */
  readonly owner?: string | null
}

/**
 * What the shell has built. Each store-backed getter throws while the
 * shell is still starting, so a call that arrives too early fails loudly.
 */
export interface RosterServices {
  readonly agents: AgentStore
  readonly skills: SkillStore
  readonly mcp: McpStore
  readonly projectNotes: ProjectNotesStore
  readonly pty: Terminals
  sessions(): SessionStore
  manager(): SessionRuns
  /** Null until the usage database is open; spend reads empty before then. */
  usage(): UsageStore | null
  projects(): ProjectStore
  projectRepos(): ProjectRepoStore
  tasks(): TaskStore
  mentions(): TaskMentionsPort
  plans(): PlanStore
  planFlow(): PlanFlowPort
  notionSettings(): NotionSettingsStore
  notionAuth(): NotionAuthPort
  /** Null until Notion is initialised; only disconnecting tolerates that. */
  notionClient(): NotionClientPort | null
  notionPages(): NotionPages
}

export interface MethodSpec {
  /** `invoke` answers the caller; `send` is fire-and-forget. */
  readonly kind: 'invoke' | 'send'
  // Arguments are whatever the caller sent; each method checks its own.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly run: (ctx: CallContext, ...args: any[]) => unknown
}

/** Who the core records as the author of a change a person makes in the app. */
export const YOU = { name: 'You', tone: 'you' } as const

/** What Spend reads before any usage has been recorded. */
export const EMPTY_SPEND: SpendSummary = { byAgent: {}, byProject: {} }

/** Permanent removal, reached only from the archived view. */
async function deleteSession(s: RosterServices, ctx: CallContext, sessionId: string): Promise<Session | null> {
  const removed = await removeSession(
    {
      sessions: s.sessions(),
      plans: s.plans(),
      stopTurn: (id) => s.manager().stop(id),
      closeTerminal: (id) => s.pty.close(id),
    },
    sessionId,
  )
  if (removed) {
    ctx.events.broadcast(CHANNELS.sessionsEvent, {
      type: 'session-deleted',
      sessionId,
      agentId: removed.agentId,
    })
  }
  return removed
}

/**
 * Re-reads one project's repositories, tells every window, and answers the
 * caller with the same list.
 *
 * Both halves matter: the window that made the change needs the answer to
 * render, and the others need it because the config rail and the session
 * workspace read this list too — not only the modal that edits it.
 */
function broadcastRepos(s: RosterServices, ctx: CallContext, projectId: string): ProjectRepo[] {
  const repos = s.projectRepos().listByProject(projectId)
  ctx.events.broadcast(CHANNELS.tasksEvent, { type: 'project-repos', projectId, repos })
  return repos
}

/** Asks before destroying something; Cancel is the default. */
function confirmDelete(ctx: CallContext, name: string, detail: string, verb = 'Delete'): Promise<boolean> {
  return confirmDestructive(ctx.confirm, { name, detail, verb })
}

/** A default agent has to be a real one: the sweep would otherwise open sessions for an id no agent answers to. */
function requireKnownAgent(s: RosterServices, agentId: string | null | undefined): void {
  if (agentId && !s.agents.findById(agentId)) {
    throw new Error(`no agent "${agentId}" to use as the default`)
  }
}

/** Builds the method table over the shell's services. */
export function rosterMethods(s: RosterServices): Readonly<Record<string, MethodSpec>> {
  const invoke = (run: MethodSpec['run']): MethodSpec => ({ kind: 'invoke', run })
  const send = (run: MethodSpec['run']): MethodSpec => ({ kind: 'send', run })

  return {
    [CHANNELS.agentsList]: invoke(() => s.agents.findAll()),
    [CHANNELS.agentsGet]: invoke((_c, id: string) => s.agents.findById(id)),
    [CHANNELS.agentsCreate]: invoke((_c, input: NewAgentInput) =>
      s.agents.create({
        ...input,
        // cwd deliberately not defaulted here: an omitted one means "a folder of
        // its own", and only the store knows the id that folder is named for.
        mcpServers: input.mcpServers ?? [],
      }),
    ),
    [CHANNELS.agentsUpdate]: invoke((_c, id: string, patch: AgentPatch) => s.agents.update(id, patch)),

    [CHANNELS.sessionsListByAgent]: invoke((ctx, agentId: string) =>
      s.sessions().listByAgent(agentId, ctx.owner ?? undefined),
    ),
    [CHANNELS.sessionsRecentByAgent]: invoke((ctx) => s.sessions().recentByAgent(4, ctx.owner ?? undefined)),
    [CHANNELS.sessionsListAll]: invoke((ctx) => s.sessions().listAll(ctx.owner ?? undefined)),
    // A browser sends an omitted title as null, which is not the same as
    // undefined: only undefined takes the default title.
    [CHANNELS.sessionsCreate]: invoke((ctx, agentId: string, title?: string | null, projectId?: string | null) =>
      s.manager().create(agentId, title ?? undefined, projectId, ctx.owner ?? null),
    ),
    [CHANNELS.sessionsMessages]: invoke((_c, sessionId: string) => s.sessions().messages(sessionId)),
    [CHANNELS.sessionsUsage]: invoke((_c, sessionId: string) => s.usage()?.forSession(sessionId) ?? null),
    [CHANNELS.sessionsSpendSummary]: invoke(() => s.usage()?.summary() ?? EMPTY_SPEND),
    [CHANNELS.sessionsSend]: invoke((_c, sessionId: string, prompt: string, options?: SendOptions) =>
      // A person's message is never the hidden suggestion turn, whatever the renderer sends.
      s.manager().enqueue(sessionId, prompt, { ...options, suggestion: false }),
    ),
    [CHANNELS.sessionsCancel]: invoke((_c, sessionId: string) => s.manager().cancel(sessionId)),

    // Archive is the way to put a session away. Permanent deletion is the
    // archived view's job, so it refuses a session that is still active: a
    // session has to be archived, and so not running, before it can go.
    [CHANNELS.sessionsArchive]: invoke((_c, sessionId: string) => s.manager().setArchived(sessionId, true)),
    [CHANNELS.sessionsRestore]: invoke((_c, sessionId: string) => s.manager().setArchived(sessionId, false)),
    [CHANNELS.sessionsListArchived]: invoke(() => s.sessions().listArchived()),

    [CHANNELS.sessionsDelete]: invoke(async (ctx, sessionId: string) => {
      const session = s.sessions().findById(sessionId)
      if (!session) return false
      if (session.archivedAt === null || session.archivedAt === undefined) {
        throw new Error('Archive the session before deleting it.')
      }

      // A transcript is the record of turns that cost real money, so deleting
      // it asks first, as deleting a task or a skill does.
      const confirmed = await confirmDelete(
        ctx,
        // What the user calls it, which is what the row they clicked says.
        sessionLabel(session),
        'Its transcript, its plans and its spend are deleted with it. This ' +
          'permanently removes the session and cannot be undone.',
      )
      if (!confirmed) return false

      const removed = await deleteSession(s, ctx, sessionId)
      if (!removed) return false
      return true
    }),
    [CHANNELS.sessionsRespondToApproval]: invoke(
      (_c, sessionId: string, approvalId: string, approved: boolean, answers?: Record<string, string>) =>
        s.manager().respondToApproval(sessionId, approvalId, {
          approved,
          ...(answers !== undefined ? { answers } : {}),
        }),
    ),
    [CHANNELS.sessionsPendingApprovals]: invoke((_c, sessionId: string) => s.manager().pendingApprovals(sessionId)),
    [CHANNELS.sessionsAllowForSession]: invoke((_c, sessionId: string, approvalId: string) =>
      s.manager().allowForSession(sessionId, approvalId),
    ),
    [CHANNELS.sessionsSetProject]: invoke((_c, sessionId: string, projectId: string | null) =>
      s.sessions().setProject(sessionId, projectId),
    ),
    // The store normalizes and rejects an unknown id, so the handler stays a
    // pass-through: one place decides what a name is.
    [CHANNELS.sessionsSetName]: invoke((_c, sessionId: string, name: string | null) =>
      s.sessions().setName(sessionId, name),
    ),

    [CHANNELS.ptyOpen]: invoke((_c, sessionId: string, cwd: string, size: PtySize) => s.pty.open(sessionId, cwd, size)),
    [CHANNELS.ptyWrite]: send((_c, sessionId: string, data: string) => s.pty.write(sessionId, data)),
    [CHANNELS.ptyResize]: send((_c, sessionId: string, size: PtySize) => s.pty.resize(sessionId, size)),
    [CHANNELS.ptyClose]: send((_c, sessionId: string) => s.pty.close(sessionId)),

    [CHANNELS.skillsList]: invoke(() => s.skills.findAll()),
    [CHANNELS.skillsRead]: invoke((_c, path: string) => s.skills.read(path)),
    [CHANNELS.skillsWrite]: invoke((_c, path: string, contents: string) => s.skills.write(path, contents)),
    [CHANNELS.skillsCreate]: invoke((_c, name: string) => s.skills.create(name)),
    [CHANNELS.skillsLink]: invoke((_c, directory: string) => s.skills.link(directory)),
    [CHANNELS.skillsCreateFile]: invoke((_c, skill: string, path: string) => s.skills.createFile(skill, path)),
    [CHANNELS.skillsCreateFolder]: invoke((_c, skill: string, path: string) => s.skills.createFolder(skill, path)),
    [CHANNELS.skillsReveal]: invoke((ctx, name: string) => {
      const path = s.skills.pathOf(name)
      // Nothing to reveal is not an error; the folder may have just been deleted.
      if (path !== null) ctx.shell.showItemInFolder(path)
    }),
    [CHANNELS.skillsRemove]: invoke(async (ctx, skill: string, path: string) => {
      const confirmed = await confirmDelete(ctx, path, 'This moves it to the Trash.')
      if (!confirmed) return false
      await s.skills.remove(skill, path)
      return true
    }),
    [CHANNELS.skillsRemoveSkill]: invoke(async (ctx, skill: string) => {
      // A linked skill lives in a folder of the user's own; removing it removes
      // only the link, so the dialog must not threaten their files.
      const linked = s.skills.findAll().find((x) => x.name === skill)?.linkedFrom

      const confirmed = await confirmDelete(
        ctx,
        skill,
        linked === undefined
          ? 'The whole skill and everything in it moves to the Trash. Agents using it will lose it.'
          : `Only the link is removed — ${linked} stays where it is. Agents using it will lose it.`,
        linked === undefined ? 'Delete' : 'Remove',
      )
      if (!confirmed) return false
      await s.skills.removeSkill(skill)
      return true
    }),

    [CHANNELS.mcpList]: invoke(() => s.mcp.findAll()),
    [CHANNELS.mcpSetEnabled]: invoke(async (_c, server: string, agentId: string, enabled: boolean) => {
      // Enablement is a property of the agent, so this is an agent.toml edit.
      const agent = s.agents.findById(agentId)
      if (!agent) throw new Error(`unknown agent "${agentId}"`)

      return s.agents.update(agentId, {
        mcpServers: withServer(agent.mcpServers, server, enabled),
      })
    }),
    [CHANNELS.mcpInstall]: invoke((_c, name: string, command: string) => s.mcp.install(name, command)),
    [CHANNELS.mcpSave]: invoke((_c, name: string, command: string, env: Record<string, string>) =>
      s.mcp.save(name, command, env),
    ),

    [CHANNELS.filesReadImage]: invoke((_c, path: string) => readChatImage(path)),

    [CHANNELS.notionAuthStatus]: invoke(() => s.notionAuth().status()),
    [CHANNELS.notionBeginAuth]: invoke(async (ctx) => {
      const client = s.notionClient()
      if (!client) throw new Error('Notion authorization is not initialised')
      const url = await client.beginAuthorization()
      await ctx.shell.openExternal(url)
      // The browser shell cannot open a tab on the person's machine, so it
      // navigates to this URL itself. The desktop ignores it.
      return url
    }),
    [CHANNELS.notionClearAuth]: invoke(() => {
      // The transport outlives the credential otherwise, and agents proxying
      // through it would keep using a workspace the user just disconnected.
      s.notionClient()?.close()
      s.notionAuth().clear()
    }),
    [CHANNELS.notionImportTask]: invoke((_c, input: ImportTaskInput) =>
      importNotionTask(s.notionPages(), s.tasks(), s.notionSettings(), input),
    ),
    [CHANNELS.notionStatusMap]: invoke(() => s.notionSettings().statusMap()),
    [CHANNELS.notionSaveStatusMap]: invoke((_c, map: NotionStatusMap) => {
      s.notionSettings().saveStatusMap(map)
      return s.notionSettings().statusMap()
    }),

    [CHANNELS.projectsList]: invoke(() => s.projects().findAll()),
    [CHANNELS.projectsCreate]: invoke((_c, input: NewProjectInput) => {
      requireKnownAgent(s, input.defaultAgentId)
      return s.projects().create(input)
    }),
    [CHANNELS.projectsUpdate]: invoke((_c, id: string, patch: ProjectPatch) => {
      requireKnownAgent(s, patch.defaultAgentId)
      return s.projects().update(id, patch)
    }),
    [CHANNELS.projectsSetArchived]: invoke((ctx, id: string, archived: boolean) => {
      const project = s.projects().setArchived(id, archived)
      // Archiving takes a project's work off the board and out of every picker,
      // so every window needs the new list — not just the one that clicked.
      ctx.events.broadcast(CHANNELS.tasksEvent, { type: 'projects', projects: s.projects().findAll() })
      return project
    }),
    [CHANNELS.projectsDelete]: invoke(async (ctx, id: string) => {
      const project = s.projects().findById(id)
      if (!project) return false

      // Archiving is the reversible everyday verb; this is the one that cannot
      // be taken back, so it asks first — as removing a skill does.
      const confirmed = await confirmDelete(
        ctx,
        project.name,
        'Its tasks and sessions are kept — they only lose the grouping. This cannot be undone.',
      )
      if (!confirmed) return false

      s.projects().delete(id)
      // Deleting a project changes every card that referenced it, so the board
      // needs the new list as well as the detached tasks.
      ctx.events.broadcast(CHANNELS.tasksEvent, { type: 'projects', projects: s.projects().findAll() })
      return true
    }),
    // Every repository mutation answers with the whole list rather than the row
    // it touched: `remove` and `reorder` both renumber their siblings, so a caller
    // holding one row would be holding a stale position the moment it returned.
    [CHANNELS.projectsReposList]: invoke((_c, projectId: string) => s.projectRepos().listByProject(projectId)),
    [CHANNELS.projectsReposAdd]: invoke((ctx, input: NewProjectRepoInput) => {
      s.projectRepos().add(input)
      return broadcastRepos(s, ctx, input.projectId)
    }),
    [CHANNELS.projectsReposUpdate]: invoke((ctx, id: string, patch: ProjectRepoPatch) => {
      const repo = s.projectRepos().update(id, patch)
      return broadcastRepos(s, ctx, repo.projectId)
    }),
    [CHANNELS.projectsReposRemove]: invoke((ctx, id: string) => {
      // `remove` answers with the project the row belonged to, because once it
      // is deleted there is nothing left to ask which list to re-broadcast.
      const projectId = s.projectRepos().remove(id)
      return projectId === null ? [] : broadcastRepos(s, ctx, projectId)
    }),
    [CHANNELS.projectsReposReorder]: invoke((ctx, projectId: string, orderedIds: string[]) => {
      s.projectRepos().reorder(projectId, orderedIds)
      return broadcastRepos(s, ctx, projectId)
    }),
    [CHANNELS.projectsReadNotes]: invoke((_c, id: string) => s.projectNotes.read(id)),
    [CHANNELS.projectsWriteNotes]: invoke((_c, id: string, contents: string) => s.projectNotes.write(id, contents)),

    [CHANNELS.tasksList]: invoke(() => s.tasks().findAll()),
    [CHANNELS.tasksCreate]: invoke((_c, input: NewTaskInput) => s.tasks().create(input)),
    [CHANNELS.tasksApply]: invoke((_c, taskId: string, change: TaskChange) =>
      // The actor is decided here, never sent from the caller — otherwise a
      // change could be logged as though an agent had made it.
      s.tasks().apply(taskId, change, YOU).task,
    ),
    [CHANNELS.tasksDelete]: invoke(async (ctx, taskId: string) => {
      const task = s.tasks().findById(taskId)
      if (!task) return false

      // A task has no archive to fall back on the way a project does, and its
      // comments and history go with it through the foreign key — so this asks
      // first, as deleting a project or a skill does.
      const confirmed = await confirmDelete(
        ctx,
        task.title,
        'Its comments and history go with it. This cannot be undone.',
      )
      if (!confirmed) return false

      s.tasks().delete(taskId)
      return true
    }),
    [CHANNELS.tasksComments]: invoke((_c, taskId: string) => s.tasks().comments(taskId)),
    [CHANNELS.tasksComment]: invoke((_c, taskId: string, text: string) => {
      const comment = s.tasks().comment(taskId, { author: YOU.name, tone: YOU.tone, text })

      // Deliberately not awaited: a turn runs for as long as the agent takes,
      // and posting a comment must not wait for it. A failure reaches the
      // thread as a comment rather than as a rejection here.
      void s.mentions().dispatch(taskId, text)

      return comment
    }),
    [CHANNELS.tasksSessions]: invoke((_c, taskId: string) => s.sessions().linksForTask(taskId)),

    [CHANNELS.plansListBySession]: invoke((_c, sessionId: string) => s.plans().listBySession(sessionId)),
    [CHANNELS.plansRead]: invoke((_c, planId: string): PlanDocument => {
      const plans = s.plans()
      const plan = plans.findById(planId)
      if (!plan) throw new Error(`unknown plan "${planId}"`)
      return { plan, body: plans.body(planId) }
    }),
    [CHANNELS.plansComments]: invoke((_c, planId: string) => s.plans().comments(planId)),
    // Both of these start a turn on the session that wrote the plan; the
    // sequencing around a still-blocked ExitPlanMode lives in PlanFlow.
    [CHANNELS.plansSubmit]: invoke((_c, planId: string, text: string, quote?: string) =>
      s.planFlow().submit(planId, text, quote),
    ),
    [CHANNELS.plansApprove]: invoke((_c, planId: string) => s.planFlow().approve(planId)),
  }
}
