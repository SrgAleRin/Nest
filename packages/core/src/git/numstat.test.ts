import { describe, expect, it } from 'vitest';
import { mergeNumstat, parseNumstat, sumNumstat, type Numstat } from './numstat.js';

describe('parseNumstat', () => {
  it('parses a normal path and a binary path', () => {
    const stats = parseNumstat('12\t3\tsrc/app.ts\0-\t-\tlogo.png\0');
    expect(stats.get('src/app.ts')).toEqual({ additions: 12, deletions: 3 });
    expect(stats.get('logo.png')).toEqual({ additions: null, deletions: null });
  });

  it('marks a duplicated path unknown and leaves a normal path alone', () => {
    const stats = parseNumstat(
      '0\t0\tf.txt\0' + '1\t1\tf.txt\0' + '4\t5\tother.txt\0' + '9\t9\tf.txt\0',
    );
    expect(stats.get('f.txt')).toEqual({ additions: null, deletions: null });
    expect(stats.get('other.txt')).toEqual({ additions: 4, deletions: 5 });
  });

  it('keeps a binary path unknown', () => {
    const stats = parseNumstat('-\t-\tf.bin\0-\t-\tf.bin\0');
    expect(stats.get('f.bin')).toEqual({ additions: null, deletions: null });
  });
});

describe('sumNumstat', () => {
  const side = (entries: Record<string, { additions: number | null; deletions: number | null }>) =>
    new Map(Object.entries(entries)) as Numstat;

  it('keeps the existing sum for known counters', () => {
    const total = sumNumstat({
      staged: side({ 'a.ts': { additions: 2, deletions: 1 } }),
      unstaged: side({ 'a.ts': { additions: 3, deletions: 4 } }),
    });
    expect(total.get('a.ts')).toEqual({ additions: 5, deletions: 5 });
  });

  it('makes the sum unknown when either side is unknown', () => {
    const total = sumNumstat({
      staged: side({ 'a.ts': { additions: 2, deletions: 1 } }),
      unstaged: side({ 'a.ts': { additions: null, deletions: null } }),
    });
    expect(total.get('a.ts')).toEqual({ additions: null, deletions: null });
  });

  it('makes the sum unknown when an unknown target is merged into', () => {
    const target: Numstat = new Map([['a.ts', { additions: null, deletions: null }]]);
    mergeNumstat(target, side({ 'a.ts': { additions: 2, deletions: 1 } }));
    expect(target.get('a.ts')).toEqual({ additions: null, deletions: null });
  });
});
