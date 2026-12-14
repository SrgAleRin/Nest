import { describe, expect, it } from 'vitest';
import {
  canMoveTaskInGroup,
  moveTaskInGroup,
  type MoveDirection,
  type MoveTaskOptions,
} from './sidebarMove';

/** A caller's view of one case, checked for both the move and the predicate. */
function move(
  orderedIds: readonly string[],
  taskId: string,
  direction: MoveDirection,
  options?: MoveTaskOptions,
): string[] | null {
  const result = moveTaskInGroup(orderedIds, taskId, direction, options);
  // The predicate is defined as `moveTaskInGroup(...) !== null`, so every case
  // below checks both at once instead of restating the expectation twice.
  expect(canMoveTaskInGroup(orderedIds, taskId, direction, options)).toBe(result !== null);
  return result;
}

const THREE = ['a', 'b', 'c'] as const;

describe('moveTaskInGroup', () => {
  it('moves the middle of three ids up and down', () => {
    expect(move(THREE, 'b', 'up')).toEqual(['b', 'a', 'c']);
    expect(move(THREE, 'b', 'down')).toEqual(['a', 'c', 'b']);
  });

  it('moves the outer ids inwards', () => {
    expect(move(THREE, 'a', 'down')).toEqual(['b', 'a', 'c']);
    expect(move(THREE, 'c', 'up')).toEqual(['a', 'c', 'b']);
  });

  it('returns null at both edges', () => {
    expect(move(THREE, 'a', 'up')).toBeNull();
    expect(move(THREE, 'c', 'down')).toBeNull();
  });

  it('returns null for an unknown id', () => {
    expect(move(THREE, 'zzz', 'up')).toBeNull();
    expect(move(THREE, 'zzz', 'down')).toBeNull();
  });

  it('returns null for an empty array and for a single id', () => {
    expect(move([], 'a', 'up')).toBeNull();
    expect(move([], 'a', 'down')).toBeNull();
    expect(move(['a'], 'a', 'up')).toBeNull();
    expect(move(['a'], 'a', 'down')).toBeNull();
    expect(move(['a'], 'b', 'up')).toBeNull();
  });

  it('does not mutate the input array', () => {
    const ordered = ['a', 'b', 'c'];
    const before = [...ordered];
    const fixedIds = new Set(['a']);
    expect(moveTaskInGroup(ordered, 'c', 'up', { fixedIds })).toEqual(['a', 'c', 'b']);
    expect(moveTaskInGroup(ordered, 'b', 'down')).toEqual(['a', 'c', 'b']);
    expect(ordered).toEqual(before);
    expect(ordered).toEqual(['a', 'b', 'c']);
    expect(before).toEqual(['a', 'b', 'c']);
  });
});

describe('moveTaskInGroup with fixed ids', () => {
  it('blocks both directions of a fixed id in the middle', () => {
    const fixedIds = new Set(['b']);
    expect(move(THREE, 'b', 'up', { fixedIds })).toBeNull();
    expect(move(THREE, 'b', 'down', { fixedIds })).toBeNull();
    // `a` would displace the fixed `b`, `c` would too.
    expect(move(THREE, 'a', 'down', { fixedIds })).toBeNull();
    expect(move(THREE, 'c', 'up', { fixedIds })).toBeNull();
  });

  it('blocks only up past a fixed id at the top', () => {
    const fixedIds = new Set(['a']);
    expect(move(THREE, 'b', 'up', { fixedIds })).toBeNull();
    expect(move(THREE, 'b', 'down', { fixedIds })).toEqual(['a', 'c', 'b']);
    // The fixed id itself never moves; `c` only displaces `b`, not the fixed
    // `a`, so it may still step up.
    expect(move(THREE, 'a', 'down', { fixedIds })).toBeNull();
    expect(move(THREE, 'c', 'up', { fixedIds })).toEqual(['a', 'c', 'b']);
    expect(move(THREE, 'c', 'down', { fixedIds })).toBeNull();
  });

  it('leaves ids movable when no fixed set is passed', () => {
    expect(move(THREE, 'a', 'down')).toEqual(['b', 'a', 'c']);
    expect(move(THREE, 'a', 'down', {})).toEqual(['b', 'a', 'c']);
    expect(move(THREE, 'a', 'down', { fixedIds: new Set() })).toEqual(['b', 'a', 'c']);
  });
});
