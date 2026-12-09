import type { GitCommit, GitStatus } from '@nest/shared';
import { isProtectedBranch } from '@nest/shared';
import type { GraphSelection } from './gitGraphSelection';
import { selectedInGraphOrder, selectionCount } from './gitGraphSelection';

/**
 * One action of the graph, and whether the current selection can run it.
 *
 * Rows, the row context menu and the `…` menu of the inspector all read the
 * same list: an action is never visible in one place and missing in another,
 * and an unavailable one always carries the sentence that explains why.
 */
export type GraphActionId =
  | 'open-commit-diff'
  | 'ask-agent'
  | 'copy-hash'
  | 'copy-message'
  | 'checkout-commit'
  | 'create-branch'
  | 'cherry-pick'
  | 'revert'
  | 'drop';

export interface GraphActionDescriptor {
  id: GraphActionId;
  label: string;
  /** What the action does, or why it cannot run; never empty. */
  hint: string;
  enabled: boolean;
  /** The concrete reason the action is unavailable; `null` when it can run. */
  disabledReason: string | null;
}

export interface GraphActionContext {
  selection: GraphSelection;
  /** The loaded graph: gives the selection its order, subjects and existence. */
  commits: readonly GitCommit[];
  /** The workspace status; `null` while it is still being read. */
  status: GitStatus | null;
  /** Merge, rebase, cherry-pick or revert in progress, when the caller knows one. */
  operation?: string | null;
  /** HEAD points at no branch, so there is no local branch to rewrite. */
  detached?: boolean;
  /** The project's base ref: dropping on it is protected like `main`. */
  baseRef?: string | null;
}

export const MULTIPLE_CHECKOUT_REASON =
  'Unavailable for multiple commits: HEAD can point to only one target';
export const MULTIPLE_BRANCH_REASON =
  'Unavailable for multiple commits: a branch needs a single starting commit';
export const MERGE_COMMIT_REASON =
  'Unavailable for a merge commit: a series replays single-parent commits only';
export const ROOT_COMMIT_REASON =
  'Unavailable for the root commit: it has no parent to rebase onto';

/**
 * The commits the selection names, in graph order, as the inspector lists them.
 * Graph order is newest first, so a child always precedes its parents.
 */
export function selectedCommits(
  selection: GraphSelection,
  commits: readonly GitCommit[],
): GitCommit[] {
  const visible = commits.map((commit) => commit.hash);
  const byHash = new Map(commits.map((commit) => [commit.hash, commit]));
  return selectedInGraphOrder(selection, visible).flatMap((hash) => {
    const commit = byHash.get(hash);
    return commit ? [commit] : [];
  });
}

/**
 * A cherry-pick replays a parent before its child, or the child's patch applies
 * to a tree it was never written for. Graph order is the opposite of that, so
 * the series starts reversed and only a commit the parent links say is out of
 * place moves. Commits the loaded page knows nothing about each other keep that
 * reversed order, which is what makes the result deterministic.
 */
export function cherryPickOrder(commits: readonly GitCommit[]): GitCommit[] {
  return orderedSeries([...commits].reverse(), 'ancestors-first');
}

/**
 * A revert undoes a child before its parent, or the parent's patch no longer
 * matches: graph order already says that, so the series only repairs a link
 * that contradicts it.
 */
export function revertOrder(commits: readonly GitCommit[]): GitCommit[] {
  return orderedSeries([...commits], 'descendants-first');
}

/** `1 commit` / `3 commits`, for an action hint that names its target. */
export function commitCountLabel(count: number): string {
  return count === 1 ? '1 commit' : `${count} commits`;
}

/**
 * One stable topological pass: a commit is taken as soon as nothing it depends
 * on is still waiting. `ancestors-first` waits for the parents of a commit,
 * `descendants-first` for its children; an unchanged case keeps the caller's
 * order, so unrelated commits never move.
 */
function orderedSeries(
  commits: GitCommit[],
  direction: 'ancestors-first' | 'descendants-first',
): GitCommit[] {
  const ordered: GitCommit[] = [];
  let remaining = commits;
  while (remaining.length > 0) {
    const waiting = new Set(remaining.map((commit) => commit.hash));
    const index = remaining.findIndex((commit) =>
      direction === 'ancestors-first'
        ? !commit.parents.some((parent) => waiting.has(parent))
        : !remaining.some((other) => other.parents.includes(commit.hash)),
    );
    if (index === -1) {
      // A graph link the page cannot resolve must not drop rows silently.
      ordered.push(...remaining);
      break;
    }
    ordered.push(remaining[index] as GitCommit);
    remaining = [...remaining.slice(0, index), ...remaining.slice(index + 1)];
  }
  return ordered;
}

/**
 * The operation a workspace is in the middle of. A conflict in the status is
 * the signal the renderer can read without another RPC: its paths stay unmerged
 * until the operation is finished or aborted.
 */
export function operationInProgress(status: GitStatus | null): string | null {
  if (status === null) return null;
  return status.files.some((file) => file.conflict) ? 'merge or rebase' : null;
}

/**
 * The single action list of the graph. Availability depends on the selection
 * size first — a multi-commit selection has no single target — and then on the
 * state of the working tree, which every checkout would rewrite and every
 * replayed patch would carry along.
 */
export function graphActions(context: GraphActionContext): GraphActionDescriptor[] {
  const count = selectionCount(context.selection);
  const operation = context.operation ?? operationInProgress(context.status);
  const commits = selectedCommits(context.selection, context.commits);
  const mergeCommit = commits.find((commit) => commit.parents.length > 1) ?? null;

  const openReason = count === 0 ? 'Select at least one commit to open its patch' : null;

  let checkoutReason: string | null = null;
  if (count === 0) checkoutReason = 'Select a commit to check out';
  else if (count > 1) checkoutReason = MULTIPLE_CHECKOUT_REASON;
  else if (operation !== null) {
    checkoutReason = `A ${operation} is in progress; finish or abort it first`;
  } else if (context.status === null) checkoutReason = 'The working tree is still being read';
  else if (context.status.files.length > 0) {
    checkoutReason = 'The working tree has uncommitted changes; commit or discard them first';
  }

  let branchReason: string | null = null;
  if (count === 0) branchReason = 'Select a commit to start the branch from';
  else if (count > 1) branchReason = MULTIPLE_BRANCH_REASON;

  // A series needs a quiet workspace for the whole run: an operation of its own
  // would queue onto an unfinished one, and a dirty tree would mix unrelated
  // edits into the replayed patches.
  let sequenceReason: string | null = null;
  if (count === 0) sequenceReason = 'Select at least one commit to replay';
  else if (operation !== null) {
    sequenceReason = `A ${operation} is in progress; finish or abort it first`;
  } else if (context.status === null) sequenceReason = 'The working tree is still being read';
  else if (context.status.files.length > 0) {
    sequenceReason = 'The working tree has uncommitted changes; commit or discard them first';
  } else if (mergeCommit !== null) {
    sequenceReason = MERGE_COMMIT_REASON;
  }

  // Asking an agent only writes to a session PTY, so it never depends on the
  // working tree, on HEAD or on a merge in progress: one commit is enough.
  const askReason = count === 0 ? 'Select at least one commit to ask about it' : null;

  // Copying reads the loaded rows and writes the clipboard, so it needs a
  // selection and nothing else: no working tree, no HEAD, no operation.
  const copyReason = count === 0 ? 'Select at least one commit to copy' : null;

  // A drop rewrites the branch ref itself, so it needs the same quiet workspace
  // as a series plus a local branch nobody shares.
  const branch = context.status?.branch ?? null;
  const detached = context.detached === true || branch === null || branch === 'HEAD';
  const rootCommit = commits.find((commit) => commit.parents.length === 0) ?? null;
  let dropReason: string | null = null;
  if (count === 0) dropReason = 'Select at least one commit to drop';
  else if (context.status === null) dropReason = 'The working tree is still being read';
  else if (operation !== null) {
    dropReason = `A ${operation} is in progress; finish or abort it first`;
  } else if (context.status.files.length > 0) {
    dropReason = 'The working tree has uncommitted changes; commit or discard them first';
  } else if (detached) {
    dropReason = 'Drop needs a local branch; HEAD is detached';
  } else if (branch !== null && isProtectedBranch(branch, context.baseRef ?? null)) {
    dropReason = `Drop is not allowed on ${branch}: it is a protected branch, so commits are never rewritten there`;
  } else if (mergeCommit !== null) {
    dropReason = MERGE_COMMIT_REASON;
  } else if (rootCommit !== null) {
    dropReason = ROOT_COMMIT_REASON;
  }

  return [
    {
      id: 'open-commit-diff',
      label: 'Open commit diff',
      hint:
        openReason ??
        (count === 1
          ? 'Open the read-only patch of this commit'
          : `Open the read-only patch of ${count} selected commits`),
      enabled: openReason === null,
      disabledReason: openReason,
    },
    {
      id: 'ask-agent',
      label: 'Ask Agent',
      hint:
        askReason ??
        (count === 1
          ? 'Ask an agent about this commit: its ref and file summary, not the patch'
          : `Ask an agent about the ${count} selected commits, in graph order`),
      enabled: askReason === null,
      disabledReason: askReason,
    },
    {
      id: 'copy-hash',
      label: count <= 1 ? 'Copy commit hash' : 'Copy commit hashes',
      hint:
        copyReason ??
        (count <= 1
          ? 'Copy the full commit hash to the clipboard'
          : `Copy ${count} commit hashes to the clipboard`),
      enabled: copyReason === null,
      disabledReason: copyReason,
    },
    {
      id: 'copy-message',
      label: count <= 1 ? 'Copy commit message' : 'Copy commit messages',
      hint:
        copyReason ??
        (count <= 1
          ? 'Copy the full commit message to the clipboard'
          : `Copy ${count} commit messages to the clipboard`),
      enabled: copyReason === null,
      disabledReason: copyReason,
    },
    {
      id: 'checkout-commit',
      label: 'Checkout commit',
      hint: checkoutReason ?? 'Detach HEAD at this commit and read its files in the workspace',
      enabled: checkoutReason === null,
      disabledReason: checkoutReason,
    },
    {
      id: 'create-branch',
      label: 'Create branch',
      hint:
        branchReason ??
        'Create a branch at this commit; the working tree changes only when you switch',
      enabled: branchReason === null,
      disabledReason: branchReason,
    },
    {
      id: 'cherry-pick',
      label: 'Cherry-pick',
      hint:
        sequenceReason ?? `Replay ${commitCountLabel(count)} here, ancestors before descendants`,
      enabled: sequenceReason === null,
      disabledReason: sequenceReason,
    },
    {
      id: 'revert',
      label: 'Revert',
      hint:
        sequenceReason ?? `Undo ${commitCountLabel(count)} with inverse commits, descendants first`,
      enabled: sequenceReason === null,
      disabledReason: sequenceReason,
    },
    {
      id: 'drop',
      label: 'Drop from current branch',
      hint:
        dropReason ??
        `Remove ${commitCountLabel(count)} from ${branch ?? 'the current branch'}; the other commits of the range are replayed`,
      enabled: dropReason === null,
      disabledReason: dropReason,
    },
  ];
}

/** The action a click may run: enabled descriptors only. */
export function runnableAction(
  actions: readonly GraphActionDescriptor[],
  id: GraphActionId,
): GraphActionDescriptor | null {
  return actions.find((action) => action.id === id && action.enabled) ?? null;
}
