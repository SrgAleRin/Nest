import type {
  HarnessProfile,
  NewSessionDefault,
  TaskPreview,
  TaskProgressStep,
} from '@nest/shared';

/** Shown in the dialog footer and in the pending row of the tree. */
export const STEP_LABELS: Record<TaskProgressStep, string> = {
  fetch: 'Fetching remotes…',
  worktree: 'Creating worktree…',
  setup: 'Copying env and running setup…',
};

/**
 * Profile the dialog preselects. `ask` shows the first *available* profile
 * instead of an empty list, and a specific default that is hidden or missing on
 * this machine falls back the same way.
 */
export function defaultHarnessId(
  harnesses: HarnessProfile[],
  preference: NewSessionDefault,
): string | null {
  const available = harnesses.filter((harness) => harness.available);
  if (preference !== 'ask') {
    const chosen = available.find((harness) => harness.id === preference);
    if (chosen) return chosen.id;
  }
  return (available[0] ?? harnesses[0])?.id ?? null;
}

const BASE_SOURCE_LABELS: Record<TaskPreview['baseSource'], string> = {
  explicit: 'from this dialog',
  project: 'project default',
  current: 'current branch (no project default)',
};

const PARENT_SOURCE_LABELS: Record<TaskPreview['parentDirSource'], string> = {
  explicit: 'custom folder',
  settings: 'from settings',
  env: 'from environment',
  sibling: 'next to repository',
};

/** `custom folder`, `from settings`, `from environment` or `next to repository`. */
export function parentDirSourceLabel(source: TaskPreview['parentDirSource']): string {
  return PARENT_SOURCE_LABELS[source];
}

/** `origin/main · project default`, or a dash while nothing is known yet. */
export function baseRefLabel(preview: TaskPreview | null): string {
  if (!preview?.baseRef) return '—';
  return `${preview.baseRef} · ${BASE_SOURCE_LABELS[preview.baseSource]}`;
}

/**
 * Why the worktree cannot be created yet, or null when it can. The dialog
 * disables both submit buttons while this returns a message.
 *
 * With `reuseBranch` the worktree lands on an existing local branch, so that
 * branch carries its own history and the base-ref checks do not apply: the
 * branch has to exist and must not be checked out elsewhere already. Without
 * it a name that git already knows only means the user has to pick another
 * name (or switch to reuse), so it does not block the dialog either.
 */
export function blockedReason(
  preview: TaskPreview | null,
  previewError: string | null,
  title: string,
  reuseBranch = false,
): string | null {
  if (title.trim().length === 0) return 'Give the task a title first';
  if (previewError) return previewError;
  if (!preview) return null;
  if (reuseBranch) {
    if (preview.branchExists === false) {
      return preview.branchError ?? 'Branch does not exist';
    }
    if (preview.branchInUse === true) {
      return preview.branchError ?? 'Branch is already checked out in another worktree or task';
    }
    if (!preview.workspacePathAvailable) {
      return preview.workspacePathError ?? 'Worktree path is not available';
    }
    return null;
  }
  if (!preview.baseRef) return 'No base branch: check out a branch in the project first';
  if (!preview.baseAvailable) return `Base branch ${preview.baseRef} does not exist`;
  if (!preview.workspacePathAvailable) {
    return preview.workspacePathError ?? 'Worktree path is not available';
  }
  // An existing branch is offered as reuse in the dialog, not as an error.
  if (!preview.branchAvailable && preview.branchExists !== true) {
    return preview.branchError ?? 'Branch name is not available';
  }
  return null;
}

/**
 * Directory one level above `filePath` as pure string manipulation: the
 * renderer seeds the folder picker with it and never imports `node:path`.
 * Trailing separators are ignored, and a drive root keeps its separator
 * (`C:\repo` becomes `C:\`).
 */
export function parentDirOf(filePath: string): string {
  const value = filePath.trim();
  const trimmed = value.replace(/[\\/]+$/, '');
  if (trimmed.length === 0) return value;
  const separator = value.slice(trimmed.length, trimmed.length + 1);
  // A bare drive root has no parent above it; keep it usable as a default path.
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}${separator || '\\'}`;
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (cut < 0) return trimmed;
  const parent = trimmed.slice(0, cut);
  if (parent.length === 0) return trimmed.slice(0, 1);
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}${trimmed.slice(cut, cut + 1)}`;
  return parent;
}

/**
 * Focus rule of the dialog: the new task is selected only when the user has not
 * changed the selected task since submitting. Otherwise their current task
 * stays where it is.
 */
export function taskToSelect(
  selectedNow: string | null,
  selectedAtSubmit: string | null,
  newTaskId: string,
): string {
  return selectedNow === selectedAtSubmit ? newTaskId : (selectedNow ?? newTaskId);
}

/**
 * A task whose worktree was created but whose harness did not start. The retry
 * reuses the task: creating a second worktree for the same attempt is exactly
 * what this state exists to prevent.
 */
export interface StartFailure {
  harnessId: string;
  message: string;
}

/** `Claude Code did not start: …`, addressed to the user. */
export function startFailureMessage(harnessId: string, reason: string): string {
  return `${harnessId} did not start: ${reason}`;
}
