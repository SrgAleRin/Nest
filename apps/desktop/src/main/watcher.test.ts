import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceWatcher } from './watcher';
import type { Task } from '@nest/shared';

// The watcher must be testable without a real filesystem or git: both the
// native subscription and the git dir lookup are replaced.
const mocks = vi.hoisted(() => ({
  subscribe: vi.fn(),
  gitDir: vi.fn(),
}));

vi.mock('@parcel/watcher', () => ({ subscribe: mocks.subscribe }));
vi.mock('@nest/core', () => ({ gitDir: mocks.gitDir }));

const REPO_PATH = 'C:/repo';
const GIT_DIR = 'C:/repo/.git';

function makeCheckout(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    projectId: 'project-1',
    kind: 'checkout',
    slug: '@main',
    title: 'main checkout',
    branch: 'main',
    baseRef: null,
    workspacePath: REPO_PATH,
    status: 'active',
    setupError: null,
    workflowStatus: 'todo',
    pinned: false,
    sortOrder: 0,
    notes: null,
    archivedAt: null,
    unread: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('WorkspaceWatcher git dir cache', () => {
  beforeEach(() => {
    mocks.subscribe.mockReset();
    mocks.gitDir.mockReset();
    mocks.subscribe.mockImplementation(async () => ({
      unsubscribe: async () => {},
    }));
    mocks.gitDir.mockImplementation(async () => GIT_DIR);
  });

  it('resolves the git dir once while the project stays watched', async () => {
    const watcher = new WorkspaceWatcher(() => {});
    const tasks = [makeCheckout()];

    await watcher.sync(tasks);
    await watcher.sync(tasks);
    await watcher.sync(tasks);

    expect(mocks.gitDir).toHaveBeenCalledTimes(1);
    expect(mocks.gitDir).toHaveBeenCalledWith(REPO_PATH);

    await watcher.close();
  });

  it('evicts the cached git dir once the project is gone', async () => {
    const watcher = new WorkspaceWatcher(() => {});

    await watcher.sync([makeCheckout()]);
    expect(mocks.gitDir).toHaveBeenCalledTimes(1);

    await watcher.sync([]);
    await watcher.sync([makeCheckout()]);

    expect(mocks.gitDir).toHaveBeenCalledTimes(2);
    expect(mocks.gitDir).toHaveBeenLastCalledWith(REPO_PATH);

    await watcher.close();
  });
});
