import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  PluginSystemMetricsSchema,
  PluginSystemProcessesSchema,
  PluginWorkspaceSessionsSchema,
  type ExtensionRecord,
  type SandboxExtensionManifest,
  type PluginStatusBarItemState,
} from '@nest/shared';
import type {
  Core,
  LiveSession,
  SystemMetricsBaseSample,
  SystemMetricsSampler,
  SystemProcessesSample,
  SystemProcessSampler,
} from '@nest/core';
import type { ElectronProcessMetricLike } from './pluginHost';

// The module under test imports Electron for the runtime manager; the security
// helpers are pure, so a stub is enough and nothing here starts a window.
vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => path.join(process.cwd(), 'user-data'),
    getAppMetrics: () => [],
  },
  ipcMain: { on: () => undefined },
  session: { fromPartition: () => ({}) },
  BrowserWindow: class {},
}));

const {
  assertAllowedPluginHttpsUrl,
  assertSafePluginDns,
  buildPluginSystemMetrics,
  isAllowedPluginHostRequest,
  isPrivateIpAddress,
  performRestrictedHttpsRequest,
  pluginHostUrlFrom,
  PluginRuntimeManager,
} = await import('./pluginHost');

const PUBLIC_LOOKUP = async (): Promise<Array<{ address: string; family: number }>> => [
  { address: '93.184.216.34', family: 4 },
];

describe('isPrivateIpAddress', () => {
  it('flags loopback, private and reserved IPv4 ranges', () => {
    for (const address of [
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '10.255.255.255',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.0.1',
      '169.254.1.1',
      '0.0.0.0',
      '0.1.2.3',
      '100.64.0.1',
      '100.127.255.255',
      '198.18.0.1',
      '224.0.0.1',
      '239.255.255.255',
      '255.255.255.255',
    ]) {
      expect(isPrivateIpAddress(address), address).toBe(true);
    }
  });

  it('accepts public IPv4 addresses', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '100.128.0.1']) {
      expect(isPrivateIpAddress(address), address).toBe(false);
    }
  });

  it('flags loopback, link-local and unique-local IPv6 addresses', () => {
    for (const address of [
      '::1',
      '::',
      'fe80::1',
      'fe80::dead:beef',
      'fc00::1',
      'fd12:3456:789a::1',
      'ff02::1',
      '2001:db8::1',
    ]) {
      expect(isPrivateIpAddress(address), address).toBe(true);
    }
  });

  it('checks the IPv4 address embedded in a mapped IPv6 address', () => {
    expect(isPrivateIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateIpAddress('::ffff:10.0.0.5')).toBe(true);
    expect(isPrivateIpAddress('::ffff:8.8.8.8')).toBe(false);
  });

  it('accepts public IPv6 addresses', () => {
    expect(isPrivateIpAddress('2606:4700:4700::1111')).toBe(false);
    expect(isPrivateIpAddress('2a00:1450:4001:80f::200e')).toBe(false);
  });

  it('treats unparseable addresses as unsafe', () => {
    expect(isPrivateIpAddress('')).toBe(true);
    expect(isPrivateIpAddress('not-an-address')).toBe(true);
    expect(isPrivateIpAddress('256.1.1.1')).toBe(true);
  });
});

describe('assertAllowedPluginHttpsUrl', () => {
  const allowed = ['api.example.com', 'data.example.org'];

  it('returns the URL when the host is approved', () => {
    const url = assertAllowedPluginHttpsUrl('https://api.example.com/v1/items?q=1', allowed);
    expect(url.href).toBe('https://api.example.com/v1/items?q=1');
  });

  it('refuses plain http', () => {
    expect(() => assertAllowedPluginHttpsUrl('http://api.example.com/', allowed)).toThrowError(
      /only use https/,
    );
  });

  it('refuses a host the user did not approve', () => {
    expect(() => assertAllowedPluginHttpsUrl('https://evil.example.net/', allowed)).toThrowError(
      /not allowed for this plugin/,
    );
  });

  it('does not treat an allowlist entry as a wildcard', () => {
    expect(() =>
      assertAllowedPluginHttpsUrl('https://api.example.com/', ['*.example.com']),
    ).toThrowError(/not allowed for this plugin/);
  });

  it('refuses a non-default port', () => {
    expect(() =>
      assertAllowedPluginHttpsUrl('https://api.example.com:8443/', allowed),
    ).toThrowError(/Port 8443/);
  });

  it('refuses credentials in the URL', () => {
    expect(() =>
      assertAllowedPluginHttpsUrl('https://user:secret@api.example.com/', allowed),
    ).toThrowError(/Credentials/);
  });

  it('refuses an IP literal even when it is listed', () => {
    expect(() =>
      assertAllowedPluginHttpsUrl('https://93.184.216.34/', ['93.184.216.34']),
    ).toThrowError(/not a public address/);
    expect(() => assertAllowedPluginHttpsUrl('https://[::1]/', ['[::1]'])).toThrowError(
      /not a public address/,
    );
  });

  it('refuses localhost', () => {
    expect(() => assertAllowedPluginHttpsUrl('https://localhost/', ['localhost'])).toThrowError(
      /not a public address/,
    );
  });

  it('reports a stable error code', () => {
    let caught: unknown;
    try {
      assertAllowedPluginHttpsUrl('ftp://api.example.com/', allowed);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'plugin_net_denied' });
  });
});

describe('assertSafePluginDns', () => {
  it('accepts a name that resolves to a public address', async () => {
    await expect(assertSafePluginDns('api.example.com', PUBLIC_LOOKUP)).resolves.toBeUndefined();
  });

  it('refuses a name that resolves to loopback', async () => {
    const lookup = async (): Promise<Array<{ address: string; family: number }>> => [
      { address: '127.0.0.1', family: 4 },
    ];
    await expect(assertSafePluginDns('api.example.com', lookup)).rejects.toMatchObject({
      code: 'plugin_net_denied',
    });
  });

  it('refuses a name with one private answer among public ones', async () => {
    const lookup = async (): Promise<Array<{ address: string; family: number }>> => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ];
    await expect(assertSafePluginDns('api.example.com', lookup)).rejects.toThrowError(
      /private address 10\.0\.0\.5/,
    );
  });

  it('refuses an empty answer and a failed lookup', async () => {
    await expect(assertSafePluginDns('api.example.com', async () => [])).rejects.toMatchObject({
      code: 'plugin_net_denied',
    });
    await expect(
      assertSafePluginDns('api.example.com', async () => {
        throw new Error('ENOTFOUND');
      }),
    ).rejects.toMatchObject({ code: 'plugin_net_denied' });
  });
});

describe('performRestrictedHttpsRequest', () => {
  const allowedHosts = ['api.example.com'];

  it('performs the request and returns status and text', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('{"ok":true}', {
          status: 200,
          headers: { 'content-length': '11' },
        }),
    );

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/v1/items',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: PUBLIC_LOOKUP,
      }),
    ).resolves.toEqual({ status: 200, text: '{"ok":true}' });

    const call = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe('https://api.example.com/v1/items');
    expect(call[1].redirect).toBe('manual');
  });

  it('refuses a redirect instead of following it', async () => {
    const fetchImpl = async (): Promise<Response> =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example.net/' } });

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: PUBLIC_LOOKUP,
      }),
    ).rejects.toMatchObject({ code: 'plugin_net_denied' });
  });

  it('refuses a body larger than the cap', async () => {
    const fetchImpl = async (): Promise<Response> =>
      new Response('x'.repeat(64), { status: 200, headers: { 'content-length': '64' } });

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: PUBLIC_LOOKUP,
        maxBytes: 16,
      }),
    ).rejects.toMatchObject({ code: 'plugin_net_too_large' });
  });

  it('refuses a body that grows past the cap when no length is declared', async () => {
    const fetchImpl = async (): Promise<Response> => new Response('y'.repeat(64), { status: 200 });

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: PUBLIC_LOOKUP,
        maxBytes: 16,
      }),
    ).rejects.toMatchObject({ code: 'plugin_net_too_large' });
  });

  it('aborts when the plugin stops', async () => {
    const fetchImpl = (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new Error('aborted'));
          return;
        }
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const controller = new AbortController();
    const pending = performRestrictedHttpsRequest({
      url: 'https://api.example.com/',
      allowedHosts,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      lookupFn: PUBLIC_LOOKUP,
      signal: controller.signal,
    });
    // Let the URL and DNS checks settle so the request is in flight.
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'plugin_net_aborted' });
  });

  it('times out a hanging request', async () => {
    const fetchImpl = (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: PUBLIC_LOOKUP,
        timeoutMs: 5,
      }),
    ).rejects.toMatchObject({ code: 'plugin_timeout' });
  });

  it('checks the URL and the resolved address before any request', async () => {
    const fetchImpl = vi.fn(async () => new Response(''));
    const privateLookup = async (): Promise<Array<{ address: string; family: number }>> => [
      { address: '192.168.1.10', family: 4 },
    ];

    await expect(
      performRestrictedHttpsRequest({
        url: 'https://api.example.com/',
        allowedHosts,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookupFn: privateLookup,
      }),
    ).rejects.toMatchObject({ code: 'plugin_net_denied' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('plugin host document', () => {
  const rendererDir = path.resolve('out', 'renderer');
  const packagedHost = pluginHostUrlFrom({
    rendererFile: path.join(rendererDir, 'pluginHost.html'),
  });
  const devHost = pluginHostUrlFrom({
    devUrl: 'http://localhost:5173',
    rendererFile: path.join(rendererDir, 'pluginHost.html'),
  });

  it('resolves the packaged document next to the renderer entry', () => {
    expect(packagedHost.href).toBe(pathToFileURL(path.join(rendererDir, 'pluginHost.html')).href);
  });

  it('resolves the dev server document', () => {
    expect(devHost.href).toBe('http://localhost:5173/pluginHost.html');
  });

  it('allows only the host document and its own scripts', () => {
    const script = new URL('./assets/pluginHostRunner-abc123.js', packagedHost).href;
    expect(
      isAllowedPluginHostRequest(
        { url: packagedHost.href, resourceType: 'mainFrame' },
        packagedHost,
      ),
    ).toBe(true);
    expect(isAllowedPluginHostRequest({ url: script, resourceType: 'script' }, packagedHost)).toBe(
      true,
    );
    expect(
      isAllowedPluginHostRequest(
        { url: 'https://evil.example.net/x.js', resourceType: 'script' },
        packagedHost,
      ),
    ).toBe(false);
    expect(isAllowedPluginHostRequest({ url: script, resourceType: 'xhr' }, packagedHost)).toBe(
      false,
    );
    expect(
      isAllowedPluginHostRequest(
        {
          url: pathToFileURL(path.resolve('out', 'renderer', 'index.html')).href,
          resourceType: 'mainFrame',
        },
        packagedHost,
      ),
    ).toBe(false);
  });

  it('allows same-origin module requests from the dev server', () => {
    expect(
      isAllowedPluginHostRequest(
        { url: 'http://localhost:5173/src/pluginHostRunner.ts', resourceType: 'script' },
        devHost,
      ),
    ).toBe(true);
    expect(
      isAllowedPluginHostRequest(
        { url: 'http://localhost:9999/src/pluginHostRunner.ts', resourceType: 'script' },
        devHost,
      ),
    ).toBe(false);
  });
});

const BASE_SAMPLE: SystemMetricsBaseSample = {
  sampledAt: '2026-01-01T00:00:00.000Z',
  uptimeSeconds: 3600,
  cpu: {
    model: 'Test CPU',
    logicalCores: 4,
    usagePercent: 12.3,
    cores: [
      { core: 0, usagePercent: 10 },
      { core: 1, usagePercent: 14.6 },
    ],
  },
  memory: {
    totalBytes: 8_000_000_000,
    freeBytes: 2_000_000_000,
    usedBytes: 6_000_000_000,
    usedPercent: 75,
  },
  disk: {
    mount: 'C:',
    totalBytes: 1_000_000,
    freeBytes: 400_000,
    usedBytes: 600_000,
    usedPercent: 60,
  },
};

const DEFAULT_APP_METRICS: readonly ElectronProcessMetricLike[] = [
  {
    pid: 4242,
    type: 'Browser',
    name: 'Nest',
    cpu: { percentCPUUsage: 3.14 },
    memory: { workingSetSize: 200_000, privateBytes: 150_000 },
  },
];

const PROCESS_SAMPLE: SystemProcessesSample = {
  sampledAt: '2026-01-01T00:00:00.000Z',
  diskReadBytesPerSec: 3_000,
  diskWriteBytesPerSec: 1_000,
  processes: [
    {
      pid: 900,
      parentPid: 4242,
      name: 'node.exe',
      cpuPercent: 12.5,
      workingSetBytes: 512 * 1024 * 1024,
      diskReadBytesPerSec: 3_000,
      diskWriteBytesPerSec: 1_000,
    },
  ],
};

function makeRecord(overrides: Partial<ExtensionRecord> = {}): ExtensionRecord {
  return {
    id: 'demo-plugin',
    name: 'Demo',
    version: '1.0.0',
    description: null,
    publisher: null,
    license: null,
    execution: 'sandbox',
    engineRange: '*',
    enabled: true,
    status: 'active',
    error: null,
    sourcePath: null,
    installedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    themes: [],
    pluginApi: 1,
    capabilities: [],
    consentGranted: true,
    panels: [],
    commands: [],
    statusBarItems: [],
    settingsSchema: [],
    runtimeError: null,
    ...overrides,
  };
}

interface FakeSlot {
  extension: ExtensionRecord;
  manifest: SandboxExtensionManifest;
  panels: Map<string, unknown>;
  statusBarItems: Map<string, PluginStatusBarItemState>;
  commands: Map<string, unknown>;
  transfers: Set<AbortController>;
  messageTimes: number[];
  restarts: number[];
  ready: boolean;
  stopped: boolean;
  startupTimer: null;
  win: {
    isDestroyed: () => boolean;
    webContents: { send: (_channel: string, message: unknown) => void };
  };
}

function createSlot(
  record: ExtensionRecord,
  capabilities: SandboxExtensionManifest['capabilities'],
  contributes: SandboxExtensionManifest['contributes'],
): { slot: FakeSlot; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  const slot: FakeSlot = {
    extension: record,
    manifest: { capabilities, contributes } as unknown as SandboxExtensionManifest,
    panels: new Map(),
    statusBarItems: new Map(),
    commands: new Map(),
    transfers: new Set(),
    messageTimes: [],
    restarts: [],
    ready: true,
    stopped: false,
    startupTimer: null,
    win: {
      isDestroyed: () => false,
      webContents: {
        send: (_channel: string, message: unknown) => {
          sent.push(message as Record<string, unknown>);
        },
      },
    },
  };
  return { slot, sent };
}

interface FakeSessionRow {
  id: string;
  taskId: string;
  harnessId: string;
  title: string;
  status: string;
}

interface FakeTaskRow {
  id: string;
  projectId: string;
  title: string;
}

interface FakeProjectRow {
  id: string;
  name: string;
}

/** Rows the fake core answers `workspace:sessions` label lookups from. */
interface FakeWorkspace {
  liveSessions: LiveSession[];
  sessions: Record<string, FakeSessionRow>;
  tasks: Record<string, FakeTaskRow>;
  projects: Record<string, FakeProjectRow>;
  harnesses: Record<string, string>;
}

function createManager(config: {
  records: ExtensionRecord[];
  appMetrics?: readonly ElectronProcessMetricLike[];
  metricsCacheMs?: number;
  processes?: SystemProcessesSample | null;
  startStaggerMs?: number;
  workspace?: FakeWorkspace;
}): {
  manager: InstanceType<typeof PluginRuntimeManager>;
  sampleCalls: () => number;
  processSampleCalls: () => number;
  processStopCalls: () => number;
  snapshotCalls: () => number;
} {
  let samples = 0;
  let processSamples = 0;
  let processStops = 0;
  let snapshots = 0;
  const workspace = config.workspace;
  const sampler = {
    sample: async (): Promise<SystemMetricsBaseSample> => {
      samples += 1;
      return BASE_SAMPLE;
    },
  } as unknown as SystemMetricsSampler;
  const processSampler = {
    sample: async (): Promise<SystemProcessesSample | null> => {
      processSamples += 1;
      return config.processes === undefined ? PROCESS_SAMPLE : config.processes;
    },
    stop: () => {
      processStops += 1;
    },
  } as unknown as SystemProcessSampler;
  const core = {
    extensions: { list: () => config.records },
    sessions: {
      liveSessions: () => workspace?.liveSessions ?? [],
      get: (sessionId: string) => {
        const row = workspace?.sessions[sessionId];
        if (!row) throw new Error(`Session ${sessionId} was not found`);
        return row;
      },
    },
    tasks: {
      get: (taskId: string) => {
        const row = workspace?.tasks[taskId];
        if (!row) throw new Error(`Task ${taskId} was not found`);
        return row;
      },
    },
    projects: {
      get: (projectId: string) => {
        const row = workspace?.projects[projectId];
        if (!row) throw new Error(`Project ${projectId} was not found`);
        return row;
      },
    },
    harnesses: {
      get: (harnessId: string) => {
        const label = workspace?.harnesses[harnessId];
        if (label === undefined) throw new Error(`Unknown harness ${harnessId}`);
        return { label };
      },
    },
  } as unknown as Core;
  const manager = new PluginRuntimeManager({
    core,
    safeMode: false,
    onSnapshotChanged: () => {
      snapshots += 1;
    },
    hostUrl: new URL('file:///pluginHost.html'),
    preloadPath: '/preload.js',
    systemMetricsSampler: sampler,
    systemProcessSampler: processSampler,
    appMetrics: () => config.appMetrics ?? DEFAULT_APP_METRICS,
    metricsCacheMs: config.metricsCacheMs ?? 500,
    ...(config.startStaggerMs === undefined ? {} : { startStaggerMs: config.startStaggerMs }),
  });
  return {
    manager,
    sampleCalls: () => samples,
    processSampleCalls: () => processSamples,
    processStopCalls: () => processStops,
    snapshotCalls: () => snapshots,
  };
}

function callDispatch(
  manager: InstanceType<typeof PluginRuntimeManager>,
  slot: FakeSlot,
  message: unknown,
): Promise<void> {
  return (manager as unknown as { dispatch: (s: FakeSlot, m: unknown) => Promise<void> }).dispatch(
    slot,
    message,
  );
}

function attachSlot(
  manager: InstanceType<typeof PluginRuntimeManager>,
  record: ExtensionRecord,
  slot: FakeSlot,
): void {
  (manager as unknown as { hosts: Map<string, FakeSlot> }).hosts.set(record.id, slot);
}

describe('buildPluginSystemMetrics', () => {
  it('converts KiB to bytes, trims names, totals the app processes and validates', () => {
    const longName = 'x'.repeat(200);
    const metrics = buildPluginSystemMetrics(BASE_SAMPLE, [
      {
        pid: 100,
        type: 'Browser',
        name: ' main ',
        cpu: { percentCPUUsage: 2.44 },
        memory: { workingSetSize: 1000, privateBytes: 500 },
      },
      {
        pid: 200,
        type: 'Tab',
        serviceName: longName,
        cpu: { percentCPUUsage: Number.NaN },
        memory: { workingSetSize: 2 },
      },
      {
        pid: 300,
        type: 'GPU',
        name: '',
        serviceName: '',
        cpu: { percentCPUUsage: -5 },
        memory: { workingSetSize: Number.POSITIVE_INFINITY },
      },
    ]);

    expect(metrics.app.processCount).toBe(3);
    expect(metrics.app.processes[0]).toMatchObject({
      pid: 100,
      type: 'Browser',
      name: 'main',
      cpuPercent: 2.4,
      workingSetBytes: 1000 * 1024,
      privateBytes: 500 * 1024,
    });
    // A missing name falls back to serviceName, then is capped at 120 chars.
    expect(metrics.app.processes[1]?.name).toHaveLength(120);
    expect(metrics.app.processes[1]?.cpuPercent).toBe(0);
    expect(metrics.app.processes[1]?.workingSetBytes).toBe(2 * 1024);
    expect(metrics.app.processes[1]?.privateBytes).toBeUndefined();
    // An empty name is omitted, and non-finite values are clamped to zero.
    expect(metrics.app.processes[2]?.name).toBeUndefined();
    expect(metrics.app.processes[2]?.cpuPercent).toBe(0);
    expect(metrics.app.processes[2]?.workingSetBytes).toBe(0);
    expect(metrics.app.totalCpuPercent).toBe(2.4);
    expect(metrics.app.totalWorkingSetBytes).toBe(1000 * 1024 + 2 * 1024);

    expect(() => PluginSystemMetricsSchema.parse(metrics)).not.toThrow();
  });
});

describe('PluginRuntimeManager system:metrics', () => {
  it('denies metrics without the capability', async () => {
    const record = makeRecord();
    const { manager } = createManager({ records: [record] });
    const { slot, sent } = createSlot(record, [], {
      panels: [],
      commands: [],
      statusBarItems: [],
    });

    await callDispatch(manager, slot, { type: 'system:metrics', requestId: 'r1' });

    expect(sent).toEqual([
      {
        type: 'response',
        requestId: 'r1',
        ok: false,
        error: 'System metrics are not allowed for this plugin',
      },
    ]);
  });

  it('returns valid metrics when the capability is present', async () => {
    const record = makeRecord({ capabilities: [{ kind: 'system:metrics' }] });
    const { manager } = createManager({ records: [record] });
    const { slot, sent } = createSlot(record, [{ kind: 'system:metrics' }], {
      panels: [],
      commands: [],
      statusBarItems: [],
    });

    await callDispatch(manager, slot, { type: 'system:metrics', requestId: 'r2' });

    expect(sent).toHaveLength(1);
    const response = sent[0] as { ok: boolean; data: unknown };
    expect(response.ok).toBe(true);
    expect(() => PluginSystemMetricsSchema.parse(response.data)).not.toThrow();
    expect(response.data).toMatchObject({
      sampledAt: BASE_SAMPLE.sampledAt,
      app: { processCount: 1 },
    });
  });

  it('coalesces concurrent samples so one app reading serves every plugin', async () => {
    const record = makeRecord({ capabilities: [{ kind: 'system:metrics' }] });
    const { manager, sampleCalls } = createManager({ records: [record] });
    const { slot } = createSlot(record, [{ kind: 'system:metrics' }], {
      panels: [],
      commands: [],
      statusBarItems: [],
    });

    await Promise.all([
      callDispatch(manager, slot, { type: 'system:metrics', requestId: 'a' }),
      callDispatch(manager, slot, { type: 'system:metrics', requestId: 'b' }),
    ]);

    expect(sampleCalls()).toBe(1);
  });
});

describe('PluginRuntimeManager system:processes', () => {
  it('denies processes without the capability', async () => {
    const record = makeRecord();
    const { manager } = createManager({ records: [record] });
    const { slot, sent } = createSlot(record, [], {
      panels: [],
      commands: [],
      statusBarItems: [],
    });

    await callDispatch(manager, slot, { type: 'system:processes', requestId: 'r1' });

    expect(sent).toEqual([
      {
        type: 'response',
        requestId: 'r1',
        ok: false,
        error: 'System processes are not allowed for this plugin',
      },
    ]);
  });

  it('returns a valid snapshot when the capability is present', async () => {
    const record = makeRecord({ capabilities: [{ kind: 'system:processes' }] });
    const { manager } = createManager({ records: [record] });
    const { slot, sent } = createSlot(record, [{ kind: 'system:processes' }], {
      panels: [],
      commands: [],
      statusBarItems: [],
    });

    await callDispatch(manager, slot, { type: 'system:processes', requestId: 'r2' });

    const response = sent[0] as { ok: boolean; data: unknown };
    expect(response.ok).toBe(true);
    expect(() => PluginSystemProcessesSchema.parse(response.data)).not.toThrow();
    expect(response.data).toMatchObject({
      supported: true,
      disk: { readBytesPerSec: 3_000, writeBytesPerSec: 1_000 },
    });
  });

  it('reports an unsupported platform instead of failing', async () => {
    const record = makeRecord({ capabilities: [{ kind: 'system:processes' }] });
    const { manager } = createManager({ records: [record], processes: null });
    const { slot, sent } = createSlot(record, [{ kind: 'system:processes' }], {
      panels: [],
      commands: [],
      statusBarItems: [],
    });

    await callDispatch(manager, slot, { type: 'system:processes', requestId: 'r3' });

    const response = sent[0] as { ok: boolean; data: unknown };
    expect(response.ok).toBe(true);
    expect(response.data).toMatchObject({ supported: false, disk: null, processes: [] });
  });

  it('coalesces concurrent readings into one query', async () => {
    const record = makeRecord({ capabilities: [{ kind: 'system:processes' }] });
    const { manager, processSampleCalls } = createManager({ records: [record] });
    const { slot } = createSlot(record, [{ kind: 'system:processes' }], {
      panels: [],
      commands: [],
      statusBarItems: [],
    });

    await Promise.all([
      callDispatch(manager, slot, { type: 'system:processes', requestId: 'a' }),
      callDispatch(manager, slot, { type: 'system:processes', requestId: 'b' }),
    ]);

    expect(processSampleCalls()).toBe(1);
  });
});

describe('PluginRuntimeManager window visibility', () => {
  it('tells ready plugins when the window is hidden and shown again', () => {
    const record = makeRecord();
    const { manager, processStopCalls } = createManager({ records: [record] });
    const { slot, sent } = createSlot(record, [], { panels: [], commands: [], statusBarItems: [] });
    attachSlot(manager, record, slot);
    slot.ready = false;
    (manager as unknown as { markReady: (s: FakeSlot) => void }).markReady(slot);
    sent.length = 0;

    manager.setHostVisible(false);
    manager.setHostVisible(false);
    manager.setHostVisible(true);

    expect(sent).toEqual([
      { type: 'host:visibility', visible: false },
      { type: 'host:visibility', visible: true },
    ]);
    // The helper process is released while nothing can be seen.
    expect(processStopCalls()).toBe(1);
  });

  it('tells a plugin that becomes ready later that the window is hidden', () => {
    const record = makeRecord();
    const { manager } = createManager({ records: [record] });
    const { slot, sent } = createSlot(record, [], { panels: [], commands: [], statusBarItems: [] });
    attachSlot(manager, record, slot);
    slot.ready = false;

    manager.setHostVisible(false);
    (manager as unknown as { markReady: (s: FakeSlot) => void }).markReady(slot);

    expect(sent).toEqual([{ type: 'host:visibility', visible: false }]);
  });
});

describe('PluginRuntimeManager panel visibility', () => {
  it('tells a ready plugin when its panel comes on screen and leaves it', () => {
    const record = makeRecord({ panels: [{ id: 'demo-panel', title: 'Demo' }] });
    const { manager } = createManager({ records: [record] });
    const { slot, sent } = createSlot(record, [], {
      panels: [{ id: 'demo-panel', title: 'Demo' }],
      commands: [],
      statusBarItems: [],
    });
    attachSlot(manager, record, slot);
    slot.ready = false;
    (manager as unknown as { markReady: (s: FakeSlot) => void }).markReady(slot);

    manager.setPanelVisible(record.id, 'demo-panel', true);
    manager.setPanelVisible(record.id, 'demo-panel', false);

    expect(sent).toEqual([
      { type: 'host:visibility', visible: true },
      { type: 'panel:visibility', panelId: 'demo-panel', visible: false },
      { type: 'panel:visibility', panelId: 'demo-panel', visible: true },
      { type: 'panel:visibility', panelId: 'demo-panel', visible: false },
    ]);
  });

  it('ignores a panel the manifest does not declare and repeats nothing', () => {
    const record = makeRecord({ panels: [{ id: 'demo-panel', title: 'Demo' }] });
    const { manager } = createManager({ records: [record] });
    const { slot, sent } = createSlot(record, [], {
      panels: [{ id: 'demo-panel', title: 'Demo' }],
      commands: [],
      statusBarItems: [],
    });
    attachSlot(manager, record, slot);
    slot.ready = false;
    (manager as unknown as { markReady: (s: FakeSlot) => void }).markReady(slot);
    sent.length = 0;

    manager.setPanelVisible(record.id, 'ghost-panel', true);
    manager.setPanelVisible(record.id, 'demo-panel', true);
    manager.setPanelVisible(record.id, 'demo-panel', true);

    expect(sent).toEqual([{ type: 'panel:visibility', panelId: 'demo-panel', visible: true }]);
  });
});

describe('PluginRuntimeManager statusBar:set panel wiring', () => {
  it('rejects a status bar item that targets an undeclared panel', async () => {
    const record = makeRecord({
      panels: [{ id: 'demo-panel', title: 'Demo' }],
      statusBarItems: [{ id: 'demo.status', text: 'Demo' }],
    });
    const { manager } = createManager({ records: [record] });
    const { slot, sent } = createSlot(record, [], {
      panels: [{ id: 'demo-panel', title: 'Demo' }],
      commands: [],
      statusBarItems: [{ id: 'demo.status', text: 'Demo' }],
    });
    attachSlot(manager, record, slot);

    await callDispatch(manager, slot, {
      type: 'statusBar:set',
      itemId: 'demo.status',
      text: 'Hi',
      panel: 'ghost-panel',
    });

    expect(slot.statusBarItems.has('demo.status')).toBe(false);
    expect(sent).toEqual([]);
    expect(manager.snapshot().statusBarItems[0]?.panel).toBeUndefined();
  });

  it('accepts a declared panel and surfaces it in snapshot()', async () => {
    const record = makeRecord({
      panels: [{ id: 'demo-panel', title: 'Demo' }],
      statusBarItems: [{ id: 'demo.status', text: 'Demo', panel: 'demo-panel' }],
    });
    const { manager } = createManager({ records: [record] });
    const { slot } = createSlot(record, [], {
      panels: [{ id: 'demo-panel', title: 'Demo' }],
      commands: [],
      statusBarItems: [{ id: 'demo.status', text: 'Demo' }],
    });
    attachSlot(manager, record, slot);

    await callDispatch(manager, slot, {
      type: 'statusBar:set',
      itemId: 'demo.status',
      text: 'Hi',
      panel: 'demo-panel',
    });

    expect(slot.statusBarItems.get('demo.status')?.panel).toBe('demo-panel');
    expect(manager.snapshot().statusBarItems[0]).toMatchObject({
      itemId: 'demo.status',
      text: 'Hi',
      panel: 'demo-panel',
    });
  });
});

describe('PluginRuntimeManager start stagger', () => {
  function prepare(records: ExtensionRecord[], startStaggerMs: number) {
    const { manager } = createManager({ records, startStaggerMs });
    const started: string[] = [];
    // The window itself is not under test here: the order and the timing of
    // the starts are.
    manager.startPluginHost = (extension) => {
      started.push(extension.id);
    };
    return { manager, started };
  }

  it('starts runnable plugins one stagger interval apart', async () => {
    vi.useFakeTimers();
    try {
      const records = [makeRecord({ id: 'plugin-a' }), makeRecord({ id: 'plugin-b' })];
      const { manager, started } = prepare(records, 250);

      const syncing = manager.sync();
      expect(started).toEqual(['plugin-a']);

      await vi.advanceTimersByTimeAsync(249);
      expect(started).toEqual(['plugin-a']);

      await vi.advanceTimersByTimeAsync(1);
      await syncing;
      expect(started).toEqual(['plugin-a', 'plugin-b']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the pending start when stopAll() runs mid-sync', async () => {
    vi.useFakeTimers();
    try {
      const records = [
        makeRecord({ id: 'plugin-a' }),
        makeRecord({ id: 'plugin-b' }),
        makeRecord({ id: 'plugin-c' }),
      ];
      const { manager, started } = prepare(records, 250);

      const syncing = manager.sync();
      expect(started).toEqual(['plugin-a']);

      manager.stopAll();
      await vi.advanceTimersByTimeAsync(1000);
      await syncing;
      expect(started).toEqual(['plugin-a']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts every runnable plugin on the same tick by default', async () => {
    const records = [makeRecord({ id: 'plugin-a' }), makeRecord({ id: 'plugin-b' })];
    const { manager, started } = prepare(records, 0);

    await manager.sync();

    expect(started).toEqual(['plugin-a', 'plugin-b']);
  });
});

function workspaceFixture(): FakeWorkspace {
  const task: FakeTaskRow = { id: 'task-1', projectId: 'project-1', title: 'Fix login' };
  return {
    liveSessions: [{ sessionId: 'session-1', taskId: 'task-1', pid: 4100, startedAt: 1_000 }],
    sessions: {
      'session-1': {
        id: 'session-1',
        taskId: 'task-1',
        harnessId: 'codex',
        title: 'codex tab',
        status: 'running',
      },
    },
    tasks: { 'task-1': task },
    projects: { 'project-1': { id: 'project-1', name: 'MyProject' } },
    harnesses: { codex: 'Codex' },
  };
}

function workspaceProcesses(): SystemProcessesSample {
  const row = (pid: number, parentPid: number, name: string) => ({
    pid,
    parentPid,
    name,
    cpuPercent: 1,
    workingSetBytes: 1024,
    diskReadBytesPerSec: 0,
    diskWriteBytesPerSec: 0,
  });
  return {
    sampledAt: '2026-01-01T00:00:00.000Z',
    diskReadBytesPerSec: 0,
    diskWriteBytesPerSec: 0,
    processes: [
      row(process.pid, 0, 'nest.exe'),
      row(4100, process.pid, 'cmd.exe'),
      row(4101, 4100, 'codex.exe'),
      row(4500, process.pid, 'git.exe'),
      row(4501, 4500, 'git-credential.exe'),
    ],
  };
}

function responseFor(
  sent: Array<Record<string, unknown>>,
  requestId: string,
): { ok: boolean; data?: unknown; error?: string } {
  const found = sent.find(
    (message) => message.type === 'response' && message.requestId === requestId,
  );
  if (!found) throw new Error(`No response for ${requestId}`);
  return found as { ok: boolean; data?: unknown; error?: string };
}

describe('PluginRuntimeManager workspace:sessions', () => {
  const record = makeRecord({ capabilities: [{ kind: 'workspace:read' }] });
  const contributes = { panels: [], commands: [], statusBarItems: [] };

  it('denies workspace sessions without the capability', async () => {
    const denied = makeRecord();
    const { manager, processSampleCalls } = createManager({ records: [denied] });
    const { slot, sent } = createSlot(denied, [], contributes);

    await callDispatch(manager, slot, { type: 'workspace:sessions', requestId: 'r1' });

    expect(sent).toEqual([
      {
        type: 'response',
        requestId: 'r1',
        ok: false,
        error: 'Workspace sessions are not allowed for this plugin',
      },
    ]);
    expect(processSampleCalls()).toBe(0);
  });

  it('answers labelled sessions and the Nest descendants outside them', async () => {
    const workspace = workspaceFixture();
    const { manager } = createManager({
      records: [record],
      workspace,
      processes: workspaceProcesses(),
    });
    const { slot, sent } = createSlot(record, [{ kind: 'workspace:read' }], contributes);

    await callDispatch(manager, slot, { type: 'workspace:sessions', requestId: 'r2' });

    const response = responseFor(sent, 'r2');
    expect(response.ok).toBe(true);
    expect(() => PluginWorkspaceSessionsSchema.parse(response.data)).not.toThrow();
    expect(response.data).toEqual({
      sessions: [
        {
          sessionId: 'session-1',
          taskId: 'task-1',
          projectId: 'project-1',
          projectName: 'MyProject',
          taskTitle: 'Fix login',
          title: 'codex tab',
          harnessId: 'codex',
          harnessLabel: 'Codex',
          status: 'running',
          rootPid: 4100,
        },
      ],
      backgroundPids: [4500, 4501],
    });
  });

  it('skips a session with no pid and one whose task or session row is gone', async () => {
    const workspace = workspaceFixture();
    const base = workspace.sessions['session-1'];
    if (!base) throw new Error('fixture session missing');
    workspace.liveSessions = [
      { sessionId: 'no-pid', taskId: 'task-1', pid: null, startedAt: 1 },
      { sessionId: 'session-1', taskId: 'task-1', pid: 4100, startedAt: 2 },
      { sessionId: 'orphan', taskId: 'task-gone', pid: 4200, startedAt: 3 },
      { sessionId: 'vanished', taskId: 'task-1', pid: 4300, startedAt: 4 },
    ];
    workspace.sessions['no-pid'] = { ...base, id: 'no-pid' };
    workspace.sessions['orphan'] = { ...base, id: 'orphan', taskId: 'task-gone' };
    const { manager } = createManager({
      records: [record],
      workspace,
      processes: workspaceProcesses(),
    });
    const { slot, sent } = createSlot(record, [{ kind: 'workspace:read' }], contributes);

    await callDispatch(manager, slot, { type: 'workspace:sessions', requestId: 'r3' });

    const response = responseFor(sent, 'r3');
    expect(response.ok).toBe(true);
    expect(response.data).toEqual({
      sessions: [
        {
          sessionId: 'session-1',
          taskId: 'task-1',
          projectId: 'project-1',
          projectName: 'MyProject',
          taskTitle: 'Fix login',
          title: 'codex tab',
          harnessId: 'codex',
          harnessLabel: 'Codex',
          status: 'running',
          rootPid: 4100,
        },
      ],
      backgroundPids: [4500, 4501],
    });
  });

  it('falls back to the harness id when the registry refuses it', async () => {
    const workspace = workspaceFixture();
    workspace.sessions['session-1'] = {
      id: 'session-1',
      taskId: 'task-1',
      harnessId: 'disabled-harness',
      title: 'shell tab',
      status: 'idle',
    };
    const { manager } = createManager({
      records: [record],
      workspace,
      processes: workspaceProcesses(),
    });
    const { slot, sent } = createSlot(record, [{ kind: 'workspace:read' }], contributes);

    await callDispatch(manager, slot, { type: 'workspace:sessions', requestId: 'r4' });

    const response = responseFor(sent, 'r4');
    expect(response.ok).toBe(true);
    expect(response.data).toMatchObject({
      sessions: [{ harnessId: 'disabled-harness', harnessLabel: 'disabled-harness' }],
    });
  });

  it('shares one process sample between requests inside the coalescing window', async () => {
    const workspace = workspaceFixture();
    const { manager, processSampleCalls } = createManager({
      records: [record],
      workspace,
      processes: workspaceProcesses(),
    });
    const { slot, sent } = createSlot(record, [{ kind: 'workspace:read' }], contributes);

    await callDispatch(manager, slot, { type: 'workspace:sessions', requestId: 'a' });
    await callDispatch(manager, slot, { type: 'workspace:sessions', requestId: 'b' });

    expect(processSampleCalls()).toBe(1);
    expect(responseFor(sent, 'a').ok).toBe(true);
    expect(responseFor(sent, 'b').ok).toBe(true);
  });

  it('still answers the sessions when the process sampler is unsupported', async () => {
    const workspace = workspaceFixture();
    const { manager } = createManager({ records: [record], workspace, processes: null });
    const { slot, sent } = createSlot(record, [{ kind: 'workspace:read' }], contributes);

    await callDispatch(manager, slot, { type: 'workspace:sessions', requestId: 'r5' });

    const response = responseFor(sent, 'r5');
    expect(response.ok).toBe(true);
    expect(response.data).toMatchObject({
      sessions: [{ sessionId: 'session-1', rootPid: 4100 }],
      backgroundPids: [],
    });
  });

  it('re-reads labels only after invalidateWorkspaceLabels()', async () => {
    const workspace = workspaceFixture();
    const { manager } = createManager({
      records: [record],
      workspace,
      processes: workspaceProcesses(),
    });
    const { slot, sent } = createSlot(record, [{ kind: 'workspace:read' }], contributes);

    await callDispatch(manager, slot, { type: 'workspace:sessions', requestId: 'a' });
    // A real getter reads a fresh row: the cache keeps the one it saw first.
    workspace.tasks['task-1'] = { id: 'task-1', projectId: 'project-1', title: 'Fix login again' };
    await callDispatch(manager, slot, { type: 'workspace:sessions', requestId: 'b' });
    expect(responseFor(sent, 'b').data).toMatchObject({ sessions: [{ taskTitle: 'Fix login' }] });

    manager.invalidateWorkspaceLabels();
    await callDispatch(manager, slot, { type: 'workspace:sessions', requestId: 'c' });
    expect(responseFor(sent, 'c').data).toMatchObject({
      sessions: [{ taskTitle: 'Fix login again' }],
    });
  });
});

describe('PluginRuntimeManager snapshot dedupe', () => {
  it('publishes a repeated panel tree once and a changed one again', async () => {
    const record = makeRecord({ panels: [{ id: 'demo-panel', title: 'Demo' }] });
    const { manager, snapshotCalls } = createManager({ records: [record] });
    const { slot } = createSlot(record, [], {
      panels: [{ id: 'demo-panel', title: 'Demo' }],
      commands: [],
      statusBarItems: [],
    });
    attachSlot(manager, record, slot);

    const nodes = [{ type: 'text', text: 'A' }];
    await callDispatch(manager, slot, { type: 'panel:set', panelId: 'demo-panel', nodes });
    await callDispatch(manager, slot, { type: 'panel:set', panelId: 'demo-panel', nodes });
    expect(snapshotCalls()).toBe(1);

    await callDispatch(manager, slot, {
      type: 'panel:set',
      panelId: 'demo-panel',
      nodes: [{ type: 'text', text: 'B' }],
    });
    expect(snapshotCalls()).toBe(2);
  });

  it('publishes a repeated status bar item once and a clear that deleted nothing never', async () => {
    const record = makeRecord({ statusBarItems: [{ id: 'demo.status', text: 'Demo' }] });
    const { manager, snapshotCalls } = createManager({ records: [record] });
    const { slot } = createSlot(record, [], {
      panels: [],
      commands: [],
      statusBarItems: [{ id: 'demo.status', text: 'Demo' }],
    });
    attachSlot(manager, record, slot);

    await callDispatch(manager, slot, {
      type: 'statusBar:set',
      itemId: 'demo.status',
      text: '42%',
    });
    await callDispatch(manager, slot, {
      type: 'statusBar:set',
      itemId: 'demo.status',
      text: '42%',
    });
    expect(snapshotCalls()).toBe(1);

    await callDispatch(manager, slot, {
      type: 'statusBar:set',
      itemId: 'demo.status',
      text: '41%',
    });
    expect(snapshotCalls()).toBe(2);

    await callDispatch(manager, slot, { type: 'statusBar:clear', itemId: 'demo.status' });
    expect(snapshotCalls()).toBe(3);
    await callDispatch(manager, slot, { type: 'statusBar:clear', itemId: 'demo.status' });
    expect(snapshotCalls()).toBe(3);
  });
});
