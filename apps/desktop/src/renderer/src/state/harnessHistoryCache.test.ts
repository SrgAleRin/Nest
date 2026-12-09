import { describe, expect, it, vi } from 'vitest';
import type { HarnessConversation, NestClient } from '@nest/shared';
import {
  createHarnessHistoryCache,
  DEFAULT_HARNESS_HISTORY_TTL_MS,
  MAX_CACHED_HISTORIES,
} from './harnessHistoryCache';

function conversation(id: string): HarnessConversation {
  return {
    harnessId: 'claude',
    id,
    title: `Conversation ${id}`,
    updatedAt: null,
    canCopyContext: true,
  };
}

function list(...ids: string[]): HarnessConversation[] {
  return ids.map(conversation);
}

/** Lets a queued `load` reach `client.invoke` before the test drives it. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/** A client whose `sessions.history` is driven by the test. */
function fakeClient(invoke: (...args: unknown[]) => unknown): Pick<NestClient, 'invoke'> {
  return { invoke } as unknown as Pick<NestClient, 'invoke'>;
}

describe('get and set', () => {
  it('round-trips a list and stamps it with the clock reading', () => {
    let now = 1_000;
    const cache = createHarnessHistoryCache({ now: () => now });
    expect(cache.get('task-a')).toBeNull();

    now = 2_000;
    const entry = cache.set('task-a', list('one'));

    expect(entry).toEqual({ entries: list('one'), fetchedAt: 2_000, stale: false });
    expect(cache.get('task-a')).toEqual(entry);
    expect(cache.get('task-b')).toBeNull();
  });

  it('evicts the least recently used task past maxEntries', () => {
    const cache = createHarnessHistoryCache({ maxEntries: 2 });
    cache.set('task-a', list('a'));
    cache.set('task-b', list('b'));
    cache.set('task-c', list('c'));

    expect(cache.get('task-a')).toBeNull();
    expect(cache.get('task-b')).not.toBeNull();
    expect(cache.get('task-c')).not.toBeNull();
  });

  it('leaves the recency order alone when an entry is read', () => {
    const cache = createHarnessHistoryCache({ maxEntries: 2 });
    cache.set('task-a', list('a'));
    cache.set('task-b', list('b'));

    expect(cache.get('task-a')).not.toBeNull();

    cache.set('task-c', list('c'));

    // The read did not promote `task-a`, so it is still the oldest entry.
    expect(cache.get('task-a')).toBeNull();
    expect(cache.get('task-b')).not.toBeNull();
    expect(cache.get('task-c')).not.toBeNull();
  });

  it('promotes a served cache hit to the newest position', async () => {
    const invoke = vi.fn();
    const cache = createHarnessHistoryCache({ maxEntries: 2 });
    cache.set('task-a', list('a'));
    cache.set('task-b', list('b'));

    await expect(cache.load(fakeClient(invoke), 'task-a')).resolves.toEqual(list('a'));
    cache.set('task-c', list('c'));

    expect(invoke).not.toHaveBeenCalled();
    expect(cache.get('task-b')).toBeNull();
    expect(cache.get('task-a')).not.toBeNull();
    expect(cache.get('task-c')).not.toBeNull();
  });

  it('moves an updated entry to the newest position', () => {
    const cache = createHarnessHistoryCache({ maxEntries: 2 });
    cache.set('task-a', list('a'));
    cache.set('task-b', list('b'));
    cache.set('task-a', list('a2'));

    cache.set('task-c', list('c'));

    expect(cache.get('task-b')).toBeNull();
    expect(cache.get('task-a')?.entries).toEqual(list('a2'));
  });

  it('keeps the default cache bounded by MAX_CACHED_HISTORIES', () => {
    const cache = createHarnessHistoryCache();
    for (let index = 0; index <= MAX_CACHED_HISTORIES; index += 1) {
      cache.set(`task-${index}`, list(`${index}`));
    }

    expect(cache.get('task-0')).toBeNull();
    expect(cache.get(`task-${MAX_CACHED_HISTORIES}`)).not.toBeNull();
  });
});

describe('isFresh and invalidate', () => {
  it('treats an entry as fresh only inside the ttl window', () => {
    let now = 5_000;
    const cache = createHarnessHistoryCache({ ttlMs: 1_000, now: () => now });
    expect(cache.isFresh('task-a')).toBe(false);

    cache.set('task-a', list('a'));
    expect(cache.isFresh('task-a')).toBe(true);

    now = 5_999;
    expect(cache.isFresh('task-a')).toBe(true);

    now = 6_000;
    expect(cache.isFresh('task-a')).toBe(false);
    expect(cache.isFresh('task-a', 5_500)).toBe(true);
  });

  it('uses the default ttl when none is given', () => {
    let now = 0;
    const cache = createHarnessHistoryCache({ now: () => now });
    cache.set('task-a', list('a'));

    now = DEFAULT_HARNESS_HISTORY_TTL_MS - 1;
    expect(cache.isFresh('task-a')).toBe(true);

    now = DEFAULT_HARNESS_HISTORY_TTL_MS;
    expect(cache.isFresh('task-a')).toBe(false);
  });

  it('marks an entry stale but keeps its entries visible', () => {
    const cache = createHarnessHistoryCache();
    cache.set('task-a', list('a'));

    cache.invalidate('task-a');

    const entry = cache.get('task-a');
    expect(entry?.stale).toBe(true);
    expect(entry?.entries).toEqual(list('a'));
    expect(cache.isFresh('task-a')).toBe(false);
  });

  it('ignores invalidate for a task that is not cached', () => {
    const listener = vi.fn();
    const cache = createHarnessHistoryCache();
    cache.subscribe(listener);

    cache.invalidate('task-a');

    expect(cache.get('task-a')).toBeNull();
    expect(listener).not.toHaveBeenCalled();
  });

  it('ignores clear for a task that is not cached', () => {
    const listener = vi.fn();
    const cache = createHarnessHistoryCache();
    cache.subscribe(listener);

    cache.clear('task-a');

    expect(cache.get('task-a')).toBeNull();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('load', () => {
  it('serves a fresh entry without asking the client', async () => {
    const invoke = vi.fn();
    const cache = createHarnessHistoryCache();
    cache.set('task-a', list('a'));

    await expect(cache.load(fakeClient(invoke), 'task-a')).resolves.toEqual(list('a'));
    expect(invoke).not.toHaveBeenCalled();
  });

  it('refetches a stale entry and replaces it with a fresh one', async () => {
    const invoke = vi.fn().mockResolvedValue(list('a2'));
    const cache = createHarnessHistoryCache();
    cache.set('task-a', list('a'));
    cache.invalidate('task-a');

    await expect(cache.load(fakeClient(invoke), 'task-a')).resolves.toEqual(list('a2'));

    expect(invoke.mock.calls).toEqual([['sessions.history', { taskId: 'task-a' }]]);
    expect(cache.get('task-a')).toMatchObject({ entries: list('a2'), stale: false });
    expect(cache.isFresh('task-a')).toBe(true);
  });

  it('refetches an entry past its ttl', async () => {
    let now = 0;
    const invoke = vi.fn().mockResolvedValue(list('a2'));
    const cache = createHarnessHistoryCache({ ttlMs: 100, now: () => now });
    cache.set('task-a', list('a'));

    now = 150;
    await expect(cache.load(fakeClient(invoke), 'task-a')).resolves.toEqual(list('a2'));

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(cache.get('task-a')?.fetchedAt).toBe(150);
  });

  it('refetches a fresh entry when forced', async () => {
    const invoke = vi.fn().mockResolvedValue(list('a2'));
    const cache = createHarnessHistoryCache();
    cache.set('task-a', list('a'));

    await expect(cache.load(fakeClient(invoke), 'task-a', { force: true })).resolves.toEqual(
      list('a2'),
    );

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(cache.get('task-a')?.entries).toEqual(list('a2'));
  });

  it('shares one request between concurrent loads for the same task', async () => {
    let finish!: (entries: HarnessConversation[]) => void;
    const invoke = vi.fn().mockReturnValue(
      new Promise<HarnessConversation[]>((resolve) => {
        finish = resolve;
      }),
    );
    const cache = createHarnessHistoryCache();
    const client = fakeClient(invoke);

    const first = cache.load(client, 'task-a');
    const second = cache.load(client, 'task-a');
    expect(second).toBe(first);
    await flush();

    finish(list('a'));
    await expect(first).resolves.toEqual(list('a'));
    await expect(second).resolves.toEqual(list('a'));
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps tasks apart', async () => {
    const invoke = vi.fn((_method: unknown, params: unknown) => {
      const { taskId } = params as { taskId: string };
      return Promise.resolve(list(taskId));
    });
    const cache = createHarnessHistoryCache();
    const client = fakeClient(invoke);

    await expect(cache.load(client, 'task-a')).resolves.toEqual(list('task-a'));
    await expect(cache.load(client, 'task-b')).resolves.toEqual(list('task-b'));

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(cache.get('task-a')?.entries).toEqual(list('task-a'));
    expect(cache.get('task-b')?.entries).toEqual(list('task-b'));
  });

  it('does not repopulate the cache when the task is cleared mid-flight', async () => {
    let finish!: (entries: HarnessConversation[]) => void;
    const invoke = vi.fn().mockReturnValue(
      new Promise<HarnessConversation[]>((resolve) => {
        finish = resolve;
      }),
    );
    const cache = createHarnessHistoryCache();
    cache.set('task-a', list('old'));

    const loading = cache.load(fakeClient(invoke), 'task-a', { force: true });
    await flush();
    cache.clear('task-a');
    finish(list('late'));

    await expect(loading).resolves.toEqual(list('late'));
    expect(cache.get('task-a')).toBeNull();
  });

  it('keeps the newer result when a forced load supersedes an older one', async () => {
    const resolvers: ((entries: HarnessConversation[]) => void)[] = [];
    const invoke = vi.fn().mockImplementation(
      () =>
        new Promise<HarnessConversation[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const cache = createHarnessHistoryCache();
    const client = fakeClient(invoke);

    const older = cache.load(client, 'task-a');
    const newer = cache.load(client, 'task-a', { force: true });
    expect(newer).not.toBe(older);
    await flush();
    expect(invoke).toHaveBeenCalledTimes(2);

    resolvers[0]?.(list('older'));
    await expect(older).resolves.toEqual(list('older'));
    expect(cache.get('task-a')).toBeNull();

    resolvers[1]?.(list('newer'));
    await expect(newer).resolves.toEqual(list('newer'));
    expect(cache.get('task-a')?.entries).toEqual(list('newer'));
  });

  it('retries after a failure and keeps the cached entries', async () => {
    const invoke = vi
      .fn()
      .mockRejectedValueOnce(new Error('harness directory unavailable'))
      .mockResolvedValue(list('a2'));
    const cache = createHarnessHistoryCache();
    cache.set('task-a', list('a'));
    cache.invalidate('task-a');
    const client = fakeClient(invoke);

    await expect(cache.load(client, 'task-a')).rejects.toThrow('harness directory unavailable');
    expect(cache.get('task-a')?.entries).toEqual(list('a'));

    await expect(cache.load(client, 'task-a')).resolves.toEqual(list('a2'));
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(cache.get('task-a')?.entries).toEqual(list('a2'));
  });

  it('reports a failure to every caller sharing the request', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('nope'));
    const cache = createHarnessHistoryCache();
    const client = fakeClient(invoke);

    const first = cache.load(client, 'task-a');
    const second = cache.load(client, 'task-a');

    await expect(first).rejects.toThrow('nope');
    await expect(second).rejects.toThrow('nope');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe('subscribe', () => {
  it('notifies on set, invalidate and clear and stops after unsubscribe', () => {
    const listener = vi.fn();
    const cache = createHarnessHistoryCache();
    const unsubscribe = cache.subscribe(listener);

    cache.set('task-a', list('a'));
    expect(listener).toHaveBeenCalledTimes(1);

    cache.invalidate('task-a');
    expect(listener).toHaveBeenCalledTimes(2);

    cache.clear('task-a');
    expect(listener).toHaveBeenCalledTimes(3);

    unsubscribe();
    cache.set('task-a', list('a'));
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('notifies when a load stores its result', async () => {
    const listener = vi.fn();
    const invoke = vi.fn().mockResolvedValue(list('a'));
    const cache = createHarnessHistoryCache();
    cache.subscribe(listener);

    await cache.load(fakeClient(invoke), 'task-a');

    expect(listener).toHaveBeenCalledTimes(1);
  });
});
