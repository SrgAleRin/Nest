import type { HarnessConversation, NestClient } from '@nest/shared';

/**
 * How long a cached conversation list counts as fresh. The list is read
 * whenever the `Sessions` panel of a task opens or its start screen is shown,
 * so a short window makes repeat opens paint instantly while still noticing a
 * conversation started in another window.
 */
export const DEFAULT_HARNESS_HISTORY_TTL_MS = 30_000;

/**
 * Tasks kept in memory. One entry is a handful of conversation titles, and a
 * user moves between a few tasks at a time, so this covers the back-and-forth
 * without growing without bound.
 */
export const MAX_CACHED_HISTORIES = 32;

export interface HarnessHistoryEntry {
  /** The list as `sessions.history` returned it; kept while the entry is stale. */
  entries: HarnessConversation[];
  /** Clock reading taken when `entries` arrived. */
  fetchedAt: number;
  /**
   * Set by `invalidate`. A stale entry is still displayable, so a panel can
   * paint the last known list at once and refresh it in the background
   * (stale-while-revalidate).
   */
  stale: boolean;
}

export interface HarnessHistoryLoadOptions {
  /** Skips the cache and any request in flight, and always refetches. */
  force?: boolean;
}

export interface HarnessHistoryCache {
  /**
   * The cached entry for a task, or `null`. A pure read that never mutates the
   * cache, so it is safe as a `useSyncExternalStore` snapshot getter.
   */
  get(taskId: string): HarnessHistoryEntry | null;
  /** `true` when an entry exists, is not stale and is younger than `ttlMs`. */
  isFresh(taskId: string, now?: number): boolean;
  /** Stores a fresh list for a task, evicting the least recently used entry. */
  set(taskId: string, entries: HarnessConversation[], now?: number): HarnessHistoryEntry;
  /**
   * Marks a cached list as stale while keeping `entries`, so it can still be
   * shown until the refresh lands. Does nothing when the task is not cached.
   */
  invalidate(taskId: string): void;
  /** Drops the cached list and any request in flight for a task. */
  clear(taskId: string): void;
  /**
   * The conversation list for a task, from the cache when it is fresh and from
   * `sessions.history` otherwise. Concurrent calls for one task share a single
   * request unless one of them is forced.
   */
  load(
    client: Pick<NestClient, 'invoke'>,
    taskId: string,
    options?: HarnessHistoryLoadOptions,
  ): Promise<HarnessConversation[]>;
  /** Calls `listener` after `set`, `invalidate` or `clear`; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export interface HarnessHistoryCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  /** Clock used for `fetchedAt` and freshness; tests inject a fake one. */
  now?: () => number;
}

/**
 * Conversation lists returned by `sessions.history`, kept per task outside
 * React. The `Sessions` panel unmounts its history list whenever the user
 * switches tab, and the start screen of the same task asks for the same list,
 * so without a cache every return trip would wait for a disk scan of the
 * harness directories again.
 *
 * Entries survive as stale rather than being dropped, because showing a
 * slightly old list immediately beats a skeleton: `invalidate` marks the entry,
 * the caller paints it, and `load` refreshes it.
 */
export function createHarnessHistoryCache(
  options: HarnessHistoryCacheOptions = {},
): HarnessHistoryCache {
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_HARNESS_HISTORY_TTL_MS);
  const maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? MAX_CACHED_HISTORIES));
  const clock = options.now ?? (() => Date.now());

  const listeners = new Set<() => void>();
  /** Insertion order is the recency order: the first key is the oldest entry. */
  const histories = new Map<string, HarnessHistoryEntry>();
  /** Requests in flight, so a burst of loads for one task shares one RPC call. */
  const inFlight = new Map<string, Promise<HarnessConversation[]>>();
  /** Newest request sequence per task; an older response must not write. */
  const latest = new Map<string, number>();
  let sequence = 0;

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function isFresh(taskId: string, now?: number): boolean {
    const entry = histories.get(taskId);
    if (entry === undefined || entry.stale) return false;
    return (now ?? clock()) - entry.fetchedAt < ttlMs;
  }

  function get(taskId: string): HarnessHistoryEntry | null {
    // A pure read: React calls this during render as a `useSyncExternalStore`
    // snapshot, so it must not touch the recency order.
    return histories.get(taskId) ?? null;
  }

  /**
   * Moves an entry to the young end of the LRU order. Only imperative actions
   * call it; `get` stays pure and `load` promotes the entry it serves.
   */
  function touch(taskId: string): void {
    const entry = histories.get(taskId);
    if (entry === undefined) return;
    histories.delete(taskId);
    histories.set(taskId, entry);
  }

  function set(taskId: string, entries: HarnessConversation[], now?: number): HarnessHistoryEntry {
    const entry: HarnessHistoryEntry = { entries, fetchedAt: now ?? clock(), stale: false };
    histories.delete(taskId);
    histories.set(taskId, entry);
    while (histories.size > maxEntries) {
      const oldest = histories.keys().next().value;
      if (oldest === undefined) break;
      histories.delete(oldest);
    }
    emit();
    return entry;
  }

  function invalidate(taskId: string): void {
    const entry = histories.get(taskId);
    if (entry === undefined) return;
    // Replacing the value keeps the key's position: marking stale is not a use.
    histories.set(taskId, { ...entry, stale: true });
    emit();
  }

  function clear(taskId: string): void {
    const hadEntry = histories.delete(taskId);
    // A response that arrives later belongs to a list the caller dropped, so it
    // must not repopulate the cache; forgetting the sequence number makes the
    // in-flight check in `load` reject it.
    const hadSequence = latest.delete(taskId);
    const hadRequest = inFlight.delete(taskId);
    // Clearing an unknown task changes nothing a subscriber could observe.
    if (hadEntry || hadSequence || hadRequest) emit();
  }

  function load(
    client: Pick<NestClient, 'invoke'>,
    taskId: string,
    loadOptions?: HarnessHistoryLoadOptions,
  ): Promise<HarnessConversation[]> {
    if (loadOptions?.force !== true) {
      const pending = inFlight.get(taskId);
      if (pending !== undefined) return pending;
      if (isFresh(taskId)) {
        const cached = histories.get(taskId);
        if (cached !== undefined) {
          // Serving a hit is a use, and `load` is imperative rather than render.
          touch(taskId);
          return Promise.resolve(cached.entries);
        }
      }
    }

    sequence += 1;
    const requestSequence = sequence;
    latest.set(taskId, requestSequence);

    // The invoke starts on a microtask, so the request is registered as in
    // flight before it can settle and before a second caller can look it up.
    const promise = Promise.resolve()
      .then(() => client.invoke('sessions.history', { taskId }))
      .then(
        (entries) => {
          if (latest.get(taskId) === requestSequence) {
            inFlight.delete(taskId);
            set(taskId, entries);
          }
          return entries;
        },
        (error: unknown) => {
          // The cached list stays: a failed refresh says nothing about it, and
          // the next load can retry because the in-flight slot is free again.
          if (latest.get(taskId) === requestSequence) inFlight.delete(taskId);
          throw error;
        },
      );

    inFlight.set(taskId, promise);
    return promise;
  }

  return {
    get,
    isFresh,
    set,
    invalidate,
    clear,
    load,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The one cache the renderer shares across panels and menus. */
export const harnessHistoryCache = createHarnessHistoryCache();
