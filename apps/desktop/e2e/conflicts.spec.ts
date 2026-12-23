import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import {
  addProject,
  commit,
  git,
  launchNest,
  openRightPanel,
  removeTempRoot,
  startHarness,
} from './helpers';

/**
 * The three ways a conflicted merge is resolved through an agent: one block by
 * hand plus the other block delegated, a whole file delegated by its path only,
 * and every conflicted file of the operation delegated from `Source Control`.
 *
 * The agent edits the working files itself, so nothing comes back into the app:
 * there is no proposal to review and no answer to apply. The witness is Git. A
 * delegation only writes a prompt into a session, so the file keeps its markers
 * and the index keeps its three stages; `Save Result` writes the draft and keeps
 * the path unmerged; `Mark Resolved` is the one action that touches the index.
 * Every step that is supposed to leave disk and index alone asserts it through
 * `readFileSync` and `git ls-files -u` before the next click.
 */

interface Fixture {
  root: string;
  repo: string;
  app: ElectronApplication;
  page: Page;
}

const fixtures: string[] = [];

/** Two conflicts far enough apart for git to keep them as two blocks. */
const TWO_BLOCK_PATH = 'conflict-two.ts';
/** One conflict, delegated as a whole file. */
const WHOLE_FILE_PATH = 'conflict-whole.ts';

function twoBlockBody(alpha: number, beta: number): string {
  return `${[
    '// shared header',
    `export const alpha = ${alpha};`,
    'const fillerOne = 1;',
    'const fillerTwo = 2;',
    'const fillerThree = 3;',
    'const fillerFour = 4;',
    `export const beta = ${beta};`,
    '// shared footer',
  ].join('\n')}\n`;
}

function wholeFileBody(gamma: number): string {
  return `// whole header\nexport const gamma = ${gamma};\n// whole footer\n`;
}

/**
 * A repository on `main` whose merge of `feature` conflicts in both files:
 * `conflict-two.ts` holds two blocks and `conflict-whole.ts` one.
 */
function seedRepo(root: string): string {
  const repo = path.join(root, 'conflicts');
  mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Nest'], repo);
  git(['config', 'user.email', 'nest@example.com'], repo);
  writeFileSync(path.join(repo, 'README.md'), '# conflicts\n', 'utf8');
  writeFileSync(path.join(repo, TWO_BLOCK_PATH), twoBlockBody(0, 0), 'utf8');
  writeFileSync(path.join(repo, WHOLE_FILE_PATH), wholeFileBody(0), 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'base');

  git(['switch', '-c', 'feature'], repo);
  writeFileSync(path.join(repo, TWO_BLOCK_PATH), twoBlockBody(2, 2), 'utf8');
  writeFileSync(path.join(repo, WHOLE_FILE_PATH), wholeFileBody(2), 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'feature side');

  git(['switch', 'main'], repo);
  writeFileSync(path.join(repo, TWO_BLOCK_PATH), twoBlockBody(3, 3), 'utf8');
  writeFileSync(path.join(repo, WHOLE_FILE_PATH), wholeFileBody(3), 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'main side');

  // A real conflicted merge, not a hand-written status line.
  try {
    git(['merge', 'feature'], repo);
  } catch {
    // `git merge` exits non-zero on a conflict, which is the point here.
  }
  return repo;
}

/** The bytes of a working file, so a draft never counts as a write. */
function diskText(repo: string, filePath: string): string {
  return readFileSync(path.join(repo, filePath), 'utf8');
}

/** The unmerged index entries of one path; empty once it is resolved. */
function unmergedEntries(repo: string, filePath: string): string {
  return git(['ls-files', '-u', '--', filePath], repo);
}

async function openConflictFixture(): Promise<Fixture> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-conflicts-'));
  fixtures.push(root);
  const repo = seedRepo(root);
  const app = await launchNest({ root });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });
  await addProject(page, repo);
  await expect(page.locator('[data-testid="source-control-panel"]')).toBeVisible({
    timeout: 30_000,
  });
  // The change list belongs to a task: the checkout of this repository is it.
  await page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]').click();
  return { root, repo, app, page };
}

async function closeFixture(fixture: Fixture | null): Promise<void> {
  await fixture?.app.close().catch(() => {});
  if (fixture) {
    try {
      await removeTempRoot(fixture.root);
    } catch {
      // A locked directory is removed by the end of the run or by hand.
    }
  }
}

test.afterAll(async () => {
  for (const root of fixtures) {
    try {
      await removeTempRoot(root);
    } catch {
      // Left for a later run; never a reason to fail a scenario.
    }
  }
});

/** The row of one unmerged path in the `Conflicts` section. */
function conflictRow(page: Page, filePath: string): Locator {
  return page.locator(
    `[data-testid="changes-conflicts"] [data-testid="change-row"][data-path="${filePath}"]`,
  );
}

/** The single toast the app shows; a later notice replaces an earlier one. */
function toast(page: Page): Locator {
  return page.locator('[data-testid="toast"]');
}

/**
 * Clicks the conflict row and waits for the center editor: the conflict is its
 * own surface, so the unstaged patch must not be what opened, and the change
 * list has to stay where it was.
 */
async function openConflictEditor(page: Page, filePath: string): Promise<void> {
  await conflictRow(page, filePath).locator('.change-open').click();
  await expect(page.locator('[data-testid="center-conflict-layer"]')).toHaveClass(/is-active/, {
    timeout: 30_000,
  });
  await expect(page.locator('[data-testid="conflict-resolve-panel"]')).toBeVisible({
    timeout: 30_000,
  });
  expect(await page.locator('[data-testid="center-diff-layer"]').count()).toBe(0);
  await expect(page.locator('.diff-target-label')).toHaveCount(0);
  await expect(page.locator('[data-testid="changes-conflicts"]')).toBeVisible();
  await expect(conflictRow(page, filePath)).toBeVisible();
}

/** The running agent session the delegation dialog offers. */
async function expectFakeSessionOffered(page: Page): Promise<void> {
  const sessions = page.locator('[data-testid="conflict-delegate-session"]');
  await expect(sessions).toBeVisible({ timeout: 30_000 });
  await expect(sessions.locator('option')).toHaveCount(1);
  await expect(sessions.locator('option').first()).toContainText('Fake harness');
}

/**
 * Sends the open delegation. It is only a prompt: the dialog closes, a toast
 * names the session, and nothing else in the app has changed yet.
 */
async function sendDelegation(page: Page): Promise<void> {
  const dialog = page.locator('[data-testid="conflict-delegate-dialog"]');
  await expect(dialog).toBeVisible();
  const send = dialog.locator('[data-testid="conflict-delegate-send-btn"]');
  await expect(send).toBeEnabled({ timeout: 30_000 });
  await send.click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  await expect(toast(page)).toContainText('Sent conflict resolution task to', {
    timeout: 30_000,
  });
}

test('resolves one block by hand, delegates the other, and keeps the path in Conflicts until Mark Resolved', async () => {
  const fixture = await openConflictFixture();
  const { page, repo } = fixture;
  try {
    await startHarness(page, 'fake');
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
      timeout: 30_000,
    });

    await openRightPanel(page);
    await page.locator('#right-tab-source-control').click();
    await expect(page.locator('#right-tab-source-control')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(conflictRow(page, TWO_BLOCK_PATH)).toBeVisible({ timeout: 30_000 });

    // --- open the conflict, not its patch ---------------------------------
    await openConflictEditor(page, TWO_BLOCK_PATH);
    await expect(page.locator('[data-testid="conflict-operation"]')).toHaveText('merge');
    await expect(page.locator('.conflict-blocks .conflict-block')).toHaveCount(2);
    // The editor has no proposal surface: the agent edits the file itself.
    await expect(page.locator('[data-testid="conflict-proposal-area"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="conflict-proposal-input"]')).toHaveCount(0);
    // F7 / Shift+F7 walk the blocks and move the rail selection with them.
    await expect(page.locator('[data-testid="conflict-block-0"]')).toHaveClass(/is-selected/);
    await page.locator('[data-testid="conflict-block-0"]').focus();
    await page.keyboard.press('F7');
    await expect(page.locator('[data-testid="conflict-block-1"]')).toHaveClass(/is-selected/);
    await page.keyboard.press('Shift+F7');
    await expect(page.locator('[data-testid="conflict-block-0"]')).toHaveClass(/is-selected/);
    const overview = page.locator('[data-testid="conflict-overview"]');
    await expect(overview).toBeVisible();
    const overviewMarks = overview.locator('[data-testid="conflict-overview-mark"]');
    await expect(overviewMarks).toHaveCount(2);
    await overviewMarks.last().click();
    await expect(page.locator('[data-testid="conflict-block-1"]')).toHaveClass(/is-selected/);
    await overviewMarks.first().click();
    await expect(page.locator('[data-testid="conflict-block-0"]')).toHaveClass(/is-selected/);
    const headBefore = git(['rev-parse', 'HEAD'], repo);

    // --- block 0 by hand: Accept Current ---------------------------------
    await page
      .locator('[data-testid="conflict-editor-textarea"] [data-testid="conflict-accept-current"]')
      .first()
      .click();
    const editor = page.locator('[data-testid="conflict-editor-textarea"] .cm-content');
    await expect(page.locator('.conflict-blocks .conflict-block')).toHaveCount(1);
    await expect(editor).toContainText('export const alpha = 3;');
    await expect(editor).toContainText('<<<<<<<');
    // A resolution by hand is still a draft.
    expect(diskText(repo, TWO_BLOCK_PATH)).toContain('<<<<<<<');
    expect(unmergedEntries(repo, TWO_BLOCK_PATH)).not.toBe('');
    // Saving is the next step; staging is not, while markers are left.
    await expect(page.locator('[data-testid="conflict-save-btn"]')).toBeEnabled();
    await expect(page.locator('[data-testid="conflict-mark-resolved-btn"]')).toBeDisabled();

    // --- the remaining block goes to the agent session --------------------
    await page
      .locator(
        '[data-testid="conflict-editor-textarea"] [data-testid="conflict-widget-select"][data-block-id="block-0"]',
      )
      .check();
    await expect(page.locator('[data-testid="conflict-selection-count"]')).toHaveText(
      '1 block selected',
    );
    await page.locator('[data-testid="conflict-ask-selection-btn"]').click();
    const dialog = page.locator('[data-testid="conflict-delegate-dialog"]');
    await expect(dialog).toBeVisible();
    // A brand new agent session is one click away even now that one is open.
    await expect(dialog.locator('[data-testid="conflict-delegate-start-session"]')).toBeVisible();
    await expectFakeSessionOffered(page);
    await dialog
      .locator('[data-testid="conflict-delegate-instruction"]')
      .fill('Take the incoming value and drop the timeout.');
    // The dialog shows exactly what leaves the app: both sides of the block,
    // and the instruction to edit the file on disk instead of git.
    const preview = dialog.locator('[data-testid="conflict-delegate-preview"]');
    await expect(preview).toContainText('export const beta = 3;');
    await expect(preview).toContainText('export const beta = 2;');
    await expect(preview).toContainText('Edit and save the conflicted file(s) directly on disk');
    await expect(preview).toContainText('Do NOT run git add');
    await expect(dialog.locator('[data-testid="conflict-delegate-foot-note"]')).toContainText(
      'edits the file(s) directly on disk',
    );
    await sendDelegation(page);

    // A request is only a prompt: neither the file nor the index has moved.
    expect(diskText(repo, TWO_BLOCK_PATH)).toContain('<<<<<<<');
    expect(unmergedEntries(repo, TWO_BLOCK_PATH)).not.toBe('');

    // --- the last block is finished in the editor -------------------------
    // The Fake harness only echoes the prompt, so the block the agent was
    // asked about is accepted by hand here: the panel has to be able to close
    // a conflict the agent was told about, without waiting for the agent.
    await page
      .locator('[data-testid="conflict-editor-textarea"] [data-testid="conflict-accept-current"]')
      .first()
      .click();
    await expect(page.locator('.conflict-blocks .conflict-block')).toHaveCount(0);
    await expect(editor).not.toContainText('<<<<<<<');
    await expect(editor).toContainText('export const beta = 3;');

    // --- Save Result writes the file and keeps the path unmerged ----------
    await page.locator('[data-testid="conflict-save-btn"]').click();
    await expect(page.locator('[data-testid="conflict-note"]')).toContainText('Saved.', {
      timeout: 30_000,
    });
    const saved = diskText(repo, TWO_BLOCK_PATH);
    expect(saved).not.toContain('<<<<<<<');
    expect(saved).not.toContain('>>>>>>>');
    expect(saved).toContain('export const alpha = 3;');
    expect(saved).toContain('export const beta = 3;');
    // The index is untouched: the path is still a conflict of the task.
    expect(unmergedEntries(repo, TWO_BLOCK_PATH)).not.toBe('');
    await expect(conflictRow(page, TWO_BLOCK_PATH)).toBeVisible();
    await expect(page.locator('[data-testid="conflict-mark-resolved-btn"]')).toBeEnabled({
      timeout: 30_000,
    });
    expect(git(['rev-parse', 'HEAD'], repo)).toBe(headBefore);

    // --- Mark Resolved stages this path and nothing else ------------------
    await page.locator('[data-testid="conflict-mark-resolved-btn"]').click();
    await expect(page.locator('[data-testid="conflict-note"]')).toContainText(
      'added to the index',
      {
        timeout: 30_000,
      },
    );
    await expect.poll(() => unmergedEntries(repo, TWO_BLOCK_PATH), { timeout: 30_000 }).toBe('');
    expect(git(['show', `:${TWO_BLOCK_PATH}`], repo)).toContain('export const beta = 3;');
    // Staging is not a commit, and the row left `Conflicts`.
    expect(git(['rev-parse', 'HEAD'], repo)).toBe(headBefore);
    await expect(conflictRow(page, TWO_BLOCK_PATH)).toHaveCount(0, { timeout: 30_000 });
  } finally {
    await closeFixture(fixture);
  }
});

test('delegates the whole file by its path only, starts a session from the dialog and picks up the agent edit on disk', async () => {
  const fixture = await openConflictFixture();
  const { page, repo } = fixture;
  try {
    // No harness is started here: the task has no session at all, which is the
    // case the dialog's own `Start` button exists for.
    await openRightPanel(page);
    await page.locator('#right-tab-source-control').click();
    await expect(conflictRow(page, WHOLE_FILE_PATH)).toBeVisible({ timeout: 30_000 });
    await openConflictEditor(page, WHOLE_FILE_PATH);
    const editor = page.locator('[data-testid="conflict-editor-textarea"] .cm-content');
    await expect(page.locator('.conflict-blocks .conflict-block')).toHaveCount(1);
    await expect(editor).toContainText('<<<<<<<');

    // --- whole-file delegation sends the path and nothing else ------------
    await page.locator('[data-testid="conflict-ask-file-btn"]').click();
    const dialog = page.locator('[data-testid="conflict-delegate-dialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('[data-testid="conflict-delegate-no-session"]')).toBeVisible();
    await expect(dialog.locator('[data-testid="conflict-delegate-send-btn"]')).toBeDisabled();
    const preview = dialog.locator('[data-testid="conflict-delegate-preview"]');
    await expect(preview).toContainText(WHOLE_FILE_PATH);
    await expect(preview).toContainText('File contents are not included');
    await expect(preview).toContainText('Do NOT run git add');
    // The file body never travels: the agent reads the workspace itself.
    await expect(preview).not.toContainText('export const gamma = 3;');
    await expect(preview).not.toContainText('// whole header');
    await expect(preview).not.toContainText('<<<<<<< HEAD');

    // --- a session started from the dialog becomes the target at once -----
    const harnessPicker = dialog.locator('[data-testid="conflict-delegate-harness-select"]');
    if ((await harnessPicker.count()) > 0) {
      // Pick `fake` explicitly so a machine with real CLIs installed still
      // launches a Fake harness instead of a real agent.
      await harnessPicker.selectOption('fake');
    }
    await dialog.locator('[data-testid="conflict-delegate-start-session"]').click();
    await expectFakeSessionOffered(page);
    await sendDelegation(page);
    expect(diskText(repo, WHOLE_FILE_PATH)).toContain('<<<<<<<');
    expect(unmergedEntries(repo, WHOLE_FILE_PATH)).not.toBe('');

    // --- the agent edits the working file itself --------------------------
    // No markers, no `git add`: exactly what the prompt asks the agent for.
    writeFileSync(path.join(repo, WHOLE_FILE_PATH), wholeFileBody(3), 'utf8');
    // A clean draft follows the file silently, so no banner is raised.
    await expect(page.locator('[data-testid="conflict-external-banner"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="conflict-no-blocks"]')).toBeVisible({
      timeout: 60_000,
    });
    await expect(page.locator('.conflict-blocks-head .section-label')).toHaveText(
      'No conflict markers left',
    );
    await expect(editor).toHaveText(
      /\/\/ whole header\s*export const gamma = 3;\s*\/\/ whole footer/,
    );
    // The index still holds the conflict until the user decides to stage it.
    expect(unmergedEntries(repo, WHOLE_FILE_PATH)).not.toBe('');
    await expect(page.locator('[data-testid="conflict-mark-resolved-btn"]')).toBeEnabled({
      timeout: 30_000,
    });

    // --- Mark Resolved stages the file the agent wrote --------------------
    await page.locator('[data-testid="conflict-mark-resolved-btn"]').click();
    await expect(page.locator('[data-testid="conflict-note"]')).toContainText(
      'added to the index',
      { timeout: 30_000 },
    );
    await expect.poll(() => unmergedEntries(repo, WHOLE_FILE_PATH), { timeout: 30_000 }).toBe('');
    expect(git(['show', `:${WHOLE_FILE_PATH}`], repo)).toContain('export const gamma = 3;');
    await expect(conflictRow(page, WHOLE_FILE_PATH)).toHaveCount(0, { timeout: 30_000 });
  } finally {
    await closeFixture(fixture);
  }
});

test('hands every conflicted file of the merge to an agent from the Source Control header', async () => {
  const fixture = await openConflictFixture();
  const { page, repo } = fixture;
  try {
    await startHarness(page, 'fake');
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
      timeout: 30_000,
    });

    await openRightPanel(page);
    await page.locator('#right-tab-source-control').click();
    await expect(conflictRow(page, TWO_BLOCK_PATH)).toBeVisible({ timeout: 30_000 });
    await expect(conflictRow(page, WHOLE_FILE_PATH)).toBeVisible({ timeout: 30_000 });

    // --- both ways to hand the whole operation over -----------------------
    const sequenceButton = page.locator(
      '[data-testid="sequence-banner"] [data-testid="sequence-resolve-all-agent"]',
    );
    const conflictsButton = page.locator(
      '[data-testid="changes-conflicts"] [data-testid="conflicts-resolve-all-agent"]',
    );
    await expect(sequenceButton).toBeVisible({ timeout: 30_000 });
    await expect(conflictsButton).toBeVisible({ timeout: 30_000 });

    await sequenceButton.click();
    const dialog = page.locator('[data-testid="conflict-delegate-dialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-label', 'Resolve 2 conflicted files with Agent');
    const preview = dialog.locator('[data-testid="conflict-delegate-preview"]');
    await expect(preview).toContainText(TWO_BLOCK_PATH);
    await expect(preview).toContainText(WHOLE_FILE_PATH);
    await expect(preview).toContainText('File contents are not included');
    await expect(preview).toContainText('Do NOT run git add');
    // Neither file body travels, and neither file is staged by this action.
    await expect(preview).not.toContainText('export const alpha');
    await expect(preview).not.toContainText('export const gamma');
    // A new session is offered beside the one that is already running.
    await expect(dialog.locator('[data-testid="conflict-delegate-start-session"]')).toBeVisible();
    await expectFakeSessionOffered(page);

    await sendDelegation(page);

    // The request changed no file: both paths are still conflicts of the task.
    expect(diskText(repo, TWO_BLOCK_PATH)).toContain('<<<<<<<');
    expect(diskText(repo, WHOLE_FILE_PATH)).toContain('<<<<<<<');
    expect(unmergedEntries(repo, TWO_BLOCK_PATH)).not.toBe('');
    expect(unmergedEntries(repo, WHOLE_FILE_PATH)).not.toBe('');
    await expect(conflictRow(page, TWO_BLOCK_PATH)).toBeVisible();
    await expect(conflictRow(page, WHOLE_FILE_PATH)).toBeVisible();
  } finally {
    await closeFixture(fixture);
  }
});
