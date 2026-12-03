import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import type { NestBridge } from '@nest/shared';
import { addProject, centerTab, git, launchNest, openPanelMenu } from './helpers';

declare global {
  interface Window {
    nest: NestBridge;
  }
}

/**
 * The sequencer operations of the graph, against a real repository: a series
 * replayed in graph order, a series that stops on a conflict, the conflict
 * resolved in the editor and finished with `Continue`, and a conflicted revert
 * thrown away with `Abort`.
 *
 * The witness is Git, not the panel: every step asserts HEAD, the applied
 * subjects or the unmerged index entries, so a banner that lies about the state
 * fails the test.
 */

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-sequencer-e2e-'));
const repoPath = path.join(tempRoot, 'sequencer-repo');

let app: ElectronApplication | null = null;
/** Commit of the seeded `main`; every test starts from it. */
let seedTip = '';
/** The commit that introduced app.txt; undoing it conflicts with the edit on top. */
let appHash = '';
/** `series`: three commits that only add files, so a replay never conflicts. */
let p1Hash = '';
let p2Hash = '';
let p3Hash = '';
/** `side`: two clean commits around one that edits app.txt. */
let s1Hash = '';
let s2Hash = '';
let s3Hash = '';

function gitInRepo(args: string[]): string {
  return git(args, repoPath);
}

function commit(message: string): string {
  gitInRepo(['add', '-A']);
  gitInRepo([
    '-c',
    'user.name=Nest',
    '-c',
    'user.email=nest@example.com',
    'commit',
    '-q',
    '-m',
    message,
  ]);
  return gitInRepo(['rev-parse', 'HEAD']);
}

function write(name: string, content: string): void {
  writeFileSync(path.join(repoPath, name), content, 'utf8');
}

/** Subjects of the last `count` commits, oldest first: the applied order. */
function appliedSubjects(count: number): string[] {
  return gitInRepo(['log', `--max-count=${count}`, '--reverse', '--format=%s']).split('\n');
}

function unmerged(): string {
  return gitInRepo(['diff', '--name-only', '--diff-filter=U']);
}

/** A git call whose failure means "there was nothing to do", e.g. an abort. */
function tryGitInRepo(args: string[]): void {
  try {
    gitInRepo(args);
  } catch {
    // No operation of that kind was in progress.
  }
}

test.beforeAll(() => {
  mkdirSync(repoPath, { recursive: true });
  gitInRepo(['init', '-b', 'main']);
  gitInRepo(['config', 'user.name', 'Nest']);
  gitInRepo(['config', 'user.email', 'nest@example.com']);
  gitInRepo(['config', 'core.autocrlf', 'false']);
  gitInRepo(['config', 'commit.gpgsign', 'false']);

  write('root.txt', 'root\n');
  commit('root commit');
  write('app.txt', 'one\n');
  appHash = commit('base: add app');

  gitInRepo(['switch', '-c', 'series']);
  write('p1.txt', 'one\n');
  p1Hash = commit('P1');
  write('p2.txt', 'two\n');
  p2Hash = commit('P2');
  write('p3.txt', 'three\n');
  p3Hash = commit('P3');

  gitInRepo(['switch', '-c', 'side', 'main']);
  write('side1.txt', 'one\n');
  s1Hash = commit('S1');
  write('app.txt', 'side two\n');
  s2Hash = commit('S2');
  write('side3.txt', 'three\n');
  s3Hash = commit('S3');

  gitInRepo(['switch', 'main']);
  write('app.txt', 'main\n');
  seedTip = commit('M');
});

/**
 * Each test gets a private app root: its own database, user data and worktree
 * directory. A shared root would hand the second test the database of the first,
 * where the fixture repository is already registered.
 */
test.beforeEach(() => {
  // The repository is one fixture, so the previous test's commits are undone
  // instead of being inherited.
  tryGitInRepo(['cherry-pick', '--abort']);
  tryGitInRepo(['revert', '--abort']);
  gitInRepo(['switch', '-f', 'main']);
  gitInRepo(['reset', '--hard', seedTip]);
  gitInRepo(['clean', '-f', '-d']);
});

test.afterEach(async () => {
  await app?.close().catch(() => {});
  app = null;
});

test.afterAll(() => {
  try {
    // Windows releases the handles of a closed app a moment later; the retry
    // waits for them, and a tree that stays locked is reclaimed by the OS.
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // The temp tree is left to the OS.
  }
});

/** Opens the graph of the checkout task on every branch. */
async function openGraph(page: Page): Promise<void> {
  await page.locator('#right-tab-source-control').click();
  const menu = await openPanelMenu(page);
  await menu.getByRole('menuitem', { name: 'History' }).click();
  await expect(centerTab(page, 'graph')).toHaveAttribute('aria-selected', 'true');
  await page.locator('[data-testid="graph-scope-all"]').click();
}

function row(page: Page, hash: string): Locator {
  return page.locator(`.graph-commit[data-hash="${hash}"]`);
}

/**
 * The sequencer banner of `Source Control`. Both that panel and the graph draw
 * one while an operation is open, so every banner assertion names its panel
 * instead of matching two elements at once.
 */
function sequenceBanner(page: Page): Locator {
  return page.getByTestId('source-control-panel').getByTestId('sequence-banner');
}

/** Selects a series the way a user does: the first row, then Ctrl for the rest. */
async function selectSeries(page: Page, hashes: readonly string[]): Promise<void> {
  const [first, ...rest] = hashes;
  await row(page, first as string).click();
  for (const hash of rest) await row(page, hash).click({ modifiers: ['Control'] });
  await expect(page.locator('[data-testid="graph-selected-count"]')).toHaveText(
    `${hashes.length} selected`,
  );
}

/** Runs one series action from the toolbar menu and returns its confirmation. */
async function runSeries(page: Page, action: 'cherry-pick' | 'revert'): Promise<Locator> {
  await page.locator('[data-testid="graph-actions-menu-toolbar"]').click();
  const item = page.locator(`[data-testid="graph-action-${action}"]`);
  await expect(item).toBeEnabled();
  await item.click();
  const confirm = page.locator('[data-testid="confirm-action"]');
  await expect(confirm).toBeVisible({ timeout: 30_000 });
  return confirm;
}

test('cherry-picks a series in graph order and continues through a conflict', async () => {
  app = await launchNest({ root: path.join(tempRoot, 'run-cherry-pick') });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });

  await addProject(page, repoPath);
  await page.locator('[data-testid="workspace-card"]', { hasText: 'Main checkout' }).click();
  await openGraph(page);
  await expect(row(page, p3Hash)).toBeVisible({ timeout: 30_000 });

  // The confirmation names the target and the exact order git runs: ancestors
  // first, even though the graph lists the newest row at the top.
  await selectSeries(page, [p3Hash, p1Hash, p2Hash]);
  const confirm = await runSeries(page, 'cherry-pick');
  await expect(confirm).toContainText('onto main');
  const paragraphs = await confirm.locator('.confirm-body p').allTextContents();
  const steps = paragraphs.filter((line) => /^\d+\. /.test(line));
  expect(steps).toHaveLength(3);
  expect(steps[0]).toContain('P1');
  expect(steps[1]).toContain('P2');
  expect(steps[2]).toContain('P3');

  await page.locator('[data-testid="confirm-accept"]').click();
  await expect(confirm).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => appliedSubjects(3).join(',')).toBe('P1,P2,P3');
  // A finished series leaves no banner behind.
  await expect(sequenceBanner(page)).toHaveCount(0);

  // A series whose middle commit edits app.txt stops after its first commit.
  await selectSeries(page, [s1Hash, s2Hash, s3Hash]);
  const conflictConfirm = await runSeries(page, 'cherry-pick');
  await page.locator('[data-testid="confirm-accept"]').click();
  await expect(conflictConfirm).toHaveCount(0, { timeout: 30_000 });

  const banner = sequenceBanner(page);
  await expect(banner).toBeVisible({ timeout: 30_000 });
  await expect(banner).toHaveAttribute('data-operation', 'cherry-pick');
  await expect(banner).toContainText('one file still has conflicts');
  expect(unmerged()).toBe('app.txt');
  expect(gitInRepo(['log', '-1', '--format=%s'])).toBe('S1');

  // The conflicted file opens in the conflict editor, not in its patch.
  await expect(page.locator('[data-testid="center-conflict-layer"]')).toHaveClass(/is-active/, {
    timeout: 30_000,
  });
  await expect(page.locator('[data-testid="conflict-operation"]')).toHaveText('cherry-pick');

  // Resolve the only block by hand, save it and stage it: staging is the step
  // that makes `Continue` possible. The incoming side is what the series
  // carries, so S2 keeps a change to commit; accepting `Current` would leave
  // S2 empty and git would refuse to continue an empty cherry-pick.
  await page
    .locator('[data-testid="conflict-block-0"] [data-testid="conflict-accept-incoming"]')
    .click();
  await page.locator('[data-testid="conflict-save-btn"]').click();
  await expect(page.locator('[data-testid="conflict-dirty-badge"]')).toHaveCount(0, {
    timeout: 30_000,
  });
  await page.locator('[data-testid="conflict-mark-resolved-btn"]').click();
  await expect(page.locator('[data-testid="conflict-resolved"]')).toBeVisible({ timeout: 30_000 });
  expect(unmerged()).toBe('');
  await expect(banner).toContainText('every conflict is resolved and staged');

  await banner.getByTestId('sequence-continue').click();

  await expect(banner).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => appliedSubjects(3).join(',')).toBe('S1,S2,S3');
  expect(gitInRepo(['ls-files', 'side3.txt'])).toBe('side3.txt');
});

test('aborts a conflicted revert back to the commit it started from', async () => {
  app = await launchNest({ root: path.join(tempRoot, 'run-revert') });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });

  await addProject(page, repoPath);
  await page.locator('[data-testid="workspace-card"]', { hasText: 'Main checkout' }).click();
  await openGraph(page);
  await expect(row(page, p3Hash)).toBeVisible({ timeout: 30_000 });

  // The commit that added app.txt cannot be undone while app.txt has moved on,
  // so the revert stops on a conflict.
  const before = gitInRepo(['rev-parse', 'HEAD']);
  await selectSeries(page, [appHash]);
  const confirm = await runSeries(page, 'revert');
  await expect(confirm).toContainText('newest first');
  await page.locator('[data-testid="confirm-accept"]').click();
  await expect(confirm).toHaveCount(0, { timeout: 30_000 });

  const banner = sequenceBanner(page);
  await expect(banner).toBeVisible({ timeout: 30_000 });
  await expect(banner).toHaveAttribute('data-operation', 'revert');
  expect(unmerged()).toBe('app.txt');

  await banner.getByTestId('sequence-abort').click();

  await expect(banner).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => gitInRepo(['rev-parse', 'HEAD'])).toBe(before);
  expect(unmerged()).toBe('');
  expect(gitInRepo(['status', '--porcelain'])).toBe('');
  // The aborted revert left no commit behind.
  expect(gitInRepo(['log', '-1', '--format=%s'])).not.toContain('Revert');
});
