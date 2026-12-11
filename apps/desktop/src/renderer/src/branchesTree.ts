import type { GitBranch, GitStatus } from '@nest/shared';
import { isProtectedBranch } from '@nest/shared';
import type { ConfirmRequest } from './confirm';

/** How the panel lays branches out: nested by `/`, or one flat list. */
export type BranchViewMode = 'tree' | 'list';

/** What the panel sorts by. The current branch is always first either way. */
export type BranchSortMode = 'recent' | 'name';

export interface BranchTreeLeaf {
  kind: 'branch';
  /** Last segment of the branch name, which the row shows. */
  name: string;
  /** Whole branch name: the key every git action and every row identity uses. */
  fullName: string;
  branch: GitBranch;
}

export interface BranchTreeFolder {
  kind: 'folder';
  /** One or more segments, joined with `/` when single-child chains collapse. */
  name: string;
  path: string;
  children: BranchTreeNode[];
  /** Branches below this folder, for the collapsed summary. */
  branchCount: number;
  /** A branch below this folder is the checked out one. */
  containsCurrent: boolean;
}

export type BranchTreeNode = BranchTreeFolder | BranchTreeLeaf;

/**
 * One collator for the whole panel: `localeCompare` builds a collator per call,
 * which is the expensive part of sorting a long branch list.
 */
const BRANCH_NAME_COLLATOR = new Intl.Collator();

/** Epoch milliseconds of a branch tip; an unreadable date never reorders rows. */
function committedAtValue(branch: GitBranch): number {
  const value = Date.parse(branch.committedAt);
  return Number.isNaN(value) ? 0 : value;
}

/**
 * The branch order of the panel: the current branch first, then the chosen
 * mode, and always by name as the last word so the list never jitters between
 * two branches that share a tip time.
 */
function compareBranches(mode: BranchSortMode): (a: GitBranch, b: GitBranch) => number {
  return (a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    if (mode === 'recent') {
      const byDate = committedAtValue(b) - committedAtValue(a);
      if (byDate !== 0) return byDate;
    }
    return BRANCH_NAME_COLLATOR.compare(a.name, b.name);
  };
}

/** The quick filter above the panel: an empty query keeps every branch. */
export function filterBranches(branches: readonly GitBranch[], query: string): GitBranch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...branches];
  return branches.filter(
    (branch) =>
      branch.name.toLowerCase().includes(needle) ||
      (branch.upstream ?? '').toLowerCase().includes(needle) ||
      branch.subject.toLowerCase().includes(needle),
  );
}

/** A sorted copy: the caller's list is what the panel keeps between renders. */
export function sortBranches(branches: readonly GitBranch[], mode: BranchSortMode): GitBranch[] {
  return [...branches].sort(compareBranches(mode));
}

interface FolderBuilder {
  name: string;
  path: string;
  folders: Map<string, FolderBuilder>;
  leaves: BranchTreeLeaf[];
}

function createFolder(name: string, parentPath: string): FolderBuilder {
  return {
    name,
    path: parentPath ? `${parentPath}/${name}` : name,
    folders: new Map(),
    leaves: [],
  };
}

function countBranches(nodes: readonly BranchTreeNode[]): number {
  let total = 0;
  for (const node of nodes) {
    total += node.kind === 'branch' ? 1 : node.branchCount;
  }
  return total;
}

function containsCurrentBranch(nodes: readonly BranchTreeNode[]): boolean {
  return nodes.some((node) =>
    node.kind === 'branch' ? node.branch.current : node.containsCurrent,
  );
}

/**
 * Turns flat branch names into a tree split on `/`. Folders come before
 * branches at every level, and folders are alphabetical regardless of the sort
 * mode: only the branches inside them follow `sortMode`. A folder chain with a
 * single folder child collapses into one row (`feat/auth`), like the file tree.
 */
export function buildBranchTree(
  branches: readonly GitBranch[],
  sortMode: BranchSortMode = 'name',
): BranchTreeNode[] {
  const root = createFolder('', '');

  for (const branch of branches) {
    const segments = branch.name.split('/').filter(Boolean);
    const leafName = segments[segments.length - 1];
    if (!leafName) continue;
    let folder = root;
    for (const segment of segments.slice(0, -1)) {
      let next = folder.folders.get(segment);
      if (!next) {
        next = createFolder(segment, folder.path);
        folder.folders.set(segment, next);
      }
      folder = next;
    }
    folder.leaves.push({ kind: 'branch', name: leafName, fullName: branch.name, branch });
  }

  const compare = compareBranches(sortMode);

  const toNodes = (folder: FolderBuilder): BranchTreeNode[] => {
    const folders = [...folder.folders.values()]
      .map((child): BranchTreeFolder => {
        const children = toNodes(child);
        return {
          kind: 'folder',
          name: child.name,
          path: child.path,
          children,
          branchCount: countBranches(children),
          containsCurrent: containsCurrentBranch(children),
        };
      })
      .sort((a, b) => BRANCH_NAME_COLLATOR.compare(a.name, b.name));
    const leaves = [...folder.leaves].sort((a, b) => compare(a.branch, b.branch));
    return compactChains([...folders, ...leaves]);
  };

  return toNodes(root);
}

function compactChains(nodes: readonly BranchTreeNode[]): BranchTreeNode[] {
  return nodes.map((node) => {
    if (node.kind !== 'folder') return node;
    const children = compactChains(node.children);
    let current: BranchTreeFolder = { ...node, children };

    while (current.children.length === 1 && current.children[0]?.kind === 'folder') {
      const only = current.children[0];
      current = {
        kind: 'folder',
        name: `${current.name}/${only.name}`,
        path: only.path,
        children: only.children,
        branchCount: only.branchCount,
        containsCurrent: only.containsCurrent,
      };
    }

    return current;
  });
}

/** Every folder path of a tree in tree order, for `Expand all` / `Collapse all`. */
export function collectFolderPaths(nodes: readonly BranchTreeNode[]): string[] {
  const paths: string[] = [];
  const walk = (list: readonly BranchTreeNode[]): void => {
    for (const node of list) {
      if (node.kind === 'branch') continue;
      paths.push(node.path);
      walk(node.children);
    }
  };
  walk(nodes);
  return paths;
}

/**
 * The right-panel store keeps collapsed folders as a sorted, unique array
 * because a `Set` is not a stable `useSyncExternalStore` snapshot. These two
 * helpers are the only place the panel crosses between that array and the
 * `ReadonlySet` the tree walks: read with `collapsedArrayToSet`, write back with
 * `collapsedSetToArray`.
 */
export function collapsedArrayToSet(keys: readonly string[]): ReadonlySet<string> {
  return new Set(keys);
}

/** A sorted, unique copy of the folder keys; safe as a store snapshot value. */
export function collapsedSetToArray(keys: ReadonlySet<string>): string[] {
  return [...new Set(keys)].sort();
}

export type BranchActionId =
  'checkout' | 'rebase' | 'merge' | 'compare' | 'inspect-graph' | 'copy-name' | 'delete';

/**
 * One action of a branch row, and whether the current workspace can run it.
 * The row menu and the branch detail both read this list, so an action is never
 * offered in one place and missing in another, and an unavailable one always
 * carries the sentence that explains why.
 */
export interface BranchActionDescriptor {
  id: BranchActionId;
  label: string;
  /** What the action does, or why it cannot run; never empty. */
  hint: string;
  enabled: boolean;
  /** The concrete reason the action is unavailable; `null` when it can run. */
  disabledReason: string | null;
  /** Destructive actions start the focus on Cancel. */
  destructive?: boolean;
}

export interface BranchActionContext {
  /** The workspace status; `null` while it is still being read. */
  status: GitStatus | null;
  /** Current local branch; `null` in a detached HEAD. */
  currentBranch: string | null;
  detached: boolean;
  /** Merge, rebase, cherry-pick or revert in progress, when the caller knows one. */
  operation: string | null;
  /** The project's base ref: deleting it is protected like `main`. */
  baseRef: string | null;
}

/**
 * Every action a branch offers, in menu order. The first disabled reason wins:
 * the most fundamental obstacle is the one the user can act on.
 */
export function branchActions(
  branch: GitBranch,
  context: BranchActionContext,
): BranchActionDescriptor[] {
  const operationReason =
    context.operation === null
      ? null
      : `A ${context.operation} is in progress; finish or abort it first`;
  const worktreeReason =
    branch.worktreePath === null ? null : `Checked out in ${branch.worktreePath}`;
  const detachedReason =
    context.detached || !context.currentBranch
      ? 'Switch to a local branch first (HEAD is detached)'
      : null;
  const dirtyReason =
    context.status === null
      ? 'Git status is still loading'
      : context.status.files.length > 0
        ? 'Working tree has uncommitted changes; commit or discard them first'
        : null;
  const currentBranch = context.currentBranch ?? 'the current branch';

  const checkoutReason = branch.current
    ? 'Already checked out'
    : (worktreeReason ?? operationReason);
  const rebaseReason = branch.current
    ? 'Cannot rebase a branch onto itself'
    : (detachedReason ?? operationReason ?? dirtyReason);
  const mergeReason = branch.current
    ? 'Cannot merge a branch into itself'
    : (detachedReason ?? operationReason ?? dirtyReason);
  const compareReason = branch.current ? 'Already comparing with the current branch' : null;
  const deleteReason = branch.current
    ? 'Cannot delete the currently checked out branch'
    : (worktreeReason ??
      (isProtectedBranch(branch.name, context.baseRef)
        ? `Cannot delete protected branch ${branch.name}`
        : null));

  const actions: BranchActionDescriptor[] = [
    {
      id: 'checkout',
      label: 'Checkout',
      hint: checkoutReason ?? `Switch the workspace to ${branch.name}`,
      enabled: checkoutReason === null,
      disabledReason: checkoutReason,
    },
    {
      id: 'rebase',
      label: 'Rebase onto',
      hint:
        rebaseReason ??
        `Replay the commits of ${currentBranch} on top of ${branch.name}, rewriting ${currentBranch}`,
      enabled: rebaseReason === null,
      disabledReason: rebaseReason,
    },
    {
      id: 'merge',
      label: 'Merge into current',
      hint: mergeReason ?? `Merge ${branch.name} into ${currentBranch}`,
      enabled: mergeReason === null,
      disabledReason: mergeReason,
    },
    {
      id: 'compare',
      label: 'Compare with current',
      hint: compareReason ?? `Diff ${branch.name} against ${currentBranch}`,
      enabled: compareReason === null,
      disabledReason: compareReason,
    },
    {
      id: 'inspect-graph',
      label: 'Inspect in Graph',
      hint: `Show ${branch.name} in the commit graph`,
      enabled: true,
      disabledReason: null,
    },
    {
      id: 'copy-name',
      label: 'Copy branch name',
      hint: `Copy ${branch.name} to the clipboard`,
      enabled: true,
      disabledReason: null,
    },
  ];

  // A remote branch has no local ref to delete: git deletes it on the server.
  if (!branch.remote) {
    actions.push({
      id: 'delete',
      label: 'Delete branch',
      hint: deleteReason ?? `Delete the local branch ${branch.name}`,
      enabled: deleteReason === null,
      disabledReason: deleteReason,
      destructive: true,
    });
  }

  return actions;
}

/** A rebase rewrites history, so the confirmation says what the rewrite costs. */
export function rebaseBranchConfirmation(input: {
  currentBranch: string;
  onto: string;
  baseRef?: string | null;
}): ConfirmRequest {
  const protectedBranch = isProtectedBranch(input.currentBranch, input.baseRef ?? null);
  const body = [
    `Replays every commit of ${input.currentBranch} that ${input.onto} does not have, on top of ${input.onto}.`,
    `${input.currentBranch} then has new commit ids, so anything that already has the old history sees a divergence.`,
    'A conflict stops the rebase with its state in the git directory; continue or abort it from the panel.',
  ];
  if (protectedBranch) {
    body.push(
      `Warning: ${input.currentBranch} is a protected branch, and rewriting the history of a shared branch may require a force push.`,
    );
  }
  return {
    title: `Rebase ${input.currentBranch} onto ${input.onto}?`,
    body,
    acceptLabel: 'Rebase',
    destructive: protectedBranch,
  };
}

/** A merge adds one commit to the current branch; nothing is rewritten. */
export function mergeBranchConfirmation(input: {
  currentBranch: string;
  branch: string;
}): ConfirmRequest {
  return {
    title: `Merge ${input.branch} into ${input.currentBranch}?`,
    body: [
      `Merges ${input.branch} into ${input.currentBranch} and keeps both histories.`,
      'A conflict stops the merge with its state in the git directory; resolve it, then continue or abort from the panel.',
    ],
    acceptLabel: 'Merge',
    destructive: false,
  };
}

/**
 * A plain delete only works on a branch git considers merged; `force` is the
 * separate answer for a branch whose commits exist nowhere else.
 */
export function deleteBranchConfirmation(input: {
  branch: string;
  force: boolean;
}): ConfirmRequest {
  if (input.force) {
    return {
      title: `Force delete unmerged branch ${input.branch}?`,
      body: [
        `Deletes the local branch ${input.branch} even though git does not see it as merged.`,
        `Commits that exist only on ${input.branch} become unreachable and are removed by the next garbage collection.`,
        `The reflog still finds them for a while; the panel's restore command is not offered for a deleted branch.`,
      ],
      acceptLabel: 'Force delete',
      destructive: true,
    };
  }
  return {
    title: `Delete local branch ${input.branch}?`,
    body: [
      `Deletes the local branch ${input.branch}; its commits stay reachable from the branches that already have them.`,
      'A branch that is not fully merged is refused instead, and the panel then offers a force delete.',
    ],
    acceptLabel: 'Delete',
    destructive: true,
  };
}
