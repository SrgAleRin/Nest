import { useSyncExternalStore } from 'react';
import type { WorkspaceFiles } from '@nest/shared';

/**
 * Which revision the `Files` panel of a task shows. `null` is the working tree
 * on disk; any other value is a local or remote branch read from git objects,
 * without touching the workspace the session runs in.
 *
 * The inspected revision lives per task and outside React, so the center
 * workbench can send a task to `Browse files` for a branch while the right
 * panel is mounted or not yet mounted. The panel reads the same store, so the
 * handoff needs no prop drilling through components this store cannot see.
 */
export interface FileRevealRequest {
  /** Monotonic id so revealing the same path twice triggers both times. */
  nonce: number;
  path: string;
  /** Revision the revealed file belongs to; `null` is the working tree. */
  ref: string | null;
}

export interface FilesViewStore {
  subscribe(listener: () => void): () => void;
  /** The revision a task's `Files` panel shows; `null` is the working tree. */
  getInspectedRef(taskId: string | null): string | null;
  /** Sets the inspected revision; `null` resets the panel to the working tree. */
  setInspectedRef(taskId: string, ref: string | null): void;
  /** The latest reveal request for a task's `Files` panel, or `null`. */
  getRevealRequest(taskId: string | null): FileRevealRequest | null;
  /**
   * Switches a task's `Files` panel to `ref` (defaulting to the working tree)
   * and asks it to expand and scroll the tree to `path`.
   */
  revealFile(taskId: string, path: string, ref?: string | null): void;
  /** Marks a handled reveal request as consumed if its nonce still matches. */
  consumeReveal(taskId: string, nonce: number): void;
  /**
   * The last listing loaded for a task at a revision, or `null` when this
   * process has not loaded it yet. Read synchronously so a remounting panel can
   * paint the tree at once and refresh it in the background.
   */
  getCachedListing(taskId: string | null, ref: string | null): WorkspaceFiles | null;
  /**
   * Remembers a listing for a task at a revision, evicting the least recently
   * used ones while the cache is over its count or path budget.
   */
  setCachedListing(taskId: string, ref: string | null, data: WorkspaceFiles): void;
  /** Forgets a task, e.g. when it is removed. */
  clear(taskId: string): void;
}

/**
 * Listings kept in memory. The right panel unmounts the `Files` tab when the
 * user switches away from it, so without a cache every return trip would show
 * the skeleton and wait for `files.list` again. A handful of tasks at a couple
 * of revisions each is enough for that back-and-forth.
 */
const MAX_CACHED_LISTINGS = 24;

/**
 * Paths the cache may hold in total, across every cached listing. `files.list`
 * no longer caps a workspace listing, so a single entry can hold 100k+ paths
 * and the count bound alone would pin gigabytes of them. The bound is a budget
 * for the whole cache, not per listing: one huge listing is still worth
 * keeping, which is why eviction never drops the last entry.
 */
const MAX_CACHED_PATHS = 200_000;

/** One key per `(taskId, ref)` pair; `\0` cannot appear in either part. */
function listingKey(taskId: string, ref: string | null): string {
  return `${taskId}\0${ref ?? ''}`;
}

export function createFilesViewStore(): FilesViewStore {
  const listeners = new Set<() => void>();
  /** Only tasks whose panel was pointed at a revision have an entry. */
  let refs: ReadonlyMap<string, string> = new Map();
  let reveals: ReadonlyMap<string, FileRevealRequest> = new Map();
  /** Insertion order is the recency order: the first key is the oldest one. */
  const listings = new Map<string, WorkspaceFiles>();
  /** Paths held by every entry of `listings`, kept in step with it. */
  let cachedPaths = 0;
  let nextRevealNonce = 0;

  function emit(): void {
    for (const listener of listeners) listener();
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getInspectedRef(taskId) {
      if (!taskId) return null;
      return refs.get(taskId) ?? null;
    },
    setInspectedRef(taskId, ref) {
      const current = refs.get(taskId) ?? null;
      if (current === ref) return;
      const next = new Map(refs);
      if (ref === null) next.delete(taskId);
      else next.set(taskId, ref);
      refs = next;
      emit();
    },
    getRevealRequest(taskId) {
      if (!taskId) return null;
      return reveals.get(taskId) ?? null;
    },
    revealFile(taskId, path, ref = null) {
      const nextRefs = new Map(refs);
      if (ref === null) nextRefs.delete(taskId);
      else nextRefs.set(taskId, ref);
      refs = nextRefs;

      nextRevealNonce += 1;
      const nextReveals = new Map(reveals);
      nextReveals.set(taskId, { nonce: nextRevealNonce, path, ref });
      reveals = nextReveals;
      emit();
    },
    consumeReveal(taskId, nonce) {
      const current = reveals.get(taskId);
      if (!current || current.nonce !== nonce) return;
      const next = new Map(reveals);
      next.delete(taskId);
      reveals = next;
      emit();
    },
    getCachedListing(taskId, ref) {
      if (!taskId) return null;
      const key = listingKey(taskId, ref);
      const cached = listings.get(key);
      if (cached === undefined) return null;
      // A hit is the most recently used entry, so it moves to the young end.
      listings.delete(key);
      listings.set(key, cached);
      return cached;
    },
    setCachedListing(taskId, ref, data) {
      const key = listingKey(taskId, ref);
      const replaced = listings.get(key);
      if (replaced !== undefined) cachedPaths -= replaced.files.length;
      listings.delete(key);
      listings.set(key, data);
      cachedPaths += data.files.length;
      // The newest listing is the youngest entry, so it is the one left when
      // the budget cannot cover even two entries.
      while (
        listings.size > 1 &&
        (listings.size > MAX_CACHED_LISTINGS || cachedPaths > MAX_CACHED_PATHS)
      ) {
        const oldest = listings.keys().next().value;
        if (oldest === undefined) break;
        const evicted = listings.get(oldest);
        listings.delete(oldest);
        if (evicted !== undefined) cachedPaths -= evicted.files.length;
      }
    },
    clear(taskId) {
      let changed = false;
      if (refs.has(taskId)) {
        const nextRefs = new Map(refs);
        nextRefs.delete(taskId);
        refs = nextRefs;
        changed = true;
      }
      if (reveals.has(taskId)) {
        const nextReveals = new Map(reveals);
        nextReveals.delete(taskId);
        reveals = nextReveals;
        changed = true;
      }
      // Cached listings are evicted without a notification: they are read
      // synchronously by a mounting panel, not subscribed to.
      const prefix = `${taskId}\0`;
      for (const key of [...listings.keys()]) {
        if (!key.startsWith(prefix)) continue;
        const dropped = listings.get(key);
        listings.delete(key);
        if (dropped !== undefined) cachedPaths -= dropped.files.length;
      }
      if (changed) emit();
    },
  };
}

/** The one store the panel and the center workbench share. */
export const filesViewStore = createFilesViewStore();

/**
 * Actions on the shared store, for call sites that only send a task to a
 * revision or reveal a file and never read it.
 */
export const filesViewActions = {
  setInspectedRef(taskId: string, ref: string | null): void {
    filesViewStore.setInspectedRef(taskId, ref);
  },
  revealFile(taskId: string, path: string, ref: string | null = null): void {
    filesViewStore.revealFile(taskId, path, ref);
  },
  consumeReveal(taskId: string, nonce: number): void {
    filesViewStore.consumeReveal(taskId, nonce);
  },
  getCachedListing(taskId: string | null, ref: string | null): WorkspaceFiles | null {
    return filesViewStore.getCachedListing(taskId, ref);
  },
  setCachedListing(taskId: string, ref: string | null, data: WorkspaceFiles): void {
    filesViewStore.setCachedListing(taskId, ref, data);
  },
  clear(taskId: string): void {
    filesViewStore.clear(taskId);
  },
};

/** The revision this task's `Files` panel shows; `null` is the working tree. */
export function useInspectedRef(taskId: string | null): string | null {
  return useSyncExternalStore(filesViewStore.subscribe, () =>
    filesViewStore.getInspectedRef(taskId),
  );
}

/** Pending reveal request for this task's `Files` panel, or `null`. */
export function useRevealRequest(taskId: string | null): FileRevealRequest | null {
  return useSyncExternalStore(filesViewStore.subscribe, () =>
    filesViewStore.getRevealRequest(taskId),
  );
}
