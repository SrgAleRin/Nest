import {
  Fragment,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import type { Virtualizer } from '@tanstack/react-virtual';
import { commentAnchorLabel, DEFAULT_DIFF_MODE, FILE_ENCODING_LABELS } from '@nest/shared';
import type {
  CommentBulkAction,
  CommentSide,
  CommitFileSummary,
  CommentView,
  DiffDescriptor,
  DiffEditMode,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffMode,
  FileEncoding,
  GitCommit,
  GitDiff,
  GitFile,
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
  CopyIcon,
  FileTextIcon,
  PlusIcon,
  RefreshIcon,
  RestoreIcon,
  SearchIcon,
  SendIcon,
  TrashIcon,
  WhitespaceIcon,
} from './Icons';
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
import {
  readDiffShowWhitespace,
  splitWhitespaceSegments,
  writeDiffShowWhitespace,
} from '../diffWhitespace';
import { readDiffWordWrap, writeDiffWordWrap } from '../diffWordWrap';
import {
  formatMatchCounter,
  searchDiffRows,
  splitTextWithMatches,
  stepSearchMatchIndex,
  type DiffRowSearchMatch,
  type HighlightSegment,
  type InFileSearchResult,
} from '../inFileSearch';
import {
  diffSideCounts,
  initialMode,
  isCurrentDiffAnswer,
  isDirectoryTarget,
  isTypingTarget,
  missingTargetMessage,
  otherSideAction,
  pickTargetFiles,
  restrictComments,
  targetLabel,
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
import {
  countSides,
  describeDiff,
  DIFF_MODE_OPTIONS,
  emptyDiffMessage,
  fileSideBadge,
  fileStageAction,
  type SideCounts,
  truncatedDiffMessage,
} from '../diffMode';
import {
  batchSendSummary,
  countNotes,
  defaultNotesTab,
  notesToolbarLabel,
  openNoteNavigation,
  pickActiveSession,
  sendFailureNotice,
  sendNotesTargets,
  visibleInlineComments,
  type NotesCounts,
  type NotesFilterTab,
} from '../commentPlacement';
import { basename, diffStatusLetter, diffStatusTone, errorMessage, shortHash } from '../utils';
import { sessionSending } from '../state/sessionSending';
import {
  askCommitContext,
  askDiffLineText,
  askFileContext,
  askHunkContext,
  type AskCommitContext,
} from '../state/askAgent';
import { AskAgentDialog } from './AskAgentDialog';
import { NotesDrawer } from './NotesDrawer';
import { useAskAgent } from './useAskAgent';
import type { CenterSurface } from '../state/centerTabs';
import { highlightHunk, tokenStyle, type HunkHighlight } from '../highlight';
import { DIFF_OVERVIEW_SLOTS } from '../diffEditor/chunks';
import type { DiffOverviewMark } from '../diffEditor/chunks';
import {
  commentSendActionLabel,
  commentSentBadgeLabel,
  resetDiffComposerDrafts,
} from '../diffEditor/commentLabels';
import '../diffTarget.css';

// CodeMirror is only needed once a file is edited in place: keeping the editor
// in its own chunk leaves `@codemirror/*` and `@lezer/*` out of the startup
// bundle.
const CodeMirrorDiffEditor = lazy(() =>
  import('./CodeMirrorDiffEditor').then((module) => ({
    default: module.CodeMirrorDiffEditor,
  })),
);

/**
 * Highlighting a whole diff is wasted work for generated files with tens of
 * thousands of lines, so large diffs stay plain text.
 */
const MAX_HIGHLIGHT_FILE_LINES = 4000;
const MAX_HIGHLIGHT_TOTAL_LINES = 20_000;

/**
 * Hunk lines of a file the `All files` list opens in place without asking.
 * One `EditorView` per file is cheap; a hundred of them, each with its own
 * language and merge state, is not, so a larger file keeps the virtualised
 * plain diff until the user clicks `Edit in place` in its header.
 */
const MAX_AUTO_EMBEDDED_HUNK_LINES = 300;

/** The in-place editor of no file: no changes to navigate and no marks to draw. */
const EMPTY_CM_CHUNKS: CodeMirrorDiffChunksInfo = {
  hasPrevious: false,
  hasNext: false,
  marks: [],
  chunkCount: 0,
};

/** No rows to search: the closed find bar reads this instead of scanning rows. */
const EMPTY_DIFF_SEARCH: InFileSearchResult<DiffRowSearchMatch> = { matches: [], capped: false };

/** No search match inside a line, shared so plain lines allocate nothing new. */
const EMPTY_SEARCH_MATCHES: readonly DiffRowMatch[] = [];

/** Effects and document listeners only exist in the browser, never during SSR. */
const isServerRender = typeof document === 'undefined';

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

  const [loading, setLoading] = useState(false);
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
      requestSeq.current += 1;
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
      setLoaded(null);
      setComments([]);
      setError(null);
      setLoading(false);
      return;
    }
    if (loadedRef.current?.request === request && loadedRef.current.version === refreshKey) {
      // The render-phase cache hit already drew this exact view: cancel any
      // older in-flight fetch and do nothing else, keeping zero IPC and zero
      // redundant state writes.
      requestSeq.current += 1;
      return;
    }
    const cached = diffCache.getWorking(request.taskId, request.mode, request.path, refreshKey);
    if (cached !== null) {
      // The cache holds exactly this view at this refresh: drop any request
      // still in flight and draw the cached diff and notes immediately.
      requestSeq.current += 1;
      setDiff(cached.diff);
      setLoaded({ request, version: refreshKey });
      setComments(cached.comments);
      setError(null);
      setLoading(false);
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

  if (phase === 'error') {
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
          {error}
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

/** One search match inside a rendered row, with its global index in the search. */
export interface DiffRowMatch {
  start: number;
  end: number;
  globalIndex: number;
}

/** Everything the plain-row find bar and its row highlights read and call. */
export interface DiffRowSearch {
  findOpen: boolean;
  query: string;
  caseSensitive: boolean;
  activeIndex: number;
  matches: DiffRowSearchMatch[];
  capped: boolean;
  matchesByRow: Map<number, DiffRowMatch[]>;
  activeMatch: DiffRowSearchMatch | null;
  activeMatchRow: number;
  activeMatchGlobalIndex: number | null;
  inputRef: RefObject<HTMLInputElement | null>;
  setQuery: (value: string) => void;
  toggleCase: () => void;
  toggle: () => void;
  close: () => void;
  step: (direction: 'next' | 'prev') => void;
}

/**
 * In-file search over the virtualised plain rows of a diff.
 *
 * An embedded `CodeMirrorDiffEditor` owns `Ctrl+F` itself, so `enabled` is false
 * while one fills the panel; the `Ctrl+F` listener also steps aside while focus
 * sits inside a terminal or a CodeMirror editor, because an `All files` patch
 * can hold embedded editors beside plain rows.
 */
export function useDiffRowSearch({
  enabled,
  rows,
  scrollRef,
  virtualizer,
  rootRef,
}: {
  enabled: boolean;
  rows: readonly DiffRow[];
  /** The plain scroll container: null while the in-place editor is drawn. */
  scrollRef: RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  /** The panel root, so a hidden center layer keeps its keystrokes. */
  rootRef: RefObject<HTMLDivElement | null>;
}): DiffRowSearch {
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const searchResult = useMemo(
    () =>
      enabled && findOpen && query !== ''
        ? searchDiffRows(rows, query, caseSensitive)
        : EMPTY_DIFF_SEARCH,
    [enabled, findOpen, query, caseSensitive, rows],
  );
  const matches = searchResult.matches;

  const matchesByRow = useMemo(() => {
    const map = new Map<number, DiffRowMatch[]>();
    matches.forEach((match, globalIndex) => {
      const item: DiffRowMatch = { start: match.start, end: match.end, globalIndex };
      const existing = map.get(match.rowIndex);
      if (existing) existing.push(item);
      else map.set(match.rowIndex, [item]);
    });
    return map;
  }, [matches]);

  /**
   * A new query, case mode or open state starts on the first match; a row list
   * that merely changed under the same search clamps the index instead of
   * sending the user back to match one.
   */
  const searchToken = `${findOpen ? 'open' : 'closed'}\u0000${caseSensitive ? 'case' : 'nocase'}\u0000${query}`;
  const [lastSearchToken, setLastSearchToken] = useState(searchToken);
  if (lastSearchToken !== searchToken) {
    setLastSearchToken(searchToken);
    setActiveIndex(matches.length > 0 ? 0 : -1);
  } else if (findOpen) {
    if (matches.length === 0) {
      if (activeIndex !== -1) setActiveIndex(-1);
    } else if (activeIndex < 0 || activeIndex >= matches.length) {
      setActiveIndex(activeIndex >= matches.length ? matches.length - 1 : 0);
    }
  }

  const activeMatch = activeIndex >= 0 ? (matches[activeIndex] ?? null) : null;
  const activeMatchRow = activeMatch?.rowIndex ?? -1;
  const activeMatchGlobalIndex = activeMatch !== null ? activeIndex : null;

  const scrollToRow = useCallback(
    (rowIndex: number): void => {
      // No plain scroll container means the rows are not drawn at all.
      if (scrollRef.current === null) return;
      virtualizer.scrollToIndex(rowIndex, { align: 'center' });
    },
    [scrollRef, virtualizer],
  );

  const step = useCallback(
    (direction: 'next' | 'prev'): void => {
      const total = matches.length;
      if (total === 0) return;
      const next = stepSearchMatchIndex(activeIndex, total, direction);
      setActiveIndex(next);
      const match = matches[next];
      if (match) scrollToRow(match.rowIndex);
    },
    [activeIndex, matches, scrollToRow],
  );

  const focusFindInput = useCallback((): void => {
    const input = inputRef.current;
    input?.focus();
    input?.select();
  }, []);

  const openFind = useCallback((): void => {
    setFindOpen(true);
    // The input mounts on the next render: focus it then, and once more in a
    // microtask so a click landing right after cannot keep the focus.
    queueMicrotask(focusFindInput);
  }, [focusFindInput]);

  useEffect(() => {
    if (findOpen) focusFindInput();
  }, [findOpen, focusFindInput]);

  const close = useCallback((): void => setFindOpen(false), []);
  const toggleCase = useCallback((): void => setCaseSensitive((value) => !value), []);
  const toggle = useCallback((): void => {
    if (findOpen) setFindOpen(false);
    else openFind();
  }, [findOpen, openFind]);

  // A new query or case mode brings its first match into view: the same one the
  // counter names.
  const firstMatchRow = matches[0]?.rowIndex ?? -1;
  useEffect(() => {
    if (!enabled || !findOpen || firstMatchRow < 0) return;
    scrollToRow(firstMatchRow);
  }, [enabled, findOpen, query, caseSensitive, firstMatchRow, scrollToRow]);

  // Ctrl+F / Cmd+F opens the find bar while this panel is the visible center
  // layer and neither a modal nor a terminal/editor owns the keystroke.
  useEffect(() => {
    if (!enabled || isServerRender) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (!(event.code === 'KeyF' || event.key.toLowerCase() === 'f')) return;
      const root = rootRef.current;
      if (root === null || root.closest('.center-layer.is-hidden') !== null) return;
      if (document.querySelector('.modal-overlay') !== null) return;
      const active = document.activeElement;
      if (active instanceof Element && active.closest('.terminal-view, .cm-editor') !== null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      openFind();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [enabled, openFind, rootRef]);

  // Escape closes the find bar before the center pane can close the Diff tab:
  // the capture listener runs ahead of `CenterPane`'s bubble listener.
  useEffect(() => {
    if (!enabled || !findOpen || isServerRender) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const root = rootRef.current;
      if (root === null || root.closest('.center-layer.is-hidden') !== null) return;
      if (document.querySelector('.modal-overlay') !== null) return;
      event.preventDefault();
      event.stopPropagation();
      setFindOpen(false);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [enabled, findOpen, rootRef]);

  return {
    findOpen,
    query,
    caseSensitive,
    activeIndex,
    matches,
    capped: searchResult.capped,
    matchesByRow,
    activeMatch,
    activeMatchRow,
    activeMatchGlobalIndex,
    inputRef,
    setQuery,
    toggleCase,
    toggle,
    close,
    step,
  };
}

/** The find bar of the plain diff rows: query, case toggle, counter and steps. */
export function DiffFindBar({ search }: { search: DiffRowSearch }) {
  const total = search.matches.length;
  return (
    <div className="in-file-find" data-testid="diff-find-bar" role="search">
      <input
        ref={search.inputRef}
        type="search"
        value={search.query}
        placeholder="Find in diff"
        aria-label="Find in diff"
        data-testid="diff-find-input"
        spellCheck={false}
        onChange={(event) => search.setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            search.step(event.shiftKey ? 'prev' : 'next');
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            search.close();
          }
        }}
      />
      <button
        type="button"
        className={`mini-btn in-file-find-case${search.caseSensitive ? ' active' : ''}`}
        data-testid="diff-find-case"
        aria-pressed={search.caseSensitive}
        title="Match case"
        onClick={search.toggleCase}
      >
        Aa
      </button>
      <span className="find-count" data-testid="diff-find-count">
        {formatMatchCounter(search.activeIndex, total, search.capped)}
      </span>
      <button
        type="button"
        className="mini-btn"
        data-testid="diff-find-prev"
        aria-label="Previous match"
        title="Previous match (Shift+Enter)"
        disabled={total === 0}
        onClick={() => search.step('prev')}
      >
        ↑
      </button>
      <button
        type="button"
        className="mini-btn"
        data-testid="diff-find-next"
        aria-label="Next match"
        title="Next match (Enter)"
        disabled={total === 0}
        onClick={() => search.step('next')}
      >
        ↓
      </button>
      <button
        type="button"
        className="icon-btn"
        data-testid="diff-find-close"
        aria-label="Close search"
        title="Close search (Escape)"
        onClick={search.close}
      >
        ×
      </button>
    </div>
  );
}

export function DiffHead({
  descriptor,
  count,
  mode,
  counts,
  target = null,
  loading,
  showWhitespace,
  onToggleWhitespace,
  wordWrap,
  onToggleWordWrap,
  onMode,
  onRefresh,
  onShowAll,
  undoAll,
  sendNotes,
  notesDrawer,
  find,
  onPrevious,
  onNext,
}: {
  descriptor: DiffDescriptor | null;
  count: number | null;
  mode: DiffMode;
  counts: SideCounts;
  target?: GitSelection | null;
  loading: boolean;
  showWhitespace: boolean;
  onToggleWhitespace: () => void;
  wordWrap: boolean;
  onToggleWordWrap: () => void;
  onMode: (mode: DiffMode) => void;
  onRefresh: () => void;
  /** Drops the single-file filter; absent while the whole patch is shown. */
  onShowAll?: (() => void) | undefined;
  /**
   * Undo of every change of this comparison: the count it would drop, whether
   * the action may run and the confirmation it opens. Only the working panel
   * passes it; history and compare stay read-only.
   */
  undoAll?: { count: number; disabled: boolean; busy: boolean; onRun: () => void } | undefined;
  /**
   * The panel's `Send` action: what the batch covers (unsent only, or every
   * open note when all were sent already) and the wording that says which.
   */
  sendNotes?: { count: number; label: string; busy: boolean; run: () => void };
  /** Opening the drawer turns the wide code view into a split body. */
  notesDrawer?: {
    counts: NotesCounts;
    open: boolean;
    onToggle: () => void;
  };
  /**
   * The in-file find toggle: only the plain-row views search their own rows,
   * because an in-place `CodeMirrorDiffEditor` owns `Ctrl+F` itself.
   */
  find?: { open: boolean; onToggle: () => void } | undefined;
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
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
            onClick={() => onMode(option.mode)}
          >
            {option.label}
            {option.mode === 'staged' && counts.staged > 0 ? ` ${counts.staged}` : ''}
            {option.mode === 'unstaged' && counts.unstaged > 0 ? ` ${counts.unstaged}` : ''}
          </button>
        ))}
      </div>
      <div className="diff-head-actions">
        {notesDrawer ? (
          <button
            type="button"
            className={`mini-btn diff-notes-toggle${notesDrawer.open ? ' selected' : ''}${notesDrawer.counts.unsent > 0 ? ' has-unsent' : ''}`}
            data-testid="diff-notes-toggle"
            aria-pressed={notesDrawer.open}
            title={notesToolbarLabel(notesDrawer.counts)}
            onClick={notesDrawer.onToggle}
          >
            {notesButtonLabel(notesDrawer.counts)}
          </button>
        ) : null}
        {sendNotes ? (
          <button
            type="button"
            className="mini-btn"
            title="Send the review notes that still need an agent for this workspace"
            disabled={sendNotes.busy || sendNotes.count === 0}
            onClick={sendNotes.run}
          >
            <SendIcon /> {sendNotes.label}
          </button>
        ) : null}
        {undoAll ? (
          <button
            type="button"
            className="mini-btn diff-undo-all"
            data-testid="diff-undo-all"
            title="Undo every change of this comparison"
            disabled={undoAll.disabled || undoAll.busy || undoAll.count === 0}
            onClick={undoAll.onRun}
          >
            <RestoreIcon size={13} /> Undo all{undoAll.count > 0 ? ` (${undoAll.count})` : ''}
          </button>
        ) : null}
        <button
          type="button"
          className={`icon-btn tiny${showWhitespace ? ' active' : ''}`}
          data-testid="diff-whitespace-toggle"
          title={showWhitespace ? 'Hide whitespace' : 'Show whitespace'}
          aria-label="Show whitespace"
          aria-pressed={showWhitespace}
          onClick={onToggleWhitespace}
        >
          <WhitespaceIcon size={13} />
        </button>
        <button
          type="button"
          className={`mini-btn${wordWrap ? ' primary' : ''}`}
          data-testid="diff-wrap-toggle"
          aria-pressed={wordWrap}
          title={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}
          onClick={onToggleWordWrap}
        >
          Wrap
        </button>
        {find ? (
          <button
            type="button"
            className={`icon-btn tiny${find.open ? ' active' : ''}`}
            data-testid="diff-find-toggle"
            aria-label="Find in diff"
            aria-pressed={find.open}
            title="Find in diff (Ctrl+F)"
            onClick={find.onToggle}
          >
            <SearchIcon size={13} />
          </button>
        ) : null}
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

export function DiffLineContent({
  line,
  tokens,
  showWhitespace = false,
  onOpenLine,
  searchMatches,
  activeSearchMatchIndex = null,
}: {
  line: DiffLine;
  tokens: HunkHighlight['lines'][number];
  showWhitespace?: boolean;
  /** Opens the file at this line and reveals it in the Files tree. */
  onOpenLine?: ((lineNumber: number) => void) | undefined;
  /** In-file search matches inside `line.text`, sorted by column. */
  searchMatches?: ReadonlyArray<DiffRowMatch> | undefined;
  /** Global index of the active match, or null when it lives on another row. */
  activeSearchMatchIndex?: number | null | undefined;
}) {
  const displayNumber = line.newLine ?? line.oldLine;
  const jumpLine = line.newLine ?? line.oldLine;
  const matches =
    searchMatches !== undefined && searchMatches.length > 0 ? searchMatches : EMPTY_SEARCH_MATCHES;
  return (
    <>
      {onOpenLine && jumpLine !== null ? (
        <button
          type="button"
          className="diff-num diff-num-btn"
          data-testid="diff-line-open-file"
          data-line={jumpLine}
          title={
            line.oldLine !== null && line.newLine === null
              ? `Open file near line ${jumpLine} (removed line ${line.oldLine})`
              : `Open file at line ${jumpLine}`
          }
          aria-label={`Open file at line ${jumpLine}`}
          onClick={() => onOpenLine(jumpLine)}
        >
          {displayNumber}
        </button>
      ) : (
        <span
          className="diff-num"
          title={line.oldLine !== null ? `Old line ${line.oldLine}` : undefined}
        >
          {displayNumber ?? ''}
        </span>
      )}
      <span className="diff-sign">
        {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
      </span>
      <div className="diff-text">
        {matches.length === 0
          ? tokens?.length
            ? tokens.map((token, index) => (
                <span key={index} style={tokenStyle(token)}>
                  {showWhitespace ? renderVisibleWhitespace(token.content) : token.content}
                </span>
              ))
            : line.text
              ? showWhitespace
                ? renderVisibleWhitespace(line.text)
                : line.text
              : ' '
          : tokens?.length
            ? renderTokenMatches(tokens, matches, activeSearchMatchIndex, showWhitespace)
            : renderMatchSegments(
                splitTextWithMatches(line.text, matches),
                activeSearchMatchIndex,
                showWhitespace,
              )}
      </div>
    </>
  );
}

/**
 * One run of a line: bare text between matches, or a `<mark>` when a search
 * matched it. The active match gets the stronger mark so the current hit is
 * visible inside the highlighted run.
 */
function renderMatchSegment(
  segment: HighlightSegment,
  activeSearchMatchIndex: number | null,
  showWhitespace: boolean,
  key: number,
) {
  const text = showWhitespace ? renderVisibleWhitespace(segment.text) : segment.text;
  if (segment.matchIndex === null) return <Fragment key={key}>{text}</Fragment>;
  return (
    <mark
      key={key}
      className={
        segment.matchIndex === activeSearchMatchIndex
          ? 'in-file-match in-file-match-active'
          : 'in-file-match'
      }
    >
      {text}
    </mark>
  );
}

/** Plain-text rendering of a line cut around its search matches. */
function renderMatchSegments(
  segments: readonly HighlightSegment[],
  activeSearchMatchIndex: number | null,
  showWhitespace: boolean,
) {
  return segments.map((segment, index) =>
    renderMatchSegment(segment, activeSearchMatchIndex, showWhitespace, index),
  );
}

/**
 * Shiki-highlighted rendering of a line cut around its search matches: every
 * token keeps its span and colour, and a match that straddles token boundaries
 * marks the part of each token it covers.
 */
function renderTokenMatches(
  tokens: NonNullable<HunkHighlight['lines'][number]>,
  matches: readonly DiffRowMatch[],
  activeSearchMatchIndex: number | null,
  showWhitespace: boolean,
) {
  let offset = 0;
  return tokens.map((token, index) => {
    const tokenStart = offset;
    const tokenEnd = tokenStart + token.content.length;
    offset = tokenEnd;
    const localMatches = matches
      .filter((match) => match.end > tokenStart && match.start < tokenEnd)
      .map((match) => ({
        start: Math.max(0, match.start - tokenStart),
        end: Math.min(token.content.length, match.end - tokenStart),
        globalIndex: match.globalIndex,
      }));
    return (
      <span key={index} style={tokenStyle(token)}>
        {renderMatchSegments(
          splitTextWithMatches(token.content, localMatches),
          activeSearchMatchIndex,
          showWhitespace,
        )}
      </span>
    );
  });
}

function renderVisibleWhitespace(text: string) {
  return splitWhitespaceSegments(text).map((segment, index) => {
    if (segment.kind === 'space') {
      return (
        <span key={index} className="diff-ws-space">
          {segment.text}
        </span>
      );
    }
    if (segment.kind === 'tab') {
      return (
        <span key={index} className="diff-ws-tab">
          {segment.text}
        </span>
      );
    }
    if (segment.kind === 'cr') {
      return (
        <span key={index} className="diff-ws-cr">
          {segment.text}
        </span>
      );
    }
    return segment.text;
  });
}

/** First relevant 1-based line number of a diff file, or `null` if none. */
export function firstDiffLine(file: DiffFile): number | null {
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if ((line.type === 'add' || line.type === 'del') && (line.newLine ?? line.oldLine) !== null) {
        return line.newLine ?? line.oldLine;
      }
    }
  }
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if ((line.newLine ?? line.oldLine) !== null) return line.newLine ?? line.oldLine;
    }
  }
  return null;
}

function emptyDiffLabel(file: DiffFile): string {
  if (file.binary) return 'Binary file';
  if (file.modeChanged) return 'File mode changed';
  return 'No textual hunks';
}

export function DiffFileHeader({
  file,
  mode,
  encoding,
  busy = false,
  sticky = false,
  onStage,
  onAskAgent,
  onOpenFile,
  onAddNote,
  onUndoFile,
  undoPermission,
  editToggle,
  onCopyName,
  onCopyPath,
}: {
  file: DiffFile;
  mode: DiffMode;
  /** Encoding of the current working-tree file; absent in the read-only views. */
  encoding?: FileEncoding | undefined;
  busy?: boolean;
  sticky?: boolean;
  onStage?: (action: 'stage' | 'unstage') => void;
  /** Read-only views hand the file to an agent session instead of staging it. */
  onAskAgent?: (() => void) | undefined;
  /** Opens this file and positions the Files tree on it. */
  onOpenFile?: (() => void) | undefined;
  /** Starts a draft note about the whole file rather than one of its lines. */
  onAddNote?: (() => void) | undefined;
  /** Undo of every change of this file; absent in the read-only views. */
  onUndoFile?: (() => void) | undefined;
  /** Whether the undo may run and the tooltip that says why not. */
  undoPermission?: { allowed: boolean; reason: string | null } | undefined;
  /**
   * A large editable file of the `All files` list: the header is the only place
   * that says whether its in-place editor or the plain diff is drawn.
   */
  editToggle?: { expanded: boolean; onToggle: () => void } | undefined;
  /** Copies the file name; absent in a header that has no clipboard. */
  onCopyName?: (() => void) | undefined;
  /** Copies the repo-relative path; absent in a header that has no clipboard. */
  onCopyPath?: (() => void) | undefined;
}) {
  // `both` mixes sides, so the row says which one it is; in the single-side
  // modes the mode switch above already does.
  const badge = fileSideBadge(file, mode);
  const action = onStage ? fileStageAction(file, mode) : null;
  const fileName = basename(file.path);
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
      {encoding ? (
        <span className="diff-encoding" data-testid="diff-file-encoding" title="File encoding">
          {FILE_ENCODING_LABELS[encoding]}
        </span>
      ) : null}
      {onCopyName ? (
        <button
          type="button"
          className="icon-btn tiny"
          data-testid="diff-copy-name"
          data-path={file.path}
          title={`Copy file name (${fileName})`}
          aria-label={`Copy file name ${fileName}`}
          onClick={onCopyName}
        >
          <CopyIcon size={12} />
        </button>
      ) : null}
      {onCopyPath ? (
        <button
          type="button"
          className="icon-btn tiny"
          data-testid="diff-copy-path"
          data-path={file.path}
          title={`Copy file path (${file.path})`}
          aria-label={`Copy file path ${file.path}`}
          onClick={onCopyPath}
        >
          <CopyIcon size={12} />
        </button>
      ) : null}
      {file.oldPath && file.oldPath !== file.path ? (
        <span className="commit-old-path" title={file.oldPath}>
          ← {file.oldPath}
        </span>
      ) : null}
      {badge ? <span className={`diff-side ${badge}`}>{badge}</span> : null}
      <span className="diff-stat">
        <em>+{file.additions}</em> <del>-{file.deletions}</del>
      </span>
      {onOpenFile ? (
        <button
          type="button"
          className="mini-btn diff-open-file-btn"
          data-testid="diff-open-file"
          data-path={file.path}
          title={`Open ${file.path} and reveal in Files`}
          aria-label={`Open ${file.path} in Files`}
          onClick={onOpenFile}
        >
          <FileTextIcon size={11} /> Open file
        </button>
      ) : null}
      {onAddNote ? (
        <button
          type="button"
          className="mini-btn diff-file-note-btn"
          data-testid="diff-file-note"
          data-path={file.path}
          title={`Add a note on the whole file ${file.path}`}
          aria-label={`Add a note on ${file.path}`}
          disabled={busy}
          onClick={onAddNote}
        >
          <PlusIcon size={11} /> Note
        </button>
      ) : null}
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
      {onUndoFile ? (
        <button
          type="button"
          className="icon-btn tiny diff-file-undo-btn"
          data-testid="diff-file-undo"
          data-path={file.path}
          aria-label={`Undo changes in ${file.path}`}
          title={undoPermission?.reason ?? 'Undo every change of this file'}
          disabled={busy || undoPermission?.allowed === false}
          onClick={onUndoFile}
        >
          <RestoreIcon size={13} />
        </button>
      ) : null}
      {editToggle ? (
        <button
          type="button"
          className="mini-btn diff-edit-toggle"
          data-testid="diff-edit-toggle"
          data-path={file.path}
          title={
            editToggle.expanded
              ? 'Fold this file back to the virtualised plain diff'
              : 'Edit this file in place, with its changes as deleted chunks'
          }
          onClick={editToggle.onToggle}
        >
          {editToggle.expanded ? 'Plain diff' : 'Edit in place'}
        </button>
      ) : null}
    </header>
  );
}

/**
 * One saved note drawn under the line it was written on. The sent badge, the
 * stale wording and the send label follow the in-place editor's widget
 * (`diffEditor/commentsExtension`), so both surfaces read the same.
 */
export function CommentThread({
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

  const sent = commentSentBadgeLabel(comment);
  const sendLabel = commentSendActionLabel(comment);

  return (
    <div className={`comment-thread ${comment.status === 'resolved' ? 'resolved' : ''}`}>
      <div className="comment-head">
        <span className={`comment-status ${comment.status}`}>{comment.status}</span>
        <span className="comment-anchor">{commentAnchorLabel(comment)}</span>
        {sent !== null ? (
          <span className="comment-sent-badge" title={`Sent at ${comment.sentAt}`}>
            {sent}
          </span>
        ) : null}
      </div>
      {comment.stale ? (
        <div className="comment-stale">
          {comment.sentAt !== null && comment.status === 'open'
            ? 'Code changed since this note was sent — it may already be addressed.'
            : 'The anchored line was removed or changed; this note may no longer apply.'}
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
              ? `Send to an agent (default: ${activeSession.title})`
              : 'Send to an agent or copy to the clipboard'
          }
        >
          <SendIcon size={11} />
          {sendLabel}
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
 * The draft-note box of a patch row and of the file block above the in-place
 * editor. One component, so a line note and a note about the whole file read,
 * key and behave the same on both surfaces.
 */
function DiffNoteComposer({
  composer,
  draft,
  busy,
  onDraft,
  onSubmit,
  onCancel,
}: {
  composer: ComposerState;
  draft: string;
  busy: boolean;
  onDraft: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const fileScope = composer.scope === 'file';
  return (
    <div className="comment-composer" data-testid={fileScope ? 'diff-file-composer' : undefined}>
      <div className="comment-composer-head">
        {fileScope ? (
          commentAnchorLabel(composer)
        ) : (
          <>
            {commentAnchorLabel(composer)} <span className="muted">({composer.side} line)</span>
          </>
        )}
      </div>
      <textarea
        autoFocus
        rows={3}
        value={draft}
        placeholder="Leave a review note…"
        onChange={(event) => onDraft(event.target.value)}
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault();
            onSubmit();
          }
          if (event.key === 'Escape') onCancel();
        }}
      />
      <div className="comment-composer-hint">
        {fileScope ? 'Esc cancels.' : 'Shift+click another + to extend the range; Esc cancels.'}
      </div>
      <div className="comment-composer-actions">
        <Button size="sm" variant="primary" disabled={busy || !draft.trim()} onClick={onSubmit}>
          Add comment
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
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

function changeBlockStarts(rows: DiffRow[]): number[] {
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

function isChangedLine(line: DiffLine): boolean {
  return line.type === 'add' || line.type === 'del';
}

function useInitialDiffScroll(
  request: object | null,
  rows: DiffRow[],
  firstChange: number | undefined,
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  onJump?: (key: string | null) => void,
  onResetScroll?: () => void,
): void {
  const positioned = useRef<object | null>(null);
  const visible = virtualizer.range !== null;
  useLayoutEffect(() => {
    if (request === null) {
      positioned.current = null;
      return;
    }
    if (positioned.current === request || !visible) return;
    positioned.current = request;
    // Reset any stale scroll offset left over from a taller list before
    // jumping to the first change: when a new diff is shorter than the old
    // scrollTop, TanStack Virtual can otherwise compute its initial range from
    // the stale offset before clamping.
    onResetScroll?.();
    virtualizer.scrollToOffset(0);
    virtualizer.scrollToIndex(firstChange ?? 0, { align: 'start' });
    onJump?.(firstChange === undefined ? null : (rows[firstChange]?.key ?? null));
  }, [firstChange, onJump, onResetScroll, request, rows, virtualizer, visible]);
}

const OVERVIEW_SLOTS = 120;

function DiffOverview({ rows, onJump }: { rows: DiffRow[]; onJump: (index: number) => void }) {
  const marks = useMemo(() => {
    const file = rows[0]?.kind === 'file' ? rows[0].file : null;
    const lineCount = file?.worktreeLineCount;
    const useFileLines =
      lineCount !== undefined && !rows.slice(1).some((row) => row.kind === 'file');
    const slots = new Map<
      number,
      { index: number; add: boolean; del: boolean; line: number | null }
    >();
    let hunk: DiffHunk | null = null;
    let lineNumber = 1;
    let blockStart = 0;
    let inChange = false;
    rows.forEach((row, index) => {
      if (row.kind === 'comment' || row.kind === 'composer') return;
      // An in-place file is one row holding every change of it: the mark jumps
      // to the editor, which then decides which line to show.
      if (row.kind === 'file-editor') {
        inChange = false;
        hunk = null;
        const add = row.file.additions > 0 || row.file.status === 'added';
        const del = row.file.deletions > 0;
        if (!add && !del) return;
        const fraction = index / Math.max(1, rows.length);
        const slot = Math.min(OVERVIEW_SLOTS - 1, Math.floor(fraction * OVERVIEW_SLOTS));
        slots.set(slot, { index, add, del, line: null });
        return;
      }
      if (row.kind === 'line' && row.line.type === 'meta') return;
      if (row.kind !== 'line') {
        inChange = false;
        return;
      }
      if (hunk !== row.hunk) {
        hunk = row.hunk;
        lineNumber = hunk.lines.find((line) => line.newLine !== null)?.newLine ?? 1;
        inChange = false;
      }
      const position = row.line.newLine ?? lineNumber;
      if (row.line.newLine !== null) lineNumber = row.line.newLine + 1;
      if (!isChangedLine(row.line)) {
        inChange = false;
        return;
      }
      if (!inChange) blockStart = index;
      inChange = true;
      const fraction = useFileLines ? (position - 1) / Math.max(1, lineCount) : index / rows.length;
      const slot = Math.min(OVERVIEW_SLOTS - 1, Math.floor(fraction * OVERVIEW_SLOTS));
      const mark = slots.get(slot) ?? {
        index: blockStart,
        add: false,
        del: false,
        line: useFileLines ? position : null,
      };
      mark.add ||= row.line.type === 'add';
      mark.del ||= row.line.type === 'del';
      slots.set(slot, mark);
    });
    return Array.from(slots);
  }, [rows]);

  if (marks.length === 0) return null;
  return (
    <div className="diff-overview" role="group" aria-label="Change map">
      {marks.map(([slot, mark]) => {
        const label =
          mark.line === null ? 'Jump to change' : `Jump to change near line ${mark.line}`;
        return (
          <button
            key={slot}
            type="button"
            className="diff-overview-mark"
            data-added={mark.add || undefined}
            data-deleted={mark.del || undefined}
            style={{ top: `${(slot / OVERVIEW_SLOTS) * 100}%` }}
            title={label}
            aria-label={label}
            onClick={() => onJump(mark.index)}
          />
        );
      })}
    </div>
  );
}

/**
 * The change map of the in-place editor: one mark per changed slot of the
 * CodeMirror document, and a click puts that line at the top of the view.
 *
 * The marks come from the editor itself (`buildChunkOverviewMarks`), so the
 * strip draws the chunks the merge view found and not a second reading of the
 * patch.
 */
function CodeMirrorOverview({
  marks,
  onJump,
}: {
  marks: DiffOverviewMark[];
  onJump: (line: number) => void;
}) {
  if (marks.length === 0) return null;
  return (
    <div className="diff-overview" role="group" aria-label="Change map">
      {marks.map((mark) => {
        const label = `Jump to change near line ${mark.line}`;
        return (
          <button
            key={mark.slot}
            type="button"
            className="diff-overview-mark"
            data-added={mark.add || undefined}
            data-deleted={mark.del || undefined}
            style={{ top: `${(mark.slot / DIFF_OVERVIEW_SLOTS) * 100}%` }}
            title={label}
            aria-label={label}
            onClick={() => onJump(mark.line)}
          />
        );
      })}
    </div>
  );
}

function anchorKey(filePath: string, side: CommentSide, line: number): string {
  return `${filePath}\u0000${side}\u0000${line}`;
}

/** One key per task, comparison and path: what a file's editor rows share. */
function fileEditKey(taskId: string, mode: DiffMode, path: string): string {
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
function rowFileKey(file: DiffFile): string {
  return `${file.staged ? 's' : 'w'}\u0000${file.path}`;
}

/** What the auto-embed limit counts: the lines the diff would draw. */
function countHunkLines(file: DiffFile): number {
  return file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0);
}

/**
 * True when the in-place editor may open this file: the working side of a
 * change, editable in this comparison, and not already refused by the editor.
 */
function fileIsEditable(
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
function embeddedFileKeys(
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
    case 'file-editor':
      // An embedded editor is measured on mount; this only keeps the guess
      // close enough for the scrollbar before the first measurement.
      return Math.min(1600, 140 + (row.file.additions + row.file.deletions) * 18);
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
  onOpenFile,
  showWhitespace,
  onToggleWhitespace,
  wordWrap,
  onToggleWordWrap,
}: {
  client: NestClient;
  task: Task | null;
  historyTarget: HistoryDiffTarget;
  refreshKey: number;
  sessions: Session[];
  selectedSessionId: string | null;
  askAgent: AskAgentHost | null;
  onNotify: Notify;
  returnToGraph: boolean;
  onBackToGraph?: (() => void) | undefined;
  onOpenTarget?: ((target: HistoryDiffTarget) => void) | undefined;
  onOpenFile?: ((target: FilePreviewTarget) => void) | undefined;
  showWhitespace: boolean;
  onToggleWhitespace: () => void;
  wordWrap: boolean;
  onToggleWordWrap: () => void;
}) {
  const { hash, path, oldPath = null } = historyTarget;
  const taskId = task?.id ?? null;
  // A commit is content-addressed: the cache may hold exactly this view from a
  // previous visit, so start from it instead of a skeleton. Read inside lazy
  // initializers only, so re-renders never churn the LRU cache.
  const [commit, setCommit] = useState<GitCommit | null>(() =>
    taskId === null ? null : (diffCache.getCommitDiff(taskId, hash, path, oldPath)?.commit ?? null),
  );
  const [files, setFiles] = useState<DiffFile[] | null>(() =>
    taskId === null ? null : (diffCache.getCommitDiff(taskId, hash, path, oldPath)?.files ?? null),
  );
  /** Every changed file of the commit, even while one file is requested. */
  const [allFiles, setAllFiles] = useState<CommitFileSummary[]>(() =>
    taskId === null ? [] : (diffCache.getCommitSummary(taskId, hash)?.files ?? []),
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [highlights, setHighlights] = useState<Map<DiffHunk, HunkHighlight>>(new Map());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** The panel root: the find bar reads it to stay out of a hidden tab. */
  const panelRef = useRef<HTMLDivElement | null>(null);
  /** Only the newest request may write state; the target can change mid-flight. */
  const requestSeq = useRef(0);

  const load = useCallback(
    async (force = false) => {
      if (!taskId) return;
      const seq = (requestSeq.current += 1);
      // Commit hashes never change, so the diff and summary stay valid across
      // watcher ticks: only a manual Refresh reads them again.
      const cachedDiff = force ? null : diffCache.getCommitDiff(taskId, hash, path, oldPath);
      const cachedSummary = force ? null : diffCache.getCommitSummary(taskId, hash);
      if (cachedDiff !== null && cachedSummary !== null) {
        setCommit(cachedDiff.commit);
        setFiles(cachedDiff.files);
        setAllFiles(cachedSummary.files);
        setError(null);
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const [next, summary] = await Promise.all([
          cachedDiff !== null
            ? Promise.resolve(cachedDiff)
            : client.invoke('git.commitDiff', {
                taskId,
                hash,
                ...(path !== null ? { path } : {}),
                ...(path !== null && oldPath !== null ? { oldPath } : {}),
              }),
          cachedSummary !== null
            ? Promise.resolve(cachedSummary)
            : client.invoke('git.commitSummary', { taskId, hash }),
        ]);
        if (seq !== requestSeq.current) return;
        if (cachedDiff === null) diffCache.setCommitDiff(taskId, hash, path, oldPath, next);
        if (cachedSummary === null) diffCache.setCommitSummary(taskId, hash, summary);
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
    },
    [client, hash, oldPath, onNotify, path, taskId],
  );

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
    onNotify,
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
  /**
   * The line the last `+` of this panel clicked, so a `Shift+click` on another
   * line of the same file and side asks about the range between the two.
   */
  const askAnchor = useRef<{ filePath: string; side: CommentSide; line: number } | null>(null);
  const askTargets = useMemo<HistoryAskTargets | null>(() => {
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
      onLine: (file: DiffFile, side: CommentSide, line: number, extend: boolean) => {
        const anchor = askAnchor.current;
        const from =
          extend && anchor !== null && anchor.filePath === file.path && anchor.side === side
            ? anchor.line
            : line;
        const startLine = Math.min(from, line);
        const endLine = Math.max(from, line);
        askAnchor.current = { filePath: file.path, side, line };
        openAsk({
          kind: 'history-lines',
          commit: commitContext,
          file: askFileContext(file),
          lines: {
            side,
            startLine,
            endLine,
            excerpt: extractHistoryLineExcerpt(file, side, startLine, endLine),
          },
        });
      },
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
  const firstChange = useMemo(() => changeBlockStarts(rows)[0], [rows]);
  const view = useRef({});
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
  const find = useDiffRowSearch({
    enabled: true,
    rows,
    scrollRef,
    virtualizer,
    rootRef: panelRef,
  });
  const virtualItems = virtualizer.getVirtualItems();
  useInitialDiffScroll(diff ? view.current : null, rows, firstChange, virtualizer);
  const copyFileText = useCallback(
    (text: string, label: string) => {
      void client
        .invoke('clipboard.write', { text })
        .then(() => onNotify('info', `${label} copied`))
        .catch((error: unknown) => onNotify('error', errorMessage(error)));
    },
    [client, onNotify],
  );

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
          <button
            type="button"
            className={`icon-btn tiny${showWhitespace ? ' active' : ''}`}
            data-testid="diff-whitespace-toggle"
            title={showWhitespace ? 'Hide whitespace' : 'Show whitespace'}
            aria-label="Show whitespace"
            aria-pressed={showWhitespace}
            onClick={onToggleWhitespace}
          >
            <WhitespaceIcon size={13} />
          </button>
          <button
            type="button"
            className={`mini-btn${wordWrap ? ' primary' : ''}`}
            data-testid="diff-wrap-toggle"
            aria-pressed={wordWrap}
            title={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}
            onClick={onToggleWordWrap}
          >
            Wrap
          </button>
          <button
            type="button"
            className={`icon-btn tiny${find.findOpen ? ' active' : ''}`}
            data-testid="diff-find-toggle"
            aria-label="Find in diff"
            aria-pressed={find.findOpen}
            title="Find in diff (Ctrl+F)"
            onClick={find.toggle}
          >
            <SearchIcon size={13} />
          </button>
          <button className="mini-btn" onClick={() => void load(true)} disabled={loading}>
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
      <div className="diff-panel" ref={panelRef}>
        {banner}
        <ErrorState title="Commit patch unavailable" onRetry={() => void load(true)}>
          {error}
        </ErrorState>
      </div>
    );
  }

  if (diff === null) return <DiffPanelSkeleton />;

  return (
    <div className="diff-panel" data-testid="history-diff-panel" ref={panelRef}>
      {banner}
      {find.findOpen ? <DiffFindBar search={find} /> : null}
      <div className="diff-body">
        <div className={`diff-scroll${wordWrap ? '' : ' diff-scroll-nowrap'}`} ref={scrollRef}>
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
                  {renderCompareRow(
                    row,
                    highlights,
                    showWhitespace,
                    askTargets,
                    hunkFiles,
                    onOpenFile
                      ? (file, line) =>
                          file.status === 'deleted'
                            ? undefined
                            : () =>
                                onOpenFile({
                                  path: file.path,
                                  ref: hash,
                                  ...(line !== undefined && line !== null ? { line } : {}),
                                })
                      : undefined,
                    copyFileText,
                    find.matchesByRow.get(item.index),
                    find.activeMatchRow === item.index ? find.activeMatchGlobalIndex : null,
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <DiffOverview
          rows={rows}
          onJump={(index) => virtualizer.scrollToIndex(index, { align: 'start' })}
        />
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
  onOpenFile,
  showWhitespace,
  onToggleWhitespace,
  wordWrap,
  onToggleWordWrap,
}: {
  client: NestClient;
  task: Task | null;
  compareTarget: CompareDiffTarget;
  refreshKey: number;
  onNotify: Notify;
  onOpenFile?: ((target: FilePreviewTarget) => void) | undefined;
  showWhitespace: boolean;
  onToggleWhitespace: () => void;
  wordWrap: boolean;
  onToggleWordWrap: () => void;
}) {
  const { base, head, path } = compareTarget;
  const taskId = task?.id ?? null;
  // A comparison of two revisions is valid until a ref moves, which is what
  // `refreshKey` tracks: a revisit of the same pair and file starts from it.
  // Read inside a lazy initializer only, so re-renders never churn the cache.
  const [result, setResult] = useState<{
    files: DiffFile[];
    mergeBase: string | null;
  } | null>(() => {
    if (taskId === null) return null;
    const cached = diffCache.getCompareDiff(taskId, base, head, path, refreshKey);
    return cached === null ? null : { files: cached.files, mergeBase: cached.mergeBase };
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [highlights, setHighlights] = useState<Map<DiffHunk, HunkHighlight>>(new Map());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** The panel root: the find bar reads it to stay out of a hidden tab. */
  const panelRef = useRef<HTMLDivElement | null>(null);
  /** Only the newest request may write state; the target can change mid-flight. */
  const requestSeq = useRef(0);
  /** The version a comparison belongs to; a ref keeps `load` stable. */
  const refreshKeyRef = useRef(refreshKey);
  refreshKeyRef.current = refreshKey;

  const load = useCallback(
    async (force = false) => {
      if (!taskId) return;
      const seq = (requestSeq.current += 1);
      const version = refreshKeyRef.current;
      if (!force) {
        const cached = diffCache.getCompareDiff(taskId, base, head, path, version);
        if (cached !== null) {
          setResult({ files: cached.files, mergeBase: cached.mergeBase });
          setError(null);
          setLoading(false);
          return;
        }
      }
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
        diffCache.setCompareDiff(taskId, base, head, path, version, next);
        setResult({ files: next.files, mergeBase: next.mergeBase });
      } catch (loadError) {
        if (seq !== requestSeq.current) return;
        const message = errorMessage(loadError);
        setError(message);
        onNotify('error', message);
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [base, client, head, onNotify, path, taskId],
  );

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
  const firstChange = useMemo(() => changeBlockStarts(rows)[0], [rows]);
  const view = useRef({});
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
  const find = useDiffRowSearch({
    enabled: true,
    rows,
    scrollRef,
    virtualizer,
    rootRef: panelRef,
  });
  const virtualItems = virtualizer.getVirtualItems();
  useInitialDiffScroll(diff ? view.current : null, rows, firstChange, virtualizer);
  const copyFileText = useCallback(
    (text: string, label: string) => {
      void client
        .invoke('clipboard.write', { text })
        .then(() => onNotify('info', `${label} copied`))
        .catch((error: unknown) => onNotify('error', errorMessage(error)));
    },
    [client, onNotify],
  );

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
        <div className="diff-head-actions">
          <button
            type="button"
            className={`icon-btn tiny${showWhitespace ? ' active' : ''}`}
            data-testid="diff-whitespace-toggle"
            title={showWhitespace ? 'Hide whitespace' : 'Show whitespace'}
            aria-label="Show whitespace"
            aria-pressed={showWhitespace}
            onClick={onToggleWhitespace}
          >
            <WhitespaceIcon size={13} />
          </button>
          <button
            type="button"
            className={`mini-btn${wordWrap ? ' primary' : ''}`}
            data-testid="diff-wrap-toggle"
            aria-pressed={wordWrap}
            title={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}
            onClick={onToggleWordWrap}
          >
            Wrap
          </button>
          <button
            type="button"
            className={`icon-btn tiny${find.findOpen ? ' active' : ''}`}
            data-testid="diff-find-toggle"
            aria-label="Find in diff"
            aria-pressed={find.findOpen}
            title="Find in diff (Ctrl+F)"
            onClick={find.toggle}
          >
            <SearchIcon size={13} />
          </button>
          <button className="mini-btn" onClick={() => void load(true)} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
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
      <div className="diff-panel" ref={panelRef}>
        {banner}
        <ErrorState title="Comparison unavailable" onRetry={() => void load(true)}>
          {error}
        </ErrorState>
      </div>
    );
  }

  if (diff === null) return <DiffPanelSkeleton />;

  return (
    <div className="diff-panel" ref={panelRef}>
      {banner}
      {find.findOpen ? <DiffFindBar search={find} /> : null}
      <div className="diff-body">
        <div className={`diff-scroll${wordWrap ? '' : ' diff-scroll-nowrap'}`} ref={scrollRef}>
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
                  {renderCompareRow(
                    row,
                    highlights,
                    showWhitespace,
                    null,
                    undefined,
                    onOpenFile
                      ? (file, line) =>
                          file.status === 'deleted'
                            ? undefined
                            : () =>
                                onOpenFile({
                                  path: file.path,
                                  ref: head,
                                  ...(line !== undefined && line !== null ? { line } : {}),
                                })
                      : undefined,
                    copyFileText,
                    find.matchesByRow.get(item.index),
                    find.activeMatchRow === item.index ? find.activeMatchGlobalIndex : null,
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <DiffOverview
          rows={rows}
          onJump={(index) => virtualizer.scrollToIndex(index, { align: 'start' })}
        />
      </div>
    </div>
  );
}

/** Where the historical diff sends its `Ask Agent` requests. */
export interface HistoryAskTargets {
  onFile: (file: DiffFile) => void;
  onHunk: (file: DiffFile, hunk: DiffHunk) => void;
  /**
   * One line of a historical diff; `extend` is the `Shift` of a range request,
   * measured from the line of the previous click on the same file and side.
   */
  onLine: (file: DiffFile, side: CommentSide, line: number, extend: boolean) => void;
}

/**
 * The exact diff lines a historical line range covers, formatted the way git
 * printed them (`+`, `-` or a leading space). The prompt shows this text, so a
 * selection of deleted lines keeps its `-` and a rename keeps both sides apart.
 */
export function extractHistoryLineExcerpt(
  file: DiffFile,
  side: CommentSide,
  startLine: number,
  endLine: number,
): string {
  const from = Math.min(startLine, endLine);
  const to = Math.max(startLine, endLine);
  const picked: string[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      const number = side === 'old' ? line.oldLine : line.newLine;
      if (number === null || number < from || number > to) continue;
      picked.push(askDiffLineText(line));
    }
  }
  return picked.join('\n');
}

/**
 * One row of the read-only comparison: no notes, no stage, no composer. The
 * historical diff passes the `Ask Agent` targets, so its file headers, hunk
 * headers and lines carry the action; the compare view passes nothing.
 */
export function renderCompareRow(
  row: DiffRow,
  highlights: Map<DiffHunk, HunkHighlight>,
  showWhitespace: boolean,
  ask?: HistoryAskTargets | null,
  hunkFiles?: Map<DiffHunk, DiffFile>,
  openFileFor?: (file: DiffFile, line?: number | null) => (() => void) | undefined,
  copyText?: (text: string, label: string) => void,
  searchMatches?: ReadonlyArray<DiffRowMatch> | undefined,
  activeSearchMatchIndex?: number | null | undefined,
) {
  switch (row.kind) {
    case 'file':
      return (
        <DiffFileHeader
          file={row.file}
          mode="base"
          onOpenFile={openFileFor?.(row.file, firstDiffLine(row.file))}
          onAskAgent={ask ? () => ask.onFile(row.file) : undefined}
          {...(copyText
            ? {
                onCopyName: () => copyText(basename(row.file.path), 'File name'),
                onCopyPath: () => copyText(row.file.path, 'File path'),
              }
            : {})}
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
      // A hunk meta line has no line number of either side, so it has no range.
      const anchor = row.anchor;
      const askLine = ask != null && anchor !== null ? { ask, line: anchor } : null;
      return (
        <div className={`diff-line${askLine ? ' diff-line-askable' : ''} diff-${row.line.type}`}>
          {askLine ? (
            <button
              type="button"
              className="diff-comment-btn diff-comment-btn-left"
              data-testid="history-line-ask"
              data-line={askLine.line}
              data-side={row.side}
              aria-label={`Ask agent about ${row.side} line ${askLine.line}`}
              title="Ask agent about this line (Shift+click to ask about a range)"
              onClick={(event) =>
                askLine.ask.onLine(row.file, row.side, askLine.line, event.shiftKey)
              }
            >
              <PlusIcon size={12} />
            </button>
          ) : null}
          <DiffLineContent
            line={row.line}
            tokens={tokens}
            showWhitespace={showWhitespace}
            searchMatches={searchMatches}
            activeSearchMatchIndex={activeSearchMatchIndex}
            onOpenLine={
              openFileFor && row.file.status !== 'deleted'
                ? (lineNumber) => openFileFor(row.file, lineNumber)?.()
                : undefined
            }
          />
        </div>
      );
    }
    default:
      return null;
  }
}
