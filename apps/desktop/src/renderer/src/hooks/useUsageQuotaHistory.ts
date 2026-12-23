import { useCallback, useEffect, useRef, useState } from 'react';
import type { NestClient, UsageQuotaHistory } from '@nest/shared';
import { errorMessage } from '../utils';

export interface UsageQuotaHistoryQuery {
  from: string;
  to: string;
}

export interface UsageQuotaHistoryState {
  data: UsageQuotaHistory | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** The stored answer belongs to one query key; other keys must not see it. */
export interface UsageQuotaHistorySnapshot {
  key: string | null;
  data: UsageQuotaHistory | null;
  loading: boolean;
  error: string | null;
}

export function usageQuotaHistoryKey(query: UsageQuotaHistoryQuery): string {
  return `${query.from}|${query.to}`;
}

/**
 * Returns data and error only when the snapshot belongs to the current query
 * key. A range change therefore hides the previous range on the render that
 * already sees the new key, before the effect starts the next read.
 */
export function quotaHistoryView(
  snapshot: UsageQuotaHistorySnapshot,
  key: string,
): Pick<UsageQuotaHistorySnapshot, 'data' | 'loading' | 'error'> {
  if (snapshot.key !== key) {
    return { data: null, loading: true, error: null };
  }
  return { data: snapshot.data, loading: snapshot.loading, error: snapshot.error };
}

/**
 * One read-only `usage.quotaHistory` call per day range: it never samples and
 * never retries. Call `reload` (or `usage.refresh`) to read again. Nothing here
 * throws.
 */
export function useUsageQuotaHistory(
  client: NestClient,
  query: UsageQuotaHistoryQuery,
  enabled = true,
): UsageQuotaHistoryState {
  const key = usageQuotaHistoryKey(query);
  const [snapshot, setSnapshot] = useState<UsageQuotaHistorySnapshot>(() => ({
    key,
    data: null,
    loading: false,
    error: null,
  }));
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
    const current = queryRef.current;
    const currentKey = usageQuotaHistoryKey(current);
    setSnapshot((previous) => ({
      key: currentKey,
      data: previous.key === currentKey ? previous.data : null,
      loading: true,
      error: null,
    }));
    try {
      const response = await client.invoke('usage.quotaHistory', {
        from: current.from,
        to: current.to,
      });
      if (!aliveRef.current || ticketRef.current !== ticket) return;
      setSnapshot({ key: currentKey, data: response, loading: false, error: null });
    } catch (readError) {
      if (!aliveRef.current || ticketRef.current !== ticket) return;
      setSnapshot((previous) => ({
        key: currentKey,
        data: previous.key === currentKey ? previous.data : null,
        loading: false,
        error: errorMessage(readError),
      }));
    }
  }, [client]);

  useEffect(() => {
    if (!enabled) return;
    void read();
  }, [enabled, key, read]);

  const reload = useCallback(() => {
    void read();
  }, [read]);

  return { ...quotaHistoryView(snapshot, key), reload };
}
