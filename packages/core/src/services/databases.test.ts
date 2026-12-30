import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate, openDatabase, type Db } from '../db/database.js';
import { NestError } from '../errors.js';
import { DatabaseService, type DbConnectionInput } from './databases.js';

let db: Db;
let service: DatabaseService;

beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
  service = new DatabaseService(db);
});

afterEach(() => {
  vi.useRealTimers();
  try {
    db.close();
  } catch {
    // Already closed by the test.
  }
});

function connectionInput(overrides: Partial<DbConnectionInput> = {}): DbConnectionInput {
  return {
    name: 'Local Postgres',
    kind: 'postgres',
    host: 'localhost',
    port: 5432,
    username: 'postgres',
    ...overrides,
  };
}

function countRows(table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number | bigint };
  return Number(row.n);
}

/** Freezes only `Date` so timestamps are distinct without faking timers. */
function freezeAt(iso: string): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

describe('DatabaseService', () => {
  it('creates the connection and cache tables in migration 29', () => {
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    expect(tables).toEqual(expect.arrayContaining(['db_connections', 'db_databases', 'db_drafts']));

    const applied = db.prepare('SELECT name FROM schema_migrations WHERE id = 29').get() as
      { name: string } | undefined;
    expect(applied?.name).toBe('db_connections');

    const saved = service.save(connectionInput());
    expect(service.get(saved.id)?.name).toBe('Local Postgres');
    expect(countRows('db_connections')).toBe(1);
  });

  it('creates a connection with a generated id and round-trips its fields', () => {
    const saved = service.save(
      connectionInput({
        kind: 'mysql',
        host: 'db.internal',
        port: 3307,
        username: 'reader',
        ssl: true,
        allowSelfSigned: true,
        readOnly: true,
        defaultDatabase: null,
      }),
    );

    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(saved.defaultDatabase).toBeNull();
    expect(saved.secret).toBeNull();
    expect(saved.createdAt).toBe(saved.updatedAt);

    const listed = service.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual(saved);

    const loaded = service.get(saved.id);
    expect(loaded).toEqual(saved);
    expect(loaded?.ssl).toBe(true);
    expect(loaded?.allowSelfSigned).toBe(true);
    expect(loaded?.readOnly).toBe(true);
    expect(loaded?.port).toBe(3307);

    const defaults = service.save(connectionInput({ name: 'Fresh' }));
    const loadedDefaults = service.get(defaults.id);
    expect(loadedDefaults?.ssl).toBe(false);
    expect(loadedDefaults?.allowSelfSigned).toBe(false);
    expect(loadedDefaults?.readOnly).toBe(false);
    expect(loadedDefaults?.defaultDatabase).toBeNull();
  });

  it('orders the list by name, case-insensitively, then creation time', () => {
    freezeAt('2026-01-01T10:00:00.000Z');
    service.save(connectionInput({ name: 'beta' }));
    freezeAt('2026-01-01T10:00:01.000Z');
    service.save(connectionInput({ name: 'Alpha' }));
    freezeAt('2026-01-01T10:00:02.000Z');
    service.save(connectionInput({ name: 'alpha' }));

    expect(service.list().map((row) => row.name)).toEqual(['Alpha', 'alpha', 'beta']);
  });

  it('returns null for an unknown id and ignores removals of missing rows', () => {
    expect(service.get('missing')).toBeNull();
    expect(() => service.remove('missing')).not.toThrow();
    expect(() => service.removeCachedDatabase('missing', 'app')).not.toThrow();
    expect(service.cachedDatabases('missing')).toEqual([]);
    expect(() =>
      service.replaceDatabases('missing', ['app'], '2026-01-01T00:00:00.000Z'),
    ).not.toThrow();
  });

  it('stores an opaque secret verbatim', () => {
    const saved = service.save(connectionInput({ password: 'cipher' }));
    const loaded = service.get(saved.id);
    expect(loaded?.secret).toBe('cipher');
  });

  it('stores a stored secret longer than the plaintext limit', () => {
    const long = 'x'.repeat(1500);
    const saved = service.save(connectionInput({ password: long }));
    expect(service.get(saved.id)?.secret).toBe(long);
  });

  it('rejects a stored secret beyond the ciphertext limit', () => {
    let thrown: unknown;
    try {
      service.save(connectionInput({ password: 'x'.repeat(9000) }));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(NestError);
    expect((thrown as NestError).code).toBe('db_invalid_connection');
    expect(service.list()).toEqual([]);
  });

  it('rejects an invalid connection payload with db_invalid_connection and writes nothing', () => {
    const invalid: Array<Partial<DbConnectionInput>> = [
      { port: 0 },
      { host: '   ' },
      { name: '' },
      { username: '   ' },
      { kind: 'oracle' as DbConnectionInput['kind'] },
    ];
    for (const overrides of invalid) {
      let thrown: unknown;
      try {
        service.save(connectionInput(overrides));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(NestError);
      expect((thrown as NestError).code).toBe('db_invalid_connection');
      expect((thrown as NestError).message.length).toBeGreaterThan(0);
    }
    expect(service.list()).toEqual([]);
    expect(countRows('db_connections')).toBe(0);
  });

  it('validates connection fields without storing anything', () => {
    let thrown: unknown;
    try {
      service.validate({
        name: '  ',
        kind: 'postgres',
        host: 'localhost',
        port: 5432,
        username: 'postgres',
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(NestError);
    expect((thrown as NestError).code).toBe('db_invalid_connection');

    expect(
      service.validate({
        name: 'Local',
        kind: 'postgres',
        host: 'localhost',
        port: 5432,
        username: 'postgres',
        defaultDatabase: '  app  ',
      }).defaultDatabase,
    ).toBe('app');
    expect(
      service.validate({
        name: 'Local',
        kind: 'postgres',
        host: 'localhost',
        port: 5432,
        username: 'postgres',
        defaultDatabase: '',
      }).defaultDatabase,
    ).toBeNull();
  });

  it('stores trimmed name, host and username', () => {
    const saved = service.save(
      connectionInput({
        name: '  Local Postgres  ',
        host: '  db.internal\t',
        username: ' postgres ',
      }),
    );
    expect(saved.name).toBe('Local Postgres');
    expect(saved.host).toBe('db.internal');
    expect(saved.username).toBe('postgres');

    const loaded = service.get(saved.id);
    expect(loaded?.name).toBe('Local Postgres');
    expect(loaded?.host).toBe('db.internal');
    expect(loaded?.username).toBe('postgres');
  });

  it('keeps the stored secret and flags when an update omits every optional field', () => {
    freezeAt('2026-01-01T10:00:00.000Z');
    const created = service.save(
      connectionInput({
        password: 'cipher',
        defaultDatabase: 'analytics',
        ssl: true,
        allowSelfSigned: true,
        readOnly: true,
      }),
    );

    freezeAt('2026-01-01T10:05:00.000Z');
    const updated = service.save({
      id: created.id,
      name: 'Renamed',
      kind: 'postgres',
      host: 'localhost',
      port: 5432,
      username: 'postgres',
    });

    expect(updated.id).toBe(created.id);
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.updatedAt).toBe('2026-01-01T10:05:00.000Z');
    expect(updated.name).toBe('Renamed');
    expect(updated.secret).toBe('cipher');
    expect(updated.defaultDatabase).toBe('analytics');
    expect(updated.ssl).toBe(true);
    expect(updated.allowSelfSigned).toBe(true);
    expect(updated.readOnly).toBe(true);
    expect(countRows('db_connections')).toBe(1);
  });

  it('updates an existing row, keeping created_at and the secret when password is undefined', () => {
    freezeAt('2026-01-01T10:00:00.000Z');
    const created = service.save(
      connectionInput({ password: 'cipher', defaultDatabase: 'analytics' }),
    );
    expect(created.secret).toBe('cipher');
    expect(created.defaultDatabase).toBe('analytics');

    freezeAt('2026-01-01T10:05:00.000Z');
    const kept = service.save({
      id: created.id,
      name: 'Renamed',
      kind: 'postgres',
      host: '10.0.0.5',
      port: 6432,
      username: 'app',
      ssl: true,
      readOnly: true,
    });

    expect(kept.createdAt).toBe(created.createdAt);
    expect(kept.updatedAt).toBe('2026-01-01T10:05:00.000Z');
    expect(kept.updatedAt).not.toBe(created.updatedAt);
    expect(kept.name).toBe('Renamed');
    expect(kept.host).toBe('10.0.0.5');
    expect(kept.port).toBe(6432);
    expect(kept.username).toBe('app');
    expect(kept.ssl).toBe(true);
    expect(kept.allowSelfSigned).toBe(false);
    expect(kept.readOnly).toBe(true);
    expect(kept.secret).toBe('cipher');
    expect(kept.defaultDatabase).toBe('analytics');
    expect(countRows('db_connections')).toBe(1);

    freezeAt('2026-01-01T10:10:00.000Z');
    const cleared = service.save({
      ...connectionInput({ id: created.id }),
      password: null,
      defaultDatabase: null,
    });
    expect(cleared.createdAt).toBe(created.createdAt);
    expect(cleared.updatedAt).toBe('2026-01-01T10:10:00.000Z');
    expect(cleared.secret).toBeNull();
    expect(cleared.defaultDatabase).toBeNull();
    expect(service.get(created.id)?.secret).toBeNull();
    expect(service.get(created.id)?.defaultDatabase).toBeNull();
  });

  it('inserts a caller-supplied id that is not stored yet', () => {
    const saved = service.save(connectionInput({ id: 'fixed-id', password: 'cipher' }));
    expect(saved.id).toBe('fixed-id');
    expect(service.get('fixed-id')?.secret).toBe('cipher');
  });

  it('removes a connection and cascades its cached rows', () => {
    const first = service.save(connectionInput({ name: 'first' }));
    const second = service.save(connectionInput({ name: 'second' }));
    service.replaceDatabases(first.id, ['app', 'analytics'], '2026-01-01T10:00:00.000Z');
    service.replaceDatabases(second.id, ['other'], '2026-01-01T10:00:00.000Z');

    service.remove(first.id);

    expect(service.get(first.id)).toBeNull();
    expect(service.list().map((row) => row.id)).toEqual([second.id]);
    expect(service.cachedDatabases(first.id)).toEqual([]);
    expect(countRows('db_databases')).toBe(1);
  });

  it('round-trips a draft ciphertext and replaces it on upsert', () => {
    freezeAt('2026-01-01T10:00:00.000Z');
    const saved = service.save(connectionInput());
    expect(service.getDraft(saved.id, 'app')).toBeNull();

    service.saveDraft(saved.id, 'app', 'cipher-1');
    expect(service.getDraft(saved.id, 'app')).toBe('cipher-1');
    expect(service.getDraft(saved.id, 'other')).toBeNull();
    expect(service.getDraft('missing', 'app')).toBeNull();
    expect(countRows('db_drafts')).toBe(1);

    freezeAt('2026-01-01T10:05:00.000Z');
    service.saveDraft(saved.id, 'app', 'cipher-2');
    expect(service.getDraft(saved.id, 'app')).toBe('cipher-2');
    expect(countRows('db_drafts')).toBe(1);
    const row = db
      .prepare('SELECT updated_at FROM db_drafts WHERE connection_id = ? AND database = ?')
      .get(saved.id, 'app') as { updated_at: string };
    expect(row.updated_at).toBe('2026-01-01T10:05:00.000Z');
  });

  it('rejects a draft for an unknown connection through the foreign key', () => {
    expect(() => service.saveDraft('missing', 'app', 'cipher')).toThrow();
    expect(countRows('db_drafts')).toBe(0);
  });

  it('removes a connection and cascades its drafts', () => {
    const first = service.save(connectionInput({ name: 'first' }));
    const second = service.save(connectionInput({ name: 'second' }));
    service.saveDraft(first.id, 'app', 'cipher-a');
    service.saveDraft(first.id, 'analytics', 'cipher-b');
    service.saveDraft(second.id, 'app', 'cipher-c');
    expect(countRows('db_drafts')).toBe(3);

    service.remove(first.id);

    expect(service.getDraft(first.id, 'app')).toBeNull();
    expect(service.getDraft(first.id, 'analytics')).toBeNull();
    expect(service.getDraft(second.id, 'app')).toBe('cipher-c');
    expect(countRows('db_drafts')).toBe(1);
  });

  it('replaces the cached list inside one transaction', () => {
    const saved = service.save(connectionInput());
    const other = service.save(connectionInput({ name: 'other' }));
    const at = '2026-01-01T10:00:00.000Z';

    service.replaceDatabases(saved.id, ['app', 'analytics', 'app'], at);
    expect(service.cachedDatabases(saved.id)).toEqual([
      { name: 'analytics', isDefault: false, fetchedAt: at },
      { name: 'app', isDefault: false, fetchedAt: at },
    ]);

    service.replaceDatabases(other.id, ['staging'], at);
    service.replaceDatabases(saved.id, ['reporting'], '2026-01-01T11:00:00.000Z');
    expect(service.cachedDatabases(saved.id)).toEqual([
      { name: 'reporting', isDefault: false, fetchedAt: '2026-01-01T11:00:00.000Z' },
    ]);
    expect(service.cachedDatabases(other.id)).toEqual([
      { name: 'staging', isDefault: false, fetchedAt: at },
    ]);
  });

  it('adds and drops single cached databases without disturbing the others', () => {
    const saved = service.save(connectionInput());
    const at = '2026-01-01T10:00:00.000Z';

    service.replaceDatabases(saved.id, ['app', 'analytics'], at);
    service.addCachedDatabase(saved.id, 'reporting', true, '2026-01-01T10:01:00.000Z');
    expect(service.cachedDatabases(saved.id)).toEqual([
      { name: 'reporting', isDefault: true, fetchedAt: '2026-01-01T10:01:00.000Z' },
      { name: 'analytics', isDefault: false, fetchedAt: at },
      { name: 'app', isDefault: false, fetchedAt: at },
    ]);

    service.addCachedDatabase(saved.id, 'analytics', true, '2026-01-01T10:02:00.000Z');
    expect(service.cachedDatabases(saved.id).find((row) => row.name === 'analytics')).toEqual({
      name: 'analytics',
      isDefault: true,
      fetchedAt: '2026-01-01T10:02:00.000Z',
    });
    expect(countRows('db_databases')).toBe(3);

    service.removeCachedDatabase(saved.id, 'app');
    expect(service.cachedDatabases(saved.id).map((row) => row.name)).toEqual([
      'analytics',
      'reporting',
    ]);
  });

  it('moves the stored default flag without touching fetched_at', () => {
    const saved = service.save(connectionInput());
    const other = service.save(connectionInput({ name: 'other' }));
    const at = '2026-01-01T10:00:00.000Z';
    service.replaceDatabases(saved.id, ['app', 'analytics'], at);
    service.replaceDatabases(other.id, ['staging'], at);
    service.addCachedDatabase(saved.id, 'app', true, at);

    service.setCachedDefaultDatabase(saved.id, 'analytics');
    expect(service.cachedDatabases(saved.id)).toEqual([
      { name: 'analytics', isDefault: true, fetchedAt: at },
      { name: 'app', isDefault: false, fetchedAt: at },
    ]);

    service.setCachedDefaultDatabase(saved.id, null);
    expect(service.cachedDatabases(saved.id)).toEqual([
      { name: 'analytics', isDefault: false, fetchedAt: at },
      { name: 'app', isDefault: false, fetchedAt: at },
    ]);
    expect(service.cachedDatabases(other.id)).toEqual([
      { name: 'staging', isDefault: false, fetchedAt: at },
    ]);
  });
});
