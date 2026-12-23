import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// The watchdog kills the process it runs in, so it is never armed in this
// process: every test spawns a child that arms it and then blocks its own main
// thread, which is the condition the watchdog exists for.
const WATCHDOG_MODULE_URL = new URL('./watchdog.ts', import.meta.url).href;

const CHILD_SOURCE = `
const { armSelfTerminate } = await import(process.env.NEST_WATCHDOG_MODULE);
armSelfTerminate(Number(process.env.NEST_WATCHDOG_MS), process.env.NEST_WATCHDOG_LOG || undefined);
// Block the main thread without burning CPU: a plain timer on this thread
// could never fire here, so only the watchdog's own thread can end the
// process.
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
`;

/** How long a child may take to die; the deadline itself is far shorter. */
const CHILD_EXIT_WAIT_MS = 5_000;

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

describe('armSelfTerminate', () => {
  const tempDirs: string[] = [];
  const children: ChildProcess[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'nest-watchdog-'));
    tempDirs.push(dir);
    return dir;
  }

  function startBlockingChild(options: { ms: number; logFile?: string }): ChildProcess {
    const dir = makeTempDir();
    const script = path.join(dir, 'child.mjs');
    writeFileSync(script, CHILD_SOURCE);
    const child = spawn(process.execPath, [script], {
      env: {
        ...process.env,
        NEST_WATCHDOG_MODULE: WATCHDOG_MODULE_URL,
        NEST_WATCHDOG_MS: String(options.ms),
        NEST_WATCHDOG_LOG: options.logFile ?? '',
      },
      stdio: 'ignore',
    });
    children.push(child);
    return child;
  }

  function waitForExit(child: ChildProcess, timeoutMs: number): Promise<ChildExit | 'timeout'> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), timeoutMs);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  }

  afterEach(() => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('kills a child whose main thread is blocked in a native wait', async () => {
    const child = startBlockingChild({ ms: 300 });

    const exit = await waitForExit(child, CHILD_EXIT_WAIT_MS);

    // A timeout means the blocked main thread outlived the deadline: the
    // watchdog never fired.
    expect(exit).not.toBe('timeout');
    if (exit !== 'timeout') {
      expect(exit.code !== 0 || exit.signal !== null).toBe(true);
    }
  });

  it('writes the hard-deadline line to the log before it dies', async () => {
    const logFile = path.join(makeTempDir(), 'shutdown.log');
    const child = startBlockingChild({ ms: 300, logFile });

    const exit = await waitForExit(child, CHILD_EXIT_WAIT_MS);
    expect(exit).not.toBe('timeout');

    const content = readFileSync(logFile, 'utf8');
    expect(content.split('\n').filter((line) => line.length > 0)).toHaveLength(1);
    expect(content).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z hard-deadline\n$/);
  });
});
