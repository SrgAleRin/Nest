import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readWithUnlockedIndex } from './index-lock.js';

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-index-lock-')));
const repoPath = path.join(tempRoot, 'repo');
const worktreePath = path.join(tempRoot, 'worktree');
const plainPath = path.join(tempRoot, 'plain');

function git(args: string[], cwd = repoPath): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Nest Test',
      GIT_AUTHOR_EMAIL: 'nest-test@example.com',
      GIT_COMMITTER_NAME: 'Nest Test',
      GIT_COMMITTER_EMAIL: 'nest-test@example.com',
    },
  });
}

beforeAll(() => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main']);
  writeFileSync(path.join(repoPath, 'README.md'), '# base\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  git(['worktree', 'add', '-b', 'side', worktreePath]);
  mkdirSync(plainPath, { recursive: true });
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

/** A read that reports how often it ran and what it answered. */
function probe(answer: string): { calls: () => number; read: () => Promise<string> } {
  let calls = 0;
  return {
    calls: () => calls,
    read: async () => {
      calls += 1;
      return answer;
    },
  };
}

describe('readWithUnlockedIndex', () => {
  it('reads at once when nothing holds the index', async () => {
    const { calls, read } = probe('free');
    await expect(readWithUnlockedIndex(repoPath, read)).resolves.toBe('free');
    expect(calls()).toBe(1);
  });

  it('waits for a lock and reads only after it is released', async () => {
    const lock = path.join(repoPath, '.git', 'index.lock');
    writeFileSync(lock, '', 'utf8');
    const { calls, read } = probe('settled');
    const pending = readWithUnlockedIndex(repoPath, read, { maxWaitMs: 5000, pollMs: 10 });

    // The answer must not exist while git holds the index: that answer is the
    // half-written change list of a checkout.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls()).toBe(0);

    rmSync(lock, { force: true });
    await expect(pending).resolves.toBe('settled');
    expect(calls()).toBe(1);
  });

  it('reads again when a lock appears while the read runs', async () => {
    const lock = path.join(repoPath, '.git', 'index.lock');
    let calls = 0;
    const answer = await readWithUnlockedIndex(
      repoPath,
      async () => {
        calls += 1;
        if (calls === 1) {
          // A checkout starts in the middle of the first read.
          writeFileSync(lock, '', 'utf8');
          return 'mid-write';
        }
        rmSync(lock, { force: true });
        return 'settled';
      },
      { maxWaitMs: 5000, pollMs: 10 },
    );
    expect(calls).toBe(2);
    expect(answer).toBe('settled');
  });

  it('answers anyway once the wait runs out, and stops waiting for that lock', async () => {
    const lock = path.join(repoPath, '.git', 'index.lock');
    writeFileSync(lock, '', 'utf8');
    try {
      const first = probe('late');
      const started = Date.now();
      await expect(
        readWithUnlockedIndex(repoPath, first.read, { maxWaitMs: 60, pollMs: 10 }),
      ).resolves.toBe('late');
      expect(first.calls()).toBe(1);
      expect(Date.now() - started).toBeGreaterThanOrEqual(50);

      // A dead lock left by a killed git must not cost every later read the
      // same wait: the identity of the file says it is still the same lock.
      const second = probe('late again');
      const restarted = Date.now();
      await expect(
        readWithUnlockedIndex(repoPath, second.read, { maxWaitMs: 5000, pollMs: 10 }),
      ).resolves.toBe('late again');
      expect(second.calls()).toBe(1);
      expect(Date.now() - restarted).toBeLessThan(1000);
    } finally {
      rmSync(lock, { force: true });
    }
  });

  it('waits for the lock of a linked worktree, not for the one of the checkout', async () => {
    const checkoutLock = path.join(repoPath, '.git', 'index.lock');
    const worktreeLock = path.join(repoPath, '.git', 'worktrees', 'worktree', 'index.lock');

    // A checkout switching branches holds its own index; the worktree keeps its
    // own index and its status stays valid.
    writeFileSync(checkoutLock, '', 'utf8');
    const own = probe('worktree');
    await expect(
      readWithUnlockedIndex(worktreePath, own.read, { maxWaitMs: 200, pollMs: 10 }),
    ).resolves.toBe('worktree');
    expect(own.calls()).toBe(1);
    rmSync(checkoutLock, { force: true });

    writeFileSync(worktreeLock, '', 'utf8');
    const blocked = probe('worktree');
    const pending = readWithUnlockedIndex(worktreePath, blocked.read, {
      maxWaitMs: 5000,
      pollMs: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(blocked.calls()).toBe(0);
    rmSync(worktreeLock, { force: true });
    await expect(pending).resolves.toBe('worktree');
    expect(blocked.calls()).toBe(1);
  });

  it('reads without waiting outside a repository', async () => {
    const { calls, read } = probe('plain');
    await expect(readWithUnlockedIndex(plainPath, read)).resolves.toBe('plain');
    expect(calls()).toBe(1);
  });
});
