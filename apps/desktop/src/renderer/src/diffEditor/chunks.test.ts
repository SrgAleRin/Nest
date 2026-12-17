import { describe, expect, it } from 'vitest';
import { Text } from '@codemirror/state';
import { Chunk } from '@codemirror/merge';
import { buildChunkOverviewMarks, chunkNavigationState, sameDiffChunksInfo } from './chunks';
import type { DiffChunksSnapshot } from './chunks';

/**
 * Real `Chunk.build` output, not hand-written stubs: the overview strip and the
 * navigation buttons read the same `fromA`/`toA`/`fromB`/`toB` the merge view
 * computes, and a stub would happily agree with a wrong assumption about which
 * side is which.
 */

/** `1..two..3..4..5..6..7..eight..9..10`: two visible changes, lines 2 and 8. */
function twoChanges(): { chunks: readonly Chunk[]; doc: Text } {
  const a = Text.of(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
  const doc = Text.of(['1', 'two', '3', '4', '5', '6', '7', 'eight', '9', '10']);
  return { chunks: Chunk.build(a, doc), doc };
}

describe('buildChunkOverviewMarks', () => {
  it('has nothing to show without changes', () => {
    expect(buildChunkOverviewMarks([], Text.of(['a']))).toEqual([]);
  });

  it('marks an inserted line as an addition only', () => {
    const doc = Text.of(['a', 'X', 'c']);
    const chunks = Chunk.build(Text.of(['a', 'c']), doc);
    expect(buildChunkOverviewMarks(chunks, doc)).toEqual([
      { slot: 40, line: 2, add: true, del: false },
    ]);
  });

  it('marks a deleted line as a deletion only', () => {
    const doc = Text.of(['a', 'c', 'd', 'e']);
    const chunks = Chunk.build(Text.of(['a', 'b', 'c', 'd', 'e']), doc);
    expect(buildChunkOverviewMarks(chunks, doc)).toEqual([
      { slot: 30, line: 2, add: false, del: true },
    ]);
  });

  it('marks a replaced line as both sides of the change', () => {
    const doc = Text.of(['a', 'X', 'c']);
    const chunks = Chunk.build(Text.of(['a', 'b', 'c']), doc);
    expect(buildChunkOverviewMarks(chunks, doc)).toEqual([
      { slot: 40, line: 2, add: true, del: true },
    ]);
  });

  it('places one mark per change, in document order', () => {
    const { chunks, doc } = twoChanges();
    expect(buildChunkOverviewMarks(chunks, doc)).toEqual([
      { slot: 12, line: 2, add: true, del: true },
      { slot: 84, line: 8, add: true, del: true },
    ]);
  });

  it('scales the slots to the requested resolution', () => {
    const { chunks, doc } = twoChanges();
    expect(buildChunkOverviewMarks(chunks, doc, 4)).toEqual([
      { slot: 0, line: 2, add: true, del: true },
      { slot: 2, line: 8, add: true, del: true },
    ]);
  });

  it('merges changes that fall into one slot and keeps the earliest line', () => {
    const a = Text.of(['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11', 'l12']);
    const doc = Text.of(['NEW', 'l2', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11', 'l12']);
    const chunks = Chunk.build(a, doc);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.fromB).toBe(0);
    expect(chunks[1]?.fromB).toBe(7);

    expect(buildChunkOverviewMarks(chunks, doc, 2)).toEqual([
      { slot: 0, line: 1, add: true, del: true },
    ]);
  });

  it('squashes every change into a single slot when the strip is one slot tall', () => {
    const { chunks, doc } = twoChanges();
    expect(buildChunkOverviewMarks(chunks, doc, 1)).toEqual([
      { slot: 0, line: 2, add: true, del: true },
    ]);
  });

  it('returns nothing for a strip with no slots', () => {
    const { chunks, doc } = twoChanges();
    expect(buildChunkOverviewMarks(chunks, doc, 0)).toEqual([]);
    expect(buildChunkOverviewMarks(chunks, doc, -3)).toEqual([]);
  });

  it('clamps a chunk that sits past the end of the document', () => {
    const doc = Text.of(['a', 'b', 'c']);
    const chunk = new Chunk([], 0, 0, 999, 999);
    expect(buildChunkOverviewMarks([chunk], doc, 10)).toEqual([
      { slot: 6, line: 3, add: false, del: false },
    ]);
  });
});

describe('chunkNavigationState', () => {
  it('has nowhere to go without changes', () => {
    expect(chunkNavigationState([], 0)).toEqual({ hasPrevious: false, hasNext: false });
    expect(chunkNavigationState([], 12)).toEqual({ hasPrevious: false, hasNext: false });
  });

  it('has only a next change before the first chunk', () => {
    const { chunks } = twoChanges();
    expect(chunkNavigationState(chunks, 0)).toEqual({ hasPrevious: false, hasNext: true });
  });

  it('treats a cursor on the first chunk as standing on it', () => {
    const { chunks } = twoChanges();
    expect(chunkNavigationState(chunks, 2)).toEqual({ hasPrevious: false, hasNext: true });
    expect(chunkNavigationState(chunks, 5)).toEqual({ hasPrevious: false, hasNext: true });
  });

  it('has both directions between two chunks', () => {
    const { chunks } = twoChanges();
    expect(chunkNavigationState(chunks, 6)).toEqual({ hasPrevious: true, hasNext: true });
    expect(chunkNavigationState(chunks, 15)).toEqual({ hasPrevious: true, hasNext: true });
  });

  it('has only a previous change from the last chunk onwards', () => {
    const { chunks, doc } = twoChanges();
    expect(chunkNavigationState(chunks, 16)).toEqual({ hasPrevious: true, hasNext: false });
    expect(chunkNavigationState(chunks, 21)).toEqual({ hasPrevious: true, hasNext: false });
    expect(chunkNavigationState(chunks, doc.length)).toEqual({ hasPrevious: true, hasNext: false });
  });

  it('counts a cursor on an empty deletion range as inside that chunk', () => {
    const doc = Text.of(['a', 'c', 'd', 'e']);
    const chunks = Chunk.build(Text.of(['a', 'b', 'c', 'd', 'e']), doc);
    expect(chunks[0]?.fromB).toBe(2);
    expect(chunks[0]?.toB).toBe(2);
    expect(chunkNavigationState(chunks, 2)).toEqual({ hasPrevious: false, hasNext: false });
    expect(chunkNavigationState(chunks, 1)).toEqual({ hasPrevious: false, hasNext: true });
    expect(chunkNavigationState(chunks, 3)).toEqual({ hasPrevious: true, hasNext: false });
  });

  it('keeps both directions when a deletion follows an addition', () => {
    const doc = Text.of(['1', 'two', '3', '4', '5', '6', '7', '8']);
    const chunks = Chunk.build(Text.of(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']), doc);
    expect(chunks).toHaveLength(2);
    expect(chunkNavigationState(chunks, 3)).toEqual({ hasPrevious: false, hasNext: true });
    expect(chunkNavigationState(chunks, 17)).toEqual({ hasPrevious: true, hasNext: false });
    expect(chunkNavigationState(chunks, 10)).toEqual({ hasPrevious: true, hasNext: true });
  });
});

describe('sameDiffChunksInfo', () => {
  function snapshot(overrides: Partial<DiffChunksSnapshot> = {}): DiffChunksSnapshot {
    return {
      hasPrevious: false,
      hasNext: true,
      marks: [
        { slot: 0, line: 2, add: true, del: false },
        { slot: 84, line: 8, add: true, del: true },
      ],
      chunkCount: 2,
      ...overrides,
    };
  }

  it('treats a missing previous snapshot as different', () => {
    expect(sameDiffChunksInfo(null, snapshot())).toBe(false);
  });

  it('treats equal values with fresh marks as the same snapshot', () => {
    const left = snapshot();
    const right = snapshot();
    expect(right.marks).not.toBe(left.marks);
    expect(right.marks[0]).not.toBe(left.marks[0]);
    expect(sameDiffChunksInfo(left, right)).toBe(true);
  });

  it('compares the navigation flags and the chunk count', () => {
    const base = snapshot();
    expect(sameDiffChunksInfo(base, snapshot({ hasPrevious: true }))).toBe(false);
    expect(sameDiffChunksInfo(base, snapshot({ hasNext: false }))).toBe(false);
    expect(sameDiffChunksInfo(base, snapshot({ chunkCount: 3 }))).toBe(false);
  });

  it('notices a different number of marks', () => {
    expect(sameDiffChunksInfo(snapshot(), snapshot({ marks: [] }))).toBe(false);
    expect(
      sameDiffChunksInfo(
        snapshot(),
        snapshot({ marks: [{ slot: 0, line: 2, add: true, del: false }], chunkCount: 1 }),
      ),
    ).toBe(false);
  });

  it('notices every field of a mark', () => {
    const base = snapshot();
    expect(
      sameDiffChunksInfo(
        base,
        snapshot({
          marks: [
            { slot: 1, line: 2, add: true, del: false },
            { slot: 84, line: 8, add: true, del: true },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      sameDiffChunksInfo(
        base,
        snapshot({
          marks: [
            { slot: 0, line: 2, add: true, del: false },
            { slot: 84, line: 9, add: true, del: true },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      sameDiffChunksInfo(
        base,
        snapshot({
          marks: [
            { slot: 0, line: 2, add: false, del: false },
            { slot: 84, line: 8, add: true, del: true },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      sameDiffChunksInfo(
        base,
        snapshot({
          marks: [
            { slot: 0, line: 2, add: true, del: false },
            { slot: 84, line: 8, add: true, del: false },
          ],
        }),
      ),
    ).toBe(false);
  });
});
