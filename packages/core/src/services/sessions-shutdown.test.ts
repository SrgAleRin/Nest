import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newId, nowIso } from '@nest/shared';
import { migrate, openDatabase, type Db } from '../db/database.js';
import { HarnessDiscovery } from '../harness/discovery.js';
import { HarnessRegistry } from '../harness/registry.js';
import { ProjectService } from './projects.js';
import { SessionService, type PtyProcess, type SessionShutdownPhase } from './sessions.js';
import { TaskService } from './tasks.js';

/**
 * In-process PTY that records every write, so a test can see exactly which
 * interrupts reached it, and that can act like a harness which saves its state
 * and exits as soon as Ctrl+C arrives.
 */
class FakePty implements PtyProcess {
  killed = false;
  /** Every string written to the PTY, in order. */
  readonly writes: string[] = [];
  /** Exit on the first Ctrl+C, the way a well-behaved harness does. */
  exitOnInterrupt = false;
  private readonly dataListeners: Array<(data: string) => void> = [];
  private readonly exitListeners: Array<(event: { exitCode: number }) => void> = [];

  constructor(readonly pid?: number) {}

  onData(listener: (data: string) => void): void {
    this.dataListeners.push(listener);
  }

  onExit(listener: (event: { exitCode: number }) => void): void {
    this.exitListeners.push(listener);
  }

  write(data: string): void {
    this.writes.push(data);
    if (this.exitOnInterrupt && data === '\x03') this.exit(0);
  }

  resize(_cols: number, _rows: number): void {}

  kill(): void {
    this.killed = true;
  }

  /** Delivers output to the session, as the PTY's own data event would. */
  emitData(data: string): void {
    for (const listener of this.dataListeners) listener(data);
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

interface ShutdownFixture {
  db: Db;
  sessions: SessionService;
  spawned: FakePty[];
  taskId: string;
  workspace: string;
}

/**
 * One service over an in-memory database whose PTYs are the given fakes, handed
 * out in spawn order.
 */
function createFixture(ptys: FakePty[]): ShutdownFixture {
  const db = openDatabase(':memory:');
  migrate(db);
  const workspace = `shutdown-workspace-${newId()}`;
  const taskId = newId();
  seedProjectAndCheckout(db, workspace, taskId);

  const projects = new ProjectService(db);
  const tasks = new TaskService(db, projects, '');
  const harnesses = new HarnessRegistry({ fakeHarnessScript });
  const discovery = new HarnessDiscovery({ homeDir: workspace, env: {}, run: async () => '' });
  const spawned: FakePty[] = [];
  const queue = [...ptys];
  const sessions = new SessionService(db, tasks, harnesses, discovery, () => {}, {
    snapshotIntervalMs: 0,
    spawnPty: () => {
      const pty = queue.shift();
      if (!pty) throw new Error('no fake PTY left for this spawn');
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

interface SessionRow {
  status: string;
  resume_on_start: number;
  stop_requested: number;
}

function readRow(db: Db, sessionId: string): SessionRow {
  const row = db
    .prepare('SELECT status, resume_on_start, stop_requested FROM sessions WHERE id = ?')
    .get(sessionId) as unknown as SessionRow | undefined;
  if (!row) throw new Error(`session ${sessionId} has no row`);
  return row;
}

describe('shutdownGracefully', () => {
  it('lets a harness that exits on the interrupt finish without a kill', async () => {
    const pty = new FakePty(5101);
    pty.exitOnInterrupt = true;
    const fixture = createFixture([pty]);
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });

    const phases: SessionShutdownPhase[] = [];
    const killTree = vi.fn(async () => {});
    const report = await fixture.sessions.shutdownGracefully({
      graceMs: 200,
      killTree,
      onPhase: (phase) => phases.push(phase),
    });

    expect(report).toEqual({ exited: 1, forced: 0 });
    expect(killTree).not.toHaveBeenCalled();
    expect(pty.killed).toBe(false);
    expect(pty.writes).toEqual(['\x03']);
    expect(phases).toEqual(['interrupt', 'done']);
    expect(readRow(fixture.db, session.id)).toEqual({
      status: 'exited',
      resume_on_start: 1,
      stop_requested: 0,
    });
  });

  it('tree-kills a harness that ignores both interrupts', async () => {
    const pty = new FakePty(5202);
    const fixture = createFixture([pty]);
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });

    const phases: SessionShutdownPhase[] = [];
    const killTree = vi.fn(async (_pid: number) => {});
    const startedAt = Date.now();
    const report = await fixture.sessions.shutdownGracefully({
      graceMs: 200,
      killTree,
      onPhase: (phase) => phases.push(phase),
    });
    const elapsed = Date.now() - startedAt;

    expect(report).toEqual({ exited: 0, forced: 1 });
    expect(killTree).toHaveBeenCalledTimes(1);
    expect(killTree).toHaveBeenCalledWith(5202);
    expect(phases).toContain('tree-kill');
    expect(elapsed).toBeGreaterThanOrEqual(200);
    expect(pty.writes).toEqual(['\x03', '\x03']);
    expect(readRow(fixture.db, session.id).resume_on_start).toBe(1);
  });

  it('force-kills a session that survives the tree kill and keeps its scrollback', async () => {
    const pty = new FakePty(5303);
    const fixture = createFixture([pty]);
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    pty.emitData('scrollback before the quit');

    const phases: SessionShutdownPhase[] = [];
    const killTree = vi.fn(async (_pid: number) => {});
    const report = await fixture.sessions.shutdownGracefully({
      graceMs: 200,
      killTree,
      onPhase: (phase) => phases.push(phase),
    });

    expect(report).toEqual({ exited: 0, forced: 1 });
    expect(killTree).toHaveBeenCalledWith(5303);
    expect(pty.killed).toBe(true);
    expect(phases).toContain('forced');
    expect(fixture.sessions.scrollback(session.id)).toContain('scrollback before the quit');
  });

  it('leaves a session the user already stopped without a keypress or a resume flag', async () => {
    const pty = new FakePty(5404);
    const fixture = createFixture([pty]);
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    fixture.sessions.stop(session.id);

    const killTree = vi.fn(async (_pid: number) => {});
    await fixture.sessions.shutdownGracefully({ graceMs: 200, killTree });

    expect(pty.writes).toEqual([]);
    expect(readRow(fixture.db, session.id)).toEqual({
      status: 'exited',
      resume_on_start: 0,
      stop_requested: 1,
    });
  });

  it('does not try to tree-kill a PTY that exposes no pid', async () => {
    const pty = new FakePty(undefined);
    const fixture = createFixture([pty]);
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });

    const killTree = vi.fn(async (_pid: number) => {});
    const report = await fixture.sessions.shutdownGracefully({ graceMs: 200, killTree });

    expect(report).toEqual({ exited: 0, forced: 1 });
    expect(killTree).not.toHaveBeenCalled();
    expect(pty.killed).toBe(true);
    expect(readRow(fixture.db, session.id).status).toBe('exited');
  });

  it('counts one session that exited and one that had to be killed', async () => {
    const compliant = new FakePty(5505);
    compliant.exitOnInterrupt = true;
    const stubborn = new FakePty(5506);
    const fixture = createFixture([compliant, stubborn]);
    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });

    const killTree = vi.fn(async (_pid: number) => {});
    const report = await fixture.sessions.shutdownGracefully({ graceMs: 200, killTree });

    expect(report).toEqual({ exited: 1, forced: 1 });
    expect(killTree).toHaveBeenCalledTimes(1);
    expect(killTree).toHaveBeenCalledWith(5506);
    expect(compliant.writes).toEqual(['\x03']);
    expect(stubborn.writes).toEqual(['\x03', '\x03']);
  });

  it('does nothing at all when no session is live', async () => {
    const fixture = createFixture([]);
    const onPhase = vi.fn();
    const report = await fixture.sessions.shutdownGracefully({ graceMs: 200, onPhase });

    expect(report).toEqual({ exited: 0, forced: 0 });
    expect(onPhase).not.toHaveBeenCalled();
  });
});
