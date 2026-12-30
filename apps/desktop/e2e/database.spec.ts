import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { addProject, launchNest, removeTempRoot, runPaletteCommand } from './helpers';

/**
 * The Database tool without any database server: the right column panel owns
 * the saved connections and the query tabs, the center tab paints the active
 * query and stays usable while every connection attempt fails. A connection to
 * a closed port proves the structured error path, the sidebar row and the
 * remove action without needing a container in CI.
 */

let tempRoot = '';
let repoPath = '';
let app: ElectronApplication;
let page: Page;
/** Where the two screenshots land; defaults to the temp root that is removed afterwards. */
const shotsDir = process.env.NEST_DB_SHOTS ?? '';

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

test.beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-db-e2e-'));
  repoPath = path.join(tempRoot, 'demo-repo');
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  writeFileSync(path.join(repoPath, 'README.md'), '# demo\n', 'utf8');
  git(['add', '.'], repoPath);
  git(
    ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'],
    repoPath,
  );
  app = await launchNest({ root: path.join(tempRoot, 'profile') });
  page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });
  await addProject(page, repoPath);
});

test.afterAll(async () => {
  await app?.close().catch(() => undefined);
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

test('opens instantly, reports a failed connection and removes it', async () => {
  await runPaletteCommand(page, 'Show Database panel');
  await expect(page.getByTestId('db-manage')).toBeVisible({ timeout: 15_000 });

  const started = Date.now();
  await page.getByTestId('db-new-query').click();
  await expect(page.getByTestId('db-panel')).toBeVisible({ timeout: 15_000 });
  const openedMs = Date.now() - started;
  test.info().annotations.push({ type: 'timing', description: `db tab opened in ${openedMs} ms` });
  expect(openedMs).toBeLessThan(2_500);

  // No connections yet: the empty state points at the right column panel that
  // owns them, with no network round trip behind the panel appearing.
  await expect(page.getByTestId('db-empty')).toBeVisible();
  await expect(page.getByTestId('db-open-panel')).toContainText('Open Database panel');
  await page.getByTestId('db-manage-add').click();
  const dialog = page.getByTestId('db-connection-dialog');
  await expect(dialog).toBeVisible();

  await dialog.getByLabel('Name', { exact: true }).fill('Probe');
  await dialog.getByLabel('Database', { exact: true }).fill('postgres');
  await dialog.getByLabel('Host', { exact: true }).fill('127.0.0.1');
  await dialog.getByLabel('Port', { exact: true }).fill('1');
  await dialog.getByLabel('User', { exact: true }).fill('probe');
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  const testBox = page.locator('.db-test-box');
  await expect(testBox).toBeVisible({ timeout: 20_000 });
  await expect(testBox).toContainText('Connection failed');
  await expect(testBox).toContainText(/ECONNREFUSED/i);

  await page.screenshot({ path: path.join(shotsDir || tempRoot, 'connection-failed.png') });

  await dialog.getByRole('button', { name: 'Save connection' }).click();
  await expect(dialog).toHaveCount(0);

  // The saved server shows in the right panel; the center panel leaves its
  // empty state and its sidebar reports the failed database list next to the
  // editor instead of a modal over it.
  const connectionRow = page.getByTestId('db-manage-connection').filter({ hasText: 'Probe' });
  await expect(connectionRow).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('db-empty')).toHaveCount(0);
  await expect(page.getByTestId('db-editor')).toBeVisible();
  await expect(page.locator('.db-tree-err').first()).toBeVisible({ timeout: 25_000 });
  await expect(page.getByTestId('db-editor')).toBeVisible();
  await page.screenshot({ path: path.join(shotsDir || tempRoot, 'sidebar-error.png') });

  // Running a statement opens the session lazily, so the closed port fails in
  // the error block and its Copy error action puts the context on the clipboard.
  await page.locator('[data-testid="db-editor"] .cm-content').click();
  await page.keyboard.type('select 1');
  await page.keyboard.press('Control+Enter');
  const errorBlock = page.getByTestId('db-error-block');
  await expect(errorBlock).toBeVisible({ timeout: 25_000 });
  await errorBlock.getByRole('button', { name: 'Copy error' }).click();
  await expect
    .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()), { timeout: 5_000 })
    .toContain('Query failed:');
  const copied = await app.evaluate(({ clipboard }) => clipboard.readText());
  expect(copied).toContain('Query failed:');
  expect(copied).toContain('Probe');

  // Removing a saved server asks for confirmation: it drops the encrypted password too.
  await connectionRow.getByRole('button', { name: 'Actions for Probe' }).click();
  await page.getByRole('menuitem', { name: 'Remove' }).click();
  const confirm = page.getByTestId('db-confirm-dialog');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('Probe');
  await confirm.getByTestId('db-confirm-accept').click();
  await expect(confirm).toHaveCount(0);
  await expect(connectionRow).toHaveCount(0);
  await expect(page.getByTestId('db-empty')).toBeVisible();
});

test('saves a connection and reopens the tab without waiting for a server', async () => {
  // A saved connection to a closed port never blocks the tab: the editor paints
  // first and any failed reconnect belongs to the sidebar, not to this timer.
  if (!(await page.getByTestId('db-panel').isVisible())) {
    await runPaletteCommand(page, 'Show Database panel');
    await expect(page.getByTestId('db-manage')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('db-new-query').click();
    await expect(page.getByTestId('db-panel')).toBeVisible({ timeout: 15_000 });
  }
  await page.getByTestId('db-manage-add').click();
  const dialog = page.getByTestId('db-connection-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Name', { exact: true }).fill('Probe reopen');
  await dialog.getByLabel('Database', { exact: true }).fill('postgres');
  await dialog.getByLabel('Host', { exact: true }).fill('127.0.0.1');
  await dialog.getByLabel('Port', { exact: true }).fill('1');
  await dialog.getByLabel('User', { exact: true }).fill('probe');
  await dialog.getByRole('button', { name: 'Save connection' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByTestId('db-manage-connection').filter({ hasText: 'Probe reopen' }),
  ).toBeVisible({ timeout: 10_000 });

  // Closing the center tab unmounts the panel while the query tab stays in the
  // right column; reopening it from the query row must paint the editor without
  // waiting on the unreachable server.
  await page.locator('[data-testid="center-database-tab"] .center-tool-tab-close').click();
  await expect(page.getByTestId('db-panel')).toHaveCount(0);
  await expect(page.getByTestId('db-manage-query')).toHaveCount(1);
  const queryRow = page.getByTestId('db-manage-query').first();
  const reopenedStarted = Date.now();
  await queryRow.locator('.db-manage-query-main').click();
  await expect(page.getByTestId('db-editor')).toBeVisible({ timeout: 3_000 });
  const reopenedMs = Date.now() - reopenedStarted;
  test.info().annotations.push({
    type: 'timing',
    description: `db tab reopened in ${reopenedMs} ms`,
  });
  expect(reopenedMs).toBeLessThan(3_000);
});

test('keeps the result and draft across a task switch and drops it on query close', async () => {
  // The center Database tab stays open with its last result when another task
  // is selected and the panel unmounts; coming back shows it without running
  // again, and the global query tab list survives in the right panel.
  if (!(await page.getByTestId('db-panel').isVisible())) {
    await runPaletteCommand(page, 'Show Database panel');
    await expect(page.getByTestId('db-manage')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('db-new-query').click();
    await expect(page.getByTestId('db-panel')).toBeVisible({ timeout: 15_000 });
  }
  const editor = page.locator('[data-testid="db-editor"] .cm-content');
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('select 42');
  await page.keyboard.press('Control+Enter');
  await expect(page.getByTestId('db-error-block')).toBeVisible({ timeout: 25_000 });

  const checkoutCard = page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]');
  await expect(checkoutCard).toBeVisible({ timeout: 10_000 });
  const checkoutTaskId = await checkoutCard.getAttribute('data-task-id');
  expect(checkoutTaskId).toBeTruthy();

  // A second task through the dialog: it shows up in the sidebar without a reload,
  // so the renderer store, not a fresh page, is what keeps the query tab alive.
  await page.getByRole('button', { name: 'New task', exact: true }).first().click();
  const dialog = page.locator('.modal');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Title').fill('Background switch task');
  await dialog.getByRole('button', { name: 'Create task' }).click();
  const worktreeCard = page.locator('[data-testid="workspace-card"]', {
    hasText: 'Background switch task',
  });
  await expect(worktreeCard).toBeVisible({ timeout: 60_000 });
  await worktreeCard.click();
  // The center Database tab belongs to the checkout task, so the new task shows
  // no panel; the query tab itself is global and is listed in the Database
  // section of the right column (each task remembers its own section).
  await expect(page.getByTestId('db-panel')).toHaveCount(0);
  await page.locator('#right-tab-database').click();
  await expect(page.getByTestId('db-manage-query')).toHaveCount(1);

  await checkoutCard.click();
  await expect(page.getByTestId('db-panel')).toBeVisible({ timeout: 10_000 });
  // The result of the run that finished before the switch is still on screen.
  await expect(page.getByTestId('db-error-block')).toBeVisible();
  await expect.poll(async () => editor.textContent(), { timeout: 10_000 }).toContain('select 42');

  // Closing the center tab hides the surface and keeps the query tab: the right
  // column brings the same tab, with its result, back into the center.
  const queryRow = page.getByTestId('db-manage-query');
  await expect(queryRow).toHaveCount(1);
  await page.locator('[data-testid="center-database-tab"] .center-tool-tab-close').click();
  await expect(page.getByTestId('db-panel')).toHaveCount(0);
  await queryRow.first().locator('.db-manage-query-main').click();
  await expect(page.getByTestId('db-panel')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('db-error-block')).toBeVisible();

  // Closing the query row drops the tab and its session; it was the last query
  // tab, so the center tab closes with it.
  await queryRow.first().locator('.db-manage-close').click();
  await expect(page.getByTestId('db-manage-query')).toHaveCount(0);
  await expect(page.getByTestId('db-panel')).toHaveCount(0);

  // A fresh query tab opens without the old result but with the draft of the
  // pair, which survives in the renderer store; encrypted persistence is covered
  // by the unit tests.
  await page.getByTestId('db-new-query').click();
  await expect(page.getByTestId('db-editor')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('db-error-block')).toHaveCount(0);
  await expect.poll(async () => editor.textContent(), { timeout: 10_000 }).toContain('select 42');
});
