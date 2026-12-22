import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type {
  CommentSide,
  CommitFileSummary,
  DiffFile,
  DiffHunk,
  GitCommit,
  GitDiff,
  NestClient,
  Session,
  Task,
} from '@nest/shared';
import { EmptyState, ErrorState } from '@nest/ui';
import { PlusIcon, SearchIcon, WhitespaceIcon } from '../Icons';
import { DiffPanelSkeleton } from '../PanelSkeletons';
import { diffCache } from '../../state/diffCache';
import type {
  CompareDiffTarget,
  FilePreviewTarget,
  HistoryDiffTarget,
} from '../../state/centerTabs';
import type { Notify } from '../../hooks/useAppBootstrap';
import { basename, errorMessage, shortHash } from '../../utils';
import {
  askCommitContext,
  askDiffLineText,
  askFileContext,
  askHunkContext,
  type AskCommitContext,
} from '../../state/askAgent';
import { AskAgentDialog } from '../AskAgentDialog';
import { useAskAgent } from '../useAskAgent';
import { highlightHunk, type HunkHighlight } from '../../highlight';
import { DiffFindBar, useDiffRowSearch } from './find';
import type { DiffRowMatch } from './find';
import {
  DiffFileHeader,
  DiffLineContent,
  DiffOverview,
  emptyDiffLabel,
  firstDiffLine,
  useInitialDiffScroll,
} from './chrome';
import { buildRows, changeBlockStarts, estimateRowSize, type DiffRow } from './rows';
import { MAX_HIGHLIGHT_FILE_LINES, MAX_HIGHLIGHT_TOTAL_LINES, type AskAgentHost } from './shared';

/**
 * One commit's patch, opened from the graph inspector. Read-only by
 * construction: no mode switch, no staging and no review notes, because the
 * working tree and the notes belong to the task's own changes. A single-file
 * request carries `oldPath` so `git diff -M` still detects the rename.
 */
export function HistoryDiffPanel({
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
export function CompareDiffPanel({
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
