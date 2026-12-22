import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newId, nowIso } from '@nest/shared';
import { createCore } from '../index.js';
import { migrate, openDatabase, type Db } from '../db/database.js';
import { HarnessDiscovery } from '../harness/discovery.js';
import { HarnessRegistry } from '../harness/registry.js';
import { ProjectService } from './projects.js';
import { SessionService, type PtyProcess, type SessionServiceOptions } from './sessions.js';
import { TaskService } from './tasks.js';

/** In-process PTY: no real process is ever spawned in these tests. */
class FakePty implements PtyProcess {
  killed = false;

  onData(_listener: (data: string) => void): void {}

  onExit(_listener: (event: { exitCode: number }) => void): void {}

  write(_data: string): void {}

  resize(_cols: number, _rows: number): void {}

  kill(): void {
    this.killed = true;
  }
}

const fakeHarnessScript = fileURLToPath(
  new URL('../../../../scripts/fake-harness.mjs', import.meta.url),
);

const cleanup: Array<() => void> = [];
const originalAutoResume = process.env.NEST_AUTO_RESUME;

beforeEach(() => {
  delete process.env.NEST_AUTO_RESUME;
});

afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
  if (originalAutoResume === undefined) delete process.env.NEST_AUTO_RESUME;
  else process.env.NEST_AUTO_RESUME = originalAutoResume;
});

function seedSession(
  db: Db,
  input: {
    id: string;
    taskId: string;
    cwd: string;
    status: string;
    harnessSessionId?: string | null;
    resumeMode?: string;
  },
): void {
  const timestamp = nowIso();
  db.prepare(
    `INSERT INTO sessions (id, task_id, harness_id, title, status, cwd, exit_code, scrollback,
       created_at, updated_at, resume_on_start, harness_session_id, resume_mode, stream_position,
       stop_requested, sort_order, title_source)
     VALUES (?, ?, 'fake', 'Fake', ?, ?, NULL, '', ?, ?, 0, ?, ?, 0, 0, 0, 'default')`,
  ).run(
    input.id,
    input.taskId,
    input.status,
    input.cwd,
    timestamp,
    timestamp,
    input.harnessSessionId ?? null,
    input.resumeMode ?? 'latest',
  );
}

function seedProjectAndCheckout(db: Db, workspace: string, taskId: string): void {
  const projectId = newId();
  const timestamp = nowIso();
  db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
    projectId,
    'repo',
    workspace,
    timestamp,
  );
  db.prepare(
    `INSERT INTO tasks (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
     VALUES (?, ?, 'checkout', '@main', 'repo', 'main', ?, 'active', ?, ?)`,
  ).run(taskId, projectId, workspace, timestamp, timestamp);
}

interface DirectFixture {
  db: Db;
  sessions: SessionService;
  spawned: FakePty[];
  taskId: string;
  workspace: string;
}

function createDirectFixture(options: SessionServiceOptions = {}): DirectFixture {
  // In-memory SQLite; closed and torn down after every test.
  const db = openDatabase(':memory:');
  migrate(db);
  const workspace = `lazy-workspace-${newId()}`;
  const taskId = newId();
  seedProjectAndCheckout(db, workspace, taskId);

  const projects = new ProjectService(db);
  const tasks = new TaskService(db, projects, '');
  const harnesses = new HarnessRegistry({ fakeHarnessScript });
  const discovery = new HarnessDiscovery({
    homeDir: workspace,
    env: {},
    run: async () => '',
  });
  const spawned: FakePty[] = [];
  const sessions = new SessionService(db, tasks, harnesses, discovery, () => {}, {
    snapshotIntervalMs: 0,
    ...options,
    spawnPty: () => {
      const pty = new FakePty();
      spawned.push(pty);
      return pty;
    },
  });

  cleanup.push(() => {
    try {
      sessions.shutdownAll();
    } catch {
      // the database may already be closed
    }
    try {
      db.close();
    } catch {
      // already closed
    }
  });

  return { db, sessions, spawned, taskId, workspace };
}

describe('lazy session resume', () => {
  it('leaves stale live sessions paused on disk when auto resume is disabled', () => {
    // Shared-cache in-memory database: the seed connection keeps the database
    // alive so createCore can open a second connection to the same rows.
    const dbPath = `file:nest-lazy-${newId()}?mode=memory&cache=shared`;
    const seed = openDatabase(dbPath);
    migrate(seed);
    const workspace = `lazy-workspace-${newId()}`;
    const taskId = newId();
    seedProjectAndCheckout(seed, workspace, taskId);
    const sessionId = newId();
    seedSession(seed, {
      id: sessionId,
      taskId,
      cwd: workspace,
      status: 'running',
      harnessSessionId: 'conversation-a',
      resumeMode: 'exact',
    });

    const spawned: FakePty[] = [];
    const core = createCore({
      dbPath,
      fakeHarnessScript,
      autoResumeSessions: false,
      sessions: {
        snapshotIntervalMs: 0,
        spawnPty: () => {
          const pty = new FakePty();
          spawned.push(pty);
          return pty;
        },
      },
    });
    cleanup.push(() => {
      try {
        core.close();
      } finally {
        seed.close();
      }
    });

    const session = core.sessions.get(sessionId);
    expect(session.status).toBe('exited');
    expect(session.resumeOnStart).toBe(true);
    expect(spawned).toHaveLength(0);
  });

  it('resumes only the requested session and clears its resume flag', async () => {
    const fixture = createDirectFixture();
    const firstId = newId();
    const secondId = newId();
    seedSession(fixture.db, {
      id: firstId,
      taskId: fixture.taskId,
      cwd: fixture.workspace,
      status: 'running',
      harnessSessionId: 'conversation-first',
      resumeMode: 'exact',
    });
    seedSession(fixture.db, {
      id: secondId,
      taskId: fixture.taskId,
      cwd: fixture.workspace,
      status: 'running',
      harnessSessionId: 'conversation-second',
      resumeMode: 'exact',
    });
    fixture.sessions.recoverStale();

    expect(fixture.sessions.get(firstId)).toMatchObject({
      status: 'exited',
      resumeOnStart: true,
    });
    expect(fixture.sessions.get(secondId)).toMatchObject({
      status: 'exited',
      resumeOnStart: true,
    });

    await fixture.sessions.resume(firstId, { auto: true });

    expect(fixture.spawned).toHaveLength(1);
    expect(fixture.sessions.get(firstId)).toMatchObject({
      status: 'running',
      resumeOnStart: false,
    });
    expect(fixture.sessions.get(secondId)).toMatchObject({
      status: 'exited',
      resumeOnStart: true,
    });
  });

  it('does not auto resume when NEST_AUTO_RESUME is 0', async () => {
    process.env.NEST_AUTO_RESUME = '0';
    const fixture = createDirectFixture();
    const sessionId = newId();
    seedSession(fixture.db, {
      id: sessionId,
      taskId: fixture.taskId,
      cwd: fixture.workspace,
      status: 'running',
      harnessSessionId: 'conversation-opt-out',
      resumeMode: 'exact',
    });
    fixture.sessions.recoverStale();

    await fixture.sessions.resume(sessionId, { auto: true });

    expect(fixture.spawned).toHaveLength(0);
    expect(fixture.sessions.get(sessionId)).toMatchObject({
      status: 'exited',
      resumeOnStart: true,
    });
  });
});
