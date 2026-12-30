import { describe, expect, it, vi } from 'vitest';
import type {
  DbCell,
  DbQueryResult,
  DbSessionSummary,
  DbStatementResult,
  NestClient,
} from '@nest/shared';
import { EMPTY_DB_TAB, createDbTabsStore, failureResult } from './dbTabsStore';

const TAB = 'task-a';

function statement(overrides: Partial<DbStatementResult> = {}): DbStatementResult {
  return {
    index: 0,
    sql: 'select 1',
    status: 'ok',
    columns: [{ name: 'id', dataType: 'int' }],
    rows: [[1]],
    rowCount: 1,
    affectedRows: null,
    durationMs: 3,
    truncated: false,
    hasMore: false,
    cursorId: null,
    error: null,
    ...overrides,
  };
}

function queryResult(queryId: string, results: DbStatementResult[] = [statement()]): DbQueryResult {
  return { queryId, results, totalMs: 5 };
}

/** A paged result whose only statement still has an open server cursor. */
function pagedResult(queryId: string, rows: DbCell[][]): DbQueryResult {
  return queryResult(queryId, [
    statement({
      rows,
      rowCount: null,
      hasMore: true,
      cursorId: 'cur-1',
      truncated: true,
    }),
  ]);
}

function summary(patch: Partial<DbSessionSummary> = {}): DbSessionSummary {
  return {
    sessionId: 'session-1',
    tabId: TAB,
    connectionId: 'c1',
    database: 'db1',
    state: 'idle',
    activeQueryId: null,
    activeQueryStartedAt: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    hasUnreadResult: false,
    hasOpenCursor: false,
    ...patch,
  };
}

function rpcError(code: string, message = code): Error {
  const error = new Error(message);
  error.name = code;
  return error;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every pending microtask and timer callback of the store settle. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

type Handler = (params: any) => unknown;

/** A NestClient whose invoke answers per method; unhandled calls fail loudly. */
function fakeClient(handlers: Record<string, Handler> = {}) {
  let sessionSeq = 0;
  const invoke = vi.fn(async (method: string, params: any): Promise<any> => {
    const handler = handlers[method];
    if (handler !== undefined) return handler(params);
    switch (method) {
      case 'db.sessions.open':
        sessionSeq += 1;
        return { sessionId: `session-${sessionSeq}` };
      case 'db.sessions.close':
      case 'db.cancel':
      case 'db.cursor.close':
        return undefined;
      case 'db.sessions.list':
        return [];
      case 'db.sessions.lastResult':
        return null;
      default:
        throw new Error(`unexpected invoke: ${method}`);
    }
  });
  return { client: { invoke, on: () => () => undefined } as unknown as NestClient, invoke };
}

function calls(invoke: { mock: { calls: unknown[][] } }, method: string): unknown[][] {
  return invoke.mock.calls.filter((call) => call[0] === method);
}

/** A store attached to `client` with the pair of the tab already selected. */
function attached(handlers: Record<string, Handler> = {}) {
  const { client, invoke } = fakeClient(handlers);
  const store = createDbTabsStore();
  store.attach(client);
  store.selectPair(TAB, 'c1', 'db1');
  return { store, invoke, client };
}

describe('dbTabsStore', () => {
  it('starts a query on a session opened for the plain task id and applies its result', async () => {
    const { store, invoke } = attached({
      'db.query': (params) =>
        queryResult(params.queryId, [
          statement(),
          statement({
            index: 1,
            status: 'error',
            error: {
              message: 'boom',
              code: null,
              position: null,
              line: null,
              column: null,
              detail: null,
              hint: null,
            },
          }),
        ]),
    });

    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: ' select 1; select 2 ',
      maxRows: 500,
    });

    expect(calls(invoke, 'db.sessions.open')).toEqual([
      ['db.sessions.open', { tabId: TAB, connectionId: 'c1', database: 'db1' }],
    ]);
    const queryCall = calls(invoke, 'db.query')[0]?.[1] as Record<string, unknown>;
    expect(queryCall.sessionId).toBe('session-1');
    expect(queryCall.sql).toBe('select 1; select 2');
    expect(queryCall.maxRows).toBe(500);
    expect(typeof queryCall.queryId).toBe('string');

    const tab = store.getTab(TAB);
    expect(tab.sessionId).toBe('session-1');
    expect(tab.sessionKey).toBe('c1|db1');
    expect(tab.running).toBe(false);
    expect(tab.inQuery).toBe(false);
    expect(tab.queryId).toBeNull();
    expect(tab.startedAt).toBeNull();
    expect(tab.queryResult?.results).toHaveLength(2);
    // The first failed statement is the one the panel selects.
    expect(tab.resultIndex).toBe(1);
    // Nobody was looking at the tab when the result landed.
    expect(tab.unread).toBe(true);
  });

  it('marks a result read when the tab was viewed', async () => {
    const { store } = attached({ 'db.query': (params) => queryResult(params.queryId) });
    store.setViewed(TAB, true);

    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 1',
      maxRows: 500,
    });

    expect(store.getTab(TAB).unread).toBe(false);
    expect(store.getTab(TAB).viewed).toBe(true);
  });

  it('ignores empty SQL and a tab that is already running', async () => {
    const pending = deferred<DbQueryResult>();
    const { store, invoke } = attached({ 'db.query': () => pending.promise });

    await store.startQuery(TAB, { connectionId: 'c1', database: 'db1', sql: '   ', maxRows: 500 });
    expect(calls(invoke, 'db.sessions.open')).toHaveLength(0);

    const first = store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 1',
      maxRows: 500,
    });
    await flush();
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 2',
      maxRows: 500,
    });
    expect(calls(invoke, 'db.query')).toHaveLength(1);
    pending.resolve(queryResult('whatever'));
    await first;
  });

  it('retries once with a fresh session after db_session_not_found', async () => {
    let queryCalls = 0;
    const { store, invoke } = attached({
      'db.query': (params) => {
        queryCalls += 1;
        if (queryCalls === 1) throw rpcError('db_session_not_found', 'session is gone');
        return queryResult(params.queryId);
      },
    });

    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 1',
      maxRows: 500,
    });

    expect(calls(invoke, 'db.sessions.open')).toHaveLength(2);
    const queries = calls(invoke, 'db.query');
    expect(queries).toHaveLength(2);
    expect((queries[0]?.[1] as { sessionId: string }).sessionId).toBe('session-1');
    expect((queries[1]?.[1] as { sessionId: string }).sessionId).toBe('session-2');
    const tab = store.getTab(TAB);
    expect(tab.sessionId).toBe('session-2');
    expect(tab.queryResult).not.toBeNull();
    expect(tab.running).toBe(false);
  });

  it('turns a failed RPC into one failed statement', async () => {
    const { store } = attached({
      'db.query': () => {
        throw rpcError('db_query_failed', 'syntax error at or near "x"');
      },
    });

    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'x',
      maxRows: 500,
    });

    const tab = store.getTab(TAB);
    expect(tab.running).toBe(false);
    expect(tab.queryResult?.results).toHaveLength(1);
    expect(tab.queryResult?.results[0]?.status).toBe('error');
    expect(tab.queryResult?.results[0]?.error?.code).toBe('db_query_failed');
    expect(tab.queryResult?.results[0]?.error?.message).toBe('syntax error at or near "x"');
    expect(tab.resultIndex).toBe(0);
    expect(tab.unread).toBe(true);
    expect(failureResult('q', 'x', new Error('boom')).results[0]?.hasMore).toBe(false);
    expect(failureResult('q', 'x', new Error('boom')).results[0]?.cursorId).toBeNull();
  });

  it('cancels a run whose session is still opening without ever firing db.query', async () => {
    const opening = deferred<{ sessionId: string }>();
    const { store, invoke } = attached({ 'db.sessions.open': () => opening.promise });

    const run = store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 1',
      maxRows: 500,
    });
    await flush();
    expect(store.getTab(TAB).running).toBe(true);
    expect(store.getTab(TAB).inQuery).toBe(false);

    store.cancelQuery(TAB);
    const cancelled = store.getTab(TAB);
    expect(cancelled.running).toBe(false);
    expect(cancelled.queryId).toBeNull();
    expect(cancelled.status).toBe('Query cancelled');

    opening.resolve({ sessionId: 'session-late' });
    await run;
    expect(calls(invoke, 'db.query')).toHaveLength(0);
    expect(store.getTab(TAB).running).toBe(false);
  });

  it('sends db.cancel with the query id once the query is in flight', async () => {
    const pending = deferred<DbQueryResult>();
    const { store, invoke } = attached({ 'db.query': () => pending.promise });

    const run = store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 1',
      maxRows: 500,
    });
    await flush();
    const queryId = (calls(invoke, 'db.query')[0]?.[1] as { queryId: string }).queryId;
    expect(store.getTab(TAB).inQuery).toBe(true);

    store.cancelQuery(TAB);
    expect(calls(invoke, 'db.cancel')).toEqual([['db.cancel', { queryId }]]);

    pending.resolve(queryResult(queryId));
    await run;
    expect(store.getTab(TAB).running).toBe(false);
  });

  it('closes the old session and drops the result when the pair changes', async () => {
    const running = deferred<DbQueryResult>();
    const { store, invoke } = attached({
      'db.query': (params) => {
        // First run resolves at once, every later run stays in flight.
        return calls(invoke, 'db.query').length === 1
          ? queryResult(params.queryId)
          : running.promise;
      },
    });

    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 1',
      maxRows: 500,
    });
    expect(store.getTab(TAB).queryResult).not.toBeNull();

    const second = store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 2',
      maxRows: 500,
    });
    await flush();
    const queryId = (calls(invoke, 'db.query')[1]?.[1] as { queryId: string }).queryId;

    store.selectPair(TAB, 'c2', 'db2');

    expect(calls(invoke, 'db.cancel')).toEqual([['db.cancel', { queryId }]]);
    expect(calls(invoke, 'db.sessions.close')).toEqual([
      ['db.sessions.close', { sessionId: 'session-1' }],
    ]);
    const tab = store.getTab(TAB);
    expect(tab.connectionId).toBe('c2');
    expect(tab.database).toBe('db2');
    expect(tab.sessionId).toBeNull();
    expect(tab.sessionKey).toBeNull();
    expect(tab.queryResult).toBeNull();
    expect(tab.resultIndex).toBe(0);
    expect(tab.running).toBe(false);
    expect(tab.status).toBe(
      'Previous session closed; an open transaction may have been rolled back',
    );

    // The abandoned run settles afterwards and must not paint into the new pair.
    running.resolve(queryResult(queryId));
    await second;
    expect(store.getTab(TAB).queryResult).toBeNull();

    // Selecting the pair the tab already shows changes nothing at all.
    const before = store.getSnapshot();
    const closeCalls = calls(invoke, 'db.sessions.close').length;
    store.selectPair(TAB, 'c2', 'db2');
    expect(store.getSnapshot()).toBe(before);
    expect(calls(invoke, 'db.sessions.close')).toHaveLength(closeCalls);
  });

  it('appends a fetched page, updates the cursor and clears loadingMore', async () => {
    const { store, invoke } = attached({
      'db.query': (params) => pagedResult(params.queryId, [[1], [2]]),
      'db.cursor.fetch': () => ({
        cursorId: 'cur-1',
        rows: [[3], [4]],
        hasMore: false,
        totalLoaded: 4,
        durationMs: 2,
      }),
    });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from big',
      maxRows: 2,
    });

    await store.loadMore(TAB, 2);

    const fetchCall = calls(invoke, 'db.cursor.fetch')[0]?.[1] as Record<string, unknown>;
    expect(fetchCall.cursorId).toBe('cur-1');
    expect(fetchCall.maxRows).toBe(2);
    expect(typeof fetchCall.queryId).toBe('string');
    const tab = store.getTab(TAB);
    const active = tab.queryResult?.results[0];
    expect(active?.rows).toEqual([[1], [2], [3], [4]]);
    expect(active?.hasMore).toBe(false);
    expect(active?.cursorId).toBeNull();
    expect(active?.rowCount).toBe(4);
    expect(active?.truncated).toBe(false);
    expect(tab.loadingMore).toBe(false);
  });

  it('clamps a page to the 50 000 row cap and stops once it is reached', async () => {
    const nearCap = new Array<DbCell[]>(49_900).fill([1]);
    const atCap = new Array<DbCell[]>(50_000).fill([1]);
    let rows = nearCap;
    const { store, invoke } = attached({
      'db.query': (params) => pagedResult(params.queryId, rows),
      'db.cursor.fetch': () => ({
        cursorId: 'cur-1',
        rows: [[1]],
        hasMore: true,
        totalLoaded: 49_901,
        durationMs: 1,
      }),
    });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from big',
      maxRows: 500,
    });
    await store.loadMore(TAB, 500);
    expect((calls(invoke, 'db.cursor.fetch')[0]?.[1] as { maxRows: number }).maxRows).toBe(100);

    rows = atCap;
    store.setViewed(TAB, true);
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from bigger',
      maxRows: 500,
    });
    await store.loadMore(TAB, 500);
    // Nothing is left to fetch: no request goes out and the grid stays as it is.
    expect(calls(invoke, 'db.cursor.fetch')).toHaveLength(1);
    expect(store.getTab(TAB).loadingMore).toBe(false);
  });

  it('clears the cursor fields when the server lost the cursor', async () => {
    const { store } = attached({
      'db.query': (params) => pagedResult(params.queryId, [[1], [2]]),
      'db.cursor.fetch': () => {
        throw rpcError('db_cursor_not_found', 'cursor expired');
      },
    });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from big',
      maxRows: 2,
    });

    await store.loadMore(TAB, 2);

    const tab = store.getTab(TAB);
    const active = tab.queryResult?.results[0];
    expect(tab.status).toBe('Could not load more: cursor expired');
    expect(tab.loadingMore).toBe(false);
    expect(tab.fetchQueryId).toBeNull();
    expect(active?.hasMore).toBe(false);
    expect(active?.cursorId).toBeNull();
    expect(active?.truncated).toBe(false);
    expect(active?.rowCount).toBe(2);
    expect(active?.rows).toEqual([[1], [2]]);
  });

  it.each(['db_query_timeout', 'db_query_failed'])(
    'clears the cursor fields when a page fetch fails with %s',
    async (code) => {
      const { store } = attached({
        'db.query': (params) => pagedResult(params.queryId, [[1], [2]]),
        'db.cursor.fetch': () => {
          throw rpcError(code, 'fetch broke');
        },
      });
      await store.startQuery(TAB, {
        connectionId: 'c1',
        database: 'db1',
        sql: 'select * from big',
        maxRows: 2,
      });

      await store.loadMore(TAB, 2);

      const tab = store.getTab(TAB);
      const active = tab.queryResult?.results[0];
      expect(tab.status).toBe('Could not load more: fetch broke');
      expect(tab.loadingMore).toBe(false);
      expect(tab.fetchQueryId).toBeNull();
      expect(active?.hasMore).toBe(false);
      expect(active?.cursorId).toBeNull();
      expect(active?.truncated).toBe(false);
      expect(active?.rowCount).toBe(2);
      expect(active?.rows).toEqual([[1], [2]]);
    },
  );

  it('cancels an in-flight page fetch with the stored fetch query id', async () => {
    const page = deferred<{
      cursorId: string;
      rows: DbCell[][];
      hasMore: boolean;
      totalLoaded: number;
      durationMs: number;
    }>();
    const { store, invoke } = attached({
      'db.query': (params) => pagedResult(params.queryId, [[1], [2]]),
      'db.cursor.fetch': () => page.promise,
    });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from big',
      maxRows: 2,
    });

    const more = store.loadMore(TAB, 2);
    await flush();
    const fetchQueryId = (calls(invoke, 'db.cursor.fetch')[0]?.[1] as { queryId: string }).queryId;
    expect(store.getTab(TAB).fetchQueryId).toBe(fetchQueryId);

    store.cancelQuery(TAB);
    expect(calls(invoke, 'db.cancel')).toEqual([['db.cancel', { queryId: fetchQueryId }]]);

    page.reject(rpcError('db_query_cancelled', 'cancelled'));
    await more;
  });

  it('clears the cursor fields when a page fetch is cancelled', async () => {
    const { store } = attached({
      'db.query': (params) => pagedResult(params.queryId, [[1], [2]]),
      'db.cursor.fetch': () => {
        throw rpcError('db_query_cancelled', 'cancelled');
      },
    });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from big',
      maxRows: 2,
    });

    await store.loadMore(TAB, 2);

    const tab = store.getTab(TAB);
    const active = tab.queryResult?.results[0];
    expect(tab.status).toBe('Load more cancelled');
    expect(tab.loadingMore).toBe(false);
    expect(tab.fetchQueryId).toBeNull();
    expect(active?.hasMore).toBe(false);
    expect(active?.cursorId).toBeNull();
    expect(active?.truncated).toBe(false);
    expect(active?.rowCount).toBe(2);
    expect(active?.rows).toEqual([[1], [2]]);
  });

  it('cancels a pending page fetch when the pair changes', async () => {
    const page = deferred<{
      cursorId: string;
      rows: DbCell[][];
      hasMore: boolean;
      totalLoaded: number;
      durationMs: number;
    }>();
    const { store, invoke } = attached({
      'db.query': (params) => pagedResult(params.queryId, [[1], [2]]),
      'db.cursor.fetch': () => page.promise,
    });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from big',
      maxRows: 2,
    });

    const more = store.loadMore(TAB, 2);
    await flush();
    const fetchQueryId = (calls(invoke, 'db.cursor.fetch')[0]?.[1] as { queryId: string }).queryId;

    store.selectPair(TAB, 'c2', 'db2');
    expect(calls(invoke, 'db.cancel')).toEqual([['db.cancel', { queryId: fetchQueryId }]]);
    expect(store.getTab(TAB).loadingMore).toBe(false);
    expect(store.getTab(TAB).fetchQueryId).toBeNull();

    page.reject(rpcError('db_query_cancelled', 'cancelled'));
    await more;
    expect(store.getTab(TAB).queryResult).toBeNull();
  });

  it('cancels a pending page fetch when the tab closes', async () => {
    const page = deferred<{
      cursorId: string;
      rows: DbCell[][];
      hasMore: boolean;
      totalLoaded: number;
      durationMs: number;
    }>();
    const { store, invoke } = attached({
      'db.query': (params) => pagedResult(params.queryId, [[1], [2]]),
      'db.cursor.fetch': () => page.promise,
    });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from big',
      maxRows: 2,
    });

    const more = store.loadMore(TAB, 2);
    await flush();
    const fetchQueryId = (calls(invoke, 'db.cursor.fetch')[0]?.[1] as { queryId: string }).queryId;

    store.closeTab(TAB);
    expect(calls(invoke, 'db.cancel')).toEqual([['db.cancel', { queryId: fetchQueryId }]]);
    expect(store.getSnapshot()).not.toHaveProperty(TAB);

    page.reject(rpcError('db_query_cancelled', 'cancelled'));
    await more;
    expect(store.getSnapshot()).not.toHaveProperty(TAB);
  });

  it('drops a page that lands after a new query started', async () => {
    const page = deferred<{
      cursorId: string;
      rows: DbCell[][];
      hasMore: boolean;
      totalLoaded: number;
      durationMs: number;
    }>();
    const secondQuery = deferred<DbQueryResult>();
    const { store, invoke } = attached({
      'db.query': (params) =>
        calls(invoke, 'db.query').length === 1
          ? pagedResult(params.queryId, [[1]])
          : secondQuery.promise,
      'db.cursor.fetch': () => page.promise,
    });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from big',
      maxRows: 1,
    });

    const more = store.loadMore(TAB, 1);
    await flush();
    const next = store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 2',
      maxRows: 1,
    });
    await flush();
    page.resolve({ cursorId: 'cur-2', rows: [[9]], hasMore: true, totalLoaded: 2, durationMs: 1 });
    await more;

    const active = store.getTab(TAB).queryResult?.results[0];
    expect(active?.rows).toEqual([[1]]);
    expect(calls(invoke, 'db.cursor.close')).toEqual([['db.cursor.close', { cursorId: 'cur-2' }]]);

    secondQuery.resolve(queryResult('next'));
    await next;
  });

  it('closeTab cancels, closes the session and drops the tab', async () => {
    const pending = deferred<DbQueryResult>();
    const { store, invoke } = attached({ 'db.query': () => pending.promise });

    const run = store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 1',
      maxRows: 500,
    });
    await flush();
    const queryId = (calls(invoke, 'db.query')[0]?.[1] as { queryId: string }).queryId;

    store.closeTab(TAB);
    expect(calls(invoke, 'db.cancel')).toEqual([['db.cancel', { queryId }]]);
    expect(calls(invoke, 'db.sessions.close')).toEqual([
      ['db.sessions.close', { sessionId: 'session-1' }],
    ]);
    expect(store.getSnapshot()).not.toHaveProperty(TAB);
    expect(store.getTab(TAB)).toBe(EMPTY_DB_TAB);

    pending.resolve(queryResult(queryId));
    await run;
    // The settled promise must not resurrect the closed tab.
    expect(store.getSnapshot()).not.toHaveProperty(TAB);
  });

  it('disconnect closes the session but keeps the result', async () => {
    const { store, invoke } = attached({ 'db.query': (params) => queryResult(params.queryId) });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 1',
      maxRows: 500,
    });
    const before = store.getTab(TAB);

    store.disconnect(TAB);

    expect(calls(invoke, 'db.sessions.close')).toEqual([
      ['db.sessions.close', { sessionId: 'session-1' }],
    ]);
    const tab = store.getTab(TAB);
    expect(tab.sessionId).toBeNull();
    expect(tab.sessionKey).toBeNull();
    expect(tab.queryResult).toBe(before.queryResult);
  });

  it('clears the cursor fields of the stored result on disconnect', async () => {
    const { store } = attached({
      'db.query': (params) => pagedResult(params.queryId, [[1], [2]]),
    });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from big',
      maxRows: 2,
    });

    store.disconnect(TAB);

    const tab = store.getTab(TAB);
    const active = tab.queryResult?.results[0];
    expect(tab.sessionId).toBeNull();
    expect(active?.hasMore).toBe(false);
    expect(active?.cursorId).toBeNull();
    expect(active?.truncated).toBe(false);
    expect(active?.rowCount).toBe(2);
    expect(active?.rows).toEqual([[1], [2]]);
  });

  it('clears the cursor fields of the stored result when main reports its session closed', async () => {
    const { store } = attached({
      'db.query': (params) => pagedResult(params.queryId, [[1], [2]]),
    });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from big',
      maxRows: 2,
    });

    store.handleEvent({
      type: 'db:session',
      sessionId: 'session-1',
      tabId: TAB,
      connectionId: 'c1',
      database: 'db1',
      state: 'closed',
      reason: 'idle',
    });

    const tab = store.getTab(TAB);
    const active = tab.queryResult?.results[0];
    expect(tab.sessionId).toBeNull();
    expect(tab.sessionKey).toBeNull();
    expect(tab.status).toBe('Session closed after inactivity');
    expect(active?.hasMore).toBe(false);
    expect(active?.cursorId).toBeNull();
    expect(active?.truncated).toBe(false);
    expect(active?.rowCount).toBe(2);
    expect(active?.rows).toEqual([[1], [2]]);
  });

  it('ignores a closed event of an older session while the tab tracks a newer one', async () => {
    const { store } = attached({
      'db.query': (params) => pagedResult(params.queryId, [[1], [2]]),
    });
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select * from big',
      maxRows: 2,
    });
    store.patch(TAB, { sessionId: 'session-2', sessionKey: 'c1|db1' });
    const before = store.getTab(TAB);

    store.handleEvent({
      type: 'db:session',
      sessionId: 'session-1',
      tabId: TAB,
      connectionId: 'c1',
      database: 'db1',
      state: 'closed',
      reason: 'idle',
    });

    const tab = store.getTab(TAB);
    const active = tab.queryResult?.results[0];
    expect(tab.sessionId).toBe('session-2');
    expect(tab.sessionKey).toBe('c1|db1');
    expect(tab.queryResult).toBe(before.queryResult);
    expect(tab.status).toBeNull();
    expect(active?.hasMore).toBe(true);
    expect(active?.cursorId).toBe('cur-1');
    expect(active?.truncated).toBe(true);
    expect(active?.rowCount).toBeNull();
  });

  it('restores the session and pair of the tab from the session list', async () => {
    const { client, invoke } = fakeClient({
      'db.sessions.list': () => [summary({ sessionId: 'session-9' })],
    });
    const store = createDbTabsStore();
    store.attach(client);

    await store.syncTab(TAB);

    expect(calls(invoke, 'db.sessions.list')).toEqual([['db.sessions.list', { tabId: TAB }]]);
    const tab = store.getTab(TAB);
    expect(tab.sessionId).toBe('session-9');
    expect(tab.sessionKey).toBe('c1|db1');
    expect(tab.connectionId).toBe('c1');
    expect(tab.database).toBe('db1');
  });

  it('restores the last result of an idle session that finished unseen', async () => {
    const { client, invoke } = fakeClient({
      'db.sessions.list': () => [summary({ hasUnreadResult: true })],
      'db.sessions.lastResult': () =>
        queryResult('q-old', [statement(), statement({ index: 1, status: 'error' })]),
    });
    const store = createDbTabsStore();
    store.attach(client);

    await store.syncTab(TAB);

    expect(calls(invoke, 'db.sessions.lastResult')).toEqual([
      ['db.sessions.lastResult', { sessionId: 'session-1' }],
    ]);
    const tab = store.getTab(TAB);
    expect(tab.queryResult?.results).toHaveLength(2);
    expect(tab.resultIndex).toBe(1);
    expect(tab.unread).toBe(true);
    expect(tab.running).toBe(false);
  });

  it('restores a paged result whose cursor is still open after a reload', async () => {
    const paged = pagedResult('q-paged', [[1], [2]]);
    const { client, invoke } = fakeClient({
      'db.sessions.list': () => [
        summary({ hasOpenCursor: true, hasUnreadResult: false, state: 'idle' }),
      ],
      'db.sessions.lastResult': () => paged,
    });
    const store = createDbTabsStore();
    store.attach(client);

    await store.syncTab(TAB);

    expect(calls(invoke, 'db.sessions.lastResult')).toEqual([
      ['db.sessions.lastResult', { sessionId: 'session-1' }],
    ]);
    const tab = store.getTab(TAB);
    const active = tab.queryResult?.results[0];
    expect(tab.queryResult?.queryId).toBe('q-paged');
    expect(active?.rows).toEqual([[1], [2]]);
    expect(active?.hasMore).toBe(true);
    expect(active?.cursorId).toBe('cur-1');
    expect(active?.truncated).toBe(true);
    expect(active?.rowCount).toBeNull();
  });

  it('restores a query that is still running after a reload', async () => {
    const { client } = fakeClient({
      'db.sessions.list': () => [
        summary({ state: 'running', activeQueryId: 'q-live', hasUnreadResult: false }),
      ],
    });
    const store = createDbTabsStore();
    store.attach(client);

    await store.syncTab(TAB);

    const tab = store.getTab(TAB);
    expect(tab.sessionId).toBe('session-1');
    expect(tab.running).toBe(true);
    expect(tab.inQuery).toBe(true);
    expect(tab.queryId).toBe('q-live');
    expect(tab.startedAt).not.toBeNull();
    expect(Number.isFinite(tab.startedAt)).toBe(true);
    expect(tab.unread).toBe(true);

    // A second sync knows the session and its query: nothing is fetched again.
    await store.syncTab(TAB);
    expect(store.getTab(TAB).queryId).toBe('q-live');
  });

  it('restores the real start time of a running query from the session list', async () => {
    const startedAt = '2026-01-02T03:04:05.000Z';
    const { client } = fakeClient({
      'db.sessions.list': () => [
        summary({
          state: 'running',
          activeQueryId: 'q-live',
          activeQueryStartedAt: startedAt,
        }),
      ],
    });
    const store = createDbTabsStore();
    store.attach(client);

    await store.syncTab(TAB);

    expect(store.getTab(TAB).startedAt).toBe(Date.parse(startedAt));
  });

  it('swallows a failing session list', async () => {
    const { client } = fakeClient({
      'db.sessions.list': () => {
        throw rpcError('db_driver_unavailable');
      },
    });
    const store = createDbTabsStore();
    store.attach(client);

    await expect(store.syncTab(TAB)).resolves.toBeUndefined();
    expect(store.getTab(TAB)).toBe(EMPTY_DB_TAB);
  });

  it('ignores a session list that answers after the tab moved to another pair', async () => {
    const pending = deferred<DbSessionSummary[]>();
    const { client } = fakeClient({ 'db.sessions.list': () => pending.promise });
    const store = createDbTabsStore();
    store.attach(client);
    store.selectPair(TAB, 'c1', 'db1');

    const sync = store.syncTab(TAB);
    store.selectPair(TAB, 'c2', 'db2');
    pending.resolve([summary({ sessionId: 'session-9' })]);
    await sync;

    const tab = store.getTab(TAB);
    expect(tab.connectionId).toBe('c2');
    expect(tab.database).toBe('db2');
    expect(tab.sessionId).toBeNull();
    expect(tab.sessionKey).toBeNull();
  });

  it('drops a last result that answers after the tab moved to another pair', async () => {
    const pending = deferred<DbQueryResult | null>();
    const { store, invoke } = attached({
      'db.sessions.lastResult': () => pending.promise,
    });
    store.patch(TAB, { sessionId: 'session-1', sessionKey: 'c1|db1' });

    store.handleEvent({
      type: 'db:query:done',
      sessionId: 'session-1',
      tabId: TAB,
      queryId: 'bg-1',
      status: 'ok',
      totalMs: 4,
    });
    await flush();
    expect(calls(invoke, 'db.sessions.lastResult')).toHaveLength(1);

    store.selectPair(TAB, 'c2', 'db2');
    pending.resolve(queryResult('bg-1'));
    await flush();

    const tab = store.getTab(TAB);
    expect(tab.connectionId).toBe('c2');
    expect(tab.database).toBe('db2');
    expect(tab.queryResult).toBeNull();
  });

  it('stops the running query when main reports its session closed', async () => {
    const pending = deferred<DbQueryResult>();
    const { store } = attached({ 'db.query': () => pending.promise });
    const run = store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 1',
      maxRows: 500,
    });
    await flush();
    const queryId = store.getTab(TAB).queryId as string;

    store.handleEvent({
      type: 'db:session',
      sessionId: 'session-1',
      tabId: TAB,
      connectionId: 'c1',
      database: 'db1',
      state: 'closed',
      reason: 'idle',
    });

    const tab = store.getTab(TAB);
    expect(tab.sessionId).toBeNull();
    expect(tab.sessionKey).toBeNull();
    expect(tab.running).toBe(false);
    expect(tab.inQuery).toBe(false);
    expect(tab.queryId).toBeNull();
    expect(tab.startedAt).toBeNull();
    expect(tab.status).toBe('Session closed after inactivity');

    // The settled promise of that query must not paint over the closed tab.
    pending.resolve(queryResult(queryId));
    await run;
    expect(store.getTab(TAB).running).toBe(false);
    expect(store.getTab(TAB).queryResult).toBeNull();
  });

  it('recovers the result of a query the store was not awaiting', async () => {
    const { store, invoke } = attached({
      'db.sessions.lastResult': () =>
        queryResult('bg-1', [statement(), statement({ index: 1, status: 'error' })]),
    });
    store.patch(TAB, { sessionId: 'session-1', sessionKey: 'c1|db1' });

    store.handleEvent({
      type: 'db:query:done',
      sessionId: 'session-1',
      tabId: TAB,
      queryId: 'bg-1',
      status: 'ok',
      totalMs: 12,
    });
    await flush();

    expect(calls(invoke, 'db.sessions.lastResult')).toEqual([
      ['db.sessions.lastResult', { sessionId: 'session-1' }],
    ]);
    const tab = store.getTab(TAB);
    expect(tab.queryResult?.results).toHaveLength(2);
    expect(tab.resultIndex).toBe(1);
    expect(tab.running).toBe(false);
    expect(tab.queryId).toBeNull();
    expect(tab.unread).toBe(true);
  });

  it('ignores db:query:done for the query its own promise drives', async () => {
    const pending = deferred<DbQueryResult>();
    const { store, invoke } = attached({ 'db.query': () => pending.promise });
    const run = store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 1',
      maxRows: 500,
    });
    await flush();
    const queryId = store.getTab(TAB).queryId as string;

    store.handleEvent({
      type: 'db:query:done',
      sessionId: 'session-1',
      tabId: TAB,
      queryId,
      status: 'ok',
      totalMs: 3,
    });
    await flush();
    expect(calls(invoke, 'db.sessions.lastResult')).toHaveLength(0);

    pending.resolve(queryResult(queryId));
    await run;
    expect(store.getTab(TAB).queryResult?.results).toHaveLength(1);
  });

  it('clears unread when the tab is viewed', () => {
    const { store } = attached({});
    store.patch(TAB, { unread: true });

    store.setViewed(TAB, true);
    expect(store.getTab(TAB).unread).toBe(false);
    expect(store.getTab(TAB).viewed).toBe(true);

    store.patch(TAB, { unread: true });
    store.setViewed(TAB, false);
    expect(store.getTab(TAB).unread).toBe(true);
    expect(store.getTab(TAB).viewed).toBe(false);
  });

  it('keeps the default entry stable and skips no-op patches', () => {
    const store = createDbTabsStore();
    expect(store.getTab('missing')).toBe(EMPTY_DB_TAB);
    const before = store.getSnapshot();
    const listener = vi.fn();
    store.subscribe(listener);

    store.patch(TAB, { selectedTable: null, status: null });
    expect(store.getSnapshot()).toBe(before);
    expect(listener).not.toHaveBeenCalled();

    store.patch(TAB, { status: 'hello' });
    expect(store.getTab('missing')).toBe(EMPTY_DB_TAB);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getTab(TAB).status).toBe('hello');
  });

  it('adoptSession seeds the session and closes it when the tab goes before the sync lands', async () => {
    const list = deferred<DbSessionSummary[]>();
    const { client, invoke } = fakeClient({
      'db.sessions.list': () => list.promise,
      'db.sessions.lastResult': () => null,
    });
    const store = createDbTabsStore();
    store.attach(client);

    store.adoptSession(summary({ sessionId: 'session-9' }));
    // The pair is seeded synchronously, before the session list answers.
    const seeded = store.getTab(TAB);
    expect(seeded.sessionId).toBe('session-9');
    expect(seeded.sessionKey).toBe('c1|db1');
    expect(seeded.connectionId).toBe('c1');
    expect(seeded.database).toBe('db1');

    store.closeTab(TAB);
    expect(calls(invoke, 'db.sessions.close')).toEqual([
      ['db.sessions.close', { sessionId: 'session-9' }],
    ]);

    list.resolve([summary({ sessionId: 'session-9', hasUnreadResult: true })]);
    await flush();
    // The late answer must not resurrect the closed tab.
    expect(store.getSnapshot()).not.toHaveProperty(TAB);
  });

  it('does nothing without an attached client', async () => {
    const store = createDbTabsStore();
    await store.startQuery(TAB, {
      connectionId: 'c1',
      database: 'db1',
      sql: 'select 1',
      maxRows: 500,
    });
    expect(store.getTab(TAB)).toBe(EMPTY_DB_TAB);
    await expect(store.syncTab(TAB)).resolves.toBeUndefined();
    expect(store.getTab(TAB)).toBe(EMPTY_DB_TAB);
  });
});
