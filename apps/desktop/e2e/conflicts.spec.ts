import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import { addProject, commit, git, launchNest, openRightPanel, startHarness } from './helpers';

/**
 * The two `fake` harness passes of the merge-conflict plan: one block resolved
 * by hand and another delegated to the agent session, then a whole-file
 * delegation whose first answer is rejected and whose second one is accepted.
 *
 * The witness is Git, not the panel. A request, a reviewed answer and an
 * accepted answer only ever move the draft; `Save Result` writes the file and
 * keeps the path unmerged; `Mark Resolved` is the one action that touches the
 * index. Every step that is supposed to leave disk and index alone asserts it
 * through `readFileSync` and `git ls-files -u` before the next click.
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
      rmSync(fixture.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
    } catch {
      // A locked directory is removed by the end of the run or by hand.
    }
  }
}

test.afterAll(() => {
  for (const root of fixtures) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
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

/** Sends the open delegation dialog and returns the request id it recorded. */
async function sendDelegation(page: Page): Promise<string> {
  const dialog = page.locator('[data-testid="conflict-delegate-dialog"]');
  await expect(dialog).toBeVisible();
  await expectFakeSessionOffered(page);
  await dialog.locator('[data-testid="conflict-delegate-send-btn"]').click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });

  const request = page.locator('[data-testid="conflict-delegation-request"]');
  await expect(request).toBeVisible({ timeout: 30_000 });
  const requestId = await request.getAttribute('title');
  expect(requestId).toMatch(/^req-/);
  if (requestId === null) throw new Error('the open delegation shows no request id');
  return requestId;
}

/** Pastes an answer, reviews it and waits for the comparison to appear. */
async function reviewProposal(page: Page, proposal: unknown): Promise<void> {
  await page.locator('[data-testid="conflict-proposal-input"]').fill(JSON.stringify(proposal));
  await page.locator('[data-testid="conflict-review-proposal-btn"]').click();
  await expect(page.locator('[data-testid="conflict-proposal-review"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.locator('[data-testid="conflict-proposal-error"]')).toHaveCount(0);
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
    const headBefore = git(['rev-parse', 'HEAD'], repo);

    // --- block 0 by hand: Accept Current ---------------------------------
    await page
      .locator('[data-testid="conflict-block-0"] [data-testid="conflict-accept-current"]')
      .click();
    const editor = page.locator('[data-testid="conflict-editor-textarea"]');
    await expect(page.locator('.conflict-blocks .conflict-block')).toHaveCount(1);
    await expect(editor).toHaveValue(/export const alpha = 3;/);
    await expect(editor).toHaveValue(/<<<<<<</);
    // A resolution by hand is still a draft.
    expect(diskText(repo, TWO_BLOCK_PATH)).toContain('<<<<<<<');
    expect(unmergedEntries(repo, TWO_BLOCK_PATH)).not.toBe('');

    // --- the remaining block goes to the agent session --------------------
    await page.locator('[data-testid="conflict-block-select-0"]').check();
    await expect(page.locator('[data-testid="conflict-selection-count"]')).toHaveText(
      '1 block selected',
    );
    await page.locator('[data-testid="conflict-ask-selection-btn"]').click();
    const dialog = page.locator('[data-testid="conflict-delegate-dialog"]');
    await expect(dialog).toBeVisible();
    await dialog
      .locator('[data-testid="conflict-delegate-instruction"]')
      .fill('Take the incoming value and drop the timeout.');
    // The dialog shows exactly what leaves the app: both sides of the block.
    await expect(dialog.locator('[data-testid="conflict-delegate-preview"]')).toContainText(
      'export const beta = 3;',
    );
    await expect(dialog.locator('[data-testid="conflict-delegate-preview"]')).toContainText(
      'export const beta = 2;',
    );
    const requestId = await sendDelegation(page);

    // A request is only a prompt: neither the file nor the index has moved.
    expect(diskText(repo, TWO_BLOCK_PATH)).toContain('<<<<<<<');
    expect(unmergedEntries(repo, TWO_BLOCK_PATH)).not.toBe('');

    // --- review the answer: it lands in the draft, not on disk ------------
    await reviewProposal(page, {
      requestId,
      blocks: [{ blockId: 'block-0', replacement: 'export const beta = 2;' }],
    });
    await expect(page.locator('[data-testid="conflict-proposal-block-0"]')).toContainText(
      'export const beta = 2;',
    );
    expect(diskText(repo, TWO_BLOCK_PATH)).toContain('<<<<<<<');
    await page.locator('[data-testid="conflict-proposal-accept-all"]').click();
    await expect(editor).toHaveValue(/export const beta = 2;/);
    await expect(editor).not.toHaveValue(/<<<<<<</);
    // Accepted is not saved, and saved is not staged.
    expect(diskText(repo, TWO_BLOCK_PATH)).toContain('<<<<<<<');
    expect(unmergedEntries(repo, TWO_BLOCK_PATH)).not.toBe('');
    await expect(page.locator('[data-testid="conflict-mark-resolved-btn"]')).toBeDisabled();

    // --- Save Result writes the file and keeps the path unmerged ----------
    await page.locator('[data-testid="conflict-save-btn"]').click();
    await expect(page.locator('[data-testid="conflict-note"]')).toContainText('Saved.', {
      timeout: 30_000,
    });
    const saved = diskText(repo, TWO_BLOCK_PATH);
    expect(saved).not.toContain('<<<<<<<');
    expect(saved).not.toContain('>>>>>>>');
    expect(saved).toContain('export const alpha = 3;');
    expect(saved).toContain('export const beta = 2;');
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
    expect(git(['show', `:${TWO_BLOCK_PATH}`], repo)).toContain('export const beta = 2;');
    // Staging is not a commit, and the row left `Conflicts`.
    expect(git(['rev-parse', 'HEAD'], repo)).toBe(headBefore);
    await expect(conflictRow(page, TWO_BLOCK_PATH)).toHaveCount(0, { timeout: 30_000 });
  } finally {
    await closeFixture(fixture);
  }
});

test('delegates the whole file, rejects the first answer and accepts the second', async () => {
  const fixture = await openConflictFixture();
  const { page, repo } = fixture;
  try {
    await startHarness(page, 'fake');
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
      timeout: 30_000,
    });

    await openRightPanel(page);
    await page.locator('#right-tab-source-control').click();
    await expect(conflictRow(page, WHOLE_FILE_PATH)).toBeVisible({ timeout: 30_000 });
    await openConflictEditor(page, WHOLE_FILE_PATH);
    await expect(page.locator('.conflict-blocks .conflict-block')).toHaveCount(1);

    const editor = page.locator('[data-testid="conflict-editor-textarea"]');
    const draftWithMarkers = await editor.inputValue();
    expect(draftWithMarkers).toContain('<<<<<<<');

    // --- whole-file delegation --------------------------------------------
    await page.locator('[data-testid="conflict-ask-file-btn"]').click();
    const dialog = page.locator('[data-testid="conflict-delegate-dialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('[data-testid="conflict-delegate-preview"]')).toContainText(
      'export const gamma = 3;',
    );
    const requestId = await sendDelegation(page);
    expect(diskText(repo, WHOLE_FILE_PATH)).toContain('<<<<<<<');
    expect(unmergedEntries(repo, WHOLE_FILE_PATH)).not.toBe('');

    // --- the first answer is reviewed and rejected ------------------------
    await reviewProposal(page, {
      requestId,
      replacementText: '// whole header\nexport const gamma = 1;\n// whole footer\n',
    });
    await expect(page.locator('[data-testid="conflict-proposal-file-diff"]')).toBeVisible();
    await expect(page.locator('[data-testid="conflict-proposal-diff-summary"]')).not.toHaveText(
      'no lines changed',
    );
    await page.locator('[data-testid="conflict-proposal-reject"]').click();
    await expect(page.locator('[data-testid="conflict-proposal-review"]')).toHaveCount(0);
    // Rejecting leaves the draft and the file exactly as they were.
    await expect(editor).toHaveValue(draftWithMarkers);
    expect(diskText(repo, WHOLE_FILE_PATH)).toContain('<<<<<<<');
    expect(unmergedEntries(repo, WHOLE_FILE_PATH)).not.toBe('');

    // --- the second answer is accepted into the draft only ----------------
    const accepted = '// whole header\nexport const gamma = 3;\n// whole footer\n';
    await reviewProposal(page, { requestId, replacementText: accepted });
    await expect(page.locator('[data-testid="conflict-proposal-file-diff"]')).toBeVisible();
    await page.locator('[data-testid="conflict-proposal-accept-all"]').click();
    await expect(editor).toHaveValue(accepted);
    // Accepted is not saved: disk and index still hold the conflict.
    expect(diskText(repo, WHOLE_FILE_PATH)).toContain('<<<<<<<');
    expect(unmergedEntries(repo, WHOLE_FILE_PATH)).not.toBe('');
    await expect(page.locator('[data-testid="conflict-mark-resolved-btn"]')).toBeDisabled();

    // --- Save Result, then Mark Resolved ----------------------------------
    await page.locator('[data-testid="conflict-save-btn"]').click();
    await expect(page.locator('[data-testid="conflict-note"]')).toContainText('Saved.', {
      timeout: 30_000,
    });
    expect(diskText(repo, WHOLE_FILE_PATH)).not.toContain('<<<<<<<');
    expect(diskText(repo, WHOLE_FILE_PATH)).toContain('export const gamma = 3;');
    expect(unmergedEntries(repo, WHOLE_FILE_PATH)).not.toBe('');
    await expect(conflictRow(page, WHOLE_FILE_PATH)).toBeVisible();
    await expect(page.locator('[data-testid="conflict-mark-resolved-btn"]')).toBeEnabled({
      timeout: 30_000,
    });

    await page.locator('[data-testid="conflict-mark-resolved-btn"]').click();
    await expect(page.locator('[data-testid="conflict-note"]')).toContainText(
      'added to the index',
      {
        timeout: 30_000,
      },
    );
    await expect.poll(() => unmergedEntries(repo, WHOLE_FILE_PATH), { timeout: 30_000 }).toBe('');
    expect(git(['show', `:${WHOLE_FILE_PATH}`], repo)).toContain('export const gamma = 3;');
    await expect(conflictRow(page, WHOLE_FILE_PATH)).toHaveCount(0, { timeout: 30_000 });
  } finally {
    await closeFixture(fixture);
  }
});
