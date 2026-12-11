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

/**
 * One collator for the whole tree: `String.prototype.localeCompare` builds a
 * collator per call, which is the most expensive part of sorting tens of
 * thousands of rows.
 */
const TREE_NAME_COLLATOR = new Intl.Collator();

function sortNodes<T>(nodes: Array<TreeDir<T> | TreeFile<T>>): Array<TreeDir<T> | TreeFile<T>> {
  return nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return TREE_NAME_COLLATOR.compare(a.name, b.name);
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

/** A tree stores whichever state differs from its default: see `flattenFileTree`. */
export function isTreeFile<T>(node: TreeNode<T>): node is TreeFile<T> {
  return node.kind === 'file';
}

/** Paths arrive from git with either separator; matching always uses `/`. */
function normalizePath(path: string): string {
  return path.replace(/\\/g, '/');
}

/**
 * Lower-cased, normalized path per entry object. The filter runs over every
 * entry on every keystroke, so without this each keystroke reallocates two
 * strings per row; a 100k listing then churns a lot of garbage while typing.
 * The cache is weak, so a replaced listing frees its entries with no cleanup,
 * and the stored raw path guards against an entry whose path is mutated.
 */
const LOWER_PATH_CACHE = new WeakMap<object, { path: string; lower: string }>();

function lowerPath(entry: { path: string }): string {
  const cached = LOWER_PATH_CACHE.get(entry);
  if (cached && cached.path === entry.path) return cached.lower;
  const lower = normalizePath(entry.path).toLowerCase();
  LOWER_PATH_CACHE.set(entry, { path: entry.path, lower });
  return lower;
}

/** The quick filter above the tree: an empty query keeps every entry. */
export function filterFileEntries<T extends { path: string }>(
  entries: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...entries];
  return entries.filter((entry) => lowerPath(entry).includes(needle));
}

/**
 * Finds the ancestor directory paths in `nodes` that contain `targetPath`.
 * Returns `null` when `targetPath` is not present in the tree. Uses the actual
 * compacted tree nodes so compacted directory chains (`apps/desktop/src`) are
 * expanded with their exact keys.
 */
export function findFileAncestorPaths<T>(
  nodes: readonly TreeNode<T>[],
  targetPath: string,
): string[] | null {
  const normalizedTarget = normalizePath(targetPath);
  const walk = (list: readonly TreeNode<T>[], ancestors: string[]): string[] | null => {
    for (const node of list) {
      if (node.kind === 'file') {
        if (normalizePath(node.path) === normalizedTarget) return ancestors;
        continue;
      }
      const found = walk(node.children, [...ancestors, node.path]);
      if (found !== null) return found;
    }
    return null;
  };
  return walk(nodes, []);
}

/**
 * Index of `targetPath` inside the flattened rows, or `-1` when not visible.
 * Normalizes path separators so Windows and git paths always match.
 */
export function findFlatFileIndex<T>(rows: readonly FlatTreeRow<T>[], targetPath: string): number {
  const normalizedTarget = normalizePath(targetPath);
  return rows.findIndex(
    (row) => row.kind === 'file' && normalizePath(row.node.path) === normalizedTarget,
  );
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

/**
 * One row of the tree in render order: the virtualized tree draws these, and a
 * small tree keeps drawing the nested structure the flattening came from.
 */
export type FlatTreeRow<T> =
  | { kind: 'dir'; key: string; node: TreeDir<T>; depth: number; open: boolean }
  | { kind: 'file'; key: string; node: TreeFile<T>; depth: number };

/**
 * Depth-first walk of a tree into the rows a user actually sees: a collapsed
 * directory contributes its own row and none of its children, exactly like the
 * nested render. `forceExpand` mirrors the filtered tree, which ignores the
 * saved preference so a match is never hidden.
 *
 * `toggledDirs` stores whichever state differs from the tree's default: the
 * collapsed directories when `defaultCollapsed` is `false` (the historical
 * behaviour, kept as the default) and the expanded ones when it is `true`.
 */
export function flattenFileTree<T>(
  nodes: readonly TreeNode<T>[],
  toggledDirs: ReadonlySet<string>,
  forceExpand = false,
  defaultCollapsed = false,
): FlatTreeRow<T>[] {
  const rows: FlatTreeRow<T>[] = [];
  const walk = (list: readonly TreeNode<T>[], depth: number): void => {
    for (const node of list) {
      if (node.kind === 'file') {
        rows.push({ kind: 'file', key: `file:${node.path}`, node, depth });
        continue;
      }
      const open =
        forceExpand ||
        (defaultCollapsed ? toggledDirs.has(node.path) : !toggledDirs.has(node.path));
      rows.push({ kind: 'dir', key: `dir:${node.path}`, node, depth, open });
      if (open) walk(node.children, depth + 1);
    }
  };
  walk(nodes, 0);
  return rows;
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
  // One scratch list for the ancestors of the file being walked, so a status
  // with thousands of paths allocates nothing per path.
  const ancestors: string[] = [];

  for (const file of files) {
    const badge = fileGitBadge(file);
    if (!badge) continue;
    const path = normalizePath(file.path);
    badges.set(path, badge);
    // Walk up from the parent: a directory already in `dirs` proves every
    // directory above it is there too, so the walk stops at the first hit.
    ancestors.length = 0;
    let end = path.lastIndexOf('/');
    while (end > 0) {
      const dir = path.slice(0, end);
      if (dirs.has(dir)) break;
      ancestors.push(dir);
      end = dir.lastIndexOf('/');
    }
    // Added root first, so the insertion order stays the tree order.
    for (let index = ancestors.length - 1; index >= 0; index -= 1) {
      const dir = ancestors[index];
      if (dir) dirs.add(dir);
    }
  }

  return { files: badges, dirs };
}

/** The shared read: a JSON array of paths, or an empty set on any trouble. */
function readDirectoryPaths(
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

/** Directories the user collapsed in a tree that is expanded by default. */
export function readCollapsedDirectories(
  key: string | undefined,
  getStorage: () => Pick<Storage, 'getItem'> = () => window.localStorage,
): ReadonlySet<string> {
  return readDirectoryPaths(key, getStorage);
}

/** Directories the user expanded in a tree that is collapsed by default. */
export function readExpandedDirectories(
  key: string | undefined,
  getStorage: () => Pick<Storage, 'getItem'> = () => window.localStorage,
): ReadonlySet<string> {
  return readDirectoryPaths(key, getStorage);
}

/**
 * Height of the box that holds a virtualized list's absolutely placed rows.
 *
 * `@tanstack/react-virtual` starts its items at `scrollMargin` (the list's
 * offset inside the scroll box) and `getTotalSize()` already leaves that margin
 * out, so the box is exactly the total. Subtracting the margin here would make
 * a list that sits far down a long scroll box shorter than the rows it holds,
 * and the last rows would be clipped.
 */
export function virtualListHeight(totalSize: number): number {
  return totalSize;
}

/** Where one virtual row sits inside that box: its start minus the margin. */
export function virtualRowTop(start: number, scrollMargin: number): number {
  return start - scrollMargin;
}

/**
 * `Collapse all` on a huge tree would serialize every directory on every
 * toggle. Above this many paths the preference is kept in memory only: the
 * panel still collapses, and a reload starts from the expanded default.
 */
const MAX_PERSISTED_DIRECTORIES = 500;

/** The shared write: only an affordable set is stored, and never a stale one. */
function writeDirectoryPaths(
  key: string | undefined,
  paths: ReadonlySet<string>,
  getStorage: () => Pick<Storage, 'setItem' | 'removeItem'> = () => window.localStorage,
): void {
  if (!key) return;
  try {
    const storage = getStorage();
    // Too large to be worth writing, and an older, smaller set left behind
    // would restore a toggle the tree no longer has: drop the stale entry
    // and let the next affordable write store the real preference.
    if (paths.size > MAX_PERSISTED_DIRECTORIES) storage.removeItem(key);
    else if (paths.size) storage.setItem(key, JSON.stringify([...paths]));
    else storage.removeItem(key);
  } catch {
    // The current tree still works without persistence.
  }
}

export function writeCollapsedDirectories(
  key: string | undefined,
  paths: ReadonlySet<string>,
  getStorage: () => Pick<Storage, 'setItem' | 'removeItem'> = () => window.localStorage,
): void {
  writeDirectoryPaths(key, paths, getStorage);
}

export function writeExpandedDirectories(
  key: string | undefined,
  paths: ReadonlySet<string>,
  getStorage: () => Pick<Storage, 'setItem' | 'removeItem'> = () => window.localStorage,
): void {
  writeDirectoryPaths(key, paths, getStorage);
}
