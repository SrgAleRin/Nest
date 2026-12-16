import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import {
  addProject,
  commit,
  confirmAction,
  git,
  gitOrNull,
  launchNest,
  removeTempRoot,
} from './helpers';

/**
 * The `Branches` subview of `Source Control` and the copy actions of both
 * panels, driven through the interface and witnessed by git itself.
 *
 * The fixture holds the branch shapes the panel has to tell apart: two feature
 * branches under different folders, a branch that is already merged (so `-d`
 * succeeds), and one whose commit exists nowhere else (so `-d` is refused and
 * the panel asks for the explicit `-D`). Reading a branch only selects it;
 * checkout, merge, rebase, cherry-pick and delete all ask first.
 */

interface Fixture {
  root: string;
  repo: string;
  app: ElectronApplication;
  page: Page;
}

const fixtures: string[] = [];

/**
 * A repository on `main` with the branches the panel is tested against:
 * `feat/auth/login` and `feat/ui/header` one commit above `main`, `fix/merged`
 * at the tip of `main`, and `fix/unmerged` holding the only copy of a commit.
 */
function seedRepo(root: string): string {
  const repo = path.join(root, 'branches');
  mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Nest'], repo);
  git(['config', 'user.email', 'nest@example.com'], repo);
  writeFileSync(path.join(repo, 'README.md'), '# branches\n', 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'chore: base');
  writeFileSync(path.join(repo, 'app.ts'), 'export const app = 1;\n', 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'chore: add app');

  git(['switch', '-c', 'feat/auth/login'], repo);
  writeFileSync(path.join(repo, 'auth.ts'), 'export const login = true;\n', 'utf8');
  git(['add', '.'], repo);
  git(
    [
      'commit',
      '-m',
      'feat: add login',
      '-m',
      'Accepts an email and a password.\n\nStores the session cookie.',
    ],
    repo,
  );

  git(['switch', 'main'], repo);
  git(['switch', '-c', 'feat/ui/header'], repo);
  writeFileSync(path.join(repo, 'header.ts'), 'export const header = true;\n', 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'feat: add header');

  git(['switch', 'main'], repo);
  git(['branch', 'fix/merged'], repo);
  git(['switch', '-c', 'fix/unmerged'], repo);
  writeFileSync(path.join(repo, 'only-here.ts'), 'export const only = true;\n', 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'fix: keep this commit only here');
  git(['switch', 'main'], repo);
  return repo;
}

async function openBranchFixture(): Promise<Fixture> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-branches-'));
  fixtures.push(root);
  const repo = seedRepo(root);
  const app = await launchNest({ root });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });
  await addProject(page, repo);
  await expect(page.locator('[data-testid="source-control-panel"]')).toBeVisible({
    timeout: 30_000,
  });
  // The panel works on a task: the checkout of this repository is it.
  await page.locator('[data-testid="workspace-card"][data-task-kind="checkout"]').click();
  await openBranches(page);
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

/** `Source Control` → `Branches`: the subview replaces the change list. */
async function openBranches(page: Page): Promise<void> {
  await page.locator('#right-tab-source-control').click();
  const open = page.locator('[data-testid="sc-open-branches"]');
  await expect(open).toBeVisible({ timeout: 30_000 });
  await open.click();
  await expect(page.locator('[data-testid="branches-panel"]')).toBeVisible({ timeout: 30_000 });
}

/** One branch row of either view; `data-branch` is always the whole name. */
function branchRow(page: Page, name: string): Locator {
  return page.locator(`[data-testid="branch-row"][data-branch="${name}"]`);
}

/** One folder of the local tree, keyed by its whole path. */
function localFolder(page: Page, folderPath: string): Locator {
  return page.locator(
    `[data-testid="branches-local-section"] [data-testid="branch-tree-folder"][data-folder="${folderPath}"]`,
  );
}

/** Every local branch row the tree or the flat list currently shows. */
function localRows(page: Page): Locator {
  return page.locator('[data-testid="branches-local-section"] [data-testid="branch-row"]');
}

/** The `…` menu of one row, which holds every action that branch allows. */
async function openRowMenu(page: Page, name: string): Promise<Locator> {
  await branchRow(page, name).locator('[data-testid="branch-row-menu"]').click();
  const menu = page.getByRole('menu', { name: `Branch actions for ${name}` });
  await expect(menu).toBeVisible({ timeout: 30_000 });
  return menu;
}

/** The single toast the app shows; a later notice replaces an earlier one. */
function toast(page: Page): Locator {
  return page.locator('[data-testid="toast"]');
}

test('shows the branch tree and its flat list, filters, cherry-picks a commit, copies a name and checks a branch out', async () => {
  const fixture = await openBranchFixture();
  const { page, repo } = fixture;
  try {
    // --- the tree is the default view, folders collapsed by nothing -------
    await expect(page.locator('[data-testid="branches-view-toggle"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(localFolder(page, 'feat')).toBeVisible();
    await expect(localFolder(page, 'feat/auth')).toBeVisible();
    await expect(localFolder(page, 'feat/ui')).toBeVisible();
    await expect(localFolder(page, 'fix')).toBeVisible();
    // A tree row shows the last segment of the name only.
    await expect(branchRow(page, 'feat/auth/login')).toContainText('login');
    await expect(branchRow(page, 'feat/auth/login')).not.toContainText('feat/auth/login');

    // --- the flat list shows whole names and no folders -------------------
    await page.locator('[data-testid="branches-view-toggle"]').click();
    await expect(page.locator('[data-testid="branches-view-toggle"]')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(
      page.locator('[data-testid="branches-local-section"] [data-testid="branch-tree-folder"]'),
    ).toHaveCount(0);
    await expect(branchRow(page, 'feat/auth/login')).toContainText('feat/auth/login');
    await expect(branchRow(page, 'feat/ui/header')).toContainText('feat/ui/header');
    await expect(localRows(page)).toHaveCount(5);

    // --- back to the tree, then a filter over every branch ----------------
    await page.locator('[data-testid="branches-view-toggle"]').click();
    await expect(page.locator('[data-testid="branches-view-toggle"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(localFolder(page, 'feat/auth')).toBeVisible();

    const filter = page.locator('[data-testid="branches-filter"]');
    await filter.fill('login');
    await expect(localRows(page)).toHaveCount(1);
    await expect(branchRow(page, 'feat/auth/login')).toBeVisible();
    await expect(branchRow(page, 'feat/ui/header')).toHaveCount(0);
    // A filter expands the folders that hold a match.
    await expect(localFolder(page, 'feat/auth')).toBeVisible();
    await filter.fill('');
    await expect(localRows(page)).toHaveCount(5);
    await expect(branchRow(page, 'feat/ui/header')).toBeVisible();

    // --- a click selects a branch and lists its commits -------------------
    await branchRow(page, 'feat/ui/header').locator('.branch-tree-leaf-main').click();
    const commits = page.locator('[data-testid="branch-commits-section"]');
    await expect(commits).toBeVisible({ timeout: 30_000 });
    await expect(commits).toContainText('feat: add header');
    // Selecting never moves the workspace: `main` is still the current branch.
    expect(git(['branch', '--show-current'], repo)).toBe('main');

    // --- cherry-pick one commit of that branch onto `main` ---------------
    const cherryRow = page.locator('[data-testid="branch-commit-row"]', {
      hasText: 'feat: add header',
    });
    await expect(cherryRow).toHaveCount(1);
    await cherryRow.locator('[data-testid="branch-commit-cherry-pick"]').click();
    const cherryConfirm = await confirmAction(page);
    await expect(cherryConfirm).toContainText('Cherry-pick');
    await cherryConfirm.locator('[data-testid="confirm-accept"]').click();
    await expect
      .poll(() => git(['log', '--oneline', 'main'], repo), { timeout: 30_000 })
      .toContain('feat: add header');
    // The replayed commit brought its file to `main`.
    expect(git(['ls-tree', '--name-only', 'HEAD', 'header.ts'], repo)).toBe('header.ts');

    // --- the copy button puts the name on the clipboard -------------------
    await branchRow(page, 'feat/auth/login').locator('[data-testid="branch-row-copy"]').click();
    await expect(toast(page)).toContainText('Copied feat/auth/login', { timeout: 30_000 });

    // --- checkout switches the workspace from the row --------------------
    await branchRow(page, 'feat/auth/login').locator('[data-testid="branch-row-checkout"]').click();
    await expect
      .poll(() => git(['branch', '--show-current'], repo), { timeout: 30_000 })
      .toBe('feat/auth/login');
    await expect(toast(page)).toContainText('Switched to feat/auth/login', { timeout: 30_000 });
    // The switch reacted on the tree: the row is the current one now.
    await expect(branchRow(page, 'feat/auth/login')).toHaveAttribute('data-current', 'true');
  } finally {
    await closeFixture(fixture);
  }
});

test('merges into the current branch, deletes with -d and its -D fallback, rebases onto main and copies the current branch', async () => {
  const fixture = await openBranchFixture();
  const { page, repo } = fixture;
  try {
    // --- start on the feature branch the rest of the scenario acts from ---
    await branchRow(page, 'feat/auth/login').locator('[data-testid="branch-row-checkout"]').click();
    await expect
      .poll(() => git(['branch', '--show-current'], repo), { timeout: 30_000 })
      .toBe('feat/auth/login');
    // git has switched before the panel has read the new snapshot, and the
    // merge confirmation names the branch the panel believes is current.
    await expect(branchRow(page, 'feat/auth/login')).toHaveAttribute('data-current', 'true', {
      timeout: 30_000,
    });
    // `feat/ui/header` is not part of this branch yet.
    expect(
      gitOrNull(['merge-base', '--is-ancestor', 'feat/ui/header', 'feat/auth/login'], repo),
    ).toBe(null);

    // --- merge another branch into the current one ------------------------
    const mergeMenu = await openRowMenu(page, 'feat/ui/header');
    await mergeMenu.getByRole('menuitem', { name: /Merge into current/ }).click();
    const mergeConfirm = await confirmAction(page);
    await expect(mergeConfirm).toContainText('Merge feat/ui/header into feat/auth/login?');
    await mergeConfirm.locator('[data-testid="confirm-accept"]').click();
    await expect
      .poll(
        () => gitOrNull(['merge-base', '--is-ancestor', 'feat/ui/header', 'feat/auth/login'], repo),
        {
          timeout: 30_000,
        },
      )
      .toBe('');
    // The merged branch brought its own file to the current branch.
    expect(git(['ls-tree', '--name-only', 'HEAD', 'header.ts'], repo)).toBe('header.ts');

    // --- a merged branch goes with `-d` in one confirmation ---------------
    const mergedMenu = await openRowMenu(page, 'fix/merged');
    await mergedMenu.getByRole('menuitem', { name: /Delete branch/ }).click();
    const mergedConfirm = await confirmAction(page);
    await expect(mergedConfirm).toContainText('Delete local branch fix/merged?');
    await mergedConfirm.locator('[data-testid="confirm-accept"]').click();
    await expect
      .poll(() => git(['branch', '--list', 'fix/merged'], repo), { timeout: 30_000 })
      .toBe('');
    await expect(branchRow(page, 'fix/merged')).toHaveCount(0, { timeout: 30_000 });

    // --- a branch git considers unmerged needs the explicit force delete --
    const unmergedMenu = await openRowMenu(page, 'fix/unmerged');
    await unmergedMenu.getByRole('menuitem', { name: /Delete branch/ }).click();
    const unmergedConfirm = await confirmAction(page);
    await expect(unmergedConfirm).toContainText('Delete local branch fix/unmerged?');
    await unmergedConfirm.locator('[data-testid="confirm-accept"]').click();
    // The plain delete was refused, so the panel asks about `-D` itself.
    await expect(page.locator('[data-testid="confirm-action"]')).toContainText(
      'Force delete unmerged branch fix/unmerged?',
      { timeout: 30_000 },
    );
    await page.locator('[data-testid="confirm-action"] [data-testid="confirm-accept"]').click();
    await expect
      .poll(() => git(['branch', '--list', 'fix/unmerged'], repo), { timeout: 30_000 })
      .toBe('');
    await expect(branchRow(page, 'fix/unmerged')).toHaveCount(0, { timeout: 30_000 });

    // --- rebase the current branch onto `main` ----------------------------
    const rebaseMenu = await openRowMenu(page, 'main');
    await rebaseMenu.getByRole('menuitem', { name: /Rebase onto/ }).click();
    const rebaseConfirm = await confirmAction(page);
    await expect(rebaseConfirm).toContainText('Rebase feat/auth/login onto main?');
    await rebaseConfirm.locator('[data-testid="confirm-accept"]').click();
    await expect
      .poll(() => gitOrNull(['merge-base', '--is-ancestor', 'main', 'feat/auth/login'], repo), {
        timeout: 30_000,
      })
      .toBe('');
    expect(git(['branch', '--show-current'], repo)).toBe('feat/auth/login');

    // --- back to `Source Control`, whose header copies the branch name ----
    await page.locator('.right-subhead button').click();
    await expect(page.locator('[data-testid="source-control-panel"]')).toBeVisible({
      timeout: 30_000,
    });
    const copyBranch = page.locator('[data-testid="copy-current-branch"]');
    await expect(copyBranch).toBeVisible({ timeout: 30_000 });
    await copyBranch.click();
    await expect(toast(page)).toContainText('Copied feat/auth/login', { timeout: 30_000 });
  } finally {
    await closeFixture(fixture);
  }
});
