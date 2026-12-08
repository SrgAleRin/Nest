/**
 * Worktree deletions in flight, keyed by task id. A removal is slow (git stops
 * the worktree, PTYs are killed, Windows retries the directory), so it runs
 * after the dialog closed and the tree keeps showing the row until it settles.
 */
export type TaskRemovals = Record<string, true>;

export function startRemoval(removals: TaskRemovals, taskId: string): TaskRemovals {
  if (removals[taskId] === true) return removals;
  return { ...removals, [taskId]: true };
}

export function finishRemoval(removals: TaskRemovals, taskId: string): TaskRemovals {
  if (removals[taskId] !== true) return removals;
  const next = { ...removals };
  delete next[taskId];
  return next;
}

export function isRemoving(removals: TaskRemovals, taskId: string): boolean {
  return removals[taskId] === true;
}
