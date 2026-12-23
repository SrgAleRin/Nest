import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  toneForPercentRemaining,
  type ProviderUsage,
  type UsageTokenTotals,
  type UsageWindow,
} from './usage-types.js';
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

const DEFAULT_GITHUB_HOST = 'github.com';
const GH_TIMEOUT_MS = 6_000;
/** Copilot CLI refreshes its cache regularly; ignore entries older than 7 days. */
const CACHE_MAX_AGE_MS = 7 * 86_400_000;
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

interface CopilotCliAccount {
  login: string;
  host: string;
}

interface CachedCopilotResponse {
  body: Record<string, unknown>;
  retrievedAtMs: number;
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

/**
 * `~/.copilot/config.json` and `copilot-user-cache.json` are JSONC: they open
 * with `//` comment lines. Only whole-line comments are dropped, because a
 * value may be a URL whose `//` must survive.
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

function normalizeHost(raw: unknown): string {
  const value = text(raw);
  if (!value) return DEFAULT_GITHUB_HOST;
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    return url.hostname.toLowerCase() || DEFAULT_GITHUB_HOST;
  } catch {
    return DEFAULT_GITHUB_HOST;
  }
}

function copilotUsageUrl(host: string): string {
  return host === DEFAULT_GITHUB_HOST
    ? 'https://api.github.com/copilot_internal/user'
    : `https://${host}/api/v3/copilot_internal/user`;
}

function copilotConfigPaths(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const copilotHome = text(env.COPILOT_HOME);
  if (copilotHome && path.isAbsolute(copilotHome)) {
    return [path.join(copilotHome, 'config.json')];
  }
  const paths = [path.join(homeDir, '.copilot', 'config.json')];
  if (platform === 'linux') {
    const xdgConfig = text(env.XDG_CONFIG_HOME);
    if (xdgConfig && path.isAbsolute(xdgConfig)) {
      paths.push(path.join(xdgConfig, 'copilot', 'config.json'));
    }
  }
  return paths;
}

function copilotCachePaths(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const paths: string[] = [];
  const copilotHome = text(env.COPILOT_HOME);
  if (copilotHome && path.isAbsolute(copilotHome)) {
    paths.push(path.join(copilotHome, 'copilot-user-cache.json'));
  }
  if (platform === 'darwin') {
    paths.push(path.join(homeDir, 'Library', 'Caches', 'copilot', 'copilot-user-cache.json'));
  } else if (platform === 'win32') {
    const localAppData = text(env.LOCALAPPDATA) ?? path.join(homeDir, 'AppData', 'Local');
    paths.push(path.join(localAppData, 'copilot', 'copilot-user-cache.json'));
  } else {
    const xdgCache = text(env.XDG_CACHE_HOME);
    const cacheBase =
      xdgCache && path.isAbsolute(xdgCache) ? xdgCache : path.join(homeDir, '.cache');
    paths.push(path.join(cacheBase, 'copilot', 'copilot-user-cache.json'));
  }
  return paths;
}

async function readCopilotAccount(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<CopilotCliAccount | null> {
  for (const configPath of copilotConfigPaths(homeDir, env, platform)) {
    const source = await readFileSafe(configPath);
    if (!source) continue;
    const config = asRecord(parseJsonc(source));
    if (!config) continue;
    const candidates = [
      asRecord(config.lastLoggedInUser),
      asRecord(asArray(config.loggedInUsers)[0]),
      asRecord(asArray(config.logged_in_users)[0]),
    ];
    for (const user of candidates) {
      const login = text(user?.login);
      if (login) return { login, host: normalizeHost(user?.host) };
    }
  }
  return null;
}

function cacheMatchesHost(response: Record<string, unknown>, expectedHost: string): boolean {
  const endpoints = asRecord(response.endpoints);
  const api = text(endpoints?.api);
  if (!api) return true;
  const apiHost = normalizeHost(api);
  if (expectedHost === DEFAULT_GITHUB_HOST) {
    return (
      apiHost === 'githubcopilot.com' ||
      apiHost.endsWith('.githubcopilot.com') ||
      apiHost === 'github.com' ||
      apiHost.endsWith('.github.com')
    );
  }
  return apiHost === expectedHost || apiHost.endsWith(`.${expectedHost}`);
}

/**
 * Copilot CLI caches `/copilot_internal/user` responses on disk. Reading it
 * gives Business/Enterprise and non-`gh` users live quota without needing a
 * separate `gh auth login` session.
 */
async function readCopilotUserCache(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  nowMs: number,
  expectedAccount: CopilotCliAccount | null,
): Promise<CachedCopilotResponse | null> {
  const expectedLogin = expectedAccount?.login.toLowerCase() ?? null;
  const expectedHost = expectedAccount?.host ?? null;
  let best: CachedCopilotResponse | null = null;
  const distinctLogins = new Set<string>();

  for (const cachePath of copilotCachePaths(homeDir, env, platform)) {
    const source = await readFileSafe(cachePath);
    if (!source) continue;
    const parsed = asRecord(parseJsonc(source));
    const cache = asRecord(parsed?.copilotUserCache);
    if (!cache) continue;

    for (const rawEntry of Object.values(cache)) {
      const entry = asRecord(rawEntry);
      const response = asRecord(entry?.response);
      if (!response) continue;
      const login = text(response.login)?.toLowerCase();
      if (!login) continue;
      if (expectedLogin !== null && login !== expectedLogin) continue;
      if (expectedHost !== null && !cacheMatchesHost(response, expectedHost)) continue;

      distinctLogins.add(login);
      const retrievedAt = text(entry?.retrievedAt);
      const retrievedAtMs = retrievedAt ? Date.parse(retrievedAt) : Number.NaN;
      if (!Number.isFinite(retrievedAtMs) || nowMs - retrievedAtMs > CACHE_MAX_AGE_MS) continue;

      const resetsAt =
        toIsoTimestamp(response.quota_reset_date_utc) ?? toIsoTimestamp(response.quota_reset_date);
      if (resetsAt) {
        const resetMs = Date.parse(resetsAt);
        if (Number.isFinite(resetMs) && resetMs <= nowMs) continue;
      }

      if (!best || retrievedAtMs >= best.retrievedAtMs) {
        best = { body: response, retrievedAtMs };
      }
    }
    if (best) break;
  }

  // If no CLI login is configured and multiple logins sit in the cache, do not guess.
  if (expectedLogin === null && distinctLogins.size > 1) return null;
  return best;
}

function ghHostsPaths(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const paths: string[] = [];
  const ghConfigDir = text(env.GH_CONFIG_DIR);
  if (ghConfigDir && path.isAbsolute(ghConfigDir)) {
    paths.push(path.join(ghConfigDir, 'hosts.yml'));
  }
  if (platform === 'win32') {
    const appData = text(env.APPDATA) ?? path.join(homeDir, 'AppData', 'Roaming');
    paths.push(path.join(appData, 'GitHub CLI', 'hosts.yml'));
  }
  paths.push(path.join(homeDir, '.config', 'gh', 'hosts.yml'));
  return paths;
}

/**
 * `hosts.yml` is the last resort when `gh` itself cannot run. Honors the target
 * host section so a token for github.com is not sent to a GHE host.
 */
async function readGhHostsToken(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  host: string,
): Promise<string | null> {
  const target = host.toLowerCase();
  for (const hostsPath of ghHostsPaths(homeDir, env, platform)) {
    const source = await readFileSafe(hostsPath);
    if (!source) continue;
    let currentHost: string | null = null;
    for (const line of source.split(/\r?\n/)) {
      const hostMatch = /^([^\s:#][^:]*):\s*$/.exec(line);
      if (hostMatch) {
        currentHost = hostMatch[1]?.trim().toLowerCase() ?? null;
        continue;
      }
      if (currentHost !== null && currentHost !== target) continue;
      const tokenMatch = /^\s*oauth_token:\s*(\S+)\s*$/.exec(line);
      if (tokenMatch && tokenMatch[1]) {
        return tokenMatch[1].replace(/^['"]|['"]$/g, '');
      }
    }
  }
  return null;
}

/**
 * Calls `gh api /copilot_internal/user` directly, matching Orca: `gh` handles
 * Windows Credential Manager / macOS Keychain tokens and Enterprise hostnames.
 */
async function fetchViaGhApi(
  exec: UsageExecFile,
  host: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  const args =
    host === DEFAULT_GITHUB_HOST
      ? ['api', '/copilot_internal/user']
      : ['api', '--hostname', host, '/copilot_internal/user'];
  try {
    const result = await exec('gh', args, {
      windowsHide: true,
      timeout: GH_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    const raw = text(result.stdout);
    if (!raw || !raw.startsWith('{')) return null;
    return asRecord(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

/**
 * The token never leaves this module: it is used for one request header and is
 * passed to the sanitizer, so no error can echo it.
 */
async function resolveGitHubToken(
  options: UsageProviderOptions,
  host: string,
  platform: NodeJS.Platform,
): Promise<string | null> {
  const env = options.env ?? process.env;
  const fromEnv =
    host === DEFAULT_GITHUB_HOST
      ? (text(env.GH_TOKEN) ?? text(env.GITHUB_TOKEN))
      : (text(env.GH_ENTERPRISE_TOKEN) ?? text(env.GITHUB_ENTERPRISE_TOKEN));
  if (fromEnv) return fromEnv;
  const exec = options.execFile ?? defaultUsageExecFile;
  const args =
    host === DEFAULT_GITHUB_HOST ? ['auth', 'token'] : ['auth', 'token', '--hostname', host];
  try {
    const result = await exec('gh', args, {
      windowsHide: true,
      timeout: GH_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const token = text(result.stdout);
    if (token) return token;
  } catch {
    // gh missing or not logged in; the config fallback below may still work.
  }
  return readGhHostsToken(options.homeDir ?? defaultHomeDir(), env, platform, host);
}

function normalizePlan(body: Record<string, unknown>): string | null {
  if (text(body.access_type_sku) === 'free_limited_copilot') return 'Free';
  const raw = text(body.copilot_plan);
  if (!raw) return null;
  switch (raw.toLowerCase()) {
    case 'individual_max':
    case 'copilot_max':
      return 'Max';
    case 'individual_pro':
    case 'individual':
    case 'copilot_pro':
      return 'Pro';
    case 'individual_pro_plus':
    case 'copilot_pro_plus':
      return 'Pro+';
    case 'individual_free':
    case 'free':
      return 'Free';
    case 'business':
    case 'copilot_for_business':
      return 'Business';
    case 'enterprise':
    case 'copilot_for_enterprise':
      return 'Enterprise';
    default:
      return raw;
  }
}

function snapshotWindow(
  spec: SnapshotSpec,
  raw: Record<string, unknown>,
  globalResetsAt: string | null,
): UsageWindow | null {
  const entitlement = num(raw.entitlement);
  const unlimited = raw.unlimited === true;
  const hasQuota = raw.has_quota;
  if (!unlimited && (hasQuota === false || entitlement === 0)) return null;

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
    model: null,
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

function applyCopilotResponse(
  entry: ProviderUsage,
  body: Record<string, unknown>,
  fallbackLogin: string | null,
  todayTokens: UsageTokenTotals | null,
): ProviderUsage {
  entry.mode = 'official';
  entry.todayTokens = todayTokens;
  entry.status = 'ok';
  entry.error = null;
  entry.plan = normalizePlan(body);
  entry.account = text(body.login) ?? fallbackLogin;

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
}

/**
 * GitHub Copilot quota from a live `gh` token / `gh api` call, falling back to
 * Copilot CLI's own `copilot-user-cache.json` so Business/Enterprise accounts
 * and machines without `gh auth login` still report accurate quotas.
 */
export async function getCopilotUsage(options: UsageProviderOptions = {}): Promise<ProviderUsage> {
  const now = options.now?.() ?? new Date();
  const fetchedAt = now.toISOString();
  const homeDir = options.homeDir ?? defaultHomeDir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const fetchImpl = options.fetch ?? defaultUsageFetch;
  const exec = options.execFile ?? defaultUsageExecFile;
  const entry = emptyProviderUsage('copilot', 'Copilot', fetchedAt);

  const cliAccount = await readCopilotAccount(homeDir, env, platform).catch(() => null);
  const host = cliAccount?.host ?? DEFAULT_GITHUB_HOST;
  const cached = await readCopilotUserCache(
    homeDir,
    env,
    platform,
    now.getTime(),
    cliAccount,
  ).catch(() => null);

  entry.account = cliAccount?.login ?? text(cached?.body.login) ?? null;

  const useCacheIfAvailable = (): ProviderUsage | null => {
    if (!cached) return null;
    return applyCopilotResponse(
      entry,
      cached.body,
      entry.account,
      options.localTokens?.('copilot') ?? null,
    );
  };

  let token: string | null = null;
  try {
    token = await resolveGitHubToken(options, host, platform);
  } catch {
    token = null;
  }

  if (token) {
    try {
      const result = await requestJson(
        fetchImpl,
        copilotUsageUrl(host),
        {
          Authorization: `token ${token}`,
          Accept: 'application/json',
          'User-Agent': 'Nest-Desktop',
        },
        options.signal,
      );

      if (result.ok) {
        const body = asRecord(result.body);
        if (!body) {
          return (
            useCacheIfAvailable() ??
            Object.assign(entry, {
              status: 'error' as const,
              summaryText: 'error',
              error: 'Copilot usage response was not an object',
            })
          );
        }
        const liveLogin = text(body.login);
        // When `gh` is signed into a personal account while Copilot CLI uses a
        // work/business account, prefer the Copilot CLI cache for that account.
        if (
          cliAccount &&
          liveLogin &&
          liveLogin.toLowerCase() !== cliAccount.login.toLowerCase() &&
          cached
        ) {
          return applyCopilotResponse(
            entry,
            cached.body,
            cliAccount.login,
            options.localTokens?.('copilot') ?? null,
          );
        }
        return applyCopilotResponse(
          entry,
          body,
          entry.account,
          options.localTokens?.('copilot') ?? null,
        );
      }

      const fallback = useCacheIfAvailable();
      if (fallback) return fallback;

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
    } catch (error) {
      const fallback = useCacheIfAvailable();
      if (fallback) return fallback;
      return failedProviderUsage('copilot', 'Copilot', fetchedAt, error, [token]);
    }
  }

  // No token via env / `gh auth token` / hosts.yml: try `gh api` (works when
  // `gh` handles auth internally) and then Copilot CLI's own user cache.
  const viaGhApi = await fetchViaGhApi(exec, host, options.signal);
  if (viaGhApi) {
    const liveLogin = text(viaGhApi.login);
    if (
      cliAccount &&
      liveLogin &&
      liveLogin.toLowerCase() !== cliAccount.login.toLowerCase() &&
      cached
    ) {
      return applyCopilotResponse(
        entry,
        cached.body,
        cliAccount.login,
        options.localTokens?.('copilot') ?? null,
      );
    }
    return applyCopilotResponse(
      entry,
      viaGhApi,
      entry.account,
      options.localTokens?.('copilot') ?? null,
    );
  }

  const fallback = useCacheIfAvailable();
  if (fallback) return fallback;

  entry.status = 'unavailable';
  entry.mode = 'none';
  entry.summaryText = 'n/a';
  entry.error = SIGN_IN_HINT;
  return entry;
}
