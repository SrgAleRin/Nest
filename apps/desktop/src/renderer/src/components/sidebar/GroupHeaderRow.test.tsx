import type { Project, ProjectBaseCheck } from '@nest/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GroupHeaderRow, type GroupHeaderRowData } from './GroupHeaderRow';

/**
 * The project header carries a small warning dot when the main checkout sits on
 * a branch the project base does not describe. The renderer tests run without a
 * DOM, so the row is checked as static markup.
 */

const ISO = '2026-01-01T00:00:00.000Z';

function project(patch: Partial<Project> = {}): Project {
  return {
    id: 'project-1',
    name: 'nest',
    path: 'D:/repo/nest',
    setupScript: null,
    defaultBaseRef: 'origin/main',
    sortOrder: 0,
    hidden: false,
    createdAt: ISO,
    ...patch,
  };
}

function projectRow(): GroupHeaderRowData {
  return {
    kind: 'group-header',
    key: 'project:project-1',
    groupType: 'project',
    project: project(),
    label: 'nest',
    qualifier: null,
    fullPath: 'D:/repo/nest',
    rootIds: [],
    depth: 0,
    count: 2,
    collapsed: false,
    unreadCount: 0,
    failedCount: 0,
  };
}

const mismatch: ProjectBaseCheck = {
  defaultBaseRef: 'origin/main',
  mainBranch: 'develop',
  mismatchedBranches: ['develop'],
  matches: false,
};

function render(baseMismatch?: ProjectBaseCheck | null): string {
  return renderToStaticMarkup(
    <GroupHeaderRow
      row={projectRow()}
      focused={false}
      baseMismatch={baseMismatch}
      onToggleCollapse={() => undefined}
    />,
  );
}

describe('GroupHeaderRow base mismatch dot', () => {
  it('marks the header and names the main checkout branch when the base does not match', () => {
    const markup = render(mismatch);

    expect(markup).toContain('data-testid="project-base-mismatch-dot"');
    expect(markup).toContain('develop');
  });

  it('marks the header and names a mismatched worktree branch', () => {
    const markup = render({
      defaultBaseRef: 'origin/main',
      mainBranch: 'main',
      mismatchedBranches: ['nest/topic'],
      matches: false,
    });

    expect(markup).toContain('data-testid="project-base-mismatch-dot"');
    expect(markup).toContain('nest/topic');
  });

  it('stays quiet when the base matches', () => {
    expect(render({ ...mismatch, matches: true })).not.toContain('project-base-mismatch-dot');
  });

  it('stays quiet without a check', () => {
    expect(render(undefined)).not.toContain('project-base-mismatch-dot');
    expect(render(null)).not.toContain('project-base-mismatch-dot');
  });
});
