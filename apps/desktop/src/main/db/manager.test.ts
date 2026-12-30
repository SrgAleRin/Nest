import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DatabaseService,
  DbDriverError,
  NestError,
  migrate,
  openDatabase,
  type Db,
  type DbTableDescription as CoreTableDescription,
  type DbTableInfo,
  type SqlAdmin,
  type SqlConnectionConfig,
  type SqlDriver,
  type SqlRunOptions,
  type SqlRunResult,
  type SqlSession,
} from '@nest/core';
import { MetadataCache } from './cache.js';
import { ConnectionManager, type SaveConnectionInput } from './manager.js';
import type { SecretBox } from './secrets.js';

const secretBox: SecretBox = {
  isAvailable: () => true,
  encrypt: (plain) => `enc:${plain}`,
  decrypt: (blob) => {
    if (!blob.startsWith('enc:')) throw new Error('unreadable secret');
    return blob.slice(4);
  },
};

class FakeSession implements SqlSession {
  readonly run = vi.fn(async (_sql: string, _options: SqlRunOptions): Promise<SqlRunResult> => ({
    columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
    rows: [[1]],
    rowCount: 1,
    affectedRows: null,
    truncated: false,
    durationMs: 1,
  }));
  readonly cancel = vi.fn(async (): Promise<void> => undefined);
  readonly close = vi.fn(async (): Promise<void> => undefined);
}

class FakeAdmin implements SqlAdmin {
  readonly listDatabases = vi.fn(
    async (): Promise<{ names: string[]; serverVersion: string | null }> => ({
      names: ['postgres', 'app'],
      serverVersion: 'PostgreSQL 16.2',
    }),
  );
  readonly createDatabase = vi.fn(async (_name: string): Promise<void> => undefined);
  readonly dropDatabase = vi.fn(async (_name: string): Promise<void> => undefined);
  readonly close = vi.fn(async (): Promise<void> => undefined);
}

class FakeDriver implements SqlDriver {
  readonly admin = new FakeAdmin();
  readonly sessions: FakeSession[] = [];
  readonly test = vi.fn(async (): Promise<{ serverVersion: string | null }> => ({
    serverVersion: '16.2',
  }));
  readonly openAdmin = vi.fn(async (): Promise<SqlAdmin> => this.admin);
  readonly listTables = vi.fn(async (_database: string): Promise<DbTableInfo[]> => [
    { schema: 'public', name: 'users', kind: 'table' },
  ]);
  readonly describeTable = vi.fn(
    async (
      _database: string,
      _table: { schema: string | null; name: string },
    ): Promise<CoreTableDescription> => ({
      schema: 'public',
      name: 'users',
      kind: 'table',
      comment: null,
      columns: [
        {
          name: 'id',
          dataType: 'integer',
          nullable: false,
          defaultValue: null,
          primaryKey: true,
          unique: true,
          autoIncrement: true,
          comment: null,
        },
      ],
      indexes: [],
      foreignKeys: [],
    }),
  );
  readonly openSession = vi.fn(async (_database: string): Promise<SqlSession> => {
    const session = new FakeSession();
    this.sessions.push(session);
    return session;
  });
  readonly close = vi.fn(async (): Promise<void> => undefined);

  constructor(readonly config: SqlConnectionConfig) {}
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function baseInput(overrides: Partial<SaveConnectionInput> = {}): SaveConnectionInput {
  return {
    name: 'Local',
    kind: 'postgres',
    host: 'localhost',
    port: 5432,
    username: 'postgres',
    defaultDatabase: 'app',
    ...overrides,
  };
}

describe('ConnectionManager', () => {
  let db: Db;
  let service: DatabaseService;
  let drivers: FakeDriver[];
  let manager: ConnectionManager;

  function createManager(
    overrides: Partial<ConstructorParameters<typeof ConnectionManager>[0]> = {},
  ) {
    return new ConnectionManager({
      databases: service,
      secretBox,
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        drivers.push(driver);
        return driver;
      },
      ...overrides,
    });
  }

  async function saveBasic(overrides: Partial<SaveConnectionInput> = {}) {
    return manager.saveConnection(baseInput(overrides));
  }

  beforeEach(() => {
    db = openDatabase(':memory:');
    migrate(db);
    service = new DatabaseService(db);
    drivers = [];
    manager = createManager();
  });

  afterEach(() => {
    db.close();
  });

  it('encrypts, keeps and clears the password without ever exposing the secret', async () => {
    const saved = await saveBasic({ password: 's3cret' });
    expect(saved.hasSecret).toBe(true);
    expect(service.get(saved.id)?.secret).toBe('enc:s3cret');
    expect(saved).not.toHaveProperty('secret');

    const kept = await saveBasic({ id: saved.id });
    expect(kept.hasSecret).toBe(true);
    expect(service.get(saved.id)?.secret).toBe('enc:s3cret');

    const cleared = await saveBasic({ id: saved.id, password: null });
    expect(cleared.hasSecret).toBe(false);
    expect(service.get(saved.id)?.secret).toBeNull();

    const listed = manager.listConnections();
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty('secret');
    expect(listed[0]?.hasSecret).toBe(false);
  });

  it('refuses to save a password when OS encryption is unavailable', async () => {
    const locked = createManager({
      secretBox: { ...secretBox, isAvailable: () => false },
    });
    await expect(locked.saveConnection(baseInput({ password: 's3cret' }))).rejects.toMatchObject({
      code: 'db_secret_unavailable',
      message:
        'Saving a database password needs OS encryption, which is unavailable on this machine.',
    });
    expect(service.list()).toHaveLength(0);
  });

  it('reports an invalid connection before checking OS encryption', async () => {
    const locked = createManager({
      secretBox: { ...secretBox, isAvailable: () => false },
    });
    await expect(
      locked.saveConnection({ ...baseInput(), name: '   ', password: 'secret' }),
    ).rejects.toMatchObject({ code: 'db_invalid_connection' });
    expect(service.list()).toHaveLength(0);
  });

  it('refuses to save a connection with an unknown caller-chosen id', async () => {
    let thrown: unknown;
    try {
      await manager.saveConnection(baseInput({ id: 'missing' }));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(NestError);
    expect((thrown as NestError).code).toBe('db_connection_not_found');
    expect((thrown as NestError).message).toBe('Unknown database connection: missing');
    expect(manager.listConnections()).toEqual([]);
    expect(service.list()).toEqual([]);
    expect(drivers).toHaveLength(0);
  });

  it('turns a decrypt failure into a connection failure', async () => {
    const saved = await saveBasic({ password: 's3cret' });
    const broken = createManager({
      secretBox: {
        isAvailable: () => true,
        encrypt: (plain) => `enc:${plain}`,
        decrypt: () => {
          throw new Error('keychain locked');
        },
      },
    });
    await expect(broken.databases(saved.id)).rejects.toMatchObject({
      code: 'db_connection_failed',
      message: 'keychain locked',
    });
  });

  it('keeps the secret code when decrypting a stored password fails', async () => {
    const saved = await saveBasic({ password: 's3cret' });
    const broken = createManager({
      secretBox: {
        isAvailable: () => true,
        encrypt: (plain) => `enc:${plain}`,
        decrypt: () => {
          throw new NestError('db_secret_unavailable', 'x');
        },
      },
    });
    await expect(
      broken.testConnection({
        id: saved.id,
        kind: 'postgres',
        host: 'ignored-host',
        port: 5432,
        username: 'postgres',
      }),
    ).rejects.toMatchObject({ code: 'db_secret_unavailable' });
  });

  it('lists databases once and then serves them from cache, persisting the rows', async () => {
    const saved = await saveBasic();
    const first = await manager.databases(saved.id);
    expect(first.fromCache).toBe(false);
    expect(first.refreshing).toBe(false);
    expect(first.error).toBeNull();
    expect(first.serverVersion).toBe('PostgreSQL 16.2');
    expect(first.databases).toEqual([
      { name: 'postgres', isDefault: false },
      { name: 'app', isDefault: true },
    ]);
    expect(drivers).toHaveLength(1);
    const driver = drivers[0]!;
    expect(driver.openAdmin).toHaveBeenCalledTimes(1);
    expect(driver.admin.listDatabases).toHaveBeenCalledTimes(1);
    expect(driver.admin.close).toHaveBeenCalledTimes(1);

    const second = await manager.databases(saved.id);
    expect(second.fromCache).toBe(true);
    expect(second.refreshing).toBe(false);
    expect(second.error).toBeNull();
    expect(second.databases).toEqual(first.databases);
    expect(driver.admin.listDatabases).toHaveBeenCalledTimes(1);

    const cached = service.cachedDatabases(saved.id);
    expect(cached.map((row) => row.name).sort()).toEqual(['app', 'postgres']);
    expect(cached.find((row) => row.name === 'app')?.isDefault).toBe(true);
    expect(cached[0]?.fetchedAt).toBe(first.fetchedAt);
  });

  it('seeds the first paint from the persistent cache when the server is down', async () => {
    const saved = await saveBasic();
    await manager.databases(saved.id);

    const cache = new MetadataCache();
    const offline = createManager({
      cache,
      createDriver: () => {
        const driver = new FakeDriver({} as SqlConnectionConfig);
        driver.openAdmin.mockRejectedValue(new Error('host unreachable'));
        return driver;
      },
    });
    const served = await offline.databases(saved.id);
    expect(served.fromCache).toBe(true);
    expect(served.refreshing).toBe(false);
    expect(served.error).toBeNull();
    expect(served.serverVersion).toBeNull();
    expect(served.databases).toEqual([
      { name: 'app', isDefault: true },
      { name: 'postgres', isDefault: false },
    ]);

    const refreshing = await offline.databases(saved.id, { refresh: true });
    expect(refreshing.fromCache).toBe(true);
    expect(refreshing.refreshing).toBe(true);
    await cache.waitForIdle(`databases:${saved.id}`);

    const failed = await offline.databases(saved.id);
    expect(failed.databases).toEqual(served.databases);
    expect(failed.error).toBe('host unreachable');
  });

  it('creates a database into the cache without relisting and drops it with its sessions', async () => {
    const saved = await saveBasic();
    await manager.databases(saved.id);
    const driver = drivers[0]!;
    driver.admin.listDatabases.mockClear();

    const created = await manager.createDatabase(saved.id, '  analytics ');
    expect(created).toEqual({ name: 'analytics', isDefault: false });
    expect(driver.admin.createDatabase).toHaveBeenCalledWith('analytics');
    expect(driver.admin.listDatabases).not.toHaveBeenCalled();

    const afterCreate = await manager.databases(saved.id);
    expect(afterCreate.fromCache).toBe(true);
    expect(afterCreate.databases.map((row) => row.name)).toContain('analytics');
    expect(service.cachedDatabases(saved.id).some((row) => row.name === 'analytics')).toBe(true);

    await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'analytics',
    });
    const session = driver.sessions[0]!;

    await manager.dropDatabase(saved.id, 'analytics');
    expect(driver.admin.dropDatabase).toHaveBeenCalledWith('analytics');
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(service.cachedDatabases(saved.id).some((row) => row.name === 'analytics')).toBe(false);

    const afterDrop = await manager.databases(saved.id);
    expect(afterDrop.databases.map((row) => row.name)).not.toContain('analytics');
  });

  it('wraps driver failures from createDatabase and dropDatabase into db_query_failed', async () => {
    const saved = await saveBasic();
    await manager.databases(saved.id);
    const driver = drivers[0]!;
    driver.admin.createDatabase.mockRejectedValueOnce(new Error('disk full'));
    driver.admin.dropDatabase.mockRejectedValueOnce(
      new DbDriverError('permission denied', { code: '42501' }),
    );

    await expect(manager.createDatabase(saved.id, 'analytics')).rejects.toMatchObject({
      code: 'db_query_failed',
      message: 'disk full',
    });
    await expect(manager.dropDatabase(saved.id, 'analytics')).rejects.toMatchObject({
      code: 'db_query_failed',
      message: 'permission denied',
    });
  });

  it('wraps an admin timeout of createDatabase and dropDatabase into db_query_failed', async () => {
    const slow = createManager({ metadataTimeoutMs: 50 });
    const saved = await slow.saveConnection(baseInput());
    await slow.databases(saved.id);
    const driver = drivers[0]!;
    driver.admin.createDatabase.mockImplementationOnce(() => new Promise<void>(() => undefined));
    await expect(slow.createDatabase(saved.id, 'analytics')).rejects.toMatchObject({
      code: 'db_query_failed',
    });
    driver.admin.dropDatabase.mockImplementationOnce(() => new Promise<void>(() => undefined));
    await expect(slow.dropDatabase(saved.id, 'app')).rejects.toMatchObject({
      code: 'db_query_failed',
    });
  });

  it('rejects createDatabase and dropDatabase on a read-only connection', async () => {
    const saved = await saveBasic({ readOnly: true });
    await expect(manager.createDatabase(saved.id, 'analytics')).rejects.toMatchObject({
      code: 'db_read_only',
    });
    await expect(manager.dropDatabase(saved.id, 'app')).rejects.toMatchObject({
      code: 'db_read_only',
    });
    expect(drivers).toHaveLength(0);
  });

  it('rejects an invalid database name before contacting the server or closing sessions', async () => {
    const saved = await saveBasic();
    const opened = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const driver = drivers[0]!;

    await expect(manager.createDatabase(saved.id, 'bad\u0001name')).rejects.toMatchObject({
      code: 'db_invalid_identifier',
    });
    expect(driver.admin.createDatabase).not.toHaveBeenCalled();

    await expect(manager.dropDatabase(saved.id, 'bad\u0001name')).rejects.toMatchObject({
      code: 'db_invalid_identifier',
    });
    expect(driver.admin.dropDatabase).not.toHaveBeenCalled();
    expect(driver.sessions[0]!.close).not.toHaveBeenCalled();

    const ran = await manager.query({
      sessionId: opened.sessionId,
      sql: 'select 1',
      queryId: 'q-1',
    });
    expect(ran.results[0]?.status).toBe('ok');
  });

  it('reuses a session for the same tab, connection and database', async () => {
    const saved = await saveBasic();
    const first = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const same = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    expect(same.sessionId).toBe(first.sessionId);
    expect(drivers[0]!.openSession).toHaveBeenCalledTimes(1);

    const otherDatabase = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'postgres',
    });
    expect(otherDatabase.sessionId).not.toBe(first.sessionId);
    expect(drivers[0]!.openSession).toHaveBeenCalledTimes(2);

    const session = drivers[0]!.sessions[0]!;
    await manager.closeSession(first.sessionId);
    expect(session.close).toHaveBeenCalledTimes(1);
    await manager.closeSession('unknown-session');
  });

  it('opens a single driver session when two callers open the same session at once', async () => {
    const gate = deferred<SqlSession>();
    const session = new FakeSession();
    const slow = createManager({
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.openSession.mockImplementationOnce(() => {
          driver.sessions.push(session);
          return gate.promise;
        });
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput());

    const both = Promise.all([
      slow.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' }),
      slow.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' }),
    ]);
    gate.resolve(session);
    const [first, second] = await both;

    expect(first.sessionId).toBe(second.sessionId);
    expect(drivers[0]!.openSession).toHaveBeenCalledTimes(1);
    expect(drivers[0]!.sessions).toHaveLength(1);
  });

  it('keeps two tabs on different databases of one server in separate sessions', async () => {
    const saved = await saveBasic();
    const first = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const second = await manager.openSession({
      tabId: 'tab-2',
      connectionId: saved.id,
      database: 'postgres',
    });

    expect(first.sessionId).not.toBe(second.sessionId);
    expect(drivers).toHaveLength(1);
    expect(drivers[0]!.openSession).toHaveBeenCalledTimes(2);
    const firstSession = drivers[0]!.sessions[0]!;
    const secondSession = drivers[0]!.sessions[1]!;
    expect(firstSession).not.toBe(secondSession);

    await manager.query({ sessionId: first.sessionId, sql: 'SELECT 1', queryId: 'q1' });
    await manager.query({ sessionId: second.sessionId, sql: 'SELECT 2', queryId: 'q2' });
    expect(firstSession.run).toHaveBeenCalledTimes(1);
    expect(firstSession.run.mock.calls[0]?.[0]).toBe('SELECT 1');
    expect(secondSession.run).toHaveBeenCalledTimes(1);
    expect(secondSession.run.mock.calls[0]?.[0]).toBe('SELECT 2');

    await manager.closeSession(first.sessionId);
    expect(firstSession.close).toHaveBeenCalledTimes(1);
    expect(secondSession.close).not.toHaveBeenCalled();

    await expect(
      manager.query({ sessionId: first.sessionId, sql: 'SELECT 3', queryId: 'q3' }),
    ).rejects.toMatchObject({ code: 'db_session_not_found' });

    await manager.query({ sessionId: second.sessionId, sql: 'SELECT 4', queryId: 'q4' });
    expect(secondSession.run).toHaveBeenCalledTimes(2);
    expect(secondSession.run.mock.calls[1]?.[0]).toBe('SELECT 4');
    expect(firstSession.run).toHaveBeenCalledTimes(1);
  });

  it('runs each statement in order and stops at the first error', async () => {
    const saved = await saveBasic();
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;

    const ok = await manager.query({ sessionId, sql: 'select 1; select 2', queryId: 'q-ok' });
    expect(ok.queryId).toBe('q-ok');
    expect(ok.results.map((result) => [result.index, result.status, result.sql])).toEqual([
      [0, 'ok', 'select 1'],
      [1, 'ok', 'select 2'],
    ]);
    expect(ok.results[0]?.rows).toEqual([[1]]);
    expect(ok.results[0]?.columns).toEqual([{ name: 'value', dataType: 'int4', kind: 'number' }]);
    expect(session.run).toHaveBeenCalledTimes(2);
    expect(session.run).toHaveBeenCalledWith('select 1', { maxRows: 500, timeoutMs: 32_000 });

    session.run.mockClear();
    session.run.mockImplementationOnce(async () => {
      throw new DbDriverError('relation "missing" does not exist', { code: '42P01', position: 15 });
    });
    const failed = await manager.query({
      sessionId,
      sql: 'select 1\nfrom missing; select 2',
      queryId: 'q-fail',
    });
    expect(failed.results).toHaveLength(1);
    expect(failed.results[0]).toMatchObject({
      index: 0,
      status: 'error',
      columns: null,
      rows: null,
      rowCount: null,
      affectedRows: null,
    });
    expect(failed.results[0]?.error).toEqual({
      message: 'relation "missing" does not exist',
      code: '42P01',
      position: 15,
      line: 2,
      column: 6,
      detail: null,
      hint: null,
    });
    expect(session.run).toHaveBeenCalledTimes(1);
  });

  it('maps a DbDriverError position to line and column while keeping explicit lines', async () => {
    const saved = await saveBasic();
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;

    session.run.mockImplementationOnce(async () => {
      throw new DbDriverError('bad token', { code: '42601', line: 4, column: 2 });
    });
    const documented = await manager.query({
      sessionId,
      sql: 'select broken',
      queryId: 'q-line',
    });
    expect(documented.results[0]?.error).toMatchObject({ line: 4, column: 2, position: null });

    session.run.mockImplementationOnce(async () => {
      throw new DbDriverError('syntax error', { code: '42601', position: 1 });
    });
    const computed = await manager.query({ sessionId, sql: 'bogus sql', queryId: 'q-pos' });
    expect(computed.results[0]?.error).toMatchObject({ line: 1, column: 1, position: 1 });
  });

  it('rejects mutating statements on a read-only connection before running anything', async () => {
    const saved = await saveBasic({ readOnly: true });
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;
    expect(session.run).toHaveBeenCalledTimes(1);
    session.run.mockClear();

    await expect(
      manager.query({ sessionId, sql: 'DROP TABLE x', queryId: 'q-drop' }),
    ).rejects.toMatchObject({ code: 'db_read_only', message: 'This connection is read-only.' });
    await expect(
      manager.query({
        sessionId,
        sql: '-- note\n/* c */ insert into t values (1)',
        queryId: 'q-ins',
      }),
    ).rejects.toMatchObject({ code: 'db_read_only' });
    expect(session.run).not.toHaveBeenCalled();

    const allowed = await manager.query({ sessionId, sql: 'SELECT 1', queryId: 'q-select' });
    expect(allowed.results[0]?.status).toBe('ok');
    expect(session.run).toHaveBeenCalledTimes(1);
  });

  it('makes a read-only session read-only on the server', async () => {
    const postgres = await saveBasic({ readOnly: true });
    await manager.openSession({
      tabId: 'tab-1',
      connectionId: postgres.id,
      database: 'app',
    });
    expect(drivers[0]!.sessions[0]!.run).toHaveBeenCalledTimes(1);
    expect(drivers[0]!.sessions[0]!.run).toHaveBeenCalledWith(
      'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY',
      { maxRows: 1, timeoutMs: 5000 },
    );

    const mysql = await saveBasic({
      name: 'MySQL',
      kind: 'mysql',
      port: 3306,
      readOnly: true,
    });
    await manager.openSession({ tabId: 'tab-2', connectionId: mysql.id, database: 'app' });
    expect(drivers[1]!.sessions[0]!.run).toHaveBeenCalledTimes(1);
    expect(drivers[1]!.sessions[0]!.run).toHaveBeenCalledWith('SET SESSION TRANSACTION READ ONLY', {
      maxRows: 1,
      timeoutMs: 5000,
    });

    const mssql = await saveBasic({
      name: 'SQL Server',
      kind: 'mssql',
      port: 1433,
      readOnly: true,
    });
    await manager.openSession({ tabId: 'tab-3', connectionId: mssql.id, database: 'app' });
    expect(drivers[2]!.sessions[0]!.run).not.toHaveBeenCalled();
  });

  it('closes the session when the read-only SET statement fails', async () => {
    const failing = createManager({
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.openSession.mockImplementationOnce(async () => {
          const session = new FakeSession();
          session.run.mockRejectedValueOnce(new Error('permission denied'));
          driver.sessions.push(session);
          return session;
        });
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await failing.saveConnection(baseInput({ readOnly: true }));

    await expect(
      failing.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' }),
    ).rejects.toMatchObject({
      code: 'db_read_only',
      message: expect.stringContaining('permission denied'),
    });
    expect(drivers[0]!.sessions[0]!.close).toHaveBeenCalledTimes(1);

    // The failed session was not stored: the same tab opens a fresh one.
    await failing.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' });
    expect(drivers[0]!.openSession).toHaveBeenCalledTimes(2);
  });

  it('bounds the read-only setup and closes a session that never answers', async () => {
    const session = new FakeSession();
    session.run.mockImplementationOnce(() => new Promise<SqlRunResult>(() => undefined));
    const slow = createManager({
      metadataTimeoutMs: 50,
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.openSession.mockImplementationOnce(async () => {
          driver.sessions.push(session);
          return session;
        });
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput({ readOnly: true }));

    await expect(
      slow.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' }),
    ).rejects.toMatchObject({ code: 'db_read_only' });
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(session.run).toHaveBeenCalledWith(
      'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY',
      {
        maxRows: 1,
        timeoutMs: 50,
      },
    );
  });

  it('rejects writes hidden behind WITH, EXPLAIN or ANALYZE on a read-only connection', async () => {
    const saved = await saveBasic({ readOnly: true });
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;
    session.run.mockClear();

    for (const sql of [
      'WITH d AS (DELETE FROM t RETURNING *) SELECT 1',
      'with d as (select 1) update t set x = 1',
      'EXPLAIN ANALYZE insert into t values (1)',
      'ANALYZE (DELETE FROM t)',
      'Explain create table t (id int)',
    ]) {
      await expect(manager.query({ sessionId, sql, queryId: 'q-write' })).rejects.toMatchObject({
        code: 'db_read_only',
      });
    }
    expect(session.run).not.toHaveBeenCalled();

    for (const sql of [
      "WITH x AS (SELECT 'delete from t') SELECT 1",
      "WITH x AS (SELECT 'it''s an update') SELECT 1",
      'EXPLAIN SELECT * FROM t',
      'ANALYZE table t',
      'WITH x AS (SELECT created_at FROM t) SELECT 1',
    ]) {
      const allowed = await manager.query({ sessionId, sql, queryId: 'q-read' });
      expect(allowed.results[0]?.status).toBe('ok');
    }
    expect(session.run).toHaveBeenCalledTimes(5);
  });

  it('rejects an empty editor and an unknown session', async () => {
    const saved = await saveBasic();
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    await expect(
      manager.query({ sessionId, sql: '  \n\t  ', queryId: 'q-empty' }),
    ).rejects.toMatchObject({
      code: 'db_query_failed',
      message: 'The editor has no SQL to run.',
    });
    await expect(
      manager.query({ sessionId: 'missing', sql: 'select 1', queryId: 'q' }),
    ).rejects.toMatchObject({ code: 'db_session_not_found' });
  });

  it('runs two queries on the same session strictly one after another', async () => {
    const saved = await saveBasic();
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;
    const result = (rows: number[][]): SqlRunResult => ({
      columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
      rows,
      rowCount: rows.length,
      affectedRows: null,
      truncated: false,
      durationMs: 1,
    });
    const gates = [deferred<SqlRunResult>(), deferred<SqlRunResult>()];
    const started: string[] = [];
    session.run.mockImplementation((sql: string) => {
      started.push(sql);
      return gates[started.length - 1]!.promise;
    });

    const queryA = manager.query({ sessionId, sql: 'select 1', queryId: 'q-a' });
    const queryB = manager.query({ sessionId, sql: 'select 2', queryId: 'q-b' });

    await vi.waitFor(() => expect(started).toEqual(['select 1']));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual(['select 1']);

    gates[0]!.resolve(result([[1]]));
    await vi.waitFor(() => expect(started).toEqual(['select 1', 'select 2']));
    gates[1]!.resolve(result([[2]]));

    const [a, b] = await Promise.all([queryA, queryB]);
    expect(a.queryId).toBe('q-a');
    expect(a.results[0]?.rows).toEqual([[1]]);
    expect(b.queryId).toBe('q-b');
    expect(b.results[0]?.rows).toEqual([[2]]);
  });

  it('cancels a running query through cancel', async () => {
    const saved = await saveBasic();
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;
    session.run.mockImplementationOnce(() => new Promise<SqlRunResult>(() => undefined));

    const pending = manager.query({
      sessionId,
      sql: 'select pg_sleep(10)',
      queryId: 'q-cancel',
    });
    await manager.cancel('q-cancel');
    const result = await pending;

    expect(session.cancel).toHaveBeenCalledTimes(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      index: 0,
      status: 'error',
      columns: null,
      rows: null,
      error: { code: 'db_query_cancelled', message: 'Query cancelled.' },
    });
    await expect(manager.cancel('unknown-query')).resolves.toBeUndefined();
  });

  it('times out a hanging statement and cancels the session', async () => {
    const saved = await saveBasic();
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;
    session.run.mockImplementationOnce(() => new Promise<SqlRunResult>(() => undefined));

    const result = await manager.query({
      sessionId,
      sql: 'select pg_sleep(10)',
      queryId: 'q-timeout',
      timeoutMs: 100,
    });

    expect(session.cancel).toHaveBeenCalledTimes(1);
    expect(result.results[0]).toMatchObject({
      status: 'error',
      error: { code: 'db_query_timeout', message: 'Query timed out after 100 ms.' },
    });
  });

  it('reports db_query_timeout when the driver error arrives after the manager deadline', async () => {
    const saved = await saveBasic();
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;
    session.run.mockImplementationOnce(
      () =>
        new Promise<SqlRunResult>((_resolve, reject) => {
          setTimeout(() => {
            reject(
              new DbDriverError('canceling statement due to statement timeout', { code: '57014' }),
            );
          }, 300);
        }),
    );

    const result = await manager.query({
      sessionId,
      sql: 'select pg_sleep(10)',
      queryId: 'q-driver-timeout',
      timeoutMs: 100,
    });

    expect(session.run).toHaveBeenCalledWith('select pg_sleep(10)', {
      maxRows: 500,
      timeoutMs: 2100,
    });
    expect(session.cancel).toHaveBeenCalledTimes(1);
    expect(result.results[0]).toMatchObject({
      status: 'error',
      error: { code: 'db_query_timeout', message: 'Query timed out after 100 ms.' },
    });
  });

  it('cancels a queued query while the query ahead of it keeps running', async () => {
    const saved = await saveBasic();
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;
    const result = (rows: number[][]): SqlRunResult => ({
      columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
      rows,
      rowCount: rows.length,
      affectedRows: null,
      truncated: false,
      durationMs: 1,
    });
    const gate = deferred<SqlRunResult>();
    const started: string[] = [];
    session.run.mockImplementation((sql: string) => {
      started.push(sql);
      return gate.promise;
    });

    const first = manager.query({ sessionId, sql: 'select 1', queryId: 'q-first' });
    const second = manager.query({ sessionId, sql: 'select 2', queryId: 'q-second' });
    await vi.waitFor(() => expect(started).toEqual(['select 1']));

    await manager.cancel('q-second');
    gate.resolve(result([[1]]));

    const [a, b] = await Promise.all([first, second]);
    expect(started).toEqual(['select 1']);
    expect(session.cancel).not.toHaveBeenCalled();
    expect(a.results[0]).toMatchObject({ index: 0, status: 'ok', rows: [[1]] });
    expect(b.results).toHaveLength(1);
    expect(b.results[0]).toMatchObject({
      index: 0,
      status: 'error',
      error: { code: 'db_query_cancelled', message: 'Query cancelled.' },
    });
  });

  it('waits for a cancelled statement to unwind before running the next query', async () => {
    const saved = await saveBasic();
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;
    const rowResult = (rows: number[][]): SqlRunResult => ({
      columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
      rows,
      rowCount: rows.length,
      affectedRows: null,
      truncated: false,
      durationMs: 1,
    });
    const gate = deferred<SqlRunResult>();
    const started: string[] = [];
    session.run.mockImplementation((sql: string) => {
      started.push(sql);
      return started.length === 1 ? gate.promise : Promise.resolve(rowResult([[2]]));
    });

    const pending = manager.query({ sessionId, sql: 'select pg_sleep(10)', queryId: 'q-cancel' });
    await vi.waitFor(() => expect(started).toEqual(['select pg_sleep(10)']));
    await manager.cancel('q-cancel');
    const cancelled = await pending;
    expect(cancelled.results[0]?.error?.code).toBe('db_query_cancelled');

    const next = manager.query({ sessionId, sql: 'select 2', queryId: 'q-next' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual(['select pg_sleep(10)']);

    gate.resolve(rowResult([[1]]));
    const after = await next;
    expect(started).toEqual(['select pg_sleep(10)', 'select 2']);
    expect(after.results[0]).toMatchObject({ index: 0, status: 'ok', rows: [[2]] });
    expect(drivers[0]!.sessions).toHaveLength(1);
    expect(session.close).not.toHaveBeenCalled();
  });

  it('closes a session wedged by a cancelled statement and rejects the next query', async () => {
    const slow = createManager({ cancelDrainTimeoutMs: 20 });
    const saved = await slow.saveConnection(baseInput());
    const { sessionId } = await slow.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;
    session.run.mockImplementationOnce(() => new Promise<SqlRunResult>(() => undefined));

    const pending = slow.query({ sessionId, sql: 'select pg_sleep(10)', queryId: 'q-wedged' });
    await slow.cancel('q-wedged');
    const cancelled = await pending;
    expect(cancelled.results[0]?.error?.code).toBe('db_query_cancelled');

    await expect(
      slow.query({ sessionId, sql: 'select 2', queryId: 'q-next' }),
    ).rejects.toMatchObject({
      code: 'db_session_not_found',
      message: 'The previous query is still unwinding; reopening the session.',
    });
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it('clamps maxRows and timeoutMs to their allowed ranges', async () => {
    const saved = await saveBasic();
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;

    await manager.query({
      sessionId,
      sql: 'select 1',
      queryId: 'q-1',
      maxRows: 9999,
      timeoutMs: 1,
    });
    expect(session.run).toHaveBeenCalledWith('select 1', { maxRows: 2000, timeoutMs: 2100 });
    await manager.query({
      sessionId,
      sql: 'select 1',
      queryId: 'q-2',
      maxRows: 0,
      timeoutMs: 9_999_999,
    });
    expect(session.run).toHaveBeenLastCalledWith('select 1', { maxRows: 1, timeoutMs: 602_000 });
  });

  it('closes the driver and sessions when the connection config changes', async () => {
    const saved = await saveBasic();
    await manager.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' });
    await manager.databases(saved.id);
    const driver = drivers[0]!;

    const renamed = await saveBasic({ id: saved.id, name: 'Renamed' });
    expect(renamed.name).toBe('Renamed');
    expect(driver.close).not.toHaveBeenCalled();
    expect(driver.sessions[0]!.close).not.toHaveBeenCalled();

    await saveBasic({ id: saved.id, host: 'other-host' });
    expect(driver.sessions[0]!.close).toHaveBeenCalledTimes(1);
    expect(driver.close).toHaveBeenCalledTimes(1);

    await manager.databases(saved.id, { refresh: true });
    expect(drivers).toHaveLength(2);
    expect(drivers[1]!.config.host).toBe('other-host');
  });

  it('clears the stored database cache when the endpoint changes', async () => {
    const saved = await saveBasic();
    await manager.databases(saved.id);
    expect(service.cachedDatabases(saved.id)).toHaveLength(2);

    await saveBasic({ id: saved.id, host: 'other-host' });
    expect(service.cachedDatabases(saved.id)).toEqual([]);

    const after = await manager.databases(saved.id);
    expect(after.fromCache).toBe(false);
    expect(after.databases.map((row) => row.name)).toEqual(['postgres', 'app']);
  });

  it('keeps the cached databases and moves the default flag when the default database changes', async () => {
    const saved = await saveBasic();
    await manager.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' });
    await manager.databases(saved.id);
    const driver = drivers[0]!;
    expect(service.cachedDatabases(saved.id)).toHaveLength(2);
    expect(driver.admin.listDatabases).toHaveBeenCalledTimes(1);

    const changed = await saveBasic({ id: saved.id, defaultDatabase: 'postgres' });
    expect(changed.defaultDatabase).toBe('postgres');
    expect(service.cachedDatabases(saved.id)).toHaveLength(2);
    expect(driver.close).not.toHaveBeenCalled();
    expect(driver.sessions[0]!.close).not.toHaveBeenCalled();

    const after = await manager.databases(saved.id);
    expect(after.fromCache).toBe(true);
    expect(after.refreshing).toBe(false);
    expect(after.error).toBeNull();
    expect(driver.admin.listDatabases).toHaveBeenCalledTimes(1);
    expect(after.databases).toEqual([
      { name: 'postgres', isDefault: true },
      { name: 'app', isDefault: false },
    ]);
    expect(drivers).toHaveLength(1);

    const stored = (
      db
        .prepare('SELECT name FROM db_databases WHERE connection_id = ? AND is_default = 1')
        .all(saved.id) as unknown as Array<{ name: string }>
    ).map((row) => row.name);
    expect(stored).toEqual(['postgres']);
  });

  it('closes the sessions of a connection when the readOnly flag flips', async () => {
    const saved = await saveBasic();
    const opened = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    await manager.databases(saved.id);
    const driver = drivers[0]!;
    const session = driver.sessions[0]!;

    await saveBasic({ id: saved.id, readOnly: true });

    expect(session.close).toHaveBeenCalledTimes(1);
    expect(driver.close).not.toHaveBeenCalled();
    await expect(
      manager.query({ sessionId: opened.sessionId, sql: 'select 1', queryId: 'q-1' }),
    ).rejects.toMatchObject({ code: 'db_session_not_found' });

    const after = await manager.databases(saved.id);
    expect(after.fromCache).toBe(true);
    expect(after.databases).toHaveLength(2);
    expect(driver.admin.listDatabases).toHaveBeenCalledTimes(1);
  });

  it('removes a connection with its sessions, driver and rows', async () => {
    const saved = await saveBasic();
    await manager.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' });
    await manager.databases(saved.id);
    const driver = drivers[0]!;

    await manager.removeConnection(saved.id);

    expect(driver.sessions[0]!.close).toHaveBeenCalledTimes(1);
    expect(driver.close).toHaveBeenCalledTimes(1);
    expect(service.get(saved.id)).toBeNull();
    expect(service.cachedDatabases(saved.id)).toHaveLength(0);
    expect(manager.listConnections()).toEqual([]);
    await expect(manager.databases(saved.id)).rejects.toMatchObject({
      code: 'db_connection_not_found',
    });
  });

  it('tests a connection and closes its driver even when the test fails', async () => {
    const ok = await manager.testConnection({
      kind: 'mysql',
      host: 'db.local',
      port: 3306,
      username: 'root',
      password: 'pw',
    });
    expect(ok).toEqual({ serverVersion: '16.2' });
    expect(drivers[0]!.config).toMatchObject({
      kind: 'mysql',
      host: 'db.local',
      port: 3306,
      username: 'root',
      password: 'pw',
      database: null,
      ssl: false,
      allowSelfSigned: false,
    });
    expect(drivers[0]!.close).toHaveBeenCalledTimes(1);

    const failing = createManager({
      createDriver: () => {
        const driver = new FakeDriver({} as SqlConnectionConfig);
        driver.test.mockRejectedValueOnce(new Error('connection refused'));
        drivers.push(driver);
        return driver;
      },
    });
    await expect(
      failing.testConnection({ kind: 'postgres', host: 'db.local', port: 5432, username: 'u' }),
    ).rejects.toMatchObject({ code: 'db_connection_failed', message: 'connection refused' });
    expect(drivers[1]!.close).toHaveBeenCalledTimes(1);
  });

  it('fails testConnection when the driver never answers', async () => {
    const slow = createManager({
      connectTimeoutMs: 50,
      createDriver: () => {
        const driver = new FakeDriver({} as SqlConnectionConfig);
        driver.test.mockImplementationOnce(
          () => new Promise<{ serverVersion: string | null }>(() => undefined),
        );
        drivers.push(driver);
        return driver;
      },
    });

    await expect(
      slow.testConnection({ kind: 'postgres', host: 'db.local', port: 5432, username: 'u' }),
    ).rejects.toMatchObject({
      code: 'db_connection_failed',
      message: 'The database server did not answer in time.',
    });
    expect(drivers[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('fails openSession when the driver never answers', async () => {
    const slow = createManager({
      connectTimeoutMs: 50,
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.openSession.mockImplementationOnce(() => new Promise<SqlSession>(() => undefined));
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput());

    await expect(
      slow.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' }),
    ).rejects.toMatchObject({
      code: 'db_connection_failed',
      message: 'The database server did not answer in time.',
    });
    expect(drivers[0]!.sessions).toHaveLength(0);
  });

  it('closes a session that opens after the connect timeout', async () => {
    const session = new FakeSession();
    const late = deferred<SqlSession>();
    const slow = createManager({
      connectTimeoutMs: 50,
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.openSession.mockImplementationOnce(() => late.promise);
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput());

    await expect(
      slow.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' }),
    ).rejects.toMatchObject({ code: 'db_connection_failed' });
    expect(session.close).not.toHaveBeenCalled();

    late.resolve(session);
    await vi.waitFor(() => expect(session.close).toHaveBeenCalledTimes(1));
  });

  it('closes a session that opens after its connection was removed', async () => {
    const gate = deferred<SqlSession>();
    const session = new FakeSession();
    const slow = createManager({
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.openSession.mockImplementationOnce(() => {
          driver.sessions.push(session);
          return gate.promise;
        });
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput());

    const pending = slow.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    await slow.removeConnection(saved.id);
    gate.resolve(session);

    await expect(pending).rejects.toMatchObject({ code: 'db_connection_not_found' });
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it('closes a session that opens after the connection settings changed', async () => {
    const gate = deferred<SqlSession>();
    const session = new FakeSession();
    const slow = createManager({
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.openSession.mockImplementationOnce(() => {
          driver.sessions.push(session);
          return gate.promise;
        });
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput());

    const pending = slow.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    await slow.saveConnection({ ...baseInput(), id: saved.id, host: 'other-host' });
    gate.resolve(session);

    await expect(pending).rejects.toMatchObject({ code: 'db_connection_failed' });
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it('closes a session that opens after closeAll', async () => {
    const gate = deferred<SqlSession>();
    const session = new FakeSession();
    const slow = createManager({
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.openSession.mockImplementationOnce(() => {
          driver.sessions.push(session);
          return gate.promise;
        });
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput());

    const pending = slow.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    await slow.closeAll();
    gate.resolve(session);

    await expect(pending).rejects.toMatchObject({ code: 'db_connection_failed' });
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it('tests a saved connection with its stored password', async () => {
    const saved = await saveBasic({ password: 's3cret' });

    const ok = await manager.testConnection({
      id: saved.id,
      kind: 'postgres',
      host: 'localhost',
      port: 5432,
      username: 'postgres',
      database: 'app',
    });
    expect(ok).toEqual({ serverVersion: '16.2' });
    expect(JSON.stringify(ok)).not.toContain('s3cret');
    expect(drivers[0]!.config.password).toBe('s3cret');
    expect(drivers[0]!.close).toHaveBeenCalledTimes(1);

    await manager.testConnection({
      id: saved.id,
      kind: 'postgres',
      host: 'localhost',
      port: 5432,
      username: 'postgres',
      password: 'typed',
    });
    expect(drivers[1]!.config.password).toBe('typed');

    await expect(
      manager.testConnection({
        id: 'missing',
        kind: 'postgres',
        host: 'localhost',
        port: 5432,
        username: 'postgres',
      }),
    ).rejects.toMatchObject({ code: 'db_connection_not_found' });
    expect(drivers).toHaveLength(2);
  });

  it('uses the requested database when testing a saved connection with its stored password', async () => {
    const saved = await saveBasic({ password: 's3cret' });

    await manager.testConnection({
      id: saved.id,
      kind: 'postgres',
      host: 'localhost',
      port: 5432,
      username: 'postgres',
      database: 'other',
    });
    expect(drivers[0]!.config.database).toBe('other');

    await manager.testConnection({
      id: saved.id,
      kind: 'postgres',
      host: 'localhost',
      port: 5432,
      username: 'postgres',
    });
    expect(drivers[1]!.config.database).toBe('app');
  });

  it('pins a stored-password test to the saved endpoint', async () => {
    const saved = await saveBasic({ password: 's3cret' });

    await manager.testConnection({
      id: saved.id,
      kind: 'mysql',
      host: 'other-host',
      port: 1,
      username: 'other',
    });
    expect(drivers[0]!.config).toEqual({
      kind: 'postgres',
      host: 'localhost',
      port: 5432,
      username: 'postgres',
      password: 's3cret',
      database: 'app',
      ssl: false,
      allowSelfSigned: false,
    });
  });

  it('uses the request endpoint when testConnection carries a typed password', async () => {
    const saved = await saveBasic({ password: 's3cret' });

    await manager.testConnection({
      id: saved.id,
      kind: 'postgres',
      host: 'other-host',
      port: 6543,
      username: 'other',
      password: 'typed',
    });
    expect(drivers[0]!.config).toMatchObject({
      kind: 'postgres',
      host: 'other-host',
      port: 6543,
      username: 'other',
      password: 'typed',
    });
  });

  it('rejects a stored-password test for an unknown connection id', async () => {
    await expect(
      manager.testConnection({
        id: 'missing',
        kind: 'postgres',
        host: 'h',
        port: 5432,
        username: 'u',
      }),
    ).rejects.toMatchObject({ code: 'db_connection_not_found' });
    expect(drivers).toHaveLength(0);
  });

  it('closes every session and driver on closeAll', async () => {
    const saved = await saveBasic();
    await manager.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' });
    await manager.openSession({ tabId: 'tab-2', connectionId: saved.id, database: 'postgres' });
    await manager.databases(saved.id);
    const driver = drivers[0]!;
    expect(driver.sessions).toHaveLength(2);

    await manager.closeAll();

    for (const session of driver.sessions) {
      expect(session.close).toHaveBeenCalledTimes(1);
    }
    expect(driver.close).toHaveBeenCalledTimes(1);
  });

  it('closeAll resolves even when a session close never settles', async () => {
    const stuck = createManager({
      closeTimeoutMs: 20,
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.openSession.mockImplementationOnce(async () => {
          const session = new FakeSession();
          session.close.mockImplementationOnce(() => new Promise<void>(() => undefined));
          driver.sessions.push(session);
          return session;
        });
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await stuck.saveConnection(baseInput());
    await stuck.openSession({ tabId: 'tab-1', connectionId: saved.id, database: 'app' });

    await expect(stuck.closeAll()).resolves.toBeUndefined();
    expect(drivers[0]!.sessions[0]!.close).toHaveBeenCalledTimes(1);
    expect(drivers[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('closes the admin and times out when metadata hangs', async () => {
    const slow = createManager({
      metadataTimeoutMs: 20,
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.admin.listDatabases.mockImplementationOnce(
          () => new Promise<{ names: string[]; serverVersion: string | null }>(() => undefined),
        );
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput());

    await expect(slow.databases(saved.id)).rejects.toMatchObject({
      code: 'db_query_timeout',
      message: 'The database did not answer in time.',
    });
    expect(drivers[0]!.admin.close).toHaveBeenCalledTimes(1);
  });

  it('closes an admin that opens after the metadata timeout', async () => {
    const admin = new FakeAdmin();
    const late = deferred<SqlAdmin>();
    const slow = createManager({
      metadataTimeoutMs: 20,
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.openAdmin.mockImplementationOnce(() => late.promise);
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput());

    await expect(slow.databases(saved.id)).rejects.toMatchObject({ code: 'db_query_timeout' });
    expect(admin.close).not.toHaveBeenCalled();

    late.resolve(admin);
    await vi.waitFor(() => expect(admin.close).toHaveBeenCalledTimes(1));
  });

  it('bounds the whole admin operation by one metadata timeout', async () => {
    const slow = createManager({
      metadataTimeoutMs: 80,
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.admin.listDatabases.mockImplementationOnce(
          () => new Promise<{ names: string[]; serverVersion: string | null }>(() => undefined),
        );
        driver.openAdmin.mockImplementationOnce(
          () => new Promise<SqlAdmin>((resolve) => setTimeout(() => resolve(driver.admin), 70)),
        );
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput());

    const startedAt = Date.now();
    await expect(slow.databases(saved.id)).rejects.toMatchObject({ code: 'db_query_timeout' });
    expect(Date.now() - startedAt).toBeLessThan(130);
  });

  it('caches table metadata and describes tables through the cache', async () => {
    const saved = await saveBasic();
    const first = await manager.tables(saved.id, 'app');
    expect(first.fromCache).toBe(false);
    expect(first.tables).toEqual([{ schema: 'public', name: 'users', kind: 'table' }]);
    const driver = drivers[0]!;
    expect(driver.listTables).toHaveBeenCalledTimes(1);

    const second = await manager.tables(saved.id, 'app');
    expect(second.fromCache).toBe(true);
    expect(driver.listTables).toHaveBeenCalledTimes(1);

    const described = await manager.describeTable(saved.id, 'app', {
      schema: 'public',
      table: 'users',
    });
    expect(described.name).toBe('users');
    expect(described.columns[0]?.name).toBe('id');
    const again = await manager.describeTable(saved.id, 'app', {
      schema: 'public',
      table: 'users',
    });
    expect(again.name).toBe('users');
    expect(driver.describeTable).toHaveBeenCalledTimes(1);
  });

  it('marks the default database saved while the list was loading', async () => {
    const list = deferred<{ names: string[]; serverVersion: string | null }>();
    const slow = createManager({
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.admin.listDatabases.mockImplementationOnce(() => list.promise);
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput());

    const pending = slow.databases(saved.id);
    await vi.waitFor(() => expect(drivers[0]!.admin.listDatabases).toHaveBeenCalledTimes(1));
    await slow.saveConnection({ ...baseInput(), id: saved.id, defaultDatabase: 'other' });
    list.resolve({ names: ['app', 'other'], serverVersion: '16' });

    const result = await pending;
    expect(result.databases).toContainEqual({ name: 'other', isDefault: true });
    expect(result.databases).toContainEqual({ name: 'app', isDefault: false });
  });

  it('does not store databases from a list that finished after the host changed', async () => {
    const list = deferred<{ names: string[]; serverVersion: string | null }>();
    const slow = createManager({
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.admin.listDatabases.mockImplementationOnce(() => list.promise);
        drivers.push(driver);
        return driver;
      },
    });
    const saved = await slow.saveConnection(baseInput());

    const pending = slow.databases(saved.id);
    await vi.waitFor(() => expect(drivers[0]!.admin.listDatabases).toHaveBeenCalledTimes(1));
    await slow.saveConnection({ ...baseInput(), id: saved.id, host: 'other-host' });
    list.resolve({ names: ['postgres', 'app', 'ghost'], serverVersion: '16' });

    const result = await pending;
    expect(service.cachedDatabases(saved.id)).toEqual([]);
    expect(result.databases.map((row) => row.name)).toEqual(['postgres', 'app', 'ghost']);
  });

  it('awaits a fresh description when the cached describeTable entry is stale', async () => {
    let now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    const withCache = createManager({ cache });
    const saved = await withCache.saveConnection(baseInput());
    const first = await withCache.describeTable(saved.id, 'app', {
      schema: 'public',
      table: 'users',
    });
    expect(first.columns).toHaveLength(1);
    const driver = drivers[0]!;
    expect(driver.describeTable).toHaveBeenCalledTimes(1);
    now += 5_000;

    driver.describeTable.mockImplementationOnce(async () => ({
      schema: 'public',
      name: 'users',
      kind: 'table',
      comment: null,
      columns: [
        {
          name: 'id',
          dataType: 'integer',
          nullable: false,
          defaultValue: null,
          primaryKey: true,
          unique: true,
          autoIncrement: true,
          comment: null,
        },
        {
          name: 'email',
          dataType: 'text',
          nullable: true,
          defaultValue: null,
          primaryKey: false,
          unique: false,
          autoIncrement: false,
          comment: null,
        },
      ],
      indexes: [],
      foreignKeys: [],
    }));
    const fresh = await withCache.describeTable(saved.id, 'app', {
      schema: 'public',
      table: 'users',
    });
    expect(fresh.columns.map((column) => column.name)).toEqual(['id', 'email']);
    expect(driver.describeTable).toHaveBeenCalledTimes(2);

    now += 5_000;
    driver.describeTable.mockRejectedValueOnce(new Error('catalog unavailable'));
    await expect(
      withCache.describeTable(saved.id, 'app', { schema: 'public', table: 'users' }),
    ).rejects.toMatchObject({ code: 'db_connection_failed', message: 'catalog unavailable' });
  });

  it('keeps describeTable cache entries apart for a dotted table name', async () => {
    const saved = await saveBasic();
    await manager.describeTable(saved.id, 'app', { schema: null, table: 'a.b' });
    await manager.describeTable(saved.id, 'app', { schema: 'a', table: 'b' });
    expect(drivers[0]!.describeTable).toHaveBeenCalledTimes(2);
  });

  it('dropping one database keeps the cached tables of a longer sibling name', async () => {
    const cache = new MetadataCache();
    const withCache = createManager({ cache });
    const saved = await withCache.saveConnection(baseInput());
    const tables = [{ schema: 'public', name: 'users', kind: 'table' }];
    cache.set(`tables:${saved.id}:app`, tables);
    cache.set(`tables:${saved.id}:app_staging`, tables);

    await withCache.dropDatabase(saved.id, 'app');

    expect(cache.peek(`tables:${saved.id}:app`)).toBeNull();
    expect(cache.peek(`tables:${saved.id}:app_staging`)).not.toBeNull();
  });
});
