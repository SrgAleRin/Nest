import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ConflictOperation,
  GitStatus,
  HarnessProfile,
  NestClient,
  Session,
  Task,
} from '@nest/shared';
import { EmptyState, ErrorState } from '@nest/ui';
import { ChangeList } from './ChangeSections';
import { ConflictDelegationDialog } from './ConflictDelegationDialog';
import { useConflictDelegation } from './useConflictDelegation';
import { CommitBox } from './CommitBox';
import { ConfirmAction } from './ConfirmAction';
import { SourceControlHeader } from './SourceControlHeader';
import { SourceControlSkeleton } from './PanelSkeletons';
import { SequenceBanner, useSequenceOperation } from './SequenceBanner';
import {
  canDiscardRow,
  discardConfirmation,
  filterSections,
  projectChanges,
  rowStillChanged,
  rowTarget,
  skippedResolvedSummary,
  stageablePaths,
  staleAbortNote,
  type ChangeRow,
  type ConflictRow,
} from '../sourceControl';
import type { ConfirmRequest } from '../confirm';
import type { Notify } from '../hooks/useAppBootstrap';
import type { CenterSurface } from '../state/centerTabs';
import type { GitFileView, GitSelection, GitSide } from '../state/gitSnapshot';
import {
  BranchIcon,
  CompareArrowsIcon,
  DiffSplitIcon,
  ListFlatIcon,
  ListTreeIcon,
  PlusIcon,
  SearchIcon,
  SendIcon,
  SourceControlIcon,
} from './Icons';
import {
  useGitSnapshot,
  useGitSnapshotStore,
  useGitTaskMemory,
} from '../state/GitSnapshotProvider';
import {
  forcePushConfirmation,
  freshGuardReason,
  planSync,
  planSyncFailure,
  publishTargetConfirmation,
  publishTargetFor,
  type SyncFailure,
  type SyncKind,
} from '../gitSync';
import { errorCode, errorMessage } from '../utils';
import { pickActiveSession, sendAllOpenComments } from '../commentPlacement';

interface SourceControlPanelProps {
  client: NestClient;
  task: Task | null;
  refreshKey: number;
  onChanged: () => void;
  onNotify: Notify;
  /** Opens the stored selection as a patch, without resizing the panel. */
  onOpenPatch: () => void;
  /** Opens or activates the center `Diff` tab; never resizes the panel. */
  onOpenDiff: () => void;
  /**
   * Opens or activates the center `Branch Diff` tab: the whole branch against
   * its base. Falls back to `onOpenDiff` when the workbench has no such tab.
   */
  onOpenBranchDiff?: () => void;
  /**
   * Opens the center `Resolve Conflict` tab of one unmerged path. Optional so
   * the panel still works without the workbench: without it a conflict row
   * falls back to its unstaged patch.
   */
  onOpenConflict?: (path: string) => void;
  /**
   * Opens or activates the center `Graph` tab with every branch. Optional so
   * this panel still typechecks and runs without the center workbench.
   */
  onOpenGraph?: () => void;
  /**
   * Opens one branch read-only in the center graph, without switching. Optional
   * like `onOpenGraph`: without it `Inspect` only opens the graph.
   */
  onInspectBranch?: (ref: string) => void;
  onOpenHistory: () => void;
  onOpenCompare: () => void;
  /** Opens the `Branches` subview of this section; omitted without subviews. */
  onOpenBranches?: () => void;
  /**
   * A row the list should focus after coming back from a patch. Optional now
   * that the list stays on screen next to the patch in the center.
   */
  initialFocus?: GitSelection | null;
  /** Sessions of this task: `Send all` picks its target among them. */
  sessions?: Session[];
  /** The tab the user has selected, so a send lands where they are looking. */
  selectedSessionId?: string | null;
  /** Agent profiles a new session may launch, for the delegation dialog. */
  harnesses?: HarnessProfile[];
  /** The configured default profile, as the settings store it. */
  newSessionDefault?: string;
  /** Switches the workspace to the session that received a delegated request. */
  onSelectSession?: (sessionId: string) => void;
  /** Starts an agent session from the delegation dialog. */
  onStartSession?: (harnessId: string) => void;
  /** Shows the terminal tab a delegated request was sent to. */
  onActivateSurface?: (surface: CenterSurface) => void;
}

/** What the change list controls need; every value comes from the panel's memory. */
export interface ChangeToolbarProps {
  filter: string;
  view: GitFileView;
  /** `All changes · N`: the count of the rows the filter leaves visible. */
  total: number;
  /**
   * Exact number of changed entries git reported. A capped list is a prefix of
   * them, so an unfiltered count names the whole change set, not the rows.
   */
  totalFiles?: number | undefined;
  /** `files` was capped: the unfiltered count is `totalFiles`. */
  truncated?: boolean | undefined;
  busy: boolean;
  /** Paths `Stage all` would add; zero disables the control. */
  stageableCount: number;
  onFilter: (value: string) => void;
  /** One button, two modes: it reports the mode it switches to. */
  onToggleView: () => void;
  onStageAll: () => void;
  onSendAll: () => void;
}

/**
 * The one row of the change list: the filter on the left, three icon buttons on
 * the right that never wrap, and the count of what the filter leaves under it.
 * The workbench actions left this row for the bar under the list.
 */
export function ChangeToolbar({
  filter,
  view,
  total,
  totalFiles,
  truncated = false,
  busy,
  stageableCount,
  onFilter,
  onToggleView,
  onStageAll,
  onSendAll,
}: ChangeToolbarProps) {
  const treeView = view === 'tree';
  const viewTitle = treeView ? 'Switch to flat file list' : 'Switch to directory tree';
  // An unfiltered count is the whole change set; a filtered one is how many of
  // the loaded rows match, because the rest were never read.
  const unfiltered = filter.trim() === '';
  const count = truncated && unfiltered ? (totalFiles ?? total) : total;
  return (
    <>
      <div className="change-toolbar">
        <div className="panel-search change-filter-wrap">
          <SearchIcon size={12} />
          <input
            className="change-filter"
            type="search"
            value={filter}
            placeholder="Filter changes"
            aria-label="Filter changes by name or path"
            onChange={(event) => onFilter(event.target.value)}
          />
        </div>
        <div className="change-toolbar-actions">
          <button
            type="button"
            className={`icon-btn change-view-toggle ${view}`}
            aria-pressed={treeView}
            aria-label={viewTitle}
            title={viewTitle}
            onClick={onToggleView}
          >
            {treeView ? <ListTreeIcon size={13} /> : <ListFlatIcon size={13} />}
          </button>
          <button
            type="button"
            className="icon-btn change-stage-all"
            aria-label="Stage all"
            disabled={busy || stageableCount === 0}
            title={
              stageableCount === 0
                ? 'Nothing to stage'
                : 'Stage every unstaged and untracked file (conflicts are left alone)'
            }
            onClick={onStageAll}
          >
            <PlusIcon size={13} />
          </button>
          <button
            type="button"
            className="icon-btn change-send-all"
            aria-label="Send all"
            disabled={busy}
            title="Send all open review comments for this task to the active session"
            onClick={onSendAll}
          >
            <SendIcon size={13} />
          </button>
        </div>
      </div>
      <div className="change-summary-row">
        <span className="section-label" data-testid="change-count">
          All changes · {count}
        </span>
      </div>
    </>
  );
}

/** What the list had to leave out; nothing is rendered for a complete status. */
export interface StatusLimitsNoticeProps {
  /** Exact changed entries git reported; absent when the caller built a status. */
  totalFiles?: number | undefined;
  /** Rows the panel actually holds. */
  loadedFiles: number;
  truncated?: boolean | undefined;
  countsOmitted?: boolean | undefined;
}

/**
 * One quiet line under the count that says what the list left out: a capped file
 * list, or line counts skipped for a large change set. Pure and hook-free, so it
 * is rendered from the panel and checked on its own in the tests.
 */
export function StatusLimitsNotice({
  totalFiles,
  loadedFiles,
  truncated = false,
  countsOmitted = false,
}: StatusLimitsNoticeProps) {
  const total = totalFiles ?? loadedFiles;
  if (truncated) {
    return (
      <div className="files-note" role="status" data-testid="status-truncated-note">
        Showing first {loadedFiles} of {total} changed files.
        {countsOmitted ? ' Line counts are omitted for large change sets.' : ''}
      </div>
    );
  }
  if (countsOmitted) {
    return (
      <div className="files-note" role="status" data-testid="status-counts-omitted-note">
        Line counts are omitted for large change sets ({total} changed files).
      </div>
    );
  }
  return null;
}

/** The workbench shortcuts under the list; the panel width never changes. */
export interface SourceControlWorkbenchBarProps {
  onOpenDiff: () => void;
  /**
   * `Branch diff`: the whole branch against its base in the center. Optional so
   * standalone mounts keep working; without it the first button falls back to
   * `onOpenDiff`.
   */
  onOpenBranchDiff?: () => void;
  onOpenGraph: () => void;
  onOpenCompare: () => void;
  /** Opens the `Branches` subview; omitted when the panel has none. */
  onOpenBranches?: () => void;
}

/**
 * `Branch diff`, `Graph`, `Compare` and `Branches` as four equal quiet buttons
 * above the commit block: each one opens a center surface or a subview instead
 * of widening the panel.
 */
export function SourceControlWorkbenchBar({
  onOpenDiff,
  onOpenBranchDiff,
  onOpenGraph,
  onOpenCompare,
  onOpenBranches,
}: SourceControlWorkbenchBarProps) {
  return (
    <div className="sc-workbench-bar" role="group" aria-label="Workbench">
      <button
        type="button"
        className="sc-nav-btn"
        data-testid="sc-open-branch-diff"
        title="Review all changes in this branch vs base"
        onClick={onOpenBranchDiff ?? onOpenDiff}
      >
        <DiffSplitIcon size={12} />
        <span>Branch diff</span>
      </button>
      <button
        type="button"
        className="sc-nav-btn"
        title="Open the Git graph of all branches in the center"
        onClick={onOpenGraph}
      >
        <SourceControlIcon size={12} />
        <span>Graph</span>
      </button>
      <button
        type="button"
        className="sc-nav-btn"
        title="Compare two branches or revisions"
        onClick={onOpenCompare}
      >
        <CompareArrowsIcon size={12} />
        <span>Compare</span>
      </button>
      {onOpenBranches ? (
        <button
          type="button"
          className="sc-nav-btn"
          data-testid="sc-open-branches"
          title="Browse and manage local and remote branches"
          onClick={onOpenBranches}
        >
          <BranchIcon size={12} />
          <span>Branches</span>
        </button>
      ) : null}
    </div>
  );
}

/** One action a failed operation offers inline; nothing here runs by itself. */
interface PanelNoteAction {
  id: string;
  label: string;
  run: () => void;
}

/** What the panel says in place of a toast when an operation fails. */
interface PanelNote {
  tone: 'warn' | 'error';
  text: string;
  /** The operation's own reason, e.g. git's rejection text. */
  detail?: string;
  actions: PanelNoteAction[];
}

/**
 * `Source Control`: branch head, the change list and the commit block. The
 * status comes from the one store the app already reads; branches load on their
 * own and their failure only explains the sync button, never the change list.
 * Every step that cannot be taken back asks first, in the panel, naming its
 * exact target.
 */
export function SourceControlPanel({
  client,
  task,
  refreshKey,
  onChanged,
  onNotify,
  onOpenPatch,
  onOpenDiff,
  onOpenBranchDiff,
  onOpenConflict,
  onOpenGraph,
  onInspectBranch,
  onOpenHistory,
  onOpenCompare,
  onOpenBranches,
  initialFocus = null,
  sessions = [],
  selectedSessionId = null,
  harnesses = [],
  newSessionDefault = 'ask',
  onSelectSession,
  onStartSession,
  onActivateSurface,
}: SourceControlPanelProps) {
  const taskId = task?.id ?? null;
  const store = useGitSnapshotStore();
  // The panel is the only reader that needs line counts, so its holder claims
  // them together with visibility: one counted read, never a plain one first.
  const snapshot = useGitSnapshot(taskId, { counts: true });
  const memory = useGitTaskMemory(taskId);
  const [busy, setBusy] = useState(false);
  // The change list virtualizes long sections against this element.
  const changeScrollRef = useRef<HTMLDivElement | null>(null);
  /** The remote action in flight; the control shows what it is doing. */
  const [pendingSync, setPendingSync] = useState<SyncKind | null>(null);
  /** A failed remote action: its reason and the actions it allows. */
  const [failure, setFailure] = useState<SyncFailure | null>(null);
  const [note, setNote] = useState<PanelNote | null>(null);
  const [confirm, setConfirm] = useState<{
    request: ConfirmRequest;
    /** The accepted action; `null` keeps the dialog while an accept runs. */
    accept: () => void;
  } | null>(null);

  const status: GitStatus | null = snapshot?.status.data ?? null;
  const branches = snapshot?.branches.data ?? null;
  const branchesLoading = snapshot?.branches.loading ?? false;
  const branchesError = snapshot?.branches.error ?? null;
  const stale = snapshot?.stale ?? false;

  /**
   * A merge, rebase, cherry-pick or revert git is holding open. The banner is
   * the only way to end it, and it reads its state from git rather than from
   * the conflict rows, so a series that already staged every conflict still
   * offers `Continue`.
   */
  const sequencer = useSequenceOperation({
    client,
    taskId,
    refreshKey,
    onChanged,
    onNotify,
    ...(onOpenConflict ? { onOpenConflict } : {}),
    onRefresh: () => {
      if (!taskId) return;
      void store.requestStatus(taskId);
      void store.requestBranches(taskId);
    },
  });

  /**
   * The `all` delegation: every conflicted file of the worktree goes to one
   * agent session, which edits the files on disk and leaves them unstaged.
   */
  const conflictDelegation = useConflictDelegation({
    client,
    taskId,
    sessions,
    selectedSessionId,
    harnesses,
    newSessionDefault,
    ...(onSelectSession === undefined ? {} : { onSelectSession }),
    ...(onStartSession === undefined ? {} : { onStartSession }),
    ...(onActivateSurface === undefined ? {} : { onActivateSurface }),
    onNotify,
  });

  // Branches are a separate slice: read them once, retry on demand, and never
  // let a failure here touch the status the list renders.
  useEffect(() => {
    if (!taskId || branches || branchesLoading || branchesError) return;
    void store.requestBranches(taskId);
  }, [branches, branchesError, branchesLoading, store, taskId]);

  // Back from a patch: the row that was open takes the focus again if it still
  // has a change on that side. The list may still be loading, so the focus is
  // retried once the status lands, and only once.
  const focusRestored = useRef(false);
  useEffect(() => {
    if (!initialFocus || focusRestored.current) return;
    const selector = `.change-row[data-path="${cssEscape(initialFocus.path)}"][data-side="${initialFocus.mode}"] .change-open`;
    const row = document.querySelector<HTMLButtonElement>(selector);
    if (!row) return;
    focusRestored.current = true;
    row.focus();
  }, [initialFocus, status]);

  const sections = useMemo(() => projectChanges(status?.files ?? []), [status]);
  const visible = useMemo(() => filterSections(sections, memory.filter), [memory.filter, sections]);
  const plan = useMemo(
    () => planSync({ status, branches, branchesError, branchesLoading }),
    [branches, branchesError, branchesLoading, status],
  );
  // `unborn` comes from the status itself, so a branch list that is still
  // loading (or failed) can never make an empty repository look like it has HEAD.
  const hasHead = status ? !status.unborn : null;
  const stageable = useMemo(() => stageablePaths(status?.files ?? []), [status]);
  /** Paths that also have a staged side; the unstaged row of such a file is partial. */
  const stagedPaths = useMemo(() => new Set(sections.staged.map((row) => row.path)), [sections]);
  const openGraph = onOpenGraph ?? (() => undefined);
  // `Inspect` needs a surface that can show a branch; without the center it is
  // not offered rather than shown as a dead action.
  const inspectBranch = onInspectBranch ?? (onOpenGraph ? () => onOpenGraph() : undefined);

  const run = useCallback(
    async (action: () => Promise<void>) => {
      setBusy(true);
      try {
        await action();
        onChanged();
      } catch (error) {
        onNotify('error', errorMessage(error));
      } finally {
        setBusy(false);
      }
    },
    [onChanged, onNotify],
  );

  const openSelection = useCallback(
    (path: string, mode: GitSide) => {
      if (!taskId) return;
      store.updateMemory(taskId, { selection: { path, mode } });
      onOpenPatch();
    },
    [onOpenPatch, store, taskId],
  );

  /**
   * A conflict row is not a patch: it opens the editor that reads the sides,
   * the markers and the index of that path. The list stays where it is, so the
   * next conflict is one click away.
   */
  const openConflict = useCallback(
    (path: string) => {
      if (!taskId) return;
      if (onOpenConflict) {
        onOpenConflict(path);
        return;
      }
      openSelection(path, 'unstaged');
    },
    [onOpenConflict, openSelection, taskId],
  );

  const stage = useCallback(
    (paths: string[]) => {
      if (!taskId || paths.length === 0) return;
      void run(() => store.stage(taskId, paths).then(() => undefined));
    },
    [run, store, taskId],
  );

  const unstage = useCallback(
    (paths: string[]) => {
      if (!taskId || paths.length === 0) return;
      void run(() => store.unstage(taskId, paths).then(() => undefined));
    },
    [run, store, taskId],
  );

  const stageResolved = useCallback(
    (paths: string[]) => {
      if (!taskId || paths.length === 0) return;
      void run(async () => {
        const result = await store.stageResolved(taskId, paths);
        if (result.skipped.length === 0) return;
        const stagedNote =
          result.staged.length > 0
            ? `Staged ${result.staged.length} resolved file${result.staged.length === 1 ? '' : 's'}. `
            : '';
        onNotify(
          'warn',
          `${stagedNote}Skipped ${result.skipped.length}: ${skippedResolvedSummary(result.skipped)}`,
        );
      });
    },
    [onNotify, run, store, taskId],
  );

  /** One action for every open note of the task, not only the off-patch ones. */
  const sendAll = useCallback(() => {
    if (!taskId) return;
    void run(async () => {
      await sendAllOpenComments({
        client,
        taskId,
        activeSession: pickActiveSession(sessions, selectedSessionId),
        onNotify,
      });
    });
  }, [client, onNotify, run, selectedSessionId, sessions, taskId]);

  /**
   * A remote action and what the panel offers when it fails. The reason and the
   * retry stay inline: the change list, the commit block and the draft keep
   * their data, and nothing is committed again to fix a push.
   */
  const runSync = useCallback(
    async (kind: SyncKind, options: { force?: boolean } = {}) => {
      if (!taskId) return;
      setBusy(true);
      setPendingSync(kind);
      setNote(null);
      setFailure(null);
      try {
        if (kind === 'fetch') {
          const result = await client.invoke('git.fetch', { taskId });
          onNotify('info', result.output || 'Fetched');
        } else if (kind === 'pull') {
          const result = await client.invoke('git.pull', { taskId });
          onNotify('info', result.output || 'Already up to date');
        } else {
          const result = await client.invoke('git.push', {
            taskId,
            ...(kind === 'publish' ? { publish: true } : {}),
            ...(options.force ? { force: true } : {}),
          });
          onNotify('info', result.output || (kind === 'publish' ? 'Published' : 'Pushed'));
        }
        onChanged();
      } catch (error) {
        const syncFailure = planSyncFailure({
          kind,
          code: errorCode(error),
          message: errorMessage(error),
          status,
          branches,
        });
        setFailure(syncFailure);
      } finally {
        // The operation may have moved the upstream or created a remote branch:
        // read both slices again, and keep the failure note on screen.
        await store.requestStatus(taskId).catch(() => undefined);
        void store.requestBranches(taskId);
        setBusy(false);
        setPendingSync(null);
      }
    },
    [branches, client, onChanged, onNotify, status, store, taskId],
  );

  /** The upstream switch: named, confirmed, and only then retried as publish. */
  const askPublishTarget = useCallback(
    (failure: SyncFailure) => {
      const target = failure.publishTarget;
      if (!target) return;
      setConfirm({
        request: publishTargetConfirmation({
          branch: target.branch,
          upstream: status?.upstream ?? null,
          target,
        }),
        accept: () => {
          setConfirm(null);
          void runSync('publish');
        },
      });
    },
    [runSync, status?.upstream],
  );

  /**
   * A destructive remote action never runs on a stale snapshot: the status is
   * read again, and the action stops when that read cannot vouch for the state.
   */
  const canRunDestructive = useCallback(async (): Promise<boolean> => {
    if (!stale || !taskId) return true;
    await store.requestStatus(taskId);
    const fresh = store.getTask(taskId);
    const reason = freshGuardReason({
      error: fresh?.status.error ?? null,
      stale: fresh?.stale ?? false,
      behind: fresh?.status.data?.behind ?? 0,
    });
    if (!reason) return true;
    setFailure(null);
    setNote({
      tone: 'warn',
      text: `Nothing was pushed: ${reason}. Read the state again and retry when it is current.`,
      actions: [],
    });
    return false;
  }, [stale, store, taskId]);

  /** The lease-guarded force: its own confirmation, never an automatic retry. */
  const askForcePush = useCallback(() => {
    const target = publishTargetFor(branches, status);
    const branch = target?.branch ?? status?.branch ?? 'this branch';
    setConfirm({
      request: forcePushConfirmation({
        branch,
        target: target?.target ?? status?.upstream ?? 'the remote branch',
      }),
      accept: () => {
        setConfirm(null);
        void (async () => {
          if (!(await canRunDestructive())) return;
          await runSync('push', { force: true });
        })();
      },
    });
  }, [branches, canRunDestructive, runSync, status]);

  const noteOfFailure = useCallback(
    (syncFailure: SyncFailure): PanelNote => {
      const actions: PanelNoteAction[] = [
        syncFailure.publishTarget
          ? {
              id: 'publish-target',
              label: 'Publish branch',
              run: () => askPublishTarget(syncFailure),
            }
          : {
              id: 'retry',
              label: `Retry ${syncFailure.kind}`,
              run: () => void runSync(syncFailure.kind),
            },
      ];
      if (syncFailure.canForcePush) {
        actions.push({ id: 'force', label: 'Force push with lease', run: askForcePush });
      }
      return {
        tone: 'error',
        text: syncFailure.summary,
        ...(syncFailure.message ? { detail: syncFailure.message } : {}),
        actions,
      };
    },
    [askForcePush, askPublishTarget, runSync],
  );

  /** One inline note: a failed remote action, or the panel's own refusal. */
  const panelNote = failure ? noteOfFailure(failure) : note;

  /**
   * `Discard` asks in the panel and names its scope. A stale snapshot is never
   * used for it: the panel reads the status again and refuses when the row
   * moved, so a discard cannot hit a path that changed under the confirmation.
   */
  const performDiscard = useCallback(
    async (row: ChangeRow | ConflictRow) => {
      if (!taskId) return;
      setConfirm(null);
      setNote(null);
      setFailure(null);
      if (stale) {
        // The guard only needs the file list, so it takes the cheap read: the
        // counters already on screen stay, and the discard does not wait for a
        // numstat over the whole tree first.
        await store.requestStatus(taskId, { counts: false });
        const fresh = store.getTask(taskId);
        if (fresh?.status.error) {
          setNote({
            tone: 'warn',
            text: `Nothing was discarded: the fresh git status could not be read (${fresh.status.error}).`,
            actions: [{ id: 'retry', label: 'Retry', run: () => void performDiscard(row) }],
          });
          return;
        }
        // A read that lost to a newer invalidation leaves the snapshot stale:
        // it cannot prove what is on disk, so the discard does not run.
        if (fresh?.stale) {
          setNote({
            tone: 'warn',
            text: `Nothing was discarded: the git status changed again while it was read, so ${rowTarget(row)} could not be checked. Retry when the panel is not stale.`,
            actions: [{ id: 'retry', label: 'Retry', run: () => void performDiscard(row) }],
          });
          return;
        }
        if (!rowStillChanged(row, fresh?.status.data?.files ?? [])) {
          setNote({ tone: 'warn', text: staleAbortNote(row), actions: [] });
          return;
        }
      }
      // The worktree row of a partially staged file restores only the worktree
      // from the index; every other discard drops the path entirely.
      const unstagedHalf = 'side' in row && row.side === 'unstaged' && stagedPaths.has(row.path);
      await run(async () => {
        if (!unstagedHalf) {
          await store.discard(taskId, [row.path]);
          return;
        }
        await store.discard(taskId, [row.path], 'unstaged');
      });
    },
    [run, stale, stagedPaths, store, taskId],
  );

  const discard = useCallback(
    (row: ChangeRow | ConflictRow) => {
      if (!taskId) return;
      const hasStagedSide = 'side' in row && row.side === 'unstaged' && stagedPaths.has(row.path);
      const options = { hasHead: hasHead === true, hasStagedSide };
      const permission = canDiscardRow(row, options);
      if (!permission.allowed) {
        // The row action is disabled, but a stale render could still get here.
        setNote({
          tone: 'warn',
          text: permission.reason ?? 'This discard is not possible.',
          actions: [],
        });
        return;
      }
      setConfirm({
        request: discardConfirmation(row, options),
        accept: () => void performDiscard(row),
      });
    },
    [hasHead, performDiscard, stagedPaths, taskId],
  );

  /**
   * The branch name is copied through the client, so the toast names exactly
   * what landed on the clipboard, wherever the header and the switcher ask.
   */
  const copyBranch = useCallback(
    (branch: string) => {
      void client
        .invoke('clipboard.write', { text: branch })
        .then(() => onNotify('info', `Copied ${branch}`))
        .catch((error: unknown) => onNotify('error', errorMessage(error)));
    },
    [client, onNotify],
  );

  const commit = useCallback(() => {
    if (!taskId) return;
    const message = memory.draft.trim();
    if (!message) return;
    const amending = memory.amend;
    void run(async () => {
      const result = await store.commit(taskId, { message, amend: amending });
      // Only a successful commit clears the draft of this task; a failure
      // keeps it, and no other task's draft is touched. `Amend` is one-shot:
      // leaving it on would let the next commit silently rewrite this one.
      store.updateMemory(taskId, { draft: '', amend: false });
      onNotify('info', `${amending ? 'Amended' : 'Committed'} ${result.hash} — ${result.summary}`);
      await store.requestBranches(taskId);
    });
  }, [memory.amend, memory.draft, onNotify, run, store, taskId]);

  /**
   * A switch that a dirty worktree refuses stays on screen as a panel note:
   * a toast would disappear before the user can read why the branch is still
   * the old one.
   */
  const switchBranch = useCallback(
    (branch: string) => {
      if (!taskId || branch === status?.branch) return;
      setBusy(true);
      setNote(null);
      setFailure(null);
      void (async () => {
        try {
          const next = await store.checkout(taskId, { branch });
          onChanged();
          onNotify('info', `Switched to ${next.branch}`);
          await store.requestBranches(taskId);
        } catch (error) {
          setNote({
            tone: 'error',
            text: `Could not switch to ${branch}: ${errorMessage(error)}`,
            actions: [],
          });
        } finally {
          setBusy(false);
        }
      })();
    },
    [onChanged, onNotify, status?.branch, store, taskId],
  );

  /**
   * Enabling `Amend last commit` on a blank draft loads the message of `HEAD`
   * from the log slice, so the user edits the real message instead of an empty
   * box. The draft is only filled while the draft is still blank and `Amend`
   * is still on: a slow answer cannot overwrite typing that started meanwhile.
   */
  const toggleAmend = useCallback(
    (value: boolean) => {
      if (!taskId) return;
      store.updateMemory(taskId, { amend: value });
      if (!value || store.getMemory(taskId).draft.trim() !== '') return;
      void (async () => {
        await store.requestLog(taskId, 1);
        const last = store.getTask(taskId)?.log.data?.commits[0];
        if (!last) return;
        const memoryNow = store.getMemory(taskId);
        if (!memoryNow.amend || memoryNow.draft.trim() !== '') return;
        const message = [last.subject.trim(), last.body.trim()].filter(Boolean).join('\n\n');
        store.updateMemory(taskId, { draft: message });
      })();
    },
    [store, taskId],
  );

  /**
   * `Resolve all with Agent`: every conflicted path of the worktree. The
   * sequencer state names them while a merge, rebase, cherry-pick or revert is
   * open; the change list is the fallback, so the action also works for a
   * conflict set that git no longer reports as a sequencer step.
   */
  const resolveAllConflictsWithAgent = useCallback(() => {
    const paths =
      sequencer.conflicts.length > 0
        ? sequencer.conflicts
        : sections.conflicts.map((row) => row.path);
    if (paths.length === 0) return;
    conflictDelegation.open({
      mode: 'all',
      paths,
      ...(sequencer.operation === null
        ? {}
        : { operation: sequencer.operation as ConflictOperation }),
    });
  }, [conflictDelegation, sections.conflicts, sequencer.conflicts, sequencer.operation]);

  const createBranch = useCallback(
    (name: string) => {
      if (!taskId) return;
      void run(async () => {
        const next = await store.checkout(taskId, { branch: name, create: true });
        onNotify('info', `Created and switched to ${next.branch}`);
        await store.requestBranches(taskId);
      });
    },
    [onNotify, run, store, taskId],
  );

  if (!task) {
    return (
      <EmptyState title="No workspace selected">
        Select a task to see its changes and commit them.
      </EmptyState>
    );
  }

  if (snapshot?.status.error && !status) {
    return (
      <div className="source-control">
        <ErrorState
          title="Git status unavailable"
          onRetry={() => void store.requestStatus(task.id)}
        >
          {snapshot.status.error}
        </ErrorState>
      </div>
    );
  }

  if (!status) {
    return (
      <div className="source-control">
        <SourceControlSkeleton />
      </div>
    );
  }

  return (
    <div className="source-control" data-testid="source-control-panel">
      <SourceControlHeader
        task={task}
        status={status}
        branches={branches}
        branchesError={branchesError}
        branchesLoading={branchesLoading}
        plan={plan}
        busy={busy}
        pendingSync={pendingSync}
        stale={stale}
        onSync={(kind) => void runSync(kind)}
        onRefresh={() => {
          void store.requestStatus(task.id);
          void store.requestBranches(task.id);
        }}
        onOpenDiff={onOpenDiff}
        onOpenGraph={openGraph}
        onInspectBranch={inspectBranch}
        onOpenHistory={onOpenHistory}
        onOpenCompare={onOpenCompare}
        onOpenBranches={onOpenBranches}
        onSwitchBranch={switchBranch}
        onCreateBranch={createBranch}
        onCopyBranch={copyBranch}
      />

      <ChangeToolbar
        filter={memory.filter}
        view={memory.view}
        total={visible.total}
        totalFiles={status.totalFiles}
        truncated={status.truncated}
        busy={busy}
        stageableCount={stageable.length}
        onFilter={(value) => taskId && store.updateMemory(taskId, { filter: value })}
        onToggleView={() =>
          taskId && store.updateMemory(taskId, { view: memory.view === 'tree' ? 'list' : 'tree' })
        }
        onStageAll={() => stage(stageable)}
        onSendAll={sendAll}
      />

      <StatusLimitsNotice
        totalFiles={status.totalFiles}
        loadedFiles={status.files.length}
        truncated={status.truncated}
        countsOmitted={status.countsOmitted}
      />

      <div className="change-list-area">
        {sequencer.operation !== null || snapshot?.status.error || panelNote ? (
          <div className="panel-notices source-control-notices">
            {sequencer.operation !== null ? (
              <SequenceBanner
                operation={sequencer.operation}
                conflicts={sequencer.conflicts}
                resolved={sequencer.resolved}
                busy={sequencer.busy}
                onContinue={sequencer.continueSequence}
                onAbort={sequencer.abortSequence}
                onStageResolved={sequencer.stageResolvedPaths}
                {...(onOpenConflict ? { onOpenConflict } : {})}
                onResolveAllWithAgent={resolveAllConflictsWithAgent}
              />
            ) : null}

            {snapshot?.status.error ? (
              <div className="source-control-note warn" role="status">
                Could not read the git status: {snapshot.status.error}{' '}
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => void store.requestStatus(task.id)}
                  disabled={busy || snapshot.status.loading}
                >
                  Retry
                </button>
              </div>
            ) : null}

            {panelNote ? (
              <div
                className={`source-control-note ${panelNote.tone} source-control-failure`}
                role="status"
                data-testid="panel-note"
              >
                <span>{panelNote.text}</span>
                {panelNote.detail ? (
                  <details className="source-control-reason">
                    <summary>Reason</summary>
                    <pre>{panelNote.detail}</pre>
                  </details>
                ) : null}
                {panelNote.actions.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    className="link-btn"
                    disabled={busy}
                    onClick={action.run}
                  >
                    {action.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="change-list-scroll" ref={changeScrollRef}>
          <ChangeList
            sections={visible}
            filter={memory.filter}
            view={memory.view}
            selection={memory.selection}
            busy={busy}
            stale={stale}
            hasHead={hasHead === true}
            stagedPaths={stagedPaths}
            onOpen={openSelection}
            onOpenConflict={openConflict}
            onStage={stage}
            onUnstage={unstage}
            onStageResolved={stageResolved}
            onDiscard={discard}
            onClearSelection={() => taskId && store.updateMemory(taskId, { selection: null })}
            onResolveAllConflicts={resolveAllConflictsWithAgent}
            scrollRef={changeScrollRef}
          />
        </div>
      </div>

      <SourceControlWorkbenchBar
        onOpenDiff={onOpenDiff}
        {...(onOpenBranchDiff ? { onOpenBranchDiff } : {})}
        onOpenGraph={openGraph}
        onOpenCompare={onOpenCompare}
        {...(onOpenBranches ? { onOpenBranches } : {})}
      />

      <CommitBox
        taskId={taskId}
        stagedCount={sections.staged.length}
        hasHead={hasHead}
        draft={memory.draft}
        amend={memory.amend}
        busy={busy}
        plan={plan}
        onDraft={(value) => taskId && store.updateMemory(taskId, { draft: value })}
        onAmend={toggleAmend}
        onCommit={commit}
        onSync={(kind) => void runSync(kind)}
      />

      {conflictDelegation.dialog !== null ? (
        <ConflictDelegationDialog {...conflictDelegation.dialog} />
      ) : null}

      {confirm ? (
        <ConfirmAction
          request={confirm.request}
          busy={busy}
          onAccept={confirm.accept}
          onCancel={() => setConfirm(null)}
        />
      ) : null}
    </div>
  );
}

/** `CSS.escape` is not available everywhere the panel is rendered. */
function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/["\\]/g, '\\$&');
}
