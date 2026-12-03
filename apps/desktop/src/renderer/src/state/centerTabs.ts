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

/** Surfaces the center can show. `terminal` is always available. */
export type CenterSurface = 'terminal' | CenterTabId;

/** A tool tab of the center, which the user can close. */
export type CenterTabId = 'diff' | 'graph' | 'file' | 'conflict';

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
}

/** The unmerged path the `Resolve Conflict` tab edits. */
export interface ConflictTarget {
  path: string;
}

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
  graphScope: GraphScope;
  /** Branch or tag the graph is filtered by; set only with `graphScope === 'ref'`. */
  graphRef: string | null;
  selectedCommitHash: string | null;
  fileTarget: FilePreviewTarget | null;
  /** The path the `Resolve Conflict` tab edits; `null` closes that tab. */
  conflictTarget: ConflictTarget | null;
}

export const EMPTY_CENTER_STATE: TaskCenterState = {
  active: 'terminal',
  diffOpen: false,
  compareTarget: null,
  historyTarget: null,
  diffReturnToGraph: false,
  graphOpen: false,
  graphScope: 'all',
  graphRef: null,
  selectedCommitHash: null,
  fileTarget: null,
  conflictTarget: null,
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
 * one starts on `All branches`. The key decides, not its value: `commitHash:
 * null` is the `Back` control asking for an empty detail pane, while a focus
 * without the key has no opinion and keeps the selection.
 */
export function openGraph(state: TaskCenterState, focus: GraphFocus = {}): TaskCenterState {
  const scope = resolvedScope(state, focus);
  const next: TaskCenterState = {
    ...state,
    active: 'graph',
    graphOpen: true,
    graphScope: scope.graphScope,
    graphRef: scope.graphRef,
    selectedCommitHash:
      'commitHash' in focus ? (focus.commitHash ?? null) : state.selectedCommitHash,
  };
  return sameCenterState(state, next) ? state : next;
}

/** Opens or replaces the task's file preview. */
export function openFilePreview(
  state: TaskCenterState,
  target: FilePreviewTarget,
): TaskCenterState {
  if (
    state.active === 'file' &&
    state.fileTarget?.path === target.path &&
    state.fileTarget.ref === target.ref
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
  if (!state.graphOpen) return state;
  return {
    ...state,
    active: state.active === 'graph' ? 'terminal' : state.active,
    graphOpen: false,
    graphScope: 'all',
    graphRef: null,
    selectedCommitHash: null,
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
  if (surface === 'graph' && !state.graphOpen) return state;
  if (surface === 'file' && !state.fileTarget) return state;
  if (surface === 'conflict' && !state.conflictTarget) return state;
  return { ...state, active: surface };
}

/**
 * The cleanup a removed task needs. Its git snapshot (status, branches, memory)
 * and its center state are per-task caches; both go with the task, so a task id
 * that comes back — or a removed project's tasks — starts from nothing.
 */
export function forgetTaskViews(
  targets: {
    git: { forgetTask(taskId: string): void };
    center: { forgetTaskCenter(taskId: string): void };
    files: { clear(taskId: string): void };
    graph?: { forgetTask(taskId: string): void };
  },
  taskId: string,
): void {
  targets.git.forgetTask(taskId);
  targets.center.forgetTaskCenter(taskId);
  targets.files.clear(taskId);
  targets.graph?.forgetTask(taskId);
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
    focus.scope ?? (requested !== null ? 'ref' : state.graphOpen ? state.graphScope : 'all');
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
    sameCompareTarget(left.compareTarget, right.compareTarget) &&
    sameHistoryTarget(left.historyTarget, right.historyTarget) &&
    left.diffReturnToGraph === right.diffReturnToGraph &&
    left.graphOpen === right.graphOpen &&
    left.graphScope === right.graphScope &&
    left.graphRef === right.graphRef &&
    left.selectedCommitHash === right.selectedCommitHash &&
    sameConflictTarget(left.conflictTarget, right.conflictTarget)
  );
}

function sameHistoryTarget(
  left: HistoryDiffTarget | null,
  right: HistoryDiffTarget | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.hash === right.hash &&
    left.path === right.path &&
    (left.oldPath ?? null) === (right.oldPath ?? null)
  );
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
  openCompareDiff(taskId: string, target: CompareDiffTarget): void;
  openHistoryDiff(
    taskId: string,
    target: HistoryDiffTarget,
    options?: { fromGraph?: boolean },
  ): void;
  /** `Back to graph`: activates the graph tab when it is still open. */
  backToGraph(taskId: string): void;
  openGraph(taskId: string, focus?: GraphFocus): void;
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
