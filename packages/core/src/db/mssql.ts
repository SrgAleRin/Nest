import type { ConnectionPool, IResult, Request, config as MssqlConfig } from 'mssql';
import {
  DbDriverError,
  errorFieldNumber,
  errorFieldText,
  errorFields,
  errorMessage,
} from './errors.js';
import { quoteIdentifier } from './identifier.js';
import { sliceRows } from './rows.js';
import { kindFromType, toDbCell } from './values.js';
import type { DbCell } from './values.js';
import type {
  DbColumnInfo,
  DbForeignKeyInfo,
  DbIndexInfo,
  DbTableDescription,
  DbTableInfo,
  SqlAdmin,
  SqlConnectionConfig,
  SqlDriver,
  SqlRunResult,
  SqlSession,
} from './types.js';

const MAINTENANCE_DATABASE = 'master';
const REQUEST_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 5000;

const VERSION_SQL = "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS v";
const LIST_DATABASES_SQL = 'SELECT name FROM sys.databases WHERE database_id > 4 ORDER BY name';
const LIST_TABLES_SQL = `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
  FROM INFORMATION_SCHEMA.TABLES
 ORDER BY TABLE_SCHEMA, TABLE_NAME`;
const TABLE_INFO_SQL = `SELECT t.TABLE_TYPE,
       CAST(ep.value AS nvarchar(max)) AS comment
  FROM INFORMATION_SCHEMA.TABLES t
  LEFT JOIN sys.tables st
         ON st.name = t.TABLE_NAME
        AND st.schema_id = SCHEMA_ID(t.TABLE_SCHEMA)
  LEFT JOIN sys.extended_properties ep
         ON ep.class = 1
        AND ep.major_id = st.object_id
        AND ep.minor_id = 0
        AND ep.name = 'MS_Description'
 WHERE t.TABLE_SCHEMA = @schema AND t.TABLE_NAME = @table`;
const COLUMNS_SQL = `SELECT c.COLUMN_NAME,
       c.DATA_TYPE,
       c.IS_NULLABLE,
       c.COLUMN_DEFAULT,
       COLUMNPROPERTY(sc.object_id, c.COLUMN_NAME, 'IsIdentity') AS is_identity,
       CAST(ep.value AS nvarchar(max)) AS column_comment
  FROM INFORMATION_SCHEMA.COLUMNS c
  LEFT JOIN sys.columns sc
         ON sc.object_id = OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME))
        AND sc.name = c.COLUMN_NAME
  LEFT JOIN sys.extended_properties ep
         ON ep.class = 1
        AND ep.major_id = sc.object_id
        AND ep.minor_id = sc.column_id
        AND ep.name = 'MS_Description'
 WHERE c.TABLE_SCHEMA = @schema AND c.TABLE_NAME = @table
 ORDER BY c.ORDINAL_POSITION`;
const PRIMARY_KEY_SQL = `SELECT kcu.COLUMN_NAME
  FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
  JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
    ON kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
   AND kcu.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
   AND kcu.TABLE_SCHEMA = tc.TABLE_SCHEMA
   AND kcu.TABLE_NAME = tc.TABLE_NAME
 WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
   AND tc.TABLE_SCHEMA = @schema
   AND tc.TABLE_NAME = @table`;
export const MSSQL_INDEXES_SQL = `SELECT i.name AS index_name,
       i.is_unique,
       c.name AS column_name
  FROM sys.indexes i
  JOIN sys.index_columns ic
    ON ic.object_id = i.object_id AND ic.index_id = i.index_id
  JOIN sys.columns c
    ON c.object_id = ic.object_id AND c.column_id = ic.column_id
 WHERE i.object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@table))
   AND i.name IS NOT NULL
   AND i.type > 0
   AND ic.is_included_column = 0
 ORDER BY i.name, ic.key_ordinal`;
const FOREIGN_KEYS_SQL = `SELECT fk.name AS constraint_name,
       pcol.name AS column_name,
       rtab.name AS references_table,
       rcol.name AS references_column
  FROM sys.foreign_keys fk
  JOIN sys.foreign_key_columns fkc
    ON fkc.constraint_object_id = fk.object_id
  JOIN sys.columns pcol
    ON pcol.object_id = fkc.parent_object_id AND pcol.column_id = fkc.parent_column_id
  JOIN sys.columns rcol
    ON rcol.object_id = fkc.referenced_object_id
   AND rcol.column_id = fkc.referenced_column_id
  JOIN sys.tables rtab
    ON rtab.object_id = fkc.referenced_object_id
 WHERE fk.parent_object_id = OBJECT_ID(QUOTENAME(@schema) + '.' + QUOTENAME(@table))
 ORDER BY fk.name, fkc.constraint_column_id`;

/** The column metadata the driver exposes, narrowed to the two fields read here. */
type MssqlColumnMeta = { name?: string; type?: { name?: string } };

/** `@types/mssql` declares `request()` without parameters; the runtime takes per-request overrides. */
type RequestOverridesPool = ConnectionPool & {
  request(overrides?: { requestTimeout: number }): Request;
};

/** A request that can be switched to array rows, which keeps duplicate or unnamed columns. */
type SessionRequest = Request & { arrayRowMode?: boolean };

/** The part of `mssql` this driver calls once the package is loaded. */
type MssqlRuntime = {
  ConnectionPool: new (config: MssqlConfig) => ConnectionPool;
};

let mssqlRuntime: Promise<MssqlRuntime> | null = null;

/** Loads `mssql` on first use, so importing the driver does not pull the package in. */
function loadMssql(): Promise<MssqlRuntime> {
  if (mssqlRuntime === null) {
    mssqlRuntime = import('mssql')
      .then((mod) => {
        const interop = mod as unknown as { default?: MssqlRuntime };
        return interop.default ?? (mod as unknown as MssqlRuntime);
      })
      .catch((error: unknown) => {
        mssqlRuntime = null;
        throw error;
      });
  }
  return mssqlRuntime;
}

export type Row = Record<string, unknown>;

export function mapMssqlError(error: unknown): DbDriverError {
  if (error instanceof DbDriverError) return error;
  const fields = errorFields(error);
  return new DbDriverError(errorMessage(error), {
    code: errorFieldText(fields.number) ?? errorFieldText(fields.code),
    line: errorFieldNumber(fields.lineNumber),
  });
}

/** The database `test` connects to: the configured one, or the maintenance database. */
export function testDatabase(database: string | null): string {
  return database ?? MAINTENANCE_DATABASE;
}

/** Drops a database, forcing existing connections out and restoring multi-user access on failure. */
export async function dropMssqlDatabase(pool: ConnectionPool, name: string): Promise<void> {
  const quoted = quoteIdentifier(name, 'mssql');
  await runPoolStatement(pool, `ALTER DATABASE ${quoted} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`);
  try {
    await runPoolStatement(pool, `DROP DATABASE ${quoted}`);
  } catch (error) {
    await runPoolStatement(pool, `ALTER DATABASE ${quoted} SET MULTI_USER`).catch(() => undefined);
    throw error;
  }
}

/** Runs one admin statement, mapping a server error to a driver error. */
async function runPoolStatement(pool: ConnectionPool, sql: string): Promise<void> {
  try {
    await pool.request().query(sql);
  } catch (error) {
    throw mapMssqlError(error);
  }
}

export function poolConfig(
  config: SqlConnectionConfig,
  database: string,
  singleConnection = false,
): MssqlConfig {
  const options: MssqlConfig = {
    server: config.host,
    port: config.port,
    user: config.username,
    password: config.password,
    database,
    options: {
      // MSSQL never connects in cleartext: `ssl: false` still encrypts but does not validate the
      // certificate; `ssl: true` validates it unless `allowSelfSigned` accepts a self-signed one.
      encrypt: true,
      trustServerCertificate: !config.ssl || config.allowSelfSigned,
      requestTimeout: REQUEST_TIMEOUT_MS,
      connectTimeout: CONNECT_TIMEOUT_MS,
    },
  };
  if (singleConnection) options.pool = { max: 1 };
  return options;
}

/** Per-request timeout override: `mssql` reads it from the request config, never from `request.timeout`. */
export function requestOverrides(timeoutMs: number): { requestTimeout: number } {
  return { requestTimeout: Math.max(1, Math.round(timeoutMs)) };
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

async function connectPool(
  config: SqlConnectionConfig,
  database: string,
  singleConnection = false,
): Promise<ConnectionPool> {
  const mssql = await loadMssql();
  const pool = new mssql.ConnectionPool(poolConfig(config, database, singleConnection));
  // An unreachable server emits 'error' on the pool; without a listener Node would throw.
  pool.on('error', () => undefined);
  try {
    return await pool.connect();
  } catch (error) {
    await pool.close().catch(() => undefined);
    throw mapMssqlError(error);
  }
}

async function fetchRows(
  pool: ConnectionPool,
  sql: string,
  params: Record<string, string> = {},
): Promise<Row[]> {
  const request = pool.request();
  for (const [name, value] of Object.entries(params)) request.input(name, value);
  const result = await request.query(sql);
  return result.recordset ?? [];
}

async function readServerVersion(pool: ConnectionPool): Promise<string | null> {
  const rows = await fetchRows(pool, VERSION_SQL);
  return nullableText(rows[0]?.v);
}

export function readColumn(
  row: Row,
  primaryKey: Set<string>,
  uniqueColumns: Set<string>,
): DbColumnInfo {
  const name = text(row.COLUMN_NAME);
  return {
    name,
    dataType: text(row.DATA_TYPE),
    nullable: text(row.IS_NULLABLE) === 'YES',
    defaultValue: nullableText(row.COLUMN_DEFAULT),
    primaryKey: primaryKey.has(name),
    unique: uniqueColumns.has(name),
    autoIncrement: Number(row.is_identity) === 1,
    comment: commentText(row.column_comment),
  };
}

export function groupIndexes(rows: Row[]): { indexes: DbIndexInfo[]; uniqueColumns: Set<string> } {
  const byName = new Map<string, DbIndexInfo>();
  for (const row of rows) {
    const name = text(row.index_name);
    const column = text(row.column_name);
    const unique = Boolean(row.is_unique);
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

export function groupForeignKeys(rows: Row[]): DbForeignKeyInfo[] {
  const byName = new Map<string, DbForeignKeyInfo>();
  for (const row of rows) {
    const name = text(row.constraint_name);
    const column = text(row.column_name);
    const referencesTable = text(row.references_table);
    const referencesColumn = text(row.references_column);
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

export function readResult(
  result: IResult<Row>,
  maxRows: number,
  durationMs: number,
): SqlRunResult {
  const recordset = result.recordset;
  const rawColumns = recordset?.columns as unknown as
    MssqlColumnMeta[] | Record<string, MssqlColumnMeta> | undefined;
  const columnList: MssqlColumnMeta[] = Array.isArray(rawColumns)
    ? rawColumns
    : Object.values(rawColumns ?? {});
  const columns = columnList.map((column) => {
    const dataType = column.type?.name ?? 'unknown';
    return { name: column.name ?? '', dataType, kind: kindFromType(dataType) };
  });
  const rawRows = (recordset ?? []) as Array<Row | unknown[]>;
  const cells: DbCell[][] = rawRows.map((row) =>
    Array.isArray(row) ? row.map(toDbCell) : Object.values(row).map(toDbCell),
  );
  const limited = sliceRows(cells, maxRows);
  return {
    columns,
    rows: limited.rows,
    rowCount: rawRows.length,
    affectedRows: null,
    truncated: limited.truncated,
    durationMs,
  };
}

export class MssqlDriver implements SqlDriver {
  private readonly config: SqlConnectionConfig;

  constructor(config: SqlConnectionConfig) {
    this.config = config;
  }

  async test(): Promise<{ serverVersion: string | null }> {
    const pool = await connectPool(this.config, testDatabase(this.config.database));
    try {
      return { serverVersion: await readServerVersion(pool) };
    } catch (error) {
      throw mapMssqlError(error);
    } finally {
      await pool.close().catch(() => undefined);
    }
  }

  async openAdmin(): Promise<SqlAdmin> {
    const pool = await connectPool(this.config, MAINTENANCE_DATABASE);
    return {
      listDatabases: async () => {
        try {
          const rows = await fetchRows(pool, LIST_DATABASES_SQL);
          return {
            names: rows.map((row) => text(row.name)).filter((name) => name.length > 0),
            serverVersion: await readServerVersion(pool),
          };
        } catch (error) {
          throw mapMssqlError(error);
        }
      },
      createDatabase: async (name) => {
        await this.runAdminStatement(pool, `CREATE DATABASE ${quoteIdentifier(name, 'mssql')}`);
      },
      dropDatabase: async (name) => {
        await dropMssqlDatabase(pool, name);
      },
      close: async () => {
        await pool.close().catch(() => undefined);
      },
    };
  }

  async listTables(database: string): Promise<DbTableInfo[]> {
    return this.withPool(database, async (pool) => {
      const rows = await fetchRows(pool, LIST_TABLES_SQL);
      return rows.map((row) => ({
        schema: nullableText(row.TABLE_SCHEMA),
        name: text(row.TABLE_NAME),
        kind: text(row.TABLE_TYPE) === 'VIEW' ? 'view' : 'table',
      }));
    });
  }

  async describeTable(
    database: string,
    table: { schema: string | null; name: string },
  ): Promise<DbTableDescription> {
    const schema = table.schema ?? 'dbo';
    return this.withPool(database, async (pool) => {
      const params = { schema, table: table.name };
      const tableRows = await fetchRows(pool, TABLE_INFO_SQL, params);
      const columnRows = await fetchRows(pool, COLUMNS_SQL, params);
      const primaryKeyRows = await fetchRows(pool, PRIMARY_KEY_SQL, params);
      const indexRows = await fetchRows(pool, MSSQL_INDEXES_SQL, params);
      const foreignKeyRows = await fetchRows(pool, FOREIGN_KEYS_SQL, params);

      const { indexes, uniqueColumns } = groupIndexes(indexRows);
      const primaryKey = new Set(primaryKeyRows.map((row) => text(row.COLUMN_NAME)));
      const tableInfo = tableRows[0];
      return {
        schema,
        name: table.name,
        kind: text(tableInfo?.TABLE_TYPE) === 'VIEW' ? 'view' : 'table',
        comment: commentText(tableInfo?.comment),
        columns: columnRows.map((row) => readColumn(row, primaryKey, uniqueColumns)),
        indexes,
        foreignKeys: groupForeignKeys(foreignKeyRows),
      };
    });
  }

  async openSession(database: string): Promise<SqlSession> {
    const pool = (await connectPool(this.config, database, true)) as RequestOverridesPool;
    let current: Request | null = null;
    return {
      run: async (sql, options) => {
        const request = pool.request(requestOverrides(options.timeoutMs)) as SessionRequest;
        request.arrayRowMode = true;
        current = request;
        const startedAt = Date.now();
        try {
          const result = await request.query(sql);
          const durationMs = Date.now() - startedAt;
          const recordset = result.recordset;
          const rawColumns = recordset?.columns;
          const hasColumns = Array.isArray(rawColumns)
            ? rawColumns.length > 0
            : rawColumns !== undefined && Object.keys(rawColumns).length > 0;
          if (recordset !== undefined && hasColumns) {
            return readResult(result, options.maxRows, durationMs);
          }
          const [affected] = result.rowsAffected ?? [];
          return {
            columns: null,
            rows: null,
            rowCount: null,
            affectedRows: affected ?? null,
            truncated: false,
            durationMs,
          };
        } catch (error) {
          throw mapMssqlError(error);
        } finally {
          if (current === request) current = null;
        }
      },
      cancel: async () => {
        current?.cancel();
      },
      close: async () => {
        await pool.close().catch(() => undefined);
      },
    };
  }

  close(): Promise<void> {
    // Pools are created per call and closed before returning, so nothing is held.
    return Promise.resolve();
  }

  private async runAdminStatement(pool: ConnectionPool, sql: string): Promise<void> {
    await runPoolStatement(pool, sql);
  }

  private async withPool<T>(
    database: string,
    work: (pool: ConnectionPool) => Promise<T>,
  ): Promise<T> {
    const pool = await connectPool(this.config, database);
    try {
      return await work(pool);
    } catch (error) {
      throw mapMssqlError(error);
    } finally {
      await pool.close().catch(() => undefined);
    }
  }
}
