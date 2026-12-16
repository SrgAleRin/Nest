/**
 * Arrow-key navigation of a tablist (`role="tablist"` with `role="tab"`
 * children): `←` / `→` move to the neighbouring tab, `Home` / `End` to the
 * first and the last one, and the move wraps around.
 *
 * The keys activate the tab they land on, the way the ARIA automatic
 * activation pattern does: a tablist of a panel switch shows what it selects,
 * so a second keystroke would only repeat the first one.
 */
import type { KeyboardEvent } from 'react';

/** What an arrow key asks a tablist to do. */
export type TablistMove = 'previous' | 'next' | 'first' | 'last';

/** The move a key means inside a tablist; `null` for every other key. */
export function tablistMove(key: string): TablistMove | null {
  switch (key) {
    case 'ArrowLeft':
      return 'previous';
    case 'ArrowRight':
      return 'next';
    case 'Home':
      return 'first';
    case 'End':
      return 'last';
    default:
      return null;
  }
}

/**
 * The index a move lands on, wrapping at both ends. A list that is empty, or
 * a focus that is not on a tab yet (`index < 0`), starts from the edge the
 * move points to.
 */
export function tablistTargetIndex(move: TablistMove, index: number, count: number): number {
  if (count <= 0) return 0;
  if (move === 'first') return 0;
  if (move === 'last') return count - 1;
  if (index < 0) return move === 'next' ? 0 : count - 1;
  const step = move === 'next' ? 1 : -1;
  return (index + step + count) % count;
}

/**
 * Handles one keydown of a tablist: moves the focus to the tab the key names
 * and activates it. Returns `false` when the key is not a tablist key, or
 * when it belongs to a field inside the tab (an inline rename keeps its own
 * caret movement), so the caller can let the event through.
 */
export function activateTablistKey(
  event: KeyboardEvent<HTMLElement>,
  tabs: readonly HTMLElement[],
): boolean {
  const move = tablistMove(event.key);
  if (move === null || tabs.length === 0) return false;
  const target = event.target as HTMLElement | null;
  const tag = target?.tagName ?? '';
  // An inline editor inside a tab owns the arrows.
  if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable === true) return false;
  const owner = target?.closest('[role="tab"]') ?? null;
  const index = owner
    ? tabs.indexOf(owner as HTMLElement)
    : tabs.findIndex((tab) => tab.getAttribute('aria-selected') === 'true');
  const next = tabs[tablistTargetIndex(move, index, tabs.length)];
  if (!next) return false;
  event.preventDefault();
  next.focus();
  next.click();
  return true;
}
