import { describe, expect, it } from 'vitest';
import { harnessEnvIssues, normalizeHarnessEnv, parseHarnessEnv } from './env.js';

describe('parseHarnessEnv', () => {
  it('reads one KEY=value per line, keeping = and quotes in values', () => {
    expect(
      parseHarnessEnv(
        'SSL_CERT_FILE=\nNO_PROXY=localhost,127.0.0.1\nTOKEN="a=b c"\n  PADDED = value  ',
      ),
    ).toEqual([
      { key: 'SSL_CERT_FILE', value: null },
      { key: 'NO_PROXY', value: 'localhost,127.0.0.1' },
      { key: 'TOKEN', value: '"a=b c"' },
      { key: 'PADDED', value: 'value' },
    ]);
  });

  it('skips blanks, comments and unusable lines instead of guessing', () => {
    expect(
      parseHarnessEnv(
        ['', '   ', '# a comment', 'NO_EQUALS', '=orphan', '2BAD=x', 'OK=1'].join('\n'),
      ),
    ).toEqual([{ key: 'OK', value: '1' }]);
  });

  it('keeps the remove form distinct from an empty-string value', () => {
    expect(parseHarnessEnv('A=\nB=""\nC=\'\'\nD= "" \nE=""x\nF="  "')).toEqual([
      { key: 'A', value: null },
      { key: 'B', value: '' },
      { key: 'C', value: '' },
      { key: 'D', value: '' },
      { key: 'E', value: '""x' },
      { key: 'F', value: '"  "' },
    ]);
  });

  it('accepts CRLF input from the settings textarea', () => {
    expect(parseHarnessEnv('A=1\r\nB=2\r\n')).toEqual([
      { key: 'A', value: '1' },
      { key: 'B', value: '2' },
    ]);
  });
});

describe('normalizeHarnessEnv', () => {
  it('trims lines and drops blanks', () => {
    expect(normalizeHarnessEnv('  A=1  \r\n\r\n   \n B=2 ')).toBe('A=1\nB=2');
  });

  it('returns an empty string for whitespace only', () => {
    expect(normalizeHarnessEnv('  \n \n')).toBe('');
  });

  it('returns an empty string for comments only', () => {
    expect(normalizeHarnessEnv('# just a comment\n   # another one  ')).toBe('');
  });

  it('round-trips all three forms through the stored form', () => {
    const stored = 'A=\nB=""\nC=""\nD=value';
    expect(normalizeHarnessEnv('A=\nB=""\nC=\'\'\nD=value')).toBe(stored);
    expect(normalizeHarnessEnv(stored)).toBe(stored);
  });

  it('drops blanks, comments and unusable lines while keeping valid lines in order', () => {
    const text = [
      '',
      '   ',
      '# a comment',
      'NO_EQUALS',
      '=orphan',
      '2BAD=x',
      '  OK=1  ',
      '# another comment',
      'PADDED = value ',
      'NO_EQUALS_AGAIN',
    ].join('\n');
    expect(normalizeHarnessEnv(text)).toBe('OK=1\nPADDED=value');
  });
});

describe('harnessEnvIssues', () => {
  it('reports nothing for valid lines, blanks and comments', () => {
    expect(harnessEnvIssues('A=1\n\n  # note\n  B = 2 ')).toEqual([]);
  });

  it('returns the trimmed text of each ignored line, in order', () => {
    const text = ['NO_EQUALS', '  =orphan  ', '2BAD=x', 'OK=1'].join('\n');
    expect(harnessEnvIssues(text)).toEqual(['NO_EQUALS', '=orphan', '2BAD=x']);
  });
});
