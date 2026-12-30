import { describe, expect, it } from 'vitest';
import type { DbDatabase, DbDatabasesResult } from '@nest/shared';
import { connectionStatus, otherServerDatabases } from './SchemaSidebar';

function databasesResult(overrides: Partial<DbDatabasesResult> = {}): DbDatabasesResult {
  return {
    databases: [],
    serverVersion: null,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    fromCache: false,
    refreshing: false,
    error: null,
    ...overrides,
  };
}

describe('connectionStatus', () => {
  it('is idle when the server has no databases result yet', () => {
    expect(connectionStatus(undefined)).toBe('idle');
  });

  it('is connected when the last fetch succeeded', () => {
    expect(connectionStatus(databasesResult())).toBe('connected');
    expect(
      connectionStatus(databasesResult({ databases: [{ name: 'shop', isDefault: true }] })),
    ).toBe('connected');
  });

  it('is error when the last fetch failed, even with cached databases', () => {
    expect(connectionStatus(databasesResult({ error: 'connection refused' }))).toBe('error');
    expect(
      connectionStatus(
        databasesResult({
          databases: [{ name: 'shop', isDefault: false }],
          error: 'timeout',
        }),
      ),
    ).toBe('error');
  });
});

describe('otherServerDatabases', () => {
  const databases: DbDatabase[] = [
    { name: 'shop', isDefault: true },
    { name: 'shop_archive', isDefault: false },
    { name: 'warehouse', isDefault: false },
  ];
  const names = (list: DbDatabase[]): string[] => list.map((database) => database.name);

  it('keeps only the active database for an empty query', () => {
    expect(names(otherServerDatabases('shop', '', databases))).toEqual(['shop']);
    expect(names(otherServerDatabases('shop', '   ', databases))).toEqual(['shop']);
  });

  it('returns nothing for an empty query without an active database', () => {
    expect(otherServerDatabases(null, '', databases)).toEqual([]);
  });

  it('returns every matching name for a query', () => {
    expect(names(otherServerDatabases('shop', 'sh', databases))).toEqual(['shop', 'shop_archive']);
    expect(names(otherServerDatabases('shop', 'ware', databases))).toEqual(['warehouse']);
  });

  it('matches the query case-insensitively', () => {
    expect(names(otherServerDatabases('shop', 'SHOP', databases))).toEqual([
      'shop',
      'shop_archive',
    ]);
    expect(names(otherServerDatabases(null, 'Ware', databases))).toEqual(['warehouse']);
  });
});
