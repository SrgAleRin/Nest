import { describe, expect, it } from 'vitest';
import type { DbCell, DbStatementError, DbStatementResult } from '@nest/shared';
import {
  copyCellText,
  copyErrorText,
  copyResultText,
  copySummary,
  formatJsonCell,
  resultToDelimited,
  resultToJson,
} from './copy';

function result(overrides: Partial<DbStatementResult> = {}): DbStatementResult {
  return {
    index: 0,
    sql: 'select 1',
    status: 'ok',
    columns: null,
    rows: null,
    rowCount: null,
    affectedRows: null,
    durationMs: 1,
    truncated: false,
    hasMore: false,
    cursorId: null,
    error: null,
    ...overrides,
  };
}

function columns(...names: string[]) {
  return names.map((name) => ({ name, dataType: 'text' }));
}

describe('resultToDelimited', () => {
  it('flattens tabs and line breaks and keeps NULL empty in TSV', () => {
    const value = result({
      columns: columns('id', 'note'),
      rows: [
        [1, 'a\tb'],
        [2, 'line\nbreak'],
        [3, null],
      ],
    });
    expect(resultToDelimited(value, 'tsv')).toBe('id\tnote\n1\ta b\n2\tline break\n3\t');
  });

  it('quotes CSV fields with commas, quotes and newlines', () => {
    const value = result({
      columns: columns('id', 'note'),
      rows: [
        [1, 'a,b'],
        [2, 'say "hi"'],
        [3, 'line\nbreak'],
        [4, null],
      ],
    });
    expect(resultToDelimited(value, 'csv')).toBe(
      'id,note\r\n1,"a,b"\r\n2,"say ""hi"""\r\n3,"line\nbreak"\r\n4,',
    );
  });

  it('adds a truncation note as the last line for TSV only', () => {
    const value = result({
      columns: columns('id'),
      rows: [[1], [2]],
      truncated: true,
    });
    expect(resultToDelimited(value, 'tsv')).toBe('id\n1\n2\n-- first 2 rows, result truncated');
    expect(resultToDelimited(value, 'csv')).toBe('id\r\n1\r\n2');
    const json = resultToJson(value);
    expect(JSON.parse(json)).toEqual([{ id: 1 }, { id: 2 }]);
    expect(json).not.toContain('truncated');
  });

  it('reports the loaded row count in the truncation note when copying a subset', () => {
    const value = result({
      columns: columns('id'),
      rows: [[1], [2], [3]],
      truncated: true,
    });
    const subset: DbCell[][] = [[2]];
    expect(resultToDelimited(value, 'tsv', subset)).toBe(
      'id\n2\n-- first 3 rows, result truncated',
    );
  });

  it('prepends a has-more notice to a whole-result TSV copy only', () => {
    const value = result({ columns: columns('id'), rows: [[1], [2]], hasMore: true });
    expect(resultToDelimited(value, 'tsv')).toBe(
      '-- first 2 rows loaded, more rows available\nid\n1\n2',
    );
    expect(copyResultText(value, 'tsv')).toBe(
      '-- first 2 rows loaded, more rows available\nid\n1\n2',
    );
    expect(resultToDelimited(value, 'csv')).toBe('id\r\n1\r\n2');
    expect(resultToDelimited(value, 'tsv', [[2]])).toBe('id\n2');
    expect(copyResultText(value, 'json')).toBe(resultToJson(value));
    expect(JSON.parse(copyResultText(value, 'json'))).toEqual([{ id: 1 }, { id: 2 }]);
    expect(copyResultText(value, 'csv')).not.toContain('more rows available');
  });

  it('keeps only the leading notice for a paged result that also reports truncated', () => {
    const value = result({
      columns: columns('id'),
      rows: [[1], [2]],
      truncated: true,
      hasMore: true,
    });
    expect(resultToDelimited(value, 'tsv')).toBe(
      '-- first 2 rows loaded, more rows available\nid\n1\n2',
    );
    expect(resultToDelimited(value, 'tsv')).not.toContain('result truncated');
    expect(resultToDelimited(value, 'csv')).toBe('id\r\n1\r\n2');
    expect(resultToDelimited(value, 'tsv', [[2]])).toBe('id\n2');
  });

  it('has no has-more notice when the result is complete', () => {
    const value = result({ columns: columns('id'), rows: [[1], [2]], hasMore: false });
    expect(copyResultText(value, 'tsv')).toBe('id\n1\n2');
    expect(copyResultText(value, 'tsv')).not.toContain('more rows available');
  });

  it('copies only subset rows and keeps the header', () => {
    const value = result({
      columns: columns('id', 'name'),
      rows: [
        [1, 'one'],
        [2, 'two'],
      ],
    });
    const subset: DbCell[][] = [[2, 'two']];
    expect(resultToDelimited(value, 'tsv', subset)).toBe('id\tname\n2\ttwo');
    expect(JSON.parse(resultToJson(value, subset))).toEqual([{ id: 2, name: 'two' }]);
  });

  it('returns an empty string when the result has no columns', () => {
    const value = result({ columns: null, rows: [[1]] });
    expect(resultToDelimited(value, 'tsv')).toBe('');
    expect(resultToDelimited(value, 'csv')).toBe('');
    expect(resultToJson(value)).toBe('');
    expect(resultToDelimited(result({ columns: [], rows: null }), 'tsv')).toBe('');
  });
});

describe('resultToJson', () => {
  it('keeps column order, nulls and json strings as they are', () => {
    const value = result({
      columns: [
        { name: 'meta', dataType: 'jsonb', kind: 'json' },
        { name: 'total', dataType: 'int', kind: 'number' },
        { name: 'label', dataType: 'text', kind: 'text' },
        { name: 'empty', dataType: 'text' },
      ],
      rows: [['{"a":1}', 12, 'x', null]],
    });
    const json = resultToJson(value);
    expect(JSON.parse(json)).toEqual([{ meta: '{"a":1}', total: 12, label: 'x', empty: null }]);
    expect(json).toContain('\\"a\\":1');
    expect(Object.keys(JSON.parse(json)[0] as object)).toEqual(['meta', 'total', 'label', 'empty']);
  });

  it('dispatches through copyResultText', () => {
    const value = result({ columns: columns('id'), rows: [[1]] });
    expect(copyResultText(value, 'json')).toBe(resultToJson(value));
    expect(copyResultText(value, 'csv')).toBe(resultToDelimited(value, 'csv'));
  });
});

describe('copyErrorText', () => {
  const error: DbStatementError = {
    message: 'relation "nope" does not exist',
    code: '42P01',
    position: 15,
    line: 1,
    column: 15,
    detail: 'There is no such table.',
    hint: 'Check the spelling.',
  };

  it('prints every field in order', () => {
    expect(
      copyErrorText({
        error,
        sql: 'select * from nope',
        connectionName: 'Local',
        database: 'app',
      }),
    ).toBe(
      [
        'Query failed: relation "nope" does not exist',
        'Code: 42P01',
        'Position: 1:15',
        'Detail: There is no such table.',
        'Hint: Check the spelling.',
        'Statement:',
        'select * from nope',
        'Connection: Local · database app',
      ].join('\n'),
    );
  });

  it('skips missing lines and keeps only the message', () => {
    expect(
      copyErrorText({
        error: {
          message: 'boom',
          code: null,
          position: null,
          line: null,
          column: null,
          detail: null,
          hint: '',
        },
        sql: '',
        connectionName: '',
        database: '',
      }),
    ).toBe('Query failed: boom');
  });
});

describe('copySummary', () => {
  it('is singular-safe and appends the format', () => {
    expect(copySummary({ rows: 42, columns: 5 })).toBe('Copied 42 rows × 5 columns');
    expect(copySummary({ rows: 1, columns: 1 })).toBe('Copied 1 row × 1 column');
    expect(copySummary({ rows: 1, columns: 3, format: 'tsv' })).toBe(
      'Copied 1 row × 3 columns as TSV',
    );
    expect(copySummary({ rows: 2, columns: 1, format: 'csv' })).toBe(
      'Copied 2 rows × 1 column as CSV',
    );
    expect(copySummary({ rows: 7, columns: 2, format: 'json' })).toBe(
      'Copied 7 rows × 2 columns as JSON',
    );
  });
});

describe('formatJsonCell', () => {
  it('pretty-prints a valid json object with two spaces', () => {
    expect(formatJsonCell('{"a":1,"b":[2,3]}')).toBe(
      '{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}',
    );
  });

  it('pretty-prints a valid json array with two spaces', () => {
    expect(formatJsonCell('[1,{"a":2}]')).toBe('[\n  1,\n  {\n    "a": 2\n  }\n]');
  });

  it('returns invalid json and non-object json unchanged', () => {
    expect(formatJsonCell('{not json')).toBe('{not json');
    expect(formatJsonCell('42')).toBe('42');
    expect(formatJsonCell('"text"')).toBe('"text"');
    expect(formatJsonCell('null')).toBe('null');
    expect(formatJsonCell('true')).toBe('true');
  });

  it('keeps a plain string untouched', () => {
    expect(formatJsonCell('plain text')).toBe('plain text');
    expect(formatJsonCell('')).toBe('');
  });
});

describe('copyCellText', () => {
  it('maps null and undefined to an empty string', () => {
    expect(copyCellText(null)).toBe('');
    expect(copyCellText(undefined)).toBe('');
  });

  it('keeps strings as they are without TSV escaping', () => {
    expect(copyCellText('a\tb\nc')).toBe('a\tb\nc');
    expect(copyCellText('')).toBe('');
  });

  it('stringifies numbers and booleans', () => {
    expect(copyCellText(42)).toBe('42');
    expect(copyCellText(0)).toBe('0');
    expect(copyCellText(true)).toBe('true');
    expect(copyCellText(false)).toBe('false');
  });
});
