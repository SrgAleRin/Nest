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

export interface SqlRunResult {
  columns: SqlColumnMeta[] | null;
  rows: DbCell[][] | null;
  rowCount: number | null;
  affectedRows: number | null;
  truncated: boolean;
  durationMs: number;
}

export interface SqlRunOptions {
  maxRows: number;
  timeoutMs: number;
}

export interface SqlSession {
  run(sql: string, options: SqlRunOptions): Promise<SqlRunResult>;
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
