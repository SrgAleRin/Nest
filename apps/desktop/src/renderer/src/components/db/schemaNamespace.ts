import type { DbTable } from '@nest/shared';
import type { SQLNamespace } from '@codemirror/lang-sql';

/**
 * Cache key of one table description in `dbMetaCache`. The shape matches the
 * main process describe cache, so `(null, 'a.b')` and `('a', 'b')` never collide.
 */
export function tableDescriptionCacheKey(
  connectionId: string,
  database: string,
  schema: string | null,
  table: string,
): string {
  return `describe:${connectionId}:${database}:${JSON.stringify([schema, table])}`;
}

/** Cache-key prefix of every Describe entry of one connection. */
export function describePrefix(connectionId: string): string {
  return `describe:${connectionId}:`;
}

/**
 * Turns the cached table list into the completion namespace the SQL language
 * reads: flat tables live at the root, schema-qualified ones under their schema.
 */
export function buildSqlNamespace(
  tables: readonly DbTable[],
  columnsFor: (table: DbTable) => readonly string[],
): SQLNamespace {
  const root: Record<string, SQLNamespace> = {};
  for (const table of tables) {
    const columns = [...columnsFor(table)];
    if (table.schema === null || table.schema === '') {
      root[table.name] = columns;
      continue;
    }
    const existing = root[table.schema];
    const bucket: Record<string, SQLNamespace> =
      existing !== undefined && !Array.isArray(existing)
        ? (existing as Record<string, SQLNamespace>)
        : {};
    bucket[table.name] = columns;
    root[table.schema] = bucket;
  }
  return root as SQLNamespace;
}
