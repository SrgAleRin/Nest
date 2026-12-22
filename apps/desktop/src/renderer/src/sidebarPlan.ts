import { isLiveSessionStatus } from '@nest/shared';
import type { Project, Session, Task, TaskWorkflowStatus } from '@nest/shared';
import type { StartFailure } from './newTask';
import type { TaskOperation, TaskOperations } from './state/taskOperations';
import {
  compactParentQualifier,
  isCaseInsensitivePath,
  isPathDescendant,
  normalizePathKey,
  pathBasename,
  relativeDisplayPath,
} from './sidebarPaths';
import {
  activeFilterCount,
  type SidebarFilters,
  type SidebarProjectOrderBy,
  type SidebarSortBy,
  type SidebarViewState,
} from './sidebarView';

/**
 * A task created seconds ago has no session output yet, so a plain
 * `updatedAt` comparison would sink it below older tasks that merely received
 * background output. Within this window a new task keeps the position its
 * creation deserves.
 */
export const CREATE_GRACE_MS = 5 * 60_000;

/** Review flow order in the `Status` grouping; the one the user acts on first. */
export const WORKFLOW_STATUS_ORDER: readonly TaskWorkflowStatus[] = [
  'in_progress',
  'in_review',
  'todo',
  'done',
];

export const WORKFLOW_STATUS_LABELS: Record<TaskWorkflowStatus, string> = {
  todo: 'Todo',
  in_progress: 'In progress',
  in_review: 'In review',
  done: 'Done',
};

/**
 * How many inactive worktrees a project may keep visible before the rest fold
 * behind one row. Small projects never fold, so the tree stays predictable.
 */
export const SMART_FOLD_INACTIVE_THRESHOLD = 5;

/** What a task card leads with; the first matching kind wins. */
export type TaskCardStatus = 'failed' | 'unread' | 'live' | 'inactive';

/** Severity of a card status, used for plain ranking and stable ties. */
export const TASK_CARD_STATUS_RANK: Record<TaskCardStatus, number> = {
  failed: 0,
  unread: 1,
  live: 2,
  inactive: 3,
};

/**
 * Everything a card and its group badges need to know about a task's agent
 * activity. Derived once per task, never recomputed in the render pass.
 */
export interface TaskActivitySummary {
  status: TaskCardStatus;
  /** Sessions that still own a process: `starting`, `running`, `idle`, `needs_input` or `ready`. */
  liveSessions: Session[];
  /** Live sessions whose status is `running` or `starting`, so the agent works now. */
  runningSessionCount: number;
  /** Unread output reported per session. */
  sessionUnreadCount: number;
  /** The task-level "new activity" flag the user set or that a watcher raised. */
  manualUnread: boolean;
  /** Badge number: session unread output, or 1 for a manually unread task. */
  unreadCount: number;
  hasUnread: boolean;
  isInactive: boolean;
  /** Newest of the task and its sessions, in ms. */
  lastActivityAt: number;
  /**
   * `lastActivityAt`, but a task created inside `CREATE_GRACE_MS` is held at
   * least at its creation time plus the window.
   */
  effectiveRecentActivityAt: number;
  /** Harness name, live session count, or null without live sessions. */
  agentLabel: string | null;
  /**
   * Whether the agent is working, waiting for the user, finished a turn
   * (`ready`) or merely alive; `null` without a live session. A card says
   * `waiting` as soon as output is unread or a session reported `needs_input`,
   * because that is what the user has to act on.
   */
  agentState: TaskAgentState | null;
  /** `lastActivityAt` as a short label (`now`, `5m`, `3h`, `2d`, `1w`). */
  relativeTime: string | null;
}

/** How alive a task's agent sessions look from the sidebar. */
export type TaskAgentState = 'running' | 'waiting' | 'ready' | 'idle';

/** A task as the sidebar shows it: task, its project, its sessions, its activity. */
export interface WorkspaceItem {
  task: Task;
  project: Project;
  sessions: Session[];
  summary: TaskActivitySummary;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Milliseconds for an ISO timestamp; unparseable values sort as the epoch. */
function timeOf(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function isLiveStatus(status: Session['status']): boolean {
  return isLiveSessionStatus(status);
}

/** One source of truth for "the agent is working right now". */
function isRunningStatus(status: Session['status']): boolean {
  return status === 'running' || status === 'starting';
}

/** Card status describes attention or process lifetime, never PTY traffic. */
export function buildTaskActivitySummary(input: {
  task: Task;
  sessions: Session[];
  unread: Record<string, number>;
  startFailure?: StartFailure;
  nowMs?: number;
}): TaskActivitySummary {
  const nowMs = input.nowMs ?? Date.now();
  const { task, sessions } = input;

  const liveSessions = sessions.filter((session) => isLiveStatus(session.status));
  const runningSessionCount = liveSessions.reduce(
    (count, session) => count + (isRunningStatus(session.status) ? 1 : 0),
    0,
  );

  const sessionUnreadCount = sessions.reduce(
    (sum, session) => sum + (input.unread[session.id] ?? 0),
    0,
  );
  const manualUnread = task.unread;
  const hasUnread = sessionUnreadCount > 0 || manualUnread;
  const unreadCount = sessionUnreadCount > 0 ? sessionUnreadCount : manualUnread ? 1 : 0;

  let latestSession: Session | null = null;
  for (const session of sessions) {
    if (!latestSession || timeOf(session.updatedAt) > timeOf(latestSession.updatedAt)) {
      latestSession = session;
    }
  }

  const isFailed =
    Boolean(input.startFailure) || Boolean(task.setupError) || latestSession?.status === 'failed';

  const status: TaskCardStatus = isFailed
    ? 'failed'
    : hasUnread
      ? 'unread'
      : liveSessions.length > 0
        ? 'live'
        : 'inactive';

  const isInactive = liveSessions.length === 0 && !hasUnread;

  let lastActivityAt = Math.max(timeOf(task.createdAt), timeOf(task.updatedAt));
  for (const session of sessions) {
    lastActivityAt = Math.max(lastActivityAt, timeOf(session.updatedAt));
  }

  const createdAtMs = timeOf(task.createdAt);
  const inCreateGrace = createdAtMs > 0 && nowMs - createdAtMs < CREATE_GRACE_MS;
  const effectiveRecentActivityAt = inCreateGrace
    ? Math.max(lastActivityAt, createdAtMs + CREATE_GRACE_MS)
    : lastActivityAt;

  return {
    status,
    liveSessions,
    runningSessionCount,
    sessionUnreadCount,
    manualUnread,
    unreadCount,
    hasUnread,
    isInactive,
    lastActivityAt,
    effectiveRecentActivityAt,
    agentLabel:
      liveSessions.length > 1
        ? `${liveSessions.length} sessions`
        : (liveSessions[0]?.harnessId ?? null),
    agentState: agentStateOf(liveSessions, hasUnread),
    relativeTime: formatRelativeTime(lastActivityAt, nowMs),
  };
}

function agentStateOf(liveSessions: Session[], hasUnread: boolean): TaskAgentState | null {
  if (liveSessions.length === 0) return null;
  // `needs_input` is the agent asking a question, so it waits even when the
  // user already read the output and the unread badge is gone.
  if (hasUnread || liveSessions.some((session) => session.status === 'needs_input')) {
    return 'waiting';
  }
  const busy = liveSessions.some((session) => isRunningStatus(session.status));
  if (busy) return 'running';
  // A completed turn is the user's cue to review or answer; plain silence is not.
  if (liveSessions.some((session) => session.status === 'ready')) return 'ready';
  return 'idle';
}

/**
 * A short age label for the sidebar (`now`, `5m`, `3h`, `2d`, `1w`); `null`
 * when the timestamp is missing or in the future, so a clock skew never renders
 * as `-3m`.
 */
export function formatRelativeTime(timestampMs: number, nowMs: number): string | null {
  if (!Number.isFinite(timestampMs) || !Number.isFinite(nowMs)) return null;
  if (timestampMs <= 0) return null;
  const elapsedMs = nowMs - timestampMs;
  if (elapsedMs < 0) return null;

  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

/** Failed and unread workspaces sort ahead of live and inactive ones. */
export function attentionRank(status: TaskCardStatus): number {
  switch (status) {
    case 'failed':
    case 'unread':
      return 0;
    case 'live':
      return 1;
    case 'inactive':
      return 2;
  }
}

/**
 * Attention rank of a whole summary. A live agent that waits for the user ranks
 * with failed and unread cards, even after the unread badge was cleared and the
 * card status fell back to `live`; otherwise the card status decides. This
 * keeps `smart` sorting consistent with `isAttentionCandidate`.
 */
export function summaryAttentionRank(summary: TaskActivitySummary): number {
  if (summary.agentState === 'waiting' || summary.agentState === 'ready') return 0;
  return attentionRank(summary.status);
}

function compareTitle(left: WorkspaceItem, right: WorkspaceItem): number {
  return collator.compare(left.task.title, right.task.title);
}

function compareRecent(left: WorkspaceItem, right: WorkspaceItem): number {
  return right.summary.effectiveRecentActivityAt - left.summary.effectiveRecentActivityAt;
}

/** Sorts a copy of `items`; the input array is never reordered in place. */
export function sortWorkspaceItems(items: WorkspaceItem[], sortBy: SidebarSortBy): WorkspaceItem[] {
  const sorted = [...items];
  switch (sortBy) {
    case 'smart':
      sorted.sort(
        (left, right) =>
          summaryAttentionRank(left.summary) - summaryAttentionRank(right.summary) ||
          compareRecent(left, right) ||
          compareTitle(left, right),
      );
      break;
    case 'recent':
      sorted.sort((left, right) => compareRecent(left, right) || compareTitle(left, right));
      break;
    case 'name':
      sorted.sort(compareTitle);
      break;
    case 'manual':
      sorted.sort(
        (left, right) =>
          left.task.sortOrder - right.task.sortOrder ||
          timeOf(left.task.createdAt) - timeOf(right.task.createdAt),
      );
      break;
  }
  return sorted;
}

/**
 * The main checkout is where the user works by hand: it leads its project
 * group whatever the sort does with the rest. Order inside each partition is
 * preserved.
 */
export function orderMainCheckoutFirst(items: WorkspaceItem[]): WorkspaceItem[] {
  const checkouts: WorkspaceItem[] = [];
  const worktrees: WorkspaceItem[] = [];
  for (const item of items) {
    if (item.task.kind === 'checkout') checkouts.push(item);
    else worktrees.push(item);
  }
  return [...checkouts, ...worktrees];
}

/** One row of the sidebar: a header, a pending creation, or a task card. */
export type SidebarRow =
  | {
      kind: 'pinned-header';
      key: 'pinned';
      depth: 0;
      count: number;
      collapsed: boolean;
      unreadCount: number;
      failedCount: number;
    }
  | {
      kind: 'folder-header';
      key: string;
      rootIds: string[];
      path: string;
      label: string;
      qualifier: string | null;
      depth: number;
      projectCount: number;
      count: number;
      collapsed: boolean;
      unreadCount: number;
      failedCount: number;
    }
  | {
      kind: 'group-header';
      key: string;
      groupType: 'project' | 'status';
      project?: Project;
      workflowStatus?: TaskWorkflowStatus;
      label: string;
      qualifier: string | null;
      fullPath: string | null;
      rootIds: string[];
      depth: number;
      count: number;
      collapsed: boolean;
      unreadCount: number;
      failedCount: number;
    }
  | {
      kind: 'pending-task';
      key: string;
      operation: TaskOperation;
      depth: number;
    }
  | {
      kind: 'workspace-card';
      key: string;
      item: WorkspaceItem;
      section: 'pinned' | 'group' | 'flat';
      showProjectPrefix: boolean;
      projectLabel: string;
      depth: number;
    }
  | {
      kind: 'inactive-toggle';
      key: string;
      groupKey: string;
      hiddenCount: number;
      depth: number;
    };

export interface SidebarPlanResult {
  rows: SidebarRow[];
  /** Items that survived filters and search, in display order, folded or not. */
  visibleItems: WorkspaceItem[];
  archivedCount: number;
  hiddenProjects: Project[];
  activeFilterCount: number;
  isSelectedTaskHidden: boolean;
  selectedTaskHiddenReason: 'search' | 'filters' | 'both' | null;
  /**
   * How many tasks the quick-filter pills would show. They count the projects
   * in scope (the project filter) and ignore search, the hide rules and the
   * quick filter itself, so a pill badge never disappears under its own filter.
   */
  counts: { all: number; active: number; running: number; attention: number };
}

/** A saved composite root: a sidebar folder, not a Git project of its own. */
export interface SidebarRootInput {
  id: string;
  path: string;
}

export interface SidebarPlanInput {
  projects: Project[];
  tasks: Task[];
  sessions: Session[];
  /** Session id → unread output count. */
  unread: Record<string, number>;
  /** Creations in flight, shown as pending rows until they settle. */
  operations?: TaskOperations;
  /** Task id → why its harness did not start after the task was created. */
  startFailures?: Record<string, StartFailure>;
  /** Saved composite roots; optional so callers without roots default to []. */
  roots?: readonly SidebarRootInput[];
  view: SidebarViewState;
  searchQuery: string;
  selectedTaskId: string | null;
  nowMs?: number;
  /** Smart inactive folding; defaults to on and never applies while searching. */
  smartFoldInactive?: boolean;
  /** Project keys the user re-expanded; `view.expandedInactiveGroups` is the fallback. */
  expandedInactiveGroups?: Record<string, boolean>;
}

interface GroupBadges {
  unreadCount: number;
  failedCount: number;
}

/** Badges count every item of a group, collapsed or not. */
function groupBadges(items: WorkspaceItem[]): GroupBadges {
  let unreadCount = 0;
  let failedCount = 0;
  for (const item of items) {
    const status = item.summary.status;
    if (status === 'failed') failedCount += 1;
    unreadCount += item.summary.unreadCount;
  }
  return { unreadCount, failedCount };
}

/**
 * One node of the sidebar tree: a saved root folder, a repository, or the one
 * node a saved root and a repository of the same path merge into.
 */
interface TreeNode {
  kind: 'folder' | 'project';
  key: string;
  path: string;
  pathKey: string;
  segmentCount: number;
  rootIds: string[];
  project: Project | null;
  parent: TreeNode | null;
  children: TreeNode[];
  sortOrder: number;
  depth: number;
  label: string;
  qualifier: string | null;
}

/** A node with the items and rows its visible subtree produced. */
interface RenderedNode {
  node: TreeNode;
  /** Cards the node renders right now; inactive worktrees may be folded out. */
  items: WorkspaceItem[];
  /** Inactive worktrees the smart folding keeps behind the toggle row. */
  folded: WorkspaceItem[];
  pending: TaskOperation[];
  children: RenderedNode[];
  badges: GroupBadges;
  recentAt: number;
  collapsed: boolean;
  visible: boolean;
}

function segmentCountOf(pathKey: string): number {
  return pathKey.split('/').filter((segment) => segment.length > 0).length;
}

function sameName(left: string, right: string, caseInsensitive: boolean): boolean {
  return caseInsensitive ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function ancestorsOf(node: TreeNode): TreeNode[] {
  const chain: TreeNode[] = [];
  let current = node.parent;
  while (current) {
    chain.unshift(current);
    current = current.parent;
  }
  return chain;
}

/**
 * The qualified label a card shows for its repository outside the tree:
 * `Suite / services/api` under an ancestor chain, `Payments API · Suite /
 * services/api` when the repository was renamed, and `api (team-a)` when it
 * stands on its own.
 */
function qualifiedProjectLabel(node: TreeNode): string {
  const project = node.project;
  if (!project) return node.label;
  const chain = ancestorsOf(node).map((ancestor) => ancestor.label);
  if (chain.length === 0) {
    return node.qualifier ? `${project.name} (${node.qualifier})` : project.name;
  }
  const pathText = [...chain, node.qualifier ?? node.label].join(' / ');
  return node.qualifier ? `${project.name} · ${pathText}` : pathText;
}

/**
 * Builds the tree from `Project.path` and the saved roots only.
 *
 * A root and a repository of the same path become one node, each repository
 * appears once under its nearest strict containing node, and a hidden
 * repository is not a parent at all: the visible repositories below it attach
 * to the nearest visible ancestor instead.
 */
function buildTree(visibleProjects: Project[], roots: readonly SidebarRootInput[]): TreeNode[] {
  const nodes: TreeNode[] = [];
  const rootNodesByKey = new Map<string, TreeNode>();

  const createNode = (kind: TreeNode['kind'], path: string, project: Project | null): TreeNode => {
    const pathKey = normalizePathKey(path);
    return {
      kind,
      key: kind === 'folder' ? `folder:${pathKey}` : `project:${project?.id ?? pathKey}`,
      path,
      pathKey,
      segmentCount: segmentCountOf(pathKey),
      rootIds: [],
      project,
      parent: null,
      children: [],
      sortOrder: project ? project.sortOrder : 0,
      depth: 0,
      label: '',
      qualifier: null,
    };
  };

  for (const root of roots) {
    const pathKey = normalizePathKey(root.path);
    const existing = rootNodesByKey.get(pathKey);
    if (existing) {
      if (!existing.rootIds.includes(root.id)) existing.rootIds.push(root.id);
      continue;
    }
    const node = createNode('folder', root.path, null);
    node.rootIds.push(root.id);
    rootNodesByKey.set(pathKey, node);
    nodes.push(node);
  }

  for (const project of visibleProjects) {
    const pathKey = normalizePathKey(project.path);
    const rootNode = rootNodesByKey.get(pathKey);
    // Equal paths merge: no duplicate folder row next to the repository.
    if (rootNode && rootNode.kind === 'folder') {
      rootNode.kind = 'project';
      rootNode.project = project;
      rootNode.key = `project:${project.id}`;
      rootNode.sortOrder = project.sortOrder;
      continue;
    }
    nodes.push(createNode('project', project.path, project));
  }

  for (const node of nodes) {
    let nearest: TreeNode | null = null;
    for (const other of nodes) {
      if (other === node) continue;
      if (!isPathDescendant(other.path, node.path)) continue;
      if (!nearest || other.segmentCount > nearest.segmentCount) nearest = other;
    }
    if (nearest) {
      node.parent = nearest;
      nearest.children.push(node);
    }
  }

  const assignDepth = (node: TreeNode): void => {
    for (const child of node.children) {
      child.depth = node.depth + 1;
      assignDepth(child);
    }
  };
  const topLevel = nodes.filter((node) => node.parent === null);
  for (const node of topLevel) assignDepth(node);

  const topLevelFolderPaths = topLevel
    .filter((node) => node.kind === 'folder')
    .map((node) => node.path);
  const topLevelPaths = topLevel.map((node) => node.path);

  for (const node of nodes) {
    const parent = node.parent;
    if (node.kind === 'project' && node.project) {
      const project = node.project;
      if (parent) {
        const relative = relativeDisplayPath(parent.path, node.path) ?? pathBasename(node.path);
        const base = pathBasename(node.path);
        if (sameName(project.name, base, isCaseInsensitivePath(node.path))) {
          node.label = relative;
          node.qualifier = null;
        } else {
          node.label = project.name;
          node.qualifier = relative;
        }
      } else {
        node.label = project.name;
        node.qualifier = compactParentQualifier(
          node.path,
          project.name,
          topLevelPaths.filter((path) => normalizePathKey(path) !== node.pathKey),
        );
      }
      continue;
    }

    if (parent) {
      node.label = relativeDisplayPath(parent.path, node.path) ?? pathBasename(node.path);
      node.qualifier = null;
      continue;
    }

    const base = pathBasename(node.path);
    node.label = base.length > 0 ? base : node.path;
    node.qualifier = null;
  }

  // A top-level folder is only qualified when a sibling folder reads the same.
  const folderLabelCounts = new Map<string, number>();
  const labelKeyOf = (node: TreeNode): string =>
    isCaseInsensitivePath(node.path) ? node.label.toLowerCase() : node.label;
  for (const node of topLevel) {
    if (node.kind !== 'folder') continue;
    const key = labelKeyOf(node);
    folderLabelCounts.set(key, (folderLabelCounts.get(key) ?? 0) + 1);
  }
  for (const node of topLevel) {
    if (node.kind !== 'folder') continue;
    if ((folderLabelCounts.get(labelKeyOf(node)) ?? 0) > 1) {
      node.qualifier = compactParentQualifier(node.path, node.label, topLevelFolderPaths);
    }
  }

  return topLevel;
}

/**
 * Turns projects, tasks, sessions and the view settings into the flat row list
 * the sidebar renders. Pure and deterministic: no React, no time-of-day reads
 * beyond the injected `nowMs`.
 */
export function planSidebarRows(input: SidebarPlanInput): SidebarPlanResult {
  const nowMs = input.nowMs ?? Date.now();
  const view = input.view;
  const filters = view.filters;
  const searchQuery = input.searchQuery.trim().toLowerCase();
  const hasSearch = searchQuery.length > 0;

  const projectsById = new Map(input.projects.map((project) => [project.id, project]));
  const sessionsByTask = new Map<string, Session[]>();
  for (const session of input.sessions) {
    const list = sessionsByTask.get(session.taskId);
    if (list) list.push(session);
    else sessionsByTask.set(session.taskId, [session]);
  }

  let archivedCount = 0;
  const candidates: WorkspaceItem[] = [];
  for (const task of input.tasks) {
    if (task.status === 'archived') {
      archivedCount += 1;
      continue;
    }
    const project = projectsById.get(task.projectId);
    if (!project || project.hidden) continue;
    const taskSessions = sessionsByTask.get(task.id) ?? [];
    candidates.push({
      task,
      project,
      sessions: taskSessions,
      summary: buildTaskActivitySummary({
        task,
        sessions: taskSessions,
        unread: input.unread,
        startFailure: input.startFailures?.[task.id],
        nowMs,
      }),
    });
  }

  const hiddenProjects = input.projects.filter((project) => project.hidden);
  const visibleProjects = input.projects.filter((project) => !project.hidden);

  const counts = countQuickFilters(candidates, filters);

  const topLevelNodes = buildTree(visibleProjects, input.roots ?? []);
  const nodeByProjectId = new Map<string, TreeNode>();
  const collect = (node: TreeNode): void => {
    if (node.project) nodeByProjectId.set(node.project.id, node);
    for (const child of node.children) collect(child);
  };
  for (const node of topLevelNodes) collect(node);

  const projectLabelOf = (project: Project): string => {
    const node = nodeByProjectId.get(project.id);
    return node ? qualifiedProjectLabel(node) : project.name;
  };

  const matchesSearch = (item: WorkspaceItem): boolean => {
    if (!hasSearch) return true;
    if (item.task.title.toLowerCase().includes(searchQuery)) return true;
    if (item.task.branch.toLowerCase().includes(searchQuery)) return true;
    if (item.project.name.toLowerCase().includes(searchQuery)) return true;
    if (item.project.path.toLowerCase().includes(searchQuery)) return true;
    if (projectLabelOf(item.project).toLowerCase().includes(searchQuery)) return true;
    if ((item.task.notes ?? '').toLowerCase().includes(searchQuery)) return true;
    return item.sessions.some(
      (session) =>
        session.title.toLowerCase().includes(searchQuery) ||
        session.harnessId.toLowerCase().includes(searchQuery),
    );
  };

  const passesFilters = (item: WorkspaceItem): boolean => {
    if (filters.projectIds.length > 0 && !filters.projectIds.includes(item.task.projectId)) {
      return false;
    }
    if (filters.hideMainCheckout && item.task.kind === 'checkout') return false;
    if (filters.hideInactive && item.summary.isInactive) {
      const keptCheckout = filters.exceptMainCheckout && item.task.kind === 'checkout';
      if (!keptCheckout) return false;
    }
    return true;
  };

  const passesQuickFilter = (item: WorkspaceItem): boolean => {
    switch (filters.quickFilter) {
      case 'active':
        return isActiveCandidate(item);
      case 'attention':
        return isAttentionCandidate(item);
      case 'all':
        return true;
    }
  };

  let selectedTaskHiddenReason: SidebarPlanResult['selectedTaskHiddenReason'] = null;
  if (input.selectedTaskId) {
    const selected = candidates.find((item) => item.task.id === input.selectedTaskId);
    if (selected) {
      const hiddenByFilters = !passesFilters(selected) || !passesQuickFilter(selected);
      const hiddenBySearch = !matchesSearch(selected);
      if (hiddenByFilters && hiddenBySearch) selectedTaskHiddenReason = 'both';
      else if (hiddenBySearch) selectedTaskHiddenReason = 'search';
      else if (hiddenByFilters) selectedTaskHiddenReason = 'filters';
    }
  }

  const pendingOperations = (input.operations ?? []).filter((operation) => {
    const project = projectsById.get(operation.projectId);
    if (!project || project.hidden) return false;
    return filters.projectIds.length === 0 || filters.projectIds.includes(operation.projectId);
  });
  const pendingFor = (projectId: string): TaskOperation[] =>
    pendingOperations.filter((operation) => operation.projectId === projectId);

  const items = candidates.filter(
    (item) => passesFilters(item) && passesQuickFilter(item) && matchesSearch(item),
  );
  const pinnedItems = sortWorkspaceItems(
    items.filter((item) => item.task.pinned === true),
    view.sortBy,
  );
  const unpinnedItems = items.filter((item) => item.task.pinned !== true);
  const unpinnedByProject = new Map<string, WorkspaceItem[]>();
  for (const item of unpinnedItems) {
    const list = unpinnedByProject.get(item.task.projectId);
    if (list) list.push(item);
    else unpinnedByProject.set(item.task.projectId, [item]);
  }

  const showEmptyProjects = !hasSearch && activeFilterCount(filters) === 0;

  const rows: SidebarRow[] = [];
  const visibleItems: WorkspaceItem[] = [];

  const smartFoldInactive = input.smartFoldInactive !== false;
  const expandedInactiveGroups = {
    ...view.expandedInactiveGroups,
    ...(input.expandedInactiveGroups ?? {}),
  };
  const canFoldInactive = smartFoldInactive && !hasSearch && view.groupBy === 'project';

  /**
   * Splits a project's cards into the ones it shows and the inactive worktrees
   * that fold behind a toggle. Never folds the selection, pinned tasks or the
   * main checkout, and never folds anything a project of five or fewer has.
   */
  const splitFoldableInactive = (
    projectItems: WorkspaceItem[],
    node: TreeNode,
  ): { kept: WorkspaceItem[]; folded: WorkspaceItem[] } => {
    if (!canFoldInactive || node.kind !== 'project') {
      return { kept: projectItems, folded: [] };
    }
    if (expandedInactiveGroups[node.key] === true) {
      return { kept: projectItems, folded: [] };
    }
    const kept: WorkspaceItem[] = [];
    const foldable: WorkspaceItem[] = [];
    for (const item of projectItems) {
      const canFold =
        item.task.kind === 'worktree' &&
        item.summary.isInactive &&
        item.summary.status === 'inactive' &&
        item.task.id !== input.selectedTaskId &&
        item.task.pinned !== true;
      if (canFold) foldable.push(item);
      else kept.push(item);
    }
    if (foldable.length > SMART_FOLD_INACTIVE_THRESHOLD && kept.length > 0) {
      return { kept, folded: foldable };
    }
    return { kept: projectItems, folded: [] };
  };

  const pushPending = (operations: TaskOperation[], depth: number): void => {
    for (const operation of operations) {
      rows.push({
        kind: 'pending-task',
        key: `pending:${operation.operationId}`,
        operation,
        depth,
      });
    }
  };

  /**
   * Every pending creation below a node, in tree order. A collapsed node still
   * has to show the background work it hides, so it walks its rendered
   * children instead of only its own operations. Hidden and filtered-out
   * projects never reach a rendered node, so they stay excluded.
   */
  const pendingInSubtree = (rendered: RenderedNode): TaskOperation[] => [
    ...rendered.pending,
    ...rendered.children.flatMap(pendingInSubtree),
  ];

  const pushCards = (
    groupItems: WorkspaceItem[],
    section: 'pinned' | 'group' | 'flat',
    showProjectPrefix: boolean,
    depth: number,
  ): void => {
    for (const item of groupItems) {
      rows.push({
        kind: 'workspace-card',
        key: `card:${item.task.id}`,
        item,
        section,
        showProjectPrefix,
        projectLabel: projectLabelOf(item.project),
        depth,
      });
    }
  };

  if (pinnedItems.length > 0) {
    const collapsed = hasSearch ? false : view.collapsedGroups.pinned === true;
    rows.push({
      kind: 'pinned-header',
      key: 'pinned',
      depth: 0,
      count: pinnedItems.length,
      collapsed,
      ...groupBadges(pinnedItems),
    });
    visibleItems.push(...pinnedItems);
    if (!collapsed) pushCards(pinnedItems, 'pinned', true, 0);
  }

  if (view.groupBy === 'project') {
    const render = (node: TreeNode): RenderedNode => {
      const projectItems =
        node.kind === 'project' && node.project
          ? orderMainCheckoutFirst(
              sortWorkspaceItems(unpinnedByProject.get(node.project.id) ?? [], view.sortBy),
            )
          : [];
      const { kept, folded } = splitFoldableInactive(projectItems, node);
      const pending = node.kind === 'project' && node.project ? pendingFor(node.project.id) : [];
      const children = node.children.map(render);
      orderSiblings(children, view.projectOrderBy);

      const ownAndChildren = [...kept, ...folded, ...children.flatMap(subtreeItemsOf)];
      const collapsed = hasSearch ? false : view.collapsedGroups[node.key] === true;
      const hasVisibleChild = children.some((child) => child.visible);
      const visible =
        node.kind === 'folder'
          ? hasVisibleChild || showEmptyProjects
          : pending.length > 0 || projectItems.length > 0 || showEmptyProjects || hasVisibleChild;

      let recentAt = 0;
      for (const item of ownAndChildren) {
        recentAt = Math.max(recentAt, item.summary.effectiveRecentActivityAt);
      }

      return {
        node,
        items: kept,
        folded,
        pending,
        children,
        badges: groupBadges(ownAndChildren),
        recentAt,
        collapsed,
        visible,
      };
    };

    const subtreeItemsOf = (rendered: RenderedNode): WorkspaceItem[] => [
      ...rendered.items,
      ...rendered.folded,
      ...rendered.children.flatMap(subtreeItemsOf),
    ];

    const countProjects = (rendered: RenderedNode): number =>
      (rendered.node.kind === 'project' ? 1 : 0) +
      rendered.children.reduce((sum, child) => sum + countProjects(child), 0);

    const emit = (rendered: RenderedNode): void => {
      if (!rendered.visible) return;
      const node = rendered.node;
      if (node.kind === 'folder') {
        rows.push({
          kind: 'folder-header',
          key: node.key,
          rootIds: [...node.rootIds],
          path: node.path,
          label: node.label,
          qualifier: node.qualifier,
          depth: node.depth,
          projectCount: countProjects(rendered),
          count: subtreeItemsOf(rendered).length,
          collapsed: rendered.collapsed,
          ...rendered.badges,
        });
        if (rendered.collapsed) {
          pushPending(pendingInSubtree(rendered), node.depth + 1);
          visibleItems.push(...subtreeItemsOf(rendered));
          return;
        }
        for (const child of rendered.children) emit(child);
        return;
      }

      rows.push({
        kind: 'group-header',
        key: node.key,
        groupType: 'project',
        project: node.project ?? undefined,
        label: node.label,
        qualifier: node.qualifier,
        fullPath: node.path,
        rootIds: [...node.rootIds],
        depth: node.depth,
        count: subtreeItemsOf(rendered).length,
        collapsed: rendered.collapsed,
        ...rendered.badges,
      });
      if (rendered.collapsed) {
        pushPending(rendered.pending, node.depth + 1);
        visibleItems.push(...subtreeItemsOf(rendered));
        return;
      }
      visibleItems.push(...rendered.items);
      pushPending(rendered.pending, node.depth + 1);
      pushCards(rendered.items, 'group', false, node.depth + 1);
      if (rendered.folded.length > 0) {
        rows.push({
          kind: 'inactive-toggle',
          key: `inactive-toggle:${node.key}`,
          groupKey: node.key,
          hiddenCount: rendered.folded.length,
          depth: node.depth + 1,
        });
      }
      for (const child of rendered.children) emit(child);
    };

    const topLevel = topLevelNodes.map(render);
    orderSiblings(topLevel, view.projectOrderBy);
    for (const rendered of topLevel) emit(rendered);
  } else if (view.groupBy === 'status') {
    pushPending(pendingOperations, 0);
    for (const status of WORKFLOW_STATUS_ORDER) {
      const statusItems = sortWorkspaceItems(
        unpinnedItems.filter((item) => item.task.workflowStatus === status),
        view.sortBy,
      );
      if (statusItems.length === 0) continue;
      const key = `status:${status}`;
      const collapsed = hasSearch ? false : view.collapsedGroups[key] === true;
      rows.push({
        kind: 'group-header',
        key,
        groupType: 'status',
        workflowStatus: status,
        label: WORKFLOW_STATUS_LABELS[status],
        qualifier: null,
        fullPath: null,
        rootIds: [],
        depth: 0,
        count: statusItems.length,
        collapsed,
        ...groupBadges(statusItems),
      });
      visibleItems.push(...statusItems);
      if (!collapsed) pushCards(statusItems, 'group', true, 0);
    }
  } else {
    pushPending(pendingOperations, 0);
    const flatItems = sortWorkspaceItems(unpinnedItems, view.sortBy);
    visibleItems.push(...flatItems);
    pushCards(flatItems, 'flat', true, 0);
  }

  return {
    rows,
    visibleItems,
    archivedCount,
    hiddenProjects,
    activeFilterCount: activeFilterCount(filters),
    isSelectedTaskHidden: selectedTaskHiddenReason !== null,
    selectedTaskHiddenReason,
    counts,
  };
}

/**
 * Quick-filter pill badges. The project filter narrows the population, while
 * search, the hide rules and the quick filter itself are ignored so a pill
 * keeps its count under its own filter.
 */
function countQuickFilters(
  candidates: WorkspaceItem[],
  filters: SidebarFilters,
): SidebarPlanResult['counts'] {
  let all = 0;
  let active = 0;
  let running = 0;
  let attention = 0;
  for (const item of candidates) {
    if (filters.projectIds.length > 0 && !filters.projectIds.includes(item.task.projectId)) {
      continue;
    }
    all += 1;
    if (isActiveCandidate(item)) active += 1;
    // A task with a working session still counts while unread output makes its
    // card read `waiting`, so this asks the summary, not `agentState`.
    if (item.summary.runningSessionCount > 0) running += 1;
    if (isAttentionCandidate(item)) attention += 1;
  }
  return { all, active, running, attention };
}

/**
 * `active` means a live session, unread output or a failure: a card whose
 * harness never started has no live session, yet it is the last thing the user
 * should lose behind a pill.
 */
function isActiveCandidate(item: WorkspaceItem): boolean {
  return !item.summary.isInactive || item.summary.status === 'failed';
}

/**
 * `attention` means the user owes the card an answer: unread, failed, a live
 * agent that explicitly asked for input, or one that finished a turn, while its
 * unread badge is already gone.
 */
function isAttentionCandidate(item: WorkspaceItem): boolean {
  return (
    item.summary.status === 'unread' ||
    item.summary.status === 'failed' ||
    item.summary.agentState === 'waiting' ||
    item.summary.agentState === 'ready'
  );
}

/**
 * Ordering applies within siblings: manual by `sortOrder`, recent by the newest
 * activity anywhere below the node. Both fall back to the label.
 */
function orderSiblings(nodes: RenderedNode[], orderBy: SidebarProjectOrderBy): void {
  nodes.sort((left, right) => {
    if (orderBy === 'recent') {
      const recent = right.recentAt - left.recentAt;
      if (recent !== 0) return recent;
    }
    const order = left.node.sortOrder - right.node.sortOrder;
    if (order !== 0) return order;
    return collator.compare(left.node.label, right.node.label);
  });
}
