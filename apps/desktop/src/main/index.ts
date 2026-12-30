import { app, BrowserWindow, Menu, shell } from 'electron';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import {
  closeLogging,
  configureLogging,
  createCore,
  createDriver,
  log,
  markStartupPhase,
  resolveWorktreesRoot,
  setRuntimeProfileEnabled,
  setRuntimeProfileSink,
  setStartupProfileSink,
  startHookServer,
  type Core,
  type HookServer,
} from '@nest/core';
import {
  computeAppearanceStylePlan,
  type AppInfo,
  type AppSettings,
  type NestEvent,
  type ResolvedExtensionTheme,
} from '@nest/shared';
import { currentAppUrl } from './appUrl';
import { decideExternalLink, decideNavigation, isAppUrl } from './boundaries';
import { ConnectionManager } from './db/manager';
import { createSecretBox } from './db/secrets';
import { registerIpc } from './ipc';
import { setAppBadge, showNotification } from './notifications';
import { PluginRuntimeManager } from './pluginHost';
import { resolveProfileName } from './profile';
import { createBoundedRelease } from './release';
import { startShutdownTrace, type ShutdownTrace } from './shutdownTrace';
import { UpdateService } from './updates';
import { armSelfTerminate } from './watchdog';
import { WorkspaceWatcher } from './watcher';

const profile = resolveProfileName(process.env.NEST_PROFILE);
app.setName('Nest');
// Windows only shows toasts for an app with a registered AppUserModelID, which
// the NSIS shortcut uses as well. Other platforms ignore this call.
app.setAppUserModelId('dev.nest.desktop');

if (process.env.NEST_USER_DATA) {
  const userDataPath = path.resolve(process.env.NEST_USER_DATA);
  mkdirSync(userDataPath, { recursive: true });
  app.setPath('userData', userDataPath);
} else if (profile) {
  const profilePath = path.join(app.getPath('appData'), 'Nest', 'profiles', profile);
  mkdirSync(profilePath, { recursive: true });
  app.setPath('userData', profilePath);
}

const userData = app.getPath('userData');
const dbPath = process.env.NEST_DB_PATH ?? path.join(userData, 'nest.db');
const shutdownLogPath = path.join(userData, 'shutdown.log');
// Empty means each repository creates worktrees one level above itself by default.
// `NEST_WORKTREES_ROOT` overrides that default (e.g. for isolated E2E runs);
// a path saved in Settings overrides both for new worktrees.
const defaultWorktreesRoot = process.env.NEST_WORKTREES_ROOT?.trim() ?? '';
const fakeHarnessScript = app.isPackaged
  ? path.join(process.resourcesPath, 'fake-harness.mjs')
  : path.resolve(app.getAppPath(), '../../scripts/fake-harness.mjs');
// The extension packages that ship with the app: copied next to the executable
// by the installer, and read from the repository in development.
const bundledExtensionsRoot = app.isPackaged
  ? path.join(process.resourcesPath, 'plugins')
  : path.resolve(app.getAppPath(), '../../examples/plugins');

let mainWindow: BrowserWindow | null = null;
let core: Core | null = null;
let connectionManager: ConnectionManager | null = null;
let hookServer: HookServer | null = null;
let watcher: WorkspaceWatcher | null = null;
let updates: UpdateService | null = null;
let plugins: PluginRuntimeManager | null = null;
let shuttingDown = false;
let resourcesReleased = false;
let quitting = false;
/** What asked for the quit, written into the shutdown trace. */
let quitSource: string | null = null;
let shutdownTrace: ShutdownTrace = () => {};
const deferredStartupTimers: NodeJS.Timeout[] = [];
let deferredStartupScheduled = false;

/** After this long a quit is forced with `app.exit`, whether or not the release finished. */
const QUIT_SOFT_DEADLINE_MS = 8_000;
/** After this long a quit kills the process from a worker thread, even if the main thread is blocked. */
const QUIT_HARD_DEADLINE_MS = 12_000;
/** Bound for the updater's release, which now includes the harness grace period. */
const UPDATE_RELEASE_TIMEOUT_MS = 10_000;

// Safe mode keeps every plugin window closed: the renderer then shows only
// built-in UI, and nothing untrusted is evaluated.
const pluginSafeMode =
  process.env.NEST_DISABLE_PLUGINS === '1' || process.argv.includes('--disable-plugins');

function broadcast(event: NestEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('nest:event', event);
  }
}

/**
 * Window paint behind the renderer. A light window with the dark default would
 * flash black on restore, so the background follows the resolved theme. Before
 * the core exists there is no saved theme, and the dark default is used.
 */
function windowBackground(
  settings: AppSettings | undefined,
  activeThemes: readonly ResolvedExtensionTheme[],
): string {
  if (!settings) return '#080a0e';
  return computeAppearanceStylePlan(settings, activeThemes).windowBackground;
}

/**
 * The same plan `applyAppearance` in the renderer writes, run before React
 * mounts so a restored window never flashes the wrong theme, density, accent or
 * catalog/extension palette. The plan is pure data, so serializing it keeps the
 * pre-paint document and the first render in agreement.
 */
function appearanceScript(
  settings: AppSettings,
  activeThemes: readonly ResolvedExtensionTheme[],
): string {
  const plan = computeAppearanceStylePlan(settings, activeThemes);
  return `(() => {
  const root = document.documentElement;
  root.dataset.theme = ${JSON.stringify(plan.dataTheme)};
  const set = ${JSON.stringify(plan.setProperties)};
  for (const [property, value] of Object.entries(set)) root.style.setProperty(property, value);
  const remove = ${JSON.stringify(plan.removeProperties)};
  for (const property of remove) root.style.removeProperty(property);
})();`;
}

/**
 * Applies the saved logging settings. Called once after the core exists and
 * again after every save, so switching logging on or changing the folder takes
 * effect without a restart. Off by default: nothing is written and the
 * profilers stay idle until it is switched on.
 */
function applyLogging(settings: AppSettings['logging']): void {
  const directory = settings.directory.trim() || path.join(userData, 'logs');
  void configureLogging({
    enabled: settings.enabled,
    directory,
    maxFileBytes: settings.maxFileSizeMb * 1024 * 1024,
    maxFiles: settings.maxFiles,
    verbose: settings.verbose,
  });
  setRuntimeProfileEnabled(settings.enabled);
  setRuntimeProfileSink(settings.enabled ? (level, line) => log(level, 'runtime', line) : null);
  setStartupProfileSink(settings.enabled ? (line) => log('info', 'startup', line) : null);
}

/**
 * Releases every handle Nest holds on the filesystem and on child processes:
 * workspace watches, plugin window sandboxes, PTY sessions and the database.
 *
 * The watches are native subscriptions, so releasing them is asynchronous. The
 * caller waits for them, so quitting ends after the handles are gone instead of
 * leaving them to process teardown while the next process touches the same
 * folders.
 *
 * Sessions stop through the core's graceful shutdown: every harness gets a
 * grace period to exit on its own before its process tree is forced, and the
 * database closes only after that.
 *
 * Every handle is dropped as it is released, so a second call finds nothing
 * left and resolves at once.
 */
function releaseResources(trace: ShutdownTrace = () => {}): Promise<void> {
  for (const timer of deferredStartupTimers.splice(0)) clearTimeout(timer);
  updates?.stop();
  updates = null;
  plugins?.stopAll();
  plugins = null;
  trace('plugins-stopped');
  const watchesClosed = watcher?.close().catch(() => {}) ?? Promise.resolve();
  watcher = null;
  const hooksClosed = hookServer?.close().catch(() => {}) ?? Promise.resolve();
  hookServer = null;
  const loggingClosed = closeLogging().catch(() => {});
  const manager = connectionManager;
  connectionManager = null;
  const dbClosed = manager?.closeAll().catch(() => {}) ?? Promise.resolve();
  const coreClosed =
    core?.shutdown({ onPhase: (phase) => trace(`core:${phase}`) }) ?? Promise.resolve();
  core = null;
  return Promise.all([watchesClosed, hooksClosed, loggingClosed, dbClosed, coreClosed]).then(() => {
    trace('released');
  });
}

/**
 * Releases everything once and reports whether it finished inside the bound.
 * Quit and the updater share this run: an update must not start while a
 * release is still in flight, and a second caller must not start a second one.
 * The bound covers the harness grace period the release now waits for.
 */
const releaseWithinBound = createBoundedRelease(
  () => releaseResources(shutdownTrace),
  UPDATE_RELEASE_TIMEOUT_MS,
);

/**
 * Tells the plugin runtimes whether the window can be seen, so a plugin that
 * samples the machine stops while Nest sits minimized. Called on every
 * Electron visibility event; `isVisible()` and `isMinimized()` decide,
 * so an occluded or hidden window counts as off screen.
 */
function reportWindowVisibility(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  plugins?.setHostVisible(mainWindow.isVisible() && !mainWindow.isMinimized());
}

/**
 * Startup work that is not needed to paint the first window: workspace
 * watches, the plugin runtime and the background linked-worktree scan are
 * staggered after `ready-to-show` so they never compete with the first paint.
 */
function scheduleDeferredStartup(): void {
  markStartupPhase('ready-to-show');
  if (deferredStartupScheduled) return;
  deferredStartupScheduled = true;

  const scheduleDeferred = (delayMs: number, work: () => void): void => {
    const timer = setTimeout(() => {
      const index = deferredStartupTimers.indexOf(timer);
      if (index !== -1) deferredStartupTimers.splice(index, 1);
      if (shuttingDown || quitting || !core) return;
      work();
    }, delayMs);
    timer.unref();
    deferredStartupTimers.push(timer);
  };

  scheduleDeferred(200, () => {
    if (!core) return;
    const activeTasks = core.tasks.list(undefined, { includeArchived: false });
    const priorityTaskId =
      activeTasks.find((task) => task.kind === 'checkout')?.id ?? activeTasks[0]?.id ?? null;
    markStartupPhase('watcher-sync-start');
    void watcher?.sync(activeTasks, { priorityTaskId });
  });

  scheduleDeferred(800, () => {
    markStartupPhase('plugins-sync-start');
    void plugins?.sync();
  });

  scheduleDeferred(1500, () => {
    if (!core) return;
    markStartupPhase('worktree-sync-start');
    void core.tasks
      .syncLinkedWorktrees()
      .then((changed) => {
        if (changed && core && watcher && !shuttingDown && !quitting) {
          void watcher.sync(core.tasks.list(undefined, { includeArchived: false }));
        }
      })
      .catch(() => {});
  });
}

function createWindow(): void {
  const savedSettings = core?.settings.get();
  const activeThemes = core?.extensions.activeThemes() ?? [];
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 720,
    minHeight: 640,
    show: false,
    backgroundColor: windowBackground(savedSettings, activeThemes),
    title: 'Nest',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    reportWindowVisibility();
    scheduleDeferredStartup();
  });

  // Minimizing or hiding the window must not leave plugins sampling a machine
  // nobody can watch; showing it again restarts them at once.
  mainWindow.on('show', reportWindowVisibility);
  mainWindow.on('hide', reportWindowVisibility);
  mainWindow.on('minimize', reportWindowVisibility);
  mainWindow.on('restore', reportWindowVisibility);

  mainWindow.on('closed', () => {
    // No window means nothing to watch: the plugins stop sampling while the
    // quit sequence releases the rest.
    plugins?.setHostVisible(false);
    mainWindow = null;
    // Every active plugin keeps a hidden BrowserWindow alive, and Electron does
    // not emit `window-all-closed` while any window exists. The main window's
    // own `closed` event is therefore what ends the app.
    if (!quitting) {
      quitSource = 'window-closed';
      app.quit();
    }
  });

  const appUrl = currentAppUrl();

  // The document is ready but React has not painted yet: apply the saved
  // appearance now instead of waiting for the first `settings.get` round trip.
  mainWindow.webContents.on('dom-ready', () => {
    const settings = core?.settings.get();
    if (!settings || !mainWindow || mainWindow.isDestroyed()) return;
    const themes = core?.extensions.activeThemes() ?? [];
    void mainWindow.webContents.executeJavaScript(appearanceScript(settings, themes)).catch(() => {
      // A refused injection only costs the pre-paint theme; React still applies it.
    });
  });

  // Nest is a single window. A new window request never opens one; the URL is
  // handed to the same link policy the renderer's `app.openExternal` uses.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalLink(url);
    return { action: 'deny' };
  });

  // Navigation away from the app document is refused instead of silently
  // followed; a user-initiated external link still reaches the browser.
  mainWindow.webContents.on('will-navigate', (details) => {
    const decision = decideNavigation(details.url, appUrl);
    if (decision === 'allow') return;
    details.preventDefault();
    if (decision === 'external') openExternalLink(details.url);
  });

  // A subframe has no business loading anything: the app is one document.
  mainWindow.webContents.on('will-frame-navigate', (details) => {
    if (!isAppUrl(details.url, appUrl)) details.preventDefault();
  });

  mainWindow.webContents.on('will-redirect', (details) => {
    if (!isAppUrl(details.url, appUrl)) details.preventDefault();
  });

  void mainWindow.loadURL(appUrl.href);
}

function openExternalLink(raw: string): void {
  const decision = decideExternalLink(raw);
  if (!decision.allowed) return;
  void shell.openExternal(decision.url);
}

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function info(): AppInfo {
  return {
    version: app.getVersion(),
    electron: process.versions.electron ?? '',
    platform: process.platform,
    profile,
    userData,
    dbPath,
    worktreesRoot: resolvedWorktreesRoot(),
    defaultWorktreesRoot,
  };
}

/** What an empty worktree root in Settings resolves to, shown in the dialog. */
function resolvedWorktreesRoot(): string {
  if (!core) return defaultWorktreesRoot;
  try {
    return resolveWorktreesRoot(defaultWorktreesRoot, core.settings.get().worktreeRoot);
  } catch {
    return defaultWorktreesRoot;
  }
}

const allowMultipleInstances = process.env.NEST_DISABLE_SINGLE_INSTANCE === '1';

if (!allowMultipleInstances && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showWindow();
  });

  app.whenReady().then(async () => {
    markStartupPhase('app-ready');
    Menu.setApplicationMenu(null);

    // Started before the core so an auto-resumed Copilot session already has a
    // loopback endpoint to report to. A bind failure only costs attention
    // hooks; Nest itself still starts.
    if (process.env.NEST_DISABLE_HOOK_SERVER !== '1') {
      try {
        hookServer = await startHookServer({
          onHook: (dispatch) => core?.sessions.handleHookEvent(dispatch),
        });
      } catch (error) {
        hookServer = null;
        console.warn(`Nest: could not start the harness hook server: ${(error as Error).message}`);
      }
    }

    core = createCore({
      dbPath,
      worktreesRoot: defaultWorktreesRoot,
      fakeHarnessScript,
      extensionsRoot: path.join(userData, 'extensions'),
      bundledExtensionsRoot,
      appVersion: app.getVersion(),
      customCommand: process.env.NEST_CUSTOM_COMMAND,
      // Lazy resume: sessions that were live at shutdown stay paused on disk
      // until the renderer selects their tab and asks for an automatic resume.
      autoResumeSessions: false,
      // Record quota samples in the background even while the window is hidden.
      usageQuotaPolling: true,
      sessions: {
        getCopilotHookContext: () =>
          hookServer
            ? {
                pluginDir: path.join(userData, 'hooks', 'copilot'),
                endpoint: hookServer.endpoint,
                token: hookServer.token,
              }
            : null,
        getClaudeHookContext: () =>
          hookServer
            ? {
                pluginDir: path.join(userData, 'hooks', 'claude'),
                endpoint: hookServer.endpoint,
                token: hookServer.token,
              }
            : null,
      },
      // A plugin that appears, changes or goes away changes what may run, so
      // the runtime is resynchronized on the same event the renderer reloads on.
      // Task, project and session updates also change the labels a plugin may
      // read through `workspace:sessions`, so the label cache is dropped there.
      onEvent: (event) => {
        broadcast(event);
        if (event.type === 'extensions:changed') void plugins?.sync();
        if (
          event.type === 'project:updated' ||
          event.type === 'task:updated' ||
          event.type === 'session:status'
        ) {
          plugins?.invalidateWorkspaceLabels();
        }
      },
    });
    connectionManager = new ConnectionManager({
      databases: core.databases,
      secretBox: createSecretBox(),
      createDriver,
      onEvent: broadcast,
    });
    markStartupPhase('core-created');
    applyLogging(core.settings.get().logging);

    watcher = new WorkspaceWatcher(broadcast, { subscribeYieldMs: 25 });

    const updateService = new UpdateService(() => core!.settings.get(), broadcast, {
      // The silent installer kills a Nest that is still running about a second
      // after it started, so an update may only begin once the app holds
      // nothing: no PTY, no database, no watch. The release includes the
      // harness grace period, so the updater bound is longer than a second. A
      // release that fails or does not finish inside that bound refuses the
      // install instead of letting the installer kill Nest in the middle of its
      // shutdown.
      prepare: async () => {
        quitting = true;
        if (!(await releaseWithinBound())) {
          throw new Error('the workspace watches did not close in time');
        }
        resourcesReleased = true;
      },
    });
    updates = updateService;

    const pluginRuntime = new PluginRuntimeManager({
      core,
      safeMode: pluginSafeMode,
      startStaggerMs: 250,
      // Only the app window draws plugin slots. The hidden plugin host windows
      // share the same channel target and must not wake up for a slot update.
      onSnapshotChanged: (snapshot) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send('nest:event', { type: 'plugins:updated', snapshot });
      },
      showNotification: (input) =>
        showNotification(input, () => {
          showWindow();
        }),
    });
    plugins = pluginRuntime;

    registerIpc({
      core,
      info,
      updates: updateService,
      getWindow: () => mainWindow,
      onTasksChanged: () => {
        if (core && watcher) {
          void watcher.sync(core.tasks.list(undefined, { includeArchived: false }));
        }
      },
      onSettingsChanged: (settings) => applyLogging(settings.logging),
      beforeRemoveTask: async (taskId) => {
        await watcher?.unwatchTask(taskId);
      },
      afterRemoveTask: (taskId) => watcher?.releaseTask(taskId),
      showNotification: (input) =>
        showNotification(input, (sessionId) => {
          showWindow();
          broadcast(
            sessionId
              ? { type: 'notification:activated', sessionId }
              : { type: 'notification:activated' },
          );
        }),
      setBadge: (count) => {
        setAppBadge(count);
      },
      plugins: pluginRuntime,
      db: connectionManager,
    });
    createWindow();
    markStartupPhase('window-created');
    updates?.start();

    app.on('activate', () => {
      showWindow();
    });
  });

  app.on('window-all-closed', () => {
    // No tray and no background daemon: closing the window quits Nest and the
    // before-quit path releases PTYs, watches and plugin sandboxes.
    quitSource ??= 'window-all-closed';
    app.quit();
  });

  app.on('before-quit', (event) => {
    quitting = true;
    if (resourcesReleased) return;
    // Quit waits for the release to finish, so the process does not exit while
    // a watch on a workspace it was told to leave is still open. A second Quit
    // request while that runs must not skip the wait either.
    event.preventDefault();
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownTrace = startShutdownTrace(shutdownLogPath, quitSource ?? 'before-quit');
    // A native call on the main thread can block the release past every timer
    // on that thread, so the hard deadline fires from a worker thread and kills
    // the process outright.
    armSelfTerminate(QUIT_HARD_DEADLINE_MS, shutdownLogPath);
    shutdownTrace(
      'quit-requested',
      `soft=${QUIT_SOFT_DEADLINE_MS}ms hard=${QUIT_HARD_DEADLINE_MS}ms`,
    );
    // Not unref'd: it must fire even when nothing else keeps the loop alive.
    const softDeadline = setTimeout(() => {
      shutdownTrace('soft-deadline');
      app.exit(0);
    }, QUIT_SOFT_DEADLINE_MS);
    // The release can fail outright (a watch handle that is already gone); the
    // quit must still happen, or the window could never be closed.
    void releaseWithinBound()
      .then(
        (withinBound) => shutdownTrace('release-finished', `within-bound=${withinBound}`),
        (error: unknown) => shutdownTrace('release-failed', String(error)),
      )
      .then(() => {
        clearTimeout(softDeadline);
        resourcesReleased = true;
        shutdownTrace('exit');
        // Nothing may keep the process alive once the release is done.
        app.exit(0);
      });
  });
}
