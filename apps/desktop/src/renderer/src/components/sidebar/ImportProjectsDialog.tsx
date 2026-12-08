import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ProjectDiscoveryCandidate } from '@nest/shared';
import type { ImportProjectsState } from '../../hooks/useTaskLifecycle';
import { AlertCircleIcon, FolderIcon } from '../Icons';

export interface ImportProjectsDialogProps {
  state: ImportProjectsState;
  /** Confirms the checked candidate paths; an empty list only saves the folder. */
  onConfirm: (selectedPaths: string[]) => void;
  /** `no-results` mode: register the checkout that contains the folder. */
  onAddEnclosing: () => void;
  onClose: () => void;
}

/** Why a candidate cannot be registered, in the words the user needs. */
const INELIGIBLE_LABELS: Record<string, string> = {
  empty_repository: 'No commits yet',
  linked_worktree: 'Linked worktree',
  bare_repository: 'Bare repository',
  not_a_repository: 'Not a repository',
};

function candidateReason(candidate: ProjectDiscoveryCandidate): string | null {
  if (candidate.eligible) return null;
  const reason = candidate.reason;
  return reason ? (INELIGIBLE_LABELS[reason] ?? reason) : 'Cannot be added';
}

/** Last segment of a path, without importing `node:path` into the renderer. */
function baseName(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '');
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

/**
 * The composite-folder dialog.
 *
 * It is a preview before any write: every eligible new repository starts
 * checked, registered ones stay visible but disabled, and a scan that could not
 * finish says so before the user commits. Cancelling never touches the disk or
 * the database, and a partial import keeps the dialog open so every skipped
 * path and its reason stay readable.
 */
export function ImportProjectsDialog({
  state,
  onConfirm,
  onAddEnclosing,
  onClose,
}: ImportProjectsDialogProps) {
  const titleId = useId();
  const bodyId = useId();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const { discovery, busy, error, result, mode } = state;

  const [checked, setChecked] = useState<string[]>(state.selectedPaths);

  // A new discovery replaces the previous selection entirely.
  useEffect(() => {
    setChecked(state.selectedPaths);
  }, [state.discovery.rootPath, state.selectedPaths]);

  useEffect(() => {
    if (!busy) cancelRef.current?.focus();
  }, [busy]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onClose();
    }
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [busy, onClose]);

  const candidates = useMemo(
    () => [...discovery.candidates].sort((left, right) => compareRelative(left, right)),
    [discovery.candidates],
  );
  const selectable = candidates.filter(
    (candidate) => candidate.eligible && !candidate.alreadyAdded,
  );
  const checkedNew = selectable.filter((candidate) => checked.includes(candidate.path));
  const allChecked = selectable.length > 0 && checkedNew.length === selectable.length;
  const confirmEnabled =
    checkedNew.length > 0 || (candidates.length > 0 && !discovery.rootAlreadySaved);
  const showsWarnings = !discovery.complete || discovery.truncated || discovery.warnings.length > 0;

  const toggle = (path: string): void => {
    setChecked((previous) =>
      previous.includes(path) ? previous.filter((entry) => entry !== path) : [...previous, path],
    );
  };

  const confirmLabel =
    mode === 'partial' ? 'Done' : checkedNew.length > 0 ? 'Import selected' : 'Save folder';

  const footer = () => {
    if (mode === 'partial') {
      return (
        <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
          Done
        </button>
      );
    }
    if (mode === 'no-results' || mode === 'linked-worktree') {
      return (
        <>
          <button type="button" className="btn btn-ghost btn-sm" ref={cancelRef} onClick={onClose}>
            Close
          </button>
          {mode === 'linked-worktree' ? (
            discovery.enclosingRepoPath ? (
              <button type="button" className="btn btn-primary btn-sm" onClick={onAddEnclosing}>
                Add {baseName(discovery.enclosingRepoPath)} and its worktree
              </button>
            ) : null
          ) : discovery.enclosingRepoPath && !discovery.complete ? (
            <button type="button" className="btn btn-primary btn-sm" onClick={onAddEnclosing}>
              Add enclosing repository
            </button>
          ) : null}
        </>
      );
    }
    return (
      <>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          ref={cancelRef}
          disabled={busy}
          onClick={() => {
            if (!busy) onClose();
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy || !confirmEnabled}
          onClick={() => {
            if (!busy) onConfirm(checked);
          }}
        >
          {busy ? 'Importing…' : confirmLabel}
        </button>
      </>
    );
  };

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (!busy) onClose();
      }}
    >
      <div
        className="modal import-projects-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        data-testid="import-projects-dialog"
        data-mode={mode}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <div>
            <h2 id={titleId}>
              {mode === 'partial'
                ? 'Import finished with problems'
                : mode === 'no-results'
                  ? `No Git repositories in ${discovery.rootName}`
                  : mode === 'linked-worktree'
                    ? 'This folder is a git worktree'
                    : `Add repositories from ${discovery.rootName}`}
            </h2>
            <p>
              <code title={discovery.rootPath}>{discovery.rootPath}</code>
            </p>
          </div>
        </header>

        <div className="import-projects-body" id={bodyId}>
          {showsWarnings ? (
            <div className="modal-note warn import-projects-warning" role="status">
              <div className="import-projects-warning-head">
                <AlertCircleIcon size={12} />
                <span>
                  {discovery.complete
                    ? 'The scan reported warnings'
                    : discovery.truncated
                      ? 'Some folders were not scanned. Add a missing repository directly.'
                      : 'The scan could not finish, so repositories may be missing'}
                </span>
              </div>
              {discovery.warnings.length > 0 ? (
                <ul className="import-projects-warnings">
                  {discovery.warnings.map((warning) => (
                    <li key={`${warning.code}:${warning.path}`}>
                      {warning.message} <code title={warning.path}>{warning.path}</code>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {mode === 'no-results' ? (
            <div className="import-projects-empty">
              <p>
                No Git repository was found at or below this folder. Nothing was added, and nothing
                on disk was changed.
              </p>
              {discovery.enclosingRepoPath ? (
                <p>
                  The folder is inside the main checkout{' '}
                  <code title={discovery.enclosingRepoPath}>{discovery.enclosingRepoPath}</code>.
                </p>
              ) : null}
            </div>
          ) : null}

          {mode === 'linked-worktree' ? (
            <div className="import-projects-empty">
              <p>
                It belongs to{' '}
                <code title={discovery.enclosingRepoPath ?? undefined}>
                  {discovery.enclosingRepoPath ?? 'another repository'}
                </code>
                . Add that repository to Nest and its worktrees appear in the tree.
              </p>
            </div>
          ) : null}

          {mode === 'partial' && result ? (
            <div className="import-projects-partial">
              <p>
                Added {result.added.length}, already registered {result.existing.length}, skipped{' '}
                {result.skipped.length}.
              </p>
              <ul className="import-projects-skipped" data-testid="import-skipped-list">
                {result.skipped.map((entry) => (
                  <li key={`${entry.reason}:${entry.path}`} data-reason={entry.reason}>
                    <code title={entry.path}>{entry.relativePath}</code>
                    <span className="import-projects-skipped-reason">{entry.reason}</span>
                    <span className="import-projects-skipped-message">{entry.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {mode === 'preview' ? (
            <>
              <p className="import-projects-summary">
                {candidates.length === 1
                  ? '1 repository found'
                  : `${candidates.length} repositories found`}
                {selectable.length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm import-projects-toggle-all"
                    disabled={busy}
                    onClick={() => setChecked(allChecked ? [] : selectable.map((c) => c.path))}
                  >
                    {allChecked ? 'Deselect all' : 'Select all'}
                  </button>
                ) : null}
              </p>

              <ul className="import-projects-list" data-testid="import-candidate-list">
                {candidates.map((candidate) => {
                  const reason = candidateReason(candidate);
                  const disabled = busy || candidate.alreadyAdded || !candidate.eligible;
                  return (
                    <li
                      className="import-projects-candidate"
                      key={candidate.path}
                      data-relative-path={candidate.relativePath}
                      data-already-added={candidate.alreadyAdded ? 'true' : 'false'}
                      data-eligible={candidate.eligible ? 'true' : 'false'}
                    >
                      <label>
                        <input
                          type="checkbox"
                          checked={checked.includes(candidate.path)}
                          disabled={disabled}
                          onChange={() => toggle(candidate.path)}
                        />
                        <span className="import-projects-candidate-label" title={candidate.path}>
                          {candidate.relativePath}
                        </span>
                      </label>
                      {candidate.alreadyAdded ? (
                        <span className="import-projects-badge">Already added</span>
                      ) : null}
                      {reason ? (
                        <span className="import-projects-badge import-projects-badge-muted">
                          {reason}
                        </span>
                      ) : null}
                      {candidate.isSubmodule ? (
                        <span className="import-projects-badge import-projects-badge-muted">
                          submodule
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>

              <p className="modal-note">
                <FolderIcon size={12} /> Confirming saves this folder as a sidebar grouping. Nothing
                is moved on disk, and cancelling writes nothing.
              </p>
            </>
          ) : null}

          {error ? (
            <p className="modal-note error" role="alert">
              {error}
            </p>
          ) : null}
        </div>

        <div className="modal-foot">{footer()}</div>
      </div>
    </div>
  );
}

/** Relative paths are ordered the way discovery orders them. */
function compareRelative(
  left: ProjectDiscoveryCandidate,
  right: ProjectDiscoveryCandidate,
): number {
  if (left.relativePath === right.relativePath) return 0;
  if (left.relativePath === '.') return -1;
  if (right.relativePath === '.') return 1;
  return left.relativePath < right.relativePath ? -1 : 1;
}
