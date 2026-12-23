import { describe, expect, it } from 'vitest';
import type { UsageQuotaHistory } from '@nest/shared';
import {
  quotaHistoryView,
  usageQuotaHistoryKey,
  type UsageQuotaHistorySnapshot,
} from './useUsageQuotaHistory';

const history: UsageQuotaHistory = {
  from: '2026-12-01',
  to: '2026-12-31',
  rows: [],
  recordingStartedAt: null,
  lastSampleAt: null,
};

describe('quota history query key', () => {
  it('keys a range by both inclusive ends', () => {
    const key = '2026-12-01|2026-12-31';
    expect(usageQuotaHistoryKey({ from: '2026-12-01', to: '2026-12-31' })).toBe(key);
    expect(usageQuotaHistoryKey({ from: '2026-12-01', to: '2026-12-31' })).not.toBe(
      usageQuotaHistoryKey({ from: '2026-12-02', to: '2026-12-31' }),
    );
    expect(usageQuotaHistoryKey({ from: '2026-12-01', to: '2026-12-31' })).not.toBe(
      usageQuotaHistoryKey({ from: '2026-12-01', to: '2026-12-30' }),
    );
  });

  it('returns data only for the current query key', () => {
    const key = '2026-12-01|2026-12-31';
    const current: UsageQuotaHistorySnapshot = {
      key,
      data: history,
      loading: false,
      error: null,
    };
    expect(quotaHistoryView(current, key)).toEqual({
      data: history,
      loading: false,
      error: null,
    });
  });

  it('hides data and error from a range the consumer has already left', () => {
    const stale: UsageQuotaHistorySnapshot = {
      key: '2026-11-01|2026-11-30',
      data: history,
      loading: false,
      error: 'old error',
    };
    expect(quotaHistoryView(stale, '2026-12-01|2026-12-31')).toEqual({
      data: null,
      loading: true,
      error: null,
    });

    const beforeFirstRead: UsageQuotaHistorySnapshot = {
      key: null,
      data: null,
      loading: false,
      error: null,
    };
    expect(quotaHistoryView(beforeFirstRead, '2026-12-01|2026-12-31')).toEqual({
      data: null,
      loading: true,
      error: null,
    });
  });

  it('keeps the current rows visible while the same key reloads', () => {
    const key = '2026-12-01|2026-12-31';
    const reloading: UsageQuotaHistorySnapshot = {
      key,
      data: history,
      loading: true,
      error: null,
    };
    expect(quotaHistoryView(reloading, key)).toEqual({
      data: history,
      loading: true,
      error: null,
    });
  });

  it('exposes an error of the current key', () => {
    const key = '2026-12-01|2026-12-31';
    const failed: UsageQuotaHistorySnapshot = {
      key,
      data: null,
      loading: false,
      error: 'quota unavailable',
    };
    expect(quotaHistoryView(failed, key)).toEqual({
      data: null,
      loading: false,
      error: 'quota unavailable',
    });
  });
});
