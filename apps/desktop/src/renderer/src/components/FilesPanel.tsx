import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type {
  GitBranch,
  GitBranches,
  NestClient,
  Task,
  WorkspaceFile,
  WorkspaceFiles,
} from '@nest/shared';
import { EmptyState, ErrorState } from '@nest/ui';
import { FileTree } from './FileTree';
import { FilesPanelSkeleton } from './PanelSkeletons';
import {
  BranchIcon,
  ChevronIcon,
  CollapseAllIcon,
  FolderOpenIcon,
  RefreshIcon,
  SearchIcon,
  TreeFileIcon,
} from './Icons';
import { ContextMenu, type ContextMenuAction, type ContextMenuItem } from './sidebar/ContextMenu';
import type { Notify } from '../hooks/useAppBootstrap';
import {
  buildFileGitDecorations,
  filterFileEntries,
  type FileGitBadge,
  type FileGitDecorations,
} from '../fileTree';
import { createLoadCoalescer } from '../loadCoalescer';
import { panelPhase } from '../panelState';
import type { FilePreviewTarget } from '../state/centerTabs';
import {
  filesViewActions,
  filesViewStore,
  useInspectedRef,
  useRevealRequest,
  type FileRevealRequest,
} from '../state/filesView';
import { useGitSnapshot, useGitSnapshotStore } from '../state/GitSnapshotProvider';
import { basename, errorMessage } from '../utils';

interface FilesPanelProps {
  client: NestClient;
  task: Task | null;
  refreshKey: number;
  onOpenFile: (target: FilePreviewTarget) => void;
  /** The file open in the center workbench, highlighted in the tree. */
  activeFile?: FilePreviewTarget | null;
  onNotify: Notify;
}

/** The tint class of a badge: one colour family per kind of change. */
export type FilesBadgeTone = 'mod' | 'add' | 'del' | 'conflict';

export function filesBadgeTone(badge: FileGitBadge): FilesBadgeTone {
  switch (badge) {
    case 'C':
      return 'conflict';
    case 'U':
    case 'A':
      return 'add';
    case 'D':
      return 'del';
    case 'R':
    case 'M':
      return 'mod';
  }
}

/** The badge letter spelled out for assistive technology. */
export function filesBadgeLabel(badge: FileGitBadge): string {
  switch (badge) {
    case 'C':
      return 'Conflicted';
    case 'U':
      return 'Untracked';
    case 'A':
      return 'Added';
    case 'D':
      return 'Deleted';
    case 'R':
      return 'Renamed';
    case 'M':
      return 'Modified';
  }
}

/**
 * The quiet count under the filter: the plain total, or `12 / 174` while the
 * filter hides most rows, so a narrow result is never mistaken for an empty
 * workspace.
 */
export function filesCountLabel(count: number, visible: number, filtered: boolean): string {
  if (filtered) return `${visible} / ${count}`;
  return `${count} ${count === 1 ? 'file' : 'files'}`;
}

/**
 * The `localStorage` key of the folders expanded in one task at one revision.
 * The `Files` tree starts collapsed, so it stores the expanded set; the prefix
 * is distinct from the `nest.files.collapsed:*` entries of the older tree, which
 * would otherwise be read as a list of expanded folders.
 */
export function filesExpandedStorageKey(taskId: string, ref: string | null): string {
  return `nest.files.expanded:${JSON.stringify([taskId, ref])}`;
}

/** The row menu of the file tree: reveal the file on disk, or why not. */
export function filesRowMenuItems(options: {
  readOnly: boolean;
  onReveal: () => void;
}): ContextMenuItem[] {
  const item: ContextMenuAction = {
    label: 'Reveal in Explorer',
    icon: <FolderOpenIcon size={12} />,
    disabled: options.readOnly,
  };
  if (options.readOnly) {
    item.detail = 'This revision is read-only; switch to the working tree to reveal files on disk';
  } else {
    item.onSelect = options.onReveal;
  }
  return [item];
}

/** One loaded listing, tagged with the task and revision it belongs to. */
interface CachedListing {
  taskId: string;
  ref: string | null;
  data: WorkspaceFiles;
}

export interface FilesPanelViewProps {
  files: readonly WorkspaceFile[];
  /** Total files of the listing, or `null` while it is unknown. */
  count: number | null;
  loading: boolean;
  error?: string | null;
  filter: string;
  onFilterChange: (value: string) => void;
  onRefresh: () => void;
  onCollapseAll: () => void;
  inspectedRef: string | null;
  branches: GitBranches | null;
  branchesLoading: boolean;
  onPickRef: (ref: string | null) => void;
  /** Git status of the working tree; `null` for a read-only revision. */
  decorations: FileGitDecorations | null;
  activeFile?: FilePreviewTarget | null;
  storageKey: string;
  collapseAllNonce?: number;
  revealTarget?: { nonce: number; path: string } | null;
  onRevealHandled?: (nonce: number) => void;
  onOpenFile: (target: FilePreviewTarget) => void;
  onFileContextMenu?: (file: WorkspaceFile, anchor: { x: number; y: number }) => void;
  /**
   * The scrolling element of the tree, owned by the wrapper. A large listing
   * is virtualized inside it; the pure view never creates it itself, so it
   * stays callable without a DOM.
   */
  scrollRef?: RefObject<HTMLDivElement | null>;
}

/**
 * The workspace file tree, optionally at another revision. The revision is a
 * branch read from git objects, so browsing another task's branch never checks
 * it out and never touches the working tree the session writes to. The
 * inspected revision lives in `filesView`, which the center `Browse files`
 * action writes to, so a handoff between the two panels needs no prop.
 */
export function FilesPanel({
  client,
  task,
  refreshKey,
  onOpenFile,
  activeFile = null,
  onNotify,
}: FilesPanelProps) {
  const taskId = task?.id ?? null;
  const store = useGitSnapshotStore();
  const snapshot = useGitSnapshot(taskId);
  const branches = snapshot?.branches.data ?? null;
  const branchesLoading = snapshot?.branches.loading ?? false;
  const branchesError = snapshot?.branches.error ?? null;
  const inspectedRef = useInspectedRef(taskId);
  const revealRequest = useRevealRequest(taskId);

  // The branch list comes from the snapshot the whole right panel reads; the
  // picker never starts a second `git.branches` call of its own.
  useEffect(() => {
    if (!taskId || branches || branchesLoading || branchesError) return;
    void store.requestBranches(taskId);
  }, [branches, branchesError, branchesLoading, store, taskId]);

  const [listing, setListing] = useState<CachedListing | null>(null);
  // A task or revision switch is a different listing. Reading the store's cache
  // during render is pure (the store hands back the very same `WorkspaceFiles`
  // object it was given) and lets a recently loaded tree paint at once, with no
  // skeleton flash; `load()` below then refreshes it quietly.
  const listingMatches =
    listing !== null && listing.taskId === taskId && listing.ref === inspectedRef;
  const cachedList =
    taskId && !listingMatches ? filesViewStore.getCachedListing(taskId, inspectedRef) : null;
  const list = listingMatches ? listing.data : cachedList;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One `files.list` at a time: a git change storm asks for a refresh on every
  // event, and each of those would otherwise start its own listing call.
  const coalescer = useMemo(() => createLoadCoalescer({ onBusyChange: setLoading }), []);
  const [filter, setFilter] = useState('');
  const [collapseAllNonce, setCollapseAllNonce] = useState(0);
  const [menu, setMenu] = useState<{ path: string; x: number; y: number } | null>(null);
  // Owned here because `FilesPanelView` is also called as a plain function.
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    if (!taskId) {
      setListing(null);
      setError(null);
      return;
    }
    setError(null);
    try {
      const next = await client.invoke('files.list', {
        taskId,
        ...(inspectedRef ? { ref: inspectedRef } : {}),
      });
      // Steps run one after another, so the newest result is always the last
      // one to land; the previous listing stays on screen until then.
      setListing({ taskId, ref: inspectedRef, data: next });
      filesViewStore.setCachedListing(taskId, inspectedRef, next);
    } catch (loadError) {
      setError(errorMessage(loadError));
    }
  }, [client, inspectedRef, taskId]);

  useEffect(() => {
    coalescer.request(load);
  }, [coalescer, load, refreshKey]);

  // A panel that goes away takes its queue with it: the in-flight listing may
  // still land in the cache, but no further call starts for it.
  useEffect(() => () => coalescer.cancel(), [coalescer]);

  const phase = panelPhase({ loading, error, hasData: list !== null });

  const pickRef = useCallback(
    (next: string | null) => {
      if (!taskId) return;
      filesViewActions.setInspectedRef(taskId, next);
    },
    [taskId],
  );

  // A revision is read-only, so its tree carries no status of the working tree.
  const statusFiles = snapshot?.status.data?.files;
  const decorations = useMemo(
    () => (inspectedRef === null ? buildFileGitDecorations(statusFiles ?? []) : null),
    [inspectedRef, statusFiles],
  );

  const filteredFiles = useMemo(
    () => (list ? filterFileEntries(list.files, filter) : []),
    [filter, list],
  );

  // The open row menu lives in the wrapper: the pure view renders no menu of
  // its own, so it stays callable without a DOM.
  const openMenu = useCallback((file: WorkspaceFile, anchor: { x: number; y: number }) => {
    setMenu({ path: file.path, x: anchor.x, y: anchor.y });
  }, []);

  const reveal = useCallback(
    (filePath: string) => {
      if (!taskId) return;
      void client
        .invoke('files.reveal', { taskId, path: filePath })
        .catch((error) => onNotify('error', errorMessage(error)));
    },
    [client, onNotify, taskId],
  );

  // A manual refresh reloads at once when idle, and queues one behind a load
  // that is already running instead of starting a second one.
  const onRefresh = useCallback(() => coalescer.request(load), [coalescer, load]);
  const onCollapseAll = useCallback(() => setCollapseAllNonce((nonce) => nonce + 1), []);

  // A reveal request targets a specific file: clear any active filter that
  // would hide it so the tree can expand and scroll right to that row.
  useEffect(() => {
    if (!revealRequest) return;
    if (revealRequest.ref !== inspectedRef) return;
    if (filter.trim().length > 0) setFilter('');
  }, [filter, inspectedRef, revealRequest]);

  const activeReveal: FileRevealRequest | null =
    revealRequest &&
    revealRequest.ref === inspectedRef &&
    list !== null &&
    filter.trim().length === 0
      ? revealRequest
      : null;

  const onRevealHandled = useCallback(
    (nonce: number) => {
      if (!taskId) return;
      filesViewActions.consumeReveal(taskId, nonce);
    },
    [taskId],
  );

  if (!task) {
    return (
      <EmptyState title="No workspace selected">Select a task to browse its files.</EmptyState>
    );
  }

  const storageKey = filesExpandedStorageKey(task.id, inspectedRef);
  const shared: Omit<FilesPanelViewProps, 'files' | 'count'> = {
    loading,
    filter,
    onFilterChange: setFilter,
    onRefresh,
    onCollapseAll,
    inspectedRef,
    branches,
    branchesLoading,
    onPickRef: pickRef,
    decorations,
    activeFile,
    storageKey,
    collapseAllNonce,
    revealTarget: activeReveal ? { nonce: activeReveal.nonce, path: activeReveal.path } : null,
    onRevealHandled,
    onOpenFile,
    onFileContextMenu: openMenu,
    scrollRef,
  };

  const rowMenu = menu ? (
    <ContextMenu
      anchor={{ x: menu.x, y: menu.y }}
      label={`Actions for ${menu.path}`}
      items={filesRowMenuItems({
        readOnly: inspectedRef !== null,
        onReveal: () => reveal(menu.path),
      })}
      onClose={() => setMenu(null)}
    />
  ) : null;

  if (phase === 'error') {
    return (
      <>
        <FilesPanelView {...shared} files={[]} count={null} error={error} />
        {rowMenu}
      </>
    );
  }

  if (phase !== 'ready' || !list) {
    return <FilesPanelSkeleton />;
  }

  return (
    <>
      <FilesPanelView {...shared} files={filteredFiles} count={list.files.length} />
      {rowMenu}
    </>
  );
}

/**
 * The panel as markup: the two-row head over the scrolling tree. It holds no
 * state, so every row of it can be checked without a DOM; `files` is already
 * filtered by the wrapper.
 */
export function FilesPanelView({
  files,
  count,
  loading,
  error = null,
  filter,
  onFilterChange,
  onRefresh,
  onCollapseAll,
  inspectedRef,
  branches,
  branchesLoading,
  onPickRef,
  decorations,
  activeFile = null,
  storageKey,
  collapseAllNonce = 0,
  revealTarget = null,
  onRevealHandled,
  onOpenFile,
  onFileContextMenu,
  scrollRef,
}: FilesPanelViewProps) {
  const filtered = filter.trim().length > 0;
  const canCollapse = files.some((file) => file.path.replace(/\\/g, '/').includes('/'));
  const countLabel = count === null ? null : filesCountLabel(count, files.length, filtered);
  // A revision is read-only, so its tree never carries working-tree status.
  const decorationsShown = inspectedRef === null ? decorations : null;

  const readonlyBanner =
    inspectedRef !== null ? (
      <div className="files-readonly" data-testid="files-readonly" role="status">
        <span className="files-readonly-label">
          Viewing <code>{inspectedRef}</code> (read-only)
        </span>
        <button
          type="button"
          className="mini-btn"
          title="Show the working tree again"
          onClick={() => onPickRef(null)}
        >
          × Working tree
        </button>
      </div>
    ) : null;

  const emptyState =
    files.length === 0 && filtered ? (
      <div className="panel-empty-state">
        <strong>No files match “{filter.trim()}”</strong>
        <span className="panel-empty-hint">
          Try a shorter fragment of the path, or clear the filter.
        </span>
      </div>
    ) : files.length === 0 ? (
      <div className="panel-empty">No files</div>
    ) : null;

  return (
    <div className="files-panel">
      <div className="files-head">
        <div className="files-head-search">
          <div className="panel-search">
            <SearchIcon size={12} />
            <input
              className="panel-search-input"
              type="search"
              value={filter}
              placeholder={count !== null ? `Filter files… (${count})` : 'Filter files…'}
              aria-label="Filter files"
              onChange={(event) => onFilterChange(event.target.value)}
            />
          </div>
          <button
            type="button"
            className="icon-btn"
            title="Collapse all folders"
            aria-label="Collapse all folders"
            disabled={!canCollapse}
            onClick={onCollapseAll}
          >
            <CollapseAllIcon size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="Refresh files"
            aria-label="Refresh files"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshIcon size={13} />
          </button>
        </div>
        <div className="files-head-meta">
          <RevisionPicker
            value={inspectedRef}
            branches={branches}
            loading={branchesLoading}
            onSelect={onPickRef}
          />
          {countLabel !== null ? (
            <span className="files-count" data-testid="files-count">
              {countLabel}
            </span>
          ) : null}
        </div>
      </div>
      {readonlyBanner}

      {error !== null ? (
        <ErrorState title="Files unavailable" onRetry={onRefresh}>
          {error}
        </ErrorState>
      ) : (
        <>
          <div className="files-scroll" ref={scrollRef}>
            {emptyState ?? (
              <FileTree
                key={storageKey}
                storageKey={storageKey}
                entries={files}
                emptyLabel="No files"
                forceExpand={filtered}
                defaultCollapsed
                collapseAllNonce={collapseAllNonce}
                revealTarget={revealTarget}
                onRevealHandled={onRevealHandled}
                {...(scrollRef ? { scrollRef } : {})}
                {...(decorationsShown ? { dirtyDirs: decorationsShown.dirs } : {})}
                renderFile={(file, depth) => {
                  const path = file.path.replace(/\\/g, '/');
                  const badge: FileGitBadge | undefined = decorationsShown?.files.get(path);
                  const tone = badge ? filesBadgeTone(badge) : null;
                  const isActive =
                    activeFile !== null &&
                    activeFile !== undefined &&
                    activeFile.path === file.path &&
                    (activeFile.ref ?? null) === (inspectedRef ?? null);
                  return (
                    <button
                      type="button"
                      className={`files-row${isActive ? ' active' : ''}${
                        tone ? ` git-${tone}` : ''
                      }`}
                      style={{ paddingLeft: 8 + depth * 14 }}
                      title={file.path}
                      aria-current={isActive ? 'true' : undefined}
                      onClick={() => onOpenFile({ path: file.path, ref: inspectedRef })}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        if (!onFileContextMenu) return;
                        // The keyboard menu key reports no pointer position; anchor at the row.
                        const keyboard = event.clientX === 0 && event.clientY === 0;
                        const rect = event.currentTarget.getBoundingClientRect();
                        onFileContextMenu(
                          file,
                          keyboard
                            ? { x: rect.left + 24, y: rect.bottom }
                            : { x: event.clientX, y: event.clientY },
                        );
                      }}
                    >
                      <TreeFileIcon path={file.path} />
                      <span className="files-name">{basename(file.path)}</span>
                      {badge && tone ? (
                        <span
                          className={`files-git-badge git-${tone}`}
                          aria-label={filesBadgeLabel(badge)}
                        >
                          {badge}
                        </span>
                      ) : null}
                    </button>
                  );
                }}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * `Working tree` plus every local and remote branch, with a filter. Choosing a
 * branch does not check it out: the tree below is read from git objects.
 */
function RevisionPicker({
  value,
  branches,
  loading,
  onSelect,
}: {
  value: string | null;
  branches: GitBranches | null;
  loading: boolean;
  onSelect: (ref: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const needle = filter.trim().toLowerCase();
  const matches = (branch: GitBranch): boolean =>
    !needle || branch.name.toLowerCase().includes(needle);
  const local = (branches?.local ?? []).filter(matches);
  const remote = (branches?.remote ?? []).filter(matches);

  function choose(next: string | null): void {
    setOpen(false);
    setFilter('');
    onSelect(next);
  }

  return (
    <div className="revision-picker" ref={rootRef}>
      <button
        type="button"
        className="revision-button"
        title="Revision shown in the Files panel"
        aria-expanded={open}
        onClick={() => {
          setFilter('');
          setOpen((previous) => !previous);
        }}
      >
        <BranchIcon size={11} />
        <span className="revision-label">{value ?? 'Working tree'}</span>
        <ChevronIcon size={10} />
      </button>

      {open ? (
        <div className="revision-menu">
          <div className="branch-menu-search">
            <input
              className="branch-input"
              type="search"
              value={filter}
              placeholder="Filter branches"
              aria-label="Filter revisions"
              autoFocus
              onChange={(event) => setFilter(event.target.value)}
            />
          </div>
          <div className="branch-menu-list">
            <button
              type="button"
              className={`branch-item ${value === null ? 'current' : ''}`}
              onClick={() => choose(null)}
            >
              <span className="branch-item-name">Working tree</span>
              {value === null ? <span className="branch-item-badge">current</span> : null}
            </button>
          </div>

          <div className="branch-menu-head">Local</div>
          <div className="branch-menu-list">
            {loading || branches === null ? (
              <div className="branch-menu-empty">Loading branches…</div>
            ) : local.length === 0 ? (
              <div className="branch-menu-empty">
                {needle ? 'No local branch matches the filter' : 'No local branches'}
              </div>
            ) : (
              local.map((branch) => (
                <RevisionRow
                  key={`local:${branch.name}`}
                  branch={branch}
                  selected={value === branch.name}
                  onSelect={() => choose(branch.name)}
                />
              ))
            )}
          </div>

          {remote.length > 0 ? (
            <>
              <div className="branch-menu-head">Remote</div>
              <div className="branch-menu-list">
                {remote.map((branch) => (
                  <RevisionRow
                    key={`remote:${branch.name}`}
                    branch={branch}
                    selected={value === branch.name}
                    onSelect={() => choose(branch.name)}
                  />
                ))}
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RevisionRow({
  branch,
  selected,
  onSelect,
}: {
  branch: GitBranch;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      className={`branch-item ${selected ? 'current' : ''}`}
      onClick={onSelect}
      title={branch.subject}
    >
      <span className="branch-item-name">{branch.name}</span>
      {selected ? <span className="branch-item-badge">viewing</span> : null}
      {branch.worktreePath ? (
        <span className="branch-item-badge worktree" title={branch.worktreePath}>
          worktree
        </span>
      ) : null}
    </button>
  );
}
