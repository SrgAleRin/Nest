import type { GitCommit } from '@nest/shared';
import type { GraphScrollAnchor } from '../gitGraphScroll';
import type { GraphScope } from './centerTabs';

/**
 * One `git.log` answer kept for the whole app run. The graph panel unmounts
 * when the user closes its tab or switches task, so the page and the scroll
 * anchor live here instead of in component state: `Graph -> Diff -> Graph` and
 * `Task A -> Task B -> Task A` show the same rows without asking git again.
 */
export interface GraphPageCache {
  /** Scope, ref and search the page was read for; another key is another list. */
  key: string;
  commits: GitCommit[];
  hasMore: boolean;
  /** The git mutation the page reflects; a later bump makes it stale. */
  refreshKey: number;
}

export interface GraphTaskMemory {
  /** Filter text of the commit search. */
  search: string;
  page: GraphPageCache | null;
  scroll: GraphScrollAnchor | null;
}

export const EMPTY_GRAPH_MEMORY: GraphTaskMemory = {
  search: '',
  page: null,
  scroll: null,
};

/** Identifies one list: the same query reads the same page. */
export function graphMemoryKey(scope: GraphScope, ref: string | null, search: string): string {
  return JSON.stringify([scope, ref, search.trim()]);
}

export interface GraphMemoryStore {
  subscribe(listener: () => void): () => void;
  getMemory(taskId: string | null): GraphTaskMemory;
  updateMemory(taskId: string, patch: Partial<GraphTaskMemory>): void;
  forgetTask(taskId: string): void;
}

/** Per-task graph memory, replaced on every change for `useSyncExternalStore`. */
export function createGraphMemoryStore(): GraphMemoryStore {
  let state: Readonly<Record<string, GraphTaskMemory>> = {};
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getMemory(taskId) {
      return taskId === null ? EMPTY_GRAPH_MEMORY : (state[taskId] ?? EMPTY_GRAPH_MEMORY);
    },
    updateMemory(taskId, patch) {
      const current = state[taskId] ?? EMPTY_GRAPH_MEMORY;
      const next: GraphTaskMemory = { ...current, ...patch };
      if (sameMemory(current, next)) return;
      state = { ...state, [taskId]: next };
      emit();
    },
    forgetTask(taskId) {
      if (!(taskId in state)) return;
      const next: Record<string, GraphTaskMemory> = { ...state };
      delete next[taskId];
      state = next;
      emit();
    },
  };
}

function sameMemory(left: GraphTaskMemory, right: GraphTaskMemory): boolean {
  return left.search === right.search && left.page === right.page && left.scroll === right.scroll;
}

/** The one graph memory the panel reads and writes. */
export const graphMemory = createGraphMemoryStore();
