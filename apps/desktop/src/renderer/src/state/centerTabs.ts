/**
 * Per-task state of the center workbench: which surface is on screen, which
 * tool tabs are open, and what each tool tab is showing.
 *
 * The terminals are never part of this state: they stay mounted under every
 * surface, so switching here hides a layer with CSS instead of unmounting an
 * xterm. Everything in this module is a pure function of the previous state,
 * so a component can drive a reducer directly and the store below only adds
 * subscribers.
 */

import {
  EMPTY_GRAPH_SELECTION,
  sameSelection,
  selectSingle,
  type GraphSelection,
} from '../gitGraphSelection';

/** Surfaces the center can show. `terminal` is always available. */
export type CenterSurface = 'terminal' | CenterTabId;

/** A tool tab of the center, which the user can close. */
export type CenterTabId = 'diff' | 'branch-diff' | 'graph' | 'file' | 'conflict' | 'database';

/** What the graph reads, mirroring the `scope` of `git.log`. */
export type GraphScope = 'all' | 'branches' | 'head' | 'ref';

/** A revision-to-revision diff: the `Diff` tab in read-only compare mode. */
export interface CompareDiffTarget {
  base: string;
  head: string;
  /** One file, or `null` for every file between the two revisions. */
  path: string | null;
}

/**
 * One commit's patch: the `Diff` tab in read-only history mode. `path` opens a
 * single file of the commit, and `oldPath` keeps the rename detection of a
 * single-file request intact.
 */
export interface HistoryDiffTarget {
  hash: string;
  /** One file of the commit, or `null` for every changed file. */
  path: string | null;
  /** Source path of a renamed file, passed to git together with `path`. */
  oldPath?: string | null;
  /** The commits the graph showed, so the diff can page through its files. */
  commitHashes?: string[];
}

export interface FilePreviewTarget {
  path: string;
  /** `null` reads the working tree; otherwise read the inspected revision. */
  ref: string | null;
  /** Optional 1-based line number to scroll to and highlight in the preview. */
  line?: number | null;
  /** Monotonic stamp so jumping to the same line twice still re-scrolls. */
  lineNonce?: number;
}

/** The unmerged path the `Resolve Conflict` tab edits. */
export interface ConflictTarget {
  path: string;
}

/** What the `Branch Diff` tab compares: the base, an optional commit and a file. */
export interface BranchDiffTarget {
  /** Base ref; `null` = the task's auto-detected base branch. */
  base: string | null;
  /** `true` once the user picked a base, so the auto-seed never overwrites it. */
  baseTouched: boolean;
  /** One commit of the branch, or `null` for the whole branch work (merge-base → working tree). */
  commitHash: string | null;
  /** The file selected in the file tree. */
  selectedPath: string | null;
}

export const EMPTY_BRANCH_DIFF_TARGET: BranchDiffTarget = {
  base: null,
  baseTouched: false,
  commitHash: null,
  selectedPath: null,
};

export interface TaskCenterState {
  /** The surface on screen; always a surface that is open. */
  active: CenterSurface;
  diffOpen: boolean;
  /**
   * `null` = the task's working diff (the selection the panel holds); a target
   * = a comparison of two revisions.
   */
  compareTarget: CompareDiffTarget | null;
  /** `null` = the working or compare diff; a target = one commit's patch. */
  historyTarget: HistoryDiffTarget | null;
  /**
   * The open diff was opened from the graph, so `Back to graph` and closing it
   * return there instead of to the terminals.
   */
  diffReturnToGraph: boolean;
  graphOpen: boolean;
  /** The `Database` tool tab: SQL editor, results and the schema sidebar. */
  databaseOpen: boolean;
  graphScope: GraphScope;
  /** Branch or tag the graph is filtered by; set only with `graphScope === 'ref'`. */
  graphRef: string | null;
  /** The graph row the inspector and the keyboard act on. */
  selectedCommitHash: string | null;
  /** Every selected graph row, `selectedCommitHash` included. */
  selectedCommitHashes: string[];
  /** Row a Shift click extends from; survives range growth and paging. */
  selectionAnchorHash: string | null;
  fileTarget: FilePreviewTarget | null;
  /** The path the `Resolve Conflict` tab edits; `null` closes that tab. */
  conflictTarget: ConflictTarget | null;
  branchDiffOpen: boolean;
  /** What the `Branch Diff` tab shows; kept while the tab is closed. */
  branchDiffTarget: BranchDiffTarget;
}

export const EMPTY_CENTER_STATE: TaskCenterState = {
  active: 'terminal',
  diffOpen: false,
  compareTarget: null,
  historyTarget: null,
  diffReturnToGraph: false,
  graphOpen: false,
  databaseOpen: false,
  graphScope: 'head',
  graphRef: null,
  selectedCommitHash: null,
  selectedCommitHashes: [],
  selectionAnchorHash: null,
  fileTarget: null,
  conflictTarget: null,
  branchDiffOpen: false,
  branchDiffTarget: EMPTY_BRANCH_DIFF_TARGET,
};

export type CenterTabsMap = Readonly<Record<string, TaskCenterState>>;

/**
 * What `openGraph` may focus. A ref selects that ref, `scope` picks one of the
 * fixed ranges, and `commitHash` selects the commit a click landed on; the
 * graph opens in every case.
 */
export interface GraphFocus {
  scope?: GraphScope;
  ref?: string | null;
  commitHash?: string | null;
}

/** The working diff: the `Diff` tab shows the task's own changes. */
export function openWorkingDiff(state: TaskCenterState): TaskCenterState {
  const next: TaskCenterState = {
    ...state,
    active: 'diff',
    diffOpen: true,
    compareTarget: null,
    historyTarget: null,
    diffReturnToGraph: false,
  };
  return sameCenterState(state, next) ? state : next;
}

/** The compare diff: the `Diff` tab shows `base → head`, optionally one file. */
export function openCompareDiff(
  state: TaskCenterState,
  target: CompareDiffTarget,
): TaskCenterState {
  const compareTarget = sameCompareTarget(state.compareTarget, target)
    ? state.compareTarget
    : { ...target };
  const next: TaskCenterState = {
    ...state,
    active: 'diff',
    diffOpen: true,
    compareTarget,
    historyTarget: null,
    diffReturnToGraph: false,
  };
  return sameCenterState(state, next) ? state : next;
}

/**
 * The historical diff: the `Diff` tab shows one commit's patch. Opening it
 * from the graph records that origin, so `Back to graph` and closing the tab
 * return there; opening it anywhere else keeps the current origin.
 */
export function openHistoryDiff(
  state: TaskCenterState,
  target: HistoryDiffTarget,
  options: { fromGraph?: boolean } = {},
): TaskCenterState {
  const historyTarget = sameHistoryTarget(state.historyTarget, target)
    ? state.historyTarget
    : { ...target };
  const next: TaskCenterState = {
    ...state,
    active: 'diff',
    diffOpen: true,
    compareTarget: null,
    historyTarget,
    diffReturnToGraph: options.fromGraph ?? state.diffReturnToGraph,
  };
  return sameCenterState(state, next) ? state : next;
}

/** `Back to graph`: the graph tab is still open, so it takes the center. */
export function backToGraph(state: TaskCenterState): TaskCenterState {
  if (!state.graphOpen || state.active === 'graph') return state;
  return { ...state, active: 'graph' };
}

/**
 * Opens the graph, or switches the open one to another scope, ref or commit.
 * Without a focus a graph that is already open keeps what it shows, and a fresh
 * one starts on `Current (HEAD)`. The key decides, not its value: `commitHash:
 * null` is the `Back` control asking for an empty detail pane, while a focus
 * without the key has no opinion and keeps the selection.
 *
 * Another scope or ref is another list of rows, so the multi-selection cannot
 * survive it: those rows are not on screen anymore and no action may run on a
 * hash the user can no longer see.
 */
export function openGraph(state: TaskCenterState, focus: GraphFocus = {}): TaskCenterState {
  const scope = resolvedScope(state, focus);
  const scopeChanged = scope.graphScope !== state.graphScope || scope.graphRef !== state.graphRef;
  let next: TaskCenterState = {
    ...state,
    active: 'graph',
    graphOpen: true,
    graphScope: scope.graphScope,
    graphRef: scope.graphRef,
  };
  if (scopeChanged) next = withGraphSelection(next, EMPTY_GRAPH_SELECTION);
  if ('commitHash' in focus) {
    next = withGraphSelection(
      next,
      focus.commitHash
        ? selectSingle(graphSelectionOf(next), focus.commitHash)
        : EMPTY_GRAPH_SELECTION,
    );
  }
  return sameCenterState(state, next) ? state : next;
}

/** The graph selection of a center state, in the shape the pure helpers use. */
export function graphSelectionOf(state: TaskCenterState): GraphSelection {
  return {
    activeHash: state.selectedCommitHash,
    selectedHashes: state.selectedCommitHashes,
    anchorHash: state.selectionAnchorHash,
  };
}

/** Writes a graph selection back into the center state, without a needless copy. */
export function withGraphSelection(
  state: TaskCenterState,
  selection: GraphSelection,
): TaskCenterState {
  if (sameSelection(graphSelectionOf(state), selection)) return state;
  return {
    ...state,
    selectedCommitHash: selection.activeHash,
    selectedCommitHashes: selection.selectedHashes,
    selectionAnchorHash: selection.anchorHash,
  };
}

/** Opens the `Database` tab, or brings an already open one back to the center. */
export function openDatabase(state: TaskCenterState): TaskCenterState {
  if (state.databaseOpen && state.active === 'database') return state;
  return { ...state, active: 'database', databaseOpen: true };
}

/** Opens or replaces the task's file preview. */
export function openFilePreview(
  state: TaskCenterState,
  target: FilePreviewTarget,
): TaskCenterState {
  if (
    state.active === 'file' &&
    state.fileTarget?.path === target.path &&
    state.fileTarget.ref === target.ref &&
    (state.fileTarget.line ?? null) === (target.line ?? null) &&
    state.fileTarget.lineNonce === target.lineNonce
  ) {
    return state;
  }
  return { ...state, active: 'file', fileTarget: { ...target } };
}

/**
 * Opens the conflict editor on one unmerged path. The tab is a real surface of
 * the workbench, not a mode of the patch: the conflict of a different path is
 * another target on the same tab, and closing it drops the target only.
 */
export function openConflict(state: TaskCenterState, path: string): TaskCenterState {
  if (state.active === 'conflict' && state.conflictTarget?.path === path) return state;
  return { ...state, active: 'conflict', conflictTarget: { path } };
}

/**
 * Opens the `Branch Diff` tab on the branch work, or retargets the open one.
 * `partial` is merged into the current target, so opening without arguments
 * keeps the base and file the user had chosen.
 */
export function openBranchDiff(
  state: TaskCenterState,
  partial: Partial<BranchDiffTarget> = {},
): TaskCenterState {
  const branchDiffTarget = mergeBranchDiffTarget(state.branchDiffTarget, partial);
  const next: TaskCenterState = {
    ...state,
    active: 'branch-diff',
    branchDiffOpen: true,
    branchDiffTarget,
  };
  return sameCenterState(state, next) ? state : next;
}

/**
 * Updates what the `Branch Diff` tab compares without moving the center: the
 * base picker, the commit selector and the file tree all land here.
 */
export function updateBranchDiff(
  state: TaskCenterState,
  partial: Partial<BranchDiffTarget>,
): TaskCenterState {
  const branchDiffTarget = mergeBranchDiffTarget(state.branchDiffTarget, partial);
  if (branchDiffTarget === state.branchDiffTarget) return state;
  return { ...state, branchDiffTarget };
}

/**
 * Closing the active tool returns to the terminals. Only the closed tab's
 * payload is dropped.
 */
export function closeCenterTab(state: TaskCenterState, tab: CenterTabId): TaskCenterState {
  if (tab === 'conflict') {
    if (!state.conflictTarget) return state;
    return {
      ...state,
      active: state.active === 'conflict' ? 'terminal' : state.active,
      conflictTarget: null,
    };
  }
  if (tab === 'file') {
    if (!state.fileTarget) return state;
    return {
      ...state,
      active: state.active === 'file' ? 'terminal' : state.active,
      fileTarget: null,
    };
  }
  if (tab === 'diff') {
    if (!state.diffOpen) return state;
    // A diff opened from the graph goes back there while the graph is open; a
    // working or compare diff keeps the long-standing terminal fallback.
    const returnToGraph =
      state.historyTarget !== null && state.diffReturnToGraph && state.graphOpen;
    return {
      ...state,
      active: state.active === 'diff' ? (returnToGraph ? 'graph' : 'terminal') : state.active,
      diffOpen: false,
      compareTarget: null,
      historyTarget: null,
      diffReturnToGraph: false,
    };
  }
  if (tab === 'branch-diff') {
    if (!state.branchDiffOpen) return state;
    // The target stays on the task: reopening the tab continues on the base
    // and file the user picked instead of starting over.
    return {
      ...state,
      active: state.active === 'branch-diff' ? 'terminal' : state.active,
      branchDiffOpen: false,
    };
  }
  if (tab === 'database') {
    if (!state.databaseOpen) return state;
    return {
      ...state,
      active: state.active === 'database' ? 'terminal' : state.active,
      databaseOpen: false,
    };
  }
  if (!state.graphOpen) return state;
  return {
    ...state,
    active: state.active === 'graph' ? 'terminal' : state.active,
    graphOpen: false,
    graphScope: 'head',
    graphRef: null,
    selectedCommitHash: null,
    selectedCommitHashes: [],
    selectionAnchorHash: null,
    diffReturnToGraph: false,
  };
}

/**
 * Shows a surface that is already open. Activating a closed tab does nothing.
 */
export function activateCenterSurface(
  state: TaskCenterState,
  surface: CenterSurface,
): TaskCenterState {
  if (state.active === surface) return state;
  if (surface === 'diff' && !state.diffOpen) return state;
  if (surface === 'branch-diff' && !state.branchDiffOpen) return state;
  if (surface === 'graph' && !state.graphOpen) return state;
  if (surface === 'file' && !state.fileTarget) return state;
  if (surface === 'conflict' && !state.conflictTarget) return state;
  if (surface === 'database' && !state.databaseOpen) return state;
  return { ...state, active: surface };
}

/**
 * The cleanup a removed task needs. Its git snapshot (status, branches, memory),
 * its center state and its cached conversation list are per-task caches; all of
 * them go with the task, so a task id that comes back — or a removed project's
 * tasks — starts from nothing.
 */
export function forgetTaskViews(
  targets: {
    git: { forgetTask(taskId: string): void };
    center: { forgetTaskCenter(taskId: string): void };
    files: { clear(taskId: string): void };
    graph?: { forgetTask(taskId: string): void };
    history?: { clear(taskId: string): void };
    drafts?: { clearTask(taskId: string): void };
    diffCache?: { clearTask(taskId: string): void };
    rightPanel?: { forgetTask(taskId: string): void };
    conflicts?: { forgetTask(taskId: string): void };
    db?: { forgetTask(taskId: string): void };
  },
  taskId: string,
): void {
  targets.git.forgetTask(taskId);
  targets.center.forgetTaskCenter(taskId);
  targets.files.clear(taskId);
  targets.graph?.forgetTask(taskId);
  targets.history?.clear(taskId);
  targets.drafts?.clearTask(taskId);
  targets.diffCache?.clearTask(taskId);
  targets.rightPanel?.forgetTask(taskId);
  targets.conflicts?.forgetTask(taskId);
  targets.db?.forgetTask(taskId);
}

/** Drops a task's center state; the next visit starts from the default. */
export function forgetTaskCenter(states: CenterTabsMap, taskId: string): CenterTabsMap {
  if (!(taskId in states)) return states;
  const next: Record<string, TaskCenterState> = { ...states };
  delete next[taskId];
  return next;
}

function resolvedScope(
  state: TaskCenterState,
  focus: GraphFocus,
): { graphScope: GraphScope; graphRef: string | null } {
  const requested = focus.ref ?? null;
  const scope =
    focus.scope ?? (requested !== null ? 'ref' : state.graphOpen ? state.graphScope : 'head');
  if (scope !== 'ref') return { graphScope: scope, graphRef: null };
  // A ref scope without a name cannot be read; fall back to the whole tree.
  const ref = requested ?? state.graphRef;
  return ref !== null
    ? { graphScope: 'ref', graphRef: ref }
    : { graphScope: 'all', graphRef: null };
}

function sameCompareTarget(
  left: CompareDiffTarget | null,
  right: CompareDiffTarget | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return left.base === right.base && left.head === right.head && left.path === right.path;
}

function sameCenterState(left: TaskCenterState, right: TaskCenterState): boolean {
  return (
    left.active === right.active &&
    left.diffOpen === right.diffOpen &&
    left.branchDiffOpen === right.branchDiffOpen &&
    sameBranchDiffTarget(left.branchDiffTarget, right.branchDiffTarget) &&
    sameCompareTarget(left.compareTarget, right.compareTarget) &&
    sameHistoryTarget(left.historyTarget, right.historyTarget) &&
    left.diffReturnToGraph === right.diffReturnToGraph &&
    left.graphOpen === right.graphOpen &&
    left.databaseOpen === right.databaseOpen &&
    left.graphScope === right.graphScope &&
    left.graphRef === right.graphRef &&
    left.selectedCommitHash === right.selectedCommitHash &&
    sameSelection(graphSelectionOf(left), graphSelectionOf(right)) &&
    sameConflictTarget(left.conflictTarget, right.conflictTarget)
  );
}

function sameHistoryTarget(
  left: HistoryDiffTarget | null,
  right: HistoryDiffTarget | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (
    left.hash !== right.hash ||
    left.path !== right.path ||
    (left.oldPath ?? null) !== (right.oldPath ?? null)
  ) {
    return false;
  }
  // The navigation list is part of the target: another selection around the
  // same commit must not keep the pages of the previous one.
  const leftHashes = left.commitHashes ?? [];
  const rightHashes = right.commitHashes ?? [];
  return (
    leftHashes.length === rightHashes.length &&
    leftHashes.every((hash, index) => hash === rightHashes[index])
  );
}

function sameBranchDiffTarget(left: BranchDiffTarget, right: BranchDiffTarget): boolean {
  return (
    left.base === right.base &&
    left.baseTouched === right.baseTouched &&
    left.commitHash === right.commitHash &&
    left.selectedPath === right.selectedPath
  );
}

/**
 * Merges a partial target over the current one. A field left out of `partial`
 * keeps its value, so `{ base: null }` clears the base while `{}` changes
 * nothing; an unchanged target keeps its object identity for the no-op check.
 */
function mergeBranchDiffTarget(
  current: BranchDiffTarget,
  partial: Partial<BranchDiffTarget>,
): BranchDiffTarget {
  const next: BranchDiffTarget = {
    base: partial.base !== undefined ? partial.base : current.base,
    baseTouched: partial.baseTouched !== undefined ? partial.baseTouched : current.baseTouched,
    commitHash: partial.commitHash !== undefined ? partial.commitHash : current.commitHash,
    selectedPath: partial.selectedPath !== undefined ? partial.selectedPath : current.selectedPath,
  };
  return sameBranchDiffTarget(current, next) ? current : next;
}

function sameConflictTarget(left: ConflictTarget | null, right: ConflictTarget | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return left.path === right.path;
}

/** The center state of every task, with the transitions above as methods. */
export interface CenterTabsStore {
  /** For `useSyncExternalStore`; the map is replaced on every change. */
  subscribe(listener: () => void): () => void;
  getSnapshot(): CenterTabsMap;
  /** A task's state, or the shared default when it was never touched. */
  getTask(taskId: string | null): TaskCenterState;
  openWorkingDiff(taskId: string): void;
  /** Opens the `Branch Diff` tab, merging `partial` into the task's target. */
  openBranchDiff(taskId: string, partial?: Partial<BranchDiffTarget>): void;
  /** Retargets the `Branch Diff` tab without changing the active surface. */
  updateBranchDiff(taskId: string, partial: Partial<BranchDiffTarget>): void;
  openCompareDiff(taskId: string, target: CompareDiffTarget): void;
  openHistoryDiff(
    taskId: string,
    target: HistoryDiffTarget,
    options?: { fromGraph?: boolean },
  ): void;
  /** `Back to graph`: activates the graph tab when it is still open. */
  backToGraph(taskId: string): void;
  openGraph(taskId: string, focus?: GraphFocus): void;
  /** Opens the `Database` tool tab for one task. */
  openDatabase(taskId: string): void;
  /** Replaces the whole graph selection: click, range, keyboard and prune land here. */
  setCommitSelection(taskId: string, selection: GraphSelection): void;
  /** Drops the selection without closing the graph tab (`Escape`). */
  clearCommitSelection(taskId: string): void;
  openFilePreview(taskId: string, target: FilePreviewTarget): void;
  /** Opens (or retargets) the `Resolve Conflict` tab of one unmerged path. */
  openConflict(taskId: string, path: string): void;
  closeCenterTab(taskId: string, tab: CenterTabId): void;
  activateCenterSurface(taskId: string, surface: CenterSurface): void;
  forgetTaskCenter(taskId: string): void;
}

/**
 * One center state per task for the whole renderer. A store is used instead of
 * component state because the right panel, the palette and the center itself
 * all move the same task between surfaces, and because A → B → A must land on
 * the surface the user left in A.
 */
export function createCenterTabsStore(): CenterTabsStore {
  let state: CenterTabsMap = {};
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  /** Runs a pure transition; an unchanged result neither writes nor emits. */
  function apply(taskId: string, transition: (current: TaskCenterState) => TaskCenterState): void {
    const current = state[taskId] ?? EMPTY_CENTER_STATE;
    const next = transition(current);
    if (next === current) return;
    state = { ...state, [taskId]: next };
    emit();
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return state;
    },
    getTask(taskId) {
      return taskId === null ? EMPTY_CENTER_STATE : (state[taskId] ?? EMPTY_CENTER_STATE);
    },
    openWorkingDiff(taskId) {
      apply(taskId, openWorkingDiff);
    },
    openBranchDiff(taskId, partial) {
      apply(taskId, (current) => openBranchDiff(current, partial));
    },
    updateBranchDiff(taskId, partial) {
      apply(taskId, (current) => updateBranchDiff(current, partial));
    },
    openCompareDiff(taskId, target) {
      apply(taskId, (current) => openCompareDiff(current, target));
    },
    openHistoryDiff(taskId, target, options) {
      apply(taskId, (current) => openHistoryDiff(current, target, options));
    },
    backToGraph(taskId) {
      apply(taskId, backToGraph);
    },
    openGraph(taskId, focus) {
      apply(taskId, (current) => openGraph(current, focus));
    },
    openDatabase(taskId) {
      apply(taskId, openDatabase);
    },
    setCommitSelection(taskId, selection) {
      apply(taskId, (current) => withGraphSelection(current, selection));
    },
    clearCommitSelection(taskId) {
      apply(taskId, (current) => withGraphSelection(current, EMPTY_GRAPH_SELECTION));
    },
    openFilePreview(taskId, target) {
      apply(taskId, (current) => openFilePreview(current, target));
    },
    openConflict(taskId, path) {
      apply(taskId, (current) => openConflict(current, path));
    },
    closeCenterTab(taskId, tab) {
      apply(taskId, (current) => closeCenterTab(current, tab));
    },
    activateCenterSurface(taskId, surface) {
      apply(taskId, (current) => activateCenterSurface(current, surface));
    },
    forgetTaskCenter(taskId) {
      const next = forgetTaskCenter(state, taskId);
      if (next === state) return;
      state = next;
      emit();
    },
  };
}
