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
  /**
   * Loaded pages by cache key. One entry per query, so typing a filter and
   * clearing it again restores the page that was already loaded instead of
   * evicting it and fetching a fresh first page.
   */
  pages: Readonly<Record<string, GraphPageCache>>;
  scroll: GraphScrollAnchor | null;
  /**
   * Branch the workspace was on before a detached checkout, so the graph can
   * offer `Return to <branch>` while HEAD points at a bare commit. `null` when
   * the workspace was never detached through the graph.
   */
  detachedFrom: string | null;
}

export const EMPTY_GRAPH_MEMORY: GraphTaskMemory = {
  search: '',
  pages: {},
  scroll: null,
  detachedFrom: null,
};

/** Identifies one list: the same query reads the same page. */
export function graphMemoryKey(scope: GraphScope, ref: string | null, search: string): string {
  return JSON.stringify([scope, ref, search.trim()]);
}

export interface GraphMemoryStore {
  subscribe(listener: () => void): () => void;
  getMemory(taskId: string | null): GraphTaskMemory;
  updateMemory(taskId: string, patch: Partial<GraphTaskMemory>): void;
  /** Stores one loaded page under its key without touching the other keys. */
  cachePage(taskId: string, page: GraphPageCache): void;
  forgetTask(taskId: string): void;
}

/** Per-task graph memory, replaced on every change for `useSyncExternalStore`. */
export function createGraphMemoryStore(): GraphMemoryStore {
  let state: Readonly<Record<string, GraphTaskMemory>> = {};
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  const store: GraphMemoryStore = {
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
    cachePage(taskId, page) {
      const current = state[taskId] ?? EMPTY_GRAPH_MEMORY;
      if (current.pages[page.key] === page) return;
      store.updateMemory(taskId, { pages: { ...current.pages, [page.key]: page } });
    },
    forgetTask(taskId) {
      if (!(taskId in state)) return;
      const next: Record<string, GraphTaskMemory> = { ...state };
      delete next[taskId];
      state = next;
      emit();
    },
  };
  return store;
}

function sameMemory(left: GraphTaskMemory, right: GraphTaskMemory): boolean {
  return (
    left.search === right.search &&
    left.pages === right.pages &&
    left.scroll === right.scroll &&
    left.detachedFrom === right.detachedFrom
  );
}

/** The one graph memory the panel reads and writes. */
export const graphMemory = createGraphMemoryStore();
