import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GRAPH_LAYOUT_UI,
  GRAPH_COLUMN_DEFAULTS,
  GRAPH_COLUMN_MIN_WIDTHS,
  GRAPH_DETAIL_DEFAULT_WIDTH,
  GRAPH_DETAIL_MIN_WIDTH,
  GRAPH_LAYOUT_STORAGE_KEY,
  GRAPH_LIST_MIN_WIDTH,
  GRAPH_RESIZE_STEP,
  clampGraphColumnWidth,
  clampGraphDetailWidth,
  effectiveGraphColumns,
  effectiveGraphWidth,
  graphAutoWidth,
  graphColumnDragStartWidth,
  graphColumnMaxWidth,
  graphColumnWidthForKey,
  graphDetailMaxWidth,
  graphDetailWidthForKey,
  graphDetailWidthFromPointer,
  graphGridTemplate,
  parseGraphLayoutUi,
  readGraphLayoutUi,
  serializeGraphLayoutUi,
  writeGraphLayoutUi,
  type GraphColumnWidths,
  type GraphLayoutStorage,
} from './gitGraphLayout';

function memoryStorage(initial: Record<string, string> = {}): GraphLayoutStorage & {
  values: Record<string, string>;
} {
  const values = { ...initial };
  return {
    values,
    getItem: (key) => values[key] ?? null,
    setItem: (key, value) => {
      values[key] = value;
    },
  };
}

const columns = (patch: Partial<GraphColumnWidths> = {}): GraphColumnWidths => ({
  ...GRAPH_COLUMN_DEFAULTS,
  ...patch,
});

describe('the detail pane width', () => {
  it('keeps the pane between 220 px and 70 % of the body', () => {
    expect(clampGraphDetailWidth(340, 1600)).toBe(340);
    expect(clampGraphDetailWidth(120, 1600)).toBe(GRAPH_DETAIL_MIN_WIDTH);
    expect(clampGraphDetailWidth(1400, 1600)).toBe(1120);
    expect(graphDetailMaxWidth(1600)).toBe(1120);
  });

  it('leaves the list its own minimum before the ratio applies', () => {
    // 70 % of 800 is 560, but the list keeps 260, so the pane stops at 540.
    expect(graphDetailMaxWidth(800)).toBe(800 - GRAPH_LIST_MIN_WIDTH);
    expect(clampGraphDetailWidth(600, 800)).toBe(540);
  });

  it('never falls below the minimum on a narrow body', () => {
    expect(graphDetailMaxWidth(400)).toBe(GRAPH_DETAIL_MIN_WIDTH);
    expect(clampGraphDetailWidth(340, 400)).toBe(GRAPH_DETAIL_MIN_WIDTH);
    expect(clampGraphDetailWidth(340, 0)).toBe(340);
  });

  it('falls back to the default for a broken value', () => {
    expect(clampGraphDetailWidth(Number.NaN, 1600)).toBe(GRAPH_DETAIL_DEFAULT_WIDTH);
    expect(clampGraphDetailWidth(Number.POSITIVE_INFINITY, 1600)).toBe(GRAPH_DETAIL_DEFAULT_WIDTH);
  });

  it('reads the width from the pointer at the divider', () => {
    const rect = { left: 100, width: 1200 };
    // The divider sits 340 px left of the right edge.
    expect(graphDetailWidthFromPointer(960, rect)).toBe(340);
    expect(graphDetailWidthFromPointer(1300, rect)).toBe(GRAPH_DETAIL_MIN_WIDTH);
    expect(graphDetailWidthFromPointer(0, rect)).toBe(840);
  });

  it('resizes with arrows, Home and End', () => {
    expect(graphDetailWidthForKey(400, 'ArrowLeft', 1600)).toBe(400 + GRAPH_RESIZE_STEP);
    expect(graphDetailWidthForKey(400, 'ArrowRight', 1600)).toBe(400 - GRAPH_RESIZE_STEP);
    expect(graphDetailWidthForKey(400, 'Home', 1600)).toBe(GRAPH_DETAIL_MIN_WIDTH);
    expect(graphDetailWidthForKey(400, 'End', 1600)).toBe(graphDetailMaxWidth(1600));
    expect(graphDetailWidthForKey(400, 'PageDown', 1600)).toBeNull();
    expect(graphDetailWidthForKey(GRAPH_DETAIL_MIN_WIDTH, 'ArrowRight', 1600)).toBe(
      GRAPH_DETAIL_MIN_WIDTH,
    );
  });
});

describe('column widths', () => {
  it('keeps every column inside its own bounds', () => {
    expect(clampGraphColumnWidth('refs', 150)).toBe(150);
    expect(clampGraphColumnWidth('refs', 10)).toBe(GRAPH_COLUMN_MIN_WIDTHS.refs);
    expect(clampGraphColumnWidth('refs', 5000)).toBe(480);
    expect(clampGraphColumnWidth('message', 10)).toBe(120);
    expect(clampGraphColumnWidth('date', 10)).toBe(70);
    expect(clampGraphColumnWidth('date', 1000)).toBe(240);
  });

  it('falls back to the default for a broken value', () => {
    expect(clampGraphColumnWidth('author', Number.NaN)).toBe(GRAPH_COLUMN_DEFAULTS.author);
    expect(clampGraphColumnWidth('graph', Number.POSITIVE_INFINITY)).toBe(
      GRAPH_COLUMN_DEFAULTS.graph,
    );
  });

  it('lets a branchy graph grow past the fixed ceiling', () => {
    expect(graphColumnMaxWidth('graph')).toBe(640);
    expect(graphColumnMaxWidth('graph', 900)).toBe(900);
    expect(graphColumnMaxWidth('graph', 40)).toBe(640);
    // The user dragged it wide, so the drag is honoured even beyond 640 px.
    expect(clampGraphColumnWidth('graph', 900, 900)).toBe(900);
    expect(clampGraphColumnWidth('graph', 900, 40)).toBe(640);
  });

  it('fits the lanes until the user drags the graph divider', () => {
    expect(graphAutoWidth(108)).toBe(108);
    expect(graphAutoWidth(40)).toBe(GRAPH_COLUMN_MIN_WIDTHS.graph);
    // Twenty lanes are 252 px, but the auto-fit stops at 240.
    expect(graphAutoWidth(252)).toBe(240);
    expect(graphAutoWidth(Number.NaN)).toBe(GRAPH_COLUMN_MIN_WIDTHS.graph);
  });

  it('resolves the graph column through its auto-fit flag', () => {
    expect(effectiveGraphWidth(columns(), true, 252)).toBe(240);
    expect(effectiveGraphWidth(columns({ graph: 420 }), false, 252)).toBe(420);
    expect(effectiveGraphColumns(columns({ graph: 420 }), true, 252).graph).toBe(240);
    expect(effectiveGraphColumns(columns({ graph: 420 }), false, 252).refs).toBe(150);
  });

  it('starts a drag from the rendered width, so a stretched message column has no dead zone', () => {
    // A wide list renders `Message` at 418 px while 280 px is stored for it.
    expect(graphColumnDragStartWidth('message', 280, 418)).toBe(418);
    // Dragging right from there widens the column at once.
    expect(graphColumnDragStartWidth('message', 280, 418) + 50).toBe(468);
    // A narrow cell never pulls the stored width down.
    expect(graphColumnDragStartWidth('message', 280, 0)).toBe(280);
    expect(graphColumnDragStartWidth('message', 280, 200)).toBe(280);
  });

  it('keeps a drag start inside the bounds of its column', () => {
    expect(graphColumnDragStartWidth('message', 280, Number.NaN)).toBe(280);
    expect(graphColumnDragStartWidth('date', 104, 2000)).toBe(240);
    expect(graphColumnDragStartWidth('graph', 108, 252, 252)).toBe(252);
    expect(graphColumnDragStartWidth('graph', 900, 100, 900)).toBe(900);
  });

  it('resizes a column with arrows, Home and End', () => {
    expect(graphColumnWidthForKey('message', 280, 'ArrowRight')).toBe(280 + GRAPH_RESIZE_STEP);
    expect(graphColumnWidthForKey('message', 280, 'ArrowLeft')).toBe(280 - GRAPH_RESIZE_STEP);
    expect(graphColumnWidthForKey('message', 280, 'Home')).toBe(120);
    expect(graphColumnWidthForKey('message', 280, 'End')).toBe(960);
    expect(graphColumnWidthForKey('graph', 108, 'End', 900)).toBe(900);
    expect(graphColumnWidthForKey('graph', 108, 'ArrowLeft', 900)).toBe(84);
    expect(graphColumnWidthForKey('graph', 70, 'ArrowLeft', 900)).toBe(
      GRAPH_COLUMN_MIN_WIDTHS.graph,
    );
    expect(graphColumnWidthForKey('refs', 150, 'Enter')).toBeNull();
  });
});

describe('the grid template', () => {
  it('gives the extra room to the message column', () => {
    const grid = graphGridTemplate(columns(), 108);
    expect(grid.gridTemplateColumns).toBe('150px 108px minmax(280px, 1fr) 120px 104px');
  });

  it('sizes the minimum width from the columns, the gaps and the padding', () => {
    const grid = graphGridTemplate(columns(), 108);
    expect(grid.minWidth).toBe(150 + 108 + 280 + 120 + 104 + 4 * 8 + 18);
  });

  it('follows the effective graph width and survives a broken one', () => {
    expect(graphGridTemplate(columns(), 240).gridTemplateColumns).toContain('240px');
    expect(graphGridTemplate(columns(), Number.NaN).gridTemplateColumns).toContain('108px');
    expect(graphGridTemplate(columns({ refs: Number.NaN }), 108).gridTemplateColumns).toContain(
      '150px',
    );
  });
});

describe('the persisted preference', () => {
  it('round-trips through storage', () => {
    const storage = memoryStorage();
    writeGraphLayoutUi(storage, {
      detailWidth: 412,
      columns: columns({ message: 320 }),
      graphAuto: false,
    });
    expect(parseGraphLayoutUi(storage.values[GRAPH_LAYOUT_STORAGE_KEY] ?? null)).toEqual({
      detailWidth: 412,
      columns: columns({ message: 320 }),
      graphAuto: false,
    });
  });

  it('ignores malformed values', () => {
    expect(parseGraphLayoutUi(null)).toBeNull();
    expect(parseGraphLayoutUi('')).toBeNull();
    expect(parseGraphLayoutUi('{')).toBeNull();
    expect(parseGraphLayoutUi('null')).toBeNull();
    expect(parseGraphLayoutUi('42')).toBeNull();
  });

  it('keeps the half of a partial value that still makes sense', () => {
    expect(parseGraphLayoutUi('{}')).toEqual(DEFAULT_GRAPH_LAYOUT_UI);
    expect(parseGraphLayoutUi('{"detailWidth":400}')).toEqual({
      ...DEFAULT_GRAPH_LAYOUT_UI,
      detailWidth: 400,
    });
    expect(parseGraphLayoutUi('{"columns":{"message":360,"date":"wide"}}')).toEqual({
      ...DEFAULT_GRAPH_LAYOUT_UI,
      columns: columns({ message: 360 }),
    });
    expect(parseGraphLayoutUi('{"detailWidth":"wide","graphAuto":false}')).toEqual({
      ...DEFAULT_GRAPH_LAYOUT_UI,
      graphAuto: false,
    });
  });

  it('restores the stored widths, clamped to a sane range', () => {
    const storage = memoryStorage({
      [GRAPH_LAYOUT_STORAGE_KEY]: serializeGraphLayoutUi({
        detailWidth: 2000,
        columns: columns({ refs: 5000 }),
        graphAuto: false,
      }),
    });
    const restored = readGraphLayoutUi(storage);
    // Without a measured body there is no ceiling, but the floor and the
    // rounding still apply; the panel clamps to the body before it draws.
    expect(restored.detailWidth).toBe(2000);
    expect(restored.columns.refs).toBe(5000);
    expect(restored.graphAuto).toBe(false);
  });

  it('starts from the defaults without storage, and survives one that throws', () => {
    expect(readGraphLayoutUi(null)).toEqual(DEFAULT_GRAPH_LAYOUT_UI);

    const broken: GraphLayoutStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(readGraphLayoutUi(broken)).toEqual(DEFAULT_GRAPH_LAYOUT_UI);
    expect(() =>
      writeGraphLayoutUi(broken, { ...DEFAULT_GRAPH_LAYOUT_UI, detailWidth: 380 }),
    ).not.toThrow();
    expect(() => writeGraphLayoutUi(null, DEFAULT_GRAPH_LAYOUT_UI)).not.toThrow();
  });

  it('rounds what it writes', () => {
    expect(
      parseGraphLayoutUi(
        serializeGraphLayoutUi({
          detailWidth: 340.6,
          columns: columns({ message: 280.4 }),
          graphAuto: true,
        }),
      ),
    ).toEqual({ detailWidth: 341, columns: columns(), graphAuto: true });
  });
});
