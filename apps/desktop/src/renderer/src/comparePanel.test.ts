import { describe, expect, it } from 'vitest';
import {
  applyCompareSeed,
  nextCompare,
  type CompareSelection,
  type CompareTrigger,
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
