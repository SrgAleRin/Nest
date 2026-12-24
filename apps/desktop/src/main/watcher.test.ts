import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isIgnoredGitDirEvent, routeGitDirEventTasks, WorkspaceWatcher } from './watcher';
import type { Task } from '@nest/shared';

// The watcher must be testable without a real filesystem or git: both the
// native subscription and the git dir lookup are replaced.
const mocks = vi.hoisted(() => ({
  subscribe: vi.fn(),
  gitDir: vi.fn(),
  listIgnoredDirectories: vi.fn(),
}));

vi.mock('@parcel/watcher', () => ({ subscribe: mocks.subscribe }));
vi.mock('@nest/core', () => ({ gitDir: mocks.gitDir }));
vi.mock('./ignoredPaths', () => ({ listIgnoredDirectories: mocks.listIgnoredDirectories }));

// `vi.useFakeTimers` replaces `setTimeout` too; a real I/O turn still needs
// the original timer when the watcher stats the filesystem under load.
const realSetTimeout = globalThis.setTimeout;

async function waitForReal(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) {
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
  }
}

const REPO_PATH = 'C:/repo';
const GIT_DIR = 'C:/repo/.git';

// The ignored-directory listing shells out to git; every test that does not care
// about it gets an empty answer, so the static globs alone decide the watch.
beforeEach(() => {
  mocks.listIgnoredDirectories.mockReset();
  mocks.listIgnoredDirectories.mockResolvedValue([]);
});

interface WatchEvent {
  path: string;
  type: 'create' | 'update' | 'delete';
}

type WatchCallback = (error: Error | null, events: WatchEvent[]) => void;

interface WatchRegistration {
  dir: string;
  ignore: string[];
  callback: WatchCallback;
}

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

describe('WorkspaceWatcher git dir fast path', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'nest-watcher-'));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    mocks.subscribe.mockReset();
    mocks.gitDir.mockReset();
    mocks.subscribe.mockImplementation(async () => ({
      unsubscribe: async () => {},
    }));
    mocks.gitDir.mockImplementation(async () => GIT_DIR);
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses a .git directory directly without asking git', async () => {
    const dir = makeTempDir();
    mkdirSync(path.join(dir, '.git'));
    const watcher = new WorkspaceWatcher(() => {});

    await watcher.sync([makeCheckout({ workspacePath: dir })]);

    expect(mocks.gitDir).not.toHaveBeenCalled();
    expect(mocks.subscribe).toHaveBeenCalledWith(
      path.join(dir, '.git'),
      expect.any(Function),
      expect.any(Object),
    );

    await watcher.close();
  });

  it('falls back to git when .git is a pointer file', async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, '.git'), 'gitdir: C:/repo/.git/worktrees/linked\n');
    const watcher = new WorkspaceWatcher(() => {});

    await watcher.sync([makeCheckout({ workspacePath: dir })]);

    expect(mocks.gitDir).toHaveBeenCalledTimes(1);
    expect(mocks.gitDir).toHaveBeenCalledWith(dir);
    expect(mocks.subscribe).toHaveBeenCalledWith(GIT_DIR, expect.any(Function), expect.any(Object));

    await watcher.close();
  });
});

describe('WorkspaceWatcher priority subscribe order', () => {
  beforeEach(() => {
    mocks.subscribe.mockReset();
    mocks.gitDir.mockReset();
    mocks.subscribe.mockImplementation(async () => ({
      unsubscribe: async () => {},
    }));
    mocks.gitDir.mockImplementation(async (repoPath: string) => `${repoPath}/.git`);
  });

  it('subscribes the priority task and its project git dir first', async () => {
    const watcher = new WorkspaceWatcher(() => {});
    const tasks = [
      makeCheckout({ id: 'task-1', projectId: 'project-1', workspacePath: 'C:/repo' }),
      makeCheckout({ id: 'task-2', projectId: 'project-2', workspacePath: 'C:/repo-2' }),
    ];

    await watcher.sync(tasks, { priorityTaskId: 'task-2' });

    expect(mocks.subscribe.mock.calls.map(([dir]) => dir)).toEqual([
      'C:/repo-2',
      'C:/repo-2/.git',
      'C:/repo',
      'C:/repo/.git',
    ]);

    await watcher.close();
  });

  it('keeps insertion order without a priority task', async () => {
    const watcher = new WorkspaceWatcher(() => {});
    const tasks = [
      makeCheckout({ id: 'task-1', projectId: 'project-1', workspacePath: 'C:/repo' }),
      makeCheckout({ id: 'task-2', projectId: 'project-2', workspacePath: 'C:/repo-2' }),
    ];

    await watcher.sync(tasks);

    expect(mocks.subscribe.mock.calls.map(([dir]) => dir)).toEqual([
      'C:/repo',
      'C:/repo-2',
      'C:/repo/.git',
      'C:/repo-2/.git',
    ]);

    await watcher.close();
  });

  it('yields between subscriptions when subscribeYieldMs is set', async () => {
    const watcher = new WorkspaceWatcher(() => {}, { subscribeYieldMs: 1 });
    const tasks = [
      makeCheckout({ id: 'task-1', projectId: 'project-1', workspacePath: 'C:/repo' }),
      makeCheckout({ id: 'task-2', projectId: 'project-2', workspacePath: 'C:/repo-2' }),
    ];

    await watcher.sync(tasks, { priorityTaskId: 'task-2' });

    expect(mocks.subscribe.mock.calls.map(([dir]) => dir)).toEqual([
      'C:/repo-2',
      'C:/repo-2/.git',
      'C:/repo',
      'C:/repo/.git',
    ]);

    await watcher.close();
  });

  it('passes the explicit windows backend on win32 to skip the Watchman probe', async () => {
    const watcher = new WorkspaceWatcher(() => {});
    await watcher.sync([makeCheckout()]);

    expect(mocks.subscribe).toHaveBeenCalled();
    for (const call of mocks.subscribe.mock.calls) {
      const options = call[2] as { backend?: string; ignore?: string[] };
      if (process.platform === 'win32') {
        expect(options.backend).toBe('windows');
      } else {
        expect(options.backend).toBeUndefined();
      }
    }

    await watcher.close();
  });
});

describe('WorkspaceWatcher close', () => {
  beforeEach(() => {
    mocks.subscribe.mockReset();
    mocks.gitDir.mockReset();
    mocks.gitDir.mockImplementation(async () => GIT_DIR);
  });

  it('resolves only after every native subscription is released', async () => {
    // Quit waits for `close()` before it lets the process exit, so a
    // subscription that is still open when it resolves is a handle the
    // filesystem keeps after the app is gone.
    let releaseUnsubscribe = (): void => {};
    const gate = new Promise<void>((resolve) => {
      releaseUnsubscribe = resolve;
    });
    const unsubscribe = vi.fn(async () => {
      await gate;
    });
    mocks.subscribe.mockImplementation(async () => ({ unsubscribe }));

    const watcher = new WorkspaceWatcher(() => {});
    await watcher.sync([makeCheckout()]);

    let resolved = false;
    const closing = watcher.close().then(() => {
      resolved = true;
    });
    // The workspace and its git dir are watched separately.
    expect(unsubscribe).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    expect(resolved).toBe(false);

    releaseUnsubscribe();
    await closing;
    expect(resolved).toBe(true);
  });

  it('releases a subscription that a sync still in flight created after close', async () => {
    let releaseSubscribe = (): void => {};
    const gate = new Promise<void>((resolve) => {
      releaseSubscribe = resolve;
    });
    const subscriptions: Array<{ unsubscribe: ReturnType<typeof vi.fn> }> = [];
    mocks.subscribe.mockImplementation(async () => {
      const subscription = { unsubscribe: vi.fn(async () => {}) };
      subscriptions.push(subscription);
      await gate;
      return subscription;
    });

    const watcher = new WorkspaceWatcher(() => {});
    const syncing = watcher.sync([makeCheckout()]);
    await vi.waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());

    const closing = watcher.close();
    releaseSubscribe();
    await Promise.all([syncing, closing]);

    // A watch that `subscribe` already opened must not survive the close, and
    // the ones the closed watcher never got to start are not opened at all.
    expect(subscriptions.length).toBeGreaterThan(0);
    for (const subscription of subscriptions) {
      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
    }
  });

  it('ignores a sync that arrives after close', async () => {
    mocks.subscribe.mockImplementation(async () => ({ unsubscribe: async () => {} }));

    const watcher = new WorkspaceWatcher(() => {});
    await watcher.close();
    await watcher.sync([makeCheckout()]);

    expect(mocks.subscribe).not.toHaveBeenCalled();
  });
});

describe('isIgnoredGitDirEvent', () => {
  it('ignores object, log and lfs churn below the git dir', () => {
    expect(isIgnoredGitDirEvent('/repo/.git/objects/ab/cdef0123', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/logs/HEAD', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/logs/refs/heads/main', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/lfs/objects/aa/bb', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/worktrees/feature/logs/HEAD', '/repo/.git')).toBe(true);
  });

  it('ignores lock files', () => {
    expect(isIgnoredGitDirEvent('/repo/.git/index.lock', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/refs/heads/main.lock', '/repo/.git')).toBe(true);
  });

  it('ignores the fsmonitor daemon and per-worktree logs', () => {
    expect(isIgnoredGitDirEvent('/repo/.git/fsmonitor--daemon/cookie', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/worktrees/feature/logs/HEAD', '/repo/.git')).toBe(true);
    expect(
      isIgnoredGitDirEvent('/repo/.git/worktrees/feature/logs/refs/heads/main', '/repo/.git'),
    ).toBe(true);
  });

  it('keeps refs whose names collide with noise directories', () => {
    // A branch may be called `logs`, `objects` or `lfs`: only the first segment
    // below the git dir decides, so these are real changes.
    expect(isIgnoredGitDirEvent('/repo/.git/refs/heads/logs', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/refs/heads/objects', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/refs/heads/objects/foo', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/refs/heads/lfs', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('C:\\repo\\.git\\refs\\heads\\logs', 'C:\\repo\\.git')).toBe(false);
    expect(
      isIgnoredGitDirEvent('C:\\repo\\.git\\refs\\heads\\objects\\foo', 'C:\\repo\\.git'),
    ).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/worktrees/feature/index', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/worktrees/feature/HEAD', '/repo/.git')).toBe(false);
  });

  it('keeps events that change what the UI shows', () => {
    expect(isIgnoredGitDirEvent('/repo/.git/HEAD', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/index', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/refs/heads/main', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/MERGE_HEAD', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/CHERRY_PICK_HEAD', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/REVERT_HEAD', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/rebase-merge/stopped-sha', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/worktrees/feature/HEAD', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('/repo/.git/worktrees/feature/index', '/repo/.git')).toBe(false);
  });

  it('ignores rebase bookkeeping and transient files', () => {
    expect(isIgnoredGitDirEvent('/repo/.git/rebase-merge/msgnum', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/rebase-merge/patch', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/rebase-merge/done', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/rebase-apply/msgnum', '/repo/.git')).toBe(true);
    expect(
      isIgnoredGitDirEvent('/repo/.git/worktrees/feature/rebase-merge/msgnum', '/repo/.git'),
    ).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/AUTO_MERGE', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/COMMIT_EDITMSG', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/ORIG_HEAD', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/REBASE_HEAD', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('/repo/.git/worktrees/feature/ORIG_HEAD', '/repo/.git')).toBe(true);
  });

  it('ignores per-worktree object and fsmonitor churn', () => {
    expect(isIgnoredGitDirEvent('/repo/.git/worktrees/feature/objects/ab/cdef', '/repo/.git')).toBe(
      true,
    );
    expect(isIgnoredGitDirEvent('/repo/.git/worktrees/feature/lfs/objects/aa', '/repo/.git')).toBe(
      true,
    );
    expect(
      isIgnoredGitDirEvent('/repo/.git/worktrees/feature/fsmonitor--daemon/cookie', '/repo/.git'),
    ).toBe(true);
  });

  it('handles Windows backslash paths', () => {
    const gitDir = 'C:\\repo\\.git';
    expect(isIgnoredGitDirEvent('C:\\repo\\.git\\objects\\ab\\cdef0123', gitDir)).toBe(true);
    expect(isIgnoredGitDirEvent('C:\\repo\\.git\\logs\\HEAD', gitDir)).toBe(true);
    expect(isIgnoredGitDirEvent('C:\\repo\\.git\\lfs\\objects\\aa', gitDir)).toBe(true);
    expect(isIgnoredGitDirEvent('C:\\repo\\.git\\index.lock', gitDir)).toBe(true);
    expect(isIgnoredGitDirEvent('C:\\repo\\.git\\HEAD', gitDir)).toBe(false);
    expect(isIgnoredGitDirEvent('C:\\repo\\.git\\index', gitDir)).toBe(false);
    expect(isIgnoredGitDirEvent('C:\\repo\\.git\\refs\\heads\\main', gitDir)).toBe(false);
    expect(isIgnoredGitDirEvent('C:\\repo\\.git\\MERGE_HEAD', gitDir)).toBe(false);
  });

  it('tolerates mixed separators and a trailing separator on the git dir', () => {
    expect(isIgnoredGitDirEvent('C:\\repo/.git\\objects/ab', 'C:/repo/.git/')).toBe(true);
    expect(isIgnoredGitDirEvent('C:\\repo/.git\\HEAD', 'C:/repo/.git/')).toBe(false);
  });

  it('treats a relative event path as relative to the git dir', () => {
    expect(isIgnoredGitDirEvent('objects/ab/cdef0123', '/repo/.git')).toBe(true);
    expect(isIgnoredGitDirEvent('refs/heads/main', '/repo/.git')).toBe(false);
  });

  it('ignores a path outside the watched git dir', () => {
    expect(isIgnoredGitDirEvent('/other/repo/.git/objects/ab', '/repo/.git')).toBe(false);
    expect(isIgnoredGitDirEvent('', '/repo/.git')).toBe(false);
  });
});

describe('routeGitDirEventTasks', () => {
  const target = {
    taskIds: ['task-checkout', 'task-wt-a', 'task-wt-b'],
    checkoutTaskIds: ['task-checkout'],
    worktreeTaskIdsByDir: new Map([
      ['wt-a', 'task-wt-a'],
      ['wt-b', 'task-wt-b'],
    ]),
  };

  it('routes a mapped worktree event only to its task', () => {
    expect(routeGitDirEventTasks('/repo/.git/worktrees/wt-a/index', '/repo/.git', target)).toEqual([
      'task-wt-a',
    ]);
    expect(
      routeGitDirEventTasks(
        '/repo/.git/worktrees/wt-b/rebase-merge/stopped-sha',
        '/repo/.git',
        target,
      ),
    ).toEqual(['task-wt-b']);
  });

  it('routes root checkout state only to the checkout task', () => {
    expect(routeGitDirEventTasks('/repo/.git/HEAD', '/repo/.git', target)).toEqual([
      'task-checkout',
    ]);
    expect(routeGitDirEventTasks('/repo/.git/index', '/repo/.git', target)).toEqual([
      'task-checkout',
    ]);
    expect(
      routeGitDirEventTasks('/repo/.git/rebase-merge/stopped-sha', '/repo/.git', target),
    ).toEqual(['task-checkout']);
  });

  it('routes shared refs to every task', () => {
    expect(routeGitDirEventTasks('/repo/.git/refs/heads/main', '/repo/.git', target)).toEqual(
      target.taskIds,
    );
    expect(routeGitDirEventTasks('/repo/.git/packed-refs', '/repo/.git', target)).toEqual(
      target.taskIds,
    );
    expect(routeGitDirEventTasks('/repo/.git/config', '/repo/.git', target)).toEqual(
      target.taskIds,
    );
  });

  it('falls back to every task for an unknown worktree name', () => {
    expect(
      routeGitDirEventTasks('/repo/.git/worktrees/unknown/HEAD', '/repo/.git', target),
    ).toEqual(target.taskIds);
  });

  it('falls back to every task without checkout routing metadata', () => {
    expect(
      routeGitDirEventTasks('/repo/.git/HEAD', '/repo/.git', { taskIds: ['task-1', 'task-2'] }),
    ).toEqual(['task-1', 'task-2']);
  });
});

describe('WorkspaceWatcher debounce', () => {
  const registrations: WatchRegistration[] = [];

  function registrationFor(dir: string): WatchRegistration {
    const found = registrations.find((entry) => entry.dir === dir);
    if (!found) throw new Error(`no watcher registered for ${dir}`);
    return found;
  }

  function burst(count: number, dir = REPO_PATH): WatchEvent[] {
    return Array.from({ length: count }, (_, index) => ({
      path: `${dir}/file-${index}.ts`,
      type: 'update' as const,
    }));
  }

  async function setup(options: {
    debounceMs?: number;
    largeBurstDebounceMs?: number;
    largeBurstThreshold?: number;
  }) {
    const emit = vi.fn();
    const watcher = new WorkspaceWatcher(emit, options);
    await watcher.sync([makeCheckout()]);
    return { emit, watcher };
  }

  beforeEach(() => {
    registrations.length = 0;
    mocks.subscribe.mockReset();
    mocks.gitDir.mockReset();
    mocks.subscribe.mockImplementation(
      async (dir: string, callback: WatchCallback, options: { ignore: string[] }) => {
        registrations.push({ dir, callback, ignore: options.ignore });
        return { unsubscribe: async () => {} };
      },
    );
    mocks.gitDir.mockImplementation(async () => GIT_DIR);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('prunes heavy build and cache directories from both watches', async () => {
    const { watcher } = await setup({});

    expect(registrationFor(REPO_PATH).ignore).toEqual(
      expect.arrayContaining([
        '**/node_modules/**',
        '**/.git/**',
        '**/.next/**',
        '**/.nuxt/**',
        '**/.venv/**',
        '**/__pycache__/**',
        '**/.cache/**',
        '**/target/debug/**',
        '**/target/release/**',
      ]),
    );
    expect(registrationFor(GIT_DIR).ignore).toEqual(
      expect.arrayContaining([
        '**/objects/**',
        '**/logs/**',
        '**/lfs/**',
        '**/*.lock',
        '**/fsmonitor--daemon/**',
        '**/worktrees/*/logs/**',
        '**/worktrees/*/objects/**',
        '**/worktrees/*/lfs/**',
        '**/worktrees/*/fsmonitor--daemon/**',
      ]),
    );

    await watcher.close();
  });

  it('emits one git:changed for a single edit after the normal debounce', async () => {
    vi.useFakeTimers();
    const { emit, watcher } = await setup({
      debounceMs: 20,
      largeBurstDebounceMs: 200,
      largeBurstThreshold: 5,
    });

    registrationFor(REPO_PATH).callback(null, burst(1));
    await vi.advanceTimersByTimeAsync(19);
    expect(emit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({ type: 'git:changed', taskId: 'task-1' });

    await watcher.close();
  });

  it('waits for the longer settle window on a large burst', async () => {
    vi.useFakeTimers();
    const { emit, watcher } = await setup({
      debounceMs: 20,
      largeBurstDebounceMs: 200,
      largeBurstThreshold: 5,
    });

    registrationFor(REPO_PATH).callback(null, burst(10));

    // Past the normal window, the burst is still churning: no reload yet.
    await vi.advanceTimersByTimeAsync(150);
    expect(emit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({ type: 'git:changed', taskId: 'task-1' });

    await watcher.close();
  });

  it('coalesces a burst that arrives in small batches into one reload', async () => {
    vi.useFakeTimers();
    const { emit, watcher } = await setup({
      debounceMs: 20,
      largeBurstDebounceMs: 200,
      largeBurstThreshold: 5,
    });

    const callback = registrationFor(REPO_PATH).callback;
    for (let index = 0; index < 4; index += 1) callback(null, burst(2));
    await vi.advanceTimersByTimeAsync(5);
    callback(null, burst(2));

    // Eight events accumulated: the longer window applies even though no single
    // callback carried a large batch.
    await vi.advanceTimersByTimeAsync(150);
    expect(emit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60);
    expect(emit).toHaveBeenCalledTimes(1);

    await watcher.close();
  });

  it('returns to the normal debounce once the burst is emitted', async () => {
    vi.useFakeTimers();
    const { emit, watcher } = await setup({
      debounceMs: 20,
      largeBurstDebounceMs: 200,
      largeBurstThreshold: 5,
    });

    const callback = registrationFor(REPO_PATH).callback;
    callback(null, burst(10));
    await vi.advanceTimersByTimeAsync(210);
    expect(emit).toHaveBeenCalledTimes(1);

    callback(null, burst(1));
    await vi.advanceTimersByTimeAsync(21);
    expect(emit).toHaveBeenCalledTimes(2);

    await watcher.close();
  });

  it('ignores git dir events that only touch objects, logs, lfs or lock files', async () => {
    vi.useFakeTimers();
    const { emit, watcher } = await setup({
      debounceMs: 20,
      largeBurstDebounceMs: 200,
      largeBurstThreshold: 5,
    });

    const callback = registrationFor(GIT_DIR).callback;
    callback(null, [
      { path: `${GIT_DIR}/objects/ab/cdef0123`, type: 'create' },
      { path: `${GIT_DIR}/logs/HEAD`, type: 'update' },
      { path: `${GIT_DIR}/index.lock`, type: 'create' },
    ]);
    await vi.advanceTimersByTimeAsync(500);
    expect(emit).not.toHaveBeenCalled();

    callback(null, [{ path: `${GIT_DIR}/HEAD`, type: 'update' }]);
    await vi.advanceTimersByTimeAsync(21);
    expect(emit).toHaveBeenCalledTimes(1);

    await watcher.close();
  });

  it('does not count ignored git dir churn as a burst', async () => {
    vi.useFakeTimers();
    const { emit, watcher } = await setup({
      debounceMs: 20,
      largeBurstDebounceMs: 200,
      largeBurstThreshold: 5,
    });

    const ignored: WatchEvent[] = Array.from({ length: 100 }, (_, index) => ({
      path: `${GIT_DIR}/objects/ab/object-${index}`,
      type: 'create' as const,
    }));
    registrationFor(GIT_DIR).callback(null, [
      ...ignored,
      { path: `${GIT_DIR}/HEAD`, type: 'update' },
    ]);

    // One relevant event, so the normal window applies despite 101 events.
    await vi.advanceTimersByTimeAsync(21);
    expect(emit).toHaveBeenCalledTimes(1);

    await watcher.close();
  });

  it('drops pending reloads on close', async () => {
    vi.useFakeTimers();
    const { emit, watcher } = await setup({
      debounceMs: 20,
      largeBurstDebounceMs: 200,
      largeBurstThreshold: 5,
    });

    registrationFor(REPO_PATH).callback(null, burst(1));
    await watcher.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('WorkspaceWatcher ignored directories', () => {
  const registrations: WatchRegistration[] = [];

  function registrationFor(dir: string): WatchRegistration {
    const found = registrations.find((entry) => entry.dir === dir);
    if (!found) throw new Error(`no watcher registered for ${dir}`);
    return found;
  }

  beforeEach(() => {
    registrations.length = 0;
    mocks.subscribe.mockReset();
    mocks.gitDir.mockReset();
    mocks.subscribe.mockImplementation(
      async (dir: string, callback: WatchCallback, options: { ignore: string[] }) => {
        registrations.push({ dir, callback, ignore: options.ignore });
        return { unsubscribe: async () => {} };
      },
    );
    mocks.gitDir.mockImplementation(async () => GIT_DIR);
  });

  it('adds the ignored directories of the workspace to its watch', async () => {
    const bin = path.resolve(REPO_PATH, 'bin');
    const obj = path.resolve(REPO_PATH, 'obj');
    mocks.listIgnoredDirectories.mockResolvedValue([bin, obj]);
    const watcher = new WorkspaceWatcher(() => {});

    await watcher.sync([makeCheckout()]);

    expect(registrationFor(REPO_PATH).ignore).toEqual(
      expect.arrayContaining(['**/node_modules/**', bin, obj]),
    );
    const gitIgnore = registrationFor(GIT_DIR).ignore;
    expect(gitIgnore).toEqual(expect.arrayContaining(['**/objects/**']));
    expect(gitIgnore).not.toContain(bin);

    await watcher.close();
  });

  it('lists the ignored directories of a workspace once', async () => {
    const watcher = new WorkspaceWatcher(() => {});

    await watcher.sync([makeCheckout()]);
    await watcher.sync([makeCheckout()]);

    expect(mocks.listIgnoredDirectories).toHaveBeenCalledTimes(1);
    expect(mocks.listIgnoredDirectories).toHaveBeenCalledWith(REPO_PATH);

    await watcher.close();
  });

  it('keeps the static ignore list when the listing fails', async () => {
    mocks.listIgnoredDirectories.mockRejectedValue(new Error('git failed'));
    const watcher = new WorkspaceWatcher(() => {});

    await watcher.sync([makeCheckout()]);

    const ignore = registrationFor(REPO_PATH).ignore;
    expect(ignore).toEqual(expect.arrayContaining(['**/node_modules/**', '**/.git/**']));
    expect(ignore).toHaveLength(9);

    await watcher.close();
  });
});

describe('WorkspaceWatcher removal tombstone', () => {
  const WORKTREE_PATH = 'C:/repo/worktrees/fix-login';
  const registrations: WatchRegistration[] = [];

  function makeWorktree(overrides: Partial<Task> = {}): Task {
    return makeCheckout({
      id: 'task-work',
      kind: 'worktree',
      slug: 'fix-login',
      title: 'Fix login',
      branch: 'nest/fix-login',
      workspacePath: WORKTREE_PATH,
      ...overrides,
    });
  }

  function registrationFor(dir: string): WatchRegistration {
    const found = registrations.find((entry) => entry.dir === dir);
    if (!found) throw new Error(`no watcher registered for ${dir}`);
    return found;
  }

  /** Directories the watcher subscribed to, in order. */
  function watchedDirs(): string[] {
    return registrations.map((entry) => entry.dir);
  }

  beforeEach(() => {
    registrations.length = 0;
    mocks.subscribe.mockReset();
    mocks.gitDir.mockReset();
    mocks.subscribe.mockImplementation(
      async (dir: string, callback: WatchCallback, options: { ignore: string[] }) => {
        registrations.push({ dir, callback, ignore: options.ignore });
        return { unsubscribe: async () => {} };
      },
    );
    mocks.gitDir.mockImplementation(async () => GIT_DIR);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not subscribe the directory of a task being removed', async () => {
    const watcher = new WorkspaceWatcher(() => {});
    const tasks = [makeCheckout(), makeWorktree()];
    await watcher.sync(tasks);
    expect(watchedDirs()).toEqual([REPO_PATH, WORKTREE_PATH, GIT_DIR]);

    await watcher.unwatchTask('task-work');
    // The row survives until git has finished, so a sync that runs while the
    // removal is in flight still lists the task: it must not open a fresh
    // native handle on the directory the removal is deleting.
    await watcher.sync(tasks);

    expect(watchedDirs()).toEqual([REPO_PATH, WORKTREE_PATH, GIT_DIR]);

    await watcher.close();
  });

  it('watches the task again once the removal is released', async () => {
    const watcher = new WorkspaceWatcher(() => {});
    const tasks = [makeCheckout(), makeWorktree()];
    await watcher.sync(tasks);
    await watcher.unwatchTask('task-work');
    await watcher.sync(tasks);

    // The removal failed and the task is kept, so its watch comes back.
    watcher.releaseTask('task-work');
    await watcher.sync(tasks);

    expect(watchedDirs()).toEqual([REPO_PATH, WORKTREE_PATH, GIT_DIR, WORKTREE_PATH]);

    await watcher.close();
  });

  it('drops a tombstoned task from a watch it still shares with its project', async () => {
    vi.useFakeTimers();
    const emit = vi.fn();
    const watcher = new WorkspaceWatcher(emit, { debounceMs: 20 });
    const tasks = [makeCheckout(), makeWorktree()];
    await watcher.sync(tasks);

    await watcher.unwatchTask('task-work');
    await watcher.sync(tasks);

    // The shared git dir watch stays, because the checkout still uses it, but
    // the removed task is no longer reported from it.
    registrationFor(GIT_DIR).callback(null, [{ path: `${GIT_DIR}/HEAD`, type: 'update' }]);
    await vi.advanceTimersByTimeAsync(21);

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({ type: 'git:changed', taskId: 'task-1' });

    await watcher.close();
  });
});

describe('WorkspaceWatcher removal with a stalled native call', () => {
  const nativeCallTimeoutMs = 100;

  beforeEach(() => {
    mocks.subscribe.mockReset();
    mocks.gitDir.mockReset();
    mocks.gitDir.mockImplementation(async () => GIT_DIR);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not let an unsubscribe that never settles keep a removal pending', async () => {
    const stalled = new Promise<void>(() => {});
    const unsubscribe = vi.fn(() => stalled);
    mocks.subscribe.mockImplementation(async () => ({ unsubscribe }));

    const watcher = new WorkspaceWatcher(() => {}, { nativeCallTimeoutMs });
    await watcher.sync([makeCheckout()]);

    vi.useFakeTimers();
    let unwatched = false;
    const unwatch = watcher.unwatchTask('task-1').then(() => {
      unwatched = true;
    });

    await vi.advanceTimersByTimeAsync(nativeCallTimeoutMs - 1);
    expect(unwatched).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await unwatch;
    expect(unwatched).toBe(true);
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    // The serialized chain moved on: a later sync watches the task again
    // instead of queueing behind the stalled native call forever.
    mocks.subscribe.mockImplementation(async () => ({ unsubscribe: async () => {} }));
    // The removal is over (here it failed), so the watch comes back.
    watcher.releaseTask('task-1');
    await watcher.sync([makeCheckout()]);
    // One workspace watch plus the shared git dir watch, and the workspace
    // watch again after the removal: the chain kept moving.
    expect(mocks.subscribe).toHaveBeenCalledTimes(3);

    // The shared git dir watch still carries the stalled subscription, so
    // close is bounded by the same limit instead of waiting forever.
    const closing = watcher.close();
    await vi.advanceTimersByTimeAsync(nativeCallTimeoutMs);
    await closing;
  });

  it('does not let a subscribe that never settles keep a removal pending', async () => {
    let resolveLate: ((subscription: { unsubscribe: () => Promise<void> }) => void) | undefined;
    mocks.subscribe.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    );
    const lateUnsubscribe = vi.fn(async () => {});

    const watcher = new WorkspaceWatcher(() => {}, { nativeCallTimeoutMs });

    vi.useFakeTimers();
    const sync = watcher.sync([makeCheckout()]);
    // Let the reconcile reach the stalled native subscribe before the removal
    // starts: a sync queued behind the tombstone would not subscribe at all.
    // The git dir fast path stats `.git` on the real filesystem, so this needs
    // a real event-loop turn even while fake timers are on.
    await waitForReal(() => mocks.subscribe.mock.calls.length > 0);
    expect(mocks.subscribe).toHaveBeenCalled();
    let unwatched = false;
    const unwatch = watcher.unwatchTask('task-1').then(() => {
      unwatched = true;
    });

    await vi.advanceTimersByTimeAsync(nativeCallTimeoutMs - 1);
    expect(unwatched).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await unwatch;
    expect(unwatched).toBe(true);
    // Both the workspace and the git dir watch wait on the same stalled mock.
    await vi.advanceTimersByTimeAsync(nativeCallTimeoutMs);
    await sync;

    // A subscription that arrives after the deadline is released at once.
    expect(resolveLate).toBeTypeOf('function');
    resolveLate?.({ unsubscribe: lateUnsubscribe });
    await vi.advanceTimersByTimeAsync(0);
    expect(lateUnsubscribe).toHaveBeenCalledTimes(1);

    await watcher.close();
  });
});
