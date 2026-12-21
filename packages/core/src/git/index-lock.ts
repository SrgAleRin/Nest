import { stat } from 'node:fs/promises';
import path from 'node:path';
import { resolveGitDirFast } from './git-dir.js';

/**
 * Reads that describe the working tree must not answer while git is rewriting
 * it.
 *
 * Every command that writes the index (`checkout`, `switch`, `restore`,
 * `reset`, `add`, `commit`, `stash`, `merge`, `rebase`, `cherry-pick`) holds
 * `index.lock` in the git dir for as long as it updates the tree. A `git
 * status` that runs in that window reports whatever half of the update it
 * caught: a `git checkout` of a branch that touches 4000 files answers with a
 * change list that grows from a hundred entries to four thousand and then
 * collapses to none. Publishing that list is what makes `Source Control` fill
 * up with changes that never existed.
 *
 * So a read waits for the lock instead of answering, and answers once git has
 * released it. Nothing here detects a checkout specifically: the lock is the
 * marker of every index write, and for all of them a mid-write answer is wrong.
 * Operation markers (`MERGE_HEAD`, `rebase-merge`, …) are deliberately not
 * consulted: an operation that stopped on a conflict has released the lock and
 * its status is exactly what the user needs to see.
 */

/** How long one read waits for a live lock before it answers anyway. */
const MAX_WAIT_MS = 5000;

/** Pause between two looks at the lock file. */
const POLL_MS = 100;

/**
 * How many times one read may run while a lock keeps appearing and
 * disappearing (a script staging files one by one). Beyond it the last answer
 * is returned instead of spawning status processes in a loop.
 */
const MAX_ATTEMPTS = 3;

export interface IndexLockOptions {
  /** Upper bound on the whole wait; a read that hits it answers anyway. */
  maxWaitMs?: number;
  /** Pause between two looks at the lock file. */
  pollMs?: number;
}

/**
 * Locks a previous wait gave up on, keyed by lock path. A git that was killed
 * leaves its `index.lock` behind forever, and every later read would otherwise
 * pay the full wait again; the identity of the file tells a dead lock from the
 * one a new operation just created.
 */
const abandonedLocks = new Map<string, string>();

/** The lock's identity: the same file is the same lock, a new one differs. */
function identityOf(info: { dev: number; ino: number; mtimeMs: number; size: number }): string {
  return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.size}`;
}

/** Map key of a lock path; Windows paths differ only by case. */
function keyOf(lockPath: string): string {
  return process.platform === 'win32' ? lockPath.toLowerCase() : lockPath;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type LockState = 'free' | 'held' | 'abandoned';

interface LockLook {
  state: LockState;
  identity: string | null;
}

/** One look at the lock file: absent, live, or one an earlier wait gave up on. */
async function look(lockPath: string): Promise<LockLook> {
  const info = await stat(lockPath).catch(() => null);
  const key = keyOf(lockPath);
  if (info === null) {
    abandonedLocks.delete(key);
    return { state: 'free', identity: null };
  }
  const identity = identityOf(info);
  return {
    state: abandonedLocks.get(key) === identity ? 'abandoned' : 'held',
    identity,
  };
}

/**
 * Waits until nothing holds the index, or until `deadline` passes.
 *
 * Returns `abandoned` for a lock this wait (or an earlier one) gave up on, so
 * the caller answers at once instead of freezing the panel behind a dead file.
 */
async function waitForUnlock(
  lockPath: string,
  deadline: number,
  pollMs: number,
): Promise<LockState> {
  for (;;) {
    const { state, identity } = await look(lockPath);
    if (state !== 'held') return state;
    if (Date.now() >= deadline) {
      if (identity !== null) abandonedLocks.set(keyOf(lockPath), identity);
      return 'abandoned';
    }
    await sleep(pollMs);
  }
}

/** The index lock of `cwd`, or null when the path is not a git workspace. */
async function indexLockPath(cwd: string): Promise<string | null> {
  const gitDir = await resolveGitDirFast(cwd);
  return gitDir === null ? null : path.join(gitDir, 'index.lock');
}

/**
 * Runs `read` when the index of `cwd` is unlocked, and returns its answer.
 *
 * The read is bracketed: the lock is checked before it starts and again after
 * it answers. A lock that appeared while the read ran means the answer may
 * describe a tree that was mid-write, so the read runs again once the lock is
 * gone. A read that has to answer anyway — the wait ran out, the lock is a dead
 * file, or a lock keeps flapping — returns the answer it has: a late answer is
 * better than none, and the watcher reports the end of the operation anyway.
 *
 * Read-only commands must be the ones wrapped: `gitRead` passes
 * `--no-optional-locks`, so a read never takes the lock itself and can never
 * wait for its own.
 */
export async function readWithUnlockedIndex<T>(
  cwd: string,
  read: () => Promise<T>,
  options: IndexLockOptions = {},
): Promise<T> {
  const lockPath = await indexLockPath(cwd);
  // Not a repository (or git is unavailable): there is no lock to wait for.
  if (lockPath === null) return read();

  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS;
  const pollMs = options.pollMs ?? POLL_MS;
  const deadline = Date.now() + maxWaitMs;

  for (let attempt = 1; ; attempt += 1) {
    const before = await waitForUnlock(lockPath, deadline, pollMs);
    const result = await read();
    if (before === 'abandoned') return result;
    if (attempt >= MAX_ATTEMPTS || Date.now() >= deadline) return result;
    // Free again means the answer describes a settled tree. A lock that is
    // there now appeared while the read ran, so the answer may be a mid-write
    // one and the read has to run again.
    const after = await look(lockPath);
    if (after.state !== 'held') return result;
  }
}
