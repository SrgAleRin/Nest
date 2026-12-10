/**
 * Per-task git revision counters.
 *
 * `git:changed` fires for every watched worktree, but the shell only reads the
 * counter of the selected task: the header badge, `Source Control` and the open
 * patch belong to that one task. Keeping the whole map in React state made a
 * background change re-render the shell and every mounted terminal for nothing.
 * The map lives here instead, and a listener hears only about the task it asked
 * for, so bumping task B never wakes a subscriber of task A.
 */
export interface TaskVersionStore {
  /** Increments a task's counter and wakes only the listeners of that task. */
  bump(taskId: string): number;
  /** The current counter, `0` for a task that never changed. */
  get(taskId: string): number;
  /** One task's counter changes; another task's bump never calls the listener. */
  subscribe(taskId: string, listener: () => void): () => void;
  /** Drops a task's counter, so a removed or aborted task leaves no entry behind. */
  forget(taskId: string): void;
}

export function createTaskVersionStore(): TaskVersionStore {
  const versions = new Map<string, number>();
  const listeners = new Map<string, Set<() => void>>();

  return {
    bump(taskId) {
      const next = (versions.get(taskId) ?? 0) + 1;
      versions.set(taskId, next);
      for (const listener of listeners.get(taskId) ?? []) listener();
      return next;
    },
    get(taskId) {
      return versions.get(taskId) ?? 0;
    },
    subscribe(taskId, listener) {
      const set = listeners.get(taskId) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(taskId, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(taskId);
      };
    },
    forget(taskId) {
      // A task that is gone leaves no entry; a listener still bound to it sees
      // the counter reset to zero instead of a removed value.
      if (!versions.delete(taskId)) return;
      for (const listener of listeners.get(taskId) ?? []) listener();
    },
  };
}
