import { describe, expect, it } from 'vitest';
import {
  BRANCH_DIFF_LAYOUT_STORAGE_KEY,
  BRANCH_DIFF_TREE_DEFAULT_WIDTH,
  BRANCH_DIFF_TREE_MAX_WIDTH,
  BRANCH_DIFF_TREE_MIN_WIDTH,
  BRANCH_DIFF_TREE_WIDTH_STEP,
  DEFAULT_BRANCH_DIFF_LAYOUT_UI,
  branchDiffTreeWidthForKey,
  branchDiffTreeWidthFromPointer,
  clampBranchDiffTreeWidth,
  parseBranchDiffLayoutUi,
  readBranchDiffLayoutUi,
  serializeBranchDiffLayoutUi,
  writeBranchDiffLayoutUi,
  type BranchDiffLayoutStorage,
} from './branchDiffLayout';

function memoryStorage(initial: Record<string, string> = {}): BranchDiffLayoutStorage & {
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

describe('the file tree width', () => {
  it('keeps the tree between 180 px and 460 px', () => {
    expect(clampBranchDiffTreeWidth(260)).toBe(260);
    expect(clampBranchDiffTreeWidth(10)).toBe(BRANCH_DIFF_TREE_MIN_WIDTH);
    expect(clampBranchDiffTreeWidth(5000)).toBe(BRANCH_DIFF_TREE_MAX_WIDTH);
    expect(clampBranchDiffTreeWidth(260.4)).toBe(260);
  });

  it('falls back to the default for a broken value', () => {
    expect(clampBranchDiffTreeWidth(Number.NaN)).toBe(BRANCH_DIFF_TREE_DEFAULT_WIDTH);
    expect(clampBranchDiffTreeWidth(Number.POSITIVE_INFINITY)).toBe(BRANCH_DIFF_TREE_DEFAULT_WIDTH);
  });

  it('reads the width from the pointer at the divider', () => {
    // The tree hangs from the container's left edge, so the pointer offset is
    // the width it asks for.
    expect(branchDiffTreeWidthFromPointer(360, { left: 100 })).toBe(260);
    expect(branchDiffTreeWidthFromPointer(120, { left: 100 })).toBe(BRANCH_DIFF_TREE_MIN_WIDTH);
    expect(branchDiffTreeWidthFromPointer(900, { left: 100 })).toBe(BRANCH_DIFF_TREE_MAX_WIDTH);
  });

  it('resizes with arrows, Home and End', () => {
    expect(branchDiffTreeWidthForKey(260, 'ArrowRight')).toBe(260 + BRANCH_DIFF_TREE_WIDTH_STEP);
    expect(branchDiffTreeWidthForKey(260, 'ArrowLeft')).toBe(260 - BRANCH_DIFF_TREE_WIDTH_STEP);
    expect(branchDiffTreeWidthForKey(260, 'Home')).toBe(BRANCH_DIFF_TREE_MIN_WIDTH);
    expect(branchDiffTreeWidthForKey(260, 'End')).toBe(BRANCH_DIFF_TREE_MAX_WIDTH);
    expect(branchDiffTreeWidthForKey(260, 'PageDown')).toBeNull();
    expect(branchDiffTreeWidthForKey(BRANCH_DIFF_TREE_MIN_WIDTH, 'ArrowLeft')).toBe(
      BRANCH_DIFF_TREE_MIN_WIDTH,
    );
    expect(branchDiffTreeWidthForKey(BRANCH_DIFF_TREE_MAX_WIDTH, 'ArrowRight')).toBe(
      BRANCH_DIFF_TREE_MAX_WIDTH,
    );
  });
});

describe('the persisted preference', () => {
  it('round-trips through storage', () => {
    const storage = memoryStorage();
    writeBranchDiffLayoutUi(storage, { treeWidth: 320, treeCollapsed: true });
    expect(parseBranchDiffLayoutUi(storage.values[BRANCH_DIFF_LAYOUT_STORAGE_KEY] ?? null)).toEqual(
      { treeWidth: 320, treeCollapsed: true },
    );
  });

  it('ignores malformed values', () => {
    expect(parseBranchDiffLayoutUi(null)).toBeNull();
    expect(parseBranchDiffLayoutUi('')).toBeNull();
    expect(parseBranchDiffLayoutUi('{')).toBeNull();
    expect(parseBranchDiffLayoutUi('null')).toBeNull();
    expect(parseBranchDiffLayoutUi('42')).toBeNull();
    expect(parseBranchDiffLayoutUi('{"treeWidth":"wide"}')).toBeNull();
    expect(parseBranchDiffLayoutUi('{"treeWidth":300}')).toEqual({
      treeWidth: 300,
      treeCollapsed: false,
    });
  });

  it('restores the stored width, clamped to a sane range', () => {
    const storage = memoryStorage({
      [BRANCH_DIFF_LAYOUT_STORAGE_KEY]: serializeBranchDiffLayoutUi({
        treeWidth: 5000,
        treeCollapsed: true,
      }),
    });
    expect(readBranchDiffLayoutUi(storage)).toEqual({
      treeWidth: BRANCH_DIFF_TREE_MAX_WIDTH,
      treeCollapsed: true,
    });
    expect(readBranchDiffLayoutUi(memoryStorage())).toEqual(DEFAULT_BRANCH_DIFF_LAYOUT_UI);
  });

  it('starts from the defaults without storage, and survives one that throws', () => {
    expect(readBranchDiffLayoutUi(null)).toEqual(DEFAULT_BRANCH_DIFF_LAYOUT_UI);

    const broken: BranchDiffLayoutStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(readBranchDiffLayoutUi(broken)).toEqual(DEFAULT_BRANCH_DIFF_LAYOUT_UI);
    expect(() =>
      writeBranchDiffLayoutUi(broken, { treeWidth: 300, treeCollapsed: false }),
    ).not.toThrow();
    expect(() => writeBranchDiffLayoutUi(null, DEFAULT_BRANCH_DIFF_LAYOUT_UI)).not.toThrow();
  });

  it('writes a rounded width', () => {
    const storage = memoryStorage();
    writeBranchDiffLayoutUi(storage, { treeWidth: 300.6, treeCollapsed: false });
    expect(storage.values[BRANCH_DIFF_LAYOUT_STORAGE_KEY]).toBe(
      '{"treeWidth":301,"treeCollapsed":false}',
    );
  });
});
