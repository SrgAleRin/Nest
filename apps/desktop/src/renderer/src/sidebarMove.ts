/**
 * The one-step move behind the sidebar's `Move up` / `Move down` actions, as a
 * pure function. No React, no store, no I/O: the caller decides how to persist
 * the new order.
 */

/** The direction a card travels in the displayed order. */
export type MoveDirection = 'up' | 'down';

export interface MoveTaskOptions {
  /** Ids that never move and are never displaced, e.g. the main checkout. */
  fixedIds?: ReadonlySet<string>;
}

/**
 * Moves `taskId` one step inside the displayed order of its group.
 * Returns the new order, or `null` when the task cannot move that way.
 * The input array is never mutated.
 */
export function moveTaskInGroup(
  orderedIds: readonly string[],
  taskId: string,
  direction: MoveDirection,
  options?: MoveTaskOptions,
): string[] | null {
  const index = orderedIds.indexOf(taskId);
  if (index < 0) return null;
  if (orderedIds.length < 2) return null;

  const fixedIds = options?.fixedIds;
  if (fixedIds?.has(taskId)) return null;

  const target = direction === 'up' ? index - 1 : index + 1;
  if (target < 0 || target >= orderedIds.length) return null;
  // A fixed id is never displaced, so a card cannot swap places with it: a
  // main checkout is always first in its group and nothing may climb above it.
  if (fixedIds?.has(orderedIds[target]!)) return null;

  const next = [...orderedIds];
  next[index] = orderedIds[target]!;
  next[target] = taskId;
  return next;
}

export interface TaskMoveCandidate {
  id: string;
  /** The main checkout of a project: it never moves and is never displaced. */
  isCheckout: boolean;
}

/**
 * The new order of the group for moving `taskId` one step, or `null` when it
 * cannot move that way. Main checkouts are fixed.
 */
export function planTaskMove(
  candidates: readonly TaskMoveCandidate[],
  taskId: string,
  direction: MoveDirection,
): string[] | null {
  return moveTaskInGroup(
    candidates.map((candidate) => candidate.id),
    taskId,
    direction,
    { fixedIds: checkoutIds(candidates) },
  );
}

/** True when `planTaskMove` would return an order. */
export function canMoveTask(
  candidates: readonly TaskMoveCandidate[],
  taskId: string,
  direction: MoveDirection,
): boolean {
  return canMoveTaskInGroup(
    candidates.map((candidate) => candidate.id),
    taskId,
    direction,
    { fixedIds: checkoutIds(candidates) },
  );
}

/** The ids that never move, built from the candidates' `isCheckout` flags. */
function checkoutIds(candidates: readonly TaskMoveCandidate[]): Set<string> {
  return new Set(
    candidates.filter((candidate) => candidate.isCheckout).map((candidate) => candidate.id),
  );
}

/** True when `moveTaskInGroup` would return an order for this direction. */
export function canMoveTaskInGroup(
  orderedIds: readonly string[],
  taskId: string,
  direction: MoveDirection,
  options?: MoveTaskOptions,
): boolean {
  return moveTaskInGroup(orderedIds, taskId, direction, options) !== null;
}
