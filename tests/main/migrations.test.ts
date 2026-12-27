import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { migrate, openDatabase } from '@main/core/db'
import { MIGRATIONS } from '@main/core/db/migrations'

let db: ReturnType<typeof openDatabase>

beforeEach(() => {
  db = openDatabase(':memory:')
})

afterEach(() => {
  db.close()
})

function version(target: ReturnType<typeof openDatabase>): number {
  return (target.pragma('user_version') as { user_version: number }[])[0]?.user_version ?? 0
}

describe('migrations', () => {
  test('a fresh database lands on the latest version', () => {
    expect(version(db)).toBe(MIGRATIONS.length)
  })

  test('running again is a no-op', () => {
    migrate(db)

    expect(version(db)).toBe(MIGRATIONS.length)
  })

  test('usage carries a total_tokens column', () => {
    const columns = (db.pragma('table_info(usage)') as { name: string }[]).map((c) => c.name)

    expect(columns).toContain('total_tokens')
  })

  test('usage persists the estimate provenance needed for stable history', () => {
    const columns = (db.pragma('table_info(usage)') as { name: string }[]).map((c) => c.name)
    expect(columns).toEqual(expect.arrayContaining(['cached_input_tokens', 'cost_type', 'model', 'rate_table_version']))
  })

  test('sessions persist the automated check-in cooldown', () => {
    const columns = (db.pragma('table_info(sessions)') as { name: string }[]).map((c) => c.name)
    expect(columns).toContain('last_nudged_at')
  })

  test('sessions persist when they were archived, NULL while active', () => {
    const columns = (db.pragma('table_info(sessions)') as { name: string }[]).map((c) => c.name)
    expect(columns).toContain('archived_at')
  })

  test('refuses a database written by a newer build', () => {
    // The loop only runs forward, so a database ahead of this build used to
    // pass straight through it: every migration skipped, no error, and the
    // first query against a column this build expects fails somewhere deep
    // in a feature. Two Roster builds sharing one ~/roster is enough to
    // produce it, which is exactly how it was found.
    db.pragma(`user_version = ${MIGRATIONS.length + 1}`)

    expect(() => migrate(db)).toThrow(/newer version of Roster/i)
  })

  test('names both versions, so the message says what to do about it', () => {
    db.pragma(`user_version = ${MIGRATIONS.length + 2}`)

    expect(() => migrate(db)).toThrow(
      new RegExp(`${MIGRATIONS.length + 2}[\\s\\S]*${MIGRATIONS.length}`),
    )
  })

  test('still accepts a database exactly at this build’s version', () => {
    // The boundary: equal is up to date, not ahead.
    expect(version(db)).toBe(MIGRATIONS.length)
    expect(() => migrate(db)).not.toThrow()
  })
})

describe('migration 2 — total tokens', () => {
  /** A database stopped at version 1, as an existing install would be. */
  function atVersion1() {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    old.exec(MIGRATIONS[0] as string)
    old.pragma('user_version = 1')
    return old
  }

  test('adds the column to a database that predates it', () => {
    const old = atVersion1()
    expect(
      (old.pragma('table_info(usage)') as { name: string }[]).map((c) => c.name),
    ).not.toContain('total_tokens')

    migrate(old)

    expect(
      (old.pragma('table_info(usage)') as { name: string }[]).map((c) => c.name),
    ).toContain('total_tokens')
    old.close()
  })

  test('backfills existing rows from input plus output', () => {
    const old = atVersion1()
    old.prepare(
      `INSERT INTO sessions (id, agent_id, title, origin, status, created_at)
       VALUES ('s1', 'debugging', 'x', 'you', 'done', 0)`,
    ).run()
    old.prepare(
      `INSERT INTO usage (session_id, input_tokens, output_tokens, cost_usd, context_used)
       VALUES ('s1', 100, 50, 0.25, 0.1)`,
    ).run()

    migrate(old)

    // The cache half of those old turns was never recorded, so this is the
    // best available figure — not the true total.
    const row = old.prepare('SELECT total_tokens FROM usage WHERE session_id = ?').get('s1')
    expect(row).toEqual({ total_tokens: 150 })
    old.close()
  })

  test('leaves a database with no usage rows alone', () => {
    const old = atVersion1()

    expect(() => migrate(old)).not.toThrow()
    expect(version(old)).toBe(MIGRATIONS.length)
    old.close()
  })
})

describe('migration 3 — the stored context fraction goes', () => {
  test('usage no longer carries context_used', () => {
    const columns = (db.pragma('table_info(usage)') as { name: string }[]).map((c) => c.name)

    // It was computed at turn time, so it went stale whenever an agent's
    // model changed, and it could not express "unknown model" at all.
    expect(columns).not.toContain('context_used')
  })

  test('drops it from a database that still has it', () => {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    old.exec(MIGRATIONS[0] as string)
    old.exec(MIGRATIONS[1] as string)
    old.pragma('user_version = 2')
    old.prepare(
      `INSERT INTO sessions (id, agent_id, title, origin, status, created_at)
       VALUES ('s1', 'debugging', 'x', 'you', 'done', 0)`,
    ).run()
    old.prepare(
      `INSERT INTO usage (session_id, input_tokens, output_tokens, total_tokens, cost_usd, context_used)
       VALUES ('s1', 100, 50, 150, 0.25, 0.58)`,
    ).run()

    migrate(old)

    const columns = (old.pragma('table_info(usage)') as { name: string }[]).map((c) => c.name)
    expect(columns).not.toContain('context_used')
    // The rest of the row survives the drop.
    expect(old.prepare('SELECT total_tokens, cost_usd FROM usage').get()).toEqual({
      total_tokens: 150,
      cost_usd: 0.25,
    })
    old.close()
  })
})

describe('migration 4 — the task board', () => {
  /** A database stopped at version 3, as an existing install would be. */
  function atVersion3(): ReturnType<typeof openDatabase> {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    for (let i = 0; i < 3; i += 1) old.exec(MIGRATIONS[i] as string)
    old.pragma('user_version = 3')
    return old
  }

  test('adds the three board tables and the key counter', () => {
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string
      }[]
    ).map((row) => row.name)

    expect(names).toContain('projects')
    expect(names).toContain('tasks')
    expect(names).toContain('task_comments')
    expect(names).toContain('counters')
  })

  test('gives sessions a project column', () => {
    const columns = (db.pragma('table_info(sessions)') as { name: string }[]).map((c) => c.name)

    expect(columns).toContain('project_id')
  })

  test('an existing install keeps its sessions, with no project yet', () => {
    const old = atVersion3()
    old.prepare(
      `INSERT INTO sessions (id, agent_id, title, origin, status, created_at)
       VALUES ('s1', 'debugging', 'Session leak on 504', 'you', 'done', 17)`,
    ).run()

    migrate(old)

    expect(old.prepare('SELECT id, title, project_id FROM sessions').get()).toEqual({
      id: 's1',
      title: 'Session leak on 504',
      project_id: null,
    })
    old.close()
  })

  test('a task refuses a status the board has no column for', () => {
    expect(() =>
      db
        .prepare(
          `INSERT INTO tasks (id, title, status, priority, labels, created_at, updated_at)
           VALUES ('ROS-1', 'x', 'blocked', 'medium', '[]', 0, 0)`,
        )
        .run(),
    ).toThrow()
  })

  test('deleting a project leaves its tasks behind, without a project', () => {
    db.prepare(
      `INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'P', 'a', 0)`,
    ).run()
    db.prepare(
      `INSERT INTO tasks (id, title, status, priority, project_id, labels, created_at, updated_at)
       VALUES ('ROS-1', 'x', 'todo', 'medium', 'p1', '[]', 0, 0)`,
    ).run()

    db.prepare("DELETE FROM projects WHERE id = 'p1'").run()

    expect(db.prepare('SELECT project_id FROM tasks').get()).toEqual({ project_id: null })
  })

  test('deleting a task takes its thread with it', () => {
    db.prepare(
      `INSERT INTO tasks (id, title, status, priority, labels, created_at, updated_at)
       VALUES ('ROS-1', 'x', 'todo', 'medium', '[]', 0, 0)`,
    ).run()
    db.prepare(
      `INSERT INTO task_comments (id, task_id, author, tone, text, created_at)
       VALUES ('c1', 'ROS-1', 'you', 'you', 'hi', 0)`,
    ).run()

    db.prepare("DELETE FROM tasks WHERE id = 'ROS-1'").run()

    expect(db.prepare('SELECT COUNT(*) AS n FROM task_comments').get()).toEqual({ n: 0 })
  })
})

describe('migration 5 — backlog becomes a status', () => {
  /** A database stopped at version 4, as an existing install would be. */
  function atVersion4() {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    for (let i = 0; i < 4; i += 1) old.exec(MIGRATIONS[i] as string)
    old.pragma('user_version = 4')
    return old
  }

  /** A task, its project, and a thread holding both kinds of comment. */
  function seed(target: ReturnType<typeof atVersion4>) {
    target
      .prepare(
        "INSERT INTO projects (id, name, color, description, created_at)" +
          " VALUES ('p1', 'API reliability', '#7c5cff', 'x', 0)",
      )
      .run()
    target
      .prepare(
        'INSERT INTO tasks (id, title, description, status, priority, assignee_id,' +
          ' project_id, labels, created_at, updated_at)' +
          " VALUES ('ROS-1', 'Fix pool leak', 'body', 'in_review', 'high', 'debugging'," +
          " 'p1', '[\"bug\"]', 11, 22)",
      )
      .run()
    target
      .prepare(
        'INSERT INTO task_comments (id, task_id, author, tone, text, is_system, created_at)' +
          " VALUES ('c1', 'ROS-1', 'You', 'you', 'a note', 0, 0)",
      )
      .run()
    target
      .prepare(
        'INSERT INTO task_comments (id, task_id, author, tone, text, is_system, created_at)' +
          " VALUES ('c2', 'ROS-1', 'You', 'you', 'You moved this to In Review.', 1, 1)",
      )
      .run()
  }

  const fileTo = (target: ReturnType<typeof atVersion4>, id: string) =>
    target
      .prepare(
        'INSERT INTO tasks (id, title, status, priority, labels, created_at, updated_at)' +
          ` VALUES ('${id}', 'idea', 'backlog', 'low', '[]', 0, 0)`,
      )
      .run()

  test('a task can be filed to the backlog, which version 4 refused', () => {
    const old = atVersion4()
    expect(() => fileTo(old, 'ROS-1')).toThrow()

    migrate(old)

    expect(() => fileTo(old, 'ROS-2')).not.toThrow()
    old.close()
  })

  test('keeps every comment and History line', () => {
    // The regression this exists for: widening the CHECK means rebuilding
    // tasks, and dropping it fires task_comments' ON DELETE CASCADE — which
    // would silently take every thread in the database with it.
    const old = atVersion4()
    seed(old)

    migrate(old)

    expect(
      old.prepare('SELECT id, text, is_system FROM task_comments ORDER BY created_at').all(),
    ).toEqual([
      { id: 'c1', text: 'a note', is_system: 0 },
      { id: 'c2', text: 'You moved this to In Review.', is_system: 1 },
    ])
    old.close()
  })

  test('carries every column of the task across untouched', () => {
    const old = atVersion4()
    seed(old)

    migrate(old)

    expect(old.prepare('SELECT * FROM tasks').get()).toEqual({
      id: 'ROS-1',
      title: 'Fix pool leak',
      description: 'body',
      status: 'in_review',
      priority: 'high',
      assignee_id: 'debugging',
      project_id: 'p1',
      labels: '["bug"]',
      created_at: 11,
      updated_at: 22,
      // Migration 6 adds this; a task that predates it came from nowhere.
      notion_page_id: null,
    })
    old.close()
  })

  test('leaves the rebuilt tables sound, with their indexes and foreign keys', () => {
    const old = atVersion4()
    seed(old)

    migrate(old)

    expect(old.pragma('foreign_key_check')).toEqual([])
    expect(old.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])

    const indexes = (old.pragma('index_list(tasks)') as { name: string }[]).map((i) => i.name)
    expect(indexes).toContain('ix_tasks_status')
    expect(indexes).toContain('ix_tasks_project')

    // The child has to point at the new tasks table, not the one renamed
    // aside during the rebuild.
    expect(old.pragma('foreign_key_list(task_comments)')).toMatchObject([{ table: 'tasks' }])
    old.close()
  })

  test('a thread still follows its task to the grave afterwards', () => {
    const old = atVersion4()
    seed(old)
    migrate(old)

    old.prepare("DELETE FROM tasks WHERE id = 'ROS-1'").run()

    // Rebuilding must not have quietly dropped the cascade on the way.
    expect(old.prepare('SELECT COUNT(*) AS n FROM task_comments').get()).toEqual({ n: 0 })
    old.close()
  })

  test('leaves a database with no tasks alone', () => {
    const old = atVersion4()

    expect(() => migrate(old)).not.toThrow()
    expect(version(old)).toBe(MIGRATIONS.length)
    old.close()
  })
})

describe('migration 6 — tasks remember the Notion page they came from', () => {
  /** A database stopped at version 5, as an install from before this would be. */
  function atVersion5() {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    for (let i = 0; i < 5; i += 1) old.exec(MIGRATIONS[i] as string)
    old.pragma('user_version = 5')
    return old
  }

  const insert = (target: ReturnType<typeof atVersion5>, id: string, page?: string) =>
    target
      .prepare(
        'INSERT INTO tasks (id, title, status, priority, labels, created_at, updated_at' +
          (page === undefined ? '' : ', notion_page_id') +
          `) VALUES ('${id}', 'x', 'todo', 'medium', '[]', 0, 0` +
          (page === undefined ? '' : `, '${page}'`) +
          ')',
      )
      .run()

  test('adds the column to a database that predates it', () => {
    const old = atVersion5()
    const before = (old.pragma('table_info(tasks)') as { name: string }[]).map((c) => c.name)
    expect(before).not.toContain('notion_page_id')

    migrate(old)

    expect((old.pragma('table_info(tasks)') as { name: string }[]).map((c) => c.name)).toContain(
      'notion_page_id',
    )
    old.close()
  })

  test('a task that predates the column simply came from nowhere', () => {
    const old = atVersion5()
    insert(old, 'ROS-1')

    migrate(old)

    expect(old.prepare('SELECT notion_page_id FROM tasks').get()).toEqual({
      notion_page_id: null,
    })
    old.close()
  })

  test('one Notion page cannot become two tasks', () => {
    const old = atVersion5()
    migrate(old)
    insert(old, 'ROS-1', 'page-abc')

    // Without this, a second import would deal every page another task and
    // another key.
    expect(() => insert(old, 'ROS-2', 'page-abc')).toThrow()
    old.close()
  })

  test('but any number of tasks can have come from nowhere', () => {
    const old = atVersion5()
    migrate(old)

    // A partial index: the uniqueness applies to page ids, not to nulls, or
    // the second hand-made task would be rejected.
    insert(old, 'ROS-1')
    expect(() => insert(old, 'ROS-2')).not.toThrow()
    old.close()
  })

  test('a connection survives the project it was filed under being deleted', () => {
    const old = atVersion5()
    migrate(old)
    old.prepare(
      "INSERT INTO projects (id, name, color, description, created_at)" +
        " VALUES ('p1', 'API', '#fff', '', 0)",
    ).run()
    old.prepare(
      'INSERT INTO notion_connections' +
        ' (id, name, database_id, data_source_id, mapping, project_id, created_at)' +
        " VALUES ('c1', 'Tasks', 'db', 'ds', '{}', 'p1', 0)",
    ).run()

    old.prepare("DELETE FROM projects WHERE id = 'p1'").run()

    // Detached, not deleted — the same call projects already make for tasks.
    expect(old.prepare('SELECT project_id FROM notion_connections').get()).toEqual({
      project_id: null,
    })
    old.close()
  })
})

describe('migration 16 — the Notion status map', () => {
  test('gives the map a home without touching what was imported before', () => {
    const columns = (db.pragma('table_info(notion_settings)') as { name: string }[]).map((c) => c.name)

    expect(columns).toEqual(expect.arrayContaining(['id', 'status_map']))
    // The retired per-database connections are left alone: they still carry
    // the page ids of anything imported before this.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'notion_connections'").get()).toBeTruthy()
  })

  test('holds one row only, so there is one answer for the workspace', () => {
    db.prepare("INSERT INTO notion_settings (id, status_map) VALUES (1, '{}')").run()

    expect(() => db.prepare("INSERT INTO notion_settings (id, status_map) VALUES (2, '{}')").run()).toThrow()
  })
})

describe('migration 7 — a project can be archived instead of destroyed', () => {
  /** A database stopped at version 6, as an install from before this would be. */
  function atVersion6() {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    for (let i = 0; i < 6; i += 1) old.exec(MIGRATIONS[i] as string)
    old.pragma('user_version = 6')
    return old
  }

  const insertProject = (target: ReturnType<typeof atVersion6>, id: string) =>
    target
      .prepare(
        'INSERT INTO projects (id, name, color, description, created_at)' +
          ` VALUES ('${id}', 'API reliability', '#7c5cff', 'x', 7)`,
      )
      .run()

  test('adds the column to a database that predates it', () => {
    const old = atVersion6()
    expect(
      (old.pragma('table_info(projects)') as { name: string }[]).map((c) => c.name),
    ).not.toContain('archived_at')

    migrate(old)

    expect(
      (old.pragma('table_info(projects)') as { name: string }[]).map((c) => c.name),
    ).toContain('archived_at')
    old.close()
  })

  test('every project that predates the column is active', () => {
    const old = atVersion6()
    insertProject(old, 'p1')

    migrate(old)

    // NULL means active. An existing install must not wake up with its
    // projects put away.
    expect(old.prepare('SELECT name, archived_at FROM projects').get()).toEqual({
      name: 'API reliability',
      archived_at: null,
    })
    old.close()
  })

  test('archiving a project keeps the tasks filed under it', () => {
    const old = atVersion6()
    migrate(old)
    insertProject(old, 'p1')
    old.prepare(
      'INSERT INTO tasks (id, title, status, priority, project_id, labels, created_at, updated_at)' +
        " VALUES ('ROS-1', 'x', 'todo', 'medium', 'p1', '[]', 0, 0)",
    ).run()

    old.prepare("UPDATE projects SET archived_at = 99 WHERE id = 'p1'").run()

    // An archive that lost the work it grouped would be a delete with extra
    // steps: the row stays, and everything keeps pointing at it.
    expect(old.prepare('SELECT project_id FROM tasks').get()).toEqual({ project_id: 'p1' })
    expect(old.prepare('SELECT archived_at FROM projects').get()).toEqual({ archived_at: 99 })
    old.close()
  })
})

describe('migration 8 — plans', () => {
  /** A database stopped at version 7, as an existing install would be. */
  function atVersion7() {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    for (const step of MIGRATIONS.slice(0, 7)) old.exec(step)
    old.pragma('user_version = 7')
    return old
  }

  function insertSession(target: Database.Database, id: string): void {
    target
      .prepare(
        'INSERT INTO sessions (id, agent_id, title, origin, status, created_at)' +
          " VALUES (?, 'debugging', 'Work', 'you', 'idle', 0)",
      )
      .run(id)
  }

  function insertPlan(target: Database.Database, id: string, sessionId: string): void {
    target
      .prepare(
        'INSERT INTO plans (id, session_id, agent_id, title, status, version, created_at, updated_at)' +
          " VALUES (?, ?, 'debugging', 'Do it', 'draft', 1, 0, 0)",
      )
      .run(id, sessionId)
  }

  test('adds the tables to a database that predates them', () => {
    const old = atVersion7()
    const before = (old.pragma('table_list') as { name: string }[]).map((t) => t.name)
    expect(before).not.toContain('plans')

    migrate(old)

    const after = (old.pragma('table_list') as { name: string }[]).map((t) => t.name)
    expect(after).toContain('plans')
    expect(after).toContain('plan_comments')
    old.close()
  })

  test('a plan keeps only metadata — the body is a file, not a column', () => {
    const old = atVersion7()
    migrate(old)

    const columns = (old.pragma('table_info(plans)') as { name: string }[]).map((c) => c.name)
    expect(columns).toEqual([
      'id',
      'session_id',
      'agent_id',
      'title',
      'status',
      'version',
      'branch',
      'pr_url',
      'created_at',
      'updated_at',
    ])
    old.close()
  })

  test('refuses a status outside the four the feature has', () => {
    const old = atVersion7()
    migrate(old)
    insertSession(old, 's1')

    expect(() =>
      old
        .prepare(
          'INSERT INTO plans (id, session_id, agent_id, title, status, version, created_at, updated_at)' +
            " VALUES ('p1', 's1', 'debugging', 'Do it', 'archived', 1, 0, 0)",
        )
        .run(),
    ).toThrow(/CHECK/)
    old.close()
  })

  test('losing the session takes its plans and their thread with it', () => {
    const old = atVersion7()
    migrate(old)
    insertSession(old, 's1')
    insertPlan(old, 'p1', 's1')
    old
      .prepare(
        'INSERT INTO plan_comments (id, plan_id, author, tone, text, version, created_at)' +
          " VALUES ('c1', 'p1', 'You', 'you', 'change section 3', 1, 0)",
      )
      .run()

    // A plan with no session is a document about a conversation that no
    // longer exists; the thread goes with it.
    old.prepare("DELETE FROM sessions WHERE id = 's1'").run()

    expect(old.prepare('SELECT COUNT(*) AS n FROM plans').get()).toEqual({ n: 0 })
    expect(old.prepare('SELECT COUNT(*) AS n FROM plan_comments').get()).toEqual({ n: 0 })
    old.close()
  })
})

describe('migration 9 — quoting a plan in a comment', () => {
  /** A database stopped at version 8, as an install on the last build would be. */
  function atVersion8() {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    for (const step of MIGRATIONS.slice(0, 8)) old.exec(step)
    old.pragma('user_version = 8')
    return old
  }

  function seedComment(target: Database.Database): void {
    target
      .prepare(
        'INSERT INTO sessions (id, agent_id, title, origin, status, created_at)' +
          " VALUES ('s1', 'debugging', 'Work', 'you', 'idle', 0)",
      )
      .run()
    target
      .prepare(
        'INSERT INTO plans (id, session_id, agent_id, title, status, version, created_at, updated_at)' +
          " VALUES ('p1', 's1', 'debugging', 'Do it', 'draft', 1, 0, 0)",
      )
      .run()
    target
      .prepare(
        'INSERT INTO plan_comments (id, plan_id, author, tone, text, version, created_at)' +
          " VALUES ('c1', 'p1', 'You', 'you', 'change section 3', 1, 0)",
      )
      .run()
  }

  test('adds the column to a database that predates it', () => {
    const old = atVersion8()
    expect(
      (old.pragma('table_info(plan_comments)') as { name: string }[]).map((c) => c.name),
    ).not.toContain('quote')

    migrate(old)

    expect(
      (old.pragma('table_info(plan_comments)') as { name: string }[]).map((c) => c.name),
    ).toContain('quote')
    old.close()
  })

  test('a note written before this reads as a note about the whole plan', () => {
    const old = atVersion8()
    seedComment(old)

    migrate(old)

    // NULL means "no passage": the note stands, it simply points at nothing
    // in particular, which is what it always did.
    expect(old.prepare('SELECT text, quote FROM plan_comments').get()).toEqual({
      text: 'change section 3',
      quote: null,
    })
    old.close()
  })
})

describe('migration 10 — a session can be attached to a task', () => {
  /** A database stopped at version 9, as an install from before this would be. */
  function atVersion9() {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    for (let i = 0; i < 9; i += 1) old.exec(MIGRATIONS[i] as string)
    old.pragma('user_version = 9')
    return old
  }

  const insertTask = (target: ReturnType<typeof atVersion9>, id: string) =>
    target
      .prepare(
        'INSERT INTO tasks (id, title, status, priority, labels, created_at, updated_at)' +
          ` VALUES ('${id}', 'Fix pool leak', 'todo', 'medium', '[]', 0, 0)`,
      )
      .run()

  const insertSession = (
    target: ReturnType<typeof atVersion9>,
    id: string,
    agent: string,
    task: string | null,
  ) =>
    target
      .prepare(
        `INSERT INTO sessions (id, agent_id, title, origin, status, created_at, task_id)
         VALUES (?, ?, 'x', 'you', 'idle', 0, ?)`,
      )
      .run(id, agent, task)

  test('adds the column to a database that predates it', () => {
    const old = atVersion9()
    expect(
      (old.pragma('table_info(sessions)') as { name: string }[]).map((c) => c.name),
    ).not.toContain('task_id')

    migrate(old)

    expect(
      (old.pragma('table_info(sessions)') as { name: string }[]).map((c) => c.name),
    ).toContain('task_id')
    old.close()
  })

  test('a session that predates the column is attached to nothing', () => {
    const old = atVersion9()
    old.prepare(
      `INSERT INTO sessions (id, agent_id, title, origin, status, created_at)
       VALUES ('s1', 'debugging', 'Session leak on 504', 'you', 'done', 17)`,
    ).run()

    migrate(old)

    expect(old.prepare('SELECT title, task_id FROM sessions').get()).toEqual({
      title: 'Session leak on 504',
      task_id: null,
    })
    old.close()
  })

  test('one agent cannot hold two sessions on the same task', () => {
    const old = atVersion9()
    migrate(old)
    insertTask(old, 'ROS-1')
    insertSession(old, 's1', 'debugging', 'ROS-1')

    // The invariant is the database's, not the coordinator's — two
    // dispatches racing must not produce two sessions for one pair.
    expect(() => insertSession(old, 's2', 'debugging', 'ROS-1')).toThrow()
    old.close()
  })

  test('but two agents can each hold one on the same task', () => {
    const old = atVersion9()
    migrate(old)
    insertTask(old, 'ROS-1')
    insertSession(old, 's1', 'debugging', 'ROS-1')

    expect(() => insertSession(old, 's2', 'review', 'ROS-1')).not.toThrow()
    old.close()
  })

  test('and any number of sessions are attached to no task at all', () => {
    const old = atVersion9()
    migrate(old)

    // A partial index: uniqueness applies to attached sessions, or the
    // second ordinary session would be rejected.
    insertSession(old, 's1', 'debugging', null)
    expect(() => insertSession(old, 's2', 'debugging', null)).not.toThrow()
    old.close()
  })

  test('deleting a task detaches its sessions rather than destroying them', () => {
    const old = atVersion9()
    migrate(old)
    insertTask(old, 'ROS-1')
    insertSession(old, 's1', 'debugging', 'ROS-1')

    old.prepare("DELETE FROM tasks WHERE id = 'ROS-1'").run()

    // Those turns cost money and their usage rows feed the Spend screen.
    // The task goes; the transcript survives, unattached.
    expect(old.prepare('SELECT id, task_id FROM sessions').get()).toEqual({
      id: 's1',
      task_id: null,
    })
    old.close()
  })
})

describe('migration 11 — a session can be given a name', () => {
  /** A database stopped at version 10, as an install from before this would be. */
  function atVersion10() {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    for (let i = 0; i < 10; i += 1) old.exec(MIGRATIONS[i] as string)
    old.pragma('user_version = 10')
    return old
  }

  test('adds the column to a database that predates it', () => {
    const old = atVersion10()
    expect(
      (old.pragma('table_info(sessions)') as { name: string }[]).map((c) => c.name),
    ).not.toContain('name')

    migrate(old)

    expect(
      (old.pragma('table_info(sessions)') as { name: string }[]).map((c) => c.name),
    ).toContain('name')
    old.close()
  })

  test('every session that predates the column is simply unnamed', () => {
    const old = atVersion10()
    old.prepare(
      `INSERT INTO sessions (id, agent_id, title, origin, status, created_at)
       VALUES ('s1', 'debugging', 'Session leak on 504', 'you', 'done', 17)`,
    ).run()

    migrate(old)

    // NULL means unnamed, and the title it has always shown carries on
    // labelling it. An existing install must not wake up to a wall of
    // blank tabs.
    expect(old.prepare('SELECT title, name FROM sessions').get()).toEqual({
      title: 'Session leak on 504',
      name: null,
    })
    old.close()
  })

  test('naming one leaves the title it was created with alone', () => {
    const old = atVersion10()
    migrate(old)
    old.prepare(
      `INSERT INTO sessions (id, agent_id, title, origin, status, created_at)
       VALUES ('s1', 'debugging', 'New session', 'you', 'idle', 0)`,
    ).run()

    old.prepare("UPDATE sessions SET name = 'Pool leak on 504' WHERE id = 's1'").run()

    // Two separate facts: what opened the session, and what you call it.
    expect(old.prepare('SELECT title, name FROM sessions').get()).toEqual({
      title: 'New session',
      name: 'Pool leak on 504',
    })
    old.close()
  })
})

describe('migration 19 — a plan can be closed', () => {
  /** A database stopped at version 18, as an install on the last build would be. */
  function atVersion18() {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    for (const step of MIGRATIONS.slice(0, 18)) old.exec(step)
    old.pragma('user_version = 18')
    return old
  }

  /** A plan that has got as far as a pull request, and its thread. */
  function seed(target: Database.Database): void {
    target
      .prepare(
        'INSERT INTO sessions (id, agent_id, title, origin, status, created_at)' +
          " VALUES ('s1', 'debugging', 'Work', 'you', 'idle', 0)",
      )
      .run()
    target
      .prepare(
        'INSERT INTO plans (id, session_id, agent_id, title, status, version, branch,' +
          ' pr_url, created_at, updated_at)' +
          " VALUES ('p1', 's1', 'debugging', 'Archive projects', 'in_review', 3," +
          " 'roster/plan-p1-archive', 'https://github.com/o/r/pull/31', 11, 22)",
      )
      .run()
    target
      .prepare(
        'INSERT INTO plan_comments (id, plan_id, author, tone, text, version, created_at, quote)' +
          " VALUES ('c1', 'p1', 'You', 'you', 'change section 3', 1, 0, 'Archiving keeps the row.')",
      )
      .run()
  }

  const close = (target: Database.Database) =>
    target
      .prepare(
        'INSERT INTO plans (id, session_id, agent_id, title, status, version, created_at, updated_at)' +
          " VALUES ('p2', 's1', 'debugging', 'Second go', 'closed', 1, 0, 0)",
      )
      .run()

  test('accepts a status version 18 refused', () => {
    const old = atVersion18()
    seed(old)
    expect(() => close(old)).toThrow(/CHECK/)

    migrate(old)

    expect(() => close(old)).not.toThrow()
    old.close()
  })

  test('carries every column of the plan across untouched', () => {
    const old = atVersion18()
    seed(old)

    migrate(old)

    expect(old.prepare('SELECT * FROM plans').get()).toEqual({
      id: 'p1',
      session_id: 's1',
      agent_id: 'debugging',
      title: 'Archive projects',
      status: 'in_review',
      version: 3,
      branch: 'roster/plan-p1-archive',
      pr_url: 'https://github.com/o/r/pull/31',
      created_at: 11,
      updated_at: 22,
    })
    old.close()
  })

  test('keeps every note, and the passage each one was written about', () => {
    // The regression this exists for: widening the CHECK means rebuilding
    // plans, and dropping the scrap table fires plan_comments' ON DELETE
    // CASCADE — which would silently take every plan thread with it.
    const old = atVersion18()
    seed(old)

    migrate(old)

    expect(old.prepare('SELECT id, text, quote FROM plan_comments').get()).toEqual({
      id: 'c1',
      text: 'change section 3',
      quote: 'Archiving keeps the row.',
    })
    old.close()
  })

  test('leaves the rebuilt tables sound, with their indexes and foreign keys', () => {
    const old = atVersion18()
    seed(old)

    migrate(old)

    expect(old.pragma('foreign_key_check')).toEqual([])
    expect(old.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
    expect(
      (old.pragma('index_list(plans)') as { name: string }[]).map((i) => i.name),
    ).toContain('ix_plans_session')
    // The child has to point at the new plans table, not the one renamed
    // aside during the rebuild.
    expect(old.pragma('foreign_key_list(plan_comments)')).toMatchObject([{ table: 'plans' }])
    old.close()
  })

  test('a thread still follows its plan to the grave afterwards', () => {
    const old = atVersion18()
    seed(old)
    migrate(old)

    old.prepare("DELETE FROM sessions WHERE id = 's1'").run()

    expect(old.prepare('SELECT COUNT(*) AS n FROM plans').get()).toEqual({ n: 0 })
    expect(old.prepare('SELECT COUNT(*) AS n FROM plan_comments').get()).toEqual({ n: 0 })
    old.close()
  })

  test('leaves a database with no plans alone', () => {
    const old = atVersion18()

    expect(() => migrate(old)).not.toThrow()
    expect(version(old)).toBe(MIGRATIONS.length)
    old.close()
  })
})

describe('migration 21 — a task can be archived', () => {
  /** A database stopped at version 20, with a task that has a thread and a linked session. */
  function atVersion20() {
    const old = new Database(':memory:')
    old.pragma('foreign_keys = ON')
    for (let i = 0; i < 20; i += 1) old.exec(MIGRATIONS[i] as string)
    old.pragma('user_version = 20')
    old.prepare(
      "INSERT INTO projects (id, name, color, description, created_at) VALUES ('p1', 'API', '#7c5cff', '', 0)",
    ).run()
    old.prepare(
      "INSERT INTO tasks (id, title, description, status, priority, assignee_id, project_id, labels, created_at, updated_at, notion_page_id)" +
        " VALUES ('ROS-1', 'Fix pool leak', 'body', 'in_review', 'high', 'debugging', 'p1', '[]', 11, 22, 'page-1')",
    ).run()
    old.prepare(
      "INSERT INTO task_comments (id, task_id, author, tone, text, is_system, created_at)" +
        " VALUES ('c1', 'ROS-1', 'You', 'you', 'a note', 0, 0), ('c2', 'ROS-1', 'You', 'you', 'You moved this', 1, 1)",
    ).run()
    old.prepare(
      "INSERT INTO sessions (id, agent_id, title, origin, status, created_at, task_id)" +
        " VALUES ('s1', 'debugging', 'work', 'you', 'idle', 0, 'ROS-1')",
    ).run()
    return old
  }

  test('a task can be archived, which version 20 refused', () => {
    const old = atVersion20()
    expect(() =>
      old.prepare("UPDATE tasks SET status = 'archived' WHERE id = 'ROS-1'").run(),
    ).toThrow()

    migrate(old)

    expect(() =>
      old.prepare("UPDATE tasks SET status = 'archived' WHERE id = 'ROS-1'").run(),
    ).not.toThrow()
    old.close()
  })

  test('keeps every comment, the Notion link, and the session attached to the task', () => {
    // The rebuild that widens the CHECK drops tasks, which would cascade into
    // task_comments and null out sessions.task_id. Each must survive it.
    const old = atVersion20()

    migrate(old)

    expect(
      old.prepare('SELECT id, text FROM task_comments ORDER BY created_at').all(),
    ).toEqual([
      { id: 'c1', text: 'a note' },
      { id: 'c2', text: 'You moved this' },
    ])
    expect(old.prepare('SELECT notion_page_id FROM tasks WHERE id = ?').get('ROS-1')).toEqual({
      notion_page_id: 'page-1',
    })
    expect(old.prepare('SELECT task_id FROM sessions WHERE id = ?').get('s1')).toEqual({
      task_id: 'ROS-1',
    })
    old.close()
  })
})
