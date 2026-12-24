import type {
  BaseRefSource,
  BranchDiffRemoteStatus,
  CommentView,
  DiffFile,
  GitBranchDiffFile,
  GitBranchDiffFileContent,
  GitBranchDiffSearchResult,
  GitBranchDiffSummary,
} from '@nest/shared';
import { shortHash } from './utils';

/**
 * The pure half of the `Branch Diff` tab: which files a filter leaves, which
 * file a `Prev`/`Next` step lands on, what the base/remote banner says, how the
 * compared head is labelled, and the small self-contained cache the panel reads
 * its answers from.
 *
 * The panel and its tests both go through these functions, so the keyboard, the
 * buttons and the markup cannot disagree about what a step or a label means.
 */

/** One changed file of the branch diff, or the part of it a helper needs. */
export type BranchDiffFileEntry = Pick<GitBranchDiffFile, 'path'> & {
  oldPath?: string | null;
};

/**
 * The files a filter query keeps: a match on the new path or on the old path of
 * a rename, case-insensitive. An empty query keeps every file, in tree order.
 */
export function filterBranchDiffFiles<T extends BranchDiffFileEntry>(
  files: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...files];
  return files.filter((file) => {
    if (file.path.toLowerCase().includes(needle)) return true;
    const oldPath = file.oldPath ?? null;
    return oldPath !== null && oldPath.toLowerCase().includes(needle);
  });
}

/**
 * The file one `Prev`/`Next` step selects.
 *
 * The step walks the list the tree shows, so a filtered tree steps through the
 * matches only, and it clamps at both ends instead of wrapping: `Next file` on
 * the last match asks for the last match, which the caller reads as "no move".
 * With nothing selected — a fresh tab or a filter that hides the current file —
 * the step starts from the edge it walks away from.
 */
export function adjacentBranchDiffFile(
  files: readonly BranchDiffFileEntry[],
  currentPath: string | null,
  delta: number,
): string | null {
  if (files.length === 0) return null;
  const last = files.length - 1;
  const index = currentPath === null ? -1 : files.findIndex((file) => file.path === currentPath);
  if (index < 0) return delta < 0 ? (files[last]?.path ?? null) : (files[0]?.path ?? null);
  const step = Math.sign(delta);
  const next = Math.min(last, Math.max(0, index + step));
  return files[next]?.path ?? null;
}

/**
 * The file the tab shows after a load: the one the user had selected while it
 * is still in the change set, otherwise the first file, otherwise nothing.
 *
 * A commit or a base switch rewrites the list, so a path that belonged to the
 * previous comparison must fall back instead of blanking the diff.
 */
export function pickInitialBranchDiffFile(
  files: readonly BranchDiffFileEntry[],
  currentPath: string | null,
): string | null {
  if (currentPath !== null && files.some((file) => file.path === currentPath)) return currentPath;
  return files[0]?.path ?? null;
}

/** The banner under the base picker, and what its one-click action switches to. */
export interface BranchDiffRemoteNotice {
  /** `warn` asks for action, `info` only states where the local base stands. */
  tone: 'warn' | 'info';
  /** Short headline, e.g. `origin/main updated (+3)`. */
  label: string;
  /** One sentence explaining which side the comparison actually uses. */
  detail: string;
  /** Ref the `Compare with …` button switches the base to, or `null`. */
  switchTarget: string | null;
}

/**
 * What the tab says about a local base whose remote-tracking ref moved.
 *
 * Core never touches the network: the counts come from the refs on disk, so the
 * banner is a hint after a `Fetch`, not a promise about the server. A base that
 * is already a remote-tracking ref reports no status at all, and a base whose
 * remote ref is gone is the loudest case because the comparison silently keeps
 * using a branch nobody else has.
 */
export function describeBranchRemoteNotice(
  status: BranchDiffRemoteStatus | null,
): BranchDiffRemoteNotice | null {
  if (status === null) return null;
  const { remoteRef, remoteAhead, remoteBehind, gone } = status;

  if (gone) {
    return {
      tone: 'warn',
      label: 'Upstream gone',
      detail: `The remote tracking branch ${remoteRef} no longer exists. The comparison keeps using the local base.`,
      switchTarget: null,
    };
  }
  if (remoteAhead > 0 && remoteBehind > 0) {
    return {
      tone: 'warn',
      label: `${remoteRef} diverged (+${remoteAhead} / -${remoteBehind})`,
      detail: `The local base and ${remoteRef} both moved. Compare against ${remoteRef} to see what this branch merges into.`,
      switchTarget: remoteRef,
    };
  }
  if (remoteAhead > 0) {
    return {
      tone: 'warn',
      label: `${remoteRef} updated (+${remoteAhead})`,
      detail: `The comparison uses the local base, which is ${countOf(remoteAhead, 'commit')} behind ${remoteRef}.`,
      switchTarget: remoteRef,
    };
  }
  if (remoteBehind > 0) {
    return {
      tone: 'info',
      label: `Local base +${remoteBehind} ahead of ${remoteRef}`,
      detail: `The local base has ${countOf(remoteBehind, 'commit')} ${remoteRef} has not seen yet.`,
      switchTarget: null,
    };
  }
  return null;
}

function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Short label of where the branch diff base came from, shown beside the picker. */
export function branchBaseSourceLabel(source: BaseRefSource): string {
  switch (source) {
    case 'task':
      return 'task base';
    case 'explicit':
      return 'picked';
    case 'reflog':
    case 'upstream':
    case 'topology':
    case 'default':
      return 'from git';
  }
}

/**
 * How the compared head (side B) is named in prompts and in the header: the
 * short hash of the selected commit, or the branch name once the whole work is
 * compared — with `+ uncommitted` while the working tree adds changes on top.
 */
export function branchDiffHeadLabel(
  summary: Pick<GitBranchDiffSummary, 'headLabel' | 'uncommittedCount'> | null,
  commitHash: string | null,
): string {
  if (commitHash !== null && commitHash !== '') return shortHash(commitHash);
  if (summary === null) return 'working tree';
  const head = summary.headLabel.trim() === '' ? 'working tree' : summary.headLabel;
  return summary.uncommittedCount > 0 ? `${head} + uncommitted` : head;
}

/**
 * The label of the `Ask Agent` button: the whole file, or the line range the
 * editor last reported a selection for.
 */
export function branchDiffAskLabel(
  selection: { startLine: number; endLine: number } | null,
): string {
  return selection === null
    ? 'Ask Agent'
    : `Ask Agent (L${selection.startLine}-${selection.endLine})`;
}

/** Where the patch of an oversized file may be read from. */
export type BranchDiffPatchSource = 'commit' | 'compare' | 'worktree';

/**
 * The sources of an oversized file's patch, in the order to try them.
 *
 * A selected commit is content-addressed and needs no fallback. The whole-branch
 * view starts at the comparison of two commits, but that answer covers committed
 * work only: an oversized file that is staged, unstaged or untracked has no
 * patch there, and an unborn branch has no `HEAD` to compare at all. The
 * working diff is therefore always the last step, and the only one without a
 * base.
 */
export function branchDiffPatchPlan(input: {
  commitHash: string | null;
  base: string | null;
}): BranchDiffPatchSource[] {
  if (input.commitHash !== null) return ['commit'];
  if (input.base !== null) return ['compare', 'worktree'];
  return ['worktree'];
}

/** The `All branch changes (…)` option of the scope selector. */
export function branchDiffScopeLabel(
  summary: Pick<GitBranchDiffSummary, 'ahead' | 'uncommittedCount'>,
): string {
  const commits = `${summary.ahead} ${summary.ahead === 1 ? 'commit' : 'commits'}`;
  const uncommitted =
    summary.uncommittedCount > 0 ? `, ${summary.uncommittedCount} uncommitted` : '';
  return `All branch changes (${commits}${uncommitted})`;
}

/** What a rendered reload request has to do with the read already running. */
export type BranchDiffReloadPlan = 'loaded' | 'follow-up' | 'load';

/**
 * Decides what one load request does when a newer version of the tab is on
 * screen.
 *
 * A refresh of the same scope never cancels the read that is already running:
 * a burst of watcher ticks queues one follow-up behind it instead of starving
 * the panel, and the running answer still paints when it lands. Only another
 * scope starts a read at once.
 */
export function planBranchDiffReload(input: {
  scope: string | null;
  version: string;
  loaded: { scope: string; version: string } | null;
  inFlightScope: string | null;
}): BranchDiffReloadPlan {
  const { scope, version, loaded, inFlightScope } = input;
  if (scope !== null && loaded !== null && loaded.scope === scope && loaded.version === version) {
    return 'loaded';
  }
  if (scope !== null && inFlightScope !== null && inFlightScope === scope) return 'follow-up';
  return 'load';
}

/**
 * The identity of the compared file for the diff editor: the base, the commit
 * and the path, with no refresh counter.
 *
 * A watcher refresh of the same file must keep the key, so the editor replaces
 * the text in place without jumping back to the first change; only switching
 * the base, the commit or the file is a new snapshot.
 */
export function branchDiffSnapshotKey(input: {
  base: string | null;
  commitHash: string | null;
  path: string | null;
}): string {
  return `${input.base ?? ''}:${input.commitHash ?? 'worktree'}:${input.path ?? ''}`;
}

/** Added and deleted lines of the files on screen; a binary file counts zero. */
export interface BranchDiffTotals {
  additions: number;
  deletions: number;
}

export function branchDiffTotals(
  files: readonly Pick<GitBranchDiffFile, 'additions' | 'deletions'>[],
): BranchDiffTotals {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions ?? 0;
    deletions += file.deletions ?? 0;
  }
  return { additions, deletions };
}

/** The branch comparison a note is anchored against. */
export function branchDiffCommentAnchor(
  content: Pick<GitBranchDiffFileContent, 'fromRef' | 'toRef'>,
): { mode: 'branch'; baseRef: string | null; headRef: string | null } {
  return { mode: 'branch', baseRef: content.fromRef, headRef: content.toRef };
}

/**
 * The notes the branch editor draws inline for one file: open branch line notes
 * of that file. A stale note maps to an inline placement so the editor draws
 * its thread (with the stale warning) at the clamped line; everything else —
 * resolved notes, other files, other comparisons and off-patch notes — is the
 * panel's concern.
 */
export function editorCommentsForBranchFile(
  comments: readonly CommentView[],
  path: string | null,
): CommentView[] {
  if (path === null) return [];
  const visible: CommentView[] = [];
  for (const comment of comments) {
    if (comment.anchorMode !== 'branch') continue;
    if (comment.scope !== 'line') continue;
    if (comment.status !== 'open') continue;
    if (comment.filePath !== path) continue;
    if (comment.placement.kind === 'inline') {
      visible.push(comment);
    } else if (comment.placement.kind === 'stale') {
      visible.push({ ...comment, placement: { kind: 'inline' } });
    }
  }
  return visible;
}

/** The identity of one cached answer of the tab. */
export interface BranchDiffCacheKeyInput {
  taskId: string;
  /** Base the answer was computed against; `null` for an unborn branch. */
  base: string | null;
  /** Selected commit, or `null` for the whole branch work. */
  commitHash: string | null;
  /** One file of the change set; `null` for the summary or a whole-branch search. */
  path: string | null;
  /** Bumped by every git operation, so a newer answer never aliases an older one. */
  refreshKey: number;
}

/** What a cached answer is about, ignoring the refresh it was read at. */
export type BranchDiffScopeKeyInput = Omit<BranchDiffCacheKeyInput, 'refreshKey'>;

/**
 * The comparison an answer belongs to: the task, the base, the commit and the
 * file. A newer refresh of the same comparison keeps the scope, so the panel
 * can keep showing the last answer while the fresh one is on its way.
 */
export function branchDiffScopeKey(input: BranchDiffScopeKeyInput): string {
  return [input.taskId, input.base ?? '', input.commitHash ?? '', input.path ?? ''].join('\u0000');
}

/**
 * The key of one cache entry. The task id comes first and is followed by a
 * separator no ref, path or digit contains, so `clearTask` can drop a task's
 * entries by prefix without parsing keys back.
 */
export function branchDiffCacheKey(input: BranchDiffCacheKeyInput): string {
  return `${branchDiffScopeKey(input)}\u0000${String(input.refreshKey)}`;
}

function keyBelongsToTask(key: string, taskId: string): boolean {
  return key.startsWith(`${taskId}\u0000`);
}

/** A minimal `Map`-backed LRU: `get` refreshes the entry, `set` evicts the oldest. */
export interface BranchDiffLru<V> {
  get(key: string): V | null;
  set(key: string, value: V): void;
  delete(key: string): boolean;
  readonly size: number;
  clear(): void;
  /** Drops every entry whose key was built for `taskId`. */
  clearTask(taskId: string): void;
}

export function createBranchDiffLru<V>(maxEntries = 24): BranchDiffLru<V> {
  const limit = Math.max(1, Math.floor(maxEntries));
  const entries = new Map<string, V>();
  return {
    get(key) {
      if (!entries.has(key)) return null;
      const value = entries.get(key) as V;
      // Re-inserting moves the entry to the young end of the map.
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, value) {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, value);
      while (entries.size > limit) {
        const oldest = entries.keys().next();
        if (oldest.done === true) break;
        entries.delete(oldest.value);
      }
    },
    delete(key) {
      return entries.delete(key);
    },
    get size() {
      return entries.size;
    },
    clear() {
      entries.clear();
    },
    clearTask(taskId) {
      for (const key of [...entries.keys()]) {
        if (keyBelongsToTask(key, taskId)) entries.delete(key);
      }
    },
  };
}

/**
 * The panel's own store of git answers, so switching files paints from memory
 * and only the first visit of a pair costs an IPC.
 *
 * It is deliberately local to the renderer rather than part of `diffCache`:
 * the tab owns its keys and its lifetime, and the shared cache can adopt it
 * later without the panel changing a line. `refreshKey` is part of every key,
 * so a watcher tick or a git operation never shows an answer from before it.
 */
export interface BranchDiffCache {
  summary: BranchDiffLru<GitBranchDiffSummary>;
  file: BranchDiffLru<GitBranchDiffFileContent>;
  search: BranchDiffLru<GitBranchDiffSearchResult>;
  /** Patch of a file that is too large for the in-place editor. */
  patch: BranchDiffLru<readonly DiffFile[]>;
  /** Drops the answers of one task that was archived or removed. */
  clearTask(taskId: string): void;
  /** Drops every answer of every task. */
  clear(): void;
}

export function createBranchDiffCache(maxEntries = 24): BranchDiffCache {
  const summary = createBranchDiffLru<GitBranchDiffSummary>(maxEntries);
  const file = createBranchDiffLru<GitBranchDiffFileContent>(maxEntries);
  const search = createBranchDiffLru<GitBranchDiffSearchResult>(maxEntries);
  const patch = createBranchDiffLru<readonly DiffFile[]>(maxEntries);
  return {
    summary,
    file,
    search,
    patch,
    clearTask(taskId) {
      summary.clearTask(taskId);
      file.clearTask(taskId);
      search.clearTask(taskId);
      patch.clearTask(taskId);
    },
    clear() {
      summary.clear();
      file.clear();
      search.clear();
      patch.clear();
    },
  };
}
