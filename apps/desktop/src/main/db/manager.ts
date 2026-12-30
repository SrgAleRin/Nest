import { randomUUID } from 'node:crypto';
import {
  DbDriverError,
  NestError,
  assertIdentifier,
  createDriver,
  log,
  splitStatements,
} from '@nest/core';
import type {
  DatabaseService,
  DbConnectionRecord,
  SqlAdmin,
  SqlConnectionConfig,
  SqlCursor,
  SqlCursorPage,
  SqlDriver,
  SqlRunOptions,
  SqlSession,
  SqlStatementHandle,
} from '@nest/core';
import { containsMutatingStatement } from '@nest/shared';
import type {
  DbConnection,
  DbCursorFetchResult,
  DbDatabase,
  DbDatabasesResult,
  DbKind,
  DbQueryResult,
  DbSessionSummary,
  DbStatementError,
  DbStatementResult,
  DbTable,
  DbTableDescription,
  DbTablesResult,
  NestEvent,
} from '@nest/shared';
import { MetadataCache } from './cache.js';
import type { SecretBox } from './secrets.js';

export interface ConnectionManagerOptions {
  databases: DatabaseService;
  secretBox: SecretBox;
  createDriver?: (config: SqlConnectionConfig) => SqlDriver;
  cache?: MetadataCache;
  metadataTimeoutMs?: number;
  closeTimeoutMs?: number;
  connectTimeoutMs?: number;
  cancelDrainTimeoutMs?: number;
  now?: () => number;
  /** Called for session/query lifecycle events (background DB sessions, P6.3). */
  onEvent?: (event: NestEvent) => void;
  /** Idle timeout of an open cursor with no fetch, default 5 minutes. */
  cursorIdleTimeoutMs?: number;
  /** Idle timeout of an open session, default 30 minutes; `<= 0` disables it. */
  sessionIdleTimeoutMs?: number;
}

export interface SaveConnectionInput {
  id?: string;
  name: string;
  kind: DbKind;
  host: string;
  port: number;
  username: string;
  password?: string | null;
  defaultDatabase?: string | null;
  ssl?: boolean;
  allowSelfSigned?: boolean;
  readOnly?: boolean;
}

export interface TestConnectionInput {
  /** Saved connection whose stored password is used when `password` is omitted. */
  id?: string;
  kind: DbKind;
  host: string;
  port: number;
  username: string;
  password?: string;
  database?: string | null;
  ssl?: boolean;
  allowSelfSigned?: boolean;
}

interface DatabasesValue {
  databases: DbDatabase[];
  serverVersion: string | null;
}

interface SessionEntry {
  sessionId: string;
  key: string;
  /** The plain tabId the caller passed to openSession. */
  tabId: string;
  connectionId: string;
  database: string;
  session: SqlSession;
  /** Driver run still unwinding after a timed-out or cancelled statement. */
  pendingRun: Promise<void> | null;
  createdAt: number;
  lastActivityAt: number;
  state: 'idle' | 'running';
  currentQuery: { queryId: string; startedAt: number } | null;
  lastResult: DbQueryResult | null;
  hasUnreadResult: boolean;
  activeCursorId: string | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface ActiveQuery {
  queryId: string;
  /** Null until the query reaches its session in `runQuery`. */
  session: SqlSession | null;
  cancelled: boolean;
  /** Settles the statement in flight as cancelled, if any. */
  abort: (() => void) | null;
}

/** An open server cursor kept alive between `db.cursor.fetch` calls. */
interface CursorEntry {
  cursorId: string;
  sessionId: string;
  cursor: SqlCursor;
  /** Rows already delivered to the client including the first page. */
  totalLoaded: number;
  /** Idle timer handle. */
  timer: ReturnType<typeof setTimeout> | null;
}

type DriverOutcome<T> =
  | { kind: 'result'; value: T }
  | { kind: 'error'; error: unknown }
  | { kind: 'timeout' }
  | { kind: 'cancelled' };

const DEFAULT_METADATA_TIMEOUT_MS = 5000;
const DEFAULT_CLOSE_TIMEOUT_MS = 1000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_CANCEL_DRAIN_TIMEOUT_MS = 500;
export const DEFAULT_CURSOR_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 1_800_000;
const DEFAULT_MAX_ROWS = 500;
export const MAX_DRAFT_LENGTH = 1_000_000;
const MIN_MAX_ROWS = 1;
const MAX_MAX_ROWS = 2000;
const DEFAULT_QUERY_TIMEOUT_MS = 30_000;
const MIN_QUERY_TIMEOUT_MS = 100;
const MAX_QUERY_TIMEOUT_MS = 600_000;
/** Extra time the driver gets after the manager has already settled the statement as timed out. */
const DRIVER_TIMEOUT_GRACE_MS = 2000;

/** The statement that makes a server refuse writes on a read-only connection, if any. */
const READ_ONLY_SESSION_STATEMENTS: Record<DbKind, string | null> = {
  postgres: 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY',
  mysql: 'SET SESSION TRANSACTION READ ONLY',
  mssql: null,
};

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}

function wrapConnectionFailure(error: unknown): NestError {
  if (error instanceof NestError) return error;
  return new NestError('db_connection_failed', messageOf(error));
}

function wrapQueryFailure(error: unknown): NestError {
  return new NestError('db_query_failed', messageOf(error));
}

function logToken(value: string): string {
  return value.replace(/\s+/g, '_');
}

/**
 * One summary line per query: connection identity, duration and per-statement
 * outcome. SQL text, bind parameters and secrets never appear here.
 */
function logQuerySummary(
  record: DbConnectionRecord,
  database: string,
  totalMs: number,
  results: DbStatementResult[],
): void {
  let ok = 0;
  const errorCodes: string[] = [];
  for (const statement of results) {
    if (statement.status === 'ok') {
      ok += 1;
      continue;
    }
    errorCodes.push(logToken(statement.error?.code ?? 'none'));
  }
  const parts = [
    'query',
    `kind=${record.kind}`,
    `host=${logToken(record.host)}`,
    `port=${record.port}`,
    `database=${logToken(database)}`,
    `totalMs=${totalMs}`,
    `results=ok=${ok},error=${errorCodes.length}`,
  ];
  if (errorCodes.length > 0) parts.push(`codes=${errorCodes.join(',')}`);
  log('info', 'db', parts.join(' '));
}

function toConnection(record: DbConnectionRecord): DbConnection {
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    host: record.host,
    port: record.port,
    username: record.username,
    defaultDatabase: record.defaultDatabase,
    ssl: record.ssl,
    allowSelfSigned: record.allowSelfSigned,
    readOnly: record.readOnly,
    hasSecret: record.secret !== null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function driverConfigChanged(before: DbConnectionRecord, after: DbConnectionRecord): boolean {
  return (
    before.kind !== after.kind ||
    before.host !== after.host ||
    before.port !== after.port ||
    before.username !== after.username ||
    before.secret !== after.secret ||
    before.ssl !== after.ssl ||
    before.allowSelfSigned !== after.allowSelfSigned
  );
}

async function closeQuietly(close: () => Promise<void>): Promise<void> {
  try {
    await close();
  } catch {
    // Closing is best effort: the socket may already be gone.
  }
}

function cancelQuietly(session: SqlSession): void {
  try {
    void session.cancel().catch(() => undefined);
  } catch {
    // A session that is already gone cannot cancel anything.
  }
}

function clampInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = value === undefined || !Number.isFinite(value) ? fallback : Math.round(value);
  return Math.min(max, Math.max(min, raw));
}

function lineColumnAt(sql: string, position: number): { line: number; column: number } {
  const offset = Math.max(0, Math.min(position - 1, sql.length));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset; i += 1) {
    if (sql.charCodeAt(i) === 10) {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

function statementErrorFrom(error: unknown, sql: string): DbStatementError {
  if (error instanceof DbDriverError) {
    let line = error.line;
    let column = error.column;
    if (error.position !== null && (line === null || column === null)) {
      const computed = lineColumnAt(sql, error.position);
      line = line ?? computed.line;
      column = column ?? computed.column;
    }
    return {
      message: error.message,
      code: error.code,
      position: error.position,
      line,
      column,
      detail: error.detail,
      hint: error.hint,
    };
  }
  return {
    message: messageOf(error),
    code: error instanceof NestError ? error.code : null,
    position: null,
    line: null,
    column: null,
    detail: null,
    hint: null,
  };
}

function okStatement(
  index: number,
  sql: string,
  handle: SqlStatementHandle,
  durationMs: number,
): DbStatementResult {
  const hasMore = handle.cursor !== null || (handle.firstPage?.hasMore ?? false);
  return {
    index,
    sql,
    status: 'ok',
    columns:
      handle.columns === null
        ? null
        : handle.columns.map((column) => ({
            name: column.name,
            dataType: column.dataType,
            ...(column.kind === undefined ? {} : { kind: column.kind }),
          })),
    rows: handle.firstPage?.rows ?? null,
    rowCount: handle.firstPage?.rowCount ?? null,
    affectedRows: handle.affectedRows,
    durationMs,
    truncated: hasMore,
    hasMore,
    cursorId: null,
    error: null,
  };
}

function errorStatement(
  index: number,
  sql: string,
  durationMs: number,
  error: DbStatementError,
): DbStatementResult {
  return {
    index,
    sql,
    status: 'error',
    columns: null,
    rows: null,
    rowCount: null,
    affectedRows: null,
    durationMs,
    truncated: false,
    hasMore: false,
    cursorId: null,
    error,
  };
}

function cursorNotFound(): NestError {
  return new NestError('db_cursor_not_found', 'The result cursor is no longer open.');
}

function timeoutError(timeoutMs: number): DbStatementError {
  return {
    message: `Query timed out after ${timeoutMs} ms.`,
    code: 'db_query_timeout',
    position: null,
    line: null,
    column: null,
    detail: null,
    hint: null,
  };
}

function cancelledError(): DbStatementError {
  return {
    message: 'Query cancelled.',
    code: 'db_query_cancelled',
    position: null,
    line: null,
    column: null,
    detail: null,
    hint: null,
  };
}

/**
 * Owns everything that talks to a real database: decrypted secrets, lazily
 * created drivers, open sessions, running queries and the metadata cache.
 * Nothing here is module-level, so a manager can be built per app or per test.
 */
export class ConnectionManager {
  private readonly store: DatabaseService;
  private readonly secretBox: SecretBox;
  private readonly createDriver: (config: SqlConnectionConfig) => SqlDriver;
  private readonly cache: MetadataCache;
  private readonly metadataTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly cancelDrainTimeoutMs: number;
  private readonly now: () => number;
  private readonly cursorIdleTimeoutMs: number;
  private readonly sessionIdleTimeoutMs: number;
  /** Kept for the background-session lifecycle events of P6.3. */
  private readonly onEvent: ((event: NestEvent) => void) | null;
  /** Open cursors by id: at most one per session. */
  private readonly cursors = new Map<string, CursorEntry>();
  /** Session id to the id of its open cursor, if any. */
  private readonly cursorBySession = new Map<string, string>();
  private readonly drivers = new Map<string, SqlDriver>();
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly sessionIds = new Map<string, string>();
  /** Sessions being opened, so two callers for one key share a single driver session. */
  private readonly openingSessions = new Map<string, Promise<string>>();
  private readonly queries = new Map<string, ActiveQuery>();
  /** Tail of the per-session query chain: one query runs at a time per session. */
  private readonly queryTails = new Map<string, Promise<void>>();
  /** Bumped by closeAll, so a session that opens after shutdown is closed instead of kept. */
  private shutdownEpoch = 0;

  constructor(options: ConnectionManagerOptions) {
    this.store = options.databases;
    this.secretBox = options.secretBox;
    this.createDriver = options.createDriver ?? createDriver;
    this.cache =
      options.cache ?? new MetadataCache(options.now === undefined ? {} : { now: options.now });
    this.metadataTimeoutMs = options.metadataTimeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
    this.closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.cancelDrainTimeoutMs = options.cancelDrainTimeoutMs ?? DEFAULT_CANCEL_DRAIN_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.cursorIdleTimeoutMs = options.cursorIdleTimeoutMs ?? DEFAULT_CURSOR_IDLE_TIMEOUT_MS;
    const idle = options.sessionIdleTimeoutMs;
    this.sessionIdleTimeoutMs =
      idle === undefined || !Number.isFinite(idle)
        ? DEFAULT_SESSION_IDLE_TIMEOUT_MS
        : idle <= 0
          ? 0
          : Math.max(1, Math.round(idle));
    this.onEvent = options.onEvent ?? null;
  }

  listConnections(): DbConnection[] {
    return this.store.list().map(toConnection);
  }

  async saveConnection(input: SaveConnectionInput): Promise<DbConnection> {
    const existing = input.id === undefined ? null : this.store.get(input.id);
    if (input.id !== undefined && existing === null) {
      throw new NestError('db_connection_not_found', `Unknown database connection: ${input.id}`);
    }
    // Validate the fields before encrypting: an invalid form must report
    // `db_invalid_connection` even when OS encryption is unavailable.
    this.store.validate(input);
    const record = this.store.save({
      id: input.id,
      name: input.name,
      kind: input.kind,
      host: input.host,
      port: input.port,
      username: input.username,
      password: this.secretForSave(input.password),
      defaultDatabase: input.defaultDatabase,
      ssl: input.ssl,
      allowSelfSigned: input.allowSelfSigned,
      readOnly: input.readOnly,
    });
    if (existing !== null && driverConfigChanged(existing, record)) {
      await this.closeSessionsMatching(
        (entry) => entry.connectionId === record.id,
        'config_changed',
      );
      await this.closeDriver(record.id);
      this.store.replaceDatabases(record.id, [], new Date(this.now()).toISOString());
      this.invalidateConnectionCache(record.id);
    } else if (existing !== null && existing.readOnly !== record.readOnly) {
      // Existing sessions never got the server-side read-only statement, so they go.
      await this.closeSessionsMatching(
        (entry) => entry.connectionId === record.id,
        'config_changed',
      );
    }
    if (existing !== null && existing.defaultDatabase !== record.defaultDatabase) {
      this.updateCachedDefaultDatabase(record.id, record.defaultDatabase);
    }
    return toConnection(record);
  }

  /** The stored SQL draft of one (connection, database), decrypted on demand. */
  getDraft(input: { connectionId: string; database: string }): { sql: string | null } {
    const ciphertext = this.store.getDraft(input.connectionId, input.database);
    if (ciphertext === null) return { sql: null };
    if (!this.secretBox.isAvailable()) {
      throw new NestError(
        'db_secret_unavailable',
        'Reading encrypted SQL drafts needs OS encryption, which is unavailable on this machine.',
      );
    }
    try {
      return { sql: this.secretBox.decrypt(ciphertext) };
    } catch (error) {
      throw new NestError('db_secret_unavailable', messageOf(error));
    }
  }

  /** Encrypts one SQL draft before it reaches SQLite; the plaintext is never stored or logged. */
  async saveDraft(input: { connectionId: string; database: string; sql: string }): Promise<void> {
    this.requireConnection(input.connectionId);
    if (input.sql.length > MAX_DRAFT_LENGTH) {
      throw new NestError('db_invalid_draft', 'The SQL draft is too large to store.');
    }
    if (!this.secretBox.isAvailable()) {
      throw new NestError(
        'db_secret_unavailable',
        'Saving an encrypted SQL draft needs OS encryption, which is unavailable on this machine.',
      );
    }
    this.store.saveDraft(input.connectionId, input.database, this.secretBox.encrypt(input.sql));
  }

  async removeConnection(id: string): Promise<void> {
    await this.closeSessionsMatching((entry) => entry.connectionId === id, 'connection_removed');
    await this.closeDriver(id);
    this.store.remove(id);
    this.invalidateConnectionCache(id);
  }

  async testConnection(input: TestConnectionInput): Promise<{ serverVersion: string | null }> {
    let config: SqlConnectionConfig;
    if (input.password === undefined && input.id !== undefined) {
      // Reusing the stored secret pins the test to the saved endpoint: the request's host fields
      // cannot redirect the password to another server.
      const record = this.requireConnection(input.id);
      config = {
        kind: record.kind,
        host: record.host,
        port: record.port,
        username: record.username,
        password: this.decryptSecret(record),
        database: input.database === undefined ? record.defaultDatabase : input.database,
        ssl: record.ssl,
        allowSelfSigned: record.allowSelfSigned,
      };
    } else {
      config = {
        kind: input.kind,
        host: input.host,
        port: input.port,
        username: input.username,
        password: input.password ?? '',
        database: input.database ?? null,
        ssl: input.ssl ?? false,
        allowSelfSigned: input.allowSelfSigned ?? false,
      };
    }
    const driver = this.createDriver(config);
    try {
      const result = await this.runConnect(() => driver.test());
      return { serverVersion: result.serverVersion ?? null };
    } catch (error) {
      throw wrapConnectionFailure(error);
    } finally {
      await closeQuietly(() => driver.close());
    }
  }

  async databases(
    connectionId: string,
    options: { refresh?: boolean } = {},
  ): Promise<DbDatabasesResult> {
    const record = this.requireConnection(connectionId);
    const key = `databases:${connectionId}`;
    if (this.cache.peek<DatabasesValue>(key) === null) {
      this.seedDatabasesFromStore(connectionId, key);
    }
    const loader = async (fetchedAt: string): Promise<DatabasesValue> => {
      const { names, serverVersion } = await this.withAdmin(record, (admin) =>
        admin.listDatabases(),
      );
      const current = this.store.get(connectionId);
      // A load that outlived a host/credential change or a removal belongs to the old server.
      if (current !== null && !driverConfigChanged(record, current)) {
        this.store.replaceDatabases(connectionId, names, fetchedAt);
        if (current.defaultDatabase !== null && names.includes(current.defaultDatabase)) {
          this.store.addCachedDatabase(connectionId, current.defaultDatabase, true, fetchedAt);
        }
      }
      const defaultDatabase = current?.defaultDatabase ?? record.defaultDatabase;
      return {
        databases: names.map((name) => ({
          name,
          isDefault: name === defaultDatabase,
        })),
        serverVersion: serverVersion ?? null,
      };
    };
    try {
      const served = await this.cache.serve(key, loader, options);
      return {
        databases: served.value.databases,
        serverVersion: served.value.serverVersion,
        fetchedAt: served.fetchedAt,
        fromCache: served.fromCache,
        refreshing: served.refreshing,
        error: served.error,
      };
    } catch (error) {
      throw wrapConnectionFailure(error);
    }
  }

  async createDatabase(connectionId: string, name: string): Promise<DbDatabase> {
    const record = this.requireConnection(connectionId);
    this.assertWritable(record);
    const trimmed = assertIdentifier(name);
    try {
      await this.withAdmin(record, (admin) => admin.createDatabase(trimmed));
    } catch (error) {
      throw wrapQueryFailure(error);
    }
    const fetchedAt = new Date(this.now()).toISOString();
    this.store.addCachedDatabase(connectionId, trimmed, false, fetchedAt);
    const key = `databases:${connectionId}`;
    const cached = this.cache.peek<DatabasesValue>(key);
    if (cached !== null && !cached.value.databases.some((db) => db.name === trimmed)) {
      this.cache.set(
        key,
        {
          ...cached.value,
          databases: [...cached.value.databases, { name: trimmed, isDefault: false }],
        },
        fetchedAt,
      );
    }
    return { name: trimmed, isDefault: false };
  }

  async dropDatabase(connectionId: string, name: string): Promise<void> {
    const record = this.requireConnection(connectionId);
    this.assertWritable(record);
    const trimmed = assertIdentifier(name);
    try {
      await this.closeSessionsMatching(
        (entry) => entry.connectionId === connectionId && entry.database === trimmed,
        'drop_database',
      );
      await this.withAdmin(record, (admin) => admin.dropDatabase(trimmed));
    } catch (error) {
      throw wrapQueryFailure(error);
    }
    this.store.removeCachedDatabase(connectionId, trimmed);
    const key = `databases:${connectionId}`;
    const cached = this.cache.peek<DatabasesValue>(key);
    if (cached !== null) {
      this.cache.set(
        key,
        {
          ...cached.value,
          databases: cached.value.databases.filter((db) => db.name !== trimmed),
        },
        new Date(this.now()).toISOString(),
      );
    }
    this.cache.invalidate(`tables:${connectionId}:${trimmed}`);
    this.cache.invalidatePrefix(`describe:${connectionId}:${trimmed}:`);
  }

  async tables(
    connectionId: string,
    database: string,
    options: { refresh?: boolean } = {},
  ): Promise<DbTablesResult> {
    const record = this.requireConnection(connectionId);
    const key = `tables:${connectionId}:${database}`;
    const loader = async (_fetchedAt: string): Promise<DbTable[]> => {
      const driver = this.driverFor(record);
      const tables = await this.runMetadata(() => driver.listTables(database));
      return tables.map((table) => ({ schema: table.schema, name: table.name, kind: table.kind }));
    };
    try {
      const served = await this.cache.serve(key, loader, options);
      return {
        tables: served.value,
        fetchedAt: served.fetchedAt,
        fromCache: served.fromCache,
        refreshing: served.refreshing,
        error: served.error,
      };
    } catch (error) {
      throw wrapConnectionFailure(error);
    }
  }

  async describeTable(
    connectionId: string,
    database: string,
    options: { schema?: string | null; table: string },
  ): Promise<DbTableDescription> {
    const record = this.requireConnection(connectionId);
    const schema = options.schema ?? null;
    const key = `describe:${connectionId}:${database}:${JSON.stringify([schema, options.table])}`;
    const loader = async (_fetchedAt: string): Promise<DbTableDescription> => {
      const driver = this.driverFor(record);
      const description = await this.runMetadata(() =>
        driver.describeTable(database, { schema, name: options.table }),
      );
      return {
        schema: description.schema,
        name: description.name,
        kind: description.kind,
        comment: description.comment,
        columns: description.columns.map((column) => ({
          name: column.name,
          dataType: column.dataType,
          nullable: column.nullable,
          defaultValue: column.defaultValue,
          primaryKey: column.primaryKey,
          unique: column.unique,
          autoIncrement: column.autoIncrement,
          comment: column.comment,
        })),
        indexes: description.indexes.map((dbIndex) => ({
          name: dbIndex.name,
          columns: [...dbIndex.columns],
          unique: dbIndex.unique,
        })),
        foreignKeys: description.foreignKeys.map((foreignKey) => ({
          columns: [...foreignKey.columns],
          referencesTable: foreignKey.referencesTable,
          referencesColumns: [...foreignKey.referencesColumns],
        })),
      };
    };
    try {
      if (this.cache.isStale(key)) this.cache.invalidate(key);
      const served = await this.cache.serve(key, loader);
      return served.value;
    } catch (error) {
      throw wrapConnectionFailure(error);
    }
  }

  async openSession(input: {
    tabId: string;
    connectionId: string;
    database: string;
  }): Promise<{ sessionId: string }> {
    const record = this.requireConnection(input.connectionId);
    const key = `${input.tabId}|${input.connectionId}|${input.database}`;
    const existingId = this.sessionIds.get(key);
    if (existingId !== undefined) {
      if (this.sessions.has(existingId)) return { sessionId: existingId };
      this.sessionIds.delete(key);
    }
    const pending = this.openingSessions.get(key);
    if (pending !== undefined) return { sessionId: await pending };
    const opening = this.openNewSession(
      record,
      input.tabId,
      input.connectionId,
      input.database,
      key,
    );
    this.openingSessions.set(key, opening);
    const settle = (): void => {
      if (this.openingSessions.get(key) === opening) this.openingSessions.delete(key);
    };
    opening.then(settle, settle);
    return { sessionId: await opening };
  }

  private async openNewSession(
    record: DbConnectionRecord,
    tabId: string,
    connectionId: string,
    database: string,
    key: string,
  ): Promise<string> {
    const shutdownEpoch = this.shutdownEpoch;
    const driver = this.driverFor(record);
    const opening = Promise.resolve().then(() => driver.openSession(database));
    let session: SqlSession;
    try {
      session = await this.runConnect(() => opening);
    } catch (error) {
      // A session that opens after the timeout still holds a socket: close it instead of leaking it.
      void opening.then(
        (late) => closeQuietly(() => late.close()),
        () => undefined,
      );
      throw wrapConnectionFailure(error);
    }
    const current = this.store.get(connectionId);
    if (this.shutdownEpoch !== shutdownEpoch) {
      await closeQuietly(() => session.close());
      throw new NestError('db_connection_failed', 'The database manager is shutting down.');
    }
    if (current === null) {
      await closeQuietly(() => session.close());
      throw new NestError(
        'db_connection_not_found',
        'The database connection was removed while the session was opening.',
      );
    }
    if (driverConfigChanged(record, current) || record.readOnly !== current.readOnly) {
      await closeQuietly(() => session.close());
      throw new NestError(
        'db_connection_failed',
        'The connection settings changed while the session was opening.',
      );
    }
    if (record.readOnly) {
      const statement = READ_ONLY_SESSION_STATEMENTS[record.kind];
      if (statement !== null) {
        try {
          await this.runMetadata(
            () =>
              session.runStatement(statement, { maxRows: 1, timeoutMs: this.metadataTimeoutMs }),

            () => cancelQuietly(session),
            this.metadataTimeoutMs,
          );
        } catch (error) {
          await closeQuietly(() => session.close());
          throw new NestError(
            'db_read_only',
            `The read-only session could not be enabled: ${messageOf(error)}`,
          );
        }
      }
    }
    const sessionId = randomUUID();
    const openedAt = this.now();
    const entry: SessionEntry = {
      sessionId,
      key,
      tabId,
      connectionId,
      database,
      session,
      pendingRun: null,
      createdAt: openedAt,
      lastActivityAt: openedAt,
      state: 'idle',
      currentQuery: null,
      lastResult: null,
      hasUnreadResult: false,
      activeCursorId: null,
      idleTimer: null,
    };
    this.sessions.set(sessionId, entry);
    this.sessionIds.set(key, sessionId);
    this.touchSession(entry);
    this.emitSession(entry, 'idle', null);
    return sessionId;
  }

  async closeSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (entry === undefined) return;
    await this.closeSessionEntry(entry, 'user');
  }

  listSessions(input: { tabId?: string } = {}): DbSessionSummary[] {
    return [...this.sessions.values()]
      .filter((entry) => input.tabId === undefined || entry.tabId === input.tabId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((entry) => ({
        sessionId: entry.sessionId,
        tabId: entry.tabId,
        connectionId: entry.connectionId,
        database: entry.database,
        state: entry.state,
        activeQueryId: entry.currentQuery?.queryId ?? null,
        activeQueryStartedAt:
          entry.currentQuery === null ? null : new Date(entry.currentQuery.startedAt).toISOString(),
        startedAt: new Date(entry.createdAt).toISOString(),
        lastActivityAt: new Date(entry.lastActivityAt).toISOString(),
        hasUnreadResult: entry.hasUnreadResult,
        hasOpenCursor: entry.activeCursorId !== null,
      }));
  }

  lastResult(sessionId: string): DbQueryResult | null {
    const entry = this.sessions.get(sessionId);
    if (entry === undefined) return null;
    entry.hasUnreadResult = false;
    this.touchSession(entry);
    return entry.lastResult;
  }

  async query(input: {
    sessionId: string;
    sql: string;
    queryId: string;
    maxRows?: number;
    timeoutMs?: number;
  }): Promise<DbQueryResult> {
    const sessionId = input.sessionId;
    const active: ActiveQuery = {
      queryId: input.queryId,
      session: this.sessions.get(sessionId)?.session ?? null,
      cancelled: false,
      abort: null,
    };
    // Registered before the query waits its turn, so `cancel` reaches a queued query too.
    this.queries.set(input.queryId, active);
    const previous = this.queryTails.get(sessionId);
    const run =
      previous === undefined
        ? this.runQuery(input, active)
        : previous.then(() => this.runQuery(input, active));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queryTails.set(sessionId, tail);
    try {
      return await run;
    } finally {
      // A query that failed before reaching its session never ran `runQuery`'s own cleanup.
      if (this.queries.get(input.queryId) === active) this.queries.delete(input.queryId);
      if (this.queryTails.get(sessionId) === tail) this.queryTails.delete(sessionId);
    }
  }

  private async runQuery(
    input: {
      sessionId: string;
      sql: string;
      queryId: string;
      maxRows?: number;
      timeoutMs?: number;
    },
    active: ActiveQuery,
  ): Promise<DbQueryResult> {
    const entry = this.sessions.get(input.sessionId);
    if (entry === undefined) {
      throw new NestError('db_session_not_found', 'The database session is not open.');
    }
    active.session = entry.session;
    const requestStartedAt = this.now();
    let startedAt: number | null = null;
    let record: DbConnectionRecord | null = null;
    const results: DbStatementResult[] = [];
    try {
      record = this.requireConnection(entry.connectionId);
      const ranges = splitStatements(input.sql, record.kind);
      if (ranges.length === 0) {
        throw new NestError('db_query_failed', 'The editor has no SQL to run.');
      }
      if (record.readOnly && containsMutatingStatement(input.sql, record.kind)) {
        throw new NestError('db_read_only', 'This connection is read-only.');
      }
      const maxRows = clampInteger(input.maxRows, DEFAULT_MAX_ROWS, MIN_MAX_ROWS, MAX_MAX_ROWS);
      const timeoutMs = clampInteger(
        input.timeoutMs,
        DEFAULT_QUERY_TIMEOUT_MS,
        MIN_QUERY_TIMEOUT_MS,
        MAX_QUERY_TIMEOUT_MS,
      );
      if (!active.cancelled && entry.pendingRun !== null) {
        const drained = await this.drainPendingRun(entry);
        if (!drained) {
          await this.closeSessionEntry(entry, 'session_wedged');
          throw new NestError(
            'db_session_not_found',
            'The previous query is still unwinding; reopening the session.',
          );
        }
        if (this.sessions.get(entry.sessionId) !== entry) {
          throw new NestError('db_session_not_found', 'The database session is not open.');
        }
      }
      // The session serves one result set at a time: a new query closes the cursor left open by
      // the previous one before it touches the connection. Skipped without a cursor, so the
      // first statement still starts in the same tick as the query call.
      if (this.cursorBySession.has(entry.sessionId)) {
        await this.closeSessionCursor(entry.sessionId);
      }
      const queryStartedAt = this.now();
      startedAt = queryStartedAt;
      entry.state = 'running';
      entry.currentQuery = { queryId: input.queryId, startedAt: queryStartedAt };
      entry.hasUnreadResult = false;
      this.touchSession(entry);
      this.emitSession(entry, 'running', input.queryId);
      const lastIndex = ranges.length - 1;
      for (const [index, range] of ranges.entries()) {
        if (active.cancelled) {
          results.push(errorStatement(index, range.text, 0, cancelledError()));
          break;
        }
        const statementStart = this.now();
        const outcome = await this.runStatement(active, entry, range.text, {
          maxRows,
          timeoutMs,
        });
        const durationMs = Math.max(0, this.now() - statementStart);
        if (outcome.kind === 'result') {
          const statement = okStatement(index, range.text, outcome.value, durationMs);
          const cursor = outcome.value.cursor;
          if (cursor !== null) {
            if (index === lastIndex && this.sessions.get(entry.sessionId) === entry) {
              statement.cursorId = await this.registerCursor(
                entry.sessionId,
                cursor,
                outcome.value.firstPage?.rows.length ?? 0,
              );
            } else {
              // Earlier statements of a batch never keep their cursor, and a session that went
              // away while the statement ran cannot hold one either.
              statement.rowCount = null;
              await this.closeCursorBounded(cursor);
            }
          }
          results.push(statement);
          continue;
        }
        if (outcome.kind === 'timeout') {
          results.push(errorStatement(index, range.text, durationMs, timeoutError(timeoutMs)));
          break;
        }
        if (outcome.kind === 'cancelled') {
          results.push(errorStatement(index, range.text, durationMs, cancelledError()));
          break;
        }
        results.push(
          errorStatement(
            index,
            range.text,
            durationMs,
            statementErrorFrom(outcome.error, range.text),
          ),
        );
        break;
      }
      const result: DbQueryResult = {
        queryId: input.queryId,
        results,
        totalMs: Math.max(0, this.now() - queryStartedAt),
      };
      const stillOpen = this.sessions.get(entry.sessionId) === entry;
      if (stillOpen) {
        entry.lastResult = result;
        entry.hasUnreadResult = true;
        entry.state = 'idle';
        entry.currentQuery = null;
        this.touchSession(entry);
      }
      const status = results.some((statement) => statement.status === 'error') ? 'error' : 'ok';
      this.emit({
        type: 'db:query:done',
        sessionId: entry.sessionId,
        tabId: entry.tabId,
        queryId: input.queryId,
        status,
        totalMs: result.totalMs,
      });
      if (stillOpen && this.sessions.get(entry.sessionId) === entry) {
        this.emitSession(entry, 'idle', null);
      }
      return result;
    } catch (error) {
      const stillOpen = this.sessions.get(entry.sessionId) === entry;
      if (stillOpen) {
        entry.state = 'idle';
        entry.currentQuery = null;
        this.touchSession(entry);
      }
      this.emit({
        type: 'db:query:done',
        sessionId: entry.sessionId,
        tabId: entry.tabId,
        queryId: input.queryId,
        status: 'error',
        totalMs: Math.max(0, this.now() - (startedAt ?? requestStartedAt)),
      });
      if (stillOpen) this.emitSession(entry, 'idle', null);
      throw error;
    } finally {
      if (this.queries.get(input.queryId) === active) this.queries.delete(input.queryId);
      if (record !== null) {
        logQuerySummary(
          record,
          entry.database,
          Math.max(0, this.now() - (startedAt ?? requestStartedAt)),
          results,
        );
      }
    }
  }

  async cancel(queryId: string): Promise<void> {
    const active = this.queries.get(queryId);
    if (active === undefined) return;
    active.cancelled = true;
    const session = active.session;
    // Only a statement in flight has anything to cancel on the server: a queued query must not
    // interrupt the statement that is still running ahead of it.
    const inFlight = active.abort !== null;
    active.abort?.();
    if (session === null || !inFlight) return;
    try {
      await session.cancel();
    } catch {
      // The run is settled either way; a gone session cannot cancel anything.
    }
  }

  /**
   * Reads the next page of an open cursor. The fetch runs on the session's own
   * queue, so it never overlaps a `db.query` on the same session, and `cancel`
   * reaches it through the `queries` map like any other query.
   */
  async fetchCursor(input: {
    cursorId: string;
    maxRows?: number;
    timeoutMs?: number;
    queryId?: string;
  }): Promise<DbCursorFetchResult> {
    const cursor = this.cursors.get(input.cursorId);
    if (cursor === undefined) throw cursorNotFound();
    const sessionId = cursor.sessionId;
    const sessionEntry = this.sessions.get(sessionId);
    if (sessionEntry === undefined) {
      this.forgetCursor(input.cursorId);
      throw cursorNotFound();
    }
    const queryId = input.queryId ?? randomUUID();
    const active: ActiveQuery = {
      queryId,
      session: sessionEntry.session,
      cancelled: false,
      abort: null,
    };
    // Registered before the fetch waits its turn, so `cancel` reaches a queued fetch too.
    this.queries.set(queryId, active);
    const previous = this.queryTails.get(sessionId);
    const run =
      previous === undefined
        ? this.runFetch(input, active)
        : previous.then(() => this.runFetch(input, active));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queryTails.set(sessionId, tail);
    try {
      return await run;
    } finally {
      if (this.queries.get(queryId) === active) this.queries.delete(queryId);
      if (this.queryTails.get(sessionId) === tail) this.queryTails.delete(sessionId);
    }
  }

  /** Closes an open cursor; a cursor that is already gone is not an error. */
  async closeCursor(cursorId: string): Promise<void> {
    const cursor = this.cursors.get(cursorId);
    if (cursor === undefined) return;
    const sessionId = cursor.sessionId;
    const entry = this.sessions.get(sessionId);
    if (entry === undefined) {
      this.forgetCursor(cursorId);
      await this.closeCursorBounded(cursor.cursor);
      return;
    }
    const task = async (): Promise<void> => {
      const removed = this.forgetCursor(cursorId);
      if (removed === null) return;
      await this.closeCursorBounded(removed.cursor);
    };
    const previous = this.queryTails.get(sessionId);
    const run = previous === undefined ? task() : previous.then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queryTails.set(sessionId, tail);
    try {
      await run;
    } finally {
      if (this.queryTails.get(sessionId) === tail) this.queryTails.delete(sessionId);
    }
  }

  async closeAll(): Promise<void> {
    this.shutdownEpoch += 1;
    for (const active of [...this.queries.values()]) {
      active.cancelled = true;
      active.abort?.();
      if (active.session !== null) cancelQuietly(active.session);
    }
    const sessions = [...this.sessions.values()];
    const sessionClosings = sessions.map((entry) => this.closeSessionEntry(entry, 'shutdown'));
    const cursors = [...this.cursors.keys()].map((cursorId) => this.forgetCursor(cursorId));
    const drivers = [...this.drivers.values()];
    this.sessionIds.clear();
    this.drivers.clear();
    this.queries.clear();
    this.queryTails.clear();

    // One timer bounds the whole shutdown: a stuck socket must not hang quit.
    const closing = Promise.all([
      ...sessionClosings,
      ...cursors.map((entry) =>
        entry === null ? Promise.resolve() : closeQuietly(() => entry.cursor.close()),
      ),
      ...drivers.map((driver) => closeQuietly(() => driver.close())),
    ]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.closeTimeoutMs);
    });
    try {
      await Promise.race([closing, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private requireConnection(connectionId: string): DbConnectionRecord {
    const record = this.store.get(connectionId);
    if (record === null) {
      throw new NestError(
        'db_connection_not_found',
        `Unknown database connection: ${connectionId}`,
      );
    }
    return record;
  }

  private assertWritable(record: DbConnectionRecord): void {
    if (record.readOnly) {
      throw new NestError('db_read_only', 'This connection is read-only.');
    }
  }

  private secretForSave(password: string | null | undefined): string | null | undefined {
    if (password === undefined || password === null) return password;
    if (!this.secretBox.isAvailable()) {
      throw new NestError(
        'db_secret_unavailable',
        'Saving a database password needs OS encryption, which is unavailable on this machine.',
      );
    }
    return this.secretBox.encrypt(password);
  }

  private decryptSecret(record: DbConnectionRecord): string {
    if (record.secret === null) return '';
    try {
      return this.secretBox.decrypt(record.secret);
    } catch (error) {
      throw wrapConnectionFailure(error);
    }
  }

  private driverFor(record: DbConnectionRecord): SqlDriver {
    const existing = this.drivers.get(record.id);
    if (existing !== undefined) return existing;
    const config: SqlConnectionConfig = {
      kind: record.kind,
      host: record.host,
      port: record.port,
      username: record.username,
      password: this.decryptSecret(record),
      database: record.defaultDatabase,
      ssl: record.ssl,
      allowSelfSigned: record.allowSelfSigned,
    };
    const driver = this.createDriver(config);
    this.drivers.set(record.id, driver);
    return driver;
  }

  private async closeDriver(connectionId: string): Promise<void> {
    const driver = this.drivers.get(connectionId);
    if (driver === undefined) return;
    this.drivers.delete(connectionId);
    await closeQuietly(() => driver.close());
  }

  /** Moves the default flag in the cached database list without refetching it. */
  private updateCachedDefaultDatabase(connectionId: string, defaultDatabase: string | null): void {
    this.store.setCachedDefaultDatabase(connectionId, defaultDatabase);
    const key = `databases:${connectionId}`;
    const cached = this.cache.peek<DatabasesValue>(key);
    if (cached === null) return;
    this.cache.set(
      key,
      {
        ...cached.value,
        databases: cached.value.databases.map((database) => ({
          ...database,
          isDefault: database.name === defaultDatabase,
        })),
      },
      cached.fetchedAt,
    );
  }

  private invalidateConnectionCache(connectionId: string): void {
    this.cache.invalidatePrefix(`databases:${connectionId}`);
    this.cache.invalidatePrefix(`tables:${connectionId}:`);
    this.cache.invalidatePrefix(`describe:${connectionId}:`);
  }

  private emit(event: NestEvent): void {
    this.onEvent?.(event);
  }

  private emitSession(
    entry: { sessionId: string; tabId: string; connectionId: string; database: string },
    state: 'idle' | 'running' | 'closed',
    queryId: string | null,
    reason?: string,
  ): void {
    this.emit({
      type: 'db:session',
      sessionId: entry.sessionId,
      tabId: entry.tabId,
      connectionId: entry.connectionId,
      database: entry.database,
      state,
      queryId,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  private touchSession(entry: SessionEntry): void {
    entry.lastActivityAt = this.now();
    this.scheduleSessionIdle(entry.sessionId);
  }

  private scheduleSessionIdle(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry === undefined) return;
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.sessionIdleTimeoutMs <= 0) return;
    const timer = setTimeout(() => this.onSessionIdle(sessionId), this.sessionIdleTimeoutMs);
    timer.unref?.();
    entry.idleTimer = timer;
  }

  private onSessionIdle(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry === undefined) return;
    entry.idleTimer = null;
    if (
      entry.state === 'running' ||
      entry.currentQuery !== null ||
      entry.activeCursorId !== null ||
      entry.pendingRun !== null
    ) {
      this.scheduleSessionIdle(sessionId);
      return;
    }
    void this.closeSessionEntry(entry, 'idle').catch(() => undefined);
  }

  private async closeSessionEntry(entry: SessionEntry, reason: string): Promise<void> {
    const sessionId = entry.sessionId;
    if (this.sessions.get(sessionId) !== entry) return;
    this.sessions.delete(sessionId);
    if (this.sessionIds.get(entry.key) === sessionId) this.sessionIds.delete(entry.key);
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    this.abortQueriesForSession(entry.session);
    this.emitSession(entry, 'closed', null, reason);
    await closeQuietly(() => this.closeSessionCursor(sessionId));
    await closeQuietly(() => entry.session.close());
  }

  private async closeSessionsMatching(
    match: (entry: SessionEntry) => boolean,
    reason: string,
  ): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const entry of [...this.sessions.values()]) {
      if (!match(entry)) continue;
      closing.push(this.closeSessionEntry(entry, reason));
    }
    await Promise.all(closing);
  }

  private abortQueriesForSession(session: SqlSession): void {
    for (const active of this.queries.values()) {
      if (active.session !== session) continue;
      active.cancelled = true;
      active.abort?.();
      cancelQuietly(session);
    }
  }

  private seedDatabasesFromStore(connectionId: string, key: string): void {
    const rows = this.store.cachedDatabases(connectionId);
    if (rows.length === 0) return;
    let newest = rows[0]?.fetchedAt ?? new Date(this.now()).toISOString();
    for (const row of rows) {
      if (Date.parse(row.fetchedAt) > Date.parse(newest)) newest = row.fetchedAt;
    }
    this.cache.set<DatabasesValue>(
      key,
      {
        databases: rows.map((row) => ({ name: row.name, isDefault: row.isDefault })),
        serverVersion: null,
      },
      newest,
    );
  }

  private runMetadata<T>(
    task: () => Promise<T>,
    onTimeout?: () => void,
    timeoutMs: number = this.metadataTimeoutMs,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (onTimeout !== undefined) {
          try {
            onTimeout();
          } catch {
            // Closing the timed-out admin is best effort.
          }
        }
        reject(new NestError('db_query_timeout', 'The database did not answer in time.'));
      }, timeoutMs);
    });
    return Promise.race([Promise.resolve().then(task), timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  private runConnect<T>(task: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new NestError('db_connection_failed', 'The database server did not answer in time.'),
        );
      }, this.connectTimeoutMs);
    });
    return Promise.race([Promise.resolve().then(task), timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  private async withAdmin<T>(
    record: DbConnectionRecord,
    task: (admin: SqlAdmin) => Promise<T>,
  ): Promise<T> {
    const startedAt = this.now();
    const driver = this.driverFor(record);
    const opening = Promise.resolve().then(() => driver.openAdmin());
    const admin = await this.runMetadata(
      () => opening,
      () => {
        // An admin that opens after the timeout still holds a socket: close it instead of leaking it.
        void opening.then(
          (late) => closeQuietly(() => late.close()),
          () => undefined,
        );
      },
    );
    let closed = false;
    const closeAdmin = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await closeQuietly(() => admin.close());
    };
    try {
      const remaining = this.metadataTimeoutMs - (this.now() - startedAt);
      if (remaining <= 0) {
        throw new NestError('db_query_timeout', 'The database did not answer in time.');
      }
      return await this.runMetadata(
        () => task(admin),
        () => {
          void closeAdmin();
        },
        remaining,
      );
    } finally {
      await closeAdmin();
    }
  }

  /**
   * Waits up to `cancelDrainTimeoutMs` for a statement the manager already
   * settled to stop running on the driver. Returns whether the session is idle.
   */
  private async drainPendingRun(entry: SessionEntry): Promise<boolean> {
    const pending = entry.pendingRun;
    if (pending === null) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.cancelDrainTimeoutMs);
    });
    try {
      await Promise.race([pending, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return entry.pendingRun === null;
  }

  private runStatement(
    active: ActiveQuery,
    entry: SessionEntry,
    sql: string,
    options: SqlRunOptions,
  ): Promise<DriverOutcome<SqlStatementHandle>> {
    return this.runDriverTask(
      active,
      entry,
      options.timeoutMs,
      () =>
        entry.session.runStatement(sql, {
          maxRows: options.maxRows,
          timeoutMs: options.timeoutMs + DRIVER_TIMEOUT_GRACE_MS,
        }),
      // The statement arrived after the manager gave up on it: its cursor is nobody's yet.
      (handle) => (handle.cursor === null ? undefined : this.closeCursorBounded(handle.cursor)),
    );
  }

  /**
   * Runs one driver step under the manager's own timeout and cancel switch. A
   * step the manager gave up on but the driver is still unwinding stays on
   * `entry.pendingRun`, so the next operation waits for it before touching the
   * connection again.
   */
  private runDriverTask<T>(
    active: ActiveQuery,
    entry: SessionEntry,
    timeoutMs: number,
    task: () => Promise<T>,
    discard?: (value: T) => void | Promise<void>,
  ): Promise<DriverOutcome<T>> {
    return new Promise<DriverOutcome<T>>((resolve) => {
      let settled = false;
      /** Settled as timed out or cancelled, so a late driver value has no owner. */
      let abandoned = false;
      let driverDone = false;
      let driverPromise: Promise<void> | null = null;
      const settle = (outcome: DriverOutcome<T>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        active.abort = null;
        if (outcome.kind === 'timeout' || outcome.kind === 'cancelled') {
          abandoned = true;
          if (!driverDone && driverPromise !== null) {
            entry.pendingRun = driverPromise;
          }
        }
        resolve(outcome);
      };
      const timer = setTimeout(() => {
        cancelQuietly(entry.session);
        settle({ kind: 'timeout' });
      }, timeoutMs);
      active.abort = () => settle({ kind: 'cancelled' });
      const runPromise = Promise.resolve().then(task);
      driverPromise = runPromise.then(
        async (value) => {
          // The next operation waits for the discarded value to be released too.
          if (abandoned) {
            try {
              await discard?.(value);
            } catch {
              // A handle that fails to release must not wedge the session queue.
            }
          }
          driverDone = true;
          if (entry.pendingRun === driverPromise) entry.pendingRun = null;
        },
        () => {
          driverDone = true;
          if (entry.pendingRun === driverPromise) entry.pendingRun = null;
        },
      );
      runPromise.then(
        (value) => settle({ kind: 'result', value }),
        (error: unknown) => settle({ kind: 'error', error }),
      );
    });
  }

  private async runFetch(
    input: { cursorId: string; maxRows?: number; timeoutMs?: number },
    active: ActiveQuery,
  ): Promise<DbCursorFetchResult> {
    // The cursor can be closed while this fetch waits its turn on the session queue.
    const cursor = this.cursors.get(input.cursorId);
    if (cursor === undefined) throw cursorNotFound();
    const entry = this.sessions.get(cursor.sessionId);
    if (entry === undefined) {
      this.forgetCursor(input.cursorId);
      throw cursorNotFound();
    }
    active.session = entry.session;
    const maxRows = clampInteger(input.maxRows, DEFAULT_MAX_ROWS, MIN_MAX_ROWS, MAX_MAX_ROWS);
    const timeoutMs = clampInteger(
      input.timeoutMs,
      DEFAULT_QUERY_TIMEOUT_MS,
      MIN_QUERY_TIMEOUT_MS,
      MAX_QUERY_TIMEOUT_MS,
    );
    if (!active.cancelled && entry.pendingRun !== null) {
      const drained = await this.drainPendingRun(entry);
      if (!drained) {
        await this.closeSessionEntry(entry, 'session_wedged');
        throw cursorNotFound();
      }
      if (this.sessions.get(entry.sessionId) !== entry) {
        this.forgetCursor(input.cursorId);
        throw cursorNotFound();
      }
    }
    if (active.cancelled) {
      await this.dropCursor(input.cursorId);
      throw new NestError('db_query_cancelled', 'Query cancelled.');
    }
    const startedAt = this.now();
    const outcome = await this.runDriverTask(active, entry, timeoutMs, () =>
      cursor.cursor.fetch(maxRows, timeoutMs + DRIVER_TIMEOUT_GRACE_MS),
    );
    const durationMs = Math.max(0, this.now() - startedAt);
    if (outcome.kind === 'result') {
      const page: SqlCursorPage = outcome.value;
      if (this.cursors.get(input.cursorId) !== cursor) {
        // The cursor was closed while the page was on its way: the result belongs to nobody.
        // Whoever removed the entry already owns that close, so it is not closed a second time.
        throw cursorNotFound();
      }
      cursor.totalLoaded += page.rows.length;
      if (this.sessions.get(cursor.sessionId) === entry) this.touchSession(entry);
      if (page.hasMore) {
        this.resetCursorTimer(cursor);
      } else {
        // The result set is exhausted: the driver has already released it.
        this.forgetCursor(input.cursorId);
        await this.closeCursorBounded(cursor.cursor);
      }
      return {
        cursorId: input.cursorId,
        rows: page.rows,
        hasMore: page.hasMore,
        totalLoaded: cursor.totalLoaded,
        durationMs,
      };
    }
    // A timed-out, cancelled or failed fetch leaves the cursor unusable.
    await this.dropCursor(input.cursorId);
    if (outcome.kind === 'timeout') {
      throw new NestError('db_query_timeout', `Query timed out after ${timeoutMs} ms.`);
    }
    if (outcome.kind === 'cancelled') {
      throw new NestError('db_query_cancelled', 'Query cancelled.');
    }
    throw new NestError('db_query_failed', messageOf(outcome.error));
  }

  /**
   * Registers an open cursor as the session's only one, closing any earlier cursor first.
   * Returns null when the session went away before the cursor could be registered: the
   * cursor is closed instead of being kept for a session that no longer exists.
   */
  private async registerCursor(
    sessionId: string,
    cursor: SqlCursor,
    totalLoaded: number,
  ): Promise<string | null> {
    const entry = this.sessions.get(sessionId);
    await this.closeSessionCursor(sessionId);
    if (entry === undefined || this.sessions.get(sessionId) !== entry) {
      await this.closeCursorBounded(cursor);
      return null;
    }
    const cursorId = randomUUID();
    const cursorEntry: CursorEntry = { cursorId, sessionId, cursor, totalLoaded, timer: null };
    this.cursors.set(cursorId, cursorEntry);
    this.cursorBySession.set(sessionId, cursorId);
    entry.activeCursorId = cursorId;
    this.touchSession(entry);
    this.resetCursorTimer(cursorEntry);
    return cursorId;
  }

  /**
   * Removes the session's cursor from the registry before closing it, so a
   * concurrent caller sees it gone and never closes the same cursor twice.
   */
  private async closeSessionCursor(sessionId: string): Promise<void> {
    const cursorId = this.cursorBySession.get(sessionId);
    if (cursorId === undefined) return;
    const entry = this.forgetCursor(cursorId);
    if (entry === null) return;
    await this.closeCursorBounded(entry.cursor);
  }

  private async dropCursor(cursorId: string): Promise<void> {
    const entry = this.forgetCursor(cursorId);
    if (entry === null) return;
    await this.closeCursorBounded(entry.cursor);
  }

  private forgetCursor(cursorId: string): CursorEntry | null {
    const entry = this.cursors.get(cursorId);
    if (entry === undefined) return null;
    this.cursors.delete(cursorId);
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
    if (this.cursorBySession.get(entry.sessionId) === cursorId) {
      this.cursorBySession.delete(entry.sessionId);
    }
    const sessionEntry = this.sessions.get(entry.sessionId);
    if (sessionEntry !== undefined) {
      sessionEntry.activeCursorId = this.cursorBySession.get(entry.sessionId) ?? null;
      this.touchSession(sessionEntry);
    }
    return entry;
  }

  private resetCursorTimer(entry: CursorEntry): void {
    if (entry.timer !== null) clearTimeout(entry.timer);
    const timer = setTimeout(() => {
      if (this.cursors.get(entry.cursorId) !== entry) return;
      void this.closeCursor(entry.cursorId).catch(() => undefined);
    }, this.cursorIdleTimeoutMs);
    timer.unref?.();
    entry.timer = timer;
  }

  /** Closes a driver cursor, bounded by `closeTimeoutMs` and ignoring its errors. */
  private async closeCursorBounded(cursor: SqlCursor): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.closeTimeoutMs);
    });
    try {
      await Promise.race([closeQuietly(() => cursor.close()), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
