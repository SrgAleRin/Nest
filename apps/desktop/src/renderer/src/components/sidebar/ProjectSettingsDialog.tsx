import { useEffect, useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { NestClient, Project, ProjectBaseCheck } from '@nest/shared';

export interface ProjectSettingsPatch {
  name: string;
  defaultBaseRef: string | null;
  setupScript: string | null;
}

interface ProjectSettingsDialogProps {
  project: Project;
  /**
   * Used to read the project base check on open. Optional: a caller that does
   * not pass it gets the dialog without the mismatch marker.
   */
  client?: NestClient;
  /** The save is running: the buttons say so and cannot repeat. */
  busy?: boolean;
  /** Why the last save failed, shown inside the dialog. */
  error?: string | null;
  onSave: (patch: ProjectSettingsPatch) => void;
  onCancel: () => void;
}

interface ProjectBaseMismatchProps {
  /** Result of `projects.baseCheck`; null until it arrives or when there is no client. */
  check: ProjectBaseCheck | null;
  busy?: boolean;
  /** Puts the main checkout branch into the default base ref input. */
  onUseMain: (branch: string) => void;
}

/**
 * Marker inside the "Default base ref" field when the stored base does not name
 * the branch the main checkout is on. It only draws the notice: the dialog owns
 * the input state and the lookup, so nothing is submitted from here.
 */
export function ProjectBaseMismatch({
  check,
  busy = false,
  onUseMain,
}: ProjectBaseMismatchProps): ReactElement | null {
  if (check === null || check.matches) return null;
  const mainBranch = check.mainBranch;
  const offerMain = mainBranch !== null && check.mismatchedBranches.includes(mainBranch);
  return (
    <>
      <span className="project-base-mismatch" data-testid="project-base-mismatch" role="status">
        Not based on <code>{check.defaultBaseRef ?? '—'}</code>:{' '}
        <code>{check.mismatchedBranches.join(', ')}</code>.
      </span>
      {offerMain ? (
        <button
          type="button"
          className="mini-btn"
          data-testid="project-base-use-main"
          disabled={busy}
          onClick={() => onUseMain(mainBranch)}
        >
          Use {mainBranch}
        </button>
      ) : null}
    </>
  );
}

/**
 * Edits the project row itself. Before this dialog the only way to change a
 * project's name or setup script was to create a task and open its inspector,
 * which invented a workspace just to edit a setting.
 */
export function ProjectSettingsDialog({
  project,
  client,
  busy = false,
  error = null,
  onSave,
  onCancel,
}: ProjectSettingsDialogProps) {
  const titleId = useId();
  const nameId = useId();
  const baseRefId = useId();
  const setupId = useId();
  const nameRef = useRef<HTMLInputElement | null>(null);
  const [name, setName] = useState(project.name);
  const [defaultBaseRef, setDefaultBaseRef] = useState(project.defaultBaseRef ?? '');
  const [setupScript, setSetupScript] = useState(project.setupScript ?? '');
  const [baseCheck, setBaseCheck] = useState<ProjectBaseCheck | null>(null);

  useEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
  }, []);

  // A failed check only hides the marker: the dialog stays usable, and callers
  // that do not pass a client never ask for one.
  useEffect(() => {
    if (!client) {
      setBaseCheck(null);
      return;
    }
    let cancelled = false;
    void client.invoke('projects.baseCheck', { projectId: project.id }).then(
      (result) => {
        if (!cancelled) setBaseCheck(result);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [client, project.id]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onCancel();
    }
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [busy, onCancel]);

  const trimmedName = name.trim();
  const canSave = trimmedName.length > 0 && !busy;

  function submit(): void {
    if (!canSave) return;
    onSave({
      name: trimmedName,
      defaultBaseRef: defaultBaseRef.trim() || null,
      setupScript: setupScript.trim() ? setupScript : null,
    });
  }

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (!busy) onCancel();
      }}
    >
      <form
        className="modal project-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <header className="modal-head">
          <div>
            <h2 id={titleId}>Project settings</h2>
            <p>
              Name and defaults of <code>{project.path}</code>. Existing tasks keep the base ref
              they were created from.
            </p>
          </div>
        </header>

        <label className="field" htmlFor={nameId}>
          <span>Display name</span>
          <input
            id={nameId}
            ref={nameRef}
            value={name}
            required
            disabled={busy}
            placeholder="Project name"
            onChange={(event) => setName(event.target.value)}
          />
        </label>

        <label className="field" htmlFor={baseRefId}>
          <span>Default base ref</span>
          <input
            id={baseRefId}
            value={defaultBaseRef}
            disabled={busy}
            placeholder="origin/main"
            onChange={(event) => setDefaultBaseRef(event.target.value)}
          />
          <em>New worktrees branch from this ref. Leave empty to use the resolved default.</em>
          <ProjectBaseMismatch check={baseCheck} busy={busy} onUseMain={setDefaultBaseRef} />
        </label>

        <label className="field" htmlFor={setupId}>
          <span>Setup script</span>
          <textarea
            id={setupId}
            value={setupScript}
            rows={4}
            disabled={busy}
            placeholder="pnpm install"
            onChange={(event) => setSetupScript(event.target.value)}
          />
          <em>Runs once in each new worktree. Leave empty for no setup step.</em>
        </label>

        {error ? (
          <p className="modal-note error" role="alert">
            {error}
          </p>
        ) : null}

        <div className="modal-foot">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy}
            onClick={() => {
              if (!busy) onCancel();
            }}
          >
            Cancel
          </button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={!canSave}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
}
