import Database from 'better-sqlite3'
import { afterEach, describe, expect, test } from 'vitest'
import { MIGRATIONS } from '@main/db/migrations'
import { migrate, openDatabase, type Db } from '@main/db'

/**
 * The progress sweep ships on by default: every install gets one, once.
 *
 * It is a migration rather than start-up code, so it runs once per database.
 * A sweep someone cancelled therefore stays cancelled.
 */

const SWEEP_MIGRATION = MIGRATIONS.length - 1

let db: Db | null = null

afterEach(() => {
  db?.close()
  db = null
})

function sweepRows(d: Db) {
  return d
    .prepare(
      "SELECT id, agent_id, interval_minutes, status, message FROM schedules WHERE target = 'agents_with_active_tasks'",
    )
    .all() as { id: string; agent_id: string; interval_minutes: number; status: string; message: string }[]
}

describe('the default progress sweep', () => {
  test('a new database starts with one active sweep, every five minutes, for the tech lead', () => {
    db = openDatabase(':memory:')

    const rows = sweepRows(db)

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      agent_id: 'tech-lead',
      interval_minutes: 5,
      status: 'active',
    })
    expect(rows[0]!.message).toContain('make progress')
  })

  test('an existing database that already has a sweep gets no second one', () => {
    db = new Database(':memory:')
    for (const sql of MIGRATIONS.slice(0, SWEEP_MIGRATION)) db.exec(sql)
    db.pragma(`user_version = ${SWEEP_MIGRATION}`)
    db.prepare(
      `INSERT INTO schedules (id, agent_id, origin_session_id, target, session_id, message,
         interval_minutes, next_run_at, status, check_sessions, created_at)
       VALUES ('mine', 'tech-lead', 's', 'agents_with_active_tasks', NULL, 'mine', 5, 0, 'active', '{}', 0)`,
    ).run()

    migrate(db)

    expect(sweepRows(db).map((r) => r.id)).toEqual(['mine'])
  })

  test('a sweep someone cancelled is not put back by the migration', () => {
    db = new Database(':memory:')
    for (const sql of MIGRATIONS.slice(0, SWEEP_MIGRATION)) db.exec(sql)
    db.pragma(`user_version = ${SWEEP_MIGRATION}`)
    db.prepare(
      `INSERT INTO schedules (id, agent_id, origin_session_id, target, session_id, message,
         interval_minutes, next_run_at, status, check_sessions, created_at)
       VALUES ('gone', 'tech-lead', 's', 'agents_with_active_tasks', NULL, 'x', 5, 0, 'cancelled', '{}', 0)`,
    ).run()

    migrate(db)

    expect(sweepRows(db).map((r) => r.id)).toEqual(['gone'])
  })

  test('its first run is five minutes after upgrade, so it is not a surprise at launch', () => {
    db = openDatabase(':memory:')
    const [row] = db.prepare("SELECT next_run_at, created_at FROM schedules WHERE target = 'agents_with_active_tasks'").all() as {
      next_run_at: number
      created_at: number
    }[]

    expect(row!.next_run_at - row!.created_at).toBeGreaterThanOrEqual(5 * 60_000 - 5_000)
    expect(row!.next_run_at - row!.created_at).toBeLessThanOrEqual(5 * 60_000 + 5_000)
  })
})
