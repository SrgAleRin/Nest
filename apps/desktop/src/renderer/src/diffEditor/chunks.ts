import type { Chunk } from '@codemirror/merge';
import type { Text } from '@codemirror/state';

/**
 * Pure geometry of the in-place diff, the half of the editor that does not
 * need a DOM.
 *
 * The overview strip and the `Previous change` / `Next change` buttons both
 * have to answer questions about chunks, and both answers are a function of the
 * chunk list alone: no `EditorView`, no React, no theme. Keeping them here
 * means the mapping from a chunk to a slot on a 120-pixel strip, and the
 * decision whether there is anything left to jump to, are unit-tested with real
 * `Chunk.build` output instead of a screenshot.
 */

/** One changed line of the overview strip; several chunks may share a slot. */
export interface DiffOverviewMark {
  /** Slot on the strip, `0` at the top and `slots - 1` at the bottom. */
  slot: number;
  /** First changed line of the slot, counted in the editable document. */
  line: number;
  /** The slot holds lines the working file gained. */
  add: boolean;
  /** The slot holds lines only the baseline still has. */
  del: boolean;
}

/** Whether the cursor has a change before it and after it. */
export interface DiffNavigationState {
  hasPrevious: boolean;
  hasNext: boolean;
}

/** Nothing to jump to: the start state of an editor with no changes. */
export const EMPTY_NAVIGATION: DiffNavigationState = Object.freeze({
  hasPrevious: false,
  hasNext: false,
});

/** Default resolution of the overview strip, in CSS pixels of height. */
export const DIFF_OVERVIEW_SLOTS = 120;

/**
 * Lays the changed chunks out on the overview strip.
 *
 * A chunk's place comes from its position in the editable document, so the
 * strip tracks the wrapping-free line number the gutter shows. Slots are merged
 * instead of stacked (two changes on nearby lines are one mark) and the first
 * line of a slot wins, because that is the line a click on the mark should
 * scroll to.
 *
 * `add` and `del` are read from the two sides of the chunk: a chunk with lines
 * in B was inserted or modified in the working file, a chunk with lines in A
 * exists only in the baseline. A pure replacement sets both, which is why the
 * mark carries two flags and not a kind.
 */
export function buildChunkOverviewMarks(
  chunks: readonly Chunk[],
  doc: Text,
  slots = DIFF_OVERVIEW_SLOTS,
): DiffOverviewMark[] {
  const total = Math.floor(slots);
  if (total < 1 || chunks.length === 0) return [];

  const lines = Math.max(1, doc.lines);
  const bySlot = new Map<number, DiffOverviewMark>();

  for (const chunk of chunks) {
    const line = doc.lineAt(Math.min(Math.max(chunk.fromB, 0), doc.length)).number;
    const raw = Math.floor(((line - 1) * total) / lines);
    const slot = Math.min(total - 1, Math.max(0, raw));
    const add = chunk.toB > chunk.fromB;
    const del = chunk.toA > chunk.fromA;

    const mark = bySlot.get(slot);
    if (mark === undefined) {
      bySlot.set(slot, { slot, line, add, del });
      continue;
    }
    mark.add ||= add;
    mark.del ||= del;
    if (line < mark.line) mark.line = line;
  }

  return [...bySlot.values()].sort((left, right) => left.slot - right.slot);
}

/**
 * Whether `Previous change` and `Next change` have anywhere to go.
 *
 * A cursor inside a chunk counts as standing on that change: there is no
 * previous change in the same chunk, and the next one is the following chunk.
 * Between chunks the plain position decides. Deletion chunks have an empty B
 * range, so `endB` is used as the inclusive end and a cursor parked exactly on
 * the seam still belongs to the chunk before it.
 */
export function chunkNavigationState(
  chunks: readonly Chunk[],
  cursorPos: number,
): DiffNavigationState {
  if (chunks.length === 0) return EMPTY_NAVIGATION;

  const inside = chunks.findIndex(
    (chunk) => cursorPos >= chunk.fromB && cursorPos <= Math.max(chunk.fromB, chunk.endB),
  );
  if (inside >= 0) {
    return { hasPrevious: inside > 0, hasNext: inside < chunks.length - 1 };
  }

  return {
    hasPrevious: chunks.some((chunk) => chunk.fromB < cursorPos),
    hasNext: chunks.some((chunk) => chunk.fromB > cursorPos),
  };
}
