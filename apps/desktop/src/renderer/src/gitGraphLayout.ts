import { useCallback, useMemo, useState } from 'react';

/**
 * Geometry of the Git Graph: the split between the commit list and the detail
 * inspector, and the widths of the five columns of the list.
 *
 * Both are local UI preferences, so they live in `localStorage` and never in
 * SQLite. The arithmetic is pure and lives here, next to the layout it
 * describes, so the pointer handlers and the keyboard handlers cannot disagree
 * about a clamp.
 */

export const GRAPH_LAYOUT_STORAGE_KEY = 'nest.gitGraphLayout';

/** The detail pane never gets narrower than this, whatever the pointer says. */
export const GRAPH_DETAIL_MIN_WIDTH = 220;
export const GRAPH_DETAIL_DEFAULT_WIDTH = 340;
/** A share of the body, so the commit list keeps a usable column. */
export const GRAPH_DETAIL_MAX_RATIO = 0.7;
/** The list keeps this much room while the body is wide enough to give it. */
export const GRAPH_LIST_MIN_WIDTH = 260;
/** One arrow-key step on a resize handle. */
export const GRAPH_RESIZE_STEP = 24;

export type GraphColumnId = 'refs' | 'graph' | 'message' | 'author' | 'date';

export const GRAPH_COLUMN_IDS: readonly GraphColumnId[] = [
  'refs',
  'graph',
  'message',
  'author',
  'date',
];

/** Header of each column; the divider label and the aria-label are built from it. */
export const GRAPH_COLUMN_LABELS: Record<GraphColumnId, string> = {
  refs: 'Branch / Tag',
  graph: 'Graph',
  message: 'Message',
  author: 'Author',
  date: 'Date',
};

/** Pixel widths of the five columns, in the order they are drawn. */
export interface GraphColumnWidths {
  refs: number;
  graph: number;
  message: number;
  author: number;
  date: number;
}

export const GRAPH_COLUMN_DEFAULTS: GraphColumnWidths = {
  refs: 150,
  graph: 108,
  message: 280,
  author: 120,
  date: 104,
};

export const GRAPH_COLUMN_MIN_WIDTHS: GraphColumnWidths = {
  refs: 72,
  graph: 64,
  message: 120,
  author: 64,
  date: 70,
};

export const GRAPH_COLUMN_MAX_WIDTHS: GraphColumnWidths = {
  refs: 480,
  graph: 640,
  message: 960,
  author: 360,
  date: 240,
};

/**
 * A repository with many parallel branches draws a wide graph. Before the user
 * drags the `Graph` divider the column fits the lanes but stops here, so twenty
 * lanes never push `Message`, `Author` and `Date` off the screen by default.
 */
export const GRAPH_AUTO_FIT_MAX_WIDTH = 240;

/** Gap between two columns; the grid template and the minimum width share it. */
export const GRAPH_COLUMN_GAP = 8;
/** Left and right padding of a `.graph-columns` row. */
export const GRAPH_ROW_PADDING = 18;

/** Local UI preference; the layout is never stored in SQLite. */
export interface GraphLayoutUi {
  /** Width of the commit detail pane, in px. */
  detailWidth: number;
  columns: GraphColumnWidths;
  /**
   * `Graph` fits the lanes while this is true. A drag on the `Graph` divider
   * makes it false; double-clicking that divider makes it true again.
   */
  graphAuto: boolean;
}

export const DEFAULT_GRAPH_LAYOUT_UI: GraphLayoutUi = {
  detailWidth: GRAPH_DETAIL_DEFAULT_WIDTH,
  columns: { ...GRAPH_COLUMN_DEFAULTS },
  graphAuto: true,
};

/** The subset of `Storage` the preference needs. */
export interface GraphLayoutStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/* ---------- the list / detail split ---------- */

/**
 * The widest the detail pane may be: 70 % of the body, and never so wide that
 * the list loses its own minimum. A body that has not been measured yet (or a
 * broken one) has no ceiling.
 */
export function graphDetailMaxWidth(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return Number.POSITIVE_INFINITY;
  const ratioMax = Math.round(containerWidth * GRAPH_DETAIL_MAX_RATIO);
  const listFloor = Math.round(containerWidth - GRAPH_LIST_MIN_WIDTH);
  return Math.max(GRAPH_DETAIL_MIN_WIDTH, Math.min(ratioMax, listFloor));
}

/** Roughly 220 px … 70 % of the body; a non-finite value falls back to the default. */
export function clampGraphDetailWidth(width: number, containerWidth: number): number {
  if (!Number.isFinite(width))
    return clampGraphDetailWidth(GRAPH_DETAIL_DEFAULT_WIDTH, containerWidth);
  const max = graphDetailMaxWidth(containerWidth);
  return Math.min(max, Math.max(GRAPH_DETAIL_MIN_WIDTH, Math.round(width)));
}

/** The width a pointer at the divider's x position means. The pane is on the right. */
export function graphDetailWidthFromPointer(
  pointerX: number,
  containerRect: { left: number; width: number },
): number {
  const right = containerRect.left + containerRect.width;
  return clampGraphDetailWidth(right - pointerX, containerRect.width);
}

/**
 * The width one key of the divider asks for; `null` for a key it ignores. The
 * pane is the right-hand side, so a left arrow grows it.
 */
export function graphDetailWidthForKey(
  width: number,
  key: string,
  containerWidth: number,
): number | null {
  switch (key) {
    case 'ArrowLeft':
      return clampGraphDetailWidth(width + GRAPH_RESIZE_STEP, containerWidth);
    case 'ArrowRight':
      return clampGraphDetailWidth(width - GRAPH_RESIZE_STEP, containerWidth);
    case 'Home':
      return GRAPH_DETAIL_MIN_WIDTH;
    case 'End':
      return graphDetailMaxWidth(containerWidth);
    default:
      return null;
  }
}

/* ---------- the columns of the list ---------- */

/**
 * The widest a column may be. `Graph` follows the lanes: a branchy repository
 * may be dragged wider than the default ceiling, because the user asked for it.
 */
export function graphColumnMaxWidth(column: GraphColumnId, lanesWidth?: number): number {
  const fixed = GRAPH_COLUMN_MAX_WIDTHS[column];
  if (column !== 'graph') return fixed;
  if (lanesWidth === undefined || !Number.isFinite(lanesWidth)) return fixed;
  return Math.max(fixed, Math.round(lanesWidth));
}

/** A column width inside its own bounds; a non-finite value falls back to the default. */
export function clampGraphColumnWidth(
  column: GraphColumnId,
  width: number,
  lanesWidth?: number,
): number {
  if (!Number.isFinite(width))
    return clampGraphColumnWidth(column, GRAPH_COLUMN_DEFAULTS[column], lanesWidth);
  const min = GRAPH_COLUMN_MIN_WIDTHS[column];
  const max = graphColumnMaxWidth(column, lanesWidth);
  return Math.min(max, Math.max(min, Math.round(width)));
}

/** The `Graph` width before the user drags its divider: it fits the lanes, capped. */
export function graphAutoWidth(lanesWidth: number): number {
  const lanes = Number.isFinite(lanesWidth) ? Math.round(lanesWidth) : 0;
  return clampGraphColumnWidth(
    'graph',
    Math.min(GRAPH_AUTO_FIT_MAX_WIDTH, Math.max(GRAPH_COLUMN_MIN_WIDTHS.graph, lanes)),
    lanes,
  );
}

/**
 * The width a drag on a column divider starts from.
 *
 * `Message` is the flexible column, so on a wide list it renders wider than the
 * width stored for it. Starting from the stored width would leave a dead zone:
 * dragging right would do nothing until the pointer covered the difference.
 * The drag therefore starts from the cell that is on screen, never from less.
 */
export function graphColumnDragStartWidth(
  column: GraphColumnId,
  storedWidth: number,
  renderedWidth: number,
  lanesWidth?: number,
): number {
  const stored = clampGraphColumnWidth(column, storedWidth, lanesWidth);
  if (!Number.isFinite(renderedWidth) || renderedWidth <= 0) return stored;
  return clampGraphColumnWidth(column, Math.max(stored, Math.round(renderedWidth)), lanesWidth);
}

/** The width the `Graph` column actually gets: its own, or the lane fit. */
export function effectiveGraphWidth(
  columns: GraphColumnWidths,
  graphAuto: boolean,
  lanesWidth: number,
): number {
  if (graphAuto) return graphAutoWidth(lanesWidth);
  return clampGraphColumnWidth('graph', columns.graph, lanesWidth);
}

/** Every column as it is drawn: `Graph` resolved through its auto-fit rule. */
export function effectiveGraphColumns(
  columns: GraphColumnWidths,
  graphAuto: boolean,
  lanesWidth: number,
): GraphColumnWidths {
  return { ...columns, graph: effectiveGraphWidth(columns, graphAuto, lanesWidth) };
}

/**
 * The width one key of a column divider asks for; `null` for a key it ignores.
 * A column grows to the right, so a right arrow widens it.
 */
export function graphColumnWidthForKey(
  column: GraphColumnId,
  width: number,
  key: string,
  lanesWidth?: number,
): number | null {
  switch (key) {
    case 'ArrowRight':
      return clampGraphColumnWidth(column, width + GRAPH_RESIZE_STEP, lanesWidth);
    case 'ArrowLeft':
      return clampGraphColumnWidth(column, width - GRAPH_RESIZE_STEP, lanesWidth);
    case 'Home':
      return GRAPH_COLUMN_MIN_WIDTHS[column];
    case 'End':
      return graphColumnMaxWidth(column, lanesWidth);
    default:
      return null;
  }
}

/**
 * The CSS of one row: the grid template and the width the list needs to draw
 * every column without squeezing one of them.
 *
 * `Message` is the flexible one, so a wide list gives the extra room to the
 * commit subjects instead of leaving a blank strip on the right; a list that is
 * narrower than the sum of the columns scrolls horizontally instead.
 */
export function graphGridTemplate(
  columns: GraphColumnWidths,
  effectiveGraphWidthValue: number,
): { gridTemplateColumns: string; minWidth: number } {
  // The caller resolved `Graph` already, through the auto-fit or a drag; this
  // only guards the number, so a wide branchy graph is never clamped back down.
  const graph = Number.isFinite(effectiveGraphWidthValue)
    ? Math.max(GRAPH_COLUMN_MIN_WIDTHS.graph, Math.round(effectiveGraphWidthValue))
    : GRAPH_COLUMN_DEFAULTS.graph;
  const refs = clampGraphColumnWidth('refs', columns.refs);
  const message = clampGraphColumnWidth('message', columns.message);
  const author = clampGraphColumnWidth('author', columns.author);
  const date = clampGraphColumnWidth('date', columns.date);
  const gridTemplateColumns = [
    `${refs}px`,
    `${graph}px`,
    `minmax(${message}px, 1fr)`,
    `${author}px`,
    `${date}px`,
  ].join(' ');
  const minWidth =
    refs +
    graph +
    message +
    author +
    date +
    GRAPH_COLUMN_GAP * (GRAPH_COLUMN_IDS.length - 1) +
    GRAPH_ROW_PADDING;
  return { gridTemplateColumns, minWidth };
}

/* ---------- the persisted preference ---------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * A stored preference, or `null` when the value is missing or unreadable. A
 * partial value keeps its readable half: a release that adds a column must not
 * reset the widths the user already chose.
 */
export function parseGraphLayoutUi(raw: string | null): GraphLayoutUi | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const detailWidth = parsed.detailWidth;
  const storedColumns = isRecord(parsed.columns) ? parsed.columns : {};
  const columns = { ...GRAPH_COLUMN_DEFAULTS };
  for (const column of GRAPH_COLUMN_IDS) {
    const value = storedColumns[column];
    if (typeof value === 'number' && Number.isFinite(value)) columns[column] = Math.round(value);
  }
  return {
    detailWidth:
      typeof detailWidth === 'number' && Number.isFinite(detailWidth)
        ? Math.round(detailWidth)
        : GRAPH_DETAIL_DEFAULT_WIDTH,
    columns,
    graphAuto: parsed.graphAuto !== false,
  };
}

export function serializeGraphLayoutUi(ui: GraphLayoutUi): string {
  return JSON.stringify({
    detailWidth: Math.round(ui.detailWidth),
    columns: {
      refs: Math.round(ui.columns.refs),
      graph: Math.round(ui.columns.graph),
      message: Math.round(ui.columns.message),
      author: Math.round(ui.columns.author),
      date: Math.round(ui.columns.date),
    },
    graphAuto: ui.graphAuto,
  });
}

/** Reads the stored preference; a missing or broken one gives the defaults. */
export function readGraphLayoutUi(storage: GraphLayoutStorage | null): GraphLayoutUi {
  const stored = storage ? parseGraphLayoutUi(safeGet(storage)) : null;
  const ui = stored ?? DEFAULT_GRAPH_LAYOUT_UI;
  return {
    // The body is not measured yet, so only the floor and the rounding apply
    // here; the panel clamps to the measured body before it draws anything.
    detailWidth: clampGraphDetailWidth(ui.detailWidth, 0),
    columns: { ...ui.columns },
    graphAuto: ui.graphAuto,
  };
}

export function writeGraphLayoutUi(storage: GraphLayoutStorage | null, ui: GraphLayoutUi): void {
  if (!storage) return;
  try {
    storage.setItem(GRAPH_LAYOUT_STORAGE_KEY, serializeGraphLayoutUi(ui));
  } catch {
    // A full or disabled storage is not a reason to break the layout.
  }
}

function safeGet(storage: GraphLayoutStorage): string | null {
  try {
    return storage.getItem(GRAPH_LAYOUT_STORAGE_KEY);
  } catch {
    return null;
  }
}

function browserStorage(): GraphLayoutStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export interface GraphLayout {
  /** Stored width of the detail pane; the panel clamps it to the measured body. */
  detailWidth: number;
  columns: GraphColumnWidths;
  /** `Graph` follows the lanes until the user drags its divider. */
  graphAuto: boolean;
  setDetailWidth(width: number): void;
  /** A drag on one divider; dragging `Graph` takes it off the auto-fit. */
  setColumnWidth(column: GraphColumnId, width: number): void;
  /** A double-click on one divider: the auto-fit for `Graph`, the default elsewhere. */
  resetColumnWidth(column: GraphColumnId): void;
  resetLayout(): void;
}

/** Detail width and column widths of the graph, persisted in `localStorage`. */
export function useGraphLayout(): GraphLayout {
  const [ui, setUi] = useState<GraphLayoutUi>(() => readGraphLayoutUi(browserStorage()));

  const update = useCallback((change: (previous: GraphLayoutUi) => GraphLayoutUi) => {
    setUi((previous) => {
      const updated = change(previous);
      writeGraphLayoutUi(browserStorage(), updated);
      return updated;
    });
  }, []);

  const setDetailWidth = useCallback(
    (width: number) => {
      if (!Number.isFinite(width)) return;
      update((previous) => ({ ...previous, detailWidth: Math.round(width) }));
    },
    [update],
  );

  const setColumnWidth = useCallback(
    (column: GraphColumnId, width: number) => {
      if (!Number.isFinite(width)) return;
      update((previous) => ({
        ...previous,
        graphAuto: column === 'graph' ? false : previous.graphAuto,
        columns: { ...previous.columns, [column]: Math.round(width) },
      }));
    },
    [update],
  );

  const resetColumnWidth = useCallback(
    (column: GraphColumnId) => {
      update((previous) =>
        column === 'graph'
          ? {
              ...previous,
              graphAuto: true,
              columns: { ...previous.columns, graph: GRAPH_COLUMN_DEFAULTS.graph },
            }
          : {
              ...previous,
              columns: { ...previous.columns, [column]: GRAPH_COLUMN_DEFAULTS[column] },
            },
      );
    },
    [update],
  );

  const resetLayout = useCallback(() => {
    update(() => ({ ...DEFAULT_GRAPH_LAYOUT_UI, columns: { ...GRAPH_COLUMN_DEFAULTS } }));
  }, [update]);

  return useMemo(
    () => ({
      detailWidth: ui.detailWidth,
      columns: ui.columns,
      graphAuto: ui.graphAuto,
      setDetailWidth,
      setColumnWidth,
      resetColumnWidth,
      resetLayout,
    }),
    [ui, setDetailWidth, setColumnWidth, resetColumnWidth, resetLayout],
  );
}
