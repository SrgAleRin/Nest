import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { DEFAULT_DIFF_MODE } from '@nest/shared';
import type {
  CommentBulkAction,
  CommentSide,
  CommentView,
  DiffEditMode,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffMode,
  FileEncoding,
  GitDiff,
  GitFile,
  NestClient,
  ReviewComment,
  Session,
  Task,
} from '@nest/shared';
import { EmptyState, ErrorState } from '@nest/ui';
import { PlusIcon, RestoreIcon } from './Icons';
import { ConfirmAction } from './ConfirmAction';
import { UnavailableDiffDrafts } from './UnavailableDiffDrafts';
import type { CodeMirrorDiffChunksInfo, CodeMirrorDiffHandle } from './CodeMirrorDiffEditor';
import { DiffPanelSkeleton } from './PanelSkeletons';
import { panelPhase } from '../panelState';
import { useGitSnapshotStore } from '../state/GitSnapshotProvider';
import { diffCache } from '../state/diffCache';
import { diffDraftIsCurrent, diffDrafts } from '../state/diffDrafts';
import type { GitSelection, GitSide } from '../state/gitSnapshot';
import type { CompareDiffTarget, FilePreviewTarget, HistoryDiffTarget } from '../state/centerTabs';
import { readDiffShowWhitespace, writeDiffShowWhitespace } from '../diffWhitespace';
import { readDiffWordWrap, writeDiffWordWrap } from '../diffWordWrap';
import { planDiffReload } from '../diffReload';
import {
  diffRequestKey,
  diffSideCounts,
  initialMode,
  isCurrentDiffAnswer,
  isDirectoryTarget,
  isTypingTarget,
  missingTargetMessage,
  otherSideAction,
  pickTargetFiles,
  restrictComments,
  type DiffRequest,
} from '../diffTarget';
import { changeNavigation, rowKeyIndex } from '../diffChangeNavigation';
import {
  allUndoConfirmation,
  allUndoSide,
  fileUndoConfirmation,
  fileUndoSide,
  fileUndoPermission,
  undoAllCounts,
} from '../diffUndo';
import type { UndoPermission } from '../diffUndo';
import type { Notify } from '../hooks/useAppBootstrap';
import { countSides, emptyDiffMessage, truncatedDiffMessage } from '../diffMode';
import {
  batchSendSummary,
  countNotes,
  defaultNotesTab,
  openNoteNavigation,
  pickActiveSession,
  sendFailureNotice,
  sendNotesTargets,
  visibleInlineComments,
  type NotesFilterTab,
} from '../commentPlacement';
import { basename, errorMessage } from '../utils';
import { sessionSending } from '../state/sessionSending';
import { AskAgentDialog } from './AskAgentDialog';
import { NotesDrawer } from './NotesDrawer';
import { useAskAgent } from './useAskAgent';
import { highlightHunk, type HunkHighlight } from '../highlight';
import { resetDiffComposerDrafts } from '../diffEditor/commentLabels';
import { DiffFindBar, useDiffRowSearch } from './diffPanel/find';
import type { DiffRowMatch } from './diffPanel/find';
import { CompareDiffPanel, HistoryDiffPanel } from './diffPanel/history';
import {
  MAX_HIGHLIGHT_FILE_LINES,
  MAX_HIGHLIGHT_TOTAL_LINES,
  type AskAgentHost,
} from './diffPanel/shared';
import {
  CodeMirrorOverview,
  CommentThread,
  DiffFileHeader,
  DiffHead,
  DiffLineContent,
  DiffNoteComposer,
  DiffOverview,
  emptyDiffLabel,
  firstDiffLine,
  useInitialDiffScroll,
} from './diffPanel/chrome';
import {
  MAX_AUTO_EMBEDDED_HUNK_LINES,
  buildRows,
  changeBlockStarts,
  countHunkLines,
  countedNoun,
  embeddedFileKeys,
  estimateRowSize,
  fileEditKey,
  fileIsEditable,
  rowFileKey,
  shouldPrefetchDiffEdit,
  type ComposerState,
  type DiffRow,
} from './diffPanel/rows';
import '../diffTarget.css';

export { buildRows, countedNoun, notesButtonLabel, shouldPrefetchDiffEdit } from './diffPanel/rows';
export type { DiffRow } from './diffPanel/rows';
export { DiffFindBar, useDiffRowSearch } from './diffPanel/find';
export type { DiffRowMatch, DiffRowSearch } from './diffPanel/find';
export {
  CommentThread,
  DiffFileHeader,
  DiffHead,
  DiffLineContent,
  firstDiffLine,
} from './diffPanel/chrome';
export { extractHistoryLineExcerpt, renderCompareRow } from './diffPanel/history';
export type { AskAgentHost } from './diffPanel/shared';
export type { HistoryAskTargets } from './diffPanel/history';

// CodeMirror is only needed once a file is edited in place: keeping the editor
// in its own chunk leaves `@codemirror/*` and `@lezer/*` out of the startup
// bundle.
const CodeMirrorDiffEditor = lazy(() =>
  import('./CodeMirrorDiffEditor').then((module) => ({
    default: module.CodeMirrorDiffEditor,
  })),
);

/** The in-place editor of no file: no changes to navigate and no marks to draw. */
const EMPTY_CM_CHUNKS: CodeMirrorDiffChunksInfo = {
  hasPrevious: false,
  hasNext: false,
  marks: [],
  chunkCount: 0,
};

/**
 * How long `Open` on an off-patch note waits for the in-place editor to mount:
 * about a second of frames before the request is dropped.
 */
const FOCUS_SCROLL_FRAMES = 60;

interface DiffPanelProps {
  client: NestClient;
  task: Task | null;
  sessions: Session[];
  selectedSessionId: string | null;
  refreshKey: number;
  onChanged: () => void;
  onNotify: Notify;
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
  /** Opens a file in the preview tab and positions the Files tree on it. */
  onOpenFile?: (target: FilePreviewTarget) => void;
  /**
   * The `Ask Agent` hand-off of a historical diff: a commit, one of its files or
   * one of its hunks goes to an agent session of the same task. Optional, so a
   * host that cannot reach a session simply never shows the action.
   */
  askAgent?: AskAgentHost | null;
}

/**
 * The patch of the task, or a read-only comparison of two revisions. Two views
 * rather than one flag: the compare view has no sides to stage and no notes to
 * anchor, so it shares only the row model with the working diff.
 */
export function DiffPanel(props: DiffPanelProps) {
  const [showWhitespace, setShowWhitespace] = useState<boolean>(() => readDiffShowWhitespace());
  const toggleWhitespace = useCallback(() => {
    setShowWhitespace((current) => {
      const next = !current;
      writeDiffShowWhitespace(next);
      return next;
    });
  }, []);
  const [wordWrap, setWordWrap] = useState<boolean>(() => readDiffWordWrap());
  const toggleWordWrap = useCallback(() => {
    setWordWrap((current) => {
      const next = !current;
      writeDiffWordWrap(next);
      return next;
    });
  }, []);

  if (props.historyTarget) {
    return (
      <HistoryDiffPanel
        key={JSON.stringify([
          props.task?.id,
          props.historyTarget.hash,
          props.historyTarget.path,
          props.historyTarget.oldPath,
        ])}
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
        onOpenFile={props.onOpenFile}
        showWhitespace={showWhitespace}
        onToggleWhitespace={toggleWhitespace}
        wordWrap={wordWrap}
        onToggleWordWrap={toggleWordWrap}
      />
    );
  }
  if (props.compareTarget) {
    return (
      <CompareDiffPanel
        key={JSON.stringify([
          props.task?.id,
          props.compareTarget.base,
          props.compareTarget.head,
          props.compareTarget.path,
        ])}
        client={props.client}
        task={props.task}
        compareTarget={props.compareTarget}
        refreshKey={props.refreshKey}
        onNotify={props.onNotify}
        onOpenFile={props.onOpenFile}
        showWhitespace={showWhitespace}
        onToggleWhitespace={toggleWhitespace}
        wordWrap={wordWrap}
        onToggleWordWrap={toggleWordWrap}
      />
    );
  }
  return (
    <WorkingDiffPanel
      {...props}
      showWhitespace={showWhitespace}
      onToggleWhitespace={toggleWhitespace}
      wordWrap={wordWrap}
      onToggleWordWrap={toggleWordWrap}
    />
  );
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
  onOpenFile,
  askAgent = null,
  showWhitespace,
  onToggleWhitespace,
  wordWrap,
  onToggleWordWrap,
}: DiffPanelProps & {
  showWhitespace: boolean;
  onToggleWhitespace: () => void;
  wordWrap: boolean;
  onToggleWordWrap: () => void;
}) {
  const targetPath = target?.path ?? null;
  const targetSide = target?.mode ?? null;
  /** An untracked tree opens as one `dir/` row: its diff shows the files inside. */
  const directoryTarget = targetPath !== null && isDirectoryTarget(targetPath);
  /** Path and side of the open row; a change here opens its own view again. */
  const targetKey = targetPath === null ? '' : `${targetPath}\u0000${targetSide ?? ''}`;

  const [mode, setMode] = useState<DiffMode>(() => initialMode(target, DEFAULT_DIFF_MODE));
  /** The selection the mode was opened for; a new row opens on its own side. */
  const [modeTargetKey, setModeTargetKey] = useState(targetKey);
  if (modeTargetKey !== targetKey) {
    // Adjusting during render: the request below is built with the new side, so
    // a fresh row never fires one wasted request for the previous comparison.
    setModeTargetKey(targetKey);
    if (targetSide !== null) setMode(targetSide);
  }

  const taskId = task?.id ?? null;
  /** Exactly what the view asks git for: task, comparison and (maybe) one file. */
  const request = useMemo<DiffRequest | null>(
    () => (taskId ? { taskId, mode, path: targetPath } : null),
    [taskId, mode, targetPath],
  );

  /**
   * Reads the cache only on mount (lazy state) or when the wanted view changes;
   * never on every render, because a cache read moves the LRU entry and this
   * panel re-renders for many reasons (typing, highlights, virtualisation).
   */
  function readInitialWorking(req: DiffRequest | null, version: number) {
    return req === null ? null : diffCache.getWorking(req.taskId, req.mode, req.path, version);
  }

  /**
   * The view whose answer the panel is showing, with the refresh it belongs to.
   * `loaded?.request` is the very object of `request` when the two match, so a
   * switch to a cached file is one render with no state to catch up on.
   */
  const [loaded, setLoaded] = useState<{ request: DiffRequest; version: number } | null>(() =>
    request !== null && readInitialWorking(request, refreshKey) !== null
      ? { request, version: refreshKey }
      : null,
  );
  const loadedRequest = loaded?.request ?? null;
  const [diff, setDiff] = useState<GitDiff | null>(
    () => readInitialWorking(request, refreshKey)?.diff ?? null,
  );
  const [comments, setComments] = useState<CommentView[]>(
    () => readInitialWorking(request, refreshKey)?.comments ?? [],
  );
  /**
   * The `(request, refreshKey)` the cache was last consulted for. It gates the
   * render-phase read below, so a re-render of the same view never touches the
   * cache again. The mount's lazy initializers seed it, so the first render is
   * covered too.
   */
  const [applied, setApplied] = useState<{ request: DiffRequest; version: number } | null>(() =>
    request !== null ? { request, version: refreshKey } : null,
  );
  /** The notes the view is showing; a load that lost the epoch keeps them. */
  const commentsRef = useRef<CommentView[]>(comments);
  commentsRef.current = comments;
  /** What the committed render has applied, for the effect's skip check. */
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const [highlights, setHighlights] = useState<Map<DiffHunk, HunkHighlight>>(new Map());

  const [loading, setLoading] = useState<boolean>(
    () => request !== null && readInitialWorking(request, refreshKey) === null,
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState<{
    request: DiffRequest;
    row: Extract<DiffRow, { kind: 'line' }>;
  } | null>(null);
  /**
   * The undo the panel is confirming: one file or the whole comparison. One
   * field for both, so opening one confirmation drops the other for free.
   */
  const [undo, setUndo] = useState<{ kind: 'file'; file: DiffFile } | { kind: 'all' } | null>(null);
  const [composer, setComposer] = useState<ComposerState | null>(null);
  const [draft, setDraft] = useState('');
  /** Saved note the panel is scrolling to, after "Open" from the notes drawer. */
  const [focusCommentId, setFocusCommentId] = useState<string | null>(null);
  /**
   * The notes drawer is closed by default: the diff owns the whole body until
   * the user asks for the note list, and opening it goes straight to the tab
   * that still needs work.
   */
  const [notesOpen, setNotesOpen] = useState(false);
  const [notesTab, setNotesTab] = useState<NotesFilterTab>('unsent');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** The panel root: the find bar reads it to stay out of a hidden tab. */
  const panelRef = useRef<HTMLDivElement | null>(null);
  /** Escape hatch into the mounted editor: change navigation and line scroll. */
  const cmHandleRef = useRef<CodeMirrorDiffHandle | null>(null);
  /**
   * The change map of the in-place editor, pushed up on every update, and the
   * key of the file it belongs to: marks of a closed file are dropped instead
   * of being drawn over the next one.
   */
  const [cmChunksKey, setCmChunksKey] = useState<string | null>(null);
  const [cmChunksInfo, setCmChunksInfo] = useState<CodeMirrorDiffChunksInfo>(EMPTY_CM_CHUNKS);
  /** The file outgrew the in-place editor; the note explains the plain diff. */
  const [unsupportedNotice, setUnsupportedNotice] = useState<{
    key: string;
    message: string;
  } | null>(null);
  /**
   * Files of the `All files` list whose editor refused them, keyed by task,
   * comparison and path. Such a file keeps the virtualised plain diff and one
   * slim note under its header.
   */
  const [embeddedUnsupported, setEmbeddedUnsupported] = useState<Record<string, string>>({});
  /**
   * Large editable files the user opened in place anyway, keyed like the map
   * above. `Edit in place` adds, `Plain diff` removes.
   */
  const [expandedLargeFiles, setExpandedLargeFiles] = useState<Set<string>>(() => new Set());
  /** Only the newest request may write state; mode or file switches race with reloads. */
  const requestSeq = useRef(0);
  /** The load in flight: the view it reads, its sequence number and the refresh it started at. */
  const inFlight = useRef<{ key: string; seq: number; version: number } | null>(null);
  /** The newest refresh a tick asked for while a load was running; one reload follows. */
  const queuedVersion = useRef<number | null>(null);

  /** Drops the load in flight: its answer belongs to a view that is no longer wanted. */
  function cancelInFlight(): void {
    requestSeq.current += 1;
    inFlight.current = null;
    queuedVersion.current = null;
  }
  /** Hands out composer ids; a new draft note is a new session. */
  const composerSeq = useRef(0);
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
  /**
   * The status a prefetch decision reads. A ref rather than a dependency keeps
   * `load` stable across status ticks that do not change the wanted diff.
   */
  const statusFilesRef = useRef<readonly GitFile[] | null>(statusFiles);
  statusFilesRef.current = statusFiles;

  /**
   * Whether the branch has a commit to restore a tracked file from. Read from
   * the same store as the status, so the undo buttons follow a status tick that
   * turns a fresh repository into one with HEAD.
   */
  const readHasHead = useCallback(
    () => !(task ? (snapshotStore.getTask(task.id)?.status.data?.unborn ?? false) : false),
    [snapshotStore, task],
  );
  const hasHead = useSyncExternalStore(snapshotStore.subscribe, readHasHead);

  /**
   * A switch to a file the panel already has cached is applied during render:
   * `setLoaded` stores the new `request` object itself, so `loadedRequest ===
   * request` holds in the same committed render and neither the previous file
   * nor a false "not in this comparison" can flash for a frame.
   */
  if (
    request !== null &&
    (applied === null || applied.request !== request || applied.version !== refreshKey)
  ) {
    setApplied({ request, version: refreshKey });
    const cached = diffCache.getWorking(request.taskId, request.mode, request.path, refreshKey);
    if (cached !== null) {
      // The cache answers this view: drop any in-flight fetch for the old one.
      cancelInFlight();
      setDiff(cached.diff);
      setLoaded({ request, version: refreshKey });
      setComments(cached.comments);
      setError(null);
      setLoading(false);
    }
  }

  const activeSession = useMemo(
    () => pickActiveSession(sessions, selectedSessionId),
    [sessions, selectedSessionId],
  );

  /**
   * `Send` on one review comment or a batch opens the same agent composer the
   * graph, historical diff and file preview use: pick any live agent session,
   * start a new one (with a harness picker when several exist), choose
   * question vs task, preview the exact prompt, or copy it to the clipboard.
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
    onNotify,
    /**
     * A delivered batch is a sent batch: the note keeps its text, gains the
     * session it went to and shows the `Sent` badge on both diff surfaces.
     */
    onDelivered: async ({ target: askTarget, session, displayName }) => {
      if (askTarget.kind !== 'review-comments' || askTarget.comments.length === 0) return;
      const commentIds = askTarget.comments.map((item) => item.id);
      await client.invoke('comments.markSent', {
        commentIds,
        sessionId: session.id,
        sessionTitle: displayName,
      });
      const sentAt = new Date().toISOString();
      const idSet = new Set(commentIds);
      const applySent = (prev: CommentView[]): CommentView[] =>
        prev.map((item) =>
          idSet.has(item.id)
            ? { ...item, sentAt, sentSessionId: session.id, sentSessionTitle: displayName }
            : item,
        );
      commentsEpoch.current += 1;
      setComments(applySent);
      if (taskId !== null) diffCache.updateWorkingComments(taskId, applySent);
    },
  });

  /** Exactly what the view asks git for: task, comparison and (maybe) one file. */
  const counts = useMemo(
    () => (statusFiles ? countSides(statusFiles) : diffSideCounts(diff)),
    [statusFiles, diff],
  );
  /** What `Undo all` would drop in this comparison, and whether it may run. */
  const undoAllSide = allUndoSide(mode);
  const undoAll = useMemo(
    () => undoAllCounts(statusFiles ?? [], undoAllSide),
    [statusFiles, undoAllSide],
  );
  const undoAllCount = undoAll.files + undoAll.untracked;
  /** Untracked paths of the status, what a per-file undo would delete from disk. */
  const untrackedPaths = useMemo(
    () => new Set((statusFiles ?? []).filter((file) => file.untracked).map((file) => file.path)),
    [statusFiles],
  );
  /** Unmerged paths of the status; a per-file undo must never touch one. */
  const conflictedPaths = useMemo(
    () => new Set((statusFiles ?? []).filter((file) => file.conflict).map((file) => file.path)),
    [statusFiles],
  );
  // Core refuses a HEAD-less undo of tracked files with `no_head`, so the
  // button says it first instead of letting the request fail.
  const undoAllDisabled =
    undoAllCount === 0 || (undoAllSide !== 'unstaged' && undoAll.files > 0 && !hasHead);
  /**
   * The comparison the in-place editors write with. `staged` compares HEAD to
   * the index, so nothing in it is a file on disk to edit.
   */
  const editableMode: DiffEditMode | null = mode === 'staged' ? null : mode;
  /** `All files`: every eligible file gets its own in-place editor. */
  const allFilesMode = targetPath === null || directoryTarget;

  const load = useCallback(
    async (wanted: DiffRequest, version: number, options?: { force?: boolean }) => {
      const seq = (requestSeq.current += 1);
      const key = diffRequestKey(wanted);
      inFlight.current = { key, seq, version };
      queuedVersion.current = null;
      const epoch = commentsEpoch.current;
      // A manual Refresh must not trust the cache: the index or a ref may have
      // moved behind the panel's back, so both the diff and the editor re-read.
      if (options?.force) {
        diffCache.invalidateTask(wanted.taskId);
        diffDrafts.invalidateTask(wanted.taskId);
      }
      setLoading(true);
      setError(null);

      // Start `git.readDiffEdit` alongside `git.diff`: when the answer mounts
      // the in-place editor, the draft is already loaded, so the editor draws
      // its own lines on the first render instead of one more roundtrip later.
      const prefetchMode: DiffEditMode | null = wanted.mode === 'staged' ? null : wanted.mode;
      const prefetchPath = wanted.path;
      if (prefetchMode !== null && prefetchPath !== null) {
        const draftEntry = diffDrafts.getEntry(wanted.taskId, prefetchPath, prefetchMode);
        const prefetch = shouldPrefetchDiffEdit(
          wanted,
          statusFilesRef.current,
          diffDraftIsCurrent(draftEntry, version),
        );
        if (prefetch !== null) {
          void client
            .invoke('git.readDiffEdit', {
              taskId: wanted.taskId,
              path: prefetchPath,
              mode: prefetchMode,
              ...(prefetch.oldPath !== null ? { oldPath: prefetch.oldPath } : {}),
            })
            .then(
              (snapshot) => {
                // A superseded request no longer describes the open file.
                if (seq !== requestSeq.current) return;
                diffDrafts.applyLoaded(
                  wanted.taskId,
                  prefetchPath,
                  prefetchMode,
                  snapshot,
                  version,
                );
              },
              // Swallowed here: if the file does mount the editor, its own read
              // reports `UNSUPPORTED_CODES` and the error display cleanly.
              () => undefined,
            );
        }
      }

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
        setLoaded({ request: wanted, version });
        // Notes written while this request was in flight win over its answer.
        const cachedComments = commentsEpoch.current === epoch ? nextComments : commentsRef.current;
        if (commentsEpoch.current === epoch) setComments(nextComments);
        // Record `version`, the refresh the request started at, so a fetch that
        // an older refresh began is never served under a newer `refreshKey`.
        diffCache.setWorking(wanted.taskId, wanted.mode, wanted.path, version, {
          diff: nextDiff,
          comments: cachedComments,
        });
      } catch (loadError) {
        if (seq !== requestSeq.current) return;
        setError(errorMessage(loadError));
      } finally {
        // A newer load owns the queue; this one must not touch it.
        if (seq === requestSeq.current) {
          inFlight.current = null;
          setLoading(false);
          // A tick that arrived while this load ran: one reload of the view that
          // is wanted now, never a restart of the read that was already running.
          const current = wantedRequest.current;
          const pending = queuedVersion.current;
          queuedVersion.current = null;
          if (
            pending !== null &&
            pending !== version &&
            current !== null &&
            diffRequestKey(current) === key
          ) {
            void load(current, pending);
          }
        }
      }
    },
    [client],
  );

  useEffect(() => {
    wantedRequest.current = request;
    if (!request) {
      // Nothing is wanted any more: a late answer from the closed task must
      // not be drawn either.
      cancelInFlight();
      setDiff(null);
      setLoaded(null);
      setComments([]);
      setError(null);
      setLoading(false);
      return;
    }
    const plan = planDiffReload({
      request,
      version: refreshKey,
      loaded: loadedRef.current,
      inFlightKey: inFlight.current?.key ?? null,
    });
    if (plan === 'loaded') {
      // The render-phase cache hit already drew this exact view: cancel any
      // older in-flight fetch and do nothing else, keeping zero IPC and zero
      // redundant state writes.
      cancelInFlight();
      return;
    }
    const cached = diffCache.getWorking(request.taskId, request.mode, request.path, refreshKey);
    if (cached !== null) {
      // The cache holds exactly this view at this refresh: drop any request
      // still in flight and draw the cached diff and notes immediately.
      cancelInFlight();
      setDiff(cached.diff);
      setLoaded({ request, version: refreshKey });
      setComments(cached.comments);
      setError(null);
      setLoading(false);
      return;
    }
    if (plan === 'follow-up') {
      // The same view is still being read: that read keeps its answer and one
      // reload follows it, so a watcher burst cannot starve the panel.
      queuedVersion.current = refreshKey;
      return;
    }
    void load(request, refreshKey);
  }, [load, request, refreshKey]);

  // Leaving the panel drops every half-typed note: the editor's textarea goes
  // away with it, and composer ids of a fresh mount restart from zero.
  useEffect(() => resetDiffComposerDrafts, []);

  /**
   * The files the selection shows: the one selected file, or every file under a
   * directory selection. A path-filtered diff contains only those; if it has
   * none, the rows stay empty and the panel says the target is not in this
   * comparison instead of drawing another patch.
   */
  const targetFiles = useMemo(
    () => pickTargetFiles(diff?.files ?? [], targetPath),
    [diff, targetPath],
  );
  const targetFile = directoryTarget ? null : (targetFiles[0] ?? null);
  /** `loadedRequest === request`: the current diff really answers the wanted view. */
  const requestMatches = request !== null && loadedRequest === request;
  // `targetMissing` only means "not in this comparison" once the answer for
  // *this* request has landed; while a new file loads, `diff` still holds the
  // previous file, so reporting a miss would flash a false message.
  const targetMissing =
    requestMatches && targetPath !== null && diff !== null && targetFiles.length === 0;
  /**
   * The open file has no change on this side: the other side is offered as an
   * explicit action, built from the store's own status, never switched into.
   */
  const otherSide = useMemo(
    () => (target ? otherSideAction(target, statusFiles) : null),
    [statusFiles, target],
  );
  const shownDiff = useMemo<GitDiff | null>(() => {
    if (!diff || targetPath === null || directoryTarget) return diff;
    // Switching to a single file that is still loading: draw nothing rather than
    // the previous file's rows under the new file's title.
    if (!requestMatches) return null;
    const files = targetFiles;
    if (files.length === diff.files.length && files[0] === diff.files[0]) {
      return diff;
    }
    return { ...diff, files };
  }, [diff, targetPath, directoryTarget, requestMatches, targetFiles]);

  /** Detected encoding of every non-deleted file of the shown diff, by path. */
  const [encodings, setEncodings] = useState<Record<string, FileEncoding>>({});
  const encodingPaths = useMemo(() => {
    const paths = new Set<string>();
    for (const file of shownDiff?.files ?? []) {
      if (file.status === 'deleted' || file.binary === true) continue;
      paths.add(file.path);
    }
    return [...paths];
  }, [shownDiff]);
  const encodingPathsKey = encodingPaths.join('\u0000');
  /**
   * The dependency is `encodingPathsKey`, not `encodingPaths`: `shownDiff` is
   * rebuilt on every refresh, so a new array identity alone must not trigger
   * another read.
   */
  useEffect(() => {
    if (!taskId || encodingPaths.length === 0) {
      setEncodings({});
      return;
    }
    let cancelled = false;
    void client
      .invoke('files.encodings', { taskId, paths: encodingPaths })
      .then((result) => {
        if (!cancelled) setEncodings(result.encodings);
      })
      .catch(() => {
        // The label is information, not a reason to fail the diff.
        if (!cancelled) setEncodings({});
      });
    return () => {
      cancelled = true;
    };
  }, [client, encodingPathsKey, refreshKey, taskId]);

  /**
   * One mount of the in-place editor: the task, the comparison and the file.
   * A fresh key drops the view, its undo history and its scroll position, which
   * is exactly what another file or another side needs.
   */
  const targetFileKey =
    request && targetFile ? fileEditKey(request.taskId, request.mode, targetFile.path) : null;

  /**
   * The one working-tree file the panel edits in place. Anything else — a
   * staged side, a binary, a deleted file, a comparison that has not answered
   * yet, or a file that could not be opened in the editor — keeps the
   * virtualised diff and its read-only rows.
   */
  const inPlace =
    request !== null &&
    loadedRequest === request &&
    targetPath !== null &&
    targetFile !== null &&
    mode !== 'staged' &&
    !targetFile.staged &&
    !targetFile.binary &&
    targetFile.status !== 'deleted' &&
    unsupportedNotice?.key !== targetFileKey
      ? { request, file: targetFile, mode }
      : null;
  const useInPlaceEditor = inPlace !== null;
  /** The path the editor is showing; stable across the renders of one file. */
  const inPlacePath = inPlace?.file.path ?? null;

  /**
   * Core places notes against the whole comparison; with one file open, notes
   * of the other files stay listed with the reason they are not drawn inline.
   */
  const placedComments = useMemo(
    () => restrictComments(comments, targetPath),
    [comments, targetPath],
  );
  /** What the notes drawer and its toolbar button count and send. */
  const notesCounts = useMemo(() => countNotes(placedComments), [placedComments]);
  const sendBatch = useMemo(() => sendNotesTargets(placedComments), [placedComments]);
  /** Notes of the file in the in-place editor: open inline threads and stale ones. */
  const inPlaceComments = useMemo(
    () =>
      inPlacePath === null
        ? []
        : visibleInlineComments(placedComments).filter(
            (item) => item.scope === 'line' && item.filePath === inPlacePath,
          ),
    [placedComments, inPlacePath],
  );
  /**
   * Open notes about the whole file of the in-place editor. They are never
   * handed to the editor: the block above it draws them.
   */
  const inPlaceFileNotes = useMemo(
    () =>
      inPlacePath === null
        ? []
        : placedComments.filter(
            (item) =>
              item.scope === 'file' &&
              item.placement.kind === 'file' &&
              item.status === 'open' &&
              item.filePath === inPlacePath,
          ),
    [placedComments, inPlacePath],
  );
  /** The open file composer of the in-place view, drawn above its editor. */
  const inPlaceFileComposer =
    composer?.scope === 'file' && composer.filePath === inPlacePath ? composer : null;

  /**
   * The files of the `All files` list that draw their own lines: one in-place
   * editor per file instead of the virtualised plain rows. A file the editor
   * refused, and a large one the user did not open, stay plain.
   */
  const embeddedFiles = useMemo(
    () =>
      allFilesMode
        ? embeddedFileKeys(
            diff?.files ?? [],
            request?.taskId ?? null,
            mode,
            embeddedUnsupported,
            expandedLargeFiles,
          )
        : new Set<string>(),
    [allFilesMode, diff, request, mode, embeddedUnsupported, expandedLargeFiles],
  );

  /**
   * Tokenize the hunks the virtualised plain rows draw. A file the in-place
   * editor renders draws its own lines, so highlighting it here would be Shiki
   * work whose result nobody reads: the single-file view is one editor, and in
   * `All files` the embedded editors are skipped one by one.
   */
  useEffect(() => {
    if (!diff || useInPlaceEditor) {
      setHighlights(new Map());
      return;
    }

    let cancelled = false;
    const hunks: Array<{ file: DiffFile; hunk: DiffHunk }> = [];
    let budget = MAX_HIGHLIGHT_TOTAL_LINES;
    for (const file of diff.files) {
      if (embeddedFiles.has(rowFileKey(file))) continue;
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
  }, [diff, embeddedFiles, useInPlaceEditor]);

  /**
   * The key of a file's editor row, or `null` when the file keeps the plain
   * diff. The row model asks this once per file, so a file can never be drawn
   * both ways.
   */
  const inPlaceKeyOf = useCallback(
    (file: DiffFile): string | null => {
      if (!allFilesMode || request === null || editableMode === null) return null;
      if (!embeddedFiles.has(rowFileKey(file))) return null;
      return fileEditKey(request.taskId, mode, file.path);
    },
    [allFilesMode, editableMode, embeddedFiles, mode, request],
  );

  /** True when this file's header offers `Edit in place` / `Plain diff`. */
  function hasEditToggle(file: DiffFile): boolean {
    return (
      allFilesMode &&
      fileIsEditable(file, request?.taskId ?? null, mode, embeddedUnsupported) &&
      countHunkLines(file) > MAX_AUTO_EMBEDDED_HUNK_LINES
    );
  }

  /** The key an editor of this file answers `Unsupported` with. */
  function fileKeyOfRow(file: DiffFile): string {
    return request === null ? '' : fileEditKey(request.taskId, mode, file.path);
  }

  /** Opens one large file in place, or folds it back to the plain diff. */
  function toggleLargeFile(file: DiffFile): void {
    if (request === null) return;
    const key = fileEditKey(request.taskId, mode, file.path);
    setExpandedLargeFiles((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  /**
   * The rows draw only the notes still open: a resolved note leaves the diff at
   * once and stays reachable in the drawer's `Resolved` tab.
   */
  const rows = useMemo(
    () =>
      buildRows(
        shownDiff,
        visibleInlineComments(placedComments),
        composer,
        targetPath !== null && !directoryTarget,
        inPlaceKeyOf,
        placedComments.filter((item) => item.placement.kind === 'file' && item.status === 'open'),
      ),
    [shownDiff, placedComments, composer, targetPath, directoryTarget, inPlaceKeyOf],
  );
  const editableDraftPaths = useMemo(() => {
    if (!allFilesMode) return new Set(inPlacePath === null ? [] : [inPlacePath]);
    return new Set(rows.flatMap((row) => (row.kind === 'file-editor' ? [row.file.path] : [])));
  }, [allFilesMode, inPlacePath, rows]);

  /**
   * Rows that must stay mounted even when scrolled away: the editor holding the
   * open composer, and every editor with unsaved text. The draft store is read
   * live, so a keystroke never re-renders the whole panel just to pin a row.
   */
  const hasFileEditors = useMemo(() => rows.some((row) => row.kind === 'file-editor'), [rows]);
  const rangeExtractor = useCallback(
    (range: Parameters<typeof defaultRangeExtractor>[0]) => {
      const visible = defaultRangeExtractor(range);
      const editorTaskId = request?.taskId;
      if (!hasFileEditors || editorTaskId === undefined || editableMode === null) return visible;
      const shown = new Set(visible);
      const pinned: number[] = [];
      rows.forEach((row, index) => {
        if (row.kind !== 'file-editor' || shown.has(index)) return;
        const holdsComposer = composer !== null && composer.filePath === row.file.path;
        const dirty = diffDrafts.getEntry(editorTaskId, row.file.path, editableMode).dirty;
        if (holdsComposer || dirty) pinned.push(index);
      });
      return pinned.length === 0 ? visible : [...visible, ...pinned].sort((a, b) => a - b);
    },
    [composer, editableMode, hasFileEditors, request, rows],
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
  const find = useDiffRowSearch({
    enabled: !useInPlaceEditor,
    rows,
    scrollRef,
    virtualizer,
    rootRef: panelRef,
  });

  // The composer row can be added below the viewport; bring it into view. The
  // in-place editor has no rows to scroll: its composer is a block widget.
  useEffect(() => {
    if (!composer || useInPlaceEditor) return;
    const index = rows.findIndex((row) => row.kind === 'composer');
    if (index >= 0) virtualizer.scrollToIndex(index);
  }, [composer, rows, virtualizer, useInPlaceEditor]);

  // "Open" on an off-patch note scrolls to it once the matching mode has loaded.
  useEffect(() => {
    if (!focusCommentId || useInPlaceEditor) return;
    const index = rows.findIndex(
      (row) => row.kind === 'comment' && row.comment.id === focusCommentId,
    );
    if (index >= 0) {
      virtualizer.scrollToIndex(index);
      setFocusCommentId(null);
      return;
    }
    // The note's file draws its own lines: the row to bring into view is the
    // editor, and the line inside it is the editor's own business.
    const comment = placedComments.find((item) => item.id === focusCommentId);
    const editorIndex =
      comment === undefined
        ? -1
        : rows.findIndex((row) => row.kind === 'file-editor' && row.file.path === comment.filePath);
    if (editorIndex >= 0) {
      virtualizer.scrollToIndex(editorIndex);
      setFocusCommentId(null);
      return;
    }
    // The target view is loaded and the note is still off-patch (committed, or
    // outside the hunks): its excerpt in the outside area is all there is.
    if (!loading) setFocusCommentId(null);
  }, [focusCommentId, loading, placedComments, rows, virtualizer, useInPlaceEditor]);

  /**
   * The same request, with the note drawn by the in-place editor: scroll the
   * document to its line. The editor reads its own file asynchronously, so the
   * handle may not exist yet when the panel learns which note to show: retry a
   * few frames instead of dropping the request.
   */
  useEffect(() => {
    if (!focusCommentId || inPlacePath === null) return;
    const comment = placedComments.find((item) => item.id === focusCommentId);
    if (comment === undefined) {
      if (!loading) setFocusCommentId(null);
      return;
    }
    // A file note has no line to scroll to: its thread is drawn above the
    // editor, so clearing the request is all that is left to do.
    if (comment.scope === 'file') {
      setFocusCommentId(null);
      return;
    }
    if (comment.placement.kind !== 'inline' || comment.filePath !== inPlacePath) {
      if (!loading) setFocusCommentId(null);
      return;
    }
    let frame = 0;
    let attempts = 0;
    const scroll = (): void => {
      const handle = cmHandleRef.current;
      if (handle !== null) {
        handle.scrollToLine(comment.line);
        setFocusCommentId(null);
        return;
      }
      if (attempts >= FOCUS_SCROLL_FRAMES) {
        setFocusCommentId(null);
        return;
      }
      attempts += 1;
      frame = requestAnimationFrame(scroll);
    };
    scroll();
    return () => cancelAnimationFrame(frame);
  }, [focusCommentId, inPlacePath, placedComments, loading]);

  const virtualItems = virtualizer.getVirtualItems();
  const changeBlocks = useMemo(() => changeBlockStarts(rows), [rows]);
  const changeStartRows = useMemo(
    () => new Set(changeBlocks.map((index) => rows[index])),
    [changeBlocks, rows],
  );
  // A jump is remembered by row key: `rows` is rebuilt on every refresh, so the
  // row object a jump was made to is stale by the next render.
  const [jumpedKey, setJumpedKey] = useState<string | null>(null);
  const firstVisible = virtualizer.range?.startIndex ?? 0;
  const lastVisible = virtualizer.range?.endIndex ?? firstVisible;
  const { previous: previousChange, next: nextChange } = changeNavigation(
    changeBlocks,
    firstVisible,
    lastVisible,
    rowKeyIndex(rows, jumpedKey),
  );

  const scrollToTop = useCallback(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = 0;
  }, []);
  // When switching from the in-place editor back to the virtualised plain
  // rows, the `.diff-scroll` element mounts fresh on this commit while the
  // virtualizer still holds the stale `scrollOffset` of the last plain list
  // (e.g. scrolled to line 800 of `All files`). Resetting the virtualizer on
  // every remount of the plain scroll container keeps the new view at line 1.
  useLayoutEffect(() => {
    if (useInPlaceEditor) return;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    virtualizer.scrollOffset = 0;
    virtualizer.measure();
  }, [useInPlaceEditor, virtualizer]);

  useInitialDiffScroll(
    !useInPlaceEditor && loadedRequest === request ? loadedRequest : null,
    rows,
    changeBlocks[0],
    virtualizer,
    setJumpedKey,
    scrollToTop,
  );

  function jumpToChange(index: number): void {
    setJumpedKey(rows[index]?.key ?? null);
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

  /**
   * Escape closes the notes drawer next. Registered in the same panel before
   * the center pane's tab shortcut, so the drawer is what disappears first; an
   * open composer, an open agent dialog or a field being typed into keeps the
   * key, because it owns it.
   */
  useEffect(() => {
    if (!notesOpen) return;
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (composer !== null || ask.dialog !== null || isTypingTarget(event.target)) return;
      event.preventDefault();
      setNotesOpen(false);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [ask.dialog, composer, notesOpen]);

  // Use the viewport, not the overscan rows, to find the current file.
  const stickyFile = useMemo(() => {
    for (let index = firstVisible; index >= 0; index -= 1) {
      const row = rows[index];
      if (row?.kind === 'stale-file') return null;
      if (row?.kind === 'file') return index === firstVisible ? null : row.file;
    }
    return null;
  }, [firstVisible, rows]);

  /**
   * Opens or extends the draft note on `lineNumber` of `side`. The virtualised
   * rows and the in-place editor both come through here, so a `Shift+click`
   * behaves the same on either surface.
   */
  function openComposerForLine(
    file: DiffFile,
    lineNumber: number,
    side: CommentSide,
    extend: boolean,
  ): void {
    // Bumped for every click, extended or not: an id that is handed out and
    // never stored is simply skipped, and a kept range keeps the id it had.
    const id = (composerSeq.current += 1);
    setComposer((current) => {
      // Shift+click on another line grows the draft range on the same side.
      if (extend && current && current.filePath === file.path && current.side === side) {
        return {
          ...current,
          line: Math.min(current.line, lineNumber),
          endLine: Math.max(current.endLine, lineNumber),
        };
      }
      return {
        filePath: file.path,
        id,
        line: lineNumber,
        endLine: lineNumber,
        side,
        staged: file.staged,
        scope: 'line',
      };
    });
    if (!extend) setDraft('');
  }

  /**
   * Opens a draft note about the whole file: the anchor is the header row, not
   * a line. One composer at a time, so a file note replaces an open line note.
   */
  function openComposerForFile(file: DiffFile): void {
    const id = (composerSeq.current += 1);
    setComposer({
      filePath: file.path,
      id,
      line: 1,
      endLine: 1,
      side: 'new',
      staged: file.staged,
      scope: 'file',
    });
    setDraft('');
  }

  function openComposer(file: DiffFile, line: DiffLine, extend: boolean): void {
    const side: CommentSide = line.type === 'del' ? 'old' : 'new';
    const number = side === 'old' ? line.oldLine : line.newLine;
    if (!number) return;
    openComposerForLine(file, number, side, extend);
  }

  /** `body` is the editor's own textarea; the patch rows keep theirs in `draft`. */
  async function addComment(body = draft): Promise<void> {
    const text = body.trim();
    if (!task || !composer || !text) return;
    setBusy(true);
    try {
      if (composer.scope === 'file') {
        // A file note carries no anchor at all: core fills in the sentinel row
        // and the note is placed under the header of its file in this view.
        const comment = await client.invoke('comments.create', {
          taskId: task.id,
          filePath: composer.filePath,
          scope: 'file',
          body: text,
        });
        const added: CommentView = { ...comment, placement: { kind: 'file' } };
        commentsEpoch.current += 1;
        setComments((prev) => [...prev, added]);
        diffCache.updateWorkingComments(task.id, (prev) => [...prev, added]);
        setComposer(null);
        setDraft('');
        return;
      }
      const comment = await client.invoke('comments.create', {
        taskId: task.id,
        filePath: composer.filePath,
        line: composer.line,
        endLine: composer.endLine,
        side: composer.side,
        body: text,
        // The comparison is stored with the note: its sides decide what the
        // anchor follows after the file or the index moves.
        anchor: {
          mode,
          baseRef: diff?.descriptor.baseRef ?? null,
          staged: composer.staged,
        },
      });
      // The note was just written on a visible row of this view.
      const added: CommentView = { ...comment, placement: { kind: 'inline' } };
      commentsEpoch.current += 1;
      setComments((prev) => [...prev, added]);
      // Keep every cached working diff of the task in sync with the new note.
      diffCache.updateWorkingComments(task.id, (prev) => [...prev, added]);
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
      // Editing or resolving a note does not move it; keep the placement. The
      // sent state comes from the answer: an edited note is unsent again, so
      // its `Sent` badge has to disappear without a reload.
      const applyUpdate = (prev: CommentView[]): CommentView[] =>
        prev.map((item) =>
          item.id === next.id
            ? {
                ...item,
                body: next.body,
                status: next.status,
                excerpt: next.excerpt,
                updatedAt: next.updatedAt,
                sentAt: next.sentAt,
                sentSessionId: next.sentSessionId,
                sentSessionTitle: next.sentSessionTitle,
              }
            : item,
        );
      commentsEpoch.current += 1;
      setComments(applyUpdate);
      diffCache.updateWorkingComments(comment.taskId, applyUpdate);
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
      const applyRemove = (prev: CommentView[]): CommentView[] =>
        prev.filter((item) => item.id !== comment.id);
      commentsEpoch.current += 1;
      setComments(applyRemove);
      diffCache.updateWorkingComments(comment.taskId, applyRemove);
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Sends one note or a batch. When an `AskAgentHost` is wired (the normal
   * workbench), opens the agent composer so the user can pick any live agent
   * session or start a new one. Without a host, falls back to the direct
   * `comments.send` path (with clipboard fallback when no session is live).
   */
  async function sendComments(targets: ReviewComment[]): Promise<void> {
    if (targets.length === 0 || busy) return;
    if (askAgent !== null) {
      ask.open({
        kind: 'review-comments',
        comments: targets.map(({ id, filePath, scope, line, endLine, side, body }) => ({
          id,
          filePath,
          scope,
          line,
          endLine,
          side,
          body,
        })),
      });
      return;
    }
    setBusy(true);
    try {
      const sentTexts: string[] = [];
      const unsentTexts: string[] = [];
      const sentIds = new Set<string>();
      let failure: string | undefined;

      for (const comment of targets) {
        // Optimistically mark the target as sending until the IPC call resolves,
        // even before core's `session:sending` event reaches the renderer.
        const done = activeSession === null ? null : sessionSending.begin(activeSession.id);
        const result = await client
          .invoke('comments.send', {
            commentId: comment.id,
            ...(activeSession ? { sessionId: activeSession.id } : {}),
          })
          .finally(() => done?.());
        if (result.sent) {
          sentTexts.push(result.text);
          sentIds.add(comment.id);
        } else {
          unsentTexts.push(result.text);
          failure = result.reason ?? failure;
        }
      }

      // The PTY has the prompt: the note shows where it went, without a reload.
      markLocalSent(sentIds);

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

  /**
   * The panel's own copy of `markSent`: every successfully delivered note of a
   * batch is stamped with the session it reached, so the drawer and the inline
   * threads stop calling it unsent until the next reload agrees.
   */
  function markLocalSent(ids: Set<string>): void {
    if (ids.size === 0) return;
    const sentAt = new Date().toISOString();
    const session = activeSession;
    const applySent = (prev: CommentView[]): CommentView[] =>
      prev.map((item) =>
        ids.has(item.id)
          ? {
              ...item,
              sentAt,
              sentSessionId: session?.id ?? null,
              sentSessionTitle: session?.title ?? null,
            }
          : item,
      );
    commentsEpoch.current += 1;
    setComments(applySent);
    if (taskId !== null) diffCache.updateWorkingComments(taskId, applySent);
  }

  async function copyNotes(texts: string[]): Promise<void> {
    if (texts.length === 0) return;
    try {
      await client.invoke('clipboard.write', { text: texts.join('\n') });
    } catch {
      // clipboard access is a convenience here; the message already explains it
    }
  }

  /**
   * `Send all notes` / the drawer's batch button: only what the batch covers.
   * Fresh notes are sent alone, a partially sent set sends its unsent ones, and
   * a fully sent set resends the open notes.
   */
  async function sendAllNotes(): Promise<void> {
    if (busy || sendBatch.targets.length === 0) return;
    await sendComments(sendBatch.targets);
  }

  /** Runs one of the drawer's cleanup actions and folds the new list back in. */
  async function runBulkAction(action: CommentBulkAction): Promise<void> {
    if (!taskId || busy) return;
    setBusy(true);
    try {
      const { affected } = await client.invoke('comments.bulkAction', {
        taskId,
        action,
        mode,
      });
      // A reload that started before the delete must not bring the notes back.
      commentsEpoch.current += 1;
      const fresh = await client.invoke('comments.list', {
        taskId,
        mode,
        path: targetPath ?? undefined,
      });
      setComments(fresh);
      diffCache.invalidateTask(taskId);
      if (affected === 0) return;
      const notes = `${affected} note${affected === 1 ? '' : 's'}`;
      switch (action) {
        case 'resolve_stale':
          onNotify('info', `Resolved ${notes} whose code changed`);
          break;
        case 'clear_resolved':
          onNotify('info', `Deleted ${notes} that were resolved`);
          break;
        case 'clear_stale':
          onNotify('info', `Deleted ${notes} whose code changed`);
          break;
        default:
          onNotify('info', `Deleted ${notes}`);
      }
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Opens a note from the drawer: its comparison, its file, and the line it was
   * written on. A resolved note has already left the diff rows, so it borrows
   * the `focusCommentId` scroll only when it is still drawn.
   */
  function openComment(comment: CommentView): void {
    const nav = openNoteNavigation(comment, mode, targetPath);
    setFocusCommentId(comment.id);
    if (nav.targetFilePath !== null && task !== null) {
      const nextSide: GitSide = nav.mode === 'staged' ? 'staged' : 'unstaged';
      snapshotStore.updateMemory(task.id, {
        selection: { path: nav.targetFilePath, mode: nextSide },
      });
    }
    if (nav.switchMode) setMode(nav.mode);
  }

  /**
   * The toolbar `Notes` button: the first click opens the drawer on the tab
   * that still needs work, every click after it only toggles.
   */
  function toggleNotes(): void {
    if (!notesOpen) setNotesTab(defaultNotesTab(notesCounts));
    setNotesOpen(!notesOpen);
  }

  /**
   * Drops every cached diff of the task before the window bumps `refreshKey`:
   * the index, the worktree or a ref moved, so neither the working diffs nor
   * the loaded editor texts of the previous state mean anything any more.
   * `onChanged` bumps `refreshKey`, and the effect above reloads the open view
   * once from disk; there is no second manual `load` here to run a third time.
   */
  function invalidateDiff(taskId: string): void {
    diffCache.invalidateTask(taskId);
    diffDrafts.invalidateTask(taskId);
    onChanged();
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
      invalidateDiff(task.id);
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
      invalidateDiff(request.taskId);
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  /** The in-place editor of this file holds text disk does not have. */
  function hasDirtyDraft(file: DiffFile): boolean {
    if (task === null || editableMode === null) return false;
    return diffDrafts.getEntry(task.id, file.path, editableMode).dirty;
  }

  /** The status entry of a path as of the latest status tick, `undefined` if absent. */
  function liveStatusFileOf(path: string): GitFile | undefined {
    return statusFilesRef.current?.find((file) => file.path === path);
  }

  /** Whether an undo of this row may run, and the reason when it may not. */
  function undoPermissionOf(file: DiffFile): UndoPermission {
    return fileUndoPermission({
      conflict: conflictedPaths.has(file.path),
      untracked: untrackedPaths.has(file.path),
      hasHead,
    });
  }

  /** Confirms an undo of one file row; the block confirmation closes. */
  function openFileUndo(file: DiffFile): void {
    if (busy) return;
    setDiscard(null);
    setUndo({ kind: 'file', file });
  }

  /** Confirms an undo of the whole comparison; the block confirmation closes. */
  function openAllUndo(): void {
    if (busy) return;
    setDiscard(null);
    setUndo({ kind: 'all' });
  }

  /**
   * Runs the confirmed undo. A dirty draft of the file (or of the whole task)
   * is dropped first: the editor must not keep text for a file that was just
   * restored. A path that became conflicted after the confirmation opened is
   * refused here, because `git restore` would silently resolve the conflict.
   */
  async function runUndo(): Promise<void> {
    if (!task || !undo || busy) return;
    const wanted = undo;
    const taskId = task.id;
    setBusy(true);
    setUndo(null);
    try {
      if (wanted.kind === 'file') {
        const { file } = wanted;
        if (liveStatusFileOf(file.path)?.conflict === true) {
          onNotify('error', 'Resolve the conflict before undoing this file');
          return;
        }
        if (hasDirtyDraft(file) && editableMode !== null) {
          diffDrafts.discardDraft(taskId, file.path, editableMode);
        }
        await client.invoke('git.discard', {
          taskId,
          paths: [file.path],
          side: fileUndoSide(mode, file),
        });
        invalidateDiff(taskId);
        onNotify('info', `Undid changes in ${file.path}`);
        return;
      }
      diffDrafts.discardDirtyForTask(taskId);
      const result = await client.invoke('git.discardAll', {
        taskId,
        side: allUndoSide(mode),
      });
      invalidateDiff(taskId);
      const skipped =
        result.skippedConflicts > 0
          ? `; ${countedNoun(result.skippedConflicts, 'conflicted file')} left untouched`
          : '';
      onNotify('info', `Undid changes in ${countedNoun(result.discarded, 'file')}${skipped}`);
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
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

  // The change map belongs to the mount it was measured on: switching file or
  // side resets it during render, so the strip never draws the previous file.
  const wantedChunksKey = useInPlaceEditor ? targetFileKey : null;
  if (cmChunksKey !== wantedChunksKey) {
    setCmChunksKey(wantedChunksKey);
    setCmChunksInfo(EMPTY_CM_CHUNKS);
  }

  function finishCmSave(): void {
    if (!request) {
      onChanged();
      return;
    }
    invalidateDiff(request.taskId);
  }

  /** Opens a non-deleted working-tree file and reveals it in the Files tree. */
  const openDiffFile = useCallback(
    (file: DiffFile, line?: number | null): (() => void) | undefined => {
      if (!onOpenFile || file.status === 'deleted') return undefined;
      return () =>
        onOpenFile({
          path: file.path,
          ref: null,
          ...(line !== undefined && line !== null ? { line } : {}),
        });
    },
    [onOpenFile],
  );

  /** Opens a non-deleted file from the current line of the in-place editor. */
  const openInPlaceFile = useCallback(
    (file: DiffFile): (() => void) | undefined => {
      if (!onOpenFile || file.status === 'deleted') return undefined;
      return () => {
        const line = cmHandleRef.current?.currentLine() ?? firstDiffLine(file);
        onOpenFile({
          path: file.path,
          ref: null,
          ...(line !== null ? { line } : {}),
        });
      };
    },
    [onOpenFile],
  );
  const copyFileText = useCallback(
    (text: string, label: string) => {
      void client
        .invoke('clipboard.write', { text })
        .then(() => onNotify('info', `${label} copied`))
        .catch((error: unknown) => onNotify('error', errorMessage(error)));
    },
    [client, onNotify],
  );
  const copyActionsOf = useCallback(
    (file: DiffFile) => ({
      onCopyName: () => copyFileText(basename(file.path), 'File name'),
      onCopyPath: () => copyFileText(file.path, 'File path'),
    }),
    [copyFileText],
  );

  function renderRow(
    row: DiffRow,
    searchMatches?: ReadonlyArray<DiffRowMatch>,
    activeSearchMatchIndex?: number | null,
  ) {
    switch (row.kind) {
      case 'file': {
        const unsupported = embeddedUnsupported[fileKeyOfRow(row.file)];
        return (
          <>
            <DiffFileHeader
              file={row.file}
              mode={mode}
              encoding={encodings[row.file.path]}
              busy={busy}
              onStage={(action) => void changeStage(row.file, action)}
              onOpenFile={openDiffFile(row.file, firstDiffLine(row.file))}
              onAddNote={() => openComposerForFile(row.file)}
              onUndoFile={() => openFileUndo(row.file)}
              undoPermission={undoPermissionOf(row.file)}
              editToggle={
                hasEditToggle(row.file)
                  ? {
                      expanded: expandedLargeFiles.has(fileKeyOfRow(row.file)),
                      onToggle: () => toggleLargeFile(row.file),
                    }
                  : undefined
              }
              {...copyActionsOf(row.file)}
            />
            {unsupported === undefined ? null : (
              <div className="diff-unsupported-note" role="status">
                {unsupported}
              </div>
            )}
          </>
        );
      }
      case 'file-editor': {
        if (request === null || editableMode === null) return null;
        return (
          <Suspense fallback={<div className="diff-loading">Loading editor…</div>}>
            <CodeMirrorDiffEditor
              key={row.fileKey}
              embedded
              client={client}
              taskId={request.taskId}
              path={row.file.path}
              oldPath={row.file.oldPath}
              mode={editableMode}
              refreshKey={refreshKey}
              showWhitespace={showWhitespace}
              wordWrap={wordWrap}
              comments={placedComments.filter(
                (comment) =>
                  comment.scope === 'line' &&
                  comment.filePath === row.file.path &&
                  comment.placement.kind === 'inline' &&
                  comment.status === 'open',
              )}
              composer={
                composer?.scope === 'line' && composer.filePath === row.file.path ? composer : null
              }
              commentCallbacks={{
                activeSessionTitle: activeSession?.title ?? null,
                busy,
                onOpenComposer: (line, extend) =>
                  openComposerForLine(row.file, line, 'new', extend),
                onSubmitComposer: (body) => void addComment(body),
                onCancelComposer: () => setComposer(null),
                onSend: (comment) => void sendComments([comment]),
                onResolve: (comment) =>
                  void updateComment(comment, {
                    status: comment.status === 'resolved' ? 'open' : 'resolved',
                  }),
                onSaveEdit: (comment, body) => void updateComment(comment, { body }),
                onDelete: (comment) => void removeComment(comment),
              }}
              onSaved={finishCmSave}
              onOpenAtLine={
                onOpenFile && row.file.status !== 'deleted'
                  ? (line) => onOpenFile({ path: row.file.path, ref: null, line })
                  : undefined
              }
              onUnsupported={(_code, message) =>
                setEmbeddedUnsupported((current) => ({ ...current, [row.fileKey]: message }))
              }
            />
          </Suspense>
        );
      }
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
              showWhitespace={showWhitespace}
              searchMatches={searchMatches}
              activeSearchMatchIndex={activeSearchMatchIndex}
              onOpenLine={
                onOpenFile && row.file.status !== 'deleted'
                  ? (lineNumber) => onOpenFile({ path: row.file.path, ref: null, line: lineNumber })
                  : undefined
              }
            />
            {renderCommentButton('right')}
            {canDiscard ? (
              <button
                type="button"
                className="diff-discard-btn"
                title="Undo this change"
                aria-label={`Undo change in ${row.file.path} at line ${row.anchor}`}
                disabled={busy || loading}
                onClick={() => {
                  setUndo(null);
                  setDiscard({ request, row });
                }}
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
          <DiffNoteComposer
            composer={row.composer}
            draft={draft}
            busy={busy}
            onDraft={setDraft}
            onSubmit={() => void addComment()}
            onCancel={() => setComposer(null)}
          />
        );
      default:
        return null;
    }
  }

  const phase = panelPhase({ loading, error, hasData: diff !== null });

  if (!task) {
    return <EmptyState title="No workspace selected">Select a task to review its diff.</EmptyState>;
  }

  if (phase === 'error' || (phase === 'idle' && diff === null)) {
    return (
      <div className="diff-panel" ref={panelRef}>
        <DiffHead
          descriptor={diff?.descriptor ?? null}
          count={diff?.files.length ?? null}
          mode={mode}
          counts={counts}
          target={target}
          loading={loading}
          showWhitespace={showWhitespace}
          onToggleWhitespace={onToggleWhitespace}
          wordWrap={wordWrap}
          onToggleWordWrap={onToggleWordWrap}
          onMode={setMode}
          onRefresh={() => request && void load(request, refreshKey, { force: true })}
        />
        <ErrorState
          title="Diff unavailable"
          onRetry={() => request && void load(request, refreshKey, { force: true })}
        >
          {error ?? 'The diff could not be loaded.'}
        </ErrorState>
      </div>
    );
  }

  if (phase !== 'ready' || !diff) {
    return <DiffPanelSkeleton />;
  }

  return (
    <div className="diff-panel" ref={panelRef}>
      <DiffHead
        descriptor={diff.descriptor}
        count={
          targetMissing ? null : diff.truncated ? (diff.totalFiles ?? null) : diff.files.length
        }
        mode={mode}
        counts={counts}
        target={target}
        loading={loading}
        showWhitespace={showWhitespace}
        onToggleWhitespace={onToggleWhitespace}
        wordWrap={wordWrap}
        onToggleWordWrap={onToggleWordWrap}
        onMode={setMode}
        onRefresh={() => request && void load(request, refreshKey, { force: true })}
        onShowAll={target ? showAllFiles : undefined}
        undoAll={{
          count: undoAllCount,
          disabled: undoAllDisabled,
          busy,
          onRun: openAllUndo,
        }}
        sendNotes={{
          count: sendBatch.targets.length,
          label: sendBatch.label,
          busy,
          run: () => void sendAllNotes(),
        }}
        notesDrawer={{
          counts: notesCounts,
          open: notesOpen,
          onToggle: toggleNotes,
        }}
        onPrevious={
          useInPlaceEditor
            ? cmChunksInfo.hasPrevious
              ? () => {
                  cmHandleRef.current?.previousChange();
                }
              : undefined
            : previousChange === undefined
              ? undefined
              : () => jumpToChange(previousChange)
        }
        onNext={
          useInPlaceEditor
            ? cmChunksInfo.hasNext
              ? () => {
                  cmHandleRef.current?.nextChange();
                }
              : undefined
            : nextChange === undefined
              ? undefined
              : () => jumpToChange(nextChange)
        }
        find={useInPlaceEditor ? undefined : { open: find.findOpen, onToggle: find.toggle }}
      />

      {/* The plain rows have no search of their own; the in-place editor has. */}
      {!useInPlaceEditor && find.findOpen ? <DiffFindBar search={find} /> : null}

      {request !== null && editableMode !== null && loadedRequest === request ? (
        <UnavailableDiffDrafts
          client={client}
          taskId={request.taskId}
          mode={editableMode}
          targetPath={targetPath}
          editablePaths={editableDraftPaths}
          onNotify={onNotify}
        />
      ) : null}

      {/*
       * One file, editable in place: its own header with Stage/Unstage sits
       * right above the body the editor fills. When the editor refused the file,
       * one slim note above the same body says why it is a plain diff.
       */}
      {inPlace !== null ? (
        <DiffFileHeader
          file={inPlace.file}
          mode={mode}
          encoding={encodings[inPlace.file.path]}
          busy={busy}
          onStage={(action) => void changeStage(inPlace.file, action)}
          onOpenFile={openInPlaceFile(inPlace.file)}
          onAddNote={() => openComposerForFile(inPlace.file)}
          onUndoFile={() => openFileUndo(inPlace.file)}
          undoPermission={undoPermissionOf(inPlace.file)}
          {...copyActionsOf(inPlace.file)}
        />
      ) : unsupportedNotice !== null && unsupportedNotice.key === targetFileKey ? (
        <div className="diff-unsupported-note" role="status">
          {unsupportedNotice.message}
        </div>
      ) : null}

      <div className="diff-body">
        <div className="diff-body-main">
          {inPlace !== null ? (
            <>
              {/*
               * Notes about the whole file belong to its header, not to a line:
               * the editor never sees them.
               */}
              {inPlaceFileNotes.length > 0 || inPlaceFileComposer !== null ? (
                <div className="diff-file-notes" data-testid="diff-file-notes">
                  {inPlaceFileNotes.map((comment) => (
                    <CommentThread
                      key={comment.id}
                      comment={comment}
                      activeSession={activeSession}
                      busy={busy}
                      onSend={() => void sendComments([comment])}
                      onResolve={() =>
                        void updateComment(comment, {
                          status: comment.status === 'resolved' ? 'open' : 'resolved',
                        })
                      }
                      onSaveEdit={(body) => void updateComment(comment, { body })}
                      onDelete={() => void removeComment(comment)}
                    />
                  ))}
                  {inPlaceFileComposer !== null ? (
                    <DiffNoteComposer
                      composer={inPlaceFileComposer}
                      draft={draft}
                      busy={busy}
                      onDraft={setDraft}
                      onSubmit={() => void addComment()}
                      onCancel={() => setComposer(null)}
                    />
                  ) : null}
                </div>
              ) : null}
              <div className="diff-cm-wrap">
                <Suspense fallback={<div className="diff-loading">Loading editor…</div>}>
                  <CodeMirrorDiffEditor
                    key={targetFileKey}
                    client={client}
                    taskId={inPlace.request.taskId}
                    path={inPlace.file.path}
                    // The file header sits right above the editor: the bar does not
                    // repeat the path a third time.
                    showPath={false}
                    oldPath={inPlace.file.oldPath}
                    mode={inPlace.mode}
                    refreshKey={refreshKey}
                    showWhitespace={showWhitespace}
                    wordWrap={wordWrap}
                    comments={inPlaceComments}
                    composer={
                      composer?.scope === 'line' && composer.filePath === inPlace.file.path
                        ? composer
                        : null
                    }
                    commentCallbacks={{
                      activeSessionTitle: activeSession?.title ?? null,
                      busy,
                      onOpenComposer: (line, extend) =>
                        openComposerForLine(inPlace.file, line, 'new', extend),
                      onSubmitComposer: (body) => void addComment(body),
                      onCancelComposer: () => setComposer(null),
                      onSend: (comment) => void sendComments([comment]),
                      onResolve: (comment) =>
                        void updateComment(comment, {
                          status: comment.status === 'resolved' ? 'open' : 'resolved',
                        }),
                      onSaveEdit: (comment, body) => void updateComment(comment, { body }),
                      onDelete: (comment) => void removeComment(comment),
                    }}
                    renderStaleComments={(stale) =>
                      stale.map((comment) => (
                        <CommentThread
                          key={comment.id}
                          comment={comment}
                          activeSession={activeSession}
                          busy={busy}
                          onSend={() => void sendComments([comment])}
                          onResolve={() =>
                            void updateComment(comment, {
                              status: comment.status === 'resolved' ? 'open' : 'resolved',
                            })
                          }
                          onSaveEdit={(body) => void updateComment(comment, { body })}
                          onDelete={() => void removeComment(comment)}
                        />
                      ))
                    }
                    editorHandleRef={cmHandleRef}
                    onSaved={finishCmSave}
                    onOpenAtLine={
                      onOpenFile
                        ? (line) => onOpenFile({ path: inPlace.file.path, ref: null, line })
                        : undefined
                    }
                    onUnsupported={(_code, message) => {
                      if (targetFileKey !== null)
                        setUnsupportedNotice({ key: targetFileKey, message });
                    }}
                    onChunksChange={setCmChunksInfo}
                  />
                </Suspense>
              </div>
              <CodeMirrorOverview
                marks={cmChunksInfo.marks}
                onJump={(line) => cmHandleRef.current?.scrollToLine(line)}
              />
            </>
          ) : (
            <>
              <div
                className={`diff-scroll${wordWrap ? '' : ' diff-scroll-nowrap'}`}
                ref={scrollRef}
              >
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
                ) : diff?.files.length === 0 ? (
                  diff.truncated ? (
                    <div className="panel-empty" data-testid="diff-truncated" role="status">
                      {truncatedDiffMessage(diff.totalFiles ?? 0)}
                    </div>
                  ) : (
                    <div className="panel-empty">
                      {emptyDiffMessage(
                        mode,
                        counts,
                        diff.descriptor.baseRef,
                        diff.eolOnly === true,
                      )}
                    </div>
                  )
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
                        {renderRow(
                          row,
                          find.matchesByRow.get(item.index),
                          find.activeMatchRow === item.index ? find.activeMatchGlobalIndex : null,
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <DiffOverview rows={rows} onJump={jumpToChange} />
              {stickyFile ? (
                <DiffFileHeader
                  file={stickyFile}
                  mode={mode}
                  encoding={encodings[stickyFile.path]}
                  sticky
                  onOpenFile={openDiffFile(stickyFile, firstDiffLine(stickyFile))}
                  {...copyActionsOf(stickyFile)}
                />
              ) : null}
            </>
          )}
        </div>
        {/*
         * The note list sits beside the diff, not above it: the code keeps the
         * whole height and the drawer is mounted only while it is open.
         */}
        {notesOpen ? (
          <NotesDrawer
            comments={placedComments}
            currentTargetPath={targetPath}
            tab={notesTab}
            busy={busy}
            activeSession={activeSession}
            onTabChange={setNotesTab}
            onClose={() => setNotesOpen(false)}
            onOpen={openComment}
            onSend={(comment) => void sendComments([comment])}
            onSendBatch={(targets) => void sendComments(targets)}
            onResolve={(comment) =>
              void updateComment(comment, {
                status: comment.status === 'resolved' ? 'open' : 'resolved',
              })
            }
            onSaveEdit={(comment, body) => void updateComment(comment, { body })}
            onDelete={(comment) => void removeComment(comment)}
            onBulkAction={(action) => void runBulkAction(action)}
          />
        ) : null}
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
      {undo === null ? null : (
        <ConfirmAction
          request={
            undo.kind === 'file'
              ? fileUndoConfirmation({
                  path: undo.file.path,
                  oldPath: undo.file.oldPath,
                  side: fileUndoSide(mode, undo.file),
                  untracked: untrackedPaths.has(undo.file.path),
                  dirtyDraft: hasDirtyDraft(undo.file),
                  baseMode: mode === 'base',
                })
              : allUndoConfirmation({
                  side: undoAllSide,
                  counts: undoAll,
                  dirtyDrafts: task ? diffDrafts.countDirtyForTask(task.id) : 0,
                  baseMode: mode === 'base',
                })
          }
          onAccept={() => void runUndo()}
          onCancel={() => setUndo(null)}
        />
      )}
      {ask.dialog !== null ? <AskAgentDialog {...ask.dialog} /> : null}
    </div>
  );
}
