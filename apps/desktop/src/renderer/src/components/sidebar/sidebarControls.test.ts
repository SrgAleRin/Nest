import type { Project } from '@nest/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SIDEBAR_VIEW, type SidebarViewState } from '../../sidebarView';
import { groupHeaderKind, groupHeaderKindClass, type GroupHeaderRowData } from './GroupHeaderRow';
import { mergedCleanupLabel } from './ProjectContextMenu';
import { SidebarOptionsMenu, MANUAL_ORDER_HINT } from './SidebarOptionsMenu';
import { nextQuickFilter, SidebarToolbar } from './SidebarToolbar';
import type { SidebarQuickFilterCounts } from './SidebarToolbar';

function project(): Project {
  return {
    id: 'p1',
    name: 'nest',
    path: 'D:/repo/nest',
    setupScript: null,
    defaultBaseRef: 'origin/main',
    sortOrder: 0,
    hidden: false,
    createdAt: '2024-01-01T00:00:00.000Z',
  };
}

function folderRow(): GroupHeaderRowData {
  return {
    kind: 'folder-header',
    key: 'folder:repo',
    rootIds: ['p1'],
    path: 'D:/repo',
    label: 'repo',
    qualifier: null,
    depth: 0,
    projectCount: 1,
    count: 2,
    collapsed: false,
    unreadCount: 0,
    failedCount: 0,
  };
}

function projectRow(): GroupHeaderRowData {
  return {
    kind: 'group-header',
    key: 'project:p1',
    groupType: 'project',
    project: project(),
    label: 'nest',
    qualifier: null,
    fullPath: 'D:/repo/nest',
    rootIds: [],
    depth: 0,
    count: 3,
    collapsed: false,
    unreadCount: 0,
    failedCount: 0,
  };
}

function statusRow(): GroupHeaderRowData {
  return {
    kind: 'group-header',
    key: 'status:in_progress',
    groupType: 'status',
    workflowStatus: 'in_progress',
    label: 'In progress',
    qualifier: null,
    fullPath: null,
    rootIds: [],
    depth: 0,
    count: 1,
    collapsed: false,
    unreadCount: 0,
    failedCount: 0,
  };
}

function pinnedRow(): GroupHeaderRowData {
  return {
    kind: 'pinned-header',
    key: 'pinned',
    depth: 0,
    count: 1,
    collapsed: false,
    unreadCount: 0,
    failedCount: 0,
  };
}

describe('nextQuickFilter', () => {
  it('moves from all to the clicked filter', () => {
    expect(nextQuickFilter('all', 'active')).toBe('active');
    expect(nextQuickFilter('all', 'attention')).toBe('attention');
  });

  it('toggles the active filter back to all', () => {
    expect(nextQuickFilter('active', 'active')).toBe('all');
    expect(nextQuickFilter('attention', 'attention')).toBe('all');
  });

  it('switches between the two narrowing filters', () => {
    expect(nextQuickFilter('active', 'attention')).toBe('attention');
    expect(nextQuickFilter('attention', 'active')).toBe('active');
  });

  it('always returns all when all is clicked', () => {
    expect(nextQuickFilter('all', 'all')).toBe('all');
    expect(nextQuickFilter('active', 'all')).toBe('all');
    expect(nextQuickFilter('attention', 'all')).toBe('all');
  });
});

describe('groupHeaderKindClass', () => {
  it('names a saved composite folder', () => {
    expect(groupHeaderKind(folderRow())).toBe('folder');
    expect(groupHeaderKindClass(folderRow())).toBe('ws-folder-header');
  });

  it('names a git repository differently from a folder', () => {
    expect(groupHeaderKind(projectRow())).toBe('project');
    expect(groupHeaderKindClass(projectRow())).toBe('ws-project-header');
  });

  it('names a status group', () => {
    expect(groupHeaderKind(statusRow())).toBe('status');
    expect(groupHeaderKindClass(statusRow())).toBe('ws-status-header');
  });

  it('names the pinned section', () => {
    expect(groupHeaderKind(pinnedRow())).toBe('pinned');
    expect(groupHeaderKindClass(pinnedRow())).toBe('ws-pinned-header');
  });

  it('never reuses one kind class for another kind', () => {
    const classes = [folderRow(), projectRow(), statusRow(), pinnedRow()].map(groupHeaderKindClass);
    expect(new Set(classes).size).toBe(classes.length);
  });
});

describe('mergedCleanupLabel', () => {
  it('is empty when nothing was merged', () => {
    expect(mergedCleanupLabel(0)).toBeNull();
    expect(mergedCleanupLabel(-2)).toBeNull();
  });

  it('is singular for exactly one merged worktree', () => {
    expect(mergedCleanupLabel(1)).toBe('Clean up 1 merged worktree…');
  });

  it('is plural above one', () => {
    expect(mergedCleanupLabel(2)).toBe('Clean up 2 merged worktrees…');
    expect(mergedCleanupLabel(12)).toBe('Clean up 12 merged worktrees…');
  });
});

interface ElementLike {
  props: Record<string, unknown>;
  type: unknown;
}

/** Depth-first search of the element tree a function component returns. */
function findElement(
  node: unknown,
  match: (props: Record<string, unknown>) => boolean,
): ElementLike | null {
  if (node === null || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, match);
      if (found) return found;
    }
    return null;
  }
  const element = node as ElementLike;
  const props = element.props ?? {};
  if (match(props)) return element;
  return findElement(props.children, match);
}

/**
 * Renders one child component the way React would, so a test can reach the
 * element it returns instead of only the props it was given. Only stateless
 * views may be expanded this way; `OptionRow` is one.
 */
function expand(element: ElementLike): unknown {
  const type = element.type;
  return typeof type === 'function'
    ? (type as (props: Record<string, unknown>) => unknown)(element.props)
    : element;
}

const LIVE_SESSIONS_RADIO_NAME = 'sidebar-live-sessions';

function optionsTree(
  view: SidebarViewState,
  onUpdateView: (updater: (prev: SidebarViewState) => SidebarViewState) => void,
): unknown {
  return SidebarOptionsMenu({ view, projects: [], onUpdateView, onClose: () => undefined });
}

/** The radio input the user actually clicks for one live-session mode. */
function liveSessionsRadio(tree: unknown, mode: 'always' | 'selected'): ElementLike {
  const row = findElement(
    tree,
    (props) => props['name'] === LIVE_SESSIONS_RADIO_NAME && props['value'] === mode,
  );
  expect(row).not.toBeNull();
  const input = findElement(
    expand(row as ElementLike),
    (props) => props['type'] === 'radio' && props['name'] === LIVE_SESSIONS_RADIO_NAME,
  );
  expect(input).not.toBeNull();
  return input as ElementLike;
}

function changeRadio(input: ElementLike): void {
  (input.props['onChange'] as () => void)();
}

/** The updater the menu handed to `onUpdateView` on its last radio change. */
function lastUpdater(mock: {
  mock: { calls: unknown[][] };
}): (prev: SidebarViewState) => SidebarViewState {
  expect(mock.mock.calls).toHaveLength(1);
  return mock.mock.calls[0]?.[0] as (prev: SidebarViewState) => SidebarViewState;
}

describe('SidebarToolbar quick filters', () => {
  function renderToolbar(counts?: SidebarQuickFilterCounts): string {
    return renderToStaticMarkup(
      createElement(SidebarToolbar, {
        searchQuery: '',
        onSearchChange: () => undefined,
        view: DEFAULT_SIDEBAR_VIEW,
        projects: [],
        activeFilters: 0,
        onUpdateView: () => undefined,
        onCollapse: () => undefined,
        onNewTaskDefault: () => undefined,
        counts,
      }),
    );
  }

  it('shows running out of active on the Active pill', () => {
    const html = renderToolbar({ all: 7, active: 5, running: 3, attention: 0 });

    expect(html).toContain('has-running');
    expect(html).toContain('sidebar-quick-filter-label">Active<');
    expect(html).toContain('sidebar-quick-filter-count-running');
    expect(html).toContain('sidebar-quick-filter-running-dot');
    expect(html).toContain('>3<');
    expect(html).toContain('>/5<');
    expect(html).toContain('title="3 running, 5 active"');
  });

  it('drops the redundant total when every active workspace is running', () => {
    const html = renderToolbar({ all: 4, active: 2, running: 2, attention: 0 });

    expect(html).toContain('has-running');
    expect(html).toContain('sidebar-quick-filter-count-running');
    expect(html).toContain('>2<');
    expect(html).not.toContain('sidebar-quick-filter-running-total');
    expect(html).not.toContain('/2<');
  });

  it('keeps the plain count when nothing is running', () => {
    for (const counts of [
      { all: 4, active: 2, running: 0, attention: 0 },
      { all: 4, active: 2, attention: 0 },
    ]) {
      const html = renderToolbar(counts);

      expect(html).not.toContain('has-running');
      expect(html).not.toContain('sidebar-quick-filter-running-dot');
      expect(html).toContain('sidebar-quick-filter-count">2<');
      expect(html).toContain('title="2 active"');
    }
  });

  it('renders All and Attention pills unchanged', () => {
    const html = renderToolbar({ all: 7, active: 5, running: 3, attention: 0 });

    expect(html).toContain('sidebar-quick-filter-label">All<');
    expect(html).toContain('sidebar-quick-filter-count">7<');
    expect(html).toContain('sidebar-quick-filter-label">Attention<');
    expect(html).not.toContain('has-attention');
  });

  it('hides every count when no counts are passed', () => {
    const html = renderToolbar(undefined);

    expect(html).toContain('sidebar-quick-filter-label">Active<');
    expect(html).not.toContain('sidebar-quick-filter-count');
    expect(html).not.toContain('has-running');
  });
});

describe('SidebarOptionsMenu', () => {
  const html = renderToStaticMarkup(
    createElement(SidebarOptionsMenu, {
      view: DEFAULT_SIDEBAR_VIEW,
      projects: [],
      onUpdateView: () => undefined,
      onClose: () => undefined,
    }),
  );

  it('offers the three sidebar text sizes', () => {
    expect(html).toContain('Text size');
    expect(html).toContain('name="sidebar-text-size"');
    expect(html).toContain('Small');
    expect(html).toContain('Default');
    expect(html).toContain('Large');
  });

  it('offers the live-session expansion default', () => {
    expect(html).toContain('Live sessions');
    expect(html).toContain('name="sidebar-live-sessions"');
    expect(html).toContain('Always expanded');
    expect(html).toContain('Selected workspace only');
  });

  it('checks the always-expanded radio for the default view', () => {
    // The section ends where the next one starts, so the `checked` attributes of
    // the property checkboxes cannot be counted by accident.
    const start = html.indexOf('Live sessions');
    const end = html.indexOf('Show properties');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const section = html.slice(start, end);

    expect(section.match(/name="sidebar-live-sessions"/g)).toHaveLength(2);
    expect(section.match(/checked=""/g)).toHaveLength(1);
    // The checked radio comes first, next to its label.
    const checked = section.indexOf('checked=""');
    expect(checked).toBeLessThan(section.indexOf('Always expanded'));
    expect(section.indexOf('Always expanded')).toBeLessThan(
      section.indexOf('Selected workspace only'),
    );
  });

  it('offers the last activity property next to the other shown facts', () => {
    expect(html).toContain('Show properties');
    expect(html).toContain('Last activity');
    expect(html).toContain('Branch name');
  });

  it('explains how to reorder cards by hand', () => {
    expect(html).toContain(MANUAL_ORDER_HINT);
  });

  it('switches to selected-only and drops the per-task overrides', () => {
    const onUpdateView = vi.fn();
    const radio = liveSessionsRadio(optionsTree(DEFAULT_SIDEBAR_VIEW, onUpdateView), 'selected');
    changeRadio(radio);

    const updater = lastUpdater(onUpdateView);
    const previous: SidebarViewState = {
      ...DEFAULT_SIDEBAR_VIEW,
      collapsedSessionTasks: { 'task-1': true },
      expandedSessionTasks: { 'task-2': true },
    };
    const next = updater(previous);

    expect(next).not.toBe(previous);
    expect(next.liveSessionsExpand).toBe('selected');
    // The menu goes through `setLiveSessionsExpand`, so a global switch applies
    // to every card instead of being shadowed by a stale per-task choice.
    expect(next.collapsedSessionTasks).toEqual({});
    expect(next.expandedSessionTasks).toEqual({});
    expect(previous.collapsedSessionTasks).toEqual({ 'task-1': true });
    // `setLiveSessionsExpand` keeps the same view when the mode already holds,
    // which a plain `{ ...prev, liveSessionsExpand }` would not.
    expect(updater(next)).toBe(next);
  });

  it('switches back to always expanded from selected-only', () => {
    const onUpdateView = vi.fn();
    const selectedView: SidebarViewState = {
      ...DEFAULT_SIDEBAR_VIEW,
      liveSessionsExpand: 'selected',
    };
    const radio = liveSessionsRadio(optionsTree(selectedView, onUpdateView), 'always');
    changeRadio(radio);

    const updater = lastUpdater(onUpdateView);
    const previous: SidebarViewState = {
      ...selectedView,
      collapsedSessionTasks: { 'task-1': true },
      expandedSessionTasks: { 'task-2': true },
    };
    const next = updater(previous);

    expect(next.liveSessionsExpand).toBe('always');
    expect(next.collapsedSessionTasks).toEqual({});
    expect(next.expandedSessionTasks).toEqual({});
    expect(updater(next)).toBe(next);
  });
});
