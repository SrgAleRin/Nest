import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase, migrate, STATEMENT_CACHE_LIMIT } from '../src/db/database.js';
import { migrations } from '../src/db/migrations.js';

describe('open settings', () => {
  it('runs WAL with synchronous NORMAL on a file database', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'nest-db-'));
    const db = openDatabase(path.join(root, 'nest.db'));
    try {
      // NORMAL (1) skips the per-commit fsync of FULL while still surviving an
      // app crash; the journal mode has to be WAL for that trade to hold.
      expect(db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 1 });
      expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('baseline migration', () => {
  it('still creates the usage tables when id 24 is taken by the dropped 0.29.0 migration', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    // A database that installed 0.29.0 recorded id 24 for `task_base_override`.
    db.prepare('DELETE FROM schema_migrations WHERE id = ?').run(25);
    db.exec('DROP TABLE usage_daily; DROP TABLE usage_files;');
    db.prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)').run(
      24,
      'task_base_override',
      '2026-12-16T00:00:00.000Z',
    );

    migrate(db);

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    expect(tables).toEqual(expect.arrayContaining(['usage_files', 'usage_daily']));
    db.close();
  });

  it('applies from scratch and is idempotent', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    migrate(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((row) => row.name);

    expect(names).toEqual(
      expect.arrayContaining([
        'schema_migrations',
        'projects',
        'tasks',
        'sessions',
        'review_comments',
        'settings',
      ]),
    );

    const sessionColumns = (
      db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(sessionColumns).toEqual(
      expect.arrayContaining([
        'harness_session_id',
        'resume_mode',
        'resume_on_start',
        'title_source',
      ]),
    );

    const projectColumns = (
      db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(projectColumns).toContain('setup_script');

    const taskColumns = (
      db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(taskColumns).toContain('setup_error');

    const commentColumns = (
      db.prepare('PRAGMA table_info(review_comments)').all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(commentColumns).toEqual(
      expect.arrayContaining([
        'end_line',
        'anchor_text',
        'anchor_head',
        'sent_at',
        'sent_session_id',
        'sent_session_title',
      ]),
    );

    // Removal and archive look a session up by task and status.
    const indexRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions'")
      .all() as Array<{ name: string }>;
    expect(indexRows.map((row) => row.name)).toContain('sessions_task_status');

    const applied = db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get() as {
      count: number | bigint;
    };
    expect(Number(applied.count)).toBe(migrations.length);
    db.close();
  });

  it('creates the quota history table and indexes in migration 27', () => {
    const db = openDatabase(':memory:');
    migrate(db);

    const columns = (
      db.prepare('PRAGMA table_info(usage_quota_samples)').all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(columns).toEqual([
      'id',
      'sampled_at',
      'day',
      'provider',
      'window_id',
      'label',
      'model',
      'unit',
      'used',
      'remaining',
      'limit',
      'percent_remaining',
      'resets_at',
    ]);

    const indexes = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage_quota_samples'",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(indexes).toEqual(
      expect.arrayContaining(['usage_quota_samples_day', 'usage_quota_samples_window']),
    );

    const migration = db.prepare('SELECT name FROM schema_migrations WHERE id = 27').get() as
      { name: string } | undefined;
    expect(migration?.name).toBe('usage_quota_history');
    db.close();
  });

  it('adds the branch anchor column in migration 28', () => {
    const db = openDatabase(':memory:');
    migrate(db);

    const columns = (
      db.prepare('PRAGMA table_info(review_comments)').all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(columns).toContain('anchor_head');

    const migration = db.prepare('SELECT name FROM schema_migrations WHERE id = 28').get() as
      { name: string } | undefined;
    expect(migration?.name).toBe('branch_comment_anchor');
    db.close();
  });

  it('downgrades stored exact ids and keeps one conversation per project', () => {
    const db = openDatabase(':memory:');
    db.exec(`
      CREATE TABLE schema_migrations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    for (const migration of migrations.filter((candidate) => candidate.id <= 6)) {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)').run(
        migration.id,
        migration.name,
        '2026-01-01T00:00:00.000Z',
      );
    }
    db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
      'p1',
      'repo',
      'C:/repo',
      '2026-01-01T00:00:00.000Z',
    );
    db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
      'p2',
      'other',
      'C:/other',
      '2026-01-01T00:00:00.000Z',
    );
    const insertTask = db.prepare(
      `INSERT INTO tasks (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
       VALUES (?, ?, 'worktree', ?, ?, ?, ?, 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    insertTask.run('t1', 'p1', 'one', 'one', 'nest/one', 'C:/worktrees/one');
    insertTask.run('t2', 'p1', 'two', 'two', 'nest/two', 'C:/worktrees/two');
    insertTask.run('t3', 'p2', 'three', 'three', 'nest/three', 'C:/worktrees/three');
    const insertSession = db.prepare(
      `INSERT INTO sessions (id, task_id, harness_id, title, status, cwd, scrollback, harness_session_id, resume_mode, created_at, updated_at)
       VALUES (?, ?, 'opencode', 'OpenCode', 'exited', ?, '', ?, ?, ?, ?)`,
    );
    // Two tabs of one project share a conversation, and another project has its own.
    insertSession.run(
      's1',
      't1',
      'C:/worktrees/one',
      'conv-1',
      'exact',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    );
    insertSession.run(
      's2',
      't2',
      'C:/worktrees/two',
      'conv-1',
      'exact',
      '2026-01-02T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z',
    );
    insertSession.run(
      's3',
      't3',
      'C:/worktrees/three',
      'conv-2',
      'exact',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    );

    migrate(db);

    const rows = db
      .prepare(
        'SELECT id, harness_session_id AS cid, resume_mode AS mode FROM sessions ORDER BY id',
      )
      .all() as Array<{ id: string; cid: string | null; mode: string }>;
    expect(rows).toEqual([
      { id: 's1', cid: 'conv-1', mode: 'heuristic' },
      { id: 's2', cid: null, mode: 'latest' },
      { id: 's3', cid: 'conv-2', mode: 'heuristic' },
    ]);
    db.close();
  });

  it('records where a session title came from', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
      'p1',
      'repo',
      'C:/repo',
      '2026-01-01T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO tasks (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
       VALUES ('t1', 'p1', 'checkout', '@main', 'main', 'main', 'C:/repo', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO sessions (id, task_id, harness_id, title, status, cwd, created_at, updated_at)
       VALUES ('s1', 't1', 'codex', 'Codex', 'exited', 'C:/repo', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();

    const read = () =>
      db.prepare('SELECT title, title_source FROM sessions WHERE id = ?').get('s1') as {
        title: string;
        title_source: string;
      };

    // A row written without the column keeps the harness label.
    expect(read()).toEqual({ title: 'Codex', title_source: 'default' });

    db.prepare(
      "UPDATE sessions SET title = 'Parser work', title_source = 'auto' WHERE id = 's1'",
    ).run();
    expect(read()).toEqual({ title: 'Parser work', title_source: 'auto' });

    expect(() =>
      db.prepare("UPDATE sessions SET title_source = 'guessed' WHERE id = 's1'").run(),
    ).toThrow();
    expect(read().title_source).toBe('auto');
    db.close();
  });

  it('resets synthetic Codex auto titles during migration 21 without touching user titles', () => {
    const db = openDatabase(':memory:');
    db.exec(`
      CREATE TABLE schema_migrations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    for (const migration of migrations.filter((candidate) => candidate.id <= 20)) {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)').run(
        migration.id,
        migration.name,
        '2026-01-01T00:00:00.000Z',
      );
    }
    db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
      'p1',
      'repo',
      'C:/repo',
      '2026-01-01T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO tasks (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
       VALUES ('t1', 'p1', 'checkout', '@main', 'main', 'main', 'C:/repo', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();
    const insert = db.prepare(
      `INSERT INTO sessions (id, task_id, harness_id, title, title_source, status, cwd, created_at, updated_at)
       VALUES (?, 't1', 'codex', ?, ?, 'exited', 'C:/repo', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    insert.run('s-agents', '# AGENTS.md instructions for D:\\repo <INSTRUCTIONS>…', 'auto');
    insert.run('s-env', '<environment_context> <cwd>D:\\repo</cwd>', 'auto');
    insert.run('s-real', 'Fix the parser crash', 'auto');
    insert.run('s-user', '# AGENTS.md instructions custom', 'user');

    migrate(db);

    const rows = db
      .prepare('SELECT id, title, title_source FROM sessions ORDER BY id')
      .all() as Array<{ id: string; title: string; title_source: string }>;
    expect(rows).toEqual([
      { id: 's-agents', title: 'Codex', title_source: 'default' },
      { id: 's-env', title: 'Codex', title_source: 'default' },
      { id: 's-real', title: 'Fix the parser crash', title_source: 'auto' },
      { id: 's-user', title: '# AGENTS.md instructions custom', title_source: 'user' },
    ]);
    db.close();
  });

  it('enforces a single checkout and cascades deletes', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
      'p1',
      'repo',
      'C:/repo',
      '2026-01-01T00:00:00.000Z',
    );
    const insertTask = db.prepare(
      `INSERT INTO tasks (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
       VALUES (?, 'p1', ?, ?, ?, ?, ?, 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    insertTask.run('t1', 'checkout', '@main', 'main', 'main', 'C:/repo');
    expect(() => insertTask.run('t2', 'checkout', '@main-2', 'main', 'main', 'C:/repo')).toThrow();

    insertTask.run('t3', 'worktree', 'feature', 'feature', 'nest/feature', 'C:/worktrees/feature');
    db.prepare(
      `INSERT INTO review_comments (id, task_id, file_path, line, side, body, status, created_at, updated_at)
       VALUES ('c1', 't3', 'src/a.ts', 1, 'new', 'note', 'open', '2026-01-01', '2026-01-01')`,
    ).run();

    db.prepare('DELETE FROM tasks WHERE id = ?').run('t3');
    const remaining = db.prepare('SELECT COUNT(*) AS count FROM review_comments').get() as {
      count: number | bigint;
    };
    expect(Number(remaining.count)).toBe(0);
    db.close();
  });

  it('accepts the needs_input and ready session statuses on a fresh database', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
      'p1',
      'repo',
      'C:/repo',
      '2026-01-01T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO tasks (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
       VALUES ('t1', 'p1', 'checkout', '@main', 'main', 'main', 'C:/repo', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();

    const insertSession = db.prepare(
      `INSERT INTO sessions (id, task_id, harness_id, title, status, cwd, created_at, updated_at)
       VALUES (?, 't1', 'pi', 'pi', ?, 'C:/repo', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    insertSession.run('s1', 'needs_input');

    const row = db.prepare('SELECT status FROM sessions WHERE id = ?').get('s1') as {
      status: string;
    };
    expect(row.status).toBe('needs_input');

    // Every other status still works, and anything else is rejected.
    for (const status of ['starting', 'running', 'idle', 'ready', 'exited', 'failed']) {
      db.prepare("UPDATE sessions SET status = ? WHERE id = 's1'").run(status);
    }
    expect(() =>
      db.prepare("UPDATE sessions SET status = 'waiting' WHERE id = 's1'").run(),
    ).toThrow();
    db.close();
  });

  it('keeps every session column and constraint when adding needs_input', () => {
    const db = openDatabase(':memory:');
    db.exec(`
      CREATE TABLE schema_migrations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    // Build a database exactly as it stood before the needs_input migration.
    for (const migration of migrations.filter((candidate) => candidate.id <= 21)) {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)').run(
        migration.id,
        migration.name,
        '2026-01-01T00:00:00.000Z',
      );
    }

    db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
      'p1',
      'repo',
      'C:/repo',
      '2026-01-01T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO tasks (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
       VALUES ('t1', 'p1', 'worktree', 'feature', 'feature', 'nest/feature', 'C:/worktrees/feature', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO sessions (id, task_id, harness_id, title, status, cwd, exit_code, scrollback,
         created_at, updated_at, resume_on_start, harness_session_id, resume_mode,
         stream_position, stop_requested, sort_order, title_source)
       VALUES ('s1', 't1', 'pi', 'Parser work', 'idle', 'C:/worktrees/feature', 3, 'scroll text',
         '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 1, 'conv-1', 'heuristic',
         42, 1, 2.5, 'user')`,
    ).run();

    migrate(db);

    const row = db
      .prepare(
        `SELECT id, task_id, harness_id, title, status, cwd, exit_code, scrollback,
           created_at, updated_at, resume_on_start, harness_session_id, resume_mode,
           stream_position, stop_requested, sort_order, title_source
         FROM sessions WHERE id = 's1'`,
      )
      .get() as Record<string, unknown>;
    expect(row).toEqual({
      id: 's1',
      task_id: 't1',
      harness_id: 'pi',
      title: 'Parser work',
      status: 'idle',
      cwd: 'C:/worktrees/feature',
      exit_code: 3,
      scrollback: 'scroll text',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-02T00:00:00.000Z',
      resume_on_start: 1,
      harness_session_id: 'conv-1',
      resume_mode: 'heuristic',
      stream_position: 42,
      stop_requested: 1,
      sort_order: 2.5,
      title_source: 'user',
    });

    // Both indexes survive the table rebuild.
    const indexes = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions'")
        .all() as Array<{ name: string }>
    ).map((index) => index.name);
    expect(indexes).toEqual(expect.arrayContaining(['sessions_task', 'sessions_task_status']));

    // The widened CHECK accepts needs_input and still rejects unknown values.
    db.prepare("UPDATE sessions SET status = 'needs_input' WHERE id = 's1'").run();
    expect(() =>
      db.prepare("UPDATE sessions SET status = 'waiting' WHERE id = 's1'").run(),
    ).toThrow();
    // The title_source CHECK and the cascade from tasks survive too.
    expect(() =>
      db.prepare("UPDATE sessions SET title_source = 'guessed' WHERE id = 's1'").run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO sessions (id, task_id, harness_id, title, status, cwd, created_at, updated_at)
           VALUES ('s2', 'missing', 'pi', 'pi', 'idle', 'C:/repo', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(),
    ).toThrow();

    db.prepare("DELETE FROM tasks WHERE id = 't1'").run();
    const remaining = db.prepare('SELECT COUNT(*) AS count FROM sessions').get() as {
      count: number | bigint;
    };
    expect(Number(remaining.count)).toBe(0);
    db.close();
  });
});

describe('prepared statement cache', () => {
  it('returns the same statement for the same SQL', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    const first = db.prepare('SELECT 1 AS one');
    const second = db.prepare('SELECT 1 AS one');
    expect(second).toBe(first);
    expect(first.get()).toEqual({ one: 1 });
    db.close();
  });

  it('prepares different SQL separately', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    const one = db.prepare('SELECT 1 AS one');
    const two = db.prepare('SELECT 2 AS two');
    expect(two).not.toBe(one);
    db.close();
  });

  it('keeps working after the statement is reused', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    db.exec('CREATE TABLE cache_probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO cache_probe (value) VALUES (?)');
    insert.run('alpha');
    insert.run('beta');
    const rows = db.prepare('SELECT value FROM cache_probe ORDER BY id').all();
    expect(rows).toEqual([{ value: 'alpha' }, { value: 'beta' }]);
    db.close();
  });

  it('evicts the oldest entry past the limit', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    const first = db.prepare('SELECT 0 AS n');
    let lastSql = 'SELECT 0 AS n';
    let last = first;
    for (let n = 1; n <= STATEMENT_CACHE_LIMIT; n += 1) {
      lastSql = `SELECT ${n} AS n`;
      last = db.prepare(lastSql);
    }
    // The oldest entry is gone, so asking for it again parses fresh SQL.
    expect(db.prepare('SELECT 0 AS n')).not.toBe(first);
    // The newest entry is still cached.
    expect(db.prepare(lastSql)).toBe(last);
    db.close();
  });
});
