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

describe('harness environment', () => {
  it('applies per-harness overrides on top of the inherited env and keeps Nest vars', async () => {
    const db = openDatabase(':memory:');
    migrate(db);
    const workspace = `session-env-${newId()}`;
    const taskId = newId();
    seedProjectAndCheckout(db, workspace, taskId);

    const originalCert = process.env.SSL_CERT_FILE;
    process.env.SSL_CERT_FILE = 'C:/corp/ca.pem';
    process.env.NEST_ENV_TEST_KEEP = 'kept';

    const envs: Array<Record<string, string>> = [];
    const projects = new ProjectService(db);
    const tasks = new TaskService(db, projects, '');
    const harnesses = new HarnessRegistry({ fakeHarnessScript });
    const discovery = new HarnessDiscovery({ homeDir: workspace, env: {}, run: async () => '' });
    const sessions = new SessionService(db, tasks, harnesses, discovery, () => {}, {
      snapshotIntervalMs: 0,
      getHarnessEnv: (id) => (id === 'fake' ? 'SSL_CERT_FILE=\nNEST_ENV_TEST_ADD=1' : ''),
      spawnPty: (_command, _args, _cwd, input) => {
        envs.push(input.env);
        return new FakePty(5000);
      },
    });
    cleanup.push(() => {
      try {
        sessions.shutdownAll();
      } catch {
        // already closed
      }
      try {
        db.close();
      } catch {
        // already closed
      }
      if (originalCert === undefined) delete process.env.SSL_CERT_FILE;
      else process.env.SSL_CERT_FILE = originalCert;
      delete process.env.NEST_ENV_TEST_KEEP;
    });

    const session = await sessions.start({ taskId, harnessId: 'fake' });

    expect(envs).toHaveLength(1);
    const env = envs[0] ?? {};
    expect(env.SSL_CERT_FILE).toBeUndefined();
    expect(env.NEST_ENV_TEST_KEEP).toBe('kept');
    expect(env.NEST_ENV_TEST_ADD).toBe('1');
    expect(env.NEST_HARNESS).toBe('fake');
    expect(env.NEST_SESSION_ID).toBe(session.id);
    expect(env.TERM).toBe('xterm-256color');
  });

  /** Same in-memory fixture as above, capturing every env handed to the PTY. */
  function createEnvFixture(options: {
    getHarnessEnv?: (harnessId: string) => string;
    harnesses?: HarnessRegistry;
  }) {
    const db = openDatabase(':memory:');
    migrate(db);
    const workspace = `session-env-${newId()}`;
    const taskId = newId();
    seedProjectAndCheckout(db, workspace, taskId);

    const envs: Array<Record<string, string>> = [];
    const spawned: FakePty[] = [];
    const projects = new ProjectService(db);
    const tasks = new TaskService(db, projects, '');
    const harnesses = options.harnesses ?? new HarnessRegistry({ fakeHarnessScript });
    const discovery = new HarnessDiscovery({ homeDir: workspace, env: {}, run: async () => '' });
    const sessions = new SessionService(db, tasks, harnesses, discovery, () => {}, {
      snapshotIntervalMs: 0,
      getHarnessEnv: options.getHarnessEnv ?? (() => ''),
      spawnPty: (_command, _args, _cwd, input) => {
        envs.push(input.env);
        const pty = new FakePty(5000);
        spawned.push(pty);
        return pty;
      },
    });
    cleanup.push(() => {
      try {
        sessions.shutdownAll();
      } catch {
        // already closed
      }
      try {
        db.close();
      } catch {
        // already closed
      }
    });

    return { sessions, envs, spawned, taskId };
  }

  it('keeps Nest-owned variables and lets a settings line drop a default', async () => {
    const fixture = createEnvFixture({
      getHarnessEnv: (id) =>
        id === 'fake' ? 'TERM=vt100\nNEST_HARNESS=other\nELECTRON_RUN_AS_NODE=1\nCOLORTERM=' : '',
    });

    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'fake',
    });

    expect(fixture.envs).toHaveLength(1);
    const env = fixture.envs[0] ?? {};
    expect(env.TERM).toBe('xterm-256color');
    expect(env.NEST_HARNESS).toBe('fake');
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.COLORTERM).toBeUndefined();
    expect(env.NEST_SESSION_ID).toBe(session.id);
  });

  it.skipIf(process.platform !== 'win32')(
    'writes Nest-owned variables case-sensitively on Windows only once',
    async () => {
      const fixture = createEnvFixture({
        getHarnessEnv: (id) =>
          id === 'fake'
            ? 'term=vt100\nnest_harness=other\nelectron_run_as_node=1\nssl_cert_file='
            : '',
      });

      await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });

      const env = fixture.envs[0] ?? {};
      expect(env.TERM).toBe('xterm-256color');
      expect(Object.keys(env).filter((key) => key.toLowerCase() === 'term')).toEqual(['TERM']);
      expect(Object.keys(env).filter((key) => key.toLowerCase() === 'nest_harness')).toEqual([
        'NEST_HARNESS',
      ]);
      expect(env.NEST_HARNESS).toBe('fake');
      expect(
        Object.keys(env).filter((key) => key.toLowerCase() === 'electron_run_as_node'),
      ).toEqual([]);
      expect(env.SSL_CERT_FILE).toBeUndefined();
      expect(env.ssl_cert_file).toBeUndefined();
    },
  );

  it('applies the overrides again when a session is resumed', async () => {
    const fixture = createEnvFixture({
      getHarnessEnv: (id) => (id === 'fake' ? 'NEST_ENV_RESUME=1' : ''),
    });

    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'fake',
    });
    expect(fixture.envs[0]?.NEST_ENV_RESUME).toBe('1');

    fixture.spawned[0]?.exit(0);
    expect(fixture.sessions.get(session.id).status).toBe('exited');

    await fixture.sessions.resume(session.id);

    expect(fixture.envs).toHaveLength(2);
    expect(fixture.envs[1]?.NEST_ENV_RESUME).toBe('1');
  });

  it('applies the env text to the custom profile', async () => {
    const fixture = createEnvFixture({
      harnesses: new HarnessRegistry({ fakeHarnessScript, customCommand: process.execPath }),
      getHarnessEnv: (id) => (id === 'custom' ? 'NEST_ENV_CUSTOM=1' : ''),
    });

    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'custom' });

    const env = fixture.envs[0] ?? {};
    expect(env.NEST_ENV_CUSTOM).toBe('1');
    expect(env.NEST_HARNESS).toBe('custom');
  });

  it('applies the env text to the shell terminal profile', async () => {
    const fixture = createEnvFixture({
      getHarnessEnv: (id) => (id === 'shell' ? 'NEST_ENV_SHELL=1' : ''),
    });

    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'shell' });

    const env = fixture.envs[0] ?? {};
    expect(env.NEST_ENV_SHELL).toBe('1');
    expect(env.NEST_HARNESS).toBe('shell');
  });

  it('sets an empty string for KEY="" and still removes KEY=', async () => {
    const originalCert = process.env.SSL_CERT_FILE;
    process.env.SSL_CERT_FILE = 'C:/corp/ca.pem';
    cleanup.push(() => {
      if (originalCert === undefined) delete process.env.SSL_CERT_FILE;
      else process.env.SSL_CERT_FILE = originalCert;
    });
    const fixture = createEnvFixture({
      getHarnessEnv: (id) => (id === 'fake' ? 'NO_PROXY=""\nSSL_CERT_FILE=' : ''),
    });

    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });

    expect(fixture.envs).toHaveLength(1);
    const env = fixture.envs[0] ?? {};
    expect(env.NO_PROXY).toBe('');
    expect('NO_PROXY' in env).toBe(true);
    expect('SSL_CERT_FILE' in env).toBe(false);
    expect(env.TERM).toBe('xterm-256color');
  });
});
