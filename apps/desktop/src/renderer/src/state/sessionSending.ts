import { useCallback, useSyncExternalStore } from 'react';

/**
 * While a prompt is being pasted and submitted into an agent session, the
 * terminal of that session must not take keystrokes from the user: a stray
 * character lands in the middle of the prompt or races its Enter.
 *
 * The state has two independent sources per session:
 * - `serverActive`: the core's `session:sending` events, which cover the paste
 *   and submit inside the PTY.
 * - `pendingCalls`: optimistic renderer sends, ref-counted from the moment the
 *   user clicks Send until the IPC call that carries the prompt resolves. On a
 *   slow machine that call can take a while before core starts emitting.
 *
 * A session is sending while either source is active. Both sides are cleared
 * when the session closes, resets or ends, so a stopped session can never stay
 * stuck in sending.
 */

/** Idempotent disposer of one optimistic send; calling it again is a no-op. */
export type FinishSending = () => void;

export interface SessionSendingStore {
  /** `useSyncExternalStore` subscriber; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** Stable `ReadonlySet` of sending session ids; replaced only on change. */
  getSnapshot(): ReadonlySet<string>;
  /** SSR snapshot; never throws when React renders statically. */
  getServerSnapshot(): ReadonlySet<string>;
  /** `true` while either source marks the session as sending. */
  isSending(sessionId: string | null): boolean;
  /** Applies a `session:sending` event (`active: true` adds, `false` removes). */
  setServerSending(sessionId: string, active: boolean): void;
  /** Ref-counted optimistic send; the returned disposer is idempotent. */
  begin(sessionId: string): FinishSending;
  /** Alias of `begin`, for callers that prefer the explicit name. */
  beginSending(sessionId: string): FinishSending;
  /** Decrements the optimistic ref count of one session. */
  endSending(sessionId: string): void;
  /** Drops both sources for a closed, reset or ended session. */
  clear(sessionId: string): void;
}

export function createSessionSendingStore(): SessionSendingStore {
  const serverActive = new Set<string>();
  const pendingCalls = new Map<string, number>();
  const listeners = new Set<() => void>();
  /** The cached snapshot `useSyncExternalStore` reads; only replaced on change. */
  let snapshot: ReadonlySet<string> = new Set<string>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function setActivity(sessionId: string, active: boolean): void {
    if (snapshot.has(sessionId) === active) return;
    const next = new Set(snapshot);
    if (active) next.add(sessionId);
    else next.delete(sessionId);
    snapshot = next;
    emit();
  }

  function isActive(sessionId: string): boolean {
    return serverActive.has(sessionId) || (pendingCalls.get(sessionId) ?? 0) > 0;
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getSnapshot(): ReadonlySet<string> {
    return snapshot;
  }

  function getServerSnapshot(): ReadonlySet<string> {
    return snapshot;
  }

  function isSending(sessionId: string | null): boolean {
    if (sessionId === null) return false;
    return snapshot.has(sessionId);
  }

  function setServerSending(sessionId: string, active: boolean): void {
    if (active) {
      if (serverActive.has(sessionId)) return;
      serverActive.add(sessionId);
    } else {
      if (!serverActive.delete(sessionId)) return;
    }
    setActivity(sessionId, isActive(sessionId));
  }

  function endSending(sessionId: string): void {
    const count = pendingCalls.get(sessionId) ?? 0;
    if (count <= 0) return;
    if (count === 1) pendingCalls.delete(sessionId);
    else pendingCalls.set(sessionId, count - 1);
    setActivity(sessionId, isActive(sessionId));
  }

  function begin(sessionId: string): FinishSending {
    pendingCalls.set(sessionId, (pendingCalls.get(sessionId) ?? 0) + 1);
    // An already-sending session keeps its snapshot entry, so no listener is
    // notified twice while overlapping calls begin.
    setActivity(sessionId, true);
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      endSending(sessionId);
    };
  }

  function clear(sessionId: string): void {
    serverActive.delete(sessionId);
    pendingCalls.delete(sessionId);
    setActivity(sessionId, false);
  }

  return {
    subscribe,
    getSnapshot,
    getServerSnapshot,
    isSending,
    setServerSending,
    begin,
    beginSending: begin,
    endSending,
    clear,
  };
}

/** The renderer-wide sending state. */
export const sessionSending = createSessionSendingStore();

/** Standalone optimistic send begin, bound to the singleton store. */
export const beginSending = sessionSending.begin;
/** Standalone optimistic send end, bound to the singleton store. */
export const endSending = sessionSending.endSending;
/** Standalone clear of both sources for one session. */
export const clearSessionSending = sessionSending.clear;

function subscribeToSessionSending(listener: () => void): () => void {
  return sessionSending.subscribe(listener);
}

function getServerSendingIds(): ReadonlySet<string> {
  return sessionSending.getServerSnapshot();
}

/**
 * The ids of every session that is currently receiving a prompt. The snapshot
 * is cached by the store, so `useSyncExternalStore` sees one stable reference
 * until a session actually enters or leaves sending.
 */
export function useSendingSessionIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeToSessionSending,
    sessionSending.getSnapshot,
    getServerSendingIds,
  );
}

/** Whether one session is receiving a prompt; `null` is never sending. */
export function useSessionSending(sessionId: string | null): boolean {
  const getSnapshot = useCallback(
    () => (sessionId === null ? false : sessionSending.isSending(sessionId)),
    [sessionId],
  );
  // The third argument keeps static renders (`renderToStaticMarkup`) safe.
  return useSyncExternalStore(subscribeToSessionSending, getSnapshot, getSnapshot);
}
