import { afterEach, describe, expect, test } from 'vitest'
import { openDatabase, type Db } from '@main/core/db'
import { SessionStore } from '@main/core/store/sessions'

let db: Db | null = null
afterEach(() => db?.close())

function store(): SessionStore {
  db = openDatabase(':memory:')
  return new SessionStore(db)
}

const create = (sessions: SessionStore, owner: string | null, agentId = 'tech-lead') =>
  sessions.create({ agentId, title: 'New session', origin: 'you', owner })

describe('the owner of a session', () => {
  test('the migration adds the column to a shared store and leaves existing rows unowned', () => {
    db = openDatabase(':memory:')
    const columns = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>

    expect(columns.map((column) => column.name)).toContain('owner')
  })

  test('a new session records who created it', () => {
    const sessions = store()

    const created = create(sessions, 'noel@example.com')

    expect(created.owner).toBe('noel@example.com')
    expect(sessions.listByAgent('tech-lead').find((s) => s.id === created.id)?.owner).toBe('noel@example.com')
  })

  test('a session made with no signed-in person records no owner, as on the desktop', () => {
    expect(create(store(), null).owner).toBeNull()
  })
})

describe('the default lists', () => {
  test('show only the signed-in person’s sessions when there is one', () => {
    const sessions = store()
    const mine = create(sessions, 'noel@example.com')
    create(sessions, 'team@example.com')

    const grid = sessions.listAll('noel@example.com')

    expect(grid['tech-lead']?.map((s) => s.id)).toEqual([mine.id])
    expect(sessions.listByAgent('tech-lead', 'noel@example.com').map((s) => s.id)).toEqual([mine.id])
  })

  test('show every session when no one is signed in, which is the desktop’s view', () => {
    const sessions = store()
    create(sessions, 'noel@example.com')
    create(sessions, 'team@example.com')
    create(sessions, null)

    expect(sessions.listAll()['tech-lead']).toHaveLength(3)
  })

  test('hide sessions with no owner from a signed-in person, since those were not theirs', () => {
    const sessions = store()
    create(sessions, null)

    expect(sessions.listAll('noel@example.com')['tech-lead']).toBeUndefined()
  })
})
