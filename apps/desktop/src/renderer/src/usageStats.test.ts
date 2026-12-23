import { describe, expect, it, vi } from 'vitest';
import type { UsageHistoryRow, UsageQuotaHistoryRow } from '@nest/shared';
import {
  aggregateQuotaRows,
  dailySeries,
  detailedRowsForDay,
  filterDetailedRows,
  filterQuotaRows,
  forceUsageRefresh,
  formatDelta,
  formatQuotaSpent,
  listDays,
  localDay,
  previousRange,
  projectLabel,
  quotaUnitLabel,
  rangeFor,
  sortDetailedRows,
  sumRows,
  toCsv,
  toModelCsv,
  toQuotaCsv,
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
    expect(USAGE_RANGE_PRESETS).toEqual([
      'today',
      '7d',
      '30d',
      '60d',
      '90d',
      'thisMonth',
      'lastMonth',
    ]);
    expect(USAGE_RANGE_PRESETS.map((preset) => USAGE_RANGE_LABELS[preset])).toEqual([
      'Today',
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

  it('computes the today range and its previous range', () => {
    const today = new Date(2026, 11, 18);
    const range = rangeFor('today', today);
    expect(range).toEqual({ from: '2026-12-18', to: '2026-12-18' });
    expect(previousRange(range)).toEqual({ from: '2026-12-17', to: '2026-12-17' });
    expect(previousRange(rangeFor('today', new Date(2026, 0, 1)))).toEqual({
      from: '2025-12-31',
      to: '2025-12-31',
    });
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

describe('detailed model rows', () => {
  const rows = [
    row({
      day: '2026-12-17',
      source: 'codex',
      model: 'gpt-6.2-sol',
      totalTokens: 500,
    }),
    row({
      day: '2026-12-18',
      source: 'codex',
      model: 'gpt-6.2-sol',
      totalTokens: 300,
    }),
    row({
      day: '2026-12-18',
      source: 'pi',
      model: 'deepseek-v4.1-flash',
      totalTokens: 300,
    }),
    row({
      day: '2026-12-18',
      source: 'pi',
      model: 'claude-opus',
      totalTokens: 700,
    }),
    row({
      day: '2026-12-18',
      source: 'claude',
      model: null,
      totalTokens: 100,
    }),
  ];

  it('returns rows for one day with optional source and model filters', () => {
    expect(detailedRowsForDay(rows, '2026-12-18').map((item) => item.model)).toEqual([
      'claude-opus',
      'gpt-6.2-sol',
      'deepseek-v4.1-flash',
      null,
    ]);
    expect(detailedRowsForDay(rows, '2026-12-18', 'pi').map((item) => item.model)).toEqual([
      'claude-opus',
      'deepseek-v4.1-flash',
    ]);
    expect(
      detailedRowsForDay(rows, '2026-12-18', null, 'gpt-6.2-sol').map((item) => item.source),
    ).toEqual(['codex']);
    expect(detailedRowsForDay(rows, '2026-12-18', 'pi', 'gpt-6.2-sol')).toEqual([]);
    expect(detailedRowsForDay(rows, '2026-12-16')).toEqual([]);
    expect(filterDetailedRows(rows, 'pi', null)).toHaveLength(2);
    expect(filterDetailedRows(rows, null, 'deepseek-v4.1-flash')).toHaveLength(1);
    expect(filterDetailedRows(rows, 'codex', 'deepseek-v4.1-flash')).toEqual([]);
  });

  it('sorts deterministically by day descending, total descending, then source and model', () => {
    const sorted = sortDetailedRows(rows);
    expect(
      sorted.map((item) => `${item.day}/${item.totalTokens}/${item.source}/${item.model}`),
    ).toEqual([
      '2026-12-18/700/pi/claude-opus',
      '2026-12-18/300/codex/gpt-6.2-sol',
      '2026-12-18/300/pi/deepseek-v4.1-flash',
      '2026-12-18/100/claude/null',
      '2026-12-17/500/codex/gpt-6.2-sol',
    ]);
    expect(sortDetailedRows([...rows].reverse()).map((item) => item.model)).toEqual(
      sorted.map((item) => item.model),
    );
    expect(rows[0]?.day).toBe('2026-12-17');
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

describe('toModelCsv', () => {
  it('writes detailed rows sorted with quoted model text and no trailing newline', () => {
    const csv = toModelCsv([
      row({
        day: '2026-12-17',
        source: 'pi',
        model: 'plain',
        inputTokens: 1,
        cachedInputTokens: 2,
        cacheWriteTokens: 3,
        outputTokens: 4,
        totalTokens: 10,
      }),
      row({
        day: '2026-12-18',
        source: 'codex',
        model: 'gpt "max", v2',
        inputTokens: 10,
        cachedInputTokens: 20,
        cacheWriteTokens: 30,
        outputTokens: 40,
        totalTokens: 100,
      }),
    ]);
    expect(csv).toBe(
      [
        'day,source,model,input,cache_read,cache_write,output,total',
        '2026-12-18,codex,"gpt ""max"", v2",10,20,30,40,100',
        '2026-12-17,pi,plain,1,2,3,4,10',
      ].join('\n'),
    );
    expect(csv.endsWith('\n')).toBe(false);
  });

  it('writes only the header when there are no detailed rows', () => {
    expect(toModelCsv([])).toBe('day,source,model,input,cache_read,cache_write,output,total');
  });
});

function quotaRow(overrides: Partial<UsageQuotaHistoryRow> = {}): UsageQuotaHistoryRow {
  return {
    day: '2026-12-18',
    provider: 'codex',
    windowId: 'primary',
    label: '5h window',
    model: null,
    unit: 'percent',
    spent: 10,
    samples: 2,
    partial: false,
    ...overrides,
  };
}

describe('quota history helpers', () => {
  it('aggregates daily rows per provider, window, model and unit', () => {
    const series = aggregateQuotaRows([
      quotaRow({ day: '2026-12-17', spent: 10, samples: 2, partial: true }),
      quotaRow({ day: '2026-12-18', spent: 5.5, samples: 3, partial: false }),
      quotaRow({
        model: 'gpt-6.2-sol',
        unit: 'tokens',
        spent: 900,
        samples: 1,
      }),
      quotaRow({ windowId: 'secondary', label: 'Weekly', spent: 1, samples: 4 }),
      quotaRow({ model: 'gpt-6.2-sol', unit: 'tokens', spent: 100, samples: 1 }),
      quotaRow({
        provider: 'copilot',
        windowId: 'premium',
        label: 'Premium',
        unit: 'requests',
        spent: 12,
        samples: 1,
        partial: true,
      }),
    ]);

    expect(
      series.map((item) => ({
        key: `${item.provider}/${item.windowId}/${item.model ?? ''}/${item.unit}`,
        spent: item.spent,
        samples: item.samples,
        partial: item.partial,
        label: item.label,
      })),
    ).toEqual([
      {
        key: 'codex/primary//percent',
        spent: 15.5,
        samples: 5,
        partial: true,
        label: '5h window',
      },
      {
        key: 'codex/primary/gpt-6.2-sol/tokens',
        spent: 1000,
        samples: 2,
        partial: false,
        label: '5h window',
      },
      {
        key: 'codex/secondary//percent',
        spent: 1,
        samples: 4,
        partial: false,
        label: 'Weekly',
      },
      {
        key: 'copilot/premium//requests',
        spent: 12,
        samples: 1,
        partial: true,
        label: 'Premium',
      },
    ]);
  });

  it('filters quota rows by the token source filter', () => {
    const rows = [
      quotaRow({ provider: 'codex' }),
      quotaRow({ provider: 'copilot', windowId: 'premium', label: 'Premium', unit: 'requests' }),
      quotaRow({ provider: 'claude', windowId: 'primary', label: 'Claude 5h' }),
    ];
    expect(filterQuotaRows(rows, null)).toHaveLength(3);
    expect(filterQuotaRows(rows, 'codex').map((item) => item.provider)).toEqual(['codex']);
    expect(filterQuotaRows(rows, 'copilot').map((item) => item.provider)).toEqual(['copilot']);
    expect(filterQuotaRows(rows, 'claude').map((item) => item.provider)).toEqual(['claude']);
    expect(filterQuotaRows(rows, 'pi')).toEqual([]);
  });

  it('formats spent values by unit without inventing a currency symbol', () => {
    expect(formatQuotaSpent(12.5, 'percent')).toBe('12.5 pp');
    expect(formatQuotaSpent(1200, 'requests')).toBe('1.2K requests');
    expect(formatQuotaSpent(750, 'credits')).toBe('750 credits');
    expect(formatQuotaSpent(0.5, 'credits')).toBe('0.5 credits');
    expect(formatQuotaSpent(1_500_000, 'tokens')).toBe('1.5M');
    expect(formatQuotaSpent(12.5, 'currency')).toBe('12.50');
    expect(formatQuotaSpent(12.5, 'currency')).not.toContain('$');
    expect(quotaUnitLabel('percent')).toBe('pp');
    expect(quotaUnitLabel('requests')).toBe('requests');
    expect(quotaUnitLabel('credits')).toBe('credits');
    expect(quotaUnitLabel('tokens')).toBe('tokens');
    expect(quotaUnitLabel('currency')).toBe('currency');
  });

  it('writes quota CSV sorted with quoting and no trailing newline', () => {
    const csv = toQuotaCsv([
      quotaRow({
        day: '2026-12-17',
        provider: 'codex',
        windowId: 'primary',
        label: '5h "max", window',
        model: 'gpt "max", v2',
        unit: 'percent',
        spent: 12.5,
        samples: 4,
        partial: true,
      }),
      quotaRow({
        day: '2026-12-18',
        provider: 'copilot',
        windowId: 'premium',
        label: 'Premium',
        model: null,
        unit: 'requests',
        spent: 200,
        samples: 12,
        partial: false,
      }),
    ]);

    expect(csv).toBe(
      [
        'day,provider,window_id,label,model,unit,spent,samples,partial',
        '2026-12-17,codex,primary,"5h ""max"", window","gpt ""max"", v2",percent,12.5,4,true',
        '2026-12-18,copilot,premium,Premium,,requests,200,12,false',
      ].join('\n'),
    );
    expect(csv.endsWith('\n')).toBe(false);
    expect(toQuotaCsv([])).toBe(
      'day,provider,window_id,label,model,unit,spent,samples,partial',
    );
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
