import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import {
  addProject,
  centerTab,
  commit,
  git,
  launchNest,
  openPanelMenu,
  pinWideWindow,
  removeTempRoot,
  startHarness,
} from './helpers';

/**
 * End-to-end visual verification for:
 * 1. Dragging terminal session tabs to reorder them (and surviving reload).
 * 2. Resizing the Git Graph split pane and columns via pointer drag.
 * 3. Asking an agent about a specific line / range in a historical commit diff,
 *    asking about a file or line in File Preview, and starting a new agent
 *    session from Ask Agent while another session is already running.
 * 4. Renaming a session tab in place, which also renames it in Ask Agent.
 */

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-ux-e2e-'));
const repoPath = path.join(tempRoot, 'ux-repo');

let app: ElectronApplication | null = null;
let editHash = '';

test.beforeAll(() => {
  mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);

  writeFileSync(
    path.join(repoPath, 'src', 'app.ts'),
    [
      'export function greet(name: string): string {',
      '  const prefix = "Hello";',
      '  return `${prefix}, ${name}!`;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  git(['add', '.'], repoPath);
  commit(repoPath, 'feat: initial app');

  writeFileSync(
    path.join(repoPath, 'src', 'app.ts'),
    [
      'export function greet(name: string): string {',
      '  const prefix = "Welcome";',
      '  const clean = name.trim();',
      '  return `${prefix}, ${clean}!`;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  git(['add', '.'], repoPath);
  commit(repoPath, 'feat: trim greeting name');
  editHash = git(['rev-parse', 'HEAD'], repoPath);
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  try {
    await removeTempRoot(tempRoot);
  } catch {
    // Windows may briefly retain file handles on exit.
  }
});

test('reorders tabs, resizes graph split & columns, and asks agent from history lines and file preview', async () => {
  test.setTimeout(180_000);

  app = await launchNest({ root: tempRoot });
  const page = await app.firstWindow();
  await pinWideWindow(app);
  await page.waitForSelector('.app', { timeout: 60_000 });
  await addProject(page, repoPath);
  await expect(page.locator('[data-testid="source-control-panel"]')).toBeVisible({
    timeout: 30_000,
  });
  await page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]').click();

  // --- 1. Drag-and-drop tab reordering (and persistence across reload) ---
  await startHarness(page, 'fake');
  await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
    timeout: 30_000,
  });
  await startHarness(page, 'shell');
  await expect(page.locator('.terminal-tab')).toHaveCount(2, { timeout: 30_000 });

  const tabIds = () =>
    page
      .locator('.terminal-tab')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-session-id')));

  const initialOrder = await tabIds();
  expect(initialOrder).toHaveLength(2);

  // Drag the second tab onto the left half of the first tab.
  const firstTab = page.locator('.terminal-tab').nth(0);
  const secondTab = page.locator('.terminal-tab').nth(1);
  const firstBox = await firstTab.boundingBox();
  expect(firstBox).not.toBeNull();
  await secondTab.dragTo(firstTab, {
    targetPosition: { x: 4, y: Math.round((firstBox?.height ?? 20) / 2) },
  });

  await expect.poll(tabIds, { timeout: 10_000 }).toEqual([initialOrder[1], initialOrder[0]]);

  // Reload and confirm SQLite persisted the dragged order.
  await page.reload();
  await page.waitForSelector('.app', { timeout: 60_000 });
  await expect(page.locator('.terminal-tab')).toHaveCount(2, { timeout: 30_000 });
  expect(await tabIds()).toEqual([initialOrder[1], initialOrder[0]]);

  // --- 2. Git Graph split pane and column resizing ---
  await page.locator('#right-tab-source-control').click();
  const menu = await openPanelMenu(page);
  await menu.getByRole('menuitem', { name: 'History' }).click();
  await expect(centerTab(page, 'graph')).toHaveAttribute('aria-selected', 'true');
  const editRow = page.locator(`.graph-commit[data-hash="${editHash}"]`);
  await expect(editRow).toBeVisible({ timeout: 30_000 });
  await editRow.locator('.graph-subject').click();

  const detailPane = page.locator('[data-testid="graph-commit-detail"]');
  await expect(detailPane).toBeVisible();
  const detailBefore = (await detailPane.boundingBox())!.width;

  const splitResizer = page.locator('[data-testid="graph-split-resizer"]');
  const splitBox = (await splitResizer.boundingBox())!;
  await page.mouse.move(splitBox.x + splitBox.width / 2, splitBox.y + splitBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(splitBox.x - 100, splitBox.y + splitBox.height / 2, { steps: 6 });
  await page.mouse.up();

  const detailAfter = (await detailPane.boundingBox())!.width;
  expect(detailAfter).toBeGreaterThan(detailBefore + 60);

  // Resize the Graph column divider to the right by 80px.
  const graphColCell = page.locator('.graph-col-head-cell[data-column="graph"]');
  const graphColBefore = (await graphColCell.boundingBox())!.width;
  const graphColResizer = page.locator('[data-testid="graph-col-resizer-graph"]');
  const colBox = (await graphColResizer.boundingBox())!;
  await page.mouse.move(colBox.x + colBox.width / 2, colBox.y + colBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(colBox.x + 80, colBox.y + colBox.height / 2, { steps: 6 });
  await page.mouse.up();

  const graphColAfter = (await graphColCell.boundingBox())!.width;
  expect(graphColAfter).toBeGreaterThan(graphColBefore + 50);

  // --- 3. Line-level Ask Agent in historical commit diff + new session creation ---
  await page.locator('[data-testid="commit-open-diff"]').click();
  const historyDiff = page.locator('[data-testid="history-diff-panel"]');
  await expect(historyDiff).toBeVisible({ timeout: 20_000 });

  const lineAskBtn = historyDiff
    .locator('[data-testid="history-line-ask"][data-side="new"]')
    .first();
  await lineAskBtn.hover({ force: true });
  await lineAskBtn.click({ force: true });

  const dialog = page.locator('[data-testid="ask-agent-dialog"]');
  await expect(dialog).toBeVisible();
  const preview = dialog.locator('[data-testid="ask-agent-preview"]');
  await expect.poll(() => preview.inputValue()).toContain(`Commit: ${editHash}`);
  await expect.poll(() => preview.inputValue()).toContain('Side: new');
  await expect.poll(() => preview.inputValue()).toContain('Lines:');
  await expect.poll(() => preview.inputValue()).toContain('Excerpt:');

  // An existing agent session is listed AND the Start new session button is still offered.
  const sessionSelect = dialog.locator('[data-testid="ask-agent-session"]');
  await expect(sessionSelect).toBeVisible();
  const sessionOptions = sessionSelect.locator('option');
  await expect(sessionOptions).toHaveCount(1);
  // An option names the agent CLI, the tab topic and the status, so two
  // sessions of one harness stay apart instead of reading as one entry.
  await expect(sessionOptions.first()).toContainText('Fake harness');
  await expect(sessionOptions.first()).not.toContainText('#2');
  const firstSessionId = await sessionOptions.first().getAttribute('value');
  expect(firstSessionId).not.toBeNull();

  const harnessPicker = dialog.locator('[data-testid="ask-agent-harness-select"]');
  if ((await harnessPicker.count()) > 0) {
    // Pick `fake` explicitly so machines with real CLIs installed still launch
    // a second Fake harness tab and never spawn a real agent in e2e.
    await harnessPicker.selectOption('fake');
  }
  const startNewBtn = dialog.locator('[data-testid="ask-agent-start-session"]');
  await expect(startNewBtn).toBeVisible();
  await startNewBtn.click();

  // New session appears and is automatically selected in the dialog.
  await expect(sessionOptions).toHaveCount(2, { timeout: 30_000 });
  const secondOptionValue = await sessionOptions.nth(1).getAttribute('value');
  await expect(sessionSelect).toHaveValue(secondOptionValue!);
  // Both carry the default title, so the second gets the tab strip's `#2`.
  await expect(sessionOptions.nth(1)).toContainText('Fake harness #2');

  // Escape closes ONLY the Ask Agent dialog, NOT the underlying Diff tab!
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(historyDiff).toBeVisible();

  // --- 3b. Rename the agent tab in place --------------------------------
  // A double-click turns the tab title into an input; Enter stores it. The tab
  // is found by session id because the drag above left the shell first.
  const agentTab = page.locator(`.terminal-tab[data-session-id="${firstSessionId!}"]`);
  await expect(agentTab.locator('.terminal-tab-title')).toHaveText('Fake harness');
  await agentTab.dblclick();
  const renameInput = page.locator('[data-testid="terminal-tab-rename"]');
  await expect(renameInput).toBeVisible();
  await renameInput.fill('Auth review');
  await renameInput.press('Enter');
  await expect(agentTab.locator('.terminal-tab-title')).toHaveText('Auth review');
  // Selecting a tab shows its terminal, so the historical diff comes back.
  await centerTab(page, 'diff').click();
  await expect(page.locator('[data-testid="center-diff-layer"]')).toHaveClass(/is-active/);

  // --- 4. File Preview Ask Agent (whole file + specific line) ---
  await historyDiff.locator('[data-testid="diff-open-file"]').first().click();
  const fileLayer = page.locator('[data-testid="center-file-layer"]');
  await expect(fileLayer).toHaveClass(/is-active/, { timeout: 20_000 });
  await expect(fileLayer.locator('[data-testid="file-preview-ask"]')).toBeVisible();

  // Whole-file ask from header.
  await fileLayer.locator('[data-testid="file-preview-ask"]').click();
  await expect(dialog).toBeVisible();
  await expect(preview).toContainText('Path: src/app.ts');
  await expect(preview).toContainText(`Ref: ${editHash}`);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(fileLayer).toHaveClass(/is-active/);

  // Line-level ask from File Preview gutter (+).
  const fileLineAsk = fileLayer.locator('[data-testid="file-line-ask"][data-line="2"]');
  await fileLineAsk.hover({ force: true });
  await fileLineAsk.click({ force: true });
  await expect(dialog).toBeVisible();
  await expect(preview).toContainText('Path: src/app.ts');
  await expect(preview).toContainText('Lines: 2');
  await expect(preview).toContainText('const prefix = "Welcome";');

  // The renamed tab is what the selector calls that agent: CLI and topic.
  await expect(sessionSelect.locator('option').first()).toContainText('Fake harness — Auth review');

  // Send the prompt and confirm it arrives and submits in the terminal.
  await dialog.locator('[data-testid="ask-agent-instruction"]').fill('checkprefix');
  await dialog.locator('[data-testid="ask-agent-send-btn"]').click();
  // The composer closes on send; the toast action is the way to the tab.
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  const toast = page.locator('[data-testid="toast"]');
  await expect(toast).toBeVisible({ timeout: 30_000 });
  await expect(toast).toContainText('Sent to');
  await toast.locator('[data-testid="toast-action"]').click();
  await expect(toast).toHaveCount(0);
  await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('checkprefix', {
    timeout: 30_000,
  });

  await app.close();
  app = null;
});
