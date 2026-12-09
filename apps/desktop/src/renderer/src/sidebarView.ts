import type { Task } from '@nest/shared';

/**
 * Sidebar view settings: how the task list is grouped, sorted and filtered.
 *
 * The settings are a local UI preference (`localStorage`), not a project or
 * task property, so they never travel through the RPC layer or SQLite.
 */
export const SIDEBAR_VIEW_STORAGE_KEY = 'nest.sidebarView';

export type SidebarGroupBy = 'project' | 'status' | 'none';
export type SidebarSortBy = 'smart' | 'recent' | 'name' | 'manual';
export type SidebarProjectOrderBy = 'manual' | 'recent';
export type SidebarCardLayout = 'detailed' | 'compact';
/**
 * How large the sidebar text renders. `default` matches the base scale, so the
 * choice only nudges `--sidebar-text-scale` on the panel root.
 */
export type SidebarTextSize = 'compact' | 'default' | 'large';
/**
 * Which cards open their inline live-session list by default. `always` keeps
 * every card open, `selected` keeps only the selected workspace open.
 */
export type SidebarLiveSessionsExpand = 'always' | 'selected';

/**
 * The quick-filter pills above the list: every task, the ones that still have
 * a live session or unread output, or only the ones that want an answer.
 */
export type SidebarQuickFilter = 'all' | 'active' | 'attention';

/** Which facts a task card shows; the noisy ones are opt-in. */
export interface SidebarShownProperties {
  /**
   * The branch line under the title. Off by default: the branch is often long
   * or already the title, and the card tooltip still carries it.
   */
  branch: boolean;
  gitChanges: boolean;
  agentActivity: boolean;
  notes: boolean;
  /** The right-edge timestamp of row 1; off by default to keep the row calm. */
  relativeTime: boolean;
  /**
   * The workflow clock/circle badge. Off by default: the status grouping and
   * the card menu already carry that fact, and a redesign opts in.
   */
  workflowStatus: boolean;
}

/** Filter rules; `projectIds` is empty when every project is shown. */
export interface SidebarFilters {
  projectIds: string[];
  hideInactive: boolean;
  /**
   * `hideInactive` keeps the main checkout of each project: it is where the
   * user works by hand, so hiding it by accident feels like a lost task.
   */
  exceptMainCheckout: boolean;
  hideMainCheckout: boolean;
  /** Pill-style rule; `'all'` leaves the list alone. */
  quickFilter: SidebarQuickFilter;
}

export interface SidebarViewState {
  groupBy: SidebarGroupBy;
  sortBy: SidebarSortBy;
  projectOrderBy: SidebarProjectOrderBy;
  cardLayout: SidebarCardLayout;
  textSize: SidebarTextSize;
  /** The default state of every card's inline live-session list. */
  liveSessionsExpand: SidebarLiveSessionsExpand;
  shownProperties: SidebarShownProperties;
  /** Group keys the user folded; a missing key means expanded. */
  collapsedGroups: Record<string, boolean>;
  /**
   * Project keys whose automatically folded inactive worktrees the user opened
   * again; a missing key means the smart folding still applies.
   */
  expandedInactiveGroups: Record<string, boolean>;
  /**
   * Task ids whose inline live-session list the user collapsed on purpose. A
   * missing key means the list follows `liveSessionsExpand`, so the card stays
   * open while the global mode says so.
   */
  collapsedSessionTasks: Record<string, boolean>;
  /**
   * Task ids whose inline live-session list the user opened on purpose. This
   * overrides the global mode, so a card stays open even in `'selected'` mode.
   */
  expandedSessionTasks: Record<string, boolean>;
  filters: SidebarFilters;
}

export const DEFAULT_SIDEBAR_FILTERS: SidebarFilters = {
  projectIds: [],
  hideInactive: false,
  exceptMainCheckout: true,
  hideMainCheckout: false,
  quickFilter: 'all',
};

export const DEFAULT_SIDEBAR_SHOWN_PROPERTIES: SidebarShownProperties = {
  // Cleaner default: the branch stays one hover away in the card tooltip.
  branch: false,
  gitChanges: true,
  agentActivity: true,
  notes: true,
  relativeTime: false,
  workflowStatus: false,
};

export const DEFAULT_SIDEBAR_VIEW: SidebarViewState = {
  groupBy: 'project',
  sortBy: 'smart',
  projectOrderBy: 'manual',
  cardLayout: 'detailed',
  textSize: 'default',
  liveSessionsExpand: 'always',
  shownProperties: DEFAULT_SIDEBAR_SHOWN_PROPERTIES,
  collapsedGroups: {},
  expandedInactiveGroups: {},
  collapsedSessionTasks: {},
  expandedSessionTasks: {},
  filters: DEFAULT_SIDEBAR_FILTERS,
};

const GROUP_BY_VALUES: readonly SidebarGroupBy[] = ['project', 'status', 'none'];
const SORT_BY_VALUES: readonly SidebarSortBy[] = ['smart', 'recent', 'name', 'manual'];
const PROJECT_ORDER_BY_VALUES: readonly SidebarProjectOrderBy[] = ['manual', 'recent'];
const CARD_LAYOUT_VALUES: readonly SidebarCardLayout[] = ['detailed', 'compact'];
const TEXT_SIZE_VALUES: readonly SidebarTextSize[] = ['compact', 'default', 'large'];
const LIVE_SESSIONS_EXPAND_VALUES: readonly SidebarLiveSessionsExpand[] = ['always', 'selected'];
const QUICK_FILTER_VALUES: readonly SidebarQuickFilter[] = ['all', 'active', 'attention'];

/** The subset of `Storage` the preference needs. */
export interface SidebarStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface SidebarViewShape {
  groupBy: SidebarGroupBy;
  sortBy: SidebarSortBy;
  projectOrderBy: SidebarProjectOrderBy;
  cardLayout: SidebarCardLayout;
  textSize: SidebarTextSize;
  liveSessionsExpand: SidebarLiveSessionsExpand;
  shownProperties: SidebarShownProperties;
  collapsedGroups: Record<string, boolean>;
  expandedInactiveGroups: Record<string, boolean>;
  collapsedSessionTasks: Record<string, boolean>;
  expandedSessionTasks: Record<string, boolean>;
  filters: SidebarFilters;
}

/**
 * A stored preference, or `null` when the value is missing, malformed or not an
 * object. A single bad field is not a reason to lose the other settings: it
 * falls back to its default instead.
 */
export function parseSidebarView(raw: string | null): SidebarViewState | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;

  const record = parsed as Record<string, unknown>;
  const shownProperties = record.shownProperties;
  const filters = record.filters;

  return {
    groupBy: asEnum(record.groupBy, GROUP_BY_VALUES, DEFAULT_SIDEBAR_VIEW.groupBy),
    sortBy: asEnum(record.sortBy, SORT_BY_VALUES, DEFAULT_SIDEBAR_VIEW.sortBy),
    projectOrderBy: asEnum(
      record.projectOrderBy,
      PROJECT_ORDER_BY_VALUES,
      DEFAULT_SIDEBAR_VIEW.projectOrderBy,
    ),
    cardLayout: asEnum(record.cardLayout, CARD_LAYOUT_VALUES, DEFAULT_SIDEBAR_VIEW.cardLayout),
    textSize: asEnum(record.textSize, TEXT_SIZE_VALUES, DEFAULT_SIDEBAR_VIEW.textSize),
    liveSessionsExpand: asEnum(
      record.liveSessionsExpand,
      LIVE_SESSIONS_EXPAND_VALUES,
      DEFAULT_SIDEBAR_VIEW.liveSessionsExpand,
    ),
    shownProperties: parseShownProperties(shownProperties),
    collapsedGroups: parseBooleanMap(record.collapsedGroups),
    expandedInactiveGroups: parseBooleanMap(record.expandedInactiveGroups),
    collapsedSessionTasks: parseBooleanMap(record.collapsedSessionTasks),
    expandedSessionTasks: parseBooleanMap(record.expandedSessionTasks),
    filters: parseFilters(filters),
  };
}

export function serializeSidebarView(view: SidebarViewState): string {
  const shape: SidebarViewShape = {
    groupBy: view.groupBy,
    sortBy: view.sortBy,
    projectOrderBy: view.projectOrderBy,
    cardLayout: view.cardLayout,
    textSize: view.textSize,
    liveSessionsExpand: view.liveSessionsExpand,
    shownProperties: {
      branch: view.shownProperties.branch,
      gitChanges: view.shownProperties.gitChanges,
      agentActivity: view.shownProperties.agentActivity,
      notes: view.shownProperties.notes,
      relativeTime: view.shownProperties.relativeTime,
      workflowStatus: view.shownProperties.workflowStatus,
    },
    collapsedGroups: { ...view.collapsedGroups },
    expandedInactiveGroups: { ...view.expandedInactiveGroups },
    collapsedSessionTasks: { ...view.collapsedSessionTasks },
    expandedSessionTasks: { ...view.expandedSessionTasks },
    filters: {
      projectIds: [...view.filters.projectIds],
      hideInactive: view.filters.hideInactive,
      exceptMainCheckout: view.filters.exceptMainCheckout,
      hideMainCheckout: view.filters.hideMainCheckout,
      quickFilter: view.filters.quickFilter,
    },
  };
  return JSON.stringify(shape);
}

/** Reads the stored view; anything unusable falls back to the defaults. */
export function readSidebarView(storage: SidebarStorage | null): SidebarViewState {
  const stored = storage ? parseSidebarView(safeGet(storage)) : null;
  return stored ?? copySidebarView(DEFAULT_SIDEBAR_VIEW);
}

export function writeSidebarView(storage: SidebarStorage | null, view: SidebarViewState): void {
  if (!storage) return;
  try {
    storage.setItem(SIDEBAR_VIEW_STORAGE_KEY, serializeSidebarView(view));
  } catch {
    // A full or disabled storage is not a reason to break the sidebar.
  }
}

/**
 * How many filter rules are narrowing the list right now; `exceptMainCheckout`
 * only modifies `hideInactive`, so it is not a rule of its own. A quick filter
 * other than `'all'` narrows the list too, so it counts as one rule.
 */
export function activeFilterCount(filters: SidebarFilters): number {
  let count = 0;
  if (filters.projectIds.length > 0) count += 1;
  if (filters.hideInactive) count += 1;
  if (filters.hideMainCheckout) count += 1;
  if (filters.quickFilter !== 'all') count += 1;
  return count;
}

export function resetSidebarFilters(): SidebarFilters {
  return { ...DEFAULT_SIDEBAR_FILTERS, projectIds: [] };
}

/**
 * "Show this task": drop only the filter rules that would hide it, and keep
 * every other rule the user set. An inactive main checkout is not hidden by
 * `hideInactive` while `exceptMainCheckout` holds, so that rule stays. The
 * quick filter falls back to `'all'` when it is the rule in the way; the
 * optional `hasAttention` is what the caller's summary reports, and without it
 * an `'attention'` quick filter is treated as hiding the task.
 */
export function revealTaskFilters(
  view: SidebarViewState,
  task: Pick<Task, 'projectId' | 'kind'>,
  isInactive: boolean,
  hasAttention?: boolean,
): SidebarViewState {
  const filters = view.filters;

  let projectIds = filters.projectIds;
  if (projectIds.length > 0 && !projectIds.includes(task.projectId)) {
    projectIds = [...projectIds, task.projectId];
  }

  const hideMainCheckout =
    task.kind === 'checkout' && filters.hideMainCheckout ? false : filters.hideMainCheckout;

  const hiddenByInactive =
    filters.hideInactive && isInactive && !(task.kind === 'checkout' && filters.exceptMainCheckout);
  const hideInactive = hiddenByInactive ? false : filters.hideInactive;

  const hiddenByQuickFilter =
    (filters.quickFilter === 'active' && isInactive) ||
    (filters.quickFilter === 'attention' && hasAttention !== true);
  const quickFilter = hiddenByQuickFilter ? 'all' : filters.quickFilter;

  if (
    projectIds === filters.projectIds &&
    hideMainCheckout === filters.hideMainCheckout &&
    hideInactive === filters.hideInactive &&
    quickFilter === filters.quickFilter
  ) {
    return view;
  }

  return {
    ...view,
    filters: { ...filters, projectIds, hideInactive, hideMainCheckout, quickFilter },
  };
}

export function toggleCollapsedGroup(view: SidebarViewState, groupKey: string): SidebarViewState {
  return setGroupCollapsed(view, groupKey, view.collapsedGroups[groupKey] !== true);
}

export function setGroupCollapsed(
  view: SidebarViewState,
  groupKey: string,
  collapsed: boolean,
): SidebarViewState {
  if ((view.collapsedGroups[groupKey] === true) === collapsed) return view;
  const collapsedGroups = { ...view.collapsedGroups };
  if (collapsed) collapsedGroups[groupKey] = true;
  else delete collapsedGroups[groupKey];
  return { ...view, collapsedGroups };
}

/**
 * Opens or re-folds the inactive worktrees a project folded automatically. The
 * stored flag means "expanded", the opposite of `collapsedGroups`.
 */
export function setInactiveGroupExpanded(
  view: SidebarViewState,
  groupKey: string,
  expanded: boolean,
): SidebarViewState {
  if ((view.expandedInactiveGroups[groupKey] === true) === expanded) return view;
  const expandedInactiveGroups = { ...view.expandedInactiveGroups };
  if (expanded) expandedInactiveGroups[groupKey] = true;
  else delete expandedInactiveGroups[groupKey];
  return { ...view, expandedInactiveGroups };
}

export function toggleInactiveGroupExpanded(
  view: SidebarViewState,
  groupKey: string,
): SidebarViewState {
  return setInactiveGroupExpanded(view, groupKey, view.expandedInactiveGroups[groupKey] !== true);
}

/**
 * Whether a workspace shows its inline live-session list right now. An explicit
 * per-task choice always wins; otherwise the global `liveSessionsExpand` mode
 * decides: `'always'` keeps every card open, `'selected'` opens only the
 * selected workspace so the other cards stay a single scannable row.
 */
export function areTaskSessionsExpanded(
  view: SidebarViewState,
  taskId: string,
  isSelected: boolean,
): boolean {
  if (view.collapsedSessionTasks[taskId] === true) return false;
  if (view.expandedSessionTasks[taskId] === true) return true;
  if (view.liveSessionsExpand === 'selected') return isSelected;
  return true;
}

/**
 * Switches the global default for the inline live-session lists. Both override
 * maps are dropped on a real change, so the new mode applies to every card at
 * once instead of being shadowed by a stale per-task choice.
 */
export function setLiveSessionsExpand(
  view: SidebarViewState,
  mode: SidebarLiveSessionsExpand,
): SidebarViewState {
  if (view.liveSessionsExpand === mode) return view;
  return { ...view, liveSessionsExpand: mode, collapsedSessionTasks: {}, expandedSessionTasks: {} };
}

/**
 * Collapses or re-expands a workspace's inline live-session list. Both maps are
 * kept in sync: an explicit choice always clears the opposite one.
 */
export function setTaskSessionsCollapsed(
  view: SidebarViewState,
  taskId: string,
  collapsed: boolean,
): SidebarViewState {
  const wasCollapsed = view.collapsedSessionTasks[taskId] === true;
  const wasExpanded = view.expandedSessionTasks[taskId] === true;
  if (collapsed ? wasCollapsed && !wasExpanded : wasExpanded && !wasCollapsed) return view;

  const collapsedSessionTasks = { ...view.collapsedSessionTasks };
  const expandedSessionTasks = { ...view.expandedSessionTasks };
  if (collapsed) {
    collapsedSessionTasks[taskId] = true;
    delete expandedSessionTasks[taskId];
  } else {
    expandedSessionTasks[taskId] = true;
    delete collapsedSessionTasks[taskId];
  }
  return { ...view, collapsedSessionTasks, expandedSessionTasks };
}

/**
 * Flips the visible state of a workspace's session list. `currentlyExpanded` is
 * what the card shows, so the click always does what it looks like it does.
 */
export function toggleTaskSessionsExpanded(
  view: SidebarViewState,
  taskId: string,
  currentlyExpanded: boolean,
): SidebarViewState {
  return setTaskSessionsCollapsed(view, taskId, currentlyExpanded);
}

function safeGet(storage: SidebarStorage): string | null {
  try {
    return storage.getItem(SIDEBAR_VIEW_STORAGE_KEY);
  } catch {
    return null;
  }
}

function copySidebarView(view: SidebarViewState): SidebarViewState {
  return parseSidebarView(serializeSidebarView(view)) ?? { ...DEFAULT_SIDEBAR_VIEW };
}

function asEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function parseShownProperties(value: unknown): SidebarShownProperties {
  const defaults = DEFAULT_SIDEBAR_SHOWN_PROPERTIES;
  if (typeof value !== 'object' || value === null) return { ...defaults };
  const record = value as Record<string, unknown>;
  return {
    branch: asBoolean(record.branch, defaults.branch),
    gitChanges: asBoolean(record.gitChanges, defaults.gitChanges),
    agentActivity: asBoolean(record.agentActivity, defaults.agentActivity),
    notes: asBoolean(record.notes, defaults.notes),
    relativeTime: asBoolean(record.relativeTime, defaults.relativeTime),
    workflowStatus: asBoolean(record.workflowStatus, defaults.workflowStatus),
  };
}

function parseBooleanMap(value: unknown): Record<string, boolean> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const entries: Record<string, boolean> = {};
  for (const [key, flag] of Object.entries(value as Record<string, unknown>)) {
    if (flag === true) entries[key] = true;
  }
  return entries;
}

function parseFilters(value: unknown): SidebarFilters {
  const defaults = DEFAULT_SIDEBAR_FILTERS;
  if (typeof value !== 'object' || value === null) {
    return { ...defaults, projectIds: [] };
  }
  const record = value as Record<string, unknown>;
  const projectIds = Array.isArray(record.projectIds)
    ? record.projectIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  return {
    projectIds: [...new Set(projectIds)],
    hideInactive: asBoolean(record.hideInactive, defaults.hideInactive),
    exceptMainCheckout: asBoolean(record.exceptMainCheckout, defaults.exceptMainCheckout),
    hideMainCheckout: asBoolean(record.hideMainCheckout, defaults.hideMainCheckout),
    quickFilter: asEnum(record.quickFilter, QUICK_FILTER_VALUES, defaults.quickFilter),
  };
}
