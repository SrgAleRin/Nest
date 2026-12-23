import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { toneForPercentRemaining, type ProviderUsage, type UsageWindow } from './usage-types.js';
import {
  asArray,
  asRecord,
  defaultHomeDir,
  defaultUsageExecFile,
  defaultUsageFetch,
  emptyProviderUsage,
  failedProviderUsage,
  num,
  requestJson,
  sanitizeMessage,
  text,
  toIsoTimestamp,
  type UsageExecFile,
  type UsageProviderOptions,
} from './usage-net.js';

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_BETA_HEADER = 'oauth-2025-04-20';
const CLAUDE_USER_AGENT = 'claude-code/2.1.0';
const KEYCHAIN_SERVICE_PREFIX = 'Claude Code-credentials';
const KEYCHAIN_TIMEOUT_MS = 4_000;
const VALID_USERNAME_RE = /^[a-zA-Z0-9._-]+$/;

interface ClaudeCredentials {
  accessToken: string;
  planType: string | null;
  expiresAtMs: number | null;
  hasRefreshToken: boolean;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

async function readFileSafe(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

function resolveClaudeConfigDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  const configured = text(env.CLAUDE_CONFIG_DIR);
  if (configured && path.isAbsolute(configured)) return configured;
  return path.join(homeDir, '.claude');
}

function normalizeClaudePlan(subscriptionType: unknown, rateLimitTier: unknown): string | null {
  const raw = text(subscriptionType);
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const tier = text(rateLimitTier);
  const maxMultiplier = tier ? /(?:^|_)max_(\d+x)$/i.exec(tier)?.[1] : null;
  if (lower === 'max' && maxMultiplier) return `Max ${maxMultiplier.toLowerCase()}`;
  switch (lower) {
    case 'pro':
      return 'Pro';
    case 'max':
      return 'Max';
    case 'team':
      return 'Team';
    case 'enterprise':
      return 'Enterprise';
    case 'free':
      return 'Free';
    default:
      return raw
        .split(/[\s_-]+/)
        .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : ''))
        .join(' ');
  }
}

function parseClaudeCredentials(rawJson: string): ClaudeCredentials | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson) as unknown;
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  const oauth = asRecord(root?.claudeAiOauth);
  if (!oauth) return null;
  const accessToken = text(oauth.accessToken);
  if (!accessToken) return null;
  const expiresAt = num(oauth.expiresAt);
  return {
    accessToken,
    planType: normalizeClaudePlan(oauth.subscriptionType, oauth.rateLimitTier),
    expiresAtMs: expiresAt !== null && expiresAt > 0 ? expiresAt : null,
    hasRefreshToken: text(oauth.refreshToken) !== null,
  };
}

function macKeychainAccount(env: NodeJS.ProcessEnv): string {
  const candidate = text(env.USER) ?? text(env.USERNAME);
  if (candidate && VALID_USERNAME_RE.test(candidate)) return candidate;
  try {
    const info = os.userInfo().username;
    if (info && VALID_USERNAME_RE.test(info)) return info;
  } catch {
    // Fall through to the default Claude Code keychain account name.
  }
  return 'claude-code-user';
}

function macKeychainService(configDir?: string): string {
  if (!configDir) return KEYCHAIN_SERVICE_PREFIX;
  const suffix = createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8);
  return `${KEYCHAIN_SERVICE_PREFIX}-${suffix}`;
}

async function readMacKeychainCredentials(
  configDir: string,
  env: NodeJS.ProcessEnv,
  exec: UsageExecFile,
  signal?: AbortSignal,
): Promise<ClaudeCredentials | null> {
  const account = macKeychainAccount(env);
  const services = new Set<string>([macKeychainService(configDir)]);
  try {
    const resolved = await realpath(configDir);
    if (resolved !== configDir) services.add(macKeychainService(resolved));
  } catch {
    // Directory may not exist yet; keep the un-resolved service name.
  }
  if (!text(env.CLAUDE_CONFIG_DIR)) {
    services.add(macKeychainService());
  }

  for (const service of services) {
    try {
      const result = await exec(
        'security',
        ['find-generic-password', '-s', service, '-a', account, '-w'],
        {
          windowsHide: true,
          timeout: KEYCHAIN_TIMEOUT_MS,
          ...(signal ? { signal } : {}),
        },
      );
      const secret = text(result.stdout);
      if (!secret) continue;
      const parsed = parseClaudeCredentials(secret);
      if (parsed) return parsed;
    } catch {
      continue;
    }
  }
  return null;
}

async function resolveClaudeCredentials(
  options: UsageProviderOptions,
  configDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<ClaudeCredentials | null> {
  if (platform === 'darwin') {
    const fromKeychain = await readMacKeychainCredentials(
      configDir,
      env,
      options.execFile ?? defaultUsageExecFile,
      options.signal,
    );
    if (fromKeychain) return fromKeychain;
  }
  const source = await readFileSafe(path.join(configDir, '.credentials.json'));
  return source ? parseClaudeCredentials(source) : null;
}

function percentWindow(
  id: string,
  label: string,
  raw: Record<string, unknown> | null,
): UsageWindow | null {
  if (!raw) return null;
  const usedPercent = num(raw.utilization) ?? num(raw.used_percentage);
  if (usedPercent === null) return null;
  return {
    id,
    label,
    model: null,
    percentRemaining: clamp(100 - usedPercent, 0, 100),
    used: null,
    remaining: null,
    limit: null,
    unit: 'percent',
    resetsAt: toIsoTimestamp(raw.resets_at),
    unlimited: false,
  };
}

function moneyAmount(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const record = asRecord(value);
  if (!record) return null;
  const minor = num(record.amount_minor);
  if (minor === null) return null;
  const exponent = num(record.exponent) ?? 2;
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 6) return null;
  return minor / 10 ** exponent;
}

function spendWindowFromSpend(raw: Record<string, unknown> | null): UsageWindow | null {
  if (!raw) return null;
  const used = moneyAmount(raw.used);
  const cap = asRecord(raw.cap);
  const limit = moneyAmount(raw.limit) ?? (cap ? moneyAmount(cap.money) : null);
  const balance = moneyAmount(raw.balance);
  if (limit === null && balance === null) return null;
  const explicitPercent = num(raw.percent);
  const usedPercent =
    explicitPercent !== null
      ? clamp(explicitPercent, 0, 100)
      : limit !== null && limit > 0 && used !== null
        ? clamp((used / limit) * 100, 0, 100)
        : null;
  if (usedPercent === null && balance === null) return null;
  return {
    id: 'monthly',
    label: 'Monthly spend',
    model: null,
    percentRemaining: usedPercent !== null ? clamp(100 - usedPercent, 0, 100) : null,
    used,
    remaining: balance ?? (limit !== null && used !== null ? Math.max(0, limit - used) : null),
    limit,
    unit: 'currency',
    resetsAt: toIsoTimestamp(raw.resets_at),
    unlimited: false,
  };
}

function spendWindowFromExtraUsage(raw: Record<string, unknown> | null): UsageWindow | null {
  if (!raw) return null;
  const exponent = num(raw.decimal_places) ?? 2;
  const limit = moneyAmount({ amount_minor: raw.monthly_limit, exponent });
  if (limit === null || limit <= 0) return null;
  const used = moneyAmount({ amount_minor: raw.used_credits, exponent });
  const explicitPercent = num(raw.utilization);
  const usedPercent =
    used !== null
      ? clamp((used / limit) * 100, 0, 100)
      : explicitPercent !== null
        ? clamp(explicitPercent, 0, 100)
        : null;
  if (raw.is_enabled === false && usedPercent === null) return null;
  return {
    id: 'extra_usage',
    label: 'Extra usage',
    model: null,
    percentRemaining: usedPercent !== null ? clamp(100 - usedPercent, 0, 100) : null,
    used,
    remaining: used !== null ? Math.max(0, limit - used) : null,
    limit,
    unit: 'currency',
    resetsAt: toIsoTimestamp(raw.resets_at),
    unlimited: false,
  };
}

function scopedWeeklyWindows(body: Record<string, unknown>): UsageWindow[] {
  const extra: UsageWindow[] = [];
  for (const item of asArray(body.limits)) {
    const limit = asRecord(item);
    if (!limit || text(limit.kind) !== 'weekly_scoped') continue;
    const scope = asRecord(limit.scope);
    const model = asRecord(scope?.model);
    const modelName = text(model?.display_name);
    const usedPercent = num(limit.percent);
    if (!modelName || usedPercent === null) continue;
    extra.push({
      id: `weekly_${modelName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
      label: `${modelName} weekly`,
      model: modelName,
      percentRemaining: clamp(100 - usedPercent, 0, 100),
      used: null,
      remaining: null,
      limit: null,
      unit: 'percent',
      resetsAt: toIsoTimestamp(limit.resets_at),
      unlimited: false,
    });
  }
  return extra;
}

/**
 * Claude Code OAuth usage from `https://api.anthropic.com/api/oauth/usage`,
 * using credentials stored by Claude Code (`~/.claude/.credentials.json` or the
 * macOS Keychain). Missing credentials return `unavailable` so installations
 * without Claude Code stay hidden from the bar.
 */
export async function getClaudeUsage(options: UsageProviderOptions = {}): Promise<ProviderUsage> {
  const now = options.now?.() ?? new Date();
  const fetchedAt = now.toISOString();
  const homeDir = options.homeDir ?? defaultHomeDir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const fetchImpl = options.fetch ?? defaultUsageFetch;
  const configDir = resolveClaudeConfigDir(homeDir, env);
  const entry = emptyProviderUsage('claude', 'Claude', fetchedAt);

  const credentials = await resolveClaudeCredentials(options, configDir, env, platform);
  if (!credentials) {
    entry.status = 'unavailable';
    entry.mode = 'none';
    entry.summaryText = 'n/a';
    entry.error = 'Claude Code is not signed in';
    return entry;
  }

  entry.plan = credentials.planType;
  const secrets = [credentials.accessToken];

  try {
    const result = await requestJson(
      fetchImpl,
      CLAUDE_USAGE_URL,
      {
        Authorization: `Bearer ${credentials.accessToken}`,
        Accept: 'application/json',
        'anthropic-beta': CLAUDE_BETA_HEADER,
        'User-Agent': CLAUDE_USER_AGENT,
      },
      options.signal,
    );

    if (!result.ok) {
      if (result.status === 429) {
        entry.status = 'error';
        entry.summaryText = 'error';
        entry.error = 'Claude usage is rate limited right now';
        return entry;
      }
      if (result.status === 401 || result.status === 403) {
        entry.status = 'error';
        entry.summaryText = 'error';
        entry.error = credentials.hasRefreshToken
          ? 'Claude access token expired; usage updates the next time Claude runs'
          : `Anthropic rejected the Claude token (HTTP ${result.status}). Sign in again`;
        return entry;
      }
      entry.status = 'error';
      entry.summaryText = 'error';
      entry.error = sanitizeMessage(result.message ?? 'usage request failed', secrets);
      return entry;
    }

    const body = asRecord(result.body);
    if (!body) {
      entry.status = 'error';
      entry.summaryText = 'error';
      entry.error = 'Claude usage response was not an object';
      return entry;
    }

    const windows: UsageWindow[] = [];
    const fiveHour = percentWindow('primary', '5h window', asRecord(body.five_hour));
    if (fiveHour) windows.push(fiveHour);
    const sevenDay = percentWindow('secondary', 'Weekly', asRecord(body.seven_day));
    if (sevenDay) windows.push(sevenDay);
    for (const scoped of scopedWeeklyWindows(body)) {
      windows.push(scoped);
    }

    const spendWindow =
      spendWindowFromSpend(asRecord(body.spend)) ??
      spendWindowFromExtraUsage(asRecord(body.extra_usage));
    if (spendWindow) {
      // On plans with rolling 5h/weekly windows, extra usage is secondary;
      // on Team/Enterprise spend-only plans it is the primary monthly budget.
      if (!fiveHour && !sevenDay) {
        spendWindow.id = 'monthly';
        spendWindow.label = 'Monthly';
      }
      windows.push(spendWindow);
    }

    entry.mode = 'official';
    entry.status = 'ok';
    entry.windows = windows;

    const primary =
      windows.find((window) => window.id === 'primary') ??
      windows.find((window) => window.id === 'monthly') ??
      windows.find((window) => window.percentRemaining !== null) ??
      (windows.length ? windows[0] : null);
    entry.primaryPercent = primary?.percentRemaining ?? null;
    entry.resetsAt = primary?.resetsAt ?? null;

    if (entry.primaryPercent !== null) {
      entry.summaryText = `${Math.round(entry.primaryPercent)}%`;
      entry.tone = toneForPercentRemaining(entry.primaryPercent);
    } else {
      entry.summaryText = 'ok';
      entry.tone = 'neutral';
    }
    return entry;
  } catch (error) {
    return failedProviderUsage('claude', 'Claude', fetchedAt, error, secrets);
  }
}
