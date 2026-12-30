import type { DbKind } from './databases.js';

/** SQL dialect of one connection: shared with the renderer as an alias of `DbKind`. */
export type SqlDialect = DbKind;

/** One SQL statement cut out of a script, with the exact source range. */
export interface SqlStatementRange {
  /** Source text of the statement without the trailing semicolon and outer whitespace. */
  text: string;
  /** Offset of `text` in the original script. */
  start: number;
  /** Offset one past the last character of `text`. */
  end: number;
}

const SEMICOLON = 59;
const SINGLE_QUOTE = 39;
const DOUBLE_QUOTE = 34;
const BACKTICK = 96;
const BACKSLASH = 92;
const OPEN_BRACKET = 91;
const CLOSE_BRACKET = 93;
const DASH = 45;
const HASH = 35;
const SLASH = 47;
const STAR = 42;
const DOLLAR = 36;
const LINE_FEED = 10;
const UPPER_E = 69;
const LOWER_E = 101;
const UNDERSCORE = 95;

const DOLLAR_TAG = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/;

const WRITE_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'REPLACE',
  'CREATE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'CALL',
  'DO',
  'EXEC',
  'EXECUTE',
]);

/** Statements that mutate session state, switch database, do bulk/file I/O, locking or maintenance. */
const LEADING_WRITE_KEYWORDS = new Set([
  'SET',
  'RESET',
  'DISCARD',
  'COPY',
  'LOCK',
  'VACUUM',
  'REINDEX',
  'CLUSTER',
  'REFRESH',
  'COMMENT',
  'REASSIGN',
  'SECURITY',
  'LOAD',
  'RENAME',
  'OPTIMIZE',
  'REPAIR',
  'FLUSH',
  'PURGE',
  'KILL',
  'INSTALL',
  'UNINSTALL',
  'HANDLER',
  'IMPORT',
  'BACKUP',
  'RESTORE',
  'BULK',
  'DBCC',
  'USE',
  'SHUTDOWN',
  'PREPARE',
  'DEALLOCATE',
]);

/** Keywords that can hide a write inside a statement that does not start with one. */
const COMPOUND_KEYWORDS = new Set(['WITH', 'EXPLAIN', 'ANALYZE']);

const WRITE_KEYWORD_PATTERN = new RegExp(`\\b(?:${[...WRITE_KEYWORDS].join('|')})\\b`, 'i');

function isSpace(code: number): boolean {
  // Space, tab, line feed, vertical tab, form feed and carriage return.
  return code === 32 || (code >= 9 && code <= 13);
}

/** True for the characters that can continue a SQL identifier (letters, digits, underscore). */
function isIdentifierChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === UNDERSCORE
  );
}

/**
 * True when the quote at `quoteAt` opens a PostgreSQL `E'...'` escape string: the preceding
 * character is `E` or `e` and is not the tail of a longer identifier.
 */
function hasEscapeStringPrefix(sql: string, quoteAt: number): boolean {
  const prefixAt = quoteAt - 1;
  if (prefixAt < 0) return false;
  const prefix = sql.charCodeAt(prefixAt);
  if (prefix !== UPPER_E && prefix !== LOWER_E) return false;
  if (prefixAt === 0) return true;
  return !isIdentifierChar(sql.charCodeAt(prefixAt - 1));
}

/** Advances past a `-- ... \n` or (mysql) `# ... \n` comment; returns the index after it. */
function skipLineComment(sql: string, from: number): number {
  let i = from;
  while (i < sql.length && sql.charCodeAt(i) !== LINE_FEED) i += 1;
  return i;
}

/**
 * Advances past a block comment; an unterminated comment runs to the end of the script.
 * Postgres and mssql nest block comments, mysql stops at the first closing delimiter.
 */
function skipBlockComment(sql: string, from: number, nested: boolean): number {
  let i = from + 2;
  if (!nested) {
    while (i < sql.length) {
      if (sql.charCodeAt(i) === STAR && sql.charCodeAt(i + 1) === SLASH) return i + 2;
      i += 1;
    }
    return sql.length;
  }
  let depth = 1;
  while (i < sql.length) {
    const code = sql.charCodeAt(i);
    if (code === SLASH && sql.charCodeAt(i + 1) === STAR) {
      depth += 1;
      i += 2;
      continue;
    }
    if (code === STAR && sql.charCodeAt(i + 1) === SLASH) {
      depth -= 1;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    i += 1;
  }
  return sql.length;
}

/**
 * Advances past a quoted literal or identifier whose closing delimiter is `close`,
 * doubling the delimiter to escape it. Backslash escapes apply to single quotes in mysql.
 */
function skipQuoted(sql: string, from: number, close: number, backslashEscapes: boolean): number {
  let i = from + 1;
  while (i < sql.length) {
    const code = sql.charCodeAt(i);
    if (backslashEscapes && code === BACKSLASH) {
      i += 2;
      continue;
    }
    if (code === close) {
      if (sql.charCodeAt(i + 1) === close) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

/** Advances past a PostgreSQL `$tag$ ... $tag$` body; returns `from` when no tag opens here. */
function skipDollarQuoted(sql: string, from: number): number {
  const match = DOLLAR_TAG.exec(sql.slice(from));
  const tag = match?.[0];
  if (tag === undefined) return from;
  const closeAt = sql.indexOf(tag, from + tag.length);
  return closeAt === -1 ? sql.length : closeAt + tag.length;
}

function pushRange(ranges: SqlStatementRange[], sql: string, from: number, to: number): void {
  let start = from;
  let end = to;
  while (start < end && isSpace(sql.charCodeAt(start))) start += 1;
  while (end > start && isSpace(sql.charCodeAt(end - 1))) end -= 1;
  if (start < end) ranges.push({ text: sql.slice(start, end), start, end });
}

export function splitStatements(sql: string, dialect: SqlDialect): SqlStatementRange[] {
  const mysql = dialect === 'mysql';
  const mssql = dialect === 'mssql';
  const postgres = dialect === 'postgres';
  const ranges: SqlStatementRange[] = [];
  const length = sql.length;
  let segmentStart = 0;
  let i = 0;

  while (i < length) {
    const code = sql.charCodeAt(i);

    if (code === SINGLE_QUOTE) {
      const escapeString = postgres && hasEscapeStringPrefix(sql, i);
      i = skipQuoted(sql, i, SINGLE_QUOTE, mysql || escapeString);
      continue;
    }
    if (code === DOUBLE_QUOTE) {
      i = skipQuoted(sql, i, DOUBLE_QUOTE, false);
      continue;
    }
    if (code === BACKTICK && mysql) {
      i = skipQuoted(sql, i, BACKTICK, false);
      continue;
    }
    if (code === OPEN_BRACKET && mssql) {
      i = skipQuoted(sql, i, CLOSE_BRACKET, false);
      continue;
    }
    if (code === DASH && sql.charCodeAt(i + 1) === DASH) {
      // In mysql a `--` comment needs whitespace or end of input after the second dash.
      if (mysql && i + 2 < length && !isSpace(sql.charCodeAt(i + 2))) {
        i += 1;
        continue;
      }
      i = skipLineComment(sql, i + 2);
      continue;
    }
    if (code === HASH && mysql) {
      i = skipLineComment(sql, i + 1);
      continue;
    }
    if (code === SLASH && sql.charCodeAt(i + 1) === STAR) {
      i = skipBlockComment(sql, i, !mysql);
      continue;
    }
    if (code === DOLLAR && postgres) {
      const next = skipDollarQuoted(sql, i);
      if (next !== i) {
        i = next;
        continue;
      }
    }
    if (code === SEMICOLON) {
      pushRange(ranges, sql, segmentStart, i);
      segmentStart = i + 1;
      i += 1;
      continue;
    }
    i += 1;
  }

  pushRange(ranges, sql, segmentStart, length);
  return ranges;
}

/** Replaces every comment, string literal, quoted identifier and dollar-quoted body with spaces. */
function blankNonCode(sql: string, dialect: SqlDialect): string {
  const mysql = dialect === 'mysql';
  const mssql = dialect === 'mssql';
  const postgres = dialect === 'postgres';
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const code = sql.charCodeAt(i);
    let next = i + 1;
    if (code === SINGLE_QUOTE) {
      const escapeString = postgres && hasEscapeStringPrefix(sql, i);
      next = skipQuoted(sql, i, SINGLE_QUOTE, mysql || escapeString);
    } else if (code === DOUBLE_QUOTE) {
      next = skipQuoted(sql, i, DOUBLE_QUOTE, false);
    } else if (code === BACKTICK && mysql) {
      next = skipQuoted(sql, i, BACKTICK, false);
    } else if (code === OPEN_BRACKET && mssql) {
      next = skipQuoted(sql, i, CLOSE_BRACKET, false);
    } else if (code === DASH && sql.charCodeAt(i + 1) === DASH) {
      const notMysqlComment = mysql && i + 2 < sql.length && !isSpace(sql.charCodeAt(i + 2));
      if (!notMysqlComment) next = skipLineComment(sql, i + 2);
    } else if (code === HASH && mysql) {
      next = skipLineComment(sql, i + 1);
    } else if (code === SLASH && sql.charCodeAt(i + 1) === STAR) {
      next = skipBlockComment(sql, i, !mysql);
    } else if (code === DOLLAR && postgres) {
      const skipped = skipDollarQuoted(sql, i);
      if (skipped !== i) next = skipped;
    }
    if (next === i + 1) {
      out += sql[i] ?? '';
      i += 1;
      continue;
    }
    out += ' '.repeat(next - i);
    i = next;
  }
  return out;
}

function startsWithWriteKeyword(sql: string, dialect: SqlDialect): boolean {
  const blanked = blankNonCode(sql, dialect);
  const match = /^[A-Za-z]+/.exec(blanked.replace(/^[\s(]+/, ''));
  if (match === null) return false;
  const keyword = (match[0] ?? '').toUpperCase();
  if (WRITE_KEYWORDS.has(keyword) || LEADING_WRITE_KEYWORDS.has(keyword)) return true;
  if (keyword === 'BEGIN' || keyword === 'START') return /\bREAD\s+WRITE\b/i.test(blanked);
  if (keyword === 'SELECT') return /\bINTO\b/i.test(blanked);
  if (!COMPOUND_KEYWORDS.has(keyword)) return false;
  return WRITE_KEYWORD_PATTERN.test(blanked);
}

/**
 * True when any statement of the script can change data or schema: a write
 * keyword starts it, or a `WITH`/`EXPLAIN`/`ANALYZE` statement contains one
 * outside comments, string literals, quoted identifiers and dollar-quoted bodies.
 */
export function containsMutatingStatement(sql: string, dialect: SqlDialect): boolean {
  return splitStatements(sql, dialect).some((range) => startsWithWriteKeyword(range.text, dialect));
}

export function statementAt(
  sql: string,
  offset: number,
  dialect: SqlDialect,
): SqlStatementRange | null {
  const ranges = splitStatements(sql, dialect);
  if (ranges.length === 0) return null;

  const raw = Number.isFinite(offset) ? Math.trunc(offset) : 0;
  const position = Math.min(Math.max(raw, 0), sql.length);

  let before: SqlStatementRange | null = null;
  for (const range of ranges) {
    if (position >= range.start && position <= range.end) return range;
    if (range.end < position) before = range;
  }
  // A cursor before the first statement has no statement before it.
  return before;
}
