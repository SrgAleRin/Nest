import type { DbQueryResult, DbSessionSummary, NestClient, NestEvent } from '@nest/shared';
import { errorCode, errorMessage } from '../utils';

/**
 * State of a query tab, kept outside React for the whole window run and keyed by
 * the global query-tab id that `state/dbQueryTabs.ts` hands out (it owns the
 * list of tabs and the active id). The main process owns the server sessions;
 * this store is the renderer's view of them: which session belongs to which
 * query tab, whether a query is still running in the background, the last
 * result and what the panel shows.
 *
 * The panel unmounts on every task switch or tool switch, so nothing about a
 * running query may live in component state: the query promise below patches
 * this store, the panel only reads it, and a tab's state therefore survives
 * task and tool switches.
 */

/** Hard cap on rows loaded into one grid; re-exported by `ResultGrid` for its callers. */
export const MAX_GRID_ROWS = 50_000;
/** Same wording the panel used when a pair switch closed an open transaction. */
const ROLLBACK_STATUS = 'Previous session closed; an open transaction may have been rolled back';

export interface DbTabTable {
  connectionId: string;
  database: string;
  schema: string | null;
  name: string;
}

export interface DbTabState {
  connectionId: string | null;
  database: string | null;
  /** Open server session of this tab, if any. */
  sessionId: string | null;
  /** `${connectionId}|${database}` the sessionId belongs to. */
  sessionKey: string | null;
  running: boolean;
  /** True once db.query itself was invoked (false while the session is still opening). */
  inQuery: boolean;
  queryId: string | null;
  /** Epoch ms when the running query started; drives the elapsed timer across remounts. */
  startedAt: number | null;
  queryResult: DbQueryResult | null;
  resultIndex: number;
  loadingMore: boolean;
  /** Query id of the in-flight `db.cursor.fetch`, so it can be cancelled. */
  fetchQueryId: string | null;
  /** A query finished while the tab was not viewed. */
  unread: boolean;
  /** The Database panel of this tab is mounted AND on screen. */
  viewed: boolean;
  status: string | null;
  selectedTable: DbTabTable | null;
}

export const EMPTY_DB_TAB: DbTabState = Object.freeze({
  connectionId: null,
  database: null,
  sessionId: null,
  sessionKey: null,
  running: false,
  inQuery: false,
  queryId: null,
  startedAt: null,
  queryResult: null,
  resultIndex: 0,
  loadingMore: false,
  fetchQueryId: null,
  unread: false,
  viewed: false,
  status: null,
  selectedTable: null,
});

export type DbTabsSnapshot = Readonly<Record<string, DbTabState>>;

/**
 * A query that threw before producing a result is still shown like one: a
 * single failed statement with the message and code the RPC carried.
 */
export function failureResult(queryId: string, sql: string, error: unknown): DbQueryResult {
  const code = errorCode(error);
  return {
    queryId,
    results: [
      {
        index: 0,
        sql,
        status: 'error',
        columns: null,
        rows: null,
        rowCount: null,
        affectedRows: null,
        durationMs: 0,
        truncated: false,
        hasMore: false,
        cursorId: null,
        error: {
          message: errorMessage(error),
          code: code === '' ? null : code,
          position: null,
          line: null,
          column: null,
          detail: null,
          hint: null,
        },
      },
    ],
    totalMs: 0,
  };
}

/** Index of the first failed statement of a result, else 0. */
function errorStatementIndex(result: DbQueryResult): number {
  const index = result.results.findIndex((statement) => statement.status === 'error');
  return index === -1 ? 0 : index;
}

function pairKey(connectionId: string | null, database: string | null): string | null {
  return connectionId !== null && database !== null ? `${connectionId}|${database}` : null;
}

function sameStatementCursor(
  result: DbQueryResult | null,
  index: number,
  cursorId: string,
): boolean {
  const statement = result?.results[index] ?? result?.results[0] ?? null;
  return statement !== null && statement.status === 'ok' && statement.cursorId === cursorId;
}

/**
 * Drops the cursor fields of one statement: the server no longer holds its
 * cursor, so the rows already loaded are all the grid can show.
 */
function clearedCursorResult(result: DbQueryResult, index: number): DbQueryResult {
  return {
    ...result,
    results: result.results.map((entry, entryIndex) =>
      entryIndex === index
        ? {
            ...entry,
            hasMore: false,
            cursorId: null,
            truncated: false,
            rowCount: entry.rows?.length ?? 0,
          }
        : entry,
    ),
  };
}

/**
 * Drops the cursor fields of every statement: closing a session closes all its
 * cursors in main. A result without any cursor is returned unchanged.
 */
function clearedCursorsResult(result: DbQueryResult): DbQueryResult {
  let cleared = result;
  for (let index = 0; index < result.results.length; index += 1) {
    const entry = result.results[index];
    if (entry === undefined || entry.cursorId === null) continue;
    cleared = clearedCursorResult(cleared, index);
  }
  return cleared;
}

export interface DbTabsStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): DbTabsSnapshot;
  getTab(tabId: string): DbTabState;
  /** Client used for background RPCs; called from App on mount/unmount. */
  attach(client: NestClient | null): void;
  patch(tabId: string, patch: Partial<DbTabState>): void;
  setViewed(tabId: string, viewed: boolean): void;
  syncTab(tabId: string): Promise<void>;
  /**
   * A session main still knows after a renderer reload: seed its tab with the
   * session right away, so closing the row before the full sync still closes
   * the session, then read what it holds.
   */
  adoptSession(summary: DbSessionSummary): void;
  selectPair(tabId: string, connectionId: string | null, database: string | null): void;
  clearPair(tabId: string): void;
  startQuery(
    tabId: string,
    input: { connectionId: string; database: string; sql: string; maxRows: number },
  ): Promise<void>;
  cancelQuery(tabId: string): void;
  loadMore(tabId: string, step: number): Promise<void>;
  disconnect(tabId: string): void;
  /** × on the Database tab / explicit teardown: cancel the query, close sessions, drop state. */
  closeTab(tabId: string): void;
  /** Never throws: handles the background lifecycle events of the main process. */
  handleEvent(event: NestEvent): void;
}

export function createDbTabsStore(): DbTabsStore {
  let state: DbTabsSnapshot = {};
  let client: NestClient | null = null;
  const listeners = new Set<() => void>();
  /**
   * Query ids whose `startQuery` promise is pending right now. A query restored
   * from the session list after a reload is running on the server without an
   * entry here, so its `db:query:done` has to be recovered instead of ignored.
   */
  const driving = new Set<string>();
  /**
   * Tab ids that were closed. An id is never reused (the registry generates
   * UUIDs), so this set grows for the window run and needs no cleanup.
   */
  const dropped = new Set<string>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function getTab(tabId: string): DbTabState {
    return state[tabId] ?? EMPTY_DB_TAB;
  }

  function exists(tabId: string): boolean {
    return tabId in state;
  }

  /** Merges `patch` into one tab; an unchanged entry neither writes nor emits. */
  function patch(tabId: string, next: Partial<DbTabState>): void {
    const current = getTab(tabId);
    let changed = false;
    for (const key of Object.keys(next) as (keyof DbTabState)[]) {
      if (next[key] !== undefined && next[key] !== current[key]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    state = { ...state, [tabId]: { ...current, ...next } };
    emit();
  }

  function closeSession(sessionId: string): void {
    if (client === null) return;
    void client.invoke('db.sessions.close', { sessionId }).catch(() => undefined);
  }

  /**
   * Cancels a running query: `db.cancel` once it is in flight on the server, or
   * nothing while the session is still opening because the pending start aborts
   * on its own.
   */
  function stopRunning(tabId: string, tab: DbTabState): void {
    if (!tab.running || tab.queryId === null) return;
    if (tab.inQuery !== true) {
      patch(tabId, {
        queryId: null,
        running: false,
        startedAt: null,
        status: 'Query cancelled',
      });
      return;
    }
    if (client === null) return;
    const queryId = tab.queryId;
    void client.invoke('db.cancel', { queryId }).catch((error: unknown) => {
      if (!exists(tabId)) return;
      patch(tabId, { status: `Could not cancel: ${errorMessage(error)}` });
    });
  }

  /** Cancels an in-flight page fetch; errors are ignored, the fetch settles on its own. */
  function cancelFetch(tab: DbTabState): void {
    if (tab.fetchQueryId === null || client === null) return;
    void client.invoke('db.cancel', { queryId: tab.fetchQueryId }).catch(() => undefined);
  }

  /** Aborts a query that was running when its session is being thrown away. */
  function abandonQuery(tabId: string, tab: DbTabState): void {
    if (tab.loadingMore && tab.fetchQueryId !== null) cancelFetch(tab);
    if (!tab.running) return;
    stopRunning(tabId, tab);
    patch(tabId, {
      running: false,
      inQuery: false,
      queryId: null,
      startedAt: null,
      loadingMore: false,
      fetchQueryId: null,
    });
  }

  /**
   * The session of a tab for one pair: reuses the open one when the pair still
   * matches, otherwise opens a new one and closes the previous session of the
   * tab. A tab that closed or moved to another pair while the open was in
   * flight gets the new session closed instead of a resurrected entry.
   */
  async function openSessionFor(
    tabId: string,
    connectionId: string,
    database: string,
    active: NestClient,
  ): Promise<string> {
    const key = `${connectionId}|${database}`;
    const tab = getTab(tabId);
    if (tab.sessionId !== null && tab.sessionKey === key) return tab.sessionId;
    const opened = await active.invoke('db.sessions.open', { tabId, connectionId, database });
    const current = getTab(tabId);
    if (current.connectionId !== connectionId || current.database !== database) {
      closeSession(opened.sessionId);
      return opened.sessionId;
    }
    if (current.sessionId !== null && current.sessionId !== opened.sessionId) {
      closeSession(current.sessionId);
    }
    patch(tabId, { sessionId: opened.sessionId, sessionKey: key });
    return opened.sessionId;
  }

  /** Drops the tab entry and everything it holds: the close of one query tab. */
  function dropTab(tabId: string): void {
    dropped.add(tabId);
    const tab = getTab(tabId);
    abandonQuery(tabId, tab);
    if (tab.sessionId !== null) closeSession(tab.sessionId);
    if (!exists(tabId)) return;
    const next: Record<string, DbTabState> = { ...state };
    delete next[tabId];
    state = next;
    emit();
  }

  /** Applies a result only while the query that produced it is still the current one. */
  function applyResult(tabId: string, queryId: string, result: DbQueryResult): void {
    const tab = getTab(tabId);
    if (tab.queryId !== queryId) return;
    patch(tabId, {
      queryResult: result,
      resultIndex: errorStatementIndex(result),
      running: false,
      inQuery: false,
      queryId: null,
      startedAt: null,
      loadingMore: false,
      fetchQueryId: null,
      unread: !tab.viewed,
    });
  }

  async function startQuery(
    tabId: string,
    input: { connectionId: string; database: string; sql: string; maxRows: number },
  ): Promise<void> {
    const sql = input.sql.trim();
    if (sql === '' || input.connectionId === '' || input.database === '') return;
    const active = client;
    if (active === null) return;
    if (getTab(tabId).running) return;
    const queryId = crypto.randomUUID();
    driving.add(queryId);
    patch(tabId, {
      running: true,
      inQuery: false,
      queryId,
      startedAt: Date.now(),
      loadingMore: false,
      fetchQueryId: null,
      status: null,
      unread: false,
      connectionId: input.connectionId,
      database: input.database,
    });
    try {
      let sessionId = await openSessionFor(tabId, input.connectionId, input.database, active);
      // Cancelled, switched pair or closed while the session was opening.
      if (getTab(tabId).queryId !== queryId) return;
      let result: DbQueryResult;
      patch(tabId, { inQuery: true });
      try {
        result = await active.invoke('db.query', {
          sessionId,
          sql,
          queryId,
          maxRows: input.maxRows,
        });
      } catch (error) {
        if (errorCode(error) !== 'db_session_not_found') throw error;
        // The server forgot the session: reopen it once and retry the query.
        patch(tabId, { sessionId: null, sessionKey: null, inQuery: false });
        if (getTab(tabId).queryId !== queryId) return;
        sessionId = await openSessionFor(tabId, input.connectionId, input.database, active);
        if (getTab(tabId).queryId !== queryId) return;
        patch(tabId, { inQuery: true });
        result = await active.invoke('db.query', {
          sessionId,
          sql,
          queryId,
          maxRows: input.maxRows,
        });
      }
      if (getTab(tabId).queryId !== queryId) return;
      applyResult(tabId, queryId, result);
    } catch (error) {
      if (getTab(tabId).queryId !== queryId) return;
      const tab = getTab(tabId);
      patch(tabId, {
        queryResult: failureResult(queryId, sql, error),
        resultIndex: 0,
        running: false,
        inQuery: false,
        queryId: null,
        startedAt: null,
        unread: !tab.viewed,
      });
    } finally {
      driving.delete(queryId);
    }
  }

  async function loadMore(tabId: string, step: number): Promise<void> {
    const active = client;
    if (active === null) return;
    const tab = getTab(tabId);
    if (tab.loadingMore || tab.running) return;
    const result = tab.queryResult;
    if (result === null) return;
    const targetIndex = result.results[tab.resultIndex] === undefined ? 0 : tab.resultIndex;
    const statement = result.results[targetIndex] ?? null;
    if (statement === null || statement.status !== 'ok' || statement.cursorId === null) return;
    const loaded = statement.rows?.length ?? 0;
    const maxRows = Math.min(step, MAX_GRID_ROWS - loaded);
    if (maxRows <= 0) return;
    const cursorId = statement.cursorId;
    const queryIdAtStart = tab.queryId;
    const fetchQueryId = crypto.randomUUID();
    patch(tabId, { loadingMore: true, fetchQueryId, status: null });
    try {
      const fetched = await active.invoke('db.cursor.fetch', {
        cursorId,
        maxRows,
        queryId: fetchQueryId,
      });
      const after = getTab(tabId);
      // The query or the pair moved on while this page was in flight: drop it
      // and release the fresh cursor it would have replaced.
      if (
        after.queryId !== queryIdAtStart ||
        !sameStatementCursor(after.queryResult, targetIndex, cursorId)
      ) {
        void active
          .invoke('db.cursor.close', { cursorId: fetched.cursorId })
          .catch(() => undefined);
        if (exists(tabId) && after.queryId === queryIdAtStart) {
          patch(tabId, { loadingMore: false, fetchQueryId: null });
        }
        return;
      }
      if (!exists(tabId) || after.queryResult === null) return;
      patch(tabId, {
        queryResult: {
          ...after.queryResult,
          results: after.queryResult.results.map((entry, index) =>
            index === targetIndex
              ? {
                  ...entry,
                  rows: [...(entry.rows ?? []), ...fetched.rows],
                  hasMore: fetched.hasMore,
                  cursorId: fetched.hasMore ? cursorId : null,
                  rowCount: fetched.hasMore ? null : fetched.totalLoaded,
                  truncated: fetched.hasMore,
                }
              : entry,
          ),
        },
        loadingMore: false,
        fetchQueryId: null,
      });
    } catch (error) {
      const after = getTab(tabId);
      if (!exists(tabId) || after.queryId !== queryIdAtStart) return;
      // The pair switched, the tab reset or a newer fetch took over: drop this one.
      if (after.fetchQueryId !== fetchQueryId) return;
      const code = errorCode(error);
      const cancelled = code === 'db_query_cancelled';
      const next: Partial<DbTabState> = {
        status: cancelled ? 'Load more cancelled' : `Could not load more: ${errorMessage(error)}`,
        loadingMore: false,
        fetchQueryId: null,
      };
      // Every terminal fetch error drops the server cursor, so the page is gone either way.
      if (after.queryResult !== null) {
        const index = after.queryResult.results[targetIndex] === undefined ? 0 : targetIndex;
        if (sameStatementCursor(after.queryResult, index, cursorId)) {
          next.queryResult = clearedCursorResult(after.queryResult, index);
        }
      }
      patch(tabId, next);
    }
  }

  /**
   * A session main still knows after a renderer reload: seed its tab with the
   * session right away, so closing the row before the full sync still closes
   * the session, then read what it holds.
   */
  function adoptSession(summary: DbSessionSummary): void {
    patch(summary.tabId, {
      sessionId: summary.sessionId,
      sessionKey: `${summary.connectionId}|${summary.database}`,
      connectionId: summary.connectionId,
      database: summary.database,
    });
    void syncTab(summary.tabId);
  }

  async function syncTab(tabId: string): Promise<void> {
    const active = client;
    if (active === null) return;
    // The tab was closed while this sync was pending or before it started.
    if (dropped.has(tabId)) return;
    const pairAtStart = pairKey(getTab(tabId).connectionId, getTab(tabId).database);
    try {
      const summaries = await active.invoke('db.sessions.list', { tabId });
      if (dropped.has(tabId)) return;
      const list = summaries.filter((summary) => summary.tabId === tabId);
      if (list.length === 0) return;
      const tab = getTab(tabId);
      // The tab switched pair while the list was in flight: that answer is stale.
      if (pairKey(tab.connectionId, tab.database) !== pairAtStart) return;
      const currentKey = pairKey(tab.connectionId, tab.database);
      const summary: DbSessionSummary =
        (currentKey === null
          ? undefined
          : list.find((entry) => `${entry.connectionId}|${entry.database}` === currentKey)) ??
        (list[0] as DbSessionSummary);
      const key = `${summary.connectionId}|${summary.database}`;
      const needsRunning =
        summary.state === 'running' && summary.activeQueryId !== null && tab.queryId === null;
      // An open cursor also restores the result: the server still holds its cursor.
      const needsResult =
        summary.state === 'idle' &&
        (summary.hasUnreadResult || summary.hasOpenCursor) &&
        tab.queryResult === null;
      // The tab already tracks this exact session and knows what it shows.
      if (tab.sessionId === summary.sessionId && !needsRunning && !needsResult) return;
      patch(tabId, {
        sessionId: summary.sessionId,
        sessionKey: key,
        connectionId: summary.connectionId,
        database: summary.database,
      });
      if (needsRunning && summary.activeQueryId !== null) {
        const parsed =
          summary.activeQueryStartedAt === null
            ? Number.NaN
            : Date.parse(summary.activeQueryStartedAt);
        patch(tabId, {
          running: true,
          inQuery: true,
          queryId: summary.activeQueryId,
          startedAt: Number.isFinite(parsed) ? parsed : Date.now(),
          unread: !getTab(tabId).viewed,
        });
        return;
      }
      if (needsResult) {
        const result = await active.invoke('db.sessions.lastResult', {
          sessionId: summary.sessionId,
        });
        if (result === null || !exists(tabId) || dropped.has(tabId)) return;
        const after = getTab(tabId);
        // The pair changed while the last result was in flight: the answer is stale.
        if (pairKey(after.connectionId, after.database) !== key) return;
        // A query started while the last result was in flight owns the tab now.
        if (after.queryId !== null) return;
        patch(tabId, {
          queryResult: result,
          resultIndex: errorStatementIndex(result),
          unread: !after.viewed,
        });
      }
    } catch {
      // A renderer that cannot read the session list keeps what it already has.
    }
  }

  /** Reads the settled result of a query this store was not driving. */
  async function syncResult(tabId: string, sessionId: string, queryId: string): Promise<void> {
    const active = client;
    if (active === null) return;
    const pairAtStart = pairKey(getTab(tabId).connectionId, getTab(tabId).database);
    try {
      const result = await active.invoke('db.sessions.lastResult', { sessionId });
      if (result === null || !exists(tabId)) return;
      const tab = getTab(tabId);
      // The pair switched while the last result was in flight: drop the stale answer.
      if (pairKey(tab.connectionId, tab.database) !== pairAtStart) return;
      // The pending startQuery promise of this query owns the tab now.
      if (tab.queryId === queryId && driving.has(queryId)) return;
      // A newer query owns the tab now.
      if (tab.queryId !== queryId && tab.running && tab.queryId !== null) return;
      patch(tabId, {
        queryResult: result,
        resultIndex: errorStatementIndex(result),
        running: false,
        inQuery: false,
        queryId: null,
        startedAt: null,
        unread: !tab.viewed,
      });
    } catch {
      // Best effort: the next sync of the tab reads the session again.
    }
  }

  /** The tab an event of the main process belongs to: by session first, then by pair. */
  function tabForSession(event: {
    sessionId: string;
    tabId: string;
    connectionId: string;
    database: string;
  }): { tabId: string; tab: DbTabState } | null {
    for (const [tabId, tab] of Object.entries(state)) {
      if (tab.sessionId === event.sessionId) return { tabId, tab };
    }
    const tab = state[event.tabId];
    if (tab === undefined) return null;
    if (tab.sessionKey !== null && tab.sessionKey === `${event.connectionId}|${event.database}`) {
      return { tabId: event.tabId, tab };
    }
    return null;
  }

  function handleSessionEvent(event: Extract<NestEvent, { type: 'db:session' }>): void {
    if (event.state === 'closed') {
      const match = tabForSession(event);
      if (match === null) return;
      const { tabId, tab } = match;
      // A stale closed event of an older session never clears a newer session of the same pair.
      if (tab.sessionId !== event.sessionId) {
        if (tab.sessionId === null && event.reason === 'idle') {
          patch(tabId, { status: 'Session closed after inactivity' });
        }
        return;
      }
      const next: Partial<DbTabState> = {
        sessionId: null,
        sessionKey: null,
        loadingMore: false,
        fetchQueryId: null,
      };
      if (tab.running) {
        next.running = false;
        next.inQuery = false;
        next.queryId = null;
        next.startedAt = null;
      }
      if (tab.queryResult !== null) next.queryResult = clearedCursorsResult(tab.queryResult);
      if (event.reason === 'idle') next.status = 'Session closed after inactivity';
      patch(tabId, next);
      return;
    }
    // The session is alive on the server but this renderer knows nothing about
    // it yet (a reload while a query ran): read it from main.
    const known = state[event.tabId];
    if (known === undefined || known.sessionId !== event.sessionId) {
      void syncTab(event.tabId);
    }
  }

  function handleQueryDoneEvent(event: Extract<NestEvent, { type: 'db:query:done' }>): void {
    const tab = state[event.tabId];
    if (tab === undefined) {
      // The tab was never opened in this window: the session list restores it.
      void syncTab(event.tabId);
      return;
    }
    // The pending `startQuery` promise patches its own result.
    if (tab.queryId === event.queryId && driving.has(event.queryId)) return;
    if (tab.queryId !== event.queryId && tab.running) return;
    if (tab.queryId !== event.queryId && event.status !== 'ok') return;
    void syncResult(event.tabId, event.sessionId, event.queryId);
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
    getTab,
    attach(next) {
      client = next;
    },
    patch,
    setViewed(tabId, viewed) {
      patch(tabId, viewed ? { viewed: true, unread: false } : { viewed: false });
    },
    syncTab,
    adoptSession,
    selectPair(tabId, connectionId, database) {
      const tab = getTab(tabId);
      if (tab.connectionId === connectionId && tab.database === database) return;
      abandonQuery(tabId, tab);
      const newKey = pairKey(connectionId, database);
      const closed = tab.sessionId !== null && (newKey === null || tab.sessionKey !== newKey);
      if (closed && tab.sessionId !== null) closeSession(tab.sessionId);
      const table = tab.selectedTable;
      const keepTable =
        table !== null && table.connectionId === connectionId && table.database === database;
      patch(tabId, {
        connectionId,
        database,
        sessionId: null,
        sessionKey: null,
        running: false,
        inQuery: false,
        queryId: null,
        startedAt: null,
        queryResult: null,
        resultIndex: 0,
        unread: false,
        loadingMore: false,
        fetchQueryId: null,
        selectedTable: keepTable ? table : null,
        ...(closed ? { status: ROLLBACK_STATUS } : {}),
      });
    },
    clearPair(tabId) {
      if (!exists(tabId)) return;
      const tab = getTab(tabId);
      abandonQuery(tabId, tab);
      if (tab.sessionId !== null) closeSession(tab.sessionId);
      patch(tabId, {
        connectionId: null,
        database: null,
        sessionId: null,
        sessionKey: null,
        running: false,
        inQuery: false,
        queryId: null,
        startedAt: null,
        queryResult: null,
        resultIndex: 0,
        loadingMore: false,
        fetchQueryId: null,
        unread: false,
        status: null,
        selectedTable: null,
      });
    },
    startQuery,
    cancelQuery(tabId) {
      const tab = getTab(tabId);
      if (tab.running && tab.queryId !== null) {
        stopRunning(tabId, tab);
        return;
      }
      // A page fetch is its own query on the server: cancel it by its id.
      if (!tab.loadingMore || tab.fetchQueryId === null || client === null) return;
      const queryId = tab.fetchQueryId;
      void client.invoke('db.cancel', { queryId }).catch((error: unknown) => {
        if (!exists(tabId)) return;
        patch(tabId, { status: `Could not cancel: ${errorMessage(error)}` });
      });
    },
    loadMore,
    disconnect(tabId) {
      const tab = getTab(tabId);
      abandonQuery(tabId, tab);
      if (tab.sessionId !== null) closeSession(tab.sessionId);
      if (!exists(tabId)) return;
      const next: Partial<DbTabState> = {
        sessionId: null,
        sessionKey: null,
        loadingMore: false,
        fetchQueryId: null,
        running: false,
        inQuery: false,
        queryId: null,
        startedAt: null,
      };
      if (tab.queryResult !== null) next.queryResult = clearedCursorsResult(tab.queryResult);
      patch(tabId, next);
    },
    closeTab: dropTab,
    handleEvent(event) {
      try {
        if (event.type === 'db:session') handleSessionEvent(event);
        else if (event.type === 'db:query:done') handleQueryDoneEvent(event);
      } catch {
        // A malformed event must never break the event loop of the renderer.
      }
    },
  };
}

/** The one store the Database tab reads and writes. */
export const dbTabs = createDbTabsStore();
