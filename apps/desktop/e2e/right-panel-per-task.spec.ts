import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import type { NestBridge } from '@nest/shared';
import { addProject, commit, git, launchNest, openPanelMenu, removeTempRoot } from './helpers';

declare global {
  interface Window {
    nest: NestBridge;
  }
}

/**
 * The right panel belongs to the task: its section and its view settings.
 *
 * The scenario that made this a rule: comparing branches in one workspace, then
 * switching to another one, which inherited `Compare` and started a branch
 * comparison nobody asked for. Two tasks of one project prove the same thing end
 * to end — the second task opens on `Source Control` with no compare panel on
 * screen at all, and the first one still shows the pair it was left on. The
 * `Branches` view settings are per task as well, and are checked in the same run.
 */

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-right-panel-per-task-'));
const repoPath = path.join(tempRoot, 'per-task-repo');

let app: ElectronApplication | null = null;

function seedRepo(): void {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);
  writeFileSync(path.join(repoPath, 'README.md'), '# per task\n', 'utf8');
  git(['add', '-A'], repoPath);
  commit(repoPath, 'root commit');

  git(['switch', '-c', 'feature'], repoPath);
  writeFileSync(path.join(repoPath, 'feature.txt'), 'feature work\n', 'utf8');
  git(['add', '-A'], repoPath);
  commit(repoPath, 'feat: follow-up');
  git(['switch', 'main'], repoPath);
}

const selectCheckout = (page: Page): Promise<void> =>
  page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]').click();

const selectTaskB = (page: Page): Promise<void> =>
  page.locator('[data-testid="workspace-card"]', { hasText: 'Task B' }).click();

/** `Source Control` → `⋯` → `Compare branches`. */
async function openCompare(page: Page): Promise<void> {
  await page.locator('#right-tab-source-control').click();
  const menu = await openPanelMenu(page);
  await menu.getByRole('menuitem', { name: 'Compare branches' }).click();
  await expect(page.locator('.right-subhead-title')).toHaveText('Compare');
}

/** `Source Control` → `Branches`. */
async function openBranches(page: Page): Promise<void> {
  await page.locator('#right-tab-source-control').click();
  const open = page.locator('[data-testid="sc-open-branches"]');
  await expect(open).toBeVisible({ timeout: 30_000 });
  await open.click();
  await expect(page.locator('[data-testid="branches-panel"]')).toBeVisible({ timeout: 30_000 });
}

const branchFilter = (page: Page) => page.getByTestId('branches-filter');

test.beforeAll(() => {
  seedRepo();
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  try {
    await removeTempRoot(tempRoot);
  } catch {
    // Windows may keep SQLite or PTY handles briefly after exit.
  }
});

test('the section, the compare pair and the branches view belong to the task', async () => {
  app = await launchNest({ root: tempRoot });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });
  const projectId = await addProject(page, repoPath);
  await page.evaluate(async (id) => {
    const created = await window.nest!.invoke('tasks.create', {
      projectId: id,
      title: 'Task B',
      operationId: `right-panel-per-task-b-${Date.now()}`,
    });
    if (!created.ok) throw new Error(created.error.message);
    return created.data;
  }, projectId);
  await page.reload();
  await page.waitForSelector('.app', { timeout: 60_000 });

  // The checkout task compares `main` with `feature` and leaves it there.
  await selectCheckout(page);
  await openCompare(page);
  const pickers = page.locator('.compare-picker .compare-ref-input');
  await expect(pickers).toHaveCount(2);
  await expect(page.locator('.compare-summary')).toContainText('↑ 0');
  // The head picker is a searchable combobox: typing filters, Enter commits.
  const head = page.getByRole('combobox', { name: 'Head' });
  await head.click();
  await head.fill('feature');
  await head.press('Enter');
  await expect(head).toHaveValue('feature');
  await expect(page.locator('.compare-summary')).toContainText('↑ 1');
  await expect(page.locator('.compare-commits')).toContainText('feat: follow-up');

  // The other task never opened `Compare`: it starts on `Source Control`, and no
  // compare panel is on screen, so no branch comparison can be running for it.
  await selectTaskB(page);
  await expect(page.locator('#right-tab-source-control')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.right-subhead-title')).toHaveCount(0);
  await expect(page.locator('.compare-panel')).toHaveCount(0);
  await expect(page.locator('[data-testid="source-control-panel"]')).toBeVisible({
    timeout: 30_000,
  });

  // Coming back restores the section and the pair the task was left on.
  await selectCheckout(page);
  await expect(page.locator('.right-subhead-title')).toHaveText('Compare');
  await expect(pickers.nth(1)).toHaveValue('feature');
  await expect(page.locator('.compare-summary')).toContainText('↑ 1');
  await expect(page.locator('.compare-commits')).toContainText('feat: follow-up');

  // The `Branches` view settings follow the same rule.
  await openBranches(page);
  await branchFilter(page).fill('feat');
  await expect(page.locator('[data-testid="branch-row"][data-branch="main"]')).toHaveCount(0);

  await selectTaskB(page);
  await expect(page.locator('[data-testid="source-control-panel"]')).toBeVisible({
    timeout: 30_000,
  });
  await openBranches(page);
  await expect(branchFilter(page)).toHaveValue('');

  await selectCheckout(page);
  await expect(page.locator('[data-testid="branches-panel"]')).toBeVisible({ timeout: 30_000 });
  await expect(branchFilter(page)).toHaveValue('feat');
});
