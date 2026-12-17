import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import { electronArgs, pinWideWindow, removeTempRoot, startHarness } from './helpers';

const appDir = path.resolve(__dirname, '..');
const shotDir = process.env.NEST_VISUAL_SHOT_DIR ?? '';

let tempRoot = '';
let repoPath = '';

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

async function maybeShot(page: Page, name: string): Promise<void> {
  if (!shotDir) return;
  mkdirSync(shotDir, { recursive: true });
  await page.screenshot({ path: path.join(shotDir, `${name}.png`) });
}

async function openTerminalSettings(page: Page): Promise<void> {
  const modal = page.locator('.settings-modal');
  if ((await modal.count()) === 0) {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
  }
  await expect(modal).toBeVisible();
  const tab = modal.getByRole('tab', { name: 'Terminal', exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

test.beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-term-ux-e2e-'));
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

test('picks a Windows Terminal colour scheme, overrides background/selection, and persists to live xterm', async () => {
  test.setTimeout(180_000);
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const root = path.join(tempRoot, 'colors');
  mkdirSync(root, { recursive: true });

  const app: ElectronApplication = await electron.launch({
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

  try {
    const page = await app.firstWindow();
    await pinWideWindow(app);
    await page.evaluate((projectPath) => {
      return window.nest!.invoke('projects.add', { path: projectPath });
    }, repoPath);
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });

    await startHarness(page, 'fake');
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
      timeout: 30_000,
    });

    await openTerminalSettings(page);

    // Rich preview and scheme combobox are visible.
    const preview = page.getByTestId('terminal-color-preview');
    await expect(preview).toBeVisible();
    const trigger = page.getByRole('combobox', { name: 'Color scheme' });
    await expect(trigger).toContainText('Nest Dark');

    // Open the Windows Terminal style colour scheme popover and verify swatches + Escape.
    await trigger.click();
    const listbox = page.getByRole('listbox', { name: 'Terminal colour schemes' });
    await expect(listbox).toBeVisible();
    await maybeShot(page, '01-scheme-popover-open');

    // Escape closes ONLY the popover, keeping SettingsDialog open.
    await page.keyboard.press('Escape');
    await expect(listbox).toHaveCount(0);
    await expect(page.locator('.settings-modal')).toBeVisible();

    // Pick Ubuntu (#300a24 background) from the popover.
    await trigger.click();
    await expect(listbox).toBeVisible();
    await listbox.getByRole('option', { name: 'Ubuntu' }).click();
    await expect(listbox).toHaveCount(0);
    await expect(trigger).toContainText('Ubuntu');
    await expect(preview).toHaveCSS('background-color', 'rgb(48, 10, 36)');

    // Expand overrides and set a custom background (#1a1026) and selection opacity.
    await page.getByTestId('terminal-overrides-toggle').click();
    const panel = page.getByTestId('terminal-overrides-panel');
    await expect(panel).toBeVisible();

    const bgInput = page.getByLabel('Background colour value', { exact: true });
    await bgInput.fill('#1a1026');
    await expect(preview).toHaveCSS('background-color', 'rgb(26, 16, 38)');
    await maybeShot(page, '02-overrides-expanded');

    // Save and confirm the live terminal view picks up the custom background immediately.
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.settings-modal')).toHaveCount(0);
    await expect(page.locator('.terminal-view.active')).toHaveCSS(
      'background-color',
      'rgb(26, 16, 38)',
    );
    await maybeShot(page, '03-terminal-custom-bg');

    // Reload: custom background persists, and reopening Settings auto-expands the overrides panel.
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await expect(page.locator('.terminal-view.active')).toHaveCSS(
      'background-color',
      'rgb(26, 16, 38)',
    );
    await openTerminalSettings(page);
    await expect(page.getByTestId('terminal-overrides-panel')).toBeVisible();
    await expect(page.getByLabel('Background colour value', { exact: true })).toHaveValue('#1a1026');

    // Reset background override: returns to Ubuntu (#300a24) and saves cleanly.
    await page.getByRole('button', { name: 'Reset Background' }).click();
    await expect(preview).toHaveCSS('background-color', 'rgb(48, 10, 36)');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.terminal-view.active')).toHaveCSS(
      'background-color',
      'rgb(48, 10, 36)',
    );
  } finally {
    await app.close();
  }
});

test('sends terminal text selection to same agent, another agent, and Ask Agent dialog', async () => {
  test.setTimeout(180_000);
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const root = path.join(tempRoot, 'selection-send');
  mkdirSync(root, { recursive: true });

  const app: ElectronApplication = await electron.launch({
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

  try {
    const page = await app.firstWindow();
    await pinWideWindow(app);
    await page.evaluate((projectPath) => {
      return window.nest!.invoke('projects.add', { path: projectPath });
    }, repoPath);
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });

    // Start two fake agent sessions on the same task so we can test both
    // same-agent paste and cross-agent handoff.
    await startHarness(page, 'fake');
    await expect(page.locator('.terminal-tab')).toHaveCount(1, { timeout: 30_000 });
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
      timeout: 30_000,
    });

    await startHarness(page, 'fake');
    await expect(page.locator('.terminal-tab')).toHaveCount(2, { timeout: 30_000 });
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
      timeout: 30_000,
    });

    // Switch back to tab #1 and select text on the first visible line via mouse drag.
    await page.locator('.terminal-tab').nth(0).click();
    const activeHost = page.locator('.terminal-view.active .terminal-host');
    const box = await activeHost.boundingBox();
    expect(box).not.toBeNull();
    // Drag across the greeting line in xterm to create a real selection.
    await page.mouse.move(box!.x + 12, box!.y + 14);
    await page.mouse.down();
    await page.mouse.move(box!.x + 220, box!.y + 14, { steps: 6 });
    await page.mouse.up();

    // Selection pill appears in the center strip with both quick paste and Ask Agent.
    await expect(page.getByTestId('terminal-quick-send-self')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('terminal-ask-agent-btn')).toBeVisible();
    await maybeShot(page, '04-selection-pill');

    // Right-click opens the terminal ContextMenu with Paste into this agent, Send to Fake harness #2, and Ask Agent.
    await page.mouse.click(box!.x + 80, box!.y + 14, { button: 'right' });
    const menu = page.getByRole('menu', { name: 'Terminal actions' });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Paste into this agent/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Send to Fake harness #2/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Ask Agent/ })).toBeVisible();
    await maybeShot(page, '05-terminal-context-menu');

    // 1) Cross-agent quick send via context menu -> pastes without submit and switches to tab #2.
    await menu.getByRole('menuitem', { name: /Send to Fake harness #2/ }).click();
    await expect(page.locator('.terminal-tab').nth(1)).toHaveAttribute('aria-selected', 'true', {
      timeout: 10_000,
    });
    await expect(page.locator('.toast')).toContainText('Pasted into Fake harness #2');

    // 2) Switch back to tab #1, select again, and open full AskAgentDialog via strip button.
    await page.locator('.terminal-tab').nth(0).click();
    await page.mouse.move(box!.x + 12, box!.y + 14);
    await page.mouse.down();
    await page.mouse.move(box!.x + 220, box!.y + 14, { steps: 6 });
    await page.mouse.up();
    await expect(page.getByTestId('terminal-ask-agent-btn')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('terminal-ask-agent-btn').click();

    const dialog = page.getByTestId('ask-agent-dialog');
    await expect(dialog).toBeVisible();
    await expect
      .poll(() => page.getByTestId('ask-agent-preview').inputValue())
      .toContain('Terminal output:');
    await page.getByTestId('ask-agent-instruction').fill('Explain this greeting line.');
    await maybeShot(page, '06-ask-agent-dialog-terminal-selection');

    await page.getByTestId('ask-agent-send-btn').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.toast')).toContainText('Sent to Fake harness');

    // 3) Same-agent quick paste via strip button -> pastes without submit and clears selection pill.
    await page.mouse.move(box!.x + 12, box!.y + 14);
    await page.mouse.down();
    await page.mouse.move(box!.x + 220, box!.y + 14, { steps: 6 });
    await page.mouse.up();
    await expect(page.getByTestId('terminal-quick-send-self')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('terminal-quick-send-self').click();
    await expect(page.locator('.toast')).toContainText('Inserted selection into input');
    await expect(page.getByTestId('terminal-quick-send-self')).toHaveCount(0);
  } finally {
    await app.close();
  }
});
