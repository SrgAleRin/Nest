import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbConnection, DbDatabasesResult, NestClient } from '@nest/shared';
import { dbMetaCache } from '../../state/dbMetaCache';
import { dbTabs, type DbTabState } from '../../state/dbTabsStore';
import { connectionSavedEverywhere, removeConnectionEverywhere } from './connectionAdmin';
import { CONNECTIONS_CHANGED_EVENT } from './connectionStorage';
import { databasesCacheKey, tablesCacheKey } from './SchemaSidebar';
import { tableDescriptionCacheKey } from './schemaNamespace';

function connection(overrides: Partial<DbConnection> = {}): DbConnection {
  return {
    id: 'c1',
    name: 'acme-shop',
    kind: 'postgres',
    host: 'localhost',
    port: 5432,
    username: 'postgres',
    defaultDatabase: 'shop',
    ssl: false,
    allowSelfSigned: false,
    readOnly: false,
    hasSecret: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function databasesResult(overrides: Partial<DbDatabasesResult> = {}): DbDatabasesResult {
  return {
    databases: [
      { name: 'shop', isDefault: true },
      { name: 'analytics', isDefault: false },
    ],
    serverVersion: '16.2',
    fetchedAt: '2026-01-01T00:00:00.000Z',
    fromCache: false,
    refreshing: false,
    error: null,
    ...overrides,
  };
}

function seedCaches(connectionId: string): void {
  dbMetaCache.set(databasesCacheKey(connectionId), databasesResult());
  dbMetaCache.set(tablesCacheKey(connectionId, 'shop'), { tables: [] });
  dbMetaCache.set(tablesCacheKey(connectionId, 'analytics'), { tables: [] });
  dbMetaCache.set(tableDescriptionCacheKey(connectionId, 'shop', 'public', 'orders'), {
    name: 'orders',
  });
}

function expectCachesDropped(connectionId: string): void {
  expect(dbMetaCache.peek(databasesCacheKey(connectionId))).toBeNull();
  expect(dbMetaCache.peek(tablesCacheKey(connectionId, 'shop'))).toBeNull();
  expect(dbMetaCache.peek(tablesCacheKey(connectionId, 'analytics'))).toBeNull();
  expect(
    dbMetaCache.peek(tableDescriptionCacheKey(connectionId, 'shop', 'public', 'orders')),
  ).toBeNull();
}

const seededTabs: string[] = [];

function seedTab(tabId: string, patch: Partial<DbTabState>): void {
  seededTabs.push(tabId);
  dbTabs.patch(tabId, patch);
}

let dispatchEvent: ReturnType<typeof vi.fn>;

beforeEach(() => {
  dbMetaCache.deletePrefix('');
  dispatchEvent = vi.fn();
  vi.stubGlobal('window', { dispatchEvent });
});

afterEach(() => {
  for (const tabId of seededTabs.splice(0)) dbTabs.closeTab(tabId);
  dbMetaCache.deletePrefix('');
  vi.unstubAllGlobals();
});

describe('connectionSavedEverywhere', () => {
  it('only dispatches the changed event when the connection is brand new', () => {
    seedCaches('c1');

    connectionSavedEverywhere(null, connection(), false);

    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    const event = dispatchEvent.mock.calls[0]?.[0] as Event;
    expect(event).toBeInstanceOf(Event);
    expect(event.type).toBe(CONNECTIONS_CHANGED_EVENT);
    expect(dbMetaCache.peek(databasesCacheKey('c1'))).not.toBeNull();
    expect(dbMetaCache.peek(tablesCacheKey('c1', 'shop'))).not.toBeNull();
  });

  it('drops the caches and disconnects the tabs when the endpoint changed', () => {
    seedCaches('c1');
    seedCaches('c2');
    seedTab('tab-c1', {
      connectionId: 'c1',
      database: 'shop',
      sessionId: 's1',
      sessionKey: 'c1|shop',
    });
    seedTab('tab-c2', {
      connectionId: 'c2',
      database: 'shop',
      sessionId: 's2',
      sessionKey: 'c2|shop',
    });

    connectionSavedEverywhere(connection(), connection({ port: 5433 }), false);

    expectCachesDropped('c1');
    expect(dbMetaCache.peek(databasesCacheKey('c2'))).not.toBeNull();
    expect(dbTabs.getTab('tab-c1').sessionId).toBeNull();
    expect(dbTabs.getTab('tab-c1').sessionKey).toBeNull();
    expect(dbTabs.getTab('tab-c2').sessionId).toBe('s2');
    expect(dbTabs.getTab('tab-c2').sessionKey).toBe('c2|shop');
    expect(dispatchEvent.mock.calls.map((call) => (call[0] as Event).type)).toEqual([
      CONNECTIONS_CHANGED_EVENT,
    ]);
  });

  it('drops the caches and disconnects the tabs when the secret changed', () => {
    seedCaches('c1');
    seedTab('tab-c1', {
      connectionId: 'c1',
      database: 'shop',
      sessionId: 's1',
      sessionKey: 'c1|shop',
    });

    connectionSavedEverywhere(connection(), connection(), true);

    expectCachesDropped('c1');
    expect(dbTabs.getTab('tab-c1').sessionId).toBeNull();
    expect(dbTabs.getTab('tab-c1').sessionKey).toBeNull();
  });

  it('drops the caches and disconnects the tabs when hasSecret changed', () => {
    seedCaches('c1');
    seedTab('tab-c1', {
      connectionId: 'c1',
      database: 'shop',
      sessionId: 's1',
      sessionKey: 'c1|shop',
    });

    connectionSavedEverywhere(connection(), connection({ hasSecret: true }), false);

    expectCachesDropped('c1');
    expect(dbTabs.getTab('tab-c1').sessionId).toBeNull();
    expect(dbTabs.getTab('tab-c1').sessionKey).toBeNull();
  });

  it('keeps the caches and the session on a rename, re-marking the default database', () => {
    seedCaches('c1');
    seedTab('tab-c1', {
      connectionId: 'c1',
      database: 'shop',
      sessionId: 's1',
      sessionKey: 'c1|shop',
    });

    connectionSavedEverywhere(
      connection(),
      connection({ name: 'acme-prod', defaultDatabase: 'analytics' }),
      false,
    );

    const cached = dbMetaCache.peek<DbDatabasesResult>(databasesCacheKey('c1'));
    expect(cached?.value.databases).toEqual([
      { name: 'shop', isDefault: false },
      { name: 'analytics', isDefault: true },
    ]);
    expect(dbMetaCache.peek(tablesCacheKey('c1', 'shop'))).not.toBeNull();
    expect(
      dbMetaCache.peek(tableDescriptionCacheKey('c1', 'shop', 'public', 'orders')),
    ).not.toBeNull();
    expect(dbTabs.getTab('tab-c1').sessionId).toBe('s1');
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
  });
});

describe('removeConnectionEverywhere', () => {
  it('removes the connection, clears its caches and unpairs its query tabs', async () => {
    seedCaches('c1');
    seedTab('tab-c1', {
      connectionId: 'c1',
      database: 'shop',
      sessionId: 's1',
      sessionKey: 'c1|shop',
    });
    seedTab('tab-c2', {
      connectionId: 'c2',
      database: 'shop',
      sessionId: 's2',
      sessionKey: 'c2|shop',
    });
    const invoke = vi.fn().mockResolvedValue(undefined);
    const client = { invoke } as unknown as NestClient;

    await removeConnectionEverywhere(client, connection());

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('db.connections.remove', { id: 'c1' });
    expectCachesDropped('c1');
    expect(dbTabs.getTab('tab-c1').connectionId).toBeNull();
    expect(dbTabs.getTab('tab-c1').database).toBeNull();
    expect(dbTabs.getTab('tab-c1').sessionId).toBeNull();
    expect(dbTabs.getTab('tab-c2').connectionId).toBe('c2');
    expect(dbTabs.getTab('tab-c2').database).toBe('shop');
    expect(dispatchEvent.mock.calls.map((call) => (call[0] as Event).type)).toEqual([
      CONNECTIONS_CHANGED_EVENT,
    ]);
  });

  it('propagates a rejected remove and touches nothing', async () => {
    seedCaches('c1');
    seedTab('tab-c1', {
      connectionId: 'c1',
      database: 'shop',
      sessionId: 's1',
      sessionKey: 'c1|shop',
    });
    const client = {
      invoke: vi.fn().mockRejectedValue(new Error('remove failed')),
    } as unknown as NestClient;

    await expect(removeConnectionEverywhere(client, connection())).rejects.toThrow('remove failed');

    expect(dbMetaCache.peek(databasesCacheKey('c1'))).not.toBeNull();
    expect(dbMetaCache.peek(tablesCacheKey('c1', 'shop'))).not.toBeNull();
    expect(dbTabs.getTab('tab-c1').connectionId).toBe('c1');
    expect(dbTabs.getTab('tab-c1').database).toBe('shop');
    expect(dbTabs.getTab('tab-c1').sessionId).toBe('s1');
    expect(dispatchEvent).not.toHaveBeenCalled();
  });
});
