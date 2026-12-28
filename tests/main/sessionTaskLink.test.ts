import { beforeEach, describe, expect, test } from 'vitest'
import { openDatabase, type Db } from '@main/core/db'
import { SessionStore } from '@main/core/store/sessions'
import { TaskStore } from '@main/core/store/tasks'

/**
 * A session's task link, at the store.
 *
 * One session carries at most one task. An agent may hold only one session
 * on a given task, which the existing index already enforces; the store has
 * to report that as a conflict rather than let the write fail.
 */

let db: Db
let sessions: SessionStore
let tasks: TaskStore
let one: string
let two: string

beforeEach(() => {
  db = openDatabase(':memory:')
  sessions = new SessionStore(db)
  tasks = new TaskStore(db)
  // A link is a foreign key, so the tasks have to exist.
  const newTask = (title: string) =>
    tasks.create({ title, description: '', priority: 'medium', projectId: null }).id
  one = newTask('One')
  two = newTask('Two')
})

describe('SessionStore.linkTask', () => {
  test('links a session to a task and clears it again', () => {
    const session = sessions.create({ agentId: 'debugging', title: 'Leak', origin: 'you' })

    expect(sessions.linkTask(session.id, one)).toEqual({ ok: true })
    expect(sessions.linksForTask(one)[0]?.sessionId).toBe(session.id)

    expect(sessions.linkTask(session.id, null)).toEqual({ ok: true })
    expect(sessions.linksForTask(one)).toHaveLength(0)
  })

  test('refuses a second session of the same agent on the same task', () => {
    const first = sessions.create({ agentId: 'debugging', title: 'One', origin: 'you' })
    const second = sessions.create({ agentId: 'debugging', title: 'Two', origin: 'you' })
    sessions.linkTask(first.id, one)

    const result = sessions.linkTask(second.id, one)

    expect(result).toEqual({ ok: false, conflictSessionId: first.id })
  })

  test('allows a different agent on the same task', () => {
    const debugging = sessions.create({ agentId: 'debugging', title: 'One', origin: 'you' })
    const review = sessions.create({ agentId: 'review', title: 'Two', origin: 'you' })
    sessions.linkTask(debugging.id, one)

    expect(sessions.linkTask(review.id, one)).toEqual({ ok: true })
  })

  test('moves a session from one task to another', () => {
    const session = sessions.create({ agentId: 'debugging', title: 'Leak', origin: 'you' })
    sessions.linkTask(session.id, one)

    sessions.linkTask(session.id, two)

    expect(sessions.linksForTask(one)).toHaveLength(0)
    expect(sessions.linksForTask(two)[0]?.sessionId).toBe(session.id)
  })
})
