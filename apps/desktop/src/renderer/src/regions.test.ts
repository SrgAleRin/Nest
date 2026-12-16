import { describe, expect, it } from 'vitest';
import { REGION_ORDER, nextRegion, regionOf } from './regions';

describe('regionOf', () => {
  it('names the three columns', () => {
    expect(regionOf('left')).toBe('left');
    expect(regionOf('center')).toBe('center');
    expect(regionOf('right')).toBe('right');
  });

  it('has no region for anything else', () => {
    expect(regionOf(null)).toBeNull();
    expect(regionOf(undefined)).toBeNull();
    expect(regionOf('status-bar')).toBeNull();
  });
});

describe('nextRegion', () => {
  it('walks left to right and wraps around', () => {
    expect(nextRegion('left', REGION_ORDER, 1)).toBe('center');
    expect(nextRegion('center', REGION_ORDER, 1)).toBe('right');
    expect(nextRegion('right', REGION_ORDER, 1)).toBe('left');
  });

  it('walks backwards and wraps around', () => {
    expect(nextRegion('left', REGION_ORDER, -1)).toBe('right');
    expect(nextRegion('center', REGION_ORDER, -1)).toBe('left');
    expect(nextRegion('right', REGION_ORDER, -1)).toBe('center');
  });

  it('skips a region that is not on screen', () => {
    const withoutLeft = ['center', 'right'] as const;
    expect(nextRegion('right', withoutLeft, 1)).toBe('center');
    expect(nextRegion('center', withoutLeft, -1)).toBe('right');
  });

  it('starts at the edge the step points to when the focus is outside', () => {
    expect(nextRegion(null, REGION_ORDER, 1)).toBe('left');
    expect(nextRegion(null, REGION_ORDER, -1)).toBe('right');
  });

  it('falls back to the edge when the focus is in a region that went away', () => {
    expect(nextRegion('left', ['center'], 1)).toBe('center');
    expect(nextRegion('left', ['center'], -1)).toBe('center');
  });

  it('stays put when only one region is on screen', () => {
    expect(nextRegion('center', ['center'], 1)).toBe('center');
    expect(nextRegion('center', ['center'], -1)).toBe('center');
  });

  it('has nowhere to go without a region', () => {
    expect(nextRegion('left', [], 1)).toBeNull();
    expect(nextRegion(null, [], -1)).toBeNull();
  });
});
