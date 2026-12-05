import { describe, expect, test } from 'vitest'
import { openDatabase } from '@main/db'
import { ScheduleStore } from '@main/store/schedules'
import { Scheduler, progressPrompt, SCHEDULER_AUTHOR } from '@main/sessions/scheduler'
import type { Agent, Project, Task, TaskSessionLink, TaskStatus } from '@shared/types'

/**
 * The board sweep: each active task is prompted in its own session.
 *
 * A task with a session gets its prompt there. A task without one gets a new
 * session, opened with its owner: the default agent of its project, otherwise
 * the task's assignee. A task with neither is reported, not guessed at.
 */

const MIN = 60_000
const NOW = 1_000_000

interface FakeSession {
  id: string
  agentId: string
  taskId: string
  archived: boolean
  running: boolean
  /** Waiting on the user: the session carries a "needs you" banner. */
  needsYou?: boolean
}

function task(
  id: string,
  status: TaskStatus,
  assigneeId: string | null,
  projectId: string | null = null,
): Task {
  return {
    id,
    title: `title ${id}`,
    description: '',
    status,
    priority: 'medium',
    assigneeId,
    projectId,
    labels: [],
    createdAt: 0,
    updatedAt: 0,
  }
}

function harness(opts: {
  tasks?: Task[]
  projects?: Project[]
  sessions?: FakeSession[]
  openFails?: boolean
} = {}) {
  let clock = NOW
  const db = openDatabase(':memory:')
  const store = new ScheduleStore(db, () => clock)
  const agents = new Set(['dev', 'lead'])
  const sessions = [...(opts.sessions ?? [])]
  const prompts: { sessionId: string; prompt: string; author?: string; recordPrompt?: boolean }[] = []
  const notes: { sessionId: string; event: string; text: string }[] = []
  const attached: TaskSessionLink[] = []
  let seq = 0

  const scheduler = new Scheduler({
    store,
    now: () => clock,
    tasks: { findAll: () => opts.tasks ?? [] },
    agents: { findById: (id) => (agents.has(id) ? ({ id, name: id } as Agent) : null) },
    projects: { findById: (id) => (opts.projects ?? []).find((p) => p.id === id) ?? null },
    onAttached: (link) => attached.push(link),
    sessions: {
      enqueue: (sessionId, prompt, options) =>
        void prompts.push({
          sessionId,
          prompt,
          ...(options?.author ? { author: options.author } : {}),
          ...(options?.recordPrompt !== undefined ? { recordPrompt: options.recordPrompt } : {}),
        }),
      noteSchedule: (sessionId, note) => void notes.push({ sessionId, event: note.event, text: note.text }),
      hasSession: (id) => sessions.some((s) => s.id === id) || id.startsWith('s-'),
      isRunning: (id) => sessions.find((s) => s.id === id)?.running ?? false,
      taskSession: (taskId, agentId) => {
        const found = sessions.find((s) => s.taskId === taskId && s.agentId === agentId)
        return found ? { id: found.id, archived: found.archived, needsYou: found.needsYou === true } : null
      },
      openTaskSession: (agentId, t) => {
        if (opts.openFails) throw new Error('cannot open a session')
        const created: FakeSession = {
          id: `new-${++seq}`,
          agentId,
          taskId: t.id,
          archived: false,
          running: false,
        }
        sessions.push(created)
        return { id: created.id }
      },
      restoreSession: (id) => {
        const s = sessions.find((x) => x.id === id)
        if (s) s.archived = false
      },
    },
  })

  return {
    store,
    scheduler,
    sessions,
    prompts,
    notes,
    attached,
    advance: (ms: number) => (clock += ms),
    close: () => db.close(),
  }
}

function sweep(h: ReturnType<typeof harness>, intervalMinutes: number | null = null) {
  return h.store.create({
    agentId: 'lead',
    originSessionId: 'origin',
    target: 'agents_with_active_tasks',
    sessionId: null,
    message: 'Make progress on your tasks.',
    intervalMinutes,
    nextRunAt: NOW - 1,
  })
}

const PROJECT: Project = {
  id: 'proj-1',
  name: 'Roster',
  color: 'a',
  description: '',
  createdAt: 0,
  archivedAt: null,
  defaultAgentId: 'lead',
}

describe('which tasks the sweep touches', () => {
  test('only tasks in progress or in review are prompted', () => {
    const h = harness({
      tasks: [
        task('ROS-1', 'in_progress', 'dev'),
        task('ROS-2', 'in_review', 'dev'),
        task('ROS-3', 'todo', 'dev'),
        task('ROS-4', 'done', 'dev'),
      ],
      sessions: [
        { id: 's-1', agentId: 'dev', taskId: 'ROS-1', archived: false, running: false },
        { id: 's-2', agentId: 'dev', taskId: 'ROS-2', archived: false, running: false },
      ],
    })
    sweep(h)

    h.scheduler.tick()

    expect(h.prompts.map((p) => p.sessionId).sort()).toEqual(['s-1', 's-2'])
    h.close()
  })
})

describe('a task that already has a session', () => {
  test('is prompted in that session, and no new session is opened', () => {
    const h = harness({
      tasks: [task('ROS-1', 'in_progress', 'dev')],
      sessions: [{ id: 's-1', agentId: 'dev', taskId: 'ROS-1', archived: false, running: false }],
    })
    sweep(h)

    h.scheduler.tick()

    expect(h.sessions).toHaveLength(1)
    expect(h.attached).toEqual([])
    expect(h.prompts).toEqual([
      expect.objectContaining({ sessionId: 's-1', author: SCHEDULER_AUTHOR, recordPrompt: false }),
    ])
    expect(h.notes.map((n) => n.event)).toEqual(['sent'])
    h.close()
  })

  test('an archived session is restored so the task can be prompted', () => {
    const h = harness({
      tasks: [task('ROS-1', 'in_progress', 'dev')],
      sessions: [{ id: 's-1', agentId: 'dev', taskId: 'ROS-1', archived: true, running: false }],
    })
    sweep(h)

    h.scheduler.tick()

    expect(h.sessions[0]!.archived).toBe(false)
    expect(h.prompts.map((p) => p.sessionId)).toEqual(['s-1'])
    h.close()
  })
})

describe('a task without a session', () => {
  test('gets a new session with the project default agent, even when it has an assignee, linked to the task', () => {
    const h = harness({ tasks: [task('ROS-1', 'in_progress', 'dev', PROJECT.id)], projects: [PROJECT] })
    sweep(h)

    h.scheduler.tick()

    expect(h.sessions).toEqual([
      expect.objectContaining({ agentId: 'lead', taskId: 'ROS-1' }),
    ])
    expect(h.attached).toEqual([
      expect.objectContaining({ taskId: 'ROS-1', agentId: 'lead', sessionId: 'new-1' }),
    ])
    expect(h.prompts.map((p) => p.sessionId)).toEqual(['new-1'])
    h.close()
  })

  test('with no project default, the assignee takes it', () => {
    const noDefault = { ...PROJECT, defaultAgentId: null }
    const h = harness({ tasks: [task('ROS-1', 'in_progress', 'dev', noDefault.id)], projects: [noDefault] })
    sweep(h)

    h.scheduler.tick()

    expect(h.sessions).toEqual([expect.objectContaining({ agentId: 'dev', taskId: 'ROS-1' })])
    h.close()
  })

  test('with no assignee, the project default agent takes it', () => {
    const h = harness({ tasks: [task('ROS-1', 'in_progress', null, PROJECT.id)], projects: [PROJECT] })
    sweep(h)

    h.scheduler.tick()

    expect(h.sessions).toEqual([expect.objectContaining({ agentId: 'lead', taskId: 'ROS-1' })])
    h.close()
  })

  test('with no assignee and no project default, it is reported and no session is opened', () => {
    const unowned = { ...PROJECT, defaultAgentId: null }
    const h = harness({ tasks: [task('ROS-1', 'in_progress', null, unowned.id)], projects: [unowned] })
    const s = sweep(h, 5)

    h.scheduler.tick()

    expect(h.sessions).toEqual([])
    expect(h.store.findById(s.id)?.lastError).toContain('ROS-1')
    h.close()
  })

  test('with a default agent that no longer exists, it is treated as unowned', () => {
    const gone = { ...PROJECT, defaultAgentId: 'deleted-agent' }
    const h = harness({ tasks: [task('ROS-1', 'in_progress', null, gone.id)], projects: [gone] })
    sweep(h)

    h.scheduler.tick()

    expect(h.sessions).toEqual([])
    h.close()
  })

  test('a repeat does not open a second session for the same task', () => {
    const h = harness({ tasks: [task('ROS-1', 'in_progress', 'dev')], projects: [PROJECT] })
    sweep(h, 5)

    h.scheduler.tick()
    h.advance(5 * MIN)
    h.scheduler.tick()

    expect(h.sessions).toHaveLength(1)
    expect(h.prompts.map((p) => p.sessionId)).toEqual(['new-1', 'new-1'])
    h.close()
  })

  test('a failure to open the session is recorded on the schedule, and the sweep carries on', () => {
    const h = harness({
      tasks: [task('ROS-1', 'in_progress', 'dev'), task('ROS-2', 'in_progress', 'dev')],
      sessions: [{ id: 's-2', agentId: 'dev', taskId: 'ROS-2', archived: false, running: false }],
      openFails: true,
    })
    const s = sweep(h)

    expect(() => h.scheduler.tick()).not.toThrow()

    expect(h.prompts.map((p) => p.sessionId)).toEqual(['s-2'])
    expect(h.store.findById(s.id)?.lastError).toContain('could not open a session for ROS-1')
    h.close()
  })
})

describe('a repeat sweep', () => {
  test('skips a task whose session is still running, and says so in that session', () => {
    const h = harness({
      tasks: [task('ROS-1', 'in_progress', 'dev')],
      sessions: [{ id: 's-1', agentId: 'dev', taskId: 'ROS-1', archived: false, running: true }],
    })
    const s = sweep(h, 5)

    h.scheduler.tick()

    expect(h.prompts).toEqual([])
    expect(h.notes.map((n) => n.event)).toEqual(['skipped'])
    expect(h.store.findById(s.id)?.lastError).toContain('busy')
    h.close()
  })
})

describe('the prompt a task receives', () => {
  test('an in-progress task is asked to make progress or report its blocker', () => {
    const text = progressPrompt('Make progress.', task('ROS-1', 'in_progress', 'dev'))

    expect(text).toContain('Make progress.')
    expect(text).toContain('ROS-1')
    expect(text).toContain('blocker')
  })

  test('an in-review task is told not to approve or merge', () => {
    const text = progressPrompt('Make progress.', task('ROS-1', 'in_review', 'dev'))

    expect(text).toContain('Do not approve or merge')
  })
})

describe('a session that needs the user', () => {
  test('is not prompted, and no new session is opened over it', () => {
    const h = harness({
      tasks: [task('ROS-1', 'in_progress', 'dev', PROJECT.id)],
      projects: [PROJECT],
      sessions: [{ id: 's-1', agentId: 'lead', taskId: 'ROS-1', archived: false, running: false, needsYou: true }],
    })
    const s = sweep(h, 5)

    h.scheduler.tick()

    expect(h.prompts).toEqual([])
    expect(h.sessions).toHaveLength(1)
    expect(h.notes).toEqual([])
    expect(h.store.findById(s.id)?.lastError).toContain('waiting on you: ROS-1')
    h.close()
  })

  test('is skipped even when nothing is running in it, as after a restart', () => {
    const h = harness({
      tasks: [task('ROS-1', 'in_progress', 'dev', PROJECT.id)],
      projects: [PROJECT],
      sessions: [{ id: 's-1', agentId: 'lead', taskId: 'ROS-1', archived: false, running: false, needsYou: true }],
    })
    sweep(h)

    h.scheduler.tick()

    expect(h.prompts).toEqual([])
    h.close()
  })

  test('other tasks are still prompted in the same sweep', () => {
    const h = harness({
      tasks: [task('ROS-1', 'in_progress', 'dev', PROJECT.id), task('ROS-2', 'in_progress', 'dev', PROJECT.id)],
      projects: [PROJECT],
      sessions: [{ id: 's-1', agentId: 'lead', taskId: 'ROS-1', archived: false, running: false, needsYou: true }],
    })
    sweep(h)

    h.scheduler.tick()

    expect(h.prompts.map((p) => p.sessionId)).toEqual(['new-1'])
    h.close()
  })
})
