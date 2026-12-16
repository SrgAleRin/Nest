import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type {
  HarnessProfile,
  NestClient,
  NewSessionDefault,
  Project,
  ProjectBaseCheck,
  TaskProgressStep,
} from '@nest/shared';
import { Button } from '@nest/ui';
import type { TaskPreview } from '@nest/shared';
import {
  STEP_LABELS,
  baseRefLabel,
  blockedReason,
  defaultHarnessId,
  parentDirOf,
  parentDirSourceLabel,
} from '../newTask';
import { errorMessage } from '../utils';

export type NewTaskLocation = 'worktree' | 'checkout';

/**
 * Tells the user that the project default base ref is not the branch the main
 * checkout is on. The notice is informational: the base branch field keeps
 * submitting whatever the user sees in it.
 */
export function NewTaskBaseMismatch({
  check,
}: {
  /** Result of `projects.baseCheck`; null until it arrives. */
  check: ProjectBaseCheck | null;
}): ReactElement | null {
  if (check === null || check.matches || check.mainBranch === null) return null;
  return (
    <em className="project-base-mismatch" data-testid="new-task-base-mismatch" role="status">
      Project default <code>{check.defaultBaseRef ?? '—'}</code> differs from the main checkout
      branch <code>{check.mainBranch}</code>.
    </em>
  );
}

export interface NewTaskSubmission {
  location: NewTaskLocation;
  title?: string;
  /** Empty means the project default; core resolves the effective ref either way. */
  baseRef?: string;
  /** Explicit parent directory override; omitted uses core's default (sibling/settings/env). */
  parentDir?: string;
  /** Explicit worktree folder name; independent of branch. */
  folderName?: string;
  /** Explicit new git branch name; independent of folderName. */
  branch?: string;
  /** Create the worktree on an existing local branch instead of a new one. */
  reuseBranch?: boolean;
  setupScript?: string | null;
  harnessId?: string;
  /** `Create & start` starts the chosen profile right after the task exists. */
  start: boolean;
}

interface NewTaskDialogProps {
  client: NestClient;
  project: Project;
  /** Profiles the settings do not hide; the picker never shows disabled ones. */
  harnesses: HarnessProfile[];
  newSessionDefault: NewSessionDefault;
  /** A creation is running for this dialog. */
  busy: boolean;
  /** Current creation step, pushed from the core progress events. */
  step: TaskProgressStep | null;
  /** Non-fatal problem of the current step, e.g. a stale base after a failed fetch. */
  warning?: string | null;
  error: string | null;
  /** Set when the task exists but the harness did not start: retry start only. */
  retryStart: { taskId: string; harnessId: string } | null;
  onCreate: (submission: NewTaskSubmission) => void;
  /** Aborts the running creation and closes the dialog. */
  onCancel: () => void;
  /** Hides the dialog; a running creation keeps going. */
  onClose: () => void;
  onRetryStart: () => void;
  /**
   * Branch to start from, e.g. from `New task from <branch>` in the inspector.
   * It seeds the base-ref field once, when the dialog opens, and is then an
   * ordinary editable value: nothing else changes.
   */
  initialBaseRef?: string | null;
}

export function NewTaskDialog({
  client,
  project,
  harnesses,
  newSessionDefault,
  busy,
  step,
  warning = null,
  error,
  retryStart,
  initialBaseRef = null,
  onCreate,
  onCancel,
  onClose,
  onRetryStart,
}: NewTaskDialogProps) {
  const [location, setLocation] = useState<NewTaskLocation>('worktree');
  const [title, setTitle] = useState('');
  const [baseRef, setBaseRef] = useState(initialBaseRef ?? '');
  // Empty means "let core decide": the placeholder and the preview show the
  // effective value, and neither field is overwritten by an arriving preview.
  const [parentDir, setParentDir] = useState('');
  const [folderName, setFolderName] = useState('');
  const [branch, setBranch] = useState('');
  // `existing` puts the worktree on a branch git already knows: the dialog then
  // hides the base-ref field and the preview validates the branch as a reuse.
  const [branchMode, setBranchMode] = useState<'new' | 'existing'>('new');
  const [browsingParent, setBrowsingParent] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [setupScript, setSetupScript] = useState(project.setupScript ?? '');
  const seededBase = useRef(false);
  const [harnessId, setHarnessId] = useState(() => defaultHarnessId(harnesses, newSessionDefault));
  const [preview, setPreview] = useState<TaskPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [baseCheck, setBaseCheck] = useState<ProjectBaseCheck | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Escape closes the dialog in both states: while a creation runs, closing
  // only hides the dialog and the row in the tree keeps reporting progress.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      onClose();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  // The base ref can arrive with the dialog (a branch was inspected first) or
  // right after it mounts; seed it once and never overwrite the user's edit.
  useEffect(() => {
    if (seededBase.current) return;
    seededBase.current = true;
    if (initialBaseRef) setBaseRef(initialBaseRef);
  }, [initialBaseRef]);

  // A profile can disappear (settings changed) while the dialog is open.
  useEffect(() => {
    if (harnessId && harnesses.some((harness) => harness.id === harnessId)) return;
    setHarnessId(defaultHarnessId(harnesses, newSessionDefault));
  }, [harnessId, harnesses, newSessionDefault]);

  // Whether the project default base ref still names the branch the main
  // checkout is on. A failed check only hides the notice.
  useEffect(() => {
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

  // The effective branch, path and base come from core, so the dialog never
  // guesses what `tasks.create` will do (slug collisions included). The three
  // overrides are sent only when they are non-empty, so clearing a field hands
  // that decision straight back to core.
  useEffect(() => {
    if (location !== 'worktree') {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void client
        .invoke('tasks.preview', {
          projectId: project.id,
          ...(title.trim() ? { title: title.trim() } : {}),
          ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
          ...(parentDir.trim() ? { parentDir: parentDir.trim() } : {}),
          ...(folderName.trim() ? { folderName: folderName.trim() } : {}),
          ...(branch.trim() ? { branch: branch.trim() } : {}),
          reuseBranch: branchMode === 'existing',
        })
        .then((result) => {
          if (cancelled) return;
          setPreview(result);
          setPreviewError(null);
        })
        .catch((cause) => {
          if (cancelled) return;
          setPreview(null);
          setPreviewError(errorMessage(cause));
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [client, project.id, location, title, baseRef, parentDir, folderName, branch, branchMode]);

  /** Native folder picker; the seed is the override, the preview or the project's parent. */
  const browseParent = async () => {
    const seed = parentDir.trim() || preview?.parentDir || parentDirOf(project.path);
    setBrowsingParent(true);
    setBrowseError(null);
    try {
      const picked = await client.invoke('dialog.pickDirectory', seed ? { defaultPath: seed } : {});
      if (picked) setParentDir(picked);
    } catch (cause) {
      setBrowseError(errorMessage(cause));
    } finally {
      setBrowsingParent(false);
    }
  };

  const worktree = location === 'worktree';
  const reuseBranch = branchMode === 'existing';
  const blocked = worktree ? blockedReason(preview, previewError, title, reuseBranch) : null;
  const startDisabled = busy || blocked !== null || !harnessId;
  // In `new` mode a name git already knows is not an error: the dialog offers
  // the existing branch instead, or says who holds it when it is checked out.
  const branchNotice =
    worktree &&
    !reuseBranch &&
    preview?.branch !== null &&
    preview?.branchExists === true &&
    preview.branchAvailable === false
      ? preview.branchInUse === true
        ? `Branch "${preview.branch}" is already checked out in ${
            preview.branchWorktreePath ?? 'another worktree'
          }.`
        : `Branch "${preview.branch}" already exists.`
      : null;
  const offerReuse = branchNotice !== null && preview !== null && preview.branchInUse !== true;

  const worktreeSubmission = (start: boolean): NewTaskSubmission => ({
    location: 'worktree',
    title: title.trim(),
    ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
    ...(parentDir.trim() ? { parentDir: parentDir.trim() } : {}),
    ...(folderName.trim() ? { folderName: folderName.trim() } : {}),
    ...(branch.trim() ? { branch: branch.trim() } : {}),
    ...(reuseBranch ? { reuseBranch: true } : {}),
    setupScript: setupScript.trim() ? setupScript.trim() : null,
    ...(harnessId ? { harnessId } : {}),
    start,
  });

  const submit = () => {
    if (busy) return;
    if (!worktree) {
      onCreate({ location: 'checkout', start: false });
      return;
    }
    if (startDisabled) return;
    // Enter and the highlighted button both mean "create and start".
    onCreate(worktreeSubmission(true));
  };

  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <form
        className="modal modal-new-task"
        aria-busy={busy}
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <header className="modal-head">
          <div>
            <h2>New task</h2>
            <p>
              {worktree ? (
                <>
                  Isolated worktree and branch from <code>{project.name}</code>
                </>
              ) : (
                <>
                  Opens the main checkout of <code>{project.name}</code> — no worktree, no branch
                </>
              )}
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        <div className="choice-row" role="radiogroup" aria-label="Task location">
          <label className={`choice ${worktree ? 'active' : ''}`}>
            <input
              type="radio"
              name="location"
              checked={worktree}
              onChange={() => setLocation('worktree')}
            />
            <strong>New worktree</strong>
            <span>Isolated branch for risky work</span>
          </label>
          <label className={`choice ${!worktree ? 'active' : ''}`}>
            <input
              type="radio"
              name="location"
              checked={!worktree}
              onChange={() => setLocation('checkout')}
            />
            <strong>Main checkout</strong>
            <span>Project root, current branch</span>
          </label>
        </div>

        <dl className="task-facts">
          <div>
            <dt>Project</dt>
            <dd>{project.name}</dd>
          </div>
          <div>
            <dt>Location</dt>
            <dd>{worktree ? 'new worktree' : 'main checkout'}</dd>
          </div>
          <div>
            <dt>Branch</dt>
            <dd data-testid="preview-branch">
              <code>{worktree ? (preview?.branch ?? '—') : 'current branch'}</code>
            </dd>
          </div>
          <div>
            <dt>Folder</dt>
            <dd data-testid="preview-folder">
              <code>{worktree ? (preview?.folderName ?? '—') : 'project folder'}</code>
            </dd>
          </div>
          <div>
            <dt>Path</dt>
            <dd
              data-testid="preview-path"
              title={worktree ? (preview?.workspacePath ?? '') : project.path}
            >
              {worktree ? (preview?.workspacePath ?? '—') : project.path}
            </dd>
          </div>
          <div>
            <dt>Base</dt>
            <dd data-testid="preview-base">
              {worktree ? (
                <code>{baseRefLabel(preview)}</code>
              ) : (
                <code>current branch · main checkout is never branched</code>
              )}
            </dd>
          </div>
        </dl>

        {worktree ? (
          <>
            <label className="field">
              <span>Title</span>
              <input
                ref={inputRef}
                aria-label="Title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="Fix terminal reconnect"
                maxLength={200}
              />
            </label>

            {reuseBranch ? null : (
              <label className="field">
                <span>
                  Base branch <em>optional</em>
                </span>
                <input
                  aria-label="Base branch"
                  value={baseRef}
                  onChange={(event) => setBaseRef(event.target.value)}
                  placeholder={`project default: ${project.defaultBaseRef ?? 'current branch'}`}
                  maxLength={250}
                />
                <NewTaskBaseMismatch check={baseCheck} />
              </label>
            )}

            <div className="field">
              <span>
                Worktree location{' '}
                <em>
                  {preview ? parentDirSourceLabel(preview.parentDirSource) : 'next to repository'}
                </em>
              </span>
              <div className="field-input-row">
                <input
                  aria-label="Worktree location"
                  data-testid="input-parent-dir"
                  value={parentDir}
                  onChange={(event) => setParentDir(event.target.value)}
                  placeholder={preview?.parentDir ?? parentDirOf(project.path)}
                  spellCheck={false}
                  maxLength={2000}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={browsingParent}
                  onClick={() => void browseParent()}
                >
                  Browse…
                </Button>
                {parentDir.trim() ? (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setParentDir('')}>
                    Reset
                  </Button>
                ) : null}
              </div>
              {browseError ? <small className="field-error">{browseError}</small> : null}
              <small className="field-hint">
                Leave it empty to keep the default parent folder.
              </small>
            </div>

            <div className="choice-row" role="radiogroup" aria-label="Branch mode">
              <label className={`choice ${!reuseBranch ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="branchMode"
                  checked={!reuseBranch}
                  onChange={() => setBranchMode('new')}
                />
                <strong>New branch</strong>
                <span>Created from the default branch</span>
              </label>
              <label className={`choice ${reuseBranch ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="branchMode"
                  checked={reuseBranch}
                  onChange={() => setBranchMode('existing')}
                />
                <strong>Existing branch</strong>
                <span>Worktree on a branch you already have</span>
              </label>
            </div>

            <div className="field-row">
              <label className="field">
                <span>Folder name</span>
                <input
                  aria-label="Folder name"
                  data-testid="input-folder-name"
                  value={folderName}
                  onChange={(event) => setFolderName(event.target.value)}
                  placeholder={preview?.folderName ?? 'auto from title'}
                  spellCheck={false}
                  maxLength={200}
                />
                {preview && !preview.workspacePathAvailable && preview.workspacePathError ? (
                  <small className="field-error">{preview.workspacePathError}</small>
                ) : (
                  <small className="field-hint">Directory name on disk.</small>
                )}
              </label>

              <label className="field">
                <span>Branch name</span>
                <input
                  aria-label="Branch name"
                  data-testid="input-branch-name"
                  value={branch}
                  onChange={(event) => setBranch(event.target.value)}
                  placeholder={
                    reuseBranch ? 'existing branch name' : (preview?.branch ?? 'nest/task-name')
                  }
                  spellCheck={false}
                  maxLength={250}
                />
                {reuseBranch ? (
                  preview && !preview.branchAvailable && preview.branchError ? (
                    <small className="field-error">{preview.branchError}</small>
                  ) : (
                    <small className="field-hint">
                      Existing local branch, checked out by no one.
                    </small>
                  )
                ) : preview && !preview.branchAvailable && preview.branchError ? (
                  <small className="field-error">{preview.branchError}</small>
                ) : (
                  <small className="field-hint">New git branch.</small>
                )}
              </label>
            </div>

            {branchNotice ? (
              <p className="modal-note">
                {branchNotice}
                {offerReuse ? (
                  <>
                    {' '}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setBranchMode('existing')}
                    >
                      Use existing branch
                    </Button>
                  </>
                ) : null}
              </p>
            ) : null}

            <label className="field">
              <span>Agent</span>
              <select
                aria-label="Agent"
                value={harnessId ?? ''}
                onChange={(event) => setHarnessId(event.target.value)}
              >
                {harnesses.length === 0 ? <option value="">No profiles enabled</option> : null}
                {harnesses.map((harness) => (
                  <option key={harness.id} value={harness.id} disabled={!harness.available}>
                    {harness.label}
                    {harness.available ? '' : ' (not installed)'}
                  </option>
                ))}
              </select>
              <small className="field-hint">
                Used by <strong>Create &amp; start</strong>. Nest only passes the profile id; the
                command comes from the harness registry.
              </small>
            </label>

            <label className="field">
              <span>
                Setup script <em>optional</em>
              </span>
              <input
                aria-label="Setup script"
                value={setupScript}
                onChange={(event) => setSetupScript(event.target.value)}
                placeholder="pnpm install"
                maxLength={2000}
              />
              <small className="field-hint">
                Runs in the new worktree after it is created and is remembered for this project.
                <code>.env</code> and <code>.env.local</code> are copied only when “Copy .env files”
                is enabled in Settings.
              </small>
            </label>
          </>
        ) : (
          <p className="field-hint">
            The main checkout is shared: sessions here see your working tree as it is. Use a
            worktree when an agent may break something.
          </p>
        )}

        {blocked && !busy ? <p className="modal-note warn">{blocked}</p> : null}
        {warning ? <p className="modal-note warn">{warning}</p> : null}
        {error ? <p className="modal-note error">{error}</p> : null}

        {busy ? (
          <>
            <div className="field-input-row">
              <span className="task-spinner" aria-hidden="true" />
              <span className="modal-step">{step ? STEP_LABELS[step] : 'Starting…'}</span>
            </div>
            <p className="modal-note">
              Creating keeps running after you close this window — watch the row in the tree.
            </p>
          </>
        ) : null}

        <footer className="modal-foot">
          {busy ? (
            <>
              <Button type="button" variant="primary" onClick={onClose}>
                Run in background
              </Button>
              <Button type="button" variant="ghost" onClick={onCancel}>
                Cancel creation
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="ghost" onClick={onClose}>
                Close
              </Button>
              {retryStart ? (
                <Button type="button" variant="primary" onClick={onRetryStart}>
                  Retry start
                </Button>
              ) : worktree ? (
                <>
                  <Button
                    type="button"
                    disabled={busy || blocked !== null}
                    onClick={() => onCreate(worktreeSubmission(false))}
                  >
                    Create task
                  </Button>
                  <Button type="button" variant="primary" disabled={startDisabled} onClick={submit}>
                    Create &amp; start
                  </Button>
                </>
              ) : (
                <Button type="button" variant="primary" onClick={submit}>
                  Open checkout
                </Button>
              )}
            </>
          )}
        </footer>
      </form>
    </div>
  );
}
