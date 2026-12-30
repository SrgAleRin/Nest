import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitBranches, GitFile, GitLog, GitStatus } from '@nest/shared';
import {
  BACKGROUND_CONCURRENCY,
  BACKGROUND_RELOAD_DEBOUNCE_MS,
  EMPTY_GIT_MEMORY,
  carryCounts,
  createGitSnapshotStore,
  optimisticDiscard,
  optimisticStage,
  optimisticUnstage,
  type GitSnapshotInvoke,
  type GitSnapshotStore,
} from './gitSnapshot';

function file(path: string, overrides: Partial<GitFile> = {}): GitFile {
  return {
    path,
    oldPath: null,
    copied: false,
    indexStatus: ' ',
    worktreeStatus: 'M',
    conflict: false,
    staged: false,
    unstaged: true,
    untracked: false,
    additions: 1,
    deletions: 1,
    stagedAdditions: 0,
    stagedDeletions: 0,
    unstagedAdditions: 1,
    unstagedDeletions: 1,
    ...overrides,
  };
}

function status(branch: string, paths: string[] = []): GitStatus {
  return {
    branch,
    upstream: null,
    ahead: 0,
    behind: 0,
    unborn: false,
    files: paths.map((path) => file(path)),
  };
}

/** The same status as the cheap `git.status` reports it: every counter blank. */
function uncounted(answer: GitStatus): GitStatus {
  return {
    ...answer,
    files: answer.files.map((entry) => ({
      ...entry,
      additions: null,
      deletions: null,
      stagedAdditions: null,
      stagedDeletions: null,
      unstagedAdditions: null,
      unstagedDeletions: null,
    })),
  };
}

function branches(current: string): GitBranches {
  return {
    current,
    detached: false,
    unborn: false,
    baseRef: 'main',
    branchOrigin: { base: 'main', source: 'default' },
    remotes: [],
    local: [],
    remote: [],
  };
}

function log(): GitLog {
  return { commits: [], hasMore: false };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface Call {
  method: string;
  params: Record<string, unknown>;
}

/** A `NestClient['invoke']` stand-in with a per-test handler and call log. */
function createInvoke(handler: (method: string, params: Record<string, unknown>) => unknown): {
  invoke: GitSnapshotInvoke;
  calls: Call[];
} {
  const calls: Call[] = [];
  const invoke = ((method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    return Promise.resolve(handler(method, params));
  }) as unknown as GitSnapshotInvoke;
  return { invoke, calls };
}

function statusCalls(calls: Call[]): Call[] {
  return calls.filter((call) => call.method === 'git.status');
}

function branchCalls(calls: Call[]): Call[] {
  return calls.filter((call) => call.method === 'git.branches');
}

/** The counted read: only the `Source Control` panel is allowed to ask for it. */
function countedCalls(calls: Call[]): Call[] {
  return calls.filter((call) => call.method === 'git.statusWithCounts');
}

describe('git snapshot store', () => {
  let store: GitSnapshotStore | null = null;

  afterEach(() => {
    store?.dispose();
    store = null;
    vi.useRealTimers();
  });

  function makeStore(invoke: GitSnapshotInvoke): GitSnapshotStore {
    const created = createGitSnapshotStore({ invoke });
    store = created;
    return created;
  }

  it('drops a late status answer for an older revision', async () => {
    const first = deferred<GitStatus>();
    const second = deferred<GitStatus>();
    const queue = [first.promise, second.promise];
    const { invoke } = createInvoke(() => queue.shift());
    const snapshots = makeStore(invoke);

    const slow = snapshots.requestStatus('t1');
    const fresh = snapshots.requestStatus('t1');
    second.resolve(status('fresh', ['b.ts']));
    await fresh;
    expect(snapshots.getTask('t1')?.status.data?.branch).toBe('fresh');

    first.resolve(status('stale', ['a.ts']));
    await slow;
    expect(snapshots.getTask('t1')?.status.data?.branch).toBe('fresh');
    expect(snapshots.getTask('t1')?.status.data?.files.map((entry) => entry.path)).toEqual([
      'b.ts',
    ]);
  });

  it('never writes an answer for another task into the current one', async () => {
    const forA = deferred<GitStatus>();
    const forB = deferred<GitStatus>();
    const { invoke } = createInvoke((_method, params) =>
      params.taskId === 'a' ? forA.promise : forB.promise,
    );
    const snapshots = makeStore(invoke);

    const requestA = snapshots.requestStatus('a');
    const requestB = snapshots.requestStatus('b');
    forB.resolve(status('branch-b', ['b.ts']));
    await requestB;
    forA.resolve(status('branch-a', ['a.ts']));
    await requestA;

    expect(snapshots.getTask('a')?.status.data?.branch).toBe('branch-a');
    expect(snapshots.getTask('b')?.status.data?.branch).toBe('branch-b');
    expect(snapshots.getTask('b')?.status.data?.files.map((entry) => entry.path)).toEqual(['b.ts']);
  });

  it('keeps the last snapshot as stale when invalidated', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshots.getTask('t1')?.stale).toBe(false);
    expect(statusCalls(calls)).toHaveLength(1);

    snapshots.invalidate('t1');
    const stale = snapshots.getTask('t1');
    expect(stale?.stale).toBe(true);
    expect(stale?.status.data?.branch).toBe('main');
    expect(statusCalls(calls)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('t1')?.stale).toBe(false);
  });

  it('coalesces a burst of invalidations into one reload', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main'));
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);

    snapshots.invalidate('t1');
    snapshots.invalidate('t1');
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);
  });

  it('coalesces invalidations spread across the debounce window', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main'));
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);

    // `git:changed` lands on consecutive ticks: the burst is still one read.
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(20);
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(20);
    snapshots.invalidate('t1');
    expect(statusCalls(calls)).toHaveLength(1);

    // The window opened by the first event closes 50 ms later, not per event.
    await vi.advanceTimersByTimeAsync(10);
    expect(statusCalls(calls)).toHaveLength(2);
  });

  it('reloads an already loaded branch slice when the task is invalidated', async () => {
    vi.useFakeTimers();
    let current = 'main';
    const { invoke, calls } = createInvoke((method) =>
      method === 'git.branches' ? branches(current) : status(current),
    );
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    await snapshots.requestBranches('t1');
    expect(snapshots.getTask('t1')?.branches.data?.current).toBe('main');
    expect(branchCalls(calls)).toHaveLength(1);

    // `git checkout -b` outside Nest moves both slices: the status names the new
    // branch, and so must the list of branches the head reads.
    current = 'external-branch';
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);

    expect(snapshots.getTask('t1')?.status.data?.branch).toBe('external-branch');
    expect(snapshots.getTask('t1')?.branches.data?.current).toBe('external-branch');
    expect(statusCalls(calls)).toHaveLength(2);
    expect(branchCalls(calls)).toHaveLength(2);
  });

  it('reloads the branch slice once per coalesced burst', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke((method) =>
      method === 'git.branches' ? branches('main') : status('main'),
    );
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    await snapshots.requestBranches('t1');
    expect(statusCalls(calls)).toHaveLength(1);
    expect(branchCalls(calls)).toHaveLength(1);

    snapshots.invalidate('t1');
    snapshots.invalidate('t1');
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);

    expect(statusCalls(calls)).toHaveLength(2);
    expect(branchCalls(calls)).toHaveLength(2);
  });

  it('still reloads branches when a manual status read took the invalidation', async () => {
    vi.useFakeTimers();
    let current = 'main';
    const { invoke, calls } = createInvoke((method) =>
      method === 'git.branches' ? branches(current) : status(current),
    );
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    await snapshots.requestBranches('t1');
    expect(statusCalls(calls)).toHaveLength(1);
    expect(branchCalls(calls)).toHaveLength(1);

    current = 'external-branch';
    snapshots.invalidate('t1');
    // The panel's own refresh asks for the status before the coalesced reload
    // runs; that direct read must not swallow the branch reload.
    await snapshots.requestStatus('t1');
    await vi.advanceTimersByTimeAsync(50);

    expect(statusCalls(calls)).toHaveLength(2);
    expect(branchCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('t1')?.branches.data?.current).toBe('external-branch');
  });

  it('does not start loading branches an invalidation finds unloaded', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke((method) =>
      method === 'git.branches' ? branches('main') : status('main'),
    );
    const snapshots = makeStore(invoke);

    // Only the status was ever read: nothing asked for the branch list, so a
    // watcher event must not start loading it on its own.
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);

    expect(statusCalls(calls)).toHaveLength(2);
    expect(branchCalls(calls)).toHaveLength(0);
    expect(snapshots.getTask('t1')?.branches.data).toBeNull();
  });

  it('defers the branch reload of a hidden task and catches it up when read again', async () => {
    vi.useFakeTimers();
    let current = 'main';
    const { invoke, calls } = createInvoke((method) =>
      method === 'git.branches' ? branches(current) : status(current),
    );
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    await snapshots.requestBranches('t1');
    expect(statusCalls(calls)).toHaveLength(1);
    expect(branchCalls(calls)).toHaveLength(1);

    // The panel is off screen: no slice is refetched, the branches included.
    snapshots.release('t1');
    current = 'external-branch';
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(branchCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('t1')?.branches.data?.current).toBe('main');

    // Reading the task again catches up on both slices.
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);
    expect(branchCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('t1')?.branches.data?.current).toBe('external-branch');
  });

  it('keeps status, branches and log failures independent', async () => {
    const { invoke } = createInvoke((method) => {
      if (method === 'git.status') return status('main', ['a.ts']);
      if (method === 'git.branches') return branches('main');
      return log();
    });
    const snapshots = makeStore(invoke);

    await snapshots.requestStatus('t1');
    await snapshots.requestBranches('t1');
    await snapshots.requestLog('t1');
    expect(snapshots.getTask('t1')?.status.data?.branch).toBe('main');

    const failing = createInvoke((method) => {
      if (method === 'git.status') throw new Error('status down');
      throw new Error(`${method} down`);
    });
    const failingStore = createGitSnapshotStore({ invoke: failing.invoke });
    await failingStore.requestStatus('t1');
    await failingStore.requestBranches('t1');
    await failingStore.requestLog('t1');
    const snapshot = failingStore.getTask('t1');
    expect(snapshot?.status.error).toBe('status down');
    expect(snapshot?.branches.error).toBe('git.branches down');
    expect(snapshot?.log.error).toBe('git.log down');

    // A branches failure never turns the status into an error, and a status
    // failure never blanks the branches that did load.
    const partial = createInvoke((method) => {
      if (method === 'git.branches') return branches('main');
      if (method === 'git.status') throw new Error('status down');
      return log();
    });
    const partialStore = createGitSnapshotStore({ invoke: partial.invoke });
    await partialStore.requestBranches('t1');
    await partialStore.requestStatus('t1');
    expect(partialStore.getTask('t1')?.branches.data?.current).toBe('main');
    expect(partialStore.getTask('t1')?.branches.error).toBeNull();
    expect(partialStore.getTask('t1')?.status.error).toBe('status down');
    expect(partialStore.getTask('t1')?.status.data).toBeNull();
    partialStore.dispose();
    failingStore.dispose();
  });

  it('applies a mutation under the revision it started with', async () => {
    vi.useFakeTimers();
    const staged = deferred<GitStatus>();
    let statusAnswer: GitStatus = status('main', ['a.ts']);
    const { invoke, calls } = createInvoke((method) => {
      if (method === 'git.stage') return staged.promise;
      return statusAnswer;
    });
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshots.getTask('t1')?.status.data?.files).toHaveLength(1);

    const mutation = snapshots.stage('t1', ['a.ts']);
    // A watcher event lands while the mutation is in flight; its reload answers
    // with the newer tree, so the mutation's older answer must lose.
    snapshots.invalidate('t1');
    statusAnswer = status('main', ['a.ts', 'b.ts']);
    await vi.advanceTimersByTimeAsync(50);
    staged.resolve(status('main', ['a.ts']));
    await mutation;

    expect(snapshots.getTask('t1')?.status.data?.files.map((entry) => entry.path)).toEqual([
      'a.ts',
      'b.ts',
    ]);
    expect(statusCalls(calls)).toHaveLength(2);
  });

  it('sends the discarded side through the same mutation guard', async () => {
    vi.useFakeTimers();
    const first = status('main', ['src/login.ts']);
    const late = deferred<GitStatus>();
    const discard = deferred<GitStatus>();
    let statusReads = 0;
    const { invoke, calls } = createInvoke((method) => {
      if (method === 'git.discard') return discard.promise;
      statusReads += 1;
      // The first read loads the task; the second one starts before the discard
      // and answers with the pre-discard tree after it has already completed.
      return statusReads === 1 ? first : late.promise;
    });
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshots.getTask('t1')?.status.data?.files.map((entry) => entry.path)).toEqual([
      'src/login.ts',
    ]);

    const slowRead = snapshots.requestStatus('t1');
    const mutation = snapshots.discard('t1', ['src/login.ts'], 'unstaged');

    discard.resolve(status('main'));
    await mutation;
    expect(snapshots.getTask('t1')?.status.data?.files).toEqual([]);

    // The read that started before the discard lost to its answer.
    late.resolve(status('main', ['src/login.ts']));
    await slowRead;
    expect(snapshots.getTask('t1')?.status.data?.files).toEqual([]);

    // The side is part of the request, and the mutation read no extra status:
    // its own answer is the one that landed.
    expect(calls.find((call) => call.method === 'git.discard')?.params).toEqual({
      taskId: 't1',
      paths: ['src/login.ts'],
      side: 'unstaged',
    });
    expect(statusCalls(calls)).toHaveLength(2);
  });

  it('optimistically moves a row between index and worktree', () => {
    const base = status('main', ['a.ts', 'b.ts']);
    base.totalFiles = 2;
    base.files = [
      { ...file('a.ts'), indexStatus: ' ', worktreeStatus: 'M' },
      {
        ...file('b.ts'),
        indexStatus: '?',
        worktreeStatus: '?',
        untracked: true,
        additions: 3,
        deletions: 0,
        stagedAdditions: null,
        stagedDeletions: null,
        unstagedAdditions: 3,
        unstagedDeletions: 0,
      },
    ];

    const staged = optimisticStage(base, ['a.ts']);
    expect(staged.files[0]).toMatchObject({
      indexStatus: 'M',
      worktreeStatus: ' ',
      staged: true,
      unstaged: false,
      stagedAdditions: 1,
      unstagedAdditions: null,
    });
    // A path the patch did not name keeps the very same entry.
    expect(staged.files[1]).toBe(base.files[1]);
    expect(staged.totalFiles).toBe(2);

    // Unstaging a newly added file puts it back as untracked.
    const addedStaged = optimisticStage(base, ['b.ts']);
    expect(addedStaged.files[1]).toMatchObject({
      indexStatus: 'A',
      worktreeStatus: ' ',
      staged: true,
      unstaged: false,
      untracked: false,
      stagedAdditions: 3,
    });
    expect(optimisticUnstage(addedStaged, ['b.ts']).files[1]).toMatchObject({
      indexStatus: '?',
      worktreeStatus: '?',
      staged: false,
      unstaged: true,
      untracked: true,
      unstagedAdditions: 3,
    });
  });

  it('keeps the staged half when only the worktree side is discarded', () => {
    const base = status('main', ['a.ts']);
    base.totalFiles = 1;
    base.files = [
      {
        ...file('a.ts'),
        indexStatus: 'M',
        worktreeStatus: 'M',
        staged: true,
        unstaged: true,
        additions: 4,
        deletions: 4,
        stagedAdditions: 1,
        stagedDeletions: 1,
        unstagedAdditions: 3,
        unstagedDeletions: 3,
      },
    ];

    const kept = optimisticDiscard(base, ['a.ts'], 'unstaged');
    expect(kept.files[0]).toMatchObject({
      staged: true,
      unstaged: false,
      worktreeStatus: ' ',
      additions: 1,
      deletions: 1,
      unstagedAdditions: null,
    });
    expect(kept.totalFiles).toBe(1);

    // Dropping the whole path removes the entry and lowers the count.
    const dropped = optimisticDiscard(base, ['a.ts']);
    expect(dropped.files).toEqual([]);
    expect(dropped.totalFiles).toBe(0);
  });

  it('carries counters only for a row whose sides are unchanged', () => {
    const previous = status('main');
    previous.files = [
      file('same.ts'),
      { ...file('moved.ts'), indexStatus: 'M', worktreeStatus: 'M', staged: true },
    ];
    const next = status('main');
    next.files = [
      {
        ...file('same.ts'),
        additions: null,
        deletions: null,
        stagedAdditions: null,
        stagedDeletions: null,
        unstagedAdditions: null,
        unstagedDeletions: null,
      },
      {
        ...file('moved.ts'),
        indexStatus: 'M',
        worktreeStatus: ' ',
        staged: true,
        unstaged: false,
        additions: null,
        deletions: null,
        stagedAdditions: null,
        stagedDeletions: null,
        unstagedAdditions: null,
        unstagedDeletions: null,
      },
    ];

    const merged = carryCounts(previous, next);
    expect(merged.files[0]?.unstagedAdditions).toBe(1);
    // A row that moved sides waits for the counted read instead of guessing.
    expect(merged.files[1]?.stagedAdditions).toBeNull();
    expect(merged.files[1]?.additions).toBeNull();
  });

  it('stages a row on the click and keeps its counters when git answers', async () => {
    vi.useFakeTimers();
    const answer = deferred<GitStatus>();
    const { invoke } = createInvoke((method) => {
      if (method === 'git.stage') return answer.promise;
      return status('main', ['a.ts']);
    });
    const snapshots = makeStore(invoke);
    snapshots.retain('t1', { counts: true });
    await vi.advanceTimersByTimeAsync(0);

    const mutation = snapshots.stage('t1', ['a.ts']);
    // Before the RPC answers the row already reads as staged.
    const guessed = snapshots.getTask('t1')?.status.data?.files[0];
    expect(guessed?.staged).toBe(true);
    expect(guessed?.unstaged).toBe(false);
    expect(guessed?.stagedAdditions).toBe(1);

    // `git.stage` answers with the cheap read: the counters stay on screen.
    const uncounted = status('main', ['a.ts']);
    uncounted.files = [
      {
        ...file('a.ts'),
        indexStatus: 'M',
        worktreeStatus: ' ',
        staged: true,
        unstaged: false,
        additions: null,
        deletions: null,
        stagedAdditions: null,
        stagedDeletions: null,
        unstagedAdditions: null,
        unstagedDeletions: null,
      },
    ];
    answer.resolve(uncounted);
    await mutation;
    const settled = snapshots.getTask('t1')?.status.data?.files[0];
    expect(settled?.staged).toBe(true);
    expect(settled?.stagedAdditions).toBe(1);
    expect(settled?.unstagedAdditions).toBeNull();
  });

  it('drops a read that started before the click instead of undoing the guess', async () => {
    vi.useFakeTimers();
    const slowRead = deferred<GitStatus>();
    const staged = deferred<GitStatus>();
    let reads = 0;
    const { invoke } = createInvoke((method) => {
      if (method === 'git.stage') return staged.promise;
      reads += 1;
      return reads === 1 ? status('main', ['a.ts']) : slowRead.promise;
    });
    const snapshots = makeStore(invoke);
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);

    const read = snapshots.requestStatus('t1');
    const mutation = snapshots.stage('t1', ['a.ts']);
    // The read answers with the tree from before the stage; the click stands.
    slowRead.resolve(status('main', ['a.ts']));
    await read;
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.staged).toBe(true);
    staged.resolve({
      ...status('main'),
      files: [
        { ...file('a.ts'), indexStatus: 'M', worktreeStatus: ' ', staged: true, unstaged: false },
      ],
    });
    await mutation;
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.staged).toBe(true);
  });

  it('puts the previous status back when a stage fails', async () => {
    vi.useFakeTimers();
    const answer = deferred<GitStatus>();
    const { invoke } = createInvoke((method) => {
      if (method === 'git.stage') return answer.promise;
      return status('main', ['a.ts']);
    });
    const snapshots = makeStore(invoke);
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);

    const mutation = snapshots.stage('t1', ['a.ts']);
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.staged).toBe(true);
    answer.reject(new Error('index locked'));
    await expect(mutation).rejects.toThrow('index locked');
    const restored = snapshots.getTask('t1')?.status.data?.files[0];
    expect(restored?.staged).toBe(false);
    expect(restored?.unstaged).toBe(true);
  });

  it('drops a discarded row on the click, not on git', async () => {
    vi.useFakeTimers();
    const answer = deferred<GitStatus>();
    const { invoke } = createInvoke((method) => {
      if (method === 'git.discard') return answer.promise;
      return status('main', ['a.ts', 'b.ts']);
    });
    const snapshots = makeStore(invoke);
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);

    const mutation = snapshots.discard('t1', ['a.ts'], 'unstaged');
    expect(snapshots.getTask('t1')?.status.data?.files.map((entry) => entry.path)).toEqual([
      'b.ts',
    ]);
    answer.resolve(status('main', ['b.ts']));
    await mutation;
    expect(snapshots.getTask('t1')?.status.data?.files.map((entry) => entry.path)).toEqual([
      'b.ts',
    ]);
  });

  it('reads the status without counts only when a caller asks for it', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke((method) => {
      const answer = status('main', ['a.ts']);
      // Only the counted read fills the line counters in.
      if (method === 'git.status') {
        for (const entry of answer.files) {
          entry.additions = null;
          entry.deletions = null;
          entry.stagedAdditions = null;
          entry.stagedDeletions = null;
          entry.unstagedAdditions = null;
          entry.unstagedDeletions = null;
        }
      }
      return answer;
    });
    const snapshots = makeStore(invoke);
    snapshots.retain('t1', { counts: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(countedCalls(calls)).toHaveLength(1);

    // The cheap read of the discard guard: the counters on screen stay.
    await snapshots.requestStatus('t1', { counts: false });
    expect(countedCalls(calls)).toHaveLength(1);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.additions).toBe(1);
  });

  it('waits for a counted read already in flight instead of starting a cheap one', async () => {
    vi.useFakeTimers();
    const slow = deferred<GitStatus>();
    let reads = 0;
    const { invoke, calls } = createInvoke(() => {
      reads += 1;
      return reads === 1 ? status('main', ['a.ts']) : slow.promise;
    });
    const snapshots = makeStore(invoke);
    snapshots.retain('t1', { counts: true });
    await vi.advanceTimersByTimeAsync(0);

    const counted = snapshots.requestStatus('t1');
    const guard = snapshots.requestStatus('t1', { counts: false });
    // The guard waits: no second read, and the counted answer is the one kept.
    expect(countedCalls(calls)).toHaveLength(2);
    expect(statusCalls(calls)).toHaveLength(0);
    slow.resolve(status('main', ['a.ts']));
    await Promise.all([counted, guard]);
    expect(countedCalls(calls)).toHaveLength(2);
    expect(statusCalls(calls)).toHaveLength(0);
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.additions).toBe(1);
  });

  it('restores the last confirmed status when two guesses fail in a row', async () => {
    vi.useFakeTimers();
    const first = deferred<GitStatus>();
    const second = deferred<GitStatus>();
    let stages = 0;
    const { invoke } = createInvoke((method) => {
      if (method === 'git.stage') {
        stages += 1;
        return stages === 1 ? first.promise : second.promise;
      }
      return status('main', ['a.ts', 'b.ts']);
    });
    const snapshots = makeStore(invoke);
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);

    const one = snapshots.stage('t1', ['a.ts']);
    const two = snapshots.stage('t1', ['b.ts']);
    expect(snapshots.getTask('t1')?.status.data?.files.every((entry) => entry.staged)).toBe(true);
    first.reject(new Error('index locked'));
    second.reject(new Error('index locked'));
    await expect(one).rejects.toThrow('index locked');
    await expect(two).rejects.toThrow('index locked');
    // Both rows are back to what git last confirmed, neither keeps a guess.
    expect(snapshots.getTask('t1')?.status.data?.files.map((entry) => entry.staged)).toEqual([
      false,
      false,
    ]);
  });

  it('restores the confirmed status when a guess fails after an invalidation', async () => {
    vi.useFakeTimers();
    const answer = deferred<GitStatus>();
    const { invoke } = createInvoke((method) => {
      if (method === 'git.stage') return answer.promise;
      return status('main', ['a.ts']);
    });
    const snapshots = makeStore(invoke);
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);

    const mutation = snapshots.stage('t1', ['a.ts']);
    snapshots.invalidate('t1');
    answer.reject(new Error('index locked'));
    await expect(mutation).rejects.toThrow('index locked');
    // The invalidation raised the revision, so the guess is still on screen;
    // the failure puts back the state git confirmed instead of leaving it.
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.staged).toBe(false);
  });

  it('discards a staged path like both, and leaves a conflict row alone', () => {
    const base = status('main');
    base.totalFiles = 2;
    base.files = [
      { ...file('a.ts'), indexStatus: 'M', worktreeStatus: 'M', staged: true, unstaged: true },
      {
        ...file('c.ts'),
        indexStatus: 'U',
        worktreeStatus: 'U',
        staged: false,
        unstaged: false,
        conflict: true,
      },
    ];

    const dropped = optimisticDiscard(base, ['a.ts'], 'staged');
    expect(dropped.files.map((entry) => entry.path)).toEqual(['c.ts']);
    expect(dropped.totalFiles).toBe(1);

    // Git refuses a discard of an unmerged path, so the guess keeps the row.
    expect(optimisticDiscard(base, ['c.ts'])).toBe(base);
  });

  it('waits for git when unstaging a staged rename', () => {
    const base = status('main');
    base.files = [
      {
        ...file('new.ts'),
        oldPath: 'old.ts',
        indexStatus: 'R',
        worktreeStatus: ' ',
        staged: true,
        unstaged: false,
      },
    ];
    expect(optimisticUnstage(base, ['new.ts'])).toBe(base);
  });

  it('does not reuse counters of a different change or another branch', () => {
    const previous = status('main');
    previous.countsOmitted = true;
    previous.files = [
      {
        ...file('letter.ts'),
        indexStatus: 'M',
        worktreeStatus: ' ',
        staged: true,
        unstaged: false,
      },
      {
        ...file('merged.ts'),
        indexStatus: 'U',
        worktreeStatus: 'U',
        staged: false,
        unstaged: false,
        conflict: true,
        conflictBlocks: 3,
        conflictMarkersCleared: false,
      },
    ];
    const next = uncounted(status('main'));
    next.files = [
      {
        ...file('letter.ts'),
        indexStatus: 'D',
        worktreeStatus: ' ',
        staged: true,
        unstaged: false,
        additions: null,
        deletions: null,
        stagedAdditions: null,
        stagedDeletions: null,
        unstagedAdditions: null,
        unstagedDeletions: null,
      },
      {
        ...file('merged.ts'),
        indexStatus: 'U',
        worktreeStatus: 'U',
        staged: false,
        unstaged: false,
        conflict: true,
        additions: null,
        deletions: null,
        stagedAdditions: null,
        stagedDeletions: null,
        unstagedAdditions: null,
        unstagedDeletions: null,
        conflictBlocks: null,
        conflictMarkersCleared: null,
      },
    ];

    const merged = carryCounts(previous, next);
    // Same two flags, different letter: that is not the diff the numbers describe.
    expect(merged.files[0]?.additions).toBeNull();
    expect(merged.files[0]?.stagedAdditions).toBeNull();
    // The conflict probe fields ride along for an unchanged unmerged row.
    expect(merged.files[1]?.conflictBlocks).toBe(3);
    expect(merged.files[1]?.conflictMarkersCleared).toBe(false);
    // A cheap answer knows nothing about the notice, so it does not clear it.
    expect(merged.countsOmitted).toBe(true);
  });

  it('does not carry counters across a branch switch', async () => {
    vi.useFakeTimers();
    const { invoke } = createInvoke((method) =>
      method === 'git.checkout' ? uncounted(status('feature', ['a.ts'])) : status('main', ['a.ts']),
    );
    const snapshots = makeStore(invoke);
    snapshots.retain('t1', { counts: true });
    await vi.advanceTimersByTimeAsync(0);

    await snapshots.checkout('t1', { branch: 'feature' });
    // The answer may describe another tree: the row waits for the counted read.
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.additions).toBeNull();
  });

  it('applies a mutation answer when nothing invalidated it', async () => {
    const answers: Record<string, unknown> = {
      'git.stage': status('main', ['a.ts']),
      'git.unstage': status('main'),
      'git.discard': status('main', ['b.ts']),
      'git.checkout': status('feature'),
      'git.commit': { hash: 'abc123', summary: 'msg' },
    };
    const { invoke, calls } = createInvoke((method) => answers[method] ?? status('main'));
    const snapshots = makeStore(invoke);

    await snapshots.stage('t1', ['a.ts']);
    expect(snapshots.getTask('t1')?.status.data?.files.map((entry) => entry.path)).toEqual([
      'a.ts',
    ]);
    await snapshots.unstage('t1', ['a.ts']);
    expect(snapshots.getTask('t1')?.status.data?.files).toEqual([]);
    await snapshots.discard('t1', ['b.ts']);
    expect(snapshots.getTask('t1')?.status.data?.files.map((entry) => entry.path)).toEqual([
      'b.ts',
    ]);
    // An absent side keeps the request exactly as it was before sides existed.
    expect(calls.find((call) => call.method === 'git.discard')?.params).toEqual({
      taskId: 't1',
      paths: ['b.ts'],
    });
    await snapshots.checkout('t1', { branch: 'feature' });
    expect(snapshots.getTask('t1')?.status.data?.branch).toBe('feature');

    // A mutation never writes the state of another task.
    expect(snapshots.getTask('other')).toBeNull();

    const before = statusCalls(calls).length;
    const result = await snapshots.commit('t1', { message: 'msg', amend: true });
    expect(result.hash).toBe('abc123');
    // A commit answers with a hash, so the store re-reads the status instead.
    expect(statusCalls(calls).length).toBe(before + 1);
  });

  it('keeps drafts, filters and selections per task', async () => {
    const { invoke } = createInvoke(() => status('main'));
    const snapshots = makeStore(invoke);

    snapshots.updateMemory('a', { draft: 'task a message' });
    snapshots.updateMemory('a', { filter: 'src/', view: 'list' });
    snapshots.updateMemory('a', {
      selection: { path: 'src/a.ts', mode: 'staged' },
    });
    snapshots.updateMemory('b', { draft: 'task b message', amend: true });

    // A → B → A restores A's memory, and B keeps its own draft.
    expect(snapshots.getMemory('a')).toEqual({
      ...EMPTY_GIT_MEMORY,
      draft: 'task a message',
      filter: 'src/',
      view: 'list',
      selection: { path: 'src/a.ts', mode: 'staged' },
    });
    expect(snapshots.getMemory('b')).toEqual({
      ...EMPTY_GIT_MEMORY,
      draft: 'task b message',
      amend: true,
    });

    // The memory is in memory only: forgetting a task drops it.
    snapshots.forgetTask('a');
    expect(snapshots.getMemory('a')).toEqual(EMPTY_GIT_MEMORY);
    expect(snapshots.getTask('a')).toBeNull();
    expect(snapshots.getMemory('b').draft).toBe('task b message');
  });

  it('notifies subscribers on every change', async () => {
    const { invoke } = createInvoke(() => status('main'));
    const snapshots = makeStore(invoke);
    let changes = 0;
    const stop = snapshots.subscribe(() => {
      changes += 1;
    });

    await snapshots.requestStatus('t1');
    // Loading, then the answer.
    expect(changes).toBe(2);
    snapshots.updateMemory('t1', { draft: 'wip' });
    expect(changes).toBe(3);
    stop();
    snapshots.updateMemory('t1', { draft: 'wip 2' });
    expect(changes).toBe(3);
  });

  it('keeps a keystroke out of the snapshot, so only memory readers wake', async () => {
    const { invoke } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    await snapshots.requestStatus('t1');
    const snapshotBefore = snapshots.getTask('t1');
    const mapBefore = snapshots.getState();

    let memoryChanges = 0;
    let snapshotChanges = 0;
    let taskChanges = 0;
    snapshots.subscribeMemory(() => {
      memoryChanges += 1;
    });
    snapshots.subscribeSnapshot(() => {
      snapshotChanges += 1;
    });
    snapshots.subscribeTask('t1', () => {
      taskChanges += 1;
    });

    const memory = snapshots.updateMemory('t1', { draft: 'fix: typo', filter: 'src/' });

    expect(memory.draft).toBe('fix: typo');
    expect(snapshots.getMemory('t1')).toEqual({
      ...EMPTY_GIT_MEMORY,
      draft: 'fix: typo',
      filter: 'src/',
    });
    // Same references: `useGitSnapshot` and `getState` readers skip the render.
    expect(snapshots.getTask('t1')).toBe(snapshotBefore);
    expect(snapshots.getState()).toBe(mapBefore);
    expect(memoryChanges).toBe(1);
    expect(snapshotChanges).toBe(0);
    expect(taskChanges).toBe(0);

    // A status read never wakes the memory listeners either.
    await snapshots.requestStatus('t1');
    expect(memoryChanges).toBe(1);
    expect(snapshotChanges).toBe(2);
    expect(taskChanges).toBe(2);
  });

  it('forgets memory without waking snapshot readers', async () => {
    const { invoke } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    // A task the user only typed a draft into: no status was ever read.
    snapshots.updateMemory('draft-only', { draft: 'wip' });
    await snapshots.requestStatus('loaded');

    let snapshotChanges = 0;
    let memoryChanges = 0;
    let allChanges = 0;
    snapshots.subscribeSnapshot(() => {
      snapshotChanges += 1;
    });
    snapshots.subscribeMemory(() => {
      memoryChanges += 1;
    });
    snapshots.subscribe(() => {
      allChanges += 1;
    });

    snapshots.forgetTask('draft-only');

    expect(snapshots.getMemory('draft-only')).toEqual(EMPTY_GIT_MEMORY);
    // The memory went away, so memory readers wake; git data did not change.
    expect(memoryChanges).toBe(1);
    expect(snapshotChanges).toBe(0);
    expect(allChanges).toBe(1);

    // A task with a snapshot wakes the snapshot listeners, and forgetting it
    // drops its memory too.
    snapshots.updateMemory('loaded', { draft: 'wip' });
    expect(allChanges).toBe(2);
    snapshots.forgetTask('loaded');
    expect(snapshotChanges).toBe(1);
    expect(memoryChanges).toBe(3);
    expect(allChanges).toBe(3);

    // A task that never existed wakes nobody.
    snapshots.forgetTask('gone');
    expect(allChanges).toBe(3);
  });

  it('wakes only the task that changed', async () => {
    const { invoke } = createInvoke(() => status('main'));
    const snapshots = makeStore(invoke);

    await snapshots.requestStatus('a');
    let forA = 0;
    let forB = 0;
    snapshots.subscribeTask('a', () => {
      forA += 1;
    });
    snapshots.subscribeTask('b', () => {
      forB += 1;
    });

    await snapshots.requestStatus('b');
    expect(forA).toBe(0);
    expect(forB).toBe(2);

    await snapshots.requestStatus('a');
    expect(forA).toBe(2);
    expect(forB).toBe(2);
  });

  it('queues one follow-up read instead of stacking a second in-flight one', async () => {
    vi.useFakeTimers();
    const slow = deferred<GitStatus>();
    let reads = 0;
    const { invoke, calls } = createInvoke(() => {
      reads += 1;
      return reads === 1 ? status('main') : slow.promise;
    });
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);

    // This invalidation starts a read that takes a while.
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);

    // Two more bursts land while it is still in flight: they queue, they do not
    // start a `git status` each on a 61k-file worktree.
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);

    slow.resolve(status('main', ['a.ts']));
    await vi.advanceTimersByTimeAsync(50);
    // Exactly one catch-up read ran once the slow one landed.
    expect(statusCalls(calls)).toHaveLength(3);
    expect(snapshots.getTask('t1')?.stale).toBe(false);
  });

  it('settles overlapping plain and counted reads exactly', async () => {
    vi.useFakeTimers();
    const plain = deferred<GitStatus>();
    const counted = deferred<GitStatus>();
    const followUp = deferred<GitStatus>();
    const queue = [plain.promise, counted.promise, followUp.promise];
    const { invoke, calls } = createInvoke(() => queue.shift() ?? status('main'));
    const snapshots = makeStore(invoke);

    // The shell loads the task cheaply, then the panel joins and upgrades the
    // same task to the counted read: two reads are in flight at once.
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);
    snapshots.retainCounts('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(countedCalls(calls)).toHaveLength(1);

    // A watcher burst while both are in flight queues one follow-up.
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls).length + countedCalls(calls).length).toBe(2);

    // The counted read lands first: the plain one is still in flight, so the
    // queued reload waits for it instead of stacking a third process.
    counted.resolve(status('main', ['a.ts']));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls).length + countedCalls(calls).length).toBe(2);

    // The last read settles and the single follow-up runs, once.
    plain.resolve(status('main', ['a.ts']));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(countedCalls(calls)).toHaveLength(2);

    followUp.resolve(status('main', ['a.ts', 'b.ts']));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls).length + countedCalls(calls).length).toBe(3);
    expect(snapshots.getTask('t1')?.status.data?.files.map((entry) => entry.path)).toEqual([
      'a.ts',
      'b.ts',
    ]);
    expect(snapshots.getTask('t1')?.stale).toBe(false);
  });

  it('does not let a plain read in flight cover the panel counts', async () => {
    vi.useFakeTimers();
    const plain = deferred<GitStatus>();
    const counted = deferred<GitStatus>();
    const fresh = deferred<GitStatus>();
    const queue = [plain.promise, counted.promise, fresh.promise];
    const { invoke, calls } = createInvoke(() => queue.shift() ?? status('main'));
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    snapshots.retainCounts('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(countedCalls(calls)).toHaveLength(1);

    // The counted read lands while the plain one is still out. No counted read
    // is in flight any more, so the counts are not covered.
    counted.resolve(status('main', ['a.ts']));
    await vi.advanceTimersByTimeAsync(0);
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);

    // The invalidation reads again right away instead of queueing behind the
    // plain read, which can never bring the counts.
    expect(countedCalls(calls)).toHaveLength(2);

    // The stale plain answer settles without starting anything else.
    plain.resolve(status('stale', ['a.ts']));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(countedCalls(calls)).toHaveLength(2);

    fresh.resolve(status('main', ['a.ts']));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls).length + countedCalls(calls).length).toBe(3);
    expect(snapshots.getTask('t1')?.status.data?.branch).toBe('main');
  });

  it('does not start a follow-up read after the store was disposed', async () => {
    vi.useFakeTimers();
    const slow = deferred<GitStatus>();
    const { invoke, calls } = createInvoke(() => slow.promise);
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(1);

    snapshots.dispose();
    slow.resolve(status('main'));
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(1);
  });

  it('drops a queued reload when the task went off screen', async () => {
    vi.useFakeTimers();
    const slow = deferred<GitStatus>();
    let reads = 0;
    const { invoke, calls } = createInvoke(() => {
      reads += 1;
      return reads === 1 ? status('main') : slow.promise;
    });
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);

    // The user switches away while the slow read runs: the queued catch-up is
    // deferred, not fired for a task nobody watches.
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    snapshots.release('t1');
    slow.resolve(status('main'));
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);

    // Reading the task again catches up on it.
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(3);
  });

  it('does not refetch a hidden task until it is read again', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);

    // The user switched to task B: a watcher event for A is remembered, not
    // fetched, and A's last snapshot stays readable as stale.
    snapshots.release('a');
    snapshots.invalidate('a');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('a')?.stale).toBe(true);
    expect(snapshots.getTask('a')?.status.data?.branch).toBe('main');

    // Reading A again catches up on the missed reload.
    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('a')?.stale).toBe(false);
  });

  it('keeps a recorded invalidation for a task that was never loaded', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main'));
    const snapshots = makeStore(invoke);

    snapshots.invalidate('a');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(0);
    expect(snapshots.getTask('a')).toBeNull();

    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(1);
  });

  it('keeps reloading while another holder of the same task is mounted', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    // The shell and the panel both read the same task.
    snapshots.retain('t1');
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    // The second holder joins the task; it does not read it again.
    expect(statusCalls(calls)).toHaveLength(1);

    // Collapsing the panel releases one holder, the shell keeps watching.
    snapshots.release('t1');
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('t1')?.stale).toBe(false);
  });

  it('defers reloads only once the last holder released the task', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    snapshots.retain('t1');
    expect(statusCalls(calls)).toHaveLength(1);

    // A balanced pair of releases leaves the task on screen.
    snapshots.release('t1');
    snapshots.release('t1');
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('t1')?.stale).toBe(true);

    // Reading the task again catches up on the coalesced reload.
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);

    // An unbalanced release of a task nobody holds is harmless.
    snapshots.release('gone');
    expect(statusCalls(calls)).toHaveLength(2);
  });

  it('retries the branch slice after its first read failed', async () => {
    vi.useFakeTimers();
    let failing = true;
    let current = 'main';
    const { invoke, calls } = createInvoke((method) => {
      if (method !== 'git.branches') return status(current);
      if (failing) throw new Error('branches down');
      return branches(current);
    });
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    await snapshots.requestBranches('t1');
    expect(snapshots.getTask('t1')?.branches.data).toBeNull();
    expect(snapshots.getTask('t1')?.branches.error).toBe('branches down');

    // The list was asked for and failed: the next invalidation retries it
    // instead of leaving the head on an error until the panel is remounted.
    failing = false;
    current = 'external-branch';
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);

    expect(branchCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('t1')?.branches.error).toBeNull();
    expect(snapshots.getTask('t1')?.branches.data?.current).toBe('external-branch');
  });

  it('never asks for counts when no holder needs them', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    await snapshots.requestStatus('t1');

    expect(statusCalls(calls)).toHaveLength(3);
    expect(countedCalls(calls)).toHaveLength(0);
  });

  it('upgrades the snapshot to the counted read while the panel holds it', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(countedCalls(calls)).toHaveLength(0);

    // The panel mounts: the plain snapshot already on screen is read again with
    // its counts instead of waiting for the next watcher event.
    snapshots.retainCounts('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(countedCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.additions).toBe(1);

    // A watcher event reloads through the counted read too.
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(countedCalls(calls)).toHaveLength(2);
    expect(statusCalls(calls)).toHaveLength(1);

    // The panel unmounts: the next reload is the cheap single-process read.
    snapshots.releaseCounts('t1');
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(countedCalls(calls)).toHaveLength(2);
    expect(statusCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('t1')?.stale).toBe(false);
  });

  it('counts the panel once per holder, not once per retain', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    snapshots.retainCounts('t1');
    snapshots.retainCounts('t1');
    await vi.advanceTimersByTimeAsync(0);
    // The first holder upgraded the read; the second only raised the count.
    expect(countedCalls(calls)).toHaveLength(1);

    snapshots.releaseCounts('t1');
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);
    expect(countedCalls(calls)).toHaveLength(2);

    // An unbalanced release of a task nobody counts is harmless.
    snapshots.releaseCounts('gone');
    expect(countedCalls(calls)).toHaveLength(2);
  });

  it('reads the counted status once when the first holder also claims the counts', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    // The panel is the first holder of a newly selected task: visibility and
    // counts are claimed together, so no plain read is ever spawned.
    snapshots.retain('t1', { counts: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(countedCalls(calls)).toHaveLength(1);
    expect(statusCalls(calls)).toHaveLength(0);
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.additions).toBe(1);
  });

  it('keeps one counted read when a plain holder joins the same commit', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    // Same React commit: the panel claims counts first, the shell joins plain.
    snapshots.retain('t1', { counts: true });
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);

    expect(countedCalls(calls)).toHaveLength(1);
    expect(statusCalls(calls)).toHaveLength(0);
  });

  it('drops the counts claim of a released holder while a plain holder remains', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('t1', { counts: true });
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(countedCalls(calls)).toHaveLength(1);

    // The panel unmounts but the shell still watches the task.
    snapshots.release('t1', { counts: true });
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(50);

    expect(countedCalls(calls)).toHaveLength(1);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('t1')?.stale).toBe(false);
  });

  it('upgrades the read when counts join an already held task', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(countedCalls(calls)).toHaveLength(0);

    snapshots.retain('t1', { counts: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(countedCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.additions).toBe(1);
  });

  it('upgrades a background snapshot when the panel claims counts as the first holder', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke((method) => {
      const answer = status('main', ['a.ts']);
      // A plain read leaves the counters empty, as `git.status` does.
      if (method === 'git.status') {
        const entry = answer.files[0]!;
        entry.additions = null;
        entry.deletions = null;
        entry.unstagedAdditions = null;
        entry.unstagedDeletions = null;
      }
      return answer;
    });
    const snapshots = makeStore(invoke);

    // A sidebar card reads the task cheaply before it is selected.
    snapshots.setBackgroundTasks(['t1']);
    snapshots.invalidate('t1');
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS + 50);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(countedCalls(calls)).toHaveLength(0);
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.additions).toBeNull();

    // The panel opens on that task: its counts claim must not trust the cheap
    // snapshot that is already on screen.
    snapshots.retain('t1', { counts: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(countedCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('t1')?.status.data?.files[0]?.additions).toBe(1);
  });

  it('forgets the counts holder together with the task', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('t1');
    snapshots.retainCounts('t1');
    await vi.advanceTimersByTimeAsync(0);
    expect(countedCalls(calls)).toHaveLength(1);

    snapshots.forgetTask('t1');
    snapshots.retain('t1');
    await vi.advanceTimersByTimeAsync(0);

    expect(countedCalls(calls)).toHaveLength(1);
    expect(statusCalls(calls)).toHaveLength(2);
  });

  it('refreshes a listed card in the background after the debounce', async () => {
    vi.useFakeTimers();
    let current = 'main';
    const { invoke, calls } = createInvoke((method) =>
      method === 'git.branches' ? branches(current) : status(current, ['a.ts']),
    );
    const snapshots = makeStore(invoke);

    // The card was read once, then the user moved to another workspace.
    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(0);
    await snapshots.requestBranches('a');
    snapshots.release('a');
    expect(statusCalls(calls)).toHaveLength(1);
    expect(branchCalls(calls)).toHaveLength(1);

    snapshots.setBackgroundTasks(['a']);
    current = 'pushed-branch';
    snapshots.invalidate('a');
    await vi.advanceTimersByTimeAsync(50);
    // The foreground window found the card hidden: nothing was fetched yet.
    expect(statusCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('a')?.stale).toBe(true);

    // The background window is slower and cheap: status only, no counts.
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    expect(statusCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('a')?.status.data?.branch).toBe('pushed-branch');
    expect(snapshots.getTask('a')?.stale).toBe(false);
    expect(countedCalls(calls)).toHaveLength(0);
    expect(branchCalls(calls)).toHaveLength(1);

    // The branch list stayed pending, so reading the card catches it up.
    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(50);
    expect(branchCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('a')?.branches.data?.current).toBe('pushed-branch');
  });

  it('leaves a card that the list does not show to the foreground read', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(0);
    snapshots.release('a');

    // No `setBackgroundTasks`: the watcher event is only remembered, however
    // long the store waits.
    snapshots.invalidate('a');
    await vi.advanceTimersByTimeAsync(50 + BACKGROUND_RELOAD_DEBOUNCE_MS * 2);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('a')?.stale).toBe(true);

    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('a')?.stale).toBe(false);
  });

  it('runs at most two background reads at a time and drains the rest', async () => {
    vi.useFakeTimers();
    const reads = new Map<string, Deferred<GitStatus>>();
    const { invoke, calls } = createInvoke((_method, params) => {
      const taskId = String(params.taskId);
      const read = deferred<GitStatus>();
      reads.set(taskId, read);
      return read.promise;
    });
    const snapshots = makeStore(invoke);
    const ids = ['a', 'b', 'c', 'd', 'e'];

    snapshots.setBackgroundTasks(ids);
    for (const taskId of ids) snapshots.invalidate(taskId);
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);

    // The burst is one read per card, but only two run at once.
    expect(statusCalls(calls).map((call) => call.params.taskId)).toEqual(['a', 'b']);
    expect(statusCalls(calls)).toHaveLength(BACKGROUND_CONCURRENCY);

    // Every answer frees one slot and the next card follows it.
    reads.get('a')?.resolve(status('main'));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls).map((call) => call.params.taskId)).toEqual(['a', 'b', 'c']);

    reads.get('b')?.resolve(status('main'));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls).map((call) => call.params.taskId)).toEqual(['a', 'b', 'c', 'd']);

    reads.get('c')?.resolve(status('main'));
    await vi.advanceTimersByTimeAsync(0);
    reads.get('d')?.resolve(status('main'));
    await vi.advanceTimersByTimeAsync(0);
    reads.get('e')?.resolve(status('main'));
    await vi.advanceTimersByTimeAsync(0);

    expect(statusCalls(calls)).toHaveLength(5);
    for (const taskId of ids) expect(snapshots.getTask(taskId)?.stale).toBe(false);
  });

  it('catches up a card that was invalidated before it entered the list', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(0);
    snapshots.release('a');
    snapshots.invalidate('a');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('a')?.stale).toBe(true);

    // The card is scrolled into the list only now; its waiting reload is taken
    // by the background queue instead of waiting for a click.
    snapshots.setBackgroundTasks(['a']);
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    expect(statusCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('a')?.stale).toBe(false);

    // A card with nothing pending is not read just because it is listed.
    snapshots.setBackgroundTasks(['a', 'b']);
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    expect(statusCalls(calls)).toHaveLength(2);
  });

  it('drops a card that leaves the list from the background queue', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main'));
    const snapshots = makeStore(invoke);

    snapshots.setBackgroundTasks(['a']);
    snapshots.scheduleBackgroundRefresh(['a']);
    // The list closes before the debounce closes.
    snapshots.setBackgroundTasks([]);
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    expect(statusCalls(calls)).toHaveLength(0);
  });

  it('refreshes on request through the same queue and stops on dispose', async () => {
    vi.useFakeTimers();
    const reads = new Map<string, Deferred<GitStatus>>();
    const { invoke, calls } = createInvoke((_method, params) => {
      const taskId = String(params.taskId);
      const read = deferred<GitStatus>();
      reads.set(taskId, read);
      return read.promise;
    });
    const snapshots = makeStore(invoke);

    // `f` is the focused workspace: the foreground read already owns it.
    snapshots.retain('f');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls).map((call) => call.params.taskId)).toEqual(['f']);

    snapshots.setBackgroundTasks(['a', 'b', 'c', 'f']);
    snapshots.scheduleBackgroundRefresh(['a', 'b', 'c', 'f']);
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    // The focused card is skipped and the concurrency limit still holds.
    expect(statusCalls(calls).map((call) => call.params.taskId)).toEqual(['f', 'a', 'b']);

    // A card with a read in flight is not read a second time.
    snapshots.scheduleBackgroundRefresh(['a']);
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    expect(statusCalls(calls)).toHaveLength(3);

    reads.get('a')?.resolve(status('main'));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls).map((call) => call.params.taskId)).toEqual(['f', 'a', 'b', 'c']);

    // Disposing drops the queue and its timer for good.
    snapshots.scheduleBackgroundRefresh(['a', 'b', 'c']);
    snapshots.dispose();
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS * 2);
    expect(statusCalls(calls)).toHaveLength(4);
  });

  it('forgets a card before the background queue reaches it', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main'));
    const snapshots = makeStore(invoke);

    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(0);
    snapshots.release('a');

    snapshots.setBackgroundTasks(['a']);
    snapshots.invalidate('a');
    snapshots.scheduleBackgroundRefresh(['a']);
    // The workspace is deleted while its refresh is still waiting.
    snapshots.forgetTask('a');

    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    expect(statusCalls(calls)).toHaveLength(1);
    expect(snapshots.getTask('a')).toBeNull();
  });

  it('takes the background debounce from its deps', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main'));
    const snapshots = createGitSnapshotStore({ invoke, backgroundReloadDebounceMs: 20 });
    store = snapshots;

    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(0);
    snapshots.release('a');
    snapshots.setBackgroundTasks(['a']);
    snapshots.invalidate('a');
    await vi.advanceTimersByTimeAsync(50 + 20);
    expect(statusCalls(calls)).toHaveLength(2);
  });

  it('queues one background catch-up for an invalidation during a background read', async () => {
    vi.useFakeTimers();
    const pendingReads: Deferred<GitStatus>[] = [];
    const { invoke, calls } = createInvoke(() => {
      const read = deferred<GitStatus>();
      pendingReads.push(read);
      return read.promise;
    });
    const snapshots = makeStore(invoke);

    // The card is loaded, then the user moves to another workspace.
    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(0);
    snapshots.release('a');
    pendingReads[0]?.resolve(status('main'));
    await vi.advanceTimersByTimeAsync(0);

    snapshots.setBackgroundTasks(['a']);
    snapshots.invalidate('a');
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    expect(statusCalls(calls)).toHaveLength(2);

    // A second watcher event lands while that background read is still out:
    // the follow-up must not be lost with the read that answers it.
    snapshots.invalidate('a');
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    expect(statusCalls(calls)).toHaveLength(2);

    pendingReads[1]?.resolve(status('pushed'));
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);

    // The queued follow-up ran once, on its own, after the read it waited for.
    expect(statusCalls(calls)).toHaveLength(3);
    pendingReads[2]?.resolve(status('pushed'));
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    expect(statusCalls(calls)).toHaveLength(3);
    expect(snapshots.getTask('a')?.status.data?.branch).toBe('pushed');
    expect(snapshots.getTask('a')?.stale).toBe(false);
  });

  it('catches up a card released between the invalidation and the flush', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);

    // The event lands while the card is still focused, and the user leaves
    // before the 50 ms flush opens: the background queue takes it from there.
    snapshots.setBackgroundTasks(['a']);
    snapshots.invalidate('a');
    snapshots.release('a');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    expect(statusCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('a')?.stale).toBe(false);
  });

  it('starts no further background read when a queued card answers after dispose', async () => {
    vi.useFakeTimers();
    const pendingReads: Deferred<GitStatus>[] = [];
    const { invoke, calls } = createInvoke(() => {
      const read = deferred<GitStatus>();
      pendingReads.push(read);
      return read.promise;
    });
    const snapshots = makeStore(invoke);

    snapshots.setBackgroundTasks(['a', 'b', 'c']);
    for (const taskId of ['a', 'b', 'c']) snapshots.invalidate(taskId);
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    // Two reads fill the cap; the third card waits for a free slot.
    expect(statusCalls(calls)).toHaveLength(BACKGROUND_CONCURRENCY);

    snapshots.dispose();
    for (const read of pendingReads) read.resolve(status('main'));
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS * 2);
    expect(statusCalls(calls)).toHaveLength(BACKGROUND_CONCURRENCY);
  });

  /**
   * A status read inside a workspace that is being removed keeps the folder
   * handle on Windows, so the removal fails with `EBUSY`. The store must stop
   * polling the task and drop what it held, without touching other tasks.
   */
  it('stops polling a task whose removal is in flight and keeps the others', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    snapshots.retain('a');
    snapshots.retain('b');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(2);

    snapshots.setRemovingTasks(['a']);
    // The workspace is going away: its snapshot is dropped, not kept stale.
    expect(snapshots.getTask('a')).toBeNull();

    // Every polling path stays away from it: the watcher event, the periodic
    // background fallback, the list of cards and an explicit read.
    snapshots.setBackgroundTasks(['a']);
    snapshots.invalidate('a');
    snapshots.scheduleBackgroundRefresh(['a']);
    await snapshots.requestStatus('a');
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(BACKGROUND_RELOAD_DEBOUNCE_MS);
    expect(statusCalls(calls)).toHaveLength(2);

    // A task that is not being removed still reloads as before.
    snapshots.invalidate('b');
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(3);
    expect(snapshots.getTask('b')?.status.data?.branch).toBe('main');
  });

  it('keeps the card view stable while a read is loading', async () => {
    const first = status('main', ['a.ts']);
    const second = status('main', ['a.ts', 'b.ts']);
    const pending = deferred<GitStatus>();
    let reads = 0;
    const { invoke } = createInvoke(() => {
      reads += 1;
      return reads === 1 ? first : pending.promise;
    });
    const snapshots = makeStore(invoke);

    // Nothing was read yet: the card view is empty.
    expect(snapshots.getCards()).toEqual({});

    await snapshots.requestStatus('t1');
    const before = snapshots.getCards();
    expect(before['t1']?.data).toBe(first);

    // A second read starts: the snapshot now says `loading`, the card view does not.
    const loading = snapshots.requestStatus('t1');
    expect(snapshots.getTask('t1')?.status.loading).toBe(true);
    expect(snapshots.getCards()).toBe(before);

    pending.resolve(second);
    await loading;
    expect(snapshots.getCards()).not.toBe(before);
    expect(snapshots.getCards()['t1']?.data).toBe(second);
  });

  it('wakes card listeners only when data, error or stale changes', async () => {
    let answer = status('main', ['a.ts']);
    const { invoke } = createInvoke(() => answer);
    const snapshots = makeStore(invoke);

    await snapshots.requestStatus('t1');
    let changes = 0;
    snapshots.subscribeCards(() => {
      changes += 1;
    });

    // Branches, the log and memory are outside the card view.
    await snapshots.requestBranches('t1');
    await snapshots.requestLog('t1');
    snapshots.updateMemory('t1', { draft: 'wip' });
    expect(changes).toBe(0);

    // An invalidation only marks the snapshot stale, and `stale` is part of the
    // card view, so it wakes the card listeners exactly once.
    snapshots.invalidate('t1');
    expect(changes).toBe(1);
    expect(snapshots.getCards()['t1']?.stale).toBe(true);

    // The read starts with a `loading` flip (no card change) and lands with the
    // same status object: only `stale` going back to false is a card change.
    await snapshots.requestStatus('t1');
    expect(changes).toBe(2);
    expect(snapshots.getCards()['t1']?.stale).toBe(false);
    expect(snapshots.getCards()['t1']?.data).toBe(answer);

    // A new status object notifies again.
    const next = status('main', ['a.ts', 'c.ts']);
    answer = next;
    await snapshots.requestStatus('t1');
    expect(changes).toBe(3);
    expect(snapshots.getCards()['t1']?.data).toBe(next);
  });

  it('keeps the card view when an answer reads the same as the one before it', async () => {
    // Every read answers with a fresh object, as the main process does.
    let paths = ['a.ts'];
    const { invoke } = createInvoke(() => status('main', paths));
    const snapshots = makeStore(invoke);

    await snapshots.requestStatus('t1');
    const before = snapshots.getCards();
    let changes = 0;
    snapshots.subscribeCards(() => {
      changes += 1;
    });

    await snapshots.requestStatus('t1');
    expect(changes).toBe(0);
    expect(snapshots.getCards()).toBe(before);
    // The snapshot itself still carries the newest answer.
    expect(snapshots.getTask('t1')?.status.data).not.toBe(before['t1']?.data);

    // One more changed path is a real change.
    paths = ['a.ts', 'b.ts'];
    await snapshots.requestStatus('t1');
    expect(changes).toBe(1);
  });

  it('drops a forgotten task from the card view', async () => {
    const { invoke } = createInvoke(() => status('main', ['a.ts']));
    const snapshots = makeStore(invoke);

    await snapshots.requestStatus('t1');
    let changes = 0;
    snapshots.subscribeCards(() => {
      changes += 1;
    });

    snapshots.forgetTask('t1');
    expect(snapshots.getCards()['t1']).toBeUndefined();
    expect(changes).toBe(1);
  });

  it('reloads a task whose removal failed and the workspace stayed', async () => {
    vi.useFakeTimers();
    const { invoke, calls } = createInvoke(() => status('main'));
    const snapshots = makeStore(invoke);

    snapshots.retain('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls(calls)).toHaveLength(1);

    snapshots.setRemovingTasks(['a']);
    expect(snapshots.getTask('a')).toBeNull();

    // The removal threw and the task stayed: the flag is lifted and the next
    // read brings the snapshot back.
    snapshots.setRemovingTasks([]);
    await vi.advanceTimersByTimeAsync(50);
    expect(statusCalls(calls)).toHaveLength(2);
    expect(snapshots.getTask('a')?.status.data?.branch).toBe('main');
  });
});
