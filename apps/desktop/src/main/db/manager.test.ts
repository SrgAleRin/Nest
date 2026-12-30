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
  type SqlColumnMeta,
  type SqlConnectionConfig,
  type SqlCursor,
  type SqlCursorPage,
  type SqlDriver,
  type SqlRunOptions,
  type SqlSession,
  type SqlStatementHandle,
} from '@nest/core';
import type { DbCell, NestEvent } from '@nest/shared';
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

/** Shape the pre-cursor `SqlRunResult` had, still handy for plain statement fixtures. */
interface LegacyResult {
  columns: SqlColumnMeta[] | null;
  rows: DbCell[][] | null;
  rowCount: number | null;
  affectedRows: number | null;
  truncated: boolean;
  durationMs: number;
}

function handleOf(result: LegacyResult): SqlStatementHandle {
  return {
    columns: result.columns,
    firstPage:
      result.rows === null
        ? null
        : {
            rows: result.rows,
            hasMore: result.truncated,
            rowCount: result.rowCount,
            durationMs: result.durationMs,
          },
    affectedRows: result.affectedRows,
    durationMs: result.durationMs,
    cursor: null,
  };
}

/** A cursor whose pages come from a list, recording how often it was closed. */
function fakeCursor(pages: SqlCursorPage[]): SqlCursor & { close: ReturnType<typeof vi.fn> } {
  const queue = [...pages];
  return {
    fetch: vi.fn(async (): Promise<SqlCursorPage> => {
      const next = queue.shift();
      if (next === undefined) throw new Error('cursor exhausted');
      return next;
    }),
    close: vi.fn(async (): Promise<void> => undefined),
  };
}

function page(rows: DbCell[][], hasMore: boolean, rowCount: number | null = null): SqlCursorPage {
  return { rows, hasMore, rowCount, durationMs: 1 };
}

class FakeSession implements SqlSession {
  readonly runStatement = vi.fn(
    async (_sql: string, _options: SqlRunOptions): Promise<SqlStatementHandle> =>
      handleOf({
        columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
        rows: [[1]],
        rowCount: 1,
        affectedRows: null,
        truncated: false,
        durationMs: 1,
      }),
  );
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

function closedEvents(list: NestEvent[]): Array<{ sessionId: string; reason: string | undefined }> {
  return list.flatMap((event) =>
    event.type === 'db:session' && event.state === 'closed'
      ? [{ sessionId: event.sessionId, reason: event.reason }]
      : [],
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('ConnectionManager', () => {
  let db: Db;
  let service: DatabaseService;
  let drivers: FakeDriver[];
  let manager: ConnectionManager;
  let events: NestEvent[];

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
      onEvent: (event) => events.push(event),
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
    events = [];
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
    expect(firstSession.runStatement).toHaveBeenCalledTimes(1);
    expect(firstSession.runStatement.mock.calls[0]?.[0]).toBe('SELECT 1');
    expect(secondSession.runStatement).toHaveBeenCalledTimes(1);
    expect(secondSession.runStatement.mock.calls[0]?.[0]).toBe('SELECT 2');

    await manager.closeSession(first.sessionId);
    expect(firstSession.close).toHaveBeenCalledTimes(1);
    expect(secondSession.close).not.toHaveBeenCalled();

    await expect(
      manager.query({ sessionId: first.sessionId, sql: 'SELECT 3', queryId: 'q3' }),
    ).rejects.toMatchObject({ code: 'db_session_not_found' });

    await manager.query({ sessionId: second.sessionId, sql: 'SELECT 4', queryId: 'q4' });
    expect(secondSession.runStatement).toHaveBeenCalledTimes(2);
    expect(secondSession.runStatement.mock.calls[1]?.[0]).toBe('SELECT 4');
    expect(firstSession.runStatement).toHaveBeenCalledTimes(1);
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
    expect(session.runStatement).toHaveBeenCalledTimes(2);
    expect(session.runStatement).toHaveBeenCalledWith('select 1', {
      maxRows: 500,
      timeoutMs: 32_000,
    });

    session.runStatement.mockClear();
    session.runStatement.mockImplementationOnce(async () => {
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
    expect(session.runStatement).toHaveBeenCalledTimes(1);
  });

  it('maps a DbDriverError position to line and column while keeping explicit lines', async () => {
    const saved = await saveBasic();
    const { sessionId } = await manager.openSession({
      tabId: 'tab-1',
      connectionId: saved.id,
      database: 'app',
    });
    const session = drivers[0]!.sessions[0]!;

    session.runStatement.mockImplementationOnce(async () => {
      throw new DbDriverError('bad token', { code: '42601', line: 4, column: 2 });
    });
    const documented = await manager.query({
      sessionId,
      sql: 'select broken',
      queryId: 'q-line',
    });
    expect(documented.results[0]?.error).toMatchObject({ line: 4, column: 2, position: null });

    session.runStatement.mockImplementationOnce(async () => {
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
    expect(session.runStatement).toHaveBeenCalledTimes(1);
    session.runStatement.mockClear();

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
    expect(session.runStatement).not.toHaveBeenCalled();

    const allowed = await manager.query({ sessionId, sql: 'SELECT 1', queryId: 'q-select' });
    expect(allowed.results[0]?.status).toBe('ok');
    expect(session.runStatement).toHaveBeenCalledTimes(1);
  });

  it('makes a read-only session read-only on the server', async () => {
    const postgres = await saveBasic({ readOnly: true });
    await manager.openSession({
      tabId: 'tab-1',
      connectionId: postgres.id,
      database: 'app',
    });
    expect(drivers[0]!.sessions[0]!.runStatement).toHaveBeenCalledTimes(1);
    expect(drivers[0]!.sessions[0]!.runStatement).toHaveBeenCalledWith(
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
    expect(drivers[1]!.sessions[0]!.runStatement).toHaveBeenCalledTimes(1);
    expect(drivers[1]!.sessions[0]!.runStatement).toHaveBeenCalledWith(
      'SET SESSION TRANSACTION READ ONLY',
      {
        maxRows: 1,
        timeoutMs: 5000,
      },
    );

    const mssql = await saveBasic({
      name: 'SQL Server',
      kind: 'mssql',
      port: 1433,
      readOnly: true,
    });
    await manager.openSession({ tabId: 'tab-3', connectionId: mssql.id, database: 'app' });
    expect(drivers[2]!.sessions[0]!.runStatement).not.toHaveBeenCalled();
  });

  it('closes the session when the read-only SET statement fails', async () => {
    const failing = createManager({
      createDriver: (config) => {
        const driver = new FakeDriver(config);
        driver.openSession.mockImplementationOnce(async () => {
          const session = new FakeSession();
          session.runStatement.mockRejectedValueOnce(new Error('permission denied'));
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
    session.runStatement.mockImplementationOnce(
      () => new Promise<SqlStatementHandle>(() => undefined),
    );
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
    expect(session.runStatement).toHaveBeenCalledWith(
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
    session.runStatement.mockClear();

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
    expect(session.runStatement).not.toHaveBeenCalled();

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
    expect(session.runStatement).toHaveBeenCalledTimes(5);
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
    const result = (rows: number[][]): SqlStatementHandle =>
      handleOf({
        columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
        rows,
        rowCount: rows.length,
        affectedRows: null,
        truncated: false,
        durationMs: 1,
      });
    const gates = [deferred<SqlStatementHandle>(), deferred<SqlStatementHandle>()];
    const started: string[] = [];
    session.runStatement.mockImplementation((sql: string) => {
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
    session.runStatement.mockImplementationOnce(
      () => new Promise<SqlStatementHandle>(() => undefined),
    );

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
    session.runStatement.mockImplementationOnce(
      () => new Promise<SqlStatementHandle>(() => undefined),
    );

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
    session.runStatement.mockImplementationOnce(
      () =>
        new Promise<SqlStatementHandle>((_resolve, reject) => {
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

    expect(session.runStatement).toHaveBeenCalledWith('select pg_sleep(10)', {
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
    const result = (rows: number[][]): SqlStatementHandle =>
      handleOf({
        columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
        rows,
        rowCount: rows.length,
        affectedRows: null,
        truncated: false,
        durationMs: 1,
      });
    const gate = deferred<SqlStatementHandle>();
    const started: string[] = [];
    session.runStatement.mockImplementation((sql: string) => {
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
    const rowResult = (rows: number[][]): SqlStatementHandle =>
      handleOf({
        columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
        rows,
        rowCount: rows.length,
        affectedRows: null,
        truncated: false,
        durationMs: 1,
      });
    const gate = deferred<SqlStatementHandle>();
    const started: string[] = [];
    session.runStatement.mockImplementation((sql: string) => {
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
    session.runStatement.mockImplementationOnce(
      () => new Promise<SqlStatementHandle>(() => undefined),
    );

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
    expect(session.runStatement).toHaveBeenCalledWith('select 1', {
      maxRows: 2000,
      timeoutMs: 2100,
    });
    await manager.query({
      sessionId,
      sql: 'select 1',
      queryId: 'q-2',
      maxRows: 0,
      timeoutMs: 9_999_999,
    });
    expect(session.runStatement).toHaveBeenLastCalledWith('select 1', {
      maxRows: 1,
      timeoutMs: 602_000,
    });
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

  describe('result cursors', () => {
    function cursorHandle(firstPage: SqlCursorPage, cursor: SqlCursor): SqlStatementHandle {
      return {
        columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
        firstPage,
        affectedRows: null,
        durationMs: 1,
        cursor,
      };
    }

    async function openSession(mgr: ConnectionManager) {
      const saved = await mgr.saveConnection(baseInput());
      const opened = await mgr.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });
      return { saved, sessionId: opened.sessionId, session: drivers.at(-1)!.sessions[0]! };
    }

    it('streams a large SELECT through db.cursor.fetch and drops the cursor at EOF', async () => {
      const { sessionId, session } = await openSession(manager);
      const cursor = fakeCursor([page([[3], [4]], true), page([[5]], false, 5)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1], [2]], true), cursor),
      );

      const result = await manager.query({
        sessionId,
        sql: 'select * from big',
        queryId: 'q-big',
        maxRows: 2,
      });
      const first = result.results[0]!;
      expect(first.rows).toEqual([[1], [2]]);
      expect(first.hasMore).toBe(true);
      expect(first.truncated).toBe(true);
      expect(first.rowCount).toBeNull();
      expect(first.cursorId).not.toBeNull();
      const cursorId = first.cursorId!;

      const second = await manager.fetchCursor({ cursorId, maxRows: 2 });
      expect(second.cursorId).toBe(cursorId);
      expect(second.rows).toEqual([[3], [4]]);
      expect(second.hasMore).toBe(true);
      expect(second.totalLoaded).toBe(4);
      expect(cursor.close).not.toHaveBeenCalled();
      expect(cursor.fetch).toHaveBeenCalledWith(2, 30_000 + 2000);

      const third = await manager.fetchCursor({ cursorId, maxRows: 2 });
      expect(third.rows).toEqual([[5]]);
      expect(third.hasMore).toBe(false);
      expect(third.totalLoaded).toBe(5);
      expect(cursor.close).toHaveBeenCalledTimes(1);

      await expect(manager.fetchCursor({ cursorId })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
        message: 'The result cursor is no longer open.',
      });
    });

    it('reports rowCount and hasMore false for a result set that fit in one page', async () => {
      const { sessionId, session } = await openSession(manager);
      session.runStatement.mockImplementationOnce(async () => ({
        columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
        firstPage: page([[1], [2]], false, 2),
        affectedRows: null,
        durationMs: 1,
        cursor: null,
      }));

      const result = await manager.query({ sessionId, sql: 'select 1', queryId: 'q-small' });
      expect(result.results[0]).toMatchObject({
        rows: [[1], [2]],
        rowCount: 2,
        hasMore: false,
        truncated: false,
        cursorId: null,
      });
    });

    it('closes the cursor of an earlier statement in a batch and keeps the last one', async () => {
      const { sessionId, session } = await openSession(manager);
      const firstCursor = fakeCursor([page([[9]], true)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1], [2]], true), firstCursor),
      );
      // The second statement has no cursor at all.
      session.runStatement.mockImplementationOnce(async () => ({
        columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
        firstPage: page([[7]], false, 1),
        affectedRows: null,
        durationMs: 1,
        cursor: null,
      }));
      session.runStatement.mockClear();

      const result = await manager.query({
        sessionId,
        sql: 'SELECT big; SELECT small',
        queryId: 'q-batch',
        maxRows: 2,
      });
      expect(result.results).toHaveLength(2);
      expect(result.results[0]).toMatchObject({
        index: 0,
        status: 'ok',
        rows: [[1], [2]],
        hasMore: true,
        truncated: true,
        cursorId: null,
        rowCount: null,
      });
      expect(firstCursor.close).toHaveBeenCalledTimes(1);
      expect(result.results[1]).toMatchObject({
        index: 1,
        status: 'ok',
        rows: [[7]],
        hasMore: false,
        cursorId: null,
      });
      expect(session.runStatement).toHaveBeenCalledTimes(2);
    });

    it('closes the previous cursor when a new query starts on the same session', async () => {
      const { sessionId, session } = await openSession(manager);
      const cursor = fakeCursor([page([[3]], false, 3)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1], [2]], true), cursor),
      );

      const result = await manager.query({ sessionId, sql: 'select big', queryId: 'q-1' });
      const cursorId = result.results[0]!.cursorId!;
      expect(cursor.close).not.toHaveBeenCalled();

      await manager.query({ sessionId, sql: 'select 1', queryId: 'q-2' });
      expect(cursor.close).toHaveBeenCalledTimes(1);
      await expect(manager.fetchCursor({ cursorId })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
      });
    });

    it('closes an open cursor when the session is closed', async () => {
      const { sessionId, session } = await openSession(manager);
      const cursor = fakeCursor([page([[3]], true)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), cursor),
      );
      const result = await manager.query({ sessionId, sql: 'select big', queryId: 'q-1' });

      await manager.closeSession(sessionId);

      expect(cursor.close).toHaveBeenCalledTimes(1);
      await expect(
        manager.fetchCursor({ cursorId: result.results[0]!.cursorId! }),
      ).rejects.toMatchObject({ code: 'db_cursor_not_found' });
    });

    it('closes an open cursor when the connection is removed', async () => {
      const { saved, sessionId, session } = await openSession(manager);
      const cursor = fakeCursor([page([[3]], true)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), cursor),
      );
      await manager.query({ sessionId, sql: 'select big', queryId: 'q-1' });

      await manager.removeConnection(saved.id);

      expect(cursor.close).toHaveBeenCalledTimes(1);
    });

    it('closes an open cursor on closeAll', async () => {
      const { sessionId, session } = await openSession(manager);
      const cursor = fakeCursor([page([[3]], true)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), cursor),
      );
      await manager.query({ sessionId, sql: 'select big', queryId: 'q-1' });

      await manager.closeAll();

      expect(cursor.close).toHaveBeenCalledTimes(1);
      expect(session.close).toHaveBeenCalledTimes(1);
    });

    it('times out a hanging cursor fetch, cancels the session and drops the cursor', async () => {
      const { sessionId, session } = await openSession(manager);
      const cursor: SqlCursor = {
        fetch: vi.fn(() => new Promise<SqlCursorPage>(() => undefined)),
        close: vi.fn(async (): Promise<void> => undefined),
      };
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), cursor),
      );
      const result = await manager.query({ sessionId, sql: 'select big', queryId: 'q-1' });
      const cursorId = result.results[0]!.cursorId!;

      await expect(manager.fetchCursor({ cursorId, timeoutMs: 100 })).rejects.toMatchObject({
        code: 'db_query_timeout',
        message: 'Query timed out after 100 ms.',
      });

      expect(session.cancel).toHaveBeenCalledTimes(1);
      expect(cursor.close).toHaveBeenCalledTimes(1);
      await expect(manager.fetchCursor({ cursorId })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
      });
    });

    it('cancels an in-flight cursor fetch and drops the cursor', async () => {
      const { sessionId, session } = await openSession(manager);
      const gate = deferred<SqlCursorPage>();
      const started = vi.fn();
      const cursor: SqlCursor = {
        fetch: vi.fn(() => {
          started();
          return gate.promise;
        }),
        close: vi.fn(async (): Promise<void> => undefined),
      };
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), cursor),
      );
      const result = await manager.query({ sessionId, sql: 'select big', queryId: 'q-1' });
      const cursorId = result.results[0]!.cursorId!;

      const pending = manager.fetchCursor({ cursorId, queryId: 'q-fetch' });
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
      await manager.cancel('q-fetch');

      await expect(pending).rejects.toMatchObject({
        code: 'db_query_cancelled',
        message: 'Query cancelled.',
      });
      expect(session.cancel).toHaveBeenCalledTimes(1);
      expect(cursor.close).toHaveBeenCalledTimes(1);
      await expect(manager.fetchCursor({ cursorId })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
      });
    });

    it('closes an idle cursor automatically and keeps it alive while it is fetched', async () => {
      const idle = createManager({ cursorIdleTimeoutMs: 20 });
      const { sessionId, session } = await openSession(idle);
      const cursor = fakeCursor([page([[3]], true)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), cursor),
      );
      const result = await idle.query({ sessionId, sql: 'select big', queryId: 'q-1' });
      const cursorId = result.results[0]!.cursorId!;

      await vi.waitFor(() => expect(cursor.close).toHaveBeenCalledTimes(1), { timeout: 500 });
      await expect(idle.fetchCursor({ cursorId })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
      });

      const patient = createManager({ cursorIdleTimeoutMs: 80 });
      const second = await openSession(patient);
      const pages = [page([[2]], true), page([[3]], true), page([[4]], true), page([[5]], true)];
      const alive = fakeCursor(pages);
      second.session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), alive),
      );
      const opened = await patient.query({
        sessionId: second.sessionId,
        sql: 'select big',
        queryId: 'q-2',
      });
      const aliveId = opened.results[0]!.cursorId!;
      for (let i = 0; i < 4; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        const fetched = await patient.fetchCursor({ cursorId: aliveId });
        expect(fetched.hasMore).toBe(true);
      }
      expect(alive.close).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(alive.close).toHaveBeenCalledTimes(1), { timeout: 500 });
      await expect(patient.fetchCursor({ cursorId: aliveId })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
      });
    });

    it('closes an idle cursor through the session queue and clears hasOpenCursor', async () => {
      const idle = createManager({ cursorIdleTimeoutMs: 20 });
      const { sessionId, session } = await openSession(idle);
      const cursor = fakeCursor([page([[3]], true)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), cursor),
      );
      const result = await idle.query({ sessionId, sql: 'select big', queryId: 'q-1' });
      expect(result.results[0]!.cursorId).not.toBeNull();
      expect(idle.listSessions({ tabId: 'tab-1' })[0]?.hasOpenCursor).toBe(true);

      await vi.waitFor(() => expect(cursor.close).toHaveBeenCalledTimes(1), { timeout: 500 });
      expect(idle.listSessions({ tabId: 'tab-1' })[0]?.hasOpenCursor).toBe(false);
      expect(cursor.close).toHaveBeenCalledTimes(1);
    });

    it('does not close the driver cursor while a fetch is in flight at idle timeout', async () => {
      const idle = createManager({ cursorIdleTimeoutMs: 20 });
      const { sessionId, session } = await openSession(idle);
      const gate = deferred<SqlCursorPage>();
      const cursor = fakeCursor([]);
      cursor.fetch = vi.fn(() => gate.promise);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), cursor),
      );
      const opened = await idle.query({ sessionId, sql: 'select big', queryId: 'q-1' });
      const cursorId = opened.results[0]!.cursorId!;

      const fetching = idle.fetchCursor({ cursorId });
      // Let the idle timer fire while the driver fetch is still pending.
      await sleep(80);
      expect(cursor.close).not.toHaveBeenCalled();

      gate.resolve(page([[2]], false, 2));
      const fetched = await fetching;
      expect(fetched.rows).toEqual([[2]]);
      expect(fetched.hasMore).toBe(false);
      expect(cursor.close).toHaveBeenCalledTimes(1);
      await expect(idle.fetchCursor({ cursorId })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
      });
    });

    it('rejects a fetch of a cursor whose session is gone', async () => {
      const { sessionId, session } = await openSession(manager);
      const cursor = fakeCursor([page([[3]], true)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), cursor),
      );
      const result = await manager.query({ sessionId, sql: 'select big', queryId: 'q-1' });
      const cursorId = result.results[0]!.cursorId!;
      // Closing the session closes its cursor, and the session itself is gone.
      await manager.closeSession(sessionId);

      await expect(manager.fetchCursor({ cursorId })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
      });
    });

    it('closes a cursor once even when closeCursor is called twice', async () => {
      const { sessionId, session } = await openSession(manager);
      const cursor = fakeCursor([page([[3]], true)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), cursor),
      );
      const result = await manager.query({ sessionId, sql: 'select big', queryId: 'q-1' });
      const cursorId = result.results[0]!.cursorId!;

      await Promise.all([manager.closeCursor(cursorId), manager.closeCursor(cursorId)]);
      await manager.closeCursor(cursorId);

      expect(cursor.close).toHaveBeenCalledTimes(1);
      await expect(manager.fetchCursor({ cursorId })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
      });
      await expect(manager.closeCursor('unknown-cursor')).resolves.toBeUndefined();
    });

    it('maps a failing cursor fetch to db_query_failed and drops the cursor', async () => {
      const { sessionId, session } = await openSession(manager);
      const cursor: SqlCursor = {
        fetch: vi.fn(async () => {
          throw new Error('server closed the portal');
        }),
        close: vi.fn(async (): Promise<void> => undefined),
      };
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1]], true), cursor),
      );
      const result = await manager.query({ sessionId, sql: 'select big', queryId: 'q-1' });
      const cursorId = result.results[0]!.cursorId!;

      await expect(manager.fetchCursor({ cursorId })).rejects.toMatchObject({
        code: 'db_query_failed',
        message: 'server closed the portal',
      });
      expect(cursor.close).toHaveBeenCalledTimes(1);
      await expect(manager.fetchCursor({ cursorId })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
      });
    });

    it('closes the cursor of a statement handle that arrives after the manager timeout', async () => {
      const { sessionId, session } = await openSession(manager);
      const gate = deferred<SqlStatementHandle>();
      const cursor = fakeCursor([page([[3]], true)]);
      session.runStatement.mockImplementationOnce(() => gate.promise);

      const pending = manager.query({
        sessionId,
        sql: 'select * from big',
        queryId: 'q-late',
        maxRows: 2,
        timeoutMs: 100,
      });
      await vi.waitFor(() => expect(session.runStatement).toHaveBeenCalledTimes(1));
      const result = await pending;
      expect(result.results[0]).toMatchObject({
        index: 0,
        status: 'error',
        error: { code: 'db_query_timeout', message: 'Query timed out after 100 ms.' },
      });
      expect(cursor.close).not.toHaveBeenCalled();

      gate.resolve(cursorHandle(page([[1], [2]], true), cursor));

      await vi.waitFor(() => expect(cursor.close).toHaveBeenCalledTimes(1));
    });

    it('waits for a discarded late cursor to close before running the next query', async () => {
      const { sessionId, session } = await openSession(manager);
      const gate = deferred<SqlStatementHandle>();
      const closeGate = deferred<void>();
      const cursor = fakeCursor([page([[3]], true)]);
      cursor.close = vi.fn(() => closeGate.promise);
      const started: string[] = [];
      session.runStatement.mockImplementation((sql: string) => {
        started.push(sql);
        return started.length === 1
          ? gate.promise
          : Promise.resolve(
              handleOf({
                columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
                rows: [[2]],
                rowCount: 1,
                affectedRows: null,
                truncated: false,
                durationMs: 1,
              }),
            );
      });

      const pending = manager.query({
        sessionId,
        sql: 'select * from big',
        queryId: 'q-late-cursor',
        maxRows: 2,
        timeoutMs: 100,
      });
      await vi.waitFor(() => expect(started).toEqual(['select * from big']));
      const timedOut = await pending;
      expect(timedOut.results[0]?.error?.code).toBe('db_query_timeout');

      const next = manager.query({ sessionId, sql: 'select 2', queryId: 'q-next' });
      gate.resolve(cursorHandle(page([[1], [2]], true), cursor));
      await vi.waitFor(() => expect(cursor.close).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(started).toEqual(['select * from big']);

      closeGate.resolve();
      const after = await next;
      expect(started).toEqual(['select * from big', 'select 2']);
      expect(after.results[0]).toMatchObject({ index: 0, status: 'ok', rows: [[2]] });
    });

    it('returns a null cursor id when the session closes while its cursor is registered', async () => {
      const { sessionId, session } = await openSession(manager);
      const cursor = fakeCursor([page([[3]], true)]);
      const firstPage = page([[1], [2]], true);
      let closed = false;
      session.runStatement.mockImplementationOnce(async () => ({
        columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
        get firstPage() {
          if (!closed) {
            closed = true;
            // The session closes after the query's own check and while registerCursor awaits.
            queueMicrotask(() => void manager.closeSession(sessionId));
          }
          return firstPage;
        },
        affectedRows: null,
        durationMs: 1,
        cursor,
      }));

      const result = await manager.query({
        sessionId,
        sql: 'select * from big',
        queryId: 'q-race',
        maxRows: 2,
      });

      expect(result.results[0]).toMatchObject({
        index: 0,
        status: 'ok',
        rows: [[1], [2]],
        hasMore: true,
        truncated: true,
        cursorId: null,
      });
      expect(cursor.close).toHaveBeenCalledTimes(1);
      await expect(manager.fetchCursor({ cursorId: 'unknown-cursor' })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
        message: 'The result cursor is no longer open.',
      });
      expect(manager.listSessions({ tabId: 'tab-1' })).toHaveLength(0);
    });

    it('rejects a fetch whose cursor is removed while the driver fetch is in flight', async () => {
      const { sessionId, session } = await openSession(manager);
      const gate = deferred<SqlCursorPage>();
      const cursor = fakeCursor([]);
      cursor.fetch = vi.fn(() => gate.promise);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandle(page([[1], [2]], true), cursor),
      );
      const result = await manager.query({
        sessionId,
        sql: 'select * from big',
        queryId: 'q-1',
        maxRows: 2,
      });
      const cursorId = result.results[0]!.cursorId!;

      const fetching = manager.fetchCursor({ cursorId, maxRows: 2 });
      await vi.waitFor(() => expect(cursor.fetch).toHaveBeenCalledTimes(1));
      // A concurrent close forgets the cursor and owns its close while the driver page is on its
      // way; the fetch sees the entry gone and does not close the cursor a second time.
      const removed = (
        manager as unknown as { forgetCursor(id: string): { cursor: SqlCursor } | null }
      ).forgetCursor(cursorId);
      await (
        manager as unknown as { closeCursorBounded(target: SqlCursor): Promise<void> }
      ).closeCursorBounded(removed!.cursor);
      expect(cursor.close).toHaveBeenCalledTimes(1);
      gate.resolve(page([[3], [4]], true, 4));

      await expect(fetching).rejects.toMatchObject({
        code: 'db_cursor_not_found',
        message: 'The result cursor is no longer open.',
      });
      expect(cursor.close).toHaveBeenCalledTimes(1);
      await expect(manager.fetchCursor({ cursorId })).rejects.toMatchObject({
        code: 'db_cursor_not_found',
      });
    });
  });

  describe('background sessions', () => {
    function okHandle() {
      return handleOf({
        columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
        rows: [[1]],
        rowCount: 1,
        affectedRows: null,
        truncated: false,
        durationMs: 1,
      });
    }

    function cursorHandleOf(firstPage: SqlCursorPage, cursor: SqlCursor): SqlStatementHandle {
      return {
        columns: [{ name: 'value', dataType: 'int4', kind: 'number' }],
        firstPage,
        affectedRows: null,
        durationMs: 1,
        cursor,
      };
    }

    it('emits an idle db:session event when a session opens', async () => {
      const saved = await saveBasic();
      const { sessionId } = await manager.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });

      expect(events).toEqual([
        {
          type: 'db:session',
          sessionId,
          tabId: 'tab-1',
          connectionId: saved.id,
          database: 'app',
          state: 'idle',
          queryId: null,
        },
      ]);
    });

    it('emits running, done and idle events in order around a successful query', async () => {
      const saved = await saveBasic();
      const { sessionId } = await manager.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });
      events.length = 0;

      const result = await manager.query({ sessionId, sql: 'select 1', queryId: 'q-1' });

      expect(events.map((event) => event.type)).toEqual([
        'db:session',
        'db:query:done',
        'db:session',
      ]);
      expect(events[0]).toMatchObject({
        type: 'db:session',
        sessionId,
        tabId: 'tab-1',
        state: 'running',
        queryId: 'q-1',
      });
      expect(events[1]).toEqual({
        type: 'db:query:done',
        sessionId,
        tabId: 'tab-1',
        queryId: 'q-1',
        status: 'ok',
        totalMs: result.totalMs,
      });
      expect(events[2]).toMatchObject({
        type: 'db:session',
        sessionId,
        state: 'idle',
        queryId: null,
      });
    });

    it('reports a batch with a failing statement as an error query event', async () => {
      const saved = await saveBasic();
      const { sessionId } = await manager.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });
      const session = drivers[0]!.sessions[0]!;
      session.runStatement.mockImplementationOnce(async () => okHandle());
      session.runStatement.mockImplementationOnce(async () => {
        throw new DbDriverError('syntax error', { code: '42601' });
      });
      events.length = 0;

      const result = await manager.query({
        sessionId,
        sql: 'select 1; select bad',
        queryId: 'q-batch',
      });

      expect(result.results[1]?.status).toBe('error');
      expect(events[1]).toMatchObject({
        type: 'db:query:done',
        sessionId,
        queryId: 'q-batch',
        status: 'error',
      });
      expect(events[2]).toMatchObject({ type: 'db:session', state: 'idle', queryId: null });
    });

    it('emits error done and idle events for a thrown query without changing lastResult', async () => {
      const saved = await saveBasic();
      const { sessionId } = await manager.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });
      const first = await manager.query({ sessionId, sql: 'select 1', queryId: 'q-1' });
      events.length = 0;

      await expect(
        manager.query({ sessionId, sql: '   ', queryId: 'q-empty' }),
      ).rejects.toMatchObject({ code: 'db_query_failed' });

      expect(events.map((event) => event.type)).toEqual(['db:query:done', 'db:session']);
      expect(events[0]).toMatchObject({
        type: 'db:query:done',
        sessionId,
        queryId: 'q-empty',
        status: 'error',
      });
      expect(events[1]).toMatchObject({ type: 'db:session', state: 'idle', queryId: null });
      expect(manager.lastResult(sessionId)).toEqual(first);

      const readOnly = await saveBasic({ name: 'ReadOnly', readOnly: true });
      const readOnlySession = await manager.openSession({
        tabId: 'tab-2',
        connectionId: readOnly.id,
        database: 'app',
      });
      events.length = 0;
      await expect(
        manager.query({
          sessionId: readOnlySession.sessionId,
          sql: 'insert into users values (1)',
          queryId: 'q-write',
        }),
      ).rejects.toMatchObject({ code: 'db_read_only' });
      expect(events.map((event) => event.type)).toEqual(['db:query:done', 'db:session']);
      expect(events[0]).toMatchObject({ type: 'db:query:done', status: 'error' });
      expect(events[1]).toMatchObject({ type: 'db:session', state: 'idle', queryId: null });
      expect(manager.lastResult(readOnlySession.sessionId)).toBeNull();
    });

    it('never emits SQL text, secrets or result rows in events', async () => {
      const saved = await saveBasic({ password: 's3cret-pass' });
      const { sessionId } = await manager.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });
      const session = drivers[0]!.sessions[0]!;
      session.runStatement.mockImplementationOnce(async () =>
        handleOf({
          columns: [{ name: 'value', dataType: 'text' }],
          rows: [['row-secret-value']],
          rowCount: 1,
          affectedRows: null,
          truncated: false,
          durationMs: 1,
        }),
      );

      await manager.query({
        sessionId,
        sql: 'select super_secret_column from t',
        queryId: 'q-secret',
      });
      manager.lastResult(sessionId);
      await manager.closeSession(sessionId);

      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain('super_secret_column');
      expect(serialized).not.toContain('s3cret-pass');
      expect(serialized).not.toContain('row-secret-value');
      expect(serialized).not.toContain('select ');
    });

    it('keeps the last result per session and clears hasUnreadResult on read and on query start', async () => {
      const saved = await saveBasic();
      const { sessionId } = await manager.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });
      expect(manager.lastResult(sessionId)).toBeNull();
      expect(manager.lastResult('unknown-session')).toBeNull();

      const first = await manager.query({ sessionId, sql: 'select 1', queryId: 'q-1' });
      expect(manager.listSessions()[0]?.hasUnreadResult).toBe(true);
      expect(manager.lastResult(sessionId)).toEqual(first);
      expect(manager.listSessions()[0]?.hasUnreadResult).toBe(false);

      const second = await manager.query({ sessionId, sql: 'select 2', queryId: 'q-2' });
      expect(manager.listSessions()[0]?.hasUnreadResult).toBe(true);

      const gate = deferred<SqlStatementHandle>();
      const session = drivers[0]!.sessions[0]!;
      session.runStatement.mockImplementationOnce(() => gate.promise);
      const pending = manager.query({ sessionId, sql: 'select 3', queryId: 'q-3' });
      await vi.waitFor(() => expect(manager.listSessions()[0]?.state).toBe('running'));
      expect(manager.listSessions()[0]?.hasUnreadResult).toBe(false);
      gate.resolve(okHandle());
      const third = await pending;
      expect(manager.lastResult(sessionId)).toEqual(third);
      expect(third).not.toEqual(second);
    });

    it('lists open sessions with state, active query, cursor and ISO timestamps', async () => {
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

      const all = manager.listSessions();
      expect(all.map((entry) => entry.sessionId)).toEqual([first.sessionId, second.sessionId]);
      expect(all[0]).toMatchObject({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
        state: 'idle',
        activeQueryId: null,
        activeQueryStartedAt: null,
        hasUnreadResult: false,
        hasOpenCursor: false,
      });
      expect(new Date(all[0]!.startedAt).toISOString()).toBe(all[0]!.startedAt);
      expect(new Date(all[0]!.lastActivityAt).toISOString()).toBe(all[0]!.lastActivityAt);
      expect(manager.listSessions({ tabId: 'tab-2' }).map((entry) => entry.sessionId)).toEqual([
        second.sessionId,
      ]);

      const session = drivers[0]!.sessions[0]!;
      const gate = deferred<SqlStatementHandle>();
      session.runStatement.mockImplementationOnce(() => gate.promise);
      const pending = manager.query({
        sessionId: first.sessionId,
        sql: 'select 1',
        queryId: 'q-run',
      });
      await vi.waitFor(() =>
        expect(manager.listSessions({ tabId: 'tab-1' })[0]?.state).toBe('running'),
      );
      const running = manager.listSessions({ tabId: 'tab-1' })[0]!;
      expect(running).toMatchObject({
        state: 'running',
        activeQueryId: 'q-run',
      });
      expect(running.activeQueryStartedAt).not.toBeNull();
      expect(new Date(running.activeQueryStartedAt!).toISOString()).toBe(
        running.activeQueryStartedAt,
      );
      expect(running.startedAt).toBe(all[0]!.startedAt);
      gate.resolve(okHandle());
      await pending;
      expect(manager.listSessions({ tabId: 'tab-1' })[0]).toMatchObject({
        state: 'idle',
        activeQueryId: null,
        activeQueryStartedAt: null,
      });

      const cursor = fakeCursor([page([[2]], false, 2)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandleOf(page([[1]], true), cursor),
      );
      const opened = await manager.query({
        sessionId: first.sessionId,
        sql: 'select big',
        queryId: 'q-cursor',
      });
      expect(manager.listSessions({ tabId: 'tab-1' })[0]?.hasOpenCursor).toBe(true);
      await manager.fetchCursor({ cursorId: opened.results[0]!.cursorId! });
      expect(manager.listSessions({ tabId: 'tab-1' })[0]?.hasOpenCursor).toBe(false);
    });

    it('sorts sessions by creation time', async () => {
      let clock = 10_000;
      const timed = createManager({ now: () => (clock -= 1000) });
      const saved = await timed.saveConnection(baseInput());
      const first = await timed.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });
      const second = await timed.openSession({
        tabId: 'tab-2',
        connectionId: saved.id,
        database: 'postgres',
      });

      expect(timed.listSessions().map((entry) => entry.sessionId)).toEqual([
        second.sessionId,
        first.sessionId,
      ]);
    });

    it('closes an idle session after the session idle timeout', async () => {
      const quick = createManager({ sessionIdleTimeoutMs: 30 });
      const saved = await quick.saveConnection(baseInput());
      const { sessionId } = await quick.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });
      const session = drivers.at(-1)!.sessions[0]!;

      await sleep(70);

      expect(session.close).toHaveBeenCalledTimes(1);
      expect(quick.listSessions()).toEqual([]);
      const closed = closedEvents(events);
      expect(closed).toEqual([{ sessionId, reason: 'idle' }]);
      expect(
        events.find((event) => event.type === 'db:session' && event.state === 'closed'),
      ).toMatchObject({
        type: 'db:session',
        sessionId,
        state: 'closed',
        queryId: null,
        reason: 'idle',
      });
    });

    it('does not close a running session before its query settles', async () => {
      const quick = createManager({ sessionIdleTimeoutMs: 30 });
      const saved = await quick.saveConnection(baseInput());
      const { sessionId } = await quick.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });
      const session = drivers.at(-1)!.sessions[0]!;
      const gate = deferred<SqlStatementHandle>();
      session.runStatement.mockImplementationOnce(() => gate.promise);
      const pending = quick.query({ sessionId, sql: 'select 1', queryId: 'q-slow' });
      await vi.waitFor(() => expect(quick.listSessions()[0]?.state).toBe('running'));

      await sleep(70);
      expect(session.close).not.toHaveBeenCalled();
      expect(quick.listSessions()).toHaveLength(1);

      gate.resolve(okHandle());
      await pending;
      await sleep(70);
      expect(session.close).toHaveBeenCalledTimes(1);
      expect(quick.listSessions()).toEqual([]);
    });

    it('keeps a session with an open cursor alive past the session idle timeout', async () => {
      const quick = createManager({ sessionIdleTimeoutMs: 30, cursorIdleTimeoutMs: 60_000 });
      const saved = await quick.saveConnection(baseInput());
      const { sessionId } = await quick.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });
      const session = drivers.at(-1)!.sessions[0]!;
      const cursor = fakeCursor([page([[2]], true)]);
      session.runStatement.mockImplementationOnce(async () =>
        cursorHandleOf(page([[1]], true), cursor),
      );
      const result = await quick.query({ sessionId, sql: 'select big', queryId: 'q-big' });

      await sleep(100);
      expect(session.close).not.toHaveBeenCalled();
      expect(quick.listSessions()[0]?.hasOpenCursor).toBe(true);

      await quick.closeCursor(result.results[0]!.cursorId!);
      await sleep(70);
      expect(session.close).toHaveBeenCalledTimes(1);
      expect(quick.listSessions()).toEqual([]);
    });

    it('resets the session idle timer on query and cursor activity', async () => {
      const quick = createManager({ sessionIdleTimeoutMs: 120, cursorIdleTimeoutMs: 60_000 });
      const saved = await quick.saveConnection(baseInput());
      const { sessionId } = await quick.openSession({
        tabId: 'tab-1',
        connectionId: saved.id,
        database: 'app',
      });
      const session = drivers.at(-1)!.sessions[0]!;

      await sleep(70);
      await quick.query({ sessionId, sql: 'select 1', queryId: 'q-1' });
      await sleep(70);
      // Past the original idle deadline but only ~70 ms since the query touched the session.
      expect(session.close).not.toHaveBeenCalled();
      expect(quick.listSessions()).toHaveLength(1);

      await sleep(100);
      expect(session.close).toHaveBeenCalledTimes(1);
    });

    it('emits the close reason for every close path exactly once per session', async () => {
      const saved = await saveBasic();
      const user = await manager.openSession({
        tabId: 'tab-user',
        connectionId: saved.id,
        database: 'app',
      });
      events.length = 0;
      await manager.closeSession(user.sessionId);
      expect(closedEvents(events)).toEqual([{ sessionId: user.sessionId, reason: 'user' }]);

      const removable = await saveBasic({ name: 'Removable' });
      const removed = await manager.openSession({
        tabId: 'tab-rm',
        connectionId: removable.id,
        database: 'app',
      });
      events.length = 0;
      await manager.removeConnection(removable.id);
      expect(closedEvents(events)).toEqual([
        { sessionId: removed.sessionId, reason: 'connection_removed' },
      ]);

      const changed = await saveBasic({ name: 'Changed' });
      const config = await manager.openSession({
        tabId: 'tab-cfg',
        connectionId: changed.id,
        database: 'app',
      });
      events.length = 0;
      await saveBasic({ id: changed.id, name: 'Changed', host: 'other-host' });
      expect(closedEvents(events)).toEqual([
        { sessionId: config.sessionId, reason: 'config_changed' },
      ]);

      const droppable = await saveBasic({ name: 'Drop' });
      const dropped = await manager.openSession({
        tabId: 'tab-drop',
        connectionId: droppable.id,
        database: 'analytics',
      });
      events.length = 0;
      await manager.dropDatabase(droppable.id, 'analytics');
      expect(closedEvents(events)).toEqual([
        { sessionId: dropped.sessionId, reason: 'drop_database' },
      ]);

      const one = await manager.openSession({
        tabId: 'tab-a',
        connectionId: saved.id,
        database: 'postgres',
      });
      const two = await manager.openSession({
        tabId: 'tab-b',
        connectionId: saved.id,
        database: 'postgres',
      });
      events.length = 0;
      await manager.closeAll();
      const shutdown = closedEvents(events);
      expect(shutdown.map((entry) => entry.sessionId).sort()).toEqual(
        [one.sessionId, two.sessionId].sort(),
      );
      expect(shutdown.every((entry) => entry.reason === 'shutdown')).toBe(true);
    });
  });
});

describe('ConnectionManager SQL drafts', () => {
  let db: Db;
  let service: DatabaseService;
  let manager: ConnectionManager;

  function createManager(
    overrides: Partial<ConstructorParameters<typeof ConnectionManager>[0]> = {},
  ) {
    return new ConnectionManager({
      databases: service,
      secretBox,
      createDriver: (config) => new FakeDriver(config),
      ...overrides,
    });
  }

  function draftCount(): number {
    const row = db.prepare('SELECT COUNT(*) AS n FROM db_drafts').get() as {
      n: number | bigint;
    };
    return Number(row.n);
  }

  beforeEach(() => {
    db = openDatabase(':memory:');
    migrate(db);
    service = new DatabaseService(db);
    manager = createManager();
  });

  afterEach(() => {
    db.close();
  });

  it('encrypts a draft on save and decrypts it on get', async () => {
    const saved = await manager.saveConnection(baseInput());
    await manager.saveDraft({
      connectionId: saved.id,
      database: 'app',
      sql: 'select secret from users',
    });

    expect(service.getDraft(saved.id, 'app')).toBe('enc:select secret from users');
    expect(service.getDraft(saved.id, 'app')).not.toBe('select secret from users');
    expect(manager.getDraft({ connectionId: saved.id, database: 'app' })).toEqual({
      sql: 'select secret from users',
    });
  });

  it('returns a null draft when nothing is stored', async () => {
    const saved = await manager.saveConnection(baseInput());
    expect(manager.getDraft({ connectionId: saved.id, database: 'app' })).toEqual({ sql: null });
    expect(manager.getDraft({ connectionId: 'missing', database: 'app' })).toEqual({ sql: null });
  });

  it('rejects a draft for an unknown connection', async () => {
    await expect(
      manager.saveDraft({ connectionId: 'missing', database: 'app', sql: 'select 1' }),
    ).rejects.toMatchObject({
      code: 'db_connection_not_found',
      message: 'Unknown database connection: missing',
    });
    expect(draftCount()).toBe(0);
  });

  it('rejects a draft longer than the limit and stores nothing', async () => {
    const saved = await manager.saveConnection(baseInput());
    const tooLong = 'x'.repeat(1_000_001);
    await expect(
      manager.saveDraft({ connectionId: saved.id, database: 'app', sql: tooLong }),
    ).rejects.toMatchObject({
      code: 'db_invalid_draft',
      message: 'The SQL draft is too large to store.',
    });
    expect(draftCount()).toBe(0);
    expect(service.getDraft(saved.id, 'app')).toBeNull();

    const atLimit = 'x'.repeat(1_000_000);
    await manager.saveDraft({ connectionId: saved.id, database: 'app', sql: atLimit });
    expect(manager.getDraft({ connectionId: saved.id, database: 'app' })).toEqual({
      sql: atLimit,
    });
  });

  it('refuses to read or write drafts when OS encryption is unavailable', async () => {
    const saved = await manager.saveConnection(baseInput());
    await manager.saveDraft({ connectionId: saved.id, database: 'app', sql: 'select 1' });

    const locked = createManager({ secretBox: { ...secretBox, isAvailable: () => false } });
    expect(locked.getDraft({ connectionId: saved.id, database: 'other' })).toEqual({ sql: null });
    let thrown: unknown;
    try {
      locked.getDraft({ connectionId: saved.id, database: 'app' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(NestError);
    expect((thrown as NestError).code).toBe('db_secret_unavailable');
    expect((thrown as NestError).message).toBe(
      'Reading encrypted SQL drafts needs OS encryption, which is unavailable on this machine.',
    );
    await expect(
      locked.saveDraft({ connectionId: saved.id, database: 'other', sql: 'select 2' }),
    ).rejects.toMatchObject({
      code: 'db_secret_unavailable',
      message:
        'Saving an encrypted SQL draft needs OS encryption, which is unavailable on this machine.',
    });
    expect(service.getDraft(saved.id, 'other')).toBeNull();
    expect(draftCount()).toBe(1);
  });

  it('turns a draft decryption failure into db_secret_unavailable', async () => {
    const saved = await manager.saveConnection(baseInput());
    await manager.saveDraft({ connectionId: saved.id, database: 'app', sql: 'select 1' });

    const broken = createManager({
      secretBox: {
        ...secretBox,
        decrypt: () => {
          throw new Error('keychain locked');
        },
      },
    });
    let thrown: unknown;
    try {
      broken.getDraft({ connectionId: saved.id, database: 'app' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(NestError);
    expect((thrown as NestError).code).toBe('db_secret_unavailable');
    expect((thrown as NestError).message).toBe('keychain locked');
  });

  it('deletes the drafts of a removed connection and keeps the others', async () => {
    const first = await manager.saveConnection(baseInput({ name: 'First' }));
    const second = await manager.saveConnection(baseInput({ name: 'Second' }));
    await manager.saveDraft({ connectionId: first.id, database: 'app', sql: 'select 1' });
    await manager.saveDraft({ connectionId: second.id, database: 'app', sql: 'select 2' });
    expect(draftCount()).toBe(2);

    await manager.removeConnection(first.id);

    expect(service.getDraft(first.id, 'app')).toBeNull();
    expect(manager.getDraft({ connectionId: first.id, database: 'app' })).toEqual({ sql: null });
    expect(manager.getDraft({ connectionId: second.id, database: 'app' })).toEqual({
      sql: 'select 2',
    });
    expect(draftCount()).toBe(1);
  });
});
