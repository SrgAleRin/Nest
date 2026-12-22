import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { _electron as electron, type ElectronApplication } from 'playwright';
import { addProject, electronArgs, pinWideWindow, removeTempRoot, startHarness } from './helpers';

/**
 * The three features of this change in the built app: Ctrl+click on a
 * `path:line` reference printed by a harness, the manual order of the workspace
 * cards, and the "Installing update" overlay.
 *
 * The updater runs only in a packaged build, so the overlay is driven by the
 * `updates:status` event the main process broadcasts; nothing is installed.
 */

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true })
    .replace(/\r\n/g, '\n')
    .trim();
}

/** A repository with one nested file the terminal test points at. */
function seedRepo(root: string, name: string): string {
  const repo = path.join(root, name);
  mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Nest'], repo);
  git(['config', 'user.email', 'nest@example.com'], repo);
  writeFileSync(path.join(repo, 'README.md'), `# ${name}\n`, 'utf8');
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
  writeFileSync(path.join(repo, 'src', 'deep', 'target.ts'), `${lines.join('\n')}\n`, 'utf8');
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

interface Fixture {
  app: ElectronApplication;
  page: Page;
  root: string;
  repo: string;
}

async function launchOnce(): Promise<Fixture> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-features-'));
  const repo = seedRepo(root, 'features-repo');
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const app = await electron.launch({
    args: electronArgs(),
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...env,
      NEST_USER_DATA: path.join(root, 'user-data'),
      NEST_DB_PATH: path.join(root, 'nest.db'),
      NEST_WORKTREES_ROOT: path.join(root, 'worktrees'),
      NEST_FAKE_SESSION_DIR: path.join(root, 'fake-sessions'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
      NEST_DISABLE_NOTIFICATIONS: '1',
      NEST_DISABLE_UPDATES: '1',
      NEST_ENABLE_FAKE_HARNESS: '1',
    },
  });
  await pinWideWindow(app);
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });
  await addProject(page, repo);
  return { app, page, root, repo };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  await fixture.app.close().catch(() => {});
  try {
    await removeTempRoot(fixture.root);
  } catch {
    // Windows may keep SQLite or PTY handles briefly after exit.
  }
}

/** Creates a worktree task through the dialog and waits for its card. */
async function createWorktreeTask(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: 'New task', exact: true }).first().click();
  const dialog = page.locator('.modal');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Title').fill(title);
  await dialog.getByRole('button', { name: 'Create task' }).click();
  await expect(page.locator('[data-testid="workspace-card"]', { hasText: title })).toBeVisible({
    timeout: 60_000,
  });
}

/**
 * Moves the pointer onto a terminal row. xterm asks its link providers only when
 * the hovered cell changes, so the pointer leaves the row and comes back: a link
 * appears on the way in, never on a pointer that already sits there.
 */
async function hoverRow(page: Page, row: Locator): Promise<void> {
  const box = await row.boundingBox();
  if (!box) throw new Error('the terminal row has no box');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y + 60);
  await page.waitForTimeout(150);
  await page.mouse.move(x, y);
  await page.waitForTimeout(150);
}

/**
 * Clicks the middle of a terminal row. xterm draws its rows under a layer that
 * takes the pointer events, so a DOM click on the text span never lands; the
 * pointer is pressed and released at the span's coordinates instead.
 */
async function clickRow(page: Page, row: Locator): Promise<void> {
  await hoverRow(page, row);
  await page.mouse.down();
  await page.mouse.up();
}

function card(page: Page, title: string) {
  return page.locator('[data-testid="workspace-card"]', { hasText: title });
}

/** The titles of the worktree cards, top to bottom; the checkout is left out. */
async function worktreeTitles(page: Page): Promise<string[]> {
  return page
    .locator('[data-testid="workspace-card"][data-task-kind="worktree"] .ws-title')
    .allTextContents();
}

/** Picks one `Sort by` option in the workspace options popover. */
async function sortBy(page: Page, label: string): Promise<void> {
  await page.getByRole('button', { name: 'Workspace options' }).click();
  const popover = page.locator('.sidebar-options-popover');
  await expect(popover).toBeVisible();
  await popover
    .locator('.ws-options-section')
    .filter({ hasText: 'Sort by' })
    .getByLabel(label, { exact: true })
    .check();
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
}

test('Ctrl+click on a path:line reference opens the file at that line', async () => {
  const fixture = await launchOnce();
  const { page } = fixture;
  try {
    await startHarness(page, 'fake');
    const rows = page.locator('.terminal-view.active .xterm-rows');
    await expect(rows).toContainText('FakeHarness', { timeout: 30_000 });

    // The fake harness echoes what it receives, so the reference lands on a row
    // of its own; the typed command line carries the `echo ` prefix.
    await page.locator('.terminal-view.active .xterm-helper-textarea').focus();
    await page.keyboard.type('echo src/deep/target.ts:12', { delay: 10 });
    await page.keyboard.press('Enter');
    const reference = rows.getByText('src/deep/target.ts:12', { exact: true }).first();
    await expect(reference).toBeVisible({ timeout: 15_000 });

    // Without Ctrl nothing is a link: a plain click selects and opens nothing.
    await clickRow(page, reference);
    await expect(page.locator('[data-testid="center-file-layer"]')).toHaveCount(0);

    // Ctrl+click resolves the reference and opens the preview on line 12. xterm
    // only asks its link providers when the hovered cell changes, so the pointer
    // has to arrive while Ctrl is already held.
    await page.keyboard.down('Control');
    await hoverRow(page, reference);
    await expect(page.locator('.terminal-view.active .xterm-screen')).toHaveClass(
      /xterm-cursor-pointer/,
    );
    await clickRow(page, reference);
    await page.keyboard.up('Control');

    const fileLayer = page.locator('[data-testid="center-file-layer"]');
    await expect(fileLayer).toBeVisible({ timeout: 30_000 });
    await expect(fileLayer.locator('.code-line[data-line="12"]')).toHaveClass(/code-line-target/);
    await expect(fileLayer.locator('.code-line[data-line="12"] .code-text')).toHaveText('line 12');

    // The Files tree of the right panel is positioned on the same path.
    await expect(
      page.locator('.tree-file[data-file-path="src/deep/target.ts"] .files-row.active'),
    ).toBeVisible();
  } finally {
    await closeFixture(fixture);
  }
});

test('a reference that names no file only shows a notice', async () => {
  const fixture = await launchOnce();
  const { page } = fixture;
  try {
    await startHarness(page, 'fake');
    const rows = page.locator('.terminal-view.active .xterm-rows');
    await expect(rows).toContainText('FakeHarness', { timeout: 30_000 });
    await page.locator('.terminal-view.active .xterm-helper-textarea').focus();
    await page.keyboard.type('echo missing/nope.ts:3', { delay: 10 });
    await page.keyboard.press('Enter');
    const reference = rows.getByText('missing/nope.ts:3', { exact: true }).first();
    await expect(reference).toBeVisible({ timeout: 15_000 });

    await page.keyboard.down('Control');
    await clickRow(page, reference);
    await page.keyboard.up('Control');

    await expect(page.locator('[data-testid="toast"]')).toContainText('was not found');
    await expect(page.locator('[data-testid="center-file-layer"]')).toHaveCount(0);
  } finally {
    await closeFixture(fixture);
  }
});

test('Move up / Move down reorder the cards and switch sorting to Manual', async () => {
  const fixture = await launchOnce();
  const { page } = fixture;
  try {
    await createWorktreeTask(page, 'Alpha task');
    await createWorktreeTask(page, 'Beta task');
    await createWorktreeTask(page, 'Gamma task');

    // A new task lands at the end of its project: the main checkout leads, then
    // the tasks in the order they were created.
    await sortBy(page, 'Manual');
    expect(await worktreeTitles(page)).toEqual(['Alpha task', 'Beta task', 'Gamma task']);
    await expect(page.locator('[data-testid="workspace-card"]').first()).toHaveAttribute(
      'data-task-kind',
      'checkout',
    );

    // `Recent` shows the newest first; a move from there switches to `Manual`,
    // because only `Manual` can persist an order.
    await sortBy(page, 'Recent');
    expect(await worktreeTitles(page)).toEqual(['Gamma task', 'Beta task', 'Alpha task']);
    await card(page, 'Beta task').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move up' }).click();
    await expect(page.locator('[data-testid="toast"]')).toContainText('Sorting switched to Manual');
    expect(await worktreeTitles(page)).toEqual(['Beta task', 'Gamma task', 'Alpha task']);

    // The order survives a reload, so it was persisted.
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });
    expect(await worktreeTitles(page)).toEqual(['Beta task', 'Gamma task', 'Alpha task']);

    // Alt+Arrow moves the selected card the same way.
    await card(page, 'Gamma task').click();
    await card(page, 'Gamma task').focus();
    await page.keyboard.press('Alt+ArrowUp');
    expect(await worktreeTitles(page)).toEqual(['Gamma task', 'Beta task', 'Alpha task']);

    // The main checkout never moves, and nothing passes it.
    await page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]').click({
      button: 'right',
    });
    await expect(page.getByRole('menuitem', { name: 'Move up' })).toBeDisabled();
    await expect(page.getByRole('menuitem', { name: 'Move down' })).toBeDisabled();
    await page.keyboard.press('Escape');

    // The first worktree card is at the top of its group.
    await card(page, 'Gamma task').click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Move up' })).toBeDisabled();
    await expect(page.getByRole('menuitem', { name: 'Move down' })).toBeEnabled();
    await page.keyboard.press('Escape');
  } finally {
    await closeFixture(fixture);
  }
});

test('the installing overlay covers the window while an update is applied', async () => {
  const fixture = await launchOnce();
  const { page, app } = fixture;
  try {
    await expect(page.locator('.update-install-overlay')).toHaveCount(0);

    // The real updater only reaches `installing` in a packaged build, so the
    // spec sends the very event the main process broadcasts for a status change.
    await app.evaluate(
      ({ BrowserWindow }, status) => {
        for (const window of BrowserWindow.getAllWindows()) {
          window.webContents.send('nest:event', { type: 'updates:status', status });
        }
      },
      {
        state: 'installing',
        currentVersion: '0.24.0',
        enabled: true,
        feedUrl: 'https://updates.example.com/nest/',
        availableVersion: '0.25.0',
        percent: null,
        message: 'Installing version 0.25.0. Nest will restart automatically.',
        checkedAt: '2026-01-01T00:00:00.000Z',
      },
    );

    const overlay = page.locator('.update-install-overlay');
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText('Installing Nest 0.25.0');
    await expect(overlay.locator('[role="progressbar"]')).toBeVisible();
    await expect(overlay).toContainText('The installer window shows progress');
    await expect(overlay.locator('button')).toHaveCount(0);
    await expect(page.locator('.status-update.installing')).toContainText('Installing update…');
  } finally {
    await closeFixture(fixture);
  }
});
