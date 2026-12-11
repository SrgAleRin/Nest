import { describe, expect, it } from 'vitest';
import type { GitFile } from '@nest/shared';
import {
  buildFileGitDecorations,
  buildFileTree,
  collectDirectoryPaths,
  filterFileEntries,
  findFileAncestorPaths,
  findFlatFileIndex,
  flattenFileTree,
  readCollapsedDirectories,
  readExpandedDirectories,
  virtualListHeight,
  virtualRowTop,
  writeCollapsedDirectories,
  writeExpandedDirectories,
  type FileGitBadge,
  type TreeDir,
  type TreeNode,
} from './fileTree';

interface Entry {
  path: string;
  marker?: string;
}

const entry = (path: string): Entry => ({ path });

function names(nodes: TreeNode<Entry>[]): string[] {
  return nodes.map((node) => (node.kind === 'dir' ? `${node.name}/` : node.name));
}

describe('buildFileTree', () => {
  it('nests files under directories and sorts directories first', () => {
    const tree = buildFileTree(
      [entry('README.md'), entry('src/b.ts'), entry('src/a.ts'), entry('src/nested/c.ts')],
      { compact: false },
    );

    expect(names(tree)).toEqual(['src/', 'README.md']);
    const src = tree[0] as TreeDir<Entry>;
    expect(names(src.children)).toEqual(['nested/', 'a.ts', 'b.ts']);
    expect(src.fileCount).toBe(3);
    expect((src.children[0] as TreeDir<Entry>).children[0]).toMatchObject({
      kind: 'file',
      path: 'src/nested/c.ts',
      name: 'c.ts',
    });
  });

  it('collapses single-child directory chains', () => {
    const tree = buildFileTree([
      entry('apps/desktop/src/main/index.ts'),
      entry('apps/desktop/src/main/ipc.ts'),
      entry('apps/web/index.ts'),
    ]);

    expect(names(tree)).toEqual(['apps/']);
    const apps = tree[0] as TreeDir<Entry>;
    // `apps` has two children, so only the chain below it collapses.
    expect(names(apps.children)).toEqual(['desktop/src/main/', 'web/']);
    const main = apps.children[0] as TreeDir<Entry>;
    expect(main.path).toBe('apps/desktop/src/main');
    expect(main.fileCount).toBe(2);
    expect(names(main.children)).toEqual(['index.ts', 'ipc.ts']);
  });

  it('keeps a chain apart when a directory has its own file', () => {
    const tree = buildFileTree([entry('src/index.ts'), entry('src/lib/util.ts')]);
    expect(names(tree)).toEqual(['src/']);
    const src = tree[0] as TreeDir<Entry>;
    expect(names(src.children)).toEqual(['lib/', 'index.ts']);
  });

  it('normalizes backslashes and ignores empty paths', () => {
    const tree = buildFileTree([entry('src\\main\\index.ts'), entry('')]);
    expect(tree).toHaveLength(1);
    const src = tree[0] as TreeDir<Entry>;
    expect(src.path).toBe('src/main');
  });
});

describe('filterFileEntries', () => {
  const entries = [entry('src/main/index.ts'), entry('src/renderer/App.tsx'), entry('README.md')];

  it('keeps every entry for an empty or blank query', () => {
    expect(filterFileEntries(entries, '')).toEqual(entries);
    expect(filterFileEntries(entries, '   ')).toEqual(entries);
  });

  it('matches path and file name case-insensitively', () => {
    expect(filterFileEntries(entries, 'INDEX')).toEqual([entries[0]]);
    expect(filterFileEntries(entries, 'renderer')).toEqual([entries[1]]);
    expect(filterFileEntries(entries, 'app.tsx')).toEqual([entries[1]]);
    expect(filterFileEntries(entries, 'missing')).toEqual([]);
  });

  it('normalizes backslashes in the path before matching', () => {
    expect(filterFileEntries([entry('src\\main\\index.ts')], 'src/main')).toHaveLength(1);
    expect(filterFileEntries([entry('src\\main\\index.ts')], 'MAIN/INDEX')).toHaveLength(1);
  });

  it('returns a new array so a caller can sort it in place', () => {
    const filtered = filterFileEntries(entries, '');
    expect(filtered).not.toBe(entries);
  });

  it('re-matches an entry whose path changes between calls', () => {
    // The filter memoizes each entry's lower-cased path, so a reused object with
    // a new path must not keep matching its old one.
    const reused = entry('src/main/index.ts');
    expect(filterFileEntries([reused], 'main')).toHaveLength(1);
    reused.path = 'docs/readme.md';
    expect(filterFileEntries([reused], 'main')).toHaveLength(0);
    expect(filterFileEntries([reused], 'README')).toEqual([reused]);
  });
});

describe('flattenFileTree', () => {
  const tree = () =>
    buildFileTree(
      [
        entry('src/lib/util.ts'),
        entry('src/lib/deep/inner.ts'),
        entry('src/index.ts'),
        entry('README.md'),
      ],
      { compact: false },
    );

  it('walks an expanded tree depth-first with the depth of every row', () => {
    const rows = flattenFileTree(tree(), new Set());

    expect(rows.map((row) => `${row.kind}:${row.node.path}@${row.depth}`)).toEqual([
      'dir:src@0',
      'dir:src/lib@1',
      'dir:src/lib/deep@2',
      'file:src/lib/deep/inner.ts@3',
      'file:src/lib/util.ts@2',
      'file:src/index.ts@1',
      'file:README.md@0',
    ]);
    expect(rows.filter((row) => row.kind === 'dir').map((row) => row.open)).toEqual([
      true,
      true,
      true,
    ]);
  });

  it('keeps a collapsed directory as one closed row and hides its children', () => {
    const rows = flattenFileTree(tree(), new Set(['src/lib']));

    expect(rows.map((row) => row.node.path)).toEqual([
      'src',
      'src/lib',
      'src/index.ts',
      'README.md',
    ]);
    const lib = rows[1];
    expect(lib).toMatchObject({ kind: 'dir', open: false, depth: 1 });
    // A collapsed row still reports the files below it, for the summary.
    expect(lib?.kind === 'dir' ? lib.node.fileCount : null).toBe(2);
  });

  it('hides the grandchildren of a collapsed ancestor too', () => {
    const rows = flattenFileTree(tree(), new Set(['src']));
    expect(rows.map((row) => row.node.path)).toEqual(['src', 'README.md']);
    expect(rows[0]).toMatchObject({ kind: 'dir', open: false });
  });

  it('ignores the collapsed set while the filter forces every directory open', () => {
    const collapsed = new Set(['src', 'src/lib']);
    expect(flattenFileTree(tree(), collapsed, true)).toEqual(flattenFileTree(tree(), new Set()));
  });

  it('gives every row its own key', () => {
    const rows = flattenFileTree(tree(), new Set());
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    expect(rows[0]?.key).toBe('dir:src');
    expect(rows.at(-1)?.key).toBe('file:README.md');
  });

  it('returns no rows for an empty tree', () => {
    expect(flattenFileTree([], new Set())).toEqual([]);
  });

  describe('with defaultCollapsed', () => {
    it('opens only the directories in the set', () => {
      const rows = flattenFileTree(tree(), new Set(['src']), false, true);

      expect(rows.map((row) => `${row.kind}:${row.node.path}@${row.depth}`)).toEqual([
        'dir:src@0',
        'dir:src/lib@1',
        'file:src/index.ts@1',
        'file:README.md@0',
      ]);
      expect(rows.filter((row) => row.kind === 'dir').map((row) => row.open)).toEqual([
        true,
        false,
      ]);
    });

    it('shows only the root rows for an empty set', () => {
      const rows = flattenFileTree(tree(), new Set(), false, true);

      expect(rows.map((row) => row.node.path)).toEqual(['src', 'README.md']);
      expect(rows[0]).toMatchObject({ kind: 'dir', open: false, depth: 0 });
      // The closed row still reports the files below it, for the summary.
      expect(rows[0]?.kind === 'dir' ? rows[0].node.fileCount : null).toBe(3);
    });

    it('opens every directory while the filter forces them open', () => {
      expect(flattenFileTree(tree(), new Set(), true, true)).toEqual(
        flattenFileTree(tree(), new Set(), true),
      );
    });

    it('ignores a directory that is not in the expanded set', () => {
      const rows = flattenFileTree(tree(), new Set(['src/lib']), false, true);
      expect(rows.map((row) => row.node.path)).toEqual(['src', 'README.md']);
    });

    it('keeps the default-expanded behaviour when the flag is false', () => {
      const collapsed = new Set(['src']);
      expect(flattenFileTree(tree(), collapsed, false, false)).toEqual(
        flattenFileTree(tree(), collapsed),
      );
    });
  });

  it('builds and flattens a large tree without falling over', () => {
    const entries = Array.from({ length: 5000 }, (_, index) =>
      entry(`src/module-${index % 100}/file-${index}.ts`),
    );
    const started = Date.now();
    const rows = flattenFileTree(buildFileTree(entries), new Set());
    const elapsed = Date.now() - started;

    expect(rows.filter((row) => row.kind === 'file')).toHaveLength(5000);
    expect(rows.filter((row) => row.kind === 'dir')).toHaveLength(101);
    // A wide margin: this is a guard against a quadratic regression, not a
    // benchmark. The old per-call collator and the recursive flattening were
    // both well inside it.
    expect(elapsed).toBeLessThan(2000);
  });
});

describe('huge listing (100_000 paths across ~2_000 directories)', () => {
  // A wide listing is the shape `files.list` is about to deliver once it stops
  // capping at 5000 paths. Two thousand directories each holding fifty files is
  // enough to expose quadratic work in any of the tree helpers.
  const DIR_COUNT = 2_000;
  const FILE_COUNT = 100_000;
  // A generous budget: it only has to catch a regression to quadratic behaviour,
  // never to measure the machine. Linear passes land in tens of milliseconds.
  const BUDGET_MS = 3_000;

  const listing = (): Entry[] =>
    Array.from({ length: FILE_COUNT }, (_, index) =>
      entry(`pkg-${index % DIR_COUNT}/file-${index}.ts`),
    );

  const countTreeFiles = (nodes: TreeNode<Entry>[]): number => {
    let total = 0;
    for (const node of nodes) {
      total += node.kind === 'file' ? 1 : countTreeFiles(node.children);
    }
    return total;
  };

  it('builds the whole tree without dropping a path', () => {
    const entries = listing();
    const started = Date.now();
    const tree = buildFileTree(entries);
    const elapsed = Date.now() - started;

    expect(countTreeFiles(tree)).toBe(FILE_COUNT);
    expect(tree.filter((node) => node.kind === 'dir')).toHaveLength(DIR_COUNT);
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });

  it('flattens a collapsed tree to just the root rows', () => {
    const tree = buildFileTree(listing());
    const started = Date.now();
    const rows = flattenFileTree(tree, new Set(), false, true);
    const elapsed = Date.now() - started;

    // Nothing expanded: one closed row per top-level directory (the listing has
    // no root files), and no file rows at all.
    expect(rows).toHaveLength(DIR_COUNT);
    expect(rows.every((row) => row.kind === 'dir' && !row.open && row.depth === 0)).toBe(true);
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });

  it('flattens an expanded tree to one row per visible node', () => {
    const tree = buildFileTree(listing());
    const started = Date.now();
    const rows = flattenFileTree(tree, new Set(), true, false);
    const elapsed = Date.now() - started;

    expect(rows.filter((row) => row.kind === 'file')).toHaveLength(FILE_COUNT);
    expect(rows.filter((row) => row.kind === 'dir')).toHaveLength(DIR_COUNT);
    expect(rows).toHaveLength(FILE_COUNT + DIR_COUNT);
    // Virtualized rows need stable, unique keys across every visible node.
    expect(new Set(rows.map((row) => row.key)).size).toBe(FILE_COUNT + DIR_COUNT);
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });

  it('filters to exactly the matching subset', () => {
    const entries = listing();
    const needle = 'FILE-1234';
    // Reference subset, independent of the implementation: case-insensitive
    // substring match on the path.
    const expected = entries
      .filter((item) => item.path.toLowerCase().includes(needle.toLowerCase()))
      .map((item) => item.path);

    const started = Date.now();
    const matches = filterFileEntries(entries, needle);
    const elapsed = Date.now() - started;

    expect(matches.map((item) => item.path)).toEqual(expected);
    expect(matches).toHaveLength(expected.length);
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });
});

describe('virtual list geometry', () => {
  it('keeps the box as tall as the rows it holds, without the scroll margin', () => {
    // 500 rows of 26px, sitting 4000px down a long scroll box. The virtualizer
    // reports 13000 for the rows themselves: `getTotalSize()` already leaves
    // the margin out, so the box must be 13000 and never 13000 - 4000, which
    // would clip the last 4000px of the list.
    expect(virtualListHeight(500 * 26)).toBe(13000);
    expect(virtualListHeight(0)).toBe(0);
  });

  it('places the first row at the top of the box, whatever the margin', () => {
    // The virtualizer starts its items at `scrollMargin`; the box starts at the
    // list, so the offset is taken back out of every row.
    expect(virtualRowTop(4000, 4000)).toBe(0);
    expect(virtualRowTop(4026, 4000)).toBe(26);
    expect(virtualRowTop(0, 0)).toBe(0);
  });
});

describe('collectDirectoryPaths', () => {
  it('collects nested directories in tree order', () => {
    const tree = buildFileTree(
      [entry('src/lib/util.ts'), entry('src/index.ts'), entry('docs/api/a.md')],
      { compact: false },
    );

    expect(collectDirectoryPaths(tree)).toEqual(['docs', 'docs/api', 'src', 'src/lib']);
  });

  it('collects a compacted chain as the single path it renders as', () => {
    const tree = buildFileTree([
      entry('apps/desktop/src/main/index.ts'),
      entry('apps/desktop/src/main/ipc.ts'),
    ]);

    expect(collectDirectoryPaths(tree)).toEqual(['apps/desktop/src/main']);
  });

  it('returns an empty array for a tree of root files', () => {
    expect(collectDirectoryPaths(buildFileTree([entry('README.md'), entry('LICENSE')]))).toEqual(
      [],
    );
    expect(collectDirectoryPaths([])).toEqual([]);
  });
});

describe('findFileAncestorPaths and findFlatFileIndex', () => {
  it('finds compacted directory ancestors and normalizes separators', () => {
    const tree = buildFileTree([
      entry('apps/desktop/src/main/index.ts'),
      entry('apps/desktop/src/main/ipc.ts'),
      entry('apps/web/index.ts'),
      entry('README.md'),
    ]);

    expect(findFileAncestorPaths(tree, 'apps/desktop/src/main/ipc.ts')).toEqual([
      'apps',
      'apps/desktop/src/main',
    ]);
    expect(findFileAncestorPaths(tree, 'apps\\desktop\\src\\main\\ipc.ts')).toEqual([
      'apps',
      'apps/desktop/src/main',
    ]);
    expect(findFileAncestorPaths(tree, 'README.md')).toEqual([]);
    expect(findFileAncestorPaths(tree, 'missing/file.ts')).toBeNull();
  });

  it('finds the row index of a file in flattened rows', () => {
    const tree = buildFileTree(
      [entry('src/lib/util.ts'), entry('src/index.ts'), entry('README.md')],
      { compact: false },
    );
    const rows = flattenFileTree(tree, new Set());
    expect(findFlatFileIndex(rows, 'src/lib/util.ts')).toBe(2);
    expect(findFlatFileIndex(rows, 'src\\lib\\util.ts')).toBe(2);
    expect(findFlatFileIndex(rows, 'README.md')).toBe(4);
    expect(findFlatFileIndex(rows, 'src/absent.ts')).toBe(-1);

    const collapsedRows = flattenFileTree(tree, new Set(['src/lib']));
    expect(findFlatFileIndex(collapsedRows, 'src/lib/util.ts')).toBe(-1);
  });
});

describe('buildFileGitDecorations', () => {
  const changed = (path: string, overrides: Partial<GitFile> = {}): GitFile => ({
    path,
    oldPath: null,
    copied: false,
    indexStatus: ' ',
    worktreeStatus: ' ',
    conflict: false,
    staged: false,
    unstaged: false,
    untracked: false,
    additions: null,
    deletions: null,
    stagedAdditions: null,
    stagedDeletions: null,
    unstagedAdditions: null,
    unstagedDeletions: null,
    ...overrides,
  });

  const badgeOf = (file: GitFile): FileGitBadge | undefined =>
    buildFileGitDecorations([file]).files.get(file.path);

  it('picks one badge by priority', () => {
    expect(badgeOf(changed('a.ts', { conflict: true, staged: true }))).toBe('C');
    expect(badgeOf(changed('b.ts', { untracked: true, unstaged: true }))).toBe('U');
    expect(badgeOf(changed('c.ts', { indexStatus: 'R', worktreeStatus: 'A', staged: true }))).toBe(
      'R',
    );
    expect(badgeOf(changed('d.ts', { worktreeStatus: 'R' }))).toBe('R');
    expect(badgeOf(changed('e.ts', { indexStatus: 'A', staged: true }))).toBe('A');
    expect(badgeOf(changed('f.ts', { worktreeStatus: 'A' }))).toBe('A');
    expect(badgeOf(changed('g.ts', { indexStatus: 'D', worktreeStatus: 'R' }))).toBe('R');
    expect(badgeOf(changed('h.ts', { worktreeStatus: 'D' }))).toBe('D');
    expect(badgeOf(changed('i.ts', { staged: true }))).toBe('M');
    expect(badgeOf(changed('j.ts', { unstaged: true }))).toBe('M');
  });

  it('skips entries that carry no change', () => {
    const decorations = buildFileGitDecorations([changed('clean.ts')]);
    expect(decorations.files.size).toBe(0);
    expect(decorations.dirs.size).toBe(0);
    expect(buildFileGitDecorations([]).files.size).toBe(0);
  });

  it('marks every ancestor directory of a decorated file', () => {
    const decorations = buildFileGitDecorations([
      changed('apps/desktop/src/main/index.ts', { staged: true }),
    ]);

    expect([...decorations.files]).toEqual([['apps/desktop/src/main/index.ts', 'M']]);
    expect([...decorations.dirs]).toEqual([
      'apps',
      'apps/desktop',
      'apps/desktop/src',
      'apps/desktop/src/main',
    ]);
  });

  it('skips a clean file when marking directories and normalizes separators', () => {
    const decorations = buildFileGitDecorations([
      changed('src\\main\\ipc.ts', { unstaged: true }),
      changed('docs/clean.md'),
    ]);

    expect([...decorations.files]).toEqual([['src/main/ipc.ts', 'M']]);
    expect([...decorations.dirs]).toEqual(['src', 'src/main']);
  });

  it('covers a compacted tree path with the same ancestor set', () => {
    const decorations = buildFileGitDecorations([
      changed('apps/desktop/src/main/index.ts', { staged: true }),
    ]);
    const tree = buildFileTree([entry('apps/desktop/src/main/index.ts')]);

    for (const path of collectDirectoryPaths(tree)) {
      expect(decorations.dirs.has(path)).toBe(true);
    }
  });

  it('reuses the ancestors a previous path already marked', () => {
    const decorations = buildFileGitDecorations([
      changed('apps/desktop/src/main/index.ts', { staged: true }),
      changed('apps/desktop/src/main/ipc.ts', { staged: true }),
      changed('apps/desktop/src/renderer/App.tsx', { unstaged: true }),
      changed('apps/web/index.ts', { staged: true }),
      changed('docs/readme.md', { staged: true }),
    ]);

    // Every ancestor of every path, once each, still in tree order.
    expect([...decorations.dirs]).toEqual([
      'apps',
      'apps/desktop',
      'apps/desktop/src',
      'apps/desktop/src/main',
      'apps/desktop/src/renderer',
      'apps/web',
      'docs',
    ]);
  });

  it('marks no directory for a path at the root', () => {
    const decorations = buildFileGitDecorations([changed('README.md', { staged: true })]);
    expect(decorations.files.size).toBe(1);
    expect(decorations.dirs.size).toBe(0);
  });

  it('handles a deeply nested path and thousands of files in one directory', () => {
    const deep = 'a/b/c/d/e/f/g/h/i/j/k.ts';
    const many = Array.from({ length: 2000 }, (_, index) => `bulk/file-${index}.ts`);
    const decorations = buildFileGitDecorations([
      changed(deep, { staged: true }),
      ...many.map((path) => changed(path, { unstaged: true })),
    ]);

    expect(decorations.files.size).toBe(2001);
    expect(decorations.dirs.size).toBe(11);
    expect(decorations.dirs.has('a/b/c/d/e/f/g/h/i/j')).toBe(true);
    expect(decorations.dirs.has('bulk')).toBe(true);
    // No ancestor of a deeper directory is ever missing.
    for (const dir of decorations.dirs) {
      const slash = dir.lastIndexOf('/');
      if (slash > 0) expect(decorations.dirs.has(dir.slice(0, slash))).toBe(true);
    }
  });
});

describe('collapsed directories', () => {
  const key = 'nest.files.collapsed:["task",null]';

  it('restores only the saved tree and removes the entry when reopened', () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (name: string) => data.get(name) ?? null,
      setItem: (name: string, value: string) => data.set(name, value),
      removeItem: (name: string) => data.delete(name),
    };
    const getStorage = () => storage;

    writeCollapsedDirectories(key, new Set(['src', 'docs/api']), getStorage);
    expect([...readCollapsedDirectories(key, getStorage)]).toEqual(['src', 'docs/api']);
    expect(readCollapsedDirectories('other-tree', getStorage).size).toBe(0);

    writeCollapsedDirectories(key, new Set(), getStorage);
    expect(data.has(key)).toBe(false);
  });

  it('starts expanded when the saved value is corrupted or storage is unavailable', () => {
    expect(readCollapsedDirectories(key, () => ({ getItem: () => '{' })).size).toBe(0);
    const unavailable = () => {
      throw new Error('Storage unavailable');
    };
    expect(readCollapsedDirectories(key, unavailable).size).toBe(0);
    expect(() => writeCollapsedDirectories(key, new Set(['src']), unavailable)).not.toThrow();
  });

  it('skips persistence for a collapse that is too large to be worth writing', () => {
    const data = new Map<string, string>();
    const getStorage = () => ({
      getItem: (name: string) => data.get(name) ?? null,
      setItem: (name: string, value: string) => data.set(name, value),
      removeItem: (name: string) => data.delete(name),
    });
    const huge = new Set(Array.from({ length: 2000 }, (_, index) => `dir-${index}`));

    expect(() => writeCollapsedDirectories(key, huge, getStorage)).not.toThrow();
    expect(data.has(key)).toBe(false);

    // The tree still persists a set it can afford, so a manual collapse works.
    writeCollapsedDirectories(key, new Set(['src']), getStorage);
    expect([...readCollapsedDirectories(key, getStorage)]).toEqual(['src']);
  });

  it('drops an older saved set instead of leaving a stale collapse behind', () => {
    const data = new Map<string, string>();
    const getStorage = () => ({
      getItem: (name: string) => data.get(name) ?? null,
      setItem: (name: string, value: string) => data.set(name, value),
      removeItem: (name: string) => data.delete(name),
    });
    writeCollapsedDirectories(key, new Set(['src', 'docs/api']), getStorage);
    expect(data.has(key)).toBe(true);

    // `Collapse all` on a huge tree: the old two-path entry no longer matches
    // what is collapsed on screen, so restoring it would be wrong.
    const huge = new Set(Array.from({ length: 501 }, (_, index) => `dir-${index}`));
    writeCollapsedDirectories(key, huge, getStorage);
    expect(data.has(key)).toBe(false);
    expect(readCollapsedDirectories(key, getStorage).size).toBe(0);
  });
});

describe('expanded directories', () => {
  const key = 'nest.files.expanded:["task",null]';

  function memoryStorage(): {
    data: Map<string, string>;
    getStorage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  } {
    const data = new Map<string, string>();
    return {
      data,
      getStorage: () => ({
        getItem: (name: string) => data.get(name) ?? null,
        setItem: (name: string, value: string) => data.set(name, value),
        removeItem: (name: string) => data.delete(name),
      }),
    };
  }

  it('round-trips the expanded set and clears the entry when it is empty', () => {
    const { data, getStorage } = memoryStorage();

    writeExpandedDirectories(key, new Set(['src', 'src/lib']), getStorage);
    expect([...readExpandedDirectories(key, getStorage)]).toEqual(['src', 'src/lib']);
    expect(readExpandedDirectories('other-tree', getStorage).size).toBe(0);

    // Collapsing every folder stores nothing, so the default is restored.
    writeExpandedDirectories(key, new Set(), getStorage);
    expect(data.has(key)).toBe(false);
  });

  it('starts fully collapsed when the saved value is corrupt or storage is unavailable', () => {
    expect(readExpandedDirectories(key, () => ({ getItem: () => 'not json' })).size).toBe(0);
    const unavailable = () => {
      throw new Error('Storage unavailable');
    };
    expect(readExpandedDirectories(key, unavailable).size).toBe(0);
    expect(() => writeExpandedDirectories(key, new Set(['src']), unavailable)).not.toThrow();
  });

  it('skips a set too large to be worth writing, like the collapsed helper', () => {
    const { data, getStorage } = memoryStorage();
    const huge = new Set(Array.from({ length: 501 }, (_, index) => `dir-${index}`));

    writeExpandedDirectories(key, new Set(['src']), getStorage);
    expect(data.has(key)).toBe(true);

    writeExpandedDirectories(key, huge, getStorage);
    expect(data.has(key)).toBe(false);
    expect(readExpandedDirectories(key, getStorage).size).toBe(0);
  });

  it('flattens the tree the way the saved expansion asks for', () => {
    const { getStorage } = memoryStorage();
    const tree = buildFileTree(
      [entry('src/lib/util.ts'), entry('src/index.ts'), entry('README.md')],
      { compact: false },
    );

    // Nothing saved: every folder is closed.
    expect(
      flattenFileTree(tree, readExpandedDirectories(key, getStorage), false, true).map(
        (row) => row.node.path,
      ),
    ).toEqual(['src', 'README.md']);

    writeExpandedDirectories(key, new Set(['src']), getStorage);
    expect(
      flattenFileTree(tree, readExpandedDirectories(key, getStorage), false, true).map(
        (row) => row.node.path,
      ),
    ).toEqual(['src', 'src/lib', 'src/index.ts', 'README.md']);
  });
});
