import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import {
  addProject,
  launchNest,
  openRightPanel,
  removeTempRoot,
  runPaletteCommand,
} from './helpers';

let tempRoot = '';
let repoPath = '';
let app: ElectronApplication | null = null;

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

test.beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-in-file-search-'));
  repoPath = path.join(tempRoot, 'search-repo');
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);

  const previewLines = [
    'const header = "start";',
    ...Array.from({ length: 160 }, (_, index) => `const filler_${index} = ${index};`),
    'const targetNeedle = "first";',
    'const secondNEEDLE = "second";',
  ];
  writeFileSync(path.join(repoPath, 'sample.ts'), `${previewLines.join('\n')}\n`, 'utf8');

  const diffLines = Array.from(
    { length: 420 },
    (_, index) => `export const line_${index} = ${index};`,
  );
  writeFileSync(path.join(repoPath, 'large-diff.ts'), `${diffLines.join('\n')}\n`, 'utf8');

  git(['add', '.'], repoPath);
  git(
    ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'],
    repoPath,
  );

  // Stage a large diff (> 300 hunk lines so it stays in plain-row diff mode).
  const modified = diffLines.map((line, index) =>
    index === 5
      ? `${line} // alphaMatch`
      : index === 350
        ? `${line} // ALPHAMatch`
        : `${line} // v2`,
  );
  writeFileSync(path.join(repoPath, 'large-diff.ts'), `${modified.join('\n')}\n`, 'utf8');
  git(['add', 'large-diff.ts'], repoPath);
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  if (tempRoot) {
    try {
      await removeTempRoot(tempRoot);
    } catch {
      // Windows directory handle release race in Playwright teardown.
    }
  }
});

test('searches inside FilePreviewPanel and plain-row DiffPanel with Ctrl+F, Aa, Next/Prev and Escape', async () => {
  app = await launchNest({ root: tempRoot });
  const page = await app.firstWindow();
  await addProject(page, repoPath);

  // --- 1. FilePreviewPanel search ------------------------------------------
  await openRightPanel(page);
  await page.locator('#right-tab-files').click();
  await page.locator('.files-row', { hasText: 'sample.ts' }).click();
  await expect(page.locator('[data-testid="center-file-tab"]')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.locator('.files-preview')).toBeVisible();

  await page.keyboard.press('Control+f');
  const fileFind = page.getByTestId('file-preview-find');
  await expect(fileFind).toBeVisible();
  const fileInput = page.getByTestId('file-preview-find-input');
  await expect(fileInput).toBeFocused();

  await fileInput.fill('needle');
  await expect(page.getByTestId('file-preview-find-count')).toHaveText('1/2');
  await expect(page.locator('.files-preview .in-file-match-active')).toBeVisible();

  await page.getByTestId('file-preview-find-next').click();
  await expect(page.getByTestId('file-preview-find-count')).toHaveText('2/2');

  await page.getByTestId('file-preview-find-case').click();
  await expect(page.getByTestId('file-preview-find-count')).toHaveText('0/0');
  await fileInput.fill('NEEDLE');
  await expect(page.getByTestId('file-preview-find-count')).toHaveText('1/1');

  // Escape closes the find bar first, keeping the File tab open.
  await page.keyboard.press('Escape');
  await expect(fileFind).toHaveCount(0);
  await expect(page.locator('[data-testid="center-file-tab"]')).toHaveAttribute(
    'aria-selected',
    'true',
  );

  // --- 2. Plain-row DiffPanel search ---------------------------------------
  await runPaletteCommand(page, 'show diff');
  await expect(page.locator('[data-testid="center-diff-tab"]')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.getByRole('tab', { name: /^Staged/ }).click();
  await expect(page.locator('.diff-line').first()).toBeVisible({ timeout: 20_000 });

  await page.keyboard.press('Control+f');
  const diffFind = page.getByTestId('diff-find-bar');
  await expect(diffFind).toBeVisible();
  const diffInput = page.getByTestId('diff-find-input');
  await expect(diffInput).toBeFocused();

  await diffInput.fill('alphamatch');
  await expect(page.getByTestId('diff-find-count')).toHaveText('1/2');
  await expect(page.locator('.diff-scroll .in-file-match-active')).toBeVisible();

  await diffInput.press('Enter');
  await expect(page.getByTestId('diff-find-count')).toHaveText('2/2');

  await page.getByTestId('diff-find-case').click();
  await expect(page.getByTestId('diff-find-count')).toHaveText('0/0');
  await diffInput.fill('ALPHAMatch');
  await expect(page.getByTestId('diff-find-count')).toHaveText('1/1');

  // Escape closes the diff find bar first, keeping the Diff tab open.
  await page.keyboard.press('Escape');
  await expect(diffFind).toHaveCount(0);
  await expect(page.locator('[data-testid="center-diff-tab"]')).toHaveAttribute(
    'aria-selected',
    'true',
  );
});
