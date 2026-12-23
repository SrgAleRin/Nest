import dns from 'node:dns';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, ipcMain, session, type IpcMainEvent } from 'electron';
import {
  PLUGIN_MAX_MESSAGE_BYTES,
  PluginHostToMainMessageSchema,
  PluginWorkspaceSessionsSchema,
  newId,
  type ExtensionRecord,
  type PluginCommandArgs,
  type PluginCommandState,
  type PluginPanelState,
  type PluginSettingValues,
  type PluginSlotSnapshot,
  type PluginStatusBarItemState,
  type PluginHostToMainMessage,
  type PluginSystemMetrics,
  type PluginSystemProcessMetric,
  type PluginSystemProcesses,
  type PluginWorkspaceSession,
  type PluginWorkspaceSessions,
  type Project,
  type SandboxExtensionManifest,
  type Session,
  type Task,
} from '@nest/shared';
import {
  NestError,
  SystemMetricsSampler,
  SystemProcessSampler,
  attributeProcesses,
  recordStartupSpawn,
  type AttributionRoot,
  type Core,
  type SystemMetricsBaseSample,
  type SystemProcessesSample,
} from '@nest/core';

/**
 * Sandboxed plugin runtime.
 *
 * Every running plugin gets its own hidden `BrowserWindow` on its own session
 * partition, its own preload and one channel. The window may only load the
 * plugin host document, every message it sends is size-checked, rate-limited
 * and validated against the manifest, and network access happens in the main
 * process behind an HTTPS allowlist with private-address rejection, so the
 * sandbox never gets a socket of its own.
 *
 * The URL and DNS helpers at the top are pure: they are the security core and
 * are unit-tested without Electron.
 */

const PLUGIN_HOST_CHANNEL = 'nest:plugin-host';
/** Time the host waits for `ready` after the document finished loading. */
const PLUGIN_STARTUP_TIMEOUT_MS = 10_000;
/** Sliding-window budget of sandbox-to-host messages. */
const PLUGIN_MESSAGE_RATE_LIMIT = 120;
const PLUGIN_MESSAGE_RATE_WINDOW_MS = 1000;
/** Restarts allowed for one plugin inside the window before it is faulted. */
const PLUGIN_RESTART_LIMIT = 3;
const PLUGIN_RESTART_WINDOW_MS = 60_000;
/** Concurrent HTTPS transfers one plugin may have in flight. */
const PLUGIN_MAX_CONCURRENT_REQUESTS = 4;
const PLUGIN_COMMAND_TIMEOUT_MS = 15_000;
/** Timeout and size cap of one restricted HTTPS request. */
const PLUGIN_NET_TIMEOUT_MS = 15_000;
const PLUGIN_NET_MAX_BYTES = 1024 * 1024;

/** Reserved call id the sandbox uses to report a failed startup. */
const INIT_CALL_ID = '__init__';

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const PRIVATE_HOST_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home'] as const;

/** True for a dotted quad or anything with a colon: an address, not a name. */
function isIpLiteral(value: string): boolean {
  return IPV4_PATTERN.test(value) || value.includes(':');
}

/** Names that can only ever mean the machine itself or the local network. */
function isPrivateHostName(value: string): boolean {
  if (value === 'localhost') return true;
  return PRIVATE_HOST_SUFFIXES.some((suffix) => value.endsWith(suffix));
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

const defaultLookup: DnsLookupFn = (hostname, options) => dns.promises.lookup(hostname, options);

/** Four octets of a dotted quad, or null when the text is not one. */
function parseIpv4(value: string): [number, number, number, number] | null {
  const match = IPV4_PATTERN.exec(value);
  if (!match) return null;
  const octets = match.slice(1).map((part) => Number(part));
  const [a, b, c, d] = octets;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  if ([a, b, c, d].some((octet) => octet > 255)) return null;
  return [a, b, c, d];
}

/** The eight hextets of an IPv6 address, or null when the text is not one. */
function parseIpv6(raw: string): number[] | null {
  let value = raw.trim().toLowerCase();
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (value.length === 0 || !/^[0-9a-f:.]+$/.test(value)) return null;

  // A dotted quad at the end stands for the last two hextets.
  let head = value;
  let tail: number[] = [];
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (dotted) {
    const octets = dotted.slice(1).map((part) => Number(part));
    const [a, b, c, d] = octets;
    if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
    if ([a, b, c, d].some((octet) => octet > 255)) return null;
    tail = [(a << 8) | b, (c << 8) | d];
    head = value.slice(0, dotted.index);
    if (head.endsWith(':') && !head.endsWith('::')) head = head.slice(0, -1);
  }

  let groups: string[];
  const double = head.indexOf('::');
  if (double >= 0) {
    if (head.indexOf('::', double + 1) >= 0) return null;
    const left = head.slice(0, double);
    const right = head.slice(double + 2);
    const leftParts = left.length > 0 ? left.split(':') : [];
    const rightParts = right.length > 0 ? right.split(':') : [];
    const fill = 8 - tail.length - leftParts.length - rightParts.length;
    if (fill < 0) return null;
    groups = [...leftParts, ...Array.from({ length: fill }, () => '0'), ...rightParts];
  } else {
    groups = head.length > 0 ? head.split(':') : [];
    if (groups.length + tail.length !== 8) return null;
  }

  const hextets: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    hextets.push(Number.parseInt(group, 16));
  }
  hextets.push(...tail);
  return hextets.length === 8 ? hextets : null;
}

function isPrivateIpv4(value: string): boolean {
  const octets = parseIpv4(value);
  // Anything that is not a plain dotted quad is refused rather than guessed at.
  if (!octets) return true;
  const [a, b, c] = octets;

  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 carrier NAT
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 documentation
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 documentation
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 documentation
  if (a >= 224) return true; // multicast, reserved and broadcast
  return false;
}

function isPrivateIpv6(value: string): boolean {
  const hextets = parseIpv6(value);
  if (!hextets) return true;
  const [first, second] = hextets;
  if (first === undefined || second === undefined) return true;

  // `::` and `::1`.
  const zeroPrefix = hextets.slice(0, 7).every((hextet) => hextet === 0);
  if (zeroPrefix && (hextets[7] === 0 || hextets[7] === 1)) return true;

  // `::ffff:a.b.c.d` and the deprecated `::a.b.c.d` carry an IPv4 address.
  const mapped =
    hextets.slice(0, 5).every((hextet) => hextet === 0) &&
    (hextets[5] === 0xffff || hextets[5] === 0);
  if (mapped) {
    const high = hextets[6] ?? 0;
    const low = hextets[7] ?? 0;
    return isPrivateIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }

  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (first === 0x2001 && second === 0x0db8) return true; // 2001:db8::/32 documentation
  return false;
}

/**
 * True for loopback, private, link-local, carrier-NAT, multicast, reserved and
 * unparseable addresses: everything a plugin must never reach.
 */
export function isPrivateIpAddress(ip: string): boolean {
  const value = ip.trim().toLowerCase();
  if (value.length === 0) return true;
  if (value.includes(':')) return isPrivateIpv6(value);
  return isPrivateIpv4(value);
}

/**
 * The only URL a plugin may ask the host to fetch.
 *
 * HTTPS only, default port only, no credentials, and the hostname has to be one
 * the user approved for this plugin: no wildcards, no IP literals, no
 * `localhost`. The private-address check runs on the hostname too, so an
 * approved `127.0.0.1` entry still cannot slip through.
 */
export function assertAllowedPluginHttpsUrl(rawUrl: string, allowedHosts: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new NestError('plugin_net_denied', 'The plugin request is not a valid URL');
  }
  if (url.protocol !== 'https:') {
    throw new NestError(
      'plugin_net_denied',
      `Plugins may only use https, not ${url.protocol || rawUrl}`,
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new NestError('plugin_net_denied', 'Credentials in the URL are not allowed');
  }
  if (url.port !== '' && url.port !== '443') {
    throw new NestError('plugin_net_denied', `Port ${url.port} is not allowed`);
  }
  const hostname = url.hostname.toLowerCase();
  if (hostname.length === 0 || !allowedHosts.includes(hostname)) {
    throw new NestError('plugin_net_denied', `Host ${hostname} is not allowed for this plugin`);
  }
  // The manifest schema only accepts public names, so an address literal or a
  // local-only name here means the allowlist itself is not trustworthy.
  if (isIpLiteral(hostname) || isPrivateHostName(hostname)) {
    throw new NestError('plugin_net_denied', `Host ${hostname} is not a public address`);
  }
  return url;
}

/**
 * Rejects a hostname that resolves to any private or loopback address, and one
 * that does not resolve at all. Every returned address is checked, so a name
 * with one public and one private answer is refused instead of raced.
 */
export async function assertSafePluginDns(
  hostname: string,
  lookupFn: DnsLookupFn = defaultLookup,
): Promise<void> {
  if (isPrivateHostName(hostname) || (isIpLiteral(hostname) && isPrivateIpAddress(hostname))) {
    throw new NestError('plugin_net_denied', `Host ${hostname} is not a public address`);
  }

  let addresses: ReadonlyArray<{ address: string; family: number }>;
  try {
    addresses = await lookupFn(hostname, { all: true });
  } catch {
    throw new NestError('plugin_net_denied', `Host ${hostname} does not resolve`);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new NestError('plugin_net_denied', `Host ${hostname} does not resolve`);
  }
  for (const entry of addresses) {
    if (isPrivateIpAddress(entry.address)) {
      throw new NestError(
        'plugin_net_denied',
        `Host ${hostname} resolves to the private address ${entry.address}`,
      );
    }
  }
}

export interface RestrictedHttpsRequestOptions {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** Hosts the user approved for this plugin; no wildcards. */
  allowedHosts: readonly string[];
  fetchImpl?: typeof fetch;
  lookupFn?: DnsLookupFn;
  /** Aborted when the plugin stops, faults or a command times out. */
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

/**
 * The one way a plugin reaches the network: the main process performs the
 * request after checking the URL and every resolved address, refuses redirects,
 * caps the body and aborts on the plugin's signal or its own timeout.
 */
export async function performRestrictedHttpsRequest(
  options: RestrictedHttpsRequestOptions,
): Promise<{ status: number; text: string }> {
  const target = assertAllowedPluginHttpsUrl(options.url, options.allowedHosts);
  await assertSafePluginDns(target.hostname, options.lookupFn);

  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? PLUGIN_NET_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? PLUGIN_NET_MAX_BYTES;
  const fetchImpl = options.fetchImpl ?? fetch;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  const abortFromPlugin = (): void => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) abortFromPlugin();
    else options.signal.addEventListener('abort', abortFromPlugin, { once: true });
  }

  try {
    const response = await fetchImpl(target.href, {
      method,
      ...(options.headers ? { headers: options.headers } : {}),
      ...(method === 'POST' && options.body !== undefined ? { body: options.body } : {}),
      redirect: 'manual',
      signal: controller.signal,
    });

    if (response.status >= 300 && response.status < 400) {
      throw new NestError('plugin_net_denied', 'Redirects are not followed for plugin requests');
    }
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new NestError(
        'plugin_net_too_large',
        `Response takes ${declared} bytes, at most ${maxBytes} allowed`,
      );
    }
    const text = await response.text();
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxBytes) {
      throw new NestError(
        'plugin_net_too_large',
        `Response takes ${bytes} bytes, at most ${maxBytes} allowed`,
      );
    }
    return { status: response.status, text };
  } catch (error) {
    if (error instanceof NestError) throw error;
    if (timedOut) {
      throw new NestError('plugin_timeout', `The plugin request took longer than ${timeoutMs} ms`);
    }
    if (controller.signal.aborted) {
      throw new NestError('plugin_net_aborted', 'The plugin request was aborted');
    }
    throw new NestError('plugin_net_failed', errorMessage(error));
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abortFromPlugin);
  }
}

export interface PluginHostUrlSource {
  /** Dev server URL from `ELECTRON_RENDERER_URL`, when an unpackaged run sets it. */
  devUrl?: string | undefined;
  /** Absolute path of the plugin host document the main process loads. */
  rendererFile: string;
}

/** The plugin host document: the only page a plugin window may load. */
export function pluginHostUrlFrom(source: PluginHostUrlSource): URL {
  if (source.devUrl) {
    try {
      const base = source.devUrl.endsWith('/') ? source.devUrl : `${source.devUrl}/`;
      return new URL('pluginHost.html', base);
    } catch {
      // A malformed dev URL must not widen the boundary: fall back to the file.
    }
  }
  return pathToFileURL(source.rendererFile);
}

function currentPluginHostUrl(): URL {
  return pluginHostUrlFrom({
    devUrl: app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL,
    rendererFile: path.join(__dirname, '../renderer/pluginHost.html'),
  });
}

export interface PluginHostRequestDetails {
  url: string;
  resourceType: string;
}

/**
 * Whether the plugin window may request this URL at all.
 *
 * Only the host document and the module scripts of its own build directory
 * pass; every other request, including the plugin's own `fetch`, is cancelled
 * by the session filter.
 */
export function isAllowedPluginHostRequest(
  details: PluginHostRequestDetails,
  hostUrl: URL,
): boolean {
  if (details.resourceType !== 'mainFrame' && details.resourceType !== 'script') return false;

  let target: URL;
  try {
    target = new URL(details.url);
  } catch {
    return false;
  }

  if (hostUrl.protocol === 'file:') {
    if (target.protocol !== 'file:') return false;
    if (target.href === hostUrl.href) return true;
    return target.href.startsWith(new URL('./assets/', hostUrl).href);
  }

  // A dev server serves the document and its modules from one origin.
  return target.origin === hostUrl.origin;
}

export interface PluginRuntimeManagerOptions {
  core: Core;
  /** True when Nest started with plugins disabled; nothing runs, nothing shows. */
  safeMode: boolean;
  onSnapshotChanged: (snapshot: PluginSlotSnapshot) => void;
  showNotification?: (input: { title: string; body: string }) => void;
  fetchImpl?: typeof fetch;
  lookupFn?: DnsLookupFn;
  commandTimeoutMs?: number;
  maxRestarts?: number;
  /** Overrides for tests and unusual layouts. */
  hostUrl?: URL;
  preloadPath?: string;
  /** Directory the disk sample reads; defaults to Electron's user data folder. */
  diskPath?: string;
  /** Sampler override for tests; defaults to a real `SystemMetricsSampler`. */
  systemMetricsSampler?: SystemMetricsSampler;
  /** Process metrics override for tests; defaults to `app.getAppMetrics`. */
  appMetrics?: () => readonly ElectronProcessMetricLike[];
  /** Machine-wide process sampler override for tests. */
  systemProcessSampler?: SystemProcessSampler;
  /** Coalescing window for `system:metrics`, so polls share one app reading. */
  metricsCacheMs?: number;
  /** Coalescing window for `system:processes`; a CIM query is not cheap. */
  processesCacheMs?: number;
  /**
   * Delay between two plugin windows started by one `sync()` call. Zero (the
   * default) starts them on the same tick, which is what tests expect.
   */
  startStaggerMs?: number;
}

interface PendingCall {
  resolve: (value: undefined) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PluginHostSlot {
  extension: ExtensionRecord;
  manifest: SandboxExtensionManifest;
  win: BrowserWindow;
  panels: Map<string, PluginPanelState>;
  statusBarItems: Map<string, PluginStatusBarItemState>;
  /** Commands waiting for `command:done`, keyed by `callId`. */
  commands: Map<string, PendingCall>;
  /** Transfers in flight, aborted when the plugin stops. */
  transfers: Set<AbortController>;
  messageTimes: number[];
  restarts: number[];
  ready: boolean;
  stopped: boolean;
  startupTimer: NodeJS.Timeout | null;
  /** Ends the startup profile span of this plugin; idempotent. */
  endStartupProfile?: () => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : String(error);
}

/**
 * Cheap structural equality of a stored panel or status bar state: a plugin
 * that polls re-sends the same payload, and nothing should be published for it.
 */
function samePluginState<T>(previous: T | undefined, next: T): boolean {
  if (previous === undefined) return false;
  return JSON.stringify(previous) === JSON.stringify(next);
}

/**
 * Structural mirror of Electron's `ProcessMetric`, so the metric conversion is
 * unit-testable without an Electron process. Electron reports `workingSetSize`
 * and `privateBytes` in kilobytes, while the plugin contract uses bytes.
 */
export interface ElectronProcessMetricLike {
  pid: number;
  type: string;
  name?: string;
  serviceName?: string;
  cpu: { percentCPUUsage: number };
  memory: { workingSetSize: number; privateBytes?: number };
}

const APP_METRIC_NAME_MAX = 120;
const APP_METRIC_TYPE_MAX = 64;
/** Coalescing window for `app.getAppMetrics()`, whose CPU deltas reset on call. */
const SYSTEM_METRICS_CACHE_MS = 1000; /**
 * Coalescing window for the process reading. Nothing on screen needs a fresher
 * reading than one second, and several plugins polling inside the window share
 * one query.
 */
const SYSTEM_PROCESSES_CACHE_MS = 1000;

/** Clamp to a non-negative one-decimal percentage, never NaN or Infinity. */
function finitePercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value * 10) / 10);
}

/** Electron memory counters are KiB; the plugin contract speaks bytes. */
function kilobytesToBytes(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value * 1024));
}

/** One `app.getAppMetrics()` reading, converted into the plugin contract. */
export function sampleAppMetrics(
  appMetrics: readonly ElectronProcessMetricLike[],
): PluginSystemMetrics['app'] {
  let totalCpuPercent = 0;
  let totalWorkingSetBytes = 0;
  const processes: PluginSystemProcessMetric[] = [];

  for (const metric of appMetrics) {
    const cpuPercent = finitePercent(metric.cpu.percentCPUUsage);
    const workingSetBytes = kilobytesToBytes(metric.memory.workingSetSize);
    totalCpuPercent += cpuPercent;
    totalWorkingSetBytes += workingSetBytes;

    const processMetric: PluginSystemProcessMetric = {
      pid: Math.max(0, Math.trunc(metric.pid)),
      type: metric.type.slice(0, APP_METRIC_TYPE_MAX) || 'Unknown',
      cpuPercent,
      workingSetBytes,
    };
    const name = (metric.name ?? '').trim() || (metric.serviceName ?? '').trim();
    if (name.length > 0) processMetric.name = name.slice(0, APP_METRIC_NAME_MAX);
    if (metric.memory.privateBytes !== undefined) {
      processMetric.privateBytes = kilobytesToBytes(metric.memory.privateBytes);
    }
    processes.push(processMetric);
  }

  return {
    processCount: processes.length,
    totalCpuPercent: finitePercent(totalCpuPercent),
    totalWorkingSetBytes,
    processes,
  };
}

/** Machine sample plus the app's own process metrics, ready for the sandbox. */
export function buildPluginSystemMetrics(
  base: SystemMetricsBaseSample,
  appMetrics: readonly ElectronProcessMetricLike[],
): PluginSystemMetrics {
  return {
    sampledAt: base.sampledAt,
    uptimeSeconds: base.uptimeSeconds,
    cpu: base.cpu,
    memory: base.memory,
    disk: base.disk,
    app: sampleAppMetrics(appMetrics),
  };
}

/** Electron's user data folder, or the working directory outside Electron. */
function safeUserDataPath(): string {
  try {
    return app.getPath('userData');
  } catch {
    return process.cwd();
  }
}

function messageBytes(message: unknown): number {
  try {
    const json = JSON.stringify(message);
    return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function isRunnableExtension(record: ExtensionRecord): boolean {
  return record.execution === 'sandbox' && record.consentGranted && record.status === 'active';
}

/** Waits `ms` without keeping the process alive on its own. */
function staggerDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class PluginRuntimeManager {
  private readonly core: Core;
  private readonly safeMode: boolean;
  private readonly onSnapshotChanged: (snapshot: PluginSlotSnapshot) => void;
  private readonly showNotification?: (input: { title: string; body: string }) => void;
  private readonly fetchImpl?: typeof fetch;
  private readonly lookupFn?: DnsLookupFn;
  private readonly commandTimeoutMs: number;
  private readonly maxRestarts: number;
  private readonly hostUrl: URL;
  private readonly preloadPath: string;
  private readonly systemMetricsSampler: SystemMetricsSampler;
  private readonly appMetrics: () => readonly ElectronProcessMetricLike[];
  private readonly systemProcessSampler: SystemProcessSampler;
  private readonly metricsCacheMs: number;
  private readonly processesCacheMs: number;
  private readonly startStaggerMs: number;
  /** Bumped by every `sync()` and `stopAll()`, so a staggered start can bail out. */
  private syncGeneration = 0;
  private readonly hosts = new Map<string, PluginHostSlot>();
  /** Panels the window currently shows, as `extensionId/panelId`. */
  private readonly visiblePanels = new Set<string>();
  /** False while the app window is minimized or hidden. */
  private hostVisible = true;
  private metricsCache: { at: number; value: PluginSystemMetrics } | null = null;
  private metricsInFlight: Promise<PluginSystemMetrics> | null = null;
  private processesCache: { at: number; value: PluginSystemProcesses } | null = null;
  private processesInFlight: Promise<PluginSystemProcesses> | null = null;
  /**
   * `workspace:sessions` labels, keyed by id: a poller asks every tick, and
   * the rows a session belongs to only change when a task, project or session
   * does. `invalidateWorkspaceLabels()` clears them on those events.
   */
  private readonly labelSessions = new Map<string, Session>();
  private readonly labelTasks = new Map<string, Task>();
  private readonly labelProjects = new Map<string, Project>();
  private readonly labelHarnesses = new Map<string, string>();

  constructor(options: PluginRuntimeManagerOptions) {
    this.core = options.core;
    this.safeMode = options.safeMode;
    this.onSnapshotChanged = options.onSnapshotChanged;
    this.showNotification = options.showNotification;
    this.fetchImpl = options.fetchImpl;
    this.lookupFn = options.lookupFn;
    this.commandTimeoutMs = options.commandTimeoutMs ?? PLUGIN_COMMAND_TIMEOUT_MS;
    this.maxRestarts = options.maxRestarts ?? PLUGIN_RESTART_LIMIT;
    this.hostUrl = options.hostUrl ?? currentPluginHostUrl();
    this.preloadPath = options.preloadPath ?? path.join(__dirname, '../preload/pluginHost.js');
    this.systemMetricsSampler =
      options.systemMetricsSampler ??
      new SystemMetricsSampler({ diskPath: options.diskPath ?? safeUserDataPath() });
    this.appMetrics = options.appMetrics ?? (() => app.getAppMetrics());
    this.systemProcessSampler = options.systemProcessSampler ?? new SystemProcessSampler();
    this.metricsCacheMs = options.metricsCacheMs ?? SYSTEM_METRICS_CACHE_MS;
    this.processesCacheMs = options.processesCacheMs ?? SYSTEM_PROCESSES_CACHE_MS;
    this.startStaggerMs = options.startStaggerMs ?? 0;
    ipcMain.on(PLUGIN_HOST_CHANNEL, this.handleHostMessage);
  }

  isSafeMode(): boolean {
    return this.safeMode;
  }

  /** Drops the cached `workspace:sessions` labels; the next request re-reads them. */
  invalidateWorkspaceLabels(): void {
    this.labelSessions.clear();
    this.labelTasks.clear();
    this.labelProjects.clear();
    this.labelHarnesses.clear();
  }

  /** What the renderer draws: declared contributions merged with runtime state. */
  snapshot(): PluginSlotSnapshot {
    if (this.safeMode) {
      return { safeMode: true, panels: [], statusBarItems: [], commands: [] };
    }

    const panels: PluginPanelState[] = [];
    const statusBarItems: PluginStatusBarItemState[] = [];
    const commands: PluginCommandState[] = [];

    for (const record of this.core.extensions.list()) {
      if (!isRunnableExtension(record)) continue;
      const slot = this.hosts.get(record.id);

      for (const panel of record.panels) {
        const runtime = slot?.panels.get(panel.id);
        panels.push({
          extensionId: record.id,
          panelId: panel.id,
          fullId: `${record.id}/${panel.id}`,
          title: panel.title,
          ...(panel.icon ? { icon: panel.icon } : {}),
          nodes: runtime?.nodes ?? [],
          loading: runtime ? runtime.loading === true : true,
          error: runtime?.error ?? null,
        });
      }

      for (const item of record.statusBarItems) {
        const runtime = slot?.statusBarItems.get(item.id);
        const state: PluginStatusBarItemState = {
          extensionId: record.id,
          itemId: item.id,
          fullId: `${record.id}/${item.id}`,
          text: runtime?.text ?? item.text,
        };
        const tooltip = runtime?.tooltip ?? item.tooltip;
        if (tooltip !== undefined) state.tooltip = tooltip;
        const command = runtime?.command ?? item.command;
        if (command !== undefined) state.command = command;
        const tone = runtime?.tone ?? item.tone;
        if (tone !== undefined) state.tone = tone;
        const panel = runtime?.panel ?? item.panel;
        if (panel !== undefined) state.panel = panel;
        statusBarItems.push(state);
      }

      for (const command of record.commands) {
        commands.push({ extensionId: record.id, commandId: command.id, title: command.title });
      }
    }

    return { safeMode: false, panels, statusBarItems, commands };
  }

  /**
   * Brings the running hosts in line with the installed extensions: stops what
   * is gone or replaced, starts what became runnable, then publishes the slots.
   */
  async sync(): Promise<void> {
    // A sync follows an extension change, which is also when the sessions a
    // plugin could label may have moved to different rows.
    this.invalidateWorkspaceLabels();
    if (this.safeMode) {
      this.stopAll();
      this.emitSnapshot();
      return;
    }

    const generation = ++this.syncGeneration;
    const runnable = this.core.extensions.list().filter(isRunnableExtension);
    const runnableIds = new Set(runnable.map((record) => record.id));

    for (const slot of [...this.hosts.values()]) {
      if (!runnableIds.has(slot.extension.id)) this.destroyHost(slot);
    }

    let startedCount = 0;
    for (const record of runnable) {
      const running = this.hosts.get(record.id);
      if (running) {
        const replaced =
          running.extension.version !== record.version ||
          running.extension.updatedAt !== record.updatedAt;
        if (replaced) this.destroyHost(running);
        else continue;
      }
      if (startedCount > 0 && this.startStaggerMs > 0) {
        await staggerDelay(this.startStaggerMs);
        // `stopAll()` or a newer `sync()` superseded this pass: drop the rest.
        if (this.syncGeneration !== generation) return;
      }
      this.startPluginHost(record);
      startedCount += 1;
    }

    this.emitSnapshot();
  }

  /** Starts one plugin window. Failures fault the plugin instead of throwing. */
  startPluginHost(extension: ExtensionRecord, restarts: number[] = []): void {
    if (this.safeMode || this.hosts.has(extension.id)) return;

    let bundle: { manifest: SandboxExtensionManifest; code: string };
    try {
      bundle = this.core.extensions.readSandboxMain(extension.id);
    } catch (error) {
      this.faultExtension(extension.id, errorMessage(error));
      return;
    }

    const hostUrl = this.hostUrl;
    const ses = session.fromPartition(`nest-plugin-${extension.id}`, { cache: false });
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !isAllowedPluginHostRequest(details, hostUrl) });
    });

    const endProfile = recordStartupSpawn('plugin', extension.id);
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: this.preloadPath,
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        devTools: false,
        safeDialogs: true,
        session: ses,
      },
    });

    const slot: PluginHostSlot = {
      extension,
      manifest: bundle.manifest,
      win,
      panels: new Map(),
      statusBarItems: new Map(),
      commands: new Map(),
      transfers: new Set(),
      messageTimes: [],
      restarts,
      ready: false,
      stopped: false,
      startupTimer: null,
      endStartupProfile: endProfile,
    };
    this.hosts.set(extension.id, slot);

    for (const panel of bundle.manifest.contributes.panels ?? []) {
      slot.panels.set(panel.id, {
        extensionId: extension.id,
        panelId: panel.id,
        fullId: `${extension.id}/${panel.id}`,
        title: panel.title,
        ...(panel.icon ? { icon: panel.icon } : {}),
        nodes: [],
        loading: true,
        error: null,
      });
    }

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    const blockForeignDocument = (details: { url: string; preventDefault: () => void }): void => {
      if (details.url === hostUrl.href) return;
      details.preventDefault();
    };
    win.webContents.on('will-navigate', (details) => {
      if (details.url !== hostUrl.href) details.preventDefault();
    });
    win.webContents.on('will-frame-navigate', (details) => blockForeignDocument(details));
    win.webContents.on('will-redirect', (details) => blockForeignDocument(details));
    win.webContents.on('will-attach-webview', (details) => {
      details.preventDefault();
    });

    win.webContents.on('did-finish-load', () => {
      if (slot.stopped) return;
      win.webContents.send(PLUGIN_HOST_CHANNEL, {
        type: 'init',
        extensionId: extension.id,
        code: bundle.code,
      });
    });

    win.webContents.on('render-process-gone', (_event, details) => {
      if (slot.stopped) return;
      this.handleCrash(slot, details.reason);
    });

    slot.startupTimer = setTimeout(() => {
      this.faultHost(slot, 'Plugin did not report ready within 10 s');
    }, PLUGIN_STARTUP_TIMEOUT_MS);
    slot.startupTimer.unref?.();

    void win.loadURL(hostUrl.href).catch((error: unknown) => {
      this.faultHost(slot, `Plugin host did not load: ${errorMessage(error)}`);
    });

    this.emitSnapshot();
  }

  /** Runs one declared command and waits for the sandbox to finish it. */
  async runCommand(
    extensionId: string,
    commandId: string,
    args?: PluginCommandArgs,
  ): Promise<void> {
    if (this.safeMode) {
      throw new NestError('plugin_safe_mode', 'Plugins are disabled in safe mode');
    }
    const record = this.core.extensions.list().find((entry) => entry.id === extensionId);
    if (!record || !isRunnableExtension(record)) {
      throw new NestError('plugin_not_running', `Plugin ${extensionId} is not running`);
    }
    const slot = this.hosts.get(extensionId);
    if (!slot || slot.stopped) {
      throw new NestError('plugin_not_running', `Plugin ${extensionId} is not running`);
    }
    if (!slot.ready) {
      throw new NestError('plugin_not_ready', `Plugin ${extensionId} is still starting`);
    }
    if (!record.commands.some((command) => command.id === commandId)) {
      throw new NestError(
        'plugin_unknown_command',
        `Plugin ${extensionId} does not declare the command ${commandId}`,
      );
    }

    const callId = newId();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        slot.commands.delete(callId);
        this.faultHost(slot, 'Command timed out');
        reject(
          new NestError(
            'plugin_timeout',
            `Command ${commandId} did not finish within ${this.commandTimeoutMs} ms`,
          ),
        );
      }, this.commandTimeoutMs);
      timer.unref?.();

      slot.commands.set(callId, {
        resolve: () => resolve(),
        reject,
        timer,
      });
      slot.win.webContents.send(PLUGIN_HOST_CHANNEL, {
        type: 'command:run',
        callId,
        commandId,
        ...(args ? { args } : {}),
      });
    });
  }

  /** Pushes new settings values to a running plugin. */
  notifySettingsChanged(extensionId: string, values: PluginSettingValues): void {
    const slot = this.hosts.get(extensionId);
    if (!slot || slot.stopped || !slot.ready) return;
    slot.win.webContents.send(PLUGIN_HOST_CHANNEL, { type: 'settings:changed', values });
  }

  /** Stops every plugin window and aborts every transfer; used on quit. */
  stopAll(): void {
    this.syncGeneration += 1;
    for (const slot of [...this.hosts.values()]) this.destroyHost(slot);
    // The process helper is a child process of ours: it must not outlive us.
    this.systemProcessSampler.stop();
  }

  /**
   * Tells every plugin whether the app window is on screen. A plugin that
   * samples the machine must stop while the window is minimized:
   * nothing it draws can be seen, and the helper process it would keep busy is
   * released here as well.
   */
  setHostVisible(visible: boolean): void {
    if (this.hostVisible === visible) return;
    this.hostVisible = visible;
    if (!visible) this.systemProcessSampler.stop();
    for (const slot of this.hosts.values()) {
      if (slot.stopped || !slot.ready || slot.win.isDestroyed()) continue;
      slot.win.webContents.send(PLUGIN_HOST_CHANNEL, { type: 'host:visibility', visible });
    }
  }

  /**
   * Tells one plugin whether its panel is on screen, so it can stop sampling
   * while nobody looks. The state is remembered, so a plugin that starts later
   * learns it as soon as it is ready.
   */
  setPanelVisible(extensionId: string, panelId: string, visible: boolean): void {
    const key = `${extensionId}/${panelId}`;
    if (visible === this.visiblePanels.has(key)) return;
    if (visible) this.visiblePanels.add(key);
    else this.visiblePanels.delete(key);
    const slot = this.hosts.get(extensionId);
    if (!slot || slot.stopped || !slot.ready || slot.win.isDestroyed()) return;
    if (!(slot.manifest.contributes.panels ?? []).some((panel) => panel.id === panelId)) return;
    slot.win.webContents.send(PLUGIN_HOST_CHANNEL, { type: 'panel:visibility', panelId, visible });
  }

  private readonly handleHostMessage = (event: IpcMainEvent, message: unknown): void => {
    const slot = this.slotForSender(event);
    if (!slot) return;
    if (messageBytes(message) > PLUGIN_MAX_MESSAGE_BYTES) return;
    if (!this.allowMessage(slot)) return;

    const parsed = PluginHostToMainMessageSchema.safeParse(message);
    if (!parsed.success) return;
    void this.dispatch(slot, parsed.data);
  };

  /** Only the main frame of the plugin's own window may speak on the channel. */
  private slotForSender(event: IpcMainEvent): PluginHostSlot | null {
    for (const slot of this.hosts.values()) {
      if (slot.stopped || slot.win.isDestroyed()) continue;
      if (event.sender !== slot.win.webContents) continue;
      const mainFrame = slot.win.webContents.mainFrame;
      if (!mainFrame || event.senderFrame !== mainFrame) continue;
      return slot;
    }
    return null;
  }

  /** Sliding-window budget: a plugin cannot flood the main process. */
  private allowMessage(slot: PluginHostSlot): boolean {
    const now = Date.now();
    slot.messageTimes = slot.messageTimes.filter(
      (time) => now - time < PLUGIN_MESSAGE_RATE_WINDOW_MS,
    );
    if (slot.messageTimes.length >= PLUGIN_MESSAGE_RATE_LIMIT) return false;
    slot.messageTimes.push(now);
    return true;
  }

  private async dispatch(slot: PluginHostSlot, message: PluginHostToMainMessage): Promise<void> {
    switch (message.type) {
      case 'ready':
        this.markReady(slot);
        return;

      case 'command:done':
        this.finishCommand(slot, message.callId, message.error);
        return;

      case 'panel:set': {
        const panel = (slot.manifest.contributes.panels ?? []).find(
          (candidate) => candidate.id === message.panelId,
        );
        if (!panel) return;
        const state: PluginPanelState = {
          extensionId: slot.extension.id,
          panelId: panel.id,
          fullId: `${slot.extension.id}/${panel.id}`,
          title: panel.title,
          ...(panel.icon ? { icon: panel.icon } : {}),
          nodes: message.nodes,
          loading: false,
          error: null,
        };
        // A plugin that re-sends the tree it already published must not make
        // every window redraw it.
        if (samePluginState(slot.panels.get(panel.id), state)) return;
        slot.panels.set(panel.id, state);
        this.emitSnapshot();
        return;
      }

      case 'statusBar:set': {
        const declared = (slot.manifest.contributes.statusBarItems ?? []).find(
          (candidate) => candidate.id === message.itemId,
        );
        if (!declared) return;
        // A status item may only trigger a command the manifest declares.
        if (
          message.command !== undefined &&
          !(slot.manifest.contributes.commands ?? []).some(
            (command) => command.id === message.command,
          )
        ) {
          return;
        }
        if (
          message.panel !== undefined &&
          !(slot.manifest.contributes.panels ?? []).some((panel) => panel.id === message.panel)
        ) {
          return;
        }
        const state: PluginStatusBarItemState = {
          extensionId: slot.extension.id,
          itemId: declared.id,
          fullId: `${slot.extension.id}/${declared.id}`,
          text: message.text,
        };
        if (message.tooltip !== undefined) state.tooltip = message.tooltip;
        if (message.command !== undefined) state.command = message.command;
        if (message.tone !== undefined) state.tone = message.tone;
        if (message.panel !== undefined) state.panel = message.panel;
        // The same text again is not a change: a 2 s poll must not broadcast.
        if (samePluginState(slot.statusBarItems.get(declared.id), state)) return;
        slot.statusBarItems.set(declared.id, state);
        this.emitSnapshot();
        return;
      }

      case 'statusBar:clear': {
        if (!this.declaresStatusBarItem(slot, message.itemId)) return;
        // Nothing stored means nothing to redraw.
        if (!slot.statusBarItems.delete(message.itemId)) return;
        this.emitSnapshot();
        return;
      }

      case 'storage:get': {
        if (!this.hasCapability(slot, 'storage:own')) {
          this.respondError(slot, message.requestId, 'Storage is not allowed for this plugin');
          return;
        }
        this.respond(
          slot,
          message.requestId,
          this.core.pluginStore.getStorage(slot.extension.id, message.key),
        );
        return;
      }

      case 'storage:set': {
        if (!this.hasCapability(slot, 'storage:own')) {
          this.respondError(slot, message.requestId, 'Storage is not allowed for this plugin');
          return;
        }
        try {
          this.core.pluginStore.setStorage(slot.extension.id, message.key, message.value);
          this.respond(slot, message.requestId, undefined);
        } catch (error) {
          this.respondError(slot, message.requestId, errorMessage(error));
        }
        return;
      }

      case 'storage:delete': {
        if (!this.hasCapability(slot, 'storage:own')) {
          this.respondError(slot, message.requestId, 'Storage is not allowed for this plugin');
          return;
        }
        try {
          this.core.pluginStore.deleteStorage(slot.extension.id, message.key);
          this.respond(slot, message.requestId, undefined);
        } catch (error) {
          this.respondError(slot, message.requestId, errorMessage(error));
        }
        return;
      }

      case 'settings:get': {
        if (!this.hasCapability(slot, 'settings:own')) {
          this.respondError(slot, message.requestId, 'Settings are not allowed for this plugin');
          return;
        }
        this.respond(
          slot,
          message.requestId,
          this.core.pluginStore.getSettings(slot.extension.id, slot.extension.settingsSchema),
        );
        return;
      }

      case 'notifications:show': {
        if (!this.hasCapability(slot, 'notifications:show')) return;
        this.showNotification?.({ title: message.title, body: message.body });
        return;
      }

      case 'system:metrics': {
        if (!this.hasCapability(slot, 'system:metrics')) {
          this.respondError(
            slot,
            message.requestId,
            'System metrics are not allowed for this plugin',
          );
          return;
        }
        try {
          const metrics = await this.readSystemMetrics();
          this.respond(slot, message.requestId, metrics);
        } catch (error) {
          this.respondError(slot, message.requestId, errorMessage(error));
        }
        return;
      }

      case 'system:processes': {
        if (!this.hasCapability(slot, 'system:processes')) {
          this.respondError(
            slot,
            message.requestId,
            'System processes are not allowed for this plugin',
          );
          return;
        }
        try {
          const processes = await this.readSystemProcesses();
          this.respond(slot, message.requestId, processes);
        } catch (error) {
          this.respondError(slot, message.requestId, errorMessage(error));
        }
        return;
      }

      case 'workspace:sessions': {
        if (!this.hasCapability(slot, 'workspace:read')) {
          this.respondError(
            slot,
            message.requestId,
            'Workspace sessions are not allowed for this plugin',
          );
          return;
        }
        try {
          const sessions = await this.readWorkspaceSessions();
          // A row that breaks the contract is refused instead of reaching the
          // sandbox as a shape the plugin did not agree to handle.
          const payload = PluginWorkspaceSessionsSchema.parse(sessions);
          this.respond(slot, message.requestId, payload);
        } catch (error) {
          this.respondError(slot, message.requestId, errorMessage(error));
        }
        return;
      }

      case 'net:https': {
        await this.handleHttpsRequest(slot, message);
        return;
      }

      default:
        return;
    }
  }

  private async handleHttpsRequest(
    slot: PluginHostSlot,
    request: Extract<PluginHostToMainMessage, { type: 'net:https' }>,
  ): Promise<void> {
    const capability = slot.manifest.capabilities.find(
      (candidate) => candidate.kind === 'net:https',
    );
    if (capability?.kind !== 'net:https') {
      this.respondError(slot, request.requestId, 'Network access is not allowed for this plugin');
      return;
    }
    if (slot.transfers.size >= PLUGIN_MAX_CONCURRENT_REQUESTS) {
      this.respondError(slot, request.requestId, 'Too many requests in flight');
      return;
    }

    const controller = new AbortController();
    slot.transfers.add(controller);
    try {
      const result = await performRestrictedHttpsRequest({
        url: request.url,
        ...(request.method === undefined ? {} : { method: request.method }),
        ...(request.headers === undefined ? {} : { headers: request.headers }),
        ...(request.body === undefined ? {} : { body: request.body }),
        allowedHosts: capability.hosts,
        ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
        ...(this.lookupFn === undefined ? {} : { lookupFn: this.lookupFn }),
        signal: controller.signal,
      });
      this.respond(slot, request.requestId, result);
    } catch (error) {
      this.respondError(slot, request.requestId, errorMessage(error));
    } finally {
      slot.transfers.delete(controller);
    }
  }

  private markReady(slot: PluginHostSlot): void {
    if (slot.stopped || slot.ready) return;
    slot.ready = true;
    slot.endStartupProfile?.();
    if (slot.startupTimer) {
      clearTimeout(slot.startupTimer);
      slot.startupTimer = null;
    }
    for (const panel of slot.panels.values()) panel.loading = false;
    // A plugin that starts after the window already shows its panel must not
    // wait for the next change to learn that it is visible.
    slot.win.webContents.send(PLUGIN_HOST_CHANNEL, {
      type: 'host:visibility',
      visible: this.hostVisible,
    });
    for (const panel of slot.manifest.contributes.panels ?? []) {
      const visible = this.visiblePanels.has(`${slot.extension.id}/${panel.id}`);
      slot.win.webContents.send(PLUGIN_HOST_CHANNEL, {
        type: 'panel:visibility',
        panelId: panel.id,
        visible,
      });
    }
    this.emitSnapshot();
  }

  private finishCommand(slot: PluginHostSlot, callId: string, error?: string): void {
    if (callId === INIT_CALL_ID) {
      this.faultHost(slot, error ?? 'Plugin failed to start');
      return;
    }
    const pending = slot.commands.get(callId);
    if (!pending) return;
    slot.commands.delete(callId);
    clearTimeout(pending.timer);
    if (error !== undefined) {
      pending.reject(new NestError('plugin_command_failed', error));
      return;
    }
    pending.resolve(undefined);
  }

  private handleCrash(slot: PluginHostSlot, reason: string): void {
    const now = Date.now();
    slot.restarts = slot.restarts.filter((time) => now - time < PLUGIN_RESTART_WINDOW_MS);
    slot.restarts.push(now);
    const restarts = [...slot.restarts];

    if (restarts.length > this.maxRestarts) {
      this.faultHost(slot, `Plugin crashed ${restarts.length} times in a minute (${reason})`);
      return;
    }

    const extension = slot.extension;
    this.destroyHost(slot);
    this.startPluginHost(extension, restarts);
    this.emitSnapshot();
  }

  /** Stops a plugin for good: it keeps its error until the user restarts it. */
  private faultHost(slot: PluginHostSlot, reason: string): void {
    if (slot.stopped) return;
    const extensionId = slot.extension.id;
    this.destroyHost(slot);
    this.faultExtension(extensionId, reason);
  }

  private faultExtension(extensionId: string, reason: string): void {
    try {
      this.core.extensions.setRuntimeError(extensionId, reason);
    } catch {
      // The extension may have been removed while it was starting.
    }
    this.emitSnapshot();
  }

  /** Tears the window down and rejects everything that was waiting on it. */
  private destroyHost(slot: PluginHostSlot): void {
    if (slot.stopped) return;
    slot.stopped = true;
    slot.endStartupProfile?.();
    this.hosts.delete(slot.extension.id);

    if (slot.startupTimer) {
      clearTimeout(slot.startupTimer);
      slot.startupTimer = null;
    }
    for (const controller of slot.transfers) controller.abort();
    slot.transfers.clear();

    const stopped = new NestError('plugin_stopped', `Plugin ${slot.extension.id} stopped`);
    for (const pending of slot.commands.values()) {
      clearTimeout(pending.timer);
      pending.reject(stopped);
    }
    slot.commands.clear();
    slot.panels.clear();
    slot.statusBarItems.clear();

    if (!slot.win.isDestroyed()) slot.win.destroy();
  }

  private hasCapability(
    slot: PluginHostSlot,
    kind:
      | 'storage:own'
      | 'settings:own'
      | 'notifications:show'
      | 'system:metrics'
      | 'system:processes'
      | 'workspace:read',
  ): boolean {
    return slot.manifest.capabilities.some((capability) => capability.kind === kind);
  }

  /**
   * Live sessions with their labels, plus the Nest descendants that belong to
   * no session. Attribution reads the same coalesced process snapshot as
   * `system:processes`, so asking for both in one tick costs one CIM query.
   */
  private async readWorkspaceSessions(): Promise<PluginWorkspaceSessions> {
    const sessions: PluginWorkspaceSession[] = [];
    const roots: AttributionRoot[] = [];
    for (const entry of this.core.sessions.liveSessions()) {
      if (entry.pid === null) continue;
      let session: Session;
      let task: Task;
      let project: Project;
      try {
        session = this.labelledSession(entry.sessionId);
        task = this.labelledTask(entry.taskId);
        project = this.labelledProject(task.projectId);
      } catch {
        // The session, task or project row is gone: the tab is closing, so it
        // has no label to show and no group to join.
        continue;
      }
      sessions.push({
        sessionId: entry.sessionId,
        taskId: task.id,
        projectId: project.id,
        projectName: project.name,
        taskTitle: task.title,
        title: session.title,
        harnessId: session.harnessId,
        harnessLabel: this.labelledHarness(session.harnessId),
        status: session.status,
        rootPid: entry.pid,
      });
      roots.push({ sessionId: entry.sessionId, rootPid: entry.pid });
    }

    const processes = await this.readSystemProcesses();
    const backgroundPids = processes.supported
      ? attributeProcesses(processes.processes, roots, process.pid).background.map((row) => row.pid)
      : [];
    return { sessions, backgroundPids };
  }

  private labelledSession(sessionId: string): Session {
    const cached = this.labelSessions.get(sessionId);
    if (cached) return cached;
    const session = this.core.sessions.get(sessionId);
    this.labelSessions.set(sessionId, session);
    return session;
  }

  private labelledTask(taskId: string): Task {
    const cached = this.labelTasks.get(taskId);
    if (cached) return cached;
    const task = this.core.tasks.get(taskId);
    this.labelTasks.set(taskId, task);
    return task;
  }

  private labelledProject(projectId: string): Project {
    const cached = this.labelProjects.get(projectId);
    if (cached) return cached;
    const project = this.core.projects.get(projectId);
    this.labelProjects.set(projectId, project);
    return project;
  }

  /**
   * The harness label, or its id when the registry refuses it (disabled or not
   * installed). The fallback is cached too: the lookup reads settings on every
   * call, and the cache is cleared when the workspace changes.
   */
  private labelledHarness(harnessId: string): string {
    const cached = this.labelHarnesses.get(harnessId);
    if (cached !== undefined) return cached;
    let label = harnessId;
    try {
      label = this.core.harnesses.get(harnessId).label;
    } catch {
      // Keep the id: it is still a stable label for the group.
    }
    this.labelHarnesses.set(harnessId, label);
    return label;
  }

  /**
   * One coalesced system reading. `app.getAppMetrics()` resets Electron's CPU
   * deltas, so a burst of plugin polls inside the cache window shares one call
   * instead of zeroing each other's measurements.
   */
  private async readSystemMetrics(): Promise<PluginSystemMetrics> {
    const now = Date.now();
    if (this.metricsCache && now - this.metricsCache.at < this.metricsCacheMs) {
      return this.metricsCache.value;
    }
    if (this.metricsInFlight) return this.metricsInFlight;

    const pending = this.sampleSystemMetrics();
    this.metricsInFlight = pending;
    try {
      const value = await pending;
      this.metricsCache = { at: Date.now(), value };
      return value;
    } finally {
      this.metricsInFlight = null;
    }
  }

  private async sampleSystemMetrics(): Promise<PluginSystemMetrics> {
    const base = await this.systemMetricsSampler.sample();
    return buildPluginSystemMetrics(base, this.appMetrics());
  }

  /**
   * One coalesced machine-wide process reading. Rates need two readings of the
   * same sampler, so every plugin shares this instance and its baseline.
   */
  private async readSystemProcesses(): Promise<PluginSystemProcesses> {
    const now = Date.now();
    if (this.processesCache && now - this.processesCache.at < this.processesCacheMs) {
      return this.processesCache.value;
    }
    if (this.processesInFlight) return this.processesInFlight;

    const pending = this.sampleSystemProcesses();
    this.processesInFlight = pending;
    try {
      const value = await pending;
      this.processesCache = { at: Date.now(), value };
      return value;
    } finally {
      this.processesInFlight = null;
    }
  }

  private async sampleSystemProcesses(): Promise<PluginSystemProcesses> {
    const sample: SystemProcessesSample | null = await this.systemProcessSampler.sample();
    if (!sample) {
      return {
        sampledAt: new Date().toISOString(),
        supported: false,
        disk: null,
        processes: [],
      };
    }
    return {
      sampledAt: sample.sampledAt,
      supported: true,
      disk: {
        readBytesPerSec: sample.diskReadBytesPerSec,
        writeBytesPerSec: sample.diskWriteBytesPerSec,
      },
      processes: sample.processes,
    };
  }

  private declaresStatusBarItem(slot: PluginHostSlot, itemId: string): boolean {
    return (slot.manifest.contributes.statusBarItems ?? []).some((item) => item.id === itemId);
  }

  private respond(slot: PluginHostSlot, requestId: string, data: unknown): void {
    if (slot.stopped || slot.win.isDestroyed()) return;
    slot.win.webContents.send(PLUGIN_HOST_CHANNEL, {
      type: 'response',
      requestId,
      ok: true,
      data,
    });
  }

  private respondError(slot: PluginHostSlot, requestId: string, error: string): void {
    if (slot.stopped || slot.win.isDestroyed()) return;
    slot.win.webContents.send(PLUGIN_HOST_CHANNEL, {
      type: 'response',
      requestId,
      ok: false,
      error,
    });
  }

  private emitSnapshot(): void {
    this.onSnapshotChanged(this.snapshot());
  }
}
