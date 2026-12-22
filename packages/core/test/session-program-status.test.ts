import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { newId, nowIso, type HarnessProfile, type NestEvent } from '@nest/shared';
import { migrate, openDatabase, type Db } from '../src/db/database.js';
import { PROGRAM_STATUS_REPLY } from '../src/harness/programStatus.js';
import { HarnessDiscovery } from '../src/harness/discovery.js';
import { HarnessRegistry } from '../src/harness/registry.js';
import { ProjectService } from '../src/services/projects.js';
import { SessionService, type PtyProcess } from '../src/services/sessions.js';
import { TaskService } from '../src/services/tasks.js';

/** In-process PTY: the test decides when output arrives. */
class FakePty implements PtyProcess {
  readonly written: string[] = [];
  killed = false;
  private dataListeners: Array<(data: string) => void> = [];
  private exitListeners: Array<(event: { exitCode: number }) => void> = [];

  onData(listener: (data: string) => void): void {
    this.dataListeners.push(listener);
  }

  onExit(listener: (event: { exitCode: number }) => void): void {
    this.exitListeners.push(listener);
  }

  write(data: string): void {
    this.written.push(data);
  }

  resize(): void {}

  kill(): void {
    this.killed = true;
  }

  emit(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }
}

interface Fixture {
  root: string;
  db: Db;
  sessions: SessionService;
  ptys: FakePty[];
  events: NestEvent[];
  taskId: string;
  spawnEnvs: Array<Record<string, string>>;
}

/** A registry that knows `pi` without the real binary: the tests only need its env. */
class TestHarnessRegistry extends HarnessRegistry {
  override get(id: string, options: { allowDisabled?: boolean } = {}): HarnessProfile {
    if (id === 'pi') {
      return {
        id: 'pi',
        label: 'pi',
        description: 'pi',
        command: 'pi',
        args: [],
        resumeArgs: [],
        available: true,
        source: 'builtin',
      };
    }
    return super.get(id, options);
  }
}

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const step of cleanups.splice(0).reverse()) step();
});

function createFixture(options: { readyMinTurnMs?: number } = {}): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-program-status-'));
  const db = openDatabase(path.join(root, 'nest.db'));
  migrate(db);

  const workspace = path.join(root, 'repo');
  mkdirSync(workspace, { recursive: true });

  const projectId = newId();
  const taskId = newId();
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

  const events: NestEvent[] = [];
  const ptys: FakePty[] = [];
  const spawnEnvs: Array<Record<string, string>> = [];
  const projects = new ProjectService(db);
  const tasks = new TaskService(db, projects, path.join(root, 'worktrees'));
  const harnesses = new TestHarnessRegistry({ fakeHarnessScript });
  const discovery = new HarnessDiscovery({ homeDir: root, env: {}, run: async () => '' });
  const sessions = new SessionService(
    db,
    tasks,
    harnesses,
    discovery,
    (event) => events.push(event),
    {
      snapshotIntervalMs: 0,
      pasteSubmitDelayMs: 0,
      idleAfterMs: 200,
      outputPromoteMs: 100,
      repaintCooldownMs: 150,
      inputEchoMs: 300,
      readyMinTurnMs: options.readyMinTurnMs,
      spawnPty: (command, args, cwd, input) => {
        spawnEnvs.push(input.env);
        const pty = new FakePty();
        ptys.push(pty);
        return pty;
      },
    },
  );

  cleanups.push(() => {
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
    rmSync(root, { recursive: true, force: true });
  });

  return { root, db, sessions, ptys, events, taskId, spawnEnvs };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await sleep(10);
  }
}

const status = (fixture: Fixture, id: string): string => fixture.sessions.get(id).status;

async function startIdle(fixture: Fixture): Promise<{ id: string; pty: FakePty }> {
  const session = await fixture.sessions.start({
    taskId: fixture.taskId,
    harnessId: 'fake',
  });
  await waitFor(() => status(fixture, session.id) === 'idle');
  return { id: session.id, pty: fixture.ptys[0]! };
}

/** Emits one OSC 7501 report with a string terminator. */
function report(pty: FakePty, body: string): void {
  pty.emit(`\x1b]7501;${body}\x1b\\`);
}

describe('program-reported session status (OSC 7501)', () => {
  it('answers the feature detection query without starting a turn', async () => {
    const fixture = createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'fake',
    });
    const pty = fixture.ptys[0]!;

    pty.emit('\x1b]7501;?\x1b\\');

    expect(pty.written).toEqual([PROGRAM_STATUS_REPLY]);
    expect(status(fixture, session.id)).toBe('running');
  });

  it('keeps a working session running through the silence window', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    report(pty, 'state=working');
    expect(status(fixture, id)).toBe('running');

    await sleep(500);
    expect(status(fixture, id)).toBe('running');
  });

  it('turns a blocked report into needs_input and an attention event', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    report(pty, 'state=blocked:kind=permission');

    expect(status(fixture, id)).toBe('needs_input');
    const attention = fixture.events.filter(
      (event) => event.type === 'session:attention' && event.sessionId === id,
    );
    expect(attention).toHaveLength(1);

    pty.emit('still waiting');
    pty.emit('still waiting');
    await sleep(300);
    expect(status(fixture, id)).toBe('needs_input');

    report(pty, 'state=working');
    expect(status(fixture, id)).toBe('running');
  });

  it('keeps a finished turn idle while the output keeps arriving', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    report(pty, 'state=done');
    expect(status(fixture, id)).toBe('idle');

    const timer = setInterval(() => pty.emit('frame'), 20);
    try {
      await sleep(500);
      expect(status(fixture, id)).toBe('idle');
    } finally {
      clearInterval(timer);
    }
  });

  it('ends a turn the user started', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    fixture.sessions.write(id, 'go\r');
    expect(status(fixture, id)).toBe('running');

    report(pty, 'state=done');
    expect(status(fixture, id)).toBe('idle');
  });

  it('turns a long finished turn ready and keeps output from clearing it', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id, pty } = await startIdle(fixture);

    fixture.sessions.write(id, 'go\r');
    await sleep(120);
    report(pty, 'state=working');
    report(pty, 'state=done');
    expect(status(fixture, id)).toBe('ready');
    expect(fixture.events.filter((event) => event.type === 'session:attention')).toHaveLength(1);

    const timer = setInterval(() => pty.emit('frame'), 20);
    try {
      await sleep(250);
      expect(status(fixture, id)).toBe('ready');
    } finally {
      clearInterval(timer);
    }
  });

  it('keeps a cancelled, errored or untracked report idle instead of ready', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id, pty } = await startIdle(fixture);

    // A startup done report has no observed turn behind it.
    report(pty, 'state=done');
    expect(status(fixture, id)).toBe('idle');

    // A long turn cancelled to idle or ended in error is not ready.
    fixture.sessions.write(id, 'go\r');
    await sleep(120);
    report(pty, 'state=working');
    report(pty, 'state=idle');
    expect(status(fixture, id)).toBe('idle');

    fixture.sessions.write(id, 'again\r');
    await sleep(120);
    report(pty, 'state=working');
    report(pty, 'state=error');
    expect(status(fixture, id)).toBe('idle');
  });

  it('clears a ready session when the program later reports an error', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id, pty } = await startIdle(fixture);

    fixture.sessions.write(id, 'go\r');
    await sleep(120);
    report(pty, 'state=working');
    report(pty, 'state=done');
    expect(status(fixture, id)).toBe('ready');

    // A repeated `done` keeps it ready; a failure has to clear it.
    report(pty, 'state=done');
    expect(status(fixture, id)).toBe('ready');
    report(pty, 'state=error');
    expect(status(fixture, id)).toBe('idle');
  });

  it('lets the user answer a blocked prompt and follows the next report', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    report(pty, 'state=blocked');
    expect(status(fixture, id)).toBe('needs_input');

    fixture.sessions.write(id, 'y');
    expect(status(fixture, id)).toBe('running');

    report(pty, 'state=idle');
    expect(status(fixture, id)).toBe('idle');
  });

  it('returns to the turn heuristics when the program clears its record', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    report(pty, 'state=working');
    expect(status(fixture, id)).toBe('running');

    report(pty, 'state=clear');
    expect(status(fixture, id)).toBe('running');

    await waitFor(() => status(fixture, id) === 'idle');
  });

  it('asks pi to report its state without a detection round trip', async () => {
    const fixture = createFixture();
    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'pi' });
    expect(fixture.spawnEnvs[0]?.PI_PROGRAM_STATUS).toBe('1');
  });

  it('leaves PI_PROGRAM_STATUS alone for other harnesses and for an explicit setting', async () => {
    const fixture = createFixture();
    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    expect(fixture.spawnEnvs[0]?.PI_PROGRAM_STATUS).toBeUndefined();

    process.env.PI_PROGRAM_STATUS = '0';
    try {
      await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'pi' });
      expect(fixture.spawnEnvs[1]?.PI_PROGRAM_STATUS).toBe('0');
    } finally {
      delete process.env.PI_PROGRAM_STATUS;
    }
  });
});
