import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import {
  addProject,
  centerTab,
  commit,
  git,
  launchNest,
  removeTempRoot,
  runPaletteCommand,
} from './helpers';

/**
 * The two Diff panel features that only exist in the working diff: a note on a
 * whole file (opened from its header, drawn under it, labelled `path (file)`)
 * and undo — of one file and of every change of the comparison. The fixture has
 * two modified files and one untracked file, so `Undo all` has tracked paths to
 * restore and an untracked path to delete.
 */
let tempRoot = '';
let repoPath = '';
let app: ElectronApplication | null = null;

function write(name: string, content: string): void {
  writeFileSync(path.join(repoPath, name), content, 'utf8');
}

function read(name: string): string {
  // `core.autocrlf` may check a restored file out with CRLF; the fixture only
  // cares about the text, not the line ending git chose.
  return readFileSync(path.join(repoPath, name), 'utf8').replace(/\r\n/g, '\n');
}

test.beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-diff-notes-undo-'));
  repoPath = path.join(tempRoot, 'repo');
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  write('alpha.ts', 'export const alpha = 1;\n');
  write('beta.ts', 'export const beta = 1;\n');
  git(['add', '.'], repoPath);
  commit(repoPath, 'init');

  write('alpha.ts', 'export const alpha = 2;\n');
  write('beta.ts', 'export const beta = 2;\n');
  write('scratch.txt', 'not tracked yet\n');
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  await removeTempRoot(tempRoot);
});

test('adds a note on a whole file, then undoes one file and the whole comparison', async () => {
  app = await launchNest({ root: tempRoot });
  const page = await app.firstWindow();
  await addProject(page, repoPath);

  await runPaletteCommand(page, 'show diff');
  await expect(centerTab(page, 'diff')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.diff-file-head .diff-path', { hasText: 'alpha.ts' })).toHaveCount(1);
  await expect(page.locator('.diff-file-head .diff-path', { hasText: 'beta.ts' })).toHaveCount(1);

  // A note on the whole file starts from the header, not from a line.
  await page.locator('[data-testid="diff-file-note"][data-path="alpha.ts"]').click();
  const composer = page.getByTestId('diff-file-composer');
  await expect(composer).toBeVisible();
  await expect(composer.locator('.comment-composer-head')).toHaveText('alpha.ts (file)');
  await composer.locator('textarea').fill('the whole module needs a second look');
  const addComment = page.getByRole('button', { name: 'Add comment' });
  await expect(addComment).toBeEnabled();
  // The composer unmounts once the note is stored; a plain click would retry
  // against a button that is gone.
  await addComment.dispatchEvent('click');

  const thread = page.locator('.comment-thread');
  await expect(thread).toHaveCount(1);
  await expect(thread.locator('.comment-anchor')).toHaveText('alpha.ts (file)');
  await expect(thread).toContainText('the whole module needs a second look');

  // The drawer lists it as a file note, never as a line.
  await page.getByTestId('diff-notes-toggle').click();
  const card = page.getByTestId('notes-card');
  await expect(card).toHaveCount(1);
  await expect(card.locator('.notes-card-anchor')).toHaveText('Whole file');
  await page.getByTestId('notes-drawer-close').click();

  // Undo of one file: the confirmation names the file and the side.
  await page.locator('[data-testid="diff-file-undo"][data-path="alpha.ts"]').click();
  const confirm = page.getByTestId('confirm-action');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('Undo unstaged changes in alpha.ts?');
  await page.getByTestId('confirm-accept').click();

  await expect.poll(() => read('alpha.ts')).toBe('export const alpha = 1;\n');
  await expect(page.locator('.diff-file-head .diff-path', { hasText: 'alpha.ts' })).toHaveCount(0);
  // Only this file went back: the other change and the untracked file are there.
  expect(read('beta.ts')).toBe('export const beta = 2;\n');
  expect(existsSync(path.join(repoPath, 'scratch.txt'))).toBe(true);

  // Undo of the whole comparison: tracked files return to HEAD, untracked go.
  await page.locator('[data-testid="diff-undo-all"]').click();
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('Undo all uncommitted changes?');
  await expect(confirm).toContainText('untracked file is deleted from disk');
  await page.getByTestId('confirm-accept').click();

  await expect.poll(() => git(['status', '--porcelain'], repoPath)).toBe('');
  expect(read('beta.ts')).toBe('export const beta = 1;\n');
  expect(existsSync(path.join(repoPath, 'scratch.txt'))).toBe(false);
});
