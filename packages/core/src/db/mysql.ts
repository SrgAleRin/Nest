import type { Connection, RowDataPacket } from 'mysql2/promise';
import type { ConnectionOptions, SslOptions } from 'mysql2/promise';
import { DbDriverError, errorFieldText, errorFields, errorMessage } from './errors.js';
import { quoteIdentifier } from './identifier.js';
import { openMysqlCursor } from './mysqlCursor.js';
import type { MysqlCursorStart, MysqlRawConnection, MysqlStreamCursor } from './mysqlCursor.js';
import type {
  DbColumnInfo,
  DbForeignKeyInfo,
  DbIndexInfo,
  DbTableDescription,
  DbTableInfo,
  SqlAdmin,
  SqlConnectionConfig,
  SqlCursor,
  SqlDriver,
  SqlSession,
} from './types.js';

const CONNECT_TIMEOUT_MS = 5000;
const CANCEL_DRAIN_TIMEOUT_MS = 500;
const CLOSE_TIMEOUT_MS = 250;
const SYSTEM_DATABASES = new Set(['information_schema', 'mysql', 'performance_schema', 'sys']);

const VERSION_SQL = 'SELECT VERSION() AS v';
const LIST_DATABASES_SQL = 'SHOW DATABASES';
const LIST_TABLES_SQL = `SELECT table_name, table_type
  FROM information_schema.tables
 WHERE table_schema = ?
 ORDER BY table_name`;
const TABLE_INFO_SQL = `SELECT table_type, table_comment
  FROM information_schema.tables
 WHERE table_schema = ? AND table_name = ?`;
const COLUMNS_SQL = `SELECT column_name,
       column_type,
       is_nullable,
       column_default,
       column_key,
       extra,
       column_comment
  FROM information_schema.columns
 WHERE table_schema = ? AND table_name = ?
 ORDER BY ordinal_position`;
const INDEXES_SQL = `SELECT index_name, non_unique, column_name
  FROM information_schema.statistics
 WHERE table_schema = ? AND table_name = ?
 ORDER BY index_name, seq_in_index`;
const FOREIGN_KEYS_SQL = `SELECT kcu.constraint_name,
       kcu.column_name,
       kcu.referenced_table_name,
       kcu.referenced_column_name
  FROM information_schema.key_column_usage kcu
  JOIN information_schema.referential_constraints rc
    ON rc.constraint_name = kcu.constraint_name
   AND rc.constraint_schema = kcu.constraint_schema
 WHERE kcu.table_schema = ?
   AND kcu.table_name = ?
   AND kcu.referenced_table_name IS NOT NULL
 ORDER BY kcu.constraint_name, kcu.ordinal_position`;

/** The part of `mysql2/promise` this driver calls once the package is loaded. */
type MysqlRuntime = {
  createConnection(options: ConnectionOptions): Promise<Connection>;
};

/**
 * MySQL protocol column type codes. These mirror the wire protocol codes that mysql2 exposes as
 * `Types`, kept local so `mysqlTypeName` stays synchronous without loading the driver.
 */
const MYSQL_TYPE_NAMES: Record<number, string> = {
  0: 'DECIMAL',
  1: 'TINY',
  2: 'SHORT',
  3: 'LONG',
  4: 'FLOAT',
  5: 'DOUBLE',
  6: 'NULL',
  7: 'TIMESTAMP',
  8: 'LONGLONG',
  9: 'INT24',
  10: 'DATE',
  11: 'TIME',
  12: 'DATETIME',
  13: 'YEAR',
  14: 'NEWDATE',
  15: 'VARCHAR',
  16: 'BIT',
  242: 'VECTOR',
  245: 'JSON',
  246: 'NEWDECIMAL',
  247: 'ENUM',
  248: 'SET',
  249: 'TINY_BLOB',
  250: 'MEDIUM_BLOB',
  251: 'LONG_BLOB',
  252: 'BLOB',
  253: 'VAR_STRING',
  254: 'STRING',
  255: 'GEOMETRY',
};

let mysqlRuntime: Promise<MysqlRuntime> | null = null;

/** Loads `mysql2/promise` on first use, so importing the driver does not pull the package in. */
function loadMysql(): Promise<MysqlRuntime> {
  if (mysqlRuntime === null) {
    mysqlRuntime = import('mysql2/promise')
      .then((mod) => {
        const interop = mod as unknown as { default?: MysqlRuntime };
        return interop.default ?? (mod as unknown as MysqlRuntime);
      })
      .catch((error: unknown) => {
        mysqlRuntime = null;
        throw error;
      });
  }
  return mysqlRuntime;
}

/** The name of a MySQL column type code, or `type:<n>` when it is unknown. */
export function mysqlTypeName(type: number): string {
  return MYSQL_TYPE_NAMES[type] ?? `type:${type}`;
}

/** Readable SQL names for the MySQL wire type codes, shown as column types in the result grid. */
const MYSQL_DISPLAY_TYPE_NAMES: Record<number, string> = {
  0: 'decimal',
  1: 'tinyint',
  2: 'smallint',
  3: 'int',
  4: 'float',
  5: 'double',
  6: 'null',
  7: 'timestamp',
  8: 'bigint',
  9: 'mediumint',
  10: 'date',
  11: 'time',
  12: 'datetime',
  13: 'year',
  14: 'date',
  15: 'varchar',
  16: 'bit',
  245: 'json',
  246: 'decimal',
  247: 'enum',
  248: 'set',
  249: 'tinyblob',
  250: 'mediumblob',
  251: 'longblob',
  252: 'blob',
  253: 'varchar',
  254: 'char',
  255: 'geometry',
};

/** The readable SQL type name of a MySQL column type code, or `type:<n>` when it is unknown. */
export function mysqlDisplayTypeName(type: number): string {
  return MYSQL_DISPLAY_TYPE_NAMES[type] ?? mysqlTypeName(type);
}

export function mapMysqlError(error: unknown): DbDriverError {
  if (error instanceof DbDriverError) return error;
  const fields = errorFields(error);
  const code = errorFieldText(fields.code);
  const message = errorFieldText(fields.sqlMessage) ?? errorMessage(error);
  return new DbDriverError(mysqlMessage(message, code), { code });
}

/** mysql2's own refusal to fetch a caching_sha2 key over plaintext, and the TLS one that follows. */
const PUBLIC_KEY_REFUSAL = 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED';

/**
 * Turns the two TLS refusals a fresh MySQL 8+ server produces into a sentence that
 * names the switches of the connection dialog: the driver suggests `serverPublicKey`
 * and `allowPublicKeyRetrieval`, neither of which Nest exposes.
 */
export function mysqlMessage(message: string, code: string | null): string {
  if (code === PUBLIC_KEY_REFUSAL || message.includes('caching_sha2_password')) {
    return (
      'MySQL needs TLS for this account (caching_sha2_password): turn on Require SSL in the ' +
      'connection dialog, plus Allow self-signed certificate when the server uses its own certificate.'
    );
  }
  if (/self[- ]signed certificate/i.test(message)) {
    return `${message}. Turn on Allow self-signed certificate in the connection dialog for this server.`;
  }
  return message;
}

function sslOption(config: SqlConnectionConfig): SslOptions | undefined {
  if (!config.ssl) return undefined;
  return { rejectUnauthorized: !config.allowSelfSigned };
}

export function connectionOptions(
  config: SqlConnectionConfig,
  database?: string,
): ConnectionOptions {
  const options: ConnectionOptions = {
    host: config.host,
    port: config.port,
    user: config.username,
    password: config.password,
    connectTimeout: CONNECT_TIMEOUT_MS,
    ssl: sslOption(config),
    // Keep DATE/DATETIME/TIMESTAMP as server strings and BIGINT/DECIMAL exact.
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    // Keep JSON columns as the original text instead of parsed objects.
    jsonStrings: true,
  };
  if (database !== undefined) options.database = database;
  return options;
}

/** Options for `test`, which validates the configured database when there is one. */
export function testConnectionOptions(config: SqlConnectionConfig): ConnectionOptions {
  return connectionOptions(config, config.database ?? undefined);
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function nullableText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function commentText(value: unknown): string | null {
  const comment = text(value);
  return comment.length > 0 ? comment : null;
}

export function affectedRowsOf(result: unknown): number | null {
  if (Array.isArray(result)) {
    const [first] = result;
    return first === undefined ? null : affectedRowsOf(first);
  }
  const fields = errorFields(result);
  return typeof fields.affectedRows === 'number' ? fields.affectedRows : null;
}

export function readColumn(row: RowDataPacket, uniqueColumns: Set<string>): DbColumnInfo {
  const name = text(row.column_name);
  return {
    name,
    dataType: text(row.column_type),
    nullable: text(row.is_nullable) === 'YES',
    defaultValue: nullableText(row.column_default),
    primaryKey: text(row.column_key) === 'PRI',
    unique: uniqueColumns.has(name),
    autoIncrement: text(row.extra).toLowerCase().includes('auto_increment'),
    comment: commentText(row.column_comment),
  };
}

export function groupIndexes(rows: RowDataPacket[]): {
  indexes: DbIndexInfo[];
  uniqueColumns: Set<string>;
} {
  const byName = new Map<string, DbIndexInfo>();
  for (const row of rows) {
    const name = text(row.index_name);
    const column = text(row.column_name);
    const unique = Number(row.non_unique) === 0;
    const existing = byName.get(name);
    if (existing === undefined) {
      byName.set(name, { name, columns: [column], unique });
      continue;
    }
    existing.columns.push(column);
  }
  const indexes = [...byName.values()];
  const uniqueColumns = new Set<string>();
  for (const index of indexes) {
    if (!index.unique || index.columns.length !== 1) continue;
    const [column] = index.columns;
    if (column !== undefined) uniqueColumns.add(column);
  }
  return { indexes, uniqueColumns };
}

export function groupForeignKeys(rows: RowDataPacket[]): DbForeignKeyInfo[] {
  const byName = new Map<string, DbForeignKeyInfo>();
  for (const row of rows) {
    const name = text(row.constraint_name);
    const column = text(row.column_name);
    const referencesTable = text(row.referenced_table_name);
    const referencesColumn = text(row.referenced_column_name);
    const existing = byName.get(name);
    if (existing === undefined) {
      byName.set(name, {
        columns: [column],
        referencesTable,
        referencesColumns: [referencesColumn],
      });
      continue;
    }
    existing.columns.push(column);
    existing.referencesColumns.push(referencesColumn);
  }
  return [...byName.values()];
}

/**
 * MySQL 8 and later return `information_schema` column names in upper case, while
 * 5.7 returned them in lower case. Every reader below spells them in lower case, so
 * metadata rows are normalised once, here, and both server generations work.
 */
export function lowerCaseRowKeys(row: RowDataPacket): RowDataPacket {
  const normalised: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) normalised[key.toLowerCase()] = value;
  return normalised as RowDataPacket;
}

async function fetchRows(
  connection: Connection,
  sql: string,
  values: Array<string | number> = [],
): Promise<RowDataPacket[]> {
  const [rows] = await connection.query<RowDataPacket[]>(sql, values);
  return rows.map(lowerCaseRowKeys);
}

async function readServerVersion(connection: Connection): Promise<string | null> {
  const [rows] = await connection.query<RowDataPacket[]>(VERSION_SQL);
  const value = rows[0]?.v;
  return value === null || value === undefined ? null : String(value);
}

function rawConnectionOf(connection: Connection): MysqlRawConnection {
  return (connection as unknown as { connection: MysqlRawConnection }).connection;
}

/** The raw socket handles of a mysql2 connection that can tear a stalled socket down. */
type MysqlSocketHandles = {
  destroy?: () => void;
  stream?: { destroy?: () => void };
};

/**
 * Destroys the raw socket without letting a missing or throwing `destroy` escape. `destroy()` on
 * mysql2's BaseConnection is only an alias for `close()`, which ends the writable side and leaves
 * a paused readable socket open, so the stream is destroyed first when it is available.
 */
function destroyMysqlSocket(connection: { connection?: MysqlSocketHandles }): void {
  const raw = connection.connection;
  try {
    if (typeof raw?.stream?.destroy === 'function') {
      raw.stream.destroy();
      return;
    }
  } catch {
    // The socket is already gone; there is nothing left to release.
    return;
  }
  try {
    raw?.destroy?.();
  } catch {
    // The socket is already gone; there is nothing left to release.
  }
}

/** Ends a MySQL connection without letting a mid-resultset socket block the caller. */
export async function closeMysqlConnection(
  connection: { end(): Promise<void>; connection?: MysqlSocketHandles },
  stalled: boolean,
): Promise<void> {
  if (stalled) {
    destroyMysqlSocket(connection);
    return;
  }
  const state: { timer: ReturnType<typeof setTimeout> | null } = { timer: null };
  const timedOut = new Promise<void>((resolve) => {
    state.timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
  });
  const ended = (async (): Promise<void> => {
    try {
      await connection.end();
    } catch {
      // A failed end is ignored; the socket is destroyed below either way.
    }
  })();
  try {
    await Promise.race([ended, timedOut]);
  } finally {
    if (state.timer !== null) clearTimeout(state.timer);
    destroyMysqlSocket(connection);
  }
}

export class MysqlDriver implements SqlDriver {
  private readonly config: SqlConnectionConfig;

  constructor(config: SqlConnectionConfig) {
    this.config = config;
  }

  async test(): Promise<{ serverVersion: string | null }> {
    let connection: Connection | null = null;
    try {
      const mysql = await loadMysql();
      connection = await mysql.createConnection(testConnectionOptions(this.config));
      return { serverVersion: await readServerVersion(connection) };
    } catch (error) {
      throw mapMysqlError(error);
    } finally {
      await connection?.end().catch(() => undefined);
    }
  }

  async openAdmin(): Promise<SqlAdmin> {
    await loadMysql();
    const connection = await this.connect();
    return {
      listDatabases: async () => {
        try {
          const rows = await fetchRows(connection, LIST_DATABASES_SQL);
          const names = rows
            .map((row) => text(row.Database ?? row.database ?? row[0]))
            .filter((name) => name.length > 0 && !SYSTEM_DATABASES.has(name));
          return { names, serverVersion: await readServerVersion(connection) };
        } catch (error) {
          throw mapMysqlError(error);
        }
      },
      createDatabase: async (name) => {
        await this.runAdminStatement(
          connection,
          `CREATE DATABASE ${quoteIdentifier(name, 'mysql')}`,
        );
      },
      dropDatabase: async (name) => {
        await this.runAdminStatement(connection, `DROP DATABASE ${quoteIdentifier(name, 'mysql')}`);
      },
      close: async () => {
        await connection.end().catch(() => undefined);
      },
    };
  }

  async listTables(database: string): Promise<DbTableInfo[]> {
    await loadMysql();
    const connection = await this.connect();
    try {
      const rows = await fetchRows(connection, LIST_TABLES_SQL, [database]);
      return rows.map((row) => ({
        schema: null,
        name: text(row.table_name),
        kind: text(row.table_type) === 'VIEW' ? 'view' : 'table',
      }));
    } catch (error) {
      throw mapMysqlError(error);
    } finally {
      await connection.end().catch(() => undefined);
    }
  }

  async describeTable(
    database: string,
    table: { schema: string | null; name: string },
  ): Promise<DbTableDescription> {
    await loadMysql();
    const connection = await this.connect();
    try {
      const params = [database, table.name];
      const tableRows = await fetchRows(connection, TABLE_INFO_SQL, params);
      const columnRows = await fetchRows(connection, COLUMNS_SQL, params);
      const indexRows = await fetchRows(connection, INDEXES_SQL, params);
      const foreignKeyRows = await fetchRows(connection, FOREIGN_KEYS_SQL, params);

      const { indexes, uniqueColumns } = groupIndexes(indexRows);
      const tableInfo = tableRows[0];
      return {
        schema: null,
        name: table.name,
        kind: text(tableInfo?.table_type) === 'VIEW' ? 'view' : 'table',
        comment: commentText(tableInfo?.table_comment),
        columns: columnRows.map((row) => readColumn(row, uniqueColumns)),
        indexes,
        foreignKeys: groupForeignKeys(foreignKeyRows),
      };
    } catch (error) {
      throw mapMysqlError(error);
    } finally {
      await connection.end().catch(() => undefined);
    }
  }

  async openSession(database: string): Promise<SqlSession> {
    await loadMysql();
    let connection = await this.connect(database);
    let raw = rawConnectionOf(connection);
    let threadId = connection.threadId;
    let inFlight = false;
    let reopenNeeded = false;
    let openCursor: MysqlStreamCursor | null = null;

    const reopen = async (): Promise<void> => {
      const previous = connection;
      await closeMysqlConnection(previous, true);
      connection = await this.connect(database);
      raw = rawConnectionOf(connection);
      threadId = connection.threadId;
      reopenNeeded = false;
    };

    const session: SqlSession = {
      runStatement: async (sql, options) => {
        if (reopenNeeded) await reopen();
        const startedAt = Date.now();
        inFlight = true;
        let start: MysqlCursorStart;
        try {
          start = await openMysqlCursor(raw, sql, options.maxRows, options.timeoutMs, {
            killQuery: () => this.killQuery(threadId),
            cancelDrainTimeoutMs: CANCEL_DRAIN_TIMEOUT_MS,
            onStalledClose: () => {
              reopenNeeded = true;
            },
          });
        } catch (error) {
          inFlight = false;
          throw mapMysqlError(error);
        }
        const durationMs = Date.now() - startedAt;
        if (start.cursor === null) {
          inFlight = false;
          return {
            columns: start.columns,
            firstPage: start.firstPage,
            affectedRows: start.affectedRows,
            durationMs,
            cursor: null,
          };
        }
        const streamCursor = start.cursor;
        openCursor = streamCursor;
        const cursor: SqlCursor = {
          fetch: async (maxRows, timeoutMs) => {
            try {
              const page = await streamCursor.fetch(maxRows, timeoutMs);
              if (!page.hasMore) {
                if (openCursor === streamCursor) openCursor = null;
                inFlight = false;
              }
              return page;
            } catch (error) {
              if (openCursor === streamCursor) openCursor = null;
              inFlight = false;
              throw mapMysqlError(error);
            }
          },
          close: async () => {
            try {
              await streamCursor.close();
            } catch {
              // Closing the cursor is best effort.
            } finally {
              if (openCursor === streamCursor) openCursor = null;
              inFlight = false;
            }
          },
        };
        return {
          columns: start.columns,
          firstPage: start.firstPage,
          affectedRows: start.affectedRows,
          durationMs,
          cursor,
        };
      },
      cancel: async () => {
        if (!inFlight || !Number.isInteger(threadId) || threadId <= 0) return;
        await this.killQuery(threadId);
      },
      close: async () => {
        const cursor = openCursor;
        openCursor = null;
        if (cursor !== null) {
          await cursor.close().catch(() => undefined);
        }
        inFlight = false;
        await closeMysqlConnection(connection, reopenNeeded);
      },
    };
    return session;
  }

  private async killQuery(threadId: number): Promise<void> {
    if (!Number.isInteger(threadId) || threadId <= 0) return;
    let admin: Connection | null = null;
    try {
      const mysql = await loadMysql();
      admin = await mysql.createConnection(connectionOptions(this.config));
      await admin.query(`KILL QUERY ${Number(threadId)}`);
    } catch (error) {
      throw mapMysqlError(error);
    } finally {
      await admin?.end().catch(() => undefined);
    }
  }

  close(): Promise<void> {
    // Connections are created per call and closed before returning, so nothing is held.
    return Promise.resolve();
  }

  private async connect(database?: string): Promise<Connection> {
    try {
      const mysql = await loadMysql();
      return await mysql.createConnection(connectionOptions(this.config, database));
    } catch (error) {
      throw mapMysqlError(error);
    }
  }

  private async runAdminStatement(connection: Connection, sql: string): Promise<void> {
    try {
      await connection.query(sql);
    } catch (error) {
      throw mapMysqlError(error);
    }
  }
}
