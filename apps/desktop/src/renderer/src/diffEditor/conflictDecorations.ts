import type { Chunk } from '@codemirror/merge';
import { StateEffect, StateField } from '@codemirror/state';
import type { Range, RangeSet, Text } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import type { DecorationSet } from '@codemirror/view';
import type { ConflictMarkerSpan, ConflictRange } from '@nest/shared';
import { buildChunkOverviewMarks } from './chunks';
import type { DiffOverviewMark } from './chunks';
import type { ConflictBlockChoice } from '../state/conflictDrafts';

/**
 * Plain-data descriptions of the decorations a conflict result editor draws,
 * plus the CodeMirror half that turns them into line, mark and block widget
 * decorations. The pure functions stay free of DOM access so their geometry is
 * unit-tested in the node environment.
 */

export interface ConflictMarkerDecoration {
  kind: 'marker';
  from: number;
  to: number;
  role: ConflictMarkerSpan['role'];
}

export interface ConflictSideDecoration {
  kind: 'side';
  from: number;
  to: number;
  side: 'current' | 'base' | 'incoming';
}

export interface ConflictBlockWidgetDecoration {
  kind: 'widget';
  /** Offset the widget is placed at: the start of the opening marker line. */
  at: number;
  blockId: string;
  blockIndex: number;
  ambiguous: boolean;
  delegated: boolean;
}

export type ConflictDecoration =
  ConflictMarkerDecoration | ConflictSideDecoration | ConflictBlockWidgetDecoration;

export interface ConflictWidgetContext {
  delegatedIds: readonly string[];
  onAcceptBlock: (blockId: string, choice: ConflictBlockChoice) => void;
  onToggleDelegate: (blockId: string) => void;
}

export interface ConflictWidgetRef {
  current: ConflictWidgetContext;
}

const NOOP_WIDGET_REF: ConflictWidgetRef = {
  current: {
    delegatedIds: [],
    onAcceptBlock: () => {},
    onToggleDelegate: () => {},
  },
};

export const CONFLICT_CHOICES: ReadonlyArray<{
  choice: ConflictBlockChoice;
  label: string;
  testid: string;
}> = [
  { choice: 'current', label: 'Accept Current', testid: 'conflict-accept-current' },
  { choice: 'incoming', label: 'Accept Incoming', testid: 'conflict-accept-incoming' },
  {
    choice: 'both-current-first',
    label: 'Accept Both (Current then Incoming)',
    testid: 'conflict-accept-both-ci',
  },
  {
    choice: 'both-incoming-first',
    label: 'Accept Both (Incoming then Current)',
    testid: 'conflict-accept-both-ic',
  },
];

const KIND_ORDER: Record<ConflictDecoration['kind'], number> = {
  marker: 0,
  side: 1,
  widget: 2,
};

function decorationOffset(decoration: ConflictDecoration): number {
  return decoration.kind === 'widget' ? decoration.at : decoration.from;
}

/**
 * Describes every marker line, every non-empty side span and one widget per
 * block, sorted by offset and then by kind.
 */
export function conflictDecorations(
  ranges: readonly ConflictRange[],
  options: { delegatedIds: readonly string[] },
): ConflictDecoration[] {
  const delegated = new Set(options.delegatedIds);
  const decorations: ConflictDecoration[] = [];

  ranges.forEach((range, blockIndex) => {
    for (const marker of range.markerLines) {
      decorations.push({
        kind: 'marker',
        from: marker.start,
        to: marker.end,
        role: marker.role,
      });
    }
    for (const side of ['current', 'base', 'incoming'] as const) {
      const span =
        side === 'current' ? range.current : side === 'base' ? range.base : range.incoming;
      if (span === null || span.start === span.end) continue;
      decorations.push({ kind: 'side', from: span.start, to: span.end, side });
    }
    decorations.push({
      kind: 'widget',
      at: range.start,
      blockId: range.block.id,
      blockIndex,
      ambiguous: range.block.ambiguous,
      delegated: delegated.has(range.block.id),
    });
  });

  return decorations.sort(
    (left, right) =>
      decorationOffset(left) - decorationOffset(right) ||
      KIND_ORDER[left.kind] - KIND_ORDER[right.kind],
  );
}

/**
 * Only the widgets whose block intersects the viewport plus `margin` offsets.
 */
export function widgetsNearViewport(
  decorations: readonly ConflictDecoration[],
  ranges: readonly ConflictRange[],
  viewFrom: number,
  viewTo: number,
  margin: number,
): ConflictBlockWidgetDecoration[] {
  const rangeById = new Map(ranges.map((range) => [range.block.id, range]));
  const from = viewFrom - margin;
  const to = viewTo + margin;
  const widgets: ConflictBlockWidgetDecoration[] = [];
  for (const decoration of decorations) {
    if (decoration.kind !== 'widget') continue;
    const range = rangeById.get(decoration.blockId);
    if (range === undefined) continue;
    if (range.start <= to && range.end >= from) widgets.push(decoration);
  }
  return widgets;
}

/**
 * Maps every conflict block to an overview mark, reusing the diff overview
 * geometry. A block is treated as an insertion on side B anchored at its start.
 */
export function conflictOverviewMarks(
  ranges: readonly ConflictRange[],
  doc: Text,
): DiffOverviewMark[] {
  const chunks = ranges.map(
    (range) =>
      ({
        changes: [],
        fromA: range.start,
        toA: range.start,
        fromB: range.start,
        toB: range.end,
        precise: true,
        endA: range.start,
        endB: range.end,
      }) as unknown as Chunk,
  );
  return buildChunkOverviewMarks(chunks, doc);
}

/** The block widget with the four accept buttons and the delegation check. */
export class ConflictBlockWidget extends WidgetType {
  constructor(
    private readonly decoration: ConflictBlockWidgetDecoration,
    private readonly contextRef: ConflictWidgetRef,
  ) {
    super();
  }

  override eq(other: ConflictBlockWidget): boolean {
    return (
      this.decoration.blockId === other.decoration.blockId &&
      this.decoration.blockIndex === other.decoration.blockIndex &&
      this.decoration.ambiguous === other.decoration.ambiguous &&
      this.decoration.delegated === other.decoration.delegated &&
      this.contextRef === other.contextRef
    );
  }

  override toDOM(): HTMLElement {
    const root = document.createElement('div');
    root.className = 'cm-conflict-widget';
    root.addEventListener('mousedown', (event) => event.preventDefault());

    for (const { choice, label, testid } of CONFLICT_CHOICES) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `mini-btn${choice === 'current' ? ' primary' : ''}`;
      button.dataset.testid = testid;
      button.textContent = label;
      button.disabled = this.decoration.ambiguous;
      button.title = this.decoration.ambiguous
        ? 'The markers of this block are malformed, so it has to be edited by hand'
        : label;
      button.addEventListener('click', () => {
        this.contextRef.current.onAcceptBlock(this.decoration.blockId, choice);
      });
      root.append(button);
    }

    const selectLabel = document.createElement('label');
    selectLabel.className = 'cm-conflict-widget-select-label';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.testid = 'conflict-widget-select';
    checkbox.dataset.blockId = this.decoration.blockId;
    checkbox.checked = this.contextRef.current.delegatedIds.includes(this.decoration.blockId);
    checkbox.disabled = this.decoration.ambiguous;
    checkbox.setAttribute('aria-label', 'Select this conflict block for the agent');
    checkbox.addEventListener('change', () => {
      this.contextRef.current.onToggleDelegate(this.decoration.blockId);
    });
    const selectText = document.createElement('span');
    selectText.textContent = 'Delegate';
    selectLabel.append(checkbox, selectText);
    root.append(selectLabel);

    return root;
  }
}

export interface ConflictDecorationSetOptions {
  widgetRef?: ConflictWidgetRef;
  /** When present, only these block ids get a widget decoration. */
  widgetBlockIds?: ReadonlySet<string>;
  includeWidgets?: boolean;
}

/**
 * Turns the plain descriptions into a CodeMirror range set: a line decoration
 * per marker line, a mark per side span and a block widget per block.
 */
export function conflictDecorationSet(
  decorations: readonly ConflictDecoration[],
  options: ConflictDecorationSetOptions = {},
): RangeSet<Decoration> {
  const widgetRef = options.widgetRef ?? NOOP_WIDGET_REF;
  const includeWidgets = options.includeWidgets !== false;
  const ranges: Range<Decoration>[] = [];

  for (const decoration of decorations) {
    if (decoration.kind === 'marker') {
      ranges.push(
        Decoration.line({
          class: `cm-conflict-marker cm-conflict-marker-${decoration.role}`,
        }).range(decoration.from),
      );
    } else if (decoration.kind === 'side') {
      ranges.push(
        Decoration.mark({
          class: `cm-conflict-side cm-conflict-side-${decoration.side}`,
        }).range(decoration.from, decoration.to),
      );
    } else if (
      includeWidgets &&
      (options.widgetBlockIds === undefined || options.widgetBlockIds.has(decoration.blockId))
    ) {
      ranges.push(
        Decoration.widget({
          widget: new ConflictBlockWidget(decoration, widgetRef),
          side: -1,
          block: true,
        }).range(decoration.at),
      );
    }
  }

  return Decoration.set(ranges, true);
}

export const CONFLICT_WIDGET_VIEWPORT_MARGIN = 2000;

/** Widgets for the blocks near one viewport range, as a range set. */
export function conflictWidgetDecorationSet(
  descriptions: readonly ConflictDecoration[],
  ranges: readonly ConflictRange[],
  viewport: { from: number; to: number },
  widgetRef: ConflictWidgetRef,
  margin: number = CONFLICT_WIDGET_VIEWPORT_MARGIN,
): RangeSet<Decoration> {
  const near = widgetsNearViewport(descriptions, ranges, viewport.from, viewport.to, margin);
  return conflictDecorationSet(near, { widgetRef });
}

export interface ConflictDecorationsInput {
  ranges: readonly ConflictRange[];
  delegatedIds: readonly string[];
}

export interface ConflictViewport {
  from: number;
  to: number;
}

export const setConflictDecorationsEffect = StateEffect.define<ConflictDecorationsInput>();
export const setConflictViewportEffect = StateEffect.define<ConflictViewport>();

const EMPTY_INPUT: ConflictDecorationsInput = { ranges: [], delegatedIds: [] };
const EMPTY_VIEWPORT: ConflictViewport = { from: 0, to: 0 };

export interface ConflictDecorationState {
  readonly input: ConflictDecorationsInput;
  readonly descriptions: readonly ConflictDecoration[];
  readonly decorations: DecorationSet;
}

export interface ConflictWidgetState {
  readonly input: ConflictDecorationsInput;
  readonly descriptions: readonly ConflictDecoration[];
  readonly viewport: ConflictViewport;
  readonly decorations: DecorationSet;
}

/** Marker lines and side marks; rebuilt only by the decorations effect. */
export function conflictDecorationsField(): StateField<ConflictDecorationState> {
  return StateField.define<ConflictDecorationState>({
    create: () => ({
      input: EMPTY_INPUT,
      descriptions: [],
      decorations: Decoration.none,
    }),
    update(value, tr) {
      let next = value;
      let rebuilt = false;
      for (const effect of tr.effects) {
        if (!effect.is(setConflictDecorationsEffect)) continue;
        const input = effect.value;
        const descriptions = conflictDecorations(input.ranges, {
          delegatedIds: input.delegatedIds,
        });
        next = {
          input,
          descriptions,
          decorations: conflictDecorationSet(descriptions, { includeWidgets: false }),
        };
        rebuilt = true;
      }
      if (rebuilt) return next;
      if (!tr.docChanged) return value;
      return { ...value, decorations: value.decorations.map(tr.changes) };
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
  });
}

/** Block widgets only for blocks near the viewport. */
export function conflictWidgetDecorationsField(
  widgetRef: ConflictWidgetRef,
): StateField<ConflictWidgetState> {
  return StateField.define<ConflictWidgetState>({
    create: () => ({
      input: EMPTY_INPUT,
      descriptions: [],
      viewport: EMPTY_VIEWPORT,
      decorations: Decoration.none,
    }),
    update(value, tr) {
      let input = value.input;
      let descriptions = value.descriptions;
      let viewport = value.viewport;
      let rebuild = false;
      for (const effect of tr.effects) {
        if (effect.is(setConflictDecorationsEffect)) {
          input = effect.value;
          descriptions = conflictDecorations(input.ranges, {
            delegatedIds: input.delegatedIds,
          });
          rebuild = true;
        } else if (effect.is(setConflictViewportEffect)) {
          viewport = effect.value;
          rebuild = true;
        }
      }
      if (rebuild) {
        return {
          input,
          descriptions,
          viewport,
          decorations: conflictWidgetDecorationSet(descriptions, input.ranges, viewport, widgetRef),
        };
      }
      if (!tr.docChanged) return value;
      return { ...value, decorations: value.decorations.map(tr.changes) };
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
  });
}

/** The visible character range of a view, as the widget field expects it. */
export function conflictViewportRange(view: EditorView): ConflictViewport {
  const ranges = view.visibleRanges;
  if (ranges.length === 0) return EMPTY_VIEWPORT;
  let from = Number.POSITIVE_INFINITY;
  let to = 0;
  for (const range of ranges) {
    if (range.from < from) from = range.from;
    if (range.to > to) to = range.to;
  }
  return { from, to };
}

/** Both decoration fields as one extension. */
export function conflictDecorationsExtension(widgetRef: ConflictWidgetRef) {
  return [conflictDecorationsField(), conflictWidgetDecorationsField(widgetRef)];
}
