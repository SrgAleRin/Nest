import { describe, expect, it } from 'vitest';
import {
  ProviderUsageSchema,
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
            outputTokens: 400,
            reasoningTokens: 120,
            totalTokens: 1600,
            sessions: 3,
          },
          lastContextWindow: { usedTokens: 12000, maxTokens: 272000 },
          resetsAt: '2025-01-01T05:00:00.000Z',
        }),
      ],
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

describe('usage.get rpc method', () => {
  it('accepts optional force and validates the snapshot result', () => {
    const { params, result } = rpcMethods['usage.get'];
    expect(params.parse({})).toEqual({});
    expect(params.parse({ force: true })).toEqual({ force: true });
    expect(() => params.parse({ force: 'yes' })).toThrow();

    const snapshot = result.parse({
      providers: [provider()],
      fetchedAt: '2025-01-01T00:00:00.000Z',
    });
    expect(snapshot.providers[0]?.provider).toBe('codex');
    expect(() => result.parse({ providers: 'nope', fetchedAt: 'x' })).toThrow();
  });
});
