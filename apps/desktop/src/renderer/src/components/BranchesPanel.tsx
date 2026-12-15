import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  ConflictOperation,
  GitBranch,
  GitBranches,
  GitCommit,
  GitLog,
  GitStatus,
  HarnessProfile,
  NestClient,
  Session,
  Task,
} from '@nest/shared';
import { EmptyState, ErrorState } from '@nest/ui';
import { ConfirmAction } from './ConfirmAction';
import { ConflictDelegationDialog } from './ConflictDelegationDialog';
import { useConflictDelegation } from './useConflictDelegation';
import { SequenceBanner, sequenceLabel, useSequenceOperation } from './SequenceBanner';
import { ContextMenu, type ContextMenuItem } from './sidebar/ContextMenu';
import {
  CopyIcon,
  FileTextIcon,
  ListFlatIcon,
  ListTreeIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
} from './Icons';
import {
  branchActions,
  buildBranchTree,
  collapsedArrayToSet,
  collapsedSetToArray,
  collectFolderPaths,
  deleteBranchConfirmation,
  filterBranches,
  mergeBranchConfirmation,
  rebaseBranchConfirmation,
  sortBranches,
  type BranchActionContext,
  type BranchActionId,
  type BranchSortMode,
  type BranchTreeNode,
  type BranchViewMode,
} from '../branchesTree';
import type { ConfirmRequest } from '../confirm';
import type { Notify } from '../hooks/useAppBootstrap';
import type { CenterSurface, GraphFocus } from '../state/centerTabs';
import { useGitSnapshot, useGitSnapshotStore } from '../state/GitSnapshotProvider';
import {
  rightPanelActions,
  useTaskRightPanel,
  type BranchesViewState,
} from '../state/rightPanelState';
import { errorCode, errorMessage, formatCommitMessage, relativeTime, shortHash } from '../utils';

/** How many commits of the selected branch the panel lists under the tree. */
const BRANCH_COMMITS_LIMIT = 30;

/** The commits of the branch the user selected, loaded on their own. */
export interface BranchCommitsState {
  data: GitLog | null;
  loading: boolean;
  error: string | null;
}

/** Nothing selected: no read ran, nothing failed. */
export const EMPTY_BRANCH_COMMITS: BranchCommitsState = {
  data: null,
  loading: false,
  error: null,
};

/** The inline `New branch` form: one name, and what the last create answered. */
export interface NewBranchFormState {
  name: string;
  busy: boolean;
  error: string | null;
}

/**
 * Why one commit cannot be cherry-picked into this workspace, or `null` when it
 * can. The order is the order the user can act on: a dirty tree is something to
 * commit or discard, an open sequencer something to finish, and a merge commit
 * is a commit git refuses without a mainline parent.
 */
export function cherryPickBlockReason(
  commit: Pick<GitCommit, 'parents'>,
  context: { status: GitStatus | null; operation: string | null },
): string | null {
  if (!context.status) return 'Git status is still loading';
  if (context.status.files.length > 0) {
    return 'The working tree has uncommitted changes; commit or discard them first';
  }
  if (context.operation !== null) {
    return `A ${sequenceLabel(context.operation)} is in progress; finish or abort it first`;
  }
  if (commit.parents.length > 1) {
    return 'A merge commit has no single parent to replay; cherry-pick it from the terminal';
  }
  return null;
}

/** Everything the panel can do, handed to the hook-free view as one object. */
export interface BranchesPanelActions {
  onFilter: (value: string) => void;
  onToggleView: () => void;
  onToggleSort: () => void;
  onRefresh: () => void;
  onToggleLocal: () => void;
  onToggleRemote: () => void;
  /** The banner's two exits: `Continue` and `Abort` of the open operation. */
  onContinueSequence: () => void;
  onAbortSequence: () => void;
  /**
   * Folds or unfolds one folder of either tree. The key is the section-prefixed
   * `branchFolderKey`, so a local and a remote folder of the same name differ.
   */
  onToggleFolder: (key: string) => void;
  onSelectBranch: (branch: GitBranch) => void;
  onClearSelection: () => void;
  /** Opens the branch menu at a viewport position (right click or the `…`). */
  onBranchMenu: (branch: GitBranch, anchor: { x: number; y: number }) => void;
  onBranchAction: (branch: GitBranch, id: BranchActionId) => void;
  onNewBranchToggle: () => void;
  onNewBranchName: (value: string) => void;
  onNewBranchSubmit: () => void;
  onNewBranchCancel: () => void;
  onOpenSelectedInGraph: () => void;
  onCopySelectedName: () => void;
  onOpenCommit: (commit: GitCommit) => void;
  onCherryPick: (commit: GitCommit) => void;
  onCopyCommitMessage: (commit: GitCommit) => void;
  onCopyCommitHash: (commit: GitCommit) => void;
}

export interface BranchesPanelViewProps {
  branches: GitBranches | null;
  status: GitStatus | null;
  branchesLoading: boolean;
  branchesError: string | null;
  filter: string;
  view: BranchViewMode;
  sortMode: BranchSortMode;
  /** The remote section is open; a non-empty filter opens it on its own. */
  remoteOpen: boolean;
  /** The local section starts open; it can be folded like the remote one. */
  localOpen: boolean;
  collapsed: ReadonlySet<string>;
  selectedBranchName: string | null;
  commits: BranchCommitsState;
  /** The merge, rebase, cherry-pick or revert git is holding open. */
  operation: string | null;
  conflicts: readonly string[];
  sequencerBusy: boolean;
  busy: boolean;
  note: string | null;
  newBranch: NewBranchFormState | null;
  onOpenConflict?: (path: string) => void;
  onResolveAllWithAgent?: () => void;
  actions: BranchesPanelActions;
}

/** What one branch row needs: the availability rules and the controls. */
interface BranchRowContext {
  actionContext: BranchActionContext;
  actions: BranchesPanelActions;
  collapsed: ReadonlySet<string>;
  selectedBranchName: string | null;
  busy: boolean;
}

/** The two sections that draw a tree; each one owns its own collapse keys. */
export type BranchTreeSection = 'local' | 'remote';

/**
 * One collapse key per folder per section: a local `feat` and a remote `feat`
 * are different rows, so folding one must never fold the other.
 */
export function branchFolderKey(section: BranchTreeSection, path: string): string {
  return `${section}:${path}`;
}

/** The empty set of a filter that expands every folder; one stable value. */
const NO_COLLAPSED_FOLDERS: ReadonlySet<string> = new Set<string>();

/** The row menu and the row's `…` button both show this one list. */
function branchMenuItems(
  branch: GitBranch,
  context: BranchActionContext,
  actions: BranchesPanelActions,
): ContextMenuItem[] {
  return branchActions(branch, context).map((action) => ({
    label: action.label,
    detail: action.disabledReason ?? action.hint,
    disabled: !action.enabled,
    danger: action.destructive === true,
    onSelect: () => actions.onBranchAction(branch, action.id),
  }));
}

/**
 * One branch line: the name and its state on the left, the quick actions on the
 * right. Selection is a click on the row itself and never a checkout: reading a
 * branch is free, switching the workspace is not. The buttons are siblings of
 * the row button, never buttons inside a button.
 */
function BranchRow({
  branch,
  label,
  depth,
  context,
}: {
  branch: GitBranch;
  label: string;
  depth: number;
  context: BranchRowContext;
}) {
  const { actions } = context;
  const descriptors = branchActions(branch, context.actionContext);
  const checkout = descriptors.find((action) => action.id === 'checkout') ?? null;
  const selected = context.selectedBranchName === branch.name;
  const openMenu = (anchor: { x: number; y: number }): void => actions.onBranchMenu(branch, anchor);

  return (
    <div
      className={`branch-tree-leaf${branch.current ? ' current' : ''}${selected ? ' selected' : ''}`}
      data-testid="branch-row"
      data-branch={branch.name}
      data-current={branch.current ? 'true' : undefined}
      data-remote={branch.remote ? 'true' : undefined}
      style={{ paddingLeft: 4 + depth * 12 }}
      onContextMenu={(event) => {
        event.preventDefault();
        openMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      <button
        type="button"
        className="branch-tree-leaf-main"
        title={`${branch.name} — ${branch.subject}`}
        aria-pressed={selected}
        onClick={() => actions.onSelectBranch(branch)}
      >
        <span className="branch-tree-name">{label}</span>
        {branch.current ? <span className="branch-item-badge current">current</span> : null}
        {branch.worktreePath !== null && !branch.current ? (
          <span className="branch-item-badge worktree" title={branch.worktreePath}>
            worktree
          </span>
        ) : null}
        {branch.gone ? (
          <span className="branch-item-badge gone" title="The upstream branch no longer exists">
            gone
          </span>
        ) : null}
        {branch.ahead > 0 ? (
          <span className="branch-tree-track" title={`${branch.ahead} commits to push`}>
            ↑{branch.ahead}
          </span>
        ) : null}
        {branch.behind > 0 ? (
          <span className="branch-tree-track" title={`${branch.behind} commits to pull`}>
            ↓{branch.behind}
          </span>
        ) : null}
        <span className="branch-tree-time">{relativeTime(branch.committedAt)}</span>
      </button>

      <span className="branch-tree-leaf-actions">
        {checkout?.enabled ? (
          <button
            type="button"
            className="mini-btn subtle branch-tree-checkout"
            data-testid="branch-row-checkout"
            disabled={context.busy}
            title={checkout.hint}
            onClick={() => actions.onBranchAction(branch, 'checkout')}
          >
            Checkout
          </button>
        ) : null}
        <button
          type="button"
          className="icon-btn tiny branch-tree-copy"
          data-testid="branch-row-copy"
          title={`Copy branch name (${branch.name})`}
          aria-label={`Copy branch name ${branch.name}`}
          onClick={() => actions.onBranchAction(branch, 'copy-name')}
        >
          <CopyIcon size={11} />
        </button>
        <button
          type="button"
          className="icon-btn tiny branch-tree-menu"
          data-testid="branch-row-menu"
          title="Every action this branch allows"
          aria-label={`Branch actions for ${branch.name}`}
          aria-haspopup="menu"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            openMenu({ x: Math.round(rect.left), y: Math.round(rect.bottom) });
          }}
        >
          <MoreHorizontalIcon size={12} />
        </button>
      </span>
    </div>
  );
}

/** One folder of the tree: a caret, the collapsed name chain and its count. */
function BranchFolderRow({
  node,
  depth,
  section,
  open,
  onToggle,
}: {
  node: BranchTreeNode & { kind: 'folder' };
  depth: number;
  section: BranchTreeSection;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`branch-tree-folder${node.containsCurrent ? ' contains-current' : ''}`}
      data-testid="branch-tree-folder"
      data-folder={node.path}
      data-section={section}
      aria-expanded={open}
      title={`${node.path} · ${node.branchCount} branches`}
      style={{ paddingLeft: 4 + depth * 12 }}
      onClick={onToggle}
    >
      <span className="branch-tree-caret" aria-hidden="true">
        {open ? '▾' : '▸'}
      </span>
      <span className="branch-tree-folder-name">{node.name}</span>
      <span className="branch-tree-count">{node.branchCount}</span>
    </button>
  );
}

/** The tree in document order; a collapsed folder hides its whole subtree. */
function BranchTreeView({
  nodes,
  depth,
  section,
  context,
}: {
  nodes: readonly BranchTreeNode[];
  depth: number;
  section: BranchTreeSection;
  context: BranchRowContext;
}) {
  return (
    <>
      {nodes.map((node) => {
        if (node.kind !== 'folder') {
          return (
            <BranchRow
              key={`branch:${node.fullName}`}
              branch={node.branch}
              label={node.name}
              depth={depth}
              context={context}
            />
          );
        }
        const key = branchFolderKey(section, node.path);
        const open = !context.collapsed.has(key);
        return (
          <Fragment key={`folder:${key}`}>
            <BranchFolderRow
              node={node}
              depth={depth}
              section={section}
              open={open}
              onToggle={() => context.actions.onToggleFolder(key)}
            />
            {open ? (
              <BranchTreeView
                nodes={node.children}
                depth={depth + 1}
                section={section}
                context={context}
              />
            ) : null}
          </Fragment>
        );
      })}
    </>
  );
}

/** `Local (N)` / `Remote (M)`: one collapsible section of the list. */
function BranchSection({
  testId,
  label,
  count,
  open,
  onToggle,
  children,
}: {
  testId: string;
  label: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className="branch-tree-section" data-testid={testId}>
      <button
        type="button"
        className="branch-tree-section-head"
        aria-expanded={open}
        title={open ? `Collapse ${label.toLowerCase()}` : `Expand ${label.toLowerCase()}`}
        onClick={onToggle}
      >
        <span className="branch-tree-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span className="section-label">
          {label} ({count})
        </span>
      </button>
      {open ? <div className="branch-tree-body">{children}</div> : null}
    </div>
  );
}

/**
 * One commit of the selected branch: the row opens it in the graph, the sibling
 * buttons copy it or replay it here. `Cherry-pick` is offered even for the
 * current branch, because the row it sits on belongs to another one.
 */
function BranchCommitRow({
  commit,
  status,
  operation,
  busy,
  actions,
}: {
  commit: GitCommit;
  status: GitStatus | null;
  operation: string | null;
  busy: boolean;
  actions: BranchesPanelActions;
}) {
  const blockReason = cherryPickBlockReason(commit, { status, operation });

  return (
    <div className="branch-commit-row" data-testid="branch-commit-row" data-hash={commit.hash}>
      <button
        type="button"
        className="commit-row compact branch-commit-open"
        title={`${shortHash(commit.hash, 10)} ${commit.subject || '(no message)'} · open in the graph`}
        onClick={() => actions.onOpenCommit(commit)}
      >
        <span className="commit-subject">{commit.subject || '(no message)'}</span>
        <span className="commit-bottom">
          <span className="commit-hash">{shortHash(commit.hash)}</span>
          <span className="commit-meta">
            {commit.authorName} · {relativeTime(commit.committedAt)}
          </span>
        </span>
      </button>
      <span className="branch-commit-actions">
        <button
          type="button"
          className="mini-btn subtle branch-commit-cherry"
          data-testid="branch-commit-cherry-pick"
          disabled={busy || blockReason !== null}
          title={blockReason ?? `Replay ${shortHash(commit.hash)} onto the current branch`}
          onClick={() => actions.onCherryPick(commit)}
        >
          Cherry-pick
        </button>
        <button
          type="button"
          className="icon-btn tiny branch-commit-copy"
          data-testid="branch-commit-copy-message"
          title="Copy commit message"
          aria-label={`Copy commit message of ${shortHash(commit.hash)}`}
          onClick={() => actions.onCopyCommitMessage(commit)}
        >
          <FileTextIcon size={11} />
        </button>
        <button
          type="button"
          className="icon-btn tiny branch-commit-copy"
          data-testid="branch-commit-copy-hash"
          title="Copy commit hash"
          aria-label={`Copy commit hash ${commit.hash}`}
          onClick={() => actions.onCopyCommitHash(commit)}
        >
          <CopyIcon size={11} />
        </button>
      </span>
    </div>
  );
}

/**
 * The panel as markup: toolbar, sequencer banner, the two sections and the
 * commits of the selected branch. It holds no state, runs no hook and starts no
 * read, so the tests render it directly and every handler is the caller's.
 */
export function BranchesPanelView({
  branches,
  status,
  branchesLoading,
  branchesError,
  filter,
  view,
  sortMode,
  remoteOpen,
  localOpen,
  collapsed,
  selectedBranchName,
  commits,
  operation,
  conflicts,
  sequencerBusy,
  busy,
  note,
  newBranch,
  onOpenConflict,
  onResolveAllWithAgent,
  actions,
}: BranchesPanelViewProps) {
  const local = filterBranches(branches?.local ?? [], filter);
  const remote = filterBranches(branches?.remote ?? [], filter);
  const tree = buildBranchTree(local, sortMode);
  const remoteTree = buildBranchTree(remote, sortMode);
  const flat = sortBranches(local, sortMode);
  const flatRemote = sortBranches(remote, sortMode);
  // A filter is a question about every branch, so it opens the remote section.
  const remoteShown = remoteOpen || filter.trim() !== '';
  // A filtered tree shows its matches: a folder that was folded before the
  // query was typed must not hide the very branch the user is looking for.
  const collapsedKeys = filter.trim() === '' ? collapsed : NO_COLLAPSED_FOLDERS;

  const actionContext: BranchActionContext = {
    status,
    currentBranch: branches?.current ?? null,
    detached: branches?.detached ?? false,
    operation,
    baseRef: branches?.baseRef ?? null,
  };
  const rowContext: BranchRowContext = {
    actionContext,
    actions,
    collapsed: collapsedKeys,
    selectedBranchName,
    busy,
  };

  const selectedBranch =
    selectedBranchName === null
      ? null
      : ([...(branches?.local ?? []), ...(branches?.remote ?? [])].find(
          (branch) => branch.name === selectedBranchName,
        ) ?? null);
  const treeView = view === 'tree';
  const viewTitle = treeView ? 'Switch to the flat branch list' : 'Switch to the branch tree';
  const sortTitle =
    sortMode === 'recent'
      ? 'Sorted by recent activity; switch to sorting by name'
      : 'Sorted by name; switch to sorting by recent activity';

  return (
    <div className="branches-panel" data-testid="branches-panel">
      <div className="branches-toolbar" data-testid="branches-toolbar">
        <div className="panel-search branches-filter-wrap">
          <SearchIcon size={12} />
          <input
            className="change-filter branches-filter"
            type="search"
            value={filter}
            placeholder="Filter branches"
            aria-label="Filter branches by name, upstream or subject"
            data-testid="branches-filter"
            onChange={(event) => actions.onFilter(event.target.value)}
          />
        </div>
        <div className="branches-toolbar-actions">
          <button
            type="button"
            className="mini-btn subtle branches-sort-toggle"
            data-testid="branches-sort-toggle"
            aria-label={sortTitle}
            title={sortTitle}
            onClick={actions.onToggleSort}
          >
            {sortMode === 'recent' ? 'Recent' : 'Name'}
          </button>
          <button
            type="button"
            className={`icon-btn branches-view-toggle ${view}`}
            data-testid="branches-view-toggle"
            aria-pressed={treeView}
            aria-label={viewTitle}
            title={viewTitle}
            onClick={actions.onToggleView}
          >
            {treeView ? <ListTreeIcon size={13} /> : <ListFlatIcon size={13} />}
          </button>
          <button
            type="button"
            className={`icon-btn branches-new-toggle${newBranch !== null ? ' active' : ''}`}
            data-testid="branches-new"
            aria-expanded={newBranch !== null}
            aria-label="New branch"
            title="Create a branch and switch to it"
            onClick={actions.onNewBranchToggle}
          >
            <PlusIcon size={13} />
          </button>
          <button
            type="button"
            className="icon-btn branches-refresh"
            data-testid="branches-refresh"
            aria-label="Refresh branches"
            title="Read the branches, the status and the commits again"
            disabled={busy || branchesLoading}
            onClick={actions.onRefresh}
          >
            <RefreshIcon size={13} />
          </button>
        </div>
      </div>

      {newBranch !== null ? (
        <form
          className="branches-new-form"
          data-testid="branches-new-form"
          onSubmit={(event) => {
            event.preventDefault();
            actions.onNewBranchSubmit();
          }}
        >
          <input
            className="change-filter branches-new-input"
            type="text"
            value={newBranch.name}
            placeholder="New branch name"
            aria-label="New branch name"
            data-testid="branches-new-input"
            disabled={newBranch.busy}
            onChange={(event) => actions.onNewBranchName(event.target.value)}
          />
          <button
            type="submit"
            className="mini-btn primary"
            data-testid="branches-new-submit"
            disabled={newBranch.busy || newBranch.name.trim() === ''}
            title={`Create ${newBranch.name.trim() || 'the branch'} from the current HEAD and switch to it`}
          >
            {newBranch.busy ? 'Creating…' : 'Create'}
          </button>
          <button
            type="button"
            className="mini-btn"
            data-testid="branches-new-cancel"
            disabled={newBranch.busy}
            onClick={actions.onNewBranchCancel}
          >
            Cancel
          </button>
          {newBranch.error !== null ? (
            <div className="source-control-note error" role="status">
              {newBranch.error}
            </div>
          ) : null}
        </form>
      ) : null}

      <div className="branch-list-area">
        {operation !== null || note !== null ? (
          <div className="panel-notices branch-notices">
            {operation !== null ? (
              <SequenceBanner
                operation={operation}
                conflicts={conflicts}
                busy={sequencerBusy}
                onContinue={actions.onContinueSequence}
                onAbort={actions.onAbortSequence}
                {...(onOpenConflict ? { onOpenConflict } : {})}
                {...(onResolveAllWithAgent ? { onResolveAllWithAgent } : {})}
              />
            ) : null}

            {note !== null ? (
              <div className="source-control-note error" role="status" data-testid="branches-note">
                {note}
              </div>
            ) : null}
          </div>
        ) : null}

        {branchesError !== null ? (
          <ErrorState title="Branches unavailable" onRetry={actions.onRefresh}>
            {branchesError}
          </ErrorState>
        ) : null}

        {branches === null && branchesError === null ? (
          <div className="panel-empty">Loading branches…</div>
        ) : null}

        {branches !== null ? (
          <div className="branch-list-scroll">
            <BranchSection
              testId="branches-local-section"
              label="Local"
              count={local.length}
              open={localOpen}
              onToggle={actions.onToggleLocal}
            >
              {local.length === 0 ? (
                <div className="panel-empty">
                  {filter.trim() === '' ? 'No local branches' : `No local branch matches “${filter}”`}
                </div>
              ) : view === 'tree' ? (
                <BranchTreeView nodes={tree} depth={0} section="local" context={rowContext} />
              ) : (
                flat.map((branch) => (
                  <BranchRow
                    key={`branch:${branch.name}`}
                    branch={branch}
                    label={branch.name}
                    depth={0}
                    context={rowContext}
                  />
                ))
              )}
            </BranchSection>

            <BranchSection
              testId="branches-remote-section"
              label="Remote"
              count={remote.length}
              open={remoteShown}
              onToggle={actions.onToggleRemote}
            >
              {remote.length === 0 ? (
                <div className="panel-empty">
                  {branches.remotes.length === 0
                    ? 'This repository has no remotes'
                    : 'No remote branch matches the filter'}
                </div>
              ) : view === 'tree' ? (
                <BranchTreeView nodes={remoteTree} depth={0} section="remote" context={rowContext} />
              ) : (
                flatRemote.map((branch) => (
                  <BranchRow
                    key={`branch:${branch.name}`}
                    branch={branch}
                    label={branch.name}
                    depth={0}
                    context={rowContext}
                  />
                ))
              )}
            </BranchSection>

            {selectedBranch !== null ? (
              <div className="branch-commits" data-testid="branch-commits-section">
                <div className="branch-commits-head">
                  <span className="section-label branch-commits-name" title={selectedBranch.name}>
                    {selectedBranch.name}
                  </span>
                  <span className="branch-commits-actions">
                    <button
                      type="button"
                      className="mini-btn subtle"
                      data-testid="branch-commits-graph"
                      title={`Show ${selectedBranch.name} in the commit graph`}
                      onClick={actions.onOpenSelectedInGraph}
                    >
                      Open in Graph
                    </button>
                    <button
                      type="button"
                      className="icon-btn tiny"
                      data-testid="branch-commits-copy"
                      title={`Copy ${selectedBranch.name}`}
                      aria-label={`Copy branch name ${selectedBranch.name}`}
                      onClick={actions.onCopySelectedName}
                    >
                      <CopyIcon size={11} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn tiny"
                      data-testid="branch-commits-close"
                      title="Close the commit list of this branch"
                      aria-label="Close branch commits"
                      onClick={actions.onClearSelection}
                    >
                      ×
                    </button>
                  </span>
                </div>

                {commits.error !== null ? (
                  <div className="source-control-note warn" role="status">
                    The commits of {selectedBranch.name} could not be read: {commits.error}
                  </div>
                ) : commits.loading && commits.data === null ? (
                  <div className="panel-empty">Loading commits…</div>
                ) : commits.data === null || commits.data.commits.length === 0 ? (
                  <div className="panel-empty">No commits on {selectedBranch.name}</div>
                ) : (
                  <div className="commit-list branch-commits-list">
                    {commits.data.commits.map((commit) => (
                      <BranchCommitRow
                        key={commit.hash}
                        commit={commit}
                        status={status}
                        operation={operation}
                        busy={busy}
                        actions={actions}
                      />
                    ))}
                  </div>
                )}
                {commits.data?.hasMore ? (
                  <div className="commit-more">
                    Showing the newest {BRANCH_COMMITS_LIMIT} commits; open the graph for the rest
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export interface BranchesPanelProps {
  client: NestClient;
  task: Task | null;
  refreshKey: number;
  onChanged: () => void;
  onNotify: Notify;
  onOpenGraph: (focus?: GraphFocus) => void;
  onOpenCompare: (base: string, head: string) => void;
  onOpenConflict?: (path: string) => void;
  sessions?: Session[];
  selectedSessionId?: string | null;
  harnesses?: HarnessProfile[];
  newSessionDefault?: string;
  onSelectSession?: (sessionId: string) => void;
  onStartSession?: (harnessId: string) => void;
  onActivateSurface?: (surface: CenterSurface) => void;
}

/**
 * `Branches`: the local and remote branches of the workspace as a tree or a
 * flat list, with the operations that are safe to offer on each one. A click
 * only selects a branch and lists its commits: switching the workspace, merging,
 * rebasing, deleting and cherry-picking all ask first, and every step that git
 * refused is reported where the user clicked.
 */
export function BranchesPanel({
  client,
  task,
  refreshKey,
  onChanged,
  onNotify,
  onOpenGraph,
  onOpenCompare,
  onOpenConflict,
  sessions = [],
  selectedSessionId = null,
  harnesses = [],
  newSessionDefault = 'ask',
  onSelectSession,
  onStartSession,
  onActivateSurface,
}: BranchesPanelProps) {
  const taskId = task?.id ?? null;
  const store = useGitSnapshotStore();
  const snapshot = useGitSnapshot(taskId);
  const status = snapshot?.status.data ?? null;
  const branches = snapshot?.branches.data ?? null;
  const branchesLoading = snapshot?.branches.loading ?? false;
  const branchesError = snapshot?.branches.error ?? null;

  // View settings live in the per-task store so a task switch restores them.
  const rightPanel = useTaskRightPanel(taskId);
  const branchesView = rightPanel.branches;
  const { filter, view, sortMode, remoteOpen, localOpen } = branchesView;
  const collapsed = useMemo(
    () => collapsedArrayToSet(branchesView.collapsed),
    [branchesView.collapsed],
  );
  const patchBranches = useCallback(
    (patch: Partial<BranchesViewState>) => {
      if (!taskId) return;
      rightPanelActions.setBranches(taskId, patch);
    },
    [taskId],
  );
  const [selectedBranchName, setSelectedBranchName] = useState<string | null>(null);
  const [commits, setCommits] = useState<BranchCommitsState>(EMPTY_BRANCH_COMMITS);
  /** Bumped by every mutation that may have moved a branch tip. */
  const [commitsKey, setCommitsKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [newBranch, setNewBranch] = useState<NewBranchFormState | null>(null);
  const [menu, setMenu] = useState<{ branch: GitBranch; x: number; y: number } | null>(null);
  const [confirm, setConfirm] = useState<{
    request: ConfirmRequest;
    accept: () => void;
  } | null>(null);
  /** Only the newest commit read may write its answer into the panel. */
  const commitRequest = useRef(0);

  const sequencer = useSequenceOperation({
    client,
    taskId,
    refreshKey,
    onChanged,
    onNotify,
    ...(onOpenConflict ? { onOpenConflict } : {}),
    onRefresh: () => {
      if (!taskId) return;
      void store.requestStatus(taskId);
      void store.requestBranches(taskId);
    },
  });

  const conflictDelegation = useConflictDelegation({
    client,
    taskId,
    sessions,
    selectedSessionId,
    harnesses,
    newSessionDefault,
    ...(onSelectSession === undefined ? {} : { onSelectSession }),
    ...(onStartSession === undefined ? {} : { onStartSession }),
    ...(onActivateSurface === undefined ? {} : { onActivateSurface }),
    onNotify,
  });

  // Branches are a separate snapshot slice: read them once and retry on demand.
  useEffect(() => {
    if (!taskId || branches || branchesLoading || branchesError) return;
    void store.requestBranches(taskId);
  }, [branches, branchesError, branchesLoading, store, taskId]);

  // The commits of the selected branch are the panel's own read: they follow the
  // selection, the refresh key and every operation that may have moved a tip.
  useEffect(() => {
    if (!taskId || selectedBranchName === null) {
      commitRequest.current += 1;
      setCommits(EMPTY_BRANCH_COMMITS);
      return;
    }
    const request = ++commitRequest.current;
    setCommits((previous) => ({ ...previous, loading: true, error: null }));
    void client
      .invoke('git.log', { taskId, ref: selectedBranchName, limit: BRANCH_COMMITS_LIMIT })
      .then((log) => {
        if (request !== commitRequest.current) return;
        setCommits({ data: log, loading: false, error: null });
      })
      .catch((error: unknown) => {
        if (request !== commitRequest.current) return;
        setCommits({ data: null, loading: false, error: errorMessage(error) });
      });
  }, [client, commitsKey, refreshKey, selectedBranchName, taskId]);

  // A collapse that the trees no longer have is dropped, so the set never grows
  // with folders that were deleted or filtered away. Both sections keep their
  // own keys, because a local `feat` and a remote `feat` are different rows.
  const folderPaths = useMemo(
    () => [
      ...collectFolderPaths(buildBranchTree(branches?.local ?? [], sortMode)).map((path) =>
        branchFolderKey('local', path),
      ),
      ...collectFolderPaths(buildBranchTree(branches?.remote ?? [], sortMode)).map((path) =>
        branchFolderKey('remote', path),
      ),
    ],
    [branches, sortMode],
  );
  useEffect(() => {
    // Branches are still loading for this task: the empty tree says nothing
    // about which folders still exist, so keep the stored keys until they load.
    if (branches === null) return;
    if (branchesView.collapsed.length === 0) return;
    const kept = branchesView.collapsed.filter((path) => folderPaths.includes(path));
    if (kept.length === branchesView.collapsed.length) return;
    patchBranches({ collapsed: collapsedSetToArray(new Set(kept)) });
  }, [branches, branchesView.collapsed, folderPaths, patchBranches]);

  /** Every read the panel needs after git moved HEAD or a ref. */
  const refreshAll = useCallback(() => {
    if (!taskId) return;
    onChanged();
    void store.requestStatus(taskId);
    void store.requestBranches(taskId);
    setCommitsKey((key) => key + 1);
  }, [onChanged, store, taskId]);

  const currentBranch = branches?.current ?? null;
  const baseRef = branches?.baseRef ?? null;
  const headHash = useMemo(
    () => branches?.local.find((branch) => branch.current)?.tip ?? null,
    [branches],
  );

  const copy = useCallback(
    (text: string, label: string) => {
      void client
        .invoke('clipboard.write', { text })
        .then(() => onNotify('info', label))
        .catch((error: unknown) => onNotify('error', errorMessage(error)));
    },
    [client, onNotify],
  );

  /** The anchored head a rebase, merge or cherry-pick is refused on if it moved. */
  const sequenceAnchor = useCallback(
    () => ({
      ...(headHash !== null ? { expectedHead: headHash } : {}),
      expectedBranch: currentBranch,
    }),
    [currentBranch, headHash],
  );

  const runCheckout = useCallback(
    (branch: GitBranch) => {
      if (!taskId) return;
      setBusy(true);
      setNote(null);
      void (async () => {
        try {
          const next = await store.checkout(taskId, { branch: branch.name });
          onChanged();
          onNotify('info', `Switched to ${next.branch}`);
          await store.requestBranches(taskId);
          setCommitsKey((key) => key + 1);
        } catch (error) {
          const message = `Could not switch to ${branch.name}: ${errorMessage(error)}`;
          setNote(message);
          onNotify('error', errorMessage(error));
        } finally {
          setBusy(false);
        }
      })();
    },
    [onChanged, onNotify, store, taskId],
  );

  /** Rebase and merge share the sequencer outcome: done, or stopped with files. */
  const finishSequence = useCallback(
    (result: { conflicted: boolean; status: GitStatus }, doneMessage: string) => {
      if (result.conflicted) {
        const first = result.status.files.find((file) => file.conflict) ?? null;
        onNotify(
          'warn',
          `The operation stopped on a conflict${first ? ` in ${first.path}` : ''}; resolve and stage it, then continue or abort`,
        );
        refreshAll();
        if (first !== null) onOpenConflict?.(first.path);
        return;
      }
      onNotify('info', doneMessage);
      refreshAll();
    },
    [onNotify, onOpenConflict, refreshAll],
  );

  const runRebase = useCallback(
    (branch: GitBranch) => {
      if (!taskId) return;
      setBusy(true);
      setNote(null);
      void (async () => {
        try {
          const result = await client.invoke('git.rebase', {
            taskId,
            onto: branch.name,
            ...sequenceAnchor(),
          });
          finishSequence(
            result,
            `Rebased ${currentBranch ?? 'the current branch'} onto ${branch.name}`,
          );
        } catch (error) {
          const message = `Could not rebase onto ${branch.name}: ${errorMessage(error)}`;
          setNote(message);
          onNotify('error', errorMessage(error));
          refreshAll();
        } finally {
          setBusy(false);
        }
      })();
    },
    [client, currentBranch, finishSequence, onNotify, refreshAll, sequenceAnchor, taskId],
  );

  const runMerge = useCallback(
    (branch: GitBranch) => {
      if (!taskId) return;
      setBusy(true);
      setNote(null);
      void (async () => {
        try {
          const result = await client.invoke('git.merge', {
            taskId,
            branch: branch.name,
            ...sequenceAnchor(),
          });
          finishSequence(
            result,
            `Merged ${branch.name} into ${currentBranch ?? 'the current branch'}`,
          );
        } catch (error) {
          const message = `Could not merge ${branch.name}: ${errorMessage(error)}`;
          setNote(message);
          onNotify('error', errorMessage(error));
          refreshAll();
        } finally {
          setBusy(false);
        }
      })();
    },
    [client, currentBranch, finishSequence, onNotify, refreshAll, sequenceAnchor, taskId],
  );

  /**
   * A plain `-d` refuses a branch git does not consider merged; that refusal is
   * the one case the panel answers with the explicit `-D` question instead of an
   * error, so the user confirms the force delete themselves.
   */
  const runDelete = useCallback(
    (branch: GitBranch, force: boolean) => {
      if (!taskId) return;
      setBusy(true);
      setNote(null);
      void (async () => {
        try {
          await client.invoke('git.deleteBranch', {
            taskId,
            branch: branch.name,
            force,
          });
          onNotify('info', `Deleted branch ${branch.name}`);
          setSelectedBranchName((selected) => (selected === branch.name ? null : selected));
          await store.requestBranches(taskId);
          onChanged();
          setCommitsKey((key) => key + 1);
        } catch (error) {
          if (!force && errorCode(error) === 'branch_not_merged') {
            setConfirm({
              request: deleteBranchConfirmation({ branch: branch.name, force: true }),
              accept: () => {
                setConfirm(null);
                runDelete(branch, true);
              },
            });
            return;
          }
          const message = `Could not delete ${branch.name}: ${errorMessage(error)}`;
          setNote(message);
          onNotify('error', errorMessage(error));
        } finally {
          setBusy(false);
        }
      })();
    },
    [client, onChanged, onNotify, store, taskId],
  );

  const runCherryPick = useCallback(
    (commit: GitCommit) => {
      if (!taskId) return;
      setBusy(true);
      setNote(null);
      void (async () => {
        try {
          const result = await client.invoke('git.cherryPick', {
            taskId,
            hashes: [commit.hash],
            ...sequenceAnchor(),
          });
          finishSequence(result, `Cherry-picked ${shortHash(commit.hash)}`);
        } catch (error) {
          const message = `Could not cherry-pick ${shortHash(commit.hash)}: ${errorMessage(error)}`;
          setNote(message);
          onNotify('error', errorMessage(error));
          refreshAll();
        } finally {
          setBusy(false);
        }
      })();
    },
    [client, finishSequence, onNotify, refreshAll, sequenceAnchor, taskId],
  );

  const askCherryPick = useCallback(
    (commit: GitCommit) => {
      const target = currentBranch ?? 'the detached HEAD';
      setConfirm({
        request: {
          title: `Cherry-pick ${shortHash(commit.hash)} onto ${target}?`,
          body: [
            `${shortHash(commit.hash, 10)} ${commit.subject || '(no message)'}`,
            `Replays this one commit on top of ${target} as a new commit with a new id.`,
            'A conflict stops the sequence with its state in the git directory; continue or abort it from the panel.',
          ],
          acceptLabel: 'Cherry-pick',
          destructive: false,
        },
        accept: () => {
          setConfirm(null);
          runCherryPick(commit);
        },
      });
    },
    [currentBranch, runCherryPick],
  );

  const createBranch = useCallback(() => {
    if (!taskId || newBranch === null) return;
    const name = newBranch.name.trim();
    if (name === '') return;
    setNewBranch({ ...newBranch, busy: true, error: null });
    void (async () => {
      try {
        const next = await store.checkout(taskId, { branch: name, create: true });
        onNotify('info', `Created and switched to ${next.branch}`);
        setNewBranch(null);
        await store.requestBranches(taskId);
        onChanged();
        setCommitsKey((key) => key + 1);
      } catch (error) {
        setNewBranch((previous) =>
          previous === null
            ? null
            : {
                ...previous,
                busy: false,
                error: `Could not create ${name}: ${errorMessage(error)}`,
              },
        );
      }
    })();
  }, [newBranch, onChanged, onNotify, store, taskId]);

  const runBranchAction = useCallback(
    (branch: GitBranch, id: BranchActionId) => {
      setMenu(null);
      switch (id) {
        case 'checkout':
          return runCheckout(branch);
        case 'rebase':
          if (!currentBranch) return;
          setConfirm({
            request: rebaseBranchConfirmation({
              currentBranch,
              onto: branch.name,
              baseRef,
            }),
            accept: () => {
              setConfirm(null);
              runRebase(branch);
            },
          });
          return;
        case 'merge':
          if (!currentBranch) return;
          setConfirm({
            request: mergeBranchConfirmation({ currentBranch, branch: branch.name }),
            accept: () => {
              setConfirm(null);
              runMerge(branch);
            },
          });
          return;
        case 'delete':
          setConfirm({
            request: deleteBranchConfirmation({ branch: branch.name, force: false }),
            accept: () => {
              setConfirm(null);
              runDelete(branch, false);
            },
          });
          return;
        case 'compare':
          onOpenCompare(branch.name, currentBranch ?? 'HEAD');
          return;
        case 'inspect-graph':
          onOpenGraph({ scope: 'ref', ref: branch.name });
          return;
        case 'copy-name':
          copy(branch.name, `Copied ${branch.name}`);
          return;
        default:
          return;
      }
    },
    [
      baseRef,
      copy,
      currentBranch,
      onOpenCompare,
      onOpenGraph,
      runCheckout,
      runDelete,
      runMerge,
      runRebase,
    ],
  );

  const actions: BranchesPanelActions = useMemo(
    () => ({
      onFilter: (value: string) => patchBranches({ filter: value }),
      onToggleView: () => patchBranches({ view: view === 'tree' ? 'list' : 'tree' }),
      onToggleSort: () => patchBranches({ sortMode: sortMode === 'recent' ? 'name' : 'recent' }),
      onRefresh: () => {
        if (!taskId) return;
        void store.requestStatus(taskId);
        void store.requestBranches(taskId);
        setCommitsKey((key) => key + 1);
      },
      onContinueSequence: sequencer.continueSequence,
      onAbortSequence: sequencer.abortSequence,
      onToggleLocal: () => patchBranches({ localOpen: !localOpen }),
      onToggleRemote: () => patchBranches({ remoteOpen: !remoteOpen }),
      onToggleFolder: (key: string) => {
        const next = new Set(collapsed);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        patchBranches({ collapsed: collapsedSetToArray(next) });
      },
      onSelectBranch: (branch: GitBranch) =>
        // The filter that hid the branch is kept: a selection is not a search.
        setSelectedBranchName((selected) => (selected === branch.name ? null : branch.name)),
      onClearSelection: () => setSelectedBranchName(null),
      onBranchMenu: (branch: GitBranch, anchor: { x: number; y: number }) =>
        setMenu({ branch, x: anchor.x, y: anchor.y }),
      onBranchAction: runBranchAction,
      onNewBranchToggle: () =>
        setNewBranch((current) =>
          current === null ? { name: '', busy: false, error: null } : null,
        ),
      onNewBranchName: (value: string) =>
        setNewBranch((current) =>
          current === null ? null : { ...current, name: value, error: null },
        ),
      onNewBranchSubmit: createBranch,
      onNewBranchCancel: () => setNewBranch(null),
      onOpenSelectedInGraph: () => {
        if (selectedBranchName === null) return;
        onOpenGraph({ scope: 'ref', ref: selectedBranchName });
      },
      onCopySelectedName: () => {
        if (selectedBranchName === null) return;
        copy(selectedBranchName, `Copied ${selectedBranchName}`);
      },
      onOpenCommit: (commit: GitCommit) => {
        if (selectedBranchName === null) return;
        onOpenGraph({ scope: 'ref', ref: selectedBranchName, commitHash: commit.hash });
      },
      onCherryPick: askCherryPick,
      onCopyCommitMessage: (commit: GitCommit) =>
        copy(formatCommitMessage(commit), `Copied the message of ${shortHash(commit.hash)}`),
      onCopyCommitHash: (commit: GitCommit) => copy(commit.hash, `Copied ${commit.hash}`),
    }),
    [
      askCherryPick,
      collapsed,
      copy,
      createBranch,
      localOpen,
      onOpenGraph,
      patchBranches,
      remoteOpen,
      runBranchAction,
      selectedBranchName,
      sequencer.abortSequence,
      sequencer.continueSequence,
      sortMode,
      store,
      taskId,
      view,
    ],
  );

  const resolveAllWithAgent = useCallback(() => {
    if (sequencer.conflicts.length === 0) return;
    conflictDelegation.open({
      mode: 'all',
      paths: sequencer.conflicts,
      ...(sequencer.operation === null
        ? {}
        : { operation: sequencer.operation as ConflictOperation }),
    });
  }, [conflictDelegation, sequencer.conflicts, sequencer.operation]);

  if (!task) {
    return (
      <EmptyState title="No workspace selected">
        Select a task to browse and manage its branches.
      </EmptyState>
    );
  }

  return (
    <>
      <BranchesPanelView
        branches={branches}
        status={status}
        branchesLoading={branchesLoading}
        branchesError={branchesError}
        filter={filter}
        view={view}
        sortMode={sortMode}
        remoteOpen={remoteOpen}
        localOpen={localOpen}
        collapsed={collapsed}
        selectedBranchName={selectedBranchName}
        commits={commits}
        operation={sequencer.operation}
        conflicts={sequencer.conflicts}
        sequencerBusy={sequencer.busy}
        busy={busy}
        note={note}
        newBranch={newBranch}
        {...(onOpenConflict ? { onOpenConflict } : {})}
        onResolveAllWithAgent={resolveAllWithAgent}
        actions={actions}
      />

      {menu !== null ? (
        <ContextMenu
          anchor={{ x: menu.x, y: menu.y }}
          label={`Branch actions for ${menu.branch.name}`}
          items={branchMenuItems(
            menu.branch,
            {
              status,
              currentBranch,
              detached: branches?.detached ?? false,
              operation: sequencer.operation,
              baseRef,
            },
            actions,
          )}
          onClose={() => setMenu(null)}
        />
      ) : null}

      {confirm !== null ? (
        <ConfirmAction
          request={confirm.request}
          busy={busy}
          onAccept={confirm.accept}
          onCancel={() => setConfirm(null)}
        />
      ) : null}

      {conflictDelegation.dialog !== null ? (
        <ConflictDelegationDialog {...conflictDelegation.dialog} />
      ) : null}
    </>
  );
}
