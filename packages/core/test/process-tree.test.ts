import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { killProcessTree } from '../src/services/processTree.js';

/**
 * The parent stays alive and spawns a child that writes its own pid to the file
 * given as the first argument; both hang on a `setInterval` until killed. The
 * child lives below the parent exactly as a harness lives below the shell.
 */
const PARENT_SCRIPT = `
const { spawn } = require('node:child_process');
const childScript = [
  "require('node:fs').writeFileSync(process.argv[1], String(process.pid));",
  'setInterval(() => {}, 1000);',
].join(' ');
spawn(process.execPath, ['-e', childScript, process.argv[1]], {
  stdio: 'ignore',
  windowsHide: true,
});
setInterval(() => {}, 1000);
`;

const liveParents: ChildProcess[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const child of liveParents.splice(0)) {
    if (child.pid !== undefined) await killProcessTree(child.pid);
    try {
      child.kill();
    } catch {
      // the parent already exited
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Reads the pid file until the grandchild has written it. */
async function waitForPidFile(pidFile: string, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch {
      // not written yet
    }
    if (Date.now() >= deadline) throw new Error(`no pid was written to ${pidFile}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Polls `check` until it is true, then fails instead of hanging. */
async function waitUntil(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(process.platform !== 'win32')('killProcessTree', () => {
  it('kills a parent process and the child it spawned', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nest-process-tree-'));
    tempDirs.push(dir);
    const pidFile = path.join(dir, 'child.pid');

    const parent = spawn(process.execPath, ['-e', PARENT_SCRIPT, pidFile], {
      stdio: 'ignore',
      windowsHide: true,
    });
    liveParents.push(parent);
    const parentPid = parent.pid;
    expect(parentPid).toBeTypeOf('number');
    if (parentPid === undefined) return;

    const exited = new Promise<void>((resolve) => parent.once('exit', () => resolve()));
    const childPid = await waitForPidFile(pidFile, 5_000);
    expect(isAlive(childPid)).toBe(true);

    await killProcessTree(parentPid);

    await waitUntil(() => !isAlive(parentPid), 3_000, 'the parent to exit');
    await waitUntil(() => !isAlive(childPid), 3_000, 'the child to exit');
    await exited;
    expect(isAlive(parentPid)).toBe(false);
    expect(isAlive(childPid)).toBe(false);
  });

  it('resolves for a pid that does not exist', async () => {
    const short = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
    const pid = short.pid;
    expect(pid).toBeTypeOf('number');
    if (pid === undefined) return;
    await new Promise<void>((resolve) => short.once('exit', () => resolve()));

    await expect(killProcessTree(pid)).resolves.toBeUndefined();
  });
});
