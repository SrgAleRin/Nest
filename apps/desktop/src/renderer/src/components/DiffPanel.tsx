import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { DEFAULT_DIFF_MODE } from '@nest/shared';
import type {
  CommentSide,
  CommitFileSummary,
  CommentView,
  DiffDescriptor,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffMode,
  GitCommit,
  GitDiff,
  HarnessProfile,
  NestClient,
  ReviewComment,
  Session,
  Task,
} from '@nest/shared';
import { Button, EmptyState, ErrorState } from '@nest/ui';
import {
  CheckIcon,
  ChevronIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  RestoreIcon,
  SendIcon,
  TrashIcon,
} from './Icons';
import { ConfirmAction } from './ConfirmAction';
import { DiffLineEditor, type DiffEditTarget } from './DiffLineEditor';
import { DiffPanelSkeleton } from './PanelSkeletons';
import { panelPhase } from '../panelState';
import { useGitSnapshotStore } from '../state/GitSnapshotProvider';
import type { GitSelection, GitSide } from '../state/gitSnapshot';
import type { CompareDiffTarget, HistoryDiffTarget } from '../state/centerTabs';
import {
  diffSideCounts,
  initialMode,
  isCurrentDiffAnswer,
  missingTargetMessage,
  otherSideAction,
  pickTargetFile,
  restrictComments,
  targetLabel,
  type DiffRequest,
} from '../diffTarget';
import {
  countSides,
  describeDiff,
  DIFF_MODE_OPTIONS,
  emptyDiffMessage,
  fileSideBadge,
  fileStageAction,
  type SideCounts,
} from '../diffMode';
import {
  batchSendSummary,
  groupOutsideComments,
  needsModeSwitch,
  openOutsideComments,
  openTargetMode,
  outsideSummary,
  sendFailureNotice,
  type OutsideSection,
} from '../commentPlacement';
import { diffStatusLetter, diffStatusTone, errorMessage, shortHash } from '../utils';
import {
  askCommitContext,
  askFileContext,
  askHunkContext,
  type AskCommitContext,
} from '../state/askAgent';
import { AskAgentDialog } from './AskAgentDialog';
import { useAskAgent } from './useAskAgent';
import type { CenterSurface } from '../state/centerTabs';
import { highlightHunk, tokenStyle, type HunkHighlight } from '../highlight';
import '../diffTarget.css';

/**
 * Highlighting a whole diff is wasted work for generated files with tens of
 * thousands of lines, so large diffs stay plain text.
 */
const MAX_HIGHLIGHT_FILE_LINES = 4000;
const MAX_HIGHLIGHT_TOTAL_LINES = 20_000;

interface DiffPanelProps {
  client: NestClient;
  task: Task | null;
  sessions: Session[];
  selectedSessionId: string | null;
  refreshKey: number;
  onChanged: () => void;
  onNotify: (level: 'info' | 'warn' | 'error', message: string) => void;
  /**
   * File and side the change list selected. When set, the panel asks git for
   * that one file and opens on that side; `null` keeps the whole patch.
   */
  target?: GitSelection | null;
  /**
   * A comparison of two revisions instead of the task's own changes. The view
   * is read-only: no staging and no review notes, because nothing here is the
   * working tree the notes are anchored to.
   */
  compareTarget?: CompareDiffTarget | null;
  /**
   * One commit's patch instead of the task's own changes. Read-only, like the
   * compare view; `path` opens a single file and `oldPath` keeps its rename.
   */
  historyTarget?: HistoryDiffTarget | null;
  /** The history diff was opened from the graph: show `Back to graph`. */
  returnToGraph?: boolean;
  onBackToGraph?: () => void;
  /** File-to-file navigation inside a historical commit diff. */
  onOpenHistoryDiff?: (target: HistoryDiffTarget) => void;
  /**
   * The `Ask Agent` hand-off of a historical diff: a commit, one of its files or
   * one of its hunks goes to an agent session of the same task. Optional, so a
   * host that cannot reach a session simply never shows the action.
   */
  askAgent?: AskAgentHost | null;
}

/** What the historical diff needs to open and send an `Ask Agent` request. */
export interface AskAgentHost {
  harnesses: HarnessProfile[];
  /** The configured default profile, as the settings store it. */
  newSessionDefault: string;
  onSelectSession: (sessionId: string) => void;
  onStartSession: (harnessId: string) => void;
  onActivateSurface: (surface: CenterSurface) => void;
}

interface ComposerState {
  filePath: string;
  /** First line of the range; equals endLine for a single-line comment. */
  line: number;
  endLine: number;
  side: CommentSide;
  /** The row was the staged side of a mixed view, which decides its anchor. */
  staged: boolean;
}

type DiffRow =
  | { kind: 'file'; key: string; file: DiffFile }
  | { kind: 'empty'; key: string; file: DiffFile }
  | { kind: 'stale-file'; key: string; filePath: string }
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
 * The patch of the task, or a read-only comparison of two revisions. Two views
 * rather than one flag: the compare view has no sides to stage and no notes to
 * anchor, so it shares only the row model with the working diff.
 */
export function DiffPanel(props: DiffPanelProps) {
  if (props.historyTarget) {
    return (
      <HistoryDiffPanel
        client={props.client}
        task={props.task}
        historyTarget={props.historyTarget}
        refreshKey={props.refreshKey}
        sessions={props.sessions}
        selectedSessionId={props.selectedSessionId}
        askAgent={props.askAgent ?? null}
        onNotify={props.onNotify}
        returnToGraph={props.returnToGraph ?? false}
        onBackToGraph={props.onBackToGraph}
        onOpenTarget={props.onOpenHistoryDiff}
      />
    );
  }
  if (props.compareTarget) {
    return (
      <CompareDiffPanel
        client={props.client}
        task={props.task}
        compareTarget={props.compareTarget}
        refreshKey={props.refreshKey}
        onNotify={props.onNotify}
      />
    );
  }
  return <WorkingDiffPanel {...props} />;
}

/**
 * `Show all files`: the single-file selection lives in the task memory, so
 * dropping it reopens the whole patch without closing the `Diff` tab.
 */
export function clearDiffSelection(
  store: { updateMemory(taskId: string, patch: { selection: GitSelection | null }): unknown },
  taskId: string,
): void {
  store.updateMemory(taskId, { selection: null });
}

function WorkingDiffPanel({
  client,
  task,
  sessions,
  selectedSessionId,
  refreshKey,
  onChanged,
  onNotify,
  target = null,
}: DiffPanelProps) {
  const targetPath = target?.path ?? null;
  const targetSide = target?.mode ?? null;
  /** Path and side of the open row; a change here opens its own view again. */
  const targetKey = targetPath === null ? '' : `${targetPath}\u0000${targetSide ?? ''}`;

  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [comments, setComments] = useState<CommentView[]>([]);
  const [highlights, setHighlights] = useState<Map<DiffHunk, HunkHighlight>>(new Map());
  const [mode, setMode] = useState<DiffMode>(() => initialMode(target, DEFAULT_DIFF_MODE));
  /** The selection the mode was opened for; a new row opens on its own side. */
  const [modeTargetKey, setModeTargetKey] = useState(targetKey);
  if (modeTargetKey !== targetKey) {
    // Adjusting during render: the request below is built with the new side, so
    // a fresh row never fires one wasted request for the previous comparison.
    setModeTargetKey(targetKey);
    if (targetSide !== null) setMode(targetSide);
  }
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editTarget, setEditTarget] = useState<{
    target: DiffEditTarget;
    request: DiffRequest;
    rowKey: string;
    diff: GitDiff;
  } | null>(null);
  const [discard, setDiscard] = useState<{
    request: DiffRequest;
    row: Extract<DiffRow, { kind: 'line' }>;
  } | null>(null);
  const [composer, setComposer] = useState<ComposerState | null>(null);
  const [draft, setDraft] = useState('');
  /** Saved note the panel is scrolling to, after "Open" from the off-patch area. */
  const [focusCommentId, setFocusCommentId] = useState<string | null>(null);
  const [outsideOpen, setOutsideOpen] = useState(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** Only the newest request may write state; mode or file switches race with reloads. */
  const requestSeq = useRef(0);
  /** The request the view wants right now; an answer for anything else is dropped. */
  const wantedRequest = useRef<DiffRequest | null>(null);
  /**
   * Bumped by every note the panel writes itself. A reload that started before
   * that write still answers with the old list, and applying it would make a
   * note the user just saved disappear until the next refresh.
   */
  const commentsEpoch = useRef(0);

  /**
   * The status snapshot belongs to the store, not to this panel: the counters
   * only read it, so opening the diff never asks git for the status again.
   */
  const snapshotStore = useGitSnapshotStore();
  const readStatusFiles = useCallback(
    () => (task ? (snapshotStore.getTask(task.id)?.status.data?.files ?? null) : null),
    [snapshotStore, task],
  );
  const statusFiles = useSyncExternalStore(snapshotStore.subscribe, readStatusFiles);

  const activeSession = useMemo(() => {
    const running = sessions.filter(
      (session) => session.status === 'running' || session.status === 'idle',
    );
    return running.find((session) => session.id === selectedSessionId) ?? running[0] ?? null;
  }, [sessions, selectedSessionId]);

  /** Exactly what the view asks git for: task, comparison and (maybe) one file. */
  const taskId = task?.id ?? null;
  const request = useMemo<DiffRequest | null>(
    () => (taskId ? { taskId, mode, path: targetPath } : null),
    [taskId, mode, targetPath],
  );
  const activeEdit = editTarget && editTarget.request === request ? editTarget : null;
  // Keep the edited row in place when the watcher refreshes the working copy.
  const displayedDiff = activeEdit?.diff ?? diff;

  const counts = useMemo(
    () => (statusFiles ? countSides(statusFiles) : diffSideCounts(diff)),
    [statusFiles, diff],
  );

  const load = useCallback(
    async (wanted: DiffRequest) => {
      const seq = (requestSeq.current += 1);
      const epoch = commentsEpoch.current;
      setLoading(true);
      setError(null);
      try {
        const [nextDiff, nextComments] = await Promise.all([
          client.invoke('git.diff', {
            taskId: wanted.taskId,
            mode: wanted.mode,
            ...(wanted.path !== null ? { path: wanted.path } : {}),
          }),
          client.invoke('comments.list', {
            taskId: wanted.taskId,
            mode: wanted.mode,
            ...(wanted.path !== null ? { path: wanted.path } : {}),
          }),
        ]);
        // Another file or another comparison was asked for while this ran: its
        // answer must never be drawn as the current view.
        if (seq !== requestSeq.current) return;
        if (!isCurrentDiffAnswer(wanted, wantedRequest.current, nextDiff.descriptor)) return;
        setDiff(nextDiff);
        // Notes written while this request was in flight win over its answer.
        if (commentsEpoch.current === epoch) setComments(nextComments);
      } catch (loadError) {
        if (seq !== requestSeq.current) return;
        setError(errorMessage(loadError));
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    wantedRequest.current = request;
    if (!request) {
      // Nothing is wanted any more: a late answer from the closed task must
      // not be drawn either.
      requestSeq.current += 1;
      setDiff(null);
      setComments([]);
      setError(null);
      setLoading(false);
      return;
    }
    void load(request);
  }, [load, request, refreshKey]);

  // A new task or a new selection starts at the head of its file.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [task?.id, targetKey]);

  useEffect(() => {
    if (!displayedDiff) {
      setHighlights(new Map());
      return;
    }

    let cancelled = false;
    const hunks: Array<{ file: DiffFile; hunk: DiffHunk }> = [];
    let budget = MAX_HIGHLIGHT_TOTAL_LINES;
    for (const file of displayedDiff.files) {
      const lines = file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0);
      if (lines === 0 || lines > MAX_HIGHLIGHT_FILE_LINES || lines > budget) continue;
      budget -= lines;
      for (const hunk of file.hunks) hunks.push({ file, hunk });
    }

    void Promise.all(
      hunks.map(async ({ file, hunk }) => ({
        hunk,
        result: await highlightHunk(hunk, file.path),
      })),
    ).then((results) => {
      if (cancelled) return;
      const next = new Map<DiffHunk, HunkHighlight>();
      for (const { hunk, result } of results) {
        if (result) next.set(hunk, result);
      }
      setHighlights(next);
    });

    return () => {
      cancelled = true;
    };
  }, [displayedDiff]);

  /**
   * The answer restricted to the selected file. A path-filtered diff contains
   * that file only; if it does not, the rows stay empty and the panel says the
   * file is not in this comparison instead of drawing another patch.
   */
  const targetFile = useMemo(
    () => pickTargetFile(displayedDiff?.files ?? [], targetPath),
    [displayedDiff, targetPath],
  );
  const targetMissing = targetPath !== null && displayedDiff !== null && targetFile === null;
  /**
   * The open file has no change on this side: the other side is offered as an
   * explicit action, built from the store's own status, never switched into.
   */
  const otherSide = useMemo(
    () => (target ? otherSideAction(target, statusFiles) : null),
    [statusFiles, target],
  );
  const shownDiff = useMemo<GitDiff | null>(() => {
    if (!displayedDiff || targetPath === null) return displayedDiff;
    const files = targetFile ? [targetFile] : [];
    if (files.length === displayedDiff.files.length && files[0] === displayedDiff.files[0]) {
      return displayedDiff;
    }
    return { ...displayedDiff, files };
  }, [displayedDiff, targetPath, targetFile]);

  /**
   * Core places notes against the whole comparison; with one file open, notes
   * of the other files belong in `Outside this patch` with their reason.
   */
  const placedComments = useMemo(
    () => restrictComments(comments, targetPath),
    [comments, targetPath],
  );

  const rows = useMemo(
    () => buildRows(shownDiff, placedComments, composer, targetPath !== null),
    [shownDiff, placedComments, composer, targetPath],
  );

  /** Notes that are real but not on this patch, grouped by why. */
  const outsideGroups = useMemo(() => groupOutsideComments(placedComments), [placedComments]);
  const outsideOpenNotes = useMemo(() => openOutsideComments(placedComments), [placedComments]);

  const editIndex = activeEdit ? rows.findIndex((row) => row.key === activeEdit.rowKey) : -1;
  const rangeExtractor = useCallback(
    (range: Parameters<typeof defaultRangeExtractor>[0]) => {
      const visible = defaultRangeExtractor(range);
      // Scrolling away from the row must not unmount its unsaved text.
      return editIndex < 0 || visible.includes(editIndex)
        ? visible
        : [...visible, editIndex].sort((a, b) => a - b);
    },
    [editIndex],
  );
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const row = rows[index];
      return row ? estimateRowSize(row) : 0;
    },
    getItemKey: (index) => rows[index]?.key ?? index,
    rangeExtractor,
    overscan: 10,
    scrollPaddingStart: 32,
  });

  // The composer row can be added below the viewport; bring it into view.
  useEffect(() => {
    if (!composer) return;
    const index = rows.findIndex((row) => row.kind === 'composer');
    if (index >= 0) virtualizer.scrollToIndex(index);
  }, [composer, rows, virtualizer]);

  // "Open" on an off-patch note scrolls to it once the matching mode has loaded.
  useEffect(() => {
    if (!focusCommentId) return;
    const index = rows.findIndex(
      (row) => row.kind === 'comment' && row.comment.id === focusCommentId,
    );
    if (index >= 0) {
      virtualizer.scrollToIndex(index);
      setFocusCommentId(null);
      return;
    }
    // The target view is loaded and the note is still off-patch (committed, or
    // outside the hunks): its excerpt in the outside area is all there is.
    if (!loading) setFocusCommentId(null);
  }, [focusCommentId, loading, rows, virtualizer]);

  const virtualItems = virtualizer.getVirtualItems();
  const changeBlocks = useMemo(() => changeBlockStarts(rows), [rows]);
  const changeStartRows = useMemo(
    () => new Set(changeBlocks.map((index) => rows[index])),
    [changeBlocks, rows],
  );
  const [jumpedTo, setJumpedTo] = useState<DiffRow | null>(null);
  const firstVisible = virtualizer.range?.startIndex ?? 0;
  const lastVisible = virtualizer.range?.endIndex ?? firstVisible;
  const jumpedIndex = jumpedTo === null ? -1 : rows.indexOf(jumpedTo);
  const jumpVisible = jumpedIndex >= firstVisible && jumpedIndex <= lastVisible;
  const currentChange = jumpVisible ? jumpedIndex : firstVisible;
  const previousChange = changeBlocks.findLast((index) => index < currentChange);
  const nextChange = changeBlocks.find((index) => index >= currentChange + Number(jumpVisible));

  function jumpToChange(index: number): void {
    setJumpedTo(rows[index] ?? null);
    virtualizer.scrollToIndex(index, { align: 'start' });
  }

  /**
   * Escape cancels the comment composer before anything else wants the key:
   * with no composer open the center closes the `Diff` tab instead.
   */
  useEffect(() => {
    if (composer === null) return;
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setComposer(null);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [composer]);

  // Use the viewport, not the overscan rows, to find the current file.
  const stickyFile = useMemo(() => {
    for (let index = firstVisible; index >= 0; index -= 1) {
      const row = rows[index];
      if (row?.kind === 'stale-file') return null;
      if (row?.kind === 'file') return index === firstVisible ? null : row.file;
    }
    return null;
  }, [firstVisible, rows]);

  function openComposer(file: DiffFile, line: DiffLine, extend: boolean): void {
    const side: CommentSide = line.type === 'del' ? 'old' : 'new';
    const number = side === 'old' ? line.oldLine : line.newLine;
    if (!number) return;
    setComposer((current) => {
      // Shift+click on another line grows the draft range on the same side.
      if (extend && current && current.filePath === file.path && current.side === side) {
        return {
          ...current,
          line: Math.min(current.line, number),
          endLine: Math.max(current.endLine, number),
        };
      }
      return { filePath: file.path, line: number, endLine: number, side, staged: file.staged };
    });
    if (!extend) setDraft('');
  }

  async function addComment(): Promise<void> {
    if (!task || !composer || !draft.trim()) return;
    setBusy(true);
    try {
      const comment = await client.invoke('comments.create', {
        taskId: task.id,
        filePath: composer.filePath,
        line: composer.line,
        endLine: composer.endLine,
        side: composer.side,
        body: draft.trim(),
        // The comparison is stored with the note: its sides decide what the
        // anchor follows after the file or the index moves.
        anchor: {
          mode,
          baseRef: diff?.descriptor.baseRef ?? null,
          staged: composer.staged,
        },
      });
      // The note was just written on a visible row of this view.
      commentsEpoch.current += 1;
      setComments((prev) => [...prev, { ...comment, placement: { kind: 'inline' } }]);
      setComposer(null);
      setDraft('');
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function updateComment(
    comment: ReviewComment,
    patch: { body?: string; status?: 'open' | 'resolved' },
  ): Promise<void> {
    setBusy(true);
    try {
      const next = await client.invoke('comments.update', {
        commentId: comment.id,
        ...(patch.body ? { body: patch.body } : {}),
        ...(patch.status ? { status: patch.status } : {}),
      });
      // Editing or resolving a note does not move it; keep the placement.
      commentsEpoch.current += 1;
      setComments((prev) =>
        prev.map((item) =>
          item.id === next.id
            ? {
                ...item,
                body: next.body,
                status: next.status,
                excerpt: next.excerpt,
                updatedAt: next.updatedAt,
              }
            : item,
        ),
      );
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function removeComment(comment: ReviewComment): Promise<void> {
    setBusy(true);
    try {
      await client.invoke('comments.remove', { commentId: comment.id });
      commentsEpoch.current += 1;
      setComments((prev) => prev.filter((item) => item.id !== comment.id));
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Sends one note or a batch. Without a live session the note is copied to the
   * clipboard and the panel says so: a saved note is never silently dropped.
   */
  async function sendComments(targets: ReviewComment[]): Promise<void> {
    if (targets.length === 0 || busy) return;
    setBusy(true);
    try {
      const sentTexts: string[] = [];
      const unsentTexts: string[] = [];
      let failure: string | undefined;

      for (const comment of targets) {
        const result = await client.invoke('comments.send', {
          commentId: comment.id,
          ...(activeSession ? { sessionId: activeSession.id } : {}),
        });
        if (result.sent) sentTexts.push(result.text);
        else {
          unsentTexts.push(result.text);
          failure = result.reason ?? failure;
        }
      }

      if (targets.length === 1) {
        const notice = sendFailureNotice(
          sentTexts.length === 1 ? undefined : failure,
          activeSession?.title ?? null,
        );
        if (notice.copy) await copyNotes(unsentTexts);
        onNotify(notice.level, notice.message);
      } else {
        if (unsentTexts.length > 0) await copyNotes(unsentTexts);
        const level = unsentTexts.length === 0 ? 'info' : 'warn';
        onNotify(
          level,
          batchSendSummary(sentTexts.length, unsentTexts.length, activeSession?.title ?? null),
        );
      }
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function copyNotes(texts: string[]): Promise<void> {
    if (texts.length === 0) return;
    try {
      await client.invoke('clipboard.write', { text: texts.join('\n') });
    } catch {
      // clipboard access is a convenience here; the message already explains it
    }
  }

  /** Opens an off-patch note: switch to its comparison, then scroll to it. */
  function openComment(comment: CommentView): void {
    setFocusCommentId(comment.id);
    if (needsModeSwitch(comment, mode)) setMode(openTargetMode(comment, mode));
  }

  /** Stage or unstage one file without leaving the diff; the file stays on disk. */
  async function changeStage(file: DiffFile, action: 'stage' | 'unstage'): Promise<void> {
    if (!task) return;
    setBusy(true);
    try {
      await client.invoke(action === 'stage' ? 'git.stage' : 'git.unstage', {
        taskId: task.id,
        paths: [file.path],
      });
      // Other panels show the same index, so the whole window refreshes.
      onChanged();
      // Only the view that was on screen reloads, with the same file and side.
      if (request) await load(request);
    } catch (stageError) {
      onNotify('error', errorMessage(stageError));
    } finally {
      setBusy(false);
    }
  }

  async function discardChange(): Promise<void> {
    if (busy || !discard || discard.request !== request) return;
    const { row } = discard;
    setBusy(true);
    setDiscard(null);
    try {
      await client.invoke('git.discardChange', {
        taskId: request.taskId,
        path: row.file.path,
        expanded: request.path !== null,
        hunk: row.hunk,
        start: row.lineIndex,
      });
      onChanged();
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      if (wantedRequest.current === request) await load(request);
      setBusy(false);
    }
  }

  /** Back to every file of the comparison, without leaving the tab. */
  function showAllFiles(): void {
    if (!task) return;
    clearDiffSelection(snapshotStore, task.id);
  }

  /** Opens the other side of the open file through the store's selection. */
  function switchSide(side: GitSide): void {
    if (!task || !target) return;
    snapshotStore.updateMemory(task.id, { selection: { path: target.path, mode: side } });
  }

  function renderRow(row: DiffRow) {
    switch (row.kind) {
      case 'file':
        return (
          <DiffFileHeader
            file={row.file}
            mode={mode}
            busy={busy || activeEdit !== null}
            onStage={(action) => void changeStage(row.file, action)}
          />
        );
      case 'empty':
        return <div className="diff-empty">{emptyDiffLabel(row.file)}</div>;
      case 'stale-file':
        return (
          <header className="diff-file-head">
            <span className="git-letter tone-deleted">?</span>
            <span className="diff-path" title={row.filePath}>
              {row.filePath}
            </span>
            <span className="diff-stat">outdated</span>
          </header>
        );
      case 'hunk':
        return (
          <div className="diff-hunk-head" title={row.hunk.header}>
            <span className="diff-hunk-title">{row.hunk.section || 'Change block'}</span>
          </div>
        );
      case 'line': {
        const tokens = highlights.get(row.hunk)?.lines[row.lineIndex] ?? null;
        const newLine = row.line.newLine;
        const editing = activeEdit?.rowKey === row.key && newLine !== null;
        const canEdit =
          request !== null &&
          diff !== null &&
          mode !== 'staged' &&
          diff.descriptor.mode === mode &&
          !row.file.staged &&
          !row.file.binary &&
          newLine !== null;
        const canDiscard =
          request !== null &&
          diff?.descriptor.mode === mode &&
          (mode === 'both' || mode === 'unstaged') &&
          !row.file.staged &&
          row.file.status === 'modified' &&
          row.file.oldPath === row.file.path &&
          changeStartRows.has(row);
        const selected =
          composer !== null &&
          composer.filePath === row.file.path &&
          composer.side === row.side &&
          row.anchor !== null &&
          row.anchor >= composer.line &&
          row.anchor <= composer.endLine;
        const renderCommentButton = (edge: 'left' | 'right') => {
          if (row.anchor === null) return null;
          const label = `Comment on ${row.side} line ${row.anchor}`;
          return (
            <button
              type="button"
              className={`diff-comment-btn diff-comment-btn-${edge}`}
              aria-label={label}
              title={`${label} (Shift+click to extend a range)`}
              onClick={(event) => openComposer(row.file, row.line, event.shiftKey)}
            >
              <PlusIcon size={12} />
            </button>
          );
        };
        return (
          <div
            className={`diff-line diff-line-reviewable diff-${row.line.type} ${selected ? 'diff-line-selected' : ''}`}
          >
            {renderCommentButton('left')}
            <DiffLineContent
              line={row.line}
              tokens={tokens}
              editor={
                editing ? (
                  <DiffLineEditor
                    client={client}
                    target={activeEdit.target}
                    lineNumber={newLine}
                    hunk={row.hunk}
                    onClose={() => setEditTarget(null)}
                    onSaved={() => {
                      setEditTarget(null);
                      onChanged();
                      if (request) void load(request);
                    }}
                  />
                ) : null
              }
            />
            {editing ? null : renderCommentButton('right')}
            {canEdit && !editing ? (
              <button
                type="button"
                className="diff-edit-btn"
                title="Edit this line"
                aria-label={`Edit line ${newLine} in ${row.file.path}`}
                disabled={busy || loading || activeEdit !== null}
                onClick={() =>
                  setEditTarget({
                    target: { taskId: request.taskId, path: row.file.path, mode },
                    request,
                    rowKey: row.key,
                    diff,
                  })
                }
              >
                <PencilIcon size={13} />
              </button>
            ) : null}
            {canDiscard ? (
              <button
                type="button"
                className="diff-discard-btn"
                title="Undo this change"
                aria-label={`Undo change in ${row.file.path} at line ${row.anchor}`}
                disabled={busy || loading || activeEdit !== null}
                onClick={() => setDiscard({ request, row })}
              >
                <RestoreIcon size={13} />
              </button>
            ) : null}
          </div>
        );
      }
      case 'comment':
        return (
          <CommentThread
            comment={row.comment}
            activeSession={activeSession}
            busy={busy}
            onSend={() => void sendComments([row.comment])}
            onResolve={() =>
              void updateComment(row.comment, {
                status: row.comment.status === 'resolved' ? 'open' : 'resolved',
              })
            }
            onSaveEdit={(body) => void updateComment(row.comment, { body })}
            onDelete={() => void removeComment(row.comment)}
          />
        );
      case 'composer':
        return (
          <div className="comment-composer">
            <div className="comment-composer-head">
              {row.composer.filePath}:{formatRange(row.composer)}{' '}
              <span className="muted">({row.composer.side} line)</span>
            </div>
            <textarea
              autoFocus
              rows={3}
              value={draft}
              placeholder="Leave a review note…"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                  event.preventDefault();
                  void addComment();
                }
                if (event.key === 'Escape') setComposer(null);
              }}
            />
            <div className="comment-composer-hint">
              Shift+click another + to extend the range; Esc cancels.
            </div>
            <div className="comment-composer-actions">
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !draft.trim()}
                onClick={() => void addComment()}
              >
                Add comment
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setComposer(null)}>
                Cancel
              </Button>
            </div>
          </div>
        );
      default:
        return null;
    }
  }

  const phase = panelPhase({ loading, error, hasData: diff !== null });

  if (!task) {
    return <EmptyState title="No workspace selected">Select a task to review its diff.</EmptyState>;
  }

  if (phase === 'error') {
    return (
      <div className="diff-panel">
        <DiffHead
          descriptor={diff?.descriptor ?? null}
          count={diff?.files.length ?? null}
          mode={mode}
          counts={counts}
          target={target}
          loading={loading}
          onMode={setMode}
          onRefresh={() => request && void load(request)}
        />
        <ErrorState title="Diff unavailable" onRetry={() => request && void load(request)}>
          {error}
        </ErrorState>
      </div>
    );
  }

  if (phase !== 'ready' || !diff) {
    return <DiffPanelSkeleton />;
  }

  return (
    <div className="diff-panel">
      <DiffHead
        descriptor={diff.descriptor}
        count={targetMissing ? null : diff.files.length}
        mode={mode}
        counts={counts}
        target={target}
        loading={loading}
        onMode={setMode}
        onRefresh={() => request && void load(request)}
        onShowAll={target ? showAllFiles : undefined}
        editing={activeEdit !== null}
        onPrevious={previousChange === undefined ? undefined : () => jumpToChange(previousChange)}
        onNext={nextChange === undefined ? undefined : () => jumpToChange(nextChange)}
      />

      <OutsidePatchNotes
        comments={placedComments}
        groups={outsideGroups}
        openCount={outsideOpenNotes.length}
        expanded={outsideOpen}
        busy={busy}
        activeSession={activeSession}
        onToggle={() => setOutsideOpen((open) => !open)}
        onOpen={openComment}
        onSend={(comment) => void sendComments([comment])}
        onSendAll={() => void sendComments(outsideOpenNotes)}
        onResolve={(comment) =>
          void updateComment(comment, {
            status: comment.status === 'resolved' ? 'open' : 'resolved',
          })
        }
        onSaveEdit={(comment, body) => void updateComment(comment, { body })}
        onDelete={(comment) => void removeComment(comment)}
      />

      <div className="diff-body">
        <div className="diff-scroll" ref={scrollRef}>
          {targetMissing && target ? (
            <div className="diff-missing">
              <p className="diff-missing-text" role="status">
                {missingTargetMessage(target, mode)}
              </p>
              <div className="diff-missing-actions">
                {otherSide ? (
                  <button
                    type="button"
                    className="mini-btn"
                    data-testid="diff-other-side"
                    title={`Open ${target.path} on its ${otherSide.mode} side`}
                    onClick={() => switchSide(otherSide.mode)}
                  >
                    {otherSide.label}
                  </button>
                ) : null}
                {target ? (
                  <button className="diff-missing-back" onClick={showAllFiles}>
                    Show all files
                  </button>
                ) : null}
              </div>
            </div>
          ) : displayedDiff?.files.length === 0 ? (
            <div className="panel-empty">
              {emptyDiffMessage(mode, counts, diff.descriptor.baseRef)}
            </div>
          ) : null}

          <div className="diff-rows" style={{ height: virtualizer.getTotalSize() }}>
            {virtualItems.map((item) => {
              const row = rows[item.index];
              if (!row) return null;
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  className="diff-row"
                  style={{ transform: `translateY(${item.start}px)` }}
                >
                  {renderRow(row)}
                </div>
              );
            })}
          </div>
        </div>

        {stickyFile ? <DiffFileHeader file={stickyFile} mode={mode} sticky /> : null}
      </div>
      {discard && discard.request === request ? (
        <ConfirmAction
          request={{
            title: 'Undo this change?',
            body: [
              `${discard.row.file.path}:${discard.row.anchor}`,
              'This discards only this block of unstaged changes. Staged changes are kept.',
            ],
            acceptLabel: 'Undo change',
            destructive: true,
          }}
          onAccept={() => void discardChange()}
          onCancel={() => setDiscard(null)}
        />
      ) : null}
    </div>
  );
}

function DiffHead({
  descriptor,
  count,
  mode,
  counts,
  target = null,
  loading,
  onMode,
  onRefresh,
  onShowAll,
  onPrevious,
  onNext,
  editing = false,
}: {
  descriptor: DiffDescriptor | null;
  count: number | null;
  mode: DiffMode;
  counts: SideCounts;
  target?: GitSelection | null;
  loading: boolean;
  onMode: (mode: DiffMode) => void;
  onRefresh: () => void;
  /** Drops the single-file filter; absent while the whole patch is shown. */
  onShowAll?: (() => void) | undefined;
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
  editing?: boolean;
}) {
  const hint = DIFF_MODE_OPTIONS.find((option) => option.mode === mode)?.hint ?? '';
  const comparison = describeDiff(descriptor);
  return (
    <div className="diff-toolbar">
      <div className={`diff-toolbar-title${target ? ' diff-target-bar' : ''}`}>
        {target ? (
          <span className="diff-target-label" title={target.path}>
            {targetLabel(target)}
          </span>
        ) : (
          <span className="diff-target-label" title={hint}>
            {comparison}
            {count !== null ? ` · ${count} file${count === 1 ? '' : 's'}` : ''}
          </span>
        )}
        {onShowAll ? (
          <button
            type="button"
            className="mini-btn"
            data-testid="diff-show-all"
            disabled={editing}
            onClick={onShowAll}
          >
            Show all files
          </button>
        ) : null}
      </div>

      {/* The switch is part of the panel: the compared side is explicit, never inferred. */}
      <div className="diff-modes" role="tablist" aria-label="Diff comparison">
        {DIFF_MODE_OPTIONS.map((option) => (
          <button
            key={option.mode}
            role="tab"
            aria-selected={mode === option.mode}
            className={`mini-btn diff-mode ${mode === option.mode ? 'selected' : ''}`}
            title={option.hint}
            disabled={editing}
            onClick={() => onMode(option.mode)}
          >
            {option.label}
            {option.mode === 'staged' && counts.staged > 0 ? ` ${counts.staged}` : ''}
            {option.mode === 'unstaged' && counts.unstaged > 0 ? ` ${counts.unstaged}` : ''}
          </button>
        ))}
      </div>
      <div className="diff-head-actions">
        <button
          type="button"
          className="icon-btn tiny diff-previous-change"
          title="Previous change"
          aria-label="Previous change"
          disabled={!onPrevious}
          onClick={onPrevious}
        >
          <ChevronIcon />
        </button>
        <button
          type="button"
          className="icon-btn tiny diff-next-change"
          title="Next change"
          aria-label="Next change"
          disabled={!onNext}
          onClick={onNext}
        >
          <ChevronIcon />
        </button>
        <button
          type="button"
          className="icon-btn tiny"
          title={loading ? 'Refreshing diff' : 'Refresh'}
          aria-label="Refresh"
          onClick={onRefresh}
          disabled={loading}
        >
          <RefreshIcon />
        </button>
      </div>
    </div>
  );
}

function DiffLineContent({
  line,
  tokens,
  editor,
}: {
  line: DiffLine;
  tokens: HunkHighlight['lines'][number];
  editor?: ReactNode;
}) {
  return (
    <>
      <span
        className="diff-num"
        title={line.oldLine !== null ? `Old line ${line.oldLine}` : undefined}
      >
        {line.newLine ?? line.oldLine ?? ''}
      </span>
      <span className="diff-sign">
        {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
      </span>
      <div className="diff-text">
        {editor ??
          (tokens?.length
            ? tokens.map((token, index) => (
                <span key={index} style={tokenStyle(token)}>
                  {token.content}
                </span>
              ))
            : line.text || ' ')}
      </div>
    </>
  );
}

function emptyDiffLabel(file: DiffFile): string {
  if (file.binary) return 'Binary file';
  if (file.modeChanged) return 'File mode changed';
  return 'No textual hunks';
}

function DiffFileHeader({
  file,
  mode,
  busy = false,
  sticky = false,
  onStage,
  onAskAgent,
}: {
  file: DiffFile;
  mode: DiffMode;
  busy?: boolean;
  sticky?: boolean;
  onStage?: (action: 'stage' | 'unstage') => void;
  /** Read-only views hand the file to an agent session instead of staging it. */
  onAskAgent?: (() => void) | undefined;
}) {
  // `both` mixes sides, so the row says which one it is; in the single-side
  // modes the mode switch above already does.
  const badge = fileSideBadge(file, mode);
  const action = onStage ? fileStageAction(file, mode) : null;
  return (
    <header className={`diff-file-head ${sticky ? 'diff-file-head-sticky' : ''}`}>
      <span className={`git-letter ${diffStatusTone(file.status)}`}>
        {diffStatusLetter(file.status)}
      </span>
      <span
        className="diff-path"
        title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
      >
        {file.path}
      </span>
      {file.oldPath && file.oldPath !== file.path ? (
        <span className="commit-old-path" title={file.oldPath}>
          ← {file.oldPath}
        </span>
      ) : null}
      {badge ? <span className={`diff-side ${badge}`}>{badge}</span> : null}
      <span className="diff-stat">
        <em>+{file.additions}</em> <del>-{file.deletions}</del>
      </span>
      {action && onStage ? (
        <button
          className="mini-btn"
          disabled={busy}
          title={
            action === 'stage'
              ? 'Stage this file; the working tree copy stays as it is'
              : 'Unstage this file; the working tree copy stays as it is'
          }
          onClick={() => onStage(action)}
        >
          {action === 'stage' ? 'Stage' : 'Unstage'}
        </button>
      ) : null}
      {onAskAgent ? (
        <button
          type="button"
          className="diff-ask-btn"
          data-testid="history-file-ask"
          data-path={file.path}
          title={`Ask an agent about ${file.path} in this commit: its ref and summary, not the patch`}
          onClick={onAskAgent}
        >
          Ask Agent
        </button>
      ) : null}
    </header>
  );
}

function CommentThread({
  comment,
  activeSession,
  busy,
  onSend,
  onResolve,
  onSaveEdit,
  onDelete,
}: {
  comment: ReviewComment;
  activeSession: Session | null;
  busy: boolean;
  onSend: () => void;
  onResolve: () => void;
  onSaveEdit: (body: string) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(comment.body);

  function save(): void {
    const body = editDraft.trim();
    if (!body || body === comment.body) {
      setEditing(false);
      return;
    }
    onSaveEdit(body);
    setEditing(false);
  }

  return (
    <div className={`comment-thread ${comment.status === 'resolved' ? 'resolved' : ''}`}>
      <div className="comment-head">
        <span className={`comment-status ${comment.status}`}>{comment.status}</span>
        <span className="comment-anchor">
          {comment.filePath}:{formatRange(comment)}
        </span>
      </div>
      {comment.stale ? (
        <div className="comment-stale">
          The anchored line was removed or changed; this note may no longer apply.
        </div>
      ) : null}
      {editing ? (
        <div className="comment-edit">
          <textarea
            autoFocus
            rows={3}
            value={editDraft}
            onChange={(event) => setEditDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                event.preventDefault();
                save();
              }
              if (event.key === 'Escape') setEditing(false);
            }}
          />
          <div className="comment-actions">
            <button className="comment-action primary" onClick={save} disabled={busy}>
              Save
            </button>
            <button className="comment-action" onClick={() => setEditing(false)} disabled={busy}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="comment-body">{comment.body}</div>
      )}
      <div className="comment-actions">
        <button
          className="comment-action primary"
          onClick={onSend}
          disabled={busy}
          title={
            activeSession
              ? `Send to ${activeSession.title}`
              : 'No running session: the note goes to the clipboard instead'
          }
        >
          <SendIcon size={11} />
          {activeSession ? `Send to ${activeSession.title}` : 'Send (no session)'}
        </button>
        <button
          className="comment-action"
          onClick={() => {
            setEditDraft(comment.body);
            setEditing(true);
          }}
          disabled={busy}
        >
          Edit
        </button>
        <button className="comment-action" onClick={onResolve} disabled={busy}>
          <CheckIcon size={11} />
          {comment.status === 'resolved' ? 'Reopen' : 'Resolve'}
        </button>
        <button className="comment-action danger" onClick={onDelete} disabled={busy}>
          <TrashIcon size={11} />
          Delete
        </button>
      </div>
    </div>
  );
}

/**
 * Notes that are real but not on the current patch: staged away, committed,
 * written against another comparison, or on a file this patch does not touch.
 * Distinct from the stale notes (whose text is gone), always counted, and with
 * the same actions as an inline note: open, send, edit, resolve, delete.
 */
function OutsidePatchNotes({
  comments,
  groups,
  openCount,
  expanded,
  busy,
  activeSession,
  onToggle,
  onOpen,
  onSend,
  onSendAll,
  onResolve,
  onSaveEdit,
  onDelete,
}: {
  comments: CommentView[];
  groups: OutsideSection[];
  openCount: number;
  expanded: boolean;
  busy: boolean;
  activeSession: Session | null;
  onToggle: () => void;
  onOpen: (comment: CommentView) => void;
  onSend: (comment: CommentView) => void;
  onSendAll: () => void;
  onResolve: (comment: CommentView) => void;
  onSaveEdit: (comment: CommentView, body: string) => void;
  onDelete: (comment: CommentView) => void;
}) {
  const total = groups.reduce((sum, group) => sum + group.count, 0);
  if (total === 0) return null;

  return (
    <section
      className={`outside-notes ${expanded ? 'expanded' : ''}`}
      aria-label="Notes outside this patch"
    >
      <header className="outside-head">
        <button className="outside-toggle" onClick={onToggle} aria-expanded={expanded}>
          <ChevronIcon size={11} />
          <span className="section-label">Outside this patch</span>
        </button>
        <span className="outside-counts">{outsideSummary(comments)}</span>
        {expanded && openCount > 0 ? (
          <button
            className="mini-btn"
            onClick={onSendAll}
            disabled={busy}
            title={
              activeSession
                ? `Send ${openCount} open note(s) to ${activeSession.title}`
                : 'No running session: the notes go to the clipboard instead'
            }
          >
            Send open ({openCount})
          </button>
        ) : null}
      </header>

      {expanded
        ? groups.map((group) => (
            <div className="outside-group" key={group.reason}>
              <div className="outside-group-head">
                <span className={`outside-reason ${group.reason}`}>{group.label}</span>
                <span className="outside-group-count">{group.count}</span>
                <span className="outside-group-hint">{group.hint}</span>
              </div>
              {group.comments.map((comment) => (
                <OutsideNote
                  key={comment.id}
                  comment={comment}
                  busy={busy}
                  onOpen={() => onOpen(comment)}
                  onSend={() => onSend(comment)}
                  onResolve={() => onResolve(comment)}
                  onSaveEdit={(body) => onSaveEdit(comment, body)}
                  onDelete={() => onDelete(comment)}
                />
              ))}
            </div>
          ))
        : null}
    </section>
  );
}

function OutsideNote({
  comment,
  busy,
  onOpen,
  onSend,
  onResolve,
  onSaveEdit,
  onDelete,
}: {
  comment: CommentView;
  busy: boolean;
  onOpen: () => void;
  onSend: () => void;
  onResolve: () => void;
  onSaveEdit: (body: string) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(comment.body);

  function save(): void {
    const body = editDraft.trim();
    if (!body || body === comment.body) {
      setEditing(false);
      return;
    }
    onSaveEdit(body);
    setEditing(false);
  }

  return (
    <div className={`outside-note ${comment.status === 'resolved' ? 'resolved' : ''}`}>
      <div className="comment-head">
        <span className={`comment-status ${comment.status}`}>{comment.status}</span>
        <span className="comment-anchor">
          {comment.filePath}:{formatRange(comment)}
        </span>
        <span className="outside-side">{comment.side}</span>
      </div>

      {comment.excerpt ? <pre className="outside-excerpt">{comment.excerpt}</pre> : null}

      {editing ? (
        <div className="comment-edit">
          <textarea
            autoFocus
            rows={3}
            value={editDraft}
            onChange={(event) => setEditDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                event.preventDefault();
                save();
              }
              if (event.key === 'Escape') setEditing(false);
            }}
          />
          <div className="comment-actions">
            <button className="comment-action primary" onClick={save} disabled={busy}>
              Save
            </button>
            <button className="comment-action" onClick={() => setEditing(false)} disabled={busy}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="comment-body">{comment.body}</div>
      )}

      <div className="comment-actions">
        <button className="comment-action primary" onClick={onSend} disabled={busy}>
          <SendIcon size={11} />
          Send
        </button>
        <button className="comment-action" onClick={onOpen} disabled={busy}>
          Open
        </button>
        <button
          className="comment-action"
          onClick={() => {
            setEditDraft(comment.body);
            setEditing(true);
          }}
          disabled={busy}
        >
          Edit
        </button>
        <button className="comment-action" onClick={onResolve} disabled={busy}>
          <CheckIcon size={11} />
          {comment.status === 'resolved' ? 'Reopen' : 'Resolve'}
        </button>
        <button className="comment-action danger" onClick={onDelete} disabled={busy}>
          <TrashIcon size={11} />
          Delete
        </button>
      </div>
    </div>
  );
}

function buildRows(
  diff: GitDiff | null,
  comments: CommentView[],
  composer: ComposerState | null,
  editorView = false,
): DiffRow[] {
  if (!diff) return [];

  // Core already decided where each note belongs in this view; the panel only
  // draws the ones that matched a row or lost their text. Off-patch notes live
  // in their own area and never disappear.
  const byAnchor = new Map<string, ReviewComment[]>();
  const staleByFile = new Map<string, ReviewComment[]>();
  for (const comment of comments) {
    if (comment.placement.kind === 'outside') continue;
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
  diff.files.forEach((file, fileIndex) => {
    rows.push({ kind: 'file', key: `file:${fileIndex}`, file });

    // Comments whose anchor text disappeared are shown at the top of their
    // file, because there is no line left to attach them to.
    for (const comment of staleByFile.get(file.path) ?? []) {
      rows.push({ kind: 'comment', key: `stale:${comment.id}`, comment });
    }
    staleByFile.delete(file.path);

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

function changeBlockStarts(rows: DiffRow[]): number[] {
  const starts: number[] = [];
  let inChange = false;
  rows.forEach((row, index) => {
    if (row.kind === 'comment' || row.kind === 'composer') return;
    if (row.kind === 'line' && row.line.type === 'meta') return;
    const changed = row.kind === 'line' && (row.line.type === 'add' || row.line.type === 'del');
    if (changed && !inChange) starts.push(index);
    inChange = changed;
  });
  return starts;
}

function anchorKey(filePath: string, side: CommentSide, line: number): string {
  return `${filePath}\u0000${side}\u0000${line}`;
}

function formatRange(value: { line: number; endLine: number }): string {
  return value.endLine > value.line ? `${value.line}-${value.endLine}` : `${value.line}`;
}

function estimateRowSize(row: DiffRow): number {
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
    default:
      return 24;
  }
}

/**
 * One commit's patch, opened from the graph inspector. Read-only by
 * construction: no mode switch, no staging and no review notes, because the
 * working tree and the notes belong to the task's own changes. A single-file
 * request carries `oldPath` so `git diff -M` still detects the rename.
 */
function HistoryDiffPanel({
  client,
  task,
  historyTarget,
  refreshKey,
  sessions,
  selectedSessionId,
  askAgent,
  onNotify,
  returnToGraph,
  onBackToGraph,
  onOpenTarget,
}: {
  client: NestClient;
  task: Task | null;
  historyTarget: HistoryDiffTarget;
  refreshKey: number;
  sessions: Session[];
  selectedSessionId: string | null;
  askAgent: AskAgentHost | null;
  onNotify: (level: 'info' | 'warn' | 'error', message: string) => void;
  returnToGraph: boolean;
  onBackToGraph?: (() => void) | undefined;
  onOpenTarget?: ((target: HistoryDiffTarget) => void) | undefined;
}) {
  const { hash, path, oldPath = null } = historyTarget;
  const taskId = task?.id ?? null;
  const [commit, setCommit] = useState<GitCommit | null>(null);
  const [files, setFiles] = useState<DiffFile[] | null>(null);
  /** Every changed file of the commit, even while one file is requested. */
  const [allFiles, setAllFiles] = useState<CommitFileSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [highlights, setHighlights] = useState<Map<DiffHunk, HunkHighlight>>(new Map());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** Only the newest request may write state; the target can change mid-flight. */
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    if (!taskId) return;
    const seq = (requestSeq.current += 1);
    setLoading(true);
    setError(null);
    try {
      const [next, summary] = await Promise.all([
        client.invoke('git.commitDiff', {
          taskId,
          hash,
          ...(path !== null ? { path } : {}),
          ...(path !== null && oldPath !== null ? { oldPath } : {}),
        }),
        client.invoke('git.commitSummary', { taskId, hash }),
      ]);
      if (seq !== requestSeq.current) return;
      setCommit(next.commit);
      setFiles(next.files);
      setAllFiles(summary.files);
    } catch (loadError) {
      if (seq !== requestSeq.current) return;
      const message = errorMessage(loadError);
      setError(message);
      onNotify('error', message);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [client, hash, oldPath, onNotify, path, taskId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const diff = useMemo<GitDiff | null>(
    () =>
      files === null
        ? null
        : {
            descriptor: {
              mode: 'base',
              baseRef: hash,
              workspaceIncludesIndex: false,
              anchorSide: 'worktree',
            },
            files,
          },
    [files, hash],
  );

  /**
   * `Ask Agent` of the historical diff. The request only names a Git object
   * ref and a summary, so nothing here reads a patch the panel did not already
   * load, and a send never touches the working tree.
   */
  const ask = useAskAgent({
    client,
    taskId,
    sessions,
    selectedSessionId,
    harnesses: askAgent?.harnesses ?? [],
    newSessionDefault: askAgent?.newSessionDefault ?? '',
    onSelectSession: askAgent?.onSelectSession ?? (() => undefined),
    onStartSession: askAgent?.onStartSession ?? (() => undefined),
    onActivateSurface: askAgent?.onActivateSurface ?? (() => undefined),
  });

  /** The commit as the prompt names it, with the summary of all its files. */
  const commitContext = useMemo<AskCommitContext | null>(
    () => (commit === null ? null : askCommitContext(commit, allFiles)),
    [allFiles, commit],
  );

  /** The file each drawn hunk belongs to; a hunk row carries no file itself. */
  const hunkFiles = useMemo(() => {
    const map = new Map<DiffHunk, DiffFile>();
    for (const file of diff?.files ?? []) {
      for (const hunk of file.hunks) map.set(hunk, file);
    }
    return map;
  }, [diff]);

  const openAsk = ask.open;
  const askTargets = useMemo(() => {
    if (askAgent === null || commitContext === null) return null;
    return {
      onFile: (file: DiffFile) =>
        openAsk({ kind: 'file', commit: commitContext, file: askFileContext(file) }),
      onHunk: (file: DiffFile, hunk: DiffHunk) =>
        openAsk({
          kind: 'hunk',
          commit: commitContext,
          file: askFileContext(file),
          hunk: askHunkContext(hunk),
        }),
    };
  }, [askAgent, commitContext, openAsk]);

  useEffect(() => {
    if (!diff) {
      setHighlights(new Map());
      return;
    }
    let cancelled = false;
    const hunks: Array<{ file: DiffFile; hunk: DiffHunk }> = [];
    let budget = MAX_HIGHLIGHT_TOTAL_LINES;
    for (const file of diff.files) {
      const lines = file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0);
      if (lines === 0 || lines > MAX_HIGHLIGHT_FILE_LINES || lines > budget) continue;
      budget -= lines;
      for (const hunk of file.hunks) hunks.push({ file, hunk });
    }
    void Promise.all(
      hunks.map(async ({ file, hunk }) => ({
        hunk,
        highlighted: await highlightHunk(hunk, file.path),
      })),
    ).then((finished) => {
      if (cancelled) return;
      const next = new Map<DiffHunk, HunkHighlight>();
      for (const { hunk, highlighted } of finished) {
        if (highlighted) next.set(hunk, highlighted);
      }
      setHighlights(next);
    });
    return () => {
      cancelled = true;
    };
  }, [diff]);

  // The row model is the working diff's, minus everything that would attach
  // something to a revision nobody checked out.
  const rows = useMemo(() => buildRows(diff, [], null), [diff]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const row = rows[index];
      return row ? estimateRowSize(row) : 0;
    },
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: 10,
  });
  const virtualItems = virtualizer.getVirtualItems();

  if (!task) {
    return <EmptyState title="No workspace selected">Select a task to read a commit.</EmptyState>;
  }

  const selectedFile = path === null ? null : (files?.find((file) => file.path === path) ?? null);
  const subject = commit?.subject ?? '';
  // The graph may hand over the whole selection, so `Previous commit` and
  // `Next commit` step through the commits the user picked without going back.
  const navigation = historyTarget.commitHashes ?? [];
  const position = navigation.indexOf(hash);
  const previousHash = position > 0 ? navigation[position - 1] : undefined;
  const nextHash =
    position >= 0 && position < navigation.length - 1 ? navigation[position + 1] : undefined;
  const fileOptions: ReadonlyArray<{ path: string; oldPath: string | null }> =
    allFiles.length > 0 ? allFiles : (files ?? []);

  const banner = (
    <>
      <div className="diff-head">
        <span className="section-label">
          Commit {shortHash(hash, 10)}
          {files !== null ? ` · ${files.length} file${files.length === 1 ? '' : 's'}` : ''}
        </span>
        <div className="diff-head-actions">
          {navigation.length > 1 && onOpenTarget ? (
            <div className="diff-history-nav" data-testid="history-diff-nav">
              <button
                type="button"
                className="mini-btn"
                data-testid="history-diff-prev"
                disabled={previousHash === undefined}
                title="Open the previous selected commit"
                onClick={() =>
                  previousHash === undefined
                    ? undefined
                    : onOpenTarget({
                        ...historyTarget,
                        hash: previousHash,
                        path: null,
                        oldPath: null,
                      })
                }
              >
                Previous commit
              </button>
              <span className="diff-history-position" data-testid="history-diff-position">
                {position >= 0 ? position + 1 : '–'} / {navigation.length}
              </span>
              <button
                type="button"
                className="mini-btn"
                data-testid="history-diff-next"
                disabled={nextHash === undefined}
                title="Open the next selected commit"
                onClick={() =>
                  nextHash === undefined
                    ? undefined
                    : onOpenTarget({ ...historyTarget, hash: nextHash, path: null, oldPath: null })
                }
              >
                Next commit
              </button>
            </div>
          ) : null}
          {returnToGraph && onBackToGraph ? (
            <button
              type="button"
              className="mini-btn"
              data-testid="history-diff-back"
              onClick={onBackToGraph}
            >
              ← Back to graph
            </button>
          ) : null}
          <button className="mini-btn" onClick={() => void load()} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </div>
      <div className="diff-history-bar" data-testid="history-diff-banner">
        <code className="diff-compare-ref">{shortHash(hash, 10)}</code>
        <span className="diff-history-subject" title={subject}>
          {subject || '(no message)'}
        </span>
        {path !== null ? (
          <span className="diff-target-label" title={path}>
            {path}
          </span>
        ) : null}
      </div>
      {fileOptions.length > 1 && onOpenTarget ? (
        <div className="diff-history-files">
          <select
            className="diff-history-select"
            data-testid="history-diff-file-select"
            aria-label="Commit file"
            value={path ?? ''}
            onChange={(event) => {
              const value = event.target.value;
              if (value === '') {
                onOpenTarget({ ...historyTarget, path: null, oldPath: null });
                return;
              }
              const file = fileOptions.find((candidate) => candidate.path === value);
              if (!file) return;
              onOpenTarget({
                ...historyTarget,
                path: file.path,
                oldPath: file.oldPath ?? null,
              });
            }}
          >
            <option value="">All files ({fileOptions.length})</option>
            {fileOptions.map((file) => (
              <option key={file.path} value={file.path}>
                {file.path}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <div className="diff-mode-hint muted">
        Read-only patch of one commit. Staging, discarding and review notes apply to the working
        diff only.
      </div>
    </>
  );

  if (error !== null && diff === null) {
    return (
      <div className="diff-panel">
        {banner}
        <ErrorState title="Commit patch unavailable" onRetry={() => void load()}>
          {error}
        </ErrorState>
      </div>
    );
  }

  if (diff === null) return <DiffPanelSkeleton />;

  return (
    <div className="diff-panel" data-testid="history-diff-panel">
      {banner}
      <div className="diff-body">
        <div className="diff-scroll" ref={scrollRef}>
          {diff.files.length === 0 ? (
            <div className="panel-empty">
              No file changes in this commit
              {selectedFile ? ` for ${selectedFile.path}` : ''}.
            </div>
          ) : null}

          <div className="diff-rows" style={{ height: virtualizer.getTotalSize() }}>
            {virtualItems.map((item) => {
              const row = rows[item.index];
              if (!row) return null;
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  className="diff-row"
                  style={{ transform: `translateY(${item.start}px)` }}
                >
                  {renderCompareRow(row, highlights, askTargets, hunkFiles)}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {ask.dialog !== null ? <AskAgentDialog {...ask.dialog} /> : null}
    </div>
  );
}

/**
 * A comparison of two revisions, opened from `Compare`, a commit or the branch
 * inspector. Read-only by construction: the working tree, the index and the
 * review notes belong to the task's own patch, never to somebody else's branch.
 */
function CompareDiffPanel({
  client,
  task,
  compareTarget,
  refreshKey,
  onNotify,
}: {
  client: NestClient;
  task: Task | null;
  compareTarget: CompareDiffTarget;
  refreshKey: number;
  onNotify: (level: 'info' | 'warn' | 'error', message: string) => void;
}) {
  const { base, head, path } = compareTarget;
  const taskId = task?.id ?? null;
  const [result, setResult] = useState<{ files: DiffFile[]; mergeBase: string | null } | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [highlights, setHighlights] = useState<Map<DiffHunk, HunkHighlight>>(new Map());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** Only the newest request may write state; the target can change mid-flight. */
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    if (!taskId) return;
    const seq = (requestSeq.current += 1);
    setLoading(true);
    setError(null);
    try {
      const next = await client.invoke('git.compareDiff', {
        taskId,
        base,
        head,
        ...(path !== null ? { path } : {}),
      });
      if (seq !== requestSeq.current) return;
      setResult({ files: next.files, mergeBase: next.mergeBase });
    } catch (loadError) {
      if (seq !== requestSeq.current) return;
      const message = errorMessage(loadError);
      setError(message);
      onNotify('error', message);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [base, client, head, onNotify, path, taskId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const diff = useMemo<GitDiff | null>(
    () =>
      result === null
        ? null
        : {
            descriptor: {
              mode: 'base',
              baseRef: base,
              workspaceIncludesIndex: false,
              anchorSide: 'worktree',
            },
            files: result.files,
          },
    [base, result],
  );

  useEffect(() => {
    if (!diff) {
      setHighlights(new Map());
      return;
    }
    let cancelled = false;
    const hunks: Array<{ file: DiffFile; hunk: DiffHunk }> = [];
    let budget = MAX_HIGHLIGHT_TOTAL_LINES;
    for (const file of diff.files) {
      const lines = file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0);
      if (lines === 0 || lines > MAX_HIGHLIGHT_FILE_LINES || lines > budget) continue;
      budget -= lines;
      for (const hunk of file.hunks) hunks.push({ file, hunk });
    }
    void Promise.all(
      hunks.map(async ({ file, hunk }) => ({
        hunk,
        highlighted: await highlightHunk(hunk, file.path),
      })),
    ).then((finished) => {
      if (cancelled) return;
      const next = new Map<DiffHunk, HunkHighlight>();
      for (const { hunk, highlighted } of finished) {
        if (highlighted) next.set(hunk, highlighted);
      }
      setHighlights(next);
    });
    return () => {
      cancelled = true;
    };
  }, [diff]);

  // No comments and no composer: the row model is the working diff's, minus
  // everything that would attach something to a revision nobody checked out.
  const rows = useMemo(() => buildRows(diff, [], null), [diff]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const row = rows[index];
      return row ? estimateRowSize(row) : 0;
    },
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: 10,
  });
  const virtualItems = virtualizer.getVirtualItems();

  if (!task) {
    return (
      <EmptyState title="No workspace selected">Select a task to compare revisions.</EmptyState>
    );
  }

  const banner = (
    <>
      <div className="diff-head">
        <span className="section-label">
          Diff
          {diff ? ` · ${diff.files.length} file${diff.files.length === 1 ? '' : 's'}` : ''}
        </span>
        <button className="mini-btn" onClick={() => void load()} disabled={loading}>
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>
      <div className="diff-compare-bar" data-testid="diff-compare-banner">
        <span className="diff-compare-label">Comparing</span>
        <code className="diff-compare-ref">{base}</code>
        <span aria-hidden="true">→</span>
        <code className="diff-compare-ref">{head}</code>
        {path !== null ? (
          <span className="diff-target-label" title={path}>
            {path}
          </span>
        ) : null}
      </div>
      <div className="diff-mode-hint muted">
        Read-only comparison of two revisions. Staging, discarding and review notes apply to the
        working diff only.
      </div>
    </>
  );

  if (error !== null && diff === null) {
    return (
      <div className="diff-panel">
        {banner}
        <ErrorState title="Comparison unavailable" onRetry={() => void load()}>
          {error}
        </ErrorState>
      </div>
    );
  }

  if (diff === null) return <DiffPanelSkeleton />;

  return (
    <div className="diff-panel">
      {banner}
      <div className="diff-body">
        <div className="diff-scroll" ref={scrollRef}>
          {diff.files.length === 0 ? (
            <div className="panel-empty">
              No changes between {base} and {head}
              {result?.mergeBase ? ` (from ${result.mergeBase.slice(0, 7)})` : ''}.
            </div>
          ) : null}

          <div className="diff-rows" style={{ height: virtualizer.getTotalSize() }}>
            {virtualItems.map((item) => {
              const row = rows[item.index];
              if (!row) return null;
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  className="diff-row"
                  style={{ transform: `translateY(${item.start}px)` }}
                >
                  {renderCompareRow(row, highlights)}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Where the historical diff sends its `Ask Agent` requests. */
interface HistoryAskTargets {
  onFile: (file: DiffFile) => void;
  onHunk: (file: DiffFile, hunk: DiffHunk) => void;
}

/**
 * One row of the read-only comparison: no notes, no stage, no composer. The
 * historical diff passes the `Ask Agent` targets, so its file headers and hunk
 * headers carry the action; the compare view passes nothing.
 */
function renderCompareRow(
  row: DiffRow,
  highlights: Map<DiffHunk, HunkHighlight>,
  ask?: HistoryAskTargets | null,
  hunkFiles?: Map<DiffHunk, DiffFile>,
) {
  switch (row.kind) {
    case 'file':
      return (
        <DiffFileHeader
          file={row.file}
          mode="base"
          onAskAgent={ask ? () => ask.onFile(row.file) : undefined}
        />
      );
    case 'empty':
      return <div className="diff-empty">{emptyDiffLabel(row.file)}</div>;
    case 'hunk': {
      const file = hunkFiles?.get(row.hunk) ?? null;
      return (
        <div className="diff-hunk-head">
          <span className="diff-hunk-title">{row.hunk.header}</span>
          {ask && file ? (
            <button
              type="button"
              className="diff-ask-btn"
              data-testid="history-hunk-ask"
              data-hunk={row.hunk.header}
              title="Ask an agent about this hunk: both line ranges and its patch"
              onClick={() => ask.onHunk(file, row.hunk)}
            >
              Ask Agent
            </button>
          ) : null}
        </div>
      );
    }
    case 'line': {
      const tokens = highlights.get(row.hunk)?.lines[row.lineIndex] ?? null;
      return (
        <div className={`diff-line diff-${row.line.type}`}>
          <DiffLineContent line={row.line} tokens={tokens} />
        </div>
      );
    }
    default:
      return null;
  }
}
