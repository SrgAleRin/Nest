import { describe, expect, it, vi } from 'vitest';
import type { UsageHistoryRow } from '@nest/shared';
import {
  dailySeries,
  forceUsageRefresh,
  formatDelta,
  listDays,
  localDay,
  previousRange,
  projectLabel,
  rangeFor,
  sumRows,
  toCsv,
  topRows,
  USAGE_RANGE_LABELS,
  USAGE_RANGE_PRESETS,
} from './usageStats';

function row(overrides: Partial<UsageHistoryRow> = {}): UsageHistoryRow {
  return {
    day: null,
    source: null,
    model: null,
    project: null,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    sessions: 0,
    ...overrides,
  };
}

describe('usage range presets', () => {
  it('lists presets in order with labels', () => {
    expect(USAGE_RANGE_PRESETS).toEqual(['7d', '30d', '60d', '90d', 'thisMonth', 'lastMonth']);
    expect(USAGE_RANGE_PRESETS.map((preset) => USAGE_RANGE_LABELS[preset])).toEqual([
      '7 days',
      '30 days',
      '60 days',
      '90 days',
      'This month',
      'Last month',
    ]);
  });

  it('formats a local day', () => {
    expect(localDay(new Date(2026, 0, 5))).toBe('2026-01-05');
    expect(localDay(new Date(2026, 11, 18))).toBe('2026-12-18');
  });

  it('computes rolling ranges', () => {
    const today = new Date(2026, 11, 18);
    expect(rangeFor('7d', today)).toEqual({ from: '2026-12-12', to: '2026-12-18' });
    expect(rangeFor('30d', today)).toEqual({ from: '2026-11-19', to: '2026-12-18' });
    expect(rangeFor('60d', today)).toEqual({ from: '2026-10-20', to: '2026-12-18' });
    expect(rangeFor('90d', today)).toEqual({ from: '2026-09-20', to: '2026-12-18' });
  });

  it('computes month ranges across year boundaries', () => {
    const today = new Date(2026, 11, 18);
    expect(rangeFor('thisMonth', today)).toEqual({ from: '2026-12-01', to: '2026-12-18' });
    expect(rangeFor('lastMonth', today)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(rangeFor('thisMonth', new Date(2026, 0, 9))).toEqual({
      from: '2026-01-01',
      to: '2026-01-09',
    });
    expect(rangeFor('lastMonth', new Date(2026, 0, 9))).toEqual({
      from: '2025-12-01',
      to: '2025-12-31',
    });
    expect(rangeFor('lastMonth', new Date(2028, 2, 15))).toEqual({
      from: '2028-02-01',
      to: '2028-02-29',
    });
  });

  it('computes the previous range of the same length', () => {
    expect(previousRange({ from: '2026-12-01', to: '2026-12-10' })).toEqual({
      from: '2026-11-21',
      to: '2026-11-30',
    });
    expect(previousRange({ from: '2026-12-18', to: '2026-12-18' })).toEqual({
      from: '2026-12-17',
      to: '2026-12-17',
    });
    expect(previousRange({ from: '2026-03-01', to: '2026-03-07' })).toEqual({
      from: '2026-02-22',
      to: '2026-02-28',
    });
  });

  it('lists every day inclusive in ascending order', () => {
    expect(listDays({ from: '2026-11-29', to: '2026-12-02' })).toEqual([
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
    ]);
    expect(listDays({ from: '2026-12-02', to: '2026-12-01' })).toEqual([]);
  });
});

describe('dailySeries', () => {
  const range = { from: '2026-12-17', to: '2026-12-19' };

  it('zero-fills each day, filters by source and recomputes totals', () => {
    const rows = [
      row({
        day: '2026-12-17',
        source: 'codex',
        inputTokens: 100,
        cachedInputTokens: 40,
        cacheWriteTokens: 5,
        outputTokens: 10,
        totalTokens: 999,
        sessions: 2,
      }),
      row({
        day: '2026-12-17',
        source: 'pi',
        inputTokens: 1000,
        outputTokens: 100,
        totalTokens: 1100,
        sessions: 1,
      }),
      row({
        day: '2026-12-19',
        source: 'codex',
        inputTokens: 7,
        outputTokens: 3,
        totalTokens: 10,
        sessions: 1,
      }),
      row({ day: '2026-12-20', source: 'codex', inputTokens: 500, outputTokens: 500 }),
      row({ day: null, source: 'codex', inputTokens: 500, outputTokens: 500 }),
    ];

    expect(dailySeries(rows, range, null)).toEqual([
      {
        day: '2026-12-17',
        inputTokens: 1100,
        cachedInputTokens: 40,
        cacheWriteTokens: 5,
        outputTokens: 110,
        totalTokens: 1255,
        sessions: 3,
      },
      {
        day: '2026-12-18',
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        sessions: 0,
      },
      {
        day: '2026-12-19',
        inputTokens: 7,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 3,
        totalTokens: 10,
        sessions: 1,
      },
    ]);

    expect(dailySeries(rows, range, 'pi')).toEqual([
      {
        day: '2026-12-17',
        inputTokens: 1000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
        totalTokens: 1100,
        sessions: 1,
      },
      {
        day: '2026-12-18',
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        sessions: 0,
      },
      {
        day: '2026-12-19',
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        sessions: 0,
      },
    ]);
  });
});

describe('sumRows and topRows', () => {
  it('sums fields and recomputes totalTokens', () => {
    const sum = sumRows([
      row({
        inputTokens: 100,
        cachedInputTokens: 20,
        cacheWriteTokens: 3,
        outputTokens: 4,
        totalTokens: 1,
      }),
      row({ inputTokens: 5, cachedInputTokens: 6, cacheWriteTokens: 7, outputTokens: 8 }),
    ]);
    expect(sum).toEqual({
      inputTokens: 105,
      cachedInputTokens: 26,
      cacheWriteTokens: 10,
      outputTokens: 12,
      totalTokens: 153,
    });
  });

  it('sorts by total descending, ties by model then project, and limits', () => {
    const rows = [
      row({ model: 'b', project: 'p2', totalTokens: 10 }),
      row({ model: 'a', project: 'p2', totalTokens: 10 }),
      row({ model: 'a', project: 'p1', totalTokens: 10 }),
      row({ model: 'z', project: 'p0', totalTokens: 50 }),
    ];
    expect(topRows(rows, 3).map((item) => `${item.model}/${item.project}`)).toEqual([
      'z/p0',
      'a/p1',
      'a/p2',
    ]);
    expect(topRows(rows, 10)).toHaveLength(4);
    expect(rows[0]?.model).toBe('b');
  });
});

describe('toCsv', () => {
  it('writes a header and one line per point without a trailing newline', () => {
    const csv = toCsv([
      {
        day: '2026-12-18',
        inputTokens: 1000,
        cachedInputTokens: 200,
        cacheWriteTokens: 30,
        outputTokens: 40,
        totalTokens: 1270,
        sessions: 2,
      },
    ]);
    expect(csv).toBe(
      'day,input,cache_read,cache_write,output,total,sessions\n2026-12-18,1000,200,30,40,1270,2',
    );
    expect(toCsv([])).toBe('day,input,cache_read,cache_write,output,total,sessions');
  });
});

describe('labels and deltas', () => {
  it('derives a project label from Windows and POSIX paths', () => {
    expect(projectLabel('D:\\GIT\\Nest')).toBe('Nest');
    expect(projectLabel('/home/user/repo/')).toBe('repo');
    expect(projectLabel('/home/user/repo')).toBe('repo');
    expect(projectLabel(null)).toBe('Unknown');
    expect(projectLabel('')).toBe('Unknown');
  });

  it('formats percentage deltas', () => {
    expect(formatDelta(0, 0)).toBe('0%');
    expect(formatDelta(5, 0)).toBe('new');
    expect(formatDelta(112, 100)).toBe('+12%');
    expect(formatDelta(97, 100)).toBe('-3%');
    expect(formatDelta(100, 100)).toBe('0%');
    expect(formatDelta(1, 3)).toBe('-67%');
    expect(formatDelta(100, 200)).toBe('-50%');
  });
});

describe('forceUsageRefresh', () => {
  it('refreshes once and then reloads every query in order', async () => {
    const calls: string[] = [];
    const refresh = async (): Promise<{ pending: number }> => {
      calls.push('refresh');
      return { pending: 0 };
    };
    const reloads = [
      () => calls.push('first'),
      () => calls.push('second'),
      () => calls.push('third'),
    ];

    await expect(forceUsageRefresh(refresh, reloads)).resolves.toBeNull();
    expect(calls).toEqual(['refresh', 'first', 'second', 'third']);
  });

  it('returns the message and skips the reloads when the refresh rejects', async () => {
    const reload = vi.fn();

    await expect(
      forceUsageRefresh(async () => {
        throw new Error('index unavailable');
      }, [reload]),
    ).resolves.toBe('index unavailable');
    expect(reload).not.toHaveBeenCalled();
  });

  it('returns null when the refresh resolves', async () => {
    await expect(forceUsageRefresh(async () => ({ pending: 2 }), [])).resolves.toBeNull();
  });
});
