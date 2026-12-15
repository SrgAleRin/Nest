import { describe, expect, it } from 'vitest';
import { EditorState, Text } from '@codemirror/state';
import { Chunk } from '@codemirror/merge';
import {
  externalDiffEntry,
  externalSnapshotNeedsScroll,
  externalSyncAnnotation,
  isExternalSync,
} from './externalSnapshot';

/**
 * The rules of the external-snapshot mode that need no DOM: the entry the view
 * renders, the scroll decision on a snapshot switch, and the annotation that
 * keeps an editor-driven document replacement from being read as a draft edit.
 */

describe('externalDiffEntry', () => {
  it('maps side A to the baseline and side B to the document', () => {
    const entry = externalDiffEntry({ oldText: 'old\n', newText: 'new\n' });
    expect(entry.originalText).toBe('old\n');
    expect(entry.draftText).toBe('new\n');
    expect(entry.savedText).toBe('new\n');
  });

  it('is never dirty, saving or in conflict, so nothing can be saved over a file', () => {
    const entry = externalDiffEntry({ oldText: 'a', newText: 'b' });
    expect(entry.dirty).toBe(false);
    expect(entry.saving).toBe(false);
    expect(entry.externalChange).toBe(false);
    expect(entry.saveConflict).toBe(false);
    expect(entry.error).toBeNull();
  });
});

describe('externalSnapshotNeedsScroll', () => {
  it('does not scroll for the first snapshot of a mount', () => {
    expect(externalSnapshotNeedsScroll('main:head:src/a.ts', 'main:head:src/a.ts', false)).toBe(
      false,
    );
  });

  it('scrolls again when the comparison identity changes', () => {
    expect(externalSnapshotNeedsScroll('main:head:src/a.ts', 'main:other:src/a.ts', false)).toBe(
      true,
    );
    expect(externalSnapshotNeedsScroll(null, 'main:head:src/a.ts', false)).toBe(true);
  });

  it('never disturbs an embedded list or a snapshot without a key', () => {
    expect(externalSnapshotNeedsScroll('a', 'b', true)).toBe(false);
    expect(externalSnapshotNeedsScroll('a', null, false)).toBe(false);
  });
});

describe('isExternalSync', () => {
  const doc = Text.of(['one', 'two', 'three']);

  it('recognises the replacement the editor dispatched for a snapshot', () => {
    const state = EditorState.create({ doc });
    const tx = state.update({
      changes: { from: 0, to: state.doc.length, insert: 'one\ntwo\nthree\nfour' },
      annotations: externalSyncAnnotation.of(true),
    });
    expect(isExternalSync(tx)).toBe(true);
  });

  it('treats a user edit without the annotation as a draft change', () => {
    const state = EditorState.create({ doc });
    const tx = state.update({ changes: { from: 0, insert: 'X' } });
    expect(isExternalSync(tx)).toBe(false);
  });

  it('never counts a selection-only transaction', () => {
    const state = EditorState.create({ doc });
    const tx = state.update({ selection: { anchor: 0, head: 3 } });
    expect(isExternalSync(tx)).toBe(false);
  });
});

describe('merge chunks of a snapshot pair', () => {
  it('reports the chunks of the new snapshot once both sides are replaced', () => {
    // Side A and side B of the first comparison, then of the second one: the
    // view updates `doc` and the merge compartment from the same entry, so the
    // chunks must follow the new pair and not the previous one.
    const firstA = Text.of(['a', 'b', 'c']);
    const firstB = Text.of(['a', 'B', 'c']);
    expect(Chunk.build(firstA, firstB)).toHaveLength(1);

    const secondA = Text.of(['x', 'y', 'z']);
    const secondB = Text.of(['x', 'y', 'z']);
    expect(Chunk.build(secondA, secondB)).toHaveLength(0);

    const thirdA = Text.of(['x', 'y', 'z']);
    const thirdB = Text.of(['x', 'y', 'Z']);
    const chunks = Chunk.build(thirdA, thirdB);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.fromB).toBe(thirdB.line(3).from);
  });
});
