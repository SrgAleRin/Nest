import type { Project, Session, Task } from '@nest/shared';
import { describe, expect, it } from 'vitest';
import type { StartFailure } from './newTask';
import type { TaskOperation } from './state/taskOperations';
import {
  CREATE_GRACE_MS,
  SMART_FOLD_INACTIVE_THRESHOLD,
  TASK_CARD_STATUS_RANK,
  WORKFLOW_STATUS_LABELS,
  WORKFLOW_STATUS_ORDER,
  attentionRank,
  buildTaskActivitySummary,
  formatRelativeTime,
  orderMainCheckoutFirst,
  planSidebarRows,
  sortWorkspaceItems,
  summaryAttentionRank,
  type SidebarPlanInput,
  type SidebarPlanResult,
  type SidebarRootInput,
  type SidebarRow,
  type TaskActivitySummary,
  type TaskCardStatus,
  type WorkspaceItem,
} from './sidebarPlan';
import {
  DEFAULT_SIDEBAR_FILTERS,
  DEFAULT_SIDEBAR_VIEW,
  setInactiveGroupExpanded,
  type SidebarFilters,
  type SidebarViewState,
} from './sidebarView';

/** Every fixture is dated against this instant, so grace windows are stable. */
const NOW = Date.parse('2026-05-01T12:00:00.000Z');

function project(overrides: Partial<Project> & { id: string }): Project {
  const { id, ...rest } = overrides;
  return {
    id,
    name: id,
    path: `C:/repos/${id}`,
    setupScript: null,
    defaultBaseRef: 'main',
    sortOrder: 0,
    hidden: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...rest,
  };
}

function task(overrides: Partial<Task> & { id: string; projectId: string }): Task {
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

function session(overrides: Partial<Session> & { id: string; taskId: string }): Session {
  const { id, taskId, ...rest } = overrides;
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
    ...rest,
  };
}

function makeItem(
  taskOverrides: Partial<Task> & { id: string },
  sessionOverrides: Array<Partial<Session>> = [],
): WorkspaceItem {
  const built = task({ projectId: 'p1', ...taskOverrides });
  const sessions = sessionOverrides.map((overrides, index) =>
    session({ id: `${built.id}-s${index}`, taskId: built.id, ...overrides }),
  );
  return {
    task: built,
    project: project({ id: 'p1' }),
    sessions,
    summary: buildTaskActivitySummary({ task: built, sessions, unread: {}, nowMs: NOW }),
  };
}

interface SummaryInput {
  task?: Partial<Task>;
  sessions?: Session[];
  unread?: Record<string, number>;
  startFailure?: StartFailure;
  nowMs?: number;
}

function summaryFor(input: SummaryInput): TaskActivitySummary {
  const built = task({ id: 't1', projectId: 'p1', ...input.task });
  return buildTaskActivitySummary({
    task: built,
    sessions: input.sessions ?? [],
    unread: input.unread ?? {},
    startFailure: input.startFailure,
    nowMs: input.nowMs ?? NOW,
  });
}

function filters(overrides: Partial<SidebarFilters>): SidebarFilters {
  return { ...DEFAULT_SIDEBAR_FILTERS, projectIds: [], ...overrides };
}

function view(overrides: Partial<SidebarViewState>): SidebarViewState {
  return { ...DEFAULT_SIDEBAR_VIEW, filters: filters({}), ...overrides };
}

function plan(overrides: Partial<SidebarPlanInput>): SidebarPlanResult {
  return planSidebarRows({
    projects: [],
    tasks: [],
    sessions: [],
    unread: {},
    operations: [],
    startFailures: {},
    view: view({}),
    searchQuery: '',
    selectedTaskId: null,
    nowMs: NOW,
    ...overrides,
  });
}

function isCard(row: SidebarRow): row is Extract<SidebarRow, { kind: 'workspace-card' }> {
  return row.kind === 'workspace-card';
}

type GroupHeader = Extract<SidebarRow, { kind: 'group-header' }>;

function headerFor(result: SidebarPlanResult, key: string): GroupHeader | undefined {
  const row = result.rows.find(
    (candidate) => candidate.kind === 'group-header' && candidate.key === key,
  );
  return row?.kind === 'group-header' ? row : undefined;
}

type FolderHeader = Extract<SidebarRow, { kind: 'folder-header' }>;

function folderHeaderFor(result: SidebarPlanResult, key: string): FolderHeader | undefined {
  const row = result.rows.find(
    (candidate) => candidate.kind === 'folder-header' && candidate.key === key,
  );
  return row?.kind === 'folder-header' ? row : undefined;
}

function cardIds(result: SidebarPlanResult): string[] {
  return result.rows.filter(isCard).map((row) => row.item.task.id);
}

function rowKeys(result: SidebarPlanResult): string[] {
  return result.rows.map((row) => row.key);
}

function cardFor(result: SidebarPlanResult, taskId: string) {
  return result.rows.filter(isCard).find((row) => row.item.task.id === taskId);
}

function root(id: string, path: string): SidebarRootInput {
  return { id, path };
}

function visibleIds(result: SidebarPlanResult): string[] {
  return result.visibleItems.map((item) => item.task.id);
}

function operation(overrides: Partial<TaskOperation> & { operationId: string }): TaskOperation {
  const { operationId, ...rest } = overrides;
  return { operationId, projectId: 'p1', title: operationId, step: null, ...rest };
}

describe('constants', () => {
  it('holds a new task at its creation position for five minutes', () => {
    expect(CREATE_GRACE_MS).toBe(300_000);
    expect(CREATE_GRACE_MS).toBe(5 * 60_000);
  });

  it('orders workflow statuses by what the user acts on first', () => {
    expect(WORKFLOW_STATUS_ORDER).toEqual(['in_progress', 'in_review', 'todo', 'done']);
    expect(WORKFLOW_STATUS_LABELS).toEqual({
      todo: 'Todo',
      in_progress: 'In progress',
      in_review: 'In review',
      done: 'Done',
    });
  });

  it('ranks card statuses from failed to inactive', () => {
    expect(TASK_CARD_STATUS_RANK).toEqual({
      failed: 0,
      unread: 1,
      live: 2,
      inactive: 3,
    });
  });

  it('folds only projects above five inactive worktrees', () => {
    expect(SMART_FOLD_INACTIVE_THRESHOLD).toBe(5);
  });

  it('puts failed and unread cards above live ones in Agent Activity', () => {
    expect(attentionRank('failed')).toBe(0);
    expect(attentionRank('unread')).toBe(0);
    expect(attentionRank('live')).toBe(1);
    expect(attentionRank('inactive')).toBe(2);
  });
});

describe('buildTaskActivitySummary', () => {
  it('marks a task failed when its harness did not start', () => {
    const summary = summaryFor({
      startFailure: { harnessId: 'claude', message: 'claude did not start: spawn failed' },
    });
    expect(summary.status).toBe('failed');
  });

  it('marks a task failed when its setup script failed', () => {
    expect(summaryFor({ task: { setupError: 'pnpm install failed' } }).status).toBe('failed');
  });

  it('marks a task failed when its newest session failed', () => {
    const summary = summaryFor({
      sessions: [
        session({
          id: 'old',
          taskId: 't1',
          status: 'exited',
          updatedAt: '2026-04-02T00:00:00.000Z',
        }),
        session({
          id: 'new',
          taskId: 't1',
          status: 'failed',
          updatedAt: '2026-04-03T00:00:00.000Z',
        }),
      ],
    });
    expect(summary.status).toBe('failed');
  });

  it('shows a session notification even when agents are running', () => {
    const summary = summaryFor({
      sessions: [
        session({ id: 'busy', taskId: 't1', status: 'running' }),
        session({ id: 'quiet', taskId: 't1', status: 'idle', harnessId: 'codex' }),
      ],
      unread: { busy: 2 },
    });
    expect(summary.status).toBe('unread');
    expect(summary.liveSessions).toHaveLength(2);
    expect(summary.hasUnread).toBe(true);
  });

  it('shows manual unread on a live workspace', () => {
    const summary = summaryFor({
      task: { unread: true },
      sessions: [session({ id: 'quiet', taskId: 't1', status: 'idle' })],
    });
    expect(summary.status).toBe('unread');
    expect(summary.hasUnread).toBe(true);
  });

  it('keeps a quiet shell live without marking it unread', () => {
    const quietShell = summaryFor({
      sessions: [session({ id: 'shell', taskId: 't1', status: 'idle', harnessId: 'shell' })],
    });
    expect(quietShell.status).toBe('live');
    expect(quietShell.isInactive).toBe(false);
    expect(quietShell.agentLabel).toBe('shell');

    const unreadShell = summaryFor({
      task: { unread: true },
      sessions: [session({ id: 'shell', taskId: 't1', status: 'idle', harnessId: 'shell' })],
    });
    expect(unreadShell.status).toBe('unread');
  });

  it('sums unread output across the task sessions', () => {
    const summary = summaryFor({
      sessions: [
        session({ id: 'a', taskId: 't1', status: 'exited' }),
        session({ id: 'b', taskId: 't1', status: 'exited' }),
      ],
      unread: { a: 2, b: 3 },
    });
    expect(summary.sessionUnreadCount).toBe(5);
    expect(summary.manualUnread).toBe(false);
    expect(summary.unreadCount).toBe(5);
    expect(summary.hasUnread).toBe(true);
    expect(summary.status).toBe('unread');
  });

  it('counts a manually unread task as one when no session reported output', () => {
    const summary = summaryFor({ task: { unread: true } });
    expect(summary.sessionUnreadCount).toBe(0);
    expect(summary.manualUnread).toBe(true);
    expect(summary.unreadCount).toBe(1);
    expect(summary.hasUnread).toBe(true);
    expect(summary.status).toBe('unread');
    expect(summary.isInactive).toBe(false);
  });

  it('is inactive without live sessions and without unread output', () => {
    const summary = summaryFor({});
    expect(summary.status).toBe('inactive');
    expect(summary.isInactive).toBe(true);
    expect(summary.unreadCount).toBe(0);
    expect(summary.hasUnread).toBe(false);
    expect(summary.agentLabel).toBeNull();
    expect(summary.liveSessions).toEqual([]);
  });

  it('takes the newest of the task and its sessions as last activity', () => {
    const summary = summaryFor({
      task: {
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-02T00:00:00.000Z',
      },
      sessions: [
        session({ id: 'a', taskId: 't1', updatedAt: '2026-04-03T00:00:00.000Z' }),
        session({ id: 'b', taskId: 't1', updatedAt: '2026-04-02T12:00:00.000Z' }),
      ],
    });
    expect(summary.lastActivityAt).toBe(Date.parse('2026-04-03T00:00:00.000Z'));
  });

  it('holds a freshly created task at creation time plus the grace window', () => {
    const createdAt = '2026-05-01T11:58:00.000Z';
    const summary = summaryFor({
      task: { createdAt, updatedAt: createdAt },
    });
    expect(summary.lastActivityAt).toBe(Date.parse(createdAt));
    expect(summary.effectiveRecentActivityAt).toBe(Date.parse('2026-05-01T12:03:00.000Z'));
  });

  it('leaves a task older than the grace window alone', () => {
    const createdAt = '2026-05-01T11:50:00.000Z';
    const summary = summaryFor({
      task: { createdAt, updatedAt: '2026-05-01T11:51:00.000Z' },
    });
    expect(summary.effectiveRecentActivityAt).toBe(summary.lastActivityAt);
  });

  it('labels a live session by harness without reacting to terminal traffic', () => {
    expect(
      summaryFor({ sessions: [session({ id: 'a', taskId: 't1', status: 'running' })] }).agentLabel,
    ).toBe('claude');
    expect(
      summaryFor({ sessions: [session({ id: 'a', taskId: 't1', status: 'idle' })] }).agentLabel,
    ).toBe('claude');
    expect(
      summaryFor({
        sessions: [session({ id: 'a', taskId: 't1', status: 'running', harnessId: 'shell' })],
      }).agentLabel,
    ).toBe('shell');
  });

  it('summarises several live sessions by count', () => {
    const twoWorking = summaryFor({
      sessions: [
        session({ id: 'a', taskId: 't1', status: 'running' }),
        session({ id: 'b', taskId: 't1', status: 'starting' }),
      ],
    });
    expect(twoWorking.agentLabel).toBe('2 sessions');

    const mixed = summaryFor({
      sessions: [
        session({ id: 'a', taskId: 't1', status: 'running' }),
        session({ id: 'b', taskId: 't1', status: 'idle' }),
      ],
    });
    expect(mixed.agentLabel).toBe('2 sessions');
  });

  it('reports the agent state of live sessions', () => {
    expect(
      summaryFor({ sessions: [session({ id: 'a', taskId: 't1', status: 'running' })] }).agentState,
    ).toBe('running');
    expect(
      summaryFor({ sessions: [session({ id: 'a', taskId: 't1', status: 'starting' })] }).agentState,
    ).toBe('running');
    expect(
      summaryFor({ sessions: [session({ id: 'a', taskId: 't1', status: 'idle' })] }).agentState,
    ).toBe('idle');
    expect(
      summaryFor({
        sessions: [
          session({ id: 'a', taskId: 't1', status: 'idle' }),
          session({ id: 'b', taskId: 't1', status: 'running' }),
        ],
      }).agentState,
    ).toBe('running');
  });

  it('reports ready for a finished turn, below a session still working', () => {
    expect(
      summaryFor({ sessions: [session({ id: 'a', taskId: 't1', status: 'ready' })] }).agentState,
    ).toBe('ready');
    expect(
      summaryFor({
        sessions: [
          session({ id: 'a', taskId: 't1', status: 'ready' }),
          session({ id: 'b', taskId: 't1', status: 'running' }),
        ],
      }).agentState,
    ).toBe('running');
  });

  it('reports waiting when a live session has unread output', () => {
    expect(
      summaryFor({
        sessions: [session({ id: 'a', taskId: 't1', status: 'running' })],
        unread: { a: 1 },
      }).agentState,
    ).toBe('waiting');
    expect(
      summaryFor({
        task: { unread: true },
        sessions: [session({ id: 'a', taskId: 't1', status: 'idle' })],
      }).agentState,
    ).toBe('waiting');
  });

  it('reports waiting for an agent that asked for input without unread output', () => {
    const summary = summaryFor({
      sessions: [session({ id: 'a', taskId: 't1', status: 'needs_input' })],
    });
    expect(summary.agentState).toBe('waiting');
    // The card is still alive, and the waiting state does not pretend it works.
    expect(summary.status).toBe('live');
    expect(summary.liveSessions).toHaveLength(1);
    expect(summary.runningSessionCount).toBe(0);
  });

  it('keeps waiting when another live session is still working', () => {
    expect(
      summaryFor({
        sessions: [
          session({ id: 'a', taskId: 't1', status: 'needs_input' }),
          session({ id: 'b', taskId: 't1', status: 'running' }),
        ],
      }).agentState,
    ).toBe('waiting');
  });

  it('has no agent state without a live session', () => {
    expect(summaryFor({}).agentState).toBeNull();
    expect(
      summaryFor({ sessions: [session({ id: 'a', taskId: 't1', status: 'exited' })] }).agentState,
    ).toBeNull();
  });

  it('counts no running sessions on an inactive or quiet workspace', () => {
    expect(summaryFor({}).runningSessionCount).toBe(0);
    expect(
      summaryFor({ sessions: [session({ id: 'a', taskId: 't1', status: 'idle' })] })
        .runningSessionCount,
    ).toBe(0);
    expect(
      summaryFor({
        sessions: [
          session({ id: 'a', taskId: 't1', status: 'exited' }),
          session({ id: 'b', taskId: 't1', status: 'failed' }),
        ],
      }).runningSessionCount,
    ).toBe(0);
  });

  it('counts running and starting sessions, not idle or exited ones', () => {
    const summary = summaryFor({
      sessions: [
        session({ id: 'a', taskId: 't1', status: 'running' }),
        session({ id: 'b', taskId: 't1', status: 'starting' }),
        session({ id: 'c', taskId: 't1', status: 'idle' }),
        session({ id: 'd', taskId: 't1', status: 'exited' }),
      ],
    });
    expect(summary.runningSessionCount).toBe(2);
    expect(summary.liveSessions).toHaveLength(3);
  });

  it('keeps counting a running session while unread output reports waiting', () => {
    const summary = summaryFor({
      sessions: [session({ id: 'a', taskId: 't1', status: 'running' })],
      unread: { a: 3 },
    });
    expect(summary.agentState).toBe('waiting');
    expect(summary.status).toBe('unread');
    expect(summary.runningSessionCount).toBe(1);
  });

  it('labels the last activity relative to the clock it was given', () => {
    const summary = summaryFor({
      task: { createdAt: '2026-05-01T09:00:00.000Z', updatedAt: '2026-05-01T09:00:00.000Z' },
    });
    expect(summary.relativeTime).toBe('3h');
  });
});

describe('formatRelativeTime', () => {
  const NOW = Date.parse('2026-05-01T12:00:00.000Z');
  const ago = (ms: number): string | null => formatRelativeTime(NOW - ms, NOW);

  it('refuses a missing timestamp or a clock that runs backwards', () => {
    expect(formatRelativeTime(0, NOW)).toBeNull();
    expect(formatRelativeTime(-5, NOW)).toBeNull();
    expect(formatRelativeTime(NOW + 1000, NOW)).toBeNull();
    expect(formatRelativeTime(Number.NaN, NOW)).toBeNull();
    expect(formatRelativeTime(NOW, Number.NaN)).toBeNull();
  });

  it('picks the largest unit that fits', () => {
    expect(ago(0)).toBe('now');
    expect(ago(59_000)).toBe('now');
    expect(ago(60_000)).toBe('1m');
    expect(ago(59 * 60_000)).toBe('59m');
    expect(ago(60 * 60_000)).toBe('1h');
    expect(ago(23 * 3_600_000)).toBe('23h');
    expect(ago(24 * 3_600_000)).toBe('1d');
    expect(ago(6 * 24 * 3_600_000)).toBe('6d');
    expect(ago(7 * 24 * 3_600_000)).toBe('1w');
    expect(ago(21 * 24 * 3_600_000)).toBe('3w');
  });
});

describe('sortWorkspaceItems', () => {
  function mixedItems(): WorkspaceItem[] {
    return [
      makeItem({ id: 'inactive' }),
      makeItem({ id: 'idle' }, [{ status: 'idle' }]),
      makeItem({ id: 'working' }, [{ status: 'running' }]),
      makeItem({ id: 'unread', unread: true }),
      makeItem({ id: 'failed', setupError: 'setup failed' }),
    ];
  }

  it('sorts Agent Activity by failed and unread, then live and inactive', () => {
    const sorted = sortWorkspaceItems(mixedItems(), 'smart');
    const ids = sorted.map((item) => item.task.id);
    expect(ids.slice(0, 2).sort()).toEqual(['failed', 'unread']);
    expect(ids.slice(2)).toEqual(['idle', 'working', 'inactive']);
  });

  it('ranks a ready card with failed and unread in Agent Activity', () => {
    expect(summaryAttentionRank(makeItem({ id: 'r' }, [{ status: 'ready' }]).summary)).toBe(0);
    const sorted = sortWorkspaceItems(
      [
        makeItem({ id: 'inactive' }),
        makeItem({ id: 'working' }, [{ status: 'running' }]),
        makeItem({ id: 'ready' }, [{ status: 'ready' }]),
      ],
      'smart',
    );
    expect(sorted.map((item) => item.task.id)).toEqual(['ready', 'working', 'inactive']);
  });

  it('keeps a card whose agent asked for input with the live ones', () => {
    const sorted = sortWorkspaceItems(
      [makeItem({ id: 'inactive' }), makeItem({ id: 'waiting' }, [{ status: 'needs_input' }])],
      'smart',
    );
    expect(sorted.map((item) => item.task.id)).toEqual(['waiting', 'inactive']);
  });

  it('ranks a needs_input card with failed and unread in Agent Activity', () => {
    expect(summaryAttentionRank(makeItem({ id: 'q' }, [{ status: 'needs_input' }]).summary)).toBe(0);
    expect(summaryAttentionRank(makeItem({ id: 'live' }, [{ status: 'running' }]).summary)).toBe(1);

    const sorted = sortWorkspaceItems(
      [
        makeItem({ id: 'idle' }, [{ status: 'idle' }]),
        makeItem({ id: 'waiting' }, [{ status: 'needs_input' }]),
        makeItem({ id: 'unread', unread: true }),
      ],
      'smart',
    );
    const ids = sorted.map((item) => item.task.id);
    // `waiting` and `unread` share the top tier; a plainly live card falls below.
    expect(ids.slice(0, 2).sort()).toEqual(['unread', 'waiting']);
    expect(ids[2]).toBe('idle');
  });

  it('breaks Agent Activity ties by newest activity, then title', () => {
    const sorted = sortWorkspaceItems(
      [
        makeItem({ id: 'a', title: 'Bravo', setupError: 'boom' }),
        makeItem({ id: 'b', title: 'Alpha', setupError: 'boom' }),
        makeItem({
          id: 'c',
          title: 'Charlie',
          setupError: 'boom',
          updatedAt: '2026-04-09T00:00:00.000Z',
        }),
      ],
      'smart',
    );
    expect(sorted.map((item) => item.task.id)).toEqual(['c', 'b', 'a']);
  });

  it('sorts Recent by newest effective activity', () => {
    const sorted = sortWorkspaceItems(
      [
        makeItem({ id: 'old', updatedAt: '2026-04-02T00:00:00.000Z' }),
        makeItem({ id: 'new', updatedAt: '2026-04-05T00:00:00.000Z' }),
      ],
      'recent',
    );
    expect(sorted.map((item) => item.task.id)).toEqual(['new', 'old']);
  });

  it('keeps a brand new task above an older one that got background output', () => {
    const sorted = sortWorkspaceItems(
      [
        makeItem({
          id: 'old',
          createdAt: '2026-04-30T12:00:00.000Z',
          updatedAt: '2026-05-01T11:59:50.000Z',
        }),
        makeItem({
          id: 'new',
          createdAt: '2026-05-01T11:59:00.000Z',
          updatedAt: '2026-05-01T11:59:00.000Z',
        }),
      ],
      'recent',
    );
    expect(sorted.map((item) => item.task.id)).toEqual(['new', 'old']);
  });

  it('sorts by name with numeric awareness', () => {
    const sorted = sortWorkspaceItems(
      [
        makeItem({ id: 'ten', title: 'Task 10' }),
        makeItem({ id: 'two', title: 'Task 2' }),
        makeItem({ id: 'alpha', title: 'alpha' }),
      ],
      'name',
    );
    expect(sorted.map((item) => item.task.title)).toEqual(['alpha', 'Task 2', 'Task 10']);
  });

  it('sorts Manual by sortOrder, then creation time', () => {
    const sorted = sortWorkspaceItems(
      [
        makeItem({ id: 'b', sortOrder: 1, createdAt: '2026-04-02T00:00:00.000Z' }),
        makeItem({ id: 'c', sortOrder: 1, createdAt: '2026-04-01T00:00:00.000Z' }),
        makeItem({ id: 'a', sortOrder: 0 }),
      ],
      'manual',
    );
    expect(sorted.map((item) => item.task.id)).toEqual(['a', 'c', 'b']);
  });

  it('does not reorder the input array', () => {
    const items = mixedItems();
    const before = items.map((item) => item.task.id);
    sortWorkspaceItems(items, 'smart');
    expect(items.map((item) => item.task.id)).toEqual(before);
  });
});

describe('orderMainCheckoutFirst', () => {
  it('moves the main checkout ahead of every worktree, keeping order inside each part', () => {
    const items = [
      makeItem({ id: 'w1' }),
      makeItem({ id: 'main', kind: 'checkout' }),
      makeItem({ id: 'w2' }),
      makeItem({ id: 'other-main', kind: 'checkout' }),
    ];
    expect(orderMainCheckoutFirst(items).map((item) => item.task.id)).toEqual([
      'main',
      'other-main',
      'w1',
      'w2',
    ]);
  });
});

describe('planSidebarRows', () => {
  const alpha = project({ id: 'p1', name: 'Alpha', sortOrder: 0 });
  const beta = project({ id: 'p2', name: 'Beta', sortOrder: 1 });

  const mainCheckout = task({
    id: 't-main',
    projectId: 'p1',
    kind: 'checkout',
    title: 'main checkout',
    branch: 'main',
    sortOrder: 5,
  });
  const feature = task({
    id: 't-feature',
    projectId: 'p1',
    title: 'Feature',
    sortOrder: 0,
    workflowStatus: 'in_progress',
  });
  const betaTask = task({
    id: 't-beta',
    projectId: 'p2',
    title: 'Beta task',
    workflowStatus: 'done',
  });
  const featureSession = session({ id: 's-feature', taskId: 't-feature', status: 'running' });

  const base = {
    projects: [alpha, beta],
    tasks: [mainCheckout, feature, betaTask],
    sessions: [featureSession],
  };

  it('groups by project with the main checkout first in its group', () => {
    const result = plan(base);

    const rows = result.rows;
    expect(rows[0]).toMatchObject({
      kind: 'group-header',
      key: 'project:p1',
      groupType: 'project',
      label: 'Alpha',
      count: 2,
      collapsed: false,
      unreadCount: 0,
      failedCount: 0,
    });
    expect(rows[1]).toMatchObject({
      kind: 'workspace-card',
      key: 'card:t-main',
      section: 'group',
      showProjectPrefix: false,
    });
    expect(rows[2]).toMatchObject({ kind: 'workspace-card', key: 'card:t-feature' });
    expect(rows[3]).toMatchObject({
      kind: 'group-header',
      key: 'project:p2',
      label: 'Beta',
      count: 1,
    });
    expect(rows[4]).toMatchObject({ kind: 'workspace-card', key: 'card:t-beta' });
    expect(cardIds(result)).toEqual(['t-main', 't-feature', 't-beta']);
    expect(visibleIds(result)).toEqual(['t-main', 't-feature', 't-beta']);
    expect(result.archivedCount).toBe(0);
    expect(result.hiddenProjects).toEqual([]);
    expect(result.activeFilterCount).toBe(0);
    expect(result.isSelectedTaskHidden).toBe(false);
    expect(result.selectedTaskHiddenReason).toBeNull();
  });

  it('shows empty projects when nothing narrows the list', () => {
    const gamma = project({ id: 'p3', name: 'Gamma', sortOrder: 2 });
    const result = plan({ ...base, projects: [...base.projects, gamma] });
    expect(headerFor(result, 'project:p3')).toMatchObject({ label: 'Gamma', count: 0 });
    expect(cardIds(result)).toEqual(['t-main', 't-feature', 't-beta']);
  });

  it('orders projects manually and by recent activity', () => {
    const manualProjects = [
      project({ id: 'p1', name: 'Alpha', sortOrder: 1 }),
      project({ id: 'p2', name: 'Beta', sortOrder: 0 }),
    ];
    const manualResult = plan({ ...base, projects: manualProjects });
    expect(
      manualResult.rows.filter((row) => row.kind === 'group-header').map((row) => row.key),
    ).toEqual(['project:p2', 'project:p1']);

    const recentResult = plan({
      ...base,
      projects: manualProjects,
      sessions: [
        session({
          id: 's-feature',
          taskId: 't-feature',
          status: 'running',
          updatedAt: '2026-04-09T00:00:00.000Z',
        }),
      ],
      view: view({ projectOrderBy: 'recent' }),
    });
    expect(
      recentResult.rows.filter((row) => row.kind === 'group-header').map((row) => row.key),
    ).toEqual(['project:p1', 'project:p2']);
  });

  it('groups by status in review-flow order and skips empty groups', () => {
    const review = task({
      id: 't-review',
      projectId: 'p1',
      title: 'Review me',
      workflowStatus: 'in_review',
    });
    const result = plan({
      ...base,
      tasks: [mainCheckout, feature, betaTask, review],
      view: view({ groupBy: 'status' }),
    });

    const headers = result.rows.filter((row) => row.kind === 'group-header');
    expect(headers.map((row) => row.key)).toEqual([
      'status:in_progress',
      'status:in_review',
      'status:todo',
      'status:done',
    ]);
    expect(headers.map((row) => (row.kind === 'group-header' ? row.label : ''))).toEqual([
      'In progress',
      'In review',
      'Todo',
      'Done',
    ]);
    expect(headers[0]).toMatchObject({ groupType: 'status', workflowStatus: 'in_progress' });
    expect(
      result.rows
        .filter(isCard)
        .map((row) => [row.item.task.id, row.section, row.showProjectPrefix]),
    ).toEqual([
      ['t-feature', 'group', true],
      ['t-review', 'group', true],
      ['t-main', 'group', true],
      ['t-beta', 'group', true],
    ]);
  });

  it('renders a flat list without headers', () => {
    const result = plan({ ...base, view: view({ groupBy: 'none' }) });
    expect(result.rows.every(isCard)).toBe(true);
    expect(result.rows.filter(isCard).map((row) => row.section)).toEqual(['flat', 'flat', 'flat']);
    expect(cardIds(result)).toEqual(['t-feature', 't-beta', 't-main']);
  });

  it('collects pinned tasks into their own section without duplicates', () => {
    const pinned = task({
      id: 't-pinned',
      projectId: 'p1',
      title: 'Pinned feature',
      pinned: true,
    });
    const result = plan({ ...base, tasks: [mainCheckout, feature, betaTask, pinned] });

    expect(result.rows[0]).toMatchObject({
      kind: 'pinned-header',
      key: 'pinned',
      count: 1,
      collapsed: false,
    });
    expect(result.rows[1]).toMatchObject({
      kind: 'workspace-card',
      key: 'card:t-pinned',
      section: 'pinned',
      showProjectPrefix: true,
    });
    expect(cardIds(result).filter((id) => id === 't-pinned')).toHaveLength(1);
    expect(headerFor(result, 'project:p1')).toMatchObject({ count: 2 });
    expect(visibleIds(result)).toEqual(['t-pinned', 't-main', 't-feature', 't-beta']);

    const statusResult = plan({
      ...base,
      tasks: [mainCheckout, feature, betaTask, pinned],
      view: view({ groupBy: 'status' }),
    });
    expect(cardIds(statusResult).filter((id) => id === 't-pinned')).toHaveLength(1);
  });

  it('keeps a collapsed project group folded but reports its badges', () => {
    const unreadTask = task({ id: 't-unread', projectId: 'p1', title: 'Unread', unread: true });
    const failedTask = task({
      id: 't-fail',
      projectId: 'p1',
      title: 'Broken',
      setupError: 'pnpm install failed',
    });
    const result = plan({
      projects: [alpha],
      tasks: [mainCheckout, feature, unreadTask, failedTask],
      sessions: [featureSession],
      view: view({ collapsedGroups: { 'project:p1': true } }),
    });

    expect(headerFor(result, 'project:p1')).toMatchObject({
      count: 4,
      collapsed: true,
      unreadCount: 1,
      failedCount: 1,
    });
    expect(result.rows.some(isCard)).toBe(false);
    expect(visibleIds(result)).toEqual(['t-main', 't-fail', 't-unread', 't-feature']);
  });

  it('temporarily expands a collapsed group while searching', () => {
    const result = plan({
      ...base,
      view: view({ collapsedGroups: { 'project:p1': true } }),
      searchQuery: '  main checkout  ',
    });

    expect(headerFor(result, 'project:p1')).toMatchObject({ collapsed: false, count: 1 });
    expect(cardIds(result)).toEqual(['t-main']);
    expect(result.rows.some((row) => row.kind === 'group-header' && row.key === 'project:p2')).toBe(
      false,
    );
  });

  it('counts archived tasks and collects hidden projects', () => {
    const hiddenProject = project({ id: 'p2', name: 'Beta', sortOrder: 1, hidden: true });
    const archived = task({
      id: 't-archived',
      projectId: 'p1',
      title: 'Archived',
      status: 'archived',
      archivedAt: '2026-04-10T00:00:00.000Z',
    });
    const result = plan({
      projects: [alpha, hiddenProject],
      tasks: [mainCheckout, feature, betaTask, archived],
      sessions: [featureSession],
    });

    expect(result.archivedCount).toBe(1);
    expect(result.hiddenProjects.map((item) => item.id)).toEqual(['p2']);
    expect(cardIds(result)).toEqual(['t-main', 't-feature']);
  });

  it('applies the project filter', () => {
    const result = plan({ ...base, view: view({ filters: filters({ projectIds: ['p2'] }) }) });
    expect(cardIds(result)).toEqual(['t-beta']);
    expect(headerFor(result, 'project:p1')).toBeUndefined();
    expect(result.activeFilterCount).toBe(1);
  });

  it('hides the main checkout when asked', () => {
    const result = plan({ ...base, view: view({ filters: filters({ hideMainCheckout: true }) }) });
    expect(cardIds(result)).toEqual(['t-feature', 't-beta']);
    expect(result.activeFilterCount).toBe(1);
  });

  it('hides inactive worktrees but keeps the inactive main checkout by default', () => {
    const result = plan({
      ...base,
      tasks: [...base.tasks, task({ id: 't-idle', projectId: 'p2', title: 'Quiet' })],
      view: view({ filters: filters({ hideInactive: true }) }),
    });
    expect(cardIds(result)).toEqual(['t-main', 't-feature']);
    expect(result.activeFilterCount).toBe(1);
  });

  it('hides the inactive main checkout too when exceptMainCheckout is off', () => {
    const result = plan({
      ...base,
      view: view({ filters: filters({ hideInactive: true, exceptMainCheckout: false }) }),
    });
    expect(cardIds(result)).toEqual(['t-feature']);
  });

  it('searches title, branch, project, notes, session title and harness', () => {
    const widget = project({ id: 'p3', name: 'Widget', sortOrder: 2 });
    const tasks = [
      task({ id: 't-title', projectId: 'p1', title: 'Nightly build' }),
      task({ id: 't-branch', projectId: 'p1', branch: 'feat/parsing' }),
      task({ id: 't-notes', projectId: 'p1', notes: 'needs design review' }),
      task({ id: 't-project', projectId: 'p3' }),
    ];
    const sessions = [
      session({ id: 's-title', taskId: 't-title', title: 'Refactor pass', harnessId: 'codex' }),
    ];
    const search = (searchQuery: string): string[] =>
      visibleIds(plan({ projects: [alpha, widget], tasks, sessions, searchQuery }));

    expect(search('nightly')).toEqual(['t-title']);
    expect(search('parsing')).toEqual(['t-branch']);
    expect(search('design')).toEqual(['t-notes']);
    expect(search('widget')).toEqual(['t-project']);
    expect(search('refactor')).toEqual(['t-title']);
    expect(search('codex')).toEqual(['t-title']);
  });

  it('reports why the selected task is hidden', () => {
    const bySearch = plan({
      ...base,
      searchQuery: 'nothing matches this',
      selectedTaskId: 't-feature',
    });
    expect(bySearch.isSelectedTaskHidden).toBe(true);
    expect(bySearch.selectedTaskHiddenReason).toBe('search');

    const byFilters = plan({
      ...base,
      selectedTaskId: 't-feature',
      view: view({ filters: filters({ projectIds: ['p2'] }) }),
    });
    expect(byFilters.isSelectedTaskHidden).toBe(true);
    expect(byFilters.selectedTaskHiddenReason).toBe('filters');

    const byBoth = plan({
      ...base,
      searchQuery: 'zzz',
      selectedTaskId: 't-feature',
      view: view({ filters: filters({ projectIds: ['p2'] }) }),
    });
    expect(byBoth.selectedTaskHiddenReason).toBe('both');

    const visible = plan({ ...base, searchQuery: 'Feature', selectedTaskId: 't-feature' });
    expect(visible.isSelectedTaskHidden).toBe(false);
    expect(visible.selectedTaskHiddenReason).toBeNull();
  });

  it('does not report an archived or hidden-project selection as search-hidden', () => {
    const archived = task({ id: 't-archived', projectId: 'p1', status: 'archived' });
    const hiddenProject = project({ id: 'p2', name: 'Beta', hidden: true });
    const result = plan({
      projects: [alpha, hiddenProject],
      tasks: [mainCheckout, archived, betaTask],
      searchQuery: 'zzz',
      selectedTaskId: 't-archived',
    });
    expect(result.selectedTaskHiddenReason).toBeNull();
    expect(result.isSelectedTaskHidden).toBe(false);
  });

  it('places pending creations inside their project group', () => {
    const result = plan({
      ...base,
      operations: [
        operation({ operationId: 'op-1', projectId: 'p1', title: 'Brand new' }),
        operation({ operationId: 'op-2', projectId: 'p2' }),
      ],
    });
    const kinds = result.rows.map((row) => row.kind);
    expect(kinds).toEqual([
      'group-header',
      'pending-task',
      'workspace-card',
      'workspace-card',
      'group-header',
      'pending-task',
      'workspace-card',
    ]);
    const pending = result.rows.find((row) => row.kind === 'pending-task');
    expect(pending).toMatchObject({ key: 'pending:op-1' });
  });

  it('emits pending creations first in status and flat grouping', () => {
    const ops = [operation({ operationId: 'op-1', projectId: 'p2' })];
    const statusRows = plan({ ...base, operations: ops, view: view({ groupBy: 'status' }) }).rows;
    expect(statusRows[0]).toMatchObject({ kind: 'pending-task', key: 'pending:op-1' });

    const flatRows = plan({ ...base, operations: ops, view: view({ groupBy: 'none' }) }).rows;
    expect(flatRows[0]).toMatchObject({ kind: 'pending-task', key: 'pending:op-1' });
  });

  it('shows a project that only has a pending creation', () => {
    const gamma = project({ id: 'p3', name: 'Gamma', sortOrder: 2 });
    const result = plan({
      ...base,
      projects: [...base.projects, gamma],
      operations: [operation({ operationId: 'op-3', projectId: 'p3' })],
      view: view({ filters: filters({ projectIds: ['p3'] }) }),
    });
    expect(headerFor(result, 'project:p3')).toMatchObject({ label: 'Gamma', count: 0 });
    expect(result.rows.filter((row) => row.kind === 'pending-task')).toHaveLength(1);
  });

  it('keeps a pending creation visible under a collapsed project', () => {
    const result = plan({
      ...base,
      operations: [operation({ operationId: 'op-1', projectId: 'p1' })],
      view: view({ collapsedGroups: { 'project:p1': true } }),
    });

    expect(rowKeys(result).slice(0, 2)).toEqual(['project:p1', 'pending:op-1']);
    expect(result.rows[1]).toMatchObject({ kind: 'pending-task', depth: 1 });
    expect(cardIds(result)).toEqual(['t-beta']);
  });

  it('keeps the pending creations of a collapsed folder visible', () => {
    const suite = 'D:\\dev\\Suite';
    const inner = project({ id: 'p-inner', name: 'inner', path: 'D:\\dev\\Suite\\inner' });
    const other = project({ id: 'p-other', name: 'other', path: 'D:\\dev\\Suite\\other' });
    const result = plan({
      projects: [inner, other],
      tasks: [
        task({ id: 't-inner', projectId: 'p-inner' }),
        task({ id: 't-other', projectId: 'p-other' }),
      ],
      operations: [
        operation({ operationId: 'op-inner', projectId: 'p-inner' }),
        operation({ operationId: 'op-other', projectId: 'p-other' }),
      ],
      roots: [root('root-suite', suite)],
      view: view({ collapsedGroups: { 'folder:d:/dev/suite': true } }),
    });

    expect(rowKeys(result)).toEqual([
      'folder:d:/dev/suite',
      'pending:op-inner',
      'pending:op-other',
    ]);
    expect(result.rows.slice(1)).toMatchObject([
      { kind: 'pending-task', depth: 1 },
      { kind: 'pending-task', depth: 1 },
    ]);
  });

  it('emits no pending row for a collapsed project without pending creations', () => {
    const result = plan({
      ...base,
      view: view({ collapsedGroups: { 'project:p1': true } }),
    });

    expect(rowKeys(result)[0]).toBe('project:p1');
    expect(result.rows.some((row) => row.kind === 'pending-task')).toBe(false);
  });

  it('drops pending creations of hidden projects', () => {
    const hiddenProject = project({ id: 'p2', name: 'Beta', hidden: true });
    const result = plan({
      projects: [alpha, hiddenProject],
      tasks: [mainCheckout, betaTask],
      operations: [operation({ operationId: 'op-2', projectId: 'p2' })],
    });
    expect(result.rows.some((row) => row.kind === 'pending-task')).toBe(false);
  });

  it('marks a failed task from startFailures', () => {
    const result = plan({
      ...base,
      startFailures: { 't-feature': { harnessId: 'claude', message: 'boom' } },
    });
    expect(headerFor(result, 'project:p1')).toMatchObject({ failedCount: 1 });
  });

  it('counts unread across a group', () => {
    const unreadTask = task({ id: 't-unread', projectId: 'p1', unread: true });
    const result = plan({
      projects: [alpha],
      tasks: [mainCheckout, unreadTask],
      sessions: [session({ id: 's1', taskId: 't-main', status: 'exited' })],
      unread: { s1: 2 },
    });
    expect(headerFor(result, 'project:p1')).toMatchObject({ unreadCount: 3 });
  });
});

describe('TaskCardStatus typing', () => {
  it('covers every status rank', () => {
    const statuses: TaskCardStatus[] = ['failed', 'unread', 'live', 'inactive'];
    expect(statuses.map((status) => TASK_CARD_STATUS_RANK[status])).toEqual([0, 1, 2, 3]);
  });
});

describe('planSidebarRows hierarchy', () => {
  const SUITE = 'D:\\dev\\Suite';
  const PLATFORM = 'D:\\dev\\Suite\\platform';
  const PLUGINS_API = 'D:\\dev\\Suite\\platform\\plugins\\api';
  const SERVICES_API = 'D:\\dev\\Suite\\services\\api';

  const platform = project({ id: 'p-platform', name: 'platform', path: PLATFORM, sortOrder: 0 });
  const plugins = project({ id: 'p-plugins', name: 'api', path: PLUGINS_API, sortOrder: 0 });
  const services = project({ id: 'p-services', name: 'api', path: SERVICES_API, sortOrder: 1 });

  /** A main checkout stored on another volume, to prove nesting ignores it. */
  const platformTask = task({
    id: 't-platform',
    projectId: 'p-platform',
    kind: 'checkout',
    sortOrder: 0,
    workspacePath: 'E:\\worktrees\\platform-main',
  });
  const pluginsTask = task({ id: 't-plugins', projectId: 'p-plugins', sortOrder: 0 });
  const servicesTask = task({ id: 't-services', projectId: 'p-services', sortOrder: 0 });

  const suite = {
    projects: [platform, plugins, services],
    tasks: [platformTask, pluginsTask, servicesTask],
    roots: [root('root-suite', SUITE)],
    view: view({ sortBy: 'manual' as const }),
  };

  const hierarchyKeys = [
    'folder:d:/dev/suite',
    'project:p-platform',
    'card:t-platform',
    'project:p-plugins',
    'card:t-plugins',
    'project:p-services',
    'card:t-services',
  ];

  function headerKeys(result: SidebarPlanResult): string[] {
    return result.rows
      .filter((row) => row.kind === 'folder-header' || row.kind === 'group-header')
      .map((row) => row.key);
  }

  it('nests repositories under their saved root and labels them by relative path', () => {
    const result = plan(suite);

    expect(rowKeys(result)).toEqual(hierarchyKeys);
    expect(folderHeaderFor(result, 'folder:d:/dev/suite')).toMatchObject({
      label: 'Suite',
      qualifier: null,
      depth: 0,
      projectCount: 3,
      count: 3,
      collapsed: false,
      rootIds: ['root-suite'],
      path: SUITE,
    });
    expect(headerFor(result, 'project:p-platform')).toMatchObject({
      label: 'platform',
      qualifier: null,
      depth: 1,
      count: 2,
      fullPath: PLATFORM,
      rootIds: [],
    });
    expect(headerFor(result, 'project:p-plugins')).toMatchObject({
      label: 'plugins/api',
      qualifier: null,
      depth: 2,
      count: 1,
    });
    expect(headerFor(result, 'project:p-services')).toMatchObject({
      label: 'services/api',
      qualifier: null,
      depth: 1,
      count: 1,
    });
    expect(cardFor(result, 't-platform')).toMatchObject({ depth: 2, showProjectPrefix: false });
    expect(cardFor(result, 't-plugins')?.depth).toBe(3);
    expect(cardFor(result, 't-services')?.depth).toBe(2);
    expect(visibleIds(result)).toEqual(['t-platform', 't-plugins', 't-services']);
  });

  it('shows each repository once under its nearest containing node', () => {
    const result = plan({
      ...suite,
      roots: [root('root-suite', SUITE), root('root-platform', PLATFORM)],
    });

    expect(rowKeys(result)).toEqual(hierarchyKeys);
    expect(headerFor(result, 'project:p-platform')).toMatchObject({
      rootIds: ['root-platform'],
      depth: 1,
    });
    expect(folderHeaderFor(result, 'folder:d:/dev/suite')?.projectCount).toBe(3);
    expect(result.rows.filter((row) => row.kind === 'folder-header')).toHaveLength(1);
  });

  it('merges two saved roots of the same path into one folder', () => {
    const result = plan({
      ...suite,
      roots: [root('root-a', SUITE), root('root-b', 'd:/dev/suite/')],
    });

    expect(result.rows.filter((row) => row.kind === 'folder-header')).toHaveLength(1);
    expect(folderHeaderFor(result, 'folder:d:/dev/suite')).toMatchObject({
      label: 'Suite',
      rootIds: ['root-a', 'root-b'],
    });
    expect(rowKeys(result)).toEqual(hierarchyKeys);
  });

  it('merges a saved root with a repository of the same path', () => {
    const suiteProject = project({ id: 'p-suite', name: 'Suite', path: SUITE });
    const result = plan({
      projects: [suiteProject],
      tasks: [task({ id: 't-suite', projectId: 'p-suite' })],
      roots: [root('root-suite', SUITE)],
      view: view({ sortBy: 'manual' }),
    });

    expect(result.rows.filter((row) => row.kind === 'folder-header')).toHaveLength(0);
    expect(rowKeys(result)).toEqual(['project:p-suite', 'card:t-suite']);
    expect(headerFor(result, 'project:p-suite')).toMatchObject({
      rootIds: ['root-suite'],
      label: 'Suite',
      qualifier: 'dev',
      depth: 0,
      fullPath: SUITE,
    });
  });

  it('keeps same-name standalone repositories distinguishable', () => {
    const first = project({ id: 'p-a', name: 'api', path: 'D:\\work\\team-a\\api', sortOrder: 0 });
    const second = project({ id: 'p-b', name: 'api', path: 'D:\\work\\team-b\\api', sortOrder: 1 });
    const result = plan({
      projects: [first, second],
      tasks: [task({ id: 't-a', projectId: 'p-a' }), task({ id: 't-b', projectId: 'p-b' })],
      view: view({ sortBy: 'manual' }),
    });

    expect(rowKeys(result)).toEqual(['project:p-a', 'card:t-a', 'project:p-b', 'card:t-b']);
    expect(headerFor(result, 'project:p-a')).toMatchObject({
      label: 'api',
      qualifier: 'team-a',
      depth: 0,
    });
    expect(headerFor(result, 'project:p-b')).toMatchObject({
      label: 'api',
      qualifier: 'team-b',
      depth: 0,
    });
    expect(cardFor(result, 't-a')?.projectLabel).toBe('api (team-a)');
    expect(cardFor(result, 't-b')?.projectLabel).toBe('api (team-b)');
  });

  it('exposes the directory name when a standalone repository was renamed', () => {
    const renamed = project({ id: 'p-pay', name: 'Payments API', path: 'D:\\work\\team-a\\api' });
    const result = plan({
      projects: [renamed],
      tasks: [task({ id: 't-pay', projectId: 'p-pay' })],
      view: view({ sortBy: 'manual' }),
    });

    expect(headerFor(result, 'project:p-pay')).toMatchObject({
      label: 'Payments API',
      qualifier: 'api',
      depth: 0,
    });
    expect(cardFor(result, 't-pay')?.projectLabel).toBe('Payments API (api)');
  });

  it('qualifies a renamed repository in the tree with its relative path', () => {
    const renamed = project({
      id: 'p-services',
      name: 'Payments API',
      path: SERVICES_API,
      sortOrder: 1,
    });
    const result = plan({
      ...suite,
      projects: [platform, renamed],
      tasks: [platformTask, servicesTask],
    });

    expect(headerFor(result, 'project:p-services')).toMatchObject({
      label: 'Payments API',
      qualifier: 'services/api',
      depth: 1,
    });
    expect(cardFor(result, 't-services')?.projectLabel).toBe('Payments API · Suite / services/api');
  });

  it('never groups unrelated repositories by a guessed common ancestor', () => {
    const alpha = project({ id: 'p-alpha', name: 'alpha', path: 'C:\\repos\\alpha', sortOrder: 0 });
    const beta = project({ id: 'p-beta', name: 'beta', path: 'C:\\repos\\beta', sortOrder: 1 });
    const result = plan({
      projects: [alpha, beta],
      tasks: [
        task({ id: 't-alpha', projectId: 'p-alpha' }),
        task({ id: 't-beta', projectId: 'p-beta' }),
      ],
      view: view({ sortBy: 'manual' }),
    });

    expect(result.rows.some((row) => row.kind === 'folder-header')).toBe(false);
    expect(headerKeys(result)).toEqual(['project:p-alpha', 'project:p-beta']);
  });

  it('does not nest a repository that only shares a name prefix with the root', () => {
    const other = project({ id: 'p-other', name: 'Suite-other', path: 'D:\\dev\\Suite-other' });
    const result = plan({
      ...suite,
      projects: [platform, other],
      tasks: [platformTask],
    });

    expect(rowKeys(result)[0]).toBe('folder:d:/dev/suite');
    expect(headerFor(result, 'project:p-other')).toMatchObject({
      label: 'Suite-other',
      depth: 0,
    });
  });

  it('promotes a visible repository out of a hidden parent', () => {
    const hiddenPlatform = project({
      id: 'p-platform',
      name: 'platform',
      path: PLATFORM,
      hidden: true,
    });
    const result = plan({
      projects: [hiddenPlatform, plugins],
      tasks: [pluginsTask],
      roots: [root('root-suite', SUITE)],
      view: view({ sortBy: 'manual' }),
    });

    expect(result.hiddenProjects.map((item) => item.id)).toEqual(['p-platform']);
    expect(headerFor(result, 'project:p-platform')).toBeUndefined();
    expect(headerFor(result, 'project:p-plugins')).toMatchObject({
      label: 'platform/plugins/api',
      qualifier: null,
      depth: 1,
    });
    expect(folderHeaderFor(result, 'folder:d:/dev/suite')?.projectCount).toBe(1);
  });

  it('folds a folder subtree but keeps its badges and visible items', () => {
    const result = plan({
      projects: [platform, plugins, services],
      tasks: [
        platformTask,
        task({ id: 't-plugins', projectId: 'p-plugins', unread: true }),
        task({ id: 't-services', projectId: 'p-services', setupError: 'boom' }),
      ],
      sessions: [session({ id: 's-platform', taskId: 't-platform', status: 'running' })],
      roots: [root('root-suite', SUITE)],
      view: view({ sortBy: 'manual', collapsedGroups: { 'folder:d:/dev/suite': true } }),
    });

    expect(rowKeys(result)).toEqual(['folder:d:/dev/suite']);
    expect(folderHeaderFor(result, 'folder:d:/dev/suite')).toMatchObject({
      collapsed: true,
      count: 3,
      projectCount: 3,
      unreadCount: 1,
      failedCount: 1,
    });
    expect(visibleIds(result)).toEqual(['t-platform', 't-plugins', 't-services']);
  });

  it('folds a parent repository together with its nested repositories', () => {
    const result = plan({
      ...suite,
      view: view({ sortBy: 'manual', collapsedGroups: { 'project:p-platform': true } }),
    });

    expect(rowKeys(result)).toEqual([
      'folder:d:/dev/suite',
      'project:p-platform',
      'project:p-services',
      'card:t-services',
    ]);
    expect(headerFor(result, 'project:p-platform')).toMatchObject({ collapsed: true, count: 2 });
    expect(visibleIds(result)).toEqual(['t-platform', 't-plugins', 't-services']);
  });

  it('opens matching ancestors while searching and matches relative and absolute paths', () => {
    const collapsedGroups = { 'folder:d:/dev/suite': true, 'project:p-platform': true };

    const byRelativePath = plan({
      ...suite,
      view: view({ sortBy: 'manual', collapsedGroups }),
      searchQuery: 'plugins/api',
    });
    expect(folderHeaderFor(byRelativePath, 'folder:d:/dev/suite')).toMatchObject({
      collapsed: false,
      count: 1,
    });
    expect(headerFor(byRelativePath, 'project:p-platform')).toMatchObject({ collapsed: false });
    expect(cardIds(byRelativePath)).toEqual(['t-plugins']);

    const byAbsolutePath = plan({
      ...suite,
      view: view({ sortBy: 'manual', collapsedGroups }),
      searchQuery: 'd:\\dev\\suite',
    });
    expect(folderHeaderFor(byAbsolutePath, 'folder:d:/dev/suite')?.collapsed).toBe(false);
    expect(cardIds(byAbsolutePath)).toEqual(['t-platform', 't-plugins', 't-services']);
  });

  it('hides an empty saved root as soon as a search or filter narrows the list', () => {
    const roots = [root('root-suite', SUITE), root('root-empty', 'D:\\dev\\Empty')];

    const unfiltered = plan({ ...suite, roots });
    expect(folderHeaderFor(unfiltered, 'folder:d:/dev/empty')).toMatchObject({
      label: 'Empty',
      qualifier: null,
      count: 0,
      projectCount: 0,
    });

    const searching = plan({ ...suite, roots, searchQuery: 'platform' });
    expect(folderHeaderFor(searching, 'folder:d:/dev/empty')).toBeUndefined();

    const filtered = plan({
      ...suite,
      roots,
      view: view({ sortBy: 'manual', filters: filters({ hideInactive: true }) }),
    });
    expect(folderHeaderFor(filtered, 'folder:d:/dev/empty')).toBeUndefined();
  });

  it('qualifies top-level folders that share a basename', () => {
    const first = project({ id: 'p-one', name: 'api', path: 'D:\\dev\\one\\Suite\\api' });
    const second = project({ id: 'p-two', name: 'api', path: 'D:\\dev\\two\\Suite\\api' });
    const result = plan({
      projects: [first, second],
      tasks: [task({ id: 't-one', projectId: 'p-one' }), task({ id: 't-two', projectId: 'p-two' })],
      roots: [root('r-one', 'D:\\dev\\one\\Suite'), root('r-two', 'D:\\dev\\two\\Suite')],
      view: view({ sortBy: 'manual' }),
    });

    expect(folderHeaderFor(result, 'folder:d:/dev/one/suite')).toMatchObject({
      label: 'Suite',
      qualifier: 'one',
    });
    expect(folderHeaderFor(result, 'folder:d:/dev/two/suite')).toMatchObject({
      label: 'Suite',
      qualifier: 'two',
    });
    expect(headerFor(result, 'project:p-one')).toMatchObject({ label: 'api', depth: 1 });
  });

  it('qualifies the repository label in pinned, status and flat views', () => {
    const pinned = task({ id: 't-pinned', projectId: 'p-services', pinned: true });
    const pinnedResult = plan({
      ...suite,
      tasks: [platformTask, pluginsTask, servicesTask, pinned],
    });
    expect(cardFor(pinnedResult, 't-pinned')).toMatchObject({
      section: 'pinned',
      depth: 0,
      showProjectPrefix: true,
      projectLabel: 'Suite / services/api',
    });

    const statusResult = plan({ ...suite, view: view({ groupBy: 'status', sortBy: 'manual' }) });
    expect(cardFor(statusResult, 't-services')).toMatchObject({
      section: 'group',
      depth: 0,
      projectLabel: 'Suite / services/api',
    });

    const flatResult = plan({ ...suite, view: view({ groupBy: 'none', sortBy: 'manual' }) });
    expect(cardFor(flatResult, 't-platform')).toMatchObject({
      section: 'flat',
      depth: 0,
      projectLabel: 'Suite / platform',
    });
  });

  it('attaches a task by projectId even when its workspace lives elsewhere', () => {
    const elsewhere = task({
      id: 't-elsewhere',
      projectId: 'p-services',
      workspacePath: 'E:\\worktrees\\nest-1',
    });
    const insideOther = task({
      id: 't-inside',
      projectId: 'p-platform',
      workspacePath: `${PLUGINS_API}\\wt`,
    });
    const result = plan({
      ...suite,
      tasks: [platformTask, pluginsTask, servicesTask, elsewhere, insideOther],
    });

    expect(cardIds(result)).toEqual([
      't-platform',
      't-inside',
      't-plugins',
      't-services',
      't-elsewhere',
    ]);
    expect(headerFor(result, 'project:p-platform')).toMatchObject({ count: 3 });
    expect(headerFor(result, 'project:p-plugins')).toMatchObject({ depth: 2, count: 1 });
  });

  it('orders siblings manually and by recent activity', () => {
    const alpha = project({
      id: 'p-alpha',
      name: 'alpha',
      path: 'D:\\dev\\Suite\\alpha',
      sortOrder: 1,
    });
    const beta = project({
      id: 'p-beta',
      name: 'beta',
      path: 'D:\\dev\\Suite\\beta',
      sortOrder: 0,
    });
    const base = {
      projects: [alpha, beta],
      tasks: [
        task({ id: 't-alpha', projectId: 'p-alpha', updatedAt: '2026-04-20T00:00:00.000Z' }),
        task({ id: 't-beta', projectId: 'p-beta', updatedAt: '2026-04-02T00:00:00.000Z' }),
      ],
      roots: [root('root-suite', SUITE)],
      view: view({ sortBy: 'manual' }),
    };

    expect(headerKeys(plan(base))).toEqual([
      'folder:d:/dev/suite',
      'project:p-beta',
      'project:p-alpha',
    ]);

    const recent = plan({ ...base, view: view({ sortBy: 'manual', projectOrderBy: 'recent' }) });
    expect(headerKeys(recent)).toEqual([
      'folder:d:/dev/suite',
      'project:p-alpha',
      'project:p-beta',
    ]);
  });
});

describe('quick filters', () => {
  const alpha = project({ id: 'p1', name: 'Alpha', sortOrder: 0 });
  const beta = project({ id: 'p2', name: 'Beta', sortOrder: 1 });

  const live = task({ id: 't-live', projectId: 'p1', title: 'Live' });
  const unread = task({ id: 't-unread', projectId: 'p1', title: 'Unread', unread: true });
  const failed = task({ id: 't-failed', projectId: 'p1', title: 'Broken', setupError: 'boom' });
  const quiet = task({ id: 't-quiet', projectId: 'p1', title: 'Quiet' });
  const betaQuiet = task({ id: 't-beta-quiet', projectId: 'p2', title: 'Beta quiet' });

  const base = {
    projects: [alpha, beta],
    tasks: [live, unread, failed, quiet, betaQuiet],
    sessions: [session({ id: 's-live', taskId: 't-live', status: 'running' })],
  };

  const quick = (overrides: Partial<SidebarFilters> = {}): Partial<SidebarPlanInput> => ({
    ...base,
    view: view({ groupBy: 'none', filters: filters(overrides) }),
  });

  it('leaves the list alone on all', () => {
    expect(cardIds(plan(quick()))).toEqual([
      't-failed',
      't-unread',
      't-live',
      't-beta-quiet',
      't-quiet',
    ]);
  });

  it('keeps live and unread tasks on active', () => {
    expect(cardIds(plan(quick({ quickFilter: 'active' })))).toEqual([
      't-failed',
      't-unread',
      't-live',
    ]);
  });

  it('keeps only the tasks that want an answer on attention', () => {
    expect(cardIds(plan(quick({ quickFilter: 'attention' })))).toEqual(['t-failed', 't-unread']);
  });

  it('counts every pill from the candidates in scope', () => {
    expect(plan(quick()).counts).toEqual({ all: 5, active: 3, running: 1, attention: 2 });

    // The quick filter itself never shrinks its own badge.
    const attention = plan(quick({ quickFilter: 'attention' }));
    expect(attention.counts).toEqual({ all: 5, active: 3, running: 1, attention: 2 });

    // The project filter does narrow the population.
    expect(plan(quick({ projectIds: ['p2'] })).counts).toEqual({
      all: 1,
      active: 0,
      running: 0,
      attention: 0,
    });
  });

  it('counts a task hidden by the hide rules', () => {
    const result = plan(quick({ hideInactive: true }));
    // A failed task counts as inactive for the hide rule, yet it stays in the
    // pill population so `Active 3` still reads true.
    expect(cardIds(result)).toEqual(['t-unread', 't-live']);
    // The pills describe the projects in scope, not the rows on screen.
    expect(result.counts).toEqual({ all: 5, active: 3, running: 1, attention: 2 });
  });

  it('counts running tasks regardless of the quick filter and the hide rules', () => {
    const startingTask = task({ id: 't-starting', projectId: 'p1', title: 'Starting' });
    const idleTask = task({ id: 't-idle', projectId: 'p1', title: 'Idle' });
    const shellTask = task({ id: 't-shell', projectId: 'p1', title: 'Shell' });
    const betaRunning = task({ id: 't-beta-running', projectId: 'p2', title: 'Beta running' });

    const input: Partial<SidebarPlanInput> = {
      projects: [alpha, beta],
      tasks: [live, startingTask, idleTask, shellTask, betaRunning, quiet],
      sessions: [
        session({ id: 's-live', taskId: 't-live', status: 'running' }),
        session({ id: 's-starting', taskId: 't-starting', status: 'starting' }),
        session({ id: 's-idle', taskId: 't-idle', status: 'idle' }),
        session({ id: 's-shell', taskId: 't-shell', status: 'idle', harnessId: 'shell' }),
        session({ id: 's-beta', taskId: 't-beta-running', status: 'starting' }),
      ],
    };

    const allPills = plan({ ...input, view: view({ groupBy: 'none', filters: filters({}) }) });
    expect(allPills.counts).toEqual({
      all: 6,
      active: 5,
      running: 3,
      attention: 0,
    });

    expect(
      plan({
        ...input,
        view: view({ groupBy: 'none', filters: filters({ quickFilter: 'attention' }) }),
      }).counts,
    ).toEqual({ all: 6, active: 5, running: 3, attention: 0 });

    expect(
      plan({
        ...input,
        view: view({ groupBy: 'none', filters: filters({ hideInactive: true }) }),
      }).counts,
    ).toEqual({ all: 6, active: 5, running: 3, attention: 0 });

    // The project filter narrows the running count too.
    expect(
      plan({
        ...input,
        view: view({ groupBy: 'none', filters: filters({ projectIds: ['p2'] }) }),
      }).counts,
    ).toEqual({ all: 1, active: 1, running: 1, attention: 0 });
  });

  it('adds one to the active filter count', () => {
    expect(plan(quick({ quickFilter: 'active' })).activeFilterCount).toBe(1);
    expect(plan(quick({ quickFilter: 'all' })).activeFilterCount).toBe(0);
    expect(plan(quick({ quickFilter: 'attention', hideInactive: true })).activeFilterCount).toBe(2);
  });

  it('counts the quick filter as hiding the selection', () => {
    const result = plan({
      ...quick({ quickFilter: 'attention' }),
      selectedTaskId: 't-live',
    });
    expect(result.isSelectedTaskHidden).toBe(true);
    expect(result.selectedTaskHiddenReason).toBe('filters');

    const visible = plan({ ...quick({ quickFilter: 'attention' }), selectedTaskId: 't-unread' });
    expect(visible.isSelectedTaskHidden).toBe(false);
  });
});

describe('smart inactive folding', () => {
  const alpha = project({ id: 'p1', name: 'Alpha', sortOrder: 0 });
  const mainCheckout = task({
    id: 't-main',
    projectId: 'p1',
    kind: 'checkout',
    branch: 'main',
    sortOrder: 5,
  });
  const live = task({ id: 't-live', projectId: 'p1', title: 'Live' });
  const liveSession = session({ id: 's-live', taskId: 't-live', status: 'running' });

  function staleWorktrees(count: number): Task[] {
    return Array.from({ length: count }, (_, index) =>
      task({ id: `t-stale-${index}`, projectId: 'p1', title: `Stale ${index}` }),
    );
  }

  function stalePlan(count: number, overrides: Partial<SidebarPlanInput> = {}): SidebarPlanResult {
    return plan({
      projects: [alpha],
      tasks: [mainCheckout, live, ...staleWorktrees(count)],
      sessions: [liveSession],
      view: view({ sortBy: 'manual' }),
      ...overrides,
    });
  }

  function toggleFor(result: SidebarPlanResult) {
    const row = result.rows.find((candidate) => candidate.kind === 'inactive-toggle');
    return row?.kind === 'inactive-toggle' ? row : undefined;
  }

  it('never folds a project of five or fewer inactive worktrees', () => {
    const result = stalePlan(SMART_FOLD_INACTIVE_THRESHOLD);
    expect(toggleFor(result)).toBeUndefined();
    expect(cardIds(result)).toEqual([
      't-main',
      't-live',
      't-stale-0',
      't-stale-1',
      't-stale-2',
      't-stale-3',
      't-stale-4',
    ]);
    expect(result.counts.all).toBe(7);
  });

  it('folds the excess inactive worktrees behind one toggle row', () => {
    const result = stalePlan(8);

    expect(toggleFor(result)).toMatchObject({
      key: 'inactive-toggle:project:p1',
      groupKey: 'project:p1',
      hiddenCount: 8,
      depth: 1,
    });
    // The main checkout and the live task stay; every stale worktree folds.
    expect(cardIds(result)).toEqual(['t-main', 't-live']);
    expect(visibleIds(result)).toEqual(['t-main', 't-live']);
    // The header still counts everything inside the project.
    expect(headerFor(result, 'project:p1')).toMatchObject({ count: 10, collapsed: false });
    expect(rowKeys(result)[0]).toBe('project:p1');
    expect(rowKeys(result)[3]).toBe('inactive-toggle:project:p1');
  });

  it('keeps the selected inactive worktree visible', () => {
    const result = stalePlan(8, { selectedTaskId: 't-stale-3' });

    expect(cardIds(result)).toEqual(['t-main', 't-live', 't-stale-3']);
    expect(toggleFor(result)?.hiddenCount).toBe(7);
    expect(visibleIds(result)).toEqual(['t-main', 't-live', 't-stale-3']);
  });

  it('never folds a main checkout, even an inactive one', () => {
    // Only the checkout is kept, so the fold still happens around it.
    const result = stalePlan(6, { tasks: [mainCheckout, ...staleWorktrees(6)] });
    expect(cardIds(result)).toEqual(['t-main']);
    expect(toggleFor(result)?.hiddenCount).toBe(6);
  });

  it('does not fold a project with nothing else to show', () => {
    const result = stalePlan(6, { tasks: staleWorktrees(6) });
    expect(toggleFor(result)).toBeUndefined();
    expect(cardIds(result)).toHaveLength(6);
  });

  it('expands the folded worktrees from the stored view', () => {
    const expandedView = view({
      sortBy: 'manual',
      expandedInactiveGroups: setInactiveGroupExpanded(
        view({ sortBy: 'manual' }),
        'project:p1',
        true,
      ).expandedInactiveGroups,
    });
    const result = stalePlan(8, { view: expandedView });

    expect(toggleFor(result)).toBeUndefined();
    expect(cardIds(result)).toHaveLength(10);
  });

  it('expands from the plan input as well', () => {
    const result = stalePlan(8, { expandedInactiveGroups: { 'project:p1': true } });
    expect(toggleFor(result)).toBeUndefined();
    expect(cardIds(result)).toHaveLength(10);
  });

  it('can switch the smart folding off', () => {
    expect(toggleFor(stalePlan(8, { smartFoldInactive: false }))).toBeUndefined();
    expect(cardIds(stalePlan(8, { smartFoldInactive: false }))).toHaveLength(10);
  });

  it('never folds while searching', () => {
    const result = stalePlan(8, { searchQuery: 'stale' });
    expect(toggleFor(result)).toBeUndefined();
    expect(cardIds(result)).toHaveLength(8);
  });

  it('does not fold when grouping by status or flat', () => {
    const statusResult = stalePlan(8, { view: view({ sortBy: 'manual', groupBy: 'status' }) });
    expect(toggleFor(statusResult)).toBeUndefined();

    const flatResult = stalePlan(8, { view: view({ sortBy: 'manual', groupBy: 'none' }) });
    expect(toggleFor(flatResult)).toBeUndefined();
    expect(cardIds(flatResult)).toHaveLength(10);
  });

  it('does not fold when a quick filter already trimmed the project', () => {
    const result = stalePlan(8, {
      view: view({ sortBy: 'manual', filters: filters({ quickFilter: 'active' }) }),
    });
    expect(toggleFor(result)).toBeUndefined();
    expect(cardIds(result)).toEqual(['t-live']);
  });
});
