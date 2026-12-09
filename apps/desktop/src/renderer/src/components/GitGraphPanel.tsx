import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type {
  GitBranch,
  GitBranches,
  GitCommit,
  GitDropPreview,
  GitLog,
  HarnessProfile,
  NestClient,
  Session,
  Task,
} from '@nest/shared';
import { EmptyState, ErrorState } from '@nest/ui';
import { AskAgentDialog } from './AskAgentDialog';
import { BranchIcon, CopyIcon, GlobeIcon, RefreshIcon, SearchIcon, TagIcon } from './Icons';
import { CommitDetailView } from './CommitDetail';
import { useCommitInspector } from './useCommitInspector';
import { ConfirmAction } from './ConfirmAction';
import { SequenceBanner, useSequenceOperation } from './SequenceBanner';
import { useAskAgent } from './useAskAgent';
import { buildGitGraph, type GraphEdge, type GraphNode } from '../gitGraph';
import {
  cherryPickOrder,
  commitCountLabel,
  graphActions,
  revertOrder,
  selectedCommits,
  type GraphActionDescriptor,
  type GraphActionId,
} from '../gitGraphActions';
import {
  clearSelection,
  clickSelection,
  contextMenuSelection,
  moveSelection,
  pruneSelection,
  selectedForNavigation,
  toggleAtSelection,
  type ClickModifiers,
  type GraphSelection,
} from '../gitGraphSelection';
import {
  captureGraphScroll,
  resolveGraphScroll,
  type GraphScrollAnchor,
  type ResolvedGraphScroll,
} from '../gitGraphScroll';
import {
  GRAPH_COLUMN_IDS,
  GRAPH_COLUMN_LABELS,
  GRAPH_COLUMN_MIN_WIDTHS,
  GRAPH_DETAIL_DEFAULT_WIDTH,
  GRAPH_DETAIL_MIN_WIDTH,
  clampGraphColumnWidth,
  clampGraphDetailWidth,
  effectiveGraphColumns,
  graphColumnDragStartWidth,
  graphColumnMaxWidth,
  graphColumnWidthForKey,
  graphDetailMaxWidth,
  graphDetailWidthForKey,
  graphDetailWidthFromPointer,
  graphGridTemplate,
  useGraphLayout,
  type GraphColumnId,
} from '../gitGraphLayout';
import { useGitSnapshot, useGitSnapshotStore } from '../state/GitSnapshotProvider';
import { graphMemory, graphMemoryKey } from '../state/graphMemory';
import {
  graphSelectionOf,
  type CenterSurface,
  type GraphScope,
  type TaskCenterState,
} from '../state/centerTabs';
import { askCommitContext, type AskCommitContext } from '../state/askAgent';
import type { ConfirmRequest } from '../confirm';
import type { Notify } from '../hooks/useAppBootstrap';
import { absoluteTime, errorMessage, formatCommitMessage, relativeTime, shortHash } from '../utils';

/** A page of commits; the graph pages through history with `skip`/`limit`. */
export interface GraphLogPage {
  commits: GitCommit[];
  hasMore: boolean;
}

/** The page size asked of `git.log`; the graph reads a wide window at once. */
export const GRAPH_PAGE_LIMIT = 300;

/** Where the next rendered page starts: an anchor or the top of the list. */
type ResolvedScroll = ResolvedGraphScroll | 'top';

/**
 * The entry point whose action menu is open. Each one keeps its own state, so
 * clicking `…` in the toolbar never draws the inspector's menu as well.
 */
export type ActionMenuSource = 'toolbar' | 'summary' | 'context';

/** Row height of the virtualized list; lanes are drawn for exactly this box. */
const ROW_HEIGHT = 26;
const HEADER_HEIGHT = 28;
const LANE_WIDTH = 12;
const LANE_PADDING = 12;
const LANE_COLORS = [
  '#449dff',
  '#e6af3c',
  '#e361a4',
  '#54bea6',
  '#b79bfa',
  '#e49376',
  '#8dbd64',
  '#6fbfd9',
];
const COMMIT_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const INLINE_ACTIONS = new Set<GraphActionId>([
  'checkout-commit',
  'create-branch',
  'cherry-pick',
  'revert',
]);

export const GRAPH_SCOPES: readonly { scope: GraphScope; label: string; hint: string }[] = [
  {
    scope: 'all',
    label: 'All branches',
    hint: 'Every local branch, tag and remote-tracking ref of this repository',
  },
  {
    scope: 'branches',
    label: 'Local branches',
    hint: 'Local branches and tags, without the remote-tracking refs',
  },
  { scope: 'head', label: 'Current (HEAD)', hint: 'Only the history of the current branch' },
];

/**
 * The parameters of one `git.log` page. A named ref wins over the scope and is
 * walked on its own — `graphRef` is only set while the scope is `ref`.
 */
export function graphLogParams(
  scope: GraphScope,
  ref: string | null,
  search: string,
  skip: number,
  limit: number = GRAPH_PAGE_LIMIT,
): {
  scope?: 'all' | 'branches' | 'head';
  ref?: string;
  search?: string;
  skip: number;
  limit: number;
} {
  const params: {
    scope?: 'all' | 'branches' | 'head';
    ref?: string;
    search?: string;
    skip: number;
    limit: number;
  } = { skip, limit };
  if (scope === 'ref' && ref !== null) params.ref = ref;
  else params.scope = scope === 'ref' ? 'all' : scope;
  const query = search.trim();
  if (query !== '') params.search = query;
  return params;
}

/**
 * `Load older commits` appends a page. A reset replaces the list; an append
 * drops the commits the previous page already had, so an overlap (history moved
 * under the reader) never draws a commit twice.
 */
export function mergeLogPage(
  previous: GraphLogPage | null,
  page: GraphLogPage,
  reset: boolean,
): GraphLogPage {
  if (reset || previous === null) return { commits: [...page.commits], hasMore: page.hasMore };
  const seen = new Set(previous.commits.map((commit) => commit.hash));
  const appended = page.commits.filter((commit) => !seen.has(commit.hash));
  return { commits: [...previous.commits, ...appended], hasMore: page.hasMore };
}

/** How a ref badge is drawn: `HEAD`, a local branch, a remote branch or a tag. */
export type RefKind = 'head' | 'local' | 'remote' | 'tag';

export function refKind(ref: string): RefKind {
  if (ref === 'HEAD' || ref.startsWith('HEAD -> ')) return 'head';
  if (ref.startsWith('tag: ')) return 'tag';
  if (ref.startsWith('origin/')) return 'remote';
  return 'local';
}

/** The ref without the decorations `git log --decorate` adds. */
export function refName(ref: string): string {
  return ref.replace(/^tag: /, '').replace(/^HEAD -> /, '');
}

/** The branches a picker offers: local first, then the remote-tracking ones. */
export function pickerRefs(branches: GitBranches | null, query: string): GitBranch[] {
  if (!branches) return [];
  const all = [...branches.local, ...branches.remote];
  const needle = query.trim().toLowerCase();
  if (needle === '') return all;
  return all.filter(
    (branch) =>
      branch.name.toLowerCase().includes(needle) ||
      (branch.upstream ?? '').toLowerCase().includes(needle),
  );
}

export interface GraphActions {
  /** `All branches` / `Local branches` / `Current (HEAD)`. */
  onScope: (scope: GraphScope) => void;
  /** A ref chosen in the picker or through a badge: the branch inspector. */
  onOpenRef: (ref: string) => void;
  onSelectCommit: (hash: string | null) => void;
  /**
   * The graph selection changed: a click, a range, the keyboard or a prune.
   * The workbench owns it, so it survives the panel unmounting.
   */
  onSelection: (selection: GraphSelection) => void;
  /** Opens one file, or the whole commit, in the center's read-only diff tab. */
  onOpenCommitDiff: (
    hash: string,
    path?: string | null,
    oldPath?: string | null,
    commitHashes?: string[],
  ) => void;
  onCompareWithHead: (ref: string) => void;
  onBrowseFiles: (ref: string) => void;
  onNewTaskFromRef: (ref: string) => void;
  /**
   * Opens one unmerged path in the conflict editor. Optional so the graph still
   * works without the center: a series that stops on a conflict then only
   * reports it, and the banner keeps the resolution one click away.
   */
  onOpenConflict?: (path: string) => void;
}

export interface GitGraphPanelProps {
  client: NestClient;
  task: Task | null;
  refreshKey: number;
  /** Scope, ref and selected commit of the workbench; the panel never owns them. */
  center: TaskCenterState;
  /** A palette command asked for the ref picker; every bump focuses it. */
  pickerNonce: number;
  /** Sessions of the task, for the `Ask Agent` hand-off from history. */
  sessions?: Session[];
  selectedSessionId?: string | null;
  /** Profiles the dialog may start when the task has no agent session yet. */
  harnesses?: HarnessProfile[];
  /** The configured default profile, as the settings store it. */
  newSessionDefault?: string;
  onSelectSession?: (sessionId: string) => void;
  onStartSession?: (harnessId: string) => void;
  onActivateSurface?: (surface: CenterSurface) => void;
  onNotify: Notify;
  onGitChanged: () => void;
  actions: GraphActions;
}

/**
 * The full tree of the repository: every branch, tag and remote-tracking ref in
 * one DAG, a commit detail pane and the branch inspector. Reading another
 * branch never touches the working tree — only `Switch here` asks for a
 * checkout, and it asks explicitly.
 */
export function GitGraphPanel({
  client,
  task,
  refreshKey,
  center,
  pickerNonce,
  sessions = [],
  selectedSessionId = null,
  harnesses = [],
  newSessionDefault = '',
  onSelectSession = () => undefined,
  onStartSession = () => undefined,
  onActivateSurface = () => undefined,
  onNotify,
  onGitChanged,
  actions,
}: GitGraphPanelProps) {
  const taskId = task?.id ?? null;
  const store = useGitSnapshotStore();
  const snapshot = useGitSnapshot(taskId);
  const branches = snapshot?.branches.data ?? null;
  const branchesError = snapshot?.branches.error ?? null;

  const memory = useSyncExternalStore(graphMemory.subscribe, () => graphMemory.getMemory(taskId));
  const search = memory.search;
  const logSearch = search.trim();
  /** The workspace status decides which checkout actions are safe to offer. */
  const status = snapshot?.status.data ?? null;
  /** The multi-selection lives in the workbench, one value per task. */
  const selection = graphSelectionOf(center);

  const [page, setPage] = useState<GraphLogPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [refQuery, setRefQuery] = useState('');
  /** Where a row was right-clicked: the menu is drawn at that point. */
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  /**
   * Which action menu is open. The toolbar, the inspector and a row's context
   * menu each open their own: one shared flag would draw several menus at once
   * and put the same item on screen twice, which no click can then tell apart.
   * `summary` is the inspector menu, the one-commit detail and the
   * multi-selection summary being the two shapes that never render together.
   */
  const [menuSource, setMenuSource] = useState<ActionMenuSource | null>(null);
  const [checkout, setCheckout] = useState<{ request: ConfirmRequest; hash: string } | null>(null);
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [branchForm, setBranchForm] = useState<BranchFormState | null>(null);
  /** The series waiting for its confirmation; `null` when no dialog is open. */
  const [sequence, setSequence] = useState<SequenceState | null>(null);
  const [sequenceBusy, setSequenceBusy] = useState(false);
  /** The preview of a drop waiting for its confirmation. */
  const [drop, setDrop] = useState<DropState | null>(null);
  const [dropBusy, setDropBusy] = useState(false);
  /** How to undo the last drop; shown until the user dismisses it. */
  const [dropRecovery, setDropRecovery] = useState<DropRecovery | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pickerInputRef = useRef<HTMLInputElement | null>(null);
  /** Only the newest log answer may be applied; scope and search race. */
  const requestSeq = useRef(0);
  /** What the list already holds: `Load older commits` pages from its length. */
  const commitsRef = useRef<GitCommit[]>([]);
  /** A paging click a refresh overtook; it runs again once the page settles. */
  const [appendQueued, setAppendQueued] = useState<object | null>(null);
  /** The anchor the next rendered page restores; `top` starts at row zero. */
  const pendingScrollRef = useRef<ResolvedScroll | null>(null);
  const scrollAnchorRef = useRef<GraphScrollAnchor | null>(null);
  const scrollFrameRef = useRef(0);

  const cacheKey = useMemo(
    () => graphMemoryKey(center.graphScope, center.graphRef, logSearch),
    [center.graphRef, center.graphScope, logSearch],
  );
  // A visit to a query is distinct from a later visit to the same cached page.
  const query = useMemo(() => ({ cacheKey, taskId }), [cacheKey, taskId]);
  const activeQuery = useRef(query);

  const updateSearch = useCallback(
    (value: string) => {
      if (!taskId) return;
      graphMemory.updateMemory(taskId, { search: value });
      // Another filter is another list, so no row the user selected survives it.
      actions.onSelection(clearSelection());
    },
    [actions, taskId],
  );

  // Branches feed the picker, the head marker and the inspector; a failure here
  // explains itself and never blanks the tree.
  useEffect(() => {
    if (!taskId || branches || snapshot?.branches.loading || branchesError) return;
    void store.requestBranches(taskId);
  }, [branches, branchesError, snapshot?.branches.loading, store, taskId]);

  const loadPage = useCallback(
    async (reset: boolean, options: { preserveWindow?: boolean } = {}) => {
      if (!taskId || activeQuery.current !== query) return;
      const seq = (requestSeq.current += 1);
      const preserveWindow = reset && options.preserveWindow === true;
      const cachedPage = graphMemory.getMemory(taskId).pages[cacheKey] ?? null;
      // A reset reloads the window of that query: its own cached page wins over
      // the list of another filter that happens to be on screen.
      const previous = reset ? (cachedPage?.commits ?? commitsRef.current) : commitsRef.current;
      const limit = preserveWindow ? Math.max(GRAPH_PAGE_LIMIT, previous.length) : GRAPH_PAGE_LIMIT;
      const params = graphLogParams(
        center.graphScope,
        center.graphRef,
        logSearch,
        reset ? 0 : previous.length,
        limit,
      );
      setLoading(true);
      setError(null);
      try {
        const next: GitLog = await client.invoke('git.log', { taskId, ...params });
        if (seq !== requestSeq.current) {
          // A reset of the same list (a watcher refresh) overtook this append.
          // Dropping it would leave `Load older commits` on screen as a button
          // that does nothing, so the click is replayed once that reset lands.
          if (!reset && query === activeQuery.current) setAppendQueued(query);
          return;
        }
        // An append merges into what the list already holds; the ref is the
        // list itself, so paging never depends on the rendered page state.
        const merged = mergeLogPage(
          reset ? null : { commits: previous, hasMore: false },
          next,
          reset,
        );
        commitsRef.current = merged.commits;
        setPage(merged);
        graphMemory.cachePage(taskId, {
          key: cacheKey,
          commits: merged.commits,
          hasMore: merged.hasMore,
          refreshKey,
        });
        if (reset) {
          const resolved = resolveGraphScroll(
            preserveWindow ? scrollAnchorRef.current : null,
            merged.commits,
            previous,
          );
          pendingScrollRef.current = resolved ?? 'top';
        }
      } catch (loadError) {
        if (seq !== requestSeq.current) return;
        setError(errorMessage(loadError));
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [cacheKey, center.graphRef, center.graphScope, client, logSearch, query, refreshKey, taskId],
  );

  // Replays an append that a reset overtook: the next page arrives late, but it
  // arrives. Nothing is queued when the list has no older rows left.
  useEffect(() => {
    if (appendQueued === null) return;
    if (appendQueued !== query) {
      setAppendQueued(null);
      return;
    }
    if (loading) return;
    setAppendQueued(null);
    if (page?.hasMore) void loadPage(false);
  }, [appendQueued, loadPage, loading, page, query]);

  // A new scope, ref, search or task reads a page; a page already in memory is
  // adopted instead of fetched again. A git mutation (`refreshKey`) reloads the
  // same window, so the loaded rows and the scroll anchor survive it.
  useLayoutEffect(() => {
    if (activeQuery.current !== query) {
      activeQuery.current = query;
      requestSeq.current += 1;
    }
    if (!taskId) return;
    const cachedPage = graphMemory.getMemory(taskId).pages[cacheKey] ?? null;
    const cached =
      cachedPage !== null && cachedPage.key === cacheKey && cachedPage.refreshKey === refreshKey
        ? cachedPage
        : null;
    if (cached) {
      commitsRef.current = cached.commits;
      setPage({ commits: cached.commits, hasMore: cached.hasMore });
      setLoading(false);
      setError(null);
      pendingScrollRef.current =
        resolveGraphScroll(graphMemory.getScroll(taskId), cached.commits, cached.commits) ?? 'top';
      return;
    }
    const preserveWindow = cachedPage !== null && cachedPage.key === cacheKey;
    if (!preserveWindow) {
      commitsRef.current = [];
      setPage(null);
    }
    void loadPage(true, { preserveWindow });
  }, [cacheKey, loadPage, query, refreshKey, taskId]);

  // The scroll anchor is applied once the new rows are in the DOM. Rows have a
  // fixed height, so the offset is exact without waiting for measurement.
  useEffect(() => {
    if (!page) return;
    const pending = pendingScrollRef.current;
    if (pending === null) return;
    pendingScrollRef.current = null;
    const element = scrollRef.current;
    if (!element) return;
    const top = pending === 'top' ? 0 : pending.index * ROW_HEIGHT + pending.offset;
    const frame = requestAnimationFrame(() => {
      element.scrollTop = top;
    });
    return () => cancelAnimationFrame(frame);
  }, [page]);

  useEffect(
    () => () => {
      if (scrollFrameRef.current !== 0) cancelAnimationFrame(scrollFrameRef.current);
    },
    [],
  );

  const captureScroll = useCallback(() => {
    if (!taskId || scrollFrameRef.current !== 0) return;
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = 0;
      const element = scrollRef.current;
      const commits = commitsRef.current;
      if (!element || commits.length === 0) return;
      const top = Math.max(
        0,
        Math.min(element.scrollTop, commits.length * ROW_HEIGHT - ROW_HEIGHT),
      );
      const index = Math.floor(top / ROW_HEIGHT);
      const anchor = captureGraphScroll(commits, index, top - index * ROW_HEIGHT);
      if (!anchor) return;
      scrollAnchorRef.current = anchor;
      // Silent on purpose: the anchor is never drawn, and a render per scroll
      // frame would detach the virtualized rows under the pointer.
      graphMemory.setScroll(taskId, anchor);
    });
  }, [taskId]);

  const selectedHash = selection.activeHash;
  const singleSelected = selection.selectedHashes.length === 1;
  const selectedCommit = singleSelected
    ? page?.commits.find((commit) => commit.hash === selectedHash)
    : undefined;
  const inspector = useCommitInspector(client, taskId, selectedCommit?.hash ?? null);

  useEffect(() => {
    if (pickerNonce === 0) return;
    pickerInputRef.current?.focus();
  }, [pickerNonce]);

  const headHash = useMemo(
    () => branches?.local.find((branch) => branch.current)?.tip ?? null,
    [branches],
  );

  const nodes = useMemo(
    () =>
      buildGitGraph(page?.commits ?? [], {
        headHash,
        hasMore: page?.hasMore ?? false,
      }),
    [headHash, page],
  );

  /** The loaded graph in order: ranges, keyboard moves and pruning all use it. */
  const visibleHashes = useMemo(() => (page?.commits ?? []).map((commit) => commit.hash), [page]);

  // A reload can drop commits (a filter narrowed, history moved). A hash that
  // is no longer on screen leaves the selection, so no action runs on it; an
  // appended page only adds rows, so the same call keeps everything.
  useEffect(() => {
    if (taskId === null || page === null) return;
    const pruned = pruneSelection(selection, visibleHashes);
    if (pruned !== selection) actions.onSelection(pruned);
  }, [actions, page, selection, taskId, visibleHashes]);

  /** The operation git holds open, and the two ways to end it. */
  const sequencer = useSequenceOperation({
    client,
    taskId,
    refreshKey,
    onChanged: onGitChanged,
    onNotify,
    ...(actions.onOpenConflict ? { onOpenConflict: actions.onOpenConflict } : {}),
    onRefresh: () => void refresh(),
  });

  const descriptors = useMemo(
    () =>
      graphActions({
        selection,
        commits: page?.commits ?? [],
        status,
        operation: sequencer.operation,
        detached: branches?.detached ?? false,
        baseRef: branches?.baseRef ?? null,
      }),
    [branches, page, selection, sequencer.operation, status],
  );

  const ask = useAskAgent({
    client,
    taskId,
    sessions,
    selectedSessionId,
    harnesses,
    newSessionDefault,
    onSelectSession,
    onStartSession,
    onActivateSurface,
    onNotify,
  });

  /** The branch to offer in `Return to <branch>`, when it still exists. */
  const returnBranch = useMemo(() => {
    const remembered = memory.detachedFrom;
    if (remembered === null || branches === null) return null;
    return branches.local.some((branch) => branch.name === remembered) ? remembered : null;
  }, [branches, memory.detachedFrom]);

  const laneCount = useMemo(
    () =>
      nodes.reduce(
        (widest, node) => Math.max(widest, node.lane + 1, ...node.lanes.map((lane) => lane + 1)),
        1,
      ),
    [nodes],
  );
  const lanesWidth = laneCount * LANE_WIDTH + LANE_PADDING;

  /** Detail width and column widths: a local preference, never a database row. */
  const layout = useGraphLayout();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [bodyWidth, setBodyWidth] = useState(0);

  // The body decides both the ceiling of the detail pane and the reach of the
  // keyboard step, so its width is measured before the first paint and kept in
  // sync while the window or the right panel changes size.
  useLayoutEffect(() => {
    const element = bodyRef.current;
    if (!element) return;
    const measure = (): void => setBodyWidth(element.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure);
      observer.observe(element);
      return () => observer.disconnect();
    }
    // Without a ResizeObserver the window is the only thing that resizes the body.
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
    // A panel that starts without a task draws no body; opening one measures it.
  }, [taskId]);

  const detailWidth = clampGraphDetailWidth(layout.detailWidth, bodyWidth);
  // The ceiling is never below the width on screen, so `aria-valuemax` cannot
  // contradict `aria-valuenow` in a body too narrow to honour the ratio.
  const detailMaxWidth = Math.max(detailWidth, graphDetailMaxWidth(bodyWidth));
  const columns = useMemo(
    () => effectiveGraphColumns(layout.columns, layout.graphAuto, lanesWidth),
    [lanesWidth, layout.columns, layout.graphAuto],
  );
  const grid = useMemo(() => graphGridTemplate(columns, columns.graph), [columns]);

  /** Drag the divider between the list and the detail pane. */
  function startDetailDrag(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    const body = bodyRef.current;
    if (!body) return;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const move = (moveEvent: PointerEvent): void => {
      layout.setDetailWidth(
        graphDetailWidthFromPointer(moveEvent.clientX, body.getBoundingClientRect()),
      );
    };
    const stop = (): void => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', stop);
      target.removeEventListener('pointercancel', stop);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', stop);
    target.addEventListener('pointercancel', stop);
  }

  function onDetailResizeKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const next = graphDetailWidthForKey(detailWidth, event.key, bodyWidth);
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    layout.setDetailWidth(next);
  }

  /** Drag the right edge of one column; `Graph` leaves its auto-fit for good. */
  function startColumnDrag(event: ReactPointerEvent<HTMLDivElement>, column: GraphColumnId): void {
    if (event.button !== 0) return;
    // The header sits inside the list, so a drag is never a row selection.
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget;
    const startX = event.clientX;
    // The flexible `Message` column renders wider than the width stored for it
    // on a wide list, so the drag starts from the cell on screen: dragging right
    // then widens it at once instead of first spending the stretch as dead drag.
    const cell = target.parentElement;
    const renderedWidth = cell === null ? 0 : Math.round(cell.getBoundingClientRect().width);
    const startWidth = graphColumnDragStartWidth(
      column,
      columns[column],
      renderedWidth,
      lanesWidth,
    );
    target.setPointerCapture(event.pointerId);
    const move = (moveEvent: PointerEvent): void => {
      layout.setColumnWidth(
        column,
        clampGraphColumnWidth(column, startWidth + (moveEvent.clientX - startX), lanesWidth),
      );
    };
    const stop = (): void => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', stop);
      target.removeEventListener('pointercancel', stop);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', stop);
    target.addEventListener('pointercancel', stop);
  }

  function onColumnResizeKeyDown(
    event: KeyboardEvent<HTMLDivElement>,
    column: GraphColumnId,
  ): void {
    const next = graphColumnWidthForKey(column, columns[column], event.key, lanesWidth);
    if (next === null) return;
    event.preventDefault();
    // The list itself owns Arrow and Space; a column divider keeps its own keys.
    event.stopPropagation();
    layout.setColumnWidth(column, next);
  }

  const virtualizer = useVirtualizer({
    count: nodes.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    scrollMargin: HEADER_HEIGHT,
    scrollPaddingStart: HEADER_HEIGHT,
    getItemKey: (index) => nodes[index]?.hash ?? index,
    overscan: 12,
  });

  const currentBranch = branches?.current ?? null;
  const inspected = center.graphRef;
  const inspectedBranch = useMemo(() => findBranch(branches, inspected), [branches, inspected]);

  async function refresh(): Promise<void> {
    if (!taskId) return;
    await Promise.all([loadPage(true, { preserveWindow: true }), store.requestBranches(taskId)]);
  }

  async function fetchRemotes(): Promise<void> {
    if (!taskId) return;
    setFetching(true);
    try {
      const result = await client.invoke('git.fetch', { taskId });
      onNotify('info', result.output || 'Fetched');
      onGitChanged();
      await refresh();
    } catch (fetchError) {
      onNotify('error', errorMessage(fetchError));
    } finally {
      setFetching(false);
    }
  }

  async function switchHere(branch: GitBranch): Promise<void> {
    if (!taskId) return;
    try {
      await store.checkout(taskId, { branch: branch.name });
      onGitChanged();
      onNotify('info', `Switched to ${branch.name}`);
      // HEAD moved, so the tree and the branch list are read again.
      await refresh();
    } catch (checkoutError) {
      onNotify('error', errorMessage(checkoutError));
    }
  }

  /** A click on a row: plain replaces, `Ctrl`/`Cmd` toggles, `Shift` extends. */
  function selectRow(hash: string, modifiers: ClickModifiers = {}): void {
    actions.onSelection(clickSelection(selection, hash, modifiers, visibleHashes));
    // The list owns the keyboard, so a click on a row moves the focus there and
    // Arrow/Space/Escape keep working without another click.
    scrollRef.current?.focus();
  }

  /** Closes every action menu, wherever the click came from. */
  const closeMenus = useCallback(() => {
    setMenuSource(null);
    setContextMenu(null);
  }, []);

  /** Opens one menu and closes the others; the same source toggles itself shut. */
  const toggleMenu = useCallback((source: ActionMenuSource) => {
    setMenuSource((current) => (current === source ? null : source));
    setContextMenu(null);
  }, []);

  /** The right click keeps a selection the row is part of and replaces another. */
  function openContextMenu(hash: string, position: { x: number; y: number }): void {
    const next = contextMenuSelection(selection, hash);
    if (next !== selection) actions.onSelection(next);
    setMenuSource('context');
    setContextMenu(position);
  }

  /** Writes the clipboard and says what was copied; a refusal is a notification. */
  async function copyText(text: string, message: string): Promise<void> {
    try {
      await client.invoke('clipboard.write', { text });
      onNotify('info', message);
    } catch (copyError) {
      onNotify('error', errorMessage(copyError));
    }
  }

  /**
   * The selection as text: one full hash per line, or the whole commit message
   * of every selected commit separated by a blank line, so pasting it reads as
   * a list of commits rather than one run-on paragraph.
   */
  function copySelection(kind: 'hash' | 'message'): void {
    const commits = selectedCommits(selection, page?.commits ?? []);
    const count = commits.length;
    if (count === 0) return;
    if (kind === 'hash') {
      void copyText(
        commits.map((commit) => commit.hash).join('\n'),
        count === 1 ? 'Commit hash copied' : `${count} commit hashes copied`,
      );
      return;
    }
    const text = commits
      .map((commit) => formatCommitMessage(commit))
      .filter((message) => message !== '')
      .join('\n\n');
    if (text === '') return;
    void copyText(text, count === 1 ? 'Commit message copied' : `${count} commit messages copied`);
  }

  /** A ref badge or a picker row copies its plain branch name. */
  function copyRefName(name: string): void {
    void copyText(name, `Copied ${name}`);
  }

  /** Arrow keys move, `Shift` extends, `Space` toggles and `Escape` clears. */
  function onListKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.target instanceof HTMLButtonElement) return;
    if (event.key === 'Escape') {
      // An open menu takes the first Escape; the selection is the next one.
      if (menuSource !== null) {
        event.preventDefault();
        event.stopPropagation();
        closeMenus();
        return;
      }
      if (selection.selectedHashes.length === 0 && selection.activeHash === null) return;
      // The graph tab stays open: Escape only drops the selection here.
      event.preventDefault();
      event.stopPropagation();
      actions.onSelection(clearSelection());
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = moveSelection(selection, visibleHashes, event.key === 'ArrowDown' ? 1 : -1, {
        extend: event.shiftKey,
      });
      actions.onSelection(next);
      const index = next.activeHash === null ? -1 : visibleHashes.indexOf(next.activeHash);
      if (index !== -1) virtualizer.scrollToIndex(index);
      return;
    }
    if (event.key === ' ' || event.key === 'Spacebar') {
      const target = selection.activeHash;
      if (target === null) return;
      event.preventDefault();
      actions.onSelection(toggleAtSelection(selection, target, visibleHashes));
    }
  }

  function runAction(id: GraphActionId): void {
    closeMenus();
    // Copying the clipboard is the one pair of actions that never touches git
    // and never needs an active row: the whole selection is enough.
    if (id === 'copy-hash' || id === 'copy-message') {
      copySelection(id === 'copy-hash' ? 'hash' : 'message');
      return;
    }
    const hash = selection.activeHash;
    if (hash === null) return;
    if (id === 'ask-agent') {
      // The selected commits in graph order, never one the user did not pick.
      // Only the active commit has a loaded summary here; the rest are named by
      // their ref and parent, which is what `Ask Agent` sends by default.
      const commits = selectedCommits(selection, page?.commits ?? []);
      const contexts: AskCommitContext[] = commits.map((commit) =>
        askCommitContext(
          commit,
          selectedCommit?.hash === commit.hash
            ? (inspector.files ?? []).map((file) => ({
                ...file,
                additions: inspector.stats?.get(file.path)?.additions ?? null,
                deletions: inspector.stats?.get(file.path)?.deletions ?? null,
              }))
            : [],
        ),
      );
      if (contexts.length === 0) return;
      ask.open({ kind: 'commits', commits: contexts });
      return;
    }
    if (id === 'open-commit-diff') {
      // The whole selection travels with the patch, oldest first, so `Previous
      // commit` and `Next commit` step through exactly what the graph selected.
      // The patch opens on the active row, the one the user acted on last.
      const hashes = selectedForNavigation(selection, visibleHashes);
      const initialHash = hashes.includes(hash) ? hash : (hashes[0] ?? hash);
      actions.onOpenCommitDiff(initialHash, null, null, hashes);
      return;
    }
    if (id === 'checkout-commit') {
      const commit = page?.commits.find((candidate) => candidate.hash === hash);
      setCheckout({
        hash,
        request: {
          title: `Checkout commit ${shortHash(hash, 10)}?`,
          body: [
            commit?.subject ?? '(no message)',
            'HEAD will point at this commit instead of a branch, so the workspace enters detached HEAD.',
            'The current branch keeps its commits; switch back to it to continue its work.',
          ],
          acceptLabel: 'Checkout commit',
          destructive: false,
        },
      });
      return;
    }
    if (id === 'create-branch') {
      setBranchForm({ from: hash, name: '', checkout: false, busy: false, error: null });
      return;
    }
    if (id === 'cherry-pick' || id === 'revert') {
      setSequence(sequenceRequest(id));
      return;
    }
    if (id === 'drop') {
      void requestDrop();
    }
  }

  /**
   * The drop asks git first: the preview is where a refusal lives, with the
   * concrete reason (a protected branch, a published commit, a dirty tree), so
   * the panel never opens a confirmation for a rewrite that cannot run.
   */
  async function requestDrop(): Promise<void> {
    if (!taskId) return;
    const hashes = selectedCommits(selection, page?.commits ?? []).map((commit) => commit.hash);
    if (hashes.length === 0) return;
    try {
      const preview = await client.invoke('git.dropPreview', { taskId, hashes });
      if (!preview.allowed) {
        onNotify('warn', preview.reason ?? 'This commit cannot be dropped');
        return;
      }
      setDrop({ preview, request: dropRequest(preview) });
    } catch (previewError) {
      onNotify('error', errorMessage(previewError));
    }
  }

  /**
   * The drop confirmation: the exact range git rewrites, the commits that leave
   * it marked `drop`, and the two promises the operation makes — a recovery ref
   * before it starts, and what local ref checks cannot know.
   */
  function dropRequest(preview: GitDropPreview): ConfirmRequest {
    const dropped = new Set(preview.dropHashes);
    const target = preview.branch ?? 'the current branch';
    return {
      title: `Drop ${commitCountLabel(preview.dropHashes.length)} from ${target}?`,
      body: [
        `Target: ${target}.`,
        'Git replays the commits of this range in place and leaves out the ones marked drop (newest first):',
        ...preview.rewrittenCommits.map(
          (commit) =>
            `${dropped.has(commit.hash) ? 'drop' : 'keep'} ${shortHash(commit.hash, 10)} ${commit.subject || '(no message)'}`,
        ),
        'Before the rebase starts, Nest keeps the current HEAD under a refs/nest-recovery/ ref, so the whole drop can be undone with git reset --hard <recoveryRef>.',
        preview.limitationNotice,
      ],
      acceptLabel: 'Drop commits',
      destructive: true,
    };
  }

  async function confirmDrop(): Promise<void> {
    if (!taskId || drop === null) return;
    const { preview } = drop;
    if (preview.head === null || preview.branch === null) return;
    setDropBusy(true);
    try {
      const result = await client.invoke('git.drop', {
        taskId,
        hashes: preview.dropHashes,
        expectedHead: preview.head,
        expectedBranch: preview.branch,
      });
      setDrop(null);
      // Both outcomes moved HEAD, so the status, the branches and the tree are
      // read again before the next step; the recovery ref exists in both.
      onGitChanged();
      setDropRecovery({
        recoveryRef: result.recoveryRef,
        restoreCommand: result.restoreCommand,
        dropped: commitCountLabel(preview.dropHashes.length),
      });
      if (result.conflicted) {
        const first = result.status.files.find((file) => file.conflict) ?? null;
        onNotify(
          'warn',
          `The drop stopped on a conflict${first ? ` in ${first.path}` : ''}; resolve and stage it, then continue or abort`,
        );
        if (first !== null) actions.onOpenConflict?.(first.path);
      } else {
        onNotify(
          'info',
          `Dropped ${commitCountLabel(preview.dropHashes.length)}; undo with ${result.restoreCommand}`,
        );
        actions.onSelection(clearSelection());
      }
      await refresh();
    } catch (dropError) {
      onNotify('error', errorMessage(dropError));
      setDrop(null);
      await refresh();
    } finally {
      setDropBusy(false);
    }
  }

  /**
   * The confirmation a series asks for: the branch it lands on, every commit it
   * touches, and the exact order git runs them in. The order is the one sent to
   * git, so the dialog never promises a sequence the command does not run.
   */
  function sequenceRequest(kind: 'cherry-pick' | 'revert'): SequenceState {
    const commits = selectedCommits(selection, page?.commits ?? []);
    const order = kind === 'cherry-pick' ? cherryPickOrder(commits) : revertOrder(commits);
    const target = currentBranch ?? 'detached HEAD';
    return {
      kind,
      order,
      request: {
        title:
          kind === 'cherry-pick'
            ? `Cherry-pick ${commitCountLabel(order.length)} onto ${target}?`
            : `Revert ${commitCountLabel(order.length)} on ${target}?`,
        body: [
          `Target: ${target}.`,
          kind === 'cherry-pick'
            ? 'Git replays these commits here, in this order (oldest first):'
            : 'Git undoes these commits here, in this order (newest first):',
          ...order.map(
            (commit, index) =>
              `${index + 1}. ${shortHash(commit.hash, 10)} ${commit.subject || '(no message)'}`,
          ),
        ],
        acceptLabel: kind === 'cherry-pick' ? 'Cherry-pick' : 'Revert',
        destructive: false,
      },
    };
  }

  async function confirmSequence(): Promise<void> {
    if (!taskId || sequence === null) return;
    const { kind, order } = sequence;
    const hashes = order.map((commit) => commit.hash);
    setSequenceBusy(true);
    try {
      // HEAD may have moved since the tree was read; the series refuses a stale
      // one, and `expectedBranch` also catches a switch to a detached HEAD.
      const anchored = {
        ...(headHash !== null ? { expectedHead: headHash } : {}),
        expectedBranch: currentBranch,
      };
      const result =
        kind === 'cherry-pick'
          ? await client.invoke('git.cherryPick', { taskId, hashes, ...anchored })
          : await client.invoke('git.revert', { taskId, hashes, ...anchored });
      setSequence(null);
      // Success and a stopped series both moved HEAD: the status, the branches
      // and the tree are read again before the next step.
      onGitChanged();
      if (result.conflicted) {
        const first = result.status.files.find((file) => file.conflict) ?? null;
        onNotify(
          'warn',
          `The ${kind} stopped on a conflict${first ? ` in ${first.path}` : ''}; resolve and stage it, then continue or abort`,
        );
        if (first !== null) actions.onOpenConflict?.(first.path);
      } else {
        onNotify(
          'info',
          `${kind === 'cherry-pick' ? 'Cherry-picked' : 'Reverted'} ${commitCountLabel(hashes.length)}`,
        );
        actions.onSelection(clearSelection());
      }
      await refresh();
    } catch (sequenceError) {
      onNotify('error', errorMessage(sequenceError));
      setSequence(null);
      await refresh();
    } finally {
      setSequenceBusy(false);
    }
  }

  async function confirmCheckout(): Promise<void> {
    if (!taskId || checkout === null) return;
    setCheckoutBusy(true);
    try {
      // The commit HEAD pointed at when the tree was read; a checkout refuses a
      // stale one, so a refresh that moved HEAD cannot be detached by mistake.
      await client.invoke('git.checkoutCommit', {
        taskId,
        hash: checkout.hash,
        ...(headHash !== null ? { expectedHead: headHash } : {}),
      });
      if (currentBranch !== null) {
        graphMemory.updateMemory(taskId, { detachedFrom: currentBranch });
      }
      onNotify('info', `Checked out ${shortHash(checkout.hash, 10)} (detached HEAD)`);
      onGitChanged();
      setCheckout(null);
      await refresh();
    } catch (checkoutError) {
      onNotify('error', errorMessage(checkoutError));
      setCheckout(null);
      await refresh();
    } finally {
      setCheckoutBusy(false);
    }
  }

  async function submitBranch(): Promise<void> {
    if (!taskId || branchForm === null) return;
    const name = branchForm.name.trim();
    if (name === '') return;
    setBranchForm({ ...branchForm, busy: true, error: null });
    try {
      await client.invoke('git.createBranch', {
        taskId,
        name,
        from: branchForm.from,
        checkout: branchForm.checkout,
      });
      if (branchForm.checkout) graphMemory.updateMemory(taskId, { detachedFrom: null });
      onNotify(
        'info',
        branchForm.checkout ? `Created and switched to ${name}` : `Created branch ${name}`,
      );
      onGitChanged();
      setBranchForm(null);
      await refresh();
    } catch (branchError) {
      setBranchForm((current) =>
        current === null ? current : { ...current, busy: false, error: errorMessage(branchError) },
      );
    }
  }

  /** `Return to <branch>` of the detached banner. */
  async function returnToBranch(branch: string): Promise<void> {
    if (!taskId) return;
    try {
      await store.checkout(taskId, { branch });
      graphMemory.updateMemory(taskId, { detachedFrom: null });
      onNotify('info', `Switched to ${branch}`);
      onGitChanged();
      await refresh();
    } catch (checkoutError) {
      onNotify('error', errorMessage(checkoutError));
    }
  }

  // A click anywhere else closes the open menu; a click inside it is a run.
  useEffect(() => {
    if (menuSource === null) return;
    const close = (): void => closeMenus();
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [closeMenus, menuSource]);

  const totalSize = virtualizer.getTotalSize();
  const virtualItems = virtualizer.getVirtualItems();
  /** The detail pane takes its width from the divider, in the wide layout only. */
  const bodyStyle = { '--graph-detail-width': `${detailWidth}px` } as CSSProperties;

  if (!task) {
    return (
      <div className="graph-panel">
        <EmptyState title="No workspace selected">Select a task to see its history.</EmptyState>
      </div>
    );
  }

  return (
    <div
      className="graph-panel"
      data-testid="graph-panel"
      data-loading={loading ? 'true' : 'false'}
    >
      <div className="graph-toolbar">
        <div className="graph-scopes" role="tablist" aria-label="History range">
          {GRAPH_SCOPES.map((option) => (
            <button
              key={option.scope}
              type="button"
              role="tab"
              aria-selected={center.graphScope === option.scope}
              data-testid={`graph-scope-${option.scope}`}
              className={`mini-btn graph-scope ${center.graphScope === option.scope ? 'selected' : ''}`}
              title={option.hint}
              onClick={() => actions.onScope(option.scope)}
            >
              {option.label}
            </button>
          ))}
        </div>

        <div className="graph-toolbar-actions">
          <button
            type="button"
            className="mini-btn"
            disabled={fetching}
            title="Fetch every remote and read the tree again"
            onClick={() => void fetchRemotes()}
          >
            {fetching ? 'Fetching…' : 'Fetch'}
          </button>
          <button
            type="button"
            className="icon-btn graph-refresh"
            disabled={loading}
            aria-label="Refresh"
            title="Refresh history"
            onClick={() => void refresh()}
          >
            <RefreshIcon size={14} />
          </button>
        </div>
      </div>

      <div className="graph-toolbar graph-toolbar-inputs">
        <div className="graph-ref-picker">
          <BranchIcon size={12} />
          <input
            ref={pickerInputRef}
            className="graph-ref-input"
            value={refQuery}
            placeholder={inspected ?? 'Inspect a branch or tag…'}
            aria-label="Inspect a branch or tag"
            spellCheck={false}
            onChange={(event) => setRefQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setRefQuery('');
              }
            }}
          />
          {refQuery.trim() !== '' ? (
            <div className="graph-ref-list" role="listbox" aria-label="Branches and tags">
              {pickerRefs(branches, refQuery)
                .slice(0, 40)
                .map((branch) => (
                  <div
                    className="graph-ref-row"
                    key={`${branch.remote ? 'r' : 'l'}:${branch.name}`}
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={inspected === branch.name}
                      className="graph-ref-option"
                      title={branch.worktreePath ?? branch.subject}
                      onClick={() => {
                        setRefQuery('');
                        actions.onOpenRef(branch.name);
                      }}
                    >
                      {branch.remote ? <GlobeIcon size={10} /> : <BranchIcon size={10} />}
                      <span className="graph-ref-option-name">{branch.name}</span>
                      {branch.worktreePath ? (
                        <span className="graph-ref-worktree" title={branch.worktreePath}>
                          worktree
                        </span>
                      ) : null}
                      <span className="graph-ref-option-meta">
                        {shortHash(branch.tip)} · {relativeTime(branch.committedAt)}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="icon-btn tiny graph-ref-copy"
                      data-testid="graph-ref-copy"
                      title={`Copy branch name (${branch.name})`}
                      aria-label={`Copy branch name ${branch.name}`}
                      onClick={() => copyRefName(branch.name)}
                    >
                      <CopyIcon size={11} />
                    </button>
                  </div>
                ))}
              {pickerRefs(branches, refQuery).length === 0 ? (
                <div className="graph-ref-empty">No branch or tag matches</div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="graph-search-field">
          <SearchIcon size={12} />
          <input
            className="graph-search"
            value={search}
            placeholder="Filter by message, author or hash"
            aria-label="Filter commits"
            spellCheck={false}
            onChange={(event) => updateSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && search !== '') {
                event.preventDefault();
                updateSearch('');
              }
            }}
          />
        </div>
      </div>

      {selection.selectedHashes.length > 0 || branches?.detached ? (
        <div
          className="graph-toolbar graph-toolbar-selection"
          data-testid="graph-selection-toolbar"
        >
          {selection.selectedHashes.length > 0 ? (
            <>
              <span className="graph-selected-count" data-testid="graph-selected-count">
                {selection.selectedHashes.length} selected
              </span>
              <button
                type="button"
                className="mini-btn"
                data-testid="graph-clear-selection"
                title="Drop the selection without closing the graph"
                onClick={() => actions.onSelection(clearSelection())}
              >
                Clear selection
              </button>
              <div className="graph-actions-wrap">
                <button
                  type="button"
                  className="icon-btn graph-actions-btn"
                  data-testid="graph-actions-menu-toolbar"
                  aria-label="Commit actions"
                  aria-haspopup="menu"
                  aria-expanded={menuSource === 'toolbar'}
                  title="Every action the selected commits allow"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={() => toggleMenu('toolbar')}
                >
                  …
                </button>
                {menuSource === 'toolbar' ? (
                  <div
                    className="graph-actions-pop"
                    onMouseDown={(event) => event.stopPropagation()}
                  >
                    <GraphActionList actions={descriptors} onRun={runAction} />
                  </div>
                ) : null}
              </div>
            </>
          ) : null}
          {branches?.detached ? (
            <span className="graph-detached" data-testid="graph-detached-badge">
              Detached HEAD
              {returnBranch !== null ? (
                <button
                  type="button"
                  className="mini-btn"
                  data-testid="graph-return-branch"
                  title={`Switch back to ${returnBranch}`}
                  onClick={() => void returnToBranch(returnBranch)}
                >
                  Return to {returnBranch}
                </button>
              ) : null}
            </span>
          ) : null}
        </div>
      ) : null}

      {dropRecovery !== null ? (
        <div className="graph-drop-note" data-testid="drop-recovery">
          <span>
            Dropped {dropRecovery.dropped}. Recovery ref{' '}
            <code data-testid="drop-recovery-ref">{dropRecovery.recoveryRef}</code>; undo with{' '}
            <code>{dropRecovery.restoreCommand}</code>.
          </span>
          <button
            type="button"
            className="mini-btn"
            data-testid="drop-recovery-dismiss"
            title="Hide this note; the recovery ref stays in the repository"
            onClick={() => setDropRecovery(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {sequencer.operation !== null ? (
        <SequenceBanner
          operation={sequencer.operation}
          conflicts={sequencer.conflicts}
          busy={sequencer.busy}
          onContinue={sequencer.continueSequence}
          onAbort={sequencer.abortSequence}
          {...(actions.onOpenConflict ? { onOpenConflict: actions.onOpenConflict } : {})}
        />
      ) : null}

      {inspected !== null ? (
        <BranchInspector
          inspectedName={inspected}
          branch={inspectedBranch}
          tip={inspectedBranch?.tip ?? findRefTip(page?.commits ?? [], inspected)}
          currentBranch={currentBranch}
          taskId={taskId}
          client={client}
          onClear={() => actions.onScope(center.graphScope === 'ref' ? 'all' : center.graphScope)}
          onCompareWithHead={() => actions.onCompareWithHead(inspected)}
          onBrowseFiles={() => actions.onBrowseFiles(inspected)}
          onNewTaskFromRef={() => actions.onNewTaskFromRef(inspected)}
          onSwitchHere={(branch) => void switchHere(branch)}
        />
      ) : null}

      {branchesError !== null ? (
        <div className="graph-note">Branches could not be read: {branchesError}</div>
      ) : null}

      <div className="graph-body" ref={bodyRef} style={bodyStyle}>
        <div className="graph-list">
          {error !== null && page === null ? (
            <ErrorState title="History unavailable" onRetry={() => void loadPage(true)}>
              {error}
            </ErrorState>
          ) : null}

          {page !== null && nodes.length === 0 ? (
            <div className="panel-empty">
              No commits to show{search.trim() !== '' ? ' for this filter' : ''}.
            </div>
          ) : null}

          <div
            className="graph-scroll"
            ref={scrollRef}
            onScroll={captureScroll}
            tabIndex={0}
            role="listbox"
            aria-multiselectable="true"
            aria-label="Commits"
            data-testid="graph-list"
            onKeyDown={onListKeyDown}
            style={
              {
                '--graph-grid-columns': grid.gridTemplateColumns,
                '--graph-min-width': `${grid.minWidth}px`,
                '--graph-lanes-width': `${lanesWidth}px`,
                '--graph-header-height': `${HEADER_HEIGHT}px`,
              } as CSSProperties
            }
          >
            <div className="graph-columns graph-column-head" role="presentation">
              {GRAPH_COLUMN_IDS.map((column) => {
                const label = GRAPH_COLUMN_LABELS[column];
                return (
                  <div key={column} className="graph-col-head-cell" data-column={column}>
                    <span>{label}</span>
                    <div
                      className="graph-col-resizer"
                      data-testid={`graph-col-resizer-${column}`}
                      role="separator"
                      tabIndex={0}
                      aria-orientation="vertical"
                      aria-label={`Resize ${label} column`}
                      aria-valuenow={columns[column]}
                      aria-valuemin={GRAPH_COLUMN_MIN_WIDTHS[column]}
                      aria-valuemax={graphColumnMaxWidth(column, lanesWidth)}
                      title="Drag or use arrow keys to resize; double-click to reset"
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => event.stopPropagation()}
                      onPointerDown={(event) => startColumnDrag(event, column)}
                      onKeyDown={(event) => onColumnResizeKeyDown(event, column)}
                      onDoubleClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        layout.resetColumnWidth(column);
                      }}
                    />
                  </div>
                );
              })}
            </div>
            <div className="graph-rows" style={{ height: totalSize }}>
              {virtualItems.map((item) => {
                const node = nodes[item.index];
                const commit = page?.commits[item.index];
                if (!node || !commit) return null;
                return (
                  <div
                    key={item.key}
                    data-index={item.index}
                    // No `measureElement`: every row is exactly `ROW_HEIGHT`, so
                    // the estimate is the truth. Measuring instead re-runs on
                    // every mount and shifts `item.start`, which moves rows out
                    // from under a click while the list is being scrolled.
                    className="graph-row"
                    style={{ transform: `translateY(${item.start - HEADER_HEIGHT}px)` }}
                  >
                    <GraphRow
                      node={node}
                      commit={commit}
                      width={lanesWidth}
                      selected={selection.selectedHashes.includes(node.hash)}
                      active={selection.activeHash === node.hash}
                      onSelect={(modifiers) => selectRow(node.hash, modifiers)}
                      onContextMenu={(position) => openContextMenu(node.hash, position)}
                      onOpenRef={(ref) => actions.onOpenRef(ref)}
                      onCopyRef={copyRefName}
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {page?.hasMore ? (
            <button
              type="button"
              className="mini-btn graph-older"
              data-testid="graph-load-older"
              disabled={loading}
              onClick={() => void loadPage(false)}
            >
              {loading ? 'Loading…' : 'Load older commits'}
            </button>
          ) : null}
        </div>

        <div
          className="graph-split-resizer"
          data-testid="graph-split-resizer"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize commit detail panel"
          aria-valuenow={detailWidth}
          aria-valuemin={GRAPH_DETAIL_MIN_WIDTH}
          aria-valuemax={Number.isFinite(detailMaxWidth) ? detailMaxWidth : undefined}
          title="Drag or use arrow keys to resize; double-click to reset"
          onPointerDown={startDetailDrag}
          onKeyDown={onDetailResizeKeyDown}
          onDoubleClick={(event) => {
            event.preventDefault();
            layout.setDetailWidth(clampGraphDetailWidth(GRAPH_DETAIL_DEFAULT_WIDTH, bodyWidth));
          }}
        />

        {selection.selectedHashes.length > 1 ? (
          <div className="graph-detail" data-testid="graph-selection-summary">
            <SelectionSummary
              commits={selectedCommits(selection, page?.commits ?? [])}
              actions={descriptors}
              actionsOpen={menuSource === 'summary'}
              onToggleActions={() => toggleMenu('summary')}
              onRun={runAction}
            />
          </div>
        ) : singleSelected ? (
          <div className="graph-detail" data-testid="graph-commit-detail">
            {selectedCommit ? (
              <CommitDetailView
                key={selectedCommit.hash}
                client={client}
                detail={{ commit: selectedCommit, files: inspector.files ?? [] }}
                fileStats={inspector.stats}
                filesPending={inspector.files === undefined}
                filesError={inspector.error}
                backLabel="Back to the graph"
                onBack={() => actions.onSelection(clearSelection())}
                onBrowseFiles={(ref) => actions.onBrowseFiles(ref)}
                onOpenRef={(ref) => actions.onOpenRef(refName(ref))}
                onOpenFile={(file) =>
                  actions.onOpenCommitDiff(
                    selectedCommit.hash,
                    file.path,
                    file.oldPath ?? null,
                    selectedForNavigation(selection, visibleHashes),
                  )
                }
                onOpenCommitDiff={() =>
                  actions.onOpenCommitDiff(
                    selectedCommit.hash,
                    null,
                    null,
                    selectedForNavigation(selection, visibleHashes),
                  )
                }
                primaryActions={descriptors
                  .filter((action) => INLINE_ACTIONS.has(action.id))
                  .map((action) => (
                    <button
                      key={action.id}
                      type="button"
                      className="mini-btn"
                      disabled={!action.enabled}
                      title={action.disabledReason ?? action.hint}
                      onClick={() => runAction(action.id)}
                    >
                      {action.label}
                    </button>
                  ))}
                actionsMenu={
                  <div className="graph-actions-wrap">
                    <button
                      type="button"
                      className="icon-btn graph-actions-btn"
                      data-testid="graph-actions-menu"
                      aria-label="Commit actions"
                      aria-haspopup="menu"
                      aria-expanded={menuSource === 'summary'}
                      title="Every action this commit allows"
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={() => toggleMenu('summary')}
                    >
                      …
                    </button>
                    {menuSource === 'summary' ? (
                      <div
                        className="graph-actions-pop"
                        onMouseDown={(event) => event.stopPropagation()}
                      >
                        <GraphActionList actions={descriptors} onRun={runAction} />
                      </div>
                    ) : null}
                  </div>
                }
                onNotify={onNotify}
              />
            ) : (
              <div className="panel-empty">
                {loading ? 'Loading commit\u2026' : 'Commit details unavailable'}
              </div>
            )}
          </div>
        ) : (
          <div className="graph-detail graph-detail-empty">
            <div className="panel-empty">No commit selected</div>
          </div>
        )}
      </div>

      {menuSource === 'context' && contextMenu !== null ? (
        <>
          <div className="graph-menu-backdrop" onMouseDown={closeMenus} />
          <div
            className="graph-menu"
            data-testid="graph-context-menu"
            role="menu"
            style={{ left: contextMenu.x, top: contextMenu.y }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <GraphActionList actions={descriptors} onRun={runAction} />
          </div>
        </>
      ) : null}

      {ask.dialog !== null ? <AskAgentDialog {...ask.dialog} /> : null}

      {checkout !== null ? (
        <ConfirmAction
          request={checkout.request}
          busy={checkoutBusy}
          onAccept={() => void confirmCheckout()}
          onCancel={() => setCheckout(null)}
        />
      ) : null}

      {sequence !== null ? (
        <ConfirmAction
          request={sequence.request}
          busy={sequenceBusy}
          onAccept={() => void confirmSequence()}
          onCancel={() => setSequence(null)}
        />
      ) : null}

      {drop !== null ? (
        <ConfirmAction
          request={drop.request}
          busy={dropBusy}
          onAccept={() => void confirmDrop()}
          onCancel={() => setDrop(null)}
        />
      ) : null}

      {branchForm !== null ? (
        <BranchFormDialog
          form={branchForm}
          subject={page?.commits.find((commit) => commit.hash === branchForm.from)?.subject ?? null}
          onChange={(patch) =>
            setBranchForm((current) => (current === null ? current : { ...current, ...patch }))
          }
          onCancel={() => setBranchForm(null)}
          onSubmit={() => void submitBranch()}
        />
      ) : null}
    </div>
  );
}

/** One row of the shared action menu: rows, the context menu and the `…` menu. */
export function GraphActionList({
  actions,
  onRun,
}: {
  actions: readonly GraphActionDescriptor[];
  onRun: (id: GraphActionId) => void;
}) {
  return (
    <div className="graph-action-list">
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          role="menuitem"
          className="graph-action-item"
          data-testid={`graph-action-${action.id}`}
          disabled={!action.enabled}
          title={action.disabledReason ?? action.hint}
          onClick={() => onRun(action.id)}
        >
          <span className="graph-action-label">{action.label}</span>
          <span className="graph-action-hint">{action.disabledReason ?? action.hint}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * The inspector of a multi-selection: how many rows are selected, which ones in
 * graph order, and the actions the selection allows. A single commit keeps its
 * file list instead; the count is what tells the two apart.
 */
export function SelectionSummary({
  commits,
  actions,
  actionsOpen,
  onToggleActions,
  onRun,
}: {
  commits: readonly GitCommit[];
  actions: readonly GraphActionDescriptor[];
  actionsOpen: boolean;
  onToggleActions: () => void;
  onRun: (id: GraphActionId) => void;
}) {
  return (
    <div className="panel-scroll graph-selection-summary">
      <div className="graph-selection-head">
        <span className="graph-selection-count">{commits.length} commits selected</span>
        <div className="graph-actions-wrap">
          <button
            type="button"
            className="icon-btn graph-actions-btn"
            data-testid="graph-actions-menu"
            aria-label="Commit actions"
            aria-haspopup="menu"
            aria-expanded={actionsOpen}
            title="Every action the selection allows"
            onMouseDown={(event) => event.stopPropagation()}
            onClick={onToggleActions}
          >
            …
          </button>
          {actionsOpen ? (
            <div className="graph-actions-pop" onMouseDown={(event) => event.stopPropagation()}>
              <GraphActionList actions={actions} onRun={onRun} />
            </div>
          ) : null}
        </div>
      </div>
      <div className="graph-selection-actions">
        {actions.map((action) => (
          <button
            key={action.id}
            type="button"
            className="mini-btn"
            data-testid={`graph-selection-${action.id}`}
            disabled={!action.enabled}
            title={action.disabledReason ?? action.hint}
            onClick={() => onRun(action.id)}
          >
            {action.label}
          </button>
        ))}
      </div>
      <ul className="graph-selection-list">
        {commits.map((commit) => (
          <li key={commit.hash} className="graph-selection-row" data-testid="graph-selection-row">
            <code className="graph-selection-hash">{shortHash(commit.hash, 10)}</code>
            <span className="graph-selection-subject" title={commit.subject}>
              {commit.subject || '(no message)'}
            </span>
            <span className="graph-selection-meta">{commit.authorName}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A drop waiting for its confirmation: the verified preview and its dialog. */
export interface DropState {
  preview: GitDropPreview;
  request: ConfirmRequest;
}

/** The recovery ref of the last drop, and the command that undoes it. */
export interface DropRecovery {
  recoveryRef: string;
  restoreCommand: string;
  /** `3 commits`, so the note says what went away. */
  dropped: string;
}

/**
 * A cherry-pick or revert waiting for its confirmation. `order` is the exact
 * sequence git will run, so the dialog and the command cannot disagree.
 */
export interface SequenceState {
  kind: 'cherry-pick' | 'revert';
  request: ConfirmRequest;
  order: GitCommit[];
}

/** The draft of the `Create branch` dialog. */
export interface BranchFormState {
  /** Commit the branch starts from; never empty. */
  from: string;
  name: string;
  /** `Switch to new branch`; unchecked by default, so creating is safe. */
  checkout: boolean;
  busy: boolean;
  error: string | null;
}

/**
 * `Create branch`: the name, the target commit and an opt-in switch. The
 * checkbox starts unchecked, so the dialog never moves the working tree unless
 * the user asked it to.
 */
export function BranchFormDialog({
  form,
  subject,
  onChange,
  onCancel,
  onSubmit,
}: {
  form: BranchFormState;
  subject: string | null;
  onChange: (patch: Partial<BranchFormState>) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const name = form.name.trim();
  return (
    <div
      className="confirm-layer"
      data-testid="create-branch-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <form
        className="confirm graph-branch-form"
        data-testid="create-branch-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Create branch"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <h2 className="confirm-title">Create branch</h2>
        <div className="confirm-body">
          <div className="graph-branch-target">
            <code>{shortHash(form.from, 10)}</code>
            <span title={subject ?? undefined}>{subject ?? '(no message)'}</span>
          </div>
          <label className="graph-branch-field">
            <span>Branch name</span>
            <input
              className="graph-branch-input"
              data-testid="create-branch-name"
              value={form.name}
              autoFocus
              spellCheck={false}
              placeholder="feature/my-branch"
              onChange={(event) => onChange({ name: event.target.value })}
            />
          </label>
          <label className="graph-branch-check">
            <input
              type="checkbox"
              data-testid="create-branch-checkout"
              checked={form.checkout}
              onChange={(event) => onChange({ checkout: event.target.checked })}
            />
            <span>Switch to new branch</span>
          </label>
          {form.error !== null ? (
            <div className="graph-branch-error" role="alert">
              {form.error}
            </div>
          ) : null}
        </div>
        <div className="confirm-actions">
          <button type="button" className="mini-btn" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="submit"
            className="mini-btn primary"
            data-testid="create-branch-submit"
            disabled={form.busy || name === ''}
          >
            {form.busy ? 'Creating…' : 'Create branch'}
          </button>
        </div>
      </form>
    </div>
  );
}

/** The branch a ref names, from either list; `null` for a tag or a bare hash. */
function findBranch(branches: GitBranches | null, ref: string | null): GitBranch | null {
  if (!branches || ref === null) return null;
  return (
    branches.local.find((branch) => branch.name === ref) ??
    branches.remote.find((branch) => branch.name === ref) ??
    null
  );
}

/** Tip of a ref that is a tag or a hash: the first commit carrying the badge. */
function findRefTip(commits: readonly GitCommit[], ref: string): string | null {
  for (const commit of commits) {
    if (commit.refs.some((badge) => refName(badge) === ref)) return commit.hash;
  }
  return null;
}

/**
 * The compact strip of one inspected ref: what it is, how far it is from the
 * current branch, and the read-only ways to look at it. Only `Switch here`
 * changes the workspace, and only for a branch nobody else holds.
 */
function BranchInspector({
  inspectedName,
  branch,
  tip,
  currentBranch,
  taskId,
  client,
  onClear,
  onCompareWithHead,
  onBrowseFiles,
  onNewTaskFromRef,
  onSwitchHere,
}: {
  inspectedName: string;
  branch: GitBranch | null;
  tip: string | null;
  currentBranch: string | null;
  taskId: string | null;
  client: NestClient;
  onClear: () => void;
  onCompareWithHead: () => void;
  onBrowseFiles: () => void;
  onNewTaskFromRef: () => void;
  onSwitchHere: (branch: GitBranch) => void;
}) {
  const [counts, setCounts] = useState<{ ahead: number; behind: number } | null>(null);

  // Ahead/behind against the current branch, not against the ref's own upstream.
  useEffect(() => {
    if (!taskId || branch === null || branch.current || currentBranch === null) {
      setCounts(null);
      return;
    }
    let cancelled = false;
    void client
      .invoke('git.compare', { taskId, base: currentBranch, head: branch.name })
      .then((result) => {
        if (!cancelled) setCounts({ ahead: result.ahead, behind: result.behind });
      })
      .catch(() => {
        if (!cancelled) setCounts(null);
      });
    return () => {
      cancelled = true;
    };
  }, [branch, client, currentBranch, taskId]);

  const taken = branch?.worktreePath ?? null;
  const canSwitch = branch !== null && !branch.current && !branch.remote && taken === null;

  return (
    <div className="branch-inspector" data-testid="branch-inspector">
      <div className="branch-inspector-head">
        <BranchIcon size={12} />
        <span className="branch-inspector-name">{inspectedName}</span>
        {branch?.current ? <span className="graph-badge head">HEAD</span> : null}
        {branch?.remote ? (
          <span className="graph-badge remote">
            <GlobeIcon size={10} />
            remote
          </span>
        ) : null}
        {taken ? (
          <span className="graph-badge worktree" title={taken}>
            worktree
          </span>
        ) : null}
        {counts ? (
          <span className="branch-inspector-counts" title={`Against ${currentBranch}`}>
            <em>↑{counts.ahead}</em> <del>↓{counts.behind}</del>
          </span>
        ) : null}
        {tip ? (
          <span className="branch-inspector-tip" title={tip}>
            {shortHash(tip, 10)}
          </span>
        ) : null}
        <button
          type="button"
          className="icon-btn branch-inspector-close"
          aria-label="Stop inspecting"
          title="Back to the whole tree"
          onClick={onClear}
        >
          ×
        </button>
      </div>
      {branch ? (
        <div className="branch-inspector-subject" title={branch.subject}>
          {branch.subject}
          {branch.committedAt ? ` · ${absoluteTime(branch.committedAt)}` : ''}
        </div>
      ) : null}
      <div className="branch-inspector-actions">
        <button
          type="button"
          className="mini-btn"
          data-testid="branch-compare"
          title="Open the read-only patch of this branch against HEAD in the center"
          onClick={onCompareWithHead}
        >
          Compare with HEAD
        </button>
        <button
          type="button"
          className="mini-btn"
          data-testid="branch-browse"
          title="Open this revision in the Files panel, read-only, without a checkout"
          onClick={onBrowseFiles}
        >
          Browse files
        </button>
        <button
          type="button"
          className="mini-btn"
          data-testid="branch-new-task"
          title="Create a new task whose branch starts here"
          onClick={onNewTaskFromRef}
        >
          New task from branch
        </button>
        <button
          type="button"
          className="mini-btn"
          data-testid="branch-switch"
          disabled={!canSwitch}
          title={
            taken
              ? `Already checked out in ${taken}`
              : branch?.remote
                ? 'A remote-tracking branch cannot be checked out directly'
                : branch?.current
                  ? 'This branch is already checked out here'
                  : 'Check this branch out in this workspace'
          }
          onClick={() => branch && onSwitchHere(branch)}
        >
          Switch here
        </button>
      </div>
    </div>
  );
}

/** One commit row: the lanes, the subject and the ref badges of the commit. */
export function GraphRow({
  node,
  commit,
  width,
  selected,
  active = false,
  onSelect,
  onContextMenu,
  onOpenRef,
  onCopyRef,
}: {
  node: GraphNode;
  commit: GitCommit;
  width: number;
  selected: boolean;
  /** The row the inspector and the keyboard act on. */
  active?: boolean;
  onSelect: (modifiers: ClickModifiers) => void;
  /** The right click point; the caller draws the menu there. */
  onContextMenu?: (position: { x: number; y: number }) => void;
  onOpenRef: (ref: string) => void;
  /** A right click on a ref badge copies its plain name instead of opening the
   * row menu, so the graph never hides a copy behind a dialog. */
  onCopyRef?: (name: string) => void;
}) {
  const date = new Date(commit.committedAt);
  return (
    <div
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      data-hash={node.hash}
      className={`graph-columns graph-commit ${selected ? 'selected' : ''} ${active ? 'active' : ''}`}
      title={`${commit.subject}\n${node.hash}`}
      onClick={(event) =>
        onSelect({ toggle: event.ctrlKey || event.metaKey, range: event.shiftKey })
      }
      onContextMenu={(event) => {
        if (!onContextMenu) return;
        event.preventDefault();
        event.stopPropagation();
        onContextMenu({ x: event.clientX, y: event.clientY });
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.target !== event.currentTarget) return;
        event.preventDefault();
        onSelect({});
      }}
    >
      <span className="graph-refs">
        {commit.refs.slice(0, 2).map((ref) => {
          const kind = refKind(ref);
          return (
            <button
              key={ref}
              type="button"
              className={`graph-badge ${kind}`}
              title={`Inspect ${refName(ref)}`}
              onClick={(event) => {
                event.stopPropagation();
                onOpenRef(refName(ref));
              }}
              onContextMenu={(event) => {
                if (!onCopyRef) return;
                // The row menu must not open as well: this click copies a name.
                event.preventDefault();
                event.stopPropagation();
                onCopyRef(refName(ref));
              }}
            >
              {kind === 'remote' ? <GlobeIcon size={10} /> : null}
              {kind === 'tag' ? <TagIcon size={10} /> : null}
              <span>{refName(ref)}</span>
            </button>
          );
        })}
        {commit.refs.length > 2 ? (
          <button
            type="button"
            className="graph-extra-refs"
            title={commit.refs.slice(2).map(refName).join('\n')}
            aria-label={`Show all ${commit.refs.length} refs`}
            onClick={(event) => {
              event.stopPropagation();
              onSelect({});
            }}
          >
            +{commit.refs.length - 2}
          </button>
        ) : null}
      </span>
      <div className="graph-lanes-cell">
        <GraphLanes node={node} width={width} merge={commit.parents.length > 1} />
      </div>
      <span className="graph-subject">{commit.subject || '(no message)'}</span>
      <span className="graph-author" title={`${commit.authorName} <${commit.authorEmail}>`}>
        {commit.authorName}
      </span>
      <time
        className="graph-date"
        dateTime={commit.committedAt}
        title={absoluteTime(commit.committedAt)}
      >
        {Number.isNaN(date.getTime()) ? '' : COMMIT_DATE.format(date)}
      </time>
    </div>
  );
}

/** The lanes of one row: the dot and the SVG lines of its edges. */
function GraphLanes({ node, width, merge }: { node: GraphNode; width: number; merge: boolean }) {
  const height = ROW_HEIGHT;
  const middle = height / 2;
  const x = (lane: number): number => (lane + 1) * LANE_WIDTH;
  const color = (index: number): string => LANE_COLORS[index % LANE_COLORS.length] as string;

  return (
    <svg
      className="graph-lanes"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
      focusable="false"
    >
      {node.continuesBelow.map((lane) => (
        <line
          key={`below:${lane}`}
          x1={x(lane)}
          y1={middle}
          x2={x(lane)}
          y2={height}
          stroke={color(lane)}
          strokeWidth={1.4}
          opacity={0.55}
        />
      ))}
      {node.edges.map((edge, index) => (
        <path
          key={`${edge.kind}:${edge.fromLane}:${edge.toLane}:${index}`}
          d={edgePath(edge, x, middle, height)}
          stroke={color(edge.color)}
          strokeWidth={1.4}
          strokeLinecap="round"
          fill="none"
          opacity={0.88}
        />
      ))}
      <circle
        cx={x(node.lane)}
        cy={middle}
        r={node.isHead ? 5 : merge ? 3.8 : 3.4}
        fill={merge ? 'var(--bg)' : color(node.color)}
        stroke={merge || node.isHead ? color(node.color) : 'none'}
        strokeWidth={merge || node.isHead ? 2 : 0}
      />
      {node.isHead ? <circle cx={x(node.lane)} cy={middle} r={1.4} fill="var(--bg)" /> : null}
    </svg>
  );
}

/**
 * The path of one edge. A straight lane is a plain vertical line; a line that
 * changes lane bends at the middle of the row, so a merge reads as a fork
 * rather than as two unrelated dots.
 */
function edgePath(
  edge: GraphEdge,
  x: (lane: number) => number,
  middle: number,
  height: number,
): string {
  const from = x(edge.fromLane);
  const to = x(edge.toLane);
  if (edge.kind === 'through') return `M ${from} 0 L ${to} ${height}`;
  if (edge.kind === 'incoming') {
    if (from === to) return `M ${from} 0 L ${from} ${middle}`;
    return `M ${from} 0 C ${from} ${middle * 0.55} ${to} ${middle * 0.55} ${to} ${middle}`;
  }
  if (from === to) return `M ${from} ${middle} L ${from} ${height}`;
  return `M ${from} ${middle} C ${from} ${middle + (height - middle) * 0.45} ${to} ${
    middle + (height - middle) * 0.45
  } ${to} ${height}`;
}
