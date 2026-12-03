import type { GitCommit, GitStatus } from '@nest/shared';
import type { GraphSelection } from './gitGraphSelection';
import { selectedInGraphOrder, selectionCount } from './gitGraphSelection';

/**
 * One action of the graph, and whether the current selection can run it.
 *
 * Rows, the row context menu and the `…` menu of the inspector all read the
 * same list: an action is never visible in one place and missing in another,
 * and an unavailable one always carries the sentence that explains why.
 */
export type GraphActionId = 'open-commit-diff' | 'ask-agent' | 'checkout-commit' | 'create-branch';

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
}

export const MULTIPLE_CHECKOUT_REASON =
  'Unavailable for multiple commits: HEAD can point to only one target';
export const MULTIPLE_BRANCH_REASON =
  'Unavailable for multiple commits: a branch needs a single starting commit';

/** The commits the selection names, in graph order, as the inspector lists them. */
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
 * state of the working tree, which every checkout would rewrite.
 */
export function graphActions(context: GraphActionContext): GraphActionDescriptor[] {
  const count = selectionCount(context.selection);
  const operation = context.operation ?? operationInProgress(context.status);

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

  // Asking an agent only writes to a session PTY, so it never depends on the
  // working tree, on HEAD or on a merge in progress: one commit is enough.
  const askReason = count === 0 ? 'Select at least one commit to ask about it' : null;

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
  ];
}

/** The action a click may run: enabled descriptors only. */
export function runnableAction(
  actions: readonly GraphActionDescriptor[],
  id: GraphActionId,
): GraphActionDescriptor | null {
  return actions.find((action) => action.id === id && action.enabled) ?? null;
}
