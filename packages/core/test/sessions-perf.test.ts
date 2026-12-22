import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newId, nowIso, type NestEvent, type Session } from '@nest/shared';
import { migrate, openDatabase, type Db } from '../src/db/database.js';
import { HarnessDiscovery, type FindOptions } from '../src/harness/discovery.js';
import { HarnessRegistry } from '../src/harness/registry.js';
import { ProjectService } from '../src/services/projects.js';
import {
  SessionService,
  type PtyProcess,
  type SessionServiceOptions,
} from '../src/services/sessions.js';
import { TaskService } from '../src/services/tasks.js';

/** Kept in step with `sessions.ts`; the bound the service trims to. */
const MAX_SCROLLBACK = 4 * 1024 * 1024;
/** Kept in step with `sessions.ts`; the evidence buffer the service freezes. */
const MAX_PROCESS_OUTPUT = 64 * 1024;

/**
 * In-process PTY. Output arrives exactly when the test says so, so a buffer
 * state can be compared with the reference string right after each chunk.
 */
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

  exit(exitCode = 0): void {
    for (const listener of this.exitListeners) listener({ exitCode });
  }
}

interface Fixture {
  root: string;
  workspace: string;
  db: Db;
  projects: ProjectService;
  tasks: TaskService;
  harnesses: HarnessRegistry;
  discovery: HarnessDiscovery;
  sessions: SessionService;
  /** Every service opened on this database, so all timers die before it closes. */
  services: SessionService[];
  events: NestEvent[];
  ptys: FakePty[];
  taskId: string;
}

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

function createFixture(options: SessionServiceOptions = {}): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-perf-'));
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

  const projects = new ProjectService(db);
  const tasks = new TaskService(db, projects, path.join(root, 'worktrees'));
  const harnesses = new HarnessRegistry({ fakeHarnessScript });
  const discovery = new HarnessDiscovery({
    homeDir: root,
    env: {},
    // No child processes: these tests never resolve a conversation id.
    run: async () => '',
  });

  const fixture: Fixture = {
    root,
    workspace,
    db,
    projects,
    tasks,
    harnesses,
    discovery,
    // Assigned by `makeService` right below.
    sessions: null as unknown as SessionService,
    services: [],
    events: [],
    ptys: [],
    taskId,
  };
  fixture.sessions = makeService(fixture, options);

  cleanup.push(() => {
    for (const service of fixture.services) {
      try {
        service.shutdownAll();
      } catch {
        // the database may already be closed
      }
    }
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(root, { recursive: true, force: true });
  });
  return fixture;
}

function makeService(fixture: Fixture, options: SessionServiceOptions = {}): SessionService {
  const service = new SessionService(
    fixture.db,
    fixture.tasks,
    fixture.harnesses,
    fixture.discovery,
    (event) => fixture.events.push(event),
    {
      snapshotIntervalMs: 0,
      ...options,
      spawnPty: () => {
        const pty = new FakePty();
        fixture.ptys.push(pty);
        return pty;
      },
    },
  );
  fixture.services.push(service);
  return service;
}

interface Started {
  session: Session;
  pty: FakePty;
}

async function startSession(fixture: Fixture, sessions = fixture.sessions): Promise<Started> {
  const session = await sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
  const pty = fixture.ptys[fixture.ptys.length - 1];
  if (!pty) throw new Error('the fake PTY was not created');
  return { session, pty };
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

function storedRow(fixture: Fixture, sessionId: string): { scrollback: string; position: number } {
  const row = fixture.db
    .prepare('SELECT scrollback, stream_position FROM sessions WHERE id = ?')
    .get(sessionId) as { scrollback: string; stream_position: number };
  return { scrollback: row.scrollback, position: Number(row.stream_position) };
}

describe('scrollback chunk buffer', () => {
  it('stays equivalent to concatenating chunks and slicing the tail', async () => {
    const fixture = createFixture();
    const { session, pty } = await startSession(fixture);
    let expected = '';
    let position = 0;

    const step = (chunk: string): void => {
      pty.emit(chunk);
      expected = (expected + chunk).slice(-MAX_SCROLLBACK);
      position += chunk.length;
      const snapshot = fixture.sessions.snapshot(session.id);
      expect(snapshot.data).toBe(expected);
      expect(snapshot.position).toBe(position);
    };

    // Sparse chunks that pass the window one at a time, the first trim cutting
    // into a whole chunk rather than at a boundary.
    step('a'.repeat(1_200_000));
    step('b'.repeat(1_100_000));
    step('c'.repeat(1_300_000));
    step('d'.repeat(900_000));

    // One chunk larger than the rest of the queue: the trim drops several
    // chunks and slices into what is left.
    step('z'.repeat(3_500_000));

    // Many small chunks past the window, then another batch that keeps pushing
    // after the queue compacted its dropped head.
    const many = Array.from({ length: 900 }, (_, index) => `<${index}>${'e'.repeat(4_990)}`);
    for (const chunk of many) pty.emit(chunk);
    expected = (expected + many.join('')).slice(-MAX_SCROLLBACK);
    position += many.reduce((total, chunk) => total + chunk.length, 0);
    expect(fixture.sessions.snapshot(session.id)).toEqual({ data: expected, position });

    const more = Array.from({ length: 200 }, (_, index) => `<${index}>${'g'.repeat(4_990)}`);
    for (const chunk of more) pty.emit(chunk);
    expected = (expected + more.join('')).slice(-MAX_SCROLLBACK);
    position += more.reduce((total, chunk) => total + chunk.length, 0);
    expect(fixture.sessions.snapshot(session.id)).toEqual({ data: expected, position });
  });

  it('replaces the whole buffer with the tail of one oversized chunk', async () => {
    const fixture = createFixture();
    const { session, pty } = await startSession(fixture);

    pty.emit('before-the-flood');
    const flood = `head-${'f'.repeat(MAX_SCROLLBACK + 4096)}`;
    pty.emit(flood);
    expect(fixture.sessions.snapshot(session.id)).toEqual({
      data: flood.slice(-MAX_SCROLLBACK),
      position: 'before-the-flood'.length + flood.length,
    });

    // The queue holds one chunk now, and a small append still trims it.
    pty.emit('-after');
    expect(fixture.sessions.snapshot(session.id).data).toBe(
      (flood.slice(-MAX_SCROLLBACK) + '-after').slice(-MAX_SCROLLBACK),
    );
  });

  it('persists exactly the snapshot tail that its position covers', async () => {
    const fixture = createFixture({ snapshotBytes: 1_000 });
    const { session, pty } = await startSession(fixture);
    let stream = '';

    const step = (chunk: string): void => {
      pty.emit(chunk);
      stream = (stream + chunk).slice(-MAX_SCROLLBACK);
      fixture.sessions.flushSnapshots();
      const row = storedRow(fixture, session.id);
      // The crash snapshot keeps the last `snapshotBytes` units and the
      // position of the end of the stream, so recovery cannot replay a gap.
      expect(row.scrollback).toBe(stream.slice(-1_000));
      expect(row.position).toBe(fixture.sessions.snapshot(session.id).position);
    };

    step('x'.repeat(700));
    step('y'.repeat(50_000));
    step('z'.repeat(MAX_SCROLLBACK + 300_000));

    // A tail read never needs the whole window: with a limit above the buffer
    // it still returns everything there is.
    const small = makeService(fixture, { snapshotBytes: 2_000 });
    const second = await startSession(fixture, small);
    const pty2 = fixture.ptys[fixture.ptys.length - 1]!;
    expect(pty2).not.toBe(pty);
    pty2.emit('short-output');
    small.flushSnapshots();
    expect(storedRow(fixture, second.session.id)).toEqual({
      scrollback: 'short-output',
      position: 'short-output'.length,
    });
  });

  it('keeps a resumed initial buffer equivalent across its first chunk', async () => {
    const fixture = createFixture();
    const { session } = await startSession(fixture);
    fixture.ptys[0]!.exit(0);
    await waitFor(() => fixture.sessions.get(session.id).status === 'exited');

    // A stored window above the bound is what a resume has to rebuild from.
    const stored = 'q'.repeat(MAX_SCROLLBACK + 100);
    fixture.db
      .prepare('UPDATE sessions SET scrollback = ?, stream_position = ? WHERE id = ?')
      .run(stored, stored.length, session.id);

    const resumed = await fixture.sessions.resume(session.id);
    const pty = fixture.ptys[fixture.ptys.length - 1]!;
    const initial = fixture.sessions.snapshot(resumed.id);
    expect(initial.data.startsWith(stored)).toBe(true);
    expect(initial.data).toContain('── resume Fake harness ──');
    expect(initial.position).toBe(stored.length + (initial.data.length - stored.length));

    pty.emit('-tail');
    expect(fixture.sessions.snapshot(resumed.id).data).toBe(
      (initial.data + '-tail').slice(-MAX_SCROLLBACK),
    );
  });
});

describe('process output evidence', () => {
  it('freezes at MAX_PROCESS_OUTPUT once the stream passes it', async () => {
    const fixture = createFixture();
    const findSpy = vi.spyOn(fixture.discovery, 'find');
    const { session, pty } = await startSession(fixture);

    const captured = (call: unknown[] | undefined): string => {
      const options = call?.[3] as FindOptions | undefined;
      return options?.processOutput ?? '';
    };

    // The first lookup happens at launch, before any output exists.
    expect(findSpy.mock.calls.length).toBe(1);
    expect(captured(findSpy.mock.calls.at(-1))).toBe('');

    const head = `head-${'o'.repeat(70_000)}`;
    pty.emit(head);
    await waitFor(() => findSpy.mock.calls.length >= 2);
    const capped = captured(findSpy.mock.calls.at(-1));
    expect(capped).toBe(head.slice(0, MAX_PROCESS_OUTPUT));

    // Later output cannot change the evidence: the buffer is frozen, so the
    // concat is skipped as well.
    pty.emit('m'.repeat(20_000));
    fixture.sessions.write(session.id, 'x');
    await waitFor(() => findSpy.mock.calls.length >= 3);
    expect(captured(findSpy.mock.calls.at(-1))).toBe(capped);
    expect(capped.length).toBe(MAX_PROCESS_OUTPUT);
  });
});

describe('session metadata reads', () => {
  it('lists, gets and emits sessions without selecting the scrollback blob', async () => {
    const fixture = createFixture();
    const longScrollback = 'SCROLLBACK-'.repeat(200_000);
    const sessionId = newId();
    const timestamp = nowIso();
    fixture.db
      .prepare(
        `INSERT INTO sessions (id, task_id, harness_id, title, status, cwd, scrollback, stream_position, resume_mode, created_at, updated_at)
         VALUES (?, ?, 'fake', 'Fake harness', 'exited', ?, ?, 0, 'latest', ?, ?)`,
      )
      .run(sessionId, fixture.taskId, fixture.workspace, longScrollback, timestamp, timestamp);

    // Record every statement the service prepares from here on.
    const prepared: string[] = [];
    const originalPrepare = fixture.db.prepare.bind(fixture.db);
    const patched = fixture.db as unknown as {
      prepare: (sql: string) => ReturnType<Db['prepare']>;
    };
    patched.prepare = (sql: string) => {
      prepared.push(sql);
      return originalPrepare(sql);
    };

    const sessions = makeService(fixture);
    const expected: Session = {
      id: sessionId,
      taskId: fixture.taskId,
      harnessId: 'fake',
      title: 'Fake harness',
      status: 'exited',
      resumeOnStart: false,
      cwd: fixture.workspace,
      exitCode: null,
      harnessSessionId: null,
      resumeMode: 'latest',
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    expect(sessions.list(fixture.taskId)).toEqual([expected]);
    expect(sessions.list()).toEqual([expected]);

    const sessionSelects = (): string[] =>
      prepared.filter((sql) => /^\s*SELECT/i.test(sql) && /FROM sessions/i.test(sql));
    expect(sessionSelects().length).toBeGreaterThan(0);
    for (const sql of sessionSelects()) {
      expect(sql).not.toMatch(/scrollback/i);
      expect(sql).not.toMatch(/SELECT\s+\*/i);
      expect(sql).toContain('stream_position');
    }

    prepared.length = 0;
    expect(sessions.get(sessionId)).toEqual(expected);
    expect(sessionSelects()).toHaveLength(1);

    // The connection's statement cache answers a repeated read: the service asks
    // for the same SQL text each time and `openDatabase` compiles it once (the
    // cache itself is covered by db.test.ts).
    prepared.length = 0;
    expect(sessions.get(sessionId)).toEqual(expected);
    expect(sessions.get(sessionId)).toEqual(expected);
    expect(prepared).toHaveLength(2);
    expect(new Set(prepared).size).toBe(1);

    // `emitSession` reads the same metadata columns, never the whole row.
    prepared.length = 0;
    expect(sessions.rename(sessionId, '  Parser\twork  ').title).toBe('Parser work');
    for (const sql of sessionSelects()) {
      expect(sql).not.toMatch(/scrollback/i);
      expect(sql).not.toMatch(/SELECT\s+\*/i);
    }
    expect(fixture.events).toContainEqual({
      type: 'session:status',
      session: expect.objectContaining({ id: sessionId, title: 'Parser work' }),
    });

    // The blob is still stored; only the metadata paths skip it.
    expect(sessions.snapshot(sessionId)).toEqual({ data: longScrollback, position: 0 });

    patched.prepare = originalPrepare;
  });
});
