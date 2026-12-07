import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { GitSnapshot, GitSnapshotStore, GitTaskMemory } from './gitSnapshot';

const GitSnapshotContext = createContext<GitSnapshotStore | null>(null);

/**
 * Puts one store above the panel. `App` owns the store so the header branch
 * badge and the status bar read the same snapshot the right panel reads.
 */
export function GitSnapshotProvider({
  store,
  children,
}: {
  store: GitSnapshotStore;
  children: ReactNode;
}) {
  return <GitSnapshotContext.Provider value={store}>{children}</GitSnapshotContext.Provider>;
}

/** The store a component was given; throws when the provider is missing. */
export function useGitSnapshotStore(): GitSnapshotStore {
  const store = useContext(GitSnapshotContext);
  if (!store) throw new Error('useGitSnapshotStore needs a GitSnapshotProvider');
  return store;
}

/**
 * The task's git snapshot, and the task's own claim on it: mounting retains the
 * task (the first holder loads it and catches up on an invalidation it missed
 * while nobody watched), unmounting releases one holder, so a `git:changed` for
 * a task the shell still watches keeps refetching it.
 *
 * The subscription is per task, so a read or an invalidation of another task
 * never re-renders this component, and it never wakes for the task's memory.
 */
export function useGitSnapshotFor(
  store: GitSnapshotStore,
  taskId: string | null,
): GitSnapshot | null {
  const subscribe = useMemo(
    () => (listener: () => void) =>
      taskId ? store.subscribeTask(taskId, listener) : () => {},
    [store, taskId],
  );
  const snapshot = useSyncExternalStore(subscribe, () =>
    taskId ? store.getTask(taskId) : null,
  );
  useEffect(() => {
    if (!taskId) return;
    store.retain(taskId);
    return () => store.release(taskId);
  }, [store, taskId]);
  return snapshot;
}

/** The same read for a component under `GitSnapshotProvider`. */
export function useGitSnapshot(taskId: string | null): GitSnapshot | null {
  return useGitSnapshotFor(useGitSnapshotStore(), taskId);
}

/**
 * Per-task commit draft, filter, view and selection. It listens to the memory
 * slice only, so typing here re-renders this component and nothing that reads
 * the task's git data.
 */
export function useGitTaskMemory(taskId: string | null): GitTaskMemory {
  const store = useGitSnapshotStore();
  return useSyncExternalStore(store.subscribeMemory, () => store.getMemory(taskId ?? ''));
}
