import { describe, expect, it } from 'vitest';
import { EditorState, Text } from '@codemirror/state';
import { parseConflictRanges } from '@nest/shared';
import {
  conflictDecorationSet,
  conflictDecorations,
  conflictDecorationsField,
  conflictOverviewMarks,
  conflictWidgetDecorationSet,
  conflictWidgetDecorationsField,
  setConflictDecorationsEffect,
  setConflictViewportEffect,
  widgetsNearViewport,
  type ConflictDecoration,
  type ConflictWidgetRef,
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

const widgetRef: ConflictWidgetRef = {
  current: {
    delegatedIds: [],
    onAcceptBlock: () => undefined,
    onToggleDelegate: () => undefined,
  },
};

interface CollectedDecoration {
  from: number;
  to: number;
  kind: 'marker' | 'side' | 'widget';
  className: string | null;
}

function collect(
  set: ReturnType<typeof conflictDecorationSet>,
  length: number,
): CollectedDecoration[] {
  const entries: CollectedDecoration[] = [];
  set.between(0, length, (from, to, value) => {
    const spec = value.spec as { class?: string; widget?: unknown };
    const kind =
      spec.widget !== undefined
        ? 'widget'
        : spec.class?.includes('cm-conflict-marker')
          ? 'marker'
          : 'side';
    entries.push({ from, to, kind, className: spec.class ?? null });
  });
  return entries;
}

describe('conflictDecorationSet', () => {
  it('builds marker lines, side marks and a widget in range order', () => {
    const { ranges } = parseConflictRanges(DIFF3);
    const descriptions = conflictDecorations(ranges, { delegatedIds: [] });
    const set = conflictDecorationSet(descriptions, { widgetRef });
    const entries = collect(set, DIFF3.length);

    expect(entries).toHaveLength(descriptions.length);
    expect(entries.filter((entry) => entry.kind === 'marker')).toHaveLength(4);
    expect(entries.filter((entry) => entry.kind === 'side')).toHaveLength(3);
    expect(entries.filter((entry) => entry.kind === 'widget')).toHaveLength(1);
    expect(entries.map((entry) => entry.className)).toEqual(
      expect.arrayContaining([
        'cm-conflict-marker cm-conflict-marker-open',
        'cm-conflict-marker cm-conflict-marker-base',
        'cm-conflict-marker cm-conflict-marker-separator',
        'cm-conflict-marker cm-conflict-marker-close',
        'cm-conflict-side cm-conflict-side-current',
        'cm-conflict-side cm-conflict-side-base',
        'cm-conflict-side cm-conflict-side-incoming',
      ]),
    );
    const offsets = entries.map((entry) => entry.from);
    expect(offsets).toEqual([...offsets].sort((left, right) => left - right));
  });

  it('can leave out every widget or only keep chosen block ids', () => {
    const gap = 'gap line\n';
    const text = `${DIFF3}${gap}${DIFF3}`;
    const { ranges } = parseConflictRanges(text);
    const descriptions = conflictDecorations(ranges, { delegatedIds: [] });

    const noWidgets = conflictDecorationSet(descriptions, {
      widgetRef,
      includeWidgets: false,
    });
    expect(noWidgets.size).toBe(descriptions.length - 2);

    const firstOnly = conflictDecorationSet(descriptions, {
      widgetRef,
      widgetBlockIds: new Set(['block-0']),
    });
    expect(firstOnly.size).toBe(descriptions.length - 1);
  });
});

describe('conflictWidgetDecorationSet', () => {
  it('builds no widget for a block far from the viewport', () => {
    const text = `${'gap line\n'.repeat(400)}${DIFF3}`;
    const { ranges } = parseConflictRanges(text);
    const descriptions = conflictDecorations(ranges, { delegatedIds: [] });
    const block = ranges[0]!;

    const far = conflictWidgetDecorationSet(descriptions, ranges, { from: 0, to: 10 }, widgetRef);
    expect(collect(far, text.length)).toEqual([]);

    const near = conflictWidgetDecorationSet(
      descriptions,
      ranges,
      { from: block.start, to: block.end },
      widgetRef,
    );
    const entries = collect(near, text.length);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind).toBe('widget');
    expect(entries[0]?.from).toBe(block.start);
  });
});

describe('conflict decoration state fields', () => {
  it('rebuilds only on the ranges effect and maps on typing', () => {
    const field = conflictDecorationsField();
    const widgetField = conflictWidgetDecorationsField(widgetRef);
    const { ranges } = parseConflictRanges(DIFF3);
    let state = EditorState.create({ doc: DIFF3, extensions: [field, widgetField] });
    expect(state.field(field).decorations.size).toBe(0);

    state = state.update({
      effects: [
        setConflictDecorationsEffect.of({ ranges, delegatedIds: [] }),
        setConflictViewportEffect.of({ from: 0, to: DIFF3.length }),
      ],
    }).state;
    expect(state.field(field).decorations.size).toBe(7);
    expect(state.field(widgetField).decorations.size).toBe(1);

    const closeBefore = collect(state.field(field).decorations, DIFF3.length).find((entry) =>
      entry.className?.includes('cm-conflict-marker-close'),
    )?.from;
    expect(closeBefore).toBeGreaterThan(0);
    const inserted = '// head\n';
    const typed = state.update({ changes: { from: 0, insert: inserted } }).state;
    expect(typed.field(field).decorations.size).toBe(7);
    const closeAfter = collect(typed.field(field).decorations, typed.doc.length).find((entry) =>
      entry.className?.includes('cm-conflict-marker-close'),
    )?.from;
    expect(closeAfter).toBe((closeBefore ?? 0) + inserted.length);
    expect(typed.field(widgetField).decorations.size).toBe(1);
  });

  it('rebuilds the widget field when the viewport effect moves into range', () => {
    const text = `${'gap line\n'.repeat(400)}${DIFF3}`;
    const { ranges } = parseConflictRanges(text);
    const field = conflictDecorationsField();
    const widgetField = conflictWidgetDecorationsField(widgetRef);
    let state = EditorState.create({ doc: text, extensions: [field, widgetField] });
    state = state.update({
      effects: [
        setConflictDecorationsEffect.of({ ranges, delegatedIds: [] }),
        setConflictViewportEffect.of({ from: 0, to: 10 }),
      ],
    }).state;
    expect(state.field(widgetField).decorations.size).toBe(0);

    state = state.update({
      effects: setConflictViewportEffect.of({
        from: ranges[0]!.start,
        to: ranges[0]!.end,
      }),
    }).state;
    expect(state.field(widgetField).decorations.size).toBe(1);
  });
});

describe('conflictOverviewMarks', () => {
  const block = (name: string): string[] => [
    '<<<<<<< HEAD',
    `${name} current`,
    '=======',
    `${name} incoming`,
    '>>>>>>> other',
  ];
  const filler = (count: number, prefix: string): string[] =>
    Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`);

  it('maps three blocks to ordered slots, top to slot 0 and bottom to the last slot', () => {
    const lines = [
      ...block('top'),
      ...filler(1000, 'first'),
      ...block('middle'),
      ...filler(1000, 'second'),
      ...block('bottom'),
    ];
    const text = lines.join('\n');
    const { ranges } = parseConflictRanges(text);
    const marks = conflictOverviewMarks(ranges, Text.of(lines));

    expect(marks).toHaveLength(3);
    expect(marks[0]?.slot).toBe(0);
    expect(marks[1]?.slot).toBeGreaterThan(marks[0]!.slot);
    expect(marks[2]?.slot).toBeGreaterThan(marks[1]!.slot);
    expect(marks[2]?.slot).toBe(119);
    expect(marks.map((mark) => mark.line)).toEqual([1, 1006, 2011]);
  });

  it('answers no marks for an empty range list', () => {
    expect(conflictOverviewMarks([], Text.of(['one', 'two']))).toEqual([]);
  });
});
