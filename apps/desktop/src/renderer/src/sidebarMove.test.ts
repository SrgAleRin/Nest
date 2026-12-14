import { describe, expect, it } from 'vitest';
import {
  canMoveTask,
  canMoveTaskInGroup,
  moveTaskInGroup,
  planTaskMove,
  type MoveDirection,
  type MoveTaskOptions,
  type TaskMoveCandidate,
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

/** A caller's view of one case, checked for both the move and the predicate. */
function plan(
  candidates: readonly TaskMoveCandidate[],
  taskId: string,
  direction: MoveDirection,
): string[] | null {
  const result = planTaskMove(candidates, taskId, direction);
  expect(canMoveTask(candidates, taskId, direction)).toBe(result !== null);
  return result;
}

const WITH_CHECKOUT: TaskMoveCandidate[] = [
  { id: 'checkout', isCheckout: true },
  { id: 'a', isCheckout: false },
  { id: 'b', isCheckout: false },
];

const WORKTREES_ONLY: TaskMoveCandidate[] = [
  { id: 'a', isCheckout: false },
  { id: 'b', isCheckout: false },
  { id: 'c', isCheckout: false },
];

describe('planTaskMove', () => {
  it('blocks the step up over a checkout at the top but not the step down', () => {
    expect(plan(WITH_CHECKOUT, 'a', 'up')).toBeNull();
    expect(plan(WITH_CHECKOUT, 'a', 'down')).toEqual(['checkout', 'b', 'a']);
    expect(canMoveTask(WITH_CHECKOUT, 'a', 'up')).toBe(false);
    expect(canMoveTask(WITH_CHECKOUT, 'a', 'down')).toBe(true);
  });

  it('never moves the checkout itself', () => {
    expect(plan(WITH_CHECKOUT, 'checkout', 'up')).toBeNull();
    expect(plan(WITH_CHECKOUT, 'checkout', 'down')).toBeNull();
  });

  it('moves freely in a group without a checkout', () => {
    expect(plan(WORKTREES_ONLY, 'a', 'down')).toEqual(['b', 'a', 'c']);
    expect(plan(WORKTREES_ONLY, 'b', 'up')).toEqual(['b', 'a', 'c']);
    expect(plan(WORKTREES_ONLY, 'c', 'up')).toEqual(['a', 'c', 'b']);
    expect(plan(WORKTREES_ONLY, 'a', 'up')).toBeNull();
    expect(plan(WORKTREES_ONLY, 'c', 'down')).toBeNull();
  });

  it('returns null for an unknown id', () => {
    expect(plan(WITH_CHECKOUT, 'zzz', 'up')).toBeNull();
    expect(plan(WITH_CHECKOUT, 'zzz', 'down')).toBeNull();
    expect(plan([], 'a', 'up')).toBeNull();
  });

  it('returns only ids, in the candidates\u2019 order', () => {
    const next = plan(WORKTREES_ONLY, 'a', 'down');
    expect(next).not.toBeNull();
    // A plain array, so the caller can persist it as is.
    expect([...(next ?? [])]).toEqual(['b', 'a', 'c']);
  });

  it('does not mutate the candidates', () => {
    const candidates = WORKTREES_ONLY.map((candidate) => ({ ...candidate }));
    plan(candidates, 'a', 'down');
    expect(candidates.map((candidate) => candidate.id)).toEqual(['a', 'b', 'c']);
  });
});
