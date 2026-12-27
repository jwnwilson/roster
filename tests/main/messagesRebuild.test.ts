import Database from 'better-sqlite3'
import { afterEach, describe, expect, test } from 'vitest'
import { MIGRATIONS } from '@main/core/db/migrations'
import { migrate } from '@main/core/db'
import { SessionStore } from '@main/core/store/sessions'

/**
 * The schedule migrations, applied to a database that already holds messages.
 *
 * The messages table is rebuilt to admit the new kind, so the one thing that
 * must hold is that every existing row survives it, in order.
 */

const SCHEDULE_MIGRATIONS_START = 22 // index of the first migration this change adds

let db: Database.Database | null = null

afterEach(() => {
  db?.close()
  db = null
})

describe('schedule migrations on an existing database', () => {
  test('existing messages survive the rebuild, and the schedule kind is accepted afterwards', () => {
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    expect(MIGRATIONS[SCHEDULE_MIGRATIONS_START]).toContain('CREATE TABLE schedules')
    // The database as it was before this change: every migration up to it.
    for (const sql of MIGRATIONS.slice(0, SCHEDULE_MIGRATIONS_START)) db.exec(sql)
    db.pragma(`user_version = ${SCHEDULE_MIGRATIONS_START}`)

    const sessions = new SessionStore(db)
    // The session as this schema stored it. The store now also writes the owner
    // column, which a later migration adds, so the row is written directly.
    db.prepare("INSERT INTO sessions (id, agent_id, title, origin, status, created_at) VALUES ('before-session', 'dev', 'before', 'you', 'idle', ?)").run(Date.now())
    const session = { id: 'before-session' }
    for (const text of ['first', 'second', 'third']) {
      sessions.append({
        sessionId: session.id,
        kind: 'text',
        role: 'user',
        who: 'you',
        text,
      } as never)
    }
    const before = sessions.messages(session.id).map((m) => (m.kind === 'text' ? m.text : ''))
    expect(before).toEqual(['first', 'second', 'third'])

    migrate(db)

    const [version] = db.pragma('user_version') as { user_version: number }[]
    expect(version!.user_version).toBe(MIGRATIONS.length)
    expect(sessions.messages(session.id).map((m) => (m.kind === 'text' ? m.text : ''))).toEqual(before)

    sessions.append({
      sessionId: session.id,
      kind: 'schedule',
      event: 'sent',
      scheduleId: 'sch-1',
      text: 'Run 1',
    } as never)
    const kinds = sessions.messages(session.id).map((m) => m.kind)
    expect(kinds).toEqual(['text', 'text', 'text', 'schedule'])
  })
})
