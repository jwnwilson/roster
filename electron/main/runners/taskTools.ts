import { z } from 'zod'
import type { Task, TaskComment, TaskPriority, TaskStatus } from '../../../shared/types'
import { TASK_PRIORITIES, TASK_STATUSES } from '../../../shared/types'
import { TASKS_SERVER } from '../../../shared/mcp'
import { taskPriorityLabel, taskStatusLabel } from '../../../shared/tasks'

/**
 * The task board, as an agent sees it.
 *
 * Deliberately not the store itself: every change routes through
 * TaskStore.apply with the agent as the actor, so an agent moving a card
 * writes the same History line a person dragging it would.
 */
export interface TaskTools {
  list(): Task[]
  find(taskId: string): Task | null
  comments(taskId: string): TaskComment[]
  /** Resolves a project id to its name, for display. */
  projectName(projectId: string): string | null
  /**
   * Whether that project has been archived.
   *
   * Filing a task under an archived project would put it somewhere no board
   * shows, so create_task refuses rather than letting the work disappear.
   */
  isArchivedProject(projectId: string): boolean
  /** Resolves an agent id to its display name. */
  agentName(agentId: string): string | null
  /**
   * The project the calling session is filed under, or null for none.
   *
   * create_task files under this when the agent does not name a project, so
   * work found mid-session lands on the same board the session is working on.
   */
  sessionProjectId: string | null
  create(input: {
    title: string
    description: string
    priority: TaskPriority
    projectId: string | null
  }): Task
  update(
    taskId: string,
    patch: {
      status?: TaskStatus
      priority?: TaskPriority
      assignee?: string | null
      addLabel?: string
      removeLabel?: string
    },
  ): Task
  comment(taskId: string, text: string): void
  /**
   * Links the calling session to a task. The session carries one task, so a
   * link replaces any earlier one; the outcome says what it displaced.
   */
  linkCaller(taskId: string): LinkOutcome
  /** Clears the calling session's link. Returns the task it was on, if any. */
  unlinkCaller(): string | null
  /** The sessions currently linked to a task, and the agent each belongs to. */
  linkedSessions(taskId: string): Array<{ sessionId: string; agentName: string }>
}

/** What linking the caller did, for the agent to read. */
export type LinkOutcome =
  | { ok: true; previousSessionId: string | null; replacedTaskId: string | null }
  | { ok: false; reason: string }

/**
 * Every tool this server registers, as the SDK namespaces them.
 *
 * Exported so the runner's allowlist cannot drift from what is actually
 * registered: a tool missing from here does not fail loudly, it silently
 * blocks on the approval gate forever.
 *
 * Auto-approving these is safe because the gate is not what decides who may
 * touch the board — the server is only registered for an agent that enables
 * "tasks" in its `mcp_servers`, and an unregistered tool cannot be called.
 */
export const TASK_TOOL_NAMES = [
  'mcp__tasks__list_tasks',
  'mcp__tasks__read_task',
  'mcp__tasks__update_task',
  'mcp__tasks__comment_on_task',
  'mcp__tasks__create_task',
  'mcp__tasks__link_session_to_task',
  'mcp__tasks__unlink_session',
] as const

/**
 * Builds the in-process MCP server for the board.
 *
 * Created lazily with the SDK's own factory so the module graph does not
 * pull in the SDK runtime for callers that only normalise events.
 */
export async function createTasksMcpServer(
  tasks: TaskTools,
  currentAgentId: string,
): Promise<unknown> {
  const { createSdkMcpServer, tool } = await import('@anthropic-ai/claude-agent-sdk')

  return createSdkMcpServer({
    name: TASKS_SERVER,
    version: '1.0.0',
    tools: buildTaskTools(tasks, currentAgentId, tool),
  })
}

type ToolFactory = typeof import('@anthropic-ai/claude-agent-sdk').tool

/**
 * The tool definitions themselves, given a factory to build them with.
 *
 * Exported so the handlers can be exercised without standing up the SDK:
 * pass a factory that simply records what it is handed.
 */
export function buildTaskTools(tasks: TaskTools, currentAgentId: string, tool: ToolFactory) {
  const text = (body: string, isError = false) => ({
    content: [{ type: 'text' as const, text: body }],
    ...(isError ? { isError: true } : {}),
  })

  const missing = (taskId: string) => text(`No task with id "${taskId}".`, true)

  const listTasks = tool(
    'list_tasks',
    'List tasks on the shared board. Use this to find work to pick up, or to check what you are already assigned.',
    {
      status: z
        .enum(TASK_STATUSES)
        .optional()
        .describe('Only tasks in this column.'),
      assigned_to_me: z
        .boolean()
        .optional()
        .describe('Only tasks already assigned to you.'),
    },
    async (args: { status?: TaskStatus; assigned_to_me?: boolean }) => {
      const matching = tasks
        .list()
        .filter((task) => args.status === undefined || task.status === args.status)
        .filter((task) => args.assigned_to_me !== true || task.assigneeId === currentAgentId)

      if (matching.length === 0) return text('No tasks match.')
      return text(matching.map((task) => summarise(task, tasks)).join('\n'))
    },
  )

  const readTask = tool(
    'read_task',
    'Read one task in full, including its description and its comment thread.',
    { task_id: z.string().describe('The task key, e.g. ROS-101.') },
    async (args: { task_id: string }) => {
      const task = tasks.find(args.task_id)
      if (!task) return missing(args.task_id)
      return text(describe(task, tasks))
    },
  )

  const updateTask = tool(
    'update_task',
    'Change a task on the board. Assign it to yourself before you start work, and move it along as you go.',
    {
      task_id: z.string().describe('The task key, e.g. ROS-101.'),
      status: z.enum(TASK_STATUSES).optional().describe('Move it to this column.'),
      priority: z.enum(TASK_PRIORITIES).optional(),
      assignee: z
        .string()
        .nullable()
        .optional()
        .describe('An agent id, or null to unassign. Use your own id to pick the task up.'),
      add_label: z.string().optional(),
      remove_label: z.string().optional(),
    },
    async (args: {
      task_id: string
      status?: TaskStatus
      priority?: TaskPriority
      assignee?: string | null
      add_label?: string
      remove_label?: string
    }) => {
      if (!tasks.find(args.task_id)) return missing(args.task_id)

      const updated = tasks.update(args.task_id, {
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.priority !== undefined ? { priority: args.priority } : {}),
        ...(args.assignee !== undefined ? { assignee: args.assignee } : {}),
        ...(args.add_label !== undefined ? { addLabel: args.add_label } : {}),
        ...(args.remove_label !== undefined ? { removeLabel: args.remove_label } : {}),
      })

      return text(`Updated. ${summarise(updated, tasks)}`)
    },
  )

  const commentOnTask = tool(
    'comment_on_task',
    'Leave a comment on a task, so whoever picks it up next knows what you found.',
    {
      task_id: z.string().describe('The task key, e.g. ROS-101.'),
      text: z.string().describe('What you want to say. Markdown is rendered.'),
    },
    async (args: { task_id: string; text: string }) => {
      if (!tasks.find(args.task_id)) return missing(args.task_id)

      tasks.comment(args.task_id, args.text)
      return text('Comment posted.')
    },
  )

  const createTask = tool(
    'create_task',
    'Put a new task on the board — work you found that is worth tracking but is not what you were asked to do now.',
    {
      title: z.string().describe('One line, in the imperative.'),
      description: z.string().optional().describe('Markdown. What needs doing, and why.'),
      priority: z.enum(TASK_PRIORITIES).optional(),
      project_id: z
        .string()
        .nullable()
        .optional()
        .describe(
          "Which project to file it under. Left out, it goes under the project this session is working on; null files it under none.",
        ),
    },
    async (args: {
      title: string
      description?: string
      priority?: TaskPriority
      project_id?: string | null
    }) => {
      // Omitted means "where I am working", not "nowhere". An explicit null
      // still means none.
      const projectId = args.project_id !== undefined ? args.project_id : sessionProjectFor(tasks)
      if (projectId !== null && tasks.isArchivedProject(projectId)) {
        // Silently filing it there would create a task nobody ever sees.
        const name = tasks.projectName(projectId) ?? projectId
        return text(`Project "${name}" is archived; pick an active one or none.`, true)
      }

      const created = tasks.create({
        title: args.title,
        description: args.description ?? '',
        priority: args.priority ?? 'medium',
        projectId,
      })

      // The agent that made a task is the one working it, so it starts linked.
      const link = tasks.linkCaller(created.id)
      const linkedText = link.ok ? ' Linked this session to it.' : ''
      return text(`Created ${created.id}.${linkedText}${linkNote(link, created.id)}`)
    },
  )

  const linkSessionToTask = tool(
    'link_session_to_task',
    'Link this session to a task you have picked up, so Roster knows which session is working it. ' +
      'It shows on the task, and Roster nudges this session if the task goes quiet. ' +
      "Only this session can be linked: you cannot link another agent's session.",
    { task_id: z.string().describe('The task key, e.g. ROS-101.') },
    async (args: { task_id: string }) => {
      if (!tasks.find(args.task_id)) return missing(args.task_id)

      const link = tasks.linkCaller(args.task_id)
      if (!link.ok) return text(link.reason, true)
      return text(`Linked this session to ${args.task_id}.${linkNote(link, args.task_id)}`)
    },
  )

  const unlinkSession = tool(
    'unlink_session',
    "Clear this session's link to its task. Use it when you hand a task off or finish with it, " +
      'so Roster stops nudging a session that has moved on.',
    {},
    async () => {
      const previous = tasks.unlinkCaller()
      if (previous === null) return text('This session was not linked to a task.')
      return text(`Unlinked this session from ${previous}.`)
    },
  )

  return [listTasks, readTask, updateTask, commentOnTask, createTask, linkSessionToTask, unlinkSession]
}

/**
 * The session's own project, if it can still be filed under.
 *
 * A project can be deleted or archived while a session still names it. An
 * agent that never asked for that project must not be refused, so these fall
 * back to none instead of surfacing as an error.
 */
function sessionProjectFor(tasks: TaskTools): string | null {
  const id = tasks.sessionProjectId
  if (id === null) return null
  if (tasks.projectName(id) === null) return null
  if (tasks.isArchivedProject(id)) return null
  return id
}

/** What a link displaced, in words an agent can act on. Empty when nothing was displaced. */
function linkNote(link: LinkOutcome, taskId: string): string {
  if (!link.ok) return ''
  const parts: string[] = []
  if (link.replacedTaskId !== null && link.replacedTaskId !== taskId) {
    parts.push(`This session is no longer linked to ${link.replacedTaskId}.`)
  }
  if (link.previousSessionId !== null) {
    parts.push(`Session ${link.previousSessionId} was linked to ${taskId} before; it no longer is.`)
  }
  return parts.length === 0 ? '' : ` ${parts.join(' ')}`
}

/** The session on a task, as read_task shows it. */
function sessionLine(task: Task, tasks: TaskTools): string {
  const linked = tasks.linkedSessions(task.id)
  if (linked.length === 0) return 'none'
  return linked.map((link) => `${link.sessionId} (${link.agentName})`).join(', ')
}

/** One board line: enough to choose from, short enough to list fifty of. */
function summarise(task: Task, tasks: TaskTools): string {
  const who = task.assigneeId === null ? 'unassigned' : (tasks.agentName(task.assigneeId) ?? task.assigneeId)
  const project = task.projectId === null ? null : tasks.projectName(task.projectId)
  const trailer = project === null ? who : `${who} · ${project}`

  return `${task.id} [${task.status}] ${task.priority} — ${task.title} (${trailer})`
}

function describe(task: Task, tasks: TaskTools): string {
  const thread = tasks.comments(task.id)
  const lines = [
    `${task.id} — ${task.title}`,
    `Status: ${taskStatusLabel(task.status)}`,
    `Priority: ${taskPriorityLabel(task.priority)}`,
    `Assignee: ${task.assigneeId === null ? 'unassigned' : (tasks.agentName(task.assigneeId) ?? task.assigneeId)}`,
    `Project: ${task.projectId === null ? 'none' : (tasks.projectName(task.projectId) ?? 'none')}`,
    `Session: ${sessionLine(task, tasks)}`,
    `Labels: ${task.labels.length === 0 ? 'none' : task.labels.join(', ')}`,
    '',
    task.description.trim() === '' ? '(no description)' : task.description,
  ]

  if (thread.length > 0) {
    lines.push('', 'Thread:')
    for (const entry of thread) lines.push(`- ${entry.author}: ${entry.text}`)
  }

  return lines.join('\n')
}
