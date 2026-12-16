import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NestError } from '../src/errors.js';
import { git, gitRead } from '../src/git/exec.js';

const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-git-timeout-')));
const repoPath = path.join(tempRoot, 'repo');

function initRepo(): void {
  execFileSync('git', ['init', '-b', 'main', repoPath], { stdio: 'ignore', windowsHide: true });
}

async function rejection(promise: Promise<unknown>): Promise<NestError> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(NestError);
  return error as NestError;
}

afterAll(() => {
  // The killed child can hold the directory for a moment on Windows.
  try {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  } catch {
    // The temp directory is disposable; a stuck handle must not fail the suite.
  }
});

describe('git exec timeout', () => {
  it('names the timeout instead of node’s bare Command failed', async () => {
    initRepo();
    // `cat-file --batch` waits for stdin that execFile never closes, so the
    // process can only end through its own timeout.
    const error = await rejection(git(repoPath, ['cat-file', '--batch'], { timeout: 200 }));

    expect(error.code).toBe('git_timeout');
    expect(error.message).toContain('git cat-file --batch timed out after 200ms');
    expect(error.message).not.toContain('Command failed');
  });

  it('reports a read-only timeout the same way', async () => {
    const error = await rejection(gitRead(repoPath, ['cat-file', '--batch'], { timeout: 1000 }));

    expect(error.code).toBe('git_timeout');
    expect(error.message).toContain('timed out after 1s');
  });

  it('keeps a plain failure as git_failed with its stderr', async () => {
    const error = await rejection(git(repoPath, ['rev-parse', '--verify', '-q', 'missing-ref']));

    expect(error.code).toBe('git_failed');
    expect(error.message).toContain('failed');
  });
});
