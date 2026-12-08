import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import type { NestBridge } from '@nest/shared';
import { electronArgs, removeTempRoot } from './helpers';

declare global {
  interface Window {
    nest: NestBridge;
  }
}

const appDir = path.resolve(__dirname, '..');

let tempRoot = '';
let repoPath = '';

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

test.beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-extensions-e2e-'));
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

/**
 * Starts the built app on one named profile. The same name twice is a restart:
 * user data, database, worktrees and fake sessions all live under that folder,
 * so the second launch reads exactly what the first one wrote.
 */
async function launch(profile: string): Promise<ElectronApplication> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const root = path.join(tempRoot, profile);
  return electron.launch({
    args: electronArgs(),
    cwd: appDir,
    env: {
      ...env,
      NEST_USER_DATA: path.join(root, 'user-data'),
      NEST_DB_PATH: path.join(root, 'nest.db'),
      NEST_WORKTREES_ROOT: path.join(root, 'worktrees'),
      NEST_FAKE_SESSION_DIR: path.join(root, 'fake-sessions'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
      NEST_DISABLE_TRAY: '1',
      NEST_DISABLE_UPDATES: '1',
    },
  });
}

/** The computed value of one custom property on <html>. */
function cssVar(page: Page, name: string): Promise<string> {
  return page.evaluate(
    (property) => getComputedStyle(document.documentElement).getPropertyValue(property).trim(),
    name,
  );
}

/** The inline value the pre-paint plan wrote, or '' once it was cleared. */
function inlineVar(page: Page, name: string): Promise<string> {
  return page.evaluate(
    (property) => document.documentElement.style.getPropertyValue(property),
    name,
  );
}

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

async function openSettings(page: Page): Promise<void> {
  await openSettingsTab(page, 'Appearance');
}

/** The `Theme pack` picker; the value is a catalog id or `packageId/themeId`. */
function themePack(page: Page) {
  return page.getByRole('combobox', { name: 'Theme pack' });
}

async function saveSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.settings-modal')).toHaveCount(0);
}

/** A data-only theme package the Extensions section can install from a folder. */
function writeDemoSunset(dir: string): void {
  mkdirSync(path.join(dir, 'themes'), { recursive: true });
  const manifest = {
    manifestVersion: 1,
    id: 'demo-sunset',
    name: 'Demo Sunset',
    version: '1.0.0',
    description: 'Warm dark palette installed by the extensions e2e spec.',
    execution: 'data',
    engines: { nest: '*' },
    contributes: {
      themes: [{ id: 'sunset', title: 'Sunset', path: 'themes/sunset.json' }],
    },
  };
  const theme = {
    schemaVersion: 1,
    base: 'dark',
    tokens: { '--bg': '#1c1218', '--text': '#fceef5' },
    terminal: { background: '#1c1218', foreground: '#fceef5' },
  };
  writeFileSync(path.join(dir, 'nest-plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(path.join(dir, 'themes', 'sunset.json'), `${JSON.stringify(theme, null, 2)}\n`);
}

test('applies built-in themes offline, cancels a preview, and keeps a live PTY', async () => {
  test.setTimeout(180_000);
  const app = await launch('catalog');

  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });

    // A clean profile starts on the built-in dark scheme.
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect.poll(() => cssVar(page, '--bg')).toBe('#080a0e');

    // The catalog ships with the app: no network, no installed package.
    await openSettings(page);
    const pack = themePack(page);
    await expect(pack).toBeVisible();
    for (const title of ['Tokyo Night', 'Catppuccin Mocha', 'Catppuccin Latte']) {
      await expect(pack.locator('option', { hasText: title })).toBeAttached();
    }

    // Latte is a light theme, so the preview repaints the whole window.
    await pack.selectOption('catppuccin-latte');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect.poll(() => cssVar(page, '--bg')).toBe('#eff1f5');

    // Cancel drops the preview and restores the saved appearance exactly.
    await page.keyboard.press('Escape');
    await expect(page.locator('.settings-modal')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect.poll(() => cssVar(page, '--bg')).toBe('#080a0e');
    await expect.poll(() => inlineVar(page, '--bg')).toBe('');

    // Tokyo Night plus a terminal that follows the chrome theme.
    await openSettings(page);
    await themePack(page).selectOption('tokyo-night');
    await openSettingsTab(page, 'Terminal');
    await page.getByLabel('Match app theme colours').check();
    await saveSettings(page);
    await expect.poll(() => cssVar(page, '--bg')).toBe('#1a1b26');

    // Saved in SQLite, so a renderer reload repaints from the pre-paint plan.
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect.poll(() => cssVar(page, '--bg')).toBe('#1a1b26');
    await openSettings(page);
    await expect(themePack(page)).toHaveValue('tokyo-night');
    await openSettingsTab(page, 'Terminal');
    await expect(page.getByLabel('Match app theme colours')).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(page.locator('.settings-modal')).toHaveCount(0);

    // A live session proves a theme change repaints instead of restarting.
    const taskId = await page.evaluate(async (projectPath) => {
      const added = await window.nest!.invoke('projects.add', { path: projectPath });
      if (!added.ok) throw new Error(added.error.message);
      return added.data.checkout.id;
    }, repoPath);
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });

    const session = await page.evaluate(async (id) => {
      const started = await window.nest!.invoke('sessions.start', {
        taskId: id,
        harnessId: 'fake',
      });
      if (!started.ok) throw new Error(started.error.message);
      return started.data;
    }, taskId);
    await expect(page.locator('.terminal-tab')).toHaveCount(1, { timeout: 30_000 });
    await page.locator('.terminal-tab').first().click();
    await expect(page.locator('.terminal-view.active .terminal-host')).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
      timeout: 30_000,
    });

    // Catppuccin Mocha reaches both the chrome and the terminal palette.
    await openSettings(page);
    await themePack(page).selectOption('catppuccin-mocha');
    await saveSettings(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect.poll(() => cssVar(page, '--bg')).toBe('#1e1e2e');
    await expect(page.locator('.terminal-view.active')).toHaveCSS(
      'background-color',
      'rgb(30, 30, 46)',
    );

    // The same PTY is still there: same session id, still running, same banner.
    await expect(page.locator('.terminal-exit')).toHaveCount(0);
    await expect(page.locator('.terminal-tab')).toHaveCount(1);
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness');
    const live = await page.evaluate(async (id) => {
      const listed = await window.nest!.invoke('sessions.list', { taskId: id });
      if (!listed.ok) throw new Error(listed.error.message);
      return listed.data;
    }, taskId);
    expect(live.map((row) => row.id)).toEqual([session.id]);
    expect(['running', 'idle']).toContain(live[0]?.status);
  } finally {
    await app.close();
  }
});

test('installs a theme extension, survives a restart, and falls back when disabled', async () => {
  test.setTimeout(240_000);
  const extensionDir = path.join(tempRoot, 'demo-sunset');
  writeDemoSunset(extensionDir);

  let app = await launch('extension');

  try {
    let page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // The native folder picker cannot be driven by a test, so the main process
    // answers it with the folder this spec wrote.
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, extensionDir);

    await openSettingsTab(page, 'Extensions');
    await page.getByRole('button', { name: 'Install from folder…' }).click();
    const installed = page.locator('.extensions-item').filter({ hasText: 'Demo Sunset' });
    await expect(installed).toBeVisible({ timeout: 30_000 });
    await expect(installed.locator('.extensions-badge')).toHaveText('active');
    await expect(page.locator('.extensions-status')).toContainText('Installed Demo Sunset');

    await openSettingsTab(page, 'Appearance');
    await themePack(page).selectOption('demo-sunset/sunset');
    await openSettingsTab(page, 'Terminal');
    await page.getByLabel('Match app theme colours').check();
    await saveSettings(page);
    await expect.poll(() => cssVar(page, '--bg')).toBe('#1c1218');

    // A full restart, not a reload: the palette has to come back from disk.
    await app.close();
    app = await launch('extension');
    page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect.poll(() => cssVar(page, '--bg')).toBe('#1c1218');

    await openSettingsTab(page, 'Extensions');
    const restored = page.locator('.extensions-item').filter({ hasText: 'Demo Sunset' });
    await expect(restored).toBeVisible();
    await expect(restored.locator('.extensions-badge')).toHaveText('active');
    await openSettingsTab(page, 'Appearance');
    await expect(themePack(page)).toHaveValue('demo-sunset/sunset');

    // Disabling the package drops its palette back to the built-in scheme.
    await openSettingsTab(page, 'Extensions');
    await restored.getByLabel('Enabled').uncheck();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect.poll(() => inlineVar(page, '--bg')).toBe('');
    await expect.poll(() => cssVar(page, '--bg')).toBe('#080a0e');
    await saveSettings(page);

    // Removing the package leaves nothing behind in the list.
    await openSettingsTab(page, 'Extensions');
    const removable = page.locator('.extensions-item').filter({ hasText: 'Demo Sunset' });
    await removable.getByRole('button', { name: 'Remove' }).click();
    await expect(page.locator('.extensions-item')).toHaveCount(0);
    await expect(page.locator('.extensions-empty')).toBeVisible();
    await expect(page.locator('.extensions-status')).toContainText('Removed Demo Sunset');
    await page.keyboard.press('Escape');
    await expect(page.locator('.settings-modal')).toHaveCount(0);
  } finally {
    await app.close().catch(() => {});
  }
});
