import type {
  CommentSide,
  CommentView,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffMode,
  GitDiff,
  GitFile,
  ReviewComment,
} from '@nest/shared';
import type { NotesCounts } from '../../commentPlacement';
import type { DiffRequest } from '../../diffTarget';

/**
 * Hunk lines of a file the `All files` list opens in place without asking.
 * One `EditorView` per file is cheap; a hundred of them, each with its own
 * language and merge state, is not, so a larger file keeps the virtualised
 * plain diff until the user clicks `Edit in place` in its header.
 */
export const MAX_AUTO_EMBEDDED_HUNK_LINES = 300;

export interface ComposerState {
  filePath: string;
  /**
   * Identifies this composer session. A new `+` click starts a new one and a
   * `Shift+click` keeps it, so the editor never reuses the text typed into an
   * earlier composer of the same file and side.
   */
  id: number;
  /** First line of the range; equals endLine for a single-line comment. */
  line: number;
  endLine: number;
  side: CommentSide;
  /** The row was the staged side of a mixed view, which decides its anchor. */
  staged: boolean;
  /**
   * Whether the draft is about one line of the patch or about the whole file.
   * A file note keeps the sentinel row `1` of the new side and is drawn under
   * the header of its file instead of under a line.
   */
  scope: 'line' | 'file';
}

export type DiffRow =
  | { kind: 'file'; key: string; file: DiffFile }
  | { kind: 'empty'; key: string; file: DiffFile }
  | { kind: 'stale-file'; key: string; filePath: string }
  | { kind: 'file-editor'; key: string; file: DiffFile; fileKey: string }
  | { kind: 'hunk'; key: string; hunk: DiffHunk }
  | {
      kind: 'line';
      key: string;
      file: DiffFile;
      hunk: DiffHunk;
      line: DiffLine;
      lineIndex: number;
      side: CommentSide;
      /** Line number of the anchor side, null for hunk meta lines. */
      anchor: number | null;
      comments: ReviewComment[];
    }
  | { kind: 'comment'; key: string; comment: ReviewComment }
  | { kind: 'composer'; key: string; composer: ComposerState };

/**
 * A notice of an undo that covers a number of files: `1 file`, `3 files`. The
 * `file(s)` marker is the wording this panel must never print.
 */
export function countedNoun(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * The toolbar label of the notes toggle: one compact token, so the diff toolbar
 * stays on a single line. The full breakdown lives in the button's `title`.
 */
export function notesButtonLabel(counts: NotesCounts): string {
  if (counts.total === 0) return 'Notes';
  if (counts.open === 0) return `Notes (${counts.resolved} resolved)`;
  return `Notes (${counts.open})`;
}

export function buildRows(
  diff: GitDiff | null,
  comments: CommentView[],
  composer: ComposerState | null,
  editorView = false,
  /**
   * The key of the file's own editor row, or `null` to draw its plain rows.
   * Such a file draws its hunks, lines, notes and composer *inside* the
   * editor, so the list keeps only its header and that one row.
   */
  inPlaceKey?: (file: DiffFile) => string | null,
  /**
   * Notes about a whole file: they are drawn once, right under the header of
   * their file, never on a line. A file note cannot be inline or stale.
   */
  fileNotes: readonly ReviewComment[] = [],
): DiffRow[] {
  if (!diff) return [];

  // Core already decided where each note belongs in this view; the panel only
  // draws the ones that matched a row or lost their text. Off-patch notes live
  // in their own area and never disappear, and file notes are passed apart.
  const byAnchor = new Map<string, ReviewComment[]>();
  const staleByFile = new Map<string, ReviewComment[]>();
  for (const comment of comments) {
    if (comment.placement.kind === 'outside') continue;
    if (comment.placement.kind === 'file') continue;
    if (comment.placement.kind === 'stale') {
      const stale = staleByFile.get(comment.filePath);
      if (stale) stale.push(comment);
      else staleByFile.set(comment.filePath, [comment]);
      continue;
    }
    const key = anchorKey(comment.filePath, comment.side, comment.line);
    const list = byAnchor.get(key);
    if (list) list.push(comment);
    else byAnchor.set(key, [comment]);
  }

  const rows: DiffRow[] = [];
  /** Paths that already drew their file notes and file composer row. */
  const drawnFilePaths = new Set<string>();
  diff.files.forEach((file, fileIndex) => {
    rows.push({ kind: 'file', key: `file:${fileIndex}`, file });

    // A note about the whole file hangs off its header, and `both` mode can
    // list one path twice (staged and unstaged): it is drawn only once.
    if (!drawnFilePaths.has(file.path)) {
      drawnFilePaths.add(file.path);
      for (const comment of fileNotes) {
        if (comment.filePath !== file.path) continue;
        rows.push({ kind: 'comment', key: `file-comment:${comment.id}`, comment });
      }
      if (composer?.scope === 'file' && composer.filePath === file.path) {
        rows.push({ kind: 'composer', key: `file-composer:${fileIndex}`, composer });
      }
    }

    // Comments whose anchor text disappeared are shown at the top of their
    // file, because there is no line left to attach them to.
    for (const comment of staleByFile.get(file.path) ?? []) {
      rows.push({ kind: 'comment', key: `stale:${comment.id}`, comment });
    }
    staleByFile.delete(file.path);

    const fileKey = inPlaceKey?.(file) ?? null;
    if (fileKey !== null) {
      rows.push({ kind: 'file-editor', key: `file-editor:${fileIndex}`, file, fileKey });
      return;
    }

    if (file.hunks.length === 0) {
      rows.push({ kind: 'empty', key: `empty:${fileIndex}`, file });
      return;
    }

    file.hunks.forEach((hunk, hunkIndex) => {
      const firstLine = hunk.lines[0];
      const startsAtTop = firstLine && (firstLine.newLine ?? firstLine.oldLine) === 1;
      if (!editorView || hunkIndex !== 0 || !startsAtTop) {
        rows.push({ kind: 'hunk', key: `hunk:${fileIndex}:${hunkIndex}`, hunk });
      }

      hunk.lines.forEach((line, lineIndex) => {
        const side: CommentSide = line.type === 'del' ? 'old' : 'new';
        const anchor = side === 'old' ? line.oldLine : line.newLine;
        const lineComments =
          anchor === null ? [] : (byAnchor.get(anchorKey(file.path, side, anchor)) ?? []);

        rows.push({
          kind: 'line',
          key: `line:${fileIndex}:${hunkIndex}:${lineIndex}`,
          file,
          hunk,
          line,
          lineIndex,
          side,
          anchor,
          comments: lineComments,
        });

        for (const comment of lineComments) {
          rows.push({ kind: 'comment', key: `comment:${comment.id}`, comment });
        }

        if (
          composer &&
          composer.scope === 'line' &&
          composer.filePath === file.path &&
          composer.side === side &&
          composer.endLine === anchor
        ) {
          rows.push({
            kind: 'composer',
            key: `composer:${fileIndex}:${hunkIndex}:${lineIndex}`,
            composer,
          });
        }
      });
    });
  });

  // Outdated comments on files that are no longer in the diff still stay
  // visible, under a synthetic header.
  for (const [filePath, list] of staleByFile) {
    rows.push({ kind: 'stale-file', key: `stale-file:${filePath}`, filePath });
    for (const comment of list) {
      rows.push({ kind: 'comment', key: `stale:${comment.id}`, comment });
    }
  }

  return rows;
}

export function changeBlockStarts(rows: DiffRow[]): number[] {
  const starts: number[] = [];
  let inChange = false;
  rows.forEach((row, index) => {
    if (row.kind === 'comment' || row.kind === 'composer') return;
    // An in-place file is one row with every change of it inside, so it closes
    // the preceding block and starts one of its own.
    if (row.kind === 'file-editor') {
      inChange = false;
      if (row.file.additions > 0 || row.file.deletions > 0 || row.file.status === 'added') {
        starts.push(index);
        inChange = true;
      }
      return;
    }
    if (row.kind === 'line' && row.line.type === 'meta') return;
    const changed = row.kind === 'line' && isChangedLine(row.line);
    if (changed && !inChange) starts.push(index);
    inChange = changed;
  });
  return starts;
}

export function isChangedLine(line: DiffLine): boolean {
  return line.type === 'add' || line.type === 'del';
}

function anchorKey(filePath: string, side: CommentSide, line: number): string {
  return `${filePath}\u0000${side}\u0000${line}`;
}

/** One key per task, comparison and path: what a file's editor rows share. */
export function fileEditKey(taskId: string, mode: DiffMode, path: string): string {
  return `${taskId}\u0000${mode}\u0000${path}`;
}

/**
 * Whether `load` should fetch `git.readDiffEdit` in parallel with `git.diff`,
 * so the in-place editor mounts with its text on the very first render.
 *
 * `null` means the request is not editable or the draft is already fresh. The
 * decisions mirror the mount rules of `CodeMirrorDiffEditor`: a conflict, a
 * deleted worktree file, a staged-only file and the whole-tree/staged views
 * never draw an editor, so prefetching them would only spend a roundtrip.
 * `statusFiles === null` prefetches optimistically: the answer is applied
 * silently and a rejection is swallowed.
 */
export function shouldPrefetchDiffEdit(
  request: DiffRequest,
  statusFiles: readonly GitFile[] | null,
  draftCurrent: boolean,
): { oldPath: string | null } | null {
  if (request.path === null || request.mode === 'staged' || draftCurrent) return null;
  if (statusFiles === null) return { oldPath: null };
  const file = statusFiles.find((candidate) => candidate.path === request.path);
  if (file === undefined) {
    // A file committed on the branch is not in the working-tree status, but it
    // is still editable against the base ref.
    return request.mode === 'base' ? { oldPath: null } : null;
  }
  // A conflict is neither staged nor unstaged, and the Diff panel keeps it
  // read-only: there is no editable text to load.
  if (file.conflict) return null;
  if (file.worktreeStatus === 'D') return null;
  // In `unstaged` and `both` a staged-only file has nothing to edit on the
  // worktree side; its row is read-only.
  if ((request.mode === 'unstaged' || request.mode === 'both') && !file.unstaged) return null;
  return { oldPath: file.oldPath ?? null };
}

/** `buildRows` matches on the side: a staged and an unstaged row differ. */
export function rowFileKey(file: DiffFile): string {
  return `${file.staged ? 's' : 'w'}\u0000${file.path}`;
}

/** What the auto-embed limit counts: the lines the diff would draw. */
export function countHunkLines(file: DiffFile): number {
  return file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0);
}

/**
 * True when the in-place editor may open this file: the working side of a
 * change, editable in this comparison, and not already refused by the editor.
 */
export function fileIsEditable(
  file: DiffFile,
  taskId: string | null,
  mode: DiffMode,
  unsupported: Readonly<Record<string, string>>,
): boolean {
  if (taskId === null || mode === 'staged') return false;
  if (file.staged || file.binary || file.status === 'deleted') return false;
  return !(fileEditKey(taskId, mode, file.path) in unsupported);
}

/**
 * The files of the `All files` list that draw their own lines, keyed by
 * `rowFileKey`.
 *
 * One `EditorView` per file is what makes the list editable in place; a
 * hundred of them, each with its own language and merge state, is why a file
 * past `MAX_AUTO_EMBEDDED_HUNK_LINES` keeps the virtualised plain diff until
 * the user opens it from its header.
 */
export function embeddedFileKeys(
  files: readonly DiffFile[],
  taskId: string | null,
  mode: DiffMode,
  unsupported: Readonly<Record<string, string>>,
  expanded: ReadonlySet<string>,
): Set<string> {
  const keys = new Set<string>();
  if (taskId === null) return keys;
  for (const file of files) {
    if (!fileIsEditable(file, taskId, mode, unsupported)) continue;
    const key = fileEditKey(taskId, mode, file.path);
    if (countHunkLines(file) > MAX_AUTO_EMBEDDED_HUNK_LINES && !expanded.has(key)) continue;
    keys.add(rowFileKey(file));
  }
  return keys;
}

export function estimateRowSize(row: DiffRow): number {
  switch (row.kind) {
    case 'file':
      return 36;
    case 'stale-file':
      return 36;
    case 'hunk':
      return 22;
    case 'empty':
      return 30;
    case 'line':
      return 18;
    case 'comment':
      return 96;
    case 'composer':
      return 128;
    case 'file-editor':
      // An embedded editor is measured on mount; this only keeps the guess
      // close enough for the scrollbar before the first measurement.
      return Math.min(1600, 140 + (row.file.additions + row.file.deletions) * 18);
    default:
      return 24;
  }
}
