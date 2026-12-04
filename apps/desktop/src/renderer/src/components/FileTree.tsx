import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  buildFileTree,
  collectDirectoryPaths,
  readCollapsedDirectories,
  writeCollapsedDirectories,
  type TreeNode,
} from '../fileTree';
import { ChevronIcon, FolderIcon, FolderOpenIcon } from './Icons';

interface FileTreeProps<T extends { path: string }> {
  entries: readonly T[];
  /** Row for one file; `depth` is the nesting level, starting at 0. */
  renderFile: (entry: T, depth: number) => ReactNode;
  emptyLabel: string;
  storageKey?: string;
  /**
   * Renders every directory expanded without touching the saved preference,
   * e.g. while a search filter is active: a matching file must be visible at
   * once, and clearing the filter restores the user's own collapsed rows.
   */
  forceExpand?: boolean;
  /** Bumped by `Collapse all`; every time it grows the tree collapses fully. */
  collapseAllNonce?: number;
  /** Directories holding a changed file, dotted in the tree's rollup. */
  dirtyDirs?: ReadonlySet<string>;
}

/**
 * Flat git paths rendered as a collapsible tree. Directories start expanded:
 * the common case is a handful of changed files, and collapsing by default
 * would hide them behind clicks.
 */
export function FileTree<T extends { path: string }>({
  entries,
  renderFile,
  emptyLabel,
  storageKey,
  forceExpand = false,
  collapseAllNonce = 0,
  dirtyDirs,
}: FileTreeProps<T>) {
  const [collapsed, setCollapsed] = useState(() => readCollapsedDirectories(storageKey));
  const tree = useMemo(() => buildFileTree(entries), [entries]);
  // Seeded with the nonce the tree mounted with, so a remount (a task or ref
  // switch) never collapses by itself; only a later bump does.
  const seenNonce = useRef(collapseAllNonce);

  useEffect(() => {
    if (collapseAllNonce === seenNonce.current) return;
    seenNonce.current = collapseAllNonce;
    const next = new Set(collectDirectoryPaths(tree));
    setCollapsed(next);
    writeCollapsedDirectories(storageKey, next);
  }, [collapseAllNonce, storageKey, tree]);

  if (entries.length === 0) {
    return <div className="panel-empty">{emptyLabel}</div>;
  }

  const toggle = (path: string): void => {
    // A filtered tree is expanded on purpose; clicking changes nothing and must
    // not write a preference the filter is supposed to leave alone.
    if (forceExpand) return;
    const next = new Set(collapsed);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setCollapsed(next);
    writeCollapsedDirectories(storageKey, next);
  };

  const renderNodes = (nodes: TreeNode<T>[], depth: number): ReactNode[] =>
    nodes.map((node) => {
      if (node.kind === 'file') {
        return (
          <div key={`file:${node.path}`} className="tree-file">
            {renderFile(node.entry, depth)}
          </div>
        );
      }

      const open = forceExpand || !collapsed.has(node.path);
      return (
        <div key={`dir:${node.path}`} className="tree-group">
          <button
            type="button"
            className="tree-dir"
            style={{ paddingLeft: 4 + depth * 14 }}
            onClick={() => toggle(node.path)}
            title={node.path}
            aria-expanded={open}
          >
            <span className={`tree-caret ${open ? 'open' : ''}`}>
              <ChevronIcon size={9} />
            </span>
            {open ? <FolderOpenIcon size={13} /> : <FolderIcon size={13} />}
            <span className="tree-name">{node.name}</span>
            {dirtyDirs?.has(node.path) ? (
              <span
                className="tree-git-dot"
                aria-hidden="true"
                title="Contains uncommitted changes"
              />
            ) : null}
            <span className="tree-count">{node.fileCount}</span>
          </button>
          {open ? (
            <div className="tree-children" style={{ '--tree-depth': depth } as CSSProperties}>
              {renderNodes(node.children, depth + 1)}
            </div>
          ) : null}
        </div>
      );
    });

  return <div className="file-tree">{renderNodes(tree, 0)}</div>;
}
