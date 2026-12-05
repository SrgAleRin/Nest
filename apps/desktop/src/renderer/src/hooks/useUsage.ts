import { useCallback, useEffect, useRef, useState } from 'react';
import type { NestClient, UsageSnapshot } from '@nest/shared';

/** Quota readings move slowly, so five minutes is enough for a background poll. */
export const USAGE_POLL_MS = 5 * 60 * 1000;

export interface UsageOptions {
  /**
   * Hold every read until the app is usable. Usage is decoration: the first
   * paint must never wait for a provider that is offline.
   */
  enabled?: boolean;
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
    void read(false);
    const timer = window.setInterval(() => {
      // A hidden window draws nothing; the next visible poll catches up.
      if (document.hidden) return;
      void read(false);
    }, USAGE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, read]);

  return { usage, loading, refresh };
}
