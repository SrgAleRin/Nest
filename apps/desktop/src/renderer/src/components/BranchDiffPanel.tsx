import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import type {
  BaseRefSource,
  CommentBulkAction,
  CommentView,
  DiffFile,
  DiffFileStatus,
  DiffHunk,
  GitBranchDiffFile,
  GitBranchDiffFileContent,
  GitBranchDiffSearchMatch,
  GitBranchDiffSearchResult,
  GitBranchDiffSummary,
  GitBranches,
  GitDiff,
  NestClient,
  ReviewComment,
  Session,
  Task,
} from '@nest/shared';
import { EmptyState, ErrorState } from '@nest/ui';
import {
  adjacentBranchDiffFile,
  branchBaseSourceLabel,
  branchDiffAskLabel,
  branchDiffCacheKey,
  branchDiffCommentAnchor,
  branchDiffHeadLabel,
  branchDiffPatchPlan,
  branchDiffScopeKey,
  branchDiffScopeLabel,
  branchDiffSnapshotKey,
  branchDiffTotals,
  createBranchDiffCache,
  describeBranchRemoteNotice,
  editorCommentsForBranchFile,
  filterBranchDiffFiles,
  pickInitialBranchDiffFile,
  planBranchDiffReload,
  type BranchDiffRemoteNotice,
} from '../branchDiff';
import {
  BRANCH_DIFF_TREE_MAX_WIDTH,
  BRANCH_DIFF_TREE_MIN_WIDTH,
  branchDiffTreeWidthFromPointer,
  branchDiffTreeWidthForKey,
  useBranchDiffLayout,
  type BranchDiffLayout,
} from '../branchDiffLayout';
import { DIFF_OVERVIEW_SLOTS } from '../diffEditor/chunks';
import type { DiffOverviewMark } from '../diffEditor/chunks';
import type { DiffCommentComposerState } from '../diffEditor/commentsExtension';
import {
  batchSendSummary,
  countNotes,
  defaultNotesTab,
  notesToolbarLabel,
  pickActiveSession,
  sendFailureNotice,
  type NotesFilterTab,
} from '../commentPlacement';
import { isTypingTarget } from '../diffTarget';
import { readDiffShowWhitespace, writeDiffShowWhitespace } from '../diffWhitespace';
import type { HunkHighlight } from '../highlight';
import type { Notify } from '../hooks/useAppBootstrap';
import { askBranchDiffFileContext } from '../state/askAgent';
import { sessionSending } from '../state/sessionSending';
import type { BranchDiffTarget, FilePreviewTarget } from '../state/centerTabs';
import { basename, diffStatusLetter, diffStatusTone, errorMessage, shortHash } from '../utils';
import { AskAgentDialog } from './AskAgentDialog';
import { CompareRefPicker } from './CompareRefPicker';
import type {
  CodeMirrorDiffChunksInfo,
  CodeMirrorDiffHandle,
  CodeMirrorLineSelection,
} from './CodeMirrorDiffEditor';
import { buildRows, renderCompareRow } from './DiffPanel';
import type { AskAgentHost } from './DiffPanel';
import { notesButtonLabel } from './diffPanel/rows';
import { FileTree } from './FileTree';
import { NotesDrawer } from './NotesDrawer';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CopyIcon,
  RefreshIcon,
  SearchIcon,
  TreeFileIcon,
  WhitespaceIcon,
} from './Icons';
import { useAskAgent } from './useAskAgent';

// The CodeMirror editor lives in its own chunk, so this panel does not pull
// `@codemirror/*` into the startup bundle.
const CodeMirrorDiffEditor = lazy(() =>
  import('./CodeMirrorDiffEditor').then((module) => ({
    default: module.CodeMirrorDiffEditor,
  })),
);

/**
 * The `Branch Diff` tab: every changed file of the branch on the left, the
 * selected file's diff on the right.
 *
 * The left pane picks the comparison (the whole branch work or one commit), the
 * base ref, and the file; the right pane is the shared `CodeMirrorDiffEditor`
 * driven by an external read-only snapshot, with `Ask Agent` for the whole file
 * or the selected lines. Binary files and files over the editor size cap fall
 * back to an informative panel and the git patch.
 *
 * Data loading lives in `BranchDiffPanel`; the markup is `BranchDiffView`, which
 * holds only local view state and can be rendered without a DOM, so the tests
 * pin what each state draws without mounting CodeMirror.
 */

/** Nothings to jump to: the start state before the editor reports its chunks. */
const EMPTY_CHUNKS: CodeMirrorDiffChunksInfo = {
  hasPrevious: false,
  hasNext: false,
  marks: [],
  chunkCount: 0,
};

/** No syntax tokens on the fallback patch rows: the patch is the text itself. */
const NO_HIGHLIGHTS = new Map<DiffHunk, HunkHighlight>();

/**
 * The reload bookkeeping of one git read: what is loaded, what is running and
 * the one follow-up a burst of refreshes coalesces into. `seq` drops the answer
 * of a scope the tab has already left.
 */
interface ReloadGate<Q extends { scope: string; version: string }> {
  loaded: { scope: string; version: string } | null;
  inFlight: Q | null;
  queued: Q | null;
  seq: number;
}

function createReloadGate<Q extends { scope: string; version: string }>(): ReloadGate<Q> {
  return { loaded: null, inFlight: null, queued: null, seq: 0 };
}

/** One summary read, running or queued behind the running one. */
interface SummaryRequest {
  scope: string;
  version: string;
  cacheKey: string;
  base: string | null;
  commitHash: string | null;
  forceBase: boolean;
}

/** One file read, running or queued behind the running one. */
interface FileRequest {
  scope: string;
  version: string;
  cacheKey: string;
}

/** One oversized-file patch read, running or queued behind the running one. */
interface PatchRequest {
  scope: string;
  version: string;
  cacheKey: string;
}

/** One comments read, running or queued behind the running one. */
interface CommentsRequest {
  scope: string;
  version: string;
}

/** The badge word of each status, uppercase like the mockup. */
const STATUS_LABEL: Record<DiffFileStatus, string> = {
  modified: 'MODIFIED',
  added: 'ADDED',
  deleted: 'DELETED',
  renamed: 'RENAMED',
  unknown: 'CHANGED',
};

/** One empty diff document: `buildRows` only reads the descriptor and the files. */
function patchDiff(files: readonly DiffFile[]): GitDiff {
  return {
    descriptor: {
      mode: 'base',
      baseRef: null,
      workspaceIncludesIndex: true,
      anchorSide: 'worktree',
    },
    files: [...files],
  };
}

/** The path split on either separator, for the breadcrumb trail. */
export function branchDiffPathSegments(path: string): string[] {
  return path.split(/[\\/]+/).filter((segment) => segment !== '');
}

export interface BranchDiffPanelProps {
  client: NestClient;
  task: Task | null;
  sessions: Session[];
  selectedSessionId: string | null;
  refreshKey: number;
  /** False while another center surface is on top: the tab stays mounted and must not ask git for anything. */
  active: boolean;
  /** What the tab compares: the base, an optional commit and the selected file. */
  target: BranchDiffTarget;
  onUpdateTarget: (partial: Partial<BranchDiffTarget>) => void;
  /** Opens a file in the preview tab; absent, the `Open file` button is disabled. */
  onOpenFile?: (target: FilePreviewTarget) => void;
  /** Opens a working-diff note from the Branch Diff notes drawer. */
  onOpenWorkingNote?: (comment: CommentView) => void;
  onGitChanged: () => void;
  onNotify: Notify;
  askAgent?: AskAgentHost | null;
}

/**
 * The data half of the tab: reads the summary, the selected file and the
 * fallback patch, keeps the answers in a small local cache keyed by the task,
 * base, commit, path and refresh, and hands the markup what it needs.
 */
export function BranchDiffPanel({
  client,
  task,
  sessions,
  selectedSessionId,
  refreshKey,
  active,
  target,
  onUpdateTarget,
  onOpenFile,
  onOpenWorkingNote,
  onGitChanged,
  onNotify,
  askAgent = null,
}: BranchDiffPanelProps) {
  const taskId = task?.id ?? null;
  const layout = useBranchDiffLayout();
  const cache = useMemo(() => createBranchDiffCache(), []);

  /**
   * The target is owned by the center store, but a host that never answers (a
   * panel mounted on its own) must still be usable: the last partial the tab
   * applied is mirrored here and kept until the store's own fields change.
   */
  const [local, setLocal] = useState<BranchDiffTarget>({ ...target });
  const { base: propBase, baseTouched: propBaseTouched, commitHash: propCommit } = target;
  const propSelected = target.selectedPath;
  useEffect(() => {
    setLocal((previous) =>
      previous.base === propBase &&
      previous.baseTouched === propBaseTouched &&
      previous.commitHash === propCommit &&
      previous.selectedPath === propSelected
        ? previous
        : {
            base: propBase,
            baseTouched: propBaseTouched,
            commitHash: propCommit,
            selectedPath: propSelected,
          },
    );
  }, [propBase, propBaseTouched, propCommit, propSelected]);

  const applyTarget = useCallback(
    (partial: Partial<BranchDiffTarget>): void => {
      setLocal((previous) => ({ ...previous, ...partial }));
      onUpdateTarget(partial);
    },
    [onUpdateTarget],
  );

  /** A manual reload drops the cached answers of the task and re-asks git. */
  const [reloadNonce, setReloadNonce] = useState(0);
  /** Bumped by a watcher tick or a manual reload; the version the loads coalesce on. */
  const loadVersion = `${refreshKey}:${reloadNonce}`;

  const refreshAll = useCallback((): void => {
    if (taskId !== null) cache.clearTask(taskId);
    setReloadNonce((nonce) => nonce + 1);
  }, [cache, taskId]);

  /** The newest active flag, so a late completion knows whether git may be asked again. */
  const activeRef = useRef(active);
  activeRef.current = active;
  /** Set by `Find base`: the next summary request that starts carries `forceBase` once. */
  const pendingForceBase = useRef(false);

  // One reload bookkeeping per git read of the tab. A watcher tick never cancels
  // a running read: it queues one follow-up behind it.
  const summaryGate =
    useRef<ReloadGate<SummaryRequest>>(createReloadGate<SummaryRequest>()).current;
  const fileGate = useRef<ReloadGate<FileRequest>>(createReloadGate<FileRequest>()).current;
  const patchGate = useRef<ReloadGate<PatchRequest>>(createReloadGate<PatchRequest>()).current;
  useEffect(
    () => () => {
      // The tab unmounted: drop every answer still on its way.
      summaryGate.seq += 1;
      fileGate.seq += 1;
      patchGate.seq += 1;
    },
    [fileGate, patchGate, summaryGate],
  );

  // ---- branch list (for the base picker) ----
  const [branches, setBranches] = useState<GitBranches | null>(null);
  /** Bumped when the base picker opens; zero until then, so no branch list is read before. */
  const [branchesNonce, setBranchesNonce] = useState(0);
  useEffect(() => {
    if (taskId === null || !active || branchesNonce === 0) return;
    let live = true;
    void client.invoke('git.branches', { taskId }).then(
      (next) => {
        if (live) setBranches(next);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [active, branchesNonce, client, reloadNonce, taskId]);

  // ---- summary ----
  const summaryInput =
    taskId === null ? null : { taskId, base: local.base, commitHash: local.commitHash, path: null };
  const summaryScope = summaryInput === null ? null : branchDiffScopeKey(summaryInput);
  const summaryKey =
    summaryInput === null ? null : branchDiffCacheKey({ ...summaryInput, refreshKey });
  const [summaryState, setSummaryState] = useState<{
    scope: string;
    key: string;
    summary: GitBranchDiffSummary;
  } | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);

  // A cached comparison paints on the very render the tab switches to it.
  if (summaryKey !== null && summaryScope !== null && summaryState?.key !== summaryKey) {
    const cached = cache.summary.get(summaryKey);
    if (cached !== null) setSummaryState({ scope: summaryScope, key: summaryKey, summary: cached });
  }
  // The comparison stays on screen while a newer refresh of the same one is
  // being read; only another base or commit drops it for the loading state.
  const summary =
    summaryScope !== null && summaryState?.scope === summaryScope ? summaryState.summary : null;

  useEffect(() => {
    if (taskId === null || summaryKey === null || summaryScope === null || !active) return;
    const scope = summaryScope;
    const version = loadVersion;
    const gate = summaryGate;
    const id = taskId;

    function runQueued(scopeOfRun: string): void {
      const queued = gate.queued;
      if (queued === null || queued.scope !== scopeOfRun) return;
      // A hidden tab asks git for nothing: the queued read waits for `active`.
      if (!activeRef.current) return;
      gate.queued = null;
      start(queued);
    }

    function start(request: SummaryRequest): void {
      const seq = ++gate.seq;
      gate.inFlight = request;
      setSummaryLoading(true);
      setSummaryError(null);
      void client
        .invoke('git.branchDiffSummary', {
          taskId: id,
          ...(request.base !== null ? { base: request.base } : {}),
          ...(request.commitHash !== null ? { commitHash: request.commitHash } : {}),
          ...(request.forceBase ? { forceBase: true } : {}),
        })
        .then(
          (next) => {
            if (seq !== gate.seq) return;
            gate.inFlight = null;
            gate.loaded = { scope: request.scope, version: request.version };
            cache.summary.set(request.cacheKey, next);
            setSummaryState({ scope: request.scope, key: request.cacheKey, summary: next });
            setSummaryLoading(false);
            setSummaryError(null);
            runQueued(request.scope);
          },
          (error: unknown) => {
            if (seq !== gate.seq) return;
            gate.inFlight = null;
            setSummaryError(errorMessage(error));
            setSummaryLoading(false);
            runQueued(request.scope);
          },
        );
    }

    const plan = planBranchDiffReload({
      scope,
      version,
      loaded: gate.loaded,
      inFlightScope: gate.inFlight?.scope ?? null,
    });
    if (plan === 'loaded') {
      gate.queued = null;
      return;
    }
    if (plan === 'follow-up') {
      // The running read already asks for this exact version.
      if (gate.inFlight?.version === version) return;
      const carried =
        gate.queued !== null && gate.queued.scope === scope ? gate.queued.forceBase : false;
      gate.queued = {
        scope,
        version,
        cacheKey: summaryKey,
        base: local.base,
        commitHash: local.commitHash,
        forceBase: pendingForceBase.current || carried,
      };
      pendingForceBase.current = false;
      return;
    }
    // Either nothing ran for this scope or the scope changed: an answer of the
    // previous scope is dropped by the sequence number of the new read.
    const staged =
      gate.queued !== null && gate.queued.scope === scope ? gate.queued.forceBase : false;
    const forceBase = pendingForceBase.current || staged;
    pendingForceBase.current = false;
    gate.queued = null;
    const cached = cache.summary.get(summaryKey);
    if (cached !== null) {
      gate.seq += 1;
      gate.inFlight = null;
      gate.loaded = { scope, version };
      setSummaryState({ scope, key: summaryKey, summary: cached });
      setSummaryError(null);
      setSummaryLoading(false);
      return;
    }
    start({
      scope,
      version,
      cacheKey: summaryKey,
      base: local.base,
      commitHash: local.commitHash,
      forceBase,
    });
  }, [
    active,
    cache,
    client,
    loadVersion,
    local.base,
    local.commitHash,
    refreshKey,
    reloadNonce,
    summaryGate,
    summaryKey,
    summaryScope,
    taskId,
  ]);

  // ---- the file the tree shows as selected ----
  const files = summary?.files ?? [];
  const selectedPath = pickInitialBranchDiffFile(files, local.selectedPath);
  const selectedFile =
    selectedPath === null ? null : (files.find((file) => file.path === selectedPath) ?? null);

  // A commit or base switch can drop the previous path: the first file takes
  // its place and the store learns about it.
  useEffect(() => {
    if (summary === null) return;
    if (selectedPath === local.selectedPath) return;
    applyTarget({ selectedPath });
  }, [applyTarget, local.selectedPath, selectedPath, summary]);

  const [filter, setFilter] = useState('');
  const visibleFiles = useMemo(() => filterBranchDiffFiles(files, filter), [files, filter]);

  // ---- file content ----
  const requestBase = local.base ?? summary?.base ?? null;
  const fileInput =
    taskId !== null && summary !== null && selectedFile !== null
      ? { taskId, base: requestBase, commitHash: local.commitHash, path: selectedFile.path }
      : null;
  const fileScope = fileInput === null ? null : branchDiffScopeKey(fileInput);
  const fileKey = fileInput === null ? null : branchDiffCacheKey({ ...fileInput, refreshKey });
  const [fileState, setFileState] = useState<{
    scope: string;
    key: string;
    content: GitBranchDiffFileContent;
  } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);

  if (fileKey !== null && fileScope !== null && fileState?.key !== fileKey) {
    const cached = cache.file.get(fileKey);
    if (cached !== null) setFileState({ scope: fileScope, key: fileKey, content: cached });
  }
  // Same rule as the summary: a refresh of the same file keeps the text that is
  // already on screen instead of flashing a loading line on every watcher tick.
  const fileContent =
    fileScope !== null && fileState?.scope === fileScope ? fileState.content : null;

  const selectedFilePath = selectedFile?.path ?? null;
  const selectedOldPath = selectedFile?.oldPath ?? null;
  /** The request parameters of the newest render: a follow-up reads them when it starts. */
  const fileParamsRef = useRef<{
    base: string | null;
    commitHash: string | null;
    path: string | null;
    oldPath: string | null;
  }>({ base: null, commitHash: null, path: null, oldPath: null });
  fileParamsRef.current = {
    base: requestBase,
    commitHash: local.commitHash,
    path: selectedFilePath,
    oldPath: selectedOldPath,
  };

  useEffect(() => {
    if (
      taskId === null ||
      fileKey === null ||
      fileScope === null ||
      selectedFilePath === null ||
      !active
    ) {
      return;
    }
    const scope = fileScope;
    const version = loadVersion;
    const gate = fileGate;
    const id = taskId;

    function runQueued(scopeOfRun: string): void {
      const queued = gate.queued;
      if (queued === null || queued.scope !== scopeOfRun) return;
      // A hidden tab asks git for nothing: the queued read waits for `active`.
      if (!activeRef.current) return;
      gate.queued = null;
      start(queued);
    }

    function start(request: FileRequest): void {
      const params = fileParamsRef.current;
      if (params.path === null) return;
      const seq = ++gate.seq;
      gate.inFlight = request;
      setFileLoading(true);
      setFileError(null);
      void client
        .invoke('git.branchDiffFile', {
          taskId: id,
          ...(params.base !== null ? { base: params.base } : {}),
          path: params.path,
          ...(params.oldPath !== null ? { oldPath: params.oldPath } : {}),
          ...(params.commitHash !== null ? { commitHash: params.commitHash } : {}),
        })
        .then(
          (next) => {
            if (seq !== gate.seq) return;
            gate.inFlight = null;
            gate.loaded = { scope: request.scope, version: request.version };
            cache.file.set(request.cacheKey, next);
            setFileState({ scope: request.scope, key: request.cacheKey, content: next });
            setFileLoading(false);
            runQueued(request.scope);
          },
          (error: unknown) => {
            if (seq !== gate.seq) return;
            gate.inFlight = null;
            setFileError(errorMessage(error));
            setFileLoading(false);
            runQueued(request.scope);
          },
        );
    }

    const plan = planBranchDiffReload({
      scope,
      version,
      loaded: gate.loaded,
      inFlightScope: gate.inFlight?.scope ?? null,
    });
    if (plan === 'loaded') {
      gate.queued = null;
      return;
    }
    if (plan === 'follow-up') {
      if (gate.inFlight?.version === version) return;
      gate.queued = { scope, version, cacheKey: fileKey };
      return;
    }
    gate.queued = null;
    const cached = cache.file.get(fileKey);
    if (cached !== null) {
      gate.seq += 1;
      gate.inFlight = null;
      gate.loaded = { scope, version };
      setFileState({ scope, key: fileKey, content: cached });
      setFileError(null);
      setFileLoading(false);
      return;
    }
    start({ scope, version, cacheKey: fileKey });
  }, [
    active,
    cache,
    client,
    fileGate,
    fileKey,
    fileScope,
    loadVersion,
    refreshKey,
    reloadNonce,
    selectedFilePath,
    taskId,
  ]);

  // ---- the patch of a file too large for the editor ----
  const patchKey = fileKey !== null && fileContent?.tooLarge === true ? fileKey : null;
  const patchScope = patchKey === null ? null : fileScope;
  const [patchState, setPatchState] = useState<{
    scope: string;
    key: string;
    files: readonly DiffFile[];
  } | null>(null);
  const [patchLoading, setPatchLoading] = useState(false);

  useEffect(() => {
    if (
      taskId === null ||
      patchKey === null ||
      patchScope === null ||
      selectedFilePath === null ||
      !active
    ) {
      return;
    }
    const scope = patchScope;
    const version = loadVersion;
    const gate = patchGate;
    const id = taskId;

    function runQueued(scopeOfRun: string): void {
      const queued = gate.queued;
      if (queued === null || queued.scope !== scopeOfRun) return;
      // A hidden tab asks git for nothing: the queued read waits for `active`.
      if (!activeRef.current) return;
      gate.queued = null;
      start(queued);
    }

    function start(request: PatchRequest): void {
      const params = fileParamsRef.current;
      const path = params.path;
      if (path === null) return;
      const seq = ++gate.seq;
      gate.inFlight = request;
      setPatchLoading(true);
      /**
       * The patch of one oversized file, from the first source that can answer.
       *
       * `git.compareDiff` reads commits only: a file whose whole change is staged,
       * unstaged or untracked has no patch there, and an unborn branch has no
       * `HEAD` to compare at all. Both cases fall through to the working diff,
       * which is exactly the patch of the file on disk.
       */
      const readPatch = async (): Promise<readonly DiffFile[]> => {
        const sources = branchDiffPatchPlan({ commitHash: params.commitHash, base: params.base });
        for (const source of sources) {
          if (source === 'commit' && params.commitHash !== null) {
            const result = await client.invoke('git.commitDiff', {
              taskId: id,
              hash: params.commitHash,
              path,
              ...(params.oldPath !== null ? { oldPath: params.oldPath } : {}),
            });
            return result.files;
          }
          if (source === 'compare' && params.base !== null) {
            try {
              const compared = await client.invoke('git.compareDiff', {
                taskId: id,
                base: params.base,
                path,
              });
              // An empty answer means the change is not committed yet: the working
              // diff of the next source is the patch the user is looking for.
              if (compared.files.length > 0) return compared.files;
            } catch {
              // A comparison that cannot be read (a moved ref, an unborn branch)
              // must not hide the file: the working diff below is the fallback.
            }
            continue;
          }
          if (source === 'worktree') {
            const working = await client.invoke('git.diff', {
              taskId: id,
              mode: 'both',
              path,
            });
            return working.files;
          }
        }
        return [];
      };
      void readPatch().then(
        (next) => {
          if (seq !== gate.seq) return;
          gate.inFlight = null;
          gate.loaded = { scope: request.scope, version: request.version };
          cache.patch.set(request.cacheKey, next);
          setPatchState({ scope: request.scope, key: request.cacheKey, files: next });
          setPatchLoading(false);
          runQueued(request.scope);
        },
        () => {
          if (seq !== gate.seq) return;
          gate.inFlight = null;
          setPatchState({ scope: request.scope, key: request.cacheKey, files: [] });
          setPatchLoading(false);
          runQueued(request.scope);
        },
      );
    }

    const plan = planBranchDiffReload({
      scope,
      version,
      loaded: gate.loaded,
      inFlightScope: gate.inFlight?.scope ?? null,
    });
    if (plan === 'loaded') {
      gate.queued = null;
      return;
    }
    if (plan === 'follow-up') {
      if (gate.inFlight?.version === version) return;
      gate.queued = { scope, version, cacheKey: patchKey };
      return;
    }
    gate.queued = null;
    const cached = cache.patch.get(patchKey);
    if (cached !== null) {
      gate.seq += 1;
      gate.inFlight = null;
      gate.loaded = { scope, version };
      setPatchState({ scope, key: patchKey, files: cached });
      setPatchLoading(false);
      return;
    }
    start({ scope, version, cacheKey: patchKey });
  }, [
    active,
    cache,
    client,
    loadVersion,
    patchGate,
    patchKey,
    patchScope,
    refreshKey,
    reloadNonce,
    selectedFilePath,
    taskId,
  ]);
  const patchFiles =
    patchScope !== null && patchState?.scope === patchScope ? patchState.files : null;

  // ---- search across the changes of the branch ----
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  /** The query the shown matches belong to; typing only refilters the form. */
  const [searchSubmitted, setSearchSubmitted] = useState('');
  const [searchState, setSearchState] = useState<{
    scope: string;
    result: GitBranchDiffSearchResult;
  } | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const searchSeq = useRef(0);
  const searchBase = summary?.base ?? local.base ?? null;
  const searchScope =
    taskId === null ? null : { taskId, base: searchBase, commitHash: local.commitHash };
  const currentSearchScope =
    searchScope === null || searchSubmitted === ''
      ? null
      : branchDiffScopeKey({ ...searchScope, path: searchSubmitted });
  // The scope of a shown result leaves the refresh counter out, so a watcher
  // tick keeps the last matches on screen instead of blanking them.
  const searchResult =
    currentSearchScope !== null && searchState?.scope === currentSearchScope
      ? searchState.result
      : null;

  const runSearch = useCallback(
    (query: string): void => {
      const trimmed = query.trim();
      setSearchSubmitted(trimmed);
      if (taskId === null) return;
      if (trimmed === '') {
        setSearchState(null);
        setSearchBusy(false);
        return;
      }
      const searchOf = branchDiffScopeKey({
        taskId,
        base: searchBase,
        commitHash: local.commitHash,
        path: trimmed,
      });
      const key = branchDiffCacheKey({
        taskId,
        base: searchBase,
        commitHash: local.commitHash,
        path: trimmed,
        refreshKey,
      });
      const cached = cache.search.get(key);
      if (cached !== null) {
        setSearchState({ scope: searchOf, result: cached });
        setSearchBusy(false);
        return;
      }
      const seq = ++searchSeq.current;
      setSearchBusy(true);
      void client
        .invoke('git.branchDiffSearch', {
          taskId,
          query: trimmed,
          ...(searchBase !== null ? { base: searchBase } : {}),
          ...(local.commitHash !== null ? { commitHash: local.commitHash } : {}),
        })
        .then(
          (result) => {
            if (seq !== searchSeq.current) return;
            cache.search.set(key, result);
            setSearchState({ scope: searchOf, result });
            setSearchBusy(false);
          },
          (error: unknown) => {
            if (seq !== searchSeq.current) return;
            setSearchBusy(false);
            onNotify('error', errorMessage(error));
          },
        );
    },
    [cache, client, local.commitHash, onNotify, refreshKey, searchBase, taskId],
  );

  const submitSearch = useCallback((): void => {
    runSearch(searchQuery);
  }, [runSearch, searchQuery]);

  // ---- jumping from a search match to its line ----
  const editorHandleRef = useRef<CodeMirrorDiffHandle | null>(null);
  const [pendingJump, setPendingJump] = useState<{ path: string; line: number } | null>(null);

  /**
   * The row the tree must unfold and scroll to. Every selection bumps it, so a
   * file chosen by `Prev`/`Next`, by an arrow key or by a search match is
   * revealed even while its folder is collapsed or it sits past the viewport.
   */
  const [revealTarget, setRevealTarget] = useState<{ nonce: number; path: string } | null>(null);
  const revealNonce = useRef(0);
  const selectFile = useCallback(
    (path: string): void => {
      applyTarget({ selectedPath: path });
      revealNonce.current += 1;
      setRevealTarget({ nonce: revealNonce.current, path });
    },
    [applyTarget],
  );

  const pickSearchMatch = useCallback(
    (match: GitBranchDiffSearchMatch): void => {
      selectFile(match.path);
      setPendingJump({ path: match.path, line: match.line });
    },
    [selectFile],
  );

  useEffect(() => {
    if (pendingJump === null) return;
    if (selectedPath !== pendingJump.path || fileContent === null) return;
    // A binary file and an oversized one have no editor to scroll: the jump is
    // answered by the file being open, not by a line in it.
    if (fileContent.binary || fileContent.tooLarge) {
      setPendingJump(null);
      return;
    }
    const handle = editorHandleRef.current;
    if (handle === null) return;
    handle.scrollToLine(pendingJump.line);
    setPendingJump(null);
  }, [fileContent, pendingJump, selectedPath]);

  // ---- actions ----
  const [fetching, setFetching] = useState(false);
  const fetchRemote = useCallback((): void => {
    if (taskId === null) return;
    setFetching(true);
    void client.invoke('git.fetch', { taskId }).then(
      (result) => {
        setFetching(false);
        onNotify('info', result.output || 'Fetched');
        onGitChanged();
        cache.clearTask(taskId);
        setReloadNonce((nonce) => nonce + 1);
      },
      (error: unknown) => {
        setFetching(false);
        onNotify('error', errorMessage(error));
      },
    );
  }, [cache, client, onGitChanged, onNotify, taskId]);

  /**
   * `Find base` asks git to detect the base branch again: the task's cached
   * base is dropped, the target goes back to auto and the next summary request
   * that starts carries `forceBase` once.
   */
  const findBase = useCallback((): void => {
    if (taskId !== null) cache.clearTask(taskId);
    pendingForceBase.current = true;
    applyTarget({ base: null, baseTouched: false });
    setReloadNonce((nonce) => nonce + 1);
  }, [applyTarget, cache, taskId]);

  const copyPath = useCallback((): void => {
    if (selectedFilePath === null) return;
    void client.invoke('clipboard.write', { text: selectedFilePath }).then(
      () => onNotify('info', 'Path copied'),
      (error: unknown) => onNotify('error', errorMessage(error)),
    );
  }, [client, onNotify, selectedFilePath]);
  const copyName = useCallback((): void => {
    if (selectedFilePath === null) return;
    void client.invoke('clipboard.write', { text: basename(selectedFilePath) }).then(
      () => onNotify('info', 'File name copied'),
      (error: unknown) => onNotify('error', errorMessage(error)),
    );
  }, [client, onNotify, selectedFilePath]);

  const remoteNotice = describeBranchRemoteNotice(summary?.baseRemoteStatus ?? null);
  const localNames = branches?.local.map((branch) => branch.name) ?? [];
  const remoteNames = branches?.remote.map((branch) => branch.name) ?? [];
  const pickerValue = summary?.base ?? summary?.resolvedBaseName ?? local.base ?? 'HEAD';
  const pickerExtra =
    pickerValue !== '' && !localNames.includes(pickerValue) && !remoteNames.includes(pickerValue)
      ? [pickerValue]
      : [];

  const openNote = useCallback(
    (comment: CommentView): void => {
      if (comment.anchorMode === 'branch') {
        selectFile(comment.filePath);
        if (comment.scope === 'line') {
          setPendingJump({ path: comment.filePath, line: comment.line });
        }
        return;
      }
      if (onOpenWorkingNote !== undefined) {
        onOpenWorkingNote(comment);
        return;
      }
      onNotify('info', 'This note belongs to the working diff');
    },
    [onNotify, onOpenWorkingNote, selectFile],
  );

  if (task === null || taskId === null) {
    return (
      <EmptyState title="No workspace selected">
        Select a task to review its branch changes.
      </EmptyState>
    );
  }

  return (
    <BranchDiffView
      client={client}
      taskId={taskId}
      refreshKey={refreshKey}
      active={active}
      target={local}
      layout={layout}
      summary={summary}
      summaryError={summaryError}
      summaryLoading={summaryLoading}
      branchesBusy={fetching}
      branchesLocal={localNames}
      branchesRemote={remoteNames}
      pickerValue={pickerValue}
      pickerExtra={pickerExtra}
      baseSource={summary?.baseSource ?? null}
      remoteNotice={remoteNotice}
      filter={filter}
      searchOpen={searchOpen}
      searchQuery={searchQuery}
      searchBusy={searchBusy}
      searchResult={searchResult}
      visibleFiles={visibleFiles}
      selectedFile={selectedFile}
      fileContent={fileContent}
      fileError={fileError}
      fileLoading={fileLoading}
      patchFiles={patchFiles}
      patchLoading={patchLoading}
      editorHandleRef={editorHandleRef}
      sessions={sessions}
      selectedSessionId={selectedSessionId}
      askAgent={askAgent}
      onNotify={onNotify}
      onOpenFile={onOpenFile}
      onOpenNote={openNote}
      onPickScope={(commitHash) => applyTarget({ commitHash })}
      onPickBase={(base) => applyTarget({ base, baseTouched: true })}
      onOpenBasePicker={() => setBranchesNonce((nonce) => nonce + 1)}
      onFindBase={findBase}
      onFetch={fetchRemote}
      onRefresh={refreshAll}
      onFilterChange={setFilter}
      onToggleSearch={() => setSearchOpen((open) => !open)}
      onSearchQueryChange={setSearchQuery}
      onSearchSubmit={submitSearch}
      onPickSearchMatch={pickSearchMatch}
      onSelectFile={selectFile}
      revealTarget={revealTarget}
      onRevealHandled={(nonce) =>
        setRevealTarget((current) => (current?.nonce === nonce ? null : current))
      }
      onCopyName={copyName}
      onCopyPath={copyPath}
      onToggleTree={layout.toggleTree}
      onResizeStart={(event) => startTreeDrag(event, layout)}
      onResizeKeyDown={(event) => resizeTreeByKey(event, layout)}
    />
  );
}

/** Drag on the divider between the tree and the diff; the tree widens with it. */
function startTreeDrag(event: ReactPointerEvent<HTMLDivElement>, layout: BranchDiffLayout): void {
  if (event.button !== 0) return;
  event.preventDefault();
  const panel = event.currentTarget.closest('.branch-diff-panel');
  if (!(panel instanceof HTMLElement)) return;
  const target = event.currentTarget;
  target.setPointerCapture(event.pointerId);
  const move = (moveEvent: PointerEvent): void => {
    layout.setTreeWidth(
      branchDiffTreeWidthFromPointer(moveEvent.clientX, panel.getBoundingClientRect()),
    );
  };
  const stop = (): void => {
    target.removeEventListener('pointermove', move);
    target.removeEventListener('pointerup', stop);
    target.removeEventListener('pointercancel', stop);
  };
  target.addEventListener('pointermove', move);
  target.addEventListener('pointerup', stop);
  target.addEventListener('pointercancel', stop);
}

/** Arrow keys move the divider, Home/End go to its limits. */
function resizeTreeByKey(
  event: ReactKeyboardEvent<HTMLDivElement>,
  layout: BranchDiffLayout,
): void {
  const next = branchDiffTreeWidthForKey(layout.treeWidth, event.key);
  if (next === null) return;
  event.preventDefault();
  event.stopPropagation();
  layout.setTreeWidth(next);
}

/**
 * Everything the presentational half of the tab needs. `BranchDiffPanel` fills
 * it from git; the tests fill it from fixtures, so each state — empty branch,
 * binary file, oversized fallback, remote notice, `Ask Agent` — is pinned as
 * markup without a DOM or an editor.
 */
export interface BranchDiffViewProps {
  client: NestClient;
  taskId: string;
  refreshKey: number;
  /** False while another center surface is on top: no note read while hidden. */
  active: boolean;
  target: BranchDiffTarget;
  layout: BranchDiffLayout;
  summary: GitBranchDiffSummary | null;
  summaryError: string | null;
  summaryLoading: boolean;
  branchesBusy: boolean;
  branchesLocal: readonly string[];
  branchesRemote: readonly string[];
  /** Ref the base picker shows while its list is closed. */
  pickerValue: string;
  /** Refs that are no longer in the branch list but stay pickable. */
  pickerExtra: readonly string[];
  /** Where the shown base came from, or `null` before the summary arrives. */
  baseSource: BaseRefSource | null;
  remoteNotice: BranchDiffRemoteNotice | null;
  filter: string;
  searchOpen: boolean;
  searchQuery: string;
  searchBusy: boolean;
  searchResult: GitBranchDiffSearchResult | null;
  visibleFiles: readonly GitBranchDiffFile[];
  selectedFile: GitBranchDiffFile | null;
  fileContent: GitBranchDiffFileContent | null;
  fileError: string | null;
  fileLoading: boolean;
  patchFiles: readonly DiffFile[] | null;
  patchLoading: boolean;
  editorHandleRef: RefObject<CodeMirrorDiffHandle | null>;
  sessions: Session[];
  selectedSessionId: string | null;
  askAgent: AskAgentHost | null;
  onNotify: Notify;
  onOpenFile?: (target: FilePreviewTarget) => void;
  /** Opens a note from the drawer: a branch note here, a working note elsewhere. */
  onOpenNote: (comment: CommentView) => void;
  onPickScope: (commitHash: string | null) => void;
  onPickBase: (base: string) => void;
  /** The base picker opened: the branch list has to be read. */
  onOpenBasePicker: () => void;
  /** Detect the base branch again, dropping the cached resolution. */
  onFindBase: () => void;
  onFetch: () => void;
  onRefresh: () => void;
  onFilterChange: (value: string) => void;
  onToggleSearch: () => void;
  onSearchQueryChange: (value: string) => void;
  onSearchSubmit: () => void;
  onPickSearchMatch: (match: GitBranchDiffSearchMatch) => void;
  onSelectFile: (path: string) => void;
  /** One-shot request to unfold and scroll the tree to `path`. */
  revealTarget: { nonce: number; path: string } | null;
  /** Called once the tree has positioned the reveal target. */
  onRevealHandled: (nonce: number) => void;
  onCopyName: () => void;
  onCopyPath: () => void;
  onToggleTree: () => void;
  onResizeStart: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onResizeKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

/** The markup of the tab: the left tree pane and the right diff pane. */
export function BranchDiffView({
  client,
  taskId,
  refreshKey,
  active,
  target,
  layout,
  summary,
  summaryError,
  summaryLoading,
  branchesBusy,
  branchesLocal,
  branchesRemote,
  pickerValue,
  pickerExtra,
  baseSource,
  remoteNotice,
  filter,
  searchOpen,
  searchQuery,
  searchBusy,
  searchResult,
  visibleFiles,
  selectedFile,
  fileContent,
  fileError,
  fileLoading,
  patchFiles,
  patchLoading,
  editorHandleRef,
  sessions,
  selectedSessionId,
  askAgent,
  onNotify,
  onOpenFile,
  onOpenNote,
  onPickScope,
  onPickBase,
  onOpenBasePicker,
  onFindBase,
  onFetch,
  onRefresh,
  onFilterChange,
  onToggleSearch,
  onSearchQueryChange,
  onSearchSubmit,
  onPickSearchMatch,
  onSelectFile,
  revealTarget,
  onRevealHandled,
  onCopyName,
  onCopyPath,
  onToggleTree,
  onResizeStart,
  onResizeKeyDown,
}: BranchDiffViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [showWhitespace, setShowWhitespace] = useState<boolean>(() => readDiffShowWhitespace());
  const [wordWrap, setWordWrap] = useState(false);
  const [chunks, setChunks] = useState<{ path: string | null; info: CodeMirrorDiffChunksInfo }>({
    path: null,
    info: EMPTY_CHUNKS,
  });
  const [selection, setSelection] = useState<{
    path: string | null;
    range: CodeMirrorLineSelection | null;
  }>({ path: null, range: null });

  const selectedPath = selectedFile?.path ?? null;
  const chunksInfo = chunks.path === selectedPath ? chunks.info : EMPTY_CHUNKS;
  const lineSelection = selection.path === selectedPath ? selection.range : null;

  const [comments, setComments] = useState<CommentView[]>([]);
  const [commentsBusy, setCommentsBusy] = useState(false);
  const [composer, setComposer] = useState<DiffCommentComposerState | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [notesTab, setNotesTab] = useState<NotesFilterTab>('unsent');
  const composerSeq = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const commentsGate =
    useRef<ReloadGate<CommentsRequest>>(createReloadGate<CommentsRequest>()).current;

  const activeSession = useMemo(
    () => pickActiveSession(sessions, selectedSessionId),
    [sessions, selectedSessionId],
  );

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
     * session it went to and shows the `Sent` badge without a reload.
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
      setComments((prev) =>
        prev.map((item) =>
          idSet.has(item.id)
            ? { ...item, sentAt, sentSessionId: session.id, sentSessionTitle: displayName }
            : item,
        ),
      );
    },
  });

  const totals = useMemo(() => branchDiffTotals(visibleFiles), [visibleFiles]);
  const compareBase = target.base ?? summary?.base ?? null;
  const headLabel = branchDiffHeadLabel(summary, target.commitHash);
  const pathSegments = selectedFile === null ? [] : branchDiffPathSegments(selectedFile.path);

  const commentsScope =
    taskId === null
      ? null
      : branchDiffScopeKey({
          taskId,
          base: compareBase,
          commitHash: target.commitHash,
          path: selectedPath,
        });
  const commentsVersion = `${refreshKey}`;
  const commentsScopeRef = useRef(commentsScope);
  commentsScopeRef.current = commentsScope;
  const commentsVersionRef = useRef(commentsVersion);
  commentsVersionRef.current = commentsVersion;

  // Another task, file, base or commit is another comparison: drop the draft
  // composer and the notes that belonged to the previous one.
  useEffect(() => {
    setComposer(null);
    setComments([]);
  }, [taskId, selectedPath, compareBase, target.commitHash]);

  useEffect(
    () => () => {
      commentsGate.seq += 1;
    },
    [commentsGate],
  );

  useEffect(() => {
    if (taskId === null || commentsScope === null || !active) return;
    const scope = commentsScope;
    const version = commentsVersion;
    const gate = commentsGate;
    const id = taskId;
    const path = selectedPath;

    function runQueued(scopeOfRun: string): void {
      const queued = gate.queued;
      if (queued === null || queued.scope !== scopeOfRun) return;
      // A hidden tab asks nothing: the queued read waits for `active`.
      if (!activeRef.current) return;
      gate.queued = null;
      start(queued);
    }

    function start(request: CommentsRequest): void {
      const seq = ++gate.seq;
      gate.inFlight = request;
      void client
        .invoke('comments.list', {
          taskId: id,
          mode: 'branch',
          ...(path !== null ? { path } : {}),
        })
        .then(
          (next) => {
            if (seq !== gate.seq) return;
            gate.inFlight = null;
            gate.loaded = { scope: request.scope, version: request.version };
            setComments(next);
            runQueued(request.scope);
          },
          (error: unknown) => {
            if (seq !== gate.seq) return;
            gate.inFlight = null;
            onNotify('error', errorMessage(error));
            runQueued(request.scope);
          },
        );
    }

    const plan = planBranchDiffReload({
      scope,
      version,
      loaded: gate.loaded,
      inFlightScope: gate.inFlight?.scope ?? null,
    });
    if (plan === 'loaded') {
      gate.queued = null;
      return;
    }
    if (plan === 'follow-up') {
      if (gate.inFlight?.version === version) return;
      gate.queued = { scope, version };
      return;
    }
    gate.queued = null;
    start({ scope, version });
  }, [
    active,
    client,
    commentsGate,
    commentsScope,
    commentsVersion,
    onNotify,
    selectedPath,
    taskId,
  ]);

  /** Escape closes the notes drawer before the center closes the tab. */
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

  const editorComments = editorCommentsForBranchFile(comments, selectedPath);
  const notesCounts = useMemo(() => countNotes(comments), [comments]);

  const prevPath = adjacentBranchDiffFile(visibleFiles, selectedPath, -1);
  const nextPath = adjacentBranchDiffFile(visibleFiles, selectedPath, 1);
  const canStepPrev = prevPath !== null && prevPath !== selectedPath;
  const canStepNext = nextPath !== null && nextPath !== selectedPath;

  const askLabel = branchDiffAskLabel(lineSelection);

  const openAskAboutFile = (): void => {
    if (selectedFile === null) return;
    ask.open({
      kind: 'branch-diff-file',
      file: askBranchDiffFileContext(
        {
          path: selectedFile.path,
          oldPath: selectedFile.oldPath,
          status: selectedFile.status,
          additions: selectedFile.additions,
          deletions: selectedFile.deletions,
        },
        { base: compareBase ?? 'HEAD', headLabel },
        lineSelection === null
          ? null
          : {
              startLine: lineSelection.startLine,
              endLine: lineSelection.endLine,
              excerpt: lineSelection.text,
            },
      ),
    });
  };

  const openFileAt = (line: number | null | undefined): void => {
    if (selectedFile === null || onOpenFile === undefined) return;
    if (selectedFile.status === 'deleted') return;
    onOpenFile({
      path: selectedFile.path,
      ref: target.commitHash,
      ...(line !== null && line !== undefined ? { line } : {}),
    });
  };

  /** Opens a new-side line note on the selected file; Shift+click extends it. */
  function openLineComposer(line: number, extend: boolean): void {
    if (selectedPath === null) return;
    const id = (composerSeq.current += 1);
    setComposer((current) => {
      if (extend && current && current.filePath === selectedPath && current.side === 'new') {
        return {
          ...current,
          line: Math.min(current.line, line),
          endLine: Math.max(current.endLine, line),
        };
      }
      return {
        filePath: selectedPath,
        id,
        line,
        endLine: line,
        side: 'new',
        staged: false,
      };
    });
  }

  async function addBranchComment(body: string): Promise<void> {
    const text = body.trim();
    if (
      taskId === null ||
      selectedFile === null ||
      fileContent === null ||
      composer === null ||
      text === ''
    ) {
      return;
    }
    setCommentsBusy(true);
    try {
      const comment = await client.invoke('comments.create', {
        taskId,
        filePath: composer.filePath,
        line: composer.line,
        endLine: composer.endLine,
        side: 'new',
        body: text,
        // The note is anchored to the branch comparison shown right now.
        anchor: branchDiffCommentAnchor(fileContent),
      });
      // The note was just written on a visible line of this view.
      const added: CommentView = { ...comment, placement: { kind: 'inline' } };
      setComments((prev) => [...prev, added]);
      setComposer(null);
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      setCommentsBusy(false);
    }
  }

  async function updateBranchComment(
    comment: ReviewComment,
    patch: { body?: string; status?: 'open' | 'resolved' },
  ): Promise<void> {
    setCommentsBusy(true);
    try {
      const next = await client.invoke('comments.update', {
        commentId: comment.id,
        ...(patch.body ? { body: patch.body } : {}),
        ...(patch.status ? { status: patch.status } : {}),
      });
      // Editing or resolving does not move the note; keep the placement. The
      // sent state comes from the answer, so an edited note loses its badge.
      setComments((prev) =>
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
        ),
      );
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      setCommentsBusy(false);
    }
  }

  async function removeBranchComment(comment: ReviewComment): Promise<void> {
    setCommentsBusy(true);
    try {
      await client.invoke('comments.remove', { commentId: comment.id });
      setComments((prev) => prev.filter((item) => item.id !== comment.id));
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      setCommentsBusy(false);
    }
  }

  /** Runs one of the drawer's task-wide cleanup actions against the branch view. */
  async function runBranchBulkAction(action: CommentBulkAction): Promise<void> {
    if (taskId === null || commentsBusy) return;
    const scope = commentsScope;
    const path = selectedPath;
    if (scope === null) return;
    setCommentsBusy(true);
    try {
      const { affected } = await client.invoke('comments.bulkAction', {
        taskId,
        action,
        mode: 'branch',
      });
      if (commentsScopeRef.current !== scope) return;
      const seq = ++commentsGate.seq;
      commentsGate.inFlight = null;
      commentsGate.queued = null;
      const fresh = await client.invoke('comments.list', {
        taskId,
        mode: 'branch',
        ...(path !== null ? { path } : {}),
      });
      if (seq !== commentsGate.seq || commentsScopeRef.current !== scope) return;
      commentsGate.loaded = { scope, version: commentsVersionRef.current };
      setComments(fresh);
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
      setCommentsBusy(false);
    }
  }

  /**
   * The toolbar `Notes` button: the first click opens the drawer on the tab
   * that still needs work, every click after it only toggles.
   */
  function toggleNotes(): void {
    if (!notesOpen) setNotesTab(defaultNotesTab(notesCounts));
    setNotesOpen(!notesOpen);
  }

  async function copyNoteTexts(texts: string[]): Promise<void> {
    if (texts.length === 0) return;
    try {
      await client.invoke('clipboard.write', { text: texts.join('\n') });
    } catch {
      // Clipboard access is a convenience here; the message already explains it.
    }
  }

  /** Sends one branch note or a batch; opens the composer when a host exists. */
  async function sendBranchComments(targets: ReviewComment[]): Promise<void> {
    if (targets.length === 0 || commentsBusy) return;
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
    setCommentsBusy(true);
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
      if (sentIds.size > 0) {
        const sentAt = new Date().toISOString();
        setComments((prev) =>
          prev.map((item) =>
            sentIds.has(item.id)
              ? {
                  ...item,
                  sentAt,
                  sentSessionId: activeSession?.id ?? null,
                  sentSessionTitle: activeSession?.title ?? null,
                }
              : item,
          ),
        );
      }

      if (targets.length === 1) {
        const notice = sendFailureNotice(
          sentTexts.length === 1 ? undefined : failure,
          activeSession?.title ?? null,
        );
        if (notice.copy) await copyNoteTexts(unsentTexts);
        onNotify(notice.level, notice.message);
      } else {
        if (unsentTexts.length > 0) await copyNoteTexts(unsentTexts);
        const level = unsentTexts.length === 0 ? 'info' : 'warn';
        onNotify(
          level,
          batchSendSummary(sentTexts.length, unsentTexts.length, activeSession?.title ?? null),
        );
      }
    } catch (error) {
      onNotify('error', errorMessage(error));
    } finally {
      setCommentsBusy(false);
    }
  }

  // The editor is the only place that knows the line range: it reports the
  // selection and the chunk map, and the toolbar, `Ask Agent` and the overview
  // strip all read what it published for this file.
  const onChunksChange = (info: CodeMirrorDiffChunksInfo): void => {
    setChunks({ path: selectedPath, info });
  };
  const onSelectionChange = (next: CodeMirrorLineSelection | null): void => {
    setSelection({ path: selectedPath, range: next });
  };

  /**
   * The read-only pair of sides the editor draws. Its identity is the compared
   * base, commit and file — without the refresh counter — so switching files, a
   * base or a commit is a new snapshot while a watcher refresh of the same file
   * keeps it, and the editor does not jump back to the first change.
   */
  const snapshotKey = branchDiffSnapshotKey({
    base: compareBase,
    commitHash: target.commitHash,
    path: selectedPath,
  });
  const snapshotOldText = fileContent?.oldText ?? null;
  const snapshotNewText = fileContent?.newText ?? null;
  const snapshot = useMemo(
    () =>
      snapshotOldText === null || snapshotNewText === null
        ? undefined
        : {
            oldText: snapshotOldText,
            newText: snapshotNewText,
            cacheKey: snapshotKey,
          },
    [snapshotKey, snapshotNewText, snapshotOldText],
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

  const openFileDisabled =
    selectedFile === null || selectedFile.status === 'deleted' || onOpenFile === undefined;

  const body = (() => {
    if (summaryError !== null && summary === null) {
      return (
        <ErrorState title="Branch diff unavailable" onRetry={onRefresh}>
          {summaryError}
        </ErrorState>
      );
    }
    if (summary === null) {
      return (
        <div className="panel-loading" role="status">
          {summaryLoading ? 'Loading branch diff…' : 'No branch diff yet'}
        </div>
      );
    }
    if (summary.files.length === 0) {
      const title =
        target.commitHash !== null
          ? `No changes in ${shortHash(target.commitHash)}`
          : summary.base === null
            ? 'No uncommitted changes'
            : `No changes in this branch vs ${summary.base}`;
      return (
        <EmptyState title={title}>
          {target.commitHash !== null
            ? 'This commit touches no files.'
            : 'Add or edit files and the branch diff updates on the next refresh.'}
        </EmptyState>
      );
    }
    if (selectedFile === null) {
      return (
        <EmptyState title="No file selected">
          {filter.trim() !== ''
            ? 'Clear the filter or pick another file in the tree.'
            : 'Pick a file in the tree to see its changes.'}
        </EmptyState>
      );
    }
    if (fileError !== null) {
      return (
        <ErrorState title="Could not load the file" onRetry={onRefresh}>
          {fileError}
        </ErrorState>
      );
    }
    if (fileContent === null) {
      return (
        <div className="panel-loading" role="status">
          {fileLoading
            ? `Loading ${basename(selectedFile.path)}…`
            : `No diff for ${basename(selectedFile.path)} yet`}
        </div>
      );
    }
    if (fileContent.binary) {
      return (
        <EmptyState title="Binary file changed">
          {selectedFile.path}
          {selectedFile.additions !== null && selectedFile.deletions !== null
            ? ` · +${selectedFile.additions} -${selectedFile.deletions}`
            : ' · bin'}
        </EmptyState>
      );
    }
    if (fileContent.tooLarge) {
      const rows = patchFiles === null ? null : buildRows(patchDiff(patchFiles), [], null);
      return (
        <div className="branch-diff-fallback" data-testid="branch-diff-toolarge-fallback">
          <div className="branch-diff-fallback-note" role="status">
            This file is too large for the in-place editor; showing the git patch instead.
          </div>
          {patchLoading && patchFiles === null ? (
            <div className="panel-loading">Loading patch…</div>
          ) : rows === null ? null : rows.length === 0 ? (
            <EmptyState title="No textual patch">The patch of this file is empty.</EmptyState>
          ) : (
            <div className="branch-diff-patch">
              {rows.map((row) => (
                <div key={row.key} className="diff-row">
                  {renderCompareRow(
                    row,
                    NO_HIGHLIGHTS,
                    showWhitespace,
                    undefined,
                    undefined,
                    undefined,
                    copyFileText,
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      );
    }
    return (
      <div className="branch-diff-editor">
        <Suspense fallback={<div className="diff-loading">Loading editor…</div>}>
          <CodeMirrorDiffEditor
            client={client}
            taskId={taskId}
            path={selectedFile.path}
            oldPath={selectedFile.oldPath}
            mode="base"
            refreshKey={refreshKey}
            externalSnapshot={snapshot}
            hideBar
            wordWrap={wordWrap}
            showWhitespace={showWhitespace}
            collapseUnchanged
            editorHandleRef={editorHandleRef}
            comments={editorComments}
            composer={composer}
            commentCallbacks={{
              activeSessionTitle: activeSession?.title ?? null,
              busy: commentsBusy,
              onOpenComposer: openLineComposer,
              onSubmitComposer: (body) => void addBranchComment(body),
              onCancelComposer: () => setComposer(null),
              onSend: (comment) => void sendBranchComments([comment]),
              onResolve: (comment) =>
                void updateBranchComment(comment, {
                  status: comment.status === 'resolved' ? 'open' : 'resolved',
                }),
              onSaveEdit: (comment, body) => void updateBranchComment(comment, { body }),
              onDelete: (comment) => void removeBranchComment(comment),
            }}
            onChunksChange={onChunksChange}
            onSelectionChange={onSelectionChange}
            onOpenAtLine={
              onOpenFile !== undefined && selectedFile.status !== 'deleted'
                ? (lineNumber) => openFileAt(lineNumber)
                : undefined
            }
          />
        </Suspense>
        <BranchDiffOverview
          marks={chunksInfo.marks}
          onJump={(line) => editorHandleRef.current?.scrollToLine(line)}
        />
      </div>
    );
  })();

  const treeStyle = { width: layout.treeWidth };

  return (
    <div className="branch-diff-panel" data-testid="branch-diff-panel">
      {layout.treeCollapsed ? null : (
        <>
          <aside
            className="branch-diff-sidebar"
            data-testid="branch-diff-sidebar"
            style={treeStyle}
            aria-label="Changed files of the branch"
          >
            <div className="branch-diff-sidebar-head">
              <select
                className="branch-diff-scope"
                data-testid="branch-diff-scope"
                aria-label="Changes scope"
                value={target.commitHash ?? ''}
                onChange={(event) =>
                  onPickScope(event.target.value === '' ? null : event.target.value)
                }
              >
                <option value="">
                  {summary === null ? 'All branch changes' : branchDiffScopeLabel(summary)}
                </option>
                {(summary?.commits ?? []).map((commit) => (
                  <option key={commit.hash} value={commit.hash}>
                    {`${shortHash(commit.hash)} · ${commit.subject}`}
                  </option>
                ))}
              </select>

              <div className="branch-diff-base-row">
                <CompareRefPicker
                  label="Base"
                  value={pickerValue}
                  local={branchesLocal}
                  remote={branchesRemote}
                  extra={pickerExtra}
                  onPick={onPickBase}
                  onOpen={onOpenBasePicker}
                />
                {baseSource !== null ? (
                  <span
                    className="branch-diff-base-source"
                    data-testid="branch-diff-base-source"
                    title={baseSource}
                  >
                    {branchBaseSourceLabel(baseSource)}
                  </span>
                ) : null}
                <button
                  type="button"
                  className="mini-btn"
                  data-testid="branch-diff-find-base"
                  title="Detect the base branch again"
                  onClick={onFindBase}
                >
                  Find base
                </button>
                <button
                  type="button"
                  className="mini-btn"
                  data-testid="branch-diff-fetch"
                  title="Fetch the remote refs"
                  disabled={branchesBusy}
                  onClick={onFetch}
                >
                  {branchesBusy ? 'Fetching…' : 'Fetch'}
                </button>
                <button
                  type="button"
                  className="mini-btn branch-diff-refresh"
                  data-testid="branch-diff-refresh"
                  title="Refresh the branch diff"
                  onClick={onRefresh}
                >
                  <RefreshIcon size={12} />
                </button>
              </div>

              {remoteNotice !== null ? (
                <BranchDiffRemoteBanner notice={remoteNotice} onSwitchBase={onPickBase} />
              ) : null}

              <div className="branch-diff-toolbar">
                <input
                  type="search"
                  className="branch-diff-filter"
                  data-testid="branch-diff-filter"
                  aria-label="Filter file tree"
                  placeholder="Filter file tree"
                  value={filter}
                  onChange={(event) => onFilterChange(event.target.value)}
                  onKeyDown={(event) => {
                    // The filter owns Escape while it has text: the first press
                    // clears it and the tab stays. An empty filter lets the key
                    // through, so Escape closes the tab as everywhere else.
                    if (event.key !== 'Escape' || filter === '') return;
                    event.preventDefault();
                    event.stopPropagation();
                    onFilterChange('');
                  }}
                />
                <button
                  type="button"
                  className={`mini-btn${searchOpen ? ' primary' : ''}`}
                  data-testid="branch-diff-search-toggle"
                  aria-pressed={searchOpen}
                  title="Search the changed lines of the branch"
                  onClick={onToggleSearch}
                >
                  <SearchIcon size={12} />
                  Search changes
                </button>
              </div>

              {searchOpen ? (
                <div className="branch-diff-search">
                  <input
                    type="search"
                    className="branch-diff-search-input"
                    data-testid="branch-diff-search-input"
                    aria-label="Search changes"
                    placeholder="Search changes"
                    value={searchQuery}
                    onChange={(event) => onSearchQueryChange(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        onSearchSubmit();
                        return;
                      }
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        onToggleSearch();
                      }
                    }}
                  />
                  {searchBusy ? (
                    <div className="branch-diff-search-hint" role="status">
                      Searching…
                    </div>
                  ) : null}
                  {searchResult !== null ? (
                    <div
                      className="branch-diff-search-results"
                      data-testid="branch-diff-search-results"
                    >
                      {searchResult.matches.length === 0 ? (
                        <div className="branch-diff-search-empty">No matches</div>
                      ) : (
                        searchResult.matches.map((match, index) => (
                          <button
                            key={`${match.path}:${match.line}:${index}`}
                            type="button"
                            className="branch-diff-search-row"
                            data-testid="branch-diff-search-match"
                            title={`${match.path}:${match.line}`}
                            onClick={() => onPickSearchMatch(match)}
                          >
                            <span className="branch-diff-search-path">
                              {match.path}:{match.line}
                            </span>
                            <span className="branch-diff-search-text">{match.text}</span>
                          </button>
                        ))
                      )}
                      {searchResult.truncated ? (
                        <div className="branch-diff-search-hint">
                          Showing the first matches only
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="branch-diff-summary" data-testid="branch-diff-summary">
                <span>
                  {visibleFiles.length} {visibleFiles.length === 1 ? 'file' : 'files'}
                </span>
                <span className="git-stat">
                  <em>+{totals.additions}</em> <del>-{totals.deletions}</del>
                </span>
              </div>
            </div>

            <div
              className="branch-diff-tree"
              data-testid="branch-diff-tree"
              ref={scrollRef}
              tabIndex={0}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                const step = event.key === 'ArrowDown' ? 1 : -1;
                const next = adjacentBranchDiffFile(visibleFiles, selectedPath, step);
                if (next === null || next === selectedPath) return;
                event.preventDefault();
                onSelectFile(next);
              }}
            >
              <FileTree
                entries={visibleFiles}
                emptyLabel={filter.trim() !== '' ? 'No files match the filter' : 'No changed files'}
                storageKey={`nest.branchDiffTree:${taskId}`}
                forceExpand={filter !== ''}
                scrollRef={scrollRef}
                revealTarget={revealTarget}
                onRevealHandled={onRevealHandled}
                renderFile={(file, depth) => {
                  const active = file.path === selectedPath;
                  return (
                    <button
                      type="button"
                      className={`branch-diff-row${active ? ' active' : ''}`}
                      style={{ paddingLeft: 6 + depth * 12 }}
                      data-file-path={file.path}
                      title={file.path}
                      aria-current={active ? 'true' : undefined}
                      onClick={() => onSelectFile(file.path)}
                    >
                      <span
                        className={`git-letter ${diffStatusTone(file.status)}`}
                        aria-label={file.status}
                      >
                        {diffStatusLetter(file.status)}
                      </span>
                      <TreeFileIcon path={file.path} />
                      <span className="branch-diff-row-name">{basename(file.path)}</span>
                      {file.uncommitted ? (
                        <span
                          className="branch-diff-dot"
                          data-testid="branch-diff-uncommitted"
                          title="Uncommitted changes"
                          aria-label="Uncommitted changes"
                        >
                          •
                        </span>
                      ) : null}
                      {file.additions !== null && file.deletions !== null ? (
                        <span className="git-stat">
                          <em>+{file.additions}</em> <del>-{file.deletions}</del>
                        </span>
                      ) : file.binary ? (
                        <span className="git-stat muted">bin</span>
                      ) : null}
                    </button>
                  );
                }}
              />
            </div>
          </aside>

          <div
            className="branch-diff-resizer"
            data-testid="branch-diff-resizer"
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="Resize file tree"
            aria-valuenow={layout.treeWidth}
            aria-valuemin={BRANCH_DIFF_TREE_MIN_WIDTH}
            aria-valuemax={BRANCH_DIFF_TREE_MAX_WIDTH}
            title="Drag or use the arrow keys to resize"
            onPointerDown={onResizeStart}
            onKeyDown={onResizeKeyDown}
          />
        </>
      )}

      <main className="branch-diff-main">
        <header className="branch-diff-file-header" data-testid="branch-diff-file-header">
          <div className="branch-diff-file-title">
            <button
              type="button"
              className="icon-btn tiny branch-diff-tree-toggle"
              data-testid="branch-diff-tree-toggle"
              aria-label="Toggle file tree"
              aria-expanded={!layout.treeCollapsed}
              title={layout.treeCollapsed ? 'Show the file tree' : 'Hide the file tree'}
              onClick={onToggleTree}
            >
              {layout.treeCollapsed ? '>' : '<'}
            </button>

            {selectedFile === null ? (
              <span className="branch-diff-breadcrumbs muted">No file selected</span>
            ) : (
              <>
                <nav className="branch-diff-breadcrumbs" aria-label="File path">
                  {pathSegments.map((segment, index) => (
                    <span key={`${segment}:${index}`} className="branch-diff-crumb">
                      {index > 0 ? (
                        <span className="branch-diff-sep" aria-hidden="true">
                          /
                        </span>
                      ) : null}
                      <span
                        className={
                          index === pathSegments.length - 1 ? 'branch-diff-crumb-last' : undefined
                        }
                      >
                        {segment}
                      </span>
                    </span>
                  ))}
                </nav>
                <button
                  type="button"
                  className="icon-btn tiny"
                  data-testid="branch-diff-copy-name"
                  aria-label="Copy file name"
                  title="Copy file name"
                  onClick={onCopyName}
                >
                  <CopyIcon size={12} />
                </button>
                <button
                  type="button"
                  className="icon-btn tiny"
                  data-testid="branch-diff-copy-path"
                  aria-label="Copy file path"
                  title="Copy file path"
                  onClick={onCopyPath}
                >
                  <CopyIcon size={12} />
                </button>
                <span
                  className={`branch-diff-status ${diffStatusTone(selectedFile.status)}`}
                  data-testid="branch-diff-status"
                >
                  {STATUS_LABEL[selectedFile.status]}
                </span>
                {selectedFile.oldPath !== null && selectedFile.oldPath !== undefined ? (
                  <span className="branch-diff-old-path" title={selectedFile.oldPath}>
                    ← {selectedFile.oldPath}
                  </span>
                ) : null}
                {selectedFile.additions !== null && selectedFile.deletions !== null ? (
                  <span className="git-stat">
                    <em>+{selectedFile.additions}</em> <del>-{selectedFile.deletions}</del>
                  </span>
                ) : selectedFile.binary ? (
                  <span className="git-stat muted">bin</span>
                ) : null}
              </>
            )}
          </div>

          <div className="branch-diff-actions" role="toolbar" aria-label="Diff actions">
            <button
              type="button"
              className="mini-btn"
              data-testid="branch-diff-prev-file"
              title="Previous file"
              disabled={!canStepPrev}
              onClick={() => {
                if (prevPath !== null) onSelectFile(prevPath);
              }}
            >
              Prev file
            </button>
            <button
              type="button"
              className="mini-btn"
              data-testid="branch-diff-next-file"
              title="Next file"
              disabled={!canStepNext}
              onClick={() => {
                if (nextPath !== null) onSelectFile(nextPath);
              }}
            >
              Next file
            </button>
            <button
              type="button"
              className="mini-btn"
              data-testid="branch-diff-prev-change"
              title="Previous change"
              disabled={!chunksInfo.hasPrevious}
              onClick={() => editorHandleRef.current?.previousChange()}
            >
              <ArrowUpIcon size={12} />
              Prev change
            </button>
            <button
              type="button"
              className="mini-btn"
              data-testid="branch-diff-next-change"
              title="Next change"
              disabled={!chunksInfo.hasNext}
              onClick={() => editorHandleRef.current?.nextChange()}
            >
              <ArrowDownIcon size={12} />
              Next change
            </button>
            <button
              type="button"
              className={`mini-btn${showWhitespace ? ' primary' : ''}`}
              data-testid="branch-diff-whitespace-toggle"
              aria-pressed={showWhitespace}
              title={showWhitespace ? 'Hide whitespace characters' : 'Show whitespace characters'}
              onClick={() => {
                setShowWhitespace((current) => {
                  const next = !current;
                  writeDiffShowWhitespace(next);
                  return next;
                });
              }}
            >
              <WhitespaceIcon size={12} />
              Whitespace
            </button>
            <button
              type="button"
              className={`mini-btn${wordWrap ? ' primary' : ''}`}
              data-testid="branch-diff-wrap-toggle"
              aria-pressed={wordWrap}
              title={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}
              onClick={() => setWordWrap((current) => !current)}
            >
              Wrap
            </button>
            <button
              type="button"
              className={`mini-btn diff-notes-toggle${notesOpen ? ' primary' : ''}${notesCounts.unsent > 0 ? ' has-unsent' : ''}`}
              data-testid="branch-diff-notes-toggle"
              aria-pressed={notesOpen}
              title={notesToolbarLabel(notesCounts)}
              onClick={toggleNotes}
            >
              {notesButtonLabel(notesCounts)}
            </button>
            <button
              type="button"
              className="mini-btn"
              data-testid="branch-diff-open-file"
              title={
                selectedFile?.status === 'deleted'
                  ? 'The file is deleted in this comparison'
                  : 'Open the file in the preview tab'
              }
              disabled={openFileDisabled}
              onClick={() => openFileAt(editorHandleRef.current?.currentLine() ?? null)}
            >
              Open file
            </button>
            <button
              type="button"
              className="mini-btn branch-diff-ask"
              data-testid="branch-diff-ask"
              title={
                lineSelection === null
                  ? 'Ask an agent about this file'
                  : `Ask an agent about lines ${lineSelection.startLine}-${lineSelection.endLine}`
              }
              disabled={selectedFile === null || fileContent === null}
              onClick={openAskAboutFile}
            >
              {askLabel}
            </button>
          </div>
        </header>

        <div className="branch-diff-content">
          <div className="branch-diff-body" data-testid="branch-diff-body">
            {body}
          </div>
          {notesOpen ? (
            <NotesDrawer
              comments={comments}
              currentTargetPath={selectedPath}
              tab={notesTab}
              busy={commentsBusy}
              activeSession={activeSession}
              onTabChange={setNotesTab}
              onClose={() => setNotesOpen(false)}
              onOpen={onOpenNote}
              onSend={(comment) => void sendBranchComments([comment])}
              onSendBatch={(targets) => void sendBranchComments(targets)}
              onResolve={(comment) =>
                void updateBranchComment(comment, {
                  status: comment.status === 'resolved' ? 'open' : 'resolved',
                })
              }
              onSaveEdit={(comment, body) => void updateBranchComment(comment, { body })}
              onDelete={(comment) => void removeBranchComment(comment)}
              onBulkAction={(action) => void runBranchBulkAction(action)}
            />
          ) : null}
        </div>
      </main>

      {ask.dialog !== null ? <AskAgentDialog {...ask.dialog} /> : null}
    </div>
  );
}

/** The yellow hint under the base picker with the one-click base switch. */
function BranchDiffRemoteBanner({
  notice,
  onSwitchBase,
}: {
  notice: BranchDiffRemoteNotice;
  onSwitchBase: (base: string) => void;
}) {
  const switchTarget = notice.switchTarget;
  return (
    <div
      className={`branch-diff-remote-note tone-${notice.tone}`}
      data-testid="branch-diff-remote-note"
      data-tone={notice.tone}
      role="status"
    >
      <div className="branch-diff-remote-text">
        <span className="branch-diff-remote-label">{notice.label}</span>
        <span className="branch-diff-remote-detail">{notice.detail}</span>
      </div>
      {switchTarget !== null ? (
        <button
          type="button"
          className="mini-btn"
          data-testid="branch-diff-switch-base"
          title={`Compare the branch with ${switchTarget}`}
          onClick={() => onSwitchBase(switchTarget)}
        >
          Compare with {switchTarget}
        </button>
      ) : null}
    </div>
  );
}

/**
 * The right-edge change map of the editor: one mark per changed chunk the
 * merge view found, and a click scrolls that line to the top.
 */
export function BranchDiffOverview({
  marks,
  onJump,
}: {
  marks: readonly DiffOverviewMark[];
  onJump: (line: number) => void;
}) {
  if (marks.length === 0) return null;
  return (
    <div
      className="diff-overview"
      data-testid="branch-diff-overview"
      role="group"
      aria-label="Change map"
    >
      {marks.map((mark) => {
        const label = `Jump to change near line ${mark.line}`;
        return (
          <button
            key={mark.slot}
            type="button"
            className="diff-overview-mark"
            data-testid="branch-diff-overview-mark"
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
