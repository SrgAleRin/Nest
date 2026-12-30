/**
 * The open query tabs of the Database tool: a global, window-scoped list.
 *
 * Connections are global (SQLite), the SQL text is global (encrypted drafts
 * keyed by connection and database) and the server sessions live in main for
 * the whole run of the process, so a query tab cannot belong to a task. This
 * store holds only the order of the tabs and which one is active; the state of
 * each tab (pair, running query, result) stays in `dbTabs`, keyed by the same id.
 */
export interface DbQueryTabsState {
  /** Tab ids in the order they were opened. */
  readonly order: readonly string[];
  readonly activeId: string | null;
}

export interface DbQueryTabsStore {
  subscribe(listener: () => void): () => void;
  /** Stable snapshot: the very same object while nothing changed. */
  getSnapshot(): DbQueryTabsState;
  /** Appends a new empty tab and makes it active; returns its id. */
  open(): string;
  /** Adds a tab that main still knows (a renderer reload while its query ran). No-op for a known id. */
  adopt(id: string): void;
  /** Removes a tab; the previous tab (else the next) becomes active. Returns the new active id. */
  close(id: string): string | null;
  /** Activates a known id, or clears the active tab with `null`; an unknown id is ignored. */
  setActive(id: string | null): void;
}

export const EMPTY_QUERY_TABS: DbQueryTabsState = Object.freeze({ order: [], activeId: null });

export interface DbQueryTabsOptions {
  /** Id generator; tests pass a counter, the app uses `crypto.randomUUID()`. */
  newId?: () => string;
}

function defaultNewId(): string {
  return crypto.randomUUID();
}

export function createDbQueryTabsStore(options?: DbQueryTabsOptions): DbQueryTabsStore {
  const newId = options?.newId ?? defaultNewId;
  let state: DbQueryTabsState = EMPTY_QUERY_TABS;
  const listeners = new Set<() => void>();

  function emit(): void {
    // A listener may unsubscribe (or subscribe) inside its callback; iterating a
    // copy keeps that safe and lets every listener present at emit time run once.
    for (const listener of [...listeners]) listener();
  }

  function replace(next: DbQueryTabsState): void {
    state = next;
    emit();
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return state;
    },
    open() {
      let id = newId();
      while (state.order.includes(id)) id = newId();
      replace({ order: [...state.order, id], activeId: id });
      return id;
    },
    adopt(id) {
      if (state.order.includes(id)) return;
      const activeId = state.activeId === null ? id : state.activeId;
      replace({ order: [...state.order, id], activeId });
    },
    close(id) {
      const index = state.order.indexOf(id);
      if (index === -1) return state.activeId;
      const order = state.order.filter((tabId) => tabId !== id);
      if (id !== state.activeId) {
        replace({ order, activeId: state.activeId });
        return state.activeId;
      }
      const activeId = state.order[index - 1] ?? state.order[index + 1] ?? null;
      replace({ order, activeId });
      return activeId;
    },
    setActive(id) {
      if (id !== null && !state.order.includes(id)) return;
      if (id === state.activeId) return;
      replace({ order: state.order, activeId: id });
    },
  };
}

/** The one registry the Database panel of the right column and the center read. */
export const dbQueryTabs = createDbQueryTabsStore();
