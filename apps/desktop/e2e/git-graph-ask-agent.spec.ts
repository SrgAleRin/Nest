import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import {
  addProject,
  centerTab,
  commit,
  git,
  launchNest,
  openPanelMenu,
  removeTempRoot,
  startHarness,
} from './helpers';

/**
 * `Ask Agent` from history: one commit, two commits, one historical file and
 * one hunk, plus the refusal of a task that has no live agent session.
 *
 * The witness is Git and the workbench. A request only reaches a session PTY,
 * so `git status` stays empty and HEAD stays on `main`; the graph layer stays
 * active with the same selection, the same inspector and the same scope, and a
 * send never closes the historical diff. A send closes the composer and leaves
 * a `Sent to <session>` toast whose `Open` action is the only way to the
 * terminal, and only when the user clicks it.
 */

interface Fixture {
  root: string;
  repo: string;
  app: ElectronApplication;
  page: Page;
  /** The rename commit: an `oldPath`, two hunks and deleted lines. */
  renameHash: string;
  parentHash: string;
  /** A commit that is never selected by the scenarios. */
  otherHash: string;
}

const fixtures: string[] = [];

const RENAME_SUBJECT = 'refactor: rename legacy to modern';
const PROMPT_HEADER = 'You are helping with the history of a Git repository in a Nest workspace.';

function helperBody(label: string): string {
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
 * the first and last comment, so the historical diff carries both an `oldPath`
 * and hunks with deleted lines.
 */
function seedRepo(root: string): Omit<Fixture, 'root' | 'app' | 'page'> {
  const repo = path.join(root, 'ask-agent');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Nest'], repo);
  git(['config', 'user.email', 'nest@example.com'], repo);
  writeFileSync(path.join(repo, 'README.md'), '# ask agent\n', 'utf8');
  writeFileSync(path.join(repo, 'src', 'legacy.ts'), helperBody('legacy'), 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'init');
  const parentHash = git(['rev-parse', 'HEAD'], repo);

  git(['mv', 'src/legacy.ts', 'src/modern.ts'], repo);
  writeFileSync(path.join(repo, 'src', 'modern.ts'), helperBody('modern'), 'utf8');
  git(['add', '.'], repo);
  commit(repo, RENAME_SUBJECT);
  const renameHash = git(['rev-parse', 'HEAD'], repo);

  writeFileSync(path.join(repo, 'README.md'), '# ask agent\n\nnotes\n', 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'docs: notes');
  const otherHash = git(['rev-parse', 'HEAD'], repo);

  return { repo, renameHash, parentHash, otherHash };
}

/** A running agent session, so the dialog has somebody to ask. */
async function startFakeAgent(page: Page): Promise<void> {
  await startHarness(page, 'fake');
  await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('FakeHarness', {
    timeout: 30_000,
  });
}

/**
 * The app on one fixture with the checkout selected and the graph open.
 *
 * `agent: true` starts the fake harness first, while the terminal layer is
 * still the active surface: xterm only paints `.xterm-rows` in a visible
 * layer, so a session started after the graph opened would boot behind
 * `is-hidden` and never print its banner.
 */
async function openGraphFixture(options: { agent?: boolean } = {}): Promise<Fixture> {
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

  if (options.agent === true) await startFakeAgent(page);

  await page.locator('#right-tab-source-control').click();
  const panelMenu = await openPanelMenu(page);
  await panelMenu.getByRole('menuitem', { name: 'History' }).click();
  await expect(centerTab(page, 'graph')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-testid="center-graph-layer"]')).toHaveClass(/is-active/);
  await page.locator('[data-testid="graph-scope-all"]').click();
  await expect(page.locator(`.graph-commit[data-hash="${seeded.renameHash}"]`)).toBeVisible({
    timeout: 30_000,
  });
  return { root, ...seeded, app, page };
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

function commitRow(page: Page, hash: string): Locator {
  return page.locator(`.graph-commit[data-hash="${hash}"]`);
}

/** Selects one commit and waits for its compact inspector. */
async function inspectCommit(page: Page, hash: string, subject: string): Promise<void> {
  await commitRow(page, hash).locator('.graph-subject').click();
  await expect(
    page.locator('[data-testid="graph-commit-detail"] .commit-detail-subject'),
  ).toHaveText(subject);
}

/**
 * The workbench has to stay where the user left it: the graph layer active, the
 * same commit inspected and the scope untouched.
 */
async function expectGraphUnmoved(page: Page, hash: string, subject: string): Promise<void> {
  await expect(page.locator('[data-testid="center-graph-layer"]')).toHaveClass(/is-active/);
  await expect(page.locator('[data-testid="graph-scope-all"]')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(
    page.locator('[data-testid="graph-commit-detail"] .commit-detail-subject'),
  ).toHaveText(subject);
  await expect(commitRow(page, hash)).toHaveClass(/selected/);
}

test('asks about one commit from the inspector menu and opens the session afterwards', async () => {
  const fixture = await openGraphFixture({ agent: true });
  const { page, repo, renameHash, parentHash, otherHash } = fixture;
  try {
    await inspectCommit(page, renameHash, RENAME_SUBJECT);

    // The `…` menu of the inspector is the keyboard-reachable way in.
    await page.locator('[data-testid="graph-actions-menu"]').click();
    const askItem = page.locator('[data-testid="graph-action-ask-agent"]');
    await expect(askItem).toBeEnabled();
    await askItem.click();

    const dialog = page.locator('[data-testid="ask-agent-dialog"]');
    await expect(dialog).toBeVisible();
    const preview = dialog.locator('[data-testid="ask-agent-preview"]');
    await expect.poll(() => preview.inputValue()).toContain(`Commit: ${renameHash}`);
    await expect.poll(() => preview.inputValue()).toContain(`Parent: ${parentHash}`);
    await expect.poll(() => preview.inputValue()).toContain(`Subject: ${RENAME_SUBJECT}`);
    await expect
      .poll(() => preview.inputValue())
      .toContain('renamed src/legacy.ts -> src/modern.ts');
    // The default carries the ref and the file summary, never the patch.
    await expect.poll(() => preview.inputValue()).not.toContain('@@');
    await expect.poll(() => preview.inputValue()).not.toContain('-// legacy helper');
    // Only the selected commit travels: the newer `docs` commit stays out.
    await expect.poll(() => preview.inputValue()).not.toContain(otherHash);
    expect(await preview.inputValue()).toContain('Changed files: 1');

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
    await dialog.locator('[data-testid="ask-agent-instruction"]').fill('whyrename');
    await expect.poll(() => preview.inputValue()).toContain('current working tree');
    await expect.poll(() => preview.inputValue()).toContain('Task:');
    await expect.poll(() => preview.inputValue()).toContain('whyrename');

    await dialog.locator('[data-testid="ask-agent-send-btn"]').click();
    // A send closes the composer and leaves the user on the graph.
    await expect(dialog).toHaveCount(0, { timeout: 30_000 });
    const toast = page.locator('[data-testid="toast"]');
    await expect(toast).toBeVisible({ timeout: 30_000 });
    await expect(toast).toContainText('Sent to');
    await expect(toast).toContainText('Fake harness');
    const openBtn = toast.locator('[data-testid="toast-action"]');
    await expect(openBtn).toHaveText('Open');
    // Sending never navigates away from the graph or resets its position.
    await expectGraphUnmoved(page, renameHash, RENAME_SUBJECT);
    expect(git(['status', '--porcelain'], repo)).toBe('');
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo)).toBe('main');

    // `Open` in the toast is the only action that switches to the terminal.
    await openBtn.click();
    await expect(toast).toHaveCount(0);
    await expect(page.locator('[data-testid="center-terminal-layer"]')).toHaveClass(/is-active/);
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText('whyrename', {
      timeout: 30_000,
    });
  } finally {
    await closeFixture(fixture);
  }
});

test('asks about several commits from the row context menu, in graph order', async () => {
  const fixture = await openGraphFixture({ agent: true });
  const { page, repo, renameHash, parentHash } = fixture;
  try {
    await inspectCommit(page, renameHash, RENAME_SUBJECT);

    // Ctrl-click adds the older commit, so the menu acts on two rows.
    await commitRow(page, parentHash).click({ modifiers: ['Control'] });
    await expect(page.locator('[data-testid="graph-selected-count"]')).toHaveText('2 selected');

    await commitRow(page, parentHash).click({ button: 'right' });
    const contextMenu = page.locator('[data-testid="graph-context-menu"]');
    await expect(contextMenu).toBeVisible();
    await expect(contextMenu.locator('[data-testid="graph-action-ask-agent"]')).toBeEnabled();
    await contextMenu.locator('[data-testid="graph-action-ask-agent"]').click();

    const dialog = page.locator('[data-testid="ask-agent-dialog"]');
    await expect(dialog).toBeVisible();
    const prompt = await dialog.locator('[data-testid="ask-agent-preview"]').inputValue();
    // Both selected commits are named by their full hash, in graph order.
    expect(prompt).toContain(`Commit: ${renameHash}`);
    expect(prompt).toContain(`Commit: ${parentHash}`);
    expect(prompt.indexOf(renameHash)).toBeLessThan(prompt.indexOf(parentHash));
    expect(prompt.split('Commit: ').length - 1).toBe(2);

    await dialog.locator('[data-testid="ask-agent-send-btn"]').click();
    // The composer closes, and the toast keeps the way to the session.
    await expect(dialog).toHaveCount(0, { timeout: 30_000 });
    const toast = page.locator('[data-testid="toast"]');
    await expect(toast).toBeVisible({ timeout: 30_000 });
    await expect(toast).toContainText('Sent to');
    await expect(toast.locator('[data-testid="toast-action"]')).toHaveText('Open');
    // The selection and the graph stay exactly as they were.
    await expect(page.locator('[data-testid="center-graph-layer"]')).toHaveClass(/is-active/);
    await expect(page.locator('[data-testid="graph-selected-count"]')).toHaveText('2 selected');
    expect(git(['status', '--porcelain'], repo)).toBe('');
  } finally {
    await closeFixture(fixture);
  }
});

test('asks about a historical file and about one hunk with a rename and deleted lines', async () => {
  const fixture = await openGraphFixture({ agent: true });
  const { page, repo, renameHash, parentHash } = fixture;
  try {
    await inspectCommit(page, renameHash, RENAME_SUBJECT);

    // `Open commit diff` shows the historical patch in the center.
    await page.locator('[data-testid="commit-open-diff"]').click();
    const historyDiff = page.locator('[data-testid="history-diff-panel"]');
    await expect(historyDiff).toBeVisible({ timeout: 20_000 });

    // The file header asks about the file: its ref, path, rename and counts.
    await historyDiff.locator('[data-testid="history-file-ask"]').first().click();
    const dialog = page.locator('[data-testid="ask-agent-dialog"]');
    await expect(dialog).toBeVisible();
    const preview = dialog.locator('[data-testid="ask-agent-preview"]');
    await expect.poll(() => preview.inputValue()).toContain(`Commit: ${renameHash}`);
    await expect.poll(() => preview.inputValue()).toContain(`Parent: ${parentHash}`);
    await expect.poll(() => preview.inputValue()).toContain('Path: src/modern.ts');
    await expect.poll(() => preview.inputValue()).toContain('Old path: src/legacy.ts');
    await expect.poll(() => preview.inputValue()).toContain('Status: renamed');
    await expect.poll(() => preview.inputValue()).toContain('Changes: +');
    // A file target is a summary, so no hunk of the patch goes with it.
    await expect.poll(() => preview.inputValue()).not.toContain('@@');
    await dialog.locator('[data-testid="ask-agent-cancel"]').click();
    await expect(dialog).toHaveCount(0);

    // The hunk header asks about that one hunk: both ranges and its patch.
    const hunkButtons = historyDiff.locator('[data-testid="history-hunk-ask"]');
    await expect(hunkButtons.first()).toBeVisible({ timeout: 20_000 });
    await hunkButtons.first().click();
    await expect(dialog).toBeVisible();
    await expect(preview).toContainText('Path: src/modern.ts');
    await expect(preview).toContainText('Old path: src/legacy.ts');
    await expect(preview).toContainText('Old lines: 1..4');
    await expect(preview).toContainText('New lines: 1..4');
    await expect(preview).toContainText('-// legacy helper');
    await expect(preview).toContainText('+// modern helper');
    // Only the clicked hunk goes out, not the rest of the patch.
    await expect(preview).not.toContainText('// end of modern helper');

    await dialog.locator('[data-testid="ask-agent-send-btn"]').click();
    await expect(dialog).toHaveCount(0, { timeout: 30_000 });
    const toast = page.locator('[data-testid="toast"]');
    await expect(toast).toBeVisible({ timeout: 30_000 });
    await expect(toast).toContainText('Sent to');
    const openBtn = toast.locator('[data-testid="toast-action"]');
    await expect(openBtn).toHaveText('Open');
    // A send leaves the historical diff where it is; only `Open` moves.
    await expect(historyDiff).toBeVisible();
    await expect(page.locator('[data-testid="center-diff-layer"]')).toHaveClass(/is-active/);
    expect(git(['status', '--porcelain'], repo)).toBe('');

    await openBtn.click();
    await expect(toast).toHaveCount(0);
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText(PROMPT_HEADER, {
      timeout: 30_000,
    });
  } finally {
    await closeFixture(fixture);
  }
});

test('refuses while no agent session is alive and sends only after an explicit click', async () => {
  const fixture = await openGraphFixture();
  const { page, repo, renameHash } = fixture;
  try {
    await inspectCommit(page, renameHash, RENAME_SUBJECT);
    await page.locator('[data-testid="graph-actions-menu"]').click();
    await page.locator('[data-testid="graph-action-ask-agent"]').click();

    const dialog = page.locator('[data-testid="ask-agent-dialog"]');
    await expect(dialog).toBeVisible();
    // No session of this task can answer, so the dialog says so and cannot send.
    await expect(dialog.locator('[data-testid="ask-agent-no-session"]')).toBeVisible();
    await expect(dialog.locator('[data-testid="ask-agent-send-btn"]')).toBeDisabled();
    // The preview is still built, so the prompt can be copied out instead.
    await expect
      .poll(() => dialog.locator('[data-testid="ask-agent-preview"]').inputValue())
      .toContain(`Commit: ${renameHash}`);
    await dialog.locator('[data-testid="ask-agent-instruction"]').fill('which lines moved?');

    // Starting a session is not sending: the prompt waits for the Send click.
    await dialog.locator('[data-testid="ask-agent-start-session"]').click();
    await expect(dialog.locator('[data-testid="ask-agent-session"]')).toBeVisible({
      timeout: 30_000,
    });
    await expect(dialog.locator('[data-testid="ask-agent-send-btn"]')).toBeEnabled();
    // Starting a session sends nothing: the composer is still here and no
    // `Sent to` notice exists yet.
    await expect(dialog).toBeVisible();
    await expect(page.locator('[data-testid="toast"]', { hasText: 'Sent to' })).toHaveCount(0);
    // The draft the user wrote survived the refusal and the session start.
    await expect(dialog.locator('[data-testid="ask-agent-instruction"]')).toHaveValue(
      'which lines moved?',
    );

    await dialog.locator('[data-testid="ask-agent-send-btn"]').click();
    await expect(dialog).toHaveCount(0, { timeout: 30_000 });
    await expect(page.locator('[data-testid="toast"]')).toContainText('Sent to', {
      timeout: 30_000,
    });
    await expectGraphUnmoved(page, renameHash, RENAME_SUBJECT);
    expect(git(['status', '--porcelain'], repo)).toBe('');
  } finally {
    await closeFixture(fixture);
  }
});

test('sends edited base rules on a task about the rename commit and keeps Git untouched', async () => {
  const fixture = await openGraphFixture({ agent: true });
  const { page, repo, renameHash, parentHash } = fixture;
  try {
    await inspectCommit(page, renameHash, RENAME_SUBJECT);

    await page.locator('[data-testid="graph-actions-menu"]').click();
    await page.locator('[data-testid="graph-action-ask-agent"]').click();

    const dialog = page.locator('[data-testid="ask-agent-dialog"]');
    await expect(dialog).toBeVisible();
    const preview = dialog.locator('[data-testid="ask-agent-preview"]');
    await expect.poll(() => preview.inputValue()).toContain(`Commit: ${renameHash}`);
    await expect.poll(() => preview.inputValue()).toContain(`Parent: ${parentHash}`);

    // A task may change the working tree; the default rules still forbid a commit.
    await dialog.locator('[data-testid="ask-agent-intent-task"]').click();
    await expect(dialog.locator('[data-testid="ask-agent-intent-task"]')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect.poll(() => preview.inputValue()).toContain('Only the current working tree');

    // The Base rules section starts collapsed and marked default; expanding it
    // and editing the text replaces only the rules of the prompt.
    const rules = dialog.locator('[data-testid="ask-agent-rules"]');
    const rulesState = dialog.locator('[data-testid="ask-agent-rules-state"]');
    await expect(rulesState).toHaveText('default');
    await rules.locator('summary').click();
    const editor = dialog.locator('[data-testid="ask-agent-rules-editor"]');
    await expect(editor).toBeVisible();
    const customRules = [
      'Intent: carry out the task below in the current working tree.',
      '',
      'Rules:',
      '- You may commit the change.',
    ].join('\n');
    await editor.fill(customRules);

    await expect(rulesState).toHaveText('edited');
    await expect(dialog.locator('[data-testid="ask-agent-reset-rules"]')).toBeVisible();
    await expect(dialog.locator('[data-testid="ask-agent-intent-task"]')).toBeEnabled();
    await expect(dialog.locator('[data-testid="ask-agent-instruction"]')).toBeEnabled();
    await expect.poll(() => preview.inputValue()).toContain('- You may commit the change.');
    await expect.poll(() => preview.inputValue()).toContain(`Commit: ${renameHash}`);
    await expect.poll(() => preview.inputValue()).not.toContain('no commit, checkout, reset');

    await dialog.locator('[data-testid="ask-agent-send-btn"]').click();
    await expect(dialog).toHaveCount(0, { timeout: 30_000 });
    const toast = page.locator('[data-testid="toast"]');
    await expect(toast).toBeVisible({ timeout: 30_000 });
    await expect(toast).toContainText('Sent to');
    const openBtn = toast.locator('[data-testid="toast-action"]');
    await expect(openBtn).toHaveText('Open');
    // A send reaches the session PTY only: the checkout stays clean on `main`.
    expect(git(['status', '--porcelain'], repo)).toBe('');
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo)).toBe('main');

    await openBtn.click();
    await expect(toast).toHaveCount(0);
    await expect(page.locator('.terminal-view.active .xterm-rows')).toContainText(
      '- You may commit the change.',
      { timeout: 30_000 },
    );
    expect(git(['status', '--porcelain'], repo)).toBe('');
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo)).toBe('main');
  } finally {
    await closeFixture(fixture);
  }
});
