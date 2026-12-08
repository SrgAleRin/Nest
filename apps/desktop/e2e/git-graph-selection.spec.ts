import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import type { NestBridge } from '@nest/shared';
import {
  addProject,
  centerTab,
  git,
  gitOrNull,
  launchNest,
  openPanelMenu,
  removeTempRoot,
} from './helpers';

declare global {
  interface Window {
    nest: NestBridge;
  }
}

/**
 * Multi-selection of the commit graph and everything it unlocks, against a real
 * repository: Ctrl and Shift clicks, Escape, the row context menu, the `…` menu
 * of the inspector, a historical diff with `Previous commit` / `Next commit`,
 * `Create branch` with and without switching, and a detached checkout that can
 * return to the branch it left.
 */
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-graph-selection-'));
const repoPath = path.join(tempRoot, 'selection-repo');

let app: ElectronApplication | null = null;
let rootHash = '';
let appHash = '';
let utilHash = '';

function commit(message: string): string {
  git(['add', '-A'], repoPath);
  git(
    ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-q', '-m', message],
    repoPath,
  );
  return git(['rev-parse', 'HEAD'], repoPath);
}

function write(name: string, content: string): void {
  writeFileSync(path.join(repoPath, name), content, 'utf8');
}

test.beforeAll(() => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);
  git(['config', 'core.autocrlf', 'false'], repoPath);

  write('README.md', '# selection\n');
  rootHash = commit('init commit');

  write('app.ts', 'export const app = 1;\n');
  appHash = commit('feat: add app');

  write('util.ts', 'export const util = 1;\n');
  utilHash = commit('feat: add util');

  // A second branch, so `All branches` has more than one lane to draw.
  git(['switch', '-c', 'feature'], repoPath);
  write('feature.ts', 'export const feature = 1;\n');
  commit('feature: add file');
  git(['switch', 'main'], repoPath);
  write('README.md', '# selection\n\nnotes\n');
  commit('main: readme');
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  await removeTempRoot(tempRoot);
});

test('selects commits and runs the actions they allow', async () => {
  app = await launchNest({ root: tempRoot });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });

  await addProject(page, repoPath);
  await page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]').click();

  // The graph opens on the whole tree, with the fixture's four commits.
  await page.locator('#right-tab-source-control').click();
  const menu = await openPanelMenu(page);
  await menu.getByRole('menuitem', { name: 'History' }).click();
  await expect(centerTab(page, 'graph')).toHaveAttribute('aria-selected', 'true');
  await page.locator('[data-testid="graph-scope-all"]').click();

  const row = (hash: string) => page.locator(`.graph-commit[data-hash="${hash}"]`);
  const count = page.locator('[data-testid="graph-selected-count"]');
  await expect(row(utilHash)).toBeVisible({ timeout: 30_000 });

  // A plain click selects one row; Ctrl adds another and the inspector becomes
  // a summary of the selection instead of one commit's file list.
  await row(appHash).click();
  await expect(count).toHaveText('1 selected');
  await row(utilHash).click({ modifiers: ['Control'] });
  await expect(count).toHaveText('2 selected');
  const summary = page.locator('[data-testid="graph-selection-summary"]');
  await expect(summary).toBeVisible();
  await expect(summary.locator('[data-testid="graph-selection-row"]')).toHaveCount(2);
  await expect(summary).toContainText('2 commits selected');

  // Escape drops the selection and leaves the graph tab open.
  await page.keyboard.press('Escape');
  await expect(count).toHaveCount(0);
  await expect(centerTab(page, 'graph')).toHaveAttribute('aria-selected', 'true');

  // Shift extends the range from the anchor across the two adjacent commits.
  await row(appHash).click();
  await row(utilHash).click({ modifiers: ['Shift'] });
  await expect(count).toHaveText('2 selected');

  // Keyboard: the arrow keys move the active row, Shift + arrow extends, and
  // Space toggles the row under the focus.
  await page.locator('[data-testid="graph-list"]').focus();
  await page.keyboard.press('Escape');
  await row(utilHash).click();
  await page.keyboard.press('ArrowDown');
  await expect(count).toHaveText('1 selected');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(count).toHaveText('2 selected');
  await page.keyboard.press('Escape');
  await expect(count).toHaveCount(0);

  // Another scope is another list, so the selection cannot survive it.
  await row(appHash).click();
  await expect(count).toHaveText('1 selected');
  await page.locator('[data-testid="graph-scope-head"]').click();
  await expect(count).toHaveCount(0);
  await page.locator('[data-testid="graph-scope-all"]').click();
  await expect(row(utilHash)).toBeVisible({ timeout: 30_000 });

  // The row context menu of a selected row keeps the whole selection, and the
  // multi-commit actions explain why they are unavailable.
  await row(appHash).click();
  await row(utilHash).click({ modifiers: ['Control'] });
  await row(utilHash).click({ button: 'right' });
  const contextMenu = page.locator('[data-testid="graph-context-menu"]');
  await expect(contextMenu).toBeVisible();
  await expect(contextMenu.locator('[data-testid="graph-action-open-commit-diff"]')).toBeEnabled();
  const multiCheckout = contextMenu.locator('[data-testid="graph-action-checkout-commit"]');
  await expect(multiCheckout).toBeDisabled();
  await expect(multiCheckout).toContainText('HEAD can point to only one target');
  await expect(contextMenu.locator('[data-testid="graph-action-create-branch"]')).toContainText(
    'a branch needs a single starting commit',
  );
  await page.mouse.click(4, 4);
  await expect(contextMenu).toHaveCount(0);
  await expect(count).toHaveText('2 selected');

  // A context menu on a row outside the selection selects only that row.
  await row(rootHash).click({ button: 'right' });
  await expect(page.locator('[data-testid="graph-context-menu"]')).toBeVisible();
  await expect(count).toHaveText('1 selected');
  await expect(page.locator('[data-testid="graph-action-checkout-commit"]')).toBeEnabled();
  await page.mouse.click(4, 4);

  // `…` in the inspector opens the same list; `Open commit diff` of a
  // multi-selection opens the historical diff with the selection as pages.
  await row(appHash).click();
  await row(utilHash).click({ modifiers: ['Control'] });
  await summary.locator('[data-testid="graph-actions-menu"]').click();
  await page.locator('[data-testid="graph-action-open-commit-diff"]').click();

  const historyDiff = page.locator('[data-testid="history-diff-panel"]');
  await expect(historyDiff).toBeVisible({ timeout: 20_000 });
  // The active row is the last one clicked, so the patch opens on page two.
  await expect(page.locator('[data-testid="history-diff-position"]')).toHaveText('2 / 2');
  await page.locator('[data-testid="history-diff-prev"]').click();
  await expect(page.locator('[data-testid="history-diff-position"]')).toHaveText('1 / 2');
  await expect(historyDiff.locator('[data-testid="history-diff-banner"]')).toContainText(
    'feat: add app',
  );
  await page.locator('[data-testid="history-diff-next"]').click();
  await expect(page.locator('[data-testid="history-diff-position"]')).toHaveText('2 / 2');
  await expect(historyDiff.locator('[data-testid="history-diff-banner"]')).toContainText(
    'feat: add util',
  );
  await page.locator('[data-testid="history-diff-back"]').click();
  await expect(page.locator('[data-testid="center-graph-layer"]')).toHaveClass(/is-active/);

  const openInspectorActions = async (hash: string): Promise<void> => {
    await row(hash).click();
    await page
      .locator('[data-testid="graph-commit-detail"] [data-testid="graph-actions-menu"]')
      .click();
  };

  // `Create branch` without switching works on a dirty tree: only `.git` is
  // written, and the checkbox starts unchecked.
  write('dirty.txt', 'pending\n');
  await openInspectorActions(appHash);
  await page.locator('[data-testid="graph-action-create-branch"]').click();
  const dialog = page.locator('[data-testid="create-branch-dialog"]');
  await expect(dialog).toBeVisible();
  await expect(page.locator('[data-testid="create-branch-checkout"]')).not.toBeChecked();
  await expect(dialog).toContainText('feat: add app');
  await page.locator('[data-testid="create-branch-name"]').fill('e2e/branch-only');
  await page.locator('[data-testid="create-branch-submit"]').click();
  await expect(dialog).toHaveCount(0);
  expect(
    gitOrNull(['rev-parse', '--verify', '--quiet', 'refs/heads/e2e/branch-only'], repoPath),
  ).toBeTruthy();
  expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath)).toBe('main');
  expect(git(['status', '--porcelain'], repoPath)).toContain('dirty.txt');

  // Switching to a new branch is a checkout, so the dirty tree is refused with
  // the reason in the dialog.
  await openInspectorActions(appHash);
  await page.locator('[data-testid="graph-action-create-branch"]').click();
  await page.locator('[data-testid="create-branch-name"]').fill('e2e/branch-dirty');
  await page.locator('[data-testid="create-branch-checkout"]').check();
  await page.locator('[data-testid="create-branch-submit"]').click();
  await expect(page.locator('.graph-branch-error')).toContainText('uncommitted changes');
  await page
    .locator('[data-testid="create-branch-dialog"]')
    .getByRole('button', { name: 'Cancel' })
    .click();
  expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath)).toBe('main');

  // With a clean tree the same dialog switches to the new branch.
  rmSync(path.join(repoPath, 'dirty.txt'));
  await openInspectorActions(appHash);
  await page.locator('[data-testid="graph-action-create-branch"]').click();
  await page.locator('[data-testid="create-branch-name"]').fill('e2e/branch-switch');
  await page.locator('[data-testid="create-branch-checkout"]').check();
  await page.locator('[data-testid="create-branch-submit"]').click();
  await expect
    .poll(() => git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath))
    .toBe('e2e/branch-switch');

  // Back on `main`, `Checkout commit` asks first, detaches HEAD and offers the
  // branch it left as a one-click return.
  git(['switch', 'main'], repoPath);
  await page.locator('.graph-panel').getByRole('button', { name: 'Refresh' }).click();
  await expect(page.locator('[data-testid="graph-detached-badge"]')).toHaveCount(0);
  await openInspectorActions(rootHash);
  await page.locator('[data-testid="graph-action-checkout-commit"]').click();
  const confirm = page.locator('[data-testid="confirm-action"]');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('detached HEAD');
  await confirm.getByRole('button', { name: 'Checkout commit' }).click();

  await expect(page.locator('[data-testid="graph-detached-badge"]')).toContainText('Detached HEAD');
  await expect(page.locator('[data-testid="graph-return-branch"]')).toContainText('Return to main');
  expect(git(['rev-parse', 'HEAD'], repoPath)).toBe(rootHash);
  expect(gitOrNull(['symbolic-ref', '--short', '-q', 'HEAD'], repoPath)).toBeNull();

  await page.locator('[data-testid="graph-return-branch"]').click();
  await expect.poll(() => git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath)).toBe('main');
  await expect(page.locator('[data-testid="graph-detached-badge"]')).toHaveCount(0);
  expect(git(['status', '--porcelain'], repoPath)).toBe('');

  await app.close();
  app = null;
});
