import type { Session, Task } from '@nest/shared';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_MULTI_SELECTION,
  applyMultiSelectClick,
  bulkActionableWorktrees,
  mergedWorktreesByProject,
  nextAttentionSession,
  pruneMultiSelection,
  type MultiSelectionState,
} from './sidebarSelection';

function makeTask(overrides: Partial<Task> & { id: string; projectId: string }): Task {
  const { id, projectId, ...rest } = overrides;
  return {
    id,
    projectId,
    kind: 'worktree',
    slug: id,
    title: id,
    branch: `feature/${id}`,
    baseRef: 'main',
    workspacePath: `C:/repos/${projectId}/${id}`,
    status: 'active',
    setupError: null,
    workflowStatus: 'todo',
    pinned: false,
    sortOrder: 0,
    notes: null,
    archivedAt: null,
    unread: false,
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T00:00:00.000Z',
    ...rest,
  };
}

function makeSession(id: string, taskId: string): Session {
  return {
    id,
    taskId,
    harnessId: 'claude',
    title: id,
    status: 'running',
    cwd: `C:/repos/${taskId}`,
    exitCode: null,
    harnessSessionId: null,
    resumeMode: 'exact',
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T00:00:00.000Z',
  };
}

describe('applyMultiSelectClick', () => {
  it('clears the selection on a plain click', () => {
    const state: MultiSelectionState = { ids: ['a', 'b'], anchorId: 'a' };
    const next = applyMultiSelectClick(state, {
      taskId: 'c',
      orderedCardIds: ['a', 'b', 'c'],
      ctrlOrMeta: false,
      shiftKey: false,
      currentSelectedTaskId: 'a',
    });
    expect(next).toBe(EMPTY_MULTI_SELECTION);
    expect(next).toEqual({ ids: [], anchorId: null });
  });

  it('toggles a card on with Ctrl from an empty selection and seeds the open task', () => {
    const next = applyMultiSelectClick(EMPTY_MULTI_SELECTION, {
      taskId: 'b',
      orderedCardIds: ['a', 'b', 'c'],
      ctrlOrMeta: true,
      shiftKey: false,
      currentSelectedTaskId: 'a',
    });
    expect(next).toEqual({ ids: ['a', 'b'], anchorId: 'b' });
  });

  it('adds the clicked card without a seed when nothing is open', () => {
    const next = applyMultiSelectClick(EMPTY_MULTI_SELECTION, {
      taskId: 'b',
      orderedCardIds: ['a', 'b', 'c'],
      ctrlOrMeta: true,
      shiftKey: false,
      currentSelectedTaskId: null,
    });
    expect(next).toEqual({ ids: ['b'], anchorId: 'b' });
  });

  it('ignores an open task that is not among the visible cards', () => {
    const next = applyMultiSelectClick(EMPTY_MULTI_SELECTION, {
      taskId: 'b',
      orderedCardIds: ['a', 'b', 'c'],
      ctrlOrMeta: true,
      shiftKey: false,
      currentSelectedTaskId: 'hidden',
    });
    expect(next).toEqual({ ids: ['b'], anchorId: 'b' });
  });

  it('toggles an already selected card off', () => {
    const state: MultiSelectionState = { ids: ['a', 'b'], anchorId: 'b' };
    const next = applyMultiSelectClick(state, {
      taskId: 'a',
      orderedCardIds: ['a', 'b', 'c'],
      ctrlOrMeta: true,
      shiftKey: false,
      currentSelectedTaskId: 'a',
    });
    expect(next).toEqual({ ids: ['b'], anchorId: 'a' });
  });

  it('clears the anchor when the last card is toggled off', () => {
    const state: MultiSelectionState = { ids: ['a'], anchorId: 'a' };
    const next = applyMultiSelectClick(state, {
      taskId: 'a',
      orderedCardIds: ['a', 'b'],
      ctrlOrMeta: true,
      shiftKey: false,
      currentSelectedTaskId: 'a',
    });
    expect(next).toEqual({ ids: [], anchorId: null });
  });

  it('extends a range forward from the anchor', () => {
    const state: MultiSelectionState = { ids: ['b'], anchorId: 'b' };
    const next = applyMultiSelectClick(state, {
      taskId: 'd',
      orderedCardIds: ['a', 'b', 'c', 'd', 'e'],
      ctrlOrMeta: false,
      shiftKey: true,
      currentSelectedTaskId: 'b',
    });
    expect(next).toEqual({ ids: ['b', 'c', 'd'], anchorId: 'b' });
  });

  it('extends a range backward when the target is before the anchor', () => {
    const state: MultiSelectionState = { ids: ['d'], anchorId: 'd' };
    const next = applyMultiSelectClick(state, {
      taskId: 'b',
      orderedCardIds: ['a', 'b', 'c', 'd', 'e'],
      ctrlOrMeta: false,
      shiftKey: true,
      currentSelectedTaskId: 'd',
    });
    expect(next).toEqual({ ids: ['b', 'c', 'd'], anchorId: 'd' });
  });

  it('uses the open task as the anchor when no range started', () => {
    const next = applyMultiSelectClick(EMPTY_MULTI_SELECTION, {
      taskId: 'c',
      orderedCardIds: ['a', 'b', 'c', 'd'],
      ctrlOrMeta: false,
      shiftKey: true,
      currentSelectedTaskId: 'b',
    });
    expect(next).toEqual({ ids: ['b', 'c'], anchorId: 'b' });
  });

  it('falls back to the clicked card as anchor when nothing is open', () => {
    const next = applyMultiSelectClick(EMPTY_MULTI_SELECTION, {
      taskId: 'c',
      orderedCardIds: ['a', 'b', 'c'],
      ctrlOrMeta: false,
      shiftKey: true,
      currentSelectedTaskId: null,
    });
    expect(next).toEqual({ ids: ['c'], anchorId: 'c' });
  });

  it('unions a range with the existing selection when Ctrl is also held', () => {
    const state: MultiSelectionState = { ids: ['a', 'e'], anchorId: 'c' };
    const next = applyMultiSelectClick(state, {
      taskId: 'd',
      orderedCardIds: ['a', 'b', 'c', 'd', 'e'],
      ctrlOrMeta: true,
      shiftKey: true,
      currentSelectedTaskId: 'c',
    });
    expect(next).toEqual({ ids: ['a', 'c', 'd', 'e'], anchorId: 'c' });
  });

  it('collapses to the clicked card when an endpoint is hidden', () => {
    const state: MultiSelectionState = { ids: ['a'], anchorId: 'gone' };
    const next = applyMultiSelectClick(state, {
      taskId: 'c',
      orderedCardIds: ['a', 'b', 'c'],
      ctrlOrMeta: false,
      shiftKey: true,
      currentSelectedTaskId: 'a',
    });
    expect(next).toEqual({ ids: ['c'], anchorId: 'c' });
  });

  it('collapses to the clicked card when the target is not visible', () => {
    const next = applyMultiSelectClick(EMPTY_MULTI_SELECTION, {
      taskId: 'hidden',
      orderedCardIds: ['a', 'b', 'c'],
      ctrlOrMeta: true,
      shiftKey: true,
      currentSelectedTaskId: 'a',
    });
    expect(next).toEqual({ ids: ['hidden'], anchorId: 'hidden' });
  });
});

describe('pruneMultiSelection', () => {
  it('returns the same object when every id is still valid', () => {
    const state: MultiSelectionState = { ids: ['a', 'b'], anchorId: 'a' };
    const next = pruneMultiSelection(state, new Set(['a', 'b', 'c']));
    expect(next).toBe(state);
  });

  it('drops invalid ids and keeps a still-valid anchor', () => {
    const state: MultiSelectionState = { ids: ['a', 'b', 'c'], anchorId: 'b' };
    const next = pruneMultiSelection(state, new Set(['a', 'b']));
    expect(next).toEqual({ ids: ['a', 'b'], anchorId: 'b' });
  });

  it('falls back the anchor to the last valid id when the anchor disappeared', () => {
    const state: MultiSelectionState = { ids: ['a', 'b'], anchorId: 'b' };
    const next = pruneMultiSelection(state, new Set(['a']));
    expect(next).toEqual({ ids: ['a'], anchorId: 'a' });
  });

  it('returns the empty selection when nothing is valid', () => {
    const state: MultiSelectionState = { ids: ['a', 'b'], anchorId: 'a' };
    const next = pruneMultiSelection(state, new Set());
    expect(next).toBe(EMPTY_MULTI_SELECTION);
  });
});

describe('bulkActionableWorktrees', () => {
  const checkout = makeTask({ id: 'main', projectId: 'p', kind: 'checkout' });
  const active = makeTask({ id: 'a', projectId: 'p' });
  const archived = makeTask({ id: 'arch', projectId: 'p', status: 'archived' });
  const tasksById = new Map<string, Task>(
    [checkout, active, archived].map((task) => [task.id, task]),
  );

  it('keeps only active worktrees, in selection order', () => {
    expect(bulkActionableWorktrees(['arch', 'a', 'main'], tasksById)).toEqual([active]);
  });

  it('never returns the checkout task', () => {
    expect(bulkActionableWorktrees(['main'], tasksById)).toEqual([]);
  });

  it('deduplicates repeated ids and drops unknown ids', () => {
    expect(bulkActionableWorktrees(['a', 'a', 'missing'], tasksById)).toEqual([active]);
  });

  it('returns an empty list for an empty selection', () => {
    expect(bulkActionableWorktrees([], tasksById)).toEqual([]);
  });
});

describe('nextAttentionSession', () => {
  const sessions = [
    { task: { id: 't1' }, session: makeSession('s1', 't1') },
    { task: { id: 't2' }, session: makeSession('s2', 't2') },
    { task: { id: 't3' }, session: makeSession('s3', 't3') },
  ];

  it('returns null when nothing waits', () => {
    expect(nextAttentionSession([], 's1')).toBeNull();
  });

  it('returns the first waiting session with no active session', () => {
    expect(nextAttentionSession(sessions, null)).toBe(sessions[0]);
  });

  it('returns the first waiting session when the active one is not in the list', () => {
    expect(nextAttentionSession(sessions, 'gone')).toBe(sessions[0]);
  });

  it('advances to the next waiting session', () => {
    expect(nextAttentionSession(sessions, 's1')).toBe(sessions[1]);
  });

  it('wraps around from the last waiting session', () => {
    expect(nextAttentionSession(sessions, 's3')).toBe(sessions[0]);
  });
});

describe('mergedWorktreesByProject', () => {
  it('groups merged active worktrees by project', () => {
    const tasks = [
      makeTask({ id: 'a1', projectId: 'p1' }),
      makeTask({ id: 'a2', projectId: 'p1' }),
      makeTask({ id: 'b1', projectId: 'p2' }),
      makeTask({ id: 'b2', projectId: 'p2' }),
    ];
    const merged = mergedWorktreesByProject(tasks, {
      a1: { mergedIntoBase: true },
      a2: { mergedIntoBase: true },
      b1: { mergedIntoBase: true },
      b2: { mergedIntoBase: false },
    });
    expect(merged.get('p1')?.map((t) => t.id)).toEqual(['a1', 'a2']);
    expect(merged.get('p2')?.map((t) => t.id)).toEqual(['b1']);
  });

  it('skips archived worktrees, checkout tasks, and missing snapshots', () => {
    const tasks = [
      makeTask({ id: 'arch', projectId: 'p', status: 'archived' }),
      makeTask({ id: 'co', projectId: 'p', kind: 'checkout' }),
      makeTask({ id: 'live', projectId: 'p' }),
    ];
    const merged = mergedWorktreesByProject(tasks, {
      arch: { mergedIntoBase: true },
      co: { mergedIntoBase: true },
      live: null,
    });
    expect(merged.size).toBe(0);
  });

  it('returns an empty map when nothing merged', () => {
    const merged = mergedWorktreesByProject([makeTask({ id: 'a', projectId: 'p' })], {});
    expect(merged.size).toBe(0);
  });
});
