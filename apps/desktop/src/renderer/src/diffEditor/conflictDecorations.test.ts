import { describe, expect, it } from 'vitest';
import { parseConflictRanges } from '@nest/shared';
import {
  conflictDecorations,
  widgetsNearViewport,
  type ConflictDecoration,
} from './conflictDecorations';

const DIFF3 = '<<<<<<< HEAD\nmine\n||||||| base\noriginal\n=======\ntheirs\n>>>>>>> other\n';

function offsetOf(decoration: ConflictDecoration): number {
  return decoration.kind === 'widget' ? decoration.at : decoration.from;
}

function kindRank(decoration: ConflictDecoration): number {
  return decoration.kind === 'marker' ? 0 : decoration.kind === 'side' ? 1 : 2;
}

describe('conflictDecorations', () => {
  it('describes marker lines, sides and one widget for a diff3 block', () => {
    const { ranges } = parseConflictRanges(DIFF3);
    const decorations = conflictDecorations(ranges, { delegatedIds: [] });

    const markers = decorations.filter((entry) => entry.kind === 'marker');
    expect(markers.map((entry) => entry.role)).toEqual(['open', 'base', 'separator', 'close']);
    for (const marker of markers) {
      expect(DIFF3.slice(marker.from, marker.to)).toMatch(
        /^(<<<<<<< HEAD|\|\|\|\|\|\|\| base|=======|>>>>>>> other)\n$/,
      );
    }

    const sides = decorations.filter((entry) => entry.kind === 'side');
    expect(sides.map((entry) => entry.side)).toEqual(['current', 'base', 'incoming']);
    expect(DIFF3.slice(sides[0]!.from, sides[0]!.to)).toBe('mine\n');
    expect(DIFF3.slice(sides[1]!.from, sides[1]!.to)).toBe('original\n');
    expect(DIFF3.slice(sides[2]!.from, sides[2]!.to)).toBe('theirs\n');

    const widgets = decorations.filter((entry) => entry.kind === 'widget');
    expect(widgets).toEqual([
      {
        kind: 'widget',
        at: 0,
        blockId: 'block-0',
        blockIndex: 0,
        ambiguous: false,
        delegated: false,
      },
    ]);
  });

  it('produces no side decoration for an empty side', () => {
    const text = 'head\n<<<<<<< HEAD\n=======\nonly incoming\n>>>>>>> other\n';
    const { ranges } = parseConflictRanges(text);
    const decorations = conflictDecorations(ranges, { delegatedIds: [] });
    const sides = decorations.filter((entry) => entry.kind === 'side');
    expect(sides.map((entry) => entry.side)).toEqual(['incoming']);
    expect(text.slice(sides[0]!.from, sides[0]!.to)).toBe('only incoming\n');
  });

  it('marks the widget of a delegated block', () => {
    const gap = 'gap line\n';
    const text = `${DIFF3}${gap}${DIFF3}`;
    const { ranges } = parseConflictRanges(text);
    const decorations = conflictDecorations(ranges, { delegatedIds: ['block-1'] });
    const widgets = decorations.filter((entry) => entry.kind === 'widget');
    expect(widgets).toMatchObject([
      { blockId: 'block-0', blockIndex: 0, delegated: false },
      { blockId: 'block-1', blockIndex: 1, delegated: true },
    ]);
  });

  it('sorts decorations by offset and then by kind', () => {
    const gap = 'gap line\n';
    const text = `${DIFF3}${gap}${DIFF3}`;
    const { ranges } = parseConflictRanges(text);
    const decorations = conflictDecorations(ranges, { delegatedIds: [] });

    for (let index = 1; index < decorations.length; index += 1) {
      const previous = decorations[index - 1]!;
      const current = decorations[index]!;
      const offsetDiff = offsetOf(current) - offsetOf(previous);
      expect(offsetDiff > 0 || (offsetDiff === 0 && kindRank(current) >= kindRank(previous))).toBe(
        true,
      );
    }
    expect(decorations.filter((entry) => offsetOf(entry) === 0).map((entry) => entry.kind)).toEqual(
      ['marker', 'widget'],
    );
  });
});

describe('widgetsNearViewport', () => {
  const gap = 'gap line\n'.repeat(10);
  const text = `${gap}${DIFF3}${gap}${DIFF3}${gap}${DIFF3}${gap}`;
  const { ranges } = parseConflictRanges(text);
  const decorations = conflictDecorations(ranges, { delegatedIds: ['block-1'] });

  it('returns the block at the start of the viewport', () => {
    const widgets = widgetsNearViewport(decorations, ranges, ranges[0]!.start, ranges[0]!.end, 0);
    expect(widgets.map((entry) => entry.blockId)).toEqual(['block-0']);
  });

  it('returns the block in the middle and no widget for the gap between blocks', () => {
    const gapWidgets = widgetsNearViewport(
      decorations,
      ranges,
      ranges[0]!.end + 1,
      ranges[1]!.start - 1,
      0,
    );
    expect(gapWidgets).toEqual([]);

    const middle = widgetsNearViewport(decorations, ranges, ranges[1]!.start, ranges[1]!.end, 0);
    expect(middle.map((entry) => entry.blockId)).toEqual(['block-1']);
    expect(middle[0]?.delegated).toBe(true);
  });

  it('includes a block reachable only through the viewport margin', () => {
    const withoutMargin = widgetsNearViewport(
      decorations,
      ranges,
      ranges[2]!.start - 4,
      ranges[2]!.start - 1,
      0,
    );
    expect(withoutMargin).toEqual([]);

    const withMargin = widgetsNearViewport(
      decorations,
      ranges,
      ranges[2]!.start - 4,
      ranges[2]!.start - 1,
      4,
    );
    expect(withMargin.map((entry) => entry.blockId)).toEqual(['block-2']);
  });
});
