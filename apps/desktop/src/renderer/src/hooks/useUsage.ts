import { useCallback, useEffect, useRef, useState } from 'react';
import type { NestClient, UsageSnapshot } from '@nest/shared';

/** Quota readings move slowly, so five minutes is enough for a background poll. */
export const USAGE_POLL_MS = 5 * 60 * 1000;

/**
 * Delay before the first background read. Startup must not spawn `gh`, read
 * rollout files or start `codex app-server` while the window is still painting.
 */
export const USAGE_INITIAL_DELAY_MS = 8_000;

export interface UsageOptions {
  /**
   * Hold every read until the app is usable. Usage is decoration: the first
   * paint must never wait for a provider that is offline.
   */
  enabled?: boolean;
  /** Delay before the first background read after `enabled` turns true. */
  initialDelayMs?: number;
}

export interface UsageScheduleDeps {
  initialDelayMs: number;
  pollIntervalMs: number;
  isHidden: () => boolean;
  onPoll: () => void;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
}

/** Schedules the deferred initial read and the recurring poll; returns a cleanup disposer. */
export function startUsageSchedule(deps: UsageScheduleDeps): () => void {
  const setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
  const setIntervalFn = deps.setIntervalFn ?? setInterval;
  const clearIntervalFn = deps.clearIntervalFn ?? clearInterval;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;

  // The interval starts with the first read, so the polls stay one full
  // `pollIntervalMs` apart instead of bunching up next to a short initial delay.
  const startInterval = () => {
    if (disposed || interval !== null) return;
    interval = setIntervalFn(() => {
      if (disposed) return;
      // A hidden window draws nothing; the next visible poll catches up.
      if (deps.isHidden()) return;
      deps.onPoll();
    }, deps.pollIntervalMs);
  };

  if (deps.initialDelayMs <= 0) {
    deps.onPoll();
    startInterval();
  } else {
    timer = setTimeoutFn(() => {
      timer = null;
      if (disposed) return;
      if (!deps.isHidden()) deps.onPoll();
      startInterval();
    }, deps.initialDelayMs);
  }

  return () => {
    disposed = true;
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
    if (interval !== null) {
      clearIntervalFn(interval);
      interval = null;
    }
  };
}

export interface UsageState {
  usage: UsageSnapshot | null;
  loading: boolean;
  /** Forced re-read for the popover button: skips the core cache. */
  refresh: () => void;
}

/**
 * The usage pill data: one lazy read after boot, a poll every five minutes
 * while the window is visible, and a manual refresh.
 *
 * Nothing here throws. A machine with no credentials and no network keeps the
 * last good snapshot — or stays empty — instead of surfacing an error toast on
 * every poll.
 */
export function useUsage(client: NestClient, options: UsageOptions = {}): UsageState {
  const enabled = options.enabled ?? true;
  const initialDelayMs = options.initialDelayMs ?? USAGE_INITIAL_DELAY_MS;
  const [usage, setUsage] = useState<UsageSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  // Each read owns a ticket: a slow poll can never overwrite a newer forced
  // refresh, and a response that lands after unmount is dropped.
  const ticketRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      ticketRef.current += 1;
    };
  }, []);

  const read = useCallback(
    async (force: boolean) => {
      const ticket = (ticketRef.current += 1);
      setLoading(true);
      try {
        const snapshot = await client.invoke('usage.get', { force });
        if (!aliveRef.current || ticketRef.current !== ticket) return;
        setUsage(snapshot);
      } catch {
        // Offline, no credentials, a killed provider: keep the last reading.
      } finally {
        if (aliveRef.current && ticketRef.current === ticket) setLoading(false);
      }
    },
    [client],
  );

  const refresh = useCallback(() => {
    void read(true);
  }, [read]);

  useEffect(() => {
    if (!enabled) return;
    return startUsageSchedule({
      initialDelayMs,
      pollIntervalMs: USAGE_POLL_MS,
      isHidden: () => document.hidden,
      onPoll: () => {
        void read(false);
      },
    });
  }, [enabled, initialDelayMs, read]);

  return { usage, loading, refresh };
}
