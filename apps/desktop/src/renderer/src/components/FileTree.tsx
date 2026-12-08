import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  buildFileTree,
  collectDirectoryPaths,
  findFileAncestorPaths,
  findFlatFileIndex,
  flattenFileTree,
  readCollapsedDirectories,
  readExpandedDirectories,
  virtualListHeight,
  virtualRowTop,
  writeCollapsedDirectories,
  writeExpandedDirectories,
  type FlatTreeRow,
  type TreeDir,
  type TreeNode,
} from '../fileTree';
import { ChevronIcon, FolderIcon, FolderOpenIcon } from './Icons';

/**
 * Above this many visible rows the tree draws only the rows on screen. A small
 * tree keeps the plain nested DOM: it is cheap, it keeps the indent guides and
 * it is the structure every server-rendered test already pins.
 */
const VIRTUALIZE_AT = 100;
/** Estimated height of one virtualized row; the rows measure themselves. */
const ROW_HEIGHT = 26;
/** Rows drawn outside the viewport, so a fast scroll does not show a gap. */
const OVERSCAN = 8;
/** Shared empty list, so a small tree never allocates flat rows it cannot use. */
const NO_FLAT_ROWS: readonly FlatTreeRow<never>[] = [];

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
  /**
   * One-shot request to expand ancestors of `path` and scroll it into view.
   * `nonce` distinguishes repeated reveals of the same path.
   */
  revealTarget?: { nonce: number; path: string } | null;
  /** Called once `revealTarget` has been positioned (or found absent). */
  onRevealHandled?: (nonce: number) => void;
  /** Directories holding a changed file, dotted in the tree's rollup. */
  dirtyDirs?: ReadonlySet<string>;
  /**
   * The scrolling element the tree lives in. Without it the tree cannot know
   * which rows are on screen, so it stays a plain tree.
   */
  scrollRef?: RefObject<HTMLElement | null>;
  /** Entries above which the tree is virtualized. */
  virtualizeAt?: number;
  /** Estimated height of one virtualized row, in pixels. */
  rowHeight?: number;
  /**
   * Whether a directory starts closed. The change trees keep every directory
   * open; the workspace `Files` panel starts collapsed, because a repository
   * root is a long list of folders and the user opens only what they want.
   */
  defaultCollapsed?: boolean;
}

/**
 * Flat git paths rendered as a collapsible tree. Directories start expanded by
 * default: the common case is a handful of changed files, and collapsing by
 * default would hide them behind clicks. `defaultCollapsed` flips that for the
 * workspace `Files` panel, and the tree then stores the expanded directories
 * instead of the collapsed ones.
 */
export function FileTree<T extends { path: string }>({
  entries,
  renderFile,
  emptyLabel,
  storageKey,
  forceExpand = false,
  collapseAllNonce = 0,
  revealTarget = null,
  onRevealHandled,
  dirtyDirs,
  scrollRef,
  virtualizeAt = VIRTUALIZE_AT,
  rowHeight = ROW_HEIGHT,
  defaultCollapsed = false,
}: FileTreeProps<T>) {
  const [dirSet, setDirSet] = useState(() =>
    defaultCollapsed ? readExpandedDirectories(storageKey) : readCollapsedDirectories(storageKey),
  );
  const tree = useMemo(() => buildFileTree(entries), [entries]);
  // Seeded with the nonce the tree mounted with, so a remount (a task or ref
  // switch) never collapses by itself; only a later bump does.
  const seenNonce = useRef(collapseAllNonce);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const handledRevealNonce = useRef<number | null>(null);
  const [pendingScroll, setPendingScroll] = useState<{ nonce: number; path: string } | null>(null);

  // Persisting goes through the helper that matches the tree's default, so a
  // collapsed tree stores collapsed directories and never the other set.
  const persistDirs = useCallback(
    (paths: ReadonlySet<string>) => {
      if (defaultCollapsed) writeExpandedDirectories(storageKey, paths);
      else writeCollapsedDirectories(storageKey, paths);
    },
    [defaultCollapsed, storageKey],
  );

  // A tree can only add rows, so the entry count decides on its own whether the
  // flattening (and the virtualizer) is worth it at all.
  const virtualized = scrollRef !== undefined && entries.length > virtualizeAt;
  const flatRows = useMemo<readonly FlatTreeRow<T>[]>(
    () =>
      virtualized ? flattenFileTree(tree, dirSet, forceExpand, defaultCollapsed) : NO_FLAT_ROWS,
    [defaultCollapsed, dirSet, forceExpand, tree, virtualized],
  );

  const isDirOpen = (path: string): boolean =>
    forceExpand || (defaultCollapsed ? dirSet.has(path) : !dirSet.has(path));

  useEffect(() => {
    if (collapseAllNonce === seenNonce.current) return;
    seenNonce.current = collapseAllNonce;
    // Collapsing an expanded-by-default tree means closing every directory;
    // collapsing a collapsed-by-default tree means clearing the expanded set,
    // which is instant and always fits the persistence budget.
    const next = defaultCollapsed ? new Set<string>() : new Set(collectDirectoryPaths(tree));
    setDirSet(next);
    persistDirs(next);
  }, [collapseAllNonce, defaultCollapsed, persistDirs, tree]);

  // Expanding ancestors for a reveal request runs once per nonce; once the
  // target's directory chain is open, `pendingScroll` scrolls the row into view.
  useEffect(() => {
    if (!revealTarget || handledRevealNonce.current === revealTarget.nonce) return;
    if (entries.length === 0) return;
    const ancestors = findFileAncestorPaths(tree, revealTarget.path);
    handledRevealNonce.current = revealTarget.nonce;
    if (ancestors === null) {
      onRevealHandled?.(revealTarget.nonce);
      return;
    }
    if (ancestors.length > 0) {
      setDirSet((current) => {
        let changed = false;
        for (const dir of ancestors) {
          if (current.has(dir) !== defaultCollapsed) {
            changed = true;
            break;
          }
        }
        if (!changed) return current;
        const next = new Set(current);
        for (const dir of ancestors) {
          if (defaultCollapsed) next.add(dir);
          else next.delete(dir);
        }
        persistDirs(next);
        return next;
      });
    }
    setPendingScroll(revealTarget);
  }, [defaultCollapsed, entries.length, onRevealHandled, persistDirs, revealTarget, tree]);

  // Non-virtualized tree: scroll the rendered file wrapper into view after the
  // ancestors have expanded.
  useEffect(() => {
    if (virtualized || !pendingScroll) return;
    const root = treeRef.current;
    if (!root) return;
    const normalized = pendingScroll.path.replace(/\\/g, '/');
    const nodes = root.querySelectorAll<HTMLElement>('.tree-file[data-file-path]');
    for (const node of nodes) {
      if (node.dataset.filePath === normalized) {
        node.scrollIntoView({ block: 'center' });
        break;
      }
    }
    const nonce = pendingScroll.nonce;
    setPendingScroll(null);
    onRevealHandled?.(nonce);
  }, [onRevealHandled, pendingScroll, virtualized]);

  if (entries.length === 0) {
    return <div className="panel-empty">{emptyLabel}</div>;
  }

  const toggle = (path: string): void => {
    // A filtered tree is expanded on purpose; clicking changes nothing and must
    // not write a preference the filter is supposed to leave alone.
    if (forceExpand) return;
    const next = new Set(dirSet);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setDirSet(next);
    persistDirs(next);
  };

  const renderNodes = (nodes: TreeNode<T>[], depth: number): ReactNode[] =>
    nodes.map((node) => {
      if (node.kind === 'file') {
        return (
          <div
            key={`file:${node.path}`}
            className="tree-file"
            data-file-path={node.path.replace(/\\/g, '/')}
          >
            {renderFile(node.entry, depth)}
          </div>
        );
      }

      const open = isDirOpen(node.path);
      return (
        <div key={`dir:${node.path}`} className="tree-group">
          <TreeDirRow
            node={node}
            depth={depth}
            open={open}
            dirty={dirtyDirs?.has(node.path) ?? false}
            onToggle={() => toggle(node.path)}
          />
          {open ? (
            <div className="tree-children" style={{ '--tree-depth': depth } as CSSProperties}>
              {renderNodes(node.children, depth + 1)}
            </div>
          ) : null}
        </div>
      );
    });

  if (virtualized && scrollRef) {
    return (
      <div className="file-tree" ref={treeRef}>
        <VirtualTreeRows
          rows={flatRows}
          scrollRef={scrollRef}
          rowHeight={rowHeight}
          dirtyDirs={dirtyDirs}
          renderFile={renderFile}
          onToggle={toggle}
          pendingScroll={pendingScroll}
          onScrollDone={(nonce) => {
            setPendingScroll((current) => (current?.nonce === nonce ? null : current));
            onRevealHandled?.(nonce);
          }}
        />
      </div>
    );
  }

  return (
    <div className="file-tree" ref={treeRef}>
      {renderNodes(tree, 0)}
    </div>
  );
}

/** One directory row; the nested and the virtualized tree draw the same markup. */
function TreeDirRow<T>({
  node,
  depth,
  open,
  dirty,
  onToggle,
}: {
  node: TreeDir<T>;
  depth: number;
  open: boolean;
  dirty: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="tree-dir"
      style={{ paddingLeft: 4 + depth * 14 }}
      onClick={onToggle}
      title={node.path}
      aria-expanded={open}
    >
      <span className={`tree-caret ${open ? 'open' : ''}`}>
        <ChevronIcon size={9} />
      </span>
      {open ? <FolderOpenIcon size={13} /> : <FolderIcon size={13} />}
      <span className="tree-name">{node.name}</span>
      {dirty ? (
        <span className="tree-git-dot" aria-hidden="true" title="Contains uncommitted changes" />
      ) : null}
      <span className="tree-count">{node.fileCount}</span>
    </button>
  );
}

/**
 * The distance from the top of the scroll box to the top of a virtualized
 * list, re-measured whenever anything above the list changes height.
 *
 * `@tanstack/react-virtual` needs it because its item starts are offsets in the
 * scroll box, while the rows are positioned inside a box that starts at the
 * list. Observing the scroll box alone is not enough: a section above the list
 * can grow or shrink (a collapse, a stage, a filter) without the box changing
 * size, and the list would then keep a stale offset and paint its rows in the
 * wrong place. The content root covers that case, because its height is the
 * height of everything above the list plus the list itself. `revision` is any
 * value that changes when the list's own content does.
 */
export function useVirtualScrollMargin(
  scrollRef: RefObject<HTMLElement | null>,
  listRef: RefObject<HTMLElement | null>,
  revision: number,
  scrollElement?: HTMLElement | null,
): number {
  const [scrollMargin, setScrollMargin] = useState(0);

  useLayoutEffect(() => {
    const scroll = scrollElement ?? scrollRef.current;
    const list = listRef.current;
    if (!scroll || !list) return;
    const measure = () =>
      setScrollMargin(
        list.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop,
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    if (list.parentElement) observer.observe(list.parentElement);
    // The content root: every section above this list lives inside it, so its
    // height changes whenever they do.
    const content = scroll.firstElementChild;
    if (content && content !== list) observer.observe(content);
    return () => observer.disconnect();
  }, [listRef, revision, scrollElement, scrollRef]);

  return scrollMargin;
}

/**
 * Resolves `scrollRef.current` into state after commit. When a parent switches
 * from a loading skeleton straight into the scroll box + virtualized child in
 * the same commit, `scrollRef.current` is still null during render and even
 * inside the child's own `useLayoutEffect` (children's layout effects run
 * before React populates the parent's ref in some cases — or `useVirtualizer`'s
 * internal `useLayoutEffect` runs before the parent ref is attached). Holding
 * the element in state triggers one re-render once the ref is mounted so
 * `useVirtualizer` attaches its scroll/resize observers reliably.
 */
export function useScrollElement(scrollRef: RefObject<HTMLElement | null>): HTMLElement | null {
  const [element, setElement] = useState<HTMLElement | null>(() => scrollRef.current);

  useEffect(() => {
    const current = scrollRef.current;
    if (current !== element) setElement(current);
  });

  useLayoutEffect(() => {
    const current = scrollRef.current;
    if (current !== element) setElement(current);
  });

  return element;
}

/**
 * The tree as a flat list of absolutely placed rows, so a repository with
 * thousands of files keeps a DOM of a few dozen nodes.
 */
function VirtualTreeRows<T extends { path: string }>({
  rows,
  scrollRef,
  rowHeight,
  dirtyDirs,
  renderFile,
  onToggle,
  pendingScroll,
  onScrollDone,
}: {
  rows: readonly FlatTreeRow<T>[];
  scrollRef: RefObject<HTMLElement | null>;
  rowHeight: number;
  dirtyDirs: ReadonlySet<string> | undefined;
  renderFile: (entry: T, depth: number) => ReactNode;
  onToggle: (path: string) => void;
  pendingScroll: { nonce: number; path: string } | null;
  onScrollDone: (nonce: number) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const scrollElement = useScrollElement(scrollRef);
  const scrollMargin = useVirtualScrollMargin(scrollRef, listRef, rows.length, scrollElement);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollElement,
    getItemKey: (index) => rows[index]?.key ?? index,
    estimateSize: () => rowHeight,
    scrollMargin,
    overscan: OVERSCAN,
  });

  useEffect(() => {
    if (!pendingScroll || !scrollElement) return;
    const index = findFlatFileIndex(rows, pendingScroll.path);
    if (index < 0) return;
    virtualizer.scrollToIndex(index, { align: 'center' });
    onScrollDone(pendingScroll.nonce);
  }, [onScrollDone, pendingScroll, rows, scrollElement, virtualizer]);

  return (
    <div
      ref={listRef}
      // The box is exactly the total: the virtualizer already leaves the
      // scroll margin out of it, and every row is placed relative to the box.
      style={{ position: 'relative', height: virtualListHeight(virtualizer.getTotalSize()) }}
    >
      {virtualizer.getVirtualItems().map((item) => {
        const row = rows[item.index];
        if (!row) return null;
        return (
          <div
            key={item.key}
            // The row measures itself: the UI density setting scales the real
            // height, so the estimate only has to be close enough for the first
            // frame.
            data-index={item.index}
            ref={virtualizer.measureElement}
            style={{
              position: 'absolute',
              insetInline: 0,
              top: virtualRowTop(item.start, scrollMargin),
            }}
          >
            {row.kind === 'dir' ? (
              <TreeDirRow
                node={row.node}
                depth={row.depth}
                open={row.open}
                dirty={dirtyDirs?.has(row.node.path) ?? false}
                onToggle={() => onToggle(row.node.path)}
              />
            ) : (
              <div className="tree-file">{renderFile(row.node.entry, row.depth)}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}
