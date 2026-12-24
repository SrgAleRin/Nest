import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import { addProject, commit, git, launchNest, openRightPanel, removeTempRoot } from './helpers';

/**
 * End-to-end and visual verification of the center `Branch Diff` tab:
 * - launches from `Source Control` (`Branch diff` button),
 * - combines branch commits with staged/unstaged/untracked changes,
 * - ignores the current branch's own push upstream when picking the default base,
 * - warns when `origin/<base>` moved ahead and offers one-click comparison switch,
 * - renders the `FileTree`, `CodeMirrorDiffEditor` (collapsed context + word diff),
 *   commit scope switching, file filtering, `Search changes`, tree collapsing,
 *   `Ask Agent` dialog, and `Escape` closing back to the terminal.
 */

interface Fixture {
  root: string;
  repo: string;
  projectId: string;
  app: ElectronApplication;
  page: Page;
}

const fixtures: string[] = [];

function seedBranchDiffRepo(root: string): string {
  const bare = path.join(root, 'remote.git');
  mkdirSync(bare, { recursive: true });
  git(['init', '--bare', '-b', 'main'], bare);

  const repo = path.join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Nest'], repo);
  git(['config', 'user.email', 'nest@example.com'], repo);
  git(['remote', 'add', 'origin', bare], repo);

  mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
  mkdirSync(path.join(repo, 'src', 'ui'), { recursive: true });

  // Build a file long enough so CodeMirrorDiffEditor collapses unchanged context (`^`/`v`).
  const baseLines = [
    'export interface ScripterOptions {',
    '  partitioned: boolean;',
    '  storageLocation?: string;',
    '}',
    '',
    ...Array.from({ length: 22 }, (_, i) => `const padding_${i + 1} = ${i + 1};`),
    '',
    'export function formatIndices(indices: string[]): string {',
    "  return indices.filter((x) => x.length > 0).join(', ');",
    '}',
    '',
    ...Array.from({ length: 18 }, (_, i) => `const tail_${i + 1} = ${i + 1};`),
    '',
  ];
  writeFileSync(path.join(repo, 'src', 'core', 'scripter.ts'), baseLines.join('\n'), 'utf8');
  writeFileSync(
    path.join(repo, 'src', 'core', 'legacy.ts'),
    'export const legacyFlag = true;\n',
    'utf8',
  );
  writeFileSync(path.join(repo, 'README.md'), '# Branch Diff Fixture\n', 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'chore: initial main');
  git(['push', '-u', 'origin', 'main'], repo);

  // Create feature branch from main and push it so it has its own upstream.
  git(['switch', '-c', 'feature/pr-diff'], repo);

  // Commit 1: modify scripter.ts
  const updatedLines = [...baseLines];
  const targetIdx = updatedLines.findIndex((line) => line.includes('return indices.filter'));
  updatedLines.splice(
    targetIdx,
    1,
    '  const cleaned = indices.map((item) => item.trim()).filter((item) => item.length > 0);',
    "  return cleaned.sort().join(' | ');",
  );
  writeFileSync(path.join(repo, 'src', 'core', 'scripter.ts'), updatedLines.join('\n'), 'utf8');
  git(['add', 'src/core/scripter.ts'], repo);
  commit(repo, 'feat: sort and normalize formatted indices');

  // Commit 2: rename legacy.ts -> modern.ts and add ui/summary.ts
  git(['mv', 'src/core/legacy.ts', 'src/core/modern.ts'], repo);
  writeFileSync(
    path.join(repo, 'src', 'ui', 'summary.ts'),
    'export function renderSummary(count: number): string {\n  return `${count} files`;\n}\n',
    'utf8',
  );
  git(['add', '.'], repo);
  commit(repo, 'refactor: rename legacy module and add summary');
  git(['push', '-u', 'origin', 'feature/pr-diff'], repo);

  // Advance origin/main from a separate clone so local `main` falls 1 commit behind `origin/main`.
  const other = path.join(root, 'other');
  git(['clone', bare, other], root);
  git(['config', 'user.name', 'Teammate'], other);
  git(['config', 'user.email', 'team@example.com'], other);
  writeFileSync(path.join(other, 'UPSTREAM.md'), 'Updated on origin/main\n', 'utf8');
  git(['add', 'UPSTREAM.md'], other);
  commit(other, 'docs: update upstream main');
  git(['push', 'origin', 'main'], other);

  // Fetch in the main repo so origin/main is ahead of local main, while staying on feature/pr-diff.
  git(['fetch', 'origin'], repo);

  // Add uncommitted changes in working tree: staged modification + untracked file.
  writeFileSync(
    path.join(repo, 'src', 'ui', 'summary.ts'),
    'export function renderSummary(count: number): string {\n  return `${count} changed files`;\n}\n',
    'utf8',
  );
  git(['add', 'src/ui/summary.ts'], repo);
  writeFileSync(
    path.join(repo, 'src', 'ui', 'draft-note.ts'),
    'export const draftBannerToken = "NEEDLE_UNTRACKED_TOKEN";\n',
    'utf8',
  );

  return repo;
}

async function openFixture(): Promise<Fixture> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-branch-diff-e2e-'));
  fixtures.push(root);
  const repo = seedBranchDiffRepo(root);
  const app = await launchNest({ root });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });
  const projectId = await addProject(page, repo);
  await openRightPanel(page);
  await expect(page.locator('[data-testid="source-control-panel"]')).toBeVisible({
    timeout: 30_000,
  });
  return { root, repo, projectId, app, page };
}

test.afterAll(async () => {
  for (const root of fixtures) {
    try {
      await removeTempRoot(root);
    } catch {
      // Windows handle teardown best effort
    }
  }
});

test('opens Branch Diff from Source Control, reviews branch+uncommitted work, warns on stale origin, and supports Ask Agent', async () => {
  const fixture = await openFixture();
  const { page, projectId } = fixture;

  try {
    // Source Control workbench bar now has `Branch diff` instead of `Open diff`.
    const branchDiffBtn = page.getByTestId('sc-open-branch-diff');
    await expect(branchDiffBtn).toBeVisible();
    await expect(branchDiffBtn).toHaveText(/Branch diff/);
    await branchDiffBtn.click();

    const tab = page.getByTestId('center-branch-diff-tab');
    const layer = page.getByTestId('center-branch-diff-layer');
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(layer).toBeVisible();

    // Wait for summary and tree to populate.
    const scopeSelect = page.getByTestId('branch-diff-scope');
    await expect(scopeSelect).toContainText('All branch changes (2 commits, 2 uncommitted)', {
      timeout: 15_000,
    });

    // Checkout ignores its own push upstream (`origin/feature/pr-diff`) and defaults to project base `origin/main`.
    const baseInput = layer.locator('.compare-ref-input');
    await expect(baseInput).toHaveValue('origin/main');

    // Tree lists committed + renamed + staged + untracked files.
    const tree = page.getByTestId('branch-diff-tree');
    await expect(tree).toContainText('scripter.ts');
    await expect(tree).toContainText('modern.ts');
    await expect(tree).toContainText('summary.ts');
    await expect(tree).toContainText('draft-note.ts');
    await expect(page.getByTestId('branch-diff-uncommitted')).toHaveCount(2);

    // Switch Base picker to local `main` -> stale origin banner appears (`origin/main updated (+1)`).
    await baseInput.click();
    await layer.locator('.compare-ref-option', { hasText: /^mainlocal$/ }).click();
    const remoteNote = page.getByTestId('branch-diff-remote-note');
    await expect(remoteNote).toBeVisible({ timeout: 10_000 });
    await expect(remoteNote).toContainText('origin/main updated (+1)');
    await expect(page.getByTestId('branch-diff-switch-base')).toHaveText(
      'Compare with origin/main',
    );

    // Select scripter.ts and verify CodeMirrorDiffEditor renders diff chunks + collapsed context button.
    await tree.locator('button.branch-diff-row[data-file-path="src/core/scripter.ts"]').click();
    await expect(page.getByTestId('branch-diff-status')).toHaveText('MODIFIED');
    const editor = layer.locator('.cm-editor');
    await expect(editor).toBeVisible({ timeout: 15_000 });
    await expect(editor).toContainText('const cleaned = indices.map');
    // `@codemirror/merge` collapses unchanged lines with a clickable button.
    await expect(editor.locator('.cm-collapsedLines').first()).toBeVisible();

    // Filter file tree and clear with Escape without closing the tab.
    const filterInput = page.getByTestId('branch-diff-filter');
    await filterInput.fill('modern');
    await expect(tree).toContainText('modern.ts');
    await expect(tree).not.toContainText('scripter.ts');
    await filterInput.press('Escape');
    await expect(filterInput).toHaveValue('');
    await expect(tree).toContainText('scripter.ts');
    await expect(tab).toHaveAttribute('aria-selected', 'true');

    // Search changes across the whole branch diff (including untracked files).
    await page.getByTestId('branch-diff-search-toggle').click();
    const searchInput = page.getByTestId('branch-diff-search-input');
    await searchInput.fill('NEEDLE_UNTRACKED_TOKEN');
    await searchInput.press('Enter');
    const matchRow = page.getByTestId('branch-diff-search-match').first();
    await expect(matchRow).toBeVisible({ timeout: 10_000 });
    await expect(matchRow).toContainText('src/ui/draft-note.ts:1');
    await matchRow.click();
    await expect(page.getByTestId('branch-diff-file-header')).toContainText('draft-note.ts');
    await expect(editor).toContainText('NEEDLE_UNTRACKED_TOKEN');

    // Switch base via one-click stale origin button -> notice clears!
    await page.getByTestId('branch-diff-switch-base').click();
    await expect(remoteNote).toHaveCount(0);
    await expect(baseInput).toHaveValue('origin/main');
    await expect(scopeSelect).toContainText('feat: sort', { timeout: 10_000 });

    // Find base asks git to resolve the base again without breaking the view.
    await page.getByTestId('branch-diff-find-base').click();
    await expect(baseInput).toHaveValue('origin/main', { timeout: 15_000 });

    // A review note can be written on a line of the branch diff and sent to an
    // agent through the same composer as the working diff.
    const commentButton = layer
      .locator('.cm-comment-add-btn[aria-label="Comment on new line 1"]')
      .first();
    await commentButton.hover();
    await commentButton.click();
    await expect(layer.locator('.comment-composer-head')).toContainText(':1');
    await layer.locator('.comment-composer textarea').fill('Check the branch note');
    const addComment = page.getByRole('button', { name: 'Add comment' });
    await expect(addComment).toBeEnabled();
    await addComment.dispatchEvent('click');
    const thread = layer.locator('.comment-thread');
    await expect(thread).toContainText('Check the branch note');
    await expect(thread.locator('.comment-anchor')).not.toBeEmpty();
    await thread.locator('button[title^="Send to"]').click();
    const noteDialog = page.locator('[role="dialog"]');
    await expect(noteDialog).toBeVisible();
    await expect
      .poll(() => noteDialog.getByTestId('ask-agent-preview').inputValue())
      .toContain('Check the branch note');
    await noteDialog.getByRole('button', { name: 'Close' }).click();
    await expect(noteDialog).toHaveCount(0);

    // The Notes button opens the drawer that manages the saved branch notes.
    const notesToggle = page.getByTestId('branch-diff-notes-toggle');
    await expect(notesToggle).toContainText('Notes (1)');
    await notesToggle.click();
    const notesDrawer = page.getByTestId('notes-drawer');
    await expect(notesDrawer).toBeVisible();
    await expect(notesDrawer).toContainText('Check the branch note');
    await notesDrawer.getByTestId('notes-drawer-close').click();
    await expect(notesDrawer).toHaveCount(0);

    // Switch scope to a specific commit, then back to All branch changes.
    const commitOptions = await scopeSelect.locator('option').allInnerTexts();
    const firstCommitIndex = commitOptions.findIndex((text) => text.includes('feat: sort'));
    expect(firstCommitIndex).toBeGreaterThan(0);
    await scopeSelect.selectOption({ index: firstCommitIndex });
    await expect(tree).toContainText('scripter.ts');
    await expect(tree).not.toContainText('draft-note.ts');
    await scopeSelect.selectOption('');
    await expect(tree).toContainText('draft-note.ts');

    // Collapse & expand the left file tree.
    await expect(editor).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('branch-diff-tree-toggle').click();
    await expect(page.getByTestId('branch-diff-sidebar')).toHaveCount(0);
    await page.getByTestId('branch-diff-tree-toggle').click();
    await expect(page.getByTestId('branch-diff-sidebar')).toBeVisible();

    // Ask Agent opens dialog with branch-diff context and closes cleanly on Close.
    await page.getByTestId('branch-diff-ask').click();
    const dialog = page.locator('[role="dialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('origin/main');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);

    // Escape while focused inside the read-only CodeMirror diff closes the Branch Diff tab.
    await editor.locator('.cm-content').click();
    await page.keyboard.press('Escape');
    await expect(tab).toHaveCount(0);
    await expect(page.getByTestId('center-terminal-layer')).toBeVisible();

    // Create a worktree task branched explicitly from local `main` -> defaults to `main` and shows stale origin immediately.
    const created = await page.evaluate(async (pid) => {
      return window.nest.invoke('tasks.create', {
        projectId: pid,
        title: 'Local Base Worktree',
        baseRef: 'main',
        operationId: 'e2e-branch-diff-local-base',
      });
    }, projectId);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await openRightPanel(page);
    await page.locator(`[data-testid="workspace-card"][data-task-id="${created.data.id}"]`).click();
    await page.getByTestId('sc-open-branch-diff').click();
    await expect(layer.locator('.compare-ref-input')).toHaveValue('main', { timeout: 15_000 });
    await expect(page.getByTestId('branch-diff-remote-note')).toContainText(
      'origin/main updated (+1)',
    );
  } finally {
    await fixture.app.close().catch(() => {});
  }
});
