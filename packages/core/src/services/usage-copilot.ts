import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { toneForPercentRemaining, type ProviderUsage, type UsageWindow } from './usage-types.js';
import {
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
  type UsageProviderOptions,
} from './usage-net.js';

/** Undocumented but stable endpoint the Copilot extension itself calls. */
const COPILOT_USAGE_URL = 'https://api.github.com/copilot_internal/user';
const GH_TOKEN_TIMEOUT_MS = 4_000;
const SIGN_IN_HINT = 'Sign in with GitHub CLI (gh auth login) to view Copilot quota';

interface SnapshotSpec {
  key: 'premium_interactions' | 'chat' | 'completions';
  label: string;
}

/** Order matters: premium requests are the quota a user actually watches. */
const SNAPSHOT_SPECS: readonly SnapshotSpec[] = [
  { key: 'premium_interactions', label: 'Premium requests' },
  { key: 'chat', label: 'Chat' },
  { key: 'completions', label: 'Completions' },
];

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

/**
 * `~/.copilot/config.json` is JSONC: it opens with `//` comment lines. Only
 * whole-line comments are dropped, because a value may be a URL whose `//`
 * must survive.
 */
export function parseJsonc(source: string): unknown {
  const stripped = source
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');
  try {
    return JSON.parse(stripped) as unknown;
  } catch {
    return null;
  }
}

async function readCopilotAccount(homeDir: string): Promise<string | null> {
  const source = await readFileSafe(path.join(homeDir, '.copilot', 'config.json'));
  if (!source) return null;
  const config = asRecord(parseJsonc(source));
  const user = asRecord(config?.lastLoggedInUser);
  return text(user?.login);
}

/** `~/.config/gh/hosts.yml` is the last resort when `gh` itself cannot run. */
async function readGhHostsToken(homeDir: string): Promise<string | null> {
  const source = await readFileSafe(path.join(homeDir, '.config', 'gh', 'hosts.yml'));
  if (!source) return null;
  for (const line of source.split(/\r?\n/)) {
    const match = /^\s*oauth_token:\s*(\S+)\s*$/.exec(line);
    if (match) {
      const token = match[1];
      if (token) return token.replace(/^['"]|['"]$/g, '');
    }
  }
  return null;
}

/**
 * The token never leaves this module: it is used for one request header and is
 * passed to the sanitizer, so no error can echo it.
 */
async function resolveGitHubToken(options: UsageProviderOptions): Promise<string | null> {
  const env = options.env ?? process.env;
  const fromEnv = text(env.GH_TOKEN) ?? text(env.GITHUB_TOKEN);
  if (fromEnv) return fromEnv;
  const exec = options.execFile ?? defaultUsageExecFile;
  try {
    const result = await exec('gh', ['auth', 'token'], {
      windowsHide: true,
      timeout: GH_TOKEN_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const token = text(result.stdout);
    if (token) return token;
  } catch {
    // gh missing or not logged in; the config fallback below may still work.
  }
  return readGhHostsToken(options.homeDir ?? defaultHomeDir());
}

function snapshotWindow(
  spec: SnapshotSpec,
  raw: Record<string, unknown>,
  globalResetsAt: string | null,
): UsageWindow | null {
  const entitlement = num(raw.entitlement);
  const unlimited = raw.unlimited === true;
  const hasQuota = raw.has_quota;
  const active = unlimited || hasQuota !== false || (entitlement !== null && entitlement > 0);
  if (!active) return null;

  const remaining = num(raw.remaining) ?? num(raw.quota_remaining);
  const reportedPercent = num(raw.percent_remaining);
  let percentRemaining: number | null = null;
  if (unlimited) {
    percentRemaining = 100;
  } else if (reportedPercent !== null) {
    percentRemaining = clamp(reportedPercent, 0, 100);
  } else if (entitlement !== null && entitlement > 0 && remaining !== null) {
    percentRemaining = clamp(Math.round((remaining / entitlement) * 100), 0, 100);
  }

  const creditsUsed = num(raw.credits_used);
  const used =
    entitlement !== null && remaining !== null ? Math.max(0, entitlement - remaining) : creditsUsed;

  return {
    id: spec.key,
    label: spec.label,
    percentRemaining,
    used,
    remaining,
    limit: entitlement,
    unit: 'requests',
    resetsAt: toIsoTimestamp(raw.quota_reset_at) ?? globalResetsAt,
    unlimited,
  };
}

function buildWindows(
  snapshots: Record<string, unknown>,
  globalResetsAt: string | null,
): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const spec of SNAPSHOT_SPECS) {
    const raw = asRecord(snapshots[spec.key]);
    if (!raw) continue;
    const window = snapshotWindow(spec, raw, globalResetsAt);
    if (window) windows.push(window);
  }
  return windows;
}

/**
 * GitHub Copilot quota from a token the user already has: `gh auth token`, an
 * environment token, or the gh hosts file. No token, no Copilot plan, or a
 * rejected token each produce a readable state instead of an exception.
 */
export async function getCopilotUsage(options: UsageProviderOptions = {}): Promise<ProviderUsage> {
  const now = options.now?.() ?? new Date();
  const fetchedAt = now.toISOString();
  const homeDir = options.homeDir ?? defaultHomeDir();
  const fetchImpl = options.fetch ?? defaultUsageFetch;
  const entry = emptyProviderUsage('copilot', 'Copilot', fetchedAt);

  let token: string | null = null;
  try {
    token = await resolveGitHubToken(options);
  } catch {
    token = null;
  }

  if (!token) {
    entry.status = 'unavailable';
    entry.mode = 'none';
    entry.summaryText = 'n/a';
    entry.error = SIGN_IN_HINT;
    return entry;
  }

  entry.account = await readCopilotAccount(homeDir).catch(() => null);

  try {
    const result = await requestJson(
      fetchImpl,
      COPILOT_USAGE_URL,
      {
        Authorization: `token ${token}`,
        Accept: 'application/json',
        'User-Agent': 'Nest-Desktop',
      },
      options.signal,
    );

    if (!result.ok) {
      const sanitized = sanitizeMessage(result.message ?? 'usage request failed', [token]);
      if (result.status === 401 || result.status === 403) {
        entry.status = 'unavailable';
        entry.mode = 'none';
        entry.summaryText = 'n/a';
        entry.error = `GitHub rejected the Copilot token (HTTP ${result.status}). Run gh auth login again`;
        return entry;
      }
      if (result.status === 404) {
        entry.status = 'unavailable';
        entry.mode = 'none';
        entry.summaryText = 'n/a';
        entry.error = 'GitHub Copilot quota is not available for this account';
        return entry;
      }
      entry.status = 'error';
      entry.summaryText = 'error';
      entry.error = sanitized;
      return entry;
    }

    const body = asRecord(result.body);
    if (!body) {
      entry.status = 'error';
      entry.summaryText = 'error';
      entry.error = 'Copilot usage response was not an object';
      return entry;
    }

    entry.mode = 'official';
    entry.status = 'ok';
    entry.plan = text(body.copilot_plan);
    entry.account = text(body.login) ?? entry.account;

    const globalResetsAt =
      toIsoTimestamp(body.quota_reset_date_utc) ?? toIsoTimestamp(body.quota_reset_date);
    const snapshots = asRecord(body.quota_snapshots) ?? {};
    const windows = buildWindows(snapshots, globalResetsAt);
    entry.windows = windows;

    const metered = windows.filter((window) => !window.unlimited);
    const primary =
      metered.find((window) => window.id === 'premium_interactions') ?? metered[0] ?? null;
    entry.primaryPercent = primary?.percentRemaining ?? (windows.length ? 100 : null);
    entry.resetsAt = globalResetsAt ?? primary?.resetsAt ?? null;
    entry.tone = toneForPercentRemaining(entry.primaryPercent);

    if (primary?.unlimited || (windows.length > 0 && metered.length === 0)) {
      entry.summaryText = '∞';
      entry.tone = 'ok';
    } else if (entry.primaryPercent !== null) {
      entry.summaryText = `${Math.round(entry.primaryPercent)}%`;
    } else {
      entry.summaryText = 'ok';
    }
    return entry;
  } catch (error) {
    return failedProviderUsage('copilot', 'Copilot', fetchedAt, error, [token]);
  }
}
