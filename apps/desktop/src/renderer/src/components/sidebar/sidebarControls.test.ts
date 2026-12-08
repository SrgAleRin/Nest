import type { Project } from '@nest/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SIDEBAR_VIEW } from '../../sidebarView';
import { groupHeaderKind, groupHeaderKindClass, type GroupHeaderRowData } from './GroupHeaderRow';
import { mergedCleanupLabel } from './ProjectContextMenu';
import { SidebarOptionsMenu } from './SidebarOptionsMenu';
import { nextQuickFilter } from './SidebarToolbar';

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

  it('offers the last activity property next to the other shown facts', () => {
    expect(html).toContain('Show properties');
    expect(html).toContain('Last activity');
    expect(html).toContain('Branch name');
  });
});
