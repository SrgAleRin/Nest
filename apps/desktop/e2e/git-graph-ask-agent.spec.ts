import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import {
  addProject,
  centerTab,
  commit,
  git,
  launchNest,
  openPanelMenu,
  startHarness,
} from './helpers';

/**
 * `Ask Agent` from the Git Graph: one commit from the row menu, one historical
 * file and one hunk from the commit's patch, and the refusal of a task that has
 * no live agent session at all.
 *
 * The witness is Git and the graph. Sending is a write to a PTY and to nothing
 * else, so `git status` stays empty, HEAD does not move, the graph layer stays
 * active and the commit detail stays open while the confirmation appears.
 */

interface Fixture {
  root: string;
  repo: string;
  app: ElectronApplication;
  page: Page;
  commitHash: string;
  parentHash: string;
}

const fixtures: string[] = [];

const RENAME_SUBJECT = 'refactor: rename legacy to modern';

function legacyBody(label: string): string {
  return `${[
    `// ${label} helper`,
    '',
    'export function attempt(n: number) {',
    '  return n;',
    '}',
    '',
    'export function retry(n: number, backoff = false) {',
    '  return attempt(n);',
    '}',
    '',
    `// end of ${label} helper`,
  ].join('\n')}\n`;
}

/**
 * A repository whose HEAD renamed `src/legacy.ts` to `src/modern.ts` and edited
 * three lines on the way, so the historical diff has both an `oldPath` and a
 * hunk with deleted lines.
 */
function seedRepo(root: string): { repo: string; commitHash: string; parentHash: string } {
  const repo = path.join(root, 'ask-agent');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Nest'], repo);
  git(['config', 'user.email', 'nest@example.com'], repo);
  writeFileSync(path.join(repo, 'README.md'), '# ask agent\n', 'utf8');
  writeFileSync(path.join(repo, 'src', 'legacy.ts'), legacyBody('legacy'), 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'init');
  const parentHash = git(['rev-parse', 'HEAD'], repo);

  git(['mv', 'src/legacy.ts', 'src/modern.ts'], repo);
  writeFileSync(path.join(repo, 'src', 'modern.ts'), legacyBody('modern'), 'utf8');
  git(['add', '.'], repo);
  commit(repo, RENAME_SUBJECT);
  return { repo, commitHash: git(['rev-parse', 'HEAD'], repo), parentHash };
}

/** The app on one fixture, with the checkout selected and the graph open. */
async function openGraphFixture(): Promise<Fixture> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-ask-agent-e2e-'));
  fixtures.push(root);
  const seeded = seedRepo(root);
  const app = await launchNest({ root });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });
  await addProject(page, seeded.repo);
  await expect(page.locator('[data-testid="source-control-panel"]')).toBeVisible({
    timeout: 30_000,
  });
  await page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]').click();

  const panelMenu = await openPanelMenu(page);
  await panelMenu.getByRole('menuitem', { name: 'History' }).click();
  await expect(centerTab(page, 'graph')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-testid="center-graph-layer"]')).toHaveClass(/is-active/);
  await page.locator('[data-testid="graph-scope-all"]').click();
  await expect(page.locator(`.graph-commit[data-hash="${seeded.commitHash}"]`)).toBeVisible({
    timeout: 30_000,
  });
  return { root, ...seeded, app, page };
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

/** A running agent session, so the dialog has somebody to ask. */
async function startFakeAgent(page: Page): Promise<void> {
  await startHarness(page, 'fake');
  await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
    timeout: 30_000,
  });
}

/** The row of the rename commit in the graph. */
function commitRow(page: Page, hash: string) {
  return page.locator(`.graph-commit[data-hash="${hash}"]`);
}

/**
 * The workbench has to stay exactly where the user left it: the graph layer
 * active, the same commit detail open and the scope untouched.
 */
async function expectGraphUnmoved(page: Page, hash: string): Promise<void> {
  await expect(page.locator('[data-testid="center-graph-layer"]')).toHaveClass(/is-active/);
  await expect(page.locator('[data-testid="graph-scope-all"]')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(
    page.locator('[data-testid="graph-commit-detail"] .commit-detail-subject'),
  ).toHaveText(RENAME_SUBJECT);
  await expect(commitRow(page, hash)).toHaveAttribute('aria-selected', 'true');
}

test('asks about a commit from the row menu and opens the session afterwards', async () => {
  const fixture = await openGraphFixture();
  const { page, repo, commitHash, parentHash } = fixture;
  try {
    await startFakeAgent(page);
    await commitRow(page, commitHash).locator('.graph-subject').click();
    await expect(
      page.locator('[data-testid="graph-commit-detail"] .commit-detail-subject'),
    ).toHaveText(RENAME_SUBJECT);

    // Ctrl-click adds a commit, so the menu asks about more than one.
    await commitRow(page, parentHash).click({ modifiers: ['Control'] });
    await commitRow(page, parentHash).click({ button: 'right' });
    const multiMenu = page.locator('[data-testid="graph-context-menu"]');
    await expect(multiMenu).toContainText('Ask Agent about 2 commits');
    await multiMenu.locator('[data-testid="graph-ask-agent"]').click();
    const multiDialog = page.locator('[data-testid="ask-agent-dialog"]');
    await expect(multiDialog).toBeVisible();
    await expect(multiDialog.locator('[data-testid="ask-agent-preview"]')).toContainText(
      `Commit: ${commitHash}`,
    );
    await expect(multiDialog.locator('[data-testid="ask-agent-preview"]')).toContainText(
      `Commit: ${parentHash}`,
    );
    await multiDialog.locator('[data-testid="ask-agent-cancel"]').click();
    await expect(multiDialog).toHaveCount(0);

    // One selected commit again: the detail pane and the menu follow it.
    await commitRow(page, commitHash).locator('.graph-subject').click();
    await expect(
      page.locator('[data-testid="graph-commit-detail"] .commit-detail-subject'),
    ).toHaveText(RENAME_SUBJECT);
    await commitRow(page, commitHash).click({ button: 'right' });
    const menu = page.locator('[data-testid="graph-context-menu"]');
    await expect(menu).toBeVisible();
    await expect(menu).toContainText('Ask Agent about 1 commit');
    await menu.locator('[data-testid="graph-ask-agent"]').click();

    const dialog = page.locator('[data-testid="ask-agent-dialog"]');
    await expect(dialog).toBeVisible();
    const preview = dialog.locator('[data-testid="ask-agent-preview"]');
    await expect(preview).toContainText(`Commit: ${commitHash}`);
    await expect(preview).toContainText(`Parent: ${parentHash}`);
    await expect(preview).toContainText(`Subject: ${RENAME_SUBJECT}`);
    await expect(preview).toContainText('renamed src/legacy.ts -> src/modern.ts');
    // The default carries refs and summaries, never the patch itself.
    await expect(preview).not.toContainText('@@');
    await expect(preview).not.toContainText('-// legacy helper');

    const sessions = dialog.locator('[data-testid="ask-agent-session"]');
    await expect(sessions).toBeVisible();
    await expect(sessions.locator('option').first()).toContainText('Fake harness');

    // A question forbids edits; the task intent names the working tree.
    await expect(dialog.locator('[data-testid="ask-agent-intent-question"]')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await dialog.locator('[data-testid="ask-agent-intent-task"]').click();
    await expect(dialog.locator('[data-testid="ask-agent-intent-task"]')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await dialog
      .locator('[data-testid="ask-agent-instruction"]')
      .fill('Apply the rename to the current working tree.');
    await expect(preview).toContainText('current working tree');
    await expect(preview).toContainText('Task:');
    await expect(preview).toContainText('Apply the rename to the current working tree.');

    await dialog.locator('[data-testid="ask-agent-send-btn"]').click();
    await expect(dialog.locator('[data-testid="ask-agent-sent"]')).toBeVisible({
      timeout: 30_000,
    });
    await expect(dialog.locator('[data-testid="ask-agent-open-session"]')).toBeVisible();
    // Sending never navigates away from the graph or resets its position.
    await expectGraphUnmoved(page, commitHash);
    expect(git(['status', '--porcelain'], repo)).toBe('');
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo)).toBe('main');

    // `Open session` is the only action that switches tabs, and only on click.
    await dialog.locator('[data-testid="ask-agent-open-session"]').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText(
      'Apply the rename to the current working tree.',
      { timeout: 30_000 },
    );
  } finally {
    await closeFixture(fixture);
  }
});

test('asks about a historical file and a hunk of the commit patch', async () => {
  const fixture = await openGraphFixture();
  const { page, repo, commitHash, parentHash } = fixture;
  try {
    await startFakeAgent(page);
    await commitRow(page, commitHash).locator('.graph-subject').click();
    const detail = page.locator('[data-testid="graph-commit-detail"]');
    await expect(detail.locator('.commit-detail-subject')).toHaveText(RENAME_SUBJECT);

    // The `…` menu of the commit inspector is the keyboard-reachable way in.
    await detail.locator('.panel-menu-trigger').click();
    const inspectorMenu = page.locator('.panel-menu-popup[role="menu"]');
    await expect(inspectorMenu).toContainText('Ask Agent about this commit');
    await page.keyboard.press('Escape');
    await expect(inspectorMenu).toHaveCount(0);

    // The file header of the historical diff asks about the file.
    await detail.locator('.git-file', { hasText: 'modern.ts' }).click();
    await expect(detail.locator('.commit-patch')).toBeVisible();
    await detail.locator('[data-testid="commit-file-ask"]').click();

    const dialog = page.locator('[data-testid="ask-agent-dialog"]');
    await expect(dialog).toBeVisible();
    const preview = dialog.locator('[data-testid="ask-agent-preview"]');
    await expect(preview).toContainText(`Commit: ${commitHash}`);
    await expect(preview).toContainText(`Parent: ${parentHash}`);
    await expect(preview).toContainText('Path: src/modern.ts');
    await expect(preview).toContainText('Old path: src/legacy.ts');
    await expect(preview).toContainText('Status: renamed');
    await expect(preview).toContainText('Changes: +');
    // A file target is a summary, so no hunk of the patch goes with it.
    await expect(preview).not.toContainText('@@');
    await dialog.locator('[data-testid="ask-agent-cancel"]').click();
    await expect(dialog).toHaveCount(0);

    // The hunk header asks about that one hunk: both ranges and its patch. The
    // rename produced two hunks, and the first one carries the deleted comment.
    await detail.locator('[data-testid="commit-hunk-ask"]').first().click();
    await expect(dialog).toBeVisible();
    await expect(preview).toContainText('Path: src/modern.ts');
    await expect(preview).toContainText('Old path: src/legacy.ts');
    await expect(preview).toContainText('Old lines: 1..4');
    await expect(preview).toContainText('New lines: 1..4');
    await expect(preview).toContainText('-// legacy helper');
    await expect(preview).toContainText('+// modern helper');
    // Only the hunk that was clicked goes out, not the rest of the patch.
    await expect(preview).not.toContainText('// end of modern helper');

    await dialog.locator('[data-testid="ask-agent-send-btn"]').click();
    await expect(dialog.locator('[data-testid="ask-agent-sent"]')).toBeVisible({
      timeout: 30_000,
    });
    await expectGraphUnmoved(page, commitHash);
    expect(git(['status', '--porcelain'], repo)).toBe('');
  } finally {
    await closeFixture(fixture);
  }
});

test('refuses while no agent session is alive and sends only after an explicit click', async () => {
  const fixture = await openGraphFixture();
  const { page, repo, commitHash } = fixture;
  try {
    await commitRow(page, commitHash).locator('.graph-subject').click();
    await expect(
      page.locator('[data-testid="graph-commit-detail"] .commit-detail-subject'),
    ).toHaveText(RENAME_SUBJECT);
    await commitRow(page, commitHash).click({ button: 'right' });
    await page.locator('[data-testid="graph-ask-agent"]').click();

    const dialog = page.locator('[data-testid="ask-agent-dialog"]');
    await expect(dialog).toBeVisible();
    // No session of this task can answer, so the dialog says so and cannot send.
    await expect(dialog.locator('[data-testid="ask-agent-no-session"]')).toBeVisible();
    await expect(dialog.locator('[data-testid="ask-agent-send-btn"]')).toBeDisabled();
    // The preview is still built: the prompt can be copied out instead.
    await expect(dialog.locator('[data-testid="ask-agent-preview"]')).toContainText(
      `Commit: ${commitHash}`,
    );
    await dialog
      .locator('[data-testid="ask-agent-instruction"]')
      .fill('Which lines did the rename touch?');

    // Starting a session is not sending: the prompt waits for the Send click.
    await dialog.locator('[data-testid="ask-agent-start-session"]').click();
    const sessions = dialog.locator('[data-testid="ask-agent-session"]');
    await expect(sessions).toBeVisible({ timeout: 30_000 });
    await expect(sessions.locator('option').first()).toBeAttached();
    await expect(dialog.locator('[data-testid="ask-agent-send-btn"]')).toBeEnabled();
    await expect(dialog.locator('[data-testid="ask-agent-sent"]')).toHaveCount(0);
    // The draft the user wrote survived the refusal and the session start.
    await expect(dialog.locator('[data-testid="ask-agent-instruction"]')).toHaveValue(
      'Which lines did the rename touch?',
    );

    await dialog.locator('[data-testid="ask-agent-send-btn"]').click();
    await expect(dialog.locator('[data-testid="ask-agent-sent"]')).toBeVisible({
      timeout: 30_000,
    });
    await expectGraphUnmoved(page, commitHash);
    expect(git(['status', '--porcelain'], repo)).toBe('');
  } finally {
    await closeFixture(fixture);
  }
});
