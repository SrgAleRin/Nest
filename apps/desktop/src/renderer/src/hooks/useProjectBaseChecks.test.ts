import type { Project, ProjectBaseCheck, Task } from '@nest/shared';
import { describe, expect, it } from 'vitest';
import { projectBaseCheckKey, runProjectBaseChecks } from './useProjectBaseChecks';

/**
 * The key decides when the sidebar re-reads `projects.baseCheck`. It runs
 * without a DOM: the effect itself is a thin `client.invoke` loop, so only the
 * inputs that must invalidate it are checked.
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

function task(patch: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    projectId: 'project-1',
    kind: 'worktree',
    slug: 'fix-login',
    title: 'Fix login',
    branch: 'feature/oauth',
    baseRef: 'origin/main',
    workspacePath: 'D:/repo/nest/worktrees/fix-login',
    status: 'active',
    setupError: null,
    workflowStatus: 'in_progress',
    pinned: false,
    sortOrder: 0,
    notes: null,
    archivedAt: null,
    unread: false,
    createdAt: ISO,
    updatedAt: ISO,
    ...patch,
  };
}

function checkout(patch: Partial<Task> = {}): Task {
  return task({
    id: 'checkout-1',
    kind: 'checkout',
    slug: 'main',
    title: 'Main checkout',
    branch: 'main',
    ...patch,
  });
}

describe('projectBaseCheckKey', () => {
  it('changes when a project default base ref changes', () => {
    const before = projectBaseCheckKey([project()], []);
    const after = projectBaseCheckKey([project({ defaultBaseRef: 'origin/develop' })], []);
    expect(after).not.toBe(before);
  });

  it('changes when a checkout task branch changes', () => {
    const before = projectBaseCheckKey([project()], [checkout({ branch: 'main' })]);
    const after = projectBaseCheckKey([project()], [checkout({ branch: 'develop' })]);
    expect(after).not.toBe(before);
  });

  it('changes when a project is added', () => {
    const before = projectBaseCheckKey([project()], []);
    const after = projectBaseCheckKey(
      [project(), project({ id: 'project-2', path: 'D:/repo/other' })],
      [],
    );
    expect(after).not.toBe(before);
  });

  it('ignores the branch of a worktree task', () => {
    const before = projectBaseCheckKey([project()], [task({ branch: 'feature/oauth' })]);
    const after = projectBaseCheckKey([project()], [task({ branch: 'feature/billing' })]);
    expect(after).toBe(before);
  });

  it('changes when the project list order changes', () => {
    const first = project();
    const second = project({ id: 'project-2', path: 'D:/repo/other' });
    expect(projectBaseCheckKey([first, second], [])).not.toBe(
      projectBaseCheckKey([second, first], []),
    );
  });

  it('keeps checkout ordering insignificant', () => {
    const a = checkout({ id: 'checkout-a', projectId: 'project-1', branch: 'main' });
    const b = checkout({ id: 'checkout-b', projectId: 'project-2', branch: 'develop' });
    expect(projectBaseCheckKey([project()], [a, b])).toBe(projectBaseCheckKey([project()], [b, a]));
  });
});

function check(patch: Partial<ProjectBaseCheck> = {}): ProjectBaseCheck {
  return {
    defaultBaseRef: 'origin/main',
    mainBranch: 'main',
    mismatchedBranches: [],
    matches: true,
    ...patch,
  };
}

describe('runProjectBaseChecks', () => {
  it('caps concurrency and still checks every project', async () => {
    const ids = ['project-1', 'project-2', 'project-3', 'project-4', 'project-5'];
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    const results = await runProjectBaseChecks(
      ids,
      async (projectId) => {
        started.push(projectId);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return check();
      },
      { concurrency: 2 },
    );
    expect(peak).toBe(2);
    expect(started).toHaveLength(5);
    expect(Object.keys(results).sort()).toEqual([...ids].sort());
  });

  it('checks the priority project before the rest', async () => {
    const started: string[] = [];
    await runProjectBaseChecks(
      ['a', 'b', 'c'],
      async (projectId) => {
        started.push(projectId);
        return check();
      },
      { concurrency: 1, priorityProjectId: 'c' },
    );
    expect(started).toEqual(['c', 'a', 'b']);
  });

  it('omits failed projects without aborting the rest', async () => {
    const results = await runProjectBaseChecks(
      ['a', 'b', 'c'],
      async (projectId) => {
        if (projectId === 'b') throw new Error('git failed');
        return check();
      },
      { concurrency: 2 },
    );
    expect(Object.keys(results).sort()).toEqual(['a', 'c']);
  });

  it('stops starting new projects once cancelled', async () => {
    let cancelled = false;
    const started: string[] = [];
    const results = await runProjectBaseChecks(
      ['a', 'b', 'c', 'd'],
      async (projectId) => {
        started.push(projectId);
        if (started.length === 1) cancelled = true;
        return check();
      },
      { concurrency: 1, isCancelled: () => cancelled },
    );
    expect(started).toEqual(['a']);
    expect(Object.keys(results)).toEqual(['a']);
  });
});
