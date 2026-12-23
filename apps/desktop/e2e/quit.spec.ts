import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { addProject, commit, git, launchNest, removeTempRoot, startHarness } from './helpers';

/**
 * Closing the window has to end Nest, whatever else is running.
 *
 * Two things used to keep the app alive after its window was gone: a sandbox
 * plugin (its hidden `BrowserWindow` stops Electron from ever emitting
 * `window-all-closed`) and a session whose process ignores an interrupt. These
 * specs close the visible window the way the close button does and watch the
 * process itself, so a Nest that stays behind is a red test and not a zombie.
 */

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const helloPanelDir = path.join(repoRoot, 'examples', 'plugins', 'hello-panel');

/** How long the process may take to exit after its window was closed. */
const QUIT_TIMEOUT_MS = 20_000;

/**
 * A process that ignores Ctrl+C, with a child of its own that ignores it too,
 * so only a kill of the whole tree ends both. Each writes its pid next to the
 * workspace so the spec can look them up after Nest is gone.
 */
const STUBBORN_SCRIPT = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
process.on('SIGINT', () => {});
writeFileSync('stubborn.pid', String(process.pid));
const childScript = [
  "process.on('SIGINT', () => {});",
  "require('node:fs').writeFileSync('stubborn-child.pid', String(process.pid));",
  'setInterval(() => {}, 1000);',
].join(' ');
spawn(process.execPath, ['-e', childScript], { stdio: 'ignore' });
console.log('stubborn ready');
setInterval(() => {}, 1000);
`;

let tempRoot = '';
let repoPath = '';
let app: ElectronApplication | null = null;

test.beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-quit-e2e-'));
  repoPath = path.join(tempRoot, 'demo-repo');
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  writeFileSync(path.join(repoPath, 'README.md'), '# demo\n', 'utf8');
  git(['add', '.'], repoPath);
  commit(repoPath, 'init');
});

test.afterEach(async () => {
  // A spec that failed because Nest never exited still has to clean up after it.
  await app?.close().catch(() => {});
  app = null;
});

test.afterAll(async () => {
  if (!tempRoot) return;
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

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function shutdownLog(root: string): string {
  return readFileSync(path.join(root, 'user-data', 'shutdown.log'), 'utf8');
}

/** Closes the visible app window, exactly as the window's close button does. */
async function closeAppWindow(target: ElectronApplication): Promise<void> {
  await target.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.isVisible());
    if (!window) throw new Error('there is no visible window to close');
    window.close();
  });
}

/** The exit code of the app process, or `null` when it is still running. */
async function exitAfterWindowClose(target: ElectronApplication): Promise<number | null> {
  const child = target.process();
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });
  const timeout = new Promise<null>((resolve) => {
    setTimeout(() => resolve(null), QUIT_TIMEOUT_MS);
  });
  return Promise.race([exited, timeout]);
}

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

function extensionRow(page: Page, name: string): Locator {
  return page.locator('.extensions-item').filter({ hasText: name });
}

/** Installs a folder through Settings → Extensions, with the picker stubbed. */
async function installFolder(
  target: ElectronApplication,
  page: Page,
  folder: string,
  name: string,
): Promise<Locator> {
  await target.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, folder);
  await openSettingsTab(page, 'Extensions');
  await page.getByRole('button', { name: 'Install from folder…' }).click();
  const row = extensionRow(page, name);
  await expect(row).toBeVisible({ timeout: 60_000 });
  return row;
}

async function approveConsent(row: Locator): Promise<void> {
  await row.getByRole('button', { name: 'Approve & Enable' }).click();
  await expect(row.locator('.extensions-badge')).toHaveText('active', { timeout: 60_000 });
}

/** Types one command line into the active terminal and waits for its output. */
async function runInTerminal(page: Page, line: string, marker: string): Promise<void> {
  await page.locator('.terminal-view.active .xterm-helper-textarea').focus();
  await page.keyboard.type(line);
  await page.keyboard.press('Enter');
  await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText(marker, {
    timeout: 60_000,
  });
}

/* ---------------------------------- tests --------------------------------- */

test('closing the window quits Nest while a sandbox plugin runs', async () => {
  test.setTimeout(180_000);
  const root = path.join(tempRoot, 'plugin');
  app = await launchNest({ root });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });

  const row = await installFolder(app, page, helloPanelDir, 'Hello Panel');
  await approveConsent(row);
  await closeSettings(page);

  // The approved plugin runs in a hidden window of its own: that window is what
  // kept `window-all-closed` from ever firing.
  await expect
    .poll(() => app?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), {
      timeout: 30_000,
    })
    .toBe(2);

  await closeAppWindow(app);
  const exit = await exitAfterWindowClose(app);

  expect(exit, 'Nest was still running after its window was closed').not.toBeNull();
  const log = shutdownLog(root);
  expect(log).toContain('window-closed quit-requested');
  expect(log).toContain('window-closed exit');
  expect(log).not.toContain('soft-deadline');
  expect(log).not.toContain('hard-deadline');
});

test('closing the window gives a stubborn session a grace period, then kills its tree', async () => {
  test.setTimeout(180_000);
  const root = path.join(tempRoot, 'stubborn');
  app = await launchNest({ root });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });
  await addProject(page, repoPath);
  await page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]').click();
  await startHarness(page, 'shell');

  writeFileSync(path.join(repoPath, 'stubborn.cjs'), STUBBORN_SCRIPT, 'utf8');
  // `node` on PATH works in every shell profile; a quoted absolute path would
  // need a call operator in PowerShell.
  await runInTerminal(page, 'node stubborn.cjs', 'stubborn ready');
  const pidFile = path.join(repoPath, 'stubborn.pid');
  const childPidFile = path.join(repoPath, 'stubborn-child.pid');
  await expect
    .poll(() => existsSync(pidFile) && existsSync(childPidFile), { timeout: 30_000 })
    .toBe(true);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  const childPid = Number(readFileSync(childPidFile, 'utf8'));
  expect(isAlive(pid)).toBe(true);
  expect(isAlive(childPid)).toBe(true);

  await closeAppWindow(app);
  const exit = await exitAfterWindowClose(app);

  expect(exit, 'Nest was still running after its window was closed').not.toBeNull();
  const log = shutdownLog(root);
  // The interrupt and the bounded wait come first; only then is the tree killed.
  expect(log).toContain('core:interrupt');
  expect(log).toContain('core:tree-kill');
  expect(log).not.toContain('soft-deadline');
  expect(log).not.toContain('hard-deadline');
  await expect.poll(() => isAlive(pid) || isAlive(childPid), { timeout: 5_000 }).toBe(false);
});
