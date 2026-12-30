import type { Client, Pool, PoolConfig, QueryArrayConfig } from 'pg';
import {
  DbDriverError,
  errorFieldNumber,
  errorFieldText,
  errorFields,
  errorMessage,
} from './errors.js';
import { quoteIdentifier } from './identifier.js';
import { openPgPortal, pgTypeName } from './pgCursor.js';
import type { PgPortalCursor, PgTypeParsers } from './pgCursor.js';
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
  SqlCursor,
  SqlCursorPage,
  SqlDriver,
  SqlSession,
  SqlStatementHandle,
} from './types.js';

export { pgTypeName } from './pgCursor.js';

const MAINTENANCE_DATABASE = 'postgres';
const FALLBACK_DATABASE = 'template1';
const DEFAULT_SCHEMA = 'public';
const CONNECT_TIMEOUT_MS = 5000;

const LIST_DATABASES_SQL =
  'SELECT datname FROM pg_database WHERE datistemplate = false AND datallowconn ORDER BY 1';
const SERVER_VERSION_SQL = 'SHOW server_version';
const LIST_TABLES_SQL = `SELECT table_schema, table_name, table_type
   FROM information_schema.tables
  WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
  ORDER BY table_schema, table_name`;
const TABLE_INFO_SQL = `SELECT t.table_type,
       pg_catalog.obj_description(cls.oid, 'pg_class') AS comment
  FROM information_schema.tables t
  LEFT JOIN pg_catalog.pg_class cls
         ON cls.relname = t.table_name
        AND cls.relnamespace = (
              SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = t.table_schema
            )
 WHERE t.table_schema = $1 AND t.table_name = $2`;
const COLUMNS_SQL = `SELECT c.column_name,
       c.data_type,
       c.is_nullable,
       c.column_default,
       c.is_identity,
       COALESCE(
         des.description,
         pg_catalog.col_description(cls.oid, c.ordinal_position)
       ) AS comment
  FROM information_schema.columns c
  LEFT JOIN pg_catalog.pg_class cls
         ON cls.relname = c.table_name
        AND cls.relnamespace = (
              SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = c.table_schema
            )
  LEFT JOIN pg_catalog.pg_description des
         ON des.objoid = cls.oid AND des.objsubid = c.ordinal_position
 WHERE c.table_schema = $1 AND c.table_name = $2
 ORDER BY c.ordinal_position`;
const PRIMARY_KEY_SQL = `SELECT kcu.column_name
  FROM information_schema.table_constraints tc
  JOIN information_schema.key_column_usage kcu
    ON kcu.constraint_name = tc.constraint_name
   AND kcu.table_schema = tc.table_schema
   AND kcu.table_name = tc.table_name
 WHERE tc.constraint_type = 'PRIMARY KEY'
   AND tc.table_schema = $1
   AND tc.table_name = $2`;
const UNIQUE_COLUMNS_SQL = `SELECT kcu.column_name
  FROM information_schema.table_constraints tc
  JOIN information_schema.key_column_usage kcu
    ON kcu.constraint_name = tc.constraint_name
   AND kcu.table_schema = tc.table_schema
   AND kcu.table_name = tc.table_name
 WHERE tc.constraint_type = 'UNIQUE'
   AND tc.table_schema = $1
   AND tc.table_name = $2
   AND NOT EXISTS (
         SELECT 1
           FROM information_schema.key_column_usage k2
          WHERE k2.constraint_schema = tc.constraint_schema
            AND k2.constraint_name = tc.constraint_name
            AND k2.column_name <> kcu.column_name
       )`;
const INDEXES_SQL = `SELECT indexname, indexdef
  FROM pg_indexes
 WHERE schemaname = $1 AND tablename = $2
 ORDER BY indexname`;
export const FOREIGN_KEYS_SQL = `SELECT tc.constraint_name,
       kcu.column_name,
       CASE WHEN rkcu.table_schema = tc.table_schema THEN rkcu.table_name ELSE rkcu.table_schema || '.' || rkcu.table_name END AS references_table,
       rkcu.column_name AS references_column
  FROM information_schema.table_constraints tc
  JOIN information_schema.referential_constraints rc
    ON rc.constraint_name = tc.constraint_name
   AND rc.constraint_schema = tc.constraint_schema
  JOIN information_schema.key_column_usage kcu
    ON kcu.constraint_name = tc.constraint_name
   AND kcu.constraint_schema = tc.constraint_schema
   AND kcu.table_schema = tc.table_schema
   AND kcu.table_name = tc.table_name
  JOIN information_schema.key_column_usage rkcu
    ON rkcu.constraint_name = rc.unique_constraint_name
   AND rkcu.constraint_schema = rc.unique_constraint_schema
   AND rkcu.ordinal_position = kcu.position_in_unique_constraint
 WHERE tc.constraint_type = 'FOREIGN KEY'
   AND tc.table_schema = $1
   AND tc.table_name = $2
 ORDER BY tc.constraint_name, kcu.ordinal_position`;

type PgModule = typeof import('pg');
type PgModuleWithDefault = PgModule & { default?: PgModule };

let pgPromise: Promise<PgModule> | null = null;

/** Type parsers that keep dates, times, timestamps and json/jsonb as the strings the server sent. */
const IDENTITY_TYPE_OIDS: readonly number[] = [114, 1082, 1114, 1083, 1266, 1184, 3802];

/** Registers identity string parsers so `pg` does not turn dates, times and json/jsonb into JS values. */
export function applyPgTypeParsers(types: {
  setTypeParser(oid: number, parser: (value: string) => unknown): unknown;
}): void {
  for (const oid of IDENTITY_TYPE_OIDS) types.setTypeParser(oid, (value) => value);
}

/** Loads `pg` on first use, so the main bundle does not require it at start-up. */
function loadPg(): Promise<PgModule> {
  if (pgPromise === null) {
    pgPromise = import('pg')
      .then((mod) => {
        const withDefault = mod as PgModuleWithDefault;
        const pg = withDefault.default ?? mod;
        applyPgTypeParsers(pg.types);
        return pg;
      })
      .catch((error: unknown) => {
        pgPromise = null;
        throw error;
      });
  }
  return pgPromise;
}

export type PgColumnRow = {
  column_name: string;
  data_type: string;
  is_nullable: string;
  column_default: string | null;
  is_identity?: string | null;
  comment: string | null;
};

type PgTableInfoRow = { table_type: string; comment: string | null };
export type PgIndexRow = { indexname: string; indexdef: string };
export type PgForeignKeyRow = {
  constraint_name: string;
  column_name: string;
  references_table: string;
  references_column: string;
};

export function mapPgError(error: unknown): DbDriverError {
  if (error instanceof DbDriverError) return error;
  const fields = errorFields(error);
  return new DbDriverError(errorMessage(error), {
    code: errorFieldText(fields.code),
    position: errorFieldNumber(fields.position),
    detail: errorFieldText(fields.detail),
    hint: errorFieldText(fields.hint),
  });
}

function sslOption(config: SqlConnectionConfig): PoolConfig['ssl'] {
  if (!config.ssl) return undefined;
  return { rejectUnauthorized: !config.allowSelfSigned };
}

function poolConfig(config: SqlConnectionConfig, database: string): PoolConfig {
  return {
    host: config.host,
    port: config.port,
    user: config.username,
    password: config.password,
    database,
    ssl: sslOption(config),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  };
}

/** The databases `test` tries, in order, with duplicates removed. */
export function testDatabases(configured: string | null): string[] {
  if (configured !== null && configured.length > 0) return [configured];
  return [...new Set([MAINTENANCE_DATABASE, FALLBACK_DATABASE])];
}

/**
 * The databases the admin pool tries, in order, with duplicates removed. Maintenance
 * databases stay first, so dropping the configured database never fails on a self-connection,
 * while a restricted role that only has CONNECT on its own database still works.
 */
export function adminDatabases(configured: string | null): string[] {
  if (configured === null || configured.length === 0) {
    return [...new Set([MAINTENANCE_DATABASE, FALLBACK_DATABASE])];
  }
  return [...new Set([MAINTENANCE_DATABASE, FALLBACK_DATABASE, configured])];
}

/** A pool that reports idle-client errors instead of taking the process down with them. */
function createPool(pg: PgModule, config: PoolConfig): Pool {
  const pool = new pg.Pool(config);
  pool.on('error', () => undefined);
  return pool;
}

export function parseIndexColumns(indexdef: string): string[] {
  // The column list is the first balanced parenthesised group; an INCLUDE (...)
  // or a partial-index WHERE (...) that follows it is not part of the columns.
  const open = indexdef.indexOf('(');
  if (open === -1) return [];
  const parts: string[] = [];
  let depth = 0;
  let start = open + 1;
  let closed = false;
  for (let i = open; i < indexdef.length; i += 1) {
    const ch = indexdef[i];
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        parts.push(indexdef.slice(start, i));
        closed = true;
        break;
      }
      continue;
    }
    if (ch === ',' && depth === 1) {
      parts.push(indexdef.slice(start, i));
      start = i + 1;
    }
  }
  if (!closed) return [];
  return parts
    .map((part) =>
      part
        .trim()
        .replace(/\s+(?:DESC|ASC)$/i, '')
        .replaceAll('"', '')
        .trim(),
    )
    .filter((part) => part.length > 0);
}

export function readIndex(row: PgIndexRow): DbIndexInfo {
  return {
    name: row.indexname,
    columns: parseIndexColumns(row.indexdef),
    unique: row.indexdef.trimStart().startsWith('CREATE UNIQUE'),
  };
}

export function readColumn(
  row: PgColumnRow,
  primaryKey: Set<string>,
  uniqueColumns: Set<string>,
): DbColumnInfo {
  return {
    name: row.column_name,
    dataType: row.data_type,
    nullable: row.is_nullable === 'YES',
    defaultValue: row.column_default,
    primaryKey: primaryKey.has(row.column_name),
    unique: uniqueColumns.has(row.column_name),
    autoIncrement: row.is_identity === 'YES' || (row.column_default ?? '').startsWith('nextval('),
    comment: row.comment,
  };
}

export function groupForeignKeys(rows: PgForeignKeyRow[]): DbForeignKeyInfo[] {
  const byConstraint = new Map<string, DbForeignKeyInfo>();
  for (const row of rows) {
    const existing = byConstraint.get(row.constraint_name);
    if (existing === undefined) {
      byConstraint.set(row.constraint_name, {
        columns: [row.column_name],
        referencesTable: row.references_table,
        referencesColumns: [row.references_column],
      });
      continue;
    }
    existing.columns.push(row.column_name);
    existing.referencesColumns.push(row.references_column);
  }
  return [...byConstraint.values()];
}

function readServerVersion(pool: Pool): Promise<string | null> {
  return pool.query<{ server_version?: string | null }>(SERVER_VERSION_SQL).then((result) => {
    const value = result.rows[0]?.server_version;
    return value === undefined || value === null ? null : String(value);
  });
}

async function runAdminStatement(pool: Pool, sql: string): Promise<void> {
  try {
    await pool.query(sql);
  } catch (error) {
    throw mapPgError(error);
  }
}

/** Per-statement query config: array rows plus the driver-side safety timeout. */
export function statementQueryConfig(
  sql: string,
  timeoutMs: number,
): QueryArrayConfig & { query_timeout: number } {
  return { text: sql, rowMode: 'array', query_timeout: Math.max(1, Math.round(timeoutMs)) };
}

/** Statements that run prepared, so a portal can page their rows on the server. */
const PORTAL_KEYWORDS = new Set([
  'SELECT',
  'WITH',
  'VALUES',
  'TABLE',
  'SHOW',
  'EXPLAIN',
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'CALL',
  'FETCH',
  'MOVE',
  'EXECUTE',
  'DESCRIBE',
]);

function isSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

/** The first word after whitespace, comments and opening parentheses, upper-cased. */
function leadingKeyword(sql: string): string | null {
  const length = sql.length;
  let i = 0;
  while (i < length) {
    const ch = sql.charAt(i);
    if (isSpace(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && sql.charAt(i + 1) === '-') {
      const newline = sql.indexOf('\n', i + 2);
      if (newline === -1) return null;
      i = newline + 1;
      continue;
    }
    if (ch === '/' && sql.charAt(i + 1) === '*') {
      // PostgreSQL block comments nest: `/*` opens, `*/` closes, only depth 0 ends it.
      let depth = 1;
      let j = i + 2;
      while (j < length && depth > 0) {
        const current = sql.charAt(j);
        const next = sql.charAt(j + 1);
        if (current === '/' && next === '*') {
          depth += 1;
          j += 2;
          continue;
        }
        if (current === '*' && next === '/') {
          depth -= 1;
          j += 2;
          continue;
        }
        j += 1;
      }
      if (depth > 0) return null;
      i = j;
      continue;
    }
    if (ch === '(') {
      i += 1;
      continue;
    }
    break;
  }
  const match = /^[A-Za-z]+/.exec(sql.slice(i));
  const word = match?.[0];
  return word === undefined ? null : word.toUpperCase();
}

/**
 * Whether a statement should run through an extended-protocol portal. Anything else (SET,
 * transaction control, DDL, VACUUM, COPY, LISTEN ...) stays on Simple Query, which avoids the
 * whole family of "cannot run inside the extended query protocol" errors.
 */
export function usesPortal(sql: string): boolean {
  const keyword = leadingKeyword(sql);
  return keyword !== null && PORTAL_KEYWORDS.has(keyword);
}

/** Hard bound on closing a portal while tearing a session down. */
const PORTAL_CLOSE_GUARD_MS = 500;

/** Closes a cursor without letting a wedged server hold the session shutdown. */
async function closePortalQuietly(portal: PgPortalCursor): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, PORTAL_CLOSE_GUARD_MS);
  });
  try {
    await Promise.race([portal.close().catch(() => undefined), guard]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class PostgresDriver implements SqlDriver {
  private readonly config: SqlConnectionConfig;

  constructor(config: SqlConnectionConfig) {
    this.config = config;
  }

  async test(): Promise<{ serverVersion: string | null }> {
    const pg = await loadPg();
    let firstFailure: unknown = null;
    for (const database of testDatabases(this.config.database)) {
      const pool = createPool(pg, poolConfig(this.config, database));
      try {
        return { serverVersion: await readServerVersion(pool) };
      } catch (error) {
        if (firstFailure === null) firstFailure = error;
      } finally {
        await pool.end().catch(() => undefined);
      }
    }
    throw mapPgError(firstFailure);
  }

  async openAdmin(): Promise<SqlAdmin> {
    const pg = await loadPg();
    const pool = await this.openAdminPool(pg);
    return {
      listDatabases: async () => {
        try {
          const databases = await pool.query<{ datname: string }>(LIST_DATABASES_SQL);
          const version = await pool.query<{ server_version?: string }>(SERVER_VERSION_SQL);
          return {
            names: databases.rows.map((row) => row.datname),
            serverVersion: version.rows[0]?.server_version ?? null,
          };
        } catch (error) {
          throw mapPgError(error);
        }
      },
      createDatabase: async (name) => {
        await runAdminStatement(pool, `CREATE DATABASE ${quoteIdentifier(name, 'postgres')}`);
      },
      dropDatabase: async (name) => {
        await runAdminStatement(pool, `DROP DATABASE ${quoteIdentifier(name, 'postgres')}`);
      },
      close: async () => {
        await pool.end().catch(() => undefined);
      },
    };
  }

  /** Opens a pool on `postgres`, falling back to `template1` and the configured database. */
  private async openAdminPool(pg: PgModule): Promise<Pool> {
    let firstFailure: unknown = null;
    for (const database of adminDatabases(this.config.database)) {
      const pool = createPool(pg, poolConfig(this.config, database));
      try {
        await pool.query('SELECT 1');
        return pool;
      } catch (error) {
        if (firstFailure === null) firstFailure = error;
        await pool.end().catch(() => undefined);
      }
    }
    throw mapPgError(firstFailure);
  }

  async listTables(database: string): Promise<DbTableInfo[]> {
    await loadPg();
    return this.withPool(database, async (pool) => {
      const result = await pool.query<{
        table_schema: string;
        table_name: string;
        table_type: string;
      }>(LIST_TABLES_SQL);
      return result.rows.map((row) => ({
        schema: row.table_schema,
        name: row.table_name,
        kind: row.table_type === 'VIEW' ? 'view' : 'table',
      }));
    });
  }

  async describeTable(
    database: string,
    table: { schema: string | null; name: string },
  ): Promise<DbTableDescription> {
    const schema = table.schema ?? DEFAULT_SCHEMA;
    await loadPg();
    return this.withPool(database, async (pool) => {
      const params = [schema, table.name];
      const tableRows = await pool.query<PgTableInfoRow>(TABLE_INFO_SQL, params);
      const columnRows = await pool.query<PgColumnRow>(COLUMNS_SQL, params);
      const primaryKeyRows = await pool.query<{ column_name: string }>(PRIMARY_KEY_SQL, params);
      const uniqueRows = await pool.query<{ column_name: string }>(UNIQUE_COLUMNS_SQL, params);
      const indexRows = await pool.query<PgIndexRow>(INDEXES_SQL, params);
      const foreignKeyRows = await pool.query<PgForeignKeyRow>(FOREIGN_KEYS_SQL, params);

      const indexes = indexRows.rows.map(readIndex);
      const primaryKey = new Set(primaryKeyRows.rows.map((row) => row.column_name));
      const uniqueColumns = new Set(uniqueRows.rows.map((row) => row.column_name));
      for (const index of indexes) {
        if (!index.unique || index.columns.length !== 1) continue;
        const [column] = index.columns;
        if (column !== undefined) uniqueColumns.add(column);
      }
      const tableInfo = tableRows.rows[0];
      return {
        schema,
        name: table.name,
        kind: tableInfo?.table_type === 'VIEW' ? 'view' : 'table',
        comment: tableInfo?.comment ?? null,
        columns: columnRows.rows.map((row) => readColumn(row, primaryKey, uniqueColumns)),
        indexes,
        foreignKeys: groupForeignKeys(foreignKeyRows.rows),
      };
    });
  }

  async openSession(database: string): Promise<SqlSession> {
    const pg = await loadPg();
    const target = database ?? MAINTENANCE_DATABASE;
    const client = new pg.Client(poolConfig(this.config, target));
    client.on('error', () => undefined);
    let pid: number | null = null;
    try {
      await client.connect();
      const result = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      pid = result.rows[0]?.pid ?? null;
    } catch (error) {
      await client.end().catch(() => undefined);
      throw mapPgError(error);
    }
    return this.session(client, pid, target, pg.types);
  }

  close(): Promise<void> {
    // Pools and clients are created per call and closed before returning, so nothing is held.
    return Promise.resolve();
  }

  private session(
    client: Client,
    pid: number | null,
    database: string,
    pgTypes: PgTypeParsers,
  ): SqlSession {
    const config = this.config;
    let inFlight = false;
    let openCursor: PgPortalCursor | null = null;
    // A cursor keeps the session busy (and cancellable) until it reaches the end or is closed.
    const releaseCursor = (): void => {
      openCursor = null;
      inFlight = false;
    };
    return {
      runStatement: async (sql, options): Promise<SqlStatementHandle> => {
        const startedAt = Date.now();
        inFlight = true;
        if (usesPortal(sql)) {
          try {
            const started = await openPgPortal(
              client,
              sql,
              pgTypes,
              options.maxRows,
              options.timeoutMs,
            );
            const durationMs = Date.now() - startedAt;
            if (started.cursor === null) {
              releaseCursor();
              return {
                columns: started.columns,
                firstPage: started.firstPage,
                affectedRows: started.affectedRows,
                durationMs,
                cursor: null,
              };
            }
            const portal = started.cursor;
            openCursor = portal;
            const cursor: SqlCursor = {
              fetch: async (maxRows, timeoutMs) => {
                try {
                  const page: SqlCursorPage = await portal.fetch(maxRows, timeoutMs);
                  if (!page.hasMore) releaseCursor();
                  return page;
                } catch (error) {
                  releaseCursor();
                  throw mapPgError(error);
                }
              },
              close: async () => {
                try {
                  await portal.close();
                } catch (error) {
                  throw mapPgError(error);
                } finally {
                  releaseCursor();
                }
              },
            };
            return {
              columns: started.columns,
              firstPage: started.firstPage,
              affectedRows: started.affectedRows,
              durationMs,
              cursor,
            };
          } catch (error) {
            releaseCursor();
            throw mapPgError(error);
          }
        }
        try {
          const result = await client.query(statementQueryConfig(sql, options.timeoutMs));
          const durationMs = Date.now() - startedAt;
          if (result.fields.length === 0) {
            return {
              columns: null,
              firstPage: null,
              affectedRows: result.rowCount ?? null,
              durationMs,
              cursor: null,
            };
          }
          const columns = result.fields.map((field) => {
            const dataType = pgTypeName(field.dataTypeID);
            return { name: field.name, dataType, kind: kindFromType(dataType) };
          });
          const rows: DbCell[][] = result.rows.map((row) => row.map((cell) => toDbCell(cell)));
          return {
            columns,
            firstPage: { rows, hasMore: false, rowCount: rows.length, durationMs },
            affectedRows: null,
            durationMs,
            cursor: null,
          };
        } catch (error) {
          throw mapPgError(error);
        } finally {
          inFlight = false;
        }
      },
      cancel: async () => {
        if (!inFlight || pid === null) return;
        const pg = await loadPg();
        const killer = new pg.Client(poolConfig(config, database));
        killer.on('error', () => undefined);
        try {
          await killer.connect();
          await killer.query('SELECT pg_cancel_backend($1)', [pid]);
        } catch (error) {
          throw mapPgError(error);
        } finally {
          await killer.end().catch(() => undefined);
        }
      },
      close: async () => {
        const portal = openCursor;
        releaseCursor();
        if (portal !== null) await closePortalQuietly(portal);
        await client.end().catch(() => undefined);
      },
    };
  }

  /** Runs `work` against a pool for one database and always ends that pool. */
  private async withPool<T>(database: string, work: (pool: Pool) => Promise<T>): Promise<T> {
    const pg = await loadPg();
    const pool = createPool(pg, poolConfig(this.config, database));
    try {
      return await work(pool);
    } catch (error) {
      throw mapPgError(error);
    } finally {
      await pool.end().catch(() => undefined);
    }
  }
}
