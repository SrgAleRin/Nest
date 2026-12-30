import { describe, expect, it } from 'vitest';
import {
  positionToLineColumn,
  qualifyTableName,
  resolveErrorTarget,
  resolveRunTarget,
  runnableStatements,
  statementOffset,
  tokenRangeAt,
} from './runTarget';

const SCRIPT = 'select 1;\n\nselect 2;\nselect 3;';

describe('resolveRunTarget', () => {
  it('prefers a non-empty selection over the cursor', () => {
    const selection = { from: 11, to: 19 };
    expect(resolveRunTarget(SCRIPT, selection, 0, 'postgres')).toBe('select 2');
  });

  it('ignores a whitespace-only selection and runs the statement under the cursor', () => {
    expect(resolveRunTarget(SCRIPT, { from: 9, to: 10 }, 11, 'postgres')).toBe('select 2');
  });

  it('runs only the statement the cursor is inside', () => {
    expect(resolveRunTarget(SCRIPT, null, 13, 'postgres')).toBe('select 2');
    expect(resolveRunTarget(SCRIPT, null, 24, 'postgres')).toBe('select 3');
  });

  it('runs the previous statement when the cursor sits in whitespace between two', () => {
    expect(resolveRunTarget(SCRIPT, null, 9, 'postgres')).toBe('select 1');
    expect(resolveRunTarget(SCRIPT, null, 10, 'postgres')).toBe('select 1');
  });

  it('keeps comments in front of a statement attached to it', () => {
    const sql = '-- first\nselect 1;\n-- second\nselect 2;';
    expect(resolveRunTarget(sql, null, 20, 'postgres')).toBe('-- second\nselect 2');
    expect(resolveRunTarget(sql, null, 0, 'postgres')).toBe('-- first\nselect 1');
  });

  it('runs the first statement when the cursor sits in leading whitespace', () => {
    expect(resolveRunTarget('   \n  select 1;\nselect 2;', null, 0, 'postgres')).toBe('select 1');
    expect(resolveRunTarget(' select 1; select 2', null, 0, 'postgres')).toBe('select 1');
  });

  it('returns an empty string for an empty or whitespace-only script', () => {
    expect(resolveRunTarget('', null, 0, 'postgres')).toBe('');
    expect(resolveRunTarget('   \n\t ', null, 4, 'postgres')).toBe('');
  });
});

describe('qualifyTableName', () => {
  it('double-quotes postgres names and schemas', () => {
    expect(qualifyTableName('postgres', 'public', 'orders')).toBe('"public"."orders"');
    expect(qualifyTableName('postgres', null, 'orders')).toBe('"orders"');
    expect(qualifyTableName('postgres', 'public', 'we"ird')).toBe('"public"."we""ird"');
    expect(qualifyTableName('postgres', 'we"ird', 't')).toBe('"we""ird"."t"');
  });

  it('backtick-quotes mysql names and schemas', () => {
    expect(qualifyTableName('mysql', 'shop', 'orders')).toBe('`shop`.`orders`');
    expect(qualifyTableName('mysql', null, 'orders')).toBe('`orders`');
    expect(qualifyTableName('mysql', 'shop', 'we`ird')).toBe('`shop`.`we``ird`');
  });

  it('bracket-quotes mssql names and schemas', () => {
    expect(qualifyTableName('mssql', 'dbo', 'orders')).toBe('[dbo].[orders]');
    expect(qualifyTableName('mssql', null, 'orders')).toBe('[orders]');
    expect(qualifyTableName('mssql', 'dbo', 'we]ird')).toBe('[dbo].[we]]ird]');
  });
});

describe('runnableStatements', () => {
  it('splits the script and drops blank input', () => {
    expect(runnableStatements(SCRIPT, 'postgres')).toEqual(['select 1', 'select 2', 'select 3']);
    expect(runnableStatements('  \n ', 'mysql')).toEqual([]);
  });
});

describe('tokenRangeAt', () => {
  it('returns the whole word around an offset inside it', () => {
    expect(tokenRangeAt('select 1', 1)).toEqual({ from: 0, to: 6 });
    expect(tokenRangeAt('select 1', 4)).toEqual({ from: 0, to: 6 });
    expect(tokenRangeAt('select 1', 6)).toEqual({ from: 0, to: 6 });
  });

  it('includes dots, quotes, $ and digits in the token', () => {
    expect(tokenRangeAt('select o.custmer_id from t', 11)).toEqual({ from: 7, to: 19 });
    expect(tokenRangeAt('select "my_name".x', 10)).toEqual({ from: 7, to: 18 });
    expect(tokenRangeAt('select $1', 8)).toEqual({ from: 7, to: 9 });
    expect(tokenRangeAt('a_b2', 2)).toEqual({ from: 0, to: 4 });
  });

  it('returns an empty range on a non-token character', () => {
    expect(tokenRangeAt('select 1', 7)).toEqual({ from: 6, to: 6 });
    expect(tokenRangeAt('a, b', 2)).toEqual({ from: 1, to: 1 });
    expect(tokenRangeAt('select (1)', 8)).toEqual({ from: 7, to: 7 });
    expect(tokenRangeAt('select (1)', 9)).toEqual({ from: 8, to: 9 });
  });

  it('clamps the offset into the text and handles empty text', () => {
    expect(tokenRangeAt('select', 0)).toEqual({ from: 0, to: 6 });
    expect(tokenRangeAt('select', -5)).toEqual({ from: 0, to: 6 });
    expect(tokenRangeAt('select', 6)).toEqual({ from: 0, to: 6 });
    expect(tokenRangeAt('select ', 99)).toEqual({ from: 6, to: 6 });
    expect(tokenRangeAt('', 1)).toEqual({ from: 0, to: 0 });
  });
});

describe('positionToLineColumn', () => {
  it('reports the first character as line 1, column 1', () => {
    expect(positionToLineColumn('select 1', 1)).toEqual({ line: 1, column: 1 });
  });

  it('reports the first character after a newline as column 1 of the next line', () => {
    const sql = 'select 1\nselect 2';
    expect(positionToLineColumn(sql, 10)).toEqual({ line: 2, column: 1 });
  });

  it('counts lines and columns on a three-line script', () => {
    const sql = 'select 1;\nselect 2;\nselect 3;';
    // 1-based positions: "select 2" starts at 11, the "3" of the third line is 28.
    expect(positionToLineColumn(sql, 11)).toEqual({ line: 2, column: 1 });
    expect(positionToLineColumn(sql, 21)).toEqual({ line: 3, column: 1 });
    expect(positionToLineColumn(sql, 28)).toEqual({ line: 3, column: 8 });
    expect(positionToLineColumn(sql, sql.length + 1)).toEqual({ line: 3, column: 10 });
  });

  it('clamps positions outside the script into it', () => {
    expect(positionToLineColumn('abc', 0)).toEqual({ line: 1, column: 1 });
    expect(positionToLineColumn('abc', 99)).toEqual({ line: 1, column: 4 });
  });
});

describe('resolveErrorTarget', () => {
  it('keeps the reported position for an error in the first statement', () => {
    expect(resolveErrorTarget('select 1;\n\nselect 2;\nselect 3;', 'select 1', 1, 3)).toEqual({
      line: 1,
      column: 3,
    });
  });

  it('moves an error in the second statement to its line and column in the editor', () => {
    const editor = 'select 1;\n\nselect 2;\nselect 3;';
    expect(resolveErrorTarget(editor, 'select 2', 1, 3)).toEqual({ line: 3, column: 3 });
    expect(resolveErrorTarget(editor, 'select 3', 1, 8)).toEqual({ line: 4, column: 8 });
  });

  it('falls back to the reported numbers when the statement no longer matches', () => {
    const editor = 'select 1;\nselect 4;';
    expect(resolveErrorTarget(editor, 'select 2', 2, 5)).toEqual({ line: 2, column: 5 });
  });

  it('treats null line and column as line 1, column 1', () => {
    const editor = 'select 1;\nselect 2;';
    expect(resolveErrorTarget(editor, 'select 1', null, null)).toEqual({ line: 1, column: 1 });
  });

  it('uses a precomputed statement start to pick the right duplicate', () => {
    const editor = 'select 1;\nselect 1;';
    expect(resolveErrorTarget(editor, 'select 1', 1, 8, 10)).toEqual({ line: 2, column: 8 });
    expect(resolveErrorTarget(editor, 'select 1', 1, 8)).toEqual({ line: 1, column: 8 });
  });
});

describe('statementOffset', () => {
  it('returns the offset of the statement at the reported index', () => {
    expect(statementOffset('select 1;\nselect 1;', 'select 1', 'postgres', 1)).toBe(10);
    expect(statementOffset('select 1;\nselect 1;', 'select 1', 'postgres', 0)).toBe(0);
  });

  it('falls back to the first occurrence and returns -1 when the text is gone', () => {
    expect(statementOffset('select 1;\nselect 2;', 'select 2', 'postgres', 0)).toBe(10);
    expect(statementOffset('select 1;\nselect 2;', 'select 9', 'postgres', 0)).toBe(-1);
  });
});
