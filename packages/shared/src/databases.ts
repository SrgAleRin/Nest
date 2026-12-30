import { z } from 'zod';

export const DbKindSchema = z.enum(['postgres', 'mysql', 'mssql']);
export type DbKind = z.infer<typeof DbKindSchema>;

export const DbConnectionSaveSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(120),
  kind: DbKindSchema,
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  username: z.string().trim().min(1).max(128),
  /** Omitted keeps the stored secret; `null` clears it. */
  password: z.string().max(1024).nullable().optional(),
  // An empty or whitespace-only name means "no default database", while an
  // omitted field stays `undefined` so the stored value is kept: `.optional()`
  // sits after `.transform()` so the key remains optional in the output type.
  defaultDatabase: z
    .string()
    .trim()
    .max(128)
    .nullable()
    .transform((value) => (value === null || value.length === 0 ? null : value))
    .optional(),
  ssl: z.boolean().optional(),
  allowSelfSigned: z.boolean().optional(),
  readOnly: z.boolean().optional(),
});
export type DbConnectionSaveInput = z.infer<typeof DbConnectionSaveSchema>;

export const DbConnectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: DbKindSchema,
  host: z.string(),
  port: z.number().int(),
  username: z.string(),
  defaultDatabase: z.string().nullable(),
  ssl: z.boolean(),
  allowSelfSigned: z.boolean(),
  readOnly: z.boolean(),
  hasSecret: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DbConnection = z.infer<typeof DbConnectionSchema>;

export const DbDatabaseSchema = z.object({ name: z.string(), isDefault: z.boolean() });
export type DbDatabase = z.infer<typeof DbDatabaseSchema>;

export const DbDatabasesResultSchema = z.object({
  databases: z.array(DbDatabaseSchema),
  serverVersion: z.string().nullable(),
  fetchedAt: z.string(),
  fromCache: z.boolean(),
  refreshing: z.boolean(),
  error: z.string().nullable(),
});
export type DbDatabasesResult = z.infer<typeof DbDatabasesResultSchema>;

export const DbTableSchema = z.object({
  schema: z.string().nullable(),
  name: z.string(),
  kind: z.enum(['table', 'view']),
});
export type DbTable = z.infer<typeof DbTableSchema>;

export const DbTablesResultSchema = z.object({
  tables: z.array(DbTableSchema),
  fetchedAt: z.string(),
  fromCache: z.boolean(),
  refreshing: z.boolean(),
  error: z.string().nullable(),
});
export type DbTablesResult = z.infer<typeof DbTablesResultSchema>;

export const DbColumnSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  nullable: z.boolean(),
  defaultValue: z.string().nullable(),
  primaryKey: z.boolean(),
  unique: z.boolean(),
  autoIncrement: z.boolean(),
  comment: z.string().nullable(),
});
export type DbColumn = z.infer<typeof DbColumnSchema>;

export const DbIndexSchema = z.object({
  name: z.string(),
  columns: z.array(z.string()),
  unique: z.boolean(),
});
export type DbIndex = z.infer<typeof DbIndexSchema>;

export const DbForeignKeySchema = z.object({
  columns: z.array(z.string()),
  referencesTable: z.string(),
  referencesColumns: z.array(z.string()),
});
export type DbForeignKey = z.infer<typeof DbForeignKeySchema>;

export const DbTableDescriptionSchema = z.object({
  schema: z.string().nullable(),
  name: z.string(),
  kind: z.enum(['table', 'view']),
  comment: z.string().nullable(),
  columns: z.array(DbColumnSchema),
  indexes: z.array(DbIndexSchema),
  foreignKeys: z.array(DbForeignKeySchema),
});
export type DbTableDescription = z.infer<typeof DbTableDescriptionSchema>;

export const DbCellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type DbCell = z.infer<typeof DbCellSchema>;

export const DbCellKindSchema = z.enum(['text', 'number', 'boolean', 'json', 'bytes', 'time']);
export type DbCellKind = z.infer<typeof DbCellKindSchema>;

export const DbColumnMetaSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  kind: DbCellKindSchema.optional(),
});
export type DbColumnMeta = z.infer<typeof DbColumnMetaSchema>;

export const DbStatementErrorSchema = z.object({
  message: z.string(),
  code: z.string().nullable(),
  position: z.number().int().nullable(),
  line: z.number().int().nullable(),
  column: z.number().int().nullable(),
  detail: z.string().nullable(),
  hint: z.string().nullable(),
});
export type DbStatementError = z.infer<typeof DbStatementErrorSchema>;

export const DbStatementResultSchema = z.object({
  index: z.number().int().nonnegative(),
  sql: z.string(),
  status: z.enum(['ok', 'error']),
  columns: z.array(DbColumnMetaSchema).nullable(),
  rows: z.array(z.array(DbCellSchema)).nullable(),
  rowCount: z.number().int().nonnegative().nullable(),
  affectedRows: z.number().int().nonnegative().nullable(),
  durationMs: z.number().nonnegative(),
  truncated: z.boolean(),
  /** More rows exist on the server than the rows loaded into this statement. */
  hasMore: z.boolean(),
  /** Open server cursor for `db.cursor.fetch`, or null when closed or exhausted. */
  cursorId: z.string().nullable(),
  error: DbStatementErrorSchema.nullable(),
});
export type DbStatementResult = z.infer<typeof DbStatementResultSchema>;

export const DbCursorFetchResultSchema = z.object({
  cursorId: z.string(),
  rows: z.array(z.array(DbCellSchema)),
  hasMore: z.boolean(),
  /** Rows loaded through this cursor so far, the first page included. */
  totalLoaded: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
});
export type DbCursorFetchResult = z.infer<typeof DbCursorFetchResultSchema>;

export const DbSessionStateSchema = z.enum(['idle', 'running', 'closed']);
export type DbSessionState = z.infer<typeof DbSessionStateSchema>;

export const DbSessionSummarySchema = z.object({
  sessionId: z.string(),
  tabId: z.string(),
  connectionId: z.string(),
  database: z.string(),
  state: DbSessionStateSchema,
  activeQueryId: z.string().nullable(),
  /** ISO start time of the running query, or null when idle. */
  activeQueryStartedAt: z.string().nullable(),
  startedAt: z.string(),
  lastActivityAt: z.string(),
  /** The last finished result was not read through db.sessions.lastResult yet. */
  hasUnreadResult: z.boolean(),
  hasOpenCursor: z.boolean(),
});
export type DbSessionSummary = z.infer<typeof DbSessionSummarySchema>;

export const DbDraftSchema = z.object({ sql: z.string().nullable() });
export type DbDraft = z.infer<typeof DbDraftSchema>;

export const DbQueryResultSchema = z.object({
  queryId: z.string(),
  results: z.array(DbStatementResultSchema),
  totalMs: z.number().nonnegative(),
});
export type DbQueryResult = z.infer<typeof DbQueryResultSchema>;
