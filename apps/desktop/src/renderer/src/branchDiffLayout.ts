import { useCallback, useMemo, useState } from 'react';

/**
 * Geometry of the `Branch Diff` tab: the width of the changed-files tree on the
 * left and whether that tree is folded away.
 *
 * Both are local UI preferences, so they live in `localStorage` and never in
 * SQLite. The arithmetic is pure and lives here, next to the layout it
 * describes, so the pointer handlers and the keyboard handlers cannot disagree
 * about a clamp.
 */

export const BRANCH_DIFF_LAYOUT_STORAGE_KEY = 'nest.branchDiffLayout';

/** The tree stays readable at its narrowest and never starves the diff viewer. */
export const BRANCH_DIFF_TREE_MIN_WIDTH = 180;
export const BRANCH_DIFF_TREE_DEFAULT_WIDTH = 260;
export const BRANCH_DIFF_TREE_MAX_WIDTH = 460;
/** One arrow-key step on the resize handle. */
export const BRANCH_DIFF_TREE_WIDTH_STEP = 24;

/** Local UI preference; the layout is never stored in SQLite. */
export interface BranchDiffLayoutUi {
  /** Width of the file tree, in px. */
  treeWidth: number;
  /** The file tree is folded away to give the diff the whole center. */
  treeCollapsed: boolean;
}

export const DEFAULT_BRANCH_DIFF_LAYOUT_UI: BranchDiffLayoutUi = {
  treeWidth: BRANCH_DIFF_TREE_DEFAULT_WIDTH,
  treeCollapsed: false,
};

/** The subset of `Storage` the preference needs. */
export interface BranchDiffLayoutStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Roughly 180 … 460 px; a non-finite value falls back to the default. */
export function clampBranchDiffTreeWidth(width: number): number {
  if (!Number.isFinite(width)) return BRANCH_DIFF_TREE_DEFAULT_WIDTH;
  return Math.min(
    BRANCH_DIFF_TREE_MAX_WIDTH,
    Math.max(BRANCH_DIFF_TREE_MIN_WIDTH, Math.round(width)),
  );
}

/**
 * The width a pointer at the divider's x position means. The tree is the
 * left-hand side, so the width is the pointer's offset from the container's
 * left edge.
 */
export function branchDiffTreeWidthFromPointer(
  pointerX: number,
  containerRect: { left: number },
): number {
  return clampBranchDiffTreeWidth(pointerX - containerRect.left);
}

/**
 * The width one key of the divider asks for; `null` for a key it ignores. The
 * tree grows to the right, so a right arrow widens it.
 */
export function branchDiffTreeWidthForKey(width: number, key: string): number | null {
  switch (key) {
    case 'ArrowRight':
      return clampBranchDiffTreeWidth(width + BRANCH_DIFF_TREE_WIDTH_STEP);
    case 'ArrowLeft':
      return clampBranchDiffTreeWidth(width - BRANCH_DIFF_TREE_WIDTH_STEP);
    case 'Home':
      return BRANCH_DIFF_TREE_MIN_WIDTH;
    case 'End':
      return BRANCH_DIFF_TREE_MAX_WIDTH;
    default:
      return null;
  }
}

/** A stored preference, or `null` when the value is missing or malformed. */
export function parseBranchDiffLayoutUi(raw: string | null): BranchDiffLayoutUi | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const treeWidth = record.treeWidth;
  if (typeof treeWidth !== 'number' || !Number.isFinite(treeWidth)) return null;
  return { treeWidth, treeCollapsed: record.treeCollapsed === true };
}

export function serializeBranchDiffLayoutUi(ui: BranchDiffLayoutUi): string {
  return JSON.stringify({
    treeWidth: Math.round(ui.treeWidth),
    treeCollapsed: ui.treeCollapsed,
  });
}

/** Reads the stored preference; a missing or broken one gives the defaults. */
export function readBranchDiffLayoutUi(
  storage: BranchDiffLayoutStorage | null,
): BranchDiffLayoutUi {
  const stored = storage ? parseBranchDiffLayoutUi(safeGet(storage)) : null;
  const ui = stored ?? DEFAULT_BRANCH_DIFF_LAYOUT_UI;
  return { treeWidth: clampBranchDiffTreeWidth(ui.treeWidth), treeCollapsed: ui.treeCollapsed };
}

export function writeBranchDiffLayoutUi(
  storage: BranchDiffLayoutStorage | null,
  ui: BranchDiffLayoutUi,
): void {
  if (!storage) return;
  try {
    storage.setItem(BRANCH_DIFF_LAYOUT_STORAGE_KEY, serializeBranchDiffLayoutUi(ui));
  } catch {
    // A full or disabled storage is not a reason to break the layout.
  }
}

function safeGet(storage: BranchDiffLayoutStorage): string | null {
  try {
    return storage.getItem(BRANCH_DIFF_LAYOUT_STORAGE_KEY);
  } catch {
    return null;
  }
}

function browserStorage(): BranchDiffLayoutStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export interface BranchDiffLayout {
  /** Width of the changed-files tree, in px. */
  treeWidth: number;
  /** The tree is folded away; the diff takes the whole center. */
  treeCollapsed: boolean;
  /** A drag on the divider; dragging widens the tree and unfolds it. */
  setTreeWidth(width: number): void;
  setTreeCollapsed(collapsed: boolean): void;
  toggleTree(): void;
  resetLayout(): void;
}

/** Width and collapsed state of the `Branch Diff` file tree, persisted in `localStorage`. */
export function useBranchDiffLayout(): BranchDiffLayout {
  const [ui, setUi] = useState<BranchDiffLayoutUi>(() => readBranchDiffLayoutUi(browserStorage()));

  const update = useCallback((change: (previous: BranchDiffLayoutUi) => BranchDiffLayoutUi) => {
    setUi((previous) => {
      const updated = change(previous);
      if (updated === previous) return previous;
      writeBranchDiffLayoutUi(browserStorage(), updated);
      return updated;
    });
  }, []);

  const setTreeWidth = useCallback(
    (width: number) => {
      if (!Number.isFinite(width)) return;
      update((previous) => {
        const treeWidth = clampBranchDiffTreeWidth(width);
        if (previous.treeWidth === treeWidth && !previous.treeCollapsed) return previous;
        return { ...previous, treeWidth, treeCollapsed: false };
      });
    },
    [update],
  );

  const setTreeCollapsed = useCallback(
    (collapsed: boolean) => {
      update((previous) =>
        previous.treeCollapsed === collapsed ? previous : { ...previous, treeCollapsed: collapsed },
      );
    },
    [update],
  );

  const toggleTree = useCallback(() => {
    update((previous) => ({ ...previous, treeCollapsed: !previous.treeCollapsed }));
  }, [update]);

  const resetLayout = useCallback(() => {
    update(() => ({ ...DEFAULT_BRANCH_DIFF_LAYOUT_UI }));
  }, [update]);

  return useMemo(
    () => ({
      treeWidth: ui.treeWidth,
      treeCollapsed: ui.treeCollapsed,
      setTreeWidth,
      setTreeCollapsed,
      toggleTree,
      resetLayout,
    }),
    [ui.treeWidth, ui.treeCollapsed, setTreeWidth, setTreeCollapsed, toggleTree, resetLayout],
  );
}
