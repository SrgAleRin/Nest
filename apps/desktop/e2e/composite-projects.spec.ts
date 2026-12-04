import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import { addProject, launchNest } from './helpers';

/**
 * Composite projects end to end.
 *
 * A folder of repositories is imported through the real discovery and import
 * code in main; only the native folder picker is stubbed, because a test cannot
 * drive an OS dialog. The specs then read the tree the renderer builds: relative
 * labels, depth, repository nesting, the redesigned checkout and worktree
 * cards, the alternate views, search, keyboard navigation at a narrow width,
 * persistence across a restart, a separately added nested repository, and the
 * removal of a grouping that must leave projects, tasks and disk alone.
 */

/** A nested repository with a commit, so discovery accepts it. */
function seedRepo(parent: string, segments: string[]): string {
  const repo = path.join(parent, ...segments);
  mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Nest'], repo);
  git(['config', 'user.email', 'nest@example.com'], repo);
  writeFileSync(path.join(repo, 'README.md'), `# ${segments.join(' ') || 'repo'}\n`, 'utf8');
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
    .replace(/\r\n/g, '\n')
    .trim();
}

/** The native picker answers with one folder; everything else stays real. */
async function stubDirectoryPicker(app: ElectronApplication, directory: string): Promise<void> {
  await app.evaluate(({ dialog }, picked) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [picked] });
  }, directory);
}

function addProjectButton(page: Page) {
  return page.locator('.sidebar-foot-btn', { hasText: 'Add project' });
}

/** The import dialog the picker opens for a folder that needs a preview. */
function importDialog(page: Page) {
  return page.locator('[data-testid="import-projects-dialog"]');
}

/** Rows of the project view, in display order. */
function sidebarRows(page: Page) {
  return page.locator('.ws-folder-header, .ws-group-header, [data-testid="workspace-card"]');
}

/**
 * Windows paths compare without case, with one separator, and with 8.3 short
 * names expanded, because the app stores the real path of a directory.
 */
function normalizeComparablePath(value: string | null): string {
  const expanded = value === null ? '' : (longPath(value) ?? value);
  return expanded.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** The long form of an existing path; the input itself when it does not exist. */
function longPath(value: string): string | null {
  try {
    return realpathSync.native(value);
  } catch {
    return null;
  }
}

/** The inline `--tree-depth` a row carries. */
async function rowDepth(row: ReturnType<typeof sidebarRows>): Promise<number> {
  const style = await row.getAttribute('style');
  const match = /--tree-depth:\s*(\d+)/.exec(style ?? '');
  return match?.[1] === undefined ? -1 : Number(match[1]);
}

/**
 * The planner key of a row. The attribute sits on the virtualized wrapper, so
 * it is read from the closest ancestor rather than the header or card itself.
 */
async function rowKeyOf(row: Locator): Promise<string | null> {
  return row.evaluate(
    (element) => element.closest('[data-row-key]')?.getAttribute('data-row-key') ?? null,
  );
}

/** The row key of whatever the keyboard currently focuses. */
async function focusedRowKey(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    if (!active) return null;
    const row = active.closest('[data-row-key]');
    return row?.getAttribute('data-row-key') ?? active.getAttribute('data-row-key');
  });
}

/**
 * Identity and depth of every rendered row. Keys come from the planner, so a
 * restart that rebuilds the same tree produces the same list; the label text is
 * asserted separately where it matters.
 */
async function rowSignatures(page: Page): Promise<Array<{ key: string; depth: string }>> {
  return sidebarRows(page).evaluateAll((rows) =>
    rows.map((row) => ({
      key: row.closest('[data-row-key]')?.getAttribute('data-row-key') ?? '',
      depth: /--tree-depth:\s*(\d+)/.exec(row.getAttribute('style') ?? '')?.[1] ?? '0',
    })),
  );
}

/** Generates 240px: the narrowest width the panel still has to read well. */
async function narrowSidebar(page: Page): Promise<void> {
  await page.locator('.left-resizer').focus();
  for (let step = 0; step < 6; step += 1) {
    const width = (await page.locator('.sidebar').boundingBox())?.width ?? 0;
    if (width <= 244) break;
    await page.keyboard.press('ArrowLeft');
  }
  const width = (await page.locator('.sidebar').boundingBox())?.width ?? 0;
  expect(width).toBeLessThanOrEqual(244);
}

/** Task rows of one project, read from the database through the bridge. */
async function tasksOfProject(
  page: Page,
  projectPath: string,
): Promise<Array<{ id: string; kind: string; workspacePath: string; title: string }>> {
  return page.evaluate(
    async (wanted) => {
      const key = (value: string): string =>
        value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      const projects = await window.nest!.invoke('projects.list', {});
      if (!projects.ok) throw new Error(projects.error.message);
      const project = projects.data.find((candidate) => key(candidate.path) === key(wanted));
      if (!project) throw new Error(`missing project ${wanted}`);
      const tasks = await window.nest!.invoke('tasks.list', { projectId: project.id });
      if (!tasks.ok) throw new Error(tasks.error.message);
      return tasks.data.map((task) => ({
        id: task.id,
        kind: task.kind,
        workspacePath: task.workspacePath,
        title: task.title,
      }));
    },
    longPath(projectPath) ?? projectPath,
  );
}

/** Creates a worktree task through the dialog of one project header. */
async function createWorktreeTask(page: Page, projectLabel: string, title: string): Promise<void> {
  const header = page.locator('.ws-group-header').filter({ hasText: projectLabel }).first();
  await header.getByRole('button', { name: 'New task' }).click();
  const dialog = page.locator('.modal');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Title').fill(title);
  await dialog.getByRole('button', { name: 'Create task' }).click();
  await expect(page.locator('[data-testid="workspace-card"]', { hasText: title })).toBeVisible({
    timeout: 60_000,
  });
}

/**
 * A scratch directory whose path is already canonical.
 *
 * Discovery stores the real path of a repository, and a CI runner hands out an
 * 8.3 short name (`C:\Users\RUNNER~1\...`) for its temp directory. Resolving the
 * name here keeps every path this spec builds comparable with what the app
 * writes, instead of comparing a short name with a long one. The `.native` form
 * expands short names; the JavaScript one leaves them alone.
 */
function scratchDirectory(prefix: string): string {
  return realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('imports a composite folder, nests repositories, labels workspaces and survives a restart', async () => {
  test.setTimeout(420_000);
  const root = scratchDirectory('nest-composite-');
  const suite = path.join(root, 'Suite');
  const platform = seedRepo(suite, ['platform']);
  const api = seedRepo(suite, ['platform', 'plugins', 'api']);
  const services = seedRepo(suite, ['services', 'Проект с пробелом']);
  // A linked worktree is not an importable project: discovery must skip it.
  const linkedWorktree = path.join(suite, 'platform-linked');
  git(['worktree', 'add', '-b', 'linked-feature', linkedWorktree], platform);

  let app = await launchNest({ root });
  try {
    let page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });
    // The platform repository is registered before the composite import, so the
    // preview has to mark it as already added instead of duplicating it.
    await stubDirectoryPicker(app, platform);
    await addProjectButton(page).click();
    await expect(page.locator('.ws-group-header', { hasText: 'platform' })).toBeVisible();
    await expect(
      page.locator('[data-testid="workspace-card"]', { hasText: 'platform-linked' }),
    ).toHaveAttribute('data-task-kind', 'worktree');
    await expect(importDialog(page)).toHaveCount(0);

    // --- Preview, before any write ---------------------------------------
    await stubDirectoryPicker(app, suite);
    await addProjectButton(page).click();
    const dialog = importDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('data-mode', 'preview');
    expect(
      normalizeComparablePath(await dialog.locator('.modal-head code').getAttribute('title')),
    ).toBe(normalizeComparablePath(suite));

    const candidate = (relativePath: string) =>
      dialog.locator(`[data-relative-path="${relativePath}"]`);
    await expect(candidate('platform')).toHaveAttribute('data-already-added', 'true');
    await expect(candidate('platform')).toContainText('Already added');
    await expect(candidate('platform/plugins/api')).toHaveCount(0);
    await expect(candidate('services/Проект с пробелом')).toHaveAttribute(
      'data-already-added',
      'false',
    );
    // The linked worktree is pruned from the candidates entirely.
    await expect(candidate('platform-linked')).toHaveCount(0);
    await expect(dialog.locator('.import-projects-list li')).toHaveCount(2);
    // Registered repositories cannot be checked twice.
    await expect(candidate('platform').locator('input[type="checkbox"]')).toBeDisabled();

    // Cancel writes nothing: the same one project, no folder row.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.ws-folder-header')).toHaveCount(0);
    const projectCount = await page.evaluate(async () => {
      const projects = await window.nest!.invoke('projects.list', {});
      if (!projects.ok) throw new Error(projects.error.message);
      return projects.data.length;
    });
    expect(projectCount).toBe(1);

    // --- Confirm the new repository --------------------------------------
    await addProjectButton(page).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Import selected' }).click();
    await expect(dialog).toHaveCount(0, { timeout: 60_000 });
    await expect(page.locator('.toast')).toContainText('imported 1 repository');

    const folderRow = page.locator('.ws-folder-header').filter({ hasText: 'Suite' });
    await expect(folderRow).toBeVisible();
    expect(await rowDepth(folderRow)).toBe(0);
    const platformRow = page.locator('.ws-group-header', { hasText: 'platform' }).first();
    const servicesRow = page
      .locator('.ws-group-header', { hasText: 'services/Проект с пробелом' })
      .first();
    await expect(platformRow).toBeVisible();
    await expect(servicesRow).toBeVisible();
    expect(await rowDepth(platformRow)).toBe(1);
    expect(await rowDepth(servicesRow)).toBe(1);
    // Repository contents were not scanned, so the nested repository was not imported.
    await expect(page.locator('.ws-group-header', { hasText: 'plugins/api' })).toHaveCount(0);
    // Hovering a repository row exposes its absolute path.
    expect(normalizeComparablePath(await platformRow.getAttribute('title'))).toBe(
      normalizeComparablePath(platform),
    );
    expect(normalizeComparablePath(await folderRow.getAttribute('title'))).toBe(
      normalizeComparablePath(suite),
    );

    // --- A nested repository added on its own lands under its parent ------
    await stubDirectoryPicker(app, api);
    await addProjectButton(page).click();
    await expect(importDialog(page)).toHaveCount(0);
    const nestedRow = page.locator('.ws-group-header', { hasText: 'plugins/api' }).first();
    await expect(nestedRow).toBeVisible({ timeout: 60_000 });
    expect(await rowDepth(nestedRow)).toBe(2);
    // Both nested and top-level repositories are listed exactly once.
    await expect(page.locator('.ws-group-header', { hasText: 'plugins/api' })).toHaveCount(1);
    await expect(page.locator('.ws-group-header', { hasText: 'platform' })).toHaveCount(1);

    // --- Explicit workspace type labels ----------------------------------
    // A checkout card is a branch plus a `checkout` tag: the old kind badges are
    // gone, so the card itself carries the kind in `data-task-kind`.
    const platformTasks = await tasksOfProject(page, platform);
    const platformCheckout = platformTasks.find((task) => task.kind === 'checkout');
    if (!platformCheckout) throw new Error('platform has no checkout task');
    const checkoutCard = page.locator(
      `[data-testid="workspace-card"][data-task-kind="checkout"][data-task-id="${platformCheckout.id}"]`,
    );
    await expect(checkoutCard).toBeVisible();
    await expect(checkoutCard).toHaveClass(/\bws-card-checkout\b/);
    await expect(checkoutCard.locator('.ws-checkout-branch')).toHaveText('main');
    await expect(checkoutCard.locator('.ws-checkout-tag')).toHaveText('checkout');
    await expect(checkoutCard.locator('[class*="task-kind-"]')).toHaveCount(0);

    await createWorktreeTask(page, 'platform', 'Platform feature');
    const worktreeCard = page.locator('[data-testid="workspace-card"]', {
      hasText: 'Platform feature',
    });
    await expect(worktreeCard).toHaveAttribute('data-task-kind', 'worktree');
    await expect(worktreeCard).toHaveClass(/\bws-card\b/);
    await expect(worktreeCard.locator('[class*="task-kind-"]')).toHaveCount(0);

    // Group headers name their kind in `data-group-kind`.
    await expect(platformRow).toHaveAttribute('data-group-kind', 'project');
    await expect(folderRow).toHaveAttribute('data-group-kind', 'folder');

    // --- Alternate views keep the qualified repository label --------------
    await worktreeCard.click({ button: 'right' });
    await page.getByRole('menuitemcheckbox', { name: 'Pin' }).click();
    const pinnedHeader = page.locator('.ws-group-header', { hasText: 'Pinned' });
    await expect(pinnedHeader).toBeVisible();
    const pinnedCard = page.locator('[data-testid="workspace-card"]', {
      hasText: 'Platform feature',
    });
    await expect(pinnedCard.locator('.ws-project-prefix')).toContainText('platform');
    expect(
      normalizeComparablePath(await pinnedCard.locator('.ws-project-prefix').getAttribute('title')),
    ).toBe(normalizeComparablePath(platform));

    await page.getByRole('button', { name: 'Workspace options' }).click();
    const options = page.locator('.sidebar-options-popover');
    await options.getByRole('radio', { name: 'Status', exact: true }).check();
    await expect(
      page.locator('.ws-group-header', { hasText: 'In progress' }).first(),
    ).toBeVisible();
    await expect(
      page
        .locator('[data-testid="workspace-card"]', { hasText: 'Platform feature' })
        .locator('.ws-project-prefix'),
    ).toContainText('platform');

    await options.getByRole('radio', { name: 'None', exact: true }).check();
    await expect(
      page
        .locator('[data-testid="workspace-card"]', { hasText: 'Platform feature' })
        .locator('.ws-project-prefix'),
    ).toContainText('platform');
    await options.getByRole('radio', { name: 'Project', exact: true }).check();
    await page.keyboard.press('Escape');

    // Unpin so the visible tree starts at the folder row again.
    await page
      .locator('[data-testid="workspace-card"]', { hasText: 'Platform feature' })
      .click({ button: 'right' });
    await page.getByRole('menuitemcheckbox', { name: 'Unpin' }).click();
    await expect(page.locator('.ws-group-header', { hasText: 'Pinned' })).toHaveCount(0);

    // --- Search by relative path opens collapsed ancestors ----------------
    await folderRow.click();
    await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
    const search = page.getByLabel('Search workspaces');
    await search.fill('plugins/api');
    await expect(
      page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]'),
    ).toHaveCount(1);
    await expect(
      page.locator('.ws-group-header', { hasText: 'plugins/api' }).first(),
    ).toBeVisible();
    await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
    await search.fill('');
    // Clearing the search restores the collapse the user asked for; the walk
    // below starts from an expanded folder.
    await expect.poll(async () => folderRow.getAttribute('aria-expanded')).toBe('false');
    await folderRow.click();
    await expect(folderRow).toHaveAttribute('aria-expanded', 'true');

    // --- Keyboard navigation at a narrow width ---------------------------
    await narrowSidebar(page);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);

    await page.locator('[data-testid="workspace-card"]', { hasText: 'Platform feature' }).click();
    await page.locator('.sidebar-scroll').focus();
    const folderKey = await rowKeyOf(folderRow);
    const platformKey = await rowKeyOf(platformRow);
    expect(folderKey).toBeTruthy();
    expect(platformKey).toBeTruthy();

    await page.keyboard.press('Home');
    await expect.poll(() => focusedRowKey(page)).toBe(folderKey);

    await page.keyboard.press('ArrowRight');
    await expect.poll(() => focusedRowKey(page)).toBe(platformKey);

    await page.keyboard.press('ArrowRight');
    await expect
      .poll(async () => (await focusedRowKey(page))?.startsWith('card:') ?? false)
      .toBe(true);

    // ArrowLeft walks back up the tree and collapses on a second press.
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => focusedRowKey(page)).toBe(platformKey);
    await page.keyboard.press('ArrowLeft');
    await expect(platformRow).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => focusedRowKey(page)).toBe(folderKey);

    // Enter toggles a folder row; ArrowDown walks the visible rows.
    await page.keyboard.press('Enter');
    await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Enter');
    await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('ArrowDown');
    await expect.poll(() => focusedRowKey(page)).toBe(platformKey);
    await page.keyboard.press('ArrowUp');
    await expect.poll(() => focusedRowKey(page)).toBe(folderKey);
    // The project is still folded from the ArrowLeft above: unfold it again.
    await platformRow.click();

    // --- Persistence across a full restart -------------------------------
    const expectedRows = await rowSignatures(page);
    expect(expectedRows.length).toBeGreaterThan(0);
    expect(expectedRows.some((row) => row.key.startsWith('folder:'))).toBe(true);

    await app.close();
    app = await launchNest({ root });
    page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await expect(page.locator('.ws-folder-header').filter({ hasText: 'Suite' })).toBeVisible();
    await expect(
      page.locator('.ws-group-header', { hasText: 'plugins/api' }).first(),
    ).toBeVisible();
    await expect(
      page.locator('.ws-group-header', { hasText: 'services/Проект с пробелом' }).first(),
    ).toBeVisible();
    await expect(
      page.locator('[data-testid="workspace-card"]', { hasText: 'Platform feature' }),
    ).toBeVisible();
    expect(await rowSignatures(page)).toEqual(expectedRows);
    expect(existsSync(services)).toBe(true);
    expect(existsSync(linkedWorktree)).toBe(true);
  } finally {
    await app.close().catch(() => {});
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  }
});

test('removes a folder grouping without touching projects, tasks or disk', async () => {
  test.setTimeout(300_000);
  const root = scratchDirectory('nest-composite-remove-');
  const suite = path.join(root, 'Suite');
  const alpha = seedRepo(suite, ['alpha']);

  const app = await launchNest({ root });
  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await addProject(page, alpha);

    // A folder whose only repository is already registered saves the grouping
    // and writes nothing else.
    await stubDirectoryPicker(app, suite);
    await addProjectButton(page).click();
    const dialog = importDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('[data-relative-path="alpha"]')).toHaveAttribute(
      'data-already-added',
      'true',
    );
    await dialog.getByRole('button', { name: 'Save folder' }).click();
    await expect(dialog).toHaveCount(0, { timeout: 60_000 });

    const folderRow = page.locator('.ws-folder-header').filter({ hasText: 'Suite' });
    await expect(folderRow).toBeVisible();
    const alphaRow = page.locator('.ws-group-header', { hasText: 'alpha' }).first();
    expect(await rowDepth(alphaRow)).toBe(1);

    await createWorktreeTask(page, 'alpha', 'Alpha feature');
    const tasksBefore = await tasksOfProject(page, alpha);
    const mainTask = tasksBefore.find((task) => task.kind === 'checkout');
    const worktreeTask = tasksBefore.find((task) => task.kind === 'worktree');
    if (!mainTask || !worktreeTask) throw new Error('expected a checkout and a worktree task');

    // Open both workspaces from the tree before the grouping goes away.
    const mainCard = page.locator(`[data-testid="workspace-card"][data-task-id="${mainTask.id}"]`);
    await mainCard.click();
    await expect(mainCard).toHaveAttribute('aria-selected', 'true');
    const worktreeCard = page.locator(
      `[data-testid="workspace-card"][data-task-id="${worktreeTask.id}"]`,
    );
    await worktreeCard.click();
    await expect(worktreeCard).toHaveAttribute('aria-selected', 'true');

    // The folder menu offers Copy path and Remove grouping only.
    await folderRow.click({ button: 'right' });
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: /Copy path/ }).click();

    await folderRow.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Remove grouping' }).click();
    await expect(folderRow).toHaveCount(0, { timeout: 30_000 });
    await expect(page.locator('.toast')).toContainText('Removed folder grouping');

    // Projects, tasks and the folders on disk are all still there.
    await expect(page.locator('.ws-group-header', { hasText: 'alpha' }).first()).toBeVisible();
    await expect(
      page.locator('.ws-group-header', { hasText: 'alpha' }).first(),
    ).not.toHaveAttribute('aria-expanded', 'false');
    expect(
      await page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]').count(),
    ).toBeGreaterThan(0);
    await expect(
      page.locator('[data-testid="workspace-card"]', { hasText: 'Alpha feature' }),
    ).toBeVisible();

    const tasksAfter = await tasksOfProject(page, alpha);
    expect(tasksAfter.map((task) => task.id).sort()).toEqual(
      tasksBefore.map((task) => task.id).sort(),
    );
    expect(existsSync(alpha)).toBe(true);
    expect(existsSync(worktreeTask.workspacePath)).toBe(true);
    expect(
      await page.evaluate(async () => {
        const roots = await window.nest!.invoke('projects.listRoots', {});
        if (!roots.ok) throw new Error(roots.error.message);
        return roots.data.length;
      }),
    ).toBe(0);
  } finally {
    await app.close().catch(() => {});
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  }
});
