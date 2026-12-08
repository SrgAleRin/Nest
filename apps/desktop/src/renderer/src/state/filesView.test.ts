import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceFiles } from '@nest/shared';
import { createFilesViewStore, filesViewActions, filesViewStore } from './filesView';

describe('files view store', () => {
  it('starts on the working tree of every task', () => {
    const store = createFilesViewStore();
    expect(store.getInspectedRef('task-a')).toBeNull();
    expect(store.getInspectedRef(null)).toBeNull();
  });

  it('keeps the inspected revision per task', () => {
    const store = createFilesViewStore();
    store.setInspectedRef('task-a', 'origin/main');
    store.setInspectedRef('task-b', 'feat/other');
    expect(store.getInspectedRef('task-a')).toBe('origin/main');
    expect(store.getInspectedRef('task-b')).toBe('feat/other');
    expect(store.getInspectedRef('task-c')).toBeNull();

    store.setInspectedRef('task-a', 'release/1.2');
    expect(store.getInspectedRef('task-a')).toBe('release/1.2');
    expect(store.getInspectedRef('task-b')).toBe('feat/other');
  });

  it('resets one task to the working tree with a null ref', () => {
    const store = createFilesViewStore();
    store.setInspectedRef('task-a', 'origin/main');
    store.setInspectedRef('task-a', null);
    expect(store.getInspectedRef('task-a')).toBeNull();
  });

  it('notifies only when the value of a task changes', () => {
    const store = createFilesViewStore();
    const listener = vi.fn();
    store.subscribe(listener);

    store.setInspectedRef('task-a', 'origin/main');
    expect(listener).toHaveBeenCalledTimes(1);

    store.setInspectedRef('task-a', 'origin/main');
    expect(listener).toHaveBeenCalledTimes(1);

    store.setInspectedRef('task-a', null);
    expect(listener).toHaveBeenCalledTimes(2);

    // Already on the working tree: nothing to tell.
    store.setInspectedRef('task-a', null);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('forgets a task without touching its neighbours', () => {
    const store = createFilesViewStore();
    store.setInspectedRef('task-a', 'origin/main');
    store.setInspectedRef('task-b', 'origin/dev');
    const listener = vi.fn();
    store.subscribe(listener);

    store.clear('task-a');
    expect(store.getInspectedRef('task-a')).toBeNull();
    expect(store.getInspectedRef('task-b')).toBe('origin/dev');
    expect(listener).toHaveBeenCalledTimes(1);

    store.clear('task-a');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('exposes the shared instance through the actions', () => {
    filesViewActions.setInspectedRef('task-shared', 'origin/main');
    expect(filesViewStore.getInspectedRef('task-shared')).toBe('origin/main');
    filesViewActions.clear('task-shared');
    expect(filesViewStore.getInspectedRef('task-shared')).toBeNull();
  });

  it('tracks and consumes file reveal requests while updating the inspected ref', () => {
    const store = createFilesViewStore();
    const listener = vi.fn();
    store.subscribe(listener);

    store.setInspectedRef('task-a', 'origin/main');
    store.revealFile('task-a', 'src/index.ts', null);
    expect(store.getInspectedRef('task-a')).toBeNull();
    const first = store.getRevealRequest('task-a');
    expect(first).toEqual({ nonce: 1, path: 'src/index.ts', ref: null });

    // Revealing the same file again produces a new nonce.
    store.revealFile('task-a', 'src/index.ts', 'abc123');
    expect(store.getInspectedRef('task-a')).toBe('abc123');
    const second = store.getRevealRequest('task-a');
    expect(second).toEqual({ nonce: 2, path: 'src/index.ts', ref: 'abc123' });

    // Stale consume is ignored; matching consume clears the request.
    store.consumeReveal('task-a', 1);
    expect(store.getRevealRequest('task-a')).toEqual(second);
    store.consumeReveal('task-a', 2);
    expect(store.getRevealRequest('task-a')).toBeNull();

    // Clearing the task drops any pending reveal too.
    store.revealFile('task-a', 'README.md');
    expect(store.getRevealRequest('task-a')).not.toBeNull();
    store.clear('task-a');
    expect(store.getRevealRequest('task-a')).toBeNull();
    expect(listener).toHaveBeenCalled();
  });
});

describe('files view listing cache', () => {
  function listing(...paths: string[]): WorkspaceFiles {
    return { files: paths.map((path) => ({ path })), truncated: false };
  }

  it('starts empty and answers a miss with null', () => {
    const store = createFilesViewStore();
    expect(store.getCachedListing('task-a', null)).toBeNull();
    expect(store.getCachedListing('task-a', 'origin/main')).toBeNull();
    // There is no listing to look up without a task.
    expect(store.getCachedListing(null, null)).toBeNull();
    expect(store.getCachedListing(null, 'origin/main')).toBeNull();
  });

  it('returns the listing it was given, per task and per revision', () => {
    const store = createFilesViewStore();
    const worktree = listing('src/index.ts', 'README.md');
    const branch = listing('src/index.ts');

    store.setCachedListing('task-a', null, worktree);
    store.setCachedListing('task-a', 'origin/main', branch);

    expect(store.getCachedListing('task-a', null)).toBe(worktree);
    expect(store.getCachedListing('task-a', 'origin/main')).toBe(branch);
    expect(store.getCachedListing('task-a', 'origin/dev')).toBeNull();
    // Another task at the same revision has its own entry.
    expect(store.getCachedListing('task-b', null)).toBeNull();
  });

  it('replaces the entry of the same key', () => {
    const store = createFilesViewStore();
    const first = listing('a.ts');
    const second = listing('a.ts', 'b.ts');

    store.setCachedListing('task-a', null, first);
    store.setCachedListing('task-a', null, second);
    expect(store.getCachedListing('task-a', null)).toBe(second);
  });

  it('evicts the least recently used listing past its bound', () => {
    const store = createFilesViewStore();
    // 24 entries fit; the 25th pushes the oldest one out.
    for (let index = 0; index < 24; index += 1) {
      store.setCachedListing('task-a', `ref-${index}`, listing(`file-${index}.ts`));
    }

    store.setCachedListing('task-a', 'ref-24', listing('file-24.ts'));
    expect(store.getCachedListing('task-a', 'ref-0')).toBeNull();
    expect(store.getCachedListing('task-a', 'ref-24')).not.toBeNull();
    expect(store.getCachedListing('task-a', 'ref-23')).not.toBeNull();
  });

  it('counts a read as use, so a revisited listing survives the next insert', () => {
    const store = createFilesViewStore();
    for (let index = 0; index < 24; index += 1) {
      store.setCachedListing('task-a', `ref-${index}`, listing(`file-${index}.ts`));
    }

    // Touching the oldest entry makes `ref-1` the eviction candidate.
    expect(store.getCachedListing('task-a', 'ref-0')).not.toBeNull();
    store.setCachedListing('task-a', 'ref-24', listing('file-24.ts'));

    expect(store.getCachedListing('task-a', 'ref-0')).not.toBeNull();
    expect(store.getCachedListing('task-a', 'ref-1')).toBeNull();
  });

  it('drops every listing of a cleared task and keeps its neighbours', () => {
    const store = createFilesViewStore();
    store.setCachedListing('task-a', null, listing('a.ts'));
    store.setCachedListing('task-a', 'origin/main', listing('b.ts'));
    store.setCachedListing('task-b', null, listing('c.ts'));

    store.clear('task-a');
    expect(store.getCachedListing('task-a', null)).toBeNull();
    expect(store.getCachedListing('task-a', 'origin/main')).toBeNull();
    expect(store.getCachedListing('task-b', null)).not.toBeNull();

    // A second clear has nothing left to do.
    store.clear('task-a');
    expect(store.getCachedListing('task-b', null)).not.toBeNull();
  });

  it('exposes the cache through the shared actions', () => {
    const data = listing('src/index.ts');
    filesViewActions.setCachedListing('task-cached', 'origin/main', data);
    expect(filesViewStore.getCachedListing('task-cached', 'origin/main')).toBe(data);
    expect(filesViewActions.getCachedListing('task-cached', 'origin/main')).toBe(data);

    filesViewActions.clear('task-cached');
    expect(filesViewStore.getCachedListing('task-cached', 'origin/main')).toBeNull();
  });
});
