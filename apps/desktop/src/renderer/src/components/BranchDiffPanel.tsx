import {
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
  Session,
  Task,
} from '@nest/shared';
import { EmptyState, ErrorState } from '@nest/ui';
import {
  adjacentBranchDiffFile,
  branchBaseSourceLabel,
  branchDiffAskLabel,
  branchDiffCacheKey,
  branchDiffHeadLabel,
  branchDiffPatchPlan,
  branchDiffScopeKey,
  branchDiffScopeLabel,
  branchDiffTotals,
  createBranchDiffCache,
  describeBranchRemoteNotice,
  filterBranchDiffFiles,
  pickInitialBranchDiffFile,
  saveBranchDiffBase,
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
import { readDiffShowWhitespace, writeDiffShowWhitespace } from '../diffWhitespace';
import type { HunkHighlight } from '../highlight';
import type { Notify } from '../hooks/useAppBootstrap';
import { askBranchDiffFileContext } from '../state/askAgent';
import type { BranchDiffTarget, FilePreviewTarget } from '../state/centerTabs';
import { basename, diffStatusLetter, diffStatusTone, errorMessage, shortHash } from '../utils';
import { AskAgentDialog } from './AskAgentDialog';
import { CompareRefPicker } from './CompareRefPicker';
import { CodeMirrorDiffEditor } from './CodeMirrorDiffEditor';
import type {
  CodeMirrorDiffChunksInfo,
  CodeMirrorDiffHandle,
  CodeMirrorLineSelection,
} from './CodeMirrorDiffEditor';
import { buildRows, renderCompareRow } from './DiffPanel';
import type { AskAgentHost } from './DiffPanel';
import { FileTree } from './FileTree';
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
  /** What the tab compares: the base, an optional commit and the selected file. */
  target: BranchDiffTarget;
  onUpdateTarget: (partial: Partial<BranchDiffTarget>) => void;
  /** Opens a file in the preview tab; absent, the `Open file` button is disabled. */
  onOpenFile?: (target: FilePreviewTarget) => void;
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
  target,
  onUpdateTarget,
  onOpenFile,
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

  /** Saves the picked base for this task; null clears it back to the git default. */
  const applyBasePick = useCallback(
    (base: string | null): void => {
      if (taskId === null) return;
      void saveBranchDiffBase(client, taskId, base).then(
        (patch) => {
          cache.clearTask(taskId);
          applyTarget(patch);
          setReloadNonce((nonce) => nonce + 1);
        },
        (error: unknown) => onNotify('error', errorMessage(error)),
      );
    },
    [applyTarget, cache, client, onNotify, taskId],
  );

  const refreshAll = useCallback((): void => {
    if (taskId !== null) cache.clearTask(taskId);
    setReloadNonce((nonce) => nonce + 1);
  }, [cache, taskId]);

  // ---- branch list (for the base picker) ----
  const [branches, setBranches] = useState<GitBranches | null>(null);
  useEffect(() => {
    if (taskId === null) return;
    let active = true;
    void client.invoke('git.branches', { taskId }).then(
      (next) => {
        if (active) setBranches(next);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [client, reloadNonce, refreshKey, taskId]);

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
    if (taskId === null || summaryKey === null || summaryScope === null) return;
    const cached = cache.summary.get(summaryKey);
    if (cached !== null) {
      setSummaryState({ scope: summaryScope, key: summaryKey, summary: cached });
      setSummaryError(null);
      setSummaryLoading(false);
      return;
    }
    let active = true;
    setSummaryLoading(true);
    setSummaryError(null);
    void client
      .invoke('git.branchDiffSummary', {
        taskId,
        ...(local.base !== null ? { base: local.base } : {}),
        ...(local.commitHash !== null ? { commitHash: local.commitHash } : {}),
      })
      .then(
        (next) => {
          if (!active) return;
          cache.summary.set(summaryKey, next);
          setSummaryState({ scope: summaryScope, key: summaryKey, summary: next });
          setSummaryLoading(false);
        },
        (error: unknown) => {
          if (!active) return;
          setSummaryError(errorMessage(error));
          setSummaryLoading(false);
        },
      );
    return () => {
      active = false;
    };
  }, [
    cache,
    client,
    local.base,
    local.commitHash,
    refreshKey,
    reloadNonce,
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

  useEffect(() => {
    if (taskId === null || fileKey === null || fileScope === null || selectedFilePath === null) {
      return;
    }
    const cached = cache.file.get(fileKey);
    if (cached !== null) {
      setFileState({ scope: fileScope, key: fileKey, content: cached });
      setFileError(null);
      setFileLoading(false);
      return;
    }
    let active = true;
    setFileLoading(true);
    setFileError(null);
    void client
      .invoke('git.branchDiffFile', {
        taskId,
        ...(requestBase !== null ? { base: requestBase } : {}),
        path: selectedFilePath,
        ...(selectedOldPath !== null ? { oldPath: selectedOldPath } : {}),
        ...(local.commitHash !== null ? { commitHash: local.commitHash } : {}),
      })
      .then(
        (next) => {
          if (!active) return;
          cache.file.set(fileKey, next);
          setFileState({ scope: fileScope, key: fileKey, content: next });
          setFileLoading(false);
        },
        (error: unknown) => {
          if (!active) return;
          setFileError(errorMessage(error));
          setFileLoading(false);
        },
      );
    return () => {
      active = false;
    };
  }, [
    cache,
    client,
    fileKey,
    fileScope,
    local.commitHash,
    refreshKey,
    reloadNonce,
    requestBase,
    selectedFilePath,
    selectedOldPath,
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
    if (taskId === null || patchKey === null || patchScope === null || selectedFilePath === null) {
      return;
    }
    const cached = cache.patch.get(patchKey);
    if (cached !== null) {
      setPatchState({ scope: patchScope, key: patchKey, files: cached });
      setPatchLoading(false);
      return;
    }
    let active = true;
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
      const sources = branchDiffPatchPlan({ commitHash: local.commitHash, base: requestBase });
      for (const source of sources) {
        if (source === 'commit' && local.commitHash !== null) {
          const result = await client.invoke('git.commitDiff', {
            taskId,
            hash: local.commitHash,
            path: selectedFilePath,
            ...(selectedOldPath !== null ? { oldPath: selectedOldPath } : {}),
          });
          return result.files;
        }
        if (source === 'compare' && requestBase !== null) {
          try {
            const compared = await client.invoke('git.compareDiff', {
              taskId,
              base: requestBase,
              path: selectedFilePath,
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
            taskId,
            mode: 'both',
            path: selectedFilePath,
          });
          return working.files;
        }
      }
      return [];
    };
    void readPatch().then(
      (next) => {
        if (!active) return;
        cache.patch.set(patchKey, next);
        setPatchState({ scope: patchScope, key: patchKey, files: next });
        setPatchLoading(false);
      },
      () => {
        if (!active) return;
        setPatchState({ scope: patchScope, key: patchKey, files: [] });
        setPatchLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [
    cache,
    client,
    local.commitHash,
    patchKey,
    patchScope,
    requestBase,
    selectedFilePath,
    selectedOldPath,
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
    key: string;
    result: GitBranchDiffSearchResult;
  } | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const searchSeq = useRef(0);
  const searchBase = summary?.base ?? local.base ?? null;
  const searchScope =
    taskId === null ? null : { taskId, base: searchBase, commitHash: local.commitHash };
  const currentSearchKey =
    searchScope === null || searchSubmitted === ''
      ? null
      : branchDiffCacheKey({ ...searchScope, path: searchSubmitted, refreshKey });
  const searchResult =
    currentSearchKey !== null && searchState?.key === currentSearchKey ? searchState.result : null;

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
      const key = branchDiffCacheKey({
        taskId,
        base: searchBase,
        commitHash: local.commitHash,
        path: trimmed,
        refreshKey,
      });
      const cached = cache.search.get(key);
      if (cached !== null) {
        setSearchState({ key, result: cached });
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
            setSearchState({ key, result });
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
      onPickScope={(commitHash) => applyTarget({ commitHash })}
      onPickBase={(base) => applyBasePick(base)}
      onResetBase={() => applyBasePick(null)}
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
  onPickScope: (commitHash: string | null) => void;
  onPickBase: (base: string) => void;
  onResetBase: () => void;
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
  onPickScope,
  onPickBase,
  onResetBase,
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

  const totals = useMemo(() => branchDiffTotals(visibleFiles), [visibleFiles]);
  const compareBase = target.base ?? summary?.base ?? null;
  const headLabel = branchDiffHeadLabel(summary, target.commitHash);
  const pathSegments = selectedFile === null ? [] : branchDiffPathSegments(selectedFile.path);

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
   * The read-only pair of sides the editor draws. Its identity is the cache key
   * of the comparison, so switching files, a base or a commit is a new
   * snapshot while a plain re-render is not.
   */
  const snapshotKey = `${compareBase ?? ''}:${target.commitHash ?? 'worktree'}:${refreshKey}:${selectedPath ?? ''}`;
  const snapshot = useMemo(
    () =>
      fileContent === null
        ? undefined
        : {
            oldText: fileContent.oldText,
            newText: fileContent.newText,
            cacheKey: snapshotKey,
          },
    [fileContent, snapshotKey],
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
          onChunksChange={onChunksChange}
          onSelectionChange={onSelectionChange}
          onOpenAtLine={
            onOpenFile !== undefined && selectedFile.status !== 'deleted'
              ? (lineNumber) => openFileAt(lineNumber)
              : undefined
          }
        />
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
                {baseSource === 'manual' || baseSource === 'explicit' ? (
                  <button
                    type="button"
                    className="mini-btn"
                    data-testid="branch-diff-reset-base"
                    title="Use the base git resolves for this branch"
                    onClick={onResetBase}
                  >
                    Auto
                  </button>
                ) : null}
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

        <div className="branch-diff-body" data-testid="branch-diff-body">
          {body}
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
