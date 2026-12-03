import { describe, expect, it } from 'vitest';
import {
  EMPTY_GRAPH_SELECTION,
  clickSelection,
  clearSelection,
  contextMenuSelection,
  isSelected,
  moveSelection,
  pruneSelection,
  selectSingle,
  selectedForNavigation,
  selectedInGraphOrder,
  toggleAtSelection,
  type GraphSelection,
} from './gitGraphSelection';

/** The graph as it is loaded: newest first, one page of `head`, then `older`. */
const HEAD_PAGE = ['c9', 'c8', 'c7', 'c6', 'c5'];
const OLDER_PAGE = ['c4', 'c3', 'c2', 'c1'];

function select(...hashes: string[]): GraphSelection {
  return {
    activeHash: hashes[hashes.length - 1] ?? null,
    selectedHashes: hashes,
    anchorHash: hashes[0] ?? null,
  };
}

describe('graph selection', () => {
  describe('click', () => {
    it('replaces the selection with the row and makes it the anchor', () => {
      const clicked = clickSelection(select('c9', 'c7'), 'c5', {}, HEAD_PAGE);

      expect(clicked.activeHash).toBe('c5');
      expect(clicked.selectedHashes).toEqual(['c5']);
      expect(clicked.anchorHash).toBe('c5');
    });

    it('toggles a row with Ctrl or Cmd', () => {
      const first = clickSelection(EMPTY_GRAPH_SELECTION, 'c9', { toggle: true }, HEAD_PAGE);
      const second = clickSelection(first, 'c7', { toggle: true }, HEAD_PAGE);

      expect(second.selectedHashes).toEqual(['c9', 'c7']);
      expect(second.activeHash).toBe('c7');
      expect(second.anchorHash).toBe('c7');

      // Toggling the active row off leaves the last remaining selection active.
      const removed = clickSelection(second, 'c7', { toggle: true }, HEAD_PAGE);
      expect(removed.selectedHashes).toEqual(['c9']);
      expect(removed.activeHash).toBe('c9');
      expect(removed.anchorHash).toBe('c7');

      const empty = clickSelection(removed, 'c9', { toggle: true }, HEAD_PAGE);
      expect(empty.selectedHashes).toEqual([]);
      expect(empty.activeHash).toBeNull();
    });

    it('selects the range between the anchor and the row with Shift', () => {
      const anchor = clickSelection(EMPTY_GRAPH_SELECTION, 'c8', {}, HEAD_PAGE);
      const range = clickSelection(anchor, 'c5', { range: true }, HEAD_PAGE);

      expect(range.selectedHashes).toEqual(['c8', 'c7', 'c6', 'c5']);
      expect(range.activeHash).toBe('c5');
      // The anchor stays where the range started, so the next Shift click grows
      // from the same row instead of from the last one.
      expect(range.anchorHash).toBe('c8');

      const backwards = clickSelection(range, 'c9', { range: true }, HEAD_PAGE);
      expect(backwards.selectedHashes).toEqual(['c9', 'c8']);
      expect(backwards.activeHash).toBe('c9');
      expect(backwards.anchorHash).toBe('c8');
    });

    it('crosses a page boundary after Load older commits', () => {
      const anchor = clickSelection(EMPTY_GRAPH_SELECTION, 'c7', {}, HEAD_PAGE);
      const appended = [...HEAD_PAGE, ...OLDER_PAGE];
      const range = clickSelection(anchor, 'c3', { range: true }, appended);

      expect(range.selectedHashes).toEqual(['c7', 'c6', 'c5', 'c4', 'c3']);
      expect(range.activeHash).toBe('c3');
      expect(range.anchorHash).toBe('c7');
    });

    it('falls back to a single row when the anchor is gone', () => {
      const stale: GraphSelection = {
        activeHash: 'c9',
        selectedHashes: ['c9'],
        anchorHash: 'missing',
      };
      const clicked = clickSelection(stale, 'c5', { range: true }, HEAD_PAGE);

      expect(clicked).toEqual(select('c5'));
    });
  });

  describe('keyboard', () => {
    it('moves the active row and replaces the selection', () => {
      const first = moveSelection(EMPTY_GRAPH_SELECTION, HEAD_PAGE, 1);
      expect(first.selectedHashes).toEqual(['c9']);

      const down = moveSelection(first, HEAD_PAGE, 1);
      expect(down.selectedHashes).toEqual(['c8']);
      expect(down.activeHash).toBe('c8');
      expect(down.anchorHash).toBe('c8');

      const up = moveSelection(down, HEAD_PAGE, -1);
      expect(up.selectedHashes).toEqual(['c9']);

      // The ends of the list clamp instead of wrapping.
      expect(moveSelection(up, HEAD_PAGE, -1).activeHash).toBe('c9');
    });

    it('extends the range from the anchor with Shift + arrow', () => {
      const anchor = selectSingle(EMPTY_GRAPH_SELECTION, 'c8');
      const extended = moveSelection(anchor, HEAD_PAGE, 1, { extend: true });

      expect(extended.selectedHashes).toEqual(['c8', 'c7']);
      expect(extended.anchorHash).toBe('c8');

      const shrunk = moveSelection(extended, HEAD_PAGE, 1, { extend: true });
      expect(shrunk.selectedHashes).toEqual(['c8', 'c7', 'c6']);
      expect(shrunk.activeHash).toBe('c6');
    });

    it('toggles the active row with Space', () => {
      const active = selectSingle(EMPTY_GRAPH_SELECTION, 'c7');
      const toggled = toggleAtSelection(active, 'c7', HEAD_PAGE);
      expect(toggled.selectedHashes).toEqual([]);

      // A row that was not selected joins the selection and becomes active.
      const other = toggleAtSelection(active, 'c5', HEAD_PAGE);
      expect(other.selectedHashes).toEqual(['c7', 'c5']);
      expect(other.activeHash).toBe('c5');
    });

    it('clears the selection with Escape', () => {
      expect(clearSelection()).toEqual(EMPTY_GRAPH_SELECTION);
      expect(isSelected(clearSelection(), 'c9')).toBe(false);
    });
  });

  describe('context menu', () => {
    it('keeps a selection the row is part of', () => {
      const selection = select('c9', 'c7');
      expect(contextMenuSelection(selection, 'c7')).toBe(selection);
    });

    it('selects only the row when it is not part of the selection', () => {
      const selection = select('c9', 'c7');
      expect(contextMenuSelection(selection, 'c5')).toEqual(select('c5'));
    });
  });

  describe('paging, filtering and refresh', () => {
    it('keeps the selection when an older page is appended', () => {
      const selection = select('c9', 'c7');
      const appended = [...HEAD_PAGE, ...OLDER_PAGE];
      expect(pruneSelection(selection, appended)).toBe(selection);
    });

    it('prunes hashes that disappeared from a reloaded list', () => {
      const selection: GraphSelection = {
        activeHash: 'c4',
        selectedHashes: ['c9', 'c7', 'c4'],
        anchorHash: 'c4',
      };
      const reloaded = ['c9', 'c8'];

      const pruned = pruneSelection(selection, reloaded);
      expect(pruned.selectedHashes).toEqual(['c9']);
      expect(pruned.activeHash).toBe('c9');
      // The anchor of a disappeared row goes with it.
      expect(pruned.anchorHash).toBeNull();
    });

    it('keeps the anchor when it is still on screen', () => {
      const selection: GraphSelection = {
        activeHash: 'c7',
        selectedHashes: ['c9', 'c7'],
        anchorHash: 'c9',
      };
      const pruned = pruneSelection(selection, ['c9', 'c8', 'c7']);
      expect(pruned.anchorHash).toBe('c9');
      expect(pruned.selectedHashes).toEqual(['c9', 'c7']);
    });

    it('leaves the selection empty when nothing survived', () => {
      expect(pruneSelection(select('c2'), HEAD_PAGE)).toEqual(EMPTY_GRAPH_SELECTION);
    });
  });

  it('lists the selection in graph order, not click order', () => {
    const selection = select('c5', 'c9', 'c7');
    expect(selectedInGraphOrder(selection, HEAD_PAGE)).toEqual(['c9', 'c7', 'c5']);
    expect(selectedInGraphOrder(EMPTY_GRAPH_SELECTION, HEAD_PAGE)).toEqual([]);
  });

  it('pages through the selection oldest first', () => {
    const selection = select('c5', 'c9', 'c7');
    expect(selectedForNavigation(selection, HEAD_PAGE)).toEqual(['c5', 'c7', 'c9']);
    expect(selectedForNavigation(EMPTY_GRAPH_SELECTION, HEAD_PAGE)).toEqual([]);
  });

  it('keeps the same object when nothing changed', () => {
    const selection = select('c9');
    expect(selectSingle(selection, 'c9')).toBe(selection);
    expect(pruneSelection(selection, HEAD_PAGE)).toBe(selection);
  });
});
