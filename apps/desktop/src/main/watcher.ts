import { subscribe, type AsyncSubscription } from '@parcel/watcher';
import { gitDir } from '@nest/core';
import type { NestEvent, Task } from '@nest/shared';

/** File events arrive in bursts; one refresh per burst is enough. */
const DEBOUNCE_MS = 350;

/**
 * Bulk operations (`git checkout`, `npm install`, extracting an archive) keep a
 * huge repository churning for seconds. Reloading status every `DEBOUNCE_MS`
 * while that happens queues refreshes that each take longer than the window, so
 * a large burst waits for a longer settle instead.
 */
const LARGE_BURST_DEBOUNCE_MS = 1200;

/** At or above this many events in one window, the refresh is a bulk reload. */
const LARGE_BURST_EVENTS = 100;

/**
 * The workspace watch only reports working-tree files: git bookkeeping lives in
 * the repository's git dir, which is watched separately (some of it shared by
 * every worktree of the project).
 *
 * Build, cache and dependency directories produce tens of thousands of events
 * on Windows even when they are gitignored, so they are pruned here instead of
 * reaching the debounce at all.
 */
const WORKSPACE_IGNORE = [
  '**/node_modules/**',
  '**/.git/**',
  '**/.next/**',
  '**/.nuxt/**',
  '**/.venv/**',
  '**/__pycache__/**',
  '**/.cache/**',
  '**/target/debug/**',
  '**/target/release/**',
];

/** Object and log churn does not change what the UI shows. */
const GIT_DIR_IGNORE = [
  '**/objects/**',
  '**/logs/**',
  '**/lfs/**',
  '**/*.lock',
  '**/fsmonitor--daemon/**',
  '**/worktrees/*/logs/**',
];

/**
 * Entries directly below the git dir whose churn never changes the UI. Only the
 * first segment counts: a branch named `refs/heads/logs` is a real change.
 */
const GIT_DIR_NOISE_SEGMENTS = ['objects', 'logs', 'lfs', 'fsmonitor--daemon'];

/** `C:/repo/.git` style paths start with a drive letter, POSIX ones with `/`. */
function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[a-zA-Z]:\//.test(path);
}

/** The part of `path` below `root`, or null when it is not inside it. */
function pathBelowRoot(path: string, root: string): string | null {
  const lowerPath = path.toLowerCase();
  const lowerRoot = root.toLowerCase();
  if (lowerPath === lowerRoot) return '';
  if (lowerRoot && lowerPath.startsWith(`${lowerRoot}/`)) return path.slice(root.length + 1);
  return null;
}

/** Whether a path below the git dir is bookkeeping churn the UI never shows. */
function isNoiseBelowGitDir(relative: string): boolean {
  const segments = relative
    .split('/')
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  const [first] = segments;
  if (!first) return false;
  if (GIT_DIR_NOISE_SEGMENTS.includes(first)) return true;
  // Per-worktree logs: `worktrees/<name>/logs/HEAD`.
  return first === 'worktrees' && segments[2] === 'logs';
}

/**
 * Defense in depth for the `GIT_DIR_IGNORE` globs: `@parcel/watcher` matches
 * them itself, but its behaviour differs per platform (Windows reports
 * backslash paths), so the callback filters the noise a second time. Both
 * separators are accepted, and a relative path counts as relative to the git
 * dir.
 */
export function isIgnoredGitDirEvent(eventPath: string, gitDirPath: string): boolean {
  if (!eventPath) return false;
  const normalizedPath = eventPath.replace(/\\/g, '/');
  if (normalizedPath.endsWith('.lock')) return true;

  const root = gitDirPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const relative = isAbsolutePath(normalizedPath)
    ? pathBelowRoot(normalizedPath, root)
    : normalizedPath;
  if (relative === null) return false;

  return isNoiseBelowGitDir(relative);
}

export interface WorkspaceWatcherOptions {
  /** Settle window for an ordinary edit or a small burst of events. */
  debounceMs?: number;
  /** Settle window once a burst is large enough to be a bulk operation. */
  largeBurstDebounceMs?: number;
  /** Event count, in one window, at which the longer window takes over. */
  largeBurstThreshold?: number;
}

interface Target {
  dir: string;
  taskIds: string[];
  subscription: AsyncSubscription | null;
}

interface DesiredTarget {
  dir: string;
  taskIds: string[];
}

/**
 * Watches task workspaces and their repositories, emitting `git:changed` when
 * something on disk moves. git itself stays the source of truth: an event only
 * tells the renderer to re-read status and diff.
 */
export class WorkspaceWatcher {
  private readonly targets = new Map<string, Target>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly pendingEventCounts = new Map<string, number>();
  private readonly gitDirs = new Map<string, Promise<string | null>>();
  private readonly debounceMs: number;
  private readonly largeBurstDebounceMs: number;
  private readonly largeBurstThreshold: number;
  private pending: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly emit: (event: NestEvent) => void,
    options: WorkspaceWatcherOptions = {},
  ) {
    this.debounceMs = options.debounceMs ?? DEBOUNCE_MS;
    this.largeBurstDebounceMs = options.largeBurstDebounceMs ?? LARGE_BURST_DEBOUNCE_MS;
    this.largeBurstThreshold = options.largeBurstThreshold ?? LARGE_BURST_EVENTS;
  }

  /** Reconciles the watched set with the current tasks; safe to call often. */
  sync(tasks: Task[]): Promise<void> {
    this.pending = this.pending.then(() => this.reconcile(tasks)).catch(() => {});
    return this.pending;
  }

  /**
   * Releases the filesystem watch on one workspace before its directory is
   * removed. On Windows, `@parcel/watcher` holds a directory handle that causes
   * `git worktree remove` to fail with `Permission denied` unless unsubscribed
   * first.
   */
  unwatchTask(taskId: string): Promise<void> {
    this.pending = this.pending.then(() => this.dropWorkspace(taskId)).catch(() => {});
    return this.pending;
  }

  private async dropWorkspace(taskId: string): Promise<void> {
    const timer = this.timers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(taskId);
    }
    this.pendingEventCounts.delete(taskId);
    const key = `workspace:${taskId}`;
    const target = this.targets.get(key);
    if (!target) return;
    this.targets.delete(key);
    await target.subscription?.unsubscribe().catch(() => {});
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pendingEventCounts.clear();
    const targets = [...this.targets.values()];
    this.targets.clear();
    this.gitDirs.clear();
    await Promise.all(targets.map((target) => target.subscription?.unsubscribe().catch(() => {})));
  }

  private async reconcile(tasks: Task[]): Promise<void> {
    if (this.closed) return;

    const desired = new Map<string, DesiredTarget>();
    for (const task of tasks) {
      desired.set(`workspace:${task.id}`, {
        dir: task.workspacePath,
        taskIds: [task.id],
      });
    }

    // One watch on the shared git dir covers the checkout and every linked
    // worktree: refs, HEAD and each worktree's index all live below it.
    const byProject = new Map<string, Task[]>();
    for (const task of tasks) {
      const list = byProject.get(task.projectId) ?? [];
      list.push(task);
      byProject.set(task.projectId, list);
    }
    const activeRepos = new Set<string>();
    await Promise.all(
      [...byProject].map(async ([projectId, projectTasks]) => {
        const repoPath = projectTasks.find((task) => task.kind === 'checkout')?.workspacePath;
        if (!repoPath) return;
        activeRepos.add(repoPath);
        const resolved = await this.gitDirFor(repoPath);
        if (!resolved) return;
        desired.set(`git:${projectId}`, {
          dir: resolved,
          taskIds: projectTasks.map((task) => task.id),
        });
      }),
    );

    // A removed project would otherwise keep its resolved git dir forever; a
    // project re-added at the same path must resolve again instead of reusing
    // a stale entry.
    for (const repoPath of [...this.gitDirs.keys()]) {
      if (!activeRepos.has(repoPath)) this.gitDirs.delete(repoPath);
    }

    for (const [key, target] of [...this.targets]) {
      const next = desired.get(key);
      if (next && next.dir === target.dir) {
        target.taskIds = next.taskIds;
        desired.delete(key);
        continue;
      }
      this.targets.delete(key);
      await target.subscription?.unsubscribe().catch(() => {});
    }

    for (const [key, target] of desired) {
      if (this.closed) return;
      const isGitDir = key.startsWith('git:');
      const entry: Target = { dir: target.dir, taskIds: target.taskIds, subscription: null };
      let subscription: AsyncSubscription;
      try {
        subscription = await subscribe(
          target.dir,
          (error, events) => {
            if (error || this.closed || events.length === 0) return;
            // Only events that change what the UI shows count towards a burst:
            // a hundred object writes plus one `HEAD` update is a single edit.
            const relevantCount = isGitDir
              ? events.filter((event) => !isIgnoredGitDirEvent(event.path, entry.dir)).length
              : events.length;
            if (relevantCount === 0) return;
            for (const taskId of entry.taskIds) this.schedule(taskId, relevantCount);
          },
          { ignore: isGitDir ? GIT_DIR_IGNORE : WORKSPACE_IGNORE },
        );
      } catch {
        // A worktree can be removed between listing and watching; the next
        // sync drops it (or retries once its directory exists again).
        continue;
      }
      if (this.closed) {
        await subscription.unsubscribe().catch(() => {});
        return;
      }
      entry.subscription = subscription;
      this.targets.set(key, entry);
    }
  }

  /**
   * Coalesces the events of one task into a single `git:changed`. A burst keeps
   * resetting the timer, so a bulk operation emits once it goes quiet instead
   * of on every lull in the middle of it.
   */
  private schedule(taskId: string, eventCount = 1): void {
    const pendingEvents = (this.pendingEventCounts.get(taskId) ?? 0) + eventCount;
    this.pendingEventCounts.set(taskId, pendingEvents);

    const existing = this.timers.get(taskId);
    if (existing) clearTimeout(existing);

    const delay =
      pendingEvents >= this.largeBurstThreshold ? this.largeBurstDebounceMs : this.debounceMs;
    const timer = setTimeout(() => {
      this.timers.delete(taskId);
      this.pendingEventCounts.delete(taskId);
      this.emit({ type: 'git:changed', taskId });
    }, delay);
    timer.unref?.();
    this.timers.set(taskId, timer);
  }

  private gitDirFor(repoPath: string): Promise<string | null> {
    const cached = this.gitDirs.get(repoPath);
    if (cached) return cached;
    const resolved = gitDir(repoPath);
    this.gitDirs.set(repoPath, resolved);
    return resolved;
  }
}
