import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { _electron as electron, type ElectronApplication } from 'playwright';
import { pinWideWindow, removeTempRoot, startHarness } from './helpers';
import { writeEscapeProbe } from './pluginFixtures';

/**
 * Smoke test for the packaged application (pnpm dist output). It proves that
 * the asar bundle, the unpacked node-pty binaries and the fake-harness
 * resource work outside the dev tree, without Node.js in PATH for the app
 * itself. Skipped when the release was not built yet.
 */
const appDir = path.resolve(__dirname, '..');
const expectedVersion = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8')).version;
const unpackedExe = path.join(appDir, 'release', 'win-unpacked', 'Nest.exe');
// NEST_E2E_EXE lets the same smoke run against an installed copy of Nest.
const packagedExe = process.env.NEST_E2E_EXE ?? unpackedExe;
const resourcesDir = path.join(path.dirname(packagedExe), 'resources');
const fakeHarnessResource = path.join(resourcesDir, 'fake-harness.mjs');
/** The package the installer ships in resources/plugins. */
const bundledSystemMonitor = path.join(resourcesDir, 'plugins', 'system-monitor');
/** The pilot plugins, shipped in the repository rather than in the bundle. */
const examplesDir = path.resolve(__dirname, '..', '..', '..', 'examples', 'plugins');

let tempRoot = '';
let repoPath = '';
let app: ElectronApplication | null = null;

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

test.beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-packaged-'));
  repoPath = path.join(tempRoot, 'packaged-repo');
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  writeFileSync(path.join(repoPath, 'README.md'), '# packaged\n', 'utf8');
  git(['add', '.'], repoPath);
  git(
    ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'],
    repoPath,
  );
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  await removeTempRoot(tempRoot);
});

test('the packaged app starts, runs a PTY and keeps its database', async () => {
  test.skip(!existsSync(packagedExe), 'release/win-unpacked is missing: run pnpm dist first');
  expect(existsSync(fakeHarnessResource)).toBe(true);
  // extraResources must carry the bundled package next to the executable.
  expect(existsSync(path.join(bundledSystemMonitor, 'nest-plugin.json'))).toBe(true);

  // An Electron-based terminal (for example an agent harness) may export
  // ELECTRON_RUN_AS_NODE, which would turn Nest into a plain Node process.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  app = await electron.launch({
    executablePath: packagedExe,
    ...(process.env.NEST_E2E_NO_SANDBOX === '1' ? { args: ['--no-sandbox'] } : {}),
    env: {
      ...env,
      NEST_USER_DATA: path.join(tempRoot, 'user-data'),
      NEST_DB_PATH: path.join(tempRoot, 'nest.db'),
      NEST_WORKTREES_ROOT: path.join(tempRoot, 'worktrees'),
      NEST_FAKE_SESSION_DIR: path.join(tempRoot, 'fake-sessions'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
      NEST_DISABLE_TRAY: '1',
      NEST_DISABLE_UPDATES: '1',
    },
  });

  // The runner's desktop is 1024 wide, so a window created there is clamped to
  // it and the right panel would be a closed drawer instead of a column.
  await pinWideWindow(app);
  const page = await app.firstWindow();

  const info = await page.evaluate(async () => {
    const result = await window.nest!.invoke('app.info', {});
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  });
  expect(info.version).toBe(expectedVersion);
  expect(info.dbPath).toBe(path.join(tempRoot, 'nest.db'));

  const added = await page.evaluate(async (projectPath) => {
    return window.nest!.invoke('projects.add', { path: projectPath });
  }, repoPath);
  expect(added.ok).toBe(true);

  await page.reload();
  await page.waitForSelector('.app', { timeout: 60_000 });
  await expect(page.locator('.project-name')).toHaveText('packaged-repo');
  await expect(
    page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]'),
  ).toBeVisible();

  // The workspace watcher is a native module: the packaged build must load it
  // from the asar and refresh the Git panel after an external file write.
  writeFileSync(path.join(repoPath, 'packaged-watch.txt'), 'watched\n', 'utf8');
  await expect(page.locator('.git-file', { hasText: 'packaged-watch.txt' })).toBeVisible({
    timeout: 30_000,
  });

  // The fake harness is launched from resources/fake-harness.mjs, so a broken
  // extraResources copy fails right here.
  await startHarness(page, 'fake');
  await expect(page.locator('.xterm-rows')).toContainText('FakeHarness', { timeout: 60_000 });

  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('echo hello-packaged');
  await page.keyboard.press('Enter');
  await expect(page.locator('.xterm-rows')).toContainText('hello-packaged', { timeout: 60_000 });

  // The packaged main process must persist into the profile database.
  await expect
    .poll(() => existsSync(path.join(tempRoot, 'nest.db')), { timeout: 30_000 })
    .toBe(true);

  await app.close();
  app = null;
});

/**
 * The sandbox boundary in the packaged build.
 *
 * The plugin host is a separate process the installer has to ship, and the
 * escape probe proves the boundary is the same outside the dev tree: no
 * `require`, no `process`, no bridge on `window` and no network of its own.
 * The Hello Panel pilot proves the whole path works there too — install, consent,
 * a declarative panel, a command and a stored counter.
 */
test('the packaged app runs sandboxed plugins behind the same boundary', async () => {
  test.skip(!existsSync(packagedExe), 'release/win-unpacked is missing: run pnpm dist first');

  const root = path.join(tempRoot, 'plugins');
  const escapeProbeDir = writeEscapeProbe(path.join(root, 'escape-probe'));
  const helloPanelDir = path.join(examplesDir, 'hello-panel');
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const packaged = await electron.launch({
    executablePath: packagedExe,
    ...(process.env.NEST_E2E_NO_SANDBOX === '1' ? { args: ['--no-sandbox'] } : {}),
    env: {
      ...env,
      NEST_USER_DATA: path.join(root, 'user-data'),
      NEST_DB_PATH: path.join(root, 'nest.db'),
      NEST_WORKTREES_ROOT: path.join(root, 'worktrees'),
      NEST_FAKE_SESSION_DIR: path.join(root, 'fake-sessions'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
      NEST_DISABLE_TRAY: '1',
      NEST_DISABLE_NOTIFICATIONS: '1',
      NEST_DISABLE_UPDATES: '1',
    },
  });
  app = packaged;

  const openSettings = async (page: Page): Promise<void> => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.locator('.settings-modal')).toBeVisible();
    await page
      .locator('.settings-modal')
      .getByRole('tab', { name: 'Extensions', exact: true })
      .click();
  };

  /** Installs a folder; the native picker is answered by the main process. */
  const install = async (page: Page, folder: string, name: string): Promise<Locator> => {
    await packaged.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, folder);
    await openSettings(page);
    await page.getByRole('button', { name: 'Install from folder…' }).click();
    const row = page.locator('.extensions-item').filter({ hasText: name });
    await expect(row).toBeVisible({ timeout: 60_000 });
    await row.getByRole('button', { name: 'Approve & Enable' }).click();
    await expect(row.locator('.extensions-badge')).toHaveText('active', { timeout: 60_000 });
    await page.keyboard.press('Escape');
    await expect(page.locator('.settings-modal')).toHaveCount(0);
    return row;
  };

  try {
    await pinWideWindow(packaged);
    const page = await packaged.firstWindow();

    // The pilot: a declarative panel, a status bar item and a stored counter.
    await install(page, helloPanelDir, 'Hello Panel');
    const helloTab = page.locator('#right-tab-plugin-hello-panel-hello');
    await expect(helloTab).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.status-plugin-item').filter({ hasText: 'Hello: 0' })).toHaveCount(
      1,
    );
    await helloTab.click();
    const panel = page.locator('.right-body .plugin-panel');
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: 'Increment', exact: true }).click();
    await expect(
      panel
        .locator('.plugin-indicator')
        .filter({ hasText: 'Clicks' })
        .locator('.plugin-indicator-value'),
    ).toHaveText('1');
    await expect(page.locator('.status-plugin-item').filter({ hasText: 'Hello: 1' })).toHaveCount(
      1,
    );

    // The boundary: the same answers the dev build gives.
    await install(page, escapeProbeDir, 'Escape Probe');
    const probeTab = page.locator('#right-tab-plugin-escape-probe-probe');
    await expect(probeTab).toBeVisible({ timeout: 60_000 });
    await probeTab.click();
    const probe = page.locator('.right-body .plugin-panel');
    await expect(probe).toContainText('require: undefined', { timeout: 60_000 });
    await expect(probe).toContainText('process: undefined');
    await expect(probe).toContainText(/window\.nest: (absent|undefined)/);
    await expect(probe).toContainText(/direct fetch: (blocked|absent)/);
    await expect(probe).toContainText(/httpsRequest evil\.example\.com: rejected/);
  } finally {
    await packaged.close().catch(() => {});
    app = null;
  }
});

/**
 * The bundled package, end to end in the packaged build.
 *
 * System Monitor ships inside `resources/plugins`, so Settings offers it before
 * it is installed and a click installs it — no folder picker, no path outside
 * the app. Everything after that is the same consent gate and live status bar
 * the dev build shows, which is the point: the copy the installer placed there
 * is a valid package with a working sandbox host.
 */
test('the packaged app installs the bundled System Monitor from Included with Nest', async () => {
  test.skip(!existsSync(packagedExe), 'release/win-unpacked is missing: run pnpm dist first');
  test.skip(
    !existsSync(path.join(bundledSystemMonitor, 'nest-plugin.json')),
    'bundled plugin missing',
  );

  const root = path.join(tempRoot, 'bundled');
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const packaged = await electron.launch({
    executablePath: packagedExe,
    ...(process.env.NEST_E2E_NO_SANDBOX === '1' ? { args: ['--no-sandbox'] } : {}),
    env: {
      ...env,
      NEST_USER_DATA: path.join(root, 'user-data'),
      NEST_DB_PATH: path.join(root, 'nest.db'),
      NEST_WORKTREES_ROOT: path.join(root, 'worktrees'),
      NEST_FAKE_SESSION_DIR: path.join(root, 'fake-sessions'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
      NEST_DISABLE_TRAY: '1',
      NEST_DISABLE_NOTIFICATIONS: '1',
      NEST_DISABLE_UPDATES: '1',
    },
  });
  app = packaged;

  try {
    await pinWideWindow(packaged);
    const page = await packaged.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const modal = page.locator('.settings-modal');
    await expect(modal).toBeVisible();
    await modal.getByRole('tab', { name: 'Extensions', exact: true }).click();

    // The package that shipped with the app is offered by name.
    const offer = modal.locator('.extensions-bundled-item').filter({ hasText: 'System Monitor' });
    await expect(offer).toBeVisible({ timeout: 60_000 });
    await expect(offer.locator('.extensions-badge')).toHaveText('Bundled');
    await offer.getByRole('button', { name: 'Install', exact: true }).click();

    const row = modal.locator('.extensions-item').filter({ hasText: 'System Monitor' });
    await expect(row).toBeVisible({ timeout: 60_000 });
    await expect(row.locator('.extensions-badge')).toHaveText('awaiting_consent');
    await row.getByRole('button', { name: 'Approve & Enable' }).click();
    await expect(row.locator('.extensions-badge')).toHaveText('active', { timeout: 60_000 });

    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);

    // The live summary and the panel come from the installed copy.
    const livePill = page.locator('.status-plugin-item').filter({ hasText: /CPU \d+% · RAM \d+%/ });
    await expect(livePill).toHaveCount(1, { timeout: 60_000 });
    const resourcesTab = page.locator('#right-tab-plugin-system-monitor-resources');
    await expect(resourcesTab).toHaveAttribute('aria-selected', 'false');
    await livePill.click();
    await expect(resourcesTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.right-body .plugin-panel')).toContainText('System Resources');
  } finally {
    await packaged.close().catch(() => {});
    app = null;
  }
});
