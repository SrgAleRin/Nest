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
 * `Drop from current branch` against a real repository.
 *
 * The witness is git, not the panel: the spec asserts the history the rebase
 * built, the files of the new tip and the recovery ref it printed. The app runs
 * once for the whole file, and each test starts from the branch it needs, so a
 * failure names the scenario instead of a shared fixture.
 */

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-drop-e2e-'));
const repoPath = path.join(tempRoot, 'drop-repo');

let app: ElectronApplication | null = null;
let page: Page | null = null;

/** `main`: the protected branch a drop is refused on. */
let baseHash = '';
/** `feature`: five commits that only add files, so the drop never conflicts. */
let f2Hash = '';
let f4Hash = '';
let f5Hash = '';
/** `tagged`: T2 carries a tag, so the range around it is published. */
let t1Hash = '';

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

/** Subjects of the last `count` commits, oldest first: the applied history. */
function appliedSubjects(count: number): string[] {
  return gitInRepo(['log', `--max-count=${count}`, '--reverse', '--format=%s']).split('\n');
}

test.beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  gitInRepo(['init', '-b', 'main']);
  gitInRepo(['config', 'user.name', 'Nest']);
  gitInRepo(['config', 'user.email', 'nest@example.com']);
  gitInRepo(['config', 'core.autocrlf', 'false']);
  gitInRepo(['config', 'commit.gpgsign', 'false']);

  write('root.txt', 'root\n');
  commit('root commit');
  write('base.txt', 'base\n');
  baseHash = commit('base');

  gitInRepo(['switch', '-c', 'feature']);
  write('f1.txt', 'one\n');
  commit('F1');
  write('f2.txt', 'two\n');
  f2Hash = commit('F2');
  write('f3.txt', 'three\n');
  commit('F3');
  write('f4.txt', 'four\n');
  f4Hash = commit('F4');
  write('f5.txt', 'five\n');
  f5Hash = commit('F5');

  // A tagged commit in the middle of a tail: rewriting it would move a ref
  // other clones already have.
  gitInRepo(['switch', '-c', 'tagged', baseHash]);
  write('t1.txt', 'one\n');
  t1Hash = commit('T1');
  write('t2.txt', 'two\n');
  const t2Hash = commit('T2');
  gitInRepo(['tag', 'v1.0.0', t2Hash]);
  write('t3.txt', 'three\n');
  commit('T3');

  // The project records the branch it was added on, so it is added on `main`.
  gitInRepo(['switch', 'main']);

  app = await launchNest({ root: tempRoot });
  page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });
  await addProject(page, repoPath);
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  rmSync(tempRoot, { recursive: true, force: true });
});

/** Opens the graph of the checkout task on every branch. */
async function openGraph(): Promise<Page> {
  const current = page!;
  await current.locator('[data-testid="workspace-card"]', { hasText: 'Main checkout' }).click();
  await current.locator('#right-tab-source-control').click();
  const menu = await openPanelMenu(current);
  await menu.getByRole('menuitem', { name: 'History' }).click();
  await expect(centerTab(current, 'graph')).toHaveAttribute('aria-selected', 'true');
  await current.locator('[data-testid="graph-scope-all"]').click();
  return current;
}

/** Reads the branch a test needs again, so the panel sees the right checkout. */
async function switchBranch(branch: string): Promise<Page> {
  gitInRepo(['switch', branch]);
  await page!.reload();
  await page!.waitForSelector('.app', { timeout: 60_000 });
  return openGraph();
}

function row(current: Page, hash: string): Locator {
  return current.locator(`.graph-commit[data-hash="${hash}"]`);
}

/** Selects rows the way a user does: the first one, then `Ctrl` for the rest. */
async function selectRows(current: Page, hashes: readonly string[]): Promise<void> {
  const [first, ...rest] = hashes;
  await row(current, first as string).click();
  for (const hash of rest) await row(current, hash).click({ modifiers: ['Control'] });
  await expect(current.locator('[data-testid="graph-selected-count"]')).toHaveText(
    `${hashes.length} selected`,
  );
}

/** The toolbar action menu of the graph, with the drop item in it. */
async function openDropAction(current: Page): Promise<Locator> {
  await current.locator('[data-testid="graph-actions-menu-toolbar"]').click();
  const item = current.locator('[data-testid="graph-action-drop"]');
  await expect(item).toBeVisible();
  return item;
}

test('refuses to drop a commit of the protected main branch', async () => {
  const current = await openGraph();
  await expect(row(current, baseHash)).toBeVisible({ timeout: 30_000 });

  await selectRows(current, [baseHash]);
  const item = await openDropAction(current);

  await expect(item).toBeDisabled();
  await expect(item).toHaveAttribute('title', /protected branch/);
  expect(gitInRepo(['rev-parse', 'HEAD'])).toBe(baseHash);
});

test('drops non-adjacent commits on a feature branch and keeps the neighbours', async () => {
  const current = await switchBranch('feature');
  await expect(row(current, f5Hash)).toBeVisible({ timeout: 30_000 });

  const before = gitInRepo(['rev-parse', 'HEAD']);
  await selectRows(current, [f4Hash, f2Hash]);
  const item = await openDropAction(current);
  await expect(item).toBeEnabled();
  await item.click();

  // The confirmation names the branch, every commit of the rewritten range with
  // the dropped ones marked, the recovery ref and what local checks cannot know.
  const confirm = current.locator('[data-testid="confirm-action"]');
  await expect(confirm).toBeVisible({ timeout: 30_000 });
  await expect(confirm).toContainText('Target: feature');
  const paragraphs = await confirm.locator('.confirm-body p').allTextContents();
  const kept = paragraphs.filter((line) => line.startsWith('keep '));
  const dropped = paragraphs.filter((line) => line.startsWith('drop '));
  expect(kept).toHaveLength(2);
  expect(dropped).toHaveLength(2);
  expect(kept[0]).toContain('F5');
  expect(kept[1]).toContain('F3');
  expect(dropped[0]).toContain('F4');
  expect(dropped[1]).toContain('F2');
  await expect(confirm).toContainText('git reset --hard <recoveryRef>');
  await expect(confirm).toContainText('cannot prove the server has no newer state');

  await current.locator('[data-testid="confirm-accept"]').click();
  await expect(confirm).toHaveCount(0, { timeout: 30_000 });

  // Git built the new history: F2 and F4 are gone, F1, F3 and F5 survived with
  // their own changes.
  await expect.poll(() => appliedSubjects(3).join(',')).toBe('F1,F3,F5');
  expect(gitInRepo(['ls-files', 'f1.txt', 'f3.txt', 'f5.txt'])).toBe('f1.txt\nf3.txt\nf5.txt');
  expect(gitInRepo(['ls-files', 'f2.txt', 'f4.txt'])).toBe('');
  expect(gitInRepo(['rev-list', '--count', `${baseHash}..HEAD`])).toBe('3');

  // The panel keeps the recovery ref of the drop on screen with the undo command.
  const recovery = current.locator('[data-testid="drop-recovery"]');
  await expect(recovery).toBeVisible({ timeout: 30_000 });
  const recoveryRef = (
    await current.locator('[data-testid="drop-recovery-ref"]').innerText()
  ).trim();
  expect(recoveryRef.startsWith('refs/nest-recovery/')).toBe(true);
  expect(recoveryRef).toContain('feature');
  await expect(recovery).toContainText('git reset --hard');
  // The ref points at exactly the HEAD the drop started from.
  expect(gitInRepo(['rev-parse', recoveryRef])).toBe(before);

  await current.locator('[data-testid="drop-recovery-dismiss"]').click();
  await expect(recovery).toHaveCount(0);
});

test('refuses to drop a range that a tag already reaches', async () => {
  const current = await switchBranch('tagged');
  await expect(row(current, t1Hash)).toBeVisible({ timeout: 30_000 });

  const before = gitInRepo(['rev-parse', 'HEAD']);
  await selectRows(current, [t1Hash]);
  const item = await openDropAction(current);
  // The graph cannot know about tags here, so the refusal comes from the
  // preview, with the concrete reason in a notification.
  await expect(item).toBeEnabled();
  await item.click();

  const toast = current.locator('.toast-warn');
  await expect(toast).toBeVisible({ timeout: 30_000 });
  await expect(toast).toContainText('remote-tracking ref or a tag');
  await expect(current.locator('[data-testid="confirm-action"]')).toHaveCount(0);
  expect(gitInRepo(['rev-parse', 'HEAD'])).toBe(before);
  expect(gitInRepo(['status', '--porcelain'])).toBe('');
});
