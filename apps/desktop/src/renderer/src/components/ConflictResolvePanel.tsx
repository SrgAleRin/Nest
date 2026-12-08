import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  hasConflictMarkers,
  parseConflictBlocks,
  type ConflictUnsupportedReason,
  type HarnessProfile,
  type NestClient,
  type Session,
} from '@nest/shared';
import { ErrorState } from '@nest/ui';
import { ConfirmAction } from './ConfirmAction';
import { ConflictDelegationDialog } from './ConflictDelegationDialog';
import { ConflictProposalReview } from './ConflictProposalReview';
import type { ConfirmRequest } from '../confirm';
import { sessionLabels } from '../sessionLabels';
import type { CenterSurface } from '../state/centerTabs';
import {
  EMPTY_CONFLICT_DRAFT,
  conflictDraftKey,
  conflictSnapshotRef,
  conflictDrafts,
  type ConflictBlockChoice,
  type ConflictDraftEntry,
} from '../state/conflictDrafts';
import {
  delegationBlocksForSelection,
  delegationFailureMessage,
  delegationPrompt,
  delegationSentNotice,
  eligibleDelegationSessions,
  liveBlockSelection,
  newDelegationRequestId,
  pickDelegationSession,
  toggledBlockSelection,
  type ConflictDelegationMode,
  type ConflictDelegationRequest,
} from '../state/conflictDelegation';
import { basename, errorCode, errorMessage } from '../utils';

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

const CHOICE_LABEL: Record<ConflictBlockChoice, string> = {
  current: 'Accept Current',
  incoming: 'Accept Incoming',
  'both-current-first': 'Accept Both (Current then Incoming)',
  'both-incoming-first': 'Accept Both (Incoming then Current)',
};

/** The block buttons, in the order the cards show them. */
const CHOICES: ReadonlyArray<{ choice: ConflictBlockChoice; testid: string }> = [
  { choice: 'current', testid: 'conflict-accept-current' },
  { choice: 'incoming', testid: 'conflict-accept-incoming' },
  { choice: 'both-current-first', testid: 'conflict-accept-both-ci' },
  { choice: 'both-incoming-first', testid: 'conflict-accept-both-ic' },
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
  /** Reserved for the agent hand-off: the panel starts a session here. */
  onStartSession: (harnessId: string) => void;
  onActivateSurface: (surface: CenterSurface) => void;
  onGitChanged: () => void;
}

interface Notice {
  tone: 'info' | 'warn' | 'error';
  text: string;
}

/** The composer of one delegation, while it is open. */
interface DelegateDialogState {
  mode: ConflictDelegationMode;
  /** Generated when the dialog opens, so the preview names the request it sends. */
  requestId: string;
  sessionId: string | null;
  instruction: string;
  sending: boolean;
  refusal: string | null;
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
  onStartSession,
  onActivateSurface,
  onGitChanged,
}: ConflictResolvePanelProps) {
  const drafts = conflictDrafts;
  const entry = useConflictDraft(taskId, path);
  const [busy, setBusy] = useState<'save' | 'stage' | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [selected, setSelected] = useState(0);
  const [selectedBlockIds, setSelectedBlockIds] = useState<string[]>([]);
  const [delegate, setDelegate] = useState<DelegateDialogState | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const blockRefs = useRef<Array<HTMLDivElement | null>>([]);

  const readResult = entry.readResult;
  const markerLength = readResult !== null && readResult.supported ? readResult.markerLength : 7;
  const snapshot = readResult?.snapshot ?? null;
  const blocks = useMemo(
    () => parseConflictBlocks(entry.draftText, markerLength).blocks,
    [entry.draftText, markerLength],
  );
  const index = blocks.length === 0 ? 0 : Math.min(selected, blocks.length - 1);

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
    () => liveBlockSelection(entry.draftText, selectedBlockIds, markerLength),
    [entry.draftText, selectedBlockIds, markerLength],
  );
  const eligibleSessions = useMemo(
    () => eligibleDelegationSessions(sessions, taskId),
    [sessions, taskId],
  );
  /**
   * How the delegation selector names a session: the same agent CLI, tab label,
   * status and active marker the `Ask Agent` composer prints, computed over
   * every session of the task so the tab numbering matches the strip.
   */
  const delegationLabels = useMemo(
    () => sessionLabels(sessions, harnesses, selectedSessionId).options,
    [harnesses, selectedSessionId, sessions],
  );
  /** The profile the "start a session" button launches; shell is never one. */
  const startProfile = useMemo(() => {
    const agents = harnesses.filter((harness) => harness.id !== 'shell');
    const available = agents.filter((harness) => harness.available);
    // The configured default while it names an available agent, else the first.
    const preferred = available.find((harness) => harness.id === newSessionDefault);
    return preferred ?? available[0] ?? agents[0] ?? null;
  }, [harnesses, newSessionDefault]);

  const openDelegation = useCallback(
    (mode: ConflictDelegationMode): void => {
      const picked = pickDelegationSession(sessions, taskId, selectedSessionId);
      setReviewError(null);
      setDelegate({
        mode,
        requestId: newDelegationRequestId(),
        sessionId: picked?.id ?? null,
        instruction: '',
        sending: false,
        refusal: null,
      });
    },
    [selectedSessionId, sessions, taskId],
  );

  /** The exact text the dialog shows and the send hands to the session. */
  const delegationPreview = useMemo(() => {
    if (delegate === null) return '';
    const picked =
      delegate.mode === 'blocks'
        ? delegationBlocksForSelection(entry.draftText, selectedIds, markerLength)
        : undefined;
    return delegationPrompt({
      requestId: delegate.requestId,
      path,
      mode: delegate.mode,
      instruction: delegate.instruction,
      ...(picked === undefined ? { fileText: entry.draftText } : { blocks: picked }),
    });
  }, [delegate, entry.draftText, markerLength, path, selectedIds]);

  const sendDelegation = useCallback((): void => {
    if (delegate === null) return;
    const current = delegate;
    const fail = (text: string): void => {
      setDelegate({ ...current, sending: false, refusal: text });
    };
    if (entry.externalChange) {
      fail(
        'The file or its index changed on disk since this draft was read. Reload the conflict before sending.',
      );
      return;
    }
    if (readResult === null || !readResult.supported) {
      fail('The conflict cannot be read here, so there is nothing to send.');
      return;
    }
    // Re-checked here, not only when the dialog opened: sessions die and stop.
    const session =
      eligibleSessions.find((candidate) => candidate.id === current.sessionId) ?? null;
    if (session === null) {
      fail('Pick a running or idle agent session of this task first.');
      return;
    }
    const ids =
      current.mode === 'blocks'
        ? liveBlockSelection(entry.draftText, selectedIds, markerLength)
        : [];
    if (current.mode === 'blocks' && ids.length === 0) {
      fail('Select at least one conflict block first.');
      return;
    }
    const sentBlocks =
      current.mode === 'blocks'
        ? delegationBlocksForSelection(entry.draftText, ids, markerLength)
        : [];
    const request: ConflictDelegationRequest = {
      requestId: current.requestId,
      mode: current.mode,
      selectedBlockIds: ids,
      instruction: current.instruction.trim(),
      snapshotRef: conflictSnapshotRef(readResult),
      draftRevision: entry.revision,
      blocks: sentBlocks,
      fileText: current.mode === 'file' ? entry.draftText : null,
    };
    drafts.requestDelegation(taskId, path, request);
    setDelegate({ ...current, sending: true, refusal: null });
    void (async () => {
      try {
        const result = await client.invoke('git.conflict.delegate', {
          taskId,
          sessionId: session.id,
          path,
          requestId: request.requestId,
          mode: request.mode,
          ...(request.instruction.length > 0 ? { instruction: request.instruction } : {}),
          ...(request.mode === 'blocks' ? { blocks: sentBlocks } : { fileText: entry.draftText }),
        });
        if (!result.sent) {
          setDelegate({
            ...current,
            sending: false,
            refusal: delegationFailureMessage(result.reason),
          });
          return;
        }
        setDelegate(null);
        setNotice({ tone: 'info', text: delegationSentNotice(session.title) });
      } catch (error) {
        setDelegate({ ...current, sending: false, refusal: errorMessage(error) });
      }
    })();
  }, [
    client,
    delegate,
    eligibleSessions,
    entry.draftText,
    entry.externalChange,
    entry.revision,
    markerLength,
    path,
    readResult,
    selectedIds,
    taskId,
  ]);

  const copyDelegationPrompt = useCallback((): void => {
    void client.invoke('clipboard.write', { text: delegationPreview }).catch(() => undefined);
  }, [client, delegationPreview]);

  const reviewProposal = useCallback(
    (raw: string): boolean => {
      const result = drafts.reviewProposal(taskId, path, raw);
      if (result.ok) {
        setReviewError(null);
        return true;
      }
      setReviewError(result.error);
      return false;
    },
    [drafts, path, taskId],
  );

  const acceptProposal = useCallback(
    (blockId?: string): void => {
      drafts.acceptProposal(taskId, path, blockId);
      setReviewError(null);
      setNotice({
        tone: 'info',
        text: 'The proposal is in the draft. Nothing reaches the file until you save it.',
      });
    },
    [drafts, path, taskId],
  );

  const rejectProposal = useCallback((): void => {
    drafts.rejectProposal(taskId, path);
    setReviewError(null);
    setNotice({
      tone: 'info',
      text: 'Proposal rejected. The draft was not changed and the request is still open.',
    });
  }, [drafts, path, taskId]);

  const read = useCallback(
    async (mode: 'silent' | 'reload'): Promise<void> => {
      drafts.startRead(taskId, path);
      try {
        const result = await client.invoke('git.conflict.read', { taskId, path });
        if (mode === 'reload') drafts.reload(taskId, path, result);
        else drafts.load(taskId, path, result);
      } catch (error) {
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

  const step = (delta: number): void => {
    if (blocks.length === 0) return;
    const next = (index + delta + blocks.length) % blocks.length;
    setSelected(next);
    blockRefs.current[next]?.scrollIntoView({ block: 'nearest' });
  };

  const markersLeft = hasConflictMarkers(entry.draftText, markerLength);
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
    <div className="conflict-panel" data-testid="conflict-resolve-panel">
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
            onClick={() => drafts.undo(taskId, path)}
          >
            Undo
          </button>
          <button
            type="button"
            className="mini-btn primary"
            data-testid="conflict-save-btn"
            disabled={!entry.dirty || busy !== null || readResult === null}
            title="Write the draft to the file, keeping the path in Conflicts"
            onClick={save}
          >
            {busy === 'save' ? 'Saving…' : 'Save Result'}
          </button>
          <button
            type="button"
            className="mini-btn"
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
                Resolve this path in the terminal, then stage the result with git.
              </p>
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
              {blocks.length === 0
                ? 'No conflict markers left'
                : `Conflict ${index + 1} of ${blocks.length}`}
            </span>
            <span className="conflict-blocks-actions">
              <button
                type="button"
                className="mini-btn"
                data-testid="conflict-prev-btn"
                disabled={blocks.length < 2}
                title="Previous conflict block"
                onClick={() => step(-1)}
              >
                Previous
              </button>
              <button
                type="button"
                className="mini-btn"
                data-testid="conflict-next-btn"
                disabled={blocks.length < 2}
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
              onClick={() => openDelegation('blocks')}
            >
              Ask Agent to Resolve Selection
            </button>
            <button
              type="button"
              className="mini-btn"
              data-testid="conflict-ask-file-btn"
              disabled={!readResult.supported}
              title="Send the whole file to an agent session of this task"
              onClick={() => openDelegation('file')}
            >
              Ask Agent to Resolve File
            </button>
            {entry.delegation !== null ? (
              <span
                className="conflict-agent-request"
                data-testid="conflict-delegation-request"
                title={entry.delegation.requestId}
              >
                waiting for{' '}
                {entry.delegation.mode === 'file'
                  ? 'the whole file'
                  : `${entry.delegation.selectedBlockIds.length} block${
                      entry.delegation.selectedBlockIds.length === 1 ? '' : 's'
                    }`}{' '}
                · {entry.delegation.requestId}
              </span>
            ) : null}
          </div>

          <div className="conflict-blocks">
            {blocks.length === 0 ? (
              <div className="conflict-blocks-empty" data-testid="conflict-no-blocks">
                The working file has no conflict markers. Review the result below and mark it
                resolved.
              </div>
            ) : null}
            {blocks.map((block, blockIndex) => {
              const expanded = blockIndex === index;
              return (
                <div
                  key={block.id}
                  ref={(element) => {
                    blockRefs.current[blockIndex] = element;
                  }}
                  className={`conflict-block${expanded ? ' is-selected' : ''}${
                    selectedIds.includes(block.id) ? ' is-delegated' : ''
                  }`}
                  data-testid={`conflict-block-${blockIndex}`}
                  data-block-id={block.id}
                  data-ambiguous={block.ambiguous ? 'true' : undefined}
                >
                  <div className="conflict-block-head">
                    <input
                      type="checkbox"
                      className="conflict-block-select"
                      data-testid={`conflict-block-select-${blockIndex}`}
                      aria-label={`Select the block at lines ${block.startLine}–${block.endLine} for the agent`}
                      checked={selectedIds.includes(block.id)}
                      disabled={block.ambiguous}
                      title={
                        block.ambiguous
                          ? 'A block with ambiguous markers cannot be delegated; resolve it by hand'
                          : 'Select this block for Ask Agent to Resolve Selection'
                      }
                      onChange={() =>
                        setSelectedBlockIds((ids) => toggledBlockSelection(ids, block.id))
                      }
                    />
                    <button
                      type="button"
                      className="conflict-block-open"
                      aria-expanded={expanded}
                      onClick={() => setSelected(blockIndex)}
                    >
                      <span className="conflict-block-range">
                        lines {block.startLine}–{block.endLine}
                      </span>
                      {block.ambiguous ? (
                        <span className="conflict-block-warning">
                          ambiguous markers: resolve by hand
                        </span>
                      ) : null}
                    </button>
                  </div>
                  {expanded ? (
                    <div className="conflict-block-body">
                      <div className="conflict-side current">
                        <span className="conflict-side-label">
                          Current
                          {block.currentLabel ? <em>{block.currentLabel}</em> : null}
                        </span>
                        <pre>{block.currentText === '' ? '(empty)' : block.currentText}</pre>
                      </div>
                      <div className="conflict-side incoming">
                        <span className="conflict-side-label">
                          Incoming
                          {block.incomingLabel ? <em>{block.incomingLabel}</em> : null}
                        </span>
                        <pre>{block.incomingText === '' ? '(empty)' : block.incomingText}</pre>
                      </div>
                      {block.hasBase ? (
                        <div className="conflict-side base">
                          <span className="conflict-side-label">
                            Base
                            {block.baseLabel ? <em>{block.baseLabel}</em> : null}
                          </span>
                          <pre>
                            {block.baseText === null || block.baseText === ''
                              ? '(empty)'
                              : block.baseText}
                          </pre>
                        </div>
                      ) : null}
                      <div className="conflict-block-actions">
                        {CHOICES.map(({ choice, testid }) => (
                          <button
                            key={choice}
                            type="button"
                            className={`mini-btn${choice === 'current' ? ' primary' : ''}`}
                            data-testid={testid}
                            disabled={block.ambiguous}
                            title={
                              block.ambiguous
                                ? 'The markers of this block are malformed, so it has to be edited by hand'
                                : CHOICE_LABEL[choice]
                            }
                            onClick={() => drafts.acceptBlock(taskId, path, block.id, choice)}
                          >
                            {CHOICE_LABEL[choice]}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          <div className="conflict-editor">
            <span className="section-label">
              Result
              {entry.dirty ? <em className="conflict-editor-dirty"> unsaved</em> : null}
            </span>
            <textarea
              className="conflict-editor-textarea"
              data-testid="conflict-editor-textarea"
              aria-label={`Result of ${path}`}
              value={entry.draftText}
              spellCheck={false}
              onChange={(event) => drafts.edit(taskId, path, event.target.value)}
            />
          </div>

          <ConflictProposalReview
            entry={entry}
            markerLength={markerLength}
            onReview={reviewProposal}
            onAcceptAll={() => acceptProposal()}
            onAcceptBlock={(blockId) => acceptProposal(blockId)}
            onReject={rejectProposal}
            error={reviewError}
          />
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

      {delegate !== null ? (
        <ConflictDelegationDialog
          mode={delegate.mode}
          path={path}
          blockCount={selectedIds.length}
          sessions={eligibleSessions}
          selectedSessionId={delegate.sessionId}
          sessionLabels={delegationLabels}
          activeSessionId={selectedSessionId}
          startHarnessId={startProfile?.id ?? null}
          startHarnessLabel={startProfile?.label ?? null}
          prompt={delegationPreview}
          instruction={delegate.instruction}
          sending={delegate.sending}
          refusal={delegate.refusal}
          onSelectSession={(sessionId) =>
            setDelegate((current) => (current === null ? current : { ...current, sessionId }))
          }
          onInstruction={(instruction) =>
            setDelegate((current) => (current === null ? current : { ...current, instruction }))
          }
          onStartSession={() => {
            if (startProfile !== null) onStartSession(startProfile.id);
          }}
          onSend={sendDelegation}
          onCopyPrompt={copyDelegationPrompt}
          onClose={() => setDelegate(null)}
        />
      ) : null}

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
  const [entry, setEntry] = useState<ConflictDraftEntry>(
    () => conflictDrafts.getSnapshot()[key] ?? EMPTY_CONFLICT_DRAFT,
  );
  useEffect(() => {
    const sync = (): void => setEntry(conflictDrafts.getSnapshot()[key] ?? EMPTY_CONFLICT_DRAFT);
    sync();
    return conflictDrafts.subscribe(sync);
  }, [key]);
  return entry;
}
