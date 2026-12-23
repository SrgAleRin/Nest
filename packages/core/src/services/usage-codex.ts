import { spawn } from 'node:child_process';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  emptyTokenTotals,
  formatCompactTokens,
  toneForPercentRemaining,
  type ProviderUsage,
  type UsageTokenTotals,
  type UsageWindow,
} from './usage-types.js';
import {
  asRecord,
  defaultHomeDir,
  defaultUsageFetch,
  emptyProviderUsage,
  failedProviderUsage,
  fetchJson,
  num,
  text,
  toIsoTimestamp,
  type UsageFetch,
  type UsageProviderOptions,
} from './usage-net.js';

/** How many rollout files one refresh may read: sessions on disk number in the hundreds. */
const ROLLOUT_SCAN_LIMIT = 25;
/** Only the tail of a rollout is read; the last `token_count` event sits there. */
const ROLLOUT_TAIL_BYTES = 256 * 1024;
/** A long tool transcript can push the last `token_count` out of the tail. */
const ROLLOUT_FALLBACK_BYTES = 4 * 1024 * 1024;
/** Yesterday and the day before cover a session that ran past local midnight. */
const ROLLOUT_LOOKBACK_DAYS = 2;
/** Bound on the optional `codex app-server` JSON-RPC probe. */
const APP_SERVER_TIMEOUT_MS = 8_000;

/** ChatGPT OAuth usage endpoint used by Codex itself. */
const OFFICIAL_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';

export interface CodexProviderConfig {
  name: string | null;
  baseUrl: string | null;
  envKey: string | null;
}

export interface CodexConfig {
  model: string | null;
  modelProvider: string | null;
  providers: Map<string, CodexProviderConfig>;
}

interface CodexAuth {
  accessToken: string;
  accountId: string | null;
}

interface CodexTokenEvent {
  totalUsage: Record<string, unknown> | null;
  lastUsage: Record<string, unknown> | null;
  modelContextWindow: number | null;
  rateLimits: Record<string, unknown> | null;
}

interface RolloutFile {
  filePath: string;
  mtimeMs: number;
}

interface CodexLocalUsage {
  todayTokens: UsageTokenTotals | null;
  lastContextWindow: { usedTokens: number; maxTokens: number } | null;
  rateLimits: Record<string, unknown> | null;
  planType: string | null;
  scannedFiles: number;
}

interface OfficialQuotaReading {
  windows: UsageWindow[];
  planType: string | null;
}

interface CustomBilling {
  windows: UsageWindow[];
  primaryPercent: number | null;
  summaryText: string;
}

/** Optional RPC override used in tests; defaults to spawning `codex app-server`. */
export type CodexAppServerProbe = (options: {
  codexDir: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}) => Promise<OfficialQuotaReading | null>;

export interface CodexUsageOptions extends UsageProviderOptions {
  /** Overrides the `codex app-server` RPC fallback in tests. */
  probeAppServer?: CodexAppServerProbe;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line.charAt(index);
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#') return line.slice(0, index);
  }
  return line;
}

function parseTomlValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    const close = trimmed.lastIndexOf('"');
    if (close <= 0) return null;
    return trimmed.slice(1, close).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (trimmed.startsWith("'")) {
    const close = trimmed.lastIndexOf("'");
    if (close <= 0) return null;
    return trimmed.slice(1, close);
  }
  const bare = trimmed.split(/\s+/)[0] ?? '';
  return bare || null;
}

function splitSection(header: string): string[] {
  return header
    .split('.')
    .map((part) => parseTomlValue(part) ?? part.trim())
    .filter((part) => part.length > 0);
}

/**
 * A tolerant reader for the handful of keys this service needs. Codex writes a
 * large TOML file with hooks, MCP servers and per-model overrides; only
 * `model_provider` and `[model_providers.*]` matter here, and a line we do not
 * understand must never hide the ones we do.
 */
export function parseCodexConfig(source: string): CodexConfig {
  const config: CodexConfig = { model: null, modelProvider: null, providers: new Map() };
  let section: string[] = [];
  for (const rawLine of source.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      section = splitSection(header[1] ?? '');
      continue;
    }
    const separator = line.indexOf('=');
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim();
    if (!key) continue;
    const value = parseTomlValue(line.slice(separator + 1));
    if (!section.length) {
      if (key === 'model') config.model = value;
      else if (key === 'model_provider') config.modelProvider = value;
      continue;
    }
    if (section.length !== 2 || section[0] !== 'model_providers') continue;
    const id = section[1] as string;
    const provider = config.providers.get(id) ?? { name: null, baseUrl: null, envKey: null };
    if (key === 'name') provider.name = value;
    else if (key === 'base_url') provider.baseUrl = value;
    else if (key === 'env_key') provider.envKey = value;
    config.providers.set(id, provider);
  }
  return config;
}

function resolveCodexDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  const configured = text(env.CODEX_HOME);
  if (configured && path.isAbsolute(configured)) return configured;
  return path.join(homeDir, '.codex');
}

function dayKey(date: Date, utc: boolean): string {
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  const month = (utc ? date.getUTCMonth() : date.getMonth()) + 1;
  const day = utc ? date.getUTCDate() : date.getDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function dateParts(date: Date, utc: boolean): string[] {
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  const month = (utc ? date.getUTCMonth() : date.getMonth()) + 1;
  const day = utc ? date.getUTCDate() : date.getDate();
  return [String(year), String(month).padStart(2, '0'), String(day).padStart(2, '0')];
}

async function readDirSafe(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch {
    return [];
  }
}

async function readFileSafe(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function readTail(filePath: string, maxBytes: number): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, 'r');
    const stats = await handle.stat();
    const start = Math.max(0, stats.size - maxBytes);
    const length = stats.size - start;
    if (length <= 0) return '';
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function parseTokenEvents(source: string): CodexTokenEvent[] {
  const events: CodexTokenEvent[] = [];
  for (const line of source.split(/\r?\n/)) {
    if (!line.includes('token_count')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // A tail read starts mid-line, so the first line is often partial.
      continue;
    }
    const record = asRecord(parsed);
    if (!record || record.type !== 'event_msg') continue;
    const payload = asRecord(record.payload);
    if (!payload || payload.type !== 'token_count') continue;
    const info = asRecord(payload.info);
    events.push({
      totalUsage: info ? asRecord(info.total_token_usage) : null,
      lastUsage: info ? asRecord(info.last_token_usage) : null,
      modelContextWindow: info ? num(info.model_context_window) : null,
      rateLimits: asRecord(payload.rate_limits),
    });
  }
  return events;
}

function tokenTotalsFrom(raw: Record<string, unknown> | null): UsageTokenTotals | null {
  if (!raw) return null;
  const input = num(raw.input_tokens);
  const cached = num(raw.cached_input_tokens) ?? 0;
  const output = num(raw.output_tokens);
  const reasoning = num(raw.reasoning_output_tokens) ?? 0;
  const total = num(raw.total_tokens);
  if (input === null && output === null && total === null) return null;
  // Codex counts cached input inside `input_tokens`; the UI shows them apart.
  return {
    inputTokens: Math.max(0, (input ?? 0) - cached),
    cachedInputTokens: cached,
    cacheWriteTokens: 0,
    outputTokens: output ?? 0,
    reasoningTokens: reasoning,
    totalTokens: total ?? (input ?? 0) + (output ?? 0),
    sessions: 1,
  };
}

function addTotals(target: UsageTokenTotals, source: UsageTokenTotals): void {
  target.inputTokens += source.inputTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.cacheWriteTokens += source.cacheWriteTokens;
  target.outputTokens += source.outputTokens;
  target.reasoningTokens += source.reasoningTokens;
  target.totalTokens += source.totalTokens;
  target.sessions += 1;
}

function rolloutDirectories(sessionsDir: string, now: Date): string[] {
  const directories = new Set<string>();
  for (let offset = 0; offset <= ROLLOUT_LOOKBACK_DAYS; offset += 1) {
    const date = new Date(now.getTime() - offset * 86_400_000);
    directories.add(path.join(sessionsDir, ...dateParts(date, false)));
    directories.add(path.join(sessionsDir, ...dateParts(date, true)));
  }
  return [...directories];
}

async function collectRollouts(sessionsDir: string, now: Date): Promise<RolloutFile[]> {
  const files: RolloutFile[] = [];
  for (const directory of rolloutDirectories(sessionsDir, now)) {
    for (const name of await readDirSafe(directory)) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
      const filePath = path.join(directory, name);
      try {
        const stats = await stat(filePath);
        files.push({ filePath, mtimeMs: stats.mtimeMs });
      } catch {
        continue;
      }
    }
  }
  files.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return files.slice(0, ROLLOUT_SCAN_LIMIT);
}

function hasUsableRateLimits(raw: Record<string, unknown>): boolean {
  return windowsFromRateLimits(raw).length > 0;
}

/** Newest rollouts first, capped, so a hundred sessions still refresh fast. */
async function scanRollouts(codexDir: string, now: Date): Promise<CodexLocalUsage> {
  const files = await collectRollouts(path.join(codexDir, 'sessions'), now);
  // The tails are read together: a sequential read of 25 files costs more than
  // the whole refresh budget on a warm cache.
  const eventsByFile = await Promise.all(
    files.map(async (file) => {
      const tail = parseTokenEvents(await readTail(file.filePath, ROLLOUT_TAIL_BYTES));
      if (tail.length) return tail;
      return parseTokenEvents(await readTail(file.filePath, ROLLOUT_FALLBACK_BYTES));
    }),
  );
  const totals = emptyTokenTotals();
  let sessionsToday = 0;
  let lastContextWindow: { usedTokens: number; maxTokens: number } | null = null;
  let contextFound = false;
  let rateLimits: Record<string, unknown> | null = null;
  let planType: string | null = null;
  const localToday = dayKey(now, false);

  for (const [fileIndex, file] of files.entries()) {
    const events = eventsByFile[fileIndex] ?? [];
    if (!events.length) continue;
    const last = events[events.length - 1] as CodexTokenEvent;

    if (!contextFound) {
      const usedTokens = num(last.lastUsage?.total_tokens);
      if (usedTokens !== null && last.modelContextWindow && last.modelContextWindow > 0) {
        lastContextWindow = { usedTokens, maxTokens: last.modelContextWindow };
        contextFound = true;
      }
    }

    // Both the local and the UTC directory are scanned above, but a session
    // counts as today only on the local calendar: at 01:00 in UTC+3 the UTC
    // date still covers yesterday afternoon.
    const modified = new Date(file.mtimeMs);
    if (dayKey(modified, false) === localToday) {
      const eventTotals = tokenTotalsFrom(last.totalUsage);
      if (eventTotals) {
        addTotals(totals, eventTotals);
        sessionsToday += 1;
      }
    }

    for (let index = events.length - 1; index >= 0; index -= 1) {
      const raw = events[index]?.rateLimits;
      if (!raw) continue;
      planType ??= text(raw.plan_type);
      if (rateLimits) continue;
      if (hasUsableRateLimits(raw)) {
        rateLimits = raw;
        planType = text(raw.plan_type) ?? planType;
      }
    }
  }

  return {
    todayTokens: sessionsToday > 0 ? totals : null,
    lastContextWindow,
    rateLimits,
    planType,
    scannedFiles: files.length,
  };
}

async function readCodexConfig(codexDir: string): Promise<CodexConfig | null> {
  const source = await readFileSafe(path.join(codexDir, 'config.toml'));
  return source === null ? null : parseCodexConfig(source);
}

async function readCodexAuth(codexDir: string): Promise<CodexAuth | null> {
  const source = await readFileSafe(path.join(codexDir, 'auth.json'));
  if (!source) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  const tokens = asRecord(root?.tokens);
  const accessToken = text(tokens?.access_token);
  if (!accessToken) return null;
  return { accessToken, accountId: text(tokens?.account_id) ?? text(root?.account_id) };
}

function formatWindowLabel(minutes: number | null): string {
  if (minutes === null || !Number.isFinite(minutes) || minutes <= 0) return 'Window';
  if (minutes % 10_080 === 0) return 'Weekly';
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d window`;
  if (minutes % 60 === 0) return `${minutes / 60}h window`;
  return `${Math.round(minutes)}m window`;
}

function percentWindow(
  id: string,
  usedPercent: number | null,
  minutes: number | null,
  resetsAt: unknown,
  labelOverride?: string,
): UsageWindow | null {
  if (usedPercent === null) return null;
  return {
    id,
    label: labelOverride ?? formatWindowLabel(minutes),
    model: null,
    percentRemaining: clamp(100 - usedPercent, 0, 100),
    used: null,
    remaining: null,
    limit: null,
    unit: 'percent',
    resetsAt: toIsoTimestamp(resetsAt),
    unlimited: false,
  };
}

/**
 * Enterprise / Business workspaces (e.g. `ent26`) omit the rolling 5h/weekly
 * windows and report a monthly spend-control `individual_limit` instead.
 */
function monthlyIndividualWindow(raw: Record<string, unknown> | null): UsageWindow | null {
  if (!raw) return null;
  const remainingPercent = num(raw.remaining_percent) ?? num(raw.remainingPercent);
  const usedPercent = num(raw.used_percent) ?? num(raw.usedPercent);
  const resolvedRemaining =
    remainingPercent !== null
      ? clamp(remainingPercent, 0, 100)
      : usedPercent !== null
        ? clamp(100 - usedPercent, 0, 100)
        : null;
  if (resolvedRemaining === null) return null;
  return {
    id: 'monthly',
    label: 'Monthly',
    model: null,
    percentRemaining: resolvedRemaining,
    used: null,
    remaining: null,
    limit: null,
    unit: 'percent',
    resetsAt: toIsoTimestamp(raw.reset_at ?? raw.resets_at ?? raw.resetsAt),
    unlimited: false,
  };
}

/**
 * Only emit a Credits row when the account actually has credits or unlimited
 * billing; Enterprise responses include `{ has_credits: false, balance: null }`
 * which would otherwise render an empty `Credits —` row.
 */
function creditsWindow(raw: Record<string, unknown>): UsageWindow | null {
  const unlimited = raw.unlimited === true;
  const hasCredits = raw.has_credits === true || raw.hasCredits === true;
  const balance = num(raw.balance);
  if (!unlimited && !hasCredits) return null;
  if (!unlimited && balance === null) return null;
  return {
    id: 'credits',
    label: 'Credits',
    model: null,
    percentRemaining: unlimited ? 100 : null,
    used: null,
    remaining: balance,
    limit: null,
    unit: 'currency',
    resetsAt: null,
    unlimited,
  };
}

function windowsFromRateLimits(raw: Record<string, unknown> | null): UsageWindow[] {
  if (!raw) return [];
  const windows: UsageWindow[] = [];
  const primary = asRecord(raw.primary);
  if (primary) {
    const window = percentWindow(
      'primary',
      num(primary.used_percent) ?? num(primary.usedPercent),
      num(primary.window_minutes) ?? num(primary.windowDurationMins),
      primary.resets_at ?? primary.resetsAt,
    );
    if (window) windows.push(window);
  }
  const secondary = asRecord(raw.secondary);
  if (secondary) {
    const window = percentWindow(
      'secondary',
      num(secondary.used_percent) ?? num(secondary.usedPercent),
      num(secondary.window_minutes) ?? num(secondary.windowDurationMins),
      secondary.resets_at ?? secondary.resetsAt,
    );
    if (window) windows.push(window);
  }
  if (windows.length === 0) {
    const individual = asRecord(raw.individual_limit) ?? asRecord(raw.individualLimit);
    const monthly = monthlyIndividualWindow(individual);
    if (monthly) windows.push(monthly);
  }
  const credits = asRecord(raw.credits);
  const creditWindow = credits ? creditsWindow(credits) : null;
  if (creditWindow) windows.push(creditWindow);
  return windows;
}

/**
 * Parses `account/rateLimits/read` JSON-RPC result from `codex app-server`.
 * Exported for unit testing.
 */
export function parseAppServerRateLimits(result: unknown): OfficialQuotaReading | null {
  const root = asRecord(result);
  const rateLimits = asRecord(root?.rateLimits) ?? root;
  if (!rateLimits) return null;
  const windows = windowsFromRateLimits(rateLimits);
  const planType = text(rateLimits.planType) ?? text(rateLimits.plan_type);
  if (windows.length === 0 && !planType) return null;
  return { windows, planType };
}

/**
 * Spawns `codex -c approval_policy=never app-server` and performs a single
 * `account/rateLimits/read` JSON-RPC request. This works even when the local
 * access token needs refresh by Codex itself or on Enterprise accounts whose
 * quota comes back via `individualLimit`.
 */
async function defaultProbeAppServer(options: {
  codexDir: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<OfficialQuotaReading | null> {
  if (options.signal?.aborted) return null;
  return new Promise((resolve) => {
    let settled = false;
    let stdoutBuffer = '';
    let initId: number | null = null;
    let limitsId: number | null = null;
    let nextId = 0;

    const child = spawn('codex', ['-c', 'approval_policy=never', 'app-server'], {
      env: { ...options.env, CODEX_HOME: options.codexDir },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });

    const finish = (value: OfficialQuotaReading | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      try {
        child.kill();
      } catch {
        // Ignore termination failures if the process already exited.
      }
      resolve(value);
    };

    const onAbort = () => finish(null);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(null), APP_SERVER_TIMEOUT_MS);

    const sendRequest = (method: string, params: Record<string, unknown> = {}): number => {
      const id = ++nextId;
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return id;
    };

    const sendNotification = (method: string): void => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params: {} })}\n`);
    };

    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => finish(null));

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      let newlineIndex = stdoutBuffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = stdoutBuffer.slice(0, newlineIndex).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        newlineIndex = stdoutBuffer.indexOf('\n');
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const message = asRecord(parsed);
        if (!message || message.id == null) continue;
        if (message.id === initId) {
          try {
            sendNotification('initialized');
            limitsId = sendRequest('account/rateLimits/read');
          } catch {
            finish(null);
          }
          continue;
        }
        if (limitsId !== null && message.id === limitsId) {
          if (message.error) {
            finish(null);
            return;
          }
          finish(parseAppServerRateLimits(message.result));
          return;
        }
      }
    });

    try {
      initId = sendRequest('initialize', {
        clientInfo: { name: 'nest', version: '1.0.0' },
      });
    } catch {
      finish(null);
    }
  });
}

/**
 * The live ChatGPT endpoint wins over stale rollout limits. It is optional by
 * design: offline, expired token or a changed payload all fall back silently to
 * `codex app-server` or what the rollouts recorded.
 */
async function fetchOfficialUsage(
  auth: CodexAuth,
  fetchImpl: UsageFetch,
  signal?: AbortSignal,
): Promise<OfficialQuotaReading | null> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.accessToken}`,
    Accept: 'application/json',
    'User-Agent': 'codex-cli',
    'OpenAI-Beta': 'codex-1',
    originator: 'Codex Desktop',
  };
  if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId;
  let body: unknown;
  try {
    body = await fetchJson(fetchImpl, OFFICIAL_USAGE_URL, headers, signal);
  } catch {
    return null;
  }
  const record = asRecord(body);
  if (!record) return null;
  const rateLimit = asRecord(record.rate_limit);
  const windows: UsageWindow[] = [];
  const primary = rateLimit ? asRecord(rateLimit.primary_window) : null;
  if (primary) {
    const seconds = num(primary.limit_window_seconds);
    const window = percentWindow(
      'primary',
      num(primary.used_percent),
      seconds === null ? null : seconds / 60,
      primary.reset_at,
    );
    if (window) windows.push(window);
  }
  const secondary = rateLimit ? asRecord(rateLimit.secondary_window) : null;
  if (secondary) {
    const seconds = num(secondary.limit_window_seconds);
    const window = percentWindow(
      'secondary',
      num(secondary.used_percent),
      seconds === null ? null : seconds / 60,
      secondary.reset_at,
    );
    if (window) windows.push(window);
  }
  if (windows.length === 0) {
    const spendControl = asRecord(record.spend_control);
    const individual = spendControl ? asRecord(spendControl.individual_limit) : null;
    const monthly = monthlyIndividualWindow(individual);
    if (monthly) windows.push(monthly);
  }
  const credits = asRecord(record.credits);
  const creditWindow = credits ? creditsWindow(credits) : null;
  if (creditWindow) windows.push(creditWindow);
  return { windows, planType: text(record.plan_type) };
}

interface BillingEndpoint {
  origin: string;
  hostname: string;
}

/** Only a parsed HTTPS URL can name a billing endpoint. */
function parseBillingEndpoint(baseUrl: string): BillingEndpoint | null {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:') return null;
    const hostname = url.hostname.toLowerCase();
    return hostname ? { origin: url.origin, hostname } : null;
  } catch {
    return null;
  }
}

/**
 * Host, never substring: a key must not travel to a foreign host just because
 * a path or query happens to mention a reseller.
 */
function isTokenatorHost(hostname: string): boolean {
  return (
    hostname === 'tokenator.top' ||
    hostname === 'tokenator.cloud' ||
    hostname.endsWith('.tokenator.top') ||
    hostname.endsWith('.tokenator.cloud')
  );
}

function isKodikRouterHost(hostname: string): boolean {
  return (
    hostname === 'kodikrouter.ru' ||
    hostname === 'kodikrouter.com' ||
    hostname.endsWith('.kodikrouter.ru') ||
    hostname.endsWith('.kodikrouter.com')
  );
}

/** Tokenator publishes a prepaid token package, so "package" is the window. */
async function fetchTokenatorBilling(
  origin: string,
  apiKey: string,
  fetchImpl: UsageFetch,
  signal?: AbortSignal,
): Promise<CustomBilling | null> {
  let body: unknown;
  try {
    body = await fetchJson(
      fetchImpl,
      `${origin}/v1/tokens`,
      {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal,
    );
  } catch {
    return null;
  }
  const record = asRecord(body);
  if (!record) return null;
  const limit = num(record.limit);
  const used = num(record.used);
  const remaining = num(record.remaining);
  const percent =
    limit !== null && limit > 0 && remaining !== null
      ? clamp(Math.round((remaining / limit) * 100), 0, 100)
      : null;
  const window: UsageWindow = {
    id: 'package',
    label: 'Package',
    model: null,
    percentRemaining: percent,
    used,
    remaining,
    limit,
    unit: 'tokens',
    resetsAt: null,
    unlimited: false,
  };
  return {
    windows: [window],
    primaryPercent: percent,
    summaryText:
      percent !== null ? `${percent}%` : remaining !== null ? formatCompactTokens(remaining) : 'ok',
  };
}

/** KodikRouter bills a ruble wallet with a monthly spend cap. */
async function fetchKodikRouterBilling(
  origin: string,
  apiKey: string,
  fetchImpl: UsageFetch,
  signal?: AbortSignal,
): Promise<CustomBilling | null> {
  let body: unknown;
  try {
    body = await fetchJson(
      fetchImpl,
      `${origin}/v1/billing/summary`,
      {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal,
    );
  } catch {
    return null;
  }
  const record = asRecord(body);
  if (!record) return null;
  const balance = num(record.credit_balance);
  const spent = num(record.spend_month_to_date);
  const limit = num(record.spend_limit_rub);
  const currency = text(record.currency) ?? 'RUB';
  const percent =
    limit !== null && limit > 0 && spent !== null
      ? clamp(Math.round(100 - (spent / limit) * 100), 0, 100)
      : null;
  const windows: UsageWindow[] = [
    {
      id: 'balance',
      label: 'Balance',
      model: null,
      percentRemaining: null,
      used: null,
      remaining: balance,
      limit: null,
      unit: 'currency',
      resetsAt: null,
      unlimited: false,
    },
    {
      id: 'spend',
      label: 'Month spend',
      model: null,
      percentRemaining: percent,
      used: spent,
      remaining: limit !== null && spent !== null ? Math.max(0, limit - spent) : null,
      limit,
      unit: 'currency',
      resetsAt: null,
      unlimited: false,
    },
  ];
  return {
    windows,
    primaryPercent: percent,
    summaryText:
      percent !== null
        ? `${percent}%`
        : balance !== null
          ? `${formatCompactTokens(Math.round(balance))} ${currency}`
          : 'ok',
  };
}

async function fetchCustomBilling(
  endpoint: BillingEndpoint,
  apiKey: string,
  fetchImpl: UsageFetch,
  signal?: AbortSignal,
): Promise<CustomBilling | null> {
  const { origin, hostname } = endpoint;
  if (isTokenatorHost(hostname)) return fetchTokenatorBilling(origin, apiKey, fetchImpl, signal);
  if (isKodikRouterHost(hostname)) {
    return fetchKodikRouterBilling(origin, apiKey, fetchImpl, signal);
  }
  return null;
}

function applyLocalUsage(
  entry: ProviderUsage,
  local: CodexLocalUsage,
  indexed: UsageTokenTotals | null,
): void {
  entry.todayTokens = indexed ?? local.todayTokens;
  entry.lastContextWindow = local.lastContextWindow;
}

function hasQuotaWindow(windows: readonly UsageWindow[]): boolean {
  return windows.some((window) => window.percentRemaining !== null);
}

/**
 * Codex usage from local rollouts, with a live overlay when the account is an
 * official OpenAI one and a balance call when a known reseller is configured.
 */
export async function getCodexUsage(options: CodexUsageOptions = {}): Promise<ProviderUsage> {
  const now = options.now?.() ?? new Date();
  const fetchedAt = now.toISOString();
  const homeDir = options.homeDir ?? defaultHomeDir();
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? defaultUsageFetch;
  const codexDir = resolveCodexDir(homeDir, env);
  // Any token this refresh touches is offered to the sanitizer, so an
  // unexpected failure can never echo it into the panel.
  const secrets: string[] = [];

  try {
    const config = await readCodexConfig(codexDir);
    const auth = await readCodexAuth(codexDir);
    if (auth) secrets.push(auth.accessToken);
    const local = await scanRollouts(codexDir, now);

    if (!config && !auth && local.scannedFiles === 0) {
      const missing = emptyProviderUsage('codex', 'Codex', fetchedAt);
      missing.status = 'unavailable';
      missing.mode = 'none';
      missing.summaryText = 'n/a';
      missing.error = 'Codex is not configured or has no local sessions';
      return missing;
    }

    const activeId = config?.modelProvider ?? null;
    const customId = activeId && activeId !== 'openai' ? activeId : null;
    const custom = customId
      ? (config?.providers.get(customId) ?? { name: customId, baseUrl: null, envKey: null })
      : null;

    const entry = emptyProviderUsage('codex', 'Codex', fetchedAt);

    if (custom) {
      const providerName = custom.name ?? config?.model ?? 'Custom provider';
      entry.mode = 'custom';
      entry.status = 'ok';
      entry.plan = providerName;
      applyLocalUsage(entry, local, options.localTokens?.('codex') ?? null);

      const endpoint = custom.baseUrl ? parseBillingEndpoint(custom.baseUrl) : null;
      if (endpoint) entry.account = endpoint.hostname;
      const apiKey = custom.envKey ? env[custom.envKey] : undefined;
      if (apiKey) secrets.push(apiKey);
      const billing =
        apiKey && endpoint
          ? await fetchCustomBilling(endpoint, apiKey, fetchImpl, options.signal)
          : null;

      if (billing) {
        entry.windows = billing.windows;
        entry.primaryPercent = billing.primaryPercent;
        entry.summaryText = billing.summaryText;
        entry.tone = toneForPercentRemaining(billing.primaryPercent);
        entry.resetsAt = billing.windows.find((window) => window.resetsAt)?.resetsAt ?? null;
      } else {
        entry.primaryPercent = null;
        entry.summaryText = local.todayTokens
          ? `${formatCompactTokens(local.todayTokens.totalTokens)} tok`
          : providerName;
        entry.tone = 'neutral';
      }
      return entry;
    }

    entry.mode = 'official';
    entry.status = 'ok';
    applyLocalUsage(entry, local, options.localTokens?.('codex') ?? null);

    const live = auth ? await fetchOfficialUsage(auth, fetchImpl, options.signal) : null;
    // When `wham/usage` is unreachable or omits percentage windows (e.g. an
    // expired token or an enterprise account whose quota only arrives through
    // Codex's own app-server), try `codex app-server` before falling back to
    // rollout files. Only probe when `auth.json` exists or the caller supplied
    // an explicit probe, so unit tests without Codex never spawn a real binary.
    const shouldProbeAppServer =
      options.probeAppServer !== undefined || (auth !== null && !options.fetch);
    const rpc =
      (!live || !hasQuotaWindow(live.windows)) && shouldProbeAppServer
        ? await (options.probeAppServer ?? defaultProbeAppServer)({
            codexDir,
            env,
            ...(options.signal ? { signal: options.signal } : {}),
          })
        : null;

    const rolloutWindows = windowsFromRateLimits(local.rateLimits);
    const windows =
      live && hasQuotaWindow(live.windows)
        ? live.windows
        : rpc && hasQuotaWindow(rpc.windows)
          ? rpc.windows
          : live && live.windows.length > 0
            ? live.windows
            : rpc && rpc.windows.length > 0
              ? rpc.windows
              : rolloutWindows;
    entry.windows = windows;
    entry.plan = live?.planType ?? rpc?.planType ?? local.planType;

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
      entry.summaryText = local.todayTokens
        ? `${formatCompactTokens(local.todayTokens.totalTokens)} tok`
        : 'ok';
      entry.tone = 'neutral';
    }
    return entry;
  } catch (error) {
    return failedProviderUsage('codex', 'Codex', fetchedAt, error, secrets);
  }
}
