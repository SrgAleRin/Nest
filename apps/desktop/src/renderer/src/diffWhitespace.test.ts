import { describe, expect, it } from 'vitest';
import {
  DIFF_SHOW_WHITESPACE_STORAGE_KEY,
  readDiffShowWhitespace,
  splitWhitespaceSegments,
  writeDiffShowWhitespace,
} from './diffWhitespace';

describe('splitWhitespaceSegments', () => {
  it('returns an empty list for an empty line', () => {
    expect(splitWhitespaceSegments('')).toEqual([]);
  });

  it('keeps plain text without whitespace as one segment', () => {
    expect(splitWhitespaceSegments('const')).toEqual([{ kind: 'text', text: 'const' }]);
  });

  it('splits leading, inline and trailing spaces and tabs individually', () => {
    expect(splitWhitespaceSegments('  const\t\tx = 1 ')).toEqual([
      { kind: 'space', text: ' ' },
      { kind: 'space', text: ' ' },
      { kind: 'text', text: 'const' },
      { kind: 'tab', text: '\t' },
      { kind: 'tab', text: '\t' },
      { kind: 'text', text: 'x' },
      { kind: 'space', text: ' ' },
      { kind: 'text', text: '=' },
      { kind: 'space', text: ' ' },
      { kind: 'text', text: '1' },
      { kind: 'space', text: ' ' },
    ]);
  });

  it('marks a trailing carriage return', () => {
    expect(splitWhitespaceSegments('const\r')).toEqual([
      { kind: 'text', text: 'const' },
      { kind: 'cr', text: '\r' },
    ]);
  });

  it('reconstructs the original text verbatim across all segments', () => {
    const sample = '\t  return foo(a,  b);\t ';
    const rebuilt = splitWhitespaceSegments(sample)
      .map((segment) => segment.text)
      .join('');
    expect(rebuilt).toBe(sample);
  });

  it('reconstructs mixed line endings without keeping carriage returns in text runs', () => {
    const sample = 'a\r\nb\t c ';
    const segments = splitWhitespaceSegments(sample);
    expect(segments.map((segment) => segment.text).join('')).toBe(sample);
    for (const segment of segments) {
      if (segment.kind === 'text') expect(segment.text).not.toContain('\r');
    }
  });
});

describe('diff whitespace preference', () => {
  it('defaults to false and persists true in storage', () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => map.set(key, value),
      removeItem: (key: string) => map.delete(key),
    };
    const getStorage = () => storage;

    expect(readDiffShowWhitespace(getStorage)).toBe(false);

    writeDiffShowWhitespace(true, getStorage);
    expect(map.get(DIFF_SHOW_WHITESPACE_STORAGE_KEY)).toBe('1');
    expect(readDiffShowWhitespace(getStorage)).toBe(true);

    writeDiffShowWhitespace(false, getStorage);
    expect(map.has(DIFF_SHOW_WHITESPACE_STORAGE_KEY)).toBe(false);
    expect(readDiffShowWhitespace(getStorage)).toBe(false);
  });

  it('tolerates unavailable storage', () => {
    const throwing = () => {
      throw new Error('storage blocked');
    };
    expect(readDiffShowWhitespace(throwing)).toBe(false);
    expect(() => writeDiffShowWhitespace(true, throwing)).not.toThrow();
  });
});
