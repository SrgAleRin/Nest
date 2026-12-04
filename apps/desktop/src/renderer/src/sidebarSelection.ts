import type { GitStatus, Task } from '@nest/shared';

/**
 * Sidebar multi-selection and attention navigation, as pure functions.
 *
 * Three separate questions live here, each with its own data shape:
 *
 * - the multi-selection of visible workspace cards (`Ctrl/Cmd+Click` toggles,
 *   `Shift+Click` extends a range from an anchor);
 * - which card to open next when the user asks for attention (unread or failed
 *   output), in a deterministic order;
 * - which worktrees already landed in their base branch, grouped per project,
 *   so a bulk cleanup can offer them.
 *
 * Every function is pure and returns the same object when nothing changed,
 * which lets a caller use identity to skip a store write.
 */
export interface MultiSelectionState {
  /** Selected task ids; empty means the sidebar is not in multi-select mode. */
  ids: string[];
  /** Card a `Shift+Click` extends from; `null` when no range has started. */
  anchorId: string | null;
}

export const EMPTY_MULTI_SELECTION: MultiSelectionState = { ids: [], anchorId: null };

export interface MultiSelectClickInput {
  taskId: string;
  /** Card ids in the order the sidebar shows them; a range follows this order. */
  orderedCardIds: readonly string[];
  /** `Ctrl` on Windows and Linux, `Cmd` on macOS. */
  ctrlOrMeta: boolean;
  shiftKey: boolean;
  /** The single task the sidebar currently has open, if any. */
  currentSelectedTaskId: string | null;
}

/**
 * The selection after a click on a card.
 *
 * A plain click leaves multi-select entirely: the card opens on its own. A
 * `Ctrl/Cmd` click toggles the card inside the selection and seeds the set with
 * the currently open task, so `A` then `Ctrl+Click B` selects both. A
 * `Shift+Click` extends from the anchor across the visible order; with
 * `Ctrl/Cmd` held as well the range is added to the selection instead of
 * replacing it.
 */
export function applyMultiSelectClick(
  state: MultiSelectionState,
  input: MultiSelectClickInput,
): MultiSelectionState {
  if (!input.ctrlOrMeta && !input.shiftKey) return EMPTY_MULTI_SELECTION;

  if (input.shiftKey) {
    const anchor = state.anchorId ?? input.currentSelectedTaskId ?? input.taskId;
    const anchorIndex = input.orderedCardIds.indexOf(anchor);
    const targetIndex = input.orderedCardIds.indexOf(input.taskId);
    if (anchorIndex < 0 || targetIndex < 0) {
      return { ids: [input.taskId], anchorId: input.taskId };
    }
    const from = Math.min(anchorIndex, targetIndex);
    const to = Math.max(anchorIndex, targetIndex);
    const slice = input.orderedCardIds.slice(from, to + 1);
    const wanted = new Set(slice);
    if (input.ctrlOrMeta) {
      for (const id of state.ids) wanted.add(id);
    }
    const ids = input.orderedCardIds.filter((id) => wanted.has(id));
    return { ids, anchorId: anchor };
  }

  const current = input.currentSelectedTaskId;
  const base =
    state.ids.length > 0
      ? state.ids
      : current !== null && input.orderedCardIds.includes(current)
        ? [current]
        : [];
  const nextIds = base.includes(input.taskId)
    ? base.filter((id) => id !== input.taskId)
    : [...base, input.taskId];
  return { ids: nextIds, anchorId: nextIds.length > 0 ? input.taskId : null };
}

/**
 * The selection restricted to the tasks the sidebar still shows.
 *
 * A task can disappear under a selection in several ways: it is archived or
 * deleted, its project is filtered out, or its group is folded away. Carrying
 * a hidden id into a bulk action would touch a card the user cannot see.
 */
export function pruneMultiSelection(
  state: MultiSelectionState,
  validTaskIds: ReadonlySet<string>,
): MultiSelectionState {
  const ids = state.ids.filter((id) => validTaskIds.has(id));
  if (ids.length === state.ids.length) return state;
  if (ids.length === 0) return EMPTY_MULTI_SELECTION;
  const anchorId =
    state.anchorId !== null && validTaskIds.has(state.anchorId)
      ? state.anchorId
      : (ids[ids.length - 1] ?? null);
  return { ids, anchorId };
}

/**
 * The selected tasks a bulk archive or delete may touch, in selection order.
 *
 * Only active worktrees qualify. The main checkout is a per-project singleton,
 * so archiving it in bulk would destroy the user's own working copy; a task
 * that is already archived has nothing left to do.
 */
export function bulkActionableWorktrees(
  selectedIds: readonly string[],
  tasksById: ReadonlyMap<string, Task>,
): Task[] {
  const seen = new Set<string>();
  const result: Task[] = [];
  for (const id of selectedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const task = tasksById.get(id);
    if (!task) continue;
    if (task.kind !== 'worktree' || task.status !== 'active') continue;
    result.push(task);
  }
  return result;
}

/** One unread (or failed) session, paired with the task it belongs to. */
export interface AttentionSession<T extends { id: string; taskId: string }> {
  task: Pick<Task, 'id'>;
  session: T;
}

/**
 * The session to open after a request to jump to the next waiting workspace.
 *
 * The caller passes the sessions in the order the sidebar can act on them
 * (failed first, then unread). The jump always moves forward and wraps, so
 * pressing the shortcut repeatedly visits every waiting session once instead of
 * getting stuck on the current one.
 */
export function nextAttentionSession<T extends { id: string; taskId: string }>(
  unreadSessions: readonly AttentionSession<T>[],
  activeSessionId: string | null,
): AttentionSession<T> | null {
  if (unreadSessions.length === 0) return null;
  const index =
    activeSessionId === null
      ? -1
      : unreadSessions.findIndex((e) => e.session.id === activeSessionId);
  if (index < 0) return unreadSessions[0] ?? null;
  return unreadSessions[(index + 1) % unreadSessions.length] ?? null;
}

/** The part of a git snapshot this module reads; a `GitSnapshot` satisfies it. */
export type MergedStatusLookup = Readonly<
  Record<string, Pick<GitStatus, 'mergedIntoBase'> | null | undefined>
>;

/**
 * Active worktrees whose branch already landed in its base ref, per project.
 *
 * Cleanup is offered per project, and the main checkout is never part of it:
 * its branch is the base itself, so there is nothing that could have merged
 * into it.
 */
export function mergedWorktreesByProject(
  tasks: readonly Task[],
  gitStatusByTaskId: MergedStatusLookup,
): Map<string, Task[]> {
  const groups = new Map<string, Task[]>();
  for (const task of tasks) {
    if (task.kind !== 'worktree' || task.status !== 'active') continue;
    if (gitStatusByTaskId[task.id]?.mergedIntoBase !== true) continue;
    const group = groups.get(task.projectId);
    if (group) group.push(task);
    else groups.set(task.projectId, [task]);
  }
  return groups;
}
