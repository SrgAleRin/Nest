import { describe, expect, it } from 'vitest';
import { containsMutatingStatement, splitStatements, statementAt } from './sql.js';

function texts(sql: string, dialect: 'postgres' | 'mysql' | 'mssql' = 'postgres'): string[] {
  return splitStatements(sql, dialect).map((range) => range.text);
}

function expectSliceInvariant(sql: string, dialect: 'postgres' | 'mysql' | 'mssql'): void {
  for (const range of splitStatements(sql, dialect)) {
    expect(sql.slice(range.start, range.end)).toBe(range.text);
  }
}

describe('splitStatements', () => {
  it('splits two plain statements and trims outer whitespace', () => {
    const sql = '  SELECT 1;   SELECT 2  ';
    const ranges = splitStatements(sql, 'postgres');
    expect(ranges.map((range) => range.text)).toEqual(['SELECT 1', 'SELECT 2']);
    expect(ranges[0]).toEqual({ text: 'SELECT 1', start: 2, end: 10 });
    expect(ranges[1]).toEqual({ text: 'SELECT 2', start: 14, end: 22 });
  });

  it('drops the empty statement after a trailing semicolon', () => {
    expect(texts('SELECT 1;')).toEqual(['SELECT 1']);
    expect(texts('SELECT 1;;  ;')).toEqual(['SELECT 1']);
    expect(texts('   ;  ')).toEqual([]);
    expect(texts('')).toEqual([]);
  });

  it('keeps a semicolon inside a single-quoted string and handles doubled quotes', () => {
    expect(texts("SELECT 'a;b', 'it''s; fine'")).toEqual(["SELECT 'a;b', 'it''s; fine'"]);
    expect(texts("SELECT 'a;b'; SELECT 2")).toEqual(["SELECT 'a;b'", 'SELECT 2']);
  });

  it('keeps a semicolon inside line and block comments', () => {
    expect(texts('SELECT 1; -- one; two\nSELECT 2')).toEqual(['SELECT 1', '-- one; two\nSELECT 2']);
    expect(texts('SELECT 1 /* a; b */; SELECT 2')).toEqual(['SELECT 1 /* a; b */', 'SELECT 2']);
    expect(texts('SELECT 1; SELECT 2 -- trailing; comment')).toEqual([
      'SELECT 1',
      'SELECT 2 -- trailing; comment',
    ]);
  });

  it('nests block comments in postgres and mssql', () => {
    const sql = '/* outer /* inner */ ; still comment */ SELECT 1';
    expect(texts(sql, 'postgres')).toEqual([sql]);
    expect(texts(sql, 'mssql')).toEqual([sql]);
    // mysql closes at the first `*/`, so the semicolon splits the script.
    expect(texts(sql, 'mysql')).toEqual(['/* outer /* inner */', 'still comment */ SELECT 1']);
    expect(texts('/* a /* b /* c */ d */ e */ SELECT 1', 'postgres')).toEqual([
      '/* a /* b /* c */ d */ e */ SELECT 1',
    ]);
  });

  it('treats # as a comment only in mysql', () => {
    const sql = 'SELECT 1 # note; SELECT 2';
    expect(texts(sql, 'mysql')).toEqual(['SELECT 1 # note; SELECT 2']);
    expect(texts(sql, 'postgres')).toEqual(['SELECT 1 # note', 'SELECT 2']);
    expect(texts(sql, 'mssql')).toEqual(['SELECT 1 # note', 'SELECT 2']);

    const withNewline = 'SELECT 1 # note; still note\n; SELECT 2';
    expect(texts(withNewline, 'mysql')).toEqual(['SELECT 1 # note; still note', 'SELECT 2']);
  });

  it('starts a mysql -- comment only when whitespace or end of input follows it', () => {
    expect(texts('SELECT 1--2', 'mysql')).toEqual(['SELECT 1--2']);
    expect(texts('SELECT 1--2; SELECT 2', 'mysql')).toEqual(['SELECT 1--2', 'SELECT 2']);
    expect(texts('SELECT 1 -- trailing\nSELECT 2', 'mysql')).toEqual([
      'SELECT 1 -- trailing\nSELECT 2',
    ]);
    expect(texts('SELECT 1-- comment\nSELECT 2', 'mysql')).toEqual([
      'SELECT 1-- comment\nSELECT 2',
    ]);
    expect(texts('SELECT 1--comment; SELECT 2', 'mysql')).toEqual([
      'SELECT 1--comment',
      'SELECT 2',
    ]);
    // Postgres still treats the two dashes as a comment in every position.
    expect(texts('SELECT 1--2', 'postgres')).toEqual(['SELECT 1--2']);
    expect(texts('SELECT 1--2; SELECT 2', 'postgres')).toEqual(['SELECT 1--2; SELECT 2']);
  });

  it('keeps a semicolon inside backtick identifiers in mysql only', () => {
    const sql = 'SELECT `weird;name` FROM t; SELECT 2';
    expect(texts(sql, 'mysql')).toEqual(['SELECT `weird;name` FROM t', 'SELECT 2']);
    // Outside mysql a backtick is ordinary text, so the first semicolon still splits.
    expect(texts(sql, 'postgres')).toEqual(['SELECT `weird', 'name` FROM t', 'SELECT 2']);
    expect(texts(sql, 'mssql')).toEqual(['SELECT `weird', 'name` FROM t', 'SELECT 2']);

    // Doubled backtick escapes inside the identifier.
    expect(texts('SELECT `a``b;c` FROM t; SELECT 2', 'mysql')).toEqual([
      'SELECT `a``b;c` FROM t',
      'SELECT 2',
    ]);
  });

  it('keeps a semicolon inside bracket identifiers in mssql only', () => {
    const sql = 'SELECT [a;b] FROM t; SELECT 2';
    expect(texts(sql, 'mssql')).toEqual(['SELECT [a;b] FROM t', 'SELECT 2']);
    expect(texts('SELECT [a;b] FROM t', 'postgres')).toEqual(['SELECT [a', 'b] FROM t']);
    expect(texts('SELECT [a]]b;c] FROM t; SELECT 2', 'mssql')).toEqual([
      'SELECT [a]]b;c] FROM t',
      'SELECT 2',
    ]);
  });

  it('keeps a semicolon inside double-quoted identifiers in every dialect', () => {
    const sql = 'SELECT "a;b" FROM t; SELECT 2';
    expect(texts(sql, 'postgres')).toEqual(['SELECT "a;b" FROM t', 'SELECT 2']);
    expect(texts(sql, 'mysql')).toEqual(['SELECT "a;b" FROM t', 'SELECT 2']);
    expect(texts(sql, 'mssql')).toEqual(['SELECT "a;b" FROM t', 'SELECT 2']);
    expect(texts('SELECT "a""b;c" FROM t; SELECT 2', 'postgres')).toEqual([
      'SELECT "a""b;c" FROM t',
      'SELECT 2',
    ]);
  });

  it('keeps a semicolon inside postgres dollar-quoted bodies', () => {
    expect(texts('DO $$ BEGIN PERFORM 1; END $$; SELECT 1', 'postgres')).toEqual([
      'DO $$ BEGIN PERFORM 1; END $$',
      'SELECT 1',
    ]);
    expect(texts('DO $fn$ BEGIN PERFORM 1; END $fn$; SELECT 1', 'postgres')).toEqual([
      'DO $fn$ BEGIN PERFORM 1; END $fn$',
      'SELECT 1',
    ]);
    // A different inner tag does not close the body.
    expect(texts('SELECT $a$ $b$ ; $b$ $a$; SELECT 2', 'postgres')).toEqual([
      'SELECT $a$ $b$ ; $b$ $a$',
      'SELECT 2',
    ]);
  });

  it('does not treat positional parameters as dollar quotes', () => {
    expect(texts('SELECT $1; SELECT $2', 'postgres')).toEqual(['SELECT $1', 'SELECT $2']);
  });

  it('handles backslash escapes in mysql strings only', () => {
    expect(texts("SELECT 'it\\'s; ok'; SELECT 2", 'mysql')).toEqual([
      "SELECT 'it\\'s; ok'",
      'SELECT 2',
    ]);
    // The escaped backslash closes the string, so the semicolon splits.
    expect(texts("SELECT '\\\\'; SELECT 2", 'mysql')).toEqual(["SELECT '\\\\'", 'SELECT 2']);
    // In postgres the backslash is ordinary, so a quote after it closes the string.
    expect(texts("SELECT 'a\\'; SELECT 2", 'postgres')).toEqual(["SELECT 'a\\'", 'SELECT 2']);
  });

  it('handles backslash escapes in postgres E strings', () => {
    expect(texts("SELECT E'a\\';b'; SELECT 2", 'postgres')).toEqual([
      "SELECT E'a\\';b'",
      'SELECT 2',
    ]);
    // Lowercase e prefix behaves the same.
    expect(texts("SELECT e'a\\';b'; SELECT 2", 'postgres')).toEqual([
      "SELECT e'a\\';b'",
      'SELECT 2',
    ]);
    // Without the E prefix postgres keeps the plain string behaviour.
    expect(texts("SELECT 'a\\'; SELECT 2", 'postgres')).toEqual(["SELECT 'a\\'", 'SELECT 2']);
    // An identifier ending in e does not turn the quote into an escape string.
    expect(texts("SELECT name'a\\'; SELECT 2", 'postgres')).toEqual([
      "SELECT name'a\\'",
      'SELECT 2',
    ]);
    // mysql is unchanged: the backslash already escapes in every string.
    expect(texts("SELECT E'a\\';b'; SELECT 2", 'mysql')).toEqual(["SELECT E'a\\';b'", 'SELECT 2']);
    expect(texts("SELECT 'a\\';b'; SELECT 2", 'mysql')).toEqual(["SELECT 'a\\';b'", 'SELECT 2']);
  });

  it('does not throw on unterminated strings or comments', () => {
    expect(texts("SELECT 'a;b")).toEqual(["SELECT 'a;b"]);
    expect(texts('SELECT 1 /* never closed; SELECT 2')).toEqual([
      'SELECT 1 /* never closed; SELECT 2',
    ]);
    expect(texts('SELECT $$ never closed; SELECT 2', 'postgres')).toEqual([
      'SELECT $$ never closed; SELECT 2',
    ]);
    expect(texts('SELECT "unterminated; SELECT 2')).toEqual(['SELECT "unterminated; SELECT 2']);
  });

  it('keeps start and end pointing at the exact source slice', () => {
    const sql =
      "  SELECT 'a;b' AS one;\n/* skip; me */ SELECT `x;y` FROM t;\n  DO $$ BEGIN PERFORM 1; END $$;  \n -- tail;\nSELECT [a;b] ;";
    expectSliceInvariant(sql, 'postgres');
    expectSliceInvariant(sql, 'mysql');
    expectSliceInvariant(sql, 'mssql');
    for (const range of splitStatements(sql, 'mysql')) {
      expect(range.text).toBe(range.text.trim());
      expect(range.text.endsWith(';')).toBe(false);
    }
  });

  it('always returns trimmed text with start < end', () => {
    const sql = ' ; SELECT 1 ;\n; SELECT 2; ';
    for (const range of splitStatements(sql, 'postgres')) {
      expect(range.start).toBeLessThan(range.end);
      expect(range.text).toBe(range.text.trim());
      expect(sql.slice(range.start, range.end)).toBe(range.text);
    }
  });
});

describe('containsMutatingStatement', () => {
  it('is false for plain selects and empty scripts', () => {
    expect(containsMutatingStatement('SELECT 1', 'postgres')).toBe(false);
    expect(containsMutatingStatement('', 'postgres')).toBe(false);
    expect(containsMutatingStatement('   \n\t ', 'postgres')).toBe(false);
    expect(containsMutatingStatement('SELECT 1; SELECT 2;', 'postgres')).toBe(false);
  });

  it('is true when a statement starts with a write keyword', () => {
    expect(containsMutatingStatement('INSERT INTO t VALUES (1)', 'postgres')).toBe(true);
    expect(containsMutatingStatement('UPDATE t SET a = 1', 'postgres')).toBe(true);
    expect(containsMutatingStatement('DELETE FROM t', 'postgres')).toBe(true);
    expect(containsMutatingStatement('SELECT 1; DROP TABLE x', 'postgres')).toBe(true);
    expect(containsMutatingStatement('  create table x (a int)', 'mysql')).toBe(true);
    expect(containsMutatingStatement('TRUNCATE t', 'mssql')).toBe(true);
  });

  it('ignores write keywords inside single-quoted string literals', () => {
    expect(containsMutatingStatement("SELECT 'delete from x'", 'postgres')).toBe(false);
    expect(
      containsMutatingStatement("WITH x AS (SELECT 'drop table y') SELECT * FROM x", 'postgres'),
    ).toBe(false);
    expect(containsMutatingStatement("EXPLAIN SELECT 'it''s update time'", 'postgres')).toBe(false);
  });

  it('checks compound statements such as WITH, EXPLAIN and ANALYZE', () => {
    expect(containsMutatingStatement('WITH x AS (SELECT 1) SELECT * FROM x', 'postgres')).toBe(
      false,
    );
    expect(containsMutatingStatement('WITH x AS (SELECT 1) DELETE FROM t', 'postgres')).toBe(true);
    expect(containsMutatingStatement('EXPLAIN ANALYZE DELETE FROM t', 'postgres')).toBe(true);
    expect(containsMutatingStatement('EXPLAIN SELECT 1', 'postgres')).toBe(false);
  });

  it('sees through leading line and block comments', () => {
    expect(containsMutatingStatement('-- comment\nINSERT INTO t VALUES (1)', 'postgres')).toBe(
      true,
    );
    expect(containsMutatingStatement('/* note */ UPDATE t SET a = 1', 'postgres')).toBe(true);
    expect(containsMutatingStatement('# note\ndelete from t', 'mysql')).toBe(true);
    expect(containsMutatingStatement('-- comment\nSELECT 1', 'postgres')).toBe(false);
  });

  it('ignores write keywords in comments, quoted identifiers and dollar-quoted bodies', () => {
    expect(
      containsMutatingStatement('WITH x AS (SELECT 1 /* update */) SELECT 1', 'postgres'),
    ).toBe(false);
    expect(containsMutatingStatement('WITH x AS (SELECT 1) SELECT 1 -- delete', 'postgres')).toBe(
      false,
    );
    expect(
      containsMutatingStatement('WITH x AS (SELECT "update" FROM t) SELECT 1', 'postgres'),
    ).toBe(false);
    expect(containsMutatingStatement('WITH x AS (SELECT $$delete$$) SELECT 1', 'postgres')).toBe(
      false,
    );
    expect(containsMutatingStatement('WITH x AS (SELECT `update` FROM t) SELECT 1', 'mysql')).toBe(
      false,
    );
    expect(containsMutatingStatement('WITH x AS (SELECT [update] FROM t) SELECT 1', 'mssql')).toBe(
      false,
    );
  });

  it('sees through nested block comments in postgres and mssql', () => {
    const sql = '/* outer /* inner */ */ DELETE FROM t';
    expect(containsMutatingStatement(sql, 'postgres')).toBe(true);
    expect(containsMutatingStatement(sql, 'mssql')).toBe(true);
    expect(containsMutatingStatement('/* outer /* inner */ */ SELECT 1', 'postgres')).toBe(false);
    // Unlike mysql: there the first `*/` closes the comment and `DELETE` is visible.
    expect(
      containsMutatingStatement('/* outer /* inner */ INSERT INTO t VALUES (1)', 'mysql'),
    ).toBe(true);
  });

  it('sees through leading parentheses', () => {
    expect(containsMutatingStatement('(DELETE FROM t)', 'postgres')).toBe(true);
    expect(containsMutatingStatement('((INSERT INTO t VALUES (1)))', 'postgres')).toBe(true);
    expect(containsMutatingStatement('(SELECT 1)', 'postgres')).toBe(false);
    expect(containsMutatingStatement('(\n  SELECT 1\n)', 'mysql')).toBe(false);
  });

  it('blocks read-only escape hatches', () => {
    for (const sql of [
      'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE',
      'SET default_transaction_read_only = off',
      'RESET ALL',
      'DISCARD ALL',
      'BEGIN READ WRITE',
      'START TRANSACTION READ WRITE',
      "COPY users FROM '/tmp/x'",
      'USE other_db',
      'SELECT * INTO backup_t FROM t',
      "SELECT * FROM t INTO OUTFILE '/tmp/x'",
      'VACUUM users',
      'LOCK TABLE users',
      'DBCC CHECKDB',
    ]) {
      expect(containsMutatingStatement(sql, 'postgres'), sql).toBe(true);
      expect(containsMutatingStatement(sql, 'mysql'), sql).toBe(true);
      expect(containsMutatingStatement(sql, 'mssql'), sql).toBe(true);
    }
  });

  it('keeps plain transaction control and non-mutating queries allowed', () => {
    for (const sql of [
      'BEGIN',
      'START TRANSACTION',
      'COMMIT',
      'ROLLBACK',
      'SELECT \'INTO\' AS into_col, "into" FROM t',
      'WITH x AS (SELECT comment, set_name FROM t) SELECT * FROM x',
      'ANALYZE table t',
    ]) {
      expect(containsMutatingStatement(sql, 'postgres'), sql).toBe(false);
    }
  });

  it('treats # as a comment only in mysql for the first keyword', () => {
    expect(containsMutatingStatement('SELECT 1 # delete', 'postgres')).toBe(false);
    expect(containsMutatingStatement('# note\nDELETE FROM t', 'mysql')).toBe(true);
  });
});

describe('statementAt', () => {
  // Offsets: 'SELECT 1' 0..8, ';' 8, '\n\n  ' 9..13, 'SELECT 2' 13..21, ';' 21, '\n' 22,
  // 'SELECT 3' 23..31.
  const sql = 'SELECT 1;\n\n  SELECT 2;\nSELECT 3';
  const ranges = splitStatements(sql, 'postgres');

  it('returns the statement containing the offset', () => {
    expect(statementAt(sql, 0, 'postgres')).toEqual(ranges[0]);
    expect(statementAt(sql, 3, 'postgres')).toEqual(ranges[0]);
    expect(statementAt(sql, 8, 'postgres')).toEqual(ranges[0]);
    expect(statementAt(sql, 13, 'postgres')).toEqual(ranges[1]);
    expect(statementAt(sql, 21, 'postgres')).toEqual(ranges[1]);
    expect(statementAt(sql, 23, 'postgres')).toEqual(ranges[2]);
    expect(statementAt(sql, sql.length, 'postgres')).toEqual(ranges[2]);
  });

  it('returns the nearest statement before the offset between statements', () => {
    // Semicolon terminator and following whitespace both sit after statement one.
    expect(statementAt(sql, 9, 'postgres')).toEqual(ranges[0]);
    expect(statementAt(sql, 10, 'postgres')).toEqual(ranges[0]);
    expect(statementAt(sql, 11, 'postgres')).toEqual(ranges[0]);
  });

  it('returns null before the first statement', () => {
    const leading = '   \n SELECT 1; SELECT 2';
    expect(statementAt(leading, 0, 'postgres')).toBeNull();
    expect(statementAt(leading, 4, 'postgres')).toBeNull();
    expect(statementAt(leading, 4 + 6, 'postgres')).toEqual(
      splitStatements(leading, 'postgres')[0],
    );
  });

  it('returns null on a script without statements', () => {
    expect(statementAt('', 0, 'postgres')).toBeNull();
    expect(statementAt('   ;  ', 2, 'postgres')).toBeNull();
  });

  it('returns the comment statement when the script holds only a comment', () => {
    const commentOnly = '-- nothing here\n';
    expect(statementAt(commentOnly, 3, 'mysql')).toEqual(splitStatements(commentOnly, 'mysql')[0]);
  });

  it('clamps the offset to the script bounds', () => {
    expect(statementAt(sql, -10, 'postgres')).toEqual(ranges[0]);
    expect(statementAt(sql, sql.length + 50, 'postgres')).toEqual(ranges[2]);
    expect(statementAt('SELECT 1', -1, 'postgres')).toEqual(
      splitStatements('SELECT 1', 'postgres')[0],
    );
  });
});
