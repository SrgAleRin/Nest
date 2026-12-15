/**
 * What `Escape` does in the in-place diff editor.
 *
 * The search panel is always the first thing the key closes. After that the
 * two modes differ: an editable draft keeps the tab open, because the user has
 * unsaved work and a keystroke must not throw the tab away; a read-only
 * external snapshot (a Branch Diff) has nothing to lose, so the key bubbles up
 * and `CenterPane` closes the tab as it does for every other tool.
 *
 * The decision is a pure function of the mode and the panel, so both listeners
 * of the editor (the view handler and the host guard that keeps the key away
 * from the panel) cannot disagree about it.
 */

export type DiffEditorEscapeAction =
  /** The key belongs to the editor: close the search panel and stop there. */
  | 'close-search-and-stop'
  /** Stop the key without closing anything: the editable tab stays open. */
  | 'stop'
  /** Let the key through: a read-only snapshot closes its tab. */
  | 'pass';

export function diffEditorEscapeAction(
  external: boolean,
  searchOpen: boolean,
): DiffEditorEscapeAction {
  if (searchOpen) return 'close-search-and-stop';
  return external ? 'pass' : 'stop';
}
