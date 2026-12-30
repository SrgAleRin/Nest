import type { DbCell, DbColumnMeta, DbStatementError, DbStatementResult } from '@nest/shared';

export type CopyFormat = 'tsv' | 'csv' | 'json';

/** The rows a copy takes: the given subset (selection) or every loaded row. */
function columnsOf(result: DbStatementResult): DbColumnMeta[] {
  return result.columns ?? [];
}

function rowsOf(result: DbStatementResult, rows?: DbCell[][]): DbCell[][] {
  return rows ?? result.rows ?? [];
}

/** Plain text for one cell; NULL becomes an empty field. Strings are kept as they are. */
export function copyCellText(cell: DbCell | undefined): string {
  return cell === null || cell === undefined ? '' : String(cell);
}

/** Pretty-printed JSON for a json cell; invalid JSON and non-object/array values stay as they are. */
export function formatJsonCell(value: string): string {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object') return value;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return value;
  }
}

/** Tabs and line breaks inside a value collapse to one space, so the grid stays intact. */
function tsvField(text: string): string {
  return text.replace(/[\t\r\n]+/g, ' ');
}

function csvField(text: string): string {
  if (text === '') return '';
  if (![',', '"', '\r', '\n'].some((mark) => text.includes(mark))) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

export function resultToDelimited(
  result: DbStatementResult,
  format: 'tsv' | 'csv',
  rows?: DbCell[][],
): string {
  const columns = columnsOf(result);
  if (columns.length === 0) return '';
  const escape = format === 'tsv' ? tsvField : csvField;
  const separator = format === 'tsv' ? '\t' : ',';
  const newline = format === 'tsv' ? '\n' : '\r\n';
  const selected = rowsOf(result, rows);
  const lines = [
    columns.map((column) => escape(column.name)).join(separator),
    ...selected.map((row) =>
      columns.map((_column, index) => escape(copyCellText(row[index]))).join(separator),
    ),
  ];
  const loaded = result.rows?.length ?? selected.length;
  // TSV gets a trailing comment for a cut-off batch statement; CSV stays RFC 4180 and JSON stays valid JSON.
  // A paged result (hasMore) gets the leading notice below instead, never both.
  if (result.truncated && !result.hasMore && format === 'tsv') {
    lines.push(`-- first ${loaded} rows, result truncated`);
  }
  const body = lines.join(newline);
  // A whole-result TSV copy of a paged result notes up front that more rows exist on the server.
  if (format === 'tsv' && rows === undefined && result.hasMore) {
    const notice = `-- first ${result.rows?.length ?? 0} rows loaded, more rows available`;
    return `${notice}${newline}${body}`;
  }
  return body;
}

export function resultToJson(result: DbStatementResult, rows?: DbCell[][]): string {
  const columns = columnsOf(result);
  if (columns.length === 0) return '';
  const selected = rowsOf(result, rows);
  const records = selected.map((row) => {
    const record: Record<string, DbCell> = {};
    columns.forEach((column, index) => {
      const cell = row[index];
      record[column.name] = cell === undefined ? null : cell;
    });
    return record;
  });
  return JSON.stringify(records, null, 2);
}

export function copyResultText(
  result: DbStatementResult,
  format: CopyFormat,
  rows?: DbCell[][],
): string {
  if (format === 'json') return resultToJson(result, rows);
  return resultToDelimited(result, format, rows);
}

function present(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value !== '';
}

/** Plain-text block for a failed statement, ready to paste into a chat or an issue. */
export function copyErrorText(input: {
  error: DbStatementError;
  sql: string;
  connectionName: string;
  database: string;
}): string {
  const { error, sql, connectionName, database } = input;
  const lines: string[] = [`Query failed: ${error.message}`];
  if (present(error.code)) lines.push(`Code: ${error.code}`);
  const position = [error.line, error.column].filter(
    (part): part is number => part !== null && part !== undefined,
  );
  if (position.length > 0) lines.push(`Position: ${position.join(':')}`);
  if (present(error.detail)) lines.push(`Detail: ${error.detail}`);
  if (present(error.hint)) lines.push(`Hint: ${error.hint}`);
  if (present(sql)) {
    lines.push('Statement:', sql);
  }
  if (present(connectionName) && present(database)) {
    lines.push(`Connection: ${connectionName} · database ${database}`);
  } else if (present(connectionName)) {
    lines.push(`Connection: ${connectionName}`);
  } else if (present(database)) {
    lines.push(`Connection: database ${database}`);
  }
  return lines.join('\n');
}

/** "Copied 42 rows × 5 columns", singular-safe for one row/column. */
export function copySummary(input: { rows: number; columns: number; format?: CopyFormat }): string {
  const rows = `${input.rows} ${input.rows === 1 ? 'row' : 'rows'}`;
  const columns = `${input.columns} ${input.columns === 1 ? 'column' : 'columns'}`;
  const suffix = input.format ? ` as ${input.format.toUpperCase()}` : '';
  return `Copied ${rows} × ${columns}${suffix}`;
}
