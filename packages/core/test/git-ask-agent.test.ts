import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { Session } from '@nest/shared';
import { createCore, type Core } from '../src/index.js';
import { NestError } from '../src/errors.js';
import type { PtyProcess } from '../src/services/sessions.js';
import './gitEnv.js';

/**
 * `sessions.askAgent`, the one write of the Git Graph.
 *
 * The witness is the PTY: a delivered prompt is exactly the text that reached
 * the process, and a refused one never reaches it at all. Every case that must
 * be refused — a stopped session, a session of another task, a plain shell —
 * asserts that nothing was written, so `Ask Agent` can never leak a prompt into
 * a workspace it does not belong to.
 */

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-ask-agent-')));
const repoPath = path.join(tempRoot, 'repo');
let core: Core | null = null;

/** A PTY stand-in that records every write and never spawns a process. */
class RecordingPty implements PtyProcess {
  readonly written: string[] = [];
  /** Index of a write that throws, as a PTY that died at that edge would. */
  throwOnWriteIndex: number | null = null;
  private readonly dataListeners: Array<(data: string) => void> = [];
  private readonly exitListeners: Array<(event: { exitCode: number }) => void> = [];

  onData(listener: (data: string) => void): void {
    this.dataListeners.push(listener);
  }

  onExit(listener: (event: { exitCode: number }) => void): void {
    this.exitListeners.push(listener);
  }

  write(data: string): void {
    this.written.push(data);
    if (this.throwOnWriteIndex !== null && this.written.length - 1 === this.throwOnWriteIndex) {
      throw new Error('the PTY is gone');
    }
  }

  resize(): void {}

  kill(): void {}

  /** Reports the exit a real process would report. */
  exit(exitCode = 0): void {
    for (const listener of this.exitListeners) listener({ exitCode });
  }
}

const ptys: RecordingPty[] = [];

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for condition');
}

/** The `NestError` code of a rejected call, or the message of any other error. */
async function refusal(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    return error instanceof NestError ? error.code : `not-a-nest-error: ${String(error)}`;
  }
  throw new Error('the call was expected to be refused');
}

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('sessions.askAgent', () => {
  it('delivers the prompt to a live agent session and writes nothing else', async () => {
    mkdirSync(repoPath, { recursive: true });
    git(['init', '-b', 'main'], repoPath);
    writeFileSync(path.join(repoPath, 'README.md'), '# ask agent\n', 'utf8');
    git(['add', '.'], repoPath);
    git(
      ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'],
      repoPath,
    );

    core = createCore({
      dbPath: path.join(tempRoot, 'nest.db'),
      worktreesRoot: path.join(tempRoot, 'worktrees'),
      fakeHarnessScript,
      // The custom profile is the plain-line harness (no bracketed paste).
      customCommand: process.env.NEST_NODE ?? 'node',
      sessions: {
        snapshotIntervalMs: 0,
        spawnPty: () => {
          const pty = new RecordingPty();
          ptys.push(pty);
          return pty;
        },
      },
    });

    const { checkout } = await core.projects.add(repoPath);
    const session = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    await waitFor(() => core?.sessions.get(session.id).status === 'running');
    const pty = ptys[ptys.length - 1];
    if (!pty) throw new Error('the session did not spawn a PTY');
    pty.written.length = 0;

    const prompt = [
      'You are helping with the history of a Git repository in a Nest workspace.',
      '',
      'Commit: a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      'Parent: 0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c',
      'Question:',
      'Why was the retry loop added?',
    ].join('\n');

    expect(
      await core.sessions.askAgent({ taskId: checkout.id, sessionId: session.id, prompt }),
    ).toEqual({ delivered: true });

    // The whole prompt reached the PTY as one bracketed paste plus one Enter,
    // and the Enter is a separate write so no TUI can swallow it.
    expect(pty.written).toHaveLength(2);
    const [body = '', submit] = pty.written;
    expect(submit).toBe('\r');
    expect(body).toContain('Why was the retry loop added?');
    expect(body).toContain('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678');
    expect(body.startsWith('\u001b[200~')).toBe(true);
    expect(body.endsWith('\u001b[201~')).toBe(true);
    expect(pty.written.join('').startsWith('\u001b[200~')).toBe(true);
    expect(pty.written.join('').endsWith('\u001b[201~\r')).toBe(true);

    // Nothing in the workspace moved: asking is a read plus one PTY write.
    expect(git(['status', '--porcelain'], repoPath)).toBe('');
    expect(git(['rev-parse', 'HEAD'], repoPath)).toMatch(/^[0-9a-f]{40}$/);
  });

  it('submits a plain-line harness prompt once instead of line by line', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');
    const checkout = core.tasks.list(project.id).find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');

    const session = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'custom',
      cols: 80,
      rows: 24,
    });
    const pty = ptys[ptys.length - 1];
    if (!pty) throw new Error('the session did not spawn a PTY');
    pty.written.length = 0;

    await core.sessions.askAgent({
      taskId: checkout.id,
      sessionId: session.id,
      prompt: 'Question:\nWhy was the retry loop added?',
    });

    // One submission: the newline is text, and one Enter as its own write.
    expect(pty.written).toEqual(['Question:\\nWhy was the retry loop added?', '\r']);
  });

  it('pastes without submitting when submit is false on a bracketed-paste profile', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');
    const checkout = core.tasks.list(project.id).find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');

    const session = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    const pty = ptys[ptys.length - 1];
    if (!pty) throw new Error('the session did not spawn a PTY');
    pty.written.length = 0;

    expect(
      await core.sessions.askAgent({
        taskId: checkout.id,
        sessionId: session.id,
        prompt: 'Why was the retry loop added?',
        submit: false,
      }),
    ).toEqual({ delivered: true });

    // The block is one write and the Enter never follows it: the text sits in
    // the agent's input box, ready for the user to submit it themselves.
    expect(pty.written).toEqual(['\u001b[200~Why was the retry loop added?\u001b[201~']);
    expect(pty.written.join('')).not.toContain('\r');
  });

  it('pastes without submitting when submit is false on a line-mode profile', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');
    const checkout = core.tasks.list(project.id).find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');

    const session = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'custom',
      cols: 80,
      rows: 24,
    });
    const pty = ptys[ptys.length - 1];
    if (!pty) throw new Error('the session did not spawn a PTY');
    pty.written.length = 0;

    expect(
      await core.sessions.askAgent({
        taskId: checkout.id,
        sessionId: session.id,
        prompt: 'Question:\nWhy was the retry loop added?',
        submit: false,
      }),
    ).toEqual({ delivered: true });

    // A line-mode body carries its own `\r` per line when it submits itself;
    // a quick paste drops the trailing one and nothing is submitted at all.
    expect(pty.written).toEqual(['Question:\\nWhy was the retry loop added?']);
    expect(pty.written.join('')).not.toContain('\r');
  });

  it('still submits when submit is true or omitted', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');
    const checkout = core.tasks.list(project.id).find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');

    const session = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    const pty = ptys[ptys.length - 1];
    if (!pty) throw new Error('the session did not spawn a PTY');

    pty.written.length = 0;
    await core.sessions.askAgent({
      taskId: checkout.id,
      sessionId: session.id,
      prompt: 'Why?',
      submit: true,
    });
    expect(pty.written).toEqual(['\u001b[200~Why?\u001b[201~', '\r']);

    // Omitting the flag keeps the behaviour every other caller relies on.
    pty.written.length = 0;
    await core.sessions.askAgent({
      taskId: checkout.id,
      sessionId: session.id,
      prompt: 'Why?',
    });
    expect(pty.written).toEqual(['\u001b[200~Why?\u001b[201~', '\r']);
  });

  it('refuses the prompt when the session stops before the submit keypress', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');
    const checkout = core.tasks.list(project.id).find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');

    const session = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    const pty = ptys[ptys.length - 1];
    if (!pty) throw new Error('the session did not spawn a PTY');
    pty.written.length = 0;

    // The stop lands inside the submit delay: the body is out, the Enter never
    // will be, so the prompt must not be reported as delivered.
    const pending = core.sessions.askAgent({
      taskId: checkout.id,
      sessionId: session.id,
      prompt: 'Why was the retry loop added?',
    });
    core.sessions.stop(session.id);

    expect(await refusal(pending)).toBe('session_not_alive');
    expect(pty.written).toEqual(['\u001b[200~Why was the retry loop added?\u001b[201~']);
  });

  it('refuses the prompt when the PTY dies at the submit write', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');
    const checkout = core.tasks.list(project.id).find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');

    const session = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    const pty = ptys[ptys.length - 1];
    if (!pty) throw new Error('the session did not spawn a PTY');
    pty.written.length = 0;
    // The second write is the Enter: it throws instead of escaping the timer.
    pty.throwOnWriteIndex = 1;

    expect(
      await refusal(
        core.sessions.askAgent({
          taskId: checkout.id,
          sessionId: session.id,
          prompt: 'Why was the retry loop added?',
        }),
      ),
    ).toBe('session_not_alive');
    expect(pty.written).toEqual(['\u001b[200~Why was the retry loop added?\u001b[201~', '\r']);
  });

  it('delivers a large multi-line prompt as one paste plus one Enter', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');
    const checkout = core.tasks.list(project.id).find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');

    const session = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    const pty = ptys[ptys.length - 1];
    if (!pty) throw new Error('the session did not spawn a PTY');
    pty.written.length = 0;

    // A 10 KB note is the case that used to leave the prompt in the input box:
    // the block needs a longer settle before its Enter than a short one.
    const prompt = Array.from(
      { length: 160 },
      (_, index) => `Line ${index} of the review note.`,
    ).join('\n');
    expect(prompt.length).toBeGreaterThan(4000);

    const startedAt = Date.now();
    expect(
      await core.sessions.askAgent({ taskId: checkout.id, sessionId: session.id, prompt }),
    ).toEqual({ delivered: true });

    // One body write, then the Enter: a 10 KB block is not split up.
    expect(pty.written).toHaveLength(2);
    expect(pty.written[0]).toBe(`\u001b[200~${prompt}\u001b[201~`);
    expect(pty.written[1]).toBe('\r');
    // The Enter waited for the block to settle instead of following at once.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
  });

  it('refuses a session of another task', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');
    const checkout = core.tasks.list(project.id).find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');
    const session = core.sessions.list(checkout.id)[0];
    if (!session) throw new Error('session missing');
    const worktree = await core.tasks.create({ projectId: project.id, title: 'Other task' });

    const pty = ptys[ptys.length - 1];
    if (!pty) throw new Error('the session did not spawn a PTY');
    pty.written.length = 0;

    expect(
      await refusal(
        core.sessions.askAgent({
          taskId: worktree.id,
          sessionId: session.id,
          prompt: 'Why?',
        }),
      ),
    ).toBe('session_wrong_task');
    expect(pty.written).toHaveLength(0);
  });

  it('refuses a session that exited and one that was closed', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');
    const checkout = core.tasks.list(project.id).find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');

    const ended = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    const endedPty = ptys[ptys.length - 1];
    if (!endedPty) throw new Error('the session did not spawn a PTY');
    endedPty.exit(0);
    await waitFor(() => core?.sessions.get(ended.id).status === 'exited');
    endedPty.written.length = 0;

    expect(
      await refusal(
        core.sessions.askAgent({ taskId: checkout.id, sessionId: ended.id, prompt: 'Why?' }),
      ),
    ).toBe('session_not_alive');
    expect(endedPty.written).toHaveLength(0);

    // A closed session has no row at all, which is reported as a missing one.
    const closed = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    core.sessions.close(closed.id);
    expect(
      await refusal(
        core.sessions.askAgent({ taskId: checkout.id, sessionId: closed.id, prompt: 'Why?' }),
      ),
    ).toBe('session_not_found');
  });

  it('refuses a plain shell even while it is running', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');
    const checkout = core.tasks.list(project.id).find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');

    const shell: Session = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'shell',
      cols: 80,
      rows: 24,
    });
    const shellPty = ptys[ptys.length - 1];
    if (!shellPty) throw new Error('the shell session did not spawn a PTY');
    shellPty.written.length = 0;

    expect(
      await refusal(
        core.sessions.askAgent({ taskId: checkout.id, sessionId: shell.id, prompt: 'Why?' }),
      ),
    ).toBe('session_is_shell');
    expect(shellPty.written).toHaveLength(0);
  });

  it('drops control characters before the prompt reaches the terminal', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');
    const checkout = core.tasks.list(project.id).find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');
    const session = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    const pty = ptys[ptys.length - 1];
    if (!pty) throw new Error('the session did not spawn a PTY');
    pty.written.length = 0;

    await core.sessions.askAgent({
      taskId: checkout.id,
      sessionId: session.id,
      prompt: 'Ask\u0007 about\u001b[31m this\r\ncommit',
    });
    const sent = pty.written[0] ?? '';
    expect(sent).toContain('Ask about[31m this');
    expect(sent).not.toContain('\u0007');
    // A prompt that is only control characters has nothing to send.
    expect(
      await refusal(
        core.sessions.askAgent({ taskId: checkout.id, sessionId: session.id, prompt: '\u0007' }),
      ),
    ).toBe('empty_prompt');
  });
});
