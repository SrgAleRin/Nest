import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react';
import { Text } from '@codemirror/state';
import {
  FILE_ENCODING_LABELS,
  parseConflictRanges,
  type ConflictRange,
  type ConflictSnapshot,
  type ConflictUnsupportedReason,
  type HarnessProfile,
  type NestClient,
  type Session,
} from '@nest/shared';
import { ErrorState } from '@nest/ui';
import { ConfirmAction } from './ConfirmAction';
import { ConflictDelegationDialog } from './ConflictDelegationDialog';
import type { ConfirmRequest } from '../confirm';
import type { CenterSurface } from '../state/centerTabs';
import {
  EMPTY_CONFLICT_DRAFT,
  conflictDraftDirty,
  conflictDraftKey,
  conflictSnapshotRef,
  conflictDrafts,
  fullConflictRead,
  type ConflictBlockChoice,
  type ConflictDraftEntry,
} from '../state/conflictDrafts';
import {
  conflictContextLines,
  delegationBlocksForRanges,
  liveBlockSelectionIn,
  toggledBlockSelection,
} from '../state/conflictDelegation';
import { conflictOverviewMarks } from '../diffEditor/conflictDecorations';
import { DIFF_OVERVIEW_SLOTS } from '../diffEditor/chunks';
import { readDiffWordWrap, writeDiffWordWrap } from '../diffWordWrap';
import { readDiffShowWhitespace, writeDiffShowWhitespace } from '../diffWhitespace';
import { useConflictDelegation } from './useConflictDelegation';
import type { ConflictResultEditorHandle } from './ConflictResultEditor';
import type { Notify } from '../hooks/useAppBootstrap';
import { basename, errorCode, errorMessage } from '../utils';

// The CodeMirror editor lives in its own chunk, so this panel does not pull
// `@codemirror/*` into the startup bundle.
const CodeMirrorDiffEditor = lazy(() =>
  import('./CodeMirrorDiffEditor').then((module) => ({
    default: module.CodeMirrorDiffEditor,
  })),
);

const ConflictResultEditor = lazy(() =>
  import('./ConflictResultEditor').then((module) => ({
    default: module.ConflictResultEditor,
  })),
);

/** What the panel says about a conflict it cannot edit here. */
const UNSUPPORTED_HINT: Record<ConflictUnsupportedReason, string> = {
  binary: 'Git reports this path as a binary file, so it has no conflict markers to resolve.',
  unsupported_encoding: 'The file is not valid UTF-8, so editing it here would rewrite its bytes.',
  too_large: 'The file is larger than this editor reads, so it has to be resolved elsewhere.',
  modify_delete: 'One side of this path was deleted, so the resolution is a choice about the file.',
  rename_delete: 'The path was renamed on one side and deleted on the other.',
  symlink: 'The path is a symbolic link, which has no text to merge.',
  submodule: 'The path is a submodule, so its commit has to be chosen in the terminal.',
  not_unmerged: 'Git does not report this path as unmerged any more.',
  unreadable: 'The working file could not be read.',
};

/** Milliseconds the read-only comparison waits behind a typing burst; 0 means "never automatically". */
export function reviewDiffDelayMs(textLength: number): number {
  if (textLength <= 512 * 1024) return 300;
  if (textLength <= 1024 * 1024) return 600;
  return 0;
}

type CompareSide = 'current' | 'incoming' | 'base';

const COMPARE_SIDES: ReadonlyArray<{ side: CompareSide; label: string; testid: string }> = [
  { side: 'current', label: 'Current', testid: 'conflict-diff-side-current' },
  { side: 'incoming', label: 'Incoming', testid: 'conflict-diff-side-incoming' },
  { side: 'base', label: 'Base', testid: 'conflict-diff-side-base' },
];

export interface ConflictResolvePanelProps {
  client: NestClient;
  taskId: string;
  /** The unmerged path this tab edits; the panel is remounted per path. */
  path: string;
  /** Bumped by every local git operation and by `git:changed` of the task. */
  refreshKey: number;
  /** Sessions of the task, for the agent hand-off that build on this panel. */
  sessions: Session[];
  selectedSessionId: string | null;
  /** Profiles the dialog may start when the task has no agent session yet. */
  harnesses: HarnessProfile[];
  /** The configured default profile, as the settings store it. */
  newSessionDefault: string;
  /** The session the workspace shows; the dialog marks it `active`. */
  onSelectSession?: (sessionId: string) => void;
  /** Starts a session of the given agent from the delegation dialog. */
  onStartSession?: (harnessId: string) => void;
  onActivateSurface: (surface: CenterSurface) => void;
  /** Toast of a delegated request; the dialog closes and the toast offers `Open`. */
  onNotify?: Notify;
  onGitChanged: () => void;
}

interface Notice {
  tone: 'info' | 'warn' | 'error';
  text: string;
}

/**
 * The 0-based block containing an editor offset. A block owns the closed range
 * `[start, end]`; when two ranges touch, the nearest block start wins.
 */
export function blockIndexAtOffset(
  ranges: readonly ConflictRange[],
  offset: number,
): number | null {
  let best: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  ranges.forEach((range, index) => {
    if (offset < range.start || offset > range.end) return;
    const distance = offset - range.start;
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}

function targetInsideDialog(target: EventTarget | null): boolean {
  return (
    target !== null &&
    typeof (target as Element).closest === 'function' &&
    (target as Element).closest('[role="dialog"]') !== null
  );
}

/**
 * The manual editor of one merge conflict: the sides git produced, the blocks
 * of the working file, and one draft that is saved and staged in two separate
 * steps. Every edit only moves the draft; the file changes on `Save Result` and
 * the index on `Mark Resolved`.
 *
 * The draft itself lives in `conflictDrafts` so a task switch, a tab switch or
 * a watcher refresh cannot lose it, and a refresh can never silently replace
 * text the user typed.
 */
export function ConflictResolvePanel({
  client,
  taskId,
  path,
  refreshKey,
  sessions,
  selectedSessionId,
  harnesses,
  newSessionDefault,
  onSelectSession,
  onStartSession,
  onActivateSurface,
  onNotify,
  onGitChanged,
}: ConflictResolvePanelProps) {
  const drafts = conflictDrafts;
  const entry = useConflictDraft(taskId, path);
  const [busy, setBusy] = useState<'save' | 'stage' | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [wordWrap, setWordWrap] = useState<boolean>(() => readDiffWordWrap());
  const [showWhitespace, setShowWhitespace] = useState<boolean>(() => readDiffShowWhitespace());
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [selected, setSelected] = useState(0);
  const [selectedBlockIds, setSelectedBlockIds] = useState<string[]>([]);
  const [compareSide, setCompareSide] = useState<CompareSide>('current');
  /** `null` follows the default: open when no conflict markers remain. */
  const [reviewExpanded, setReviewExpanded] = useState<boolean | null>(null);
  const resultRef = useRef<ConflictResultEditorHandle | null>(null);
  /** The block index to focus after an accept replaces the parsed ranges. */
  const pendingSelectionRef = useRef<number | null>(null);
  /**
   * One composer for this file: `blocks` sends the ticked blocks and `file`
   * sends only the path, because the agent reads and edits the file itself.
   */
  const delegation = useConflictDelegation({
    client,
    taskId,
    sessions,
    selectedSessionId,
    harnesses,
    newSessionDefault,
    ...(onSelectSession === undefined ? {} : { onSelectSession }),
    ...(onStartSession === undefined ? {} : { onStartSession }),
    onActivateSurface,
    ...(onNotify === undefined ? {} : { onNotify }),
  });

  const readResult = entry.readResult;
  const fullRead = fullConflictRead(readResult);
  const markerLength = fullRead !== null ? fullRead.markerLength : 7;
  const snapshot = readResult?.snapshot ?? null;
  /**
   * One parse of the draft per revision: blocks, offsets, marker lines and the
   * stray line list all come from these ranges.
   */
  const ranges = useMemo(
    () => parseConflictRanges(entry.draftText, markerLength),
    [entry.draftText, markerLength],
  );
  const blocks = useMemo(() => ranges.ranges.map((range) => range.block), [ranges]);
  const markersLeft = ranges.strayMarkerLines.length > 0 || blocks.length > 0;
  const noMarkersLeft = blocks.length === 0 && !markersLeft;
  const strayMarkerLines = ranges.strayMarkerLines;
  const index = blocks.length === 0 ? 0 : Math.min(selected, blocks.length - 1);
  const selectedBlock = ranges.ranges[index]?.block ?? null;
  const blockContexts = useMemo(
    () => ranges.ranges.map((range) => conflictContextLines(entry.draftText, range, 3)),
    [entry.draftText, ranges],
  );
  const draftDoc = useMemo(() => Text.of(entry.draftText.split('\n')), [entry.draftText]);
  const overviewMarks = useMemo(
    () => conflictOverviewMarks(ranges.ranges, draftDoc),
    [draftDoc, ranges],
  );
  const reviewOpen = reviewExpanded ?? blocks.length === 0;
  /**
   * The draft the review diff renders. A clean draft is shown at once; while
   * the user types, the comparison trails the textarea by a short debounce so
   * every keystroke does not re-diff the whole file in CodeMirror.
   */
  const [reviewDraftText, setReviewDraftText] = useState(entry.draftText);
  const reviewShownRef = useRef(false);
  const reviewText = !entry.dirty ? entry.draftText : reviewDraftText;
  useEffect(() => {
    if (!reviewOpen) {
      reviewShownRef.current = false;
      return;
    }
    const delay = reviewDiffDelayMs(entry.draftText.length);
    // A clean draft and the first render after opening the diff are immediate.
    if (!entry.dirty || !reviewShownRef.current) {
      reviewShownRef.current = true;
      if (delay > 0 && reviewDraftText !== entry.draftText) setReviewDraftText(entry.draftText);
      return;
    }
    if (delay === 0 || reviewDraftText === entry.draftText) return;
    const timer = setTimeout(() => setReviewDraftText(entry.draftText), delay);
    return () => clearTimeout(timer);
  }, [entry.dirty, entry.draftText, reviewDraftText, reviewOpen]);
  const sideTexts: Record<CompareSide, string | null> = {
    current: fullRead !== null ? fullRead.currentFileText : null,
    incoming: fullRead !== null ? fullRead.incomingFileText : null,
    base: fullRead !== null ? fullRead.baseFileText : null,
  };
  const effectiveSide: CompareSide | null =
    sideTexts[compareSide] !== null
      ? compareSide
      : sideTexts.current !== null
        ? 'current'
        : sideTexts.incoming !== null
          ? 'incoming'
          : sideTexts.base !== null
            ? 'base'
            : null;
  const reviewBaselineText = effectiveSide === null ? null : sideTexts[effectiveSide];
  const reviewSnapshot = useMemo(
    () =>
      effectiveSide === null || reviewBaselineText === null
        ? undefined
        : {
            oldText: reviewBaselineText,
            newText: reviewText,
            cacheKey: `${taskId}:${path}:${effectiveSide}`,
          },
    [effectiveSide, path, reviewBaselineText, reviewText, taskId],
  );
  const matchedSide: 'current' | 'incoming' | null =
    fullRead !== null
      ? entry.draftText === fullRead.currentFileText
        ? 'current'
        : entry.draftText === fullRead.incomingFileText
          ? 'incoming'
          : null
      : null;

  // Block ids address one revision of the text: after every edit of the draft
  // they may name another block, so a stale tick is dropped instead of being
  // sent to the agent as if it still meant what the user clicked.
  const selectionRevision = useRef(entry.revision);
  useEffect(() => {
    if (selectionRevision.current === entry.revision) return;
    selectionRevision.current = entry.revision;
    setSelectedBlockIds((ids) => (ids.length === 0 ? ids : []));
  }, [entry.revision]);

  /** Selected blocks that still exist and can be replaced automatically. */
  const selectedIds = useMemo(
    () => liveBlockSelectionIn(blocks, selectedBlockIds),
    [blocks, selectedBlockIds],
  );
  /**
   * The blocks the selection action sends: both sides plus a little context. The
   * whole file never goes out for a block request.
   */
  const delegationBlocks = useMemo(
    () => delegationBlocksForRanges(entry.draftText, ranges.ranges, selectedIds),
    [entry.draftText, ranges, selectedIds],
  );

  /** Hands the ticked blocks to an agent session, which edits the file itself. */
  const askForSelection = useCallback((): void => {
    if (entry.externalChange || delegationBlocks.length === 0) return;
    delegation.open({
      mode: 'blocks',
      paths: [path],
      ...(snapshot === null ? {} : { operation: snapshot.operation }),
      blocks: delegationBlocks,
    });
  }, [delegation, delegationBlocks, entry.externalChange, path, snapshot]);

  /**
   * Hands the whole file to an agent session. Only the path travels: the agent
   * reads the working file itself, markers and all.
   */
  const askForFile = useCallback((): void => {
    delegation.open({
      mode: 'file',
      paths: [path],
      ...(snapshot === null ? {} : { operation: snapshot.operation }),
    });
  }, [delegation, path, snapshot]);

  /** Orders the reads of this panel so a stale answer never lands last. */
  const readSeq = useRef(0);
  const read = useCallback(
    async (mode: 'silent' | 'reload'): Promise<void> => {
      const seq = ++readSeq.current;
      // A silent refresh of a path the panel already shows must not flip the
      // entry to `loading`: that re-renders every subscriber and defeats the
      // unchanged-read no-op of the drafts store. `reload` and the first read
      // still show the loading state.
      if (mode === 'reload' || drafts.get(taskId, path).readResult === null) {
        drafts.startRead(taskId, path);
      }
      try {
        const current = drafts.get(taskId, path).readResult;
        const known =
          mode === 'silent' && current !== null ? conflictSnapshotRef(current) : undefined;
        const result = await client.invoke('git.conflict.read', {
          taskId,
          path,
          ...(known === undefined ? {} : { known }),
        });
        if (mode === 'silent' && seq !== readSeq.current) return;
        if (result.supported && result.unchanged) {
          drafts.refreshSnapshot(taskId, path, result.snapshot);
          return;
        }
        if (mode === 'reload') drafts.reload(taskId, path, result);
        else drafts.load(taskId, path, result);
      } catch (error) {
        if (mode === 'silent' && seq !== readSeq.current) return;
        drafts.fail(taskId, path, errorMessage(error));
      }
    },
    [client, drafts, path, taskId],
  );

  // The first read and every refresh. A dirty draft is never replaced here: the
  // store either ignores an unchanged snapshot or raises the banner.
  useEffect(() => {
    void read('silent');
  }, [read, refreshKey]);

  const reloadFromDisk = useCallback((): void => {
    void read('reload');
  }, [read]);

  const requestReload = useCallback((): void => {
    if (!entry.dirty) {
      reloadFromDisk();
      return;
    }
    setConfirm({
      title: `Reload ${basename(path)} from disk?`,
      body: [
        'The file or its index changed outside this editor.',
        'Reloading replaces your unsaved draft with what is on disk now. That cannot be undone.',
      ],
      acceptLabel: 'Reload from disk',
      destructive: true,
    });
  }, [entry.dirty, path, reloadFromDisk]);

  const changeDraft = useCallback(
    (text: string): void => {
      drafts.edit(taskId, path, text);
    },
    [drafts, path, taskId],
  );

  const undoDraft = useCallback((): void => {
    drafts.undo(taskId, path);
    const undone = drafts.get(taskId, path).draftText;
    // Undo is one discrete step: the review diff follows it at once below 1 MB.
    if (reviewDiffDelayMs(undone.length) > 0) setReviewDraftText(undone);
  }, [drafts, path, taskId]);

  const acceptBlock = useCallback(
    (blockId: string, choice: ConflictBlockChoice): void => {
      const acceptedIndex = ranges.ranges.findIndex((range) => range.block.id === blockId);
      const before = drafts.get(taskId, path).revision;
      drafts.acceptBlock(taskId, path, blockId, choice);
      const after = drafts.get(taskId, path);
      if (acceptedIndex >= 0 && after.revision !== before) {
        pendingSelectionRef.current = acceptedIndex;
      }
      // A block choice is one discrete step: show it in the diff at once below 1 MB.
      if (reviewDiffDelayMs(after.draftText.length) > 0) setReviewDraftText(after.draftText);
    },
    [drafts, path, ranges, taskId],
  );

  const toggleDelegate = useCallback((blockId: string): void => {
    setSelectedBlockIds((ids) => toggledBlockSelection(ids, blockId));
  }, []);

  const save = useCallback((): void => {
    if (readResult === null) return;
    const expectedSnapshot = conflictSnapshotRef(readResult);
    setBusy('save');
    setNotice(null);
    void (async () => {
      try {
        const result = await client.invoke('git.conflict.save', {
          taskId,
          path,
          expectedSnapshot,
          content: entry.draftText,
        });
        drafts.saved(taskId, path, result.snapshot);
        setReviewDraftText(entry.draftText);
        setNotice({
          tone: 'info',
          text: 'Saved. The path stays in Conflicts until you mark it resolved.',
        });
        onGitChanged();
      } catch (error) {
        if (errorCode(error) === 'conflict_stale_snapshot') {
          drafts.markExternal(taskId, path);
          setNotice({
            tone: 'warn',
            text: 'The file or the index changed since it was read, so nothing was written.',
          });
        } else {
          setNotice({ tone: 'error', text: errorMessage(error) });
        }
      } finally {
        setBusy(null);
      }
    })();
  }, [client, drafts, entry.draftText, onGitChanged, path, readResult, taskId]);

  const markResolved = useCallback((): void => {
    if (readResult === null) return;
    const expectedSnapshot = conflictSnapshotRef(readResult);
    setBusy('stage');
    setNotice(null);
    void (async () => {
      try {
        await client.invoke('git.conflict.stage', { taskId, path, expectedSnapshot });
        drafts.staged(taskId, path);
        setNotice({ tone: 'info', text: 'Resolved: the path was added to the index.' });
        onGitChanged();
      } catch (error) {
        if (errorCode(error) === 'conflict_stale_snapshot') {
          drafts.markExternal(taskId, path);
          setNotice({
            tone: 'warn',
            text: 'The file or the index changed since it was read, so nothing was staged.',
          });
        } else {
          setNotice({ tone: 'error', text: errorMessage(error) });
        }
      } finally {
        setBusy(null);
      }
    })();
  }, [client, drafts, onGitChanged, path, readResult, taskId]);

  const saveAndMarkResolved = useCallback((): void => {
    if (readResult === null) return;
    const expectedSnapshot = conflictSnapshotRef(readResult);
    const content = entry.draftText;
    setBusy('save');
    setNotice(null);
    void (async () => {
      let savedSnapshot: ConflictSnapshot;
      try {
        const result = await client.invoke('git.conflict.save', {
          taskId,
          path,
          expectedSnapshot,
          content,
        });
        savedSnapshot = result.snapshot;
        drafts.saved(taskId, path, savedSnapshot);
        setReviewDraftText(content);
        onGitChanged();
      } catch (error) {
        if (errorCode(error) === 'conflict_stale_snapshot') {
          drafts.markExternal(taskId, path);
          setNotice({
            tone: 'warn',
            text: 'The file or the index changed since it was read, so nothing was written.',
          });
        } else {
          setNotice({ tone: 'error', text: errorMessage(error) });
        }
        setBusy(null);
        return;
      }
      setBusy('stage');
      try {
        await client.invoke('git.conflict.stage', {
          taskId,
          path,
          expectedSnapshot: {
            fileHash: savedSnapshot.fileHash,
            indexEntries: savedSnapshot.indexEntries,
          },
        });
        drafts.staged(taskId, path);
        setNotice({ tone: 'info', text: 'Resolved: the path was added to the index.' });
        onGitChanged();
      } catch (error) {
        if (errorCode(error) === 'conflict_stale_snapshot') {
          drafts.markExternal(taskId, path);
          setNotice({
            tone: 'warn',
            text: 'The file or the index changed since it was read, so nothing was staged.',
          });
        } else {
          setNotice({ tone: 'error', text: errorMessage(error) });
        }
      } finally {
        setBusy(null);
      }
    })();
  }, [client, drafts, entry.draftText, onGitChanged, path, readResult, taskId]);

  const selectStrayLine = (line: number): void => {
    resultRef.current?.selectLine(line);
  };

  const jumpToBlock = useCallback(
    (blockIndex: number): void => {
      const range = ranges.ranges[blockIndex];
      if (range === undefined) return;
      setSelected(blockIndex);
      resultRef.current?.focusBlock(range.block.id);
    },
    [ranges],
  );

  const step = (delta: number): void => {
    if (blocks.length === 0) return;
    const next = (index + delta + blocks.length) % blocks.length;
    jumpToBlock(next);
  };

  const handleCursorOffset = useCallback(
    (offset: number): void => {
      const mapped = blockIndexAtOffset(ranges.ranges, offset);
      if (mapped !== null) setSelected(mapped);
    },
    [ranges],
  );

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'F7' || event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (targetInsideDialog(event.target)) return;
    if (blocks.length === 0) return;
    event.preventDefault();
    step(event.shiftKey ? -1 : 1);
  };

  useEffect(() => {
    const pending = pendingSelectionRef.current;
    if (pending === null) return;
    if (blocks.length === 0) {
      pendingSelectionRef.current = null;
      return;
    }
    pendingSelectionRef.current = null;
    jumpToBlock(Math.min(pending, blocks.length - 1));
  }, [blocks, jumpToBlock]);

  const resolved = entry.staged || (snapshot !== null && !snapshot.unmerged);
  const canStage =
    entry.dirty === false &&
    markersLeft === false &&
    snapshot !== null &&
    snapshot.unmerged &&
    busy === null;

  const selectedSession = sessions.find((session) => session.id === selectedSessionId) ?? null;
  const sessionNote =
    sessions.length === 0
      ? 'No session is open in this task.'
      : `${sessions.length} session${sessions.length === 1 ? '' : 's'} in this task${
          selectedSession ? `, selected: ${selectedSession.title}` : ''
        }.`;

  return (
    <div
      className="conflict-panel"
      data-testid="conflict-resolve-panel"
      onKeyDown={handlePanelKeyDown}
    >
      <div className="conflict-head">
        <span className="conflict-path" title={path}>
          {basename(path)}
          <em>{path}</em>
        </span>
        {snapshot ? (
          <span className="conflict-badge" data-testid="conflict-operation">
            {snapshot.operation}
          </span>
        ) : null}
        {snapshot?.encoding ? (
          <span className="conflict-badge" data-testid="conflict-encoding" title="File encoding">
            {FILE_ENCODING_LABELS[snapshot.encoding]}
          </span>
        ) : null}
        {entry.dirty ? (
          <span className="conflict-badge dirty" data-testid="conflict-dirty-badge">
            unsaved
          </span>
        ) : null}
        <span className="conflict-head-actions">
          <button
            type="button"
            className="mini-btn"
            data-testid="conflict-undo-btn"
            disabled={entry.undoStack.length === 0}
            title="Undo the last edit of the draft (before it is saved)"
            onClick={undoDraft}
          >
            Undo
          </button>
          <button
            type="button"
            className={`mini-btn${noMarkersLeft ? '' : ' primary'}`}
            data-testid="conflict-save-btn"
            disabled={!entry.dirty || busy !== null || readResult === null}
            title="Write the draft to the file, keeping the path in Conflicts"
            onClick={save}
          >
            {busy === 'save' ? 'Saving…' : 'Save Result'}
          </button>
          {noMarkersLeft && entry.dirty ? (
            <button
              type="button"
              className="mini-btn"
              data-testid="conflict-save-and-stage-btn"
              disabled={busy !== null || readResult === null}
              title="Save the draft and add the result to the index (git add)"
              onClick={saveAndMarkResolved}
            >
              {busy === 'save' ? 'Saving…' : busy === 'stage' ? 'Staging…' : 'Save & Mark Resolved'}
            </button>
          ) : null}
          <button
            type="button"
            className={`mini-btn${noMarkersLeft ? ' primary' : ''}`}
            data-testid="conflict-mark-resolved-btn"
            disabled={!canStage}
            title={
              entry.dirty
                ? 'Save the draft first: staging reads the file on disk'
                : markersLeft
                  ? 'The result still contains conflict markers'
                  : resolved
                    ? 'Git already reports this path as resolved'
                    : 'Add the saved result to the index (git add)'
            }
            onClick={markResolved}
          >
            {busy === 'stage' ? 'Staging…' : 'Mark Resolved'}
          </button>
        </span>
      </div>

      {snapshot !== null ? (
        <div className="conflict-roles">
          <span className="conflict-role">
            <em>Current</em>
            {snapshot.currentRoleLabel}
          </span>
          <span className="conflict-role">
            <em>Incoming</em>
            {snapshot.incomingRoleLabel}
          </span>
          {blocks.some((block) => block.hasBase) ? (
            <span className="conflict-role">
              <em>Base</em>
              common ancestor
            </span>
          ) : null}
        </div>
      ) : null}

      {entry.error !== null ? (
        <div className="conflict-error">
          <ErrorState title="Conflict unavailable" onRetry={() => void read('silent')}>
            {entry.error}
          </ErrorState>
        </div>
      ) : null}

      {entry.externalChange ? (
        <div className="conflict-banner" data-testid="conflict-external-banner" role="status">
          <span>
            {entry.dirty
              ? 'This file or its index changed on disk while your draft was unsaved.'
              : 'This file or its index changed on disk.'}
          </span>
          <span className="conflict-banner-actions">
            <button
              type="button"
              className="mini-btn"
              data-testid="conflict-reload-btn"
              title="Read the file and the index again, replacing the draft"
              onClick={requestReload}
            >
              Reload from disk
            </button>
            {entry.dirty ? (
              <button
                type="button"
                className="link-btn"
                data-testid="conflict-keep-draft-btn"
                title="Keep editing this draft; a save is refused if the snapshot moved"
                onClick={() => drafts.keepDraft(taskId, path)}
              >
                Keep my draft
              </button>
            ) : null}
          </span>
        </div>
      ) : null}

      {notice !== null ? (
        <div className={`conflict-note ${notice.tone}`} data-testid="conflict-note" role="status">
          {notice.text}
        </div>
      ) : null}

      {entry.staged ? (
        <div className="conflict-resolved" data-testid="conflict-resolved">
          Resolved: this path is no longer a conflict of the task.
        </div>
      ) : null}

      {readResult === null && entry.loading ? (
        <div className="panel-loading">Reading the conflict…</div>
      ) : null}

      {readResult !== null && !readResult.supported && !entry.staged ? (
        <div className="conflict-unsupported" data-testid="conflict-unsupported">
          <p className="conflict-unsupported-title">{UNSUPPORTED_HINT[readResult.reason]}</p>
          <p className="conflict-unsupported-detail">{readResult.message}</p>
          {readResult.reason === 'not_unmerged' ? null : (
            <>
              <p className="conflict-unsupported-detail">
                An agent session can also resolve this path directly on disk, or you can resolve it
                in the terminal and stage the result with git.
              </p>
              <button
                type="button"
                className="mini-btn"
                data-testid="conflict-ask-file-btn"
                disabled={entry.externalChange}
                title="Ask an agent session of this task to resolve this path directly on disk"
                onClick={askForFile}
              >
                Ask Agent to Resolve File
              </button>
              <button
                type="button"
                className="mini-btn"
                data-testid="conflict-open-terminal"
                onClick={() => onActivateSurface('terminal')}
              >
                Open Terminal
              </button>
            </>
          )}
        </div>
      ) : null}

      {readResult !== null && readResult.supported && !entry.staged ? (
        <div className="conflict-body">
          <div className="conflict-blocks-head">
            <span className="section-label">
              {blocks.length > 0 ? (
                `Conflict ${index + 1} of ${blocks.length}`
              ) : markersLeft ? (
                <>
                  Stray conflict markers remain
                  {strayMarkerLines.length > 0 ? (
                    <span className="conflict-stray-lines">
                      {strayMarkerLines.map((line) => (
                        <button
                          key={line}
                          type="button"
                          className="link-btn"
                          data-testid={`conflict-stray-line-${line}`}
                          title={`Select line ${line} in the result`}
                          onClick={() => selectStrayLine(line)}
                        >
                          line {line}
                        </button>
                      ))}
                    </span>
                  ) : null}
                </>
              ) : (
                'No conflict markers left'
              )}
            </span>
            <span className="conflict-blocks-actions">
              <button
                type="button"
                className="mini-btn"
                data-testid="conflict-toggle-review-diff"
                aria-expanded={reviewOpen}
                title={
                  reviewOpen
                    ? 'Hide the comparison with the conflict sides'
                    : 'Compare the result with Current, Incoming or Base'
                }
                onClick={() => {
                  if (reviewOpen) {
                    setReviewExpanded(false);
                    return;
                  }
                  // Opening the comparison shows the draft as it is now, not
                  // the snapshot that trails a typing burst.
                  reviewShownRef.current = true;
                  setReviewDraftText(entry.draftText);
                  setReviewExpanded(true);
                }}
              >
                {reviewOpen ? 'Hide diff' : 'Review diff'}
              </button>
              <button
                type="button"
                className="mini-btn"
                data-testid="conflict-prev-btn"
                disabled={blocks.length === 0}
                title="Previous conflict block"
                onClick={() => step(-1)}
              >
                Previous
              </button>
              <button
                type="button"
                className="mini-btn"
                data-testid="conflict-next-btn"
                disabled={blocks.length === 0}
                title="Next conflict block"
                onClick={() => step(1)}
              >
                Next
              </button>
            </span>
          </div>

          <div className="conflict-agent-bar" data-testid="conflict-agent-bar">
            <span className="conflict-agent-count" data-testid="conflict-selection-count">
              {selectedIds.length === 0
                ? 'No conflict block selected'
                : `${selectedIds.length} block${selectedIds.length === 1 ? '' : 's'} selected`}
            </span>
            <button
              type="button"
              className="mini-btn"
              data-testid="conflict-ask-selection-btn"
              disabled={selectedIds.length === 0}
              title={
                selectedIds.length === 0
                  ? 'Tick one or more conflict blocks first'
                  : 'Send the selected blocks to an agent session of this task'
              }
              onClick={askForSelection}
            >
              Ask Agent to Resolve Selection
            </button>
            <button
              type="button"
              className="mini-btn"
              data-testid="conflict-ask-file-btn"
              disabled={!readResult.supported}
              title="Ask an agent session of this task to resolve the whole file on disk"
              onClick={askForFile}
            >
              Ask Agent to Resolve File
            </button>
          </div>

          <div className="conflict-blocks">
            {noMarkersLeft ? (
              <div className="conflict-blocks-empty" data-testid="conflict-no-blocks">
                All markers are gone. Stage the file to finish the conflict.
              </div>
            ) : null}
            {ranges.ranges.map((range, blockIndex) => {
              const block = range.block;
              const selectedBlock = blockIndex === index;
              const context = blockContexts[blockIndex] ?? [];
              return (
                <button
                  key={block.id}
                  type="button"
                  className={`conflict-block${selectedBlock ? ' is-selected' : ''}${
                    selectedIds.includes(block.id) ? ' is-delegated' : ''
                  }`}
                  data-testid={`conflict-block-${blockIndex}`}
                  data-block-id={block.id}
                  data-ambiguous={block.ambiguous ? 'true' : undefined}
                  aria-pressed={selectedBlock}
                  onClick={() => jumpToBlock(blockIndex)}
                >
                  <span className="conflict-block-rail-head">
                    <span className="conflict-block-range">
                      lines {block.startLine}–{block.endLine}
                    </span>
                    {block.ambiguous ? (
                      <span className="conflict-block-warning">
                        ambiguous markers: resolve by hand
                      </span>
                    ) : null}
                  </span>
                  <span
                    className="conflict-block-context"
                    data-testid="conflict-block-context"
                    aria-hidden="true"
                  >
                    {context.map((line, lineIndex) => (
                      <span
                        key={lineIndex}
                        className={`conflict-block-context-line${line.inBlock ? ' is-block' : ''}`}
                      >
                        {line.text === '' ? ' ' : line.text}
                      </span>
                    ))}
                  </span>
                </button>
              );
            })}
          </div>

          {selectedBlock !== null ? (
            <section
              className="conflict-side-preview"
              data-testid="conflict-side-preview"
              aria-label="Selected conflict sides"
            >
              <div className="conflict-side-preview-head">
                <span className="conflict-side-label">
                  Current
                  {selectedBlock.currentLabel ? <em>{selectedBlock.currentLabel}</em> : null}
                </span>
                <span className="conflict-side-label">
                  Incoming
                  {selectedBlock.incomingLabel ? <em>{selectedBlock.incomingLabel}</em> : null}
                </span>
              </div>
              <div className="conflict-side-preview-editor">
                <Suspense fallback={<div className="diff-loading">Loading editor…</div>}>
                  <CodeMirrorDiffEditor
                    client={client}
                    taskId={taskId}
                    path={path}
                    mode="base"
                    refreshKey={refreshKey}
                    externalSnapshot={{
                      oldText: selectedBlock.currentText,
                      newText: selectedBlock.incomingText,
                      cacheKey: `${taskId}:${path}:block:${selectedBlock.id}`,
                    }}
                    collapseUnchanged={false}
                    hideBar
                    wordWrap={wordWrap}
                    showWhitespace={showWhitespace}
                  />
                </Suspense>
              </div>
              {selectedBlock.hasBase ? (
                <div className="conflict-side base">
                  <span className="conflict-side-label">
                    Base
                    {selectedBlock.baseLabel ? <em>{selectedBlock.baseLabel}</em> : null}
                  </span>
                  <pre>
                    {selectedBlock.baseText === null || selectedBlock.baseText === ''
                      ? '(empty)'
                      : selectedBlock.baseText}
                  </pre>
                </div>
              ) : null}
            </section>
          ) : null}

          {reviewOpen ? (
            <section className="conflict-review" data-testid="conflict-review-diff">
              <div className="conflict-review-head">
                <span className="section-label">Changes in result</span>
                {matchedSide !== null ? (
                  <span className="conflict-review-match" data-testid="conflict-review-match">
                    {matchedSide === 'current' ? 'Matches Current' : 'Matches Incoming'}
                  </span>
                ) : null}
              </div>
              {effectiveSide !== null && reviewSnapshot !== undefined ? (
                <>
                  <div className="conflict-review-sides" data-testid="conflict-diff-sides">
                    {COMPARE_SIDES.filter(
                      ({ side }) => side !== 'base' || sideTexts.base !== null,
                    ).map(({ side, label, testid }) => (
                      <button
                        key={side}
                        type="button"
                        className={`mini-btn conflict-review-side${
                          effectiveSide === side ? ' is-active' : ''
                        }`}
                        data-testid={testid}
                        aria-pressed={effectiveSide === side}
                        disabled={sideTexts[side] === null}
                        title={
                          side === 'base'
                            ? 'Compare the result with Base (common ancestor)'
                            : `Compare the result with ${label}`
                        }
                        onClick={() => setCompareSide(side)}
                      >
                        {side === 'current'
                          ? `vs ${snapshot?.currentRoleLabel ?? label}`
                          : side === 'incoming'
                            ? `vs ${snapshot?.incomingRoleLabel ?? label}`
                            : `vs ${label}`}
                      </button>
                    ))}
                  </div>
                  <div className="conflict-review-editor">
                    <Suspense fallback={<div className="diff-loading">Loading editor…</div>}>
                      <CodeMirrorDiffEditor
                        client={client}
                        taskId={taskId}
                        path={path}
                        mode="base"
                        refreshKey={refreshKey}
                        externalSnapshot={reviewSnapshot}
                        hideBar
                        collapseUnchanged
                        wordWrap={wordWrap}
                        showWhitespace={showWhitespace}
                      />
                    </Suspense>
                  </div>
                </>
              ) : (
                <p className="conflict-review-empty" data-testid="conflict-review-unavailable">
                  Side snapshots unavailable for diff comparison.
                </p>
              )}
            </section>
          ) : null}

          <div className="conflict-editor">
            <div className="conflict-editor-head">
              <span className="section-label">
                Result
                {entry.dirty ? <em className="conflict-editor-dirty"> unsaved</em> : null}
              </span>
              <span className="conflict-editor-actions">
                <button
                  type="button"
                  className={`mini-btn${showWhitespace ? ' primary' : ''}`}
                  data-testid="conflict-whitespace-toggle"
                  aria-pressed={showWhitespace}
                  title={
                    showWhitespace ? 'Hide whitespace characters' : 'Show whitespace characters'
                  }
                  onClick={() => {
                    setShowWhitespace((current) => {
                      const next = !current;
                      writeDiffShowWhitespace(next);
                      return next;
                    });
                  }}
                >
                  Whitespace
                </button>
                <button
                  type="button"
                  className={`mini-btn${wordWrap ? ' primary' : ''}`}
                  data-testid="conflict-wrap-toggle"
                  aria-pressed={wordWrap}
                  title={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}
                  onClick={() => {
                    setWordWrap((current) => {
                      const next = !current;
                      writeDiffWordWrap(next);
                      return next;
                    });
                  }}
                >
                  Wrap
                </button>
              </span>
            </div>
            <div className="conflict-editor-workbench">
              <div className="conflict-result-editor" data-testid="conflict-editor-textarea">
                <Suspense fallback={<div className="diff-loading">Loading editor…</div>}>
                  <ConflictResultEditor
                    ref={resultRef}
                    taskId={taskId}
                    path={path}
                    draftText={entry.draftText}
                    ranges={ranges.ranges}
                    delegatedIds={selectedIds}
                    onChange={changeDraft}
                    onUndo={undoDraft}
                    onSave={save}
                    onAcceptBlock={acceptBlock}
                    onToggleDelegate={toggleDelegate}
                    onCursorOffset={handleCursorOffset}
                    wordWrap={wordWrap}
                    showWhitespace={showWhitespace}
                    ariaLabel={`Result of ${path}`}
                  />
                </Suspense>
              </div>
              {overviewMarks.length > 0 ? (
                <div
                  className="diff-overview conflict-overview"
                  data-testid="conflict-overview"
                  role="group"
                  aria-label="Conflict map"
                >
                  {overviewMarks.map((mark) => {
                    const blockIndex = blocks.findIndex((block) => block.startLine === mark.line);
                    const label = `Jump to conflict near line ${mark.line}`;
                    return (
                      <button
                        key={mark.slot}
                        type="button"
                        className="diff-overview-mark conflict-overview-mark"
                        data-testid="conflict-overview-mark"
                        style={{ top: `${(mark.slot / DIFF_OVERVIEW_SLOTS) * 100}%` }}
                        title={label}
                        aria-label={label}
                        onClick={() => jumpToBlock(blockIndex)}
                      />
                    );
                  })}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      <div className="conflict-foot">
        <span className="conflict-foot-note">{sessionNote}</span>
        <button
          type="button"
          className="mini-btn"
          data-testid="conflict-terminal-btn"
          title="Resolve the rest in a terminal of this task"
          onClick={() => onActivateSurface('terminal')}
        >
          Terminal
        </button>
      </div>

      {delegation.dialog !== null ? <ConflictDelegationDialog {...delegation.dialog} /> : null}

      {confirm !== null ? (
        <ConfirmAction
          request={confirm}
          onAccept={() => {
            setConfirm(null);
            reloadFromDisk();
          }}
          onCancel={() => setConfirm(null)}
        />
      ) : null}
    </div>
  );
}

/** The store entry of one path; no panel ever renders another path's draft. */
export function useConflictDraft(taskId: string, path: string): ConflictDraftEntry {
  const key = conflictDraftKey(taskId, path);
  const subscribe = useCallback((listener: () => void) => conflictDrafts.subscribe(listener), []);
  const getEntry = useCallback(
    () => conflictDrafts.getSnapshot()[key] ?? EMPTY_CONFLICT_DRAFT,
    [key],
  );
  return useSyncExternalStore(subscribe, getEntry, getEntry);
}

/**
 * Only the primitive `dirty` flag of one draft. A keystroke that keeps the
 * draft dirty answers the same boolean, so `CenterPane` does not re-render, and
 * a draft of another path never changes this snapshot at all.
 */
export function useConflictDraftDirty(taskId: string, path: string): boolean {
  const subscribe = useCallback((listener: () => void) => conflictDrafts.subscribe(listener), []);
  const getDirty = useCallback(
    () => conflictDraftDirty(conflictDrafts.getSnapshot(), taskId, path),
    [path, taskId],
  );
  return useSyncExternalStore(subscribe, getDirty, getDirty);
}
