import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { _electron as electron, type ElectronApplication } from 'playwright';
import {
  centerTab,
  electronArgs,
  pinWideWindow,
  removeTempRoot,
  runPaletteCommand,
} from './helpers';

/**
 * The diff viewer virtualizes rows, highlights syntax, supports multi-line
 * comments and re-anchors them when the file changes underneath. `big.ts` is
 * rewritten top to bottom (1600 diff lines); `a-small.ts` holds the comment and
 * is edited while the app is running, so the watcher has to refresh it.
 */
const appDir = path.resolve(__dirname, '..');
const FILE_LINES = 800;

let tempRoot = '';
let repoPath = '';
let app: ElectronApplication | null = null;

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

function bigBody(marker: number): string {
  const lines: string[] = [];
  for (let index = 1; index <= FILE_LINES; index += 1) {
    const name = `item${String(index).padStart(4, '0')}`;
    lines.push(`export const ${name} = ${marker};`);
  }
  return `${lines.join('\n')}\n`;
}

function writeSmall(lines: string[]): void {
  const context = Array.from({ length: 12 }, (_, index) => `// context ${index + 1}`);
  writeFileSync(
    path.join(repoPath, 'a-small.ts'),
    `${[...lines, ...context].join('\n')}\n`,
    'utf8',
  );
}

test.beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-diff-'));
  repoPath = path.join(tempRoot, 'diff-repo');
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  writeFileSync(path.join(repoPath, 'big.ts'), bigBody(1), 'utf8');
  writeSmall(['one', 'two', 'three', 'four']);
  git(['add', '.'], repoPath);
  git(
    ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'],
    repoPath,
  );
  writeFileSync(path.join(repoPath, 'big.ts'), bigBody(2), 'utf8');
  writeSmall(['one', 'TWO', 'three', 'four']);
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  await removeTempRoot(tempRoot);
});

test('virtualizes a large diff, keeps comments working and highlights syntax', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  app = await electron.launch({
    args: electronArgs(),
    cwd: appDir,
    env: {
      ...env,
      NEST_USER_DATA: path.join(tempRoot, 'user-data'),
      NEST_DB_PATH: path.join(tempRoot, 'nest.db'),
      NEST_WORKTREES_ROOT: path.join(tempRoot, 'worktrees'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
      NEST_DISABLE_TRAY: '1',
    },
  });

  const page = await app.firstWindow();

  await pinWideWindow(app);
  await page.waitForSelector('.app', { timeout: 60_000 });

  const added = await page.evaluate(
    async (projectPath) => window.nest!.invoke('projects.add', { path: projectPath }),
    repoPath,
  );
  expect(added.ok).toBe(true);

  await page.reload();
  await page.waitForSelector('.app', { timeout: 60_000 });

  // `Show diff` opens the whole working tree as a tab of the center, with no
  // single target and no extra side panel; `a-small.ts` renders in-place with
  // CodeMirror while `big.ts` stays virtualised.
  await runPaletteCommand(page, 'show diff');
  await expect(centerTab(page, 'diff')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-testid="center-diff-layer"]')).toBeVisible();
  await expect(page.locator('.right-subhead-title')).toHaveCount(0);
  await expect(page.locator('.diff-target-bar')).toHaveCount(0);
  await expect(page.locator('.diff-file-editor')).toHaveCount(0);
  await expect(page.locator('.diff-file-head .diff-path').first()).toHaveText('a-small.ts');
  await expect(page.locator('.diff-file-head .diff-path', { hasText: 'big.ts' })).toHaveCount(1);

  // 1600 diff lines must not become 1600 DOM rows.
  await expect(page.locator('.diff-line').first()).toBeVisible({ timeout: 30_000 });
  const listHeight = await page
    .locator('.diff-rows')
    .evaluate((element) => element.getBoundingClientRect().height);
  expect(listHeight).toBeGreaterThan(10_000);
  expect(await page.locator('.diff-line').count()).toBeLessThan(250);

  const previousChange = page.getByRole('button', { name: 'Previous change' });
  const nextChange = page.getByRole('button', { name: 'Next change' });
  await expect(previousChange).toBeDisabled();
  await nextChange.click();
  await expect(nextChange).toBeDisabled();
  await previousChange.click();
  await expect(previousChange).toBeDisabled();

  // A range comment inside the embedded in-place editor: + on line 2, then
  // Shift+click + on line 3. (CodeMirror marks `.cm-gutters` aria-hidden, so
  // the locator addresses the button by its aria-label attribute directly.)
  const line2Btn = page.locator('.cm-comment-add-btn[aria-label="Comment on new line 2"]');
  await line2Btn.hover();
  await line2Btn.click();
  await expect(page.locator('.comment-composer-head')).toContainText('a-small.ts:2');
  const line3Btn = page.locator('.cm-comment-add-btn[aria-label="Comment on new line 3"]');
  await line3Btn.hover();
  await line3Btn.click({ modifiers: ['Shift'] });
  await expect(page.locator('.comment-composer-head')).toContainText('a-small.ts:2-3');

  await page.locator('.comment-composer textarea').fill('range note');
  // The composer unmounts itself once the note is stored. Playwright would read
  // that detach as a failed click and retry against a button that no longer
  // exists, so the click is dispatched without the actionability retry loop and
  // the assertion below proves it landed.
  const addComment = page.getByRole('button', { name: 'Add comment' });
  await expect(addComment).toBeEnabled();
  await addComment.dispatchEvent('click');
  await expect(page.locator('.comment-anchor')).toHaveText('a-small.ts:2-3');
  await expect(page.locator('.comment-thread')).toContainText('range note');

  // Syntax highlighting arrives asynchronously (Shiki in big.ts and CodeMirror in a-small.ts).
  await expect(page.locator('.diff-text span[style*="color"]').first()).toBeVisible({
    timeout: 30_000,
  });
  expect(await page.locator('.diff-text span[style*="color"]').count()).toBeGreaterThan(10);

  // Inserting a line moves the anchored block: the comment follows it.
  writeSmall(['zero', 'one', 'TWO', 'three', 'four']);
  await expect(page.locator('.comment-anchor')).toHaveText('a-small.ts:3-4', {
    timeout: 20_000,
  });

  // Replacing the anchored text makes the comment stale, shown at the file top.
  writeSmall(['zero', 'one', 'CHANGED', 'three', 'four']);
  await expect(page.locator('.comment-stale')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.comment-thread')).toContainText('range note');

  // The change list opens the same file directly in the in-place editor, with
  // no extra side panel.
  await page.locator('#right-tab-source-control').click();
  const smallRow = page.locator(
    '[data-testid="change-row"][data-path="a-small.ts"][data-side="unstaged"]',
  );
  await smallRow.locator('.change-open').click();
  await expect(page.locator('.diff-target-label')).toHaveText('a-small.ts · unstaged side');
  await expect(page.locator('.diff-file-head .diff-path')).toHaveCount(1);
  await expect(page.locator('.diff-file-head .diff-path')).toHaveText('a-small.ts');
  await expect(page.locator('.diff-file-head .diff-path', { hasText: 'big.ts' })).toHaveCount(0);
  await expect(page.locator('.diff-file-editor')).toHaveCount(0);
  const cmContent = page.locator('.diff-cm-editor .cm-content');
  await expect(cmContent).toHaveAttribute('contenteditable', 'true');
  // Collapsed unchanged lines expand on click.
  const collapsed = page.locator('.diff-cm-editor .cm-collapsedLines').first();
  if ((await collapsed.count()) > 0) await collapsed.click();
  await expect(
    page.locator('.diff-cm-editor .cm-line', { hasText: '// context 12' }),
  ).toBeVisible();

  // Escape on the list drops the selection, so the viewer goes back to the
  // whole working tree without leaving the `Diff` tab: one viewer, two ways in.
  await smallRow.locator('.change-open').focus();
  await page.keyboard.press('Escape');
  await expect(smallRow).not.toHaveAttribute('data-selected', 'true');
  await expect(page.locator('.diff-target-bar')).toHaveCount(0);
  await expect(page.locator('.diff-row .diff-file-head .diff-path')).toHaveCount(2);
  await expect(centerTab(page, 'diff')).toHaveAttribute('aria-selected', 'true');

  // Scrolling to the end mounts the last lines and shows the sticky file header.
  await page.locator('.diff-scroll').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(page.locator('.diff-text', { hasText: 'item0800 = 2' })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.locator('.diff-file-head-sticky')).toContainText('big.ts');

  // Re-open `a-small.ts`: edit directly in-place inside CodeMirror, test the
  // Discard prompt + Escape guard, then save with Ctrl+S and verify disk + diff.
  await smallRow.locator('.change-open').click();
  await expect(cmContent).toHaveAttribute('contenteditable', 'true');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Undo chunk reverts `CHANGED` back to `two` in the editor buffer while
  // keeping `zero`; then save and verify `CHANGED` is gone on disk too.
  await page.locator('.diff-cm-editor .cm-merge-revert').nth(1).click();
  await expect(page.locator('.diff-cm-editor .cm-line', { hasText: 'CHANGED' })).toHaveCount(0);
  await expect(page.locator('.diff-cm-status')).toHaveText('Unsaved changes');
  await page.locator('.diff-cm-editor').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.diff-cm-status')).toHaveText('Saved');
  expect(readFileSync(path.join(repoPath, 'a-small.ts'), 'utf8')).not.toContain('CHANGED');

  // Type directly in-place at the start of the file, test Discard -> Escape, then Ctrl+S.
  await page.locator('.diff-cm-editor .cm-line').first().click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.type('manual edit\nanother line\n');
  await expect(page.locator('.diff-cm-status')).toHaveText('Unsaved changes');
  await page
    .locator('.diff-cm-editor')
    .getByRole('button', { name: 'Discard', exact: true })
    .click();
  await expect(page.getByText('Discard unsaved changes?')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Discard unsaved changes?')).toHaveCount(0);
  await expect(centerTab(page, 'diff')).toHaveAttribute('aria-selected', 'true');

  await page.locator('.diff-cm-editor .cm-content').press('Control+s');
  await expect(page.locator('.diff-cm-status')).toHaveText('Saved');
  await expect(
    page.locator('.diff-cm-editor').getByRole('button', { name: 'Save', exact: true }),
  ).toBeDisabled();
  await expect(
    page.locator('.diff-cm-editor .cm-changedLine', { hasText: 'manual edit' }),
  ).toBeVisible();
  await expect(
    page.locator('.diff-cm-editor .cm-changedLine', { hasText: 'another line' }),
  ).toBeVisible();

  // Stage `a-small.ts` and switch to Staged: staged diff stays read-only.
  await page.locator('.diff-panel').getByRole('button', { name: 'Stage', exact: true }).click();
  await page.getByRole('tab', { name: /^Staged/ }).click();
  await expect(page.locator('.diff-add .diff-text', { hasText: 'manual edit' })).toBeVisible();
  await expect(page.locator('.diff-cm-editor')).toHaveCount(0);

  // Sparse changes keep their real file positions, even with collapsed context.
  const sparsePath = path.join(repoPath, 'z-sparse.ts');
  const sparse = Array.from({ length: 1000 }, (_, index) => `// line ${index + 1}`);
  writeFileSync(sparsePath, `${sparse.join('\n')}\n`);
  git(['add', 'z-sparse.ts'], repoPath);
  sparse[249] = '// first edit';
  sparse[749] = '// second edit';
  const workingText = `${sparse.join('\n')}\n`;
  writeFileSync(sparsePath, workingText);
  await page
    .locator(
      '[data-testid="change-row"][data-path="z-sparse.ts"][data-side="unstaged"] .change-open',
    )
    .click();
  const scroller = page.locator('.diff-cm-editor .cm-scroller');
  const first = page.locator('.diff-cm-editor .cm-changedLine', { hasText: '// first edit' });
  const second = page.locator('.diff-cm-editor .cm-changedLine', { hasText: '// second edit' });
  await expect(first).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Previous change' })).toBeDisabled();
  const map = page.getByRole('group', { name: 'Change map' });
  const later = map.getByRole('button', { name: 'Jump to change near line 750' });
  await expect(later).toHaveCount(1);
  expect(
    Math.abs((await later.evaluate((element) => parseFloat(element.style.top))) - 75),
  ).toBeLessThan(1);
  await later.click();
  await expect(second).toBeInViewport();
  // Expand the collapsed region between the two edits so the document overflows
  // vertically, then verify `Refresh` preserves the editor scroll position.
  await page.locator('.diff-cm-editor .cm-collapsedLines').nth(1).click();
  await later.click();
  await expect(second).toBeInViewport();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(second).toBeInViewport();
  expect(await scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  // External change while dirty keeps the user's draft and offers Reload / Overwrite.
  await second.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' (draft)');
  await expect(page.locator('.diff-cm-status')).toHaveText('Unsaved changes');

  sparse[949] = '// edited on disk externally';
  writeFileSync(sparsePath, `${sparse.join('\n')}\n`);
  await expect(page.locator('.diff-cm-banner')).toContainText(
    'The file changed on disk while you had unsaved edits.',
    { timeout: 20_000 },
  );
  await expect(
    page.locator('.diff-cm-editor .cm-line', { hasText: '// second edit (draft)' }),
  ).toBeVisible();

  // Overwrite file saves the draft over the moved file; Reload from disk would drop it.
  await page.getByRole('button', { name: 'Overwrite file' }).click();
  await expect(page.locator('.diff-cm-status')).toHaveText('Saved');
  expect(readFileSync(sparsePath, 'utf8')).toContain('// second edit (draft)');
  expect(readFileSync(sparsePath, 'utf8')).not.toContain('// edited on disk externally');

  await page.locator('.diff-cm-editor .cm-content').press('Control+End');
  await page.keyboard.type('\n// recover staged draft');
  await expect(page.locator('.diff-cm-status')).toHaveText('Unsaved changes');
  git(['add', '--', 'z-sparse.ts'], repoPath);
  const recovery = page.getByRole('region', { name: 'Unsaved drafts' });
  await recovery.getByText('Unsaved draft: z-sparse.ts').click();
  await expect(recovery.getByRole('textbox', { name: 'Draft for z-sparse.ts' })).toHaveValue(
    /recover staged draft/,
  );
  await recovery.getByRole('button', { name: 'Copy draft' }).click();
  expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toContain(
    'recover staged draft',
  );
  expect(readFileSync(sparsePath, 'utf8')).not.toContain('recover staged draft');

  // The toolbar sends all open workspace notes, even from a single-file diff.
  await page.evaluate(async () => {
    const tasks = await window.nest.invoke('tasks.list', {});
    if (!tasks.ok || !tasks.data[0]) throw new Error('Expected a workspace');
    const taskId = tasks.data[0].id;
    for (const [filePath, body, resolved] of [
      ['big.ts', 'note on another file', false],
      ['a-small.ts', 'already resolved note', true],
    ] as const) {
      const note = await window.nest.invoke('comments.create', {
        taskId,
        filePath,
        line: 1,
        side: 'new',
        body,
      });
      if (!note.ok) throw new Error(note.error.message);
      if (resolved) {
        const updated = await window.nest.invoke('comments.update', {
          commentId: note.data.id,
          status: 'resolved',
        });
        if (!updated.ok) throw new Error(updated.error.message);
      }
    }
  });
  await page.locator('.diff-toolbar').getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('button', { name: 'Send all notes (2)', exact: true }).click();
  const dialog = page.getByTestId('ask-agent-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('ask-agent-no-session')).toBeVisible();
  await dialog.getByTestId('ask-agent-copy-prompt').click();
  const batch = await app.evaluate(({ clipboard }) => clipboard.readText());
  expect(batch).toContain('range note');
  expect(batch).toContain('note on another file');
  expect(batch).not.toContain('already resolved note');
  await dialog.getByTestId('ask-agent-cancel').click();
  await expect(dialog).toBeHidden();
});
