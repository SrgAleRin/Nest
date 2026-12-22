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

/**
 * One read-only `usage.history` call per query key: it never scans and never
 * retries, so an index that is still building simply shows as indexing. Call
 * `reload` (or `usage.refresh`) to read again. Nothing here throws.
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
  const queryRef = useRef(query);
  queryRef.current = query;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      ticketRef.current += 1;
    };
  }, []);

  const read = useCallback(async () => {
    const ticket = (ticketRef.current += 1);
    setLoading(true);
    setError(null);
    try {
      const current = queryRef.current;
      const response = await client.invoke('usage.history', {
        from: current.from,
        to: current.to,
        groupBy: current.groupBy,
      });
      if (!aliveRef.current || ticketRef.current !== ticket) return;
      setData(response);
      setError(null);
      setLoading(false);
    } catch (readError) {
      if (!aliveRef.current || ticketRef.current !== ticket) return;
      setError(errorMessage(readError));
      setLoading(false);
    }
  }, [client]);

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
