/**
 * Ordered, append-only migrations. Never edit a shipped entry — add a new one.
 * `user_version` tracks how many have run.
 */
export const MIGRATIONS: readonly string[] = [
  // 1 — sessions, messages, approvals, usage
  `
  CREATE TABLE sessions (
    id                TEXT PRIMARY KEY,
    agent_id          TEXT NOT NULL,
    title             TEXT NOT NULL,
    origin            TEXT NOT NULL CHECK (origin IN ('you', 'agent')),
    from_agent_id     TEXT,
    from_session_id   TEXT,
    from_label        TEXT,
    status            TEXT NOT NULL,
    runner_session_id TEXT,
    created_at        INTEGER NOT NULL
  );

  CREATE INDEX ix_sessions_agent ON sessions (agent_id, created_at);

  CREATE TABLE messages (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('text', 'tool', 'spawn', 'handoff')),
    payload    TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX ix_messages_session ON messages (session_id, created_at);

  CREATE TABLE approvals (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    tool_name  TEXT NOT NULL,
    command    TEXT NOT NULL,
    status     TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );

  CREATE INDEX ix_approvals_pending ON approvals (session_id, status);

  CREATE TABLE usage (
    session_id    TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd      REAL    NOT NULL DEFAULT 0,
    context_used  REAL    NOT NULL DEFAULT 0
  );
  `,

  // 2 — total tokens, which input + output alone undercounts once a CLI
  // reports cache tokens separately. Existing rows keep their old sum; the
  // cache half of those turns was never recorded and cannot be recovered.
  `
  ALTER TABLE usage ADD COLUMN total_tokens INTEGER NOT NULL DEFAULT 0;
  UPDATE usage SET total_tokens = input_tokens + output_tokens;
  `,

  // 3 — context_used goes. It was a fraction computed when the turn ran, so
  // it went stale the moment an agent's model changed, and it could not say
  // "unknown model" at all. The renderer derives it from total_tokens and the
  // model instead, leaving one place for it to be wrong.
  `
  ALTER TABLE usage DROP COLUMN context_used;
  `,

  // 4 — the shared task board. Projects are metadata only: a name, a colour
  // and a description, referenced by tasks and sessions but owning neither.
  `
  CREATE TABLE projects (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    color       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE tasks (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL CHECK (status IN ('todo', 'in_progress', 'in_review', 'done')),
    priority    TEXT NOT NULL CHECK (priority IN ('urgent', 'high', 'medium', 'low')),
    assignee_id TEXT,
    project_id  TEXT REFERENCES projects (id) ON DELETE SET NULL,
    labels      TEXT NOT NULL DEFAULT '[]',
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  CREATE INDEX ix_tasks_status  ON tasks (status, updated_at);
  CREATE INDEX ix_tasks_project ON tasks (project_id);

  CREATE TABLE task_comments (
    id         TEXT PRIMARY KEY,
    task_id    TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    author     TEXT NOT NULL,
    tone       TEXT NOT NULL CHECK (tone IN ('you', 'agent')),
    text       TEXT NOT NULL,
    is_system  INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX ix_task_comments_task ON task_comments (task_id, created_at);

  CREATE TABLE counters (
    name  TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  );

  ALTER TABLE sessions ADD COLUMN project_id TEXT;
  `,

  // 5 — backlog becomes a fifth status. It is not a kanban column; it is
  // where work lives before anyone is ready to schedule it.
  //
  // SQLite cannot widen a CHECK, so tasks is rebuilt — and task_comments has
  // to be rebuilt alongside it. Renaming tasks aside rewrites the child's
  // REFERENCES to point at tasks_old, so a rebuild that touched only tasks
  // would leave every comment hanging off the scrap table and lose the lot
  // when it was dropped: DROP TABLE performs an implicit DELETE FROM, which
  // fires ON DELETE CASCADE. Nor can that be switched off from in here —
  // the runner holds a transaction, where foreign_keys is ignored,
  // legacy_alter_table does not prevent the rewrite, and defer_foreign_keys
  // defers checks but not actions. Rebuilding both is what keeps the thread.
  `
  ALTER TABLE tasks RENAME TO tasks_old;
  ALTER TABLE task_comments RENAME TO task_comments_old;

  CREATE TABLE tasks (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL CHECK (status IN ('backlog', 'todo', 'in_progress', 'in_review', 'done')),
    priority    TEXT NOT NULL CHECK (priority IN ('urgent', 'high', 'medium', 'low')),
    assignee_id TEXT,
    project_id  TEXT REFERENCES projects (id) ON DELETE SET NULL,
    labels      TEXT NOT NULL DEFAULT '[]',
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  INSERT INTO tasks SELECT * FROM tasks_old;

  CREATE TABLE task_comments (
    id         TEXT PRIMARY KEY,
    task_id    TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    author     TEXT NOT NULL,
    tone       TEXT NOT NULL CHECK (tone IN ('you', 'agent')),
    text       TEXT NOT NULL,
    is_system  INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  INSERT INTO task_comments SELECT * FROM task_comments_old;

  DROP TABLE task_comments_old;
  DROP TABLE tasks_old;

  CREATE INDEX ix_tasks_status       ON tasks (status, updated_at);
  CREATE INDEX ix_tasks_project      ON tasks (project_id);
  CREATE INDEX ix_task_comments_task ON task_comments (task_id, created_at);
  `,

  // 6 — tasks imported from Notion remember the page they came from, and a
  // connection remembers which data source they came out of and how its
  // properties line up with ours.
  //
  // A plain ADD COLUMN: nothing to widen, so none of migration 5's rebuild.
  // The partial index is what makes importing twice update rather than
  // duplicate — without it a second import would deal every page a second
  // task and a second key.
  `
  ALTER TABLE tasks ADD COLUMN notion_page_id TEXT;

  CREATE UNIQUE INDEX ix_tasks_notion ON tasks (notion_page_id)
    WHERE notion_page_id IS NOT NULL;

  CREATE TABLE notion_connections (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    database_id    TEXT NOT NULL,
    data_source_id TEXT NOT NULL,
    mapping        TEXT NOT NULL,
    project_id     TEXT REFERENCES projects (id) ON DELETE SET NULL,
    created_at     INTEGER NOT NULL
  );
  `,

  // 7 — a project can be put away instead of destroyed. NULL means active;
  // an epoch means the moment it was archived, which is also how the archived
  // list sorts. Its tasks and sessions keep pointing at it either way — an
  // archive that lost the work it grouped would be a delete with extra steps.
  //
  // A plain ADD COLUMN, like migration 6: nothing to widen, so none of
  // migration 5's rebuild. Every project that predates the column reads as
  // active, which is what an existing install expects to wake up to.
  `
  ALTER TABLE projects ADD COLUMN archived_at INTEGER;
  `,

  // 8 — a plan an agent proposed, kept as a document you can read and answer.
  //
  // The body is deliberately not a column: it lives at
  // ~/roster/plans/<id>/v<N>.md, because a plan is exactly the kind of thing
  // this app keeps as a file you own — greppable, diffable, and still there
  // when Roster is not running. The row holds only what has to be queryable:
  // which session made it, how far it got, and the pull request it ended in.
  //
  // Both tables hang off the session, so a session that goes takes its plans
  // and their threads with it. A plan about a conversation that no longer
  // exists is not a document, it is a leak.
  `
  CREATE TABLE plans (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    agent_id   TEXT NOT NULL,
    title      TEXT NOT NULL,
    status     TEXT NOT NULL CHECK (status IN ('draft', 'revising', 'building', 'in_review')),
    version    INTEGER NOT NULL,
    branch     TEXT,
    pr_url     TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE INDEX ix_plans_session ON plans (session_id, created_at);

  CREATE TABLE plan_comments (
    id         TEXT PRIMARY KEY,
    plan_id    TEXT NOT NULL REFERENCES plans (id) ON DELETE CASCADE,
    author     TEXT NOT NULL,
    tone       TEXT NOT NULL CHECK (tone IN ('you', 'agent')),
    text       TEXT NOT NULL,
    version    INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX ix_plan_comments_plan ON plan_comments (plan_id, created_at);
  `,

  // 9 — a note can point at the passage it is about.
  //
  // The passage is stored as the text itself rather than as an offset or a
  // line number. The agent rewrites the plan between versions, which is the
  // entire point of the review loop, and any positional anchor would be
  // pointing at the wrong words by the time it was read. A quotation still
  // means what it meant. NULL is a note about the plan as a whole.
  `
  ALTER TABLE plan_comments ADD COLUMN quote TEXT;
  `,

  // 10 — a session can be attached to a task
  //
  // Mentioning an agent in a task's thread opens a session for it. The
  // column sits beside project_id because it is the same kind of fact: what
  // this session's work is about. One session per agent per task, enforced
  // by the index rather than remembered by the caller, so two dispatches
  // racing cannot produce two.
  //
  // SET NULL rather than CASCADE: deleting a task must not destroy a
  // transcript. Those turns cost real money and their usage rows feed the
  // Spend screen. A plain ADD COLUMN carries the REFERENCES clause because
  // the default is NULL, which is the one case SQLite allows.
  `
  ALTER TABLE sessions ADD COLUMN task_id TEXT REFERENCES tasks (id) ON DELETE SET NULL;

  CREATE UNIQUE INDEX ux_sessions_task_agent
    ON sessions (task_id, agent_id) WHERE task_id IS NOT NULL;
  `,

  // 11 — a session can be given a name.
  //
  // Separate from title rather than replacing it: title is what opened the
  // session — "New session", or the brief an agent handed over with — and
  // name is what you decided to call it. Overwriting title with the name
  // would lose the handoff's own words, which are the only record of why
  // that session exists.
  //
  // NULL means unnamed, which is a state the app has to render rather than
  // an error: every session in every existing install starts here, and
  // naming is encouraged everywhere and required nowhere.
  `
  ALTER TABLE sessions ADD COLUMN name TEXT;
  `,

  // 12 — retain how each usage amount should be presented. A zero remains a
  // valid actual amount; unavailable is distinguished by cost_type.
  `
  ALTER TABLE usage ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE usage ADD COLUMN cost_type TEXT NOT NULL DEFAULT 'actual'
    CHECK (cost_type IN ('actual', 'estimated', 'unavailable'));
  ALTER TABLE usage ADD COLUMN model TEXT;
  ALTER TABLE usage ADD COLUMN rate_table_version TEXT;
  `,

  // 13 — OAuth credentials are encrypted by Electron safeStorage before they
  // reach this table. The database deliberately never contains a bearer or
  // refresh token in plaintext.
  `
  CREATE TABLE notion_auth (
    id                 INTEGER PRIMARY KEY CHECK (id = 1),
    encrypted_payload  TEXT NOT NULL,
    workspace_name     TEXT,
    updated_at         INTEGER NOT NULL
  );
  `,

  // 14 — the liveness monitor remembers when it last checked in on a task
  // session. NULL means never, including every session created before this
  // feature. The timer itself remains process-local; this timestamp is only
  // the durable cooldown that prevents restarts and overlapping checks from
  // repeatedly starting paid turns.
  `
  ALTER TABLE sessions ADD COLUMN last_nudged_at INTEGER;
  `,

  // 15 — Hosted Notion MCP uses OAuth discovery, PKCE and dynamic client
  // registration. Its encrypted material is deliberately separate from the
  // retired REST public-connection row so an old bearer token can never be
  // mistaken for an MCP credential.
  `
  CREATE TABLE notion_mcp_auth (
    id                 INTEGER PRIMARY KEY CHECK (id = 1),
    encrypted_payload  TEXT NOT NULL,
    updated_at         INTEGER NOT NULL
  );
  DELETE FROM notion_auth;
  `,

  // 16 — a Notion page is now linked one at a time by its URL, so the only
  // thing left to configure is what each Roster status is called in Notion.
  // One row, because the map is the user's answer for their workspace rather
  // than a property of any one page. The retired per-database connections are
  // left in place: they are no longer read, and dropping them would throw
  // away the page ids of anything imported before this.
  `
  CREATE TABLE notion_settings (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    status_map  TEXT NOT NULL
  );
  `,

  // 17 — a project may name the repositories its work happens in. Until now
  // the only directory in the app was `agent.cwd`, which made an agent a
  // persona *and* a place; this is the first half of separating the two.
  //
  // A child table rather than a JSON column on `projects`, because ordering,
  // uniqueness and the foreign key are all things SQLite should enforce
  // rather than a JSON.parse in the store. Position 0 is the primary — the
  // one directory a turn runs in, since spawn and node-pty each take exactly
  // one cwd and a flat set would push that choice into every call site.
  //
  // ON DELETE CASCADE, unlike `tasks.project_id`'s SET NULL: a row here is a
  // statement *about* a project and means nothing without it. It works where
  // `sessions.project_id`'s could not because the table is new — SQLite
  // cannot retrofit a foreign key onto an existing one.
  //
  // Deleting the row deletes Roster's note of the checkout, never the
  // checkout.
  `
  CREATE TABLE project_repos (
    id          TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    path        TEXT NOT NULL,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    position    INTEGER NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX ux_project_repos ON project_repos (project_id, path);
  CREATE INDEX ix_project_repos_project ON project_repos (project_id, position);
  `,

  // 18 — the directory this session's turns actually ran in, written the
  // first time one starts and never rewritten. NULL means it has not run
  // yet, which is every session that predates this column.
  //
  // A path rather than a project_repos reference, deliberately. A row id is
  // silently invalidated by reordering, editing or removing a repository and
  // by deleting the project; in each of those `codex exec resume` keeps
  // running in the directory it started in — it inherits its cwd from the
  // stored session and rejects `-C` — while the rail and the brief would
  // claim the new one. A path survives all four.
  //
  // It is a record of what happened, not a setting. That is why nothing
  // rewrites it: if the answer could move under a live session, Claude would
  // follow it and Codex would not.
  `
  ALTER TABLE sessions ADD COLUMN workspace_root TEXT;
  `,

  // 19 — a plan can be closed: abandoned because the agent proposed a newer
  // one in its place, so the two read as a history rather than as one document
  // that changed its mind.
  //
  // SQLite cannot widen a CHECK, so plans is rebuilt — and plan_comments has
  // to be rebuilt alongside it, for the same reason migration 5 rebuilt
  // task_comments with tasks: renaming plans aside rewrites the child's
  // REFERENCES to point at plans_old, and dropping that scrap table performs
  // an implicit DELETE FROM which fires ON DELETE CASCADE. Touching only
  // plans would take every thread on every plan with it.
  `
  ALTER TABLE plans RENAME TO plans_old;
  ALTER TABLE plan_comments RENAME TO plan_comments_old;

  CREATE TABLE plans (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    agent_id   TEXT NOT NULL,
    title      TEXT NOT NULL,
    status     TEXT NOT NULL
      CHECK (status IN ('draft', 'revising', 'building', 'in_review', 'closed')),
    version    INTEGER NOT NULL,
    branch     TEXT,
    pr_url     TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  INSERT INTO plans SELECT * FROM plans_old;

  CREATE TABLE plan_comments (
    id         TEXT PRIMARY KEY,
    plan_id    TEXT NOT NULL REFERENCES plans (id) ON DELETE CASCADE,
    author     TEXT NOT NULL,
    tone       TEXT NOT NULL CHECK (tone IN ('you', 'agent')),
    text       TEXT NOT NULL,
    version    INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    quote      TEXT
  );

  INSERT INTO plan_comments SELECT * FROM plan_comments_old;

  DROP TABLE plan_comments_old;
  DROP TABLE plans_old;

  CREATE INDEX ix_plans_session        ON plans (session_id, created_at);
  CREATE INDEX ix_plan_comments_plan   ON plan_comments (plan_id, created_at);
  `,

  // 20 — a session can be archived: put away out of every list and the
  // sidebar, but kept with its transcript, plans and spend, and restorable.
  // NULL means active, which is every session that predates this column.
  //
  // The timestamp rather than a boolean, following projects (migration 7): it
  // orders the archived list by when each was put away.
  `
  ALTER TABLE sessions ADD COLUMN archived_at INTEGER;
  `,
  // 21 — a task can be archived: put away off the board and out of the
  // backlog, kept with its thread, its session and its Notion link, and
  // restorable by moving it back to a column.
  //
  // SQLite cannot widen a CHECK, so tasks is rebuilt. Migration 5 did that by
  // renaming tasks aside, which is not safe now: sessions.task_id (migration
  // 10) references tasks, and a rename rewrites that reference to tasks_old,
  // so dropping the scrap table would null every session's link. Instead the
  // links are parked, the child rows are moved out of the way, tasks is
  // rebuilt under its own name, and everything is put back.
  `
  CREATE TEMP TABLE keep_comments AS
    SELECT id, task_id, author, tone, text, is_system, created_at FROM task_comments;
  CREATE TEMP TABLE keep_session_links AS
    SELECT id, task_id FROM sessions WHERE task_id IS NOT NULL;
  UPDATE sessions SET task_id = NULL WHERE task_id IS NOT NULL;

  DROP TABLE task_comments;

  CREATE TABLE tasks_next (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL
      CHECK (status IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'archived')),
    priority    TEXT NOT NULL CHECK (priority IN ('urgent', 'high', 'medium', 'low')),
    assignee_id TEXT,
    project_id  TEXT REFERENCES projects (id) ON DELETE SET NULL,
    labels      TEXT NOT NULL DEFAULT '[]',
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    notion_page_id TEXT
  );

  INSERT INTO tasks_next
    SELECT id, title, description, status, priority, assignee_id, project_id, labels,
           created_at, updated_at, notion_page_id
      FROM tasks;

  DROP TABLE tasks;
  ALTER TABLE tasks_next RENAME TO tasks;

  CREATE TABLE task_comments (
    id         TEXT PRIMARY KEY,
    task_id    TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    author     TEXT NOT NULL,
    tone       TEXT NOT NULL CHECK (tone IN ('you', 'agent')),
    text       TEXT NOT NULL,
    is_system  INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  INSERT INTO task_comments SELECT * FROM keep_comments;

  UPDATE sessions SET task_id = (
    SELECT l.task_id FROM keep_session_links l WHERE l.id = sessions.id
  ) WHERE id IN (SELECT id FROM keep_session_links);

  DROP TABLE keep_session_links;
  DROP TABLE keep_comments;

  CREATE INDEX ix_tasks_status       ON tasks (status, updated_at);
  CREATE INDEX ix_tasks_project      ON tasks (project_id);
  CREATE UNIQUE INDEX ix_tasks_notion ON tasks (notion_page_id)
    WHERE notion_page_id IS NOT NULL;
  CREATE INDEX ix_task_comments_task ON task_comments (task_id, created_at);
  `,
  // 20 — the window's occupancy at the last request, so the session rail can
  // show how full it is. Nullable: rows written before this have no figure,
  // and the rail says so rather than guessing from the turn total.
  `
  ALTER TABLE usage ADD COLUMN context_fresh   INTEGER;
  ALTER TABLE usage ADD COLUMN context_cached  INTEGER;
  ALTER TABLE usage ADD COLUMN context_output  INTEGER;
  `,
  // 23 — scheduled messages. An agent asks for a message to land later (or
  // repeatedly); the scheduler fires due rows from the main process. Targets
  // are this session, or every agent with work in progress or in review.
  `
  CREATE TABLE schedules (
    id               TEXT PRIMARY KEY,
    agent_id         TEXT NOT NULL,
    target           TEXT NOT NULL
      CHECK (target IN ('this_session', 'agents_with_active_tasks')),
    session_id       TEXT,
    message          TEXT NOT NULL,
    interval_minutes INTEGER,
    next_run_at      INTEGER NOT NULL,
    last_run_at      INTEGER,
    run_count        INTEGER NOT NULL DEFAULT 0,
    status           TEXT NOT NULL
      CHECK (status IN ('active', 'done', 'cancelled', 'failed')),
    last_error       TEXT,
    check_sessions   TEXT NOT NULL DEFAULT '{}',
    created_at       INTEGER NOT NULL
  );
  CREATE INDEX ix_schedules_due ON schedules (status, next_run_at);
  CREATE INDEX ix_schedules_agent ON schedules (agent_id, status);
  `,
  // 24 — a schedule remembers the session that asked for it, so a cancel can
  // be written into that transcript.
  `
  ALTER TABLE schedules ADD COLUMN origin_session_id TEXT;
  `,
  // 25 — the messages table is rebuilt because its kind column only admitted
  // four kinds, and SQLite cannot widen a CHECK in place.
  `
  CREATE TABLE messages_next (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    kind       TEXT NOT NULL
      CHECK (kind IN ('text', 'tool', 'spawn', 'handoff', 'schedule')),
    payload    TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  INSERT INTO messages_next (id, session_id, kind, payload, created_at)
    SELECT id, session_id, kind, payload, created_at FROM messages ORDER BY rowid;

  DROP TABLE messages;
  ALTER TABLE messages_next RENAME TO messages;

  CREATE INDEX ix_messages_session ON messages (session_id, created_at);
  `,
  // 21 (Pi runner) — the window a runner reports for its own model, stored
  // alongside the occupancy. Claude and Codex do not report one, so the rail
  // falls back to the table in shared/models for those rows.
  `
  ALTER TABLE usage ADD COLUMN context_window INTEGER;
  `,
  // 27 — a project may name a default agent. The board sweep opens a task's
  // session with it when the task has no owner. Nullable: most projects have
  // none, and an agent deleted later simply stops being offered.
  `
  ALTER TABLE projects ADD COLUMN default_agent_id TEXT;
  `,
  // 28 — the progress sweep is on by default. Every install gets one check on
  // its tasks in progress or in review, every five minutes, to the tech lead's
  // schedules. It is added only when no sweep exists at all, so a database
  // that already has one, or had one cancelled, is left as it is. The first
  // run is five minutes out, so an upgrade does not prompt every task at once.
  `
  INSERT INTO schedules (id, agent_id, origin_session_id, target, session_id, message,
                         interval_minutes, next_run_at, status, check_sessions, created_at)
  SELECT 'default-progress-sweep', 'tech-lead', 'system', 'agents_with_active_tasks', NULL,
         'Progress check on your active tasks. For each task listed below, make progress if you can: continue the work. If you are blocked, leave a comment with the blocker or the next step, and update the status. Do not approve or merge anything in review.',
         5,
         CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 300000,
         'active', '{}',
         CAST(strftime('%s', 'now') AS INTEGER) * 1000
   WHERE NOT EXISTS (SELECT 1 FROM schedules WHERE target = 'agents_with_active_tasks');
  `,
  // 29 — the default progress sweep can ask the user for input. Its message
  // now tells the agent to call request_user_decision when only the user can
  // move the work on, such as a review that needs their sign-off. Only the
  // default row is rewritten; a sweep the user made or changed is left alone.
  `
  UPDATE schedules
     SET message = 'Progress check on your active tasks. For each task listed below, make progress if you can: continue the work. If you are blocked, leave a comment with the blocker or the next step, and update the status. If you need a decision or input from the user to continue, such as sign-off on a review or a choice only they can make, call the request_user_decision tool with a clear question and the options. Do not approve or merge anything in review.'
   WHERE id = 'default-progress-sweep' AND target = 'agents_with_active_tasks';
  `,
  // 30 — the default progress sweep asks the user whenever only they can act,
  // including testing the app, and does not wait for them silently. It does
  // not re-ask while a question is already waiting: a session waiting on the
  // user is skipped by the sweep, so the question is not repeated each run.
  `
  UPDATE schedules
     SET message = 'Progress check on your active tasks. For each task listed below, make progress if you can: continue the work. If you are blocked on something only the user can do, such as a review that needs their sign-off, a choice only they can make, or testing the app, call the request_user_decision tool with a clear question and the options. Do not wait silently and do not just note the block in a comment. Do not approve or merge anything in review.'
   WHERE id = 'default-progress-sweep' AND target = 'agents_with_active_tasks';
  `,
  // 31 — customised copies of Roster (plan 1f098a). A copy is a clone of
  // main in its own directory, with its own ROSTER_HOME and dev port. The
  // official app never reads this table to decide anything about itself.
  `
  CREATE TABLE customisations (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    path            TEXT NOT NULL,
    fork_remote     TEXT,
    base_sha        TEXT,
    roster_home     TEXT NOT NULL,
    dev_port        INTEGER,
    status          TEXT NOT NULL
      CHECK (status IN ('provisioning', 'ready', 'failed')),
    last_error      TEXT,
    acknowledged_at INTEGER NOT NULL,
    created_at      INTEGER NOT NULL
  );
  `,
]
