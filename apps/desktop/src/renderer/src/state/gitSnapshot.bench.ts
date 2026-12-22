import { bench } from 'vitest';
import type { GitFile, GitStatus } from '@nest/shared';
import { createGitSnapshotStore, type GitSnapshotInvoke } from './gitSnapshot';

function file(path: string): GitFile {
  return {
    path,
    oldPath: null,
    copied: false,
    indexStatus: ' ',
    worktreeStatus: 'M',
    conflict: false,
    staged: false,
    unstaged: true,
    untracked: false,
    additions: 1,
    deletions: 1,
    stagedAdditions: 0,
    stagedDeletions: 0,
    unstagedAdditions: 1,
    unstagedDeletions: 1,
  };
}

/** A small status: twelve changed paths is a typical working tree. */
function status(branch: string, paths: readonly string[]): GitStatus {
  return {
    branch,
    upstream: null,
    ahead: 0,
    behind: 0,
    unborn: false,
    files: paths.map(file),
  };
}

const paths = Array.from({ length: 12 }, (_value, index) => `src/dir-${index}/file-${index}.ts`);
const statuses = Array.from({ length: 200 }, (_value, index) => status(`task-${index}`, paths));
const taskIds = Array.from({ length: 200 }, (_value, index) => `task-${index}`);

/** An `invoke` that answers a status immediately, as a warm main process does. */
function createInvoke(): GitSnapshotInvoke {
  return ((method: string, params: Record<string, unknown>) => {
    if (method !== 'git.status' && method !== 'git.statusWithCounts') {
      return Promise.reject(new Error(`unexpected method ${method}`));
    }
    const taskId = String(params.taskId ?? '');
    const index = Number(taskId.replace(/^task-/, '')) || 0;
    return Promise.resolve(statuses[index % statuses.length]);
  }) as unknown as GitSnapshotInvoke;
}

const invoke = createInvoke();

let cardNotifications = 0;
const onCards = (): void => {
  cardNotifications += 1;
};

bench('store.requestStatus over 200 tasks', async () => {
  const store = createGitSnapshotStore({ invoke, backgroundReloadDebounceMs: 60_000 });
  try {
    await Promise.all(taskIds.map((taskId) => store.requestStatus(taskId)));
  } finally {
    store.dispose();
  }
});

bench('card listeners under 200 status writes', async () => {
  const store = createGitSnapshotStore({ invoke, backgroundReloadDebounceMs: 60_000 });
  const unsubscribe = store.subscribeCards(onCards);
  cardNotifications = 0;
  try {
    for (const taskId of taskIds) await store.requestStatus(taskId);
  } finally {
    unsubscribe();
    store.dispose();
  }
  // Read the count outside the loop: the subscription must not be optimised away.
  if (cardNotifications === 0) throw new Error('card listeners were never notified');
});
