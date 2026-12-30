import type { SqlDialect } from './dialect.js';
import type { DbCell, DbCellKind } from './values.js';

export interface SqlConnectionConfig {
  kind: SqlDialect;
  host: string;
  port: number;
  username: string;
  password: string;
  /** Target database for sessions; `null` means the driver's maintenance database. */
  database: string | null;
  ssl: boolean;
  allowSelfSigned: boolean;
}

export interface SqlColumnMeta {
  name: string;
  dataType: string;
  kind?: DbCellKind;
}

export interface SqlRunOptions {
  maxRows: number;
  timeoutMs: number;
}

/** One page of rows read from a result set. */
export interface SqlCursorPage {
  rows: DbCell[][];
  /** True while rows remain unread on the server. */
  hasMore: boolean;
  /** Total rows once the end of the result set is known, otherwise null. */
  rowCount: number | null;
  durationMs: number;
}

/** A server-side cursor left open after the first page of a result set. */
export interface SqlCursor {
  fetch(maxRows: number, timeoutMs: number): Promise<SqlCursorPage>;
  close(): Promise<void>;
}

/** Result of running one statement: columns, first page and an optional open cursor. */
export interface SqlStatementHandle {
  /** Null for commands without a result set (INSERT/UPDATE/DDL). */
  columns: SqlColumnMeta[] | null;
  /** First page already fetched, or null when the statement has no result set. */
  firstPage: SqlCursorPage | null;
  affectedRows: number | null;
  durationMs: number;
  /** Present only when `firstPage?.hasMore === true`. */
  cursor: SqlCursor | null;
}

export interface SqlSession {
  runStatement(sql: string, options: SqlRunOptions): Promise<SqlStatementHandle>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

export interface SqlAdmin {
  listDatabases(): Promise<{ names: string[]; serverVersion: string | null }>;
  createDatabase(name: string): Promise<void>;
  dropDatabase(name: string): Promise<void>;
  close(): Promise<void>;
}

export interface SqlDriver {
  test(): Promise<{ serverVersion: string | null }>;
  openAdmin(): Promise<SqlAdmin>;
  listTables(database: string): Promise<DbTableInfo[]>;
  describeTable(
    database: string,
    table: { schema: string | null; name: string },
  ): Promise<DbTableDescription>;
  openSession(database: string): Promise<SqlSession>;
  close(): Promise<void>;
}

export interface DbTableInfo {
  schema: string | null;
  name: string;
  kind: 'table' | 'view';
}

export interface DbColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
  unique: boolean;
  autoIncrement: boolean;
  comment: string | null;
}

export interface DbIndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
}

export interface DbForeignKeyInfo {
  columns: string[];
  referencesTable: string;
  referencesColumns: string[];
}

export interface DbTableDescription {
  schema: string | null;
  name: string;
  kind: 'table' | 'view';
  comment: string | null;
  columns: DbColumnInfo[];
  indexes: DbIndexInfo[];
  foreignKeys: DbForeignKeyInfo[];
}
