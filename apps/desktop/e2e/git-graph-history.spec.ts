import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import { addProject, centerTab, git, launchNest, openPanelMenu } from './helpers';

/**
 * The graph's historical diff end to end.
 *
 * The fixture carries a root commit, a merge, a rename, a binary file, a large
 * patch and enough empty commits to paginate the 300-row log page. The spec
 * reads them through the inspector: the inspector lists files without loading
 * patches, a file row opens the read-only `Diff` tab, `Back to graph` returns
 * to the same row with the same filter and the same loaded page, and the same
 * holds across a task switch. Every step is a read, so `git status` is clean
 * before and after.
 */
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-git-graph-history-'));
const repoPath = path.join(tempRoot, 'graph-history-repo');
const LARGE_LINES = 1200;
const EMPTY_COMMITS = 300;

let app: ElectronApplication | null = null;
let rootHash = '';
let addFilesHash = '';
let renameHash = '';
let mergeHash = '';

function largeBody(): string {
  const lines: string[] = [];
  for (let index = 1; index <= LARGE_LINES; index += 1) {
    lines.push(`export const line${String(index).padStart(4, '0')} = ${index};`);
  }
  return `${lines.join('\n')}\n`;
}

function write(name: string, content: string): void {
  writeFileSync(path.join(repoPath, name), content, 'utf8');
}

function commitAll(message: string): string {
  git(['add', '-A'], repoPath);
  git(['commit', '-q', '-m', message], repoPath);
  return git(['rev-parse', 'HEAD'], repoPath);
}

test.beforeAll(() => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);

  write('root.txt', 'root\n');
  rootHash = commitAll('root commit');

  write('old.txt', 'rename me\n');
  write('large.txt', largeBody());
  writeFileSync(path.join(repoPath, 'binary.dat'), Buffer.from([0, 1, 2, 3, 4, 5]));
  addFilesHash = commitAll('feat: add files');

  git(['mv', 'old.txt', 'new.txt'], repoPath);
  write('large.txt', `${largeBody()}export const appended = true;\n`);
  writeFileSync(path.join(repoPath, 'binary.dat'), Buffer.from([0, 9, 8, 7, 6, 5]));
  renameHash = commitAll('feat: rename and large');

  git(['switch', '-c', 'feature'], repoPath);
  write('feature.txt', 'feature work\n');
  commitAll('feat: feature file');

  git(['switch', 'main'], repoPath);
  write('main.txt', 'main work\n');
  commitAll('feat: main file');
  git(
    [
      '-c',
      'user.name=Nest',
      '-c',
      'user.email=nest@example.com',
      'merge',
      '--no-ff',
      'feature',
      '-m',
      'merge: feature into main',
    ],
    repoPath,
  );
  mergeHash = git(['rev-parse', 'HEAD'], repoPath);

  for (let index = 0; index < 100; index += 1) {
    write(`bulk-${String(index).padStart(2, '0')}.txt`, 'bulk change\n');
  }
  commitAll('feat: bulk file list');

  // Empty commits are enough to exceed the 300-row page: nothing on disk
  // changes, and the root, the merge and the rename fall into the older page.
  for (let index = 0; index < EMPTY_COMMITS; index += 1) {
    git(['commit', '--allow-empty', '-q', '-m', `chore: page ${index}`], repoPath);
  }
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  try {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    // Windows may keep SQLite or PTY handles briefly after exit.
  }
});

test('reads a historical diff and keeps the graph state', async () => {
  app = await launchNest({ root: tempRoot });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });

  const projectId = await addProject(page, repoPath);
  // A second task of the same project, so the spec can prove that the graph
  // state of task A survives a visit to task B and back.
  await page.evaluate(async (id) => {
    const created = await window.nest!.invoke('tasks.create', {
      projectId: id,
      title: 'Task B',
      operationId: `graph-history-b-${Date.now()}`,
    });
    if (!created.ok) throw new Error(created.error.message);
    return created.data;
  }, projectId);
  await page.reload();
  await page.waitForSelector('.app', { timeout: 60_000 });

  expect(git(['status', '--porcelain'], repoPath)).toBe('');
  expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath)).toBe('main');

  // The checkout card is titled by its branch, so it is selected by task kind.
  const selectCheckoutTask = async (): Promise<void> => {
    await page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]').click();
  };
  const selectTask = async (title: string): Promise<void> => {
    await page.locator('[data-testid="workspace-card"]', { hasText: title }).click();
  };
  await selectCheckoutTask();

  // `History` opens the graph in the center on HEAD; `All branches` reaches the
  // whole fixture.
  await page.locator('#right-tab-source-control').click();
  const menu = await openPanelMenu(page);
  await menu.getByRole('menuitem', { name: 'History' }).click();
  await expect(centerTab(page, 'graph')).toHaveAttribute('aria-selected', 'true');
  await page.locator('[data-testid="graph-scope-all"]').click();
  await expect(page.locator('.graph-commit').first()).toBeVisible({ timeout: 30_000 });
  const filter = page.getByRole('textbox', { name: 'Filter commits' });
  await filter.fill('feat: feature file');
  await expect(page.locator('.graph-commit')).toHaveCount(1);
  await filter.fill('');

  const graphList = page.getByTestId('graph-list');
  const columnHead = graphList.locator('.graph-column-head');
  await expect(columnHead.locator('span')).toHaveText([
    'Branch / Tag',
    'Graph',
    'Message',
    'Author',
    'Date',
  ]);
  const topCommit = await graphList.locator('.graph-commit').first().getAttribute('data-hash');
  const headerTop = (await columnHead.boundingBox())?.y;
  await graphList.evaluate((list) => {
    list.scrollTop = 1000;
  });
  await expect(graphList.locator(`.graph-commit[data-hash="${topCommit}"]`)).toHaveCount(0);
  expect((await columnHead.boundingBox())?.y).toBe(headerTop);
  await graphList.evaluate((list) => {
    list.scrollTop = 0;
  });

  // Pagination: the first page holds 300 rows, `Load older commits` appends the
  // rest and disappears once the whole history is loaded.
  const older = page.locator('[data-testid="graph-load-older"]');
  await expect(older).toBeVisible();
  await app.evaluate(({ ipcMain }) => {
    type Handler = (
      event: Electron.IpcMainInvokeEvent,
      method: string,
      params: { skip?: number },
    ) => unknown;
    const handlers = (ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, Handler> })
      ._invokeHandlers;
    const original = handlers.get('nest:rpc')!;
    let started = false;
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finish = () => {};
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    Object.assign(globalThis, {
      testGraphAppend: {
        started: () => started,
        release: () => {
          release();
          return done;
        },
      },
    });
    ipcMain.removeHandler('nest:rpc');
    ipcMain.handle('nest:rpc', async (event, method: string, params: { skip?: number }) => {
      if (method === 'git.log' && params.skip && !started) {
        started = true;
        await hold;
        try {
          return await original(event, method, params);
        } finally {
          finish();
        }
      }
      return original(event, method, params);
    });
  });
  await older.click();
  await expect
    .poll(() =>
      app!.evaluate(() =>
        (
          globalThis as typeof globalThis & { testGraphAppend: { started(): boolean } }
        ).testGraphAppend.started(),
      ),
    )
    .toBe(true);
  await filter.fill('feat: feature file');
  await expect(page.locator('.graph-commit')).toHaveCount(1);
  await app.evaluate(() =>
    (
      globalThis as typeof globalThis & { testGraphAppend: { release(): Promise<void> } }
    ).testGraphAppend.release(),
  );
  // A renderer-to-main round trip waits for the released reply to be delivered.
  await page.evaluate(() => window.nest.invoke('git.log', { taskId: 'unused', limit: 1 }));
  await expect(page.locator('.graph-commit')).toHaveCount(1);
  await expect(page.locator('.graph-commit .graph-subject')).toHaveText('feat: feature file');
  await filter.fill('');
  await expect(older).toBeVisible();
  await older.click();
  await expect(older).toHaveCount(0, { timeout: 30_000 });

  // `Refresh` reloads the window the reader already has in one go,
  // not just another 300-row page, so `Load older commits` stays gone.
  await page.locator('.graph-panel').getByRole('button', { name: 'Refresh' }).click();
  await expect(page.locator('.graph-commit').first()).toBeVisible({ timeout: 30_000 });
  await expect(older).toHaveCount(0);

  // Filter the history down to the commit with the rename and the large patch.
  const search = page.locator('.graph-search');
  await search.fill('feat: rename');
  const renameRow = page.locator(`.graph-commit[data-hash="${renameHash}"]`);
  await expect(renameRow).toHaveCount(1, { timeout: 30_000 });
  await renameRow.locator('.graph-subject').click();

  const inspector = page.locator('[data-testid="graph-commit-detail"]');
  await expect(inspector.locator('.commit-detail-subject')).toHaveText('feat: rename and large');
  await expect(inspector.getByRole('button', { name: 'Open diff', exact: true })).toBeVisible();
  await expect(inspector.getByRole('heading', { name: /^Files \d+$/ })).toBeVisible();
  // The inspector is compact: it never loads or draws a patch.
  await expect(inspector.locator('.commit-patch')).toHaveCount(0);
  await expect(inspector.locator('.commit-detail .git-file', { hasText: 'new.txt' })).toBeVisible();

  // A file row opens the read-only historical diff in the center.
  await inspector.locator('.commit-detail .git-file', { hasText: 'new.txt' }).click();
  const historyDiff = page.locator('[data-testid="history-diff-panel"]');
  await expect(historyDiff).toBeVisible({ timeout: 20_000 });
  await expect(historyDiff.locator('[data-testid="history-diff-banner"]')).toContainText('new.txt');
  // No working-diff controls: no mode switch and no staging action. The only
  // button a read-only file header carries is the `Open file` shortcut.
  await expect(historyDiff.locator('.diff-modes')).toHaveCount(0);
  await expect(historyDiff.locator('.diff-file-head')).toContainText('Open file');
  await expect(
    historyDiff.locator('.diff-file-head').getByRole('button', { name: /^(Stage|Unstage)$/ }),
  ).toHaveCount(0);

  // `Back to graph` returns to the same row, the same filter and the same page.
  await expect(historyDiff.locator('[data-testid="history-diff-back"]')).toBeVisible();
  await historyDiff.locator('[data-testid="history-diff-back"]').click();
  await expect(page.locator('[data-testid="center-graph-layer"]')).toHaveClass(/is-active/);
  await expect(renameRow).toHaveClass(/selected/);
  await expect(search).toHaveValue('feat: rename');
  await expect(inspector.locator('.commit-detail-subject')).toHaveText('feat: rename and large');

  // The loaded window survived the round trip: clearing the filter shows the
  // cached 300+ rows and still has nothing older to load.
  await search.fill('');
  // The unfiltered page was cached, so clearing the filter restores it without
  // another `git.log`: the panel is not loading and no older page is offered.
  await expect(page.locator('[data-testid="graph-panel"]')).toHaveAttribute(
    'data-loading',
    'false',
  );
  await expect(page.locator('.graph-commit').first()).toBeVisible({ timeout: 30_000 });
  await expect(older).toHaveCount(0);

  // Another filter is another list, so clearing it dropped the selection and the
  // inspector with it. The row is at the bottom of the loaded window, which the
  // virtualized list only draws once it is scrolled there, so the commit is
  // picked again for the rest of the spec.
  await expect(inspector).toHaveCount(0);
  await page.locator('.graph-scroll').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(renameRow).toHaveCount(1, { timeout: 30_000 });
  // The row has to be drawn and still before it can be clicked: scrolling a
  // virtualized list mounts a batch of rows in the same frame.
  await expect(renameRow).toBeVisible({ timeout: 30_000 });
  await renameRow.locator('.graph-subject').click();
  await expect(renameRow).toHaveClass(/selected/);
  await expect(inspector.locator('.commit-detail-subject')).toHaveText('feat: rename and large');

  // Task A -> Task B -> Task A keeps the graph open with its selection. Task B
  // starts on its terminal, as it never opened a graph.
  await selectTask('Task B');
  await expect(page.locator('[data-testid="center-terminal-layer"]')).toHaveClass(/is-active/);
  await selectCheckoutTask();
  await expect(page.locator('[data-testid="center-graph-layer"]')).toHaveClass(/is-active/);
  await expect(centerTab(page, 'graph')).toHaveAttribute('aria-selected', 'true');
  await expect(search).toHaveValue('');
  await expect(older).toHaveCount(0);
  await expect(page.locator('[data-testid="graph-commit-detail"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    page.locator('[data-testid="graph-commit-detail"] .commit-detail-subject'),
  ).toHaveText('feat: rename and large');

  // `Open commit diff` shows every file of the commit; the select navigates
  // from one file to another, and a binary file says so.
  await page.locator('[data-testid="commit-open-diff"]').click();
  await expect(historyDiff).toBeVisible({ timeout: 20_000 });
  const fileSelect = historyDiff.locator('[data-testid="history-diff-file-select"]');
  await expect(fileSelect).toBeVisible();
  await expect(fileSelect.locator('option')).toHaveCount(4);
  await fileSelect.selectOption('binary.dat');
  await expect(historyDiff).toContainText('Binary file');

  // Closing the diff tab returns to the graph, not to the terminal.
  await page.locator('[data-testid="center-diff-tab"] .center-tool-tab-close').click();
  await expect(page.locator('[data-testid="center-graph-layer"]')).toHaveClass(/is-active/);
  await expect(centerTab(page, 'diff')).toHaveCount(0);

  // The merge commit is read against its first parent: only the feature file.
  await search.fill('merge: feature');
  const mergeRow = page.locator(`.graph-commit[data-hash="${mergeHash}"]`);
  await expect(mergeRow).toHaveCount(1, { timeout: 30_000 });
  await mergeRow.locator('.graph-subject').click();
  await expect(inspector.locator('.commit-detail-subject')).toHaveText('merge: feature into main');
  await expect(inspector.locator('.commit-detail .git-file')).toHaveCount(1);
  await expect(inspector.locator('.commit-detail .git-file')).toContainText('feature.txt');

  await search.fill('feat: bulk file list');
  await page
    .locator('.graph-commit .graph-subject')
    .filter({ hasText: 'feat: bulk file list' })
    .click();
  await expect(inspector.getByRole('heading', { name: 'Files 100' })).toBeVisible();
  const fileRows = inspector.getByTestId('commit-file-row');
  await expect(fileRows.filter({ hasText: 'bulk-00.txt' })).toBeVisible();
  expect(await fileRows.count()).toBeLessThan(100);
  await inspector.locator('.graph-inspector').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(fileRows.filter({ hasText: 'bulk-99.txt' })).toBeInViewport();
  await expect(fileRows.filter({ hasText: 'bulk-00.txt' })).toHaveCount(0);

  // A large patch opens in the same read-only view: the 1200-line file is
  // virtualized and its first hunk is drawn.
  await search.fill('feat: add files');
  const addRow = page.locator(`.graph-commit[data-hash="${addFilesHash}"]`);
  await expect(addRow).toHaveCount(1, { timeout: 30_000 });
  await addRow.locator('.graph-subject').click();
  await expect(inspector.locator('.commit-detail-subject')).toHaveText('feat: add files');
  await page.locator('[data-testid="commit-open-diff"]').click();
  await expect(historyDiff).toBeVisible({ timeout: 20_000 });
  await historyDiff.locator('[data-testid="history-diff-file-select"]').selectOption('large.txt');
  await expect(historyDiff).toContainText('line0001');
  await historyDiff.locator('[data-testid="history-diff-back"]').click();
  await expect(page.locator('[data-testid="center-graph-layer"]')).toHaveClass(/is-active/);

  // The root commit has no parent: its patch is read against the empty tree.
  await search.fill('root commit');
  const rootRow = page.locator(`.graph-commit[data-hash="${rootHash}"]`);
  await expect(rootRow).toHaveCount(1, { timeout: 30_000 });
  await rootRow.locator('.graph-subject').click();
  await expect(inspector.locator('.commit-detail-subject')).toHaveText('root commit');
  await inspector.locator('.commit-detail .git-file', { hasText: 'root.txt' }).click();
  await expect(historyDiff).toBeVisible({ timeout: 20_000 });
  await expect(historyDiff.locator('[data-testid="history-diff-banner"]')).toContainText(
    'root.txt',
  );

  // Nothing was checked out and nothing was written by any of the reads.
  expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath)).toBe('main');
  expect(git(['status', '--porcelain'], repoPath)).toBe('');

  await app.close();
  app = null;
});
