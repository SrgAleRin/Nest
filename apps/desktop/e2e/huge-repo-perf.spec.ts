import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import { addProject, launchNest, openPanelMenu, openRightPanel, removeTempRoot } from './helpers';

/**
 * Visual / E2E performance smoke test against a repository with thousands of
 * staged/untracked files: verifies Source Control virtualization, truncation
 * notice, real total count, smooth filtering, Files panel virtualization,
 * whole-tree diff guard, and single-file diff opening.
 */
let tempRoot = '';
let repoPath = '';
let app: ElectronApplication | null = null;

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

test.beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-huge-repo-'));
  repoPath = path.join(tempRoot, 'huge-repo');
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  writeFileSync(path.join(repoPath, 'README.md'), '# huge repo\n', 'utf8');
  git(['add', '.'], repoPath);
  git(
    ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'],
    repoPath,
  );

  // Create 3000 added/staged files across 30 directories (exceeds MAX_STATUS_FILES=2000,
  // MAX_NUMSTAT_FILES=500, MAX_WHOLE_DIFF_FILES=200).
  const dirCount = 30;
  const perDir = 100;
  for (let d = 0; d < dirCount; d += 1) {
    const dir = path.join(repoPath, 'pkg', `mod-${String(d).padStart(2, '0')}`);
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < perDir; f += 1) {
      writeFileSync(
        path.join(dir, `file-${String(f).padStart(3, '0')}.ts`),
        `export const value = ${d * perDir + f};\n`,
        'utf8',
      );
    }
  }
  git(['add', 'pkg'], repoPath);
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  if (tempRoot) {
    try {
      await removeTempRoot(tempRoot);
    } catch {
      // Windows file handle teardown race in Playwright Electron runner
    }
  }
});

test('stays responsive on a 3000-file repo: virtualized tree, exact badge, diff guard & single-file diff', async () => {
  app = await launchNest({ root: tempRoot });
  const page = await app.firstWindow();

  const t0 = Date.now();
  await addProject(page, repoPath);
  await openRightPanel(page);

  // Badge and change count show the exact 3000 count, while the notice explains the 2000 cap.
  await expect(page.locator('[data-testid="change-count"]')).toHaveText('All changes · 3000', {
    timeout: 30_000,
  });
  await expect(page.locator('[data-testid="right-tab-count-source-control"]')).toHaveText('3000');
  const notice = page.locator('[data-testid="status-truncated-note"]');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('Showing first 2000 of 3000 changed files.');
  await expect(notice).toContainText('Line counts are omitted for large change sets.');
  const loadMs = Date.now() - t0;

  // Virtualization proof: even though 2000 files are loaded, only visible rows exist in DOM.
  const domRows = await page.locator('[data-testid="change-row"]').count();
  expect(domRows).toBeGreaterThan(0);
  expect(domRows).toBeLessThan(120);

  const screenshotDir = process.env.NEST_PERF_SCREENSHOT_DIR;
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
  const snap = async (name: string) => {
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, name) });
  };

  // Capture screenshot 1: Source Control virtualized tree with truncation notice.
  await snap('01-source-control-tree.png');

  // Switch to flat list view and verify virtualization stays active.
  await page.locator('.change-view-toggle').click();
  await expect(page.locator('.change-view-toggle.list')).toBeVisible();
  const flatDomRows = await page.locator('[data-testid="change-row"]').count();
  expect(flatDomRows).toBeGreaterThan(0);
  expect(flatDomRows).toBeLessThan(120);

  // Filter responsiveness: typing a filter narrows instantly and updates the count.
  const filterStart = Date.now();
  await page.locator('.change-filter').fill('mod-05/file-042');
  await expect(page.locator('[data-testid="change-count"]')).toHaveText('All changes · 1');
  const filterMs = Date.now() - filterStart;
  expect(filterMs).toBeLessThan(3000);

  // Open single-file diff from filtered row: must render actual patch!
  await page.locator('[data-testid="change-row"] .change-open').first().click();
  await expect(page.locator('[data-testid="center-diff-tab"]')).toBeVisible();
  await expect(page.locator('.diff-panel')).toContainText('export const value = 542;', {
    timeout: 15_000,
  });
  await snap('02-single-file-diff.png');

  // Clear filter and pick "Open diff" from the `⋯` menu (whole-tree diff): must hit diff guard cleanly!
  await page.locator('.change-filter').fill('');
  await expect(page.locator('[data-testid="change-count"]')).toHaveText('All changes · 3000');
  const wholeDiffMenu = await openPanelMenu(page);
  await wholeDiffMenu.getByRole('menuitem', { name: 'Open diff' }).click();
  const diffTruncated = page.locator('[data-testid="diff-truncated"]');
  await expect(diffTruncated).toBeVisible({ timeout: 15_000 });
  await expect(diffTruncated).toContainText('Too many changed files (3000)');
  await snap('03-whole-diff-guard.png');

  // Switch to Files tab and verify FilesPanel tree is virtualized too.
  await page.locator('#right-tab-files').click();
  await expect(page.locator('[data-testid="files-count"]')).toHaveText('3001 files', {
    timeout: 20_000,
  });
  const filesDomRows = await page.locator('.files-row, .tree-dir').count();
  expect(filesDomRows).toBeGreaterThan(0);
  expect(filesDomRows).toBeLessThan(120);
  await snap('04-files-panel-virtualized.png');

  console.log(
    `[HUGE-REPO-PERF] loadMs=${loadMs} filterMs=${filterMs} treeDomRows=${domRows} flatDomRows=${flatDomRows} filesDomRows=${filesDomRows} screenshotsDir=${tempRoot}`,
  );
});
