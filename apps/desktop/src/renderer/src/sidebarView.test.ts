import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIDEBAR_FILTERS,
  DEFAULT_SIDEBAR_VIEW,
  SIDEBAR_VIEW_STORAGE_KEY,
  activeFilterCount,
  areTaskSessionsExpanded,
  parseSidebarView,
  readSidebarView,
  resetSidebarFilters,
  revealTaskFilters,
  serializeSidebarView,
  setGroupCollapsed,
  setInactiveGroupExpanded,
  setLiveSessionsExpand,
  setTaskSessionsCollapsed,
  toggleCollapsedGroup,
  toggleInactiveGroupExpanded,
  toggleTaskSessionsExpanded,
  writeSidebarView,
  type SidebarFilters,
  type SidebarStorage,
  type SidebarViewState,
} from './sidebarView';

function memoryStorage(initial: Record<string, string> = {}): SidebarStorage & {
  values: Record<string, string>;
} {
  const values = { ...initial };
  return {
    values,
    getItem: (key) => values[key] ?? null,
    setItem: (key, value) => {
      values[key] = value;
    },
  };
}

function filters(overrides: Partial<SidebarFilters>): SidebarFilters {
  return { ...DEFAULT_SIDEBAR_FILTERS, projectIds: [], ...overrides };
}

function view(overrides: Partial<SidebarViewState>): SidebarViewState {
  return { ...DEFAULT_SIDEBAR_VIEW, filters: filters({}), ...overrides };
}

const worktree = { projectId: 'p1', kind: 'worktree' } as const;
const checkout = { projectId: 'p1', kind: 'checkout' } as const;

describe('defaults', () => {
  it('groups by project, sorts smartly and shows the calm property set', () => {
    expect(DEFAULT_SIDEBAR_VIEW.groupBy).toBe('project');
    expect(DEFAULT_SIDEBAR_VIEW.sortBy).toBe('smart');
    expect(DEFAULT_SIDEBAR_VIEW.projectOrderBy).toBe('manual');
    expect(DEFAULT_SIDEBAR_VIEW.cardLayout).toBe('detailed');
    expect(DEFAULT_SIDEBAR_VIEW.textSize).toBe('default');
    expect(DEFAULT_SIDEBAR_VIEW.liveSessionsExpand).toBe('always');
    expect(DEFAULT_SIDEBAR_VIEW.collapsedGroups).toEqual({});
    expect(DEFAULT_SIDEBAR_VIEW.expandedInactiveGroups).toEqual({});
    expect(DEFAULT_SIDEBAR_VIEW.collapsedSessionTasks).toEqual({});
    expect(DEFAULT_SIDEBAR_VIEW.expandedSessionTasks).toEqual({});
    expect(DEFAULT_SIDEBAR_VIEW.shownProperties).toEqual({
      // The branch stays one hover away in the card tooltip.
      branch: false,
      gitChanges: true,
      agentActivity: true,
      notes: true,
      relativeTime: false,
      // Workflow badges are opt-in in the redesigned cards.
      workflowStatus: false,
    });
    expect(DEFAULT_SIDEBAR_VIEW.filters).toEqual({
      projectIds: [],
      hideInactive: false,
      exceptMainCheckout: true,
      hideMainCheckout: false,
      quickFilter: 'all',
    });
  });
});

describe('persisted view', () => {
  it('round-trips through storage', () => {
    const storage = memoryStorage();
    const stored = view({
      groupBy: 'status',
      sortBy: 'recent',
      cardLayout: 'compact',
      textSize: 'large',
      liveSessionsExpand: 'selected',
      collapsedGroups: { 'status:active': true },
      expandedInactiveGroups: { 'project:p1': true },
      collapsedSessionTasks: { 'task-1': true },
      expandedSessionTasks: { 'task-2': true },
      filters: filters({ projectIds: ['p1'], hideInactive: true, quickFilter: 'attention' }),
      shownProperties: {
        branch: true,
        gitChanges: true,
        agentActivity: false,
        notes: true,
        relativeTime: true,
        workflowStatus: true,
      },
    });

    writeSidebarView(storage, stored);

    expect(readSidebarView(storage)).toEqual(stored);
    expect(readSidebarView(memoryStorage())).toEqual(DEFAULT_SIDEBAR_VIEW);
    expect(readSidebarView(null)).toEqual(DEFAULT_SIDEBAR_VIEW);
  });

  it('recovers from malformed storage', () => {
    const storage = memoryStorage({ [SIDEBAR_VIEW_STORAGE_KEY]: '{"groupBy":' });
    expect(readSidebarView(storage)).toEqual(DEFAULT_SIDEBAR_VIEW);

    expect(parseSidebarView(null)).toBeNull();
    expect(parseSidebarView('')).toBeNull();
    expect(parseSidebarView('{')).toBeNull();
    expect(parseSidebarView('null')).toBeNull();
    expect(parseSidebarView('[]')).toBeNull();
    expect(parseSidebarView('"project"')).toBeNull();
  });

  it('keeps valid fields and defaults the invalid ones', () => {
    const parsed = parseSidebarView(
      JSON.stringify({
        groupBy: 'status',
        sortBy: 'sideways',
        projectOrderBy: 'recent',
        cardLayout: 'huge',
        textSize: 'gigantic',
        liveSessionsExpand: 'sometimes',
        shownProperties: { branch: true, gitChanges: 'yes' },
        collapsedGroups: { 'project:p1': true, 'project:p2': false },
        collapsedSessionTasks: { 'task-1': true, 'task-2': false },
        expandedSessionTasks: { 'task-3': true, 'task-4': false },
        filters: { projectIds: ['p1', 7, 'p1'], hideInactive: true, hideMainCheckout: 'no' },
      }),
    );

    expect(parsed).toEqual({
      groupBy: 'status',
      sortBy: 'smart',
      projectOrderBy: 'recent',
      cardLayout: 'detailed',
      textSize: 'default',
      liveSessionsExpand: 'always',
      shownProperties: {
        branch: true,
        gitChanges: true,
        agentActivity: true,
        notes: true,
        relativeTime: false,
        workflowStatus: false,
      },
      collapsedGroups: { 'project:p1': true },
      expandedInactiveGroups: {},
      collapsedSessionTasks: { 'task-1': true },
      expandedSessionTasks: { 'task-3': true },
      filters: {
        projectIds: ['p1'],
        hideInactive: true,
        exceptMainCheckout: true,
        hideMainCheckout: false,
        quickFilter: 'all',
      },
    });
  });

  it('falls back to the safe quick filter and workflow toggle', () => {
    const parsed = parseSidebarView(
      JSON.stringify({
        shownProperties: { workflowStatus: 'yes' },
        filters: { quickFilter: 'everything' },
      }),
    );

    expect(parsed?.shownProperties.workflowStatus).toBe(false);
    expect(parsed?.filters.quickFilter).toBe('all');

    const kept = parseSidebarView(
      JSON.stringify({
        shownProperties: { workflowStatus: true },
        filters: { quickFilter: 'attention' },
      }),
    );
    expect(kept?.shownProperties.workflowStatus).toBe(true);
    expect(kept?.filters.quickFilter).toBe('attention');
    expect(serializeSidebarView(kept ?? DEFAULT_SIDEBAR_VIEW)).toContain(
      '"quickFilter":"attention"',
    );
  });

  it('keeps an old stored view readable', () => {
    // Written before the readability pass: no quick filter, no workflow toggle,
    // no text size, no relative time and no expanded-session overrides.
    const legacy = JSON.stringify({
      groupBy: 'project',
      sortBy: 'smart',
      shownProperties: { branch: true, gitChanges: true, agentActivity: true, notes: true },
      filters: { projectIds: [], hideInactive: false, exceptMainCheckout: true },
    });

    const parsed = parseSidebarView(legacy);
    expect(parsed?.filters.quickFilter).toBe('all');
    expect(parsed?.shownProperties.workflowStatus).toBe(false);
    expect(parsed?.shownProperties.relativeTime).toBe(false);
    expect(parsed?.textSize).toBe('default');
    expect(parsed?.liveSessionsExpand).toBe('always');
    expect(parsed?.expandedInactiveGroups).toEqual({});
    expect(parsed?.collapsedSessionTasks).toEqual({});
    expect(parsed?.expandedSessionTasks).toEqual({});
  });

  it('parses a partial object without losing the rest of the defaults', () => {
    expect(parseSidebarView('{"groupBy":"none"}')).toEqual(view({ groupBy: 'none' }));
    expect(parseSidebarView('{"textSize":"compact"}')).toEqual(view({ textSize: 'compact' }));
    expect(serializeSidebarView(DEFAULT_SIDEBAR_VIEW)).toContain('"cardLayout":"detailed"');
    expect(serializeSidebarView(DEFAULT_SIDEBAR_VIEW)).toContain('"textSize":"default"');
    expect(serializeSidebarView(DEFAULT_SIDEBAR_VIEW)).toContain('"liveSessionsExpand":"always"');
    expect(serializeSidebarView(view({ liveSessionsExpand: 'selected' }))).toContain(
      '"liveSessionsExpand":"selected"',
    );
  });
});

describe('filters', () => {
  it('counts the rules that are narrowing the list', () => {
    expect(activeFilterCount(filters({}))).toBe(0);
    // `exceptMainCheckout` only modifies `hideInactive`, so it is not a rule.
    expect(activeFilterCount(filters({ exceptMainCheckout: false }))).toBe(0);
    expect(activeFilterCount(filters({ projectIds: ['p1'] }))).toBe(1);
    expect(activeFilterCount(filters({ hideInactive: true }))).toBe(1);
    expect(activeFilterCount(filters({ hideMainCheckout: true }))).toBe(1);
    expect(activeFilterCount(filters({ quickFilter: 'active' }))).toBe(1);
    expect(activeFilterCount(filters({ quickFilter: 'attention' }))).toBe(1);
    expect(
      activeFilterCount(
        filters({ projectIds: ['p1', 'p2'], hideInactive: true, hideMainCheckout: true }),
      ),
    ).toBe(3);
    expect(
      activeFilterCount(
        filters({
          projectIds: ['p1'],
          hideInactive: true,
          hideMainCheckout: true,
          quickFilter: 'attention',
        }),
      ),
    ).toBe(4);
  });

  it('resets every rule', () => {
    const reset = resetSidebarFilters();
    expect(reset).toEqual(DEFAULT_SIDEBAR_FILTERS);
    expect(reset.quickFilter).toBe('all');
    expect(activeFilterCount(reset)).toBe(0);
    // A fresh object, so the caller can keep mutating its copy.
    expect(reset.projectIds).not.toBe(DEFAULT_SIDEBAR_FILTERS.projectIds);
  });

  describe('revealing a hidden task', () => {
    it('leaves a visible task alone and returns the same view', () => {
      const current = view({});
      expect(revealTaskFilters(current, worktree, false)).toBe(current);
      expect(revealTaskFilters(view({}), checkout, false)).toEqual(view({}));
    });

    it('adds the project to a project filter instead of clearing it', () => {
      const current = view({ filters: filters({ projectIds: ['p2'], hideInactive: true }) });
      const revealed = revealTaskFilters(current, worktree, false);

      expect(revealed.filters.projectIds).toEqual(['p2', 'p1']);
      // The unrelated rule survives.
      expect(revealed.filters.hideInactive).toBe(true);
      expect(current.filters.projectIds).toEqual(['p2']);
      expect(revealTaskFilters(revealed, worktree, false)).toBe(revealed);
    });

    it('unhides the main checkout but keeps the other checkout rules', () => {
      const current = view({ filters: filters({ hideMainCheckout: true }) });
      const revealed = revealTaskFilters(current, checkout, false);

      expect(revealed.filters.hideMainCheckout).toBe(false);
      expect(revealed.filters.hideInactive).toBe(false);
      // A worktree is not hidden by the main-checkout rule.
      const worktreeView = view({ filters: filters({ hideMainCheckout: true }) });
      expect(revealTaskFilters(worktreeView, worktree, false)).toBe(worktreeView);
    });

    it('unhides an inactive task only when hideInactive blocks it', () => {
      const current = view({ filters: filters({ hideInactive: true, exceptMainCheckout: false }) });
      expect(revealTaskFilters(current, worktree, true).filters.hideInactive).toBe(false);

      // Active tasks and the excepted main checkout are not blocked by the rule.
      const active = view({ filters: filters({ hideInactive: true }) });
      expect(revealTaskFilters(active, worktree, false)).toBe(active);
      expect(revealTaskFilters(active, checkout, true)).toBe(active);

      const noException = view({
        filters: filters({ hideInactive: true, exceptMainCheckout: false }),
      });
      expect(revealTaskFilters(noException, checkout, true).filters.hideInactive).toBe(false);
    });

    it('drops an active quick filter that would hide an inactive task', () => {
      const current = view({ filters: filters({ quickFilter: 'active' }) });

      const revealed = revealTaskFilters(current, worktree, true);
      expect(revealed.filters.quickFilter).toBe('all');
      expect(current.filters.quickFilter).toBe('active');

      // An active task is not blocked by the same pill.
      expect(revealTaskFilters(current, worktree, false)).toBe(current);
    });

    it('drops an attention quick filter that would hide a task without attention', () => {
      const current = view({ filters: filters({ quickFilter: 'attention' }) });

      expect(revealTaskFilters(current, worktree, false, false).filters.quickFilter).toBe('all');
      // Without the optional fourth argument the task is treated as hidden.
      expect(revealTaskFilters(current, worktree, false).filters.quickFilter).toBe('all');
      // A task with attention survives the pill untouched.
      expect(revealTaskFilters(current, worktree, false, true)).toBe(current);
    });

    it('keeps the quick filter while fixing an unrelated rule', () => {
      const current = view({ filters: filters({ quickFilter: 'active', hideMainCheckout: true }) });
      const revealed = revealTaskFilters(current, checkout, false);

      expect(revealed.filters.hideMainCheckout).toBe(false);
      expect(revealed.filters.quickFilter).toBe('active');
    });
  });
});

describe('collapsed groups', () => {
  it('toggles a group key without touching the others', () => {
    const current = view({ collapsedGroups: { 'project:p2': true } });
    const collapsed = toggleCollapsedGroup(current, 'project:p1');

    expect(collapsed.collapsedGroups).toEqual({ 'project:p2': true, 'project:p1': true });
    expect(current.collapsedGroups).toEqual({ 'project:p2': true });
    expect(toggleCollapsedGroup(collapsed, 'project:p1').collapsedGroups).toEqual({
      'project:p2': true,
    });
  });

  it('sets a known state and ignores a no-op', () => {
    const current = view({});
    expect(setGroupCollapsed(current, 'project:p1', true).collapsedGroups).toEqual({
      'project:p1': true,
    });
    expect(setGroupCollapsed(current, 'project:p1', false)).toBe(current);

    const collapsed = setGroupCollapsed(current, 'project:p1', true);
    expect(setGroupCollapsed(collapsed, 'project:p1', true)).toBe(collapsed);
    expect(setGroupCollapsed(collapsed, 'project:p1', false).collapsedGroups).toEqual({});
  });
});

describe('expanded inactive groups', () => {
  it('stores an explicit expansion per project key', () => {
    const current = view({});
    const expanded = setInactiveGroupExpanded(current, 'project:p1', true);

    expect(expanded.expandedInactiveGroups).toEqual({ 'project:p1': true });
    expect(current.expandedInactiveGroups).toEqual({});
    expect(setInactiveGroupExpanded(expanded, 'project:p1', true)).toBe(expanded);
    expect(setInactiveGroupExpanded(expanded, 'project:p1', false).expandedInactiveGroups).toEqual(
      {},
    );
  });

  it('toggles the way the fold row does', () => {
    const current = view({});
    const expanded = toggleInactiveGroupExpanded(current, 'project:p1');
    expect(expanded.expandedInactiveGroups).toEqual({ 'project:p1': true });
    expect(toggleInactiveGroupExpanded(expanded, 'project:p1').expandedInactiveGroups).toEqual({});
  });
});

describe('collapsed session lists', () => {
  it('expands every workspace by default', () => {
    const current = view({});

    expect(areTaskSessionsExpanded(current, 'task-1', true)).toBe(true);
    expect(areTaskSessionsExpanded(current, 'task-1', false)).toBe(true);
  });

  it('expands only the selected workspace in selected mode', () => {
    const current = view({ liveSessionsExpand: 'selected' });

    expect(areTaskSessionsExpanded(current, 'task-1', true)).toBe(true);
    expect(areTaskSessionsExpanded(current, 'task-1', false)).toBe(false);
  });

  it('lets an explicit collapse win over both modes', () => {
    const always = view({ collapsedSessionTasks: { 'task-1': true } });
    expect(areTaskSessionsExpanded(always, 'task-1', true)).toBe(false);
    expect(areTaskSessionsExpanded(always, 'task-1', false)).toBe(false);

    const selected = view({
      liveSessionsExpand: 'selected',
      collapsedSessionTasks: { 'task-1': true },
    });
    expect(areTaskSessionsExpanded(selected, 'task-1', true)).toBe(false);
    expect(areTaskSessionsExpanded(selected, 'task-2', false)).toBe(false);
  });

  it('lets an explicit expansion win over both modes', () => {
    const selected = view({
      liveSessionsExpand: 'selected',
      expandedSessionTasks: { 'task-1': true },
    });
    expect(areTaskSessionsExpanded(selected, 'task-1', false)).toBe(true);
    expect(areTaskSessionsExpanded(selected, 'task-2', false)).toBe(false);

    const always = view({ expandedSessionTasks: { 'task-1': true } });
    expect(areTaskSessionsExpanded(always, 'task-1', false)).toBe(true);
  });

  it('switches the global mode and clears the per-task overrides', () => {
    const current = view({
      collapsedSessionTasks: { 'task-1': true },
      expandedSessionTasks: { 'task-2': true },
    });
    const selected = setLiveSessionsExpand(current, 'selected');

    expect(selected.liveSessionsExpand).toBe('selected');
    // The new mode applies to every card instead of being shadowed.
    expect(selected.collapsedSessionTasks).toEqual({});
    expect(selected.expandedSessionTasks).toEqual({});
    expect(areTaskSessionsExpanded(selected, 'task-1', false)).toBe(false);
    // The original view stays untouched.
    expect(current.collapsedSessionTasks).toEqual({ 'task-1': true });

    const back = setLiveSessionsExpand(selected, 'always');
    expect(back.liveSessionsExpand).toBe('always');
    expect(areTaskSessionsExpanded(back, 'task-1', false)).toBe(true);
  });

  it('returns the same view when the mode does not change', () => {
    const current = view({ collapsedSessionTasks: { 'task-1': true } });
    expect(setLiveSessionsExpand(current, 'always')).toBe(current);

    const selected = setLiveSessionsExpand(current, 'selected');
    expect(setLiveSessionsExpand(selected, 'selected')).toBe(selected);
  });

  it('stores an explicit collapse and clears the opposite override', () => {
    const current = view({ expandedSessionTasks: { 'task-1': true } });
    const collapsed = setTaskSessionsCollapsed(current, 'task-1', true);

    expect(collapsed.collapsedSessionTasks).toEqual({ 'task-1': true });
    expect(collapsed.expandedSessionTasks).toEqual({});
    expect(current.collapsedSessionTasks).toEqual({});
    expect(setTaskSessionsCollapsed(collapsed, 'task-1', true)).toBe(collapsed);

    const expanded = setTaskSessionsCollapsed(collapsed, 'task-1', false);
    expect(expanded.collapsedSessionTasks).toEqual({});
    expect(expanded.expandedSessionTasks).toEqual({ 'task-1': true });
  });

  it('toggles from the always-expanded default', () => {
    const current = view({});

    // Every card starts open, so the first click collapses it.
    const closed = toggleTaskSessionsExpanded(current, 'task-1', true);
    expect(areTaskSessionsExpanded(closed, 'task-1', true)).toBe(false);
    expect(areTaskSessionsExpanded(closed, 'task-1', false)).toBe(false);
    // The other cards keep the global default.
    expect(areTaskSessionsExpanded(closed, 'task-2', false)).toBe(true);

    // The second click re-expands the same card.
    const reopened = toggleTaskSessionsExpanded(closed, 'task-1', false);
    expect(areTaskSessionsExpanded(reopened, 'task-1', false)).toBe(true);
  });

  it('toggles from the selected-only mode', () => {
    const current = view({ liveSessionsExpand: 'selected' });

    // An unselected card starts closed; the first click opens it for good.
    const opened = toggleTaskSessionsExpanded(current, 'task-1', false);
    expect(areTaskSessionsExpanded(opened, 'task-1', false)).toBe(true);

    const closed = toggleTaskSessionsExpanded(opened, 'task-1', true);
    expect(areTaskSessionsExpanded(closed, 'task-1', true)).toBe(false);
    expect(areTaskSessionsExpanded(closed, 'task-1', false)).toBe(false);

    // The mode no longer decides: the override does.
    const reopened = toggleTaskSessionsExpanded(closed, 'task-1', false);
    expect(areTaskSessionsExpanded(reopened, 'task-1', false)).toBe(true);
    expect(areTaskSessionsExpanded(reopened, 'task-2', false)).toBe(false);
  });
});
