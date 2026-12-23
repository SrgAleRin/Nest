import { useCallback, useEffect, useRef, useState } from 'react';
import type { NestClient } from '@nest/shared';
import { errorMessage } from '../utils';
import { skippedResolvedSummary } from '../sourceControl';

/** How an operation is named in a sentence: `A cherry-pick is in progress`. */
export function sequenceLabel(operation: string): string {
  switch (operation) {
    case 'merge':
      return 'merge';
    case 'rebase':
      return 'rebase';
    case 'cherry-pick':
      return 'cherry-pick';
    case 'revert':
      return 'revert';
    default:
      return 'git operation';
  }
}

export interface SequenceBannerProps {
  operation: string;
  /** Paths the operation left unmerged; empty once they are all staged. */
  conflicts: readonly string[];
  /** Unmerged paths whose working file has no conflict marker left. */
  resolved?: readonly string[];
  /** A `Continue`, `Abort` or `Stage resolved` is running already. */
  busy: boolean;
  onContinue: () => void;
  onAbort: () => void;
  /** Stages every resolved path through `git.conflict.stageResolved`. */
  onStageResolved?: () => void;
  /** Opens one conflicted path in the conflict editor, when the shell has one. */
  onOpenConflict?: (path: string) => void;
  /** Hands every conflicted file to an agent session, which edits them on disk. */
  onResolveAllWithAgent?: () => void;
}

/**
 * The strip a workspace shows while git holds a sequence open: what is running,
 * which files still block `Continue`, and the two ways out. An operation with no
 * conflict left is exactly the case `Continue` exists for; an aborted one
 * restores the HEAD and the working tree of the moment it started.
 */
export function SequenceBanner({
  operation,
  conflicts,
  resolved = [],
  busy,
  onContinue,
  onAbort,
  onStageResolved,
  onOpenConflict,
  onResolveAllWithAgent,
}: SequenceBannerProps) {
  const resolvedCount = resolved.length;
  return (
    <div
      className="sequence-banner"
      role="status"
      data-testid="sequence-banner"
      data-operation={operation}
    >
      <span className="sequence-banner-text">
        A {sequenceLabel(operation)} is in progress
        {conflicts.length === 0
          ? '; every conflict is resolved and staged.'
          : resolvedCount > 0
            ? resolvedCount === 1
              ? '; one file is resolved but not staged.'
              : `; ${resolvedCount} files are resolved but not staged.`
            : conflicts.length === 1
              ? '; one file still has conflicts.'
              : `; ${conflicts.length} files still have conflicts.`}
      </span>
      {conflicts.length > 0 && onOpenConflict ? (
        <span className="sequence-banner-conflicts">
          {conflicts.map((path) => (
            <button
              key={path}
              type="button"
              className="link-btn sequence-banner-conflict"
              data-testid="sequence-conflict"
              title={`Resolve ${path}`}
              onClick={() => onOpenConflict(path)}
            >
              {path}
            </button>
          ))}
        </span>
      ) : null}
      {conflicts.length > 0 && onResolveAllWithAgent ? (
        <button
          type="button"
          className="mini-btn primary"
          data-testid="sequence-resolve-all-agent"
          disabled={busy}
          title="Ask an agent to resolve all conflicted files directly on disk"
          onClick={onResolveAllWithAgent}
        >
          Resolve all with Agent
        </button>
      ) : null}
      {conflicts.length > 0 && resolvedCount > 0 ? (
        <button
          type="button"
          className="mini-btn"
          data-testid="sequence-stage-resolved"
          disabled={busy}
          title="Stage every conflict whose markers are gone (git add)"
          onClick={() => onStageResolved?.()}
        >
          Stage resolved
        </button>
      ) : null}
      <button
        type="button"
        className="mini-btn"
        data-testid="sequence-continue"
        disabled={busy}
        title={
          conflicts.length > 0
            ? 'Git refuses while any conflicted path is unmerged; a resolved file still has to be staged before Continue works'
            : 'Finish the operation with what is staged'
        }
        onClick={onContinue}
      >
        Continue
      </button>
      <button
        type="button"
        className="mini-btn"
        data-testid="sequence-abort"
        disabled={busy}
        title="Throw the whole operation away and restore the HEAD it started from"
        onClick={onAbort}
      >
        Abort
      </button>
    </div>
  );
}

export interface UseSequenceOperationOptions {
  client: NestClient;
  taskId: string | null;
  /** Bumped by every git mutation: the state is read again with it. */
  refreshKey: number;
  onChanged: () => void;
  onNotify: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Opens the first path a continued series stopped on, when there is one. */
  onOpenConflict?: (path: string) => void;
  /** Reloads the caller's own slices after the operation moved HEAD. */
  onRefresh?: () => void;
}

export interface SequenceController {
  /** The operation in progress; `null` when the workspace is quiet. */
  operation: string | null;
  /** Paths the operation left unmerged. */
  conflicts: string[];
  /** Unmerged paths whose working file has no conflict marker left. */
  resolved: string[];
  busy: boolean;
  continueSequence: () => void;
  abortSequence: () => void;
  /** Stages the resolved paths through `git.conflict.stageResolved`. */
  stageResolvedPaths: () => void;
}

/**
 * Reads the sequencer state of one task and drives its two exits. Git owns the
 * state, so the read is repeated after every mutation instead of being tracked
 * in the renderer: a `Continue` that stopped on the next conflict reports a
 * changed conflict list, and the banner follows it.
 */
export function useSequenceOperation({
  client,
  taskId,
  refreshKey,
  onChanged,
  onNotify,
  onOpenConflict,
  onRefresh,
}: UseSequenceOperationOptions): SequenceController {
  const [operation, setOperation] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [resolved, setResolved] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  // The callbacks of the caller change identity on every render; a read or a
  // running action must not restart because of it.
  const latest = useRef({ onChanged, onNotify, onOpenConflict, onRefresh });
  latest.current = { onChanged, onNotify, onOpenConflict, onRefresh };

  useEffect(() => {
    if (taskId === null) {
      setOperation(null);
      setConflicts([]);
      setResolved([]);
      return;
    }
    let cancelled = false;
    void client
      .invoke('git.operationStatus', { taskId })
      .then((state) => {
        if (cancelled) return;
        setOperation(state.operation);
        setConflicts(state.conflicts);
        setResolved(state.resolved ?? []);
      })
      .catch(() => {
        if (cancelled) return;
        // A state that cannot be read is no reason to draw a banner that is not
        // there; the git status the panels already show still reports conflicts.
        setOperation(null);
        setConflicts([]);
        setResolved([]);
      });
    return () => {
      cancelled = true;
    };
  }, [client, refreshKey, taskId]);

  const continueSequence = useCallback(() => {
    if (taskId === null) return;
    setBusy(true);
    void (async () => {
      try {
        const result = await client.invoke('git.operationContinue', { taskId });
        latest.current.onChanged();
        if (result.conflicted) {
          // The next commit of the series conflicted as well: the series is
          // still queued, so the banner stays and names the new files.
          setOperation(result.operation);
          setConflicts(
            result.status.files.filter((file) => file.conflict).map((file) => file.path),
          );
          setResolved([]);
          const first = result.status.files.find((file) => file.conflict) ?? null;
          latest.current.onNotify(
            'warn',
            `The ${sequenceLabel(result.operation ?? 'git operation')} stopped on another conflict${first ? ` in ${first.path}` : ''}`,
          );
          if (first !== null) latest.current.onOpenConflict?.(first.path);
        } else {
          setOperation(null);
          setConflicts([]);
          setResolved([]);
          latest.current.onNotify('info', 'The operation finished');
        }
      } catch (error) {
        latest.current.onNotify('error', errorMessage(error));
        latest.current.onChanged();
      } finally {
        setBusy(false);
        latest.current.onRefresh?.();
      }
    })();
  }, [client, taskId]);

  const abortSequence = useCallback(() => {
    if (taskId === null) return;
    setBusy(true);
    void (async () => {
      try {
        await client.invoke('git.operationAbort', { taskId });
        setOperation(null);
        setConflicts([]);
        setResolved([]);
        latest.current.onNotify('info', 'The operation was aborted');
      } catch (error) {
        latest.current.onNotify('error', errorMessage(error));
      } finally {
        latest.current.onChanged();
        setBusy(false);
        latest.current.onRefresh?.();
      }
    })();
  }, [client, taskId]);

  const stageResolvedPaths = useCallback(() => {
    if (taskId === null || resolved.length === 0) return;
    setBusy(true);
    void (async () => {
      try {
        const result = await client.invoke('git.conflict.stageResolved', {
          taskId,
          paths: resolved,
        });
        if (result.skipped.length > 0) {
          const stagedNote =
            result.staged.length > 0
              ? `Staged ${result.staged.length} resolved file${result.staged.length === 1 ? '' : 's'}. `
              : '';
          latest.current.onNotify(
            'warn',
            `${stagedNote}Skipped ${result.skipped.length}: ${skippedResolvedSummary(result.skipped)}`,
          );
        }
        latest.current.onChanged();
      } catch (error) {
        latest.current.onNotify('error', errorMessage(error));
        latest.current.onChanged();
      } finally {
        setBusy(false);
        latest.current.onRefresh?.();
      }
    })();
  }, [client, resolved, taskId]);

  return {
    operation,
    conflicts,
    resolved,
    busy,
    continueSequence,
    abortSequence,
    stageResolvedPaths,
  };
}
