import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { newId, nowIso, type NestEvent } from '@nest/shared';
import { migrate, openDatabase, type Db } from '../src/db/database.js';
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

  emitExit(exitCode: number): void {
    for (const listener of this.exitListeners) listener({ exitCode });
  }
}

interface Fixture {
  root: string;
  db: Db;
  sessions: SessionService;
  ptys: FakePty[];
  events: NestEvent[];
  taskId: string;
}

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const step of cleanups.splice(0).reverse()) step();
});

function createFixture(options: { readyMinTurnMs?: number } = {}): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-turn-status-'));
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
  const projects = new ProjectService(db);
  const tasks = new TaskService(db, projects, path.join(root, 'worktrees'));
  const harnesses = new HarnessRegistry({ fakeHarnessScript });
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
      idleAfterMs: 400,
      outputPromoteMs: 200,
      repaintCooldownMs: 150,
      inputEchoMs: 300,
      readyMinTurnMs: options.readyMinTurnMs,
      spawnPty: () => {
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

  return { root, db, sessions, ptys, events, taskId };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await sleep(10);
  }
}

describe('turn-based session status', () => {
  it('goes idle when a session never prints anything', async () => {
    const fixture = createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'fake',
    });

    await waitFor(() => status(fixture, session.id) === 'idle');
    expect(status(fixture, session.id)).toBe('idle');
  });

  it('stays running across a silent gap inside a turn', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    fixture.sessions.write(id, 'go\r');
    expect(status(fixture, id)).toBe('running');

    await sleep(150);
    expect(status(fixture, id)).toBe('running');

    pty.emit('frame');
    expect(status(fixture, id)).toBe('running');

    await waitFor(() => status(fixture, id) === 'idle');
  });

  it('keeps an idle session idle for a one-off burst of output', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    pty.emit('one');
    pty.emit('two');
    pty.emit('three');

    await sleep(300);
    expect(status(fixture, id)).toBe('idle');
  });

  it('marks an idle session busy when output keeps arriving', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    const timer = setInterval(() => pty.emit('frame'), 20);
    try {
      await sleep(500);
      expect(status(fixture, id)).toBe('running');
    } finally {
      clearInterval(timer);
    }

    await waitFor(() => status(fixture, id) === 'idle');
  });

  it('ignores the repaint after a resize', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    fixture.sessions.resize(id, 120, 40);
    pty.emit('one');
    pty.emit('two');
    pty.emit('three');

    expect(status(fixture, id)).toBe('idle');
  });

  it('ignores the repaint after a terminal protocol reply', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    fixture.sessions.write(id, '\x1b[I');
    pty.emit('one');
    pty.emit('two');
    pty.emit('three');

    expect(status(fixture, id)).toBe('idle');
  });

  it('ignores the echo of typed input', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    for (let index = 0; index < 12; index += 1) {
      fixture.sessions.write(id, 'x');
      pty.emit('x');
      await sleep(40);
    }

    expect(status(fixture, id)).toBe('idle');
  });

  it('treats a bracketed paste with newlines as text, not as a submission', async () => {
    const fixture = createFixture();
    const { id } = await startIdle(fixture);

    fixture.sessions.write(id, '\x1b[200~a\rb\x1b[201~');
    expect(status(fixture, id)).toBe('idle');

    fixture.sessions.write(id, '\x1b[200~a\rb\x1b[201~\r');
    expect(status(fixture, id)).toBe('running');
  });

  it('keeps a hook idle through the frames that follow', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'busy',
      rawEvent: 'userPromptSubmitted',
    });
    expect(status(fixture, id)).toBe('running');

    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'idle',
      rawEvent: 'agentStop',
    });
    expect(status(fixture, id)).toBe('idle');

    const timer = setInterval(() => pty.emit('frame'), 20);
    try {
      await sleep(500);
      expect(status(fixture, id)).toBe('idle');
    } finally {
      clearInterval(timer);
    }
  });

  it('lets output promote a session no hook reported', async () => {
    const fixture = createFixture();
    const { id, pty } = await startIdle(fixture);

    const timer = setInterval(() => pty.emit('frame'), 20);
    try {
      await sleep(500);
      expect(status(fixture, id)).toBe('running');
    } finally {
      clearInterval(timer);
    }
  });

  it('does not mark a quick paste busy, and marks a submitted prompt busy', async () => {
    const fixture = createFixture();
    const { id } = await startIdle(fixture);

    await fixture.sessions.askAgent({
      taskId: fixture.taskId,
      sessionId: id,
      prompt: 'hello',
      submit: false,
    });
    expect(status(fixture, id)).toBe('idle');

    await fixture.sessions.askAgent({ taskId: fixture.taskId, sessionId: id, prompt: 'hello' });
    expect(status(fixture, id)).toBe('running');
  });

  it('marks a long turn ready only when the harness reports it completed', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id, pty } = await startIdle(fixture);

    fixture.sessions.write(id, 'go\r');
    expect(status(fixture, id)).toBe('running');
    await sleep(120);

    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'ready',
      rawEvent: 'agentStop',
    });
    expect(status(fixture, id)).toBe('ready');
    expect(fixture.events.filter((event) => event.type === 'session:attention')).toHaveLength(1);

    // Frames after the turn must not turn it back into running.
    pty.emit('frame');
    await sleep(200);
    expect(status(fixture, id)).toBe('ready');

    // A new submission starts the next turn.
    fixture.sessions.write(id, 'more\r');
    expect(status(fixture, id)).toBe('running');
  });

  it('keeps a short, cancelled or untracked turn idle instead of ready', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id } = await startIdle(fixture);

    // No turn was observed: a stray end-of-turn report is not a ready task.
    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'ready',
      rawEvent: 'agentStop',
    });
    expect(status(fixture, id)).toBe('idle');

    // A blip shorter than the ready window settles in idle.
    fixture.sessions.write(id, 'quick\r');
    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'ready',
      rawEvent: 'agentStop',
    });
    expect(status(fixture, id)).toBe('idle');

    // A long turn that was interrupted or failed is not ready either.
    fixture.sessions.write(id, 'cancel\r');
    await sleep(120);
    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'claude',
      kind: 'idle',
      rawEvent: 'Interrupt',
    });
    expect(status(fixture, id)).toBe('idle');
  });

  it('never reports ready from silence alone', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id } = await startIdle(fixture);

    fixture.sessions.write(id, 'go\r');
    await waitFor(() => status(fixture, id) === 'idle');
    expect(status(fixture, id)).toBe('idle');
  });

  it('clears ready when the harness later reports an aborted turn or a session end', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id } = await startIdle(fixture);

    fixture.sessions.write(id, 'go\r');
    await sleep(120);
    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'ready',
      rawEvent: 'agentStop',
    });
    expect(status(fixture, id)).toBe('ready');

    // A repeated completed-turn report keeps the session ready.
    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'ready',
      rawEvent: 'agentStop',
    });
    expect(status(fixture, id)).toBe('ready');

    // The session then ends: `ready` must not survive it.
    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'idle',
      rawEvent: 'sessionEnd',
    });
    expect(status(fixture, id)).toBe('idle');
  });

  it('keeps a report that arrives after the silence window closed the turn idle', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id } = await startIdle(fixture);

    fixture.sessions.write(id, 'go\r');
    await waitFor(() => status(fixture, id) === 'idle');
    await sleep(120);

    // The turn is over as far as Nest can tell, so a late report has no turn
    // behind it and must not claim the task is ready.
    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'ready',
      rawEvent: 'agentStop',
    });
    expect(status(fixture, id)).toBe('idle');

    // The next turn is measured from its own start, not from the stale one.
    fixture.sessions.write(id, 'again\r');
    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'ready',
      rawEvent: 'agentStop',
    });
    expect(status(fixture, id)).toBe('idle');
  });

  it('settles a ready session to idle after the user acknowledges it', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id } = await startReady(fixture);
    expect(status(fixture, id)).toBe('ready');

    const before = fixture.sessions.get(id);
    const eventsBefore = fixture.events.length;
    const attentionBefore = attentionCount(fixture);

    fixture.sessions.acknowledgeReady(id);

    const after = fixture.sessions.get(id);
    expect(after.status).toBe('idle');
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(fixture.events.slice(eventsBefore)).toEqual([
      { type: 'session:status', session: after },
    ]);
    expect(attentionCount(fixture)).toBe(attentionBefore);
  });

  it('treats a repeated acknowledgement as a harmless no-op', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id } = await startReady(fixture);

    fixture.sessions.acknowledgeReady(id);
    expect(status(fixture, id)).toBe('idle');
    const eventsAfterFirst = fixture.events.length;

    fixture.sessions.acknowledgeReady(id);
    expect(status(fixture, id)).toBe('idle');
    expect(fixture.events).toHaveLength(eventsAfterFirst);
  });

  it('does not alter running, idle, needs_input or exited sessions', async () => {
    const running = createFixture({ readyMinTurnMs: 80 });
    const run = await startIdle(running);
    running.sessions.write(run.id, 'go\r');
    expect(status(running, run.id)).toBe('running');
    running.sessions.acknowledgeReady(run.id);
    expect(status(running, run.id)).toBe('running');

    const idle = createFixture({ readyMinTurnMs: 80 });
    const settled = await startIdle(idle);
    expect(status(idle, settled.id)).toBe('idle');
    idle.sessions.acknowledgeReady(settled.id);
    expect(status(idle, settled.id)).toBe('idle');

    const waiting = createFixture({ readyMinTurnMs: 80 });
    const prompt = await startIdle(waiting);
    waiting.sessions.handleHookEvent({
      sessionId: prompt.id,
      harnessId: 'copilot',
      kind: 'attention',
      rawEvent: 'permissionRequest',
    });
    expect(status(waiting, prompt.id)).toBe('needs_input');
    const attentionBefore = attentionCount(waiting);
    waiting.sessions.acknowledgeReady(prompt.id);
    expect(status(waiting, prompt.id)).toBe('needs_input');
    expect(attentionCount(waiting)).toBe(attentionBefore);

    const ended = createFixture({ readyMinTurnMs: 80 });
    const exited = await startReady(ended);
    exited.pty.emitExit(0);
    expect(status(ended, exited.id)).toBe('exited');
    ended.sessions.acknowledgeReady(exited.id);
    expect(status(ended, exited.id)).toBe('exited');
  });

  it('ignores acknowledgement for a missing or stopping session', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    expect(() => fixture.sessions.acknowledgeReady('missing-session')).not.toThrow();
    expect(fixture.events).toHaveLength(0);

    const { id } = await startReady(fixture);
    fixture.sessions.stop(id);
    fixture.sessions.acknowledgeReady(id);
    expect(status(fixture, id)).toBe('ready');
  });

  it('lets a new turn that starts before acknowledgement win', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id } = await startReady(fixture);

    fixture.sessions.write(id, 'more\r');
    expect(status(fixture, id)).toBe('running');

    fixture.sessions.acknowledgeReady(id);
    expect(status(fixture, id)).toBe('running');
  });

  it('stays idle on a repeated completed report after acknowledgement until a new turn completes', async () => {
    const fixture = createFixture({ readyMinTurnMs: 80 });
    const { id } = await startReady(fixture);

    fixture.sessions.acknowledgeReady(id);
    expect(status(fixture, id)).toBe('idle');
    const attentionBefore = attentionCount(fixture);

    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'ready',
      rawEvent: 'agentStop',
    });
    expect(status(fixture, id)).toBe('idle');
    expect(attentionCount(fixture)).toBe(attentionBefore);

    fixture.sessions.write(id, 'again\r');
    await sleep(120);
    fixture.sessions.handleHookEvent({
      sessionId: id,
      harnessId: 'copilot',
      kind: 'ready',
      rawEvent: 'agentStop',
    });
    expect(status(fixture, id)).toBe('ready');
  });
});

const status = (fixture: Fixture, id: string): string => fixture.sessions.get(id).status;

const attentionCount = (fixture: Fixture): number =>
  fixture.events.filter((event) => event.type === 'session:attention').length;

async function startIdle(fixture: Fixture): Promise<{ id: string; pty: FakePty }> {
  const session = await fixture.sessions.start({
    taskId: fixture.taskId,
    harnessId: 'fake',
  });
  await waitFor(() => status(fixture, session.id) === 'idle');
  return { id: session.id, pty: fixture.ptys[0]! };
}

async function startReady(fixture: Fixture): Promise<{ id: string; pty: FakePty }> {
  const started = await startIdle(fixture);
  fixture.sessions.write(started.id, 'go\r');
  await sleep(120);
  fixture.sessions.handleHookEvent({
    sessionId: started.id,
    harnessId: 'copilot',
    kind: 'ready',
    rawEvent: 'agentStop',
  });
  return started;
}
