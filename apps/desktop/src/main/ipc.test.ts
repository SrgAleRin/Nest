import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppInfo,
  BundledExtension,
  ExtensionInstallResult,
  ExtensionRecord,
  PluginSettingValues,
  PluginSlotSnapshot,
  Project,
  ProjectDiscoveryResult,
  ProjectImportResult,
  ProjectRoot,
  Session,
  Task,
  UsageHistory,
  UsageQuotaHistory,
  UsageSnapshot,
} from '@nest/shared';
import {
  AppSettingsSchema,
  TaskPreviewSchema,
  UsageSnapshotSchema,
  type TaskPreview,
} from '@nest/shared';
import {
  NestError,
  closeLogging,
  configureLogging,
  getRuntimeProfileSummary,
  resetRuntimeProfile,
  type Core,
} from '@nest/core';
import type { PluginRuntimeManager } from './pluginHost';
import type { UpdateService } from './updates';

const state = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  appUrl: null as unknown as URL,
  showOpenDialog: vi.fn(),
  showItemInFolder: vi.fn(),
  openPath: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      state.handlers.set(channel, handler);
    },
  },
  clipboard: { readText: async () => '', writeText: async () => undefined },
  dialog: { showOpenDialog: (...args: unknown[]) => state.showOpenDialog(...args) },
  shell: {
    openExternal: async () => undefined,
    openPath: (...args: unknown[]) => state.openPath(...args),
    showItemInFolder: (...args: unknown[]) => state.showItemInFolder(...args),
  },
  BrowserWindow: class {},
}));

vi.mock('./appUrl', () => ({ currentAppUrl: () => state.appUrl }));

// Imported after the mocks so the router registers into the captured map.
const { registerIpc } = await import('./ipc');

const rendererDir = path.resolve('out', 'renderer');
const appUrl = pathToFileURL(path.join(rendererDir, 'index.html'));
const info: AppInfo = {
  version: '0.1.3',
  electron: '45.5.0',
  platform: process.platform,
  profile: null,
  userData: '/tmp/nest',
  dbPath: '/tmp/nest/nest.db',
  worktreesRoot: '/tmp/nest/worktrees',
  defaultWorktreesRoot: '/tmp/nest/worktrees',
};

interface FakeFrame {
  url: string;
  origin: string;
  parent: FakeFrame | null;
}

const windowFrame: FakeFrame = { url: appUrl.href, origin: appUrl.origin, parent: null };
const webContents = { id: 'main-window' };
let window = { webContents, isDestroyed: () => false };

function event(senderFrame: FakeFrame | null, sender: unknown = webContents): unknown {
  return { senderFrame, sender };
}

type Handler = (
  event: unknown,
  ...args: unknown[]
) => Promise<{
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}>;

/** The extension service the router talks to; every method is observed. */
const extensions = {
  list: vi.fn(),
  listBundled: vi.fn(),
  install: vi.fn(),
  installBundled: vi.fn(),
  setEnabled: vi.fn(),
  remove: vi.fn(),
  grantConsent: vi.fn(),
};

/** Per-plugin storage and settings, owned by the core. */
const pluginStore = {
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
};

/** Project registration; the router only forwards to it. */
const projects = {
  discover: vi.fn(),
  import: vi.fn(),
  listRoots: vi.fn(),
  removeRoot: vi.fn(),
  baseCheck: vi.fn(),
};

/** Session tabs; the router only forwards the stored order, renames and resumes. */
const sessions = {
  reorder: vi.fn(),
  rename: vi.fn(),
  resume: vi.fn(),
  acknowledgeReady: vi.fn(),
};

/** Watcher reconciliation the router asks for after a mutation. */
const tasksChanged = vi.fn();

/** The settings store; every save is reported back to the context. */
const settings = { get: vi.fn(), update: vi.fn() };

/** The harness registry; a save invalidates cached command lookups. */
const harnesses = { invalidate: vi.fn() };

/** The settings hook the router calls after a successful save. */
const settingsChanged = vi.fn();

/** The watcher hook that lifts a removal marker once the removal is settled. */
const afterRemoveTask = vi.fn();

/** Task creation, preview, adoption and rescan; the router only forwards to it. */
const tasks = {
  list: vi.fn(),
  preview: vi.fn(),
  create: vi.fn(),
  remove: vi.fn(),
  adoptWorktree: vi.fn(),
  syncWorktrees: vi.fn(),
  syncLinkedWorktrees: vi.fn(),
};

/** File reveal; the router only forwards to it. */
const files = { reveal: vi.fn() };

/** The usage monitor; the router only forwards to it. */
const usage = { getSnapshot: vi.fn() };

/** The usage history index; the router only forwards to it. */
const usageHistory = { refresh: vi.fn(), query: vi.fn(), hasScanned: vi.fn() };

/** The quota history store; the router only forwards reads to it. */
const usageQuotaHistory = { query: vi.fn() };

/** The sandbox runtime; the router only forwards to it. */
const plugins = {
  sync: vi.fn(),
  snapshot: vi.fn(),
  runCommand: vi.fn(),
  notifySettingsChanged: vi.fn(),
};

const emptySnapshot: PluginSlotSnapshot = {
  safeMode: true,
  panels: [],
  statusBarItems: [],
  commands: [],
};

const demoExtension: ExtensionRecord = {
  id: 'demo-sunset',
  name: 'Demo Sunset',
  version: '1.0.0',
  description: null,
  publisher: null,
  license: null,
  execution: 'data',
  engineRange: '*',
  enabled: true,
  status: 'active',
  error: null,
  sourcePath: null,
  installedAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z',
  themes: [
    {
      id: 'sunset',
      fullId: 'demo-sunset/sunset',
      title: 'Sunset',
      base: 'dark',
      tokens: { '--bg': '#1c1218', '--text': '#fceef5' },
      terminal: { background: '#1c1218', foreground: '#fceef5' },
    },
  ],
  pluginApi: null,
  capabilities: [],
  consentGranted: true,
  panels: [],
  commands: [],
  statusBarItems: [],
  settingsSchema: [],
  runtimeError: null,
};

const demoPlugin: ExtensionRecord = {
  id: 'acme-stats',
  name: 'Acme Stats',
  version: '1.2.0',
  description: null,
  publisher: null,
  license: null,
  execution: 'sandbox',
  engineRange: '*',
  enabled: true,
  status: 'active',
  error: null,
  sourcePath: null,
  installedAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z',
  themes: [],
  pluginApi: 1,
  capabilities: [{ kind: 'storage:own' }, { kind: 'settings:own' }],
  consentGranted: true,
  panels: [{ id: 'overview', title: 'Overview', icon: 'gauge' }],
  commands: [{ id: 'refresh', title: 'Refresh' }],
  statusBarItems: [{ id: 'status', text: 'Idle' }],
  settingsSchema: [
    { key: 'endpoint', type: 'string', title: 'Endpoint', default: 'https://example.com' },
  ],
  runtimeError: null,
};

function router(): Handler {
  const handler = state.handlers.get('nest:rpc');
  if (!handler) throw new Error('nest:rpc was not registered');
  return handler as Handler;
}

beforeEach(() => {
  state.appUrl = appUrl;
  state.handlers.clear();
  state.showOpenDialog.mockReset();
  state.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
  state.showItemInFolder.mockReset();
  state.openPath.mockReset();
  files.reveal.mockReset();
  extensions.list.mockReset();
  extensions.list.mockReturnValue([]);
  extensions.listBundled.mockReset();
  extensions.listBundled.mockReturnValue([]);
  extensions.install.mockReset();
  extensions.installBundled.mockReset();
  extensions.setEnabled.mockReset();
  extensions.remove.mockReset();
  extensions.grantConsent.mockReset();
  pluginStore.getSettings.mockReset();
  pluginStore.updateSettings.mockReset();
  projects.discover.mockReset();
  projects.import.mockReset();
  projects.listRoots.mockReset();
  projects.removeRoot.mockReset();
  projects.baseCheck.mockReset();
  sessions.reorder.mockReset();
  sessions.rename.mockReset();
  sessions.resume.mockReset();
  sessions.acknowledgeReady.mockReset();
  tasksChanged.mockReset();
  settings.get.mockReset();
  settings.update.mockReset();
  harnesses.invalidate.mockReset();
  settingsChanged.mockReset();
  afterRemoveTask.mockReset();
  tasks.list.mockReset();
  tasks.preview.mockReset();
  tasks.create.mockReset();
  tasks.remove.mockReset();
  tasks.adoptWorktree.mockReset();
  tasks.syncWorktrees.mockReset();
  tasks.syncLinkedWorktrees.mockReset();
  usage.getSnapshot.mockReset();
  usageHistory.refresh.mockReset();
  usageHistory.query.mockReset();
  usageHistory.hasScanned.mockReset();
  usageQuotaHistory.query.mockReset();
  usageHistory.hasScanned.mockReturnValue(true);
  plugins.sync.mockReset();
  plugins.snapshot.mockReset();
  plugins.runCommand.mockReset();
  plugins.notifySettingsChanged.mockReset();
  window = { webContents, isDestroyed: () => false };
  registerIpc({
    core: {
      extensions,
      files,
      pluginStore,
      projects,
      sessions,
      usage,
      usageHistory,
      usageQuotaHistory,
      tasks,
      settings,
      harnesses,
    } as unknown as Core,
    info: () => info,
    updates: {} as UpdateService,
    getWindow: () => window as never,
    onTasksChanged: tasksChanged,
    onSettingsChanged: settingsChanged,
    afterRemoveTask,
    plugins: plugins as unknown as PluginRuntimeManager,
  });
});

describe('nest:rpc sender frame', () => {
  it('accepts the top frame of the app window', async () => {
    await expect(router()(event(windowFrame), 'app.info', {})).resolves.toEqual({
      ok: true,
      data: info,
    });
  });

  it('refuses a subframe of the app document', async () => {
    const subframe: FakeFrame = { url: appUrl.href, origin: appUrl.origin, parent: windowFrame };
    await expect(router()(event(subframe), 'app.info', {})).resolves.toMatchObject({
      ok: false,
      error: { code: 'untrusted_sender' },
    });
  });

  it('refuses a frame loaded from another origin', async () => {
    const foreign: FakeFrame = {
      url: 'http://evil.example/index.html',
      origin: 'http://evil.example',
      parent: null,
    };
    await expect(router()(event(foreign), 'app.info', {})).resolves.toMatchObject({
      ok: false,
      error: { code: 'untrusted_sender' },
    });
  });

  it('refuses another document on disk', async () => {
    const other: FakeFrame = {
      url: pathToFileURL(path.resolve('Windows', 'evil.html')).href,
      origin: 'null',
      parent: null,
    };
    await expect(router()(event(other), 'app.info', {})).resolves.toMatchObject({
      ok: false,
      error: { code: 'untrusted_sender' },
    });
  });

  it('refuses a frame without a sender frame', async () => {
    await expect(router()(event(null), 'app.info', {})).resolves.toMatchObject({
      ok: false,
      error: { code: 'untrusted_sender' },
    });
  });

  it('refuses a call from another window', async () => {
    const otherWindow = { id: 'other-window' };
    await expect(router()(event(windowFrame, otherWindow), 'app.info', {})).resolves.toMatchObject({
      ok: false,
      error: { code: 'untrusted_sender' },
    });
  });

  it('refuses a call when the window is gone', async () => {
    window = { webContents, isDestroyed: () => true };
    await expect(router()(event(windowFrame), 'app.info', {})).resolves.toMatchObject({
      ok: false,
      error: { code: 'untrusted_sender' },
    });
  });

  it('rejects the call before dispatching the method', async () => {
    const foreign: FakeFrame = { url: 'about:blank', origin: 'null', parent: null };
    // An unknown method from a foreign frame reports the frame, not the method:
    // the boundary check runs first.
    await expect(router()(event(foreign), 'no.such.method', {})).resolves.toMatchObject({
      ok: false,
      error: { code: 'untrusted_sender' },
    });
  });
});

describe('nest:rpc link policy', () => {
  it('refuses to open a local file through the shared allowlist', async () => {
    await expect(
      router()(event(windowFrame), 'app.openExternal', { url: 'file:///C:/Windows/calc.exe' }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'unsupported_url' } });
  });

  it('refuses a value that is not a URL', async () => {
    await expect(
      router()(event(windowFrame), 'app.openExternal', { url: 'example.com' }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_url' } });
  });

  it('still dispatches a valid method from the app frame', async () => {
    await expect(router()(event(windowFrame), 'no.such.method', {})).resolves.toMatchObject({
      ok: false,
      error: { code: 'method_not_found' },
    });
  });
});

describe('nest:rpc usage', () => {
  const snapshot: UsageSnapshot = {
    fetchedAt: '2025-01-01T00:00:00.000Z',
    providers: [
      {
        provider: 'codex',
        label: 'Codex',
        status: 'ok',
        tone: 'ok',
        mode: 'official',
        plan: 'Plus',
        account: null,
        summaryText: '74%',
        primaryPercent: 74,
        windows: [
          {
            id: 'primary',
            label: '5h window',
            model: null,
            percentRemaining: 74,
            used: null,
            remaining: null,
            limit: null,
            unit: 'percent',
            resetsAt: '2025-01-01T05:00:00.000Z',
            unlimited: false,
          },
        ],
        todayTokens: null,
        lastContextWindow: null,
        resetsAt: '2025-01-01T05:00:00.000Z',
        fetchedAt: '2025-01-01T00:00:00.000Z',
        error: null,
      },
    ],
    locals: [],
  };

  const history: UsageHistory = {
    from: '2026-12-01',
    to: '2026-12-31',
    groupBy: ['day', 'source'],
    totals: {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      sessions: 0,
    },
    rows: [],
    indexing: false,
    scannedAt: null,
  };

  const quotaHistory: UsageQuotaHistory = {
    from: '2026-12-01',
    to: '2026-12-31',
    rows: [
      {
        day: '2026-12-18',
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
    recordingStartedAt: '2026-12-17T08:00:00.000Z',
    lastSampleAt: '2026-12-18T10:00:00.000Z',
  };

  it('forwards a forced refresh and returns the snapshot', async () => {
    usage.getSnapshot.mockResolvedValue(snapshot);

    await expect(router()(event(windowFrame), 'usage.get', { force: true })).resolves.toEqual({
      ok: true,
      data: snapshot,
    });

    expect(usageHistory.refresh).toHaveBeenCalledTimes(1);
    expect(usageHistory.refresh).toHaveBeenCalledWith({ budgetMs: 1_500 });
    expect(usage.getSnapshot).toHaveBeenCalledTimes(1);
    expect(usage.getSnapshot).toHaveBeenCalledWith({ force: true });
    expect(UsageSnapshotSchema.safeParse(snapshot).success).toBe(true);
  });

  it('does not refresh the history index for a plain usage.get', async () => {
    usage.getSnapshot.mockResolvedValue(snapshot);

    await expect(router()(event(windowFrame), 'usage.get', {})).resolves.toEqual({
      ok: true,
      data: snapshot,
    });

    expect(usageHistory.refresh).not.toHaveBeenCalled();
    expect(usage.getSnapshot).toHaveBeenCalledWith({ force: undefined });
  });

  it('waits for the first index pass on a plain usage.get', async () => {
    const order: string[] = [];
    usageHistory.hasScanned.mockReturnValue(false);
    usageHistory.refresh.mockImplementation(async () => {
      order.push('refresh');
      return { pending: 0 };
    });
    usage.getSnapshot.mockImplementation(async () => {
      order.push('snapshot');
      return snapshot;
    });

    await expect(router()(event(windowFrame), 'usage.get', {})).resolves.toEqual({
      ok: true,
      data: snapshot,
    });

    expect(order).toEqual(['refresh', 'snapshot']);
    expect(usageHistory.refresh).toHaveBeenCalledWith({ budgetMs: 1_500 });
    expect(usage.getSnapshot).toHaveBeenCalledWith({ force: undefined });
  });

  it('refreshes the index before querying history', async () => {
    const order: string[] = [];
    usageHistory.refresh.mockImplementation(async () => {
      order.push('refresh');
      return { pending: 0 };
    });
    usageHistory.query.mockImplementation(() => {
      order.push('query');
      return history;
    });

    await expect(
      router()(event(windowFrame), 'usage.history', {
        from: '2026-12-01',
        to: '2026-12-31',
        groupBy: ['day', 'source'],
        refresh: true,
      }),
    ).resolves.toEqual({ ok: true, data: history });

    expect(order).toEqual(['refresh', 'query']);
    expect(usageHistory.refresh).toHaveBeenCalledWith({ budgetMs: 1_500, rediscover: true });
    expect(usageHistory.query).toHaveBeenCalledWith({
      from: '2026-12-01',
      to: '2026-12-31',
      groupBy: ['day', 'source'],
    });
  });

  it('defaults groupBy to day and skips the refresh when not asked', async () => {
    usageHistory.query.mockReturnValue({ ...history, groupBy: ['day'] });

    await expect(
      router()(event(windowFrame), 'usage.history', {
        from: '2026-12-01',
        to: '2026-12-31',
      }),
    ).resolves.toEqual({ ok: true, data: { ...history, groupBy: ['day'] } });

    expect(usageHistory.refresh).not.toHaveBeenCalled();
    expect(usageHistory.query).toHaveBeenCalledWith({
      from: '2026-12-01',
      to: '2026-12-31',
      groupBy: ['day'],
    });
  });

  it.each([
    ['an impossible day', { from: '2026-02-30', to: '2026-03-01' }],
    ['a reversed range', { from: '2026-03-02', to: '2026-03-01' }],
    ['a range over 366 days', { from: '2026-01-01', to: '2027-01-03' }],
  ])('rejects %s', async (_label, params) => {
    await expect(router()(event(windowFrame), 'usage.history', params)).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_usage_range' },
    });

    expect(usageHistory.refresh).not.toHaveBeenCalled();
    expect(usageHistory.query).not.toHaveBeenCalled();
  });

  it('forwards quota history reads without refreshing any service', async () => {
    usageQuotaHistory.query.mockReturnValue(quotaHistory);

    await expect(
      router()(event(windowFrame), 'usage.quotaHistory', {
        from: '2026-12-01',
        to: '2026-12-31',
      }),
    ).resolves.toEqual({ ok: true, data: quotaHistory });

    expect(usageQuotaHistory.query).toHaveBeenCalledTimes(1);
    expect(usageQuotaHistory.query).toHaveBeenCalledWith({
      from: '2026-12-01',
      to: '2026-12-31',
    });
    expect(usageHistory.refresh).not.toHaveBeenCalled();
    expect(usage.getSnapshot).not.toHaveBeenCalled();
  });

  it.each([
    ['an impossible day', { from: '2026-02-30', to: '2026-03-01' }],
    ['a reversed range', { from: '2026-03-02', to: '2026-03-01' }],
    ['a range over 366 days', { from: '2026-01-01', to: '2027-01-03' }],
  ])('rejects %s for quota history', async (_label, params) => {
    await expect(router()(event(windowFrame), 'usage.quotaHistory', params)).resolves.toMatchObject(
      {
        ok: false,
        error: { code: 'invalid_usage_range' },
      },
    );

    expect(usageQuotaHistory.query).not.toHaveBeenCalled();
  });

  it('refreshes the token index and quota snapshot concurrently on usage.refresh', async () => {
    let resolveRefresh: (value: { pending: number }) => void = () => undefined;
    let resolveSnapshot: (value: UsageSnapshot) => void = () => undefined;
    usageHistory.refresh.mockImplementation(
      () =>
        new Promise<{ pending: number }>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    usage.getSnapshot.mockImplementation(
      () =>
        new Promise<UsageSnapshot>((resolve) => {
          resolveSnapshot = resolve;
        }),
    );

    const pending = router()(event(windowFrame), 'usage.refresh', {});
    expect(usageHistory.refresh).toHaveBeenCalledTimes(1);
    expect(usageHistory.refresh).toHaveBeenCalledWith({ budgetMs: 1_500, rediscover: true });
    expect(usage.getSnapshot).toHaveBeenCalledTimes(1);
    expect(usage.getSnapshot).toHaveBeenCalledWith({ force: true });

    resolveSnapshot(snapshot);
    resolveRefresh({ pending: 3 });
    await expect(pending).resolves.toEqual({ ok: true, data: { pending: 3 } });
  });

  it('keeps the token refresh result when the quota snapshot rejects', async () => {
    usageHistory.refresh.mockResolvedValue({ pending: 2 });
    usage.getSnapshot.mockRejectedValue(new Error('quota unavailable'));

    await expect(router()(event(windowFrame), 'usage.refresh', {})).resolves.toEqual({
      ok: true,
      data: { pending: 2 },
    });

    expect(usageHistory.refresh).toHaveBeenCalledWith({ budgetMs: 1_500, rediscover: true });
    expect(usage.getSnapshot).toHaveBeenCalledWith({ force: true });
  });
});

describe('nest:rpc extensions', () => {
  it('lists the installed extensions', async () => {
    extensions.list.mockReturnValue([demoExtension]);
    await expect(router()(event(windowFrame), 'extensions.list', {})).resolves.toEqual({
      ok: true,
      data: [demoExtension],
    });
    expect(extensions.list).toHaveBeenCalledTimes(1);
  });

  it('installs nothing when the folder picker is dismissed', async () => {
    await expect(router()(event(windowFrame), 'extensions.install', {})).resolves.toEqual({
      ok: true,
      data: null,
    });
    expect(extensions.install).not.toHaveBeenCalled();
  });

  it('installs the folder the user picked', async () => {
    const installResult: ExtensionInstallResult = {
      extension: demoExtension,
      replacedVersion: null,
    };
    state.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/tmp/demo-sunset'] });
    extensions.install.mockResolvedValue(installResult);

    await expect(router()(event(windowFrame), 'extensions.install', {})).resolves.toEqual({
      ok: true,
      data: installResult,
    });
    expect(extensions.install).toHaveBeenCalledWith('/tmp/demo-sunset');
  });

  it('rejects an id that could be read as a path before reaching the service', async () => {
    await expect(
      router()(event(windowFrame), 'extensions.setEnabled', { id: '../bad', enabled: true }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    expect(extensions.setEnabled).not.toHaveBeenCalled();
  });

  it('forwards an enable or disable call', async () => {
    const disabled: ExtensionRecord = { ...demoExtension, enabled: false };
    extensions.setEnabled.mockReturnValue(disabled);

    await expect(
      router()(event(windowFrame), 'extensions.setEnabled', { id: 'demo-sunset', enabled: false }),
    ).resolves.toEqual({ ok: true, data: disabled });
    expect(extensions.setEnabled).toHaveBeenCalledWith('demo-sunset', false);
  });

  it('forwards a removal', async () => {
    extensions.remove.mockResolvedValue(undefined);

    await expect(
      router()(event(windowFrame), 'extensions.remove', { id: 'demo-sunset' }),
    ).resolves.toEqual({ ok: true, data: undefined });
    expect(extensions.remove).toHaveBeenCalledWith('demo-sunset');
  });

  it('lists the packages that ship with the app', async () => {
    const systemMonitor: BundledExtension = {
      id: 'system-monitor',
      name: 'System Monitor',
      version: '0.1.0',
      description: null,
      execution: 'sandbox',
      capabilities: [{ kind: 'system:metrics' }],
      installedVersion: null,
      updateAvailable: false,
    };
    extensions.listBundled.mockResolvedValue([systemMonitor]);

    await expect(router()(event(windowFrame), 'extensions.listBundled', {})).resolves.toEqual({
      ok: true,
      data: [systemMonitor],
    });
    expect(extensions.listBundled).toHaveBeenCalledTimes(1);
  });

  it('installs a bundled package and resynchronizes the runtime', async () => {
    const installResult: ExtensionInstallResult = {
      extension: demoPlugin,
      replacedVersion: null,
    };
    extensions.installBundled.mockResolvedValue(installResult);

    await expect(
      router()(event(windowFrame), 'extensions.installBundled', { id: 'system-monitor' }),
    ).resolves.toEqual({ ok: true, data: installResult });
    expect(extensions.installBundled).toHaveBeenCalledWith('system-monitor');
    expect(plugins.sync).toHaveBeenCalledTimes(1);
  });

  it('rejects a bundled id that could be read as a path', async () => {
    await expect(
      router()(event(windowFrame), 'extensions.installBundled', { id: '../bad' }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    expect(extensions.installBundled).not.toHaveBeenCalled();
  });
});

describe('nest:rpc plugin runtime', () => {
  it('grants consent and resynchronizes the runtime', async () => {
    const approved: ExtensionRecord = { ...demoPlugin, updatedAt: '2025-02-01T00:00:00.000Z' };
    extensions.grantConsent.mockReturnValue(approved);

    await expect(
      router()(event(windowFrame), 'extensions.grantConsent', { id: 'acme-stats' }),
    ).resolves.toEqual({ ok: true, data: approved });
    expect(extensions.grantConsent).toHaveBeenCalledWith('acme-stats');
    expect(plugins.sync).toHaveBeenCalledTimes(1);
  });

  it('resynchronizes after enabling, removing and installing', async () => {
    extensions.setEnabled.mockReturnValue(demoPlugin);
    extensions.remove.mockResolvedValue(undefined);
    extensions.install.mockResolvedValue({ extension: demoPlugin, replacedVersion: null });
    state.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/tmp/acme-stats'] });

    await router()(event(windowFrame), 'extensions.setEnabled', {
      id: 'acme-stats',
      enabled: true,
    });
    await router()(event(windowFrame), 'extensions.remove', { id: 'acme-stats' });
    await router()(event(windowFrame), 'extensions.install', {});

    expect(plugins.sync).toHaveBeenCalledTimes(3);
  });

  it('reads plugin settings from the store', async () => {
    const values: PluginSettingValues = { endpoint: 'https://api.example.com' };
    extensions.list.mockReturnValue([demoPlugin]);
    pluginStore.getSettings.mockReturnValue(values);

    await expect(
      router()(event(windowFrame), 'extensions.getPluginSettings', { id: 'acme-stats' }),
    ).resolves.toEqual({ ok: true, data: values });
    expect(pluginStore.getSettings).toHaveBeenCalledWith('acme-stats', demoPlugin.settingsSchema);
  });

  it('refuses settings for a data extension', async () => {
    extensions.list.mockReturnValue([demoExtension]);

    await expect(
      router()(event(windowFrame), 'extensions.getPluginSettings', { id: 'demo-sunset' }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_extension' } });
    expect(pluginStore.getSettings).not.toHaveBeenCalled();
  });

  it('refuses settings for an extension that is not installed', async () => {
    extensions.list.mockReturnValue([]);

    await expect(
      router()(event(windowFrame), 'extensions.getPluginSettings', { id: 'acme-stats' }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'extension_not_found' } });
  });

  it('saves plugin settings and pushes them to the running plugin', async () => {
    const saved: PluginSettingValues = { endpoint: 'https://other.example.com' };
    extensions.list.mockReturnValue([demoPlugin]);
    pluginStore.updateSettings.mockReturnValue(saved);

    await expect(
      router()(event(windowFrame), 'extensions.updatePluginSettings', {
        id: 'acme-stats',
        values: saved,
      }),
    ).resolves.toEqual({ ok: true, data: saved });
    expect(pluginStore.updateSettings).toHaveBeenCalledWith(
      'acme-stats',
      demoPlugin.settingsSchema,
      saved,
    );
    expect(plugins.notifySettingsChanged).toHaveBeenCalledWith('acme-stats', saved);
  });

  it('returns the runtime snapshot', async () => {
    const snapshot: PluginSlotSnapshot = {
      safeMode: false,
      panels: [
        {
          extensionId: 'acme-stats',
          panelId: 'overview',
          fullId: 'acme-stats/overview',
          title: 'Overview',
          nodes: [{ type: 'divider' }],
        },
      ],
      statusBarItems: [],
      commands: [],
    };
    plugins.snapshot.mockReturnValue(snapshot);

    await expect(router()(event(windowFrame), 'plugins.snapshot', {})).resolves.toEqual({
      ok: true,
      data: snapshot,
    });
  });

  it('runs a plugin command', async () => {
    plugins.runCommand.mockResolvedValue(undefined);

    await expect(
      router()(event(windowFrame), 'plugins.runCommand', {
        extensionId: 'acme-stats',
        command: 'refresh',
        args: { scope: 'all' },
      }),
    ).resolves.toEqual({ ok: true, data: undefined });
    expect(plugins.runCommand).toHaveBeenCalledWith('acme-stats', 'refresh', { scope: 'all' });
  });

  it('rejects a command id that could be read as a path', async () => {
    await expect(
      router()(event(windowFrame), 'plugins.runCommand', {
        extensionId: 'acme-stats',
        command: '../refresh',
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    expect(plugins.runCommand).not.toHaveBeenCalled();
  });

  it('rejects an invalid extension id before reaching the runtime', async () => {
    await expect(
      router()(event(windowFrame), 'plugins.runCommand', {
        extensionId: '../acme',
        command: 'refresh',
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    expect(plugins.runCommand).not.toHaveBeenCalled();
  });
});

describe('nest:rpc without a plugin runtime', () => {
  beforeEach(() => {
    registerIpc({
      core: { extensions, pluginStore } as unknown as Core,
      info: () => info,
      updates: {} as UpdateService,
      getWindow: () => window as never,
    });
  });

  it('reports safe mode and no slots', async () => {
    await expect(router()(event(windowFrame), 'plugins.snapshot', {})).resolves.toEqual({
      ok: true,
      data: emptySnapshot,
    });
  });

  it('refuses to run a command', async () => {
    await expect(
      router()(event(windowFrame), 'plugins.runCommand', {
        extensionId: 'acme-stats',
        command: 'refresh',
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'plugin_unsupported' } });
  });
});

const demoProject: Project = {
  id: 'project-alpha',
  name: 'alpha',
  path: '/repos/alpha',
  setupScript: null,
  defaultBaseRef: 'main',
  sortOrder: 0,
  hidden: false,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const demoCheckout: Task = {
  id: 'task-alpha',
  projectId: demoProject.id,
  kind: 'checkout',
  slug: '@main',
  title: 'main checkout',
  branch: 'main',
  baseRef: null,
  workspacePath: demoProject.path,
  status: 'active',
  setupError: null,
  workflowStatus: 'in_progress',
  pinned: false,
  sortOrder: 0,
  notes: null,
  archivedAt: null,
  unread: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const demoRoot: ProjectRoot = {
  id: 'root-repos',
  path: '/repos',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const demoSession: Session = {
  id: 'session-a',
  taskId: demoCheckout.id,
  harnessId: 'codex',
  title: 'Parser work',
  status: 'idle',
  cwd: demoCheckout.workspacePath,
  exitCode: null,
  harnessSessionId: null,
  resumeMode: 'latest',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const discoveryResult: ProjectDiscoveryResult = {
  rootPath: '/repos',
  rootName: 'repos',
  rootAlreadySaved: false,
  candidates: [
    {
      path: '/repos/alpha',
      relativePath: 'alpha',
      name: 'alpha',
      alreadyAdded: false,
      existingProjectId: null,
      eligible: true,
      reason: null,
      isSubmodule: false,
    },
    {
      path: '/repos/beta',
      relativePath: 'beta',
      name: 'beta',
      alreadyAdded: false,
      existingProjectId: null,
      eligible: false,
      reason: 'empty_repository',
      isSubmodule: false,
    },
  ],
  enclosingRepoPath: null,
  enclosingProjectId: null,
  warnings: [{ path: '/repos/beta', code: 'empty_repository', message: 'no commits yet' }],
  truncated: false,
  complete: true,
};

function addedEntry(project: Project, checkout: Task, relativePath: string) {
  return { path: project.path, relativePath, project, checkout };
}

describe('nest:rpc task listing', () => {
  it('lists tasks immediately without waiting for a worktree sync', async () => {
    tasks.list.mockReturnValue([demoCheckout]);

    await expect(router()(event(windowFrame), 'tasks.list', {})).resolves.toEqual({
      ok: true,
      data: [demoCheckout],
    });
    expect(tasks.list).toHaveBeenCalledTimes(1);
    expect(tasks.list).toHaveBeenCalledWith(undefined, { includeArchived: undefined });
    expect(tasks.syncLinkedWorktrees).not.toHaveBeenCalled();
  });
});

describe('nest:rpc session resume', () => {
  it('forwards an automatic resume when the renderer asks for one', async () => {
    sessions.resume.mockResolvedValue(demoSession);

    await expect(
      router()(event(windowFrame), 'sessions.resume', {
        sessionId: demoSession.id,
        auto: true,
      }),
    ).resolves.toEqual({ ok: true, data: demoSession });
    expect(sessions.resume).toHaveBeenCalledTimes(1);
    expect(sessions.resume).toHaveBeenCalledWith(demoSession.id, { auto: true });
  });

  it('passes undefined when auto is omitted', async () => {
    sessions.resume.mockResolvedValue(demoSession);

    await expect(
      router()(event(windowFrame), 'sessions.resume', { sessionId: demoSession.id }),
    ).resolves.toEqual({ ok: true, data: demoSession });
    expect(sessions.resume).toHaveBeenCalledTimes(1);
    expect(sessions.resume).toHaveBeenCalledWith(demoSession.id, undefined);
  });
});

describe('nest:rpc session tabs', () => {
  it('forwards a dragged tab order to the session service', async () => {
    sessions.reorder.mockReturnValue(undefined);

    await expect(
      router()(event(windowFrame), 'sessions.reorder', {
        taskId: 'task-a',
        sessionIds: ['session-b', 'session-a'],
      }),
    ).resolves.toEqual({ ok: true, data: undefined });
    expect(sessions.reorder).toHaveBeenCalledWith('task-a', ['session-b', 'session-a']);
  });

  it('rejects a reorder without a task before reaching the service', async () => {
    await expect(
      router()(event(windowFrame), 'sessions.reorder', { sessionIds: ['session-a'] }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    expect(sessions.reorder).not.toHaveBeenCalled();
  });

  it('forwards a rename to the session service', async () => {
    sessions.rename.mockReturnValue(demoSession);

    await expect(
      router()(event(windowFrame), 'sessions.rename', {
        sessionId: demoSession.id,
        title: 'Parser work',
      }),
    ).resolves.toEqual({ ok: true, data: demoSession });
    expect(sessions.rename).toHaveBeenCalledWith(demoSession.id, 'Parser work');
  });

  it('rejects a blank title before reaching the service', async () => {
    await expect(
      router()(event(windowFrame), 'sessions.rename', { sessionId: 'session-a', title: '   ' }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    expect(sessions.rename).not.toHaveBeenCalled();
  });

  it('forwards a viewed ready acknowledgement to the session service', async () => {
    sessions.acknowledgeReady.mockReturnValue(undefined);

    await expect(
      router()(event(windowFrame), 'sessions.acknowledgeReady', { sessionId: demoSession.id }),
    ).resolves.toEqual({ ok: true, data: undefined });
    expect(sessions.acknowledgeReady).toHaveBeenCalledTimes(1);
    expect(sessions.acknowledgeReady).toHaveBeenCalledWith(demoSession.id);
  });
});

describe('nest:rpc composite projects', () => {
  it('previews the repositories below a folder', async () => {
    projects.discover.mockResolvedValue(discoveryResult);

    await expect(
      router()(event(windowFrame), 'projects.discover', { path: '/repos' }),
    ).resolves.toEqual({ ok: true, data: discoveryResult });
    expect(projects.discover).toHaveBeenCalledWith('/repos');
  });

  it('imports many repositories and reconciles the watchers once', async () => {
    const betaProject: Project = { ...demoProject, id: 'project-beta', path: '/repos/beta' };
    const betaCheckout: Task = {
      ...demoCheckout,
      id: 'task-beta',
      projectId: betaProject.id,
      workspacePath: betaProject.path,
    };
    const result: ProjectImportResult = {
      root: demoRoot,
      added: [
        addedEntry(demoProject, demoCheckout, 'alpha'),
        addedEntry(betaProject, betaCheckout, 'beta'),
      ],
      existing: [],
      skipped: [],
    };
    projects.import.mockResolvedValue(result);

    await expect(
      router()(event(windowFrame), 'projects.import', {
        rootPath: '/repos',
        paths: ['/repos/alpha', '/repos/beta'],
      }),
    ).resolves.toEqual({ ok: true, data: result });

    expect(projects.import).toHaveBeenCalledTimes(1);
    expect(projects.import).toHaveBeenCalledWith({
      rootPath: '/repos',
      paths: ['/repos/alpha', '/repos/beta'],
      saveRoot: undefined,
    });
    expect(tasksChanged).toHaveBeenCalledTimes(1);
  });

  it('leaves the watchers alone when nothing was added', async () => {
    const result: ProjectImportResult = {
      root: demoRoot,
      added: [],
      existing: [
        {
          path: demoProject.path,
          relativePath: 'alpha',
          project: demoProject,
          checkout: demoCheckout,
        },
      ],
      skipped: [],
    };
    projects.import.mockResolvedValue(result);

    await expect(
      router()(event(windowFrame), 'projects.import', {
        rootPath: '/repos',
        paths: ['/repos/alpha'],
      }),
    ).resolves.toEqual({ ok: true, data: result });
    expect(tasksChanged).not.toHaveBeenCalled();
  });

  it('forwards the saveRoot flag', async () => {
    const result: ProjectImportResult = { root: null, added: [], existing: [], skipped: [] };
    projects.import.mockResolvedValue(result);

    await router()(event(windowFrame), 'projects.import', {
      rootPath: '/repos',
      paths: [],
      saveRoot: false,
    });

    expect(projects.import).toHaveBeenCalledWith({
      rootPath: '/repos',
      paths: [],
      saveRoot: false,
    });
    expect(tasksChanged).not.toHaveBeenCalled();
  });

  it('lists and removes composite roots', async () => {
    projects.listRoots.mockReturnValue([demoRoot]);
    projects.removeRoot.mockReturnValue(undefined);

    await expect(router()(event(windowFrame), 'projects.listRoots', {})).resolves.toEqual({
      ok: true,
      data: [demoRoot],
    });
    await expect(
      router()(event(windowFrame), 'projects.removeRoot', { rootId: demoRoot.id }),
    ).resolves.toEqual({ ok: true, data: undefined });
    expect(projects.removeRoot).toHaveBeenCalledWith(demoRoot.id);
    expect(tasksChanged).not.toHaveBeenCalled();
  });

  it('rejects a discovery or an import without a path', async () => {
    await expect(router()(event(windowFrame), 'projects.discover', {})).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_params' },
    });
    await expect(
      router()(event(windowFrame), 'projects.import', { paths: [] }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    expect(projects.discover).not.toHaveBeenCalled();
    expect(projects.import).not.toHaveBeenCalled();
  });
});

/** Options the folder picker was called with, whether or not a window is passed. */
function pickerOptions(call: unknown[]): Record<string, unknown> {
  const last = call[call.length - 1];
  return last as Record<string, unknown>;
}

describe('nest:rpc folder picker', () => {
  it('starts in the default path when the renderer names one', async () => {
    state.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['D:/nest/picked'] });

    await expect(
      router()(event(windowFrame), 'dialog.pickDirectory', { defaultPath: 'D:/nest/worktrees' }),
    ).resolves.toEqual({ ok: true, data: 'D:/nest/picked' });

    expect(state.showOpenDialog).toHaveBeenCalledTimes(1);
    expect(pickerOptions(state.showOpenDialog.mock.calls[0]!)).toEqual({
      properties: ['openDirectory'],
      defaultPath: 'D:/nest/worktrees',
    });
  });

  it('omits the default path when the renderer sends none', async () => {
    await expect(router()(event(windowFrame), 'dialog.pickDirectory', {})).resolves.toEqual({
      ok: true,
      data: null,
    });

    const options = pickerOptions(state.showOpenDialog.mock.calls[0]!);
    expect(options).toEqual({ properties: ['openDirectory'] });
    expect('defaultPath' in options).toBe(false);
  });
});

const worktreePreview: TaskPreview = {
  branch: 'nest/fix-login',
  slug: 'fix-login',
  workspacePath: 'D:/repos/alpha-fix-login',
  baseRef: 'main',
  baseSource: 'project',
  baseAvailable: true,
  folderName: 'alpha-fix-login',
  parentDir: 'D:/repos',
  parentDirSource: 'sibling',
  workspacePathAvailable: true,
  workspacePathError: null,
  branchAvailable: true,
  branchError: null,
};

const worktreeTask: Task = {
  ...demoCheckout,
  id: 'task-worktree',
  kind: 'worktree',
  slug: 'fix-login',
  title: 'Fix login',
  branch: 'nest/fix-login',
  baseRef: 'main',
  workspacePath: 'D:/repos/alpha-fix-login',
};

describe('nest:rpc task workspace params', () => {
  it('forwards the explicit parent, folder and branch to the preview', async () => {
    tasks.preview.mockResolvedValue(worktreePreview);

    await expect(
      router()(event(windowFrame), 'tasks.preview', {
        projectId: demoProject.id,
        title: 'Fix login',
        baseRef: 'main',
        parentDir: 'D:/repos',
        folderName: 'alpha-fix-login',
        branch: 'nest/fix-login',
      }),
    ).resolves.toEqual({ ok: true, data: worktreePreview });

    expect(tasks.preview).toHaveBeenCalledTimes(1);
    expect(tasks.preview).toHaveBeenCalledWith({
      projectId: demoProject.id,
      title: 'Fix login',
      baseRef: 'main',
      parentDir: 'D:/repos',
      folderName: 'alpha-fix-login',
      branch: 'nest/fix-login',
    });
    // The router validates the whole preview, so every new field reaches the dialog.
    expect(TaskPreviewSchema.safeParse(worktreePreview).success).toBe(true);
  });

  it('forwards the explicit parent, folder and branch to the creation', async () => {
    tasks.create.mockResolvedValue(worktreeTask);

    await expect(
      router()(event(windowFrame), 'tasks.create', {
        projectId: demoProject.id,
        title: 'Fix login',
        baseRef: 'main',
        parentDir: 'D:/repos',
        folderName: 'alpha-fix-login',
        branch: 'nest/fix-login',
        operationId: 'op-1',
      }),
    ).resolves.toEqual({ ok: true, data: worktreeTask });

    expect(tasks.create).toHaveBeenCalledTimes(1);
    expect(tasks.create).toHaveBeenCalledWith({
      projectId: demoProject.id,
      title: 'Fix login',
      baseRef: 'main',
      parentDir: 'D:/repos',
      folderName: 'alpha-fix-login',
      branch: 'nest/fix-login',
      operationId: 'op-1',
    });
    expect(tasksChanged).toHaveBeenCalledTimes(1);
  });

  it('reports an unusable preview result instead of passing it on', async () => {
    tasks.preview.mockResolvedValue({ ...worktreePreview, parentDirSource: 'elsewhere' });

    await expect(
      router()(event(windowFrame), 'tasks.preview', { projectId: demoProject.id }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_result' } });
  });
});

describe('nest:rpc worktree adoption and rescan', () => {
  it('adopts a worktree, returns the task and reconciles the watchers once', async () => {
    tasks.adoptWorktree.mockResolvedValue(worktreeTask);

    await expect(
      router()(event(windowFrame), 'tasks.adoptWorktree', {
        path: worktreeTask.workspacePath,
      }),
    ).resolves.toEqual({ ok: true, data: worktreeTask });

    expect(tasks.adoptWorktree).toHaveBeenCalledTimes(1);
    expect(tasks.adoptWorktree).toHaveBeenCalledWith(worktreeTask.workspacePath);
    expect(tasksChanged).toHaveBeenCalledTimes(1);
  });

  it('reconciles the watchers when a rescan changed something', async () => {
    tasks.syncWorktrees.mockResolvedValue(true);

    await expect(router()(event(windowFrame), 'tasks.syncWorktrees', {})).resolves.toEqual({
      ok: true,
      data: { changed: true },
    });

    expect(tasks.syncWorktrees).toHaveBeenCalledTimes(1);
    expect(tasks.syncWorktrees).toHaveBeenCalledWith(undefined);
    expect(tasksChanged).toHaveBeenCalledTimes(1);
  });

  it('forwards a scoped rescan and leaves the watchers alone when nothing changed', async () => {
    tasks.syncWorktrees.mockResolvedValue(false);

    await expect(
      router()(event(windowFrame), 'tasks.syncWorktrees', { projectId: demoProject.id }),
    ).resolves.toEqual({ ok: true, data: { changed: false } });

    expect(tasks.syncWorktrees).toHaveBeenCalledWith(demoProject.id);
    expect(tasksChanged).not.toHaveBeenCalled();
  });

  it('rejects a failed adoption without reconciling the watchers', async () => {
    tasks.adoptWorktree.mockRejectedValue(new Error('not a linked worktree'));

    await expect(
      router()(event(windowFrame), 'tasks.adoptWorktree', { path: '/repos/plain' }),
    ).resolves.toMatchObject({ ok: false });

    expect(tasks.adoptWorktree).toHaveBeenCalledWith('/repos/plain');
    expect(tasksChanged).not.toHaveBeenCalled();
  });
});

describe('nest:rpc task removal', () => {
  it('lifts the removal marker of a task that was removed', async () => {
    tasks.remove.mockResolvedValue(undefined);

    await expect(
      router()(event(windowFrame), 'tasks.remove', { taskId: worktreeTask.id, force: true }),
    ).resolves.toEqual({ ok: true, data: undefined });

    expect(tasks.remove).toHaveBeenCalledWith(worktreeTask.id, {
      force: true,
      deleteBranch: undefined,
    });
    expect(afterRemoveTask).toHaveBeenCalledWith(worktreeTask.id);
    expect(tasksChanged).toHaveBeenCalledTimes(1);
  });

  it('lifts the removal marker of a task whose removal failed', async () => {
    // A failed removal keeps the task, so its watch has to come back on the
    // reconciliation that follows: the marker must not outlive the attempt.
    tasks.remove.mockRejectedValue(new Error('resource busy or locked'));

    await expect(
      router()(event(windowFrame), 'tasks.remove', { taskId: worktreeTask.id }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'internal_error' } });

    expect(afterRemoveTask).toHaveBeenCalledWith(worktreeTask.id);
    expect(tasksChanged).toHaveBeenCalledTimes(1);
  });
});

describe('nest:rpc project base check', () => {
  it('checks the project base against the main checkout branch', async () => {
    const result = {
      defaultBaseRef: 'origin/main',
      mainBranch: 'develop',
      mismatchedBranches: ['develop'],
      matches: false,
    };
    projects.baseCheck.mockResolvedValue(result);

    await expect(
      router()(event(windowFrame), 'projects.baseCheck', { projectId: demoProject.id }),
    ).resolves.toEqual({ ok: true, data: result });

    expect(projects.baseCheck).toHaveBeenCalledTimes(1);
    expect(projects.baseCheck).toHaveBeenCalledWith(demoProject.id);
  });

  it('reports a base check result missing matches', async () => {
    projects.baseCheck.mockResolvedValue({
      defaultBaseRef: 'origin/main',
      mainBranch: 'develop',
      mismatchedBranches: ['develop'],
    });

    await expect(
      router()(event(windowFrame), 'projects.baseCheck', { projectId: demoProject.id }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_result' } });
  });

  it('reports a base check result missing mismatchedBranches', async () => {
    projects.baseCheck.mockResolvedValue({
      defaultBaseRef: 'origin/main',
      mainBranch: 'develop',
      matches: false,
    });

    await expect(
      router()(event(windowFrame), 'projects.baseCheck', { projectId: demoProject.id }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_result' } });
  });
});

describe('nest:rpc files.reveal', () => {
  it('selects a file in the file manager', async () => {
    files.reveal.mockResolvedValue({ path: 'D:/repo/src/app.ts', kind: 'file' });

    await expect(
      router()(event(windowFrame), 'files.reveal', { taskId: 'task-1', path: 'src/app.ts' }),
    ).resolves.toEqual({ ok: true, data: undefined });

    expect(files.reveal).toHaveBeenCalledTimes(1);
    expect(files.reveal).toHaveBeenCalledWith('task-1', 'src/app.ts');
    expect(state.showItemInFolder).toHaveBeenCalledTimes(1);
    expect(state.showItemInFolder).toHaveBeenCalledWith('D:/repo/src/app.ts');
    expect(state.openPath).not.toHaveBeenCalled();
  });

  it('opens a directory in the file manager', async () => {
    files.reveal.mockResolvedValue({ path: 'D:/repo/src', kind: 'directory' });
    state.openPath.mockResolvedValue('');

    await expect(
      router()(event(windowFrame), 'files.reveal', { taskId: 'task-1', path: 'src/missing.ts' }),
    ).resolves.toEqual({ ok: true, data: undefined });

    expect(state.openPath).toHaveBeenCalledTimes(1);
    expect(state.openPath).toHaveBeenCalledWith('D:/repo/src');
    expect(state.showItemInFolder).not.toHaveBeenCalled();
  });

  it('refuses a path the core rejects and never touches the shell', async () => {
    files.reveal.mockRejectedValue(
      new NestError('invalid_path', 'Path is outside the workspace: ../x'),
    );

    await expect(
      router()(event(windowFrame), 'files.reveal', { taskId: 'task-1', path: '../x' }),
    ).resolves.toEqual({
      ok: false,
      error: { code: 'invalid_path', message: 'Path is outside the workspace: ../x' },
    });

    expect(state.showItemInFolder).not.toHaveBeenCalled();
    expect(state.openPath).not.toHaveBeenCalled();
  });
});

describe('nest:rpc settings and logging', () => {
  it('reports a changed logging section to onSettingsChanged', async () => {
    const saved = AppSettingsSchema.parse({
      disabledHarnesses: [],
      customCommand: '',
      logging: { enabled: true, directory: '', maxFileSizeMb: 10, maxFiles: 5, verbose: false },
    });
    settings.update.mockReturnValue(saved);

    await expect(
      router()(event(windowFrame), 'settings.update', {
        logging: { enabled: true, directory: '', maxFileSizeMb: 10, maxFiles: 5, verbose: false },
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(settingsChanged).toHaveBeenCalledTimes(1);
    expect(settingsChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        logging: expect.objectContaining({ enabled: true }),
      }),
    );
  });

  it('does not report a save that leaves logging alone', async () => {
    const saved = AppSettingsSchema.parse({ disabledHarnesses: [], customCommand: '' });
    settings.update.mockReturnValue({ ...saved, copyEnvFiles: true });

    await expect(
      router()(event(windowFrame), 'settings.update', { copyEnvFiles: true }),
    ).resolves.toMatchObject({ ok: true });

    expect(settingsChanged).not.toHaveBeenCalled();
  });

  it('answers logs.info with the configured log file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'nest-logs-info-'));
    try {
      await configureLogging({
        enabled: true,
        directory: dir,
        maxFileBytes: 1_000_000,
        maxFiles: 2,
        verbose: false,
      });

      const result = await router()(event(windowFrame), 'logs.info', {});

      expect(result).toMatchObject({
        ok: true,
        data: {
          enabled: true,
          directory: dir,
          file: path.join(dir, 'nest.log'),
          error: null,
        },
      });
      // The enabled log opens with a header line, so the file is never empty.
      expect((result.data as { sizeBytes: number }).sizeBytes).toBeGreaterThan(0);
    } finally {
      await closeLogging();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('opens the log folder', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'nest-logs-open-'));
    try {
      await configureLogging({
        enabled: false,
        directory: dir,
        maxFileBytes: 1_000_000,
        maxFiles: 2,
        verbose: false,
      });
      state.openPath.mockResolvedValue('');

      await expect(router()(event(windowFrame), 'logs.open', {})).resolves.toEqual({
        ok: true,
        data: { opened: true },
      });
      expect(state.openPath).toHaveBeenCalledWith(dir);
    } finally {
      await closeLogging();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('nest:rpc runtime profile', () => {
  it('counts a routed call while NEST_PROFILE_RUNTIME is 1', async () => {
    const original = process.env.NEST_PROFILE_RUNTIME;
    process.env.NEST_PROFILE_RUNTIME = '1';
    resetRuntimeProfile();
    try {
      await expect(router()(event(windowFrame), 'app.info', {})).resolves.toMatchObject({
        ok: true,
      });
      expect(getRuntimeProfileSummary().rpcs['app.info']?.calls).toBe(1);
    } finally {
      resetRuntimeProfile();
      if (original === undefined) delete process.env.NEST_PROFILE_RUNTIME;
      else process.env.NEST_PROFILE_RUNTIME = original;
    }
  });
});
