import type { GitFile } from '@nest/shared';

export interface TreeFile<T> {
  kind: 'file';
  /** Last path segment. */
  name: string;
  path: string;
  entry: T;
}

export interface TreeDir<T> {
  kind: 'dir';
  /** One or more segments, joined with `/` when single-child chains collapse. */
  name: string;
  path: string;
  children: Array<TreeDir<T> | TreeFile<T>>;
  /** Files below this directory, used for the collapsed summary. */
  fileCount: number;
}

export type TreeNode<T> = TreeDir<T> | TreeFile<T>;

interface DirBuilder<T> {
  name: string;
  path: string;
  dirs: Map<string, DirBuilder<T>>;
  files: TreeFile<T>[];
}

function createDir<T>(name: string, parentPath: string): DirBuilder<T> {
  return {
    name,
    path: parentPath ? `${parentPath}/${name}` : name,
    dirs: new Map(),
    files: [],
  };
}

function sortNodes<T>(nodes: Array<TreeDir<T> | TreeFile<T>>): Array<TreeDir<T> | TreeFile<T>> {
  return nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Turns flat git paths into a directory tree. Directory chains with a single
 * child directory and no files of their own collapse into one row (`src/main`),
 * which is what editors do and what keeps narrow side panels readable.
 */
export function buildFileTree<T extends { path: string }>(
  entries: readonly T[],
  options: { compact?: boolean } = {},
): TreeNode<T>[] {
  const root: DirBuilder<T> = { name: '', path: '', dirs: new Map(), files: [] };

  for (const entry of entries) {
    const segments = entry.path.replace(/\\/g, '/').split('/').filter(Boolean);
    if (segments.length === 0) continue;
    const fileName = segments[segments.length - 1] ?? entry.path;
    let dir = root;
    for (const segment of segments.slice(0, -1)) {
      let next = dir.dirs.get(segment);
      if (!next) {
        next = createDir(segment, dir.path);
        dir.dirs.set(segment, next);
      }
      dir = next;
    }
    dir.files.push({ kind: 'file', name: fileName, path: entry.path, entry });
  }

  const toNodes = (dir: DirBuilder<T>): Array<TreeDir<T> | TreeFile<T>> => {
    const dirs: TreeDir<T>[] = [...dir.dirs.values()].map((child) => {
      const children = toNodes(child);
      return {
        kind: 'dir' as const,
        name: child.name,
        path: child.path,
        children,
        fileCount: countFiles(children),
      };
    });
    return sortNodes([...dirs, ...dir.files]);
  };

  const nodes = toNodes(root);
  return options.compact === false ? nodes : compactChains(nodes);
}

function countFiles<T>(nodes: Array<TreeDir<T> | TreeFile<T>>): number {
  let total = 0;
  for (const node of nodes) {
    total += node.kind === 'file' ? 1 : node.fileCount;
  }
  return total;
}

function compactChains<T>(nodes: Array<TreeDir<T> | TreeFile<T>>): Array<TreeDir<T> | TreeFile<T>> {
  return nodes.map((node) => {
    if (node.kind !== 'dir') return node;
    const children = compactChains(node.children);
    let current: TreeDir<T> = { ...node, children };

    while (current.children.length === 1 && current.children[0]?.kind === 'dir') {
      const only = current.children[0];
      current = {
        kind: 'dir',
        name: `${current.name}/${only.name}`,
        path: only.path,
        children: only.children,
        fileCount: only.fileCount,
      };
    }

    return current;
  });
}

/** Directories are expanded by default; the panel stores the collapsed ones. */
export function isTreeFile<T>(node: TreeNode<T>): node is TreeFile<T> {
  return node.kind === 'file';
}

/** Paths arrive from git with either separator; matching always uses `/`. */
function normalizePath(path: string): string {
  return path.replace(/\\/g, '/');
}

/** The quick filter above the tree: an empty query keeps every entry. */
export function filterFileEntries<T extends { path: string }>(
  entries: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...entries];
  return entries.filter((entry) => normalizePath(entry.path).toLowerCase().includes(needle));
}

/** Every directory path of a tree in tree order, for `Collapse all`. */
export function collectDirectoryPaths<T>(nodes: readonly TreeNode<T>[]): string[] {
  const paths: string[] = [];
  const walk = (list: readonly TreeNode<T>[]): void => {
    for (const node of list) {
      if (isTreeFile(node)) continue;
      paths.push(node.path);
      walk(node.children);
    }
  };
  walk(nodes);
  return paths;
}

export type FileGitBadge = 'C' | 'M' | 'A' | 'D' | 'R' | 'U';

export interface FileGitDecorations {
  /** Badge per status path, normalized to `/` separators. */
  files: ReadonlyMap<string, FileGitBadge>;
  /** Every ancestor directory of a decorated file, for the row rollup. */
  dirs: ReadonlySet<string>;
}

/**
 * One badge per changed path. A conflict wins because it is the only state the
 * panel must never hide behind a weaker one; a rename then beats an add, an add
 * beats a delete, and a plain staged/unstaged change is a modification.
 */
function fileGitBadge(file: GitFile): FileGitBadge | null {
  // Git reports a conflicted path as unmerged, and the file carries no side.
  if (file.conflict) return 'C';
  if (file.untracked) return 'U';
  if (file.indexStatus === 'R' || file.worktreeStatus === 'R') return 'R';
  if (file.indexStatus === 'A' || file.worktreeStatus === 'A') return 'A';
  if (file.indexStatus === 'D' || file.worktreeStatus === 'D') return 'D';
  if (file.staged || file.unstaged) return 'M';
  return null;
}

/**
 * Decorates the file tree with git status: the badge of each path and the set
 * of directories above it. A compacted chain (`apps/desktop/src`) is still a
 * plain ancestor prefix of every path below it, so `dirs.has(node.path)` covers
 * compacted and uncompacted trees alike.
 */
export function buildFileGitDecorations(files: readonly GitFile[]): FileGitDecorations {
  const badges = new Map<string, FileGitBadge>();
  const dirs = new Set<string>();

  for (const file of files) {
    const badge = fileGitBadge(file);
    if (!badge) continue;
    const path = normalizePath(file.path);
    badges.set(path, badge);
    const segments = path.split('/');
    for (let depth = 1; depth < segments.length; depth += 1) {
      const dir = segments.slice(0, depth).join('/');
      if (dir) dirs.add(dir);
    }
  }

  return { files: badges, dirs };
}

export function readCollapsedDirectories(
  key: string | undefined,
  getStorage: () => Pick<Storage, 'getItem'> = () => window.localStorage,
): ReadonlySet<string> {
  if (key) {
    try {
      const value: unknown = JSON.parse(getStorage().getItem(key) ?? '[]');
      if (Array.isArray(value)) {
        return new Set(value.filter((path): path is string => typeof path === 'string'));
      }
    } catch {
      // A corrupt preference or unavailable storage must not block the tree.
    }
  }
  return new Set();
}

export function writeCollapsedDirectories(
  key: string | undefined,
  paths: ReadonlySet<string>,
  getStorage: () => Pick<Storage, 'setItem' | 'removeItem'> = () => window.localStorage,
): void {
  if (!key) return;
  try {
    const storage = getStorage();
    if (paths.size) storage.setItem(key, JSON.stringify([...paths]));
    else storage.removeItem(key);
  } catch {
    // The current tree still works without persistence.
  }
}
