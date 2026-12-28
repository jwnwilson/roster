import { beforeEach, describe, expect, test } from 'vitest'
import { openDatabase, type Db } from '@main/core/db'
import { ProjectStore } from '@main/core/store/projects'
import { TaskStore } from '@main/core/store/tasks'
import { buildTaskTools, type LinkOutcome, type TaskTools } from '@main/runners/taskTools'

/**
 * The session-to-task link as the agent sees it, against a real board.
 *
 * The link itself lives on the session row. Here it is held by a small fake
 * port so the tool wording and the create_task behaviour can be checked
 * without standing up a session manager.
 */

let db: Db
let tasks: TaskStore
let projects: ProjectStore

/** The caller's session, and which task each session is linked to. */
let caller: string
let linkOf: Map<string, string>

beforeEach(() => {
  db = openDatabase(':memory:')
  projects = new ProjectStore(db)
  tasks = new TaskStore(db)
  caller = 'me-session'
  linkOf = new Map()
})

interface ToolResult {
  isError?: boolean
  content: { text: string }[]
}

function handlers(): Map<string, (args: never) => Promise<ToolResult>> {
  const built = new Map<string, (args: never) => Promise<ToolResult>>()
  const factory = ((name: string, _d: string, _s: unknown, handler: never) => {
    built.set(name, handler)
    return { name }
  }) as never

  const board: TaskTools = {
    list: () => tasks.findAll(),
    find: (id) => tasks.findById(id),
    comments: (id) => tasks.comments(id),
    projectName: (id) => projects.findById(id)?.name ?? null,
    isArchivedProject: () => false,
    agentName: (id) => (id === 'debugging' ? 'Debugging Agent' : null),
    create: (input) => tasks.create(input),
    update: (id) => tasks.findById(id) as never,
    comment: () => {},
    sessionProjectId: null,
    linkCaller: (taskId): LinkOutcome => {
      const replaced = linkOf.get(caller) ?? null
      if (replaced === taskId) return { ok: true, previousSessionId: null, replacedTaskId: null }
      const holder = [...linkOf.entries()].find(
        ([session, task]) => task === taskId && session !== caller,
      )
      linkOf.set(caller, taskId)
      return {
        ok: true,
        previousSessionId: holder?.[0] ?? null,
        replacedTaskId: replaced,
      }
    },
    unlinkCaller: () => {
      const previous = linkOf.get(caller) ?? null
      linkOf.delete(caller)
      return previous
    },
    linkedSessions: (taskId) =>
      [...linkOf.entries()]
        .filter(([, task]) => task === taskId)
        .map(([sessionId]) => ({ sessionId, agentName: 'Debugging Agent' })),
  }

  buildTaskTools(board, 'debugging', factory)
  return built
}

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const handler = handlers().get(name)
  if (!handler) throw new Error(`no tool called ${name}`)
  const result = await handler(args as never)
  return result.content.map((part) => part.text).join('\n') + (result.isError ? ' [error]' : '')
}

describe('create_task links the calling session', () => {
  test('the new task is linked to the session that created it', async () => {
    const text = await call('create_task', { title: 'Follow-up' })

    const [created] = tasks.findAll()
    expect(linkOf.get(caller)).toBe(created?.id)
    expect(text).toContain('Linked this session to it')
  })

  test('says when that took the session off another task', async () => {
    const earlier = tasks.create({ title: 'Earlier', description: '', priority: 'medium', projectId: null })
    linkOf.set(caller, earlier.id)

    const text = await call('create_task', { title: 'Next' })

    expect(text).toContain(earlier.id)
    expect(text).toContain('no longer')
  })
})

describe('link_session_to_task', () => {
  test('links the calling session to a task it picks up', async () => {
    const task = tasks.create({ title: 'Pick me up', description: '', priority: 'medium', projectId: null })

    const text = await call('link_session_to_task', { task_id: task.id })

    expect(linkOf.get(caller)).toBe(task.id)
    expect(text).toContain(`Linked this session to ${task.id}`)
  })

  test('reports the session it displaced, so a handoff is visible', async () => {
    const task = tasks.create({ title: 'Shared', description: '', priority: 'medium', projectId: null })
    linkOf.set('older-session', task.id)

    const text = await call('link_session_to_task', { task_id: task.id })

    expect(text).toContain('older-session')
  })

  test('refuses an unknown task', async () => {
    const text = await call('link_session_to_task', { task_id: 'ROS-404' })

    expect(text).toContain('No task with id')
    expect(text).toContain('[error]')
  })
})

describe('unlink_session', () => {
  test('clears the link and says which task it was', async () => {
    const task = tasks.create({ title: 'Done', description: '', priority: 'medium', projectId: null })
    linkOf.set(caller, task.id)

    const text = await call('unlink_session', {})

    expect(linkOf.has(caller)).toBe(false)
    expect(text).toContain(task.id)
  })

  test('says so plainly when there was nothing to unlink', async () => {
    const text = await call('unlink_session', {})

    expect(text).toContain('not linked')
  })
})

describe('read_task shows the linked session', () => {
  test('names the session and its agent', async () => {
    const task = tasks.create({ title: 'Watched', description: '', priority: 'medium', projectId: null })
    linkOf.set('session-42', task.id)

    const text = await call('read_task', { task_id: task.id })

    expect(text).toContain('Session: session-42 (Debugging Agent)')
  })

  test('says when no session is linked', async () => {
    const task = tasks.create({ title: 'Loose', description: '', priority: 'medium', projectId: null })

    const text = await call('read_task', { task_id: task.id })

    expect(text).toContain('Session: none')
  })
})
