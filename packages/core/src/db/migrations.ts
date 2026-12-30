export interface Migration {
  id: number;
  name: string;
  sql: string;
}

export const migrations: Migration[] = [
  {
    id: 1,
    name: 'baseline',
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('checkout', 'worktree')),
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        branch TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, slug)
      );

      CREATE UNIQUE INDEX tasks_single_checkout
        ON tasks (project_id) WHERE kind = 'checkout';

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        harness_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'idle', 'exited', 'failed')),
        cwd TEXT NOT NULL,
        exit_code INTEGER,
        scrollback TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX sessions_task ON sessions (task_id);

      CREATE TABLE review_comments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        file_path TEXT NOT NULL,
        line INTEGER NOT NULL CHECK (line > 0),
        side TEXT NOT NULL CHECK (side IN ('old', 'new')),
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX review_comments_task ON review_comments (task_id);

      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    id: 2,
    name: 'session_resume_on_start',
    sql: `
      ALTER TABLE sessions
        ADD COLUMN resume_on_start INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: 3,
    name: 'session_harness_id',
    sql: `
      ALTER TABLE sessions
        ADD COLUMN harness_session_id TEXT;

      ALTER TABLE sessions
        ADD COLUMN resume_mode TEXT NOT NULL DEFAULT 'latest';
    `,
  },
  {
    id: 4,
    name: 'task_setup',
    sql: `
      ALTER TABLE projects
        ADD COLUMN setup_script TEXT;

      ALTER TABLE tasks
        ADD COLUMN setup_error TEXT;
    `,
  },
  {
    id: 5,
    name: 'comment_ranges',
    sql: `
      ALTER TABLE review_comments
        ADD COLUMN end_line INTEGER;

      ALTER TABLE review_comments
        ADD COLUMN anchor_text TEXT;
    `,
  },
  {
    id: 6,
    name: 'strip_session_title_numbers',
    sql: `
      -- The old title generator appended a per-task counter. The tab label
      -- only needs the profile name, so drop a trailing " 1", " 2", ...
      UPDATE sessions
      SET title = rtrim(rtrim(title, '0123456789'), ' ')
      WHERE title GLOB '* [0-9]*';
    `,
  },
  {
    id: 7,
    name: 'session_resume_mode_heuristic',
    sql: `
      -- Every "exact" id stored before this migration came from directory
      -- discovery, which cannot prove ownership. Downgrade instead of deleting
      -- so a manual resume still works.

      -- One conversation per project: keep the oldest row, clear the rest.
      UPDATE sessions
      SET harness_session_id = NULL, resume_mode = 'latest'
      WHERE harness_session_id IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM sessions older
          JOIN tasks older_task ON older_task.id = older.task_id
          JOIN tasks own_task ON own_task.id = sessions.task_id
          WHERE older.harness_session_id = sessions.harness_session_id
            AND older.id <> sessions.id
            AND older_task.project_id = own_task.project_id
            AND (older.created_at < sessions.created_at
              OR (older.created_at = sessions.created_at AND older.id < sessions.id))
        );

      UPDATE sessions
      SET resume_mode = 'heuristic'
      WHERE resume_mode = 'exact';
    `,
  },
  {
    id: 8,
    name: 'task_base_ref',
    sql: `
      -- The ref a worktree task was branched from, so the Diff panel can review
      -- the workspace against the task base instead of HEAD.
      ALTER TABLE tasks
        ADD COLUMN base_ref TEXT;
    `,
  },
  {
    id: 9,
    name: 'session_stream_position',
    sql: `
      -- Monotonic position of the session output stream, always equal to the
      -- end of the stored scrollback snapshot. Older rows start at 0.

      ALTER TABLE sessions
        ADD COLUMN stream_position INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: 10,
    name: 'session_stop_requested',
    sql: `
      -- Explicit "the user stopped this session" marker. Recovery reads it
      -- instead of deriving resumability from an unfinished status, so a stop
      -- that races a quit can never make the session resumable again.

      ALTER TABLE sessions
        ADD COLUMN stop_requested INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: 11,
    name: 'comment_anchor_descriptor',
    sql: `
      -- The comparison a note was written against. Re-anchoring reads the old
      -- and new side of *that* diff (index/worktree for unstaged, HEAD/index
      -- for staged, task base for base) instead of a fixed HEAD -> workspace
      -- pair, which pointed an old-side anchor at the wrong content in a
      -- partially staged file.

      ALTER TABLE review_comments
        ADD COLUMN anchor_mode TEXT;

      ALTER TABLE review_comments
        ADD COLUMN anchor_base TEXT;

      -- 1 when the anchored row was the staged side of a mixed "both" view.
      ALTER TABLE review_comments
        ADD COLUMN anchor_staged INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: 12,
    name: 'project_default_base_ref',
    sql: `
      -- Base ref new tasks of this project branch from. Resolved once when the
      -- project is registered: origin/HEAD when it exists, otherwise the branch
      -- that was checked out. Rows added before this migration stay NULL and are
      -- resolved on first use, so an existing project behaves as it did.

      ALTER TABLE projects
        ADD COLUMN default_base_ref TEXT;
    `,
  },
  {
    id: 13,
    name: 'sidebar_workspace_metadata',
    sql: `
      ALTER TABLE projects ADD COLUMN sort_order REAL NOT NULL DEFAULT 0;
      ALTER TABLE projects ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;

      ALTER TABLE tasks ADD COLUMN workflow_status TEXT NOT NULL DEFAULT 'in_progress'
        CHECK (workflow_status IN ('todo', 'in_progress', 'in_review', 'done'));
      ALTER TABLE tasks ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN sort_order REAL NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN notes TEXT;
      ALTER TABLE tasks ADD COLUMN archived_at TEXT;
      ALTER TABLE tasks ADD COLUMN unread INTEGER NOT NULL DEFAULT 0;

      CREATE INDEX tasks_project_status ON tasks (project_id, status);
    `,
  },
  {
    id: 14,
    name: 'session_task_status_index',
    sql: `
      CREATE INDEX sessions_task_status ON sessions (task_id, status);
    `,
  },
  {
    id: 15,
    name: 'extensions',
    sql: `
      CREATE TABLE extensions (
        id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        source_path TEXT,
        installed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    id: 16,
    name: 'plugin_state',
    sql: `
      -- Hash of the capability set the user approved. A sandbox plugin whose
      -- manifest declares a different set starts disabled until the user
      -- approves the new permissions, so an update cannot widen access silently.
      ALTER TABLE extensions
        ADD COLUMN approved_capabilities_hash TEXT;

      -- Per-plugin key/value storage. Values are JSON text; the service enforces
      -- the size limits. Rows go away with their extension.
      CREATE TABLE plugin_storage (
        extension_id TEXT NOT NULL REFERENCES extensions(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (extension_id, key)
      );

      -- Per-plugin settings, validated against the manifest's own schema.
      CREATE TABLE plugin_settings (
        extension_id TEXT NOT NULL REFERENCES extensions(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (extension_id, key)
      );
    `,
  },
  {
    id: 17,
    name: 'project_roots',
    sql: `
      -- A composite root is a folder the user picked once and whose
      -- subdirectories were registered as separate projects. Only the folder is
      -- stored: membership is derived from the projects' own paths, so removing
      -- the row never touches a project, a task or a file on disk.
      CREATE TABLE project_roots (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    id: 18,
    name: 'session_sort_order',
    sql: `
      -- Tab order inside one task, like the sidebar order of projects and
      -- tasks. Rows created before this migration share 0 and therefore keep
      -- their creation order until the user drags a tab.

      ALTER TABLE sessions ADD COLUMN sort_order REAL NOT NULL DEFAULT 0;
    `,
  },
  {
    id: 19,
    name: 'session_title_source',
    sql: `
      -- Where the tab title comes from: 'default' is the harness label,
      -- 'auto' a title discovered from the conversation, 'user' one the user
      -- typed. Only a default title may be replaced by discovery, so a
      -- rename is never overwritten by a later lookup.

      ALTER TABLE sessions ADD COLUMN title_source TEXT NOT NULL DEFAULT 'default'
        CHECK (title_source IN ('default', 'auto', 'user'));
    `,
  },
  {
    id: 20,
    name: 'comment_sent_metadata',
    sql: `
      -- Lifecycle of a saved note: when it last went to an agent and which
      -- session received it. Editing the body clears the three columns, so an
      -- edited note counts as unsent again and the "Send unsent" action picks
      -- it up.

      ALTER TABLE review_comments ADD COLUMN sent_at TEXT;
      ALTER TABLE review_comments ADD COLUMN sent_session_id TEXT;
      -- The session title is snapshotted on purpose: a tab is removed with its
      -- task or on stop, and the sent line must stay readable afterwards.
      ALTER TABLE review_comments ADD COLUMN sent_session_title TEXT;
    `,
  },
  {
    id: 21,
    name: 'reset_synthetic_codex_titles',
    sql: `
      -- Earlier builds could auto-title a Codex tab from the injected
      -- AGENTS.md wrapper before the real user prompt was extracted. Reset
      -- those auto titles back to the default harness label so discovery can
      -- pick up the actual conversation title on the next resume.

      UPDATE sessions
         SET title = 'Codex', title_source = 'default'
       WHERE harness_id = 'codex'
         AND title_source = 'auto'
         AND (
           title LIKE '# AGENTS.md instructions%'
           OR title LIKE '<environment_context>%'
           OR title LIKE '<user_instructions>%'
         );
    `,
  },
  {
    id: 22,
    name: 'session_needs_input_status',
    sql: `
      -- A session waiting on the user (a prompt or a permission question) is a
      -- live PTY that must not be treated as idle output. SQLite cannot alter a
      -- CHECK constraint in place, so the table is rebuilt with every column,
      -- default, check and index collected from migrations 1 to 21. Nothing
      -- references sessions by foreign key, so dropping it cascades nowhere.

      CREATE TABLE sessions_new (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        harness_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN ('starting', 'running', 'idle', 'needs_input', 'exited', 'failed')
        ),
        cwd TEXT NOT NULL,
        exit_code INTEGER,
        scrollback TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resume_on_start INTEGER NOT NULL DEFAULT 0,
        harness_session_id TEXT,
        resume_mode TEXT NOT NULL DEFAULT 'latest',
        stream_position INTEGER NOT NULL DEFAULT 0,
        stop_requested INTEGER NOT NULL DEFAULT 0,
        sort_order REAL NOT NULL DEFAULT 0,
        title_source TEXT NOT NULL DEFAULT 'default'
          CHECK (title_source IN ('default', 'auto', 'user'))
      );

      INSERT INTO sessions_new (
        id, task_id, harness_id, title, status, cwd, exit_code, scrollback,
        created_at, updated_at, resume_on_start, harness_session_id, resume_mode,
        stream_position, stop_requested, sort_order, title_source
      )
      SELECT
        id, task_id, harness_id, title, status, cwd, exit_code, scrollback,
        created_at, updated_at, resume_on_start, harness_session_id, resume_mode,
        stream_position, stop_requested, sort_order, title_source
      FROM sessions;

      DROP TABLE sessions;
      ALTER TABLE sessions_new RENAME TO sessions;

      CREATE INDEX sessions_task ON sessions (task_id);
      CREATE INDEX sessions_task_status ON sessions (task_id, status);
    `,
  },
  {
    id: 23,
    name: 'comment_scope',
    sql: `
      -- A note can be about a whole file instead of one row of the patch.
      -- Such a row stores the sentinels line = 1, end_line = 1, side = 'new',
      -- anchor_text = NULL, anchor_mode = NULL, anchor_base = NULL and
      -- anchor_staged = 0, so no table rebuild is needed: the column alone says
      -- what the note is attached to, and the null anchor keeps it out of the
      -- re-anchoring loop.
      ALTER TABLE review_comments
        ADD COLUMN scope TEXT NOT NULL DEFAULT 'line' CHECK (scope IN ('line', 'file'));
    `,
  },
  {
    // Id 24 was briefly used by 0.29.0 (`task_base_override`) and then dropped,
    // so the numbering continues at 25: a database that installed 0.29.0 still
    // has a row 24 and would skip this migration under that id. `IF NOT EXISTS`
    // also covers a development database that ran this SQL under id 24.
    id: 25,
    name: 'usage_history',
    sql: `
      CREATE TABLE IF NOT EXISTS usage_files (
        path TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        parsed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_daily (
        path TEXT NOT NULL REFERENCES usage_files(path) ON DELETE CASCADE,
        day TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        project TEXT NOT NULL DEFAULT '',
        input_tokens INTEGER NOT NULL,
        cached_input_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL,
        PRIMARY KEY (path, day, model, project)
      );

      CREATE INDEX IF NOT EXISTS usage_daily_day ON usage_daily (day);
    `,
  },
  {
    id: 26,
    name: 'session_ready_status',
    sql: `
      -- A session whose agent explicitly finished a turn is 'ready': alive and
      -- waiting for the next instruction. SQLite cannot alter a CHECK
      -- constraint in place, so the table is rebuilt with every column,
      -- default, check and index collected from migrations 1 to 25. Nothing
      -- references sessions by foreign key, so dropping it cascades nowhere.

      CREATE TABLE sessions_new (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        harness_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN ('starting', 'running', 'idle', 'needs_input', 'ready', 'exited', 'failed')
        ),
        cwd TEXT NOT NULL,
        exit_code INTEGER,
        scrollback TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resume_on_start INTEGER NOT NULL DEFAULT 0,
        harness_session_id TEXT,
        resume_mode TEXT NOT NULL DEFAULT 'latest',
        stream_position INTEGER NOT NULL DEFAULT 0,
        stop_requested INTEGER NOT NULL DEFAULT 0,
        sort_order REAL NOT NULL DEFAULT 0,
        title_source TEXT NOT NULL DEFAULT 'default'
          CHECK (title_source IN ('default', 'auto', 'user'))
      );

      INSERT INTO sessions_new (
        id, task_id, harness_id, title, status, cwd, exit_code, scrollback,
        created_at, updated_at, resume_on_start, harness_session_id, resume_mode,
        stream_position, stop_requested, sort_order, title_source
      )
      SELECT
        id, task_id, harness_id, title, status, cwd, exit_code, scrollback,
        created_at, updated_at, resume_on_start, harness_session_id, resume_mode,
        stream_position, stop_requested, sort_order, title_source
      FROM sessions;

      DROP TABLE sessions;
      ALTER TABLE sessions_new RENAME TO sessions;

      CREATE INDEX sessions_task ON sessions (task_id);
      CREATE INDEX sessions_task_status ON sessions (task_id, status);
    `,
  },
  {
    id: 27,
    name: 'usage_quota_history',
    sql: `
      CREATE TABLE usage_quota_samples (
        id INTEGER PRIMARY KEY,
        sampled_at TEXT NOT NULL,
        day TEXT NOT NULL,
        provider TEXT NOT NULL,
        window_id TEXT NOT NULL,
        label TEXT NOT NULL,
        model TEXT,
        unit TEXT NOT NULL,
        used REAL,
        remaining REAL,
        "limit" REAL,
        percent_remaining REAL,
        resets_at TEXT
      );

      CREATE INDEX usage_quota_samples_day
        ON usage_quota_samples (day);

      CREATE INDEX usage_quota_samples_window
        ON usage_quota_samples (provider, window_id, sampled_at);
    `,
  },
  {
    id: 28,
    name: 'branch_comment_anchor',
    sql: `ALTER TABLE review_comments ADD COLUMN anchor_head TEXT;`,
  },
  {
    id: 29,
    name: 'db_connections',
    sql: `
      CREATE TABLE db_connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('postgres', 'mysql', 'mssql')),
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        username TEXT NOT NULL,
        default_database TEXT,
        ssl INTEGER NOT NULL DEFAULT 0,
        allow_self_signed INTEGER NOT NULL DEFAULT 0,
        read_only INTEGER NOT NULL DEFAULT 0,
        secret TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- Last known database names per server: painted before any network answer.
      CREATE TABLE db_databases (
        connection_id TEXT NOT NULL REFERENCES db_connections(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        fetched_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, name)
      );
    `,
  },
  {
    id: 30,
    name: 'db_drafts',
    sql: `
      CREATE TABLE db_drafts (
        connection_id TEXT NOT NULL REFERENCES db_connections(id) ON DELETE CASCADE,
        database      TEXT NOT NULL,
        ciphertext    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        PRIMARY KEY (connection_id, database)
      );
    `,
  },
];
