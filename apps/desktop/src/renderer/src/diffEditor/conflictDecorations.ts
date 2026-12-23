import type { ConflictMarkerSpan, ConflictRange } from '@nest/shared';

/**
 * Plain-data descriptions of the decorations a conflict result editor draws.
 * Nothing here imports CodeMirror or touches the DOM, so the geometry of every
 * marker, side and block widget is unit-tested in the node environment.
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
