import type { DiffFile, DiffMode, GitFile } from '@nest/shared';

/**
 * The two undo actions of the Diff panel: undo every change of one file and
 * undo every change of the current comparison. Which side is dropped, whether
 * the action may run and what the confirmation says are decided here, so the
 * rules are testable without a window and the panel only renders them.
 */

/** Which side of a change an undo drops; the same vocabulary as `git.discard`. */
export type UndoSide = 'staged' | 'unstaged' | 'both';

/**
 * Side an undo of one file row drops, from the comparison on screen. The
 * mixed view reports the side of each row; the base comparison already
 * includes the index in its worktree side, so only `both` can drop it.
 */
export function fileUndoSide(mode: DiffMode, file: Pick<DiffFile, 'staged'>): UndoSide {
  if (mode === 'both') return file.staged ? 'staged' : 'unstaged';
  return mode === 'base' ? 'both' : mode;
}

/** Side "undo all" drops in this comparison. */
export function allUndoSide(mode: DiffMode): UndoSide {
  return mode === 'unstaged' || mode === 'staged' ? mode : 'both';
}

export interface UndoPermission {
  allowed: boolean;
  /** Inline reason shown as the tooltip of a disabled button; null when allowed. */
  reason: string | null;
}

/**
 * An untracked file is deleted even without HEAD; a tracked one needs HEAD to
 * restore from, so an unborn branch asks for an unstage first — the wording
 * `sourceControl.ts` already uses for the same situation.
 *
 * A conflicted path is refused before either rule: `git restore` on an unmerged
 * path exits 0 and silently resolves the conflict, wiping both sides.
 */
export function fileUndoPermission(input: {
  /** The status marks this path as unmerged (conflicted). */
  conflict?: boolean;
  untracked: boolean;
  hasHead: boolean;
}): UndoPermission {
  if (input.conflict === true) {
    return { allowed: false, reason: 'Resolve the conflict before undoing this file' };
  }
  if (input.untracked) return { allowed: true, reason: null };
  if (!input.hasHead) {
    return {
      allowed: false,
      reason: 'Unstage the file first; there is no HEAD commit to restore from',
    };
  }
  return { allowed: true, reason: null };
}

export interface UndoAllCounts {
  /** Tracked paths the undo restores. */
  files: number;
  /** Untracked paths the undo deletes from disk. */
  untracked: number;
  /** Conflicted paths that are left untouched. */
  conflicts: number;
}

/**
 * Counts of one status for a side; conflicted entries are never part of an
 * undo, and a `staged` undo never touches untracked paths.
 */
export function undoAllCounts(files: readonly GitFile[], side: UndoSide): UndoAllCounts {
  let tracked = 0;
  let untracked = 0;
  let conflicts = 0;
  for (const file of files) {
    if (file.conflict) {
      conflicts += 1;
      continue;
    }
    if (file.untracked) {
      if (side !== 'staged') untracked += 1;
      continue;
    }
    if (matchesSide(file, side)) tracked += 1;
  }
  return { files: tracked, untracked, conflicts };
}

function matchesSide(file: GitFile, side: UndoSide): boolean {
  switch (side) {
    case 'unstaged':
      return file.unstaged;
    case 'staged':
      return file.staged;
    case 'both':
      return file.staged || file.unstaged;
  }
}

export interface UndoConfirmation {
  title: string;
  body: string[];
  acceptLabel: string;
  destructive: true;
}

/**
 * The confirmation of a per-file undo: the title names the file and the side
 * that goes away, and every paragraph names one more thing the undo drops.
 */
export function fileUndoConfirmation(input: {
  path: string;
  /** Source path of a rename, when the row is one. */
  oldPath?: string | null;
  side: UndoSide;
  untracked: boolean;
  /** The in-place editor of this file holds unsaved text. */
  dirtyDraft: boolean;
  /** The comparison is against the task base, so commits are part of the patch. */
  baseMode: boolean;
}): UndoConfirmation {
  const { path, oldPath, side, untracked, dirtyDraft, baseMode } = input;

  if (untracked) {
    const body = [`${path} is untracked: undoing deletes it from disk.`, 'This cannot be undone.'];
    if (dirtyDraft) body.push(DIRTY_DRAFT_PARAGRAPH);
    return { title: `Delete ${path}?`, body, acceptLabel: 'Delete file', destructive: true };
  }

  const title =
    side === 'unstaged'
      ? `Undo unstaged changes in ${path}?`
      : side === 'staged'
        ? `Undo changes in ${path}?`
        : `Undo all changes in ${path}?`;
  const body =
    side === 'unstaged'
      ? ['Only the working tree is restored from the index. Staged changes of this file are kept.']
      : side === 'staged'
        ? [`${path} returns to HEAD: its staged and unstaged changes are both discarded.`]
        : [`${path} returns to HEAD: staged and unstaged changes are discarded.`];

  if (baseMode) body.push(BASE_MODE_PARAGRAPH);
  if (oldPath && oldPath !== path) {
    body.push(`The rename is undone: ${oldPath} comes back and ${path} goes away.`);
  }
  if (dirtyDraft) body.push(DIRTY_DRAFT_PARAGRAPH);

  return { title, body, acceptLabel: 'Undo changes', destructive: true };
}

/**
 * The confirmation of a whole-comparison undo: the first paragraph is what
 * happens to the change set, the rest is every exception the user must know
 * about before accepting.
 */
export function allUndoConfirmation(input: {
  side: UndoSide;
  counts: UndoAllCounts;
  /** Open in-place editors with unsaved text that the undo drops. */
  dirtyDrafts: number;
  baseMode: boolean;
}): UndoConfirmation {
  const { side, counts, dirtyDrafts, baseMode } = input;
  const title =
    side === 'unstaged'
      ? 'Undo all unstaged changes?'
      : side === 'staged'
        ? 'Undo all staged changes?'
        : 'Undo all uncommitted changes?';

  const body: string[] = [];
  const deletesUntracked = `${countNoun(counts.untracked, 'untracked file')} ${agree(
    counts.untracked,
    'is',
    'are',
  )} deleted from disk.`;

  if (counts.files === 0 && counts.untracked > 0) {
    body.push(`${deletesUntracked} This cannot be undone.`);
  } else if (counts.files > 0) {
    body.push(restoreParagraph(side, counts.files));
  }
  // Only the untracked-only paragraph says the deletion cannot be undone; next
  // to a restore the user is told about the files, not about the point of no
  // return of one of them.
  if (counts.files > 0 && counts.untracked > 0) body.push(deletesUntracked);
  if (baseMode) body.push(BASE_MODE_PARAGRAPH);
  if (counts.conflicts > 0) {
    const conflicts = countNoun(counts.conflicts, 'conflicted file');
    body.push(`${conflicts} ${agree(counts.conflicts, 'is', 'are')} left untouched.`);
  }
  if (dirtyDrafts > 0) {
    body.push(`Unsaved edits in ${countNoun(dirtyDrafts, 'open editor')} are dropped.`);
  }

  return { title, body, acceptLabel: 'Undo all', destructive: true };
}

/** First paragraph of a whole-comparison undo that restores tracked files. */
function restoreParagraph(side: UndoSide, files: number): string {
  const subject = `${countNoun(files, 'file')} ${agree(files, 'returns', 'return')}`;
  switch (side) {
    case 'unstaged':
      return `${subject} to the index version; staged changes are kept.`;
    case 'staged':
      return `${subject} to HEAD: staged and unstaged changes of those files are discarded.`;
    case 'both':
      return `${subject} to HEAD: staged and unstaged changes are discarded.`;
  }
}

const BASE_MODE_PARAGRAPH = 'Commits are not touched.';
const DIRTY_DRAFT_PARAGRAPH = 'Unsaved edits of the in-place editor for this file are dropped too.';

/** `1 file`, `2 files`: the noun agrees with the count. */
function countNoun(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** `is`/`are`, `returns`/`return`: the verb agrees with the same count. */
function agree(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}
