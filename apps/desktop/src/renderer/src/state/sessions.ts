import type { Session } from '@nest/shared';

/**
 * Session rows as the renderer knows them. Every mutation produces the next
 * state from the previous one, so an answer that arrives late can only touch the
 * rows it actually changed. Rows are keyed by id instead of kept in a plain
 * array, because a late `sessions.list` snapshot would otherwise replace newer
 * events: it would resurrect a tab that was closed meanwhile and drop one that
 * started meanwhile.
 */
interface Entry {
  session: Session;
  /** Local revision that last changed this row; older snapshots lose to it. */
  rev: number;
}

export interface SessionsState {
  entries: Record<string, Entry>;
  /** Tab order: the database order, with sessions started meanwhile appended. */
  order: string[];
  /** Ids removed locally, with the revision that removed them. */
  removed: Record<string, number>;
  /** Monotonic local revision counter. */
  rev: number;
}

export const emptySessions: SessionsState = { entries: {}, order: [], removed: {}, rev: 0 };

/** The revision a `sessions.list` request starts from; pass it back on arrival. */
export function snapshotBaseline(state: SessionsState): number {
  return state.rev;
}

export function listSessions(state: SessionsState): Session[] {
  return state.order
    .map((id) => state.entries[id]?.session)
    .filter((session): session is Session => session !== undefined);
}

export function sessionById(state: SessionsState, sessionId: string): Session | null {
  return state.entries[sessionId]?.session ?? null;
}

/**
 * A start or status event. A closed session never comes back: a `session:status`
 * emitted while the close was in flight must not reopen its tab.
 */
export function upsertSession(state: SessionsState, session: Session): SessionsState {
  if (state.removed[session.id] !== undefined) return state;
  const existing = state.entries[session.id];
  const rev = state.rev + 1;
  return {
    entries: { ...state.entries, [session.id]: { session, rev } },
    order: existing ? state.order : [...state.order, session.id],
    removed: state.removed,
    rev,
  };
}

export function upsertSessions(state: SessionsState, sessions: readonly Session[]): SessionsState {
  return sessions.reduce(upsertSession, state);
}

/** A local close: drop the row and remember it, so late data cannot restore it. */
export function removeSession(state: SessionsState, sessionId: string): SessionsState {
  const rev = state.rev + 1;
  const entries = { ...state.entries };
  delete entries[sessionId];
  return {
    entries,
    order: state.order.filter((id) => id !== sessionId),
    removed: { ...state.removed, [sessionId]: rev },
    rev,
  };
}

/**
 * Merge a snapshot taken from `baseline`. Rows closed after the request started
 * stay closed, rows that appeared or changed after it keep their newer local
 * value, and everything else comes from the snapshot.
 */
export function applySnapshot(
  state: SessionsState,
  rows: readonly Session[],
  baseline: number,
): SessionsState {
  const rev = state.rev + 1;
  const entries: Record<string, Entry> = {};
  const order: string[] = [];
  /** Rows a local change already touched after the request started. */
  const pinned = new Set<string>();

  for (const row of rows) {
    const removedAt = state.removed[row.id];
    if (removedAt !== undefined && removedAt > baseline) continue;
    const existing = state.entries[row.id];
    entries[row.id] = existing && existing.rev > baseline ? existing : { session: row, rev };
    if (existing && existing.rev > baseline) pinned.add(row.id);
    order.push(row.id);
  }

  for (const id of state.order) {
    if (entries[id]) continue;
    const entry = state.entries[id];
    // Not in the snapshot and untouched since the request: it was deleted by
    // something this window did not do, so the snapshot wins and it goes away.
    if (!entry || entry.rev <= baseline) continue;
    entries[id] = entry;
    order.push(id);
  }

  // A local change also owns where its row sits. Without this a `sessions.list`
  // answer taken before a drag would put the tabs back where they were.
  const localOrder = state.order.filter((id) => pinned.has(id));
  const slots: number[] = [];
  order.forEach((id, index) => {
    if (pinned.has(id)) slots.push(index);
  });
  if (localOrder.length === slots.length && slots.length > 1) {
    slots.forEach((slot, index) => {
      order[slot] = localOrder[index] ?? order[slot] ?? '';
    });
  }

  // Every tombstone at or below this baseline is already reflected by the
  // snapshot, so keeping it would only grow the map.
  const removed: Record<string, number> = {};
  for (const [id, removedAt] of Object.entries(state.removed)) {
    if (removedAt > baseline) removed[id] = removedAt;
  }

  return { entries, order, removed, rev };
}

/**
 * Applies a dragged tab order to one task. Sessions of other tasks keep their
 * slots, sessions of this task the caller did not list stay after the listed
 * ones, and an order that changes nothing returns the very same state.
 */
export function reorderTaskSessions(
  state: SessionsState,
  taskId: string,
  sessionIds: readonly string[],
): SessionsState {
  const own = state.order.filter((id) => state.entries[id]?.session.taskId === taskId);
  const listed = new Set<string>();
  const next: string[] = [];
  for (const id of sessionIds) {
    if (listed.has(id) || !own.includes(id)) continue;
    listed.add(id);
    next.push(id);
  }
  for (const id of own) {
    if (!listed.has(id)) next.push(id);
  }
  if (next.length === own.length && next.every((id, index) => id === own[index])) {
    return state;
  }

  // Every moved row takes a new revision, so a `sessions.list` snapshot that
  // started before the drag cannot undo it.
  const rev = state.rev + 1;
  const entries = { ...state.entries };
  for (const id of next) {
    const entry = entries[id];
    if (entry) entries[id] = { session: entry.session, rev };
  }
  let cursor = 0;
  const order = state.order.map((id) => {
    if (state.entries[id]?.session.taskId !== taskId) return id;
    const moved = next[cursor];
    cursor += 1;
    return moved ?? id;
  });

  return { entries, order, removed: state.removed, rev };
}

/**
 * The tab order after dragging `sourceId` onto `targetId`. Pure, so the
 * drop-before and drop-after maths of the strip is unit-tested instead of
 * living in a DOM event handler.
 */
export function moveSessionTab(
  ids: readonly string[],
  sourceId: string,
  targetId: string,
  placement: 'before' | 'after',
): string[] {
  const from = ids.indexOf(sourceId);
  const target = ids.indexOf(targetId);
  if (from < 0 || target < 0 || from === target) return [...ids];

  const next = ids.filter((id) => id !== sourceId);
  const anchor = next.indexOf(targetId);
  if (anchor < 0) return [...ids];
  next.splice(placement === 'before' ? anchor : anchor + 1, 0, sourceId);
  return next;
}
