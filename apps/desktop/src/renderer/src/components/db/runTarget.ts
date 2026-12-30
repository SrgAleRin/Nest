import { splitStatements, statementAt } from '@nest/shared';
import type { DbKind } from '@nest/shared';

/**
 * The SQL a Run press executes: the selection when there is one, else the
 * statement under the cursor, else the first statement when the cursor sits
 * before every statement. An empty result means there is nothing to run.
 */
export function resolveRunTarget(
  sql: string,
  selection: { from: number; to: number } | null,
  cursor: number,
  dialect: DbKind,
): string {
  if (selection !== null && selection.to > selection.from) {
    const selected = sql.slice(selection.from, selection.to).trim();
    if (selected !== '') return selected;
  }
  const range = statementAt(sql, cursor, dialect);
  if (range !== null) return range.text.trim();
  const first = splitStatements(sql, dialect)[0];
  if (first !== undefined) return first.text.trim();
  return sql.trim();
}

/**
 * Quotes a table name, and its schema when there is one, for the given dialect:
 * double quotes for postgres, backticks for mysql, brackets for mssql. Embedded
 * quote characters are doubled.
 */
export function qualifyTableName(kind: DbKind, schema: string | null, name: string): string {
  const parts = schema === null || schema === '' ? [name] : [schema, name];
  if (kind === 'mysql') return parts.map((part) => `\`${part.replace(/`/g, '``')}\``).join('.');
  if (kind === 'mssql') return parts.map((part) => `[${part.replace(/\]/g, ']]')}]`).join('.');
  return parts.map((part) => `"${part.replace(/"/g, '""')}"`).join('.');
}

const TOKEN_CHAR = /[A-Za-z0-9_$."]/;

/**
 * The `[from, to)` range of the identifier-like token around a 1-based offset in
 * `text`. Word characters are `[A-Za-z0-9_$]` plus `.` and `"`; an offset on a
 * non-token character yields an empty range at that position.
 */
export function tokenRangeAt(text: string, offset: number): { from: number; to: number } {
  if (text.length === 0) return { from: 0, to: 0 };
  const raw = Number.isFinite(offset) ? Math.trunc(offset) : 1;
  const position = Math.min(Math.max(raw, 1), text.length);
  const index = position - 1;
  if (!TOKEN_CHAR.test(text[index] ?? '')) return { from: index, to: index };
  let from = index;
  while (from > 0 && TOKEN_CHAR.test(text[from - 1] ?? '')) from -= 1;
  let to = index + 1;
  while (to < text.length && TOKEN_CHAR.test(text[to] ?? '')) to += 1;
  return { from, to };
}

/** Splits an editor script into runnable statements; whitespace-only input yields an empty list. */
export function runnableStatements(sql: string, dialect: DbKind): string[] {
  return splitStatements(sql, dialect).map((range) => range.text);
}

/**
 * Offset of the failing statement inside the editor script: the statement at
 * `index` when the editor still splits the same way and the text matches, else
 * the first occurrence of that text, else -1 when the text is gone. This keeps
 * an error in the second of two identical statements on the second one.
 */
export function statementOffset(
  editorSql: string,
  statementSql: string,
  dialect: DbKind,
  index: number,
): number {
  const range = splitStatements(editorSql, dialect)[index];
  if (range !== undefined && range.text === statementSql) return range.start;
  return editorSql.indexOf(statementSql);
}

/** 1-based line and column of a 1-based character position inside `sql`. */
export function positionToLineColumn(
  sql: string,
  position: number,
): { line: number; column: number } {
  const raw = Number.isFinite(position) ? Math.trunc(position) : 1;
  const target = Math.min(Math.max(raw, 1), sql.length + 1);
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < target - 1; index += 1) {
    if (sql[index] === '\n') {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, column: target - lineStart };
}

/**
 * Converts an error position reported relative to one statement into a line and
 * column of the whole editor script. Falls back to the reported numbers when the
 * statement is empty or no longer matches the editor text.
 */
export function resolveErrorTarget(
  editorSql: string,
  statementSql: string,
  line: number | null,
  column: number | null,
  statementStart?: number,
): { line: number; column: number } {
  const reportedLine = Math.max(1, line ?? 1);
  const reportedColumn = Math.max(1, column ?? 1);
  if (statementSql === '') return { line: reportedLine, column: reportedColumn };
  const start =
    statementStart !== undefined && statementStart >= 0
      ? statementStart
      : editorSql.indexOf(statementSql);
  if (start === -1) return { line: reportedLine, column: reportedColumn };
  let lineOffset = 0;
  let currentLine = 1;
  while (currentLine < reportedLine && lineOffset < statementSql.length) {
    const nextBreak = statementSql.indexOf('\n', lineOffset);
    if (nextBreak === -1) {
      lineOffset = statementSql.length;
      break;
    }
    lineOffset = nextBreak + 1;
    currentLine += 1;
  }
  const offsetInStatement = Math.min(lineOffset + reportedColumn - 1, statementSql.length);
  return positionToLineColumn(editorSql, start + offsetInStatement + 1);
}
