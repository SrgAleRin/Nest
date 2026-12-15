import type { EditorState } from '@codemirror/state';

/**
 * The selected lines of the in-place diff editor, as `Ask Agent` needs them.
 *
 * The editor's own selection is a pair of document offsets, which says nothing
 * about lines, and the panel sends line numbers to the agent. Both the
 * `Ask Agent` button of the panel and the `currentSelection()` escape hatch of
 * the editor read this one function, so the range a click produces and the
 * range a keyboard selection produces cannot disagree.
 *
 * A whole-line selection ends at the start of the next line: the trailing
 * line break belongs to the line that was selected, not to the one below it,
 * which is why the end line is computed from `to - 1`. Otherwise selecting an
 * entire line would tell the agent about a line the user never selected.
 */

/** 1-based, inclusive line range plus the exact selected text. */
export interface CodeMirrorLineSelection {
  startLine: number;
  endLine: number;
  text: string;
}

/** The main selection as a line range; `null` while the selection is empty. */
export function lineSelectionOf(state: EditorState): CodeMirrorLineSelection | null {
  const range = state.selection.main;
  const from = Math.min(range.from, range.to);
  const to = Math.max(range.from, range.to);
  if (from === to) return null;

  const startLine = state.doc.lineAt(from).number;
  // `to - 1` keeps a selection that ends at a line start from claiming the
  // whole next line; the maximum guards the one-character selection.
  const endLine = state.doc.lineAt(Math.max(from, to - 1)).number;
  return { startLine, endLine, text: state.sliceDoc(from, to) };
}
