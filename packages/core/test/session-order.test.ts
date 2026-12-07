import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, openDatabase } from '../src/db/database.js';
import { migrations } from '../src/db/migrations.js';
import { createCore, NestError, type Core } from '../src/index.js';
import './gitEnv.js';
import { spawnPipedPty } from './pipedPty.js';

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-order-')));
const dbPath = path.join(tempRoot, 'nest.db');
const worktreesRoot = path.join(tempRoot, 'worktrees');
let core: Core | null = null;

// A reopened database must not start the sessions of the previous run.
process.env.NEST_AUTO_RESUME = '0';

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

function makeRepo(name: string): string {
  const repo = path.join(tempRoot, name);
  mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  writeFileSync(path.join(repo, 'README.md'), '# demo\n', 'utf8');
  git(['add', '.'], repo);
  git(['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'], repo);
  return repo;
}

function openCore(): Core {
  return createCore({
    dbPath,
    worktreesRoot,
    fakeHarnessScript,
    sessions: { spawnPty: spawnPipedPty },
  });
}

function ids(taskId: string): string[] {
  if (!core) throw new Error('core was not created');
  return core.sessions.list(taskId).map((session) => session.id);
}

function failureOf(run: () => unknown): NestError {
  try {
    run();
  } catch (error) {
    if (error instanceof NestError) return error;
    throw error;
  }
  throw new Error('expected an error, got success');
}

afterAll(() => {
  try {
    core?.close();
  } catch {
    // the database may already be closed
  }
  try {
    // A harness process that is still exiting holds its working directory on
    // Windows; the retry waits it out, and a tree that stays locked is left to
    // the OS instead of failing a test whose assertions already ran.
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch {
    // The temp tree is reclaimed by the OS.
  }
});

describe('migration 18', () => {
  it('adds sort_order with a default to a database created at migration 17', () => {
    const db = openDatabase(':memory:');
    try {
      db.exec(`
        CREATE TABLE schema_migrations (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      for (const migration of migrations.filter((candidate) => candidate.id <= 17)) {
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
         VALUES ('t1', 'p1', 'checkout', '@main', 'main', 'main', 'C:/repo', 'active', ?, ?)`,
      ).run('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      db.prepare(
        `INSERT INTO sessions (id, task_id, harness_id, title, status, cwd, scrollback, resume_mode, created_at, updated_at)
         VALUES ('s1', 't1', 'shell', 'Terminal', 'exited', 'C:/repo', '', 'latest', ?, ?)`,
      ).run('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

      migrate(db);

      const columns = (
        db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(columns).toContain('sort_order');

      const row = db.prepare('SELECT sort_order FROM sessions WHERE id = ?').get('s1') as {
        sort_order: number;
      };
      expect(Number(row.sort_order)).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe('session tab order', () => {
  let projectId = '';
  let checkoutId = '';
  let first = '';
  let second = '';
  let third = '';

  beforeAll(async () => {
    core = openCore();
    const { project, checkout } = await core.projects.add(makeRepo('repo'));
    projectId = project.id;
    checkoutId = checkout.id;
    for (let index = 0; index < 3; index += 1) {
      const session = await core.sessions.start({ taskId: checkoutId, harnessId: 'shell' });
      if (index === 0) first = session.id;
      if (index === 1) second = session.id;
      if (index === 2) third = session.id;
    }
  });

  it('lists sessions in creation order before any drag', () => {
    expect(ids(checkoutId)).toEqual([first, second, third]);
  });

  it('persists a dragged order across list and a reopened database', () => {
    if (!core) throw new Error('core was not created');
    core.sessions.reorder(checkoutId, [third, first, second]);
    expect(ids(checkoutId)).toEqual([third, first, second]);

    core.close();
    core = openCore();
    expect(ids(checkoutId)).toEqual([third, first, second]);
  });

  it('appends a newly started session at the end of the stored order', async () => {
    if (!core) throw new Error('core was not created');
    const appended = await core.sessions.start({ taskId: checkoutId, harnessId: 'shell' });
    expect(ids(checkoutId)).toEqual([third, first, second, appended.id]);
  });

  it('keeps sessions the caller did not list after the listed ones', () => {
    if (!core) throw new Error('core was not created');
    const before = ids(checkoutId);
    core.sessions.reorder(checkoutId, [first]);
    expect(ids(checkoutId)).toEqual([first, ...before.filter((id) => id !== first)]);
  });

  it('rejects an unknown session id', () => {
    if (!core) throw new Error('core was not created');
    const error = failureOf(() => core?.sessions.reorder(checkoutId, ['missing']));
    expect(error.code).toBe('session_not_found');
  });

  it('rejects a session of another task and leaves the order untouched', async () => {
    if (!core) throw new Error('core was not created');
    const before = ids(checkoutId);
    const other = await core.tasks.create({ projectId, title: 'Other work', setupScript: null });
    const foreign = await core.sessions.start({ taskId: other.id, harnessId: 'shell' });

    const error = failureOf(() => core?.sessions.reorder(checkoutId, [foreign.id]));
    expect(error.code).toBe('session_wrong_task');
    expect(ids(checkoutId)).toEqual(before);
    expect(ids(other.id)).toEqual([foreign.id]);
  });
});
