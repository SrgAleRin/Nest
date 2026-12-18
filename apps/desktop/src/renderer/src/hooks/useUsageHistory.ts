import { useCallback, useEffect, useRef, useState } from 'react';
import type { NestClient, UsageDimension, UsageHistory } from '@nest/shared';
import { errorMessage } from '../utils';

export interface UsageHistoryQuery {
  from: string;
  to: string;
  groupBy: UsageDimension[];
}

export interface UsageHistoryState {
  data: UsageHistory | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

const RETRY_MS = 1000;

/**
 * One `usage.history` read per query key, plus a one-second retry while the
 * core is still indexing local sessions. Nothing here throws.
 */
export function useUsageHistory(
  client: NestClient,
  query: UsageHistoryQuery,
  enabled = true,
): UsageHistoryState {
  const [data, setData] = useState<UsageHistory | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Each read owns a ticket: a slow response never overwrites a newer query,
  // and a response that lands after unmount is dropped.
  const ticketRef = useRef(0);
  const aliveRef = useRef(true);
  const timerRef = useRef<number | null>(null);
  const queryRef = useRef(query);
  queryRef.current = query;
  const readRef = useRef<() => void>(() => {});

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      ticketRef.current += 1;
      clearTimer();
    };
  }, [clearTimer]);

  const read = useCallback(async () => {
    clearTimer();
    const ticket = (ticketRef.current += 1);
    setLoading(true);
    setError(null);
    try {
      const current = queryRef.current;
      const response = await client.invoke('usage.history', {
        from: current.from,
        to: current.to,
        groupBy: current.groupBy,
        refresh: true,
      });
      if (!aliveRef.current || ticketRef.current !== ticket) return;
      setData(response);
      setError(null);
      setLoading(false);
      if (response.indexing) {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          readRef.current();
        }, RETRY_MS);
      }
    } catch (readError) {
      if (!aliveRef.current || ticketRef.current !== ticket) return;
      setError(errorMessage(readError));
      setLoading(false);
    }
  }, [client, clearTimer]);

  readRef.current = () => {
    void read();
  };

  const key = `${query.from}|${query.to}|${query.groupBy.join(',')}`;

  useEffect(() => {
    if (!enabled) return;
    void read();
  }, [enabled, key, read]);

  const reload = useCallback(() => {
    void read();
  }, [read]);

  return { data, loading, error, reload };
}
