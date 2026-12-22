import { describe, expect, it } from 'vitest';
import { findTerminalFileLinks, type BufferLineLike } from './terminalFileLinks';

function fakeLine(cells: string[]): BufferLineLike {
  return {
    length: cells.length,
    getCell(x: number) {
      const chars = cells[x];
      if (chars === undefined) return undefined;
      return { getChars: () => chars, getWidth: () => (chars === '' ? 1 : 1) };
    },
  };
}

/** A character cell that occupies two columns (wide CJK glyph, emoji). */
function wideCell(chars: string): { getChars(): string; getWidth(): number } {
  return { getChars: () => chars, getWidth: () => 2 };
}

/** The zero-width spacer cell xterm writes after a wide character. */
const SPACER = { getChars: () => '', getWidth: () => 0 };

/** A line built from ready-made cells, so wide characters can be modelled. */
function cellLine(cells: readonly { getChars(): string; getWidth(): number }[]): BufferLineLike {
  return {
    length: cells.length,
    getCell(x: number) {
      return cells[x];
    },
  };
}

/** One cell per character of `value`. */
function charCells(value: string): { getChars(): string; getWidth(): number }[] {
  return [...value].map((char) => ({
    getChars: () => char,
    getWidth: () => (char === ' ' ? 1 : 1),
  }));
}

describe('findTerminalFileLinks', () => {
  // `end` is exclusive, so `endX` is the 1-based column of the last character
  // of the reference (`src/a.ts:12` ends at column 11).
  it('reports the columns of a reference at the start of the line', () => {
    expect(findTerminalFileLinks(fakeLine([...'src/a.ts:12']))).toEqual([
      { startX: 1, endX: 11, text: 'src/a.ts:12' },
    ]);
  });

  it('shifts the columns of a reference in the middle of a line', () => {
    const links = findTerminalFileLinks(fakeLine([...'see src/a.ts:1 and more']));
    expect(links).toEqual([{ startX: 5, endX: 14, text: 'src/a.ts:1' }]);
  });

  it('reports two references on one line in order', () => {
    const links = findTerminalFileLinks(fakeLine([...'a.ts:1 b/c.ts:22']));
    expect(links).toEqual([
      { startX: 1, endX: 6, text: 'a.ts:1' },
      { startX: 8, endX: 16, text: 'b/c.ts:22' },
    ]);
  });

  it('skips the spacer cell of a wide character before the reference', () => {
    // `日` occupies columns 1-2 (its spacer is the cell at x=1) and a blank cell
    // at x=2 ends the token, so `src/a.ts:3` starts at x=3 and its last
    // character sits at x=12.
    const line = cellLine([wideCell('日'), SPACER, ...charCells(' '), ...charCells('src/a.ts:3')]);
    expect(findTerminalFileLinks(line)).toEqual([{ startX: 4, endX: 13, text: 'src/a.ts:3' }]);
  });

  it('maps each character of a multi-character cell to its own column', () => {
    // One cell carrying the whole line: no cell is wide, so every character
    // still maps to the same column and the range stays on that column.
    const line = cellLine([
      { getChars: () => 'src/a.ts:3', getWidth: () => 1 },
      ...charCells(' x'),
    ]);
    expect(findTerminalFileLinks(line)).toEqual([{ startX: 1, endX: 1, text: 'src/a.ts:3' }]);
  });

  it('maps an astral wide character to one column per code unit', () => {
    // `😀` is a surrogate pair in one width-2 cell, so it takes columns 1-2 and
    // its spacer is the cell at x=1. A blank cell at x=2 ends the token, so
    // `src/a.ts:12` starts at x=3 (column 4) and ends at x=13 (column 14).
    const line = cellLine([
      wideCell('\u{1F600}'),
      SPACER,
      ...charCells(' '),
      ...charCells('src/a.ts:12'),
    ]);
    expect(findTerminalFileLinks(line)).toEqual([{ startX: 4, endX: 14, text: 'src/a.ts:12' }]);
  });

  it('maps an astral narrow character to one column per code unit', () => {
    // `✅` is a surrogate pair in a width-1 cell (x=0), the space is at x=1, so
    // `src/a.ts:12` starts at x=2 (column 3) and ends at x=12 (column 13).
    const astral = { getChars: () => '\u2705', getWidth: () => 1 };
    const line = cellLine([astral, ...charCells(' '), ...charCells('src/a.ts:12')]);
    expect(findTerminalFileLinks(line)).toEqual([{ startX: 3, endX: 13, text: 'src/a.ts:12' }]);
  });

  it('keeps the columns of the reference after a combining sequence', () => {
    // One width-1 cell carries `e` and its combining accent (`e\u0301`, two
    // code units) at x=0; the space is at x=1; the reference starts at x=2 and
    // its last character sits at x=12.
    const combining = { getChars: () => 'e\u0301', getWidth: () => 1 };
    const refStart = 2;
    const refLast = refStart + 'src/a.ts:12'.length - 1;
    const cells = [combining, ...charCells(' '), ...charCells('src/a.ts:12')];
    expect(findTerminalFileLinks(cellLine(cells))).toEqual([
      { startX: refStart + 1, endX: refLast + 1, text: 'src/a.ts:12' },
    ]);
  });

  it('reports a GitHub-style #L anchor as one link', () => {
    const ref = 'src/BqlCommand.cs#L1170';
    expect(findTerminalFileLinks(fakeLine([...`see ${ref} now`]))).toEqual([
      { startX: 5, endX: 4 + ref.length, text: ref },
    ]);
  });

  it('returns nothing for a line without a reference', () => {
    expect(findTerminalFileLinks(fakeLine([...'just some output']))).toEqual([]);
  });

  it('returns nothing for an empty line', () => {
    expect(findTerminalFileLinks(fakeLine([]))).toEqual([]);
    expect(findTerminalFileLinks(cellLine([]))).toEqual([]);
  });

  it('returns nothing for a URL', () => {
    expect(findTerminalFileLinks(fakeLine([...'see https://example.com/a.ts:12 now']))).toEqual([]);
  });

  it('ignores cells that are missing', () => {
    const line: BufferLineLike = {
      length: 4,
      getCell: () => undefined,
    };
    expect(findTerminalFileLinks(line)).toEqual([]);
  });
});
