import { describe, expect, it } from 'vitest';
import {
  ProviderUsageSchema,
  UsageHistorySchema,
  UsageQuotaHistorySchema,
  UsageSnapshotSchema,
  UsageWindowSchema,
  formatCompactTokens,
  toneForPercentRemaining,
} from './usage.js';
import { rpcMethods } from './rpc.js';

function provider(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: 'codex',
    label: 'Codex',
    status: 'ok',
    tone: 'ok',
    mode: 'official',
    plan: 'Plus',
    account: null,
    summaryText: '74%',
    primaryPercent: 74,
    windows: [],
    todayTokens: null,
    lastContextWindow: null,
    resetsAt: null,
    fetchedAt: '2025-01-01T00:00:00.000Z',
    error: null,
    ...overrides,
  };
}

function window(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'primary',
    label: '5h window',
    model: null,
    percentRemaining: 74,
    used: null,
    remaining: null,
    limit: null,
    unit: 'percent',
    resetsAt: null,
    unlimited: false,
    ...overrides,
  };
}

describe('UsageSnapshotSchema', () => {
  it('parses an official Codex snapshot', () => {
    const snapshot = {
      providers: [
        provider({
          windows: [
            window(),
            window({
              id: 'secondary',
              label: 'Weekly',
              percentRemaining: 41,
              resetsAt: '2025-01-07',
            }),
          ],
          todayTokens: {
            inputTokens: 1200,
            cachedInputTokens: 800,
            cacheWriteTokens: 0,
            outputTokens: 400,
            reasoningTokens: 120,
            totalTokens: 1600,
            sessions: 3,
          },
          lastContextWindow: { usedTokens: 12000, maxTokens: 272000 },
          resetsAt: '2025-01-01T05:00:00.000Z',
        }),
      ],
      locals: [],
      fetchedAt: '2025-01-01T00:00:00.000Z',
    };
    const parsed = UsageSnapshotSchema.parse(snapshot);
    expect(parsed.providers).toHaveLength(1);
    expect(parsed.providers[0]?.windows).toHaveLength(2);
    expect(parsed.providers[0]?.todayTokens?.totalTokens).toBe(1600);
    expect(parsed.providers[0]?.lastContextWindow?.maxTokens).toBe(272000);
  });

  it('parses a custom Codex snapshot with a custom provider plan', () => {
    const parsed = ProviderUsageSchema.parse(
      provider({
        mode: 'custom',
        plan: 'Tokenator',
        account: 'api.tokenator.example',
        summaryText: '1.2M tok',
        primaryPercent: null,
        tone: 'neutral',
        windows: [
          window({ id: 'tokens_today', label: 'Today', percentRemaining: null, unit: 'tokens' }),
        ],
      }),
    );
    expect(parsed.mode).toBe('custom');
    expect(parsed.plan).toBe('Tokenator');
    expect(parsed.primaryPercent).toBeNull();
  });

  it('parses a Copilot snapshot with request and premium windows', () => {
    const parsed = ProviderUsageSchema.parse({
      provider: 'copilot',
      label: 'Copilot',
      status: 'ok',
      tone: 'warn',
      mode: 'official',
      plan: 'individual',
      account: 'octocat',
      summaryText: '200/200',
      primaryPercent: 100,
      windows: [
        window({
          id: 'chat',
          label: 'Chat',
          percentRemaining: 100,
          used: 0,
          remaining: 200,
          limit: 200,
          unit: 'requests',
        }),
        window({
          id: 'premium',
          label: 'Premium',
          percentRemaining: 0,
          used: 50,
          remaining: 0,
          limit: 50,
          unit: 'requests',
          resetsAt: '2025-02-01',
        }),
      ],
      todayTokens: null,
      lastContextWindow: null,
      resetsAt: '2025-02-01',
      fetchedAt: '2025-01-01T00:00:00.000Z',
      error: null,
    });
    expect(parsed.provider).toBe('copilot');
    expect(parsed.windows[1]?.percentRemaining).toBe(0);
  });

  it('parses a Claude snapshot with rolling and monthly windows', () => {
    const parsed = ProviderUsageSchema.parse({
      ...provider({ provider: 'claude', label: 'Claude', plan: 'Max 5x' }),
      windows: [
        window({ id: 'primary', label: '5h window', percentRemaining: 82 }),
        window({ id: 'secondary', label: 'Weekly', percentRemaining: 64 }),
      ],
    });
    expect(parsed.provider).toBe('claude');
    expect(parsed.plan).toBe('Max 5x');
  });

  it('parses unavailable and error providers', () => {
    const unavailable = ProviderUsageSchema.parse(
      provider({
        status: 'unavailable',
        tone: 'neutral',
        mode: 'none',
        plan: null,
        summaryText: 'n/a',
        primaryPercent: null,
        error: 'No Codex session files found',
      }),
    );
    const failed = ProviderUsageSchema.parse(
      provider({ status: 'error', tone: 'critical', error: 'GitHub API returned 401' }),
    );
    expect(unavailable.status).toBe('unavailable');
    expect(unavailable.error).toBe('No Codex session files found');
    expect(failed.status).toBe('error');
  });

  it('defaults unlimited to false when omitted', () => {
    const parsed = UsageWindowSchema.parse({
      id: 'credits',
      label: 'Credits',
      model: null,
      percentRemaining: null,
      used: null,
      remaining: null,
      limit: null,
      unit: 'credits',
      resetsAt: null,
    });
    expect(parsed.unlimited).toBe(false);
  });

  it('rejects an out-of-range percent', () => {
    expect(() => ProviderUsageSchema.parse(provider({ primaryPercent: 101 }))).toThrow();
    expect(() => UsageWindowSchema.parse(window({ percentRemaining: -1 }))).toThrow();
  });

  it('requires the model scope and accepts null or a model name', () => {
    const { model: _model, ...withoutModel } = window();
    expect(() => UsageWindowSchema.parse(withoutModel)).toThrow();
    expect(UsageWindowSchema.parse(window({ model: 'Opus 4.5' })).model).toBe('Opus 4.5');
    expect(() => UsageWindowSchema.parse(window({ model: '' }))).toThrow();
  });

  it('rejects a snapshot without locals', () => {
    expect(() =>
      UsageSnapshotSchema.parse({
        providers: [provider()],
        fetchedAt: '2025-01-01T00:00:00.000Z',
      }),
    ).toThrow();
  });

  it('accepts a snapshot with a local entry', () => {
    const parsed = UsageSnapshotSchema.parse({
      providers: [],
      locals: [
        {
          source: 'pi',
          label: 'pi',
          todayTokens: {
            inputTokens: 100,
            cachedInputTokens: 20,
            cacheWriteTokens: 0,
            outputTokens: 30,
            reasoningTokens: 0,
            totalTokens: 150,
            sessions: 1,
          },
          fetchedAt: '2025-01-01T00:00:00.000Z',
        },
      ],
      fetchedAt: '2025-01-01T00:00:00.000Z',
    });
    expect(parsed.locals[0]).toMatchObject({ source: 'pi', label: 'pi' });
  });
});

describe('UsageHistorySchema', () => {
  const history = {
    from: '2026-11-18',
    to: '2026-11-20',
    groupBy: ['day'],
    totals: {
      inputTokens: 100,
      cachedInputTokens: 20,
      cacheWriteTokens: 0,
      outputTokens: 30,
      reasoningTokens: 0,
      totalTokens: 150,
      sessions: 1,
    },
    rows: [
      {
        day: null,
        source: null,
        model: null,
        project: null,
        inputTokens: 100,
        cachedInputTokens: 20,
        cacheWriteTokens: 0,
        outputTokens: 30,
        reasoningTokens: 0,
        totalTokens: 150,
        sessions: 1,
      },
    ],
    indexing: false,
    scannedAt: null,
  };

  it('parses a row with all four dimensions null', () => {
    const parsed = UsageHistorySchema.parse(history);
    expect(parsed.rows[0]).toMatchObject({ day: null, source: null, model: null, project: null });
  });

  it('rejects a negative outputTokens', () => {
    const bad = {
      ...history,
      rows: [{ ...history.rows[0], outputTokens: -1 }],
    };
    expect(() => UsageHistorySchema.parse(bad)).toThrow();
  });
});

describe('UsageQuotaHistorySchema', () => {
  it('parses a quota history row and rejects invalid counters', () => {
    const history = {
      from: '2026-11-18',
      to: '2026-11-20',
      rows: [
        {
          day: '2026-11-18',
          provider: 'claude',
          windowId: 'weekly_opus_4_5',
          label: 'Opus 4.5 weekly',
          model: 'Opus 4.5',
          unit: 'percent',
          spent: 12.5,
          samples: 3,
          partial: false,
        },
      ],
      recordingStartedAt: '2026-11-18T00:00:00.000Z',
      lastSampleAt: '2026-11-18T12:00:00.000Z',
    };
    expect(UsageQuotaHistorySchema.parse(history).rows[0]?.model).toBe('Opus 4.5');
    expect(() =>
      UsageQuotaHistorySchema.parse({
        ...history,
        rows: [{ ...history.rows[0], spent: -1 }],
      }),
    ).toThrow();
    expect(() =>
      UsageQuotaHistorySchema.parse({
        ...history,
        rows: [{ ...history.rows[0], samples: 0 }],
      }),
    ).toThrow();
  });
});

describe('toneForPercentRemaining', () => {
  it('maps remaining percentages onto tones', () => {
    expect(toneForPercentRemaining(null)).toBe('neutral');
    expect(toneForPercentRemaining(0)).toBe('critical');
    expect(toneForPercentRemaining(10)).toBe('critical');
    expect(toneForPercentRemaining(11)).toBe('warn');
    expect(toneForPercentRemaining(25)).toBe('warn');
    expect(toneForPercentRemaining(26)).toBe('ok');
    expect(toneForPercentRemaining(100)).toBe('ok');
  });
});

describe('formatCompactTokens', () => {
  it('formats counts compactly', () => {
    expect(formatCompactTokens(0)).toBe('0');
    expect(formatCompactTokens(512)).toBe('512');
    expect(formatCompactTokens(1000)).toBe('1K');
    expect(formatCompactTokens(1250)).toBe('1.3K');
    expect(formatCompactTokens(120000)).toBe('120K');
    expect(formatCompactTokens(1500000)).toBe('1.5M');
    expect(formatCompactTokens(250000000)).toBe('250M');
    expect(formatCompactTokens(1200000000)).toBe('1.2B');
  });
});

describe('usage.history rpc method', () => {
  it('validates the day range and the groupBy dimensions', () => {
    const { params } = rpcMethods['usage.history'];
    expect(params.parse({ from: '2026-01-01', to: '2026-01-31' })).toEqual({
      from: '2026-01-01',
      to: '2026-01-31',
    });
    expect(() => params.parse({ from: '2026-1-1', to: '2026-01-31' })).toThrow();
    expect(() =>
      params.parse({ from: '2026-01-01', to: '2026-01-31', groupBy: [] }),
    ).toThrow();
  });
});

describe('usage.quotaHistory rpc method', () => {
  it('validates the day range and the quota history result', () => {
    const { params, result } = rpcMethods['usage.quotaHistory'];
    expect(params.parse({ from: '2026-01-01', to: '2026-01-31' })).toEqual({
      from: '2026-01-01',
      to: '2026-01-31',
    });
    expect(() => params.parse({ from: '2026-1-1', to: '2026-01-31' })).toThrow();
    expect(() => params.parse({ from: '2026-01-01' })).toThrow();

    const parsed = result.parse({
      from: '2026-01-01',
      to: '2026-01-31',
      rows: [
        {
          day: '2026-01-02',
          provider: 'codex',
          windowId: 'primary',
          label: '5h window',
          model: null,
          unit: 'percent',
          spent: 12.5,
          samples: 4,
          partial: false,
        },
      ],
      recordingStartedAt: null,
      lastSampleAt: null,
    });
    expect(parsed.rows[0]?.windowId).toBe('primary');
    expect(UsageQuotaHistorySchema.parse(parsed)).toEqual(parsed);
    expect(() =>
      result.parse({ from: '2026-01-01', to: '2026-01-31', rows: [], lastSampleAt: null }),
    ).toThrow();
  });
});

describe('usage.get rpc method', () => {
  it('accepts optional force and validates the snapshot result', () => {
    const { params, result } = rpcMethods['usage.get'];
    expect(params.parse({})).toEqual({});
    expect(params.parse({ force: true })).toEqual({ force: true });
    expect(() => params.parse({ force: 'yes' })).toThrow();

    const snapshot = result.parse({
      providers: [provider()],
      locals: [],
      fetchedAt: '2025-01-01T00:00:00.000Z',
    });
    expect(snapshot.providers[0]?.provider).toBe('codex');
    expect(() => result.parse({ providers: 'nope', fetchedAt: 'x' })).toThrow();
  });
});
