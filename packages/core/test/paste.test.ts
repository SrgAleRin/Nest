import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { newId, nowIso } from '@nest/shared';
import { migrate, openDatabase, type Db } from '../src/db/database.js';
import { HarnessDiscovery } from '../src/harness/discovery.js';
import { buildPaste, buildPasteChunks, pasteSubmitDelayMs } from '../src/harness/paste.js';
import { HarnessRegistry } from '../src/harness/registry.js';
import { ProjectService } from '../src/services/projects.js';
import { SessionService, type PtyProcess } from '../src/services/sessions.js';
import { TaskService } from '../src/services/tasks.js';

/**
 * Multi-line input. Bracketed paste keeps a review note as one input; profiles
 * that do not understand `CSI 200~` get plain submitted lines instead.
 */

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);
const NOTE = 'Review comment — src/a.ts:3 (new)\n\nShould this be guarded?\n';

/** Polls until the condition holds, so a real timer needs no fake clock. */
async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

it('submits a multiline batch once in a line-based harness', () => {
  expect(buildPaste('First:\ttext\r\n\nSecond: more\n', 'line', { singleSubmission: true })).toBe(
    'First: text\\n\\nSecond: more\r',
  );
});

class FakePty implements PtyProcess {
  readonly written: string[] = [];
  /** Index of a write that throws, as a PTY that died at that edge would. */
  throwOnWriteIndex: number | null = null;
  private readonly dataListeners: Array<(data: string) => void> = [];
  onData(listener: (data: string) => void): void {
    this.dataListeners.push(listener);
  }
  onExit(): void {}
  /** Simulates the agent re-rendering the pasted block. */
  emit(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }
  write(data: string): void {
    this.written.push(data);
    if (this.throwOnWriteIndex !== null && this.written.length - 1 === this.throwOnWriteIndex) {
      throw new Error('the PTY is gone');
    }
  }
  resize(): void {}
  kill(): void {}
}

interface Fixture {
  db: Db;
  sessions: SessionService;
  taskId: string;
  ptys: FakePty[];
  close(): void;
}

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

function createFixture(options: { pasteSubmitDelayMs?: number } = {}): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-paste-'));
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
    `INSERT INTO tasks
       (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
     VALUES (?, ?, 'checkout', '@main', 'repo', 'main', ?, 'active', ?, ?)`,
  ).run(taskId, projectId, workspace, timestamp, timestamp);

  const projects = new ProjectService(db);
  const tasks = new TaskService(db, projects, path.join(root, 'worktrees'));
  const harnesses = new HarnessRegistry({
    fakeHarnessScript,
    // The custom profile is the "unknown CLI" case: no bracketed paste.
    customCommand: process.env.NEST_NODE ?? 'node',
  });
  const ptys: FakePty[] = [];
  const sessions = new SessionService(
    db,
    tasks,
    harnesses,
    new HarnessDiscovery({ homeDir: root, env: {}, run: async () => '' }),
    () => {},
    {
      snapshotIntervalMs: 0,
      ...(options.pasteSubmitDelayMs === undefined
        ? {}
        : { pasteSubmitDelayMs: options.pasteSubmitDelayMs }),
      spawnPty: () => {
        const pty = new FakePty();
        ptys.push(pty);
        return pty;
      },
    },
  );

  const fixture: Fixture = {
    db,
    sessions,
    taskId,
    ptys,
    close: () => {
      fixture.sessions.shutdownAll();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  cleanup.push(() => fixture.close());
  return fixture;
}

describe('multi-line paste', () => {
  it('wraps a block in bracketed paste and submits it once', () => {
    expect(buildPaste(NOTE, 'bracketed-paste')).toBe(`\x1b[200~${NOTE}\x1b[201~\r`);
    // CRLF and a stray paste terminator inside the note cannot split it.
    expect(buildPaste('a\r\nb\x1b[201~c', 'bracketed-paste')).toBe('\x1b[200~a\nbc\x1b[201~\r');
  });

  it('scales the submit pause with the size of the pasted body', () => {
    // The floor clears the paste-burst window of codex and copilot on its own.
    expect(pasteSubmitDelayMs(0, 300)).toBe(300);
    expect(pasteSubmitDelayMs(7, 300)).toBe(301);
    expect(pasteSubmitDelayMs(64 * 100, 300)).toBe(400);
    // A very large prompt still submits, only a little later.
    expect(pasteSubmitDelayMs(10 * 1024 * 1024, 300)).toBe(800);
    // 0 keeps the write synchronous for tests.
    expect(pasteSubmitDelayMs(5000, 0)).toBe(0);
    expect(pasteSubmitDelayMs(5000, -1)).toBe(0);
  });

  it('falls back to plain submitted lines without escape sequences', () => {
    expect(buildPaste('one\ntwo\n', 'line')).toBe('one\rtwo\r');
    // Blank lines would submit an empty input, so they are dropped.
    expect(buildPaste('one\n\ntwo\nthree', 'line')).toBe('one\rtwo\rthree\r');
  });

  it('picks the paste mode of the registered profile', () => {
    const harnesses = new HarnessRegistry({
      fakeHarnessScript,
      customCommand: process.env.NEST_NODE ?? 'node',
    });
    expect(harnesses.inputMode('fake')).toBe('bracketed-paste');
    expect(harnesses.inputMode('claude')).toBe('bracketed-paste');
    expect(harnesses.inputMode('codex')).toBe('bracketed-paste');
    // No confirmed bracketed-paste handling: plain lines.
    expect(harnesses.inputMode('shell')).toBe('line');
    expect(harnesses.inputMode('dsh')).toBe('line');
    expect(harnesses.inputMode('custom')).toBe('line');
    // A stored session whose profile is gone: generic ids keep plain lines,
    // anything else keeps the common case.
    expect(harnesses.inputMode('custom')).toBe('line');
    expect(harnesses.inputMode('gone')).toBe('bracketed-paste');
  });

  it('splits the bracketed-paste body from its submit keypress', () => {
    expect(buildPasteChunks(NOTE, 'bracketed-paste')).toEqual({
      body: `\x1b[200~${NOTE}\x1b[201~`,
      submit: '\r',
    });
    // A stray terminator cannot end the paste early, and CRLF is normalized.
    expect(buildPasteChunks('a\r\nb\x1b[201~c', 'bracketed-paste')).toEqual({
      body: '\x1b[200~a\nbc\x1b[201~',
      submit: '\r',
    });
  });

  it('splits a line-mode block according to the submission mode', () => {
    // One submission: literal newlines become text and one Enter submits.
    expect(buildPasteChunks('one\ntwo\n', 'line', { singleSubmission: true })).toEqual({
      body: 'one\\ntwo',
      submit: '\r',
    });
    // Plain lines already end with `\r`, so nothing is submitted separately.
    expect(buildPasteChunks('one\n\ntwo\n', 'line')).toEqual({
      body: 'one\rtwo\r',
      submit: null,
    });
  });

  it('writes the documented bytes for a bracketed-paste harness', async () => {
    const fixture = createFixture();
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    const pty = fixture.ptys[0];
    if (!pty) throw new Error('the session did not spawn a PTY');
    fixture.sessions.writeText(session.id, NOTE);

    // The body goes out at once; the Enter follows as its own write.
    const body = `\x1b[200~${NOTE}\x1b[201~`;
    expect(pty.written).toEqual([body]);
    await waitFor(() => pty.written.length === 2);
    expect(pty.written).toEqual([body, '\r']);
  });

  it('holds the Enter while the agent keeps re-rendering the pasted block', async () => {
    const fixture = createFixture({ pasteSubmitDelayMs: 30 });
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    const pty = fixture.ptys[0];
    if (!pty) throw new Error('the session did not spawn a PTY');
    fixture.sessions.writeText(session.id, NOTE);

    // A TUI that paints the block in chunks: the Enter waits for silence.
    const repaint = setInterval(() => pty.emit('\x1b[2Krepaint'), 20);
    await sleep(150);
    expect(pty.written).toEqual([`\x1b[200~${NOTE}\x1b[201~`]);
    clearInterval(repaint);

    // Once the output settles, the minimum pause is already behind it.
    await waitFor(() => pty.written.length === 2, 2000);
    expect(pty.written[1]).toBe('\r');
  });

  it('still submits while the agent never stops drawing', async () => {
    const fixture = createFixture({ pasteSubmitDelayMs: 30 });
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    const pty = fixture.ptys[0];
    if (!pty) throw new Error('the session did not spawn a PTY');

    const spinner = setInterval(() => pty.emit('\u280b'), 20);
    try {
      fixture.sessions.writeText(session.id, NOTE);
      // A spinner must not block the keypress past the bounded wait.
      await waitFor(() => pty.written.length === 2, 3000);
      expect(pty.written[1]).toBe('\r');
    } finally {
      clearInterval(spinner);
    }
  });

  it('writes body and submit synchronously when the delay is zero', async () => {
    const fixture = createFixture({ pasteSubmitDelayMs: 0 });
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    const pty = fixture.ptys[0];
    if (!pty) throw new Error('the session did not spawn a PTY');

    fixture.sessions.writeText(session.id, NOTE);
    expect(pty.written).toEqual([`\x1b[200~${NOTE}\x1b[201~`, '\r']);
  });

  it('never writes the submit keypress of a stopped or closed session', async () => {
    const fixture = createFixture();
    const stopped = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    const stoppedPty = fixture.ptys[0];
    if (!stoppedPty) throw new Error('the session did not spawn a PTY');
    fixture.sessions.writeText(stopped.id, NOTE);
    fixture.sessions.stop(stopped.id);

    const closed = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    const closedPty = fixture.ptys[1];
    if (!closedPty) throw new Error('the session did not spawn a PTY');
    fixture.sessions.writeText(closed.id, NOTE);
    fixture.sessions.close(closed.id);

    // Long enough to outlast the default settle window (300 ms floor, the
    // quiet window and one poll), so a timer that was not cancelled would have
    // written its `\r` by now: only the bodies may be there.
    await sleep(500);
    const body = `\x1b[200~${NOTE}\x1b[201~`;
    expect(stoppedPty.written).toEqual([body]);
    expect(closedPty.written).toEqual([body]);
  });

  it('settles a pending submit as failed when the session stops mid-wait', async () => {
    const fixture = createFixture({ pasteSubmitDelayMs: 30 });
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    const pty = fixture.ptys[0];
    if (!pty) throw new Error('the session did not spawn a PTY');

    // Keep the agent busy so the Enter is still pending when the stop lands.
    const repaint = setInterval(() => pty.emit('repaint'), 20);
    try {
      const delivered = fixture.sessions.askAgent({
        taskId: fixture.taskId,
        sessionId: session.id,
        prompt: 'Why was the retry loop added?',
      });
      await sleep(60);
      fixture.sessions.stop(session.id);
      await expect(delivered).rejects.toMatchObject({ code: 'session_not_alive' });
      expect(pty.written).toEqual(['\x1b[200~Why was the retry loop added?\x1b[201~']);
    } finally {
      clearInterval(repaint);
    }
  });

  it('survives a PTY that dies exactly at the submit write', async () => {
    const fixture = createFixture();
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    const pty = fixture.ptys[0];
    if (!pty) throw new Error('the session did not spawn a PTY');
    // The body lands, then the process is gone when the Enter is written: the
    // throw must not escape the timer callback as an uncaught exception.
    pty.throwOnWriteIndex = 1;

    fixture.sessions.writeText(session.id, NOTE);
    await waitFor(() => pty.written.length === 2);
    await sleep(200);
    expect(pty.written).toEqual([`\x1b[200~${NOTE}\x1b[201~`, '\r']);
  });

  it('writes the fallback bytes for a harness without bracketed paste', async () => {
    const fixture = createFixture();
    const session = await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'custom' });
    fixture.sessions.writeText(session.id, NOTE);

    // Plain lines already carry their own `\r`, so no submit follows.
    expect(fixture.ptys[0]?.written.join('')).toBe(
      'Review comment — src/a.ts:3 (new)\rShould this be guarded?\r',
    );
    expect(fixture.ptys[0]?.written.join('')).not.toContain('\x1b[200~');
  });
});
