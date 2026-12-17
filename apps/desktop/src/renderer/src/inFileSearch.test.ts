import { describe, expect, it } from 'vitest';
import {
  MAX_IN_FILE_SEARCH_MATCHES,
  findLineMatchRanges,
  formatMatchCounter,
  searchDiffRows,
  searchPreviewLines,
  splitTextWithMatches,
  stepSearchMatchIndex,
} from './inFileSearch';
import type { SearchableDiffRow } from './inFileSearch';

describe('findLineMatchRanges', () => {
  it('returns nothing for an empty query', () => {
    expect(findLineMatchRanges('const x = 1;', '', true)).toEqual([]);
    expect(findLineMatchRanges('', '', false)).toEqual([]);
  });

  it('finds a single match with UTF-16 offsets', () => {
    expect(findLineMatchRanges('const answer = 42;', 'answer', true)).toEqual([
      { start: 6, end: 12 },
    ]);
  });

  it('finds multiple non-overlapping matches in order', () => {
    expect(findLineMatchRanges('a-b-a-b-a', 'a', true)).toEqual([
      { start: 0, end: 1 },
      { start: 4, end: 5 },
      { start: 8, end: 9 },
    ]);
    expect(findLineMatchRanges('cat cat cat', 'cat', true)).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 11 },
    ]);
  });

  it('advances past the whole match so overlapping patterns match once', () => {
    expect(findLineMatchRanges('aaa', 'aa', true)).toEqual([{ start: 0, end: 2 }]);
    expect(findLineMatchRanges('aaaa', 'aa', true)).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
  });

  it('matches case-insensitively when asked and keeps offsets in the original text', () => {
    expect(findLineMatchRanges('Needle and NEEDLE', 'needle', false)).toEqual([
      { start: 0, end: 6 },
      { start: 11, end: 17 },
    ]);
    expect(findLineMatchRanges('Needle and NEEDLE', 'needle', true)).toEqual([]);
    expect(findLineMatchRanges('Needle and NEEDLE', 'NEEDLE', true)).toEqual([
      { start: 11, end: 17 },
    ]);
  });

  it('returns nothing when the query is absent', () => {
    expect(findLineMatchRanges('const x = 1;', 'missing', false)).toEqual([]);
    expect(findLineMatchRanges('', 'x', false)).toEqual([]);
  });
});

describe('searchPreviewLines', () => {
  const lines = ['first alpha', 'beta and beta', 'ALPHA again'];

  it('collects matches across lines in order', () => {
    expect(searchPreviewLines(lines, 'alpha', false)).toEqual({
      matches: [
        { lineIndex: 0, start: 6, end: 11 },
        { lineIndex: 2, start: 0, end: 5 },
      ],
      capped: false,
    });
  });

  it('finds every match inside one line', () => {
    expect(searchPreviewLines(lines, 'beta', true)).toEqual({
      matches: [
        { lineIndex: 1, start: 0, end: 4 },
        { lineIndex: 1, start: 9, end: 13 },
      ],
      capped: false,
    });
  });

  it('returns no matches for an empty query', () => {
    expect(searchPreviewLines(lines, '', false)).toEqual({ matches: [], capped: false });
  });

  it('stops at the cap and reports the result as capped', () => {
    const result = searchPreviewLines(lines, 'beta', true, 1);
    expect(result).toEqual({ matches: [{ lineIndex: 1, start: 0, end: 4 }], capped: true });
  });

  it('does not report a capped result when the match count equals the cap', () => {
    const result = searchPreviewLines(lines, 'beta', true, 2);
    expect(result.capped).toBe(false);
    expect(result.matches).toHaveLength(2);
  });

  it('defaults the cap to MAX_IN_FILE_SEARCH_MATCHES', () => {
    const many = Array.from({ length: MAX_IN_FILE_SEARCH_MATCHES + 5 }, (_, index) => `x ${index}`);
    const result = searchPreviewLines(many, 'x', true);
    expect(result.matches).toHaveLength(MAX_IN_FILE_SEARCH_MATCHES);
    expect(result.capped).toBe(true);
  });
});

describe('searchDiffRows', () => {
  const rows: SearchableDiffRow[] = [
    { kind: 'file', file: { path: 'alpha.ts' } },
    { kind: 'hunk', hunk: { header: '@@ -1 +1 @@ alpha', section: 'alpha' } },
    { kind: 'line', line: { text: 'const alpha = 1;' } },
    { kind: 'comment', file: { path: 'alpha.ts' } },
    { kind: 'line', line: { text: 'alpha + ALPHA' } },
  ];

  it('searches only line rows and ignores file, hunk and comment rows', () => {
    expect(searchDiffRows(rows, 'alpha', false)).toEqual({
      matches: [
        { rowIndex: 2, start: 6, end: 11 },
        { rowIndex: 4, start: 0, end: 5 },
        { rowIndex: 4, start: 8, end: 13 },
      ],
      capped: false,
    });
  });

  it('respects case sensitivity', () => {
    expect(searchDiffRows(rows, 'ALPHA', true)).toEqual({
      matches: [{ rowIndex: 4, start: 8, end: 13 }],
      capped: false,
    });
  });

  it('skips line rows without text and rows of other kinds', () => {
    const sparse: SearchableDiffRow[] = [
      { kind: 'line' },
      { kind: 'stale-file' },
      { kind: 'line', line: { text: 'alpha' } },
    ];
    expect(searchDiffRows(sparse, 'alpha', true)).toEqual({
      matches: [{ rowIndex: 2, start: 0, end: 5 }],
      capped: false,
    });
  });

  it('stops at the cap and reports the result as capped', () => {
    expect(searchDiffRows(rows, 'alpha', false, 2)).toEqual({
      matches: [
        { rowIndex: 2, start: 6, end: 11 },
        { rowIndex: 4, start: 0, end: 5 },
      ],
      capped: true,
    });
  });

  it('returns no matches for an empty query', () => {
    expect(searchDiffRows(rows, '', false)).toEqual({ matches: [], capped: false });
  });
});

describe('stepSearchMatchIndex', () => {
  it('returns -1 when there is nothing to step through', () => {
    expect(stepSearchMatchIndex(-1, 0, 'next')).toBe(-1);
    expect(stepSearchMatchIndex(0, 0, 'prev')).toBe(-1);
    expect(stepSearchMatchIndex(3, -2, 'next')).toBe(-1);
  });

  it('enters the list from -1 in either direction', () => {
    expect(stepSearchMatchIndex(-1, 5, 'next')).toBe(0);
    expect(stepSearchMatchIndex(-1, 5, 'prev')).toBe(4);
  });

  it('enters the list when the current index is out of range', () => {
    expect(stepSearchMatchIndex(9, 4, 'next')).toBe(0);
    expect(stepSearchMatchIndex(9, 4, 'prev')).toBe(3);
  });

  it('wraps forward and backward', () => {
    expect(stepSearchMatchIndex(0, 3, 'next')).toBe(1);
    expect(stepSearchMatchIndex(2, 3, 'next')).toBe(0);
    expect(stepSearchMatchIndex(2, 3, 'prev')).toBe(1);
    expect(stepSearchMatchIndex(0, 3, 'prev')).toBe(2);
  });

  it('stays on the only match', () => {
    expect(stepSearchMatchIndex(0, 1, 'next')).toBe(0);
    expect(stepSearchMatchIndex(0, 1, 'prev')).toBe(0);
  });
});

describe('splitTextWithMatches', () => {
  it('returns one plain segment when there are no matches', () => {
    expect(splitTextWithMatches('plain text', [])).toEqual([
      { text: 'plain text', matchIndex: null },
    ]);
  });

  it('returns no segments for an empty line', () => {
    expect(splitTextWithMatches('', [])).toEqual([]);
    expect(splitTextWithMatches('', [{ start: 0, end: 0, globalIndex: 0 }])).toEqual([]);
  });

  it('splits a match in the middle of the line', () => {
    expect(splitTextWithMatches('abc', [{ start: 1, end: 2, globalIndex: 7 }])).toEqual([
      { text: 'a', matchIndex: null },
      { text: 'b', matchIndex: 7 },
      { text: 'c', matchIndex: null },
    ]);
  });

  it('splits a match at the start and at the end', () => {
    expect(splitTextWithMatches('abc', [{ start: 0, end: 1, globalIndex: 0 }])).toEqual([
      { text: 'a', matchIndex: 0 },
      { text: 'bc', matchIndex: null },
    ]);
    expect(splitTextWithMatches('abc', [{ start: 2, end: 3, globalIndex: 4 }])).toEqual([
      { text: 'ab', matchIndex: null },
      { text: 'c', matchIndex: 4 },
    ]);
  });

  it('keeps adjacent matches as separate segments without gaps', () => {
    expect(
      splitTextWithMatches('aabb', [
        { start: 0, end: 2, globalIndex: 0 },
        { start: 2, end: 4, globalIndex: 1 },
      ]),
    ).toEqual([
      { text: 'aa', matchIndex: 0 },
      { text: 'bb', matchIndex: 1 },
    ]);
  });

  it('handles several matches with text around them', () => {
    expect(
      splitTextWithMatches('x-one-y-two-z', [
        { start: 2, end: 5, globalIndex: 0 },
        { start: 8, end: 11, globalIndex: 1 },
      ]),
    ).toEqual([
      { text: 'x-', matchIndex: null },
      { text: 'one', matchIndex: 0 },
      { text: '-y-', matchIndex: null },
      { text: 'two', matchIndex: 1 },
      { text: '-z', matchIndex: null },
    ]);
  });

  it('orders and clamps out-of-range matches and drops overlaps', () => {
    expect(
      splitTextWithMatches('abc', [
        { start: 2, end: 9, globalIndex: 1 },
        { start: 0, end: 1, globalIndex: 0 },
        { start: 0, end: 2, globalIndex: 2 },
      ]),
    ).toEqual([
      { text: 'a', matchIndex: 0 },
      { text: 'b', matchIndex: 2 },
      { text: 'c', matchIndex: 1 },
    ]);
  });
});

describe('formatMatchCounter', () => {
  it('shows zero over zero without matches', () => {
    expect(formatMatchCounter(-1, 0)).toBe('0/0');
    expect(formatMatchCounter(0, 0, true)).toBe('0/0');
  });

  it('shows the one-based active position', () => {
    expect(formatMatchCounter(0, 5)).toBe('1/5');
    expect(formatMatchCounter(2, 5)).toBe('3/5');
  });

  it('falls back to the first match when nothing is active', () => {
    expect(formatMatchCounter(-1, 5)).toBe('1/5');
  });

  it('marks a capped result with a plus sign', () => {
    expect(formatMatchCounter(2, 5000, true)).toBe('3/5000+');
    expect(formatMatchCounter(-1, 5000, true)).toBe('1/5000+');
  });
});
