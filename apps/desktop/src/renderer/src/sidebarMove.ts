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

/** True when `moveTaskInGroup` would return an order for this direction. */
export function canMoveTaskInGroup(
  orderedIds: readonly string[],
  taskId: string,
  direction: MoveDirection,
  options?: MoveTaskOptions,
): boolean {
  return moveTaskInGroup(orderedIds, taskId, direction, options) !== null;
}
