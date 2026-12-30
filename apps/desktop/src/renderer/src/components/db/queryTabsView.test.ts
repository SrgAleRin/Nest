import { describe, expect, it } from 'vitest';
import type { DbQueryResult, DbStatementResult } from '@nest/shared';
import { EMPTY_DB_TAB, type DbTabState } from '../../state/dbTabsStore';
import { queryTabDot, queryTabLabels } from './queryTabsView';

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

function queryResult(results: DbStatementResult[]): DbQueryResult {
  return { queryId: 'q1', results, totalMs: 5 };
}

function tab(overrides: Partial<DbTabState> = {}): DbTabState {
  return { ...EMPTY_DB_TAB, ...overrides };
}

describe('queryTabLabels', () => {
  it('labels an unpaired tab New query', () => {
    expect(
      queryTabLabels([
        { id: 'a', connectionId: null, connectionName: null, database: null },
        // A database without a connection is not a pair yet either.
        { id: 'b', connectionId: null, connectionName: null, database: 'shop' },
      ]),
    ).toEqual({ a: 'New query', b: 'New query 2' });
  });

  it('falls back to the database name when the connections list does not know the pair', () => {
    expect(
      queryTabLabels([{ id: 'a', connectionId: 'c1', connectionName: null, database: 'shop' }]),
    ).toEqual({ a: 'shop' });
  });

  it('labels a paired tab with neither a known name nor a database Query', () => {
    expect(
      queryTabLabels([{ id: 'a', connectionId: 'c1', connectionName: null, database: null }]),
    ).toEqual({ a: 'Query' });
  });

  it('uses the connection name when no database is picked', () => {
    expect(
      queryTabLabels([
        { id: 'a', connectionId: 'c1', connectionName: 'acme-shop', database: null },
      ]),
    ).toEqual({ a: 'acme-shop' });
  });

  it('joins connection and database with a spaced middle dot', () => {
    expect(
      queryTabLabels([
        { id: 'a', connectionId: 'c1', connectionName: 'acme-shop', database: 'acme_shop' },
      ]),
    ).toEqual({ a: 'acme-shop · acme_shop' });
  });

  it('numbers repeated bases 2, 3 in list order', () => {
    const labels = queryTabLabels([
      { id: 'a', connectionId: 'c1', connectionName: 'acme-shop', database: 'acme_shop' },
      { id: 'b', connectionId: 'c1', connectionName: 'acme-shop', database: 'acme_shop' },
      { id: 'c', connectionId: 'c1', connectionName: 'acme-shop', database: 'acme_shop' },
    ]);
    expect(labels).toEqual({
      a: 'acme-shop · acme_shop',
      b: 'acme-shop · acme_shop 2',
      c: 'acme-shop · acme_shop 3',
    });
  });

  it('numbers duplicates of an unknown connection the same way', () => {
    const labels = queryTabLabels([
      { id: 'a', connectionId: 'c1', connectionName: null, database: 'shop' },
      { id: 'b', connectionId: 'c1', connectionName: null, database: 'shop' },
      { id: 'c', connectionId: 'c2', connectionName: null, database: null },
      { id: 'd', connectionId: 'c2', connectionName: null, database: null },
    ]);
    expect(labels).toEqual({ a: 'shop', b: 'shop 2', c: 'Query', d: 'Query 2' });
  });

  it('numbers two different bases independently', () => {
    const labels = queryTabLabels([
      { id: 'a', connectionId: null, connectionName: null, database: null },
      { id: 'b', connectionId: null, connectionName: null, database: null },
      { id: 'c', connectionId: 'c1', connectionName: 'acme-shop', database: 'acme_shop' },
      { id: 'd', connectionId: 'c1', connectionName: 'acme-shop', database: 'acme_shop' },
    ]);
    expect(labels).toEqual({
      a: 'New query',
      b: 'New query 2',
      c: 'acme-shop · acme_shop',
      d: 'acme-shop · acme_shop 2',
    });
  });

  it('keeps the input order of the labels', () => {
    const labels = queryTabLabels([
      { id: 'c', connectionId: 'c1', connectionName: 'third', database: null },
      { id: 'a', connectionId: 'c2', connectionName: 'first', database: null },
      { id: 'b', connectionId: 'c3', connectionName: 'second', database: null },
    ]);
    expect(Object.keys(labels)).toEqual(['c', 'a', 'b']);
    expect(labels).toEqual({ c: 'third', a: 'first', b: 'second' });
  });
});

describe('queryTabDot', () => {
  it('is idle by default and with a successful result only', () => {
    expect(queryTabDot(tab())).toBe('idle');
    expect(queryTabDot(tab({ queryResult: queryResult([statement()]) }))).toBe('idle');
  });

  it('is unread when the result arrived while the tab was not viewed', () => {
    expect(queryTabDot(tab({ unread: true, queryResult: queryResult([statement()]) }))).toBe(
      'unread',
    );
  });

  it('is error when any statement of the result failed', () => {
    const result = queryResult([
      statement({ status: 'ok' }),
      statement({ index: 1, status: 'error', rows: null, rowCount: null }),
    ]);
    expect(queryTabDot(tab({ queryResult: result }))).toBe('error');
  });

  it('prefers error over unread', () => {
    const result = queryResult([statement({ status: 'error' })]);
    expect(queryTabDot(tab({ queryResult: result, unread: true }))).toBe('error');
  });

  it('prefers running over everything', () => {
    const result = queryResult([statement({ status: 'error' })]);
    expect(queryTabDot(tab({ queryResult: result, unread: true }))).toBe('error');
    expect(queryTabDot(tab({ running: true, queryResult: result, unread: true }))).toBe('running');
  });
});
