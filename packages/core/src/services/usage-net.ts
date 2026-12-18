import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import type {
  ProviderUsage,
  UsageProviderId,
  UsageSourceId,
  UsageTokenTotals,
} from './usage-types.js';

const execFileAsync = promisify(execFile);

/** Every usage request is bounded so refresh never hangs the panel. */
export const USAGE_HTTP_TIMEOUT_MS = 8_000;

export interface UsageHttpResponse {
  ok: boolean;
  status: number;
  text: string;
}

/** Injected in tests, so no test touches the network. */
export type UsageFetch = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<UsageHttpResponse>;

export interface UsageExecFileOptions {
  windowsHide?: boolean;
  timeout?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export type UsageExecFile = (
  file: string,
  args: string[],
  options: UsageExecFileOptions,
) => Promise<{ stdout: string }>;

export interface UsageProviderOptions {
  /** Defaults to `os.homedir()`; tests point this at a fixture directory. */
  homeDir?: string;
  /** Defaults to `process.env`; the source of `GH_TOKEN`, provider keys. */
  env?: NodeJS.ProcessEnv;
  /** Defaults to `process.platform`; injected so platform paths are testable. */
  platform?: NodeJS.Platform;
  /** Defaults to `new Date()`; injected so tests get stable timestamps. */
  now?: () => Date;
  /** Defaults to the global `fetch`, guarded to HTTPS and a short timeout. */
  fetch?: UsageFetch;
  /** Defaults to `child_process.execFile`, always called with an argv array. */
  execFile?: UsageExecFile;
  /** Aborted when the core shuts down so in-flight requests and `gh` stop immediately. */
  signal?: AbortSignal;
  /** Today's token totals of a local source from the history index; null when it has none. */
  localTokens?: (source: UsageSourceId) => UsageTokenTotals | null;
}

const REDACTED = '[redacted]';

/** A URL we are willing to call: HTTPS only, never a userinfo or weird scheme. */
export function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname);
  } catch {
    return false;
  }
}

export const defaultUsageFetch: UsageFetch = async (url, init) => {
  if (!isHttpsUrl(url)) throw new Error('usage requests must use https');
  const response = await fetch(url, {
    headers: init.headers,
    signal: init.signal ?? AbortSignal.timeout(USAGE_HTTP_TIMEOUT_MS),
  });
  return { ok: response.ok, status: response.status, text: await response.text() };
};

export const defaultUsageExecFile: UsageExecFile = async (file, args, options) => {
  const result = await execFileAsync(file, args, { ...options, encoding: 'utf8' });
  return { stdout: String(result.stdout) };
};

export function defaultHomeDir(): string {
  return os.homedir();
}

/**
 * A message that is safe to show and to log: no token, no key, no newlines that
 * would break a single-line summary. Providers pass their own secrets in.
 */
export function sanitizeMessage(message: unknown, secrets: readonly string[] = []): string {
  let text = message instanceof Error ? message.message : String(message ?? '');
  for (const secret of secrets) {
    if (secret && secret.length >= 4) text = text.split(secret).join(REDACTED);
  }
  text = text
    .replace(/\bgh[pousr]_[A-Za-z0-9]{8,}\b/g, REDACTED)
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, REDACTED)
    .replace(/\bBearer\s+[^\s"']+/gi, `Bearer ${REDACTED}`)
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, 200) : 'usage request failed';
}

export interface UsageHttpResult {
  ok: boolean;
  status: number;
  body: unknown;
  /** A short diagnostic with no body echo, so nothing secret can leak. */
  message: string | null;
}

/** One HTTPS request whose body is parsed, with the status kept for callers. */
export async function requestJson(
  fetchImpl: UsageFetch,
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<UsageHttpResult> {
  if (!isHttpsUrl(url)) {
    return { ok: false, status: 0, body: null, message: 'usage requests must use https' };
  }
  const timeoutSignal = AbortSignal.timeout(USAGE_HTTP_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetchImpl(url, {
    headers,
    signal: combinedSignal,
  });
  if (!response.ok) {
    return { ok: false, status: response.status, body: null, message: `http ${response.status}` };
  }
  try {
    return {
      ok: true,
      status: response.status,
      body: JSON.parse(response.text) as unknown,
      message: null,
    };
  } catch {
    return { ok: false, status: response.status, body: null, message: 'invalid json response' };
  }
}

/** `GET` a JSON document, throwing a sanitized error for the optional paths. */
export async function fetchJson(
  fetchImpl: UsageFetch,
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<unknown> {
  const result = await requestJson(fetchImpl, url, headers, signal);
  if (!result.ok) throw new Error(result.message ?? 'usage request failed');
  return result.body;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Epoch seconds or an ISO string, both appear in Codex payloads. Zero and
 * negative values mean "no reset", not 1970.
 */
export function toIsoTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const millis = value > 1e12 ? value : value * 1000;
    const date = new Date(millis);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) return toIsoTimestamp(Number(trimmed));
    const date = new Date(trimmed);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

/** The skeleton every provider starts from; fields are filled as data arrives. */
export function emptyProviderUsage(
  provider: UsageProviderId,
  label: string,
  fetchedAt: string,
): ProviderUsage {
  return {
    provider,
    label,
    status: 'unavailable',
    tone: 'neutral',
    mode: 'none',
    plan: null,
    account: null,
    summaryText: 'n/a',
    primaryPercent: null,
    windows: [],
    todayTokens: null,
    lastContextWindow: null,
    resetsAt: null,
    fetchedAt,
    error: null,
  };
}

/** One call that turns an unexpected provider failure into a readable entry. */
export function failedProviderUsage(
  provider: UsageProviderId,
  label: string,
  fetchedAt: string,
  message: unknown,
  secrets: readonly string[] = [],
): ProviderUsage {
  const entry = emptyProviderUsage(provider, label, fetchedAt);
  entry.status = 'error';
  entry.summaryText = 'error';
  entry.tone = 'neutral';
  entry.error = sanitizeMessage(message, secrets);
  return entry;
}
