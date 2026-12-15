import { Annotation } from '@codemirror/state';
import type { Transaction } from '@codemirror/state';
import { EMPTY_DIFF_DRAFT } from '../state/diffDrafts';
import type { DiffDraftEntry } from '../state/diffDrafts';

/**
 * The DOM-free half of the external-snapshot mode of the diff editor: how a
 * caller's two sides become the entry the view renders, when a new snapshot
 * identity has to scroll again, and how a document update the editor itself
 * dispatched is told apart from a keystroke.
 *
 * Keeping these here means the rules of the mode are unit-tested with a real
 * `EditorState`, which the component itself cannot be: the test environment has
 * no DOM to mount CodeMirror in.
 */

/** Baseline (side A) and target (side B) text of a diff the caller already read. */
export interface ExternalDiffSides {
  /** Baseline text (side A). */
  oldText: string;
  /** Current/target text (side B). */
  newText: string;
}

/** Marks a transaction the editor dispatched to follow an external snapshot. */
export const externalSyncAnnotation = Annotation.define<boolean>();

/**
 * The snapshot in the entry shape the view already speaks: side A is the
 * baseline, side B is the document. It is never registered in `diffDrafts`, so
 * the entry is never dirty, never saving, and its hash is a placeholder that
 * only says "there is something to show".
 */
export function externalDiffEntry(snapshot: ExternalDiffSides): DiffDraftEntry {
  return {
    ...EMPTY_DIFF_DRAFT,
    originalText: snapshot.oldText,
    savedText: snapshot.newText,
    draftText: snapshot.newText,
    fileHash: 'external',
  };
}

/** Whether the editor itself replaced the document to follow a snapshot. */
export function isExternalSync(transaction: Transaction): boolean {
  return transaction.docChanged && transaction.annotation(externalSyncAnnotation) === true;
}

/**
 * Whether a snapshot identity change has to put the first change back at the
 * top of the view.
 *
 * The first snapshot of a mount does not: the view was just created and
 * scrolled itself. An embedded list never does: it keeps its own scroll
 * position while the user reads a column of files.
 */
export function externalSnapshotNeedsScroll(
  previousKey: string | null,
  nextKey: string | null,
  embedded: boolean,
): boolean {
  if (embedded || nextKey === null) return false;
  return previousKey !== nextKey;
}
