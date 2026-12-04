import { describe, expect, it } from 'vitest';
import { changeNavigation, rowKeyIndex } from './diffChangeNavigation';

const rows = [{ key: 'file:a' }, { key: 'line:b' }, { key: 'file:c' }];

describe('rowKeyIndex', () => {
  it('finds a row again after the build that produced it is gone', () => {
    const before = [{ key: 'file:a' }, { key: 'line:b' }];
    const after = [{ key: 'file:a' }, { key: 'line:b' }];
    expect(after.indexOf(before[1] as never)).toBe(-1);
    expect(rowKeyIndex(after, before[1]?.key ?? null)).toBe(1);
  });

  it('reports no landing for a missing key', () => {
    expect(rowKeyIndex(rows, 'file:gone')).toBe(-1);
    expect(rowKeyIndex(rows, null)).toBe(-1);
  });
});

describe('changeNavigation', () => {
  const blocks = [2, 40];

  it('keeps both directions when neither change is reached', () => {
    expect(changeNavigation(blocks, 0, 10, -1)).toEqual({ previous: undefined, next: 2 });
  });

  it('counts the change the reader landed on as reached', () => {
    expect(changeNavigation(blocks, 2, 12, 2)).toEqual({ previous: undefined, next: 40 });
    expect(changeNavigation(blocks, 40, 50, 40)).toEqual({ previous: 2, next: undefined });
  });

  it('offers the change under the viewport when the jump is not on screen', () => {
    // The virtualiser scrolled away from the landing: the reader is where the
    // viewport is, and that change is still ahead.
    expect(changeNavigation(blocks, 30, 39, 2)).toEqual({ previous: 2, next: 40 });
  });
});
