import { useSyncExternalStore } from 'react';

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
  /** Forgets a task, e.g. when it is removed. */
  clear(taskId: string): void;
}

export function createFilesViewStore(): FilesViewStore {
  const listeners = new Set<() => void>();
  /** Only tasks whose panel was pointed at a revision have an entry. */
  let refs: ReadonlyMap<string, string> = new Map();
  let reveals: ReadonlyMap<string, FileRevealRequest> = new Map();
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
    clear(taskId) {
      if (!refs.has(taskId) && !reveals.has(taskId)) return;
      if (refs.has(taskId)) {
        const nextRefs = new Map(refs);
        nextRefs.delete(taskId);
        refs = nextRefs;
      }
      if (reveals.has(taskId)) {
        const nextReveals = new Map(reveals);
        nextReveals.delete(taskId);
        reveals = nextReveals;
      }
      emit();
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
