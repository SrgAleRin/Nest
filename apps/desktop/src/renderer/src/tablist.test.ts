import { describe, expect, it } from 'vitest';
import { tablistMove, tablistTargetIndex } from './tablist';

describe('tablistMove', () => {
  it('maps the arrows, Home and End', () => {
    expect(tablistMove('ArrowLeft')).toBe('previous');
    expect(tablistMove('ArrowRight')).toBe('next');
    expect(tablistMove('Home')).toBe('first');
    expect(tablistMove('End')).toBe('last');
  });

  it('leaves every other key alone', () => {
    expect(tablistMove('ArrowUp')).toBeNull();
    expect(tablistMove('Enter')).toBeNull();
    expect(tablistMove('Tab')).toBeNull();
  });
});

describe('tablistTargetIndex', () => {
  it('steps to the neighbours and wraps around', () => {
    expect(tablistTargetIndex('next', 0, 3)).toBe(1);
    expect(tablistTargetIndex('next', 2, 3)).toBe(0);
    expect(tablistTargetIndex('previous', 1, 3)).toBe(0);
    expect(tablistTargetIndex('previous', 0, 3)).toBe(2);
  });

  it('jumps to the edges', () => {
    expect(tablistTargetIndex('first', 2, 3)).toBe(0);
    expect(tablistTargetIndex('last', 0, 3)).toBe(2);
  });

  it('starts from the edge the step points to without a current tab', () => {
    expect(tablistTargetIndex('next', -1, 3)).toBe(0);
    expect(tablistTargetIndex('previous', -1, 3)).toBe(2);
  });

  it('has no tab to move to in an empty strip', () => {
    expect(tablistTargetIndex('next', -1, 0)).toBe(0);
    expect(tablistTargetIndex('last', 0, 0)).toBe(0);
  });
});
