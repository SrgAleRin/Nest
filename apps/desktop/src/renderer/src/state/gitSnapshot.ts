import type { GitBranches, GitFile, GitLog, GitStatus, NestClient } from '@nest/shared';
import { errorMessage } from '../utils';

/** The RPC surface the store needs; a `NestClient` satisfies it as is. */
export type GitSnapshotInvoke = NestClient['invoke'];

export interface GitSnapshotDeps {
  invoke: GitSnapshotInvoke;
  /**
   * How long a burst of `git:changed` for a card that is only in the sidebar
   * waits before the low-priority status refresh runs. Tests shorten it.
   */
  backgroundReloadDebounceMs?: number;
}

/** Default debounce of the low-priority background status refresh. */
export const BACKGROUND_RELOAD_DEBOUNCE_MS = 1000;

/** How many background `git.status` reads may run at the same time. */
export const BACKGROUND_CONCURRENCY = 2;

/** Side of a change a diff target points at. */
export type GitSide = 'staged' | 'unstaged';

/**
 * The file and side a list and the diff viewer share. The panel task adds its
 * own `DiffTarget`; this is the renderer state the store remembers per task.
 */
export interface GitSelection {
  path: string;
  mode: GitSide;
}

export type GitFileView = 'tree' | 'list';

/** Per-task UI memory. Memory only: nothing here is persisted. */
export interface GitTaskMemory {
  /** Commit message draft. */
  draft: string;
  /** `Amend` is a deliberate secondary action, so it is remembered too. */
  amend: boolean;
  /** File filter text. */
  filter: string;
  view: GitFileView;
  /** Selected diff target, `null` when the list has no selection. */
  selection: GitSelection | null;
}

export const EMPTY_GIT_MEMORY: GitTaskMemory = {
  draft: '',
  amend: false,
  filter: '',
  view: 'tree',
  selection: null,
};

/** One independently loaded piece of git data. */
export interface GitSlice<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
}

/**
 * Everything the renderer knows about one task's git state. The status is the
 * single snapshot the header, the status bar, `Source Control` and the diff
 * counters read; branches and the recent log load on their own and fail on
 * their own.
 *
 * The UI memory (draft, filter, view, selection) is deliberately **not** here:
 * it changes on every keystroke, and a snapshot that changed with it would
 * re-render every reader of `useGitSnapshot(taskId)`. It lives beside the
 * snapshot map and is read through `getMemory`.
 */
export interface GitSnapshot {
  taskId: string;
  /** Local revision; answers for an older revision are dropped. */
  revision: number;
  /** The snapshot is known to be out of date but is still shown. */
  stale: boolean;
  status: GitSlice<GitStatus>;
  branches: GitSlice<GitBranches>;
  log: GitSlice<GitLog>;
}

export type GitSnapshotMap = Readonly<Record<string, GitSnapshot>>;

/**
 * What a list of workspace cards reads: the status plus whether it is known to be
 * out of date. `loading`, `revision`, branches and the log are deliberately not
 * part of it, so a read that is only starting up never wakes a card list.
 */
export interface GitCardStatus {
  data: GitStatus | null;
  error: string | null;
  stale: boolean;
}

export interface GitCommitParams {
  message: string;
  stageAll?: boolean;
  amend?: boolean;
}

export interface GitCheckoutParams {
  branch: string;
  create?: boolean;
  from?: string;
}

export interface StageResolvedResult {
  staged: string[];
  skipped: { path: string; reason: 'markers_remaining' | 'not_unmerged' | 'unreadable' }[];
}

/**
 * What a `retain`/`release` pair claims on the task. `counts` folds the line
 * counts claim (`retainCounts`) into the same holder, so the panel's first read
 * already asks for the counted status instead of spawning a plain one and a
 * counted upgrade in the same React commit.
 */
export interface GitRetainOptions {
  counts?: boolean;
}

export interface GitSnapshotStore {
  /**
   * Every change, snapshot or memory. Kept for callers that read both; a
   * component that only reads git data subscribes to `subscribeSnapshot` or
   * `subscribeTask`, so typing in a commit box never wakes it.
   */
  subscribe(listener: () => void): () => void;
  /**
   * Snapshot changes only: `status`, `branches`, `log`, `stale`, `revision` and
   * `forgetTask`. Memory updates never reach these listeners.
   */
  subscribeSnapshot(listener: () => void): () => void;
  /** One task's snapshot changes; another task's read never wakes the listener. */
  subscribeTask(taskId: string, listener: () => void): () => void;
  /** Memory changes only: `updateMemory` and `forgetTask`. */
  subscribeMemory(listener: () => void): () => void;
  /** The snapshot map; the reference changes only when a snapshot changes. */
  getState(): GitSnapshotMap;
  /** The snapshot of a task, `null` when the store never touched it. */
  getTask(taskId: string): GitSnapshot | null;
  /**
   * Card-view changes only: the task's `status.data`, `status.error` and
   * `stale`. A `loading` flip, a revision bump, a branch or log answer and a
   * memory write never reach these listeners.
   */
  subscribeCards(listener: () => void): () => void;
  /**
   * The card view of every task. The reference changes only when some task's
   * data, error or stale actually changed — an answer that reads the same as
   * the one before it keeps the previous card — so `useSyncExternalStore` skips
   * the render for everything else.
   */
  getCards(): Readonly<Record<string, GitCardStatus>>;
  /** Per-task memory; a stable empty value when the task has none yet. */
  getMemory(taskId: string): GitTaskMemory;
  updateMemory(taskId: string, patch: Partial<GitTaskMemory>): GitTaskMemory;
  /** Deleting a task's state: its snapshot, its memory and any pending reload. */
  forgetTask(taskId: string): void;
  /**
   * Marks one on-screen holder of the task. Several components read the same
   * task (the shell's badge and the panel); the task is visible while any of
   * them is mounted, so the first `retain` reads it and catches up on a reload
   * it missed, and the later ones only raise the count.
   */
  retain(taskId: string, options?: GitRetainOptions): void;
  /**
   * Drops one holder. An invalidation for a task nobody holds only marks it
   * stale; the read that shows it again refetches it.
   */
  release(taskId: string, options?: GitRetainOptions): void;
  /**
   * Marks one on-screen holder that needs the line counts. Only the `Source
   * Control` panel asks for them: counting reads extra numstat diffs, so the
   * header, the status bar and hidden tasks keep the cheap `git.status`. The
   * first holder upgrades the snapshot already on screen.
   */
  retainCounts(taskId: string): void;
  /** Drops one counts holder; the next read falls back to `git.status`. */
  releaseCounts(taskId: string): void;
  /**
   * The tasks the sidebar shows as cards. They are on screen but not focused:
   * a watcher event for one of them refreshes its status in the background,
   * throttled and never with the counted read, so a large list stays cheap.
   * The branch list still waits for a foreground `retain`.
   */
  setBackgroundTasks(taskIds: readonly string[]): void;
  /**
   * Asks for a slow, low-priority status refresh of the given cards: the same
   * throttled queue `setBackgroundTasks` feeds, used by the periodic fallback
   * that catches remote updates the watcher never saw. Foreground tasks and
   * tasks that already have a read in flight are skipped.
   */
  scheduleBackgroundRefresh(taskIds: readonly string[]): void;
  /**
   * Tasks whose removal is in flight. No read may run inside such a workspace:
   * a `git status` child keeps the folder handle on Windows and makes the
   * removal fail with `EBUSY`. A task that enters the set drops its snapshot and
   * stops every read; one that leaves it (a failed removal) is reloaded.
   */
  setRemovingTasks(taskIds: readonly string[]): void;
  /**
   * Reads the status of one task. A task whose panel holds the counts is read
   * with them; `counts: false` asks for the cheap read, which a guard that only
   * needs the file list uses instead of paying for numstat.
   */
  requestStatus(taskId: string, options?: { counts?: boolean }): Promise<void>;
  requestBranches(taskId: string): Promise<void>;
  requestLog(taskId: string, limit?: number): Promise<void>;
  /**
   * `git:changed` from main: the last snapshot stays readable as `stale` and
   * bursts in the same tick — or within the 50 ms debounce window — coalesce
   * into one reload for a visible task.
   */
  invalidate(taskId: string): void;
  stage(taskId: string, paths: string[]): Promise<GitStatus>;
  /** Stages only the resolved paths of a conflict batch and reports the skips. */
  stageResolved(taskId: string, paths: string[]): Promise<StageResolvedResult>;
  unstage(taskId: string, paths: string[]): Promise<GitStatus>;
  discard(
    taskId: string,
    paths: string[],
    /** Which side to drop; omitted keeps the whole-path discard. */
    side?: 'staged' | 'unstaged' | 'both',
  ): Promise<GitStatus>;
  commit(taskId: string, params: GitCommitParams): Promise<{ hash: string; summary: string }>;
  checkout(taskId: string, params: GitCheckoutParams): Promise<GitStatus>;
  dispose(): void;
}

/** Side of a change a discard drops; `both` resets the path entirely. */
export type DiscardSide = 'staged' | 'unstaged' | 'both';

/**
 * The optimistic change list after `git add`: every named path moves to the
 * index, so a click shows its result before git answers. The counters follow
 * the same move — the lines against `HEAD` are the ones the index now holds.
 */
export function optimisticStage(status: GitStatus, paths: readonly string[]): GitStatus {
  return patchStatusFiles(status, paths, stageFile);
}

/** The optimistic change list after unstaging: the index side becomes worktree. */
export function optimisticUnstage(status: GitStatus, paths: readonly string[]): GitStatus {
  return patchStatusFiles(status, paths, unstageFile);
}

/** The optimistic change list after a discard, for the side the user named. */
export function optimisticDiscard(
  status: GitStatus,
  paths: readonly string[],
  side: DiscardSide = 'both',
): GitStatus {
  return patchStatusFiles(status, paths, (file) => discardFile(file, side));
}

function patchStatusFiles(
  status: GitStatus,
  paths: readonly string[],
  patch: (file: GitFile) => GitFile | null,
): GitStatus {
  const wanted = new Set(paths);
  if (wanted.size === 0) return status;
  let dropped = 0;
  let changed = false;
  const files: GitFile[] = [];
  for (const file of status.files) {
    if (!wanted.has(file.path)) {
      files.push(file);
      continue;
    }
    const next = patch(file);
    if (next === file) {
      files.push(file);
      continue;
    }
    changed = true;
    if (next === null) {
      dropped += 1;
      continue;
    }
    files.push(next);
  }
  if (!changed) return status;
  return {
    ...status,
    files,
    // `totalFiles` counts changed entries, so only a dropped entry lowers it.
    ...(status.totalFiles === undefined
      ? {}
      : { totalFiles: Math.max(0, status.totalFiles - dropped) }),
  };
}

function stageFile(file: GitFile): GitFile {
  if (file.conflict || (file.staged && !file.unstaged)) return file;
  // A file the index already introduced stays an addition: git never reports an
  // `AM` path as `M `, because `HEAD` has no entry to compare it against.
  const indexLetter = file.indexStatus.trim();
  const letter =
    file.untracked || indexLetter === 'A' ? 'A' : file.worktreeStatus.trim() || indexLetter || 'M';
  const added = file.additions ?? file.unstagedAdditions;
  const deleted = file.deletions ?? file.unstagedDeletions;
  return {
    ...file,
    indexStatus: letter,
    worktreeStatus: ' ',
    staged: true,
    unstaged: false,
    untracked: false,
    untrackedDir: false,
    additions: added,
    deletions: deleted,
    stagedAdditions: added,
    stagedDeletions: deleted,
    unstagedAdditions: null,
    unstagedDeletions: null,
  };
}

function unstageFile(file: GitFile): GitFile {
  if (file.conflict || !file.staged) return file;
  // A staged rename or copy unstages into two entries, which a single row
  // cannot show: the answer, not a guess, draws that.
  if (file.oldPath !== null || file.indexStatus === 'R' || file.indexStatus === 'C') return file;
  // Undoing the index entry of a file this change set added leaves it
  // untracked, which is what `git restore --staged` produces.
  const added = file.indexStatus === 'A';
  const addedLines = file.additions ?? file.stagedAdditions;
  const deletedLines = file.deletions ?? file.stagedDeletions;
  return {
    ...file,
    indexStatus: added ? '?' : ' ',
    worktreeStatus: added ? '?' : file.indexStatus,
    staged: false,
    unstaged: true,
    untracked: added,
    stagedAdditions: null,
    stagedDeletions: null,
    unstagedAdditions: addedLines,
    unstagedDeletions: deletedLines,
  };
}

function discardFile(file: GitFile, side: DiscardSide): GitFile | null {
  // Git refuses to discard an unmerged path, so the row stays where it is.
  if (file.conflict) return file;
  // `staged` resets the path to `HEAD` exactly like `both`: the row leaves the
  // list either way.
  if (side === 'both' || side === 'staged') return null;
  // Without an index side there is nothing left to show: the path is clean.
  if (!file.staged) return null;
  return {
    ...file,
    worktreeStatus: ' ',
    unstaged: false,
    untracked: false,
    additions: file.stagedAdditions,
    deletions: file.stagedDeletions,
    unstagedAdditions: null,
    unstagedDeletions: null,
  };
}

/**
 * Keeps the line counters of the rows a cheap status answer left blank. A
 * mutation answers with `git status` alone so it stays one round trip, and a
 * guard read only needs the file list; the panel then keeps the numbers it
 * already showed instead of blanking them until the next counted read lands.
 *
 * A row carries its counters only when the answer reports the very same change:
 * the same porcelain letters, sides, untracked flag and source path. Anything
 * else is a different diff, and a number of the old one would be a lie; that
 * row waits for the counted read. The two conflict probe fields ride along for
 * an unchanged unmerged row, which has no counters of its own.
 */
export function carryCounts(previous: GitStatus, next: GitStatus): GitStatus {
  const before = new Map(previous.files.map((file) => [file.path, file]));
  let changed = false;
  const files = next.files.map((file) => {
    const prev = before.get(file.path);
    if (prev === undefined) return file;
    const merged = carryFileCounts(prev, file);
    if (merged !== file) changed = true;
    return merged;
  });
  // The `countsOmitted` notice comes from the counted read too: a cheap answer
  // knows nothing about it and must not clear the note under the list.
  const omitNotice = next.countsOmitted === undefined && previous.countsOmitted !== undefined;
  if (!changed && !omitNotice) return next;
  return {
    ...next,
    ...(changed ? { files } : {}),
    ...(omitNotice ? { countsOmitted: previous.countsOmitted } : {}),
  };
}

function hasCounters(file: GitFile): boolean {
  return (
    file.additions !== null ||
    file.deletions !== null ||
    file.stagedAdditions !== null ||
    file.stagedDeletions !== null ||
    file.unstagedAdditions !== null ||
    file.unstagedDeletions !== null
  );
}

function carryFileCounts(prev: GitFile, file: GitFile): GitFile {
  // A counted answer needs no help, and a different change is a different diff.
  if (hasCounters(file)) return file;
  if (
    prev.indexStatus !== file.indexStatus ||
    prev.worktreeStatus !== file.worktreeStatus ||
    prev.staged !== file.staged ||
    prev.unstaged !== file.unstaged ||
    prev.untracked !== file.untracked ||
    prev.oldPath !== file.oldPath ||
    prev.conflict !== file.conflict ||
    Boolean(prev.untrackedDir) !== Boolean(file.untrackedDir)
  ) {
    return file;
  }
  if (file.conflict) {
    // An unmerged row carries no counters: only the probe fields are missing.
    if (
      prev.conflictBlocks === file.conflictBlocks &&
      prev.conflictMarkersCleared === file.conflictMarkersCleared
    ) {
      return file;
    }
    return {
      ...file,
      conflictBlocks: prev.conflictBlocks,
      conflictMarkersCleared: prev.conflictMarkersCleared,
    };
  }
  return {
    ...file,
    additions: prev.additions,
    deletions: prev.deletions,
    stagedAdditions: prev.stagedAdditions,
    stagedDeletions: prev.stagedDeletions,
    unstagedAdditions: prev.unstagedAdditions,
    unstagedDeletions: prev.unstagedDeletions,
  };
}

function emptySnapshot(taskId: string): GitSnapshot {
  return {
    taskId,
    revision: 0,
    stale: false,
    status: { data: null, loading: false, error: null },
    branches: { data: null, loading: false, error: null },
    log: { data: null, loading: false, error: null },
  };
}

/**
 * Structural equality of two JSON-shaped values. A status answer is a fresh
 * object on every read, so a card that reads the same as the one before it must
 * not look like news to the list that shows it.
 */
function sameJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sameJson(left[index], right[index])) return false;
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  if (leftKeys.length !== Object.keys(rightRecord).length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightRecord, key)) return false;
    if (!sameJson(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

/**
 * One `git.status` snapshot per task for the whole renderer.
 *
 * Every read of the status is tagged with a per-task revision; an answer is
 * applied only if that revision is still current, so a late answer for an older
 * request — or for another task — can never be written into state. Mutations
 * capture the revision they started with, so a mutation that began before an
 * invalidation loses to the newer snapshot. Branches and the log are separate
 * slices: their failures never touch the status and the status never blanks
 * them.
 *
 * Visibility is counted rather than flagged: the header badge and the `Source
 * Control` panel watch the same task, so closing the panel must not freeze the
 * refreshes the shell still needs. The sidebar cards are watched too, but as
 * background tasks: a debounced, concurrency-limited status read that never
 * asks for the counts and never reloads the branch list.
 *
 * Snapshots and memory are separate slices with separate listeners: a keystroke
 * in the commit box or in the change filter must not look like new git data to
 * the sidebar, the header, the diff or the files panel.
 */
export function createGitSnapshotStore(deps: GitSnapshotDeps): GitSnapshotStore {
  let state: GitSnapshotMap = {};
  /** The card view of the snapshot map, replaced only when a card really changed. */
  let cards: Readonly<Record<string, GitCardStatus>> = {};
  /** Every change, snapshots and memory: the backward-compatible surface. */
  const listeners = new Set<() => void>();
  /** Card-view changes only; loading flips and other slices never wake these. */
  const cardListeners = new Set<() => void>();
  /** Snapshot changes only; memory updates never wake these. */
  const snapshotListeners = new Set<() => void>();
  /** Memory changes only; a status read never wakes these. */
  const memoryListeners = new Set<() => void>();
  /** Per-task snapshot listeners, so one task's read cannot wake another's UI. */
  const taskListeners = new Map<string, Set<() => void>>();
  /**
   * Per-task UI memory, beside the snapshot map and never inside it: replacing
   * a snapshot object on every keystroke would re-render every reader of it.
   */
  const memories = new Map<string, GitTaskMemory>();
  /** Tasks on screen and how many holders each has; only these refetch. */
  const visible = new Map<string, number>();
  /**
   * Holders that need line counts, counted like `visible`: the panel is the
   * only one, so the cheap read comes back as soon as it unmounts.
   */
  const countsVisible = new Map<string, number>();

  function isVisible(taskId: string): boolean {
    return (visible.get(taskId) ?? 0) > 0;
  }

  function hasCountsHolder(taskId: string): boolean {
    return (countsVisible.get(taskId) ?? 0) > 0;
  }

  /** True while the task's workspace is being removed. */
  function isRemoving(taskId: string): boolean {
    return removingTasks.has(taskId);
  }

  /** Invalidations that arrived while the task was hidden, coalesced. */
  const pendingReload = new Set<string>();
  /** The same burst, for the branch list: it has its own slice and its own read. */
  const pendingBranches = new Set<string>();
  /**
   * Status reads in flight per task, keyed by read id and valued by whether
   * that read asked for the counts. A `git status` on 61k files takes seconds,
   * so a watcher burst that arrives meanwhile must queue one follow-up instead
   * of stacking another process.
   *
   * The id map is exact where a per-task counter is not: two reads can overlap
   * (a plain one, then the panel's counted upgrade), they finish in any order,
   * and a task can be forgotten and read again while an old answer is still
   * out. A counter decremented by an answer that no longer owns the entry would
   * report the wrong number of live reads.
   */
  const inFlightStatus = new Map<string, Map<number, boolean>>();
  /** Ids of status reads, so an answer settles exactly the read it belongs to. */
  let statusReadId = 0;
  /** The promise of each read in flight, so a caller can wait for its answer. */
  const readPromises = new Map<number, Promise<void>>();
  /**
   * The last status git itself confirmed per task: a read answer or a mutation's
   * own answer, never an optimistic guess. A rejected mutation restores it, so a
   * refused state leaves the screen even when another guess or an invalidation
   * sits on top of it.
   */
  const confirmed = new Map<string, GitStatus>();
  /** Tasks invalidated while a status read for them was still in flight. */
  const queuedReload = new Set<string>();
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set by `dispose`: an answer that lands later must not start a new read. */
  let disposed = false;

  /**
   * The cards the sidebar lists. They are on screen but nobody focuses them, so
   * they are watched at a lower priority than a `retain`ed task: status only,
   * debounced and limited to `BACKGROUND_CONCURRENCY` reads at a time.
   */
  const backgroundTasks = new Set<string>();
  /** Background refreshes waiting for a free slot. */
  const backgroundQueue = new Set<string>();
  /** Background reads running now; the queue waits while these fill the cap. */
  const backgroundInFlight = new Set<string>();
  const backgroundDebounceMs = deps.backgroundReloadDebounceMs ?? BACKGROUND_RELOAD_DEBOUNCE_MS;
  let backgroundTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Tasks whose removal is in flight. Nothing may run inside such a workspace:
   * a git child keeps the folder handle on Windows and the removal fails with
   * `EBUSY`, so every read of these ids is skipped until the removal settles.
   */
  const removingTasks = new Set<string>();

  /** The backward-compatible `subscribe` surface: every change, both slices. */
  function emitAll(): void {
    for (const listener of listeners) listener();
  }

  /** Snapshot-only listeners, global and for this one task. */
  function emitSnapshotListeners(taskId: string): void {
    for (const listener of snapshotListeners) listener();
    const perTask = taskListeners.get(taskId);
    if (perTask) for (const listener of perTask) listener();
  }

  function emitSnapshot(taskId: string): void {
    emitAll();
    emitSnapshotListeners(taskId);
  }

  function cardOf(entry: GitSnapshot): GitCardStatus {
    return { data: entry.status.data, error: entry.status.error, stale: entry.stale };
  }

  function sameCard(left: GitCardStatus | undefined, right: GitCardStatus): boolean {
    return (
      left !== undefined &&
      sameJson(left.data, right.data) &&
      Object.is(left.error, right.error) &&
      Object.is(left.stale, right.stale)
    );
  }

  function emitCard(): void {
    for (const listener of cardListeners) listener();
  }

  /**
   * Keeps the card view in step with the status slice: `null` drops the task.
   * Only a change to the data, the error or the stale flag replaces the map, so
   * a `loading` flip, a branch/log answer or a status that reads the same as the
   * one before it never wakes a card list.
   */
  function publishCard(taskId: string, entry: GitSnapshot | null): void {
    if (entry === null) {
      if (cards[taskId] === undefined) return;
      const next: Record<string, GitCardStatus> = { ...cards };
      delete next[taskId];
      cards = next;
      emitCard();
      return;
    }
    const next = cardOf(entry);
    if (sameCard(cards[taskId], next)) return;
    cards = { ...cards, [taskId]: next };
    emitCard();
  }

  /** Memory-only listeners; a snapshot read never wakes them. */
  function emitMemoryListeners(): void {
    for (const listener of memoryListeners) listener();
  }

  function emitMemory(): void {
    emitAll();
    emitMemoryListeners();
  }

  /** True while a status read for the task already asks for the counts. */
  function hasCountedRead(taskId: string): boolean {
    const reads = inFlightStatus.get(taskId);
    if (!reads) return false;
    for (const counted of reads.values()) if (counted) return true;
    return false;
  }

  /** The answer of the counted read in flight for a task, or null when none is. */
  function pendingCountedRead(taskId: string): Promise<void> | null {
    const reads = inFlightStatus.get(taskId);
    if (!reads) return null;
    for (const [readId, counted] of reads) {
      if (!counted) continue;
      const promise = readPromises.get(readId);
      if (promise !== undefined) return promise;
    }
    return null;
  }

  /** Registers a status read so an invalidation can queue behind it. */
  function beginStatusRead(taskId: string, counted: boolean): number {
    statusReadId += 1;
    let reads = inFlightStatus.get(taskId);
    if (!reads) {
      reads = new Map();
      inFlightStatus.set(taskId, reads);
    }
    reads.set(statusReadId, counted);
    return statusReadId;
  }

  /**
   * Settles exactly the read that answers, and once the last read of the task is
   * gone runs the single follow-up an invalidation queued while it ran.
   */
  function endStatusRead(taskId: string, readId: number): void {
    if (disposed) return;
    const reads = inFlightStatus.get(taskId);
    if (!reads) return;
    // A forgotten task drops its reads: an old answer must not settle a newer
    // one, nor report an empty set for a task that is being read again.
    if (!reads.delete(readId)) return;
    if (reads.size > 0) return;
    inFlightStatus.delete(taskId);
    if (queuedReload.delete(taskId)) {
      if (isVisible(taskId)) void requestStatus(taskId);
      else {
        pendingReload.add(taskId);
        // A card of the sidebar was invalidated while its read was still out:
        // the follow-up it queued belongs to the background queue, not to a
        // click that may never come.
        if (backgroundTasks.has(taskId)) scheduleBackgroundFlush();
      }
      return;
    }
    // A background card invalidated during this read kept its reload in
    // `pendingReload` because the background flush found the read in flight:
    // take it now, as the last read of the task is gone.
    if (!isVisible(taskId) && pendingReload.has(taskId) && backgroundTasks.has(taskId)) {
      scheduleBackgroundFlush();
    }
  }

  function entryOf(taskId: string): GitSnapshot | null {
    return state[taskId] ?? null;
  }

  function write(taskId: string, next: (entry: GitSnapshot) => GitSnapshot): GitSnapshot {
    const entry = next(entryOf(taskId) ?? emptySnapshot(taskId));
    state = { ...state, [taskId]: entry };
    publishCard(taskId, entry);
    emitSnapshot(taskId);
    return entry;
  }

  function currentRevision(taskId: string): number {
    return entryOf(taskId)?.revision ?? 0;
  }

  /**
   * The revision a mutation starts under. A mutation that runs before the first
   * status read still materializes the entry, so its own answer has a snapshot
   * to land in and an invalidation that arrives meanwhile still wins.
   */
  function beginMutation(taskId: string): number {
    if (!entryOf(taskId)) write(taskId, (entry) => entry);
    return currentRevision(taskId);
  }

  /** True while the answer belongs to the newest request for that task. */
  function isCurrent(taskId: string, revision: number): boolean {
    const entry = entryOf(taskId);
    return entry !== null && entry.revision === revision;
  }

  async function requestStatus(taskId: string, options?: { counts?: boolean }): Promise<void> {
    // A removal owns the workspace: a status child there keeps the folder busy
    // on Windows and the removal loses its race against `rmdir`.
    if (isRemoving(taskId)) return;
    // A caller that asked for the cheap read only needs the file list; a counted
    // read already in flight proves it with fewer processes, so wait for that
    // answer instead of superseding it with a plain one.
    if (options?.counts === false) {
      const pending = pendingCountedRead(taskId);
      if (pending !== null) {
        await pending;
        return;
      }
    }
    pendingReload.delete(taskId);
    // The revision is bumped before the request: whoever invalidates or mutates
    // meanwhile wins, and this answer is dropped.
    const revision = write(taskId, (entry) => ({
      ...entry,
      revision: entry.revision + 1,
      status: { ...entry.status, loading: true, error: null },
    })).revision;
    // The counts are only asked for while a holder needs them, and a caller may
    // ask for the cheap read on purpose. The answer is the same shape, so the
    // snapshot stays interchangeable.
    const counted = options?.counts === false ? false : hasCountsHolder(taskId);
    const readId = beginStatusRead(taskId, counted);
    let settle: () => void = () => undefined;
    readPromises.set(
      readId,
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    try {
      const status = counted
        ? await deps.invoke('git.statusWithCounts', { taskId })
        : await deps.invoke('git.status', { taskId });
      if (!isCurrent(taskId, revision)) return;
      let answer: GitStatus | null = null;
      write(taskId, (entry) => {
        // A cheap read leaves every counter blank: the numbers already on
        // screen stay for the rows that did not change.
        const data =
          counted || entry.status.data === null ? status : carryCounts(entry.status.data, status);
        answer = data;
        return { ...entry, stale: false, status: { data, loading: false, error: null } };
      });
      if (answer !== null) confirmed.set(taskId, answer);
    } catch (error) {
      // A failed read keeps the previous data and only reports itself: the
      // branches and the log are separate slices.
      if (!isCurrent(taskId, revision)) return;
      write(taskId, (entry) => ({
        ...entry,
        status: { ...entry.status, loading: false, error: errorMessage(error) },
      }));
    } finally {
      readPromises.delete(readId);
      endStatusRead(taskId, readId);
      settle();
    }
  }

  async function requestBranches(taskId: string): Promise<void> {
    if (isRemoving(taskId)) return;
    write(taskId, (entry) => ({
      ...entry,
      branches: { ...entry.branches, loading: true, error: null },
    }));
    try {
      const branches = await deps.invoke('git.branches', { taskId });
      // The task was forgotten meanwhile: a late answer must not resurrect it.
      if (!entryOf(taskId)) return;
      write(taskId, (entry) => ({
        ...entry,
        branches: { data: branches, loading: false, error: null },
      }));
    } catch (error) {
      if (!entryOf(taskId)) return;
      write(taskId, (entry) => ({
        ...entry,
        branches: { ...entry.branches, loading: false, error: errorMessage(error) },
      }));
    }
  }

  async function requestLog(taskId: string, limit = 5): Promise<void> {
    if (isRemoving(taskId)) return;
    write(taskId, (entry) => ({
      ...entry,
      log: { ...entry.log, loading: true, error: null },
    }));
    try {
      const log = await deps.invoke('git.log', { taskId, limit });
      if (!entryOf(taskId)) return;
      write(taskId, (entry) => ({ ...entry, log: { data: log, loading: false, error: null } }));
    } catch (error) {
      if (!entryOf(taskId)) return;
      write(taskId, (entry) => ({
        ...entry,
        log: { ...entry.log, loading: false, error: errorMessage(error) },
      }));
    }
  }

  /**
   * A mutation's own status answer, applied only under the revision it started
   * with. Applying it bumps the revision again, so a status read that was in
   * flight when the mutation finished cannot overwrite the newer result.
   *
   * `guess` is the optimistic patch written when the mutation started: a rejected
   * mutation restores the last status git confirmed, so the list never keeps a
   * state git refused — not even when a second guess or an invalidation landed on
   * top of it meanwhile — and a successful one keeps the counters of the rows it
   * moved.
   */
  async function mutated(
    taskId: string,
    startedRevision: number,
    run: () => Promise<GitStatus>,
    guess: { previous: GitStatus; next: GitStatus; revision: number } | null = null,
  ): Promise<GitStatus> {
    let status: GitStatus;
    try {
      status = await run();
    } catch (error) {
      const truth = confirmed.get(taskId) ?? null;
      const entry = entryOf(taskId);
      if (truth !== null && entry !== null && entry.status.data !== truth) {
        write(taskId, (current) => ({
          ...current,
          status: { ...current.status, data: truth },
        }));
      }
      throw error;
    }
    if (!isCurrent(taskId, startedRevision)) return status;
    // The mutation answers with the cheap read. Only a mutation that carried an
    // optimistic patch has counters of its own to put back; every other one
    // (`checkout`, a conflict batch) may describe a different tree, so its
    // rows wait for the counted read rather than inherit the old numbers.
    const current = entryOf(taskId)?.status.data ?? null;
    const data = guess !== null && current !== null ? carryCounts(current, status) : status;
    write(taskId, (entry) => ({
      ...entry,
      revision: entry.revision + 1,
      stale: false,
      status: { data, loading: false, error: null },
    }));
    confirmed.set(taskId, data);
    return status;
  }

  /**
   * Writes an optimistic status patch under its own revision: a status read that
   * started before the click is dropped, the mutation's answer lands under this
   * revision, and an invalidation that arrives meanwhile still wins over both.
   */
  function applyOptimistic(
    taskId: string,
    patch: (status: GitStatus) => GitStatus,
  ): { previous: GitStatus; next: GitStatus; revision: number } | null {
    const previous = entryOf(taskId)?.status.data ?? null;
    if (previous === null) return null;
    const next = patch(previous);
    if (next === previous) return null;
    const revision = write(taskId, (entry) => ({
      ...entry,
      revision: entry.revision + 1,
      status: { ...entry.status, data: next },
    })).revision;
    return { previous, next, revision };
  }

  /**
   * The revision a mutation runs under: the optimistic patch's own revision when
   * one was written, so the answer is still current and a read from before the
   * click cannot overwrite the guess.
   */
  function mutationRevision(started: number, guess: { revision: number } | null): number {
    return guess?.revision ?? started;
  }

  async function requestAfterMutation<T>(taskId: string, run: () => Promise<T>): Promise<T> {
    const result = await run();
    // The answer carries no status (commit, push-like operations), so any read
    // that started before it is out of date.
    write(taskId, (entry) => ({ ...entry, revision: entry.revision + 1 }));
    await requestStatus(taskId);
    return result;
  }

  /**
   * Reads again the slices an invalidation found in use: the status always, and
   * the branch list when it was ever asked for — an external `git checkout -b`
   * moves the branch the head names, and the status alone never carries the
   * branch list. A first read that failed counts as asked for, so the list is
   * retried instead of staying broken until the panel is remounted. A task
   * whose branches were never loaded must not start loading them because a
   * watcher event happened.
   */
  function reloadSlices(taskId: string, slices: { status: boolean; branches: boolean }): void {
    if (slices.status) reloadStatus(taskId);
    const branches = entryOf(taskId)?.branches;
    if (slices.branches && (branches?.data != null || branches?.error != null)) {
      void requestBranches(taskId);
    }
  }

  /** True while any status read for the task is still out. */
  function hasStatusRead(taskId: string): boolean {
    return (inFlightStatus.get(taskId)?.size ?? 0) > 0;
  }

  /**
   * One status read for an invalidation. A read already in flight covers it as
   * long as it asks for at least as much — a counted read covers a plain one,
   * and a plain read covers a plain one while nobody needs the counts — so the
   * burst queues a single follow-up instead of stacking a second `git status`.
   * An uncounted read never covers a task whose panel now needs the counts.
   */
  function reloadStatus(taskId: string): void {
    if (hasStatusRead(taskId) && (hasCountedRead(taskId) || !hasCountsHolder(taskId))) {
      queuedReload.add(taskId);
      return;
    }
    void requestStatus(taskId);
  }

  /**
   * A burst of `git:changed` is coalesced into one read per slice. The two
   * intents stay separate, because another reader can take the status read in
   * between — the panel's manual refresh asks for the status directly — and the
   * branch list must still be refreshed by the invalidation that asked for it.
   */
  function flushReloads(): void {
    reloadTimer = null;
    const statuses = [...pendingReload];
    const branchLists = [...pendingBranches];
    pendingReload.clear();
    pendingBranches.clear();
    for (const taskId of new Set([...statuses, ...branchLists])) {
      if (!isVisible(taskId)) {
        // Hidden panels do not refetch; the read that shows the task reloads it.
        // Only a status intent that is still waiting is kept: a background card
        // may already have taken it, and re-adding it would read it twice.
        if (statuses.includes(taskId)) pendingReload.add(taskId);
        pendingBranches.add(taskId);
        // A card released between the invalidation and this flush is still in
        // the sidebar: it catches up in the background instead of waiting for
        // a click.
        if (pendingReload.has(taskId) && backgroundTasks.has(taskId)) scheduleBackgroundFlush();
        continue;
      }
      reloadSlices(taskId, {
        status: statuses.includes(taskId),
        branches: branchLists.includes(taskId),
      });
    }
  }

  /**
   * Queues one card for the low-priority status read. A card that is focused,
   * counted, or already being read is left alone: the foreground read owns it.
   */
  function enqueueBackground(taskId: string): void {
    if (isRemoving(taskId)) return;
    if (!backgroundTasks.has(taskId)) return;
    if (isVisible(taskId) || hasCountsHolder(taskId)) return;
    if (hasStatusRead(taskId)) return;
    backgroundQueue.add(taskId);
  }

  /**
   * Drains the queue up to the concurrency cap. Each finished read calls this
   * again, so the remaining cards follow one after another instead of all at
   * once: a large project never floods the main process with `git status`.
   */
  function pumpBackground(): void {
    if (disposed) return;
    for (const taskId of [...backgroundQueue]) {
      if (backgroundInFlight.size >= BACKGROUND_CONCURRENCY) return;
      // Dropped from the queue either way: a skipped card is re-queued by the
      // next invalidation or the next `setBackgroundTasks`.
      backgroundQueue.delete(taskId);
      if (!backgroundTasks.has(taskId)) continue;
      if (isVisible(taskId) || hasCountsHolder(taskId)) continue;
      if (hasStatusRead(taskId)) continue;
      void runBackgroundStatus(taskId);
    }
  }

  async function runBackgroundStatus(taskId: string): Promise<void> {
    backgroundInFlight.add(taskId);
    try {
      // The cheap read only: a background card shows counters, not diffs.
      await requestStatus(taskId);
    } finally {
      backgroundInFlight.delete(taskId);
      // A disposed store never starts another read, however late this answer is.
      if (!disposed) pumpBackground();
    }
  }

  function scheduleBackgroundFlush(): void {
    if (disposed || backgroundTimer !== null) return;
    backgroundTimer = setTimeout(flushBackground, backgroundDebounceMs);
  }

  /**
   * Runs after the debounce: every card still waiting for a reload gets one
   * status read. The branch list stays pending, because only a foreground
   * `retain` needs it.
   */
  function flushBackground(): void {
    backgroundTimer = null;
    if (disposed) return;
    for (const taskId of [...pendingReload]) {
      if (backgroundTasks.has(taskId)) enqueueBackground(taskId);
    }
    pumpBackground();
  }

  /**
   * Drops what the store holds for a task whose workspace is going away: the
   * snapshot stops being shown and nothing queued for it can start a read.
   */
  function dropSnapshot(taskId: string): void {
    pendingReload.delete(taskId);
    pendingBranches.delete(taskId);
    queuedReload.delete(taskId);
    confirmed.delete(taskId);
    backgroundTasks.delete(taskId);
    backgroundQueue.delete(taskId);
    if (entryOf(taskId) === null) return;
    const next: Record<string, GitSnapshot> = { ...state };
    delete next[taskId];
    state = next;
    publishCard(taskId, null);
    emitSnapshot(taskId);
  }

  function invalidate(taskId: string): void {
    // A removal in flight is not a change to reload: the task is leaving.
    if (isRemoving(taskId)) return;
    if (entryOf(taskId)) {
      write(taskId, (entry) => ({
        ...entry,
        revision: entry.revision + 1,
        // Keep showing the last snapshot, named as stale until the reload lands.
        stale: entry.status.data !== null ? true : entry.stale,
      }));
    }
    pendingReload.add(taskId);
    pendingBranches.add(taskId);
    // A card in the sidebar is on screen but not focused: it catches up on its
    // own, slowly, instead of waiting for the user to click it.
    if (!isVisible(taskId) && backgroundTasks.has(taskId)) scheduleBackgroundFlush();
    if (reloadTimer !== null) return;
    reloadTimer = setTimeout(flushReloads, 50);
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeSnapshot(listener) {
      snapshotListeners.add(listener);
      return () => {
        snapshotListeners.delete(listener);
      };
    },
    subscribeTask(taskId, listener) {
      let perTask = taskListeners.get(taskId);
      if (!perTask) {
        perTask = new Set();
        taskListeners.set(taskId, perTask);
      }
      perTask.add(listener);
      return () => {
        const current = taskListeners.get(taskId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) taskListeners.delete(taskId);
      };
    },
    subscribeMemory(listener) {
      memoryListeners.add(listener);
      return () => {
        memoryListeners.delete(listener);
      };
    },
    subscribeCards(listener) {
      cardListeners.add(listener);
      return () => {
        cardListeners.delete(listener);
      };
    },
    getState() {
      return state;
    },
    getTask(taskId) {
      return entryOf(taskId);
    },
    getCards() {
      return cards;
    },
    getMemory(taskId) {
      return memories.get(taskId) ?? EMPTY_GIT_MEMORY;
    },
    updateMemory(taskId, patch) {
      const memory = { ...(memories.get(taskId) ?? EMPTY_GIT_MEMORY), ...patch };
      memories.set(taskId, memory);
      // Memory only: the snapshot map keeps its reference, so a keystroke does
      // not re-render a single `useGitSnapshot` or `getState` reader.
      emitMemory();
      return memory;
    },
    forgetTask(taskId) {
      pendingReload.delete(taskId);
      pendingBranches.delete(taskId);
      queuedReload.delete(taskId);
      inFlightStatus.delete(taskId);
      confirmed.delete(taskId);
      backgroundTasks.delete(taskId);
      backgroundQueue.delete(taskId);
      visible.delete(taskId);
      countsVisible.delete(taskId);
      const hadSnapshot = entryOf(taskId) !== null;
      const hadMemory = memories.delete(taskId);
      if (!hadSnapshot && !hadMemory) return;
      if (hadSnapshot) {
        const next: Record<string, GitSnapshot> = { ...state };
        delete next[taskId];
        state = next;
      }
      // One change for `subscribe`, and only the slice that really changed:
      // forgetting a task that only had a draft must not look like git data.
      emitAll();
      if (hadSnapshot) {
        publishCard(taskId, null);
        emitSnapshotListeners(taskId);
      }
      if (hadMemory) emitMemoryListeners();
    },
    retain(taskId, options) {
      const prevHolders = visible.get(taskId) ?? 0;
      const prevCounts = countsVisible.get(taskId) ?? 0;
      visible.set(taskId, prevHolders + 1);
      // The counts claim is taken in the same step: the read started below
      // already sees the holder and asks for `git.statusWithCounts` at once,
      // so a newly selected task never spawns a plain and a counted read.
      if (options?.counts) countsVisible.set(taskId, prevCounts + 1);
      // Counts joining a task that already has a snapshot upgrade the read the
      // same way `retainCounts` does; a counted read already in flight covers
      // it. This is also the case for the panel being the first visible holder
      // of a task a sidebar card already read cheaply in the background.
      const claimsCounts = options?.counts === true && prevCounts === 0 && !hasCountedRead(taskId);
      // A second holder must not start a second read: the task is already on
      // screen, so it is loaded and caught up.
      if (prevHolders > 0) {
        if (claimsCounts) void requestStatus(taskId);
        return;
      }
      // Reading a task loads it, and a reload missed while it was hidden
      // happens now instead of while the panel was off screen. Revision 0
      // means no status was ever requested for it.
      const missed = pendingReload.delete(taskId);
      const missedBranches = pendingBranches.delete(taskId);
      reloadSlices(taskId, {
        status: missed || currentRevision(taskId) === 0 || claimsCounts,
        branches: missedBranches,
      });
    },
    release(taskId, options) {
      if (options?.counts) {
        const countsHolders = countsVisible.get(taskId) ?? 0;
        if (countsHolders > 1) countsVisible.set(taskId, countsHolders - 1);
        else if (countsHolders === 1) countsVisible.delete(taskId);
      }
      const holders = visible.get(taskId) ?? 0;
      if (holders <= 0) return;
      if (holders > 1) {
        visible.set(taskId, holders - 1);
        return;
      }
      // The last holder is gone: invalidations are deferred, unchanged.
      visible.delete(taskId);
    },
    retainCounts(taskId) {
      const holders = countsVisible.get(taskId) ?? 0;
      countsVisible.set(taskId, holders + 1);
      if (holders > 0) return;
      // The first counts holder upgrades the snapshot already on screen: the
      // revision bump drops a plain answer still in flight, so the counted one
      // wins. A read that already asks for the counts needs no second one.
      if (hasCountedRead(taskId)) return;
      void requestStatus(taskId);
    },
    releaseCounts(taskId) {
      const holders = countsVisible.get(taskId) ?? 0;
      if (holders <= 0) return;
      if (holders > 1) {
        countsVisible.set(taskId, holders - 1);
        return;
      }
      // The last counts holder is gone: the next read is the cheap one again.
      countsVisible.delete(taskId);
    },
    setBackgroundTasks(taskIds) {
      backgroundTasks.clear();
      for (const taskId of taskIds) {
        if (isRemoving(taskId)) continue;
        backgroundTasks.add(taskId);
      }
      // A card that scrolled out of the list, or a closed panel, must not keep
      // fetching: only the tasks still listed stay in the queue.
      for (const taskId of [...backgroundQueue]) {
        if (!backgroundTasks.has(taskId)) backgroundQueue.delete(taskId);
      }
      // A card that was invalidated while it was hidden or before it entered
      // the list has a reload waiting: it is caught up in the background too.
      for (const taskId of pendingReload) {
        if (backgroundTasks.has(taskId)) enqueueBackground(taskId);
      }
      if (backgroundQueue.size > 0) scheduleBackgroundFlush();
    },
    scheduleBackgroundRefresh(taskIds) {
      for (const taskId of taskIds) enqueueBackground(taskId);
      if (backgroundQueue.size > 0) scheduleBackgroundFlush();
    },
    setRemovingTasks(taskIds) {
      const next = new Set(taskIds);
      for (const taskId of [...removingTasks]) {
        if (next.has(taskId)) continue;
        removingTasks.delete(taskId);
        // A removal that failed kept the workspace: the snapshot it dropped
        // comes back with the next read.
        invalidate(taskId);
      }
      for (const taskId of next) {
        if (removingTasks.has(taskId)) continue;
        removingTasks.add(taskId);
        dropSnapshot(taskId);
      }
    },
    requestStatus,
    requestBranches,
    requestLog,
    invalidate,
    stage(taskId, paths) {
      const started = beginMutation(taskId);
      const guess = applyOptimistic(taskId, (current) => optimisticStage(current, paths));
      return mutated(
        taskId,
        mutationRevision(started, guess),
        () => deps.invoke('git.stage', { taskId, paths }),
        guess,
      );
    },
    async stageResolved(taskId, paths) {
      const started = beginMutation(taskId);
      let answer: StageResolvedResult = { staged: [], skipped: [] };
      await mutated(taskId, started, async () => {
        const result = await deps.invoke('git.conflict.stageResolved', { taskId, paths });
        answer = { staged: result.staged, skipped: result.skipped };
        return result.status;
      });
      return answer;
    },
    unstage(taskId, paths) {
      const started = beginMutation(taskId);
      const guess = applyOptimistic(taskId, (current) => optimisticUnstage(current, paths));
      return mutated(
        taskId,
        mutationRevision(started, guess),
        () => deps.invoke('git.unstage', { taskId, paths }),
        guess,
      );
    },
    discard(taskId, paths, side) {
      const started = beginMutation(taskId);
      const guess = applyOptimistic(taskId, (current) =>
        optimisticDiscard(current, paths, side ?? 'both'),
      );
      return mutated(
        taskId,
        mutationRevision(started, guess),
        () => deps.invoke('git.discard', { taskId, paths, ...(side ? { side } : {}) }),
        guess,
      );
    },
    commit(taskId, params) {
      return requestAfterMutation(taskId, () =>
        deps.invoke('git.commit', {
          taskId,
          message: params.message,
          stageAll: params.stageAll,
          amend: params.amend,
        }),
      );
    },
    checkout(taskId, params) {
      const started = beginMutation(taskId);
      return mutated(taskId, started, () =>
        deps.invoke('git.checkout', {
          taskId,
          branch: params.branch,
          create: params.create,
          from: params.from,
        }),
      );
    },
    dispose() {
      // An answer that is still out must not start a read for a disposed store.
      disposed = true;
      if (reloadTimer !== null) clearTimeout(reloadTimer);
      reloadTimer = null;
      if (backgroundTimer !== null) clearTimeout(backgroundTimer);
      backgroundTimer = null;
      pendingReload.clear();
      pendingBranches.clear();
      queuedReload.clear();
      inFlightStatus.clear();
      readPromises.clear();
      confirmed.clear();
      backgroundTasks.clear();
      backgroundQueue.clear();
      backgroundInFlight.clear();
      visible.clear();
      countsVisible.clear();
      removingTasks.clear();
      memories.clear();
      listeners.clear();
      snapshotListeners.clear();
      cardListeners.clear();
      memoryListeners.clear();
      taskListeners.clear();
    },
  };
}
