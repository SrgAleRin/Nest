import type {
  CommentView,
  DiffMode,
  GitBranchDiffFileContent,
  GitBranchDiffSummary,
  GitCommitDiff,
  GitCommitSummary,
  GitCompareDiff,
  GitDiff,
} from '@nest/shared';

/** One working diff and the notes drawn on it, tagged with the refresh it came from. */
export interface WorkingDiffCacheEntry {
  version: number;
  diff: GitDiff;
  comments: CommentView[];
}

/** Size limits of the caches; tests lower them to exercise eviction. */
export interface DiffCacheOptions {
  maxWorkingEntries?: number;
  maxCommitSummaries?: number;
  maxCommitDiffs?: number;
  maxCompareDiffs?: number;
  maxBranchDiffSummaries?: number;
  maxBranchDiffFiles?: number;
}

/**
 * In-memory LRU cache of the diffs the Diff panel shows.
 *
 * Working and compare diffs depend on refs and on the index, so they are
 * versioned by the panel's `refreshKey`: a read with another version misses and
 * drops the stale entry. Commit summaries and commit diffs are keyed by the
 * full commit hash, which is content-addressed, so they stay valid across
 * refreshes and are only dropped when the whole task goes away. Branch diff
 * entries depend on the base, the commit and the working tree, so they are
 * versioned like the compare diffs.
 */
export interface DiffCache {
  /** The cached working diff and notes, only when they belong to `version`. */
  getWorking(
    taskId: string,
    mode: DiffMode,
    path: string | null,
    version: number,
  ): { diff: GitDiff; comments: CommentView[] } | null;
  setWorking(
    taskId: string,
    mode: DiffMode,
    path: string | null,
    version: number,
    value: { diff: GitDiff; comments: CommentView[] },
  ): void;
  /** Keeps the cached diffs while adding, editing, resolving or deleting a note. */
  updateWorkingComments(taskId: string, updater: (comments: CommentView[]) => CommentView[]): void;
  /** Working and compare entries go stale when branches or refs move. */
  invalidateTask(taskId: string): void;
  /** Drops every entry of a removed or archived task. */
  clearTask(taskId: string): void;
  getCommitSummary(taskId: string, hash: string): GitCommitSummary | null;
  setCommitSummary(taskId: string, hash: string, summary: GitCommitSummary): void;
  getCommitDiff(
    taskId: string,
    hash: string,
    path: string | null,
    oldPath: string | null,
  ): GitCommitDiff | null;
  setCommitDiff(
    taskId: string,
    hash: string,
    path: string | null,
    oldPath: string | null,
    diff: GitCommitDiff,
  ): void;
  getCompareDiff(
    taskId: string,
    base: string,
    head: string,
    path: string | null,
    version: number,
  ): GitCompareDiff | null;
  setCompareDiff(
    taskId: string,
    base: string,
    head: string,
    path: string | null,
    version: number,
    diff: GitCompareDiff,
  ): void;
  /**
   * The branch diff summary of one task, base and commit. `base` and
   * `commitHash` are null for the auto-detected base and the whole branch work.
   */
  getBranchDiffSummary(
    taskId: string,
    base: string | null,
    commitHash: string | null,
    version: number,
  ): GitBranchDiffSummary | null;
  setBranchDiffSummary(
    taskId: string,
    base: string | null,
    commitHash: string | null,
    version: number,
    summary: GitBranchDiffSummary,
  ): void;
  /** Both sides of one branch diff file, for the read-only diff editor. */
  getBranchDiffFile(
    taskId: string,
    base: string | null,
    path: string,
    oldPath: string | null,
    commitHash: string | null,
    version: number,
  ): GitBranchDiffFileContent | null;
  setBranchDiffFile(
    taskId: string,
    base: string | null,
    path: string,
    oldPath: string | null,
    commitHash: string | null,
    version: number,
    content: GitBranchDiffFileContent,
  ): void;
  /** Drops every entry of every task; meant for tests. */
  clear(): void;
}

const DEFAULT_MAX_WORKING_ENTRIES = 40;
const DEFAULT_MAX_COMMIT_SUMMARIES = 30;
const DEFAULT_MAX_COMMIT_DIFFS = 40;
const DEFAULT_MAX_COMPARE_DIFFS = 30;
const DEFAULT_MAX_BRANCH_DIFF_SUMMARIES = 20;
const DEFAULT_MAX_BRANCH_DIFF_FILES = 40;

/** One key per task, mode and path, so no diff can leak into another. */
export function workingDiffKey(taskId: string, mode: DiffMode, path: string | null): string {
  return JSON.stringify([taskId, mode, path]);
}

function commitSummaryKey(taskId: string, hash: string): string {
  return JSON.stringify([taskId, hash]);
}

function commitDiffKey(
  taskId: string,
  hash: string,
  path: string | null,
  oldPath: string | null,
): string {
  return JSON.stringify([taskId, hash, path, oldPath]);
}

function compareDiffKey(taskId: string, base: string, head: string, path: string | null): string {
  return JSON.stringify([taskId, base, head, path]);
}

function branchDiffSummaryKey(
  taskId: string,
  base: string | null,
  commitHash: string | null,
): string {
  return JSON.stringify([taskId, base, commitHash]);
}

function branchDiffFileKey(
  taskId: string,
  base: string | null,
  path: string,
  oldPath: string | null,
  commitHash: string | null,
): string {
  return JSON.stringify([taskId, base, path, oldPath, commitHash]);
}

interface TaskEntry<T> {
  taskId: string;
  value: T;
}

interface VersionedEntry<T> extends TaskEntry<T> {
  version: number;
}

/**
 * A small insertion-ordered LRU map. A read moves the entry to the end, a write
 * appends it, and the oldest entries are dropped once the limit is exceeded.
 */
function createLru<T>(limit: number) {
  const values = new Map<string, T>();

  function evict(): void {
    while (values.size > limit) {
      const oldest = values.keys().next();
      if (oldest.done) return;
      values.delete(oldest.value);
    }
  }

  return {
    get(key: string): T | undefined {
      const value = values.get(key);
      if (value === undefined) return undefined;
      values.delete(key);
      values.set(key, value);
      return value;
    },
    set(key: string, value: T): void {
      values.delete(key);
      values.set(key, value);
      evict();
    },
    delete(key: string): void {
      values.delete(key);
    },
    deleteWhere(predicate: (value: T) => boolean): void {
      for (const [key, value] of values) {
        if (predicate(value)) values.delete(key);
      }
    },
    forEach(callback: (value: T) => void): void {
      for (const value of values.values()) callback(value);
    },
    clear(): void {
      values.clear();
    },
  };
}

/** Builds an isolated cache; the renderer keeps one shared instance below. */
export function createDiffCache(options: DiffCacheOptions = {}): DiffCache {
  const working = createLru<TaskEntry<WorkingDiffCacheEntry>>(
    options.maxWorkingEntries ?? DEFAULT_MAX_WORKING_ENTRIES,
  );
  const commitSummaries = createLru<TaskEntry<GitCommitSummary>>(
    options.maxCommitSummaries ?? DEFAULT_MAX_COMMIT_SUMMARIES,
  );
  const commitDiffs = createLru<TaskEntry<GitCommitDiff>>(
    options.maxCommitDiffs ?? DEFAULT_MAX_COMMIT_DIFFS,
  );
  const compareDiffs = createLru<VersionedEntry<GitCompareDiff>>(
    options.maxCompareDiffs ?? DEFAULT_MAX_COMPARE_DIFFS,
  );
  const branchDiffSummaries = createLru<VersionedEntry<GitBranchDiffSummary>>(
    options.maxBranchDiffSummaries ?? DEFAULT_MAX_BRANCH_DIFF_SUMMARIES,
  );
  const branchDiffFiles = createLru<VersionedEntry<GitBranchDiffFileContent>>(
    options.maxBranchDiffFiles ?? DEFAULT_MAX_BRANCH_DIFF_FILES,
  );

  return {
    getWorking(taskId, mode, path, version) {
      const key = workingDiffKey(taskId, mode, path);
      const entry = working.get(key);
      if (entry === undefined) return null;
      if (entry.value.version !== version) {
        working.delete(key);
        return null;
      }
      return { diff: entry.value.diff, comments: entry.value.comments };
    },
    setWorking(taskId, mode, path, version, value) {
      working.set(workingDiffKey(taskId, mode, path), {
        taskId,
        value: { version, diff: value.diff, comments: value.comments },
      });
    },
    updateWorkingComments(taskId, updater) {
      working.forEach((entry) => {
        if (entry.taskId !== taskId) return;
        const comments = updater(entry.value.comments);
        if (comments === entry.value.comments) return;
        entry.value = { ...entry.value, comments };
      });
    },
    invalidateTask(taskId) {
      working.deleteWhere((entry) => entry.taskId === taskId);
      compareDiffs.deleteWhere((entry) => entry.taskId === taskId);
      branchDiffSummaries.deleteWhere((entry) => entry.taskId === taskId);
      branchDiffFiles.deleteWhere((entry) => entry.taskId === taskId);
    },
    clearTask(taskId) {
      working.deleteWhere((entry) => entry.taskId === taskId);
      compareDiffs.deleteWhere((entry) => entry.taskId === taskId);
      branchDiffSummaries.deleteWhere((entry) => entry.taskId === taskId);
      branchDiffFiles.deleteWhere((entry) => entry.taskId === taskId);
      commitSummaries.deleteWhere((entry) => entry.taskId === taskId);
      commitDiffs.deleteWhere((entry) => entry.taskId === taskId);
    },
    getCommitSummary(taskId, hash) {
      const entry = commitSummaries.get(commitSummaryKey(taskId, hash));
      return entry === undefined ? null : entry.value;
    },
    setCommitSummary(taskId, hash, summary) {
      commitSummaries.set(commitSummaryKey(taskId, hash), { taskId, value: summary });
    },
    getCommitDiff(taskId, hash, path, oldPath) {
      const entry = commitDiffs.get(commitDiffKey(taskId, hash, path, oldPath));
      return entry === undefined ? null : entry.value;
    },
    setCommitDiff(taskId, hash, path, oldPath, diff) {
      commitDiffs.set(commitDiffKey(taskId, hash, path, oldPath), { taskId, value: diff });
    },
    getCompareDiff(taskId, base, head, path, version) {
      const key = compareDiffKey(taskId, base, head, path);
      const entry = compareDiffs.get(key);
      if (entry === undefined) return null;
      if (entry.version !== version) {
        compareDiffs.delete(key);
        return null;
      }
      return entry.value;
    },
    setCompareDiff(taskId, base, head, path, version, diff) {
      compareDiffs.set(compareDiffKey(taskId, base, head, path), {
        taskId,
        version,
        value: diff,
      });
    },
    getBranchDiffSummary(taskId, base, commitHash, version) {
      const key = branchDiffSummaryKey(taskId, base, commitHash);
      const entry = branchDiffSummaries.get(key);
      if (entry === undefined) return null;
      if (entry.version !== version) {
        branchDiffSummaries.delete(key);
        return null;
      }
      return entry.value;
    },
    setBranchDiffSummary(taskId, base, commitHash, version, summary) {
      branchDiffSummaries.set(branchDiffSummaryKey(taskId, base, commitHash), {
        taskId,
        version,
        value: summary,
      });
    },
    getBranchDiffFile(taskId, base, path, oldPath, commitHash, version) {
      const key = branchDiffFileKey(taskId, base, path, oldPath, commitHash);
      const entry = branchDiffFiles.get(key);
      if (entry === undefined) return null;
      if (entry.version !== version) {
        branchDiffFiles.delete(key);
        return null;
      }
      return entry.value;
    },
    setBranchDiffFile(taskId, base, path, oldPath, commitHash, version, content) {
      branchDiffFiles.set(branchDiffFileKey(taskId, base, path, oldPath, commitHash), {
        taskId,
        version,
        value: content,
      });
    },
    clear() {
      working.clear();
      commitSummaries.clear();
      commitDiffs.clear();
      compareDiffs.clear();
      branchDiffSummaries.clear();
      branchDiffFiles.clear();
    },
  };
}

/** The renderer-wide cache: panels come and go, recently viewed diffs should not. */
export const diffCache: DiffCache = createDiffCache();
