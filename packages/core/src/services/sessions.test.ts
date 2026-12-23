import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newId, nowIso } from '@nest/shared';
import { migrate, openDatabase, type Db } from '../db/database.js';
import { HarnessDiscovery } from '../harness/discovery.js';
import { HarnessRegistry } from '../harness/registry.js';
import { ProjectService } from './projects.js';
import { SessionService, type PtyProcess, type SessionServiceOptions } from './sessions.js';
import { TaskService } from './tasks.js';

/** In-process PTY: no real process is ever spawned in these tests. */
class FakePty implements PtyProcess {
  killed = false;
  private readonly exitListeners: Array<(event: { exitCode: number }) => void> = [];

  constructor(readonly pid?: number) {}

  onData(_listener: (data: string) => void): void {}

  onExit(listener: (event: { exitCode: number }) => void): void {
    this.exitListeners.push(listener);
  }

  write(_data: string): void {}

  resize(_cols: number, _rows: number): void {}

  kill(): void {
    this.killed = true;
  }

  /** Ends the fake process, as the PTY's own exit event would. */
  exit(exitCode: number): void {
    for (const listener of this.exitListeners) listener({ exitCode });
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

/**
 * One service over an in-memory database. `pids` are handed to the fake PTYs in
 * spawn order; `undefined` stands for a PTY that exposes no pid.
 */
function createDirectFixture(
  pids: Array<number | undefined> = [],
  options: SessionServiceOptions = {},
): DirectFixture {
  const db = openDatabase(':memory:');
  migrate(db);
  const workspace = `session-workspace-${newId()}`;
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
      const pty = new FakePty(pids.shift());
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

describe('liveSessions', () => {
  it('lists live sessions with their pids and start time, and drops exited ones', async () => {
    const fixture = createDirectFixture([4100, 4200]);
    const before = Date.now();
    const first = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    const second = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });

    const live = fixture.sessions.liveSessions();
    expect(live.map((entry) => ({ ...entry, startedAt: typeof entry.startedAt }))).toEqual([
      { sessionId: first.id, taskId: fixture.taskId, pid: 4100, startedAt: 'number' },
      { sessionId: second.id, taskId: fixture.taskId, pid: 4200, startedAt: 'number' },
    ]);
    for (const entry of live) {
      expect(entry.startedAt).toBeGreaterThanOrEqual(before);
      expect(entry.startedAt).toBeLessThanOrEqual(Date.now());
    }

    fixture.spawned[0]?.exit(0);
    expect(fixture.sessions.liveSessions().map((entry) => entry.sessionId)).toEqual([second.id]);
    expect(fixture.sessions.get(first.id).status).toBe('exited');
  });

  it('reports a null pid when the PTY exposes none', async () => {
    const fixture = createDirectFixture([undefined]);
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });

    const [entry] = fixture.sessions.liveSessions();
    expect(entry?.sessionId).toBe(session.id);
    expect(entry?.taskId).toBe(fixture.taskId);
    expect(entry?.pid).toBeNull();
    expect(entry?.startedAt).toBeTypeOf('number');
  });

  it('is empty when nothing is running', () => {
    const fixture = createDirectFixture();
    expect(fixture.sessions.liveSessions()).toEqual([]);
  });
});
