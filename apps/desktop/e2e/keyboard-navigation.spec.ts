import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import {
  addProject,
  git,
  launchNest,
  removeTempRoot,
  runPaletteCommand,
  startHarness,
} from './helpers';

/**
 * Keyboard regions and tab strips: `F6` walks the three columns, and the
 * arrows walk a tablist. The e2e level is where this belongs: the assertions
 * are about which element ends up with the focus, which no unit test can see.
 */

function seedRepo(root: string, name: string): string {
  const repo = path.join(root, name);
  mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Nest'], repo);
  git(['config', 'user.email', 'nest@example.com'], repo);
  writeFileSync(path.join(repo, 'README.md'), `# ${name}\n`, 'utf8');
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

/** The `data-region` of the focused element; `null` outside every column. */
function focusedRegion(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    return active?.closest('[data-region]')?.getAttribute('data-region') ?? null;
  });
}

async function launchOnce(): Promise<{
  app: ElectronApplication;
  page: Page;
  root: string;
}> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-keyboard-'));
  const repo = seedRepo(root, 'alpha-repo');
  const app = await launchNest({ root, env: { NEST_ENABLE_FAKE_HARNESS: '1' } });
  const page = await app.firstWindow();
  await addProject(page, repo);
  return { app, page, root };
}

test('cycles the regions on F6 and Shift+F6', async () => {
  const { app, page, root } = await launchOnce();
  try {
    await startHarness(page, 'fake');
    const terminal = page.locator('.terminal-view.active .xterm-helper-textarea');
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness');
    await terminal.focus();
    expect(await focusedRegion(page)).toBe('center');

    // The caret is in the terminal: F6 leaves it without touching the PTY.
    await page.keyboard.press('F6');
    expect(await focusedRegion(page)).toBe('right');
    await expect(page.locator('.right-tabs [role="tab"][aria-selected="true"]')).toBeFocused();

    await page.keyboard.press('F6');
    expect(await focusedRegion(page)).toBe('left');
    await expect(page.locator('.ws-card.selected')).toBeFocused();

    // Back to the terminal it came from, and the shell never saw the key.
    await page.keyboard.press('F6');
    expect(await focusedRegion(page)).toBe('center');
    await expect(terminal).toBeFocused();
    await expect(page.locator('.terminal-view.active .xterm-rows')).not.toContainText('F6');

    // Shift+F6 walks the same cycle backwards.
    await page.keyboard.press('Shift+F6');
    expect(await focusedRegion(page)).toBe('left');
    await page.keyboard.press('Shift+F6');
    expect(await focusedRegion(page)).toBe('right');
    await page.keyboard.press('Shift+F6');
    expect(await focusedRegion(page)).toBe('center');
    await expect(terminal).toBeFocused();
  } finally {
    await app.close().catch(() => {});
    await removeTempRoot(root).catch(() => undefined);
  }
});

test('walks the right panel tabs and the center tabs with the arrows', async () => {
  const { app, page, root } = await launchOnce();
  try {
    await startHarness(page, 'fake');
    await startHarness(page, 'shell');

    // Right column: one tab stop, the arrows switch the section.
    await page.locator('#right-tab-source-control').focus();
    await expect(page.locator('.right-tabs [role="tab"][tabindex="0"]')).toHaveCount(1);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#right-tab-database')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#right-tab-database')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#right-tab-sessions')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#right-tab-sessions')).toBeFocused();
    await page.keyboard.press('Home');
    await expect(page.locator('#right-tab-files')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowLeft');
    // Wraps around to the last section.
    await expect(page.locator('#right-tab-sessions')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('End');
    await expect(page.locator('#right-tab-sessions')).toHaveAttribute('aria-selected', 'true');

    // Session tabs: the arrow opens the neighbouring session.
    const tabs = page.locator('.terminal-tab');
    await tabs.nth(0).focus();
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.nth(1)).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');

    // Tool tabs: two open, so the arrow has somewhere to go.
    await runPaletteCommand(page, 'Show diff in the center');
    await runPaletteCommand(page, 'Show Git graph (all branches)');
    const diff = page.locator('[data-testid="center-diff-tab"]');
    const graph = page.locator('[data-testid="center-graph-tab"]');
    await diff.focus();
    await page.keyboard.press('ArrowRight');
    await expect(graph).toHaveAttribute('aria-selected', 'true');
    await expect(graph).toBeFocused();
    await expect(page.locator('[data-testid="center-graph-layer"]')).toBeVisible();
    await page.keyboard.press('ArrowLeft');
    await expect(diff).toHaveAttribute('aria-selected', 'true');
  } finally {
    await app.close().catch(() => {});
    await removeTempRoot(root).catch(() => undefined);
  }
});
