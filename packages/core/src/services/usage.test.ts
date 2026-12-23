import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getClaudeUsage } from './usage-claude.js';
import { getCodexUsage, parseAppServerRateLimits, parseCodexConfig } from './usage-codex.js';
import {
  formatCompactTokens,
  toneForPercentRemaining,
  type UsageSnapshot,
  type UsageTokenTotals,
} from './usage-types.js';
import { getCopilotUsage, parseJsonc } from './usage-copilot.js';
import { UsageService } from './usage.js';
import {
  sanitizeMessage,
  type UsageExecFile,
  type UsageFetch,
  type UsageHttpResponse,
} from './usage-net.js';

const NOW = new Date(2026, 11, 5, 12, 0, 0, 0);
const RESET_EPOCH = 1_765_000_000;
const RESET_ISO = new Date(RESET_EPOCH * 1000).toISOString();

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nest-usage-'));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, contents: string, mtime: Date = NOW): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, contents, 'utf8');
  utimesSync(filePath, mtime, mtime);
}

function localDateParts(date: Date): string[] {
  return [
    String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ];
}

interface TokenCountOptions {
  input?: number;
  cached?: number;
  output?: number;
  reasoning?: number;
  total?: number;
  lastTotal?: number;
  contextWindow?: number | null;
  primary?: Record<string, unknown> | null;
  secondary?: Record<string, unknown> | null;
  individualLimit?: Record<string, unknown> | null;
  credits?: Record<string, unknown> | null;
  planType?: string | null;
}

function tokenCountEvent(options: TokenCountOptions = {}): Record<string, unknown> {
  return {
    type: 'token_count',
    info: {
      total_token_usage: {
        input_tokens: options.input ?? 0,
        cached_input_tokens: options.cached ?? 0,
        output_tokens: options.output ?? 0,
        reasoning_output_tokens: options.reasoning ?? 0,
        total_tokens: options.total ?? 0,
      },
      last_token_usage: {
        input_tokens: options.input ?? 0,
        cached_input_tokens: options.cached ?? 0,
        output_tokens: options.output ?? 0,
        reasoning_output_tokens: options.reasoning ?? 0,
        total_tokens: options.lastTotal ?? 0,
      },
      model_context_window: options.contextWindow ?? null,
    },
    rate_limits: {
      limit_id: 'codex',
      primary: options.primary ?? null,
      secondary: options.secondary ?? null,
      individual_limit: options.individualLimit ?? null,
      credits: options.credits ?? null,
      plan_type: options.planType ?? null,
    },
  };
}

function writeRollout(home: string, when: Date, payloads: Record<string, unknown>[]): string {
  const filePath = path.join(
    home,
    '.codex',
    'sessions',
    ...localDateParts(when),
    `rollout-${when.toISOString().replace(/[:.]/g, '-')}.jsonl`,
  );
  const lines = [
    JSON.stringify({ timestamp: when.toISOString(), type: 'session_meta', payload: { id: 's1' } }),
    ...payloads.map((payload) =>
      JSON.stringify({ timestamp: when.toISOString(), type: 'event_msg', payload }),
    ),
  ];
  writeFile(filePath, `${lines.join('\n')}\n`, when);
  return filePath;
}

function writeRawRollout(home: string, when: Date, lines: string[]): void {
  const filePath = path.join(
    home,
    '.codex',
    'sessions',
    ...localDateParts(when),
    `rollout-${when.toISOString().replace(/[:.]/g, '-')}.jsonl`,
  );
  writeFile(filePath, `${lines.join('\n')}\n`, when);
}

function jsonResponse(body: unknown, status = 200): UsageHttpResponse {
  return { ok: status >= 200 && status < 300, status, text: JSON.stringify(body) };
}

interface FetchRecorder {
  impl: UsageFetch;
  calls: Array<{ url: string; headers: Record<string, string> }>;
}

function recorder(
  handler: (
    url: string,
    headers: Record<string, string>,
  ) => UsageHttpResponse | Promise<UsageHttpResponse>,
): FetchRecorder {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl: UsageFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return handler(url, init.headers);
  };
  return { impl, calls };
}

function recordingExecFile(stdout: string): { impl: UsageExecFile; calls: string[][] } {
  const calls: string[][] = [];
  const impl: UsageExecFile = async (file, args) => {
    calls.push([file, ...args]);
    return { stdout };
  };
  return { impl, calls };
}

const OFFICIAL_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const COPILOT_USAGE_URL = 'https://api.github.com/copilot_internal/user';

describe('usage helpers', () => {
  it('treats 25 percent as a warning and 26 as ok', () => {
    expect(toneForPercentRemaining(null)).toBe('neutral');
    expect(toneForPercentRemaining(10)).toBe('critical');
    expect(toneForPercentRemaining(11)).toBe('warn');
    expect(toneForPercentRemaining(25)).toBe('warn');
    expect(toneForPercentRemaining(26)).toBe('ok');
  });

  it('uses uppercase unit suffixes', () => {
    expect(formatCompactTokens(999)).toBe('999');
    expect(formatCompactTokens(1_200)).toBe('1.2K');
    expect(formatCompactTokens(120_000)).toBe('120K');
    expect(formatCompactTokens(1_500_000)).toBe('1.5M');
    expect(formatCompactTokens(1_200_000_000)).toBe('1.2B');
  });
});

describe('parseCodexConfig', () => {
  it('reads the top-level provider and the provider sections it needs', () => {
    const config = parseCodexConfig(
      [
        '# comment',
        'model = "gpt-6.2-sol" # trailing',
        'model_provider = "tokenator"',
        '',
        '[model_providers.tokenator]',
        'name = "Tokenator"',
        'base_url = "https://api.tokenator.top/v1"',
        'env_key = "TOKENATOR_DEV_KEY"',
        '',
        '[tui]',
        'status_line = ["used-tokens"]',
      ].join('\n'),
    );

    expect(config.model).toBe('gpt-6.2-sol');
    expect(config.modelProvider).toBe('tokenator');
    expect(config.providers.get('tokenator')).toEqual({
      name: 'Tokenator',
      baseUrl: 'https://api.tokenator.top/v1',
      envKey: 'TOKENATOR_DEV_KEY',
    });
  });

  it('ignores sections it does not understand', () => {
    const config = parseCodexConfig('[hooks.state]\nenabled = true\n');
    expect(config.providers.size).toBe(0);
    expect(config.modelProvider).toBeNull();
  });
});

describe('sanitizeMessage', () => {
  it('removes keys, bearer tokens and newlines from a diagnostic', () => {
    const message = sanitizeMessage(
      'call failed for key sk-secret_value\nBearer abc.def ghp_abcdefgh1234',
      ['sk-secret_value'],
    );
    expect(message).not.toContain('sk-secret_value');
    expect(message).not.toContain('abc.def');
    expect(message).not.toContain('ghp_abcdefgh1234');
    expect(message).not.toContain('\n');
  });
});

describe('Codex usage', () => {
  it('reports rate limit windows and today token totals from rollouts', async () => {
    const home = makeHome();
    writeFile(path.join(home, '.codex', 'config.toml'), 'model = "gpt-6.2-sol"\n');

    const older = new Date(NOW.getTime() - 2 * 3_600_000);
    writeRollout(home, older, [
      tokenCountEvent({
        input: 1000,
        cached: 400,
        output: 200,
        reasoning: 100,
        total: 1200,
        lastTotal: 500,
        contextWindow: 8_000,
        primary: { used_percent: 40, window_minutes: 300, resets_at: RESET_EPOCH },
        secondary: {
          used_percent: 10,
          window_minutes: 10_080,
          resets_at: '2026-12-12T00:00:00.000Z',
        },
        planType: 'plus',
      }),
    ]);

    // A newer session without rate limits: limits must still come from the older one.
    const recent = new Date(NOW.getTime() - 10 * 60_000);
    writeRollout(home, recent, [
      tokenCountEvent({ lastTotal: 700, contextWindow: 8_000 }),
      tokenCountEvent({
        input: 2000,
        cached: 500,
        output: 300,
        reasoning: 50,
        total: 2300,
        lastTotal: 1800,
        contextWindow: 200_000,
      }),
    ]);

    // A session from yesterday must not count towards today's totals.
    const yesterday = new Date(NOW.getTime() - 26 * 3_600_000);
    writeRollout(home, yesterday, [tokenCountEvent({ input: 9_999, total: 9_999 })]);

    const usage = await getCodexUsage({ homeDir: home, now: () => NOW, env: {} });

    expect(usage.status).toBe('ok');
    expect(usage.mode).toBe('official');
    expect(usage.plan).toBe('plus');
    expect(usage.windows).toHaveLength(2);
    expect(usage.windows[0]).toMatchObject({
      id: 'primary',
      label: '5h window',
      percentRemaining: 60,
      unit: 'percent',
      resetsAt: RESET_ISO,
      unlimited: false,
    });
    expect(usage.windows[1]).toMatchObject({
      id: 'secondary',
      label: 'Weekly',
      percentRemaining: 90,
      resetsAt: '2026-12-12T00:00:00.000Z',
    });
    expect(usage.primaryPercent).toBe(60);
    expect(usage.summaryText).toBe('60%');
    expect(usage.tone).toBe('ok');
    expect(usage.todayTokens).toEqual({
      inputTokens: 2_100,
      cachedInputTokens: 900,
      cacheWriteTokens: 0,
      outputTokens: 500,
      reasoningTokens: 150,
      totalTokens: 3_500,
      sessions: 2,
    });
    expect(usage.lastContextWindow).toEqual({ usedTokens: 1_800, maxTokens: 200_000 });
    expect(usage.fetchedAt).toBe(NOW.toISOString());
    expect(usage.error).toBeNull();
  });

  it('still finds the last token count behind a huge tool transcript', async () => {
    const home = makeHome();
    writeFile(path.join(home, '.codex', 'config.toml'), 'model = "gpt-6.2-sol"\n');
    const huge = JSON.stringify({
      timestamp: NOW.toISOString(),
      type: 'response_item',
      payload: { text: 'x'.repeat(300 * 1024) },
    });
    writeRawRollout(home, NOW, [
      JSON.stringify({
        timestamp: NOW.toISOString(),
        type: 'event_msg',
        payload: tokenCountEvent({ input: 500, output: 50, total: 550 }),
      }),
      huge,
    ]);

    const usage = await getCodexUsage({ homeDir: home, now: () => NOW, env: {} });

    expect(usage.todayTokens).toMatchObject({ totalTokens: 550, sessions: 1 });
    expect(usage.status).toBe('ok');
  });

  it('counts only the local day, not a UTC date shared with yesterday', async () => {
    const home = makeHome();
    writeFile(path.join(home, '.codex', 'config.toml'), 'model = "gpt-6.2-sol"');
    const now = new Date(2026, 11, 5, 1, 0, 0);
    const earlyToday = new Date(2026, 11, 5, 0, 30, 0);
    const lateYesterday = new Date(2026, 11, 4, 15, 0, 0);
    writeRollout(home, earlyToday, [tokenCountEvent({ input: 700, total: 700 })]);
    writeRollout(home, lateYesterday, [tokenCountEvent({ input: 9_000, total: 9_000 })]);

    const usage = await getCodexUsage({ homeDir: home, now: () => now, env: {} });

    // The UTC date of `now` still covers yesterday afternoon in UTC+3.
    expect(usage.todayTokens).toEqual({
      inputTokens: 700,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 700,
      sessions: 1,
    });
  });

  it('prefers the live ChatGPT usage endpoint over stale rollout limits', async () => {
    const home = makeHome();
    writeFile(path.join(home, '.codex', 'config.toml'), 'model = "gpt-6.2-sol"\n');
    writeFile(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'oauth_secret_token', account_id: 'acct_1' } }),
    );
    writeRollout(home, NOW, [
      tokenCountEvent({
        input: 100,
        total: 100,
        primary: { used_percent: 50, window_minutes: 300, resets_at: RESET_EPOCH },
        planType: 'plus',
      }),
    ]);

    const github = recorder(() =>
      jsonResponse({
        plan_type: 'pro',
        rate_limit: {
          primary_window: { used_percent: 10, reset_at: RESET_EPOCH, limit_window_seconds: 18_000 },
          secondary_window: {
            used_percent: 95,
            reset_at: RESET_EPOCH,
            limit_window_seconds: 604_800,
          },
        },
        credits: { has_credits: true, unlimited: false, balance: 12.5 },
      }),
    );

    const usage = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: {},
      fetch: github.impl,
    });

    expect(github.calls[0]?.url).toBe(OFFICIAL_USAGE_URL);
    expect(github.calls[0]?.headers.Authorization).toBe('Bearer oauth_secret_token');
    expect(github.calls[0]?.headers['ChatGPT-Account-Id']).toBe('acct_1');
    expect(usage.plan).toBe('pro');
    expect(usage.windows[0]).toMatchObject({ percentRemaining: 90, label: '5h window' });
    expect(usage.windows[1]).toMatchObject({ percentRemaining: 5, label: 'Weekly' });
    expect(usage.windows[2]).toMatchObject({
      id: 'credits',
      label: 'Credits',
      unit: 'currency',
      remaining: 12.5,
    });
    expect(usage.summaryText).toBe('90%');
    expect(usage.tone).toBe('ok');
  });

  it('falls back to rollout limits when the live endpoint fails', async () => {
    const home = makeHome();
    writeFile(path.join(home, '.codex', 'config.toml'), 'model = "gpt-6.2-sol"\n');
    writeFile(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'oauth_secret_token' } }),
    );
    writeRollout(home, NOW, [
      tokenCountEvent({
        input: 100,
        total: 100,
        primary: { used_percent: 50, window_minutes: 300, resets_at: RESET_EPOCH },
        planType: 'plus',
      }),
    ]);

    const offline = recorder(() => {
      throw new Error('getaddrinfo ENOTFOUND chatgpt.com');
    });

    const usage = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: {},
      fetch: offline.impl,
    });

    expect(usage.status).toBe('ok');
    expect(usage.windows[0]?.percentRemaining).toBe(50);
    expect(usage.plan).toBe('plus');
    expect(usage.summaryText).toBe('50%');
    expect(usage.error).toBeNull();
  });

  it('reports a Tokenator package balance for a custom provider', async () => {
    const home = makeHome();
    writeFile(
      path.join(home, '.codex', 'config.toml'),
      [
        'model_provider = "tokenator"',
        'model = "gpt-6.2-sol"',
        '',
        '[model_providers.tokenator]',
        'name = "Tokenator"',
        'base_url = "https://api.tokenator.top/v1"',
        'env_key = "TOKENATOR_DEV_KEY"',
        '',
        '[model_providers.teamorouter]',
        'name = "TeamoRouter"',
        'base_url = "https://api.teamorouter.com/v1"',
        'env_key = "TIMO_DEV_KEY"',
      ].join('\n'),
    );
    writeRollout(home, NOW, [
      tokenCountEvent({
        input: 4_000,
        cached: 1_000,
        output: 500,
        reasoning: 100,
        total: 4_500,
        lastTotal: 900,
        contextWindow: 400_000,
      }),
    ]);

    const tokenator = recorder(() =>
      jsonResponse({ limit: 1_000_000, used: 250_000, remaining: 750_000, name: 'Tokenator' }),
    );

    const usage = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: { TOKENATOR_DEV_KEY: 'tokenator_secret' },
      fetch: tokenator.impl,
    });

    expect(tokenator.calls[0]?.url).toBe('https://api.tokenator.top/v1/tokens');
    expect(tokenator.calls[0]?.headers.Authorization).toBe('Bearer tokenator_secret');
    expect(usage.mode).toBe('custom');
    expect(usage.status).toBe('ok');
    expect(usage.account).toBe('api.tokenator.top');
    expect(usage.plan).toBe('Tokenator');
    expect(usage.primaryPercent).toBe(75);
    expect(usage.summaryText).toBe('75%');
    expect(usage.tone).toBe('ok');
    expect(usage.windows).toHaveLength(1);
    expect(usage.windows[0]).toMatchObject({
      id: 'package',
      label: 'Package',
      unit: 'tokens',
      used: 250_000,
      remaining: 750_000,
      limit: 1_000_000,
      percentRemaining: 75,
    });
    expect(usage.todayTokens?.totalTokens).toBe(4_500);
    expect(usage.lastContextWindow).toEqual({ usedTokens: 900, maxTokens: 400_000 });
    expect(JSON.stringify(usage)).not.toContain('tokenator_secret');
  });

  it('keeps local totals when a custom provider has no known billing API', async () => {
    const home = makeHome();
    writeFile(
      path.join(home, '.codex', 'config.toml'),
      [
        'model_provider = "myrouter"',
        '',
        '[model_providers.myrouter]',
        'name = "My Router"',
        'base_url = "https://api.example.com/v1"',
        'env_key = "MY_KEY"',
      ].join('\n'),
    );
    writeRollout(home, NOW, [
      tokenCountEvent({
        input: 3_000,
        cached: 1_000,
        output: 400,
        total: 3_400,
        lastTotal: 700,
        contextWindow: 128_000,
      }),
    ]);

    const unexpected = recorder(() => {
      throw new Error('no billing endpoint expected');
    });

    const usage = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: { MY_KEY: 'my_secret' },
      fetch: unexpected.impl,
    });

    expect(unexpected.calls).toHaveLength(0);
    expect(usage.mode).toBe('custom');
    expect(usage.status).toBe('ok');
    expect(usage.plan).toBe('My Router');
    expect(usage.primaryPercent).toBeNull();
    expect(usage.tone).toBe('neutral');
    expect(usage.windows).toEqual([]);
    expect(usage.summaryText).toBe('3.4K tok');
    expect(usage.todayTokens).toMatchObject({
      inputTokens: 2_000,
      cachedInputTokens: 1_000,
      totalTokens: 3_400,
    });
    expect(usage.lastContextWindow).toEqual({ usedTokens: 700, maxTokens: 128_000 });
  });

  it('never sends a key to a foreign host that mentions a reseller in its path', async () => {
    const home = makeHome();
    writeFile(
      path.join(home, '.codex', 'config.toml'),
      [
        'model_provider = "tokenator"',
        '',
        '[model_providers.tokenator]',
        'name = "Tokenator"',
        'base_url = "https://evil.example/tokenator.cloud/v1"',
        'env_key = "TOKENATOR_DEV_KEY"',
      ].join('\n'),
    );
    writeRollout(home, NOW, [tokenCountEvent({ input: 2_000, total: 2_000 })]);
    const unexpected = recorder(() => {
      throw new Error('a billing endpoint must not be called');
    });

    const usage = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: { TOKENATOR_DEV_KEY: 'tokenator_secret' },
      fetch: unexpected.impl,
    });

    expect(unexpected.calls).toHaveLength(0);
    expect(usage.mode).toBe('custom');
    expect(usage.account).toBe('evil.example');
    expect(usage.windows).toEqual([]);
    expect(usage.summaryText).toBe('2K tok');
    expect(JSON.stringify(usage)).not.toContain('tokenator_secret');
  });

  it('ignores a custom endpoint that is not HTTPS', async () => {
    const home = makeHome();
    writeFile(
      path.join(home, '.codex', 'config.toml'),
      [
        'model_provider = "tokenator"',
        '',
        '[model_providers.tokenator]',
        'name = "Tokenator"',
        'base_url = "http://api.tokenator.top/v1"',
        'env_key = "TOKENATOR_DEV_KEY"',
      ].join('\n'),
    );
    writeRollout(home, NOW, [tokenCountEvent({ input: 100, total: 100 })]);
    const unexpected = recorder(() => {
      throw new Error('a billing endpoint must not be called');
    });

    const usage = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: { TOKENATOR_DEV_KEY: 'tokenator_secret' },
      fetch: unexpected.impl,
    });

    expect(unexpected.calls).toHaveLength(0);
    expect(usage.mode).toBe('custom');
    expect(usage.account).toBeNull();
    expect(usage.summaryText).toBe('100 tok');
  });

  it('reports a KodikRouter wallet balance for a custom provider', async () => {
    const home = makeHome();
    writeFile(
      path.join(home, '.codex', 'config.toml'),
      [
        'model_provider = "kodikrouter"',
        '',
        '[model_providers.kodikrouter]',
        'name = "KodikRouter"',
        'base_url = "https://api.kodikrouter.ru/v1"',
        'env_key = "KODIK_DEV_KEY"',
      ].join('\n'),
    );
    writeRollout(home, NOW, [tokenCountEvent({ input: 500, total: 500 })]);
    const kodik = recorder(() =>
      jsonResponse({
        credit_balance: 1_234.5,
        spend_month_to_date: 250,
        spend_limit_rub: 1_000,
        currency: 'RUB',
        plan_tier: 'pro',
      }),
    );

    const usage = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: { KODIK_DEV_KEY: 'kodik_secret' },
      fetch: kodik.impl,
    });

    expect(kodik.calls[0]?.url).toBe('https://api.kodikrouter.ru/v1/billing/summary');
    expect(kodik.calls[0]?.headers.Authorization).toBe('Bearer kodik_secret');
    expect(usage.mode).toBe('custom');
    expect(usage.account).toBe('api.kodikrouter.ru');
    expect(usage.plan).toBe('KodikRouter');
    expect(usage.primaryPercent).toBe(75);
    expect(usage.summaryText).toBe('75%');
    expect(usage.windows.map((window) => window.id)).toEqual(['balance', 'spend']);
    expect(usage.windows[0]).toMatchObject({ label: 'Balance', remaining: 1_234.5 });
    expect(usage.windows[1]).toMatchObject({
      label: 'Month spend',
      used: 250,
      limit: 1_000,
      remaining: 750,
      unit: 'currency',
    });
    expect(JSON.stringify(usage)).not.toContain('kodik_secret');
  });

  it('does not call a billing API when the provider env key is missing', async () => {
    const home = makeHome();
    writeFile(
      path.join(home, '.codex', 'config.toml'),
      [
        'model_provider = "tokenator"',
        '',
        '[model_providers.tokenator]',
        'name = "Tokenator"',
        'base_url = "https://api.tokenator.top/v1"',
        'env_key = "TOKENATOR_DEV_KEY"',
      ].join('\n'),
    );
    writeRollout(home, NOW, [tokenCountEvent({ input: 100, total: 100 })]);

    const unexpected = recorder(() => {
      throw new Error('no billing endpoint expected');
    });

    const usage = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: {},
      fetch: unexpected.impl,
    });

    expect(unexpected.calls).toHaveLength(0);
    expect(usage.mode).toBe('custom');
    expect(usage.plan).toBe('Tokenator');
    expect(usage.summaryText).toBe('100 tok');
    expect(usage.error).toBeNull();
  });

  it('reports unavailable when Codex has no config, auth or sessions', async () => {
    const home = makeHome();
    const usage = await getCodexUsage({ homeDir: home, now: () => NOW, env: {} });

    expect(usage.status).toBe('unavailable');
    expect(usage.mode).toBe('none');
    expect(usage.summaryText).toBe('n/a');
    expect(usage.windows).toEqual([]);
    expect(usage.todayTokens).toBeNull();
    expect(usage.error).toBe('Codex is not configured or has no local sessions');
  });

  it('reads Enterprise spend_control.individual_limit and hides empty credits', async () => {
    const home = makeHome();
    writeFile(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5.4"\n');
    writeFile(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'ent_token', account_id: 'org_ent26' } }),
    );
    writeRollout(home, NOW, [
      tokenCountEvent({
        input: 5_000,
        output: 1_000,
        total: 6_000,
        lastTotal: 500,
        contextWindow: 400_000,
        credits: { has_credits: false, unlimited: false, balance: null },
        planType: 'ent26',
      }),
    ]);

    const chatgpt = recorder(() =>
      jsonResponse({
        plan_type: 'ent26',
        rate_limit: { primary_window: null, secondary_window: null },
        spend_control: {
          individual_limit: { remaining_percent: 68, reset_at: RESET_EPOCH },
        },
        credits: { has_credits: false, unlimited: false, balance: null },
      }),
    );

    const usage = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: {},
      fetch: chatgpt.impl,
    });

    expect(chatgpt.calls[0]?.headers['User-Agent']).toBe('codex-cli');
    expect(chatgpt.calls[0]?.headers['OpenAI-Beta']).toBe('codex-1');
    expect(chatgpt.calls[0]?.headers.originator).toBe('Codex Desktop');
    expect(usage.status).toBe('ok');
    expect(usage.plan).toBe('ent26');
    expect(usage.windows).toEqual([
      {
        id: 'monthly',
        label: 'Monthly',
        model: null,
        percentRemaining: 68,
        used: null,
        remaining: null,
        limit: null,
        unit: 'percent',
        resetsAt: RESET_ISO,
        unlimited: false,
      },
    ]);
    expect(usage.primaryPercent).toBe(68);
    expect(usage.summaryText).toBe('68%');
    expect(usage.tone).toBe('ok');
  });

  it('reads Enterprise individual_limit from local rollout and app-server fallback', async () => {
    const home = makeHome();
    writeFile(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5.4"\n');
    writeRollout(home, NOW, [
      tokenCountEvent({
        input: 1_000,
        total: 1_000,
        individualLimit: { remaining_percent: 42, resets_at: RESET_EPOCH },
        credits: { has_credits: false, unlimited: false, balance: null },
        planType: 'ent26',
      }),
    ]);

    const fromRollout = await getCodexUsage({ homeDir: home, now: () => NOW, env: {} });
    expect(fromRollout.windows).toHaveLength(1);
    expect(fromRollout.windows[0]).toMatchObject({
      id: 'monthly',
      label: 'Monthly',
      percentRemaining: 42,
      resetsAt: RESET_ISO,
    });
    expect(fromRollout.summaryText).toBe('42%');

    const rpcResult = parseAppServerRateLimits({
      rateLimits: {
        planType: 'ent26',
        individualLimit: { remainingPercent: 81, resetsAt: RESET_EPOCH },
        credits: { hasCredits: false, unlimited: false, balance: null },
      },
    });
    expect(rpcResult).toEqual({
      planType: 'ent26',
      windows: [
        {
          id: 'monthly',
          label: 'Monthly',
          model: null,
          percentRemaining: 81,
          used: null,
          remaining: null,
          limit: null,
          unit: 'percent',
          resetsAt: RESET_ISO,
          unlimited: false,
        },
      ],
    });

    const fromRpc = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: {},
      probeAppServer: async () => rpcResult,
    });
    expect(fromRpc.primaryPercent).toBe(81);
    expect(fromRpc.summaryText).toBe('81%');
  });

  it('respects CODEX_HOME when set to an absolute path', async () => {
    const home = makeHome();
    const customCodexHome = path.join(home, 'custom-codex');
    writeFile(path.join(customCodexHome, 'config.toml'), 'model = "gpt-5.4"\n');
    writeFile(
      path.join(customCodexHome, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'custom_home_tok' } }),
    );
    const api = recorder(() =>
      jsonResponse({
        plan_type: 'team',
        rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18_000 } },
      }),
    );

    const usage = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: { CODEX_HOME: customCodexHome },
      fetch: api.impl,
    });

    expect(usage.status).toBe('ok');
    expect(usage.plan).toBe('team');
    expect(usage.summaryText).toBe('80%');
  });
});

describe('Copilot usage', () => {
  it('uses premium interactions as the primary window when the plan has them', async () => {
    const home = makeHome();
    const gh = recordingExecFile('ghp_token_from_cli\n');
    const github = recorder(() =>
      jsonResponse({
        copilot_plan: 'business',
        login: 'octocat',
        quota_reset_date_utc: '2027-01-01T00:00:00Z',
        quota_snapshots: {
          premium_interactions: {
            has_quota: true,
            entitlement: 300,
            remaining: 45,
            percent_remaining: 15,
            unlimited: false,
            credits_used: 255,
          },
          chat: { has_quota: true, entitlement: 200, remaining: 200, percent_remaining: 100 },
        },
      }),
    );

    const usage = await getCopilotUsage({
      homeDir: home,
      now: () => NOW,
      env: {},
      fetch: github.impl,
      execFile: gh.impl,
    });

    expect(gh.calls[0]).toEqual(['gh', 'auth', 'token']);
    expect(github.calls[0]?.url).toBe(COPILOT_USAGE_URL);
    expect(github.calls[0]?.headers.Authorization).toBe('token ghp_token_from_cli');
    expect(usage.status).toBe('ok');
    expect(usage.mode).toBe('official');
    expect(usage.plan).toBe('Business');
    expect(usage.account).toBe('octocat');
    expect(usage.windows[0]).toMatchObject({
      id: 'premium_interactions',
      label: 'Premium requests',
      percentRemaining: 15,
      used: 255,
      remaining: 45,
      limit: 300,
      unit: 'requests',
      resetsAt: '2027-01-01T00:00:00.000Z',
      unlimited: false,
    });
    expect(usage.primaryPercent).toBe(15);
    expect(usage.summaryText).toBe('15%');
    expect(usage.tone).toBe('warn');
    expect(usage.resetsAt).toBe('2027-01-01T00:00:00.000Z');
    expect(JSON.stringify(usage)).not.toContain('ghp_token_from_cli');
  });

  it('skips an empty premium quota and falls back to chat', async () => {
    const home = makeHome();
    const github = recorder(() =>
      jsonResponse({
        copilot_plan: 'individual',
        quota_snapshots: {
          premium_interactions: {
            has_quota: false,
            entitlement: 0,
            remaining: 0,
            percent_remaining: 0,
            unlimited: false,
            credits_used: 0,
          },
          chat: {
            has_quota: true,
            entitlement: 200,
            remaining: 200,
            percent_remaining: 100,
            quota_remaining: 200,
            unlimited: false,
            credits_used: 0,
          },
          completions: {
            has_quota: true,
            entitlement: 2_000,
            remaining: 2_000,
            percent_remaining: 100,
            quota_remaining: 2_000,
            unlimited: false,
            credits_used: 0,
          },
        },
      }),
    );

    const usage = await getCopilotUsage({
      homeDir: home,
      now: () => NOW,
      env: { GH_TOKEN: 'ghp_env_token' },
      fetch: github.impl,
      execFile: async () => ({ stdout: '' }),
    });

    expect(github.calls[0]?.headers.Authorization).toBe('token ghp_env_token');
    expect(usage.windows.map((window) => window.id)).toEqual(['chat', 'completions']);
    expect(usage.windows[0]).toMatchObject({
      label: 'Chat',
      percentRemaining: 100,
      remaining: 200,
      limit: 200,
      used: 0,
      unit: 'requests',
    });
    expect(usage.primaryPercent).toBe(100);
    expect(usage.summaryText).toBe('100%');
    expect(usage.tone).toBe('ok');
  });

  it('shows an unlimited plan as infinite quota', async () => {
    const home = makeHome();
    const github = recorder(() =>
      jsonResponse({
        copilot_plan: 'enterprise',
        quota_snapshots: {
          premium_interactions: { has_quota: true, entitlement: 0, remaining: 0, unlimited: true },
        },
      }),
    );

    const usage = await getCopilotUsage({
      homeDir: home,
      now: () => NOW,
      env: { GITHUB_TOKEN: 'ghp_env_token' },
      fetch: github.impl,
    });

    expect(usage.windows[0]).toMatchObject({ id: 'premium_interactions', unlimited: true });
    expect(usage.primaryPercent).toBe(100);
    expect(usage.summaryText).toBe('∞');
    expect(usage.tone).toBe('ok');
  });

  it('reads the Copilot account from a JSONC config file with comments', async () => {
    const home = makeHome();
    writeFile(
      path.join(home, '.copilot', 'config.json'),
      [
        '// User settings belong in settings.json.',
        '// This file is managed automatically.',
        '{',
        '  "lastLoggedInUser": { "host": "https://github.com", "login": "SrgAleRin" }',
        '}',
      ].join('\n'),
    );
    const github = recorder(() =>
      jsonResponse({ copilot_plan: 'individual', quota_snapshots: {} }),
    );

    const usage = await getCopilotUsage({
      homeDir: home,
      now: () => NOW,
      env: { GH_TOKEN: 'ghp_env_token' },
      fetch: github.impl,
    });

    expect(parseJsonc('// c\n{ "a": 1 }')).toEqual({ a: 1 });
    expect(usage.account).toBe('SrgAleRin');
    expect(usage.status).toBe('ok');
    expect(usage.summaryText).toBe('ok');
  });

  it('asks the user to sign in when no GitHub token is available', async () => {
    const home = makeHome();
    const usage = await getCopilotUsage({
      homeDir: home,
      now: () => NOW,
      env: {},
      execFile: async () => {
        throw new Error('gh: command not found');
      },
    });

    expect(usage.status).toBe('unavailable');
    expect(usage.mode).toBe('none');
    expect(usage.summaryText).toBe('n/a');
    expect(usage.error).toContain('gh auth login');
    expect(JSON.stringify(usage)).not.toMatch(/gh[pousr]_[A-Za-z0-9]{8,}/);
  });

  it('reports a rejected token without echoing it', async () => {
    const home = makeHome();
    const rejected = recorder(() => jsonResponse({ message: 'Bad credentials' }, 401));

    const usage = await getCopilotUsage({
      homeDir: home,
      now: () => NOW,
      env: { GH_TOKEN: 'ghp_rejected_secret_value' },
      fetch: rejected.impl,
    });

    expect(usage.status).toBe('unavailable');
    expect(usage.mode).toBe('none');
    expect(usage.error).toContain('HTTP 401');
    expect(JSON.stringify(usage)).not.toContain('ghp_rejected_secret_value');
  });

  it('reports a server error and keeps the token out of the message', async () => {
    const home = makeHome();
    const broken = recorder(() => jsonResponse({ message: 'boom' }, 500));

    const usage = await getCopilotUsage({
      homeDir: home,
      now: () => NOW,
      env: { GH_TOKEN: 'ghp_server_error_secret' },
      fetch: broken.impl,
    });

    expect(usage.status).toBe('error');
    expect(usage.summaryText).toBe('error');
    expect(usage.error).toBe('http 500');
    expect(JSON.stringify(usage)).not.toContain('ghp_server_error_secret');
  });

  it('sanitizes a throwing transport that mentions the token', async () => {
    const home = makeHome();
    const failing = recorder(() => {
      throw new Error('request failed for token ghp_leaky_secret');
    });

    const usage = await getCopilotUsage({
      homeDir: home,
      now: () => NOW,
      env: { GH_TOKEN: 'ghp_leaky_secret' },
      fetch: failing.impl,
    });

    expect(usage.status).toBe('error');
    expect(usage.error).not.toContain('ghp_leaky_secret');
    expect(usage.error).toContain('[redacted]');
  });

  it('falls back to Copilot CLI user cache when gh is unavailable', async () => {
    const home = makeHome();
    const localAppData = path.join(home, 'AppData', 'Local');
    writeFile(
      path.join(home, '.copilot', 'config.json'),
      JSON.stringify({
        lastLoggedInUser: { host: 'https://github.com', login: 'biz-user' },
      }),
    );
    writeFile(
      path.join(localAppData, 'copilot', 'copilot-user-cache.json'),
      [
        '// Disposable cache for Copilot user responses.',
        JSON.stringify({
          copilotUserCache: {
            'v1:entry': {
              retrievedAt: new Date(NOW.getTime() - 60_000).toISOString(),
              response: {
                login: 'biz-user',
                copilot_plan: 'copilot_for_business',
                endpoints: { api: 'https://api.business.githubcopilot.com' },
                quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
                quota_snapshots: {
                  premium_interactions: {
                    has_quota: true,
                    entitlement: 300,
                    remaining: 210,
                    percent_remaining: 70,
                    unlimited: false,
                  },
                },
              },
            },
          },
        }),
      ].join('\n'),
    );

    const usage = await getCopilotUsage({
      homeDir: home,
      now: () => NOW,
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData },
      execFile: async () => {
        throw new Error('gh: not found');
      },
    });

    expect(usage.status).toBe('ok');
    expect(usage.mode).toBe('official');
    expect(usage.plan).toBe('Business');
    expect(usage.account).toBe('biz-user');
    expect(usage.primaryPercent).toBe(70);
    expect(usage.summaryText).toBe('70%');
    expect(usage.windows[0]).toMatchObject({
      id: 'premium_interactions',
      remaining: 210,
      limit: 300,
    });
  });

  it('prefers the Copilot CLI cache when gh is signed in to a different account', async () => {
    const home = makeHome();
    const localAppData = path.join(home, 'AppData', 'Local');
    writeFile(
      path.join(home, '.copilot', 'config.json'),
      JSON.stringify({
        lastLoggedInUser: { host: 'https://github.com', login: 'work-user' },
      }),
    );
    writeFile(
      path.join(localAppData, 'copilot', 'copilot-user-cache.json'),
      JSON.stringify({
        copilotUserCache: {
          work: {
            retrievedAt: NOW.toISOString(),
            response: {
              login: 'work-user',
              copilot_plan: 'copilot_for_enterprise',
              quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
              quota_snapshots: {
                premium_interactions: {
                  has_quota: true,
                  entitlement: 1000,
                  remaining: 800,
                  percent_remaining: 80,
                },
              },
            },
          },
        },
      }),
    );
    const personalGh = recorder(() =>
      jsonResponse({
        login: 'personal-user',
        access_type_sku: 'free_limited_copilot',
        copilot_plan: 'individual',
        quota_snapshots: {
          chat: { has_quota: true, entitlement: 50, remaining: 50, percent_remaining: 100 },
        },
      }),
    );

    const usage = await getCopilotUsage({
      homeDir: home,
      now: () => NOW,
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData, GH_TOKEN: 'ghp_personal' },
      fetch: personalGh.impl,
    });

    expect(usage.status).toBe('ok');
    expect(usage.account).toBe('work-user');
    expect(usage.plan).toBe('Enterprise');
    expect(usage.summaryText).toBe('80%');
  });

  it('uses Windows GitHub CLI hosts.yml and Enterprise hostname when configured', async () => {
    const home = makeHome();
    const appData = path.join(home, 'AppData', 'Roaming');
    writeFile(
      path.join(home, '.copilot', 'config.json'),
      JSON.stringify({
        lastLoggedInUser: { host: 'https://acme.ghe.com', login: 'eng' },
      }),
    );
    writeFile(
      path.join(appData, 'GitHub CLI', 'hosts.yml'),
      [
        'github.com:',
        '  oauth_token: gho_personal',
        'acme.ghe.com:',
        '  oauth_token: gho_ent',
      ].join('\n'),
    );
    const api = recorder(() =>
      jsonResponse({
        login: 'eng',
        copilot_plan: 'enterprise',
        quota_snapshots: {
          premium_interactions: {
            has_quota: true,
            entitlement: 500,
            remaining: 250,
            percent_remaining: 50,
          },
        },
      }),
    );

    const usage = await getCopilotUsage({
      homeDir: home,
      now: () => NOW,
      platform: 'win32',
      env: { APPDATA: appData },
      execFile: async () => {
        throw new Error('gh unavailable');
      },
      fetch: api.impl,
    });

    expect(api.calls[0]?.url).toBe('https://acme.ghe.com/api/v3/copilot_internal/user');
    expect(api.calls[0]?.headers.Authorization).toBe('token gho_ent');
    expect(usage.plan).toBe('Enterprise');
    expect(usage.summaryText).toBe('50%');
  });
});

describe('Claude usage', () => {
  it('reads rolling windows and plan tier from OAuth credentials', async () => {
    const home = makeHome();
    writeFile(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'claude_oauth_secret',
          refreshToken: 'claude_refresh_secret',
          subscriptionType: 'max',
          rateLimitTier: 'default_claude_max_5x',
        },
      }),
    );
    const anthropic = recorder(() =>
      jsonResponse({
        five_hour: { utilization: 24, resets_at: '2026-12-05T15:00:00.000Z' },
        seven_day: { utilization: 40, resets_at: '2026-12-10T00:00:00.000Z' },
        extra_usage: {
          is_enabled: true,
          monthly_limit: 5000,
          used_credits: 1250,
          decimal_places: 2,
          currency: 'USD',
        },
      }),
    );

    const usage = await getClaudeUsage({
      homeDir: home,
      now: () => NOW,
      platform: 'win32',
      env: {},
      fetch: anthropic.impl,
    });

    expect(anthropic.calls[0]?.url).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(anthropic.calls[0]?.headers.Authorization).toBe('Bearer claude_oauth_secret');
    expect(anthropic.calls[0]?.headers['anthropic-beta']).toBe('oauth-2025-04-20');
    expect(usage.status).toBe('ok');
    expect(usage.mode).toBe('official');
    expect(usage.plan).toBe('Max 5x');
    expect(usage.primaryPercent).toBe(76);
    expect(usage.summaryText).toBe('76%');
    expect(usage.windows.map((window) => window.id)).toEqual([
      'primary',
      'secondary',
      'extra_usage',
    ]);
    expect(usage.windows[2]).toMatchObject({
      used: 12.5,
      limit: 50,
      remaining: 37.5,
      percentRemaining: 75,
    });
    expect(JSON.stringify(usage)).not.toContain('claude_oauth_secret');
  });

  it('reports the model display name on scoped weekly windows', async () => {
    const home = makeHome();
    writeFile(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'claude_scoped_secret',
          subscriptionType: 'max',
        },
      }),
    );
    const anthropic = recorder(() =>
      jsonResponse({
        five_hour: { utilization: 20, resets_at: '2026-12-05T15:00:00.000Z' },
        seven_day: { utilization: 40, resets_at: '2026-12-10T00:00:00.000Z' },
        limits: [
          {
            kind: 'weekly_scoped',
            percent: 35,
            resets_at: '2026-12-10T00:00:00.000Z',
            scope: { model: { display_name: 'Opus 4.5' } },
          },
        ],
      }),
    );

    const usage = await getClaudeUsage({
      homeDir: home,
      now: () => NOW,
      platform: 'win32',
      env: {},
      fetch: anthropic.impl,
    });

    expect(usage.status).toBe('ok');
    expect(usage.windows[0]).toMatchObject({ id: 'primary', model: null });
    expect(usage.windows[1]).toMatchObject({ id: 'secondary', model: null });
    expect(usage.windows[2]).toMatchObject({
      id: 'weekly_opus_4_5',
      label: 'Opus 4.5 weekly',
      model: 'Opus 4.5',
      percentRemaining: 65,
      unit: 'percent',
      unlimited: false,
    });
  });

  it('uses monthly spend as primary window on spend-only Team/Enterprise plans', async () => {
    const home = makeHome();
    writeFile(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'claude_ent_secret',
          subscriptionType: 'enterprise',
        },
      }),
    );
    const anthropic = recorder(() =>
      jsonResponse({
        spend: {
          enabled: true,
          used: { amount_minor: 3000, exponent: 2, currency: 'USD' },
          limit: { amount_minor: 10000, exponent: 2, currency: 'USD' },
        },
      }),
    );

    const usage = await getClaudeUsage({
      homeDir: home,
      now: () => NOW,
      platform: 'win32',
      env: {},
      fetch: anthropic.impl,
    });

    expect(usage.status).toBe('ok');
    expect(usage.plan).toBe('Enterprise');
    expect(usage.windows).toHaveLength(1);
    expect(usage.windows[0]).toMatchObject({
      id: 'monthly',
      label: 'Monthly',
      percentRemaining: 70,
      used: 30,
      limit: 100,
    });
    expect(usage.primaryPercent).toBe(70);
    expect(usage.summaryText).toBe('70%');
  });

  it('returns unavailable when Claude Code is not signed in', async () => {
    const home = makeHome();
    const usage = await getClaudeUsage({
      homeDir: home,
      now: () => NOW,
      platform: 'win32',
      env: {},
    });

    expect(usage.status).toBe('unavailable');
    expect(usage.mode).toBe('none');
    expect(usage.summaryText).toBe('n/a');
  });
});

describe('UsageService', () => {
  it('caches a snapshot, honors force, shares one refresh and omits unconfigured providers', async () => {
    const home = makeHome();
    let requests = 0;
    const github: UsageFetch = async () => {
      requests += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return jsonResponse({
        copilot_plan: 'individual',
        quota_snapshots: {
          chat: { has_quota: true, entitlement: 200, remaining: 150, percent_remaining: 75 },
        },
      });
    };
    const service = new UsageService({
      homeDir: home,
      platform: 'win32',
      env: { GH_TOKEN: 'ghp_cache_secret' },
      now: () => NOW,
      fetch: github,
    });

    const [first, concurrent] = await Promise.all([service.getSnapshot(), service.getSnapshot()]);
    expect(requests).toBe(1);
    expect(first).toBe(concurrent);
    expect(first.providers.map((provider) => provider.provider)).toEqual(['copilot']);
    expect(first.providers[0]?.summaryText).toBe('75%');

    const cached = await service.getSnapshot();
    expect(cached).toBe(first);
    expect(requests).toBe(1);

    const refreshed = await service.getSnapshot({ force: true });
    expect(requests).toBe(2);
    expect(refreshed).not.toBe(first);
    expect(refreshed.providers[0]?.status).toBe('ok');
  });

  it('notifies onSnapshot only after a real refresh and swallows listener failures', async () => {
    const home = makeHome();
    let requests = 0;
    const seen: UsageSnapshot[] = [];
    const github: UsageFetch = async () => {
      requests += 1;
      return jsonResponse({
        copilot_plan: 'individual',
        quota_snapshots: {
          chat: { has_quota: true, entitlement: 200, remaining: 150, percent_remaining: 75 },
        },
      });
    };
    const service = new UsageService({
      homeDir: home,
      platform: 'win32',
      env: { GH_TOKEN: 'ghp_listener_secret' },
      now: () => NOW,
      fetch: github,
      onSnapshot: (snapshot) => {
        seen.push(snapshot);
        throw new Error('listener failed');
      },
    });

    const first = await service.getSnapshot();
    expect(first.providers[0]?.status).toBe('ok');
    expect(seen).toEqual([first]);

    const cached = await service.getSnapshot();
    expect(cached).toBe(first);
    expect(seen).toHaveLength(1);
    expect(requests).toBe(1);

    const forced = await service.getSnapshot({ force: true });
    expect(forced).not.toBe(first);
    expect(seen).toEqual([first, forced]);
    expect(requests).toBe(2);
  });

  it('returns every configured provider and never throws when a dependency explodes', async () => {
    const home = makeHome();
    writeFile(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'claude_boom_token' } }),
    );
    const service = new UsageService({
      homeDir: home,
      platform: 'win32',
      env: { GH_TOKEN: 'ghp_secret' },
      now: () => NOW,
      execFile: async () => {
        throw new Error('exec failed');
      },
      fetch: async () => {
        throw new Error('network down');
      },
    });

    const snapshot = await service.getSnapshot();
    expect(snapshot.fetchedAt).toBe(NOW.toISOString());
    // Codex has no config/sessions so it stays hidden; Copilot and Claude are
    // configured and surface their transport errors without throwing.
    expect(snapshot.providers.map((provider) => provider.provider)).toEqual(['copilot', 'claude']);
    expect(snapshot.providers.every((provider) => provider.status === 'error')).toBe(true);
  });

  const totals: UsageTokenTotals = {
    inputTokens: 100,
    cachedInputTokens: 50,
    cacheWriteTokens: 0,
    outputTokens: 25,
    reasoningTokens: 10,
    totalTokens: 175,
    sessions: 2,
  };

  it('adds a pi locals entry only when pi is active and the index has totals', async () => {
    const home = makeHome();
    const base = {
      homeDir: home,
      platform: 'win32' as const,
      env: {},
      now: () => NOW,
      fetch: (async () => {
        throw new Error('offline');
      }) satisfies UsageFetch,
      execFile: (async () => {
        throw new Error('gh missing');
      }) satisfies UsageExecFile,
    };
    const active = new UsageService({
      ...base,
      localTokens: (source) => (source === 'pi' ? totals : null),
      isHarnessActive: (id) => id === 'pi',
    });
    const snapshot = await active.getSnapshot();
    expect(snapshot.locals).toEqual([
      {
        source: 'pi',
        label: 'pi',
        todayTokens: totals,
        fetchedAt: NOW.toISOString(),
      },
    ]);

    const disabled = new UsageService({
      ...base,
      localTokens: (source) => (source === 'pi' ? totals : null),
      isHarnessActive: () => false,
    });
    expect((await disabled.getSnapshot()).locals).toEqual([]);

    const unwired = new UsageService(base);
    expect((await unwired.getSnapshot()).locals).toEqual([]);
  });

  it('prefers indexed today totals over the Codex rollout scan', async () => {
    const home = makeHome();
    writeFile(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5.4"\n');
    writeRollout(home, NOW, [tokenCountEvent({ input: 10, output: 5, total: 15 })]);

    const scanned = await getCodexUsage({ homeDir: home, now: () => NOW, env: {} });
    expect(scanned.todayTokens?.totalTokens).toBe(15);

    const indexed = await getCodexUsage({
      homeDir: home,
      now: () => NOW,
      env: {},
      localTokens: (source) => (source === 'codex' ? totals : null),
    });
    expect(indexed.todayTokens).toEqual(totals);
  });

  it('prefers indexed today totals for Copilot and leaves them null without the index', async () => {
    const home = makeHome();
    const github = recorder(() =>
      jsonResponse({
        login: 'octocat',
        copilot_plan: 'individual',
        quota_snapshots: {
          chat: { has_quota: true, entitlement: 200, remaining: 150, percent_remaining: 75 },
        },
      }),
    );
    const options = {
      homeDir: home,
      now: () => NOW,
      env: { GH_TOKEN: 'ghp_rate_limit_secret' },
      fetch: github.impl,
    };

    const indexed = await getCopilotUsage({
      ...options,
      localTokens: (source) => (source === 'copilot' ? totals : null),
    });
    expect(indexed.status).toBe('ok');
    expect(indexed.todayTokens).toEqual(totals);

    const scanned = await getCopilotUsage(options);
    expect(scanned.status).toBe('ok');
    expect(scanned.todayTokens).toBeNull();
  });
});
