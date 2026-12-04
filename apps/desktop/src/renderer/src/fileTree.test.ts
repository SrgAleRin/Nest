import { describe, expect, it } from 'vitest';
import type { GitFile } from '@nest/shared';
import {
  buildFileGitDecorations,
  buildFileTree,
  collectDirectoryPaths,
  filterFileEntries,
  readCollapsedDirectories,
  writeCollapsedDirectories,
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
});
