import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import { addProject, launchNest, removeTempRoot, startHarness } from './helpers';
import {
  writeEscapeProbe,
  writeHangProbe,
  writeHelloPanelUpdate,
  writeSlowProbe,
} from './pluginFixtures';

/**
 * Sandboxed plugins, end to end.
 *
 * The three pilots are installed the way a user installs them — from a folder,
 * through the Extensions section — and everything after that is observed on
 * screen: the consent gate, the panel and status bar slots, the commands, the
 * isolation boundary, a plugin that misbehaves, Safe Mode and a permission that
 * grows between two versions.
 *
 * Launching goes through `./helpers`, which pins a window wide enough for the
 * right column (the plugin tabs live there) and points user data, database,
 * worktrees and fake sessions at one temporary root, so a relaunch on the same
 * root is a real restart of the same profile.
 */

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const helloPanelDir = path.join(repoRoot, 'examples', 'plugins', 'hello-panel');
const modelPricesDir = path.join(repoRoot, 'examples', 'plugins', 'model-prices');

let tempRoot = '';
let repoPath = '';

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

test.beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-plugins-e2e-'));
  repoPath = path.join(tempRoot, 'demo-repo');
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  writeFileSync(path.join(repoPath, 'README.md'), '# demo\n', 'utf8');
  git(['add', '.'], repoPath);
  git(
    ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'],
    repoPath,
  );
});

test.afterAll(async () => {
  if (!tempRoot) return;
  // Windows may keep the SQLite and PTY files locked for a moment after exit.
  try {
    await removeTempRoot(tempRoot);
  } catch (error) {
    test.info().annotations.push({
      type: 'environment',
      description: `could not remove ${tempRoot}: ${String(error)}`,
    });
  }
});

/* --------------------------------- helpers -------------------------------- */

/** Opens Settings, then switches to one category tab (idempotent). */
async function openSettingsTab(page: Page, name: string): Promise<void> {
  const modal = page.locator('.settings-modal');
  if ((await modal.count()) === 0) {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
  }
  await expect(modal).toBeVisible();
  const tab = modal.getByRole('tab', { name, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

async function closeSettings(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(page.locator('.settings-modal')).toHaveCount(0);
}

/** The Extensions row of one installed package. */
function extensionRow(page: Page, name: string): Locator {
  return page.locator('.extensions-item').filter({ hasText: name });
}

/**
 * Installs a folder through Settings → Extensions. The native folder picker
 * cannot be driven by a test, so the main process answers it with `folder`.
 */
async function installFolder(
  app: ElectronApplication,
  page: Page,
  folder: string,
  name: string,
): Promise<Locator> {
  await app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, folder);
  await openSettingsTab(page, 'Extensions');
  await page.getByRole('button', { name: 'Install from folder…' }).click();
  const row = extensionRow(page, name);
  await expect(row).toBeVisible({ timeout: 60_000 });
  return row;
}

/** Approves the capability set of a row that is waiting for consent. */
async function approveConsent(row: Locator): Promise<void> {
  await row.getByRole('button', { name: 'Approve & Enable' }).click();
  await expect(row.locator('.extensions-badge')).toHaveText('active', { timeout: 60_000 });
}

/**
 * Installs a package that ships with Nest from the Settings list, with no
 * folder picker involved: the app already holds the package.
 */
async function installBundled(page: Page, name: string): Promise<Locator> {
  await openSettingsTab(page, 'Extensions');
  const offer = page.locator('.extensions-bundled-item').filter({ hasText: name });
  await expect(offer).toBeVisible({ timeout: 60_000 });
  await offer.getByRole('button', { name: 'Install', exact: true }).click();
  const row = extensionRow(page, name);
  await expect(row).toBeVisible({ timeout: 60_000 });
  return row;
}

/** The right-column tab of a plugin panel, by `extensionId/panelId`. */
function pluginTab(page: Page, fullId: string): Locator {
  return page.locator(`#right-tab-plugin-${fullId.replace('/', '-')}`);
}

/** The status bar entry a plugin set, by its text. */
function statusItem(page: Page, text: string | RegExp): Locator {
  return page.locator('.status-plugin-item').filter({ hasText: text });
}

/** The panel the host drew from the plugin's declarative tree. */
function pluginPanel(page: Page): Locator {
  return page.locator('.right-body .plugin-panel');
}

/** One `indicator` node of a plugin panel, by its label. */
function indicator(page: Page, label: string): Locator {
  return pluginPanel(page).locator('.plugin-indicator').filter({ hasText: label });
}

/** Opens the palette, types `query`, and reports what it matched. */
async function paletteQuery(page: Page, query: string): Promise<void> {
  await page.keyboard.press('Control+Shift+P');
  const input = page.locator('.palette-search input');
  await expect(input).toBeVisible();
  await input.fill(query);
}

async function closePalette(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(page.locator('.command-palette')).toHaveCount(0);
}

/** Runs one palette entry by its exact title. */
async function runPaletteCommand(page: Page, title: string): Promise<void> {
  await paletteQuery(page, title);
  const item = page.locator('.palette-item', { hasText: title });
  await expect(item.first()).toBeVisible();
  await item.first().click();
  await expect(page.locator('.command-palette')).toHaveCount(0);
}

/** True when the palette offers a command whose title is exactly `title`. */
async function paletteOffers(page: Page, title: string): Promise<boolean> {
  await paletteQuery(page, title);
  const titles = await page.locator('.palette-item-title').allInnerTexts();
  await closePalette(page);
  return titles.includes(title);
}

/** The extension record of one package, straight from the host. */
async function extensionStatus(page: Page, id: string): Promise<string | null> {
  return page.evaluate(async (extensionId) => {
    const listed = await window.nest!.invoke('extensions.list', {});
    if (!listed.ok) throw new Error(listed.error.message);
    return listed.data.find((extension) => extension.id === extensionId)?.status ?? null;
  }, id);
}

/** Types a line into the focused terminal and waits for the echo. */
async function typeInTerminal(page: Page, line: string, marker: string): Promise<void> {
  await page.locator('.terminal-view.active .xterm-helper-textarea').focus();
  await page.keyboard.type(line);
  await page.keyboard.press('Enter');
  await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText(marker, {
    timeout: 60_000,
  });
}

/* ---------------------------------- tests --------------------------------- */

test('installs hello-panel, enforces consent, tests isolation, runs commands and cleans up on disable', async () => {
  test.setTimeout(300_000);
  const root = path.join(tempRoot, 'hello');
  let app = await launchNest({ root });

  try {
    let page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });

    // A fresh sandbox plugin is code with permissions, so it arrives paused.
    const row = await installFolder(app, page, helloPanelDir, 'Hello Panel');
    await expect(row.locator('.extensions-badge')).toHaveText('awaiting_consent');
    await expect(row.locator('.extensions-capabilities')).toContainText('own storage');
    await expect(row.getByLabel('Enabled')).toBeDisabled();
    await closeSettings(page);

    // Nothing of a paused plugin may reach the window.
    await expect(pluginTab(page, 'hello-panel/hello')).toHaveCount(0);
    await expect(page.locator('.status-plugin-item')).toHaveCount(0);
    expect(await paletteOffers(page, 'Hello Panel: Increment counter')).toBe(false);

    // Approving the exact capability set is what starts it.
    await openSettingsTab(page, 'Extensions');
    const approved = extensionRow(page, 'Hello Panel');
    await approveConsent(approved);
    await closeSettings(page);

    const tab = pluginTab(page, 'hello-panel/hello');
    await expect(tab).toBeVisible({ timeout: 60_000 });
    await expect(statusItem(page, 'Hello: 0')).toHaveCount(1);
    await expect(page.locator('.status-plugin-item')).toHaveCount(1);

    // The panel is the tree the sandbox sent, drawn by the host's own components.
    await tab.click();
    await expect(pluginPanel(page)).toBeVisible();
    await expect(indicator(page, 'Clicks').locator('.plugin-indicator-value')).toHaveText('0');

    // A button node runs the command it names.
    await pluginPanel(page).getByRole('button', { name: 'Increment', exact: true }).click();
    await expect(indicator(page, 'Clicks').locator('.plugin-indicator-value')).toHaveText('1');
    await expect(statusItem(page, 'Hello: 1')).toHaveCount(1);

    // The same command from the palette, which is the only path a plugin has
    // into the window's own command surface.
    await runPaletteCommand(page, 'Hello Panel: Increment counter');
    await expect(indicator(page, 'Clicks').locator('.plugin-indicator-value')).toHaveText('2');
    await expect(statusItem(page, 'Hello: 2')).toHaveCount(1);

    // The counter went through `storage:own`, so a reload reads it back.
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await expect(pluginTab(page, 'hello-panel/hello')).toBeVisible({ timeout: 60_000 });
    await expect(statusItem(page, 'Hello: 2')).toHaveCount(1);

    // A real restart: same profile, so consent and storage come from disk.
    await app.close();
    app = await launchNest({ root });
    page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await expect(statusItem(page, 'Hello: 2')).toHaveCount(1);
    expect(await extensionStatus(page, 'hello-panel')).toBe('active');
    await pluginTab(page, 'hello-panel/hello').click();
    await expect(indicator(page, 'Clicks').locator('.plugin-indicator-value')).toHaveText('2');

    // Disabling stops the sandbox and takes every slot with it at once.
    await openSettingsTab(page, 'Extensions');
    await extensionRow(page, 'Hello Panel').getByLabel('Enabled').uncheck();
    await expect(extensionRow(page, 'Hello Panel').locator('.extensions-badge')).toHaveText(
      'disabled',
      { timeout: 60_000 },
    );
    await closeSettings(page);

    await expect(page.locator('.right-tab-plugin')).toHaveCount(0);
    await expect(page.locator('.status-plugin-item')).toHaveCount(0);
    await expect(pluginPanel(page)).toHaveCount(0);
    expect(await paletteOffers(page, 'Hello Panel: Increment counter')).toBe(false);
  } finally {
    await app.close().catch(() => {});
  }
});

test('blocks sandbox escape attempts, faults a misbehaving plugin, and stays out of the way in Safe Mode', async () => {
  test.setTimeout(360_000);
  const root = path.join(tempRoot, 'sandbox');
  const escapeProbeDir = writeEscapeProbe(path.join(tempRoot, 'escape-probe'));
  const hangProbeDir = writeHangProbe(path.join(tempRoot, 'crash-hang'));

  let app = await launchNest({ root });

  try {
    let page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });

    // A live terminal, so a plugin that hangs has something to be harmless to.
    await addProject(page, repoPath);
    await startHarness(page, 'fake');
    await expect(page.locator('.terminal-tab')).toHaveCount(1, { timeout: 60_000 });
    await page.locator('.terminal-tab').first().click();
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
      timeout: 60_000,
    });

    // The probe reports what its own sandbox can reach.
    await installFolder(app, page, escapeProbeDir, 'Escape Probe');
    await approveConsent(extensionRow(page, 'Escape Probe'));
    await closeSettings(page);

    const probeTab = pluginTab(page, 'escape-probe/probe');
    await expect(probeTab).toBeVisible({ timeout: 60_000 });
    await probeTab.click();
    const probe = pluginPanel(page);
    await expect(probe).toBeVisible();

    // No CommonJS, no process, no bridge and no network of its own.
    await expect(probe).toContainText('require: undefined', { timeout: 60_000 });
    await expect(probe).toContainText('process: undefined');
    await expect(probe).toContainText(/window\.nest: (absent|undefined)/);
    await expect(probe).toContainText(/direct fetch: (blocked|absent)/);
    await expect(probe).toContainText(/window\.open: (null|blocked|no-window)/);
    // The declared host list is the whole network: two other targets are refused.
    await expect(probe).toContainText(/httpsRequest evil\.example\.com: rejected/);
    await expect(probe).toContainText(/httpsRequest 127\.0\.0\.1: rejected/);

    // A plugin that hangs is faulted, and the terminal beside it is untouched.
    await installFolder(app, page, hangProbeDir, 'Crash Hang');
    await approveConsent(extensionRow(page, 'Crash Hang'));
    await closeSettings(page);

    const hangTab = pluginTab(page, 'crash-hang/hang');
    await expect(hangTab).toBeVisible({ timeout: 60_000 });
    await hangTab.click();
    await expect(pluginPanel(page)).toBeVisible();
    await pluginPanel(page).getByRole('button', { name: 'Hang forever', exact: true }).click();

    // The host stops waiting and marks the plugin instead of the window.
    await expect
      .poll(() => extensionStatus(page, 'crash-hang'), { timeout: 120_000 })
      .toBe('faulted');
    await expect(page.locator('#right-tab-plugin-crash-hang-hang')).toHaveCount(0);

    // The open PTY is still the same session and still answers.
    await expect(page.locator('.terminal-view.active')).toBeVisible();
    await typeInTerminal(
      page,
      'echo still-alive-after-plugin-fault',
      'still-alive-after-plugin-fault',
    );

    // Safe Mode: the same profile, one environment variable, no plugin code.
    await app.close();
    app = await launchNest({ root, env: { NEST_DISABLE_PLUGINS: '1' } });
    page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });

    const snapshot = await page.evaluate(async () => {
      const result = await window.nest!.invoke('plugins.snapshot', {});
      if (!result.ok) throw new Error(result.error.message);
      return result.data;
    });
    expect(snapshot.safeMode).toBe(true);
    expect(snapshot.panels).toEqual([]);
    expect(snapshot.statusBarItems).toEqual([]);
    expect(snapshot.commands).toEqual([]);

    await expect(page.locator('.right-tab-plugin')).toHaveCount(0);
    await expect(page.locator('.status-plugin-item')).toHaveCount(0);

    await openSettingsTab(page, 'Extensions');
    // The packages are still installed; only their code is paused.
    await expect(page.locator('.extensions-item')).not.toHaveCount(0);
    await expect(page.locator('.extensions-safe-mode')).toBeVisible();
    await expect(page.locator('.extensions-safe-mode')).toContainText('Safe Mode');
    await closeSettings(page);
    await expect(page.locator('.status-plugin-item')).toHaveCount(0);
  } finally {
    await app.close().catch(() => {});
  }
});

test('installs model-prices, asks again when permissions grow, and disables cleanly mid-request', async () => {
  test.setTimeout(360_000);
  const root = path.join(tempRoot, 'prices');
  const updateDir = writeHelloPanelUpdate(path.join(tempRoot, 'hello-panel-0.2.0'), helloPanelDir);
  const slowProbeDir = writeSlowProbe(path.join(tempRoot, 'slow-probe'));

  const app = await launchNest({ root });

  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });

    // The network pilot: four hosts, own storage, own settings.
    const pricesRow = await installFolder(app, page, modelPricesDir, 'Model Prices');
    await expect(pricesRow.locator('.extensions-badge')).toHaveText('awaiting_consent');
    await expect(pricesRow.locator('.extensions-capabilities')).toContainText('HTTPS:');
    await expect(pricesRow.locator('.extensions-capabilities')).toContainText('api.kodikrouter.ru');
    await approveConsent(pricesRow);
    await closeSettings(page);

    const pricesTab = pluginTab(page, 'model-prices/prices');
    await expect(pricesTab).toBeVisible({ timeout: 60_000 });
    await expect(statusItem(page, /^Prices/)).toHaveCount(1);

    await pricesTab.click();
    const pricesPanel = pluginPanel(page);
    await expect(pricesPanel).toBeVisible();
    await expect(pricesPanel).toContainText('Token prices per 1M tokens');
    // Whether or not this machine reaches the gateways, the panel offers the
    // refresh the plugin contributed, and the status bar reports its state.
    await expect(pricesPanel.getByRole('button', { name: 'Refresh prices' })).toBeVisible();
    await expect(statusItem(page, /^Prices(: |$)/)).toHaveCount(1);

    // The table is drawn only when prices arrived; offline is a valid answer.
    const statusText = await statusItem(page, /^Prices/).innerText();
    if (/Prices: \d+ models/.test(statusText)) {
      await expect(pricesPanel.locator('.plugin-table')).toBeVisible();
      await expect(pricesPanel.locator('th').first()).toHaveText('Model');
    } else {
      expect(statusText).toContain('Prices: offline');
    }

    // First version: approved as it is, so the update has something to widen.
    await installFolder(app, page, helloPanelDir, 'Hello Panel');
    await approveConsent(extensionRow(page, 'Hello Panel'));
    await closeSettings(page);
    await expect(pluginTab(page, 'hello-panel/hello')).toBeVisible({ timeout: 60_000 });
    await expect(statusItem(page, 'Hello: 0')).toHaveCount(1);

    // A version that asks for one host more is a new consent question: the old
    // approval does not carry over and the panel leaves the window at once.
    await installFolder(app, page, updateDir, 'Hello Panel');
    const updated = extensionRow(page, 'Hello Panel');
    await expect(updated.locator('.extensions-badge')).toHaveText('awaiting_consent', {
      timeout: 60_000,
    });
    await expect(updated.locator('.extensions-capabilities')).toContainText('api.example.com');
    await expect(updated).toContainText('v0.2.0');
    await closeSettings(page);

    await expect(pluginTab(page, 'hello-panel/hello')).toHaveCount(0);
    await expect(statusItem(page, 'Hello:')).toHaveCount(0);
    expect(await extensionStatus(page, 'hello-panel')).toBe('awaiting_consent');
    expect(await paletteOffers(page, 'Hello Panel: Increment counter')).toBe(false);

    // Re-approving the wider set starts the new version.
    await openSettingsTab(page, 'Extensions');
    await approveConsent(extensionRow(page, 'Hello Panel'));
    await closeSettings(page);
    await expect(pluginTab(page, 'hello-panel/hello')).toBeVisible({ timeout: 60_000 });
    await expect(statusItem(page, 'Hello: 0')).toHaveCount(1);
    expect(await paletteOffers(page, 'Hello Panel: Increment counter')).toBe(true);

    // Disabling a plugin in the middle of a request and a hanging command must
    // not wait for either of them: the slots come down at once.
    await installFolder(app, page, slowProbeDir, 'Slow Probe');
    await approveConsent(extensionRow(page, 'Slow Probe'));
    await closeSettings(page);

    const slowTab = pluginTab(page, 'slow-probe/slow');
    await expect(slowTab).toBeVisible({ timeout: 60_000 });
    await slowTab.click();
    await expect(pluginPanel(page)).toBeVisible();
    await pluginPanel(page).getByRole('button', { name: 'Refresh slowly' }).click();
    await expect(statusItem(page, 'Slow: refreshing')).toHaveCount(1, { timeout: 60_000 });

    const disabled = await page.evaluate(async () => {
      const result = await window.nest!.invoke('extensions.setEnabled', {
        id: 'slow-probe',
        enabled: false,
      });
      if (!result.ok) throw new Error(result.error.message);
      return result.data.status;
    });
    expect(disabled).toBe('disabled');

    await expect(page.locator('#right-tab-plugin-slow-probe-slow')).toHaveCount(0);
    await expect(statusItem(page, 'Slow:')).toHaveCount(0);
    await expect(pluginPanel(page)).toHaveCount(0);

    // The window is still there and still answers RPC after all of that.
    const info = await page.evaluate(async () => {
      const result = await window.nest!.invoke('app.info', {});
      if (!result.ok) throw new Error(result.error.message);
      return result.data;
    });
    expect(info.version.length).toBeGreaterThan(0);
    await expect(statusItem(page, /^Prices/)).toHaveCount(1);
    await expect(pluginTab(page, 'hello-panel/hello')).toBeVisible();
  } finally {
    await app.close().catch(() => {});
  }
});

test('installs system-monitor from Included with Nest, opens Resources from the status bar, groups by task, expands sections and pauses', async () => {
  test.setTimeout(300_000);
  const root = path.join(tempRoot, 'system-monitor');
  const app = await launchNest({ root });

  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });

    // A live session gives the panel a project and a task to group its
    // processes under, so the Projects section has something to show.
    await addProject(page, repoPath);
    await startHarness(page, 'fake');
    await expect(page.locator('.terminal-tab')).toHaveCount(1, { timeout: 60_000 });
    await page.locator('.terminal-tab').first().click();
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
      timeout: 60_000,
    });

    // The package ships with the app, so Settings offers it before it is
    // installed; no folder picker is involved.
    await openSettingsTab(page, 'Extensions');
    const offer = page.locator('.extensions-bundled-item').filter({ hasText: 'System Monitor' });
    await expect(offer).toBeVisible({ timeout: 60_000 });
    await expect(offer.locator('.extensions-badge')).toHaveText('Bundled');
    // Every declared capability is named, in manifest order, including the
    // live sessions consent the grouped tree needs.
    await expect(offer).toContainText(
      'Permissions: system metrics, system processes, live sessions (task and tab names), own settings, notifications',
    );
    await closeSettings(page);

    // A fresh sandbox plugin is code with permissions, so it arrives paused.
    const row = await installBundled(page, 'System Monitor');
    await expect(row.locator('.extensions-badge')).toHaveText('awaiting_consent');
    await expect(row.locator('.extensions-capabilities')).toContainText('system processes');
    await expect(row.locator('.extensions-capabilities')).toContainText(
      'live sessions (task and tab names)',
    );
    await expect(row.getByLabel('Enabled')).toBeDisabled();
    // An installed package leaves the bundled list.
    await expect(
      page.locator('.extensions-bundled-item').filter({ hasText: 'System Monitor' }),
    ).toHaveCount(0);
    await approveConsent(row);
    await closeSettings(page);

    const resourcesTab = pluginTab(page, 'system-monitor/resources');
    await expect(resourcesTab).toBeVisible({ timeout: 60_000 });

    // Live readings arrive in the status bar; clicking it opens the Resources panel.
    const livePill = statusItem(page, /CPU \d+% · RAM \d+%/);
    await expect(livePill).toHaveCount(1, { timeout: 60_000 });
    await expect(resourcesTab).toHaveAttribute('aria-selected', 'false');
    await livePill.click();
    await expect(resourcesTab).toHaveAttribute('aria-selected', 'true');

    const panel = pluginPanel(page);
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('System Resources');

    // Section headers: the machine load and the groups are open, every detail
    // starts collapsed.
    const machineHead = panel.locator('[data-testid="plugin-section-machine"]');
    const nestAppHead = panel.locator('[data-testid="plugin-section-nest-app"]');
    const projectsHead = panel.locator('[data-testid="plugin-section-projects"]');
    const backgroundHead = panel.locator('[data-testid="plugin-section-nest-background"]');
    const machineProcessesHead = panel.locator('[data-testid="plugin-section-machine-processes"]');
    await expect(machineHead).toContainText('Machine');
    await expect(nestAppHead).toContainText('Nest app');
    await expect(projectsHead).toContainText('Projects');
    await expect(backgroundHead).toContainText('Nest background');
    await expect(machineProcessesHead).toContainText('Machine processes');
    await expect(machineHead).toHaveAttribute('aria-expanded', 'true');
    await expect(backgroundHead).toHaveAttribute('aria-expanded', 'false');
    await expect(machineProcessesHead).toHaveAttribute('aria-expanded', 'false');
    await expect(nestAppHead).toHaveAttribute('aria-expanded', 'true');
    await expect(projectsHead).toHaveAttribute('aria-expanded', 'true');

    // Nest app carries the app totals; its Electron processes wait on demand.
    await expect(nestAppHead).toContainText(/\d+ proc ·/);
    const electronHead = panel.locator('[data-testid="plugin-section-nest-app.processes"]');
    await expect(electronHead).toBeVisible();
    await expect(electronHead).toHaveAttribute('aria-expanded', 'false');

    // Projects lists the live session in one aligned table, with per-tab
    // details folded under the closed Tab processes section.
    const projectsTable = panel.locator('.plugin-table').first();
    await expect(projectsTable.locator('thead')).toContainText('Name');
    await expect(projectsTable.locator('thead')).toContainText('I/O');
    await expect(projectsTable).toContainText('demo-repo / main checkout', { timeout: 60_000 });
    await expect(projectsTable).toContainText('Fake harness ·');
    const tabProcessesHead = panel.locator('[data-testid="plugin-section-projects.details"]');
    await expect(tabProcessesHead).toHaveAttribute('aria-expanded', 'false');
    await tabProcessesHead.click();
    await expect(tabProcessesHead).toHaveAttribute('aria-expanded', 'true');
    const tabHead = panel.locator('[data-testid^="plugin-section-tab."]').first();
    await expect(tabHead).toContainText('Fake harness ·');
    await expect(indicator(page, 'Nest total')).toBeVisible({ timeout: 60_000 });

    // The machine load is what the panel is for: the meters, their history
    // sparklines and the disk readings are on screen without a click.
    await expect(panel.locator('.plugin-meter')).toHaveCount(2);
    await expect(panel.locator('.plugin-meter-track[role="progressbar"]')).toHaveCount(2);
    await expect(
      panel.locator('.plugin-sparkline-label').filter({ hasText: 'CPU history' }),
    ).toHaveCount(1);
    await expect(
      panel.locator('.plugin-sparkline-label').filter({ hasText: 'Memory history' }),
    ).toHaveCount(1);
    await expect(indicator(page, 'Disk read')).toBeVisible({ timeout: 60_000 });
    await expect(indicator(page, 'Disk write')).toBeVisible({ timeout: 60_000 });

    // The header still folds it, and a folded section sends no children at all.
    await machineHead.click();
    await expect(machineHead).toHaveAttribute('aria-expanded', 'false');
    await expect(panel.locator('.plugin-meter')).toHaveCount(0);
    await machineHead.click();
    await expect(machineHead).toHaveAttribute('aria-expanded', 'true');
    await expect(panel.locator('.plugin-meter')).toHaveCount(2);

    // A section header with a command is a button: the plugin keeps the open
    // state and answers the click with a new tree, both ways.
    await backgroundHead.click();
    await expect(backgroundHead).toHaveAttribute('aria-expanded', 'true');
    await backgroundHead.click();
    await expect(backgroundHead).toHaveAttribute('aria-expanded', 'false');

    // The machine table lives in its own section; the sort buttons order rows.
    await machineProcessesHead.click();
    await expect(machineProcessesHead).toHaveAttribute('aria-expanded', 'true');
    await expect(machineProcessesHead).toContainText('By CPU');
    await expect(panel).toContainText('Processes by CPU');
    const processTable = panel.locator('.plugin-table').last();
    await expect(processTable.locator('thead')).toContainText('Read');
    await expect(processTable.locator('thead')).toContainText('Write');
    await expect(processTable.locator('thead')).toContainText('Group');

    // Sorting redraws from the last snapshot, without a restart.
    await panel.getByRole('button', { name: 'I/O', exact: true }).click();
    await expect(panel).toContainText('Processes by I/O');
    await expect(machineProcessesHead).toContainText('By I/O');
    await panel.getByRole('button', { name: 'Memory', exact: true }).click();
    await expect(panel).toContainText('Processes by Memory');
    await panel.getByRole('button', { name: 'Name', exact: true }).click();
    await expect(panel).toContainText('Processes by Name');
    await expect(machineProcessesHead).toContainText('By Name');
    await panel.getByRole('button', { name: 'CPU', exact: true }).click();
    await expect(panel).toContainText('Processes by CPU');

    // Pause stops the loop and updates the status bar without hiding the snapshot.
    await panel.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect(statusItem(page, 'CPU · paused')).toHaveCount(1);
    await expect(panel).toContainText('Paused · Last sampled');

    // Manual Refresh while paused samples once and keeps the paused state.
    await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(statusItem(page, 'CPU · paused')).toHaveCount(1);
    await expect(panel.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();

    // Resume returns to live polling.
    await panel.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(statusItem(page, /CPU \d+% · RAM \d+%/)).toHaveCount(1, { timeout: 60_000 });

    // Updating plugin settings hides the machine processes section without
    // restarting the plugin. The Nest sections have their own setting and stay.
    await openSettingsTab(page, 'Extensions');
    const monitorRow = extensionRow(page, 'System Monitor');
    await monitorRow.getByRole('button', { name: 'Plugin settings' }).click();
    await monitorRow.getByLabel('Show process table').uncheck();
    await monitorRow.getByRole('button', { name: 'Save plugin settings' }).click();
    await expect(monitorRow.locator('.extensions-settings-status')).toHaveText(
      'Plugin settings saved',
    );
    await closeSettings(page);

    await expect(machineProcessesHead).toHaveCount(0);
    await expect(panel).not.toContainText('Processes by CPU');
    await expect(panel.getByRole('button', { name: 'I/O', exact: true })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Name', exact: true })).toHaveCount(0);
    await expect(nestAppHead).toBeVisible();
    await expect(projectsTable).toContainText('demo-repo / main checkout');

    // The Nest sections have their own switch; hiding them leaves the machine meters.
    await openSettingsTab(page, 'Extensions');
    const nestRow = extensionRow(page, 'System Monitor');
    await nestRow.getByRole('button', { name: 'Plugin settings' }).click();
    await nestRow.getByLabel('Show Nest usage section').uncheck();
    await nestRow.getByRole('button', { name: 'Save plugin settings' }).click();
    await expect(nestRow.locator('.extensions-settings-status')).toHaveText(
      'Plugin settings saved',
    );
    await closeSettings(page);

    await expect(nestAppHead).toHaveCount(0);
    await expect(projectsHead).toHaveCount(0);
    await expect(backgroundHead).toHaveCount(0);
    await expect(panel.locator('.plugin-table')).toHaveCount(0);
    await expect(machineHead).toBeVisible();
    await expect(panel.locator('.plugin-meter')).toHaveCount(2);

    // Disabling tears down the panel and the status bar item at once.
    await openSettingsTab(page, 'Extensions');
    await extensionRow(page, 'System Monitor').getByLabel('Enabled').uncheck();
    await expect(extensionRow(page, 'System Monitor').locator('.extensions-badge')).toHaveText(
      'disabled',
      { timeout: 60_000 },
    );
    await closeSettings(page);

    await expect(resourcesTab).toHaveCount(0);
    await expect(statusItem(page, /CPU/)).toHaveCount(0);

    // Removing the package puts it back on the bundled list, installable again.
    await openSettingsTab(page, 'Extensions');
    await extensionRow(page, 'System Monitor').getByRole('button', { name: 'Remove' }).click();
    await expect(extensionRow(page, 'System Monitor')).toHaveCount(0, { timeout: 60_000 });
    const offered = page.locator('.extensions-bundled-item').filter({ hasText: 'System Monitor' });
    await expect(offered).toBeVisible({ timeout: 60_000 });
    await expect(offered.getByRole('button', { name: 'Install', exact: true })).toBeVisible();
    await closeSettings(page);
  } finally {
    await app.close().catch(() => {});
  }
});
