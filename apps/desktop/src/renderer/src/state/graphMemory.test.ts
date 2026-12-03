import { describe, expect, it } from 'vitest';
import type { GitCommit } from '@nest/shared';
import {
  EMPTY_GRAPH_MEMORY,
  createGraphMemoryStore,
  graphMemoryKey,
  type GraphPageCache,
} from './graphMemory';

function commit(hash: string): GitCommit {
  return {
    hash,
    parents: [],
    authorName: 'Ada',
    authorEmail: 'ada@example.com',
    authoredAt: '2026-01-01T00:00:00Z',
    committedAt: '2026-01-01T00:00:00Z',
    subject: `commit ${hash}`,
    body: '',
    refs: [],
  };
}

function page(key: string, hashes: string[], hasMore: boolean): GraphPageCache {
  return { key, commits: hashes.map(commit), hasMore, refreshKey: 0 };
}

describe('graph memory', () => {
  it('keeps every cached query instead of evicting the previous one', () => {
    const store = createGraphMemoryStore();
    const unfilteredKey = graphMemoryKey('all', null, '');
    const filteredKey = graphMemoryKey('all', null, 'feat');
    const unfiltered = page(unfilteredKey, ['a', 'b', 'c'], false);
    const filtered = page(filteredKey, ['b'], false);

    store.cachePage('task-a', unfiltered);
    store.cachePage('task-a', filtered);
    store.updateMemory('task-a', { search: 'feat' });

    const memory = store.getMemory('task-a');
    // The filter did not evict the 306-row page the reader had loaded.
    expect(memory.pages[unfilteredKey]).toBe(unfiltered);
    expect(memory.pages[filteredKey]).toBe(filtered);
    expect(memory.search).toBe('feat');

    // Clearing the filter restores the unfiltered page as it was cached.
    store.updateMemory('task-a', { search: '' });
    expect(store.getMemory('task-a').pages[unfilteredKey]).toBe(unfiltered);
    expect(store.getMemory('task-a').pages[unfilteredKey]?.hasMore).toBe(false);
  });

  it('replaces only the page of the same key', () => {
    const store = createGraphMemoryStore();
    const firstKey = graphMemoryKey('all', null, '');
    const secondKey = graphMemoryKey('head', null, '');
    const first = page(firstKey, ['a'], true);
    const reloaded = page(firstKey, ['a', 'b'], false);

    store.cachePage('task-a', first);
    store.cachePage('task-a', page(secondKey, ['c'], false));
    store.cachePage('task-a', reloaded);

    const memory = store.getMemory('task-a');
    expect(memory.pages[firstKey]).toBe(reloaded);
    expect(memory.pages[secondKey]).toBeDefined();
  });

  it('keeps the pages of one task out of another and forgets them with the task', () => {
    const store = createGraphMemoryStore();
    const key = graphMemoryKey('all', null, '');
    const cached = page(key, ['a'], false);

    store.cachePage('task-a', cached);
    expect(store.getMemory('task-b')).toBe(EMPTY_GRAPH_MEMORY);
    expect(store.getMemory('task-a').pages[key]).toBe(cached);

    store.forgetTask('task-a');
    expect(store.getMemory('task-a')).toBe(EMPTY_GRAPH_MEMORY);
  });

  it('remembers the scroll anchor without waking a subscriber', () => {
    const store = createGraphMemoryStore();
    let changes = 0;
    store.subscribe(() => {
      changes += 1;
    });
    const anchor = { hash: 'b', offset: 6 };

    store.setScroll('task-a', anchor);
    // The anchor is read when a page is restored, never drawn: a scroll must not
    // re-render the graph, or the virtualized rows detach under the pointer.
    expect(changes).toBe(0);
    expect(store.getScroll('task-a')).toBe(anchor);
    expect(store.getScroll('task-b')).toBeNull();

    // It survives the next real change, which does notify.
    store.updateMemory('task-a', { search: 'feat' });
    expect(changes).toBe(1);
    expect(store.getScroll('task-a')).toBe(anchor);

    // Forgetting the task forgets its anchor too.
    store.forgetTask('task-a');
    expect(store.getScroll('task-a')).toBeNull();
    expect(store.getScroll(null)).toBeNull();
  });
});
