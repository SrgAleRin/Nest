import { describe, expect, it } from 'vitest';
import {
  applyCompareSeed,
  nextCompare,
  type CompareSelection,
  type CompareTrigger,
  compareRefBlur,
  compareRefDraft,
  compareRefKey,
  compareRefOptions,
  compareRefRank,
  compareRefRows,
  filterCompareRefs,
  type CompareRefOption,
} from './comparePanel';

const empty: CompareSelection = { base: '', head: '' };
const seed: CompareSelection = { base: 'main', head: 'feature' };

function trigger(overrides: Partial<CompareTrigger> = {}): CompareTrigger {
  return { base: 'main', head: 'feature', nonce: 0, refreshKey: 0, reloadKey: 0, ...overrides };
}

describe('compare branch seed', () => {
  it('fills an empty pair while nothing was picked by hand', () => {
    expect(applyCompareSeed(empty, seed, false)).toEqual({ base: 'main', head: 'feature' });
  });

  it('keeps a head that is already set and only fills the base', () => {
    expect(applyCompareSeed({ base: '', head: 'release/1.2' }, seed, false)).toEqual({
      base: 'main',
      head: 'release/1.2',
    });
  });

  it('does not re-seed a pair that already has a base', () => {
    expect(applyCompareSeed({ base: 'origin/main', head: 'HEAD' }, seed, false)).toBeNull();
  });

  it('never overwrites a pair the user picked by hand', () => {
    expect(applyCompareSeed(empty, seed, true)).toBeNull();
    expect(applyCompareSeed({ base: 'origin/main', head: 'feature' }, seed, true)).toBeNull();
  });

  it('does nothing without a base to seed', () => {
    expect(applyCompareSeed(empty, { base: '', head: 'HEAD' }, false)).toBeNull();
  });
});

describe('compare request trigger', () => {
  it('runs once on mount for a stored pair', () => {
    expect(nextCompare(null, trigger())).toEqual({ base: 'main', head: 'feature' });
  });

  it('does not run again when nothing changed', () => {
    expect(nextCompare(trigger(), trigger())).toBeNull();
  });

  it('runs when the pair changes', () => {
    expect(nextCompare(trigger(), trigger({ base: 'origin/main' }))).toEqual({
      base: 'origin/main',
      head: 'feature',
    });
    expect(nextCompare(trigger(), trigger({ head: 'HEAD' }))).toEqual({
      base: 'main',
      head: 'HEAD',
    });
  });

  it('runs when the parent refreshes or the user presses Refresh', () => {
    expect(nextCompare(trigger(), trigger({ refreshKey: 1 }))).not.toBeNull();
    expect(nextCompare(trigger(), trigger({ reloadKey: 1 }))).not.toBeNull();
  });

  it('re-applies the same pair for an external request (nonce)', () => {
    expect(nextCompare(trigger({ nonce: 3 }), trigger({ nonce: 4 }))).toEqual({
      base: 'main',
      head: 'feature',
    });
  });

  it('does not repeat an external request whose nonce was already applied', () => {
    expect(nextCompare(trigger({ nonce: 3 }), trigger({ nonce: 3 }))).toBeNull();
  });

  it('never requests a comparison for an empty base', () => {
    expect(nextCompare(trigger(), trigger({ base: '', head: 'HEAD' }))).toBeNull();
    expect(nextCompare(null, trigger({ base: '' }))).toBeNull();
  });
});

/** A picker list: a local branch, a remote one and a name git no longer lists. */
const options: CompareRefOption[] = compareRefOptions(
  ['feature', 'feature/x', 'main'],
  ['origin/feature', 'origin/main'],
  { head: true, stale: ['release/1.0'] },
);

const names = (rows: readonly { name: string }[]): string[] => rows.map((row) => row.name);

describe('compare ref options', () => {
  it('offers HEAD, the stale value, then the local and the remote branches', () => {
    expect(names(options)).toEqual([
      'HEAD',
      'release/1.0',
      'feature',
      'feature/x',
      'main',
      'origin/feature',
      'origin/main',
    ]);
    expect(options[0]?.group).toBe('head');
    expect(options[1]?.group).toBe('stale');
    expect(options[2]?.group).toBe('local');
    expect(options[5]?.group).toBe('remote');
  });

  it('offers a name once, even when two sources carry it', () => {
    const deduped = compareRefOptions(['main'], ['main', 'origin/main'], { stale: ['main'] });
    expect(names(deduped)).toEqual(['main', 'origin/main']);
  });

  it('leaves HEAD out of the base picker', () => {
    expect(names(compareRefOptions(['main'], []))).toEqual(['main']);
  });
});

describe('compare ref ranking', () => {
  it('ranks an exact match first, then prefix, then substring, stably inside a rank', () => {
    const list = compareRefOptions(['feature', 'feature/x', 'feat', 're-feature', 'main'], []);
    const rows = filterCompareRefs(list, 'feature');
    expect(names(rows)).toEqual(['feature', 'feature/x', 're-feature']);
    expect(rows.map((row) => row.rank)).toEqual([0, 1, 2]);
  });

  it('keeps the git order inside one rank', () => {
    const list = compareRefOptions(['a/x', 'a/y', 'b'], []);
    expect(names(filterCompareRefs(list, 'a/'))).toEqual(['a/x', 'a/y']);
  });

  it('matches without case', () => {
    expect(compareRefRank('feature/login', 'FEATURE')).toBe(1);
    expect(names(filterCompareRefs(options, 'ORIGIN/M'))).toEqual(['origin/main']);
  });

  it('matches a Cyrillic branch name', () => {
    const list = compareRefOptions(['мастер', 'фича/поиск', 'main'], []);
    expect(names(filterCompareRefs(list, 'МАСТ'))).toEqual(['мастер']);
    expect(names(filterCompareRefs(list, 'поис'))).toEqual(['фича/поиск']);
  });

  it('matches nothing when nothing contains the text', () => {
    expect(filterCompareRefs(options, 'no-such-branch')).toEqual([]);
    expect(compareRefRank('main', 'no-such-branch')).toBeNull();
  });

  it('lists every option in git order while the query is empty', () => {
    const rows = filterCompareRefs(options, '   ');
    expect(names(rows)).toEqual(names(options));
    expect(rows.every((row) => row.rank === 2)).toBe(true);
  });
});

describe('compare ref manual entry', () => {
  it('offers the typed text when no option has that name', () => {
    expect(compareRefDraft(options, ' release/9.9 ')).toBe('release/9.9');
  });

  it('offers nothing for an option name, whatever the case', () => {
    expect(compareRefDraft(options, 'feature')).toBeNull();
    expect(compareRefDraft(options, 'HEAD')).toBeNull();
    expect(compareRefDraft(options, 'Feature')).toBeNull();
  });

  it('offers nothing for blank text', () => {
    expect(compareRefDraft(options, '  ')).toBeNull();
  });

  it('sits last, after every match', () => {
    const rows = compareRefRows(options, 'feat');
    expect(names(rows)).toEqual(['feature', 'feature/x', 'origin/feature', 'feat']);
    expect(rows.at(-1)).toMatchObject({ name: 'feat', group: 'typed', rank: 3 });
  });

  it('is the only row when nothing matches, so the text can still be committed', () => {
    const rows = compareRefRows(options, 'no-such-branch');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'no-such-branch', group: 'typed' });
  });
});

describe('compare ref keys', () => {
  const rows = compareRefRows(options, 'feature');

  it('commits nothing while a character is typed', () => {
    for (const key of ['f', 'e', 'a', 'Backspace', ' ', 'Tab', 'Shift']) {
      expect(compareRefKey(key, rows, 0)).toEqual({ type: 'none' });
    }
  });

  it('moves the highlight with the arrow keys and wraps around', () => {
    expect(compareRefKey('ArrowDown', rows, 0)).toEqual({ type: 'move', active: 1 });
    expect(compareRefKey('ArrowUp', rows, 0)).toEqual({ type: 'move', active: 2 });
    expect(compareRefKey('ArrowDown', rows, 2)).toEqual({ type: 'move', active: 0 });
  });

  it('commits the highlighted row on Enter, the typed text when it is the only row', () => {
    expect(compareRefKey('Enter', rows, 1)).toEqual({ type: 'commit', name: 'feature/x' });
    const manual = compareRefRows(options, 'no-such-branch');
    expect(compareRefKey('Enter', manual, 0)).toEqual({ type: 'commit', name: 'no-such-branch' });
  });

  it('closes on Escape', () => {
    expect(compareRefKey('Escape', rows, 0)).toEqual({ type: 'close' });
  });
});

describe('compare ref blur', () => {
  it('commits text the list does not know, so an unlisted ref is one blur away', () => {
    expect(compareRefBlur('release/9.9', 'main', options)).toBe('release/9.9');
    expect(compareRefBlur('  release/9.9 ', 'main', options)).toBe('release/9.9');
  });

  it('drops a search fragment that still matches a known ref', () => {
    // `feat` finds `feature` and `feature/x`: it is a filter, not a ref.
    expect(compareRefBlur('feat', 'HEAD', options)).toBeNull();
    expect(compareRefBlur('origin', 'HEAD', options)).toBeNull();
    expect(compareRefBlur(' Feature ', 'HEAD', options)).toBeNull();
  });

  it('commits nothing for the value already on screen or for an empty field', () => {
    expect(compareRefBlur('main', 'main', options)).toBeNull();
    expect(compareRefBlur('', 'main', options)).toBeNull();
    expect(compareRefBlur('   ', 'main', options)).toBeNull();
  });
});
