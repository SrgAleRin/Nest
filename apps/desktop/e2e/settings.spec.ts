import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import type { NestBridge } from '@nest/shared';
import {
  DEFAULT_DIFF_APPEARANCE,
  DEFAULT_LOGGING_SETTINGS,
  DEFAULT_STATUS_PALETTE,
  DEFAULT_TERMINAL_PREFERENCES,
} from '@nest/shared';
import { electronArgs, openNewTabPicker, removeTempRoot } from './helpers';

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

test.beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-settings-e2e-'));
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
  try {
    await removeTempRoot(tempRoot);
  } catch (error) {
    test.info().annotations.push({
      type: 'environment',
      description: `could not remove ${tempRoot}: ${String(error)}`,
    });
  }
});

test('lists installed fonts and remembers the selected families', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    args: electronArgs(),
    cwd: appDir,
    env: {
      ...env,
      NEST_USER_DATA: path.join(tempRoot, 'fonts-profile'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
    },
  });

  try {
    const page = await app.firstWindow();
    const settings = page.getByRole('button', { name: 'Settings', exact: true });
    await settings.click();
    const selections = [];
    for (const { label, tab } of [
      { label: 'UI font', tab: 'Appearance' },
      { label: 'Terminal font', tab: 'Terminal' },
    ] as const) {
      await openSettingsTab(page, tab);
      const field = page.getByRole('combobox', { name: label, exact: true });
      await expect(field).toHaveValue('');
      await page
        .getByRole('button', { name: `Load installed fonts for ${label.toLowerCase()}` })
        .click();
      const installed = field.locator('option:not([value=""]):not([value="custom"])').first();
      await expect(installed).toBeAttached();
      const value = (await installed.getAttribute('value'))!;
      await field.selectOption(value);
      selections.push({ field, tab, value });
    }
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.settings-modal')).toBeHidden();
    for (const { field, tab, value } of selections) {
      await openSettingsTab(page, tab);
      await expect(field).toHaveValue(value);
    }
  } finally {
    await app.close();
  }
});

test('saves harness settings and keeps a disabled harness resumable', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const app: ElectronApplication = await electron.launch({
    args: electronArgs(),
    cwd: appDir,
    env: {
      ...env,
      NEST_USER_DATA: path.join(tempRoot, 'user-data'),
      NEST_DB_PATH: path.join(tempRoot, 'nest.db'),
      NEST_WORKTREES_ROOT: path.join(tempRoot, 'worktrees'),
      NEST_FAKE_SESSION_DIR: path.join(tempRoot, 'fake-sessions'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
    },
  });

  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });

    const added = await page.evaluate(async (projectPath) => {
      const response = await window.nest!.invoke('projects.add', { path: projectPath });
      if (!response.ok) throw new Error(response.error.message);
      return response.data;
    }, repoPath);
    const taskId = added.checkout.id;

    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await expect(page.locator('.start-card').filter({ hasText: 'Fake harness' })).toBeVisible();

    // An existing conversation that is later disabled in Settings must still
    // resume; only the start pickers should hide it.
    const session = await page.evaluate(async (id) => {
      const started = await window.nest!.invoke('sessions.start', {
        taskId: id,
        harnessId: 'fake',
      });
      if (!started.ok) throw new Error(started.error.message);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const stopped = await window.nest!.invoke('sessions.stop', {
        sessionId: started.data.id,
      });
      if (!stopped.ok) throw new Error(stopped.error.message);
      return started.data;
    }, taskId);
    await expect(page.locator('.terminal-tab')).toHaveCount(1, { timeout: 30_000 });
    await expect(page.locator('.terminal-exit')).toContainText('exited', { timeout: 30_000 });

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.locator('.settings-modal')).toBeVisible();

    // Harnesses: the profile toggles, their launch arguments and the custom command.
    await openSettingsTab(page, 'Harnesses');
    expect(await page.locator('.settings-row').count()).toBeGreaterThanOrEqual(7);
    const customSection = page.locator('.settings-section').filter({ hasText: 'Custom command' });
    const customCommandField = customSection.locator('.field').filter({ hasText: 'Command' });
    const fakeRow = page.locator('.settings-row').filter({ hasText: 'Fake harness' });
    await expect(fakeRow.locator('input')).toBeChecked();
    await fakeRow.locator('input').uncheck();
    await page.getByLabel('Fake harness launch arguments').fill('--demo');
    await page.getByLabel('Fake harness environment').fill('NEST_E2E_ENV=1');
    await customCommandField.locator('input').fill('node');

    // Terminal: the font size follows the field.
    await openSettingsTab(page, 'Terminal');
    const fontSizeField = page.getByRole('spinbutton', { name: 'Font size', exact: true });
    await fontSizeField.fill('15');
    await fontSizeField.press('Enter');

    // Updates: the status card and the feed.
    await openSettingsTab(page, 'Updates & About');
    await expect(page.locator('.update-state')).toHaveText('Updates disabled');
    const feedField = page.locator('.field').filter({ hasText: 'Update feed' });
    await feedField.locator('input').fill('https://updates.example.com/nest/');

    await page.getByRole('button', { name: 'Save', exact: true }).click();

    await expect(page.locator('.settings-modal')).toHaveCount(0);
    await expect(page.locator('.toast')).toContainText('Settings saved');
    await openNewTabPicker(page);
    await expect(page.locator('[data-harness-id="custom"]')).toBeVisible({ timeout: 20_000 });
    const itemLabels = (await page.locator('.new-tab-item').allTextContents()).join('|');
    expect(itemLabels).not.toContain('Fake harness');
    expect(itemLabels).toContain('Custom command');
    await page.keyboard.press('Escape');
    await expect(page.locator('.new-tab-menu')).toHaveCount(0);

    // The exited session still offers Resume in the UI, even though its
    // profile is gone from the pickers.
    await expect(page.getByRole('button', { name: /^Resume/ })).toBeVisible();

    // Disabled profiles are rejected for new sessions...
    const blocked = await page.evaluate(async (id) => {
      return window.nest!.invoke('sessions.start', { taskId: id, harnessId: 'fake' });
    }, taskId);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe('harness_disabled');

    // ...but resuming the conversation that already exists still works.
    const resumed = await page.evaluate(async (sessionId) => {
      return window.nest!.invoke('sessions.resume', { sessionId });
    }, session.id);
    expect(resumed.ok).toBe(true);
    if (resumed.ok) expect(['starting', 'running', 'idle']).toContain(resumed.data.status);

    // Settings live in SQLite, so a renderer reload keeps them.
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });
    const stored = await page.evaluate(async () => {
      const response = await window.nest!.invoke('settings.get', {});
      if (!response.ok) throw new Error(response.error.message);
      return response.data;
    });
    expect(stored).toEqual({
      disabledHarnesses: ['fake'],
      customCommand: 'node',
      harnessArgs: { fake: '--demo' },
      harnessEnv: { fake: 'NEST_E2E_ENV=1' },
      shellCommand: '',
      customShells: [],
      terminal: { ...DEFAULT_TERMINAL_PREFERENCES, fontSize: 15 },
      diffAppearance: DEFAULT_DIFF_APPEARANCE,
      worktreeRoot: '',
      copyEnvFiles: false,
      updateFeedUrl: 'https://updates.example.com/nest/',
      updatesEnabled: true,
      newSessionDefault: 'ask',
      uiDensity: 1,
      uiFontSize: 13,
      uiTheme: 'dark',
      uiFontFamily: '',
      uiAccent: '#7aa2f7',
      statusPalette: DEFAULT_STATUS_PALETTE,
      logging: DEFAULT_LOGGING_SETTINGS,
    });

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.locator('.settings-modal')).toBeVisible();
    await openSettingsTab(page, 'Harnesses');
    await expect(fakeRow.locator('input')).not.toBeChecked();
    await expect(customCommandField.locator('input')).toHaveValue('node');
    await expect(page.getByLabel('Fake harness launch arguments')).toHaveValue('--demo');
    await openSettingsTab(page, 'Terminal');
    await expect(fontSizeField).toHaveValue('15');
    await openSettingsTab(page, 'Updates & About');
    await expect(feedField.locator('input')).toHaveValue('https://updates.example.com/nest/');
    await expect(page.locator('.update-meta')).toContainText('feed configured');
  } finally {
    await app.close();
  }
});

test('previews, saves, and restores UI appearance settings (theme, density, accent)', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const app: ElectronApplication = await electron.launch({
    args: electronArgs(),
    cwd: appDir,
    env: {
      ...env,
      NEST_USER_DATA: path.join(tempRoot, 'user-data-appearance'),
      NEST_DB_PATH: path.join(tempRoot, 'nest-appearance.db'),
      NEST_WORKTREES_ROOT: path.join(tempRoot, 'worktrees-appearance'),
      NEST_FAKE_SESSION_DIR: path.join(tempRoot, 'fake-sessions-appearance'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
      NEST_DISABLE_UPDATES: '1',
    },
  });

  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await page.evaluate(async (projectPath) => {
      const response = await window.nest!.invoke('projects.add', { path: projectPath });
      if (!response.ok) throw new Error(response.error.message);
    }, repoPath);
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });

    // Open Settings -> preview Light + 1.2 density -> Escape cancels and restores dark + 1.0.
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.locator('.settings-modal')).toBeVisible();
    await page.getByRole('button', { name: 'Light', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.getByLabel('UI density').fill('1.2');

    // Diff: its own font, size and contrast live on their own tab.
    await openSettingsTab(page, 'Diff');
    await page.getByLabel('Diff font size').fill('18');
    await page.getByLabel('Change contrast').selectOption('subtle');
    await expect(page.locator('.diff-appearance-preview .diff-add')).toHaveCSS(
      'font-size',
      '21.6px',
    );

    const lightPreview = await page.evaluate(() => ({
      bg: getComputedStyle(document.body).backgroundColor,
      modalBg: getComputedStyle(document.querySelector('.settings-modal')!).backgroundColor,
      titlebarH: document.querySelector('.titlebar')!.getBoundingClientRect().height,
      bodyFontSize: parseFloat(getComputedStyle(document.body).fontSize),
    }));
    expect(lightPreview.bg).toBe('rgb(255, 255, 255)');
    expect(lightPreview.modalBg).toBe('rgb(246, 248, 250)');
    expect(lightPreview.titlebarH).toBeGreaterThan(53);
    expect(lightPreview.bodyFontSize).toBeGreaterThan(15.5);

    await page.keyboard.press('Escape');
    await expect(page.locator('.settings-modal')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(
      await page.evaluate(() =>
        document.documentElement.style.getPropertyValue('--diff-font-size'),
      ),
    ).toBe('13px');

    // Reopen, apply Light + 1.15 density + Teal accent + Save -> survives reload.
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Light', exact: true }).click();
    await page.getByLabel('UI density').fill('1.15');
    await page.getByRole('button', { name: 'Teal accent' }).click();
    await openSettingsTab(page, 'Diff');
    await page.getByRole('combobox', { name: /^Diff font\b/ }).selectOption('custom');
    await page.getByLabel('Custom diff font stack').fill('Consolas, monospace');
    await page.getByLabel('Diff font size').fill('17');
    await page.getByLabel('Diff line height').fill('1.6');
    await page.getByLabel('Change contrast').selectOption('subtle');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.settings-modal')).toHaveCount(0);

    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    const savedVars = await page.evaluate(() => ({
      density: document.documentElement.style.getPropertyValue('--density'),
      blue: getComputedStyle(document.documentElement).getPropertyValue('--blue').trim(),
      bg: getComputedStyle(document.body).backgroundColor,
      diffSize: document.documentElement.style.getPropertyValue('--diff-font-size'),
      diffFont: document.documentElement.style.getPropertyValue('--diff-font'),
      diffHeight: document.documentElement.style.getPropertyValue('--diff-line-height'),
      diffFill: document.documentElement.style.getPropertyValue('--diff-change-fill'),
    }));
    expect(savedVars.density).toBe('1.15');
    expect(savedVars.blue).toBe('#2ac3de');
    expect(savedVars.bg).toBe('rgb(255, 255, 255)');
    expect(savedVars).toMatchObject({
      diffSize: '17px',
      diffFont: 'Consolas, monospace',
      diffHeight: '1.6',
      diffFill: '16%',
    });
  } finally {
    await app.close();
  }
});

test('status palette: preset, override and reset survive a reload', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const app: ElectronApplication = await electron.launch({
    args: electronArgs(),
    cwd: appDir,
    env: {
      ...env,
      NEST_USER_DATA: path.join(tempRoot, 'user-data-status-palette'),
      NEST_DB_PATH: path.join(tempRoot, 'nest-status-palette.db'),
      NEST_WORKTREES_ROOT: path.join(tempRoot, 'worktrees-status-palette'),
      NEST_FAKE_SESSION_DIR: path.join(tempRoot, 'fake-sessions-status-palette'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
      NEST_DISABLE_UPDATES: '1',
    },
  });

  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await page.evaluate(async (projectPath) => {
      const response = await window.nest!.invoke('projects.add', { path: projectPath });
      if (!response.ok) throw new Error(response.error.message);
    }, repoPath);
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });

    const token = (name: string) =>
      page.evaluate(
        (property) => getComputedStyle(document.documentElement).getPropertyValue(property).trim(),
        name,
      );

    // Fresh profile: the accent preset derives every slot from the default accent.
    const hex = /^#[0-9a-f]{6}$/;
    const blue = await token('--blue');
    expect(blue).toBe('#7aa2f7');
    const fresh = {
      running: await token('--status-running'),
      ready: await token('--status-ready'),
      behind: await token('--git-behind'),
      untracked: await token('--git-untracked'),
    };
    for (const value of Object.values(fresh)) {
      expect(value).toMatch(hex);
      expect(value).not.toBe(blue);
    }
    expect(fresh.running).not.toBe(fresh.ready);
    expect(fresh.untracked).not.toBe(fresh.behind);

    // The accent preset follows a changed accent and still avoids it.
    await openSettingsTab(page, 'Appearance');
    await page.getByRole('button', { name: 'Teal accent' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.settings-modal')).toHaveCount(0);
    expect(await token('--blue')).toBe('#2ac3de');
    const tealRunning = await token('--status-running');
    const tealBehind = await token('--git-behind');
    expect(tealRunning).not.toBe(fresh.running);
    expect(tealBehind).not.toBe(fresh.behind);
    expect(tealRunning).not.toBe('#2ac3de');
    expect(tealBehind).not.toBe('#2ac3de');

    // Traffic light keeps semantic hues but still adapts to the accent.
    await openSettingsTab(page, 'Appearance');
    await page.getByLabel('Status palette').selectOption('classic');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.settings-modal')).toHaveCount(0);
    const classic = {
      running: await token('--status-running'),
      ready: await token('--status-ready'),
      behind: await token('--git-behind'),
    };
    expect(classic.ready).not.toBe(fresh.ready);
    for (const value of Object.values(classic)) {
      expect(value).toMatch(hex);
      expect(value).not.toBe('#2ac3de');
    }

    // A single override wins over the preset.
    await openSettingsTab(page, 'Appearance');
    await page.getByLabel('Running colour').fill('#ff0000');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.settings-modal')).toHaveCount(0);
    expect(await token('--status-running')).toBe('#ff0000');
    expect(await token('--git-behind')).toBe(classic.behind);

    // The override is persisted, not only previewed.
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });
    expect(await token('--status-running')).toBe('#ff0000');
    expect(await token('--git-behind')).toBe(classic.behind);

    // Reset returns the slot to the current preset.
    await openSettingsTab(page, 'Appearance');
    await page.getByRole('button', { name: 'Reset Running colour' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.settings-modal')).toHaveCount(0);
    expect(await token('--status-running')).toBe(classic.running);
  } finally {
    await app.close();
  }
});
