import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { _electron as electron, type ElectronApplication } from 'playwright';
import type { NestBridge } from '@nest/shared';
import { electronArgs, pinWideWindow } from './helpers';

declare global {
  interface Window {
    nest: NestBridge;
  }
}

/**
 * End-to-end verification of the reworked worktree creation flow:
 * 1. Without `NEST_WORKTREES_ROOT` and without a saved Settings root, new
 *    worktrees default to one level above the repository (`path.dirname(repo)`).
 * 2. Folder name and branch name can be edited independently in `NewTaskDialog`.
 * 3. Explicit parent directory overrides the default and creates the worktree
 *    directly at `<parentDir>/<folderName>` without a project container folder.
 * 4. Conflicting folder or branch names are surfaced inline and block submit.
 */
const appDir = path.resolve(__dirname, '..');

let tempRoot = '';
let repoParent = '';
let repoPath = '';
let customParent = '';
let app: ElectronApplication | null = null;

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function launchAppWithoutRootOverride(): Promise<ElectronApplication> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NEST_WORKTREES_ROOT;

  return electron.launch({
    args: electronArgs(),
    cwd: appDir,
    env: {
      ...env,
      NEST_USER_DATA: path.join(tempRoot, 'user-data'),
      NEST_DB_PATH: path.join(tempRoot, 'nest.db'),
      NEST_FAKE_SESSION_DIR: path.join(tempRoot, 'fake-sessions'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
      NEST_DISABLE_TRAY: '1',
      NEST_DISABLE_UPDATES: '1',
    },
  });
}

test.beforeAll(() => {
  tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-wt-creation-')));
  repoParent = path.join(tempRoot, 'projects');
  repoPath = path.join(repoParent, 'demo-app');
  customParent = path.join(tempRoot, 'custom-location');

  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);
  writeFileSync(path.join(repoPath, 'README.md'), '# demo-app\n', 'utf8');
  git(['add', '.'], repoPath);
  git(['commit', '-m', 'init'], repoPath);
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  app = null;
  if (tempRoot) {
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      // Windows Electron subprocesses can briefly hold a handle on userData.
    }
  }
});

test('creates worktrees one level above the repo by default, with explicit path and separate folder/branch', async () => {
  app = await launchAppWithoutRootOverride();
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

  type TaskRow = { id: string; title: string; branch: string; workspacePath: string };
  const findTask = (title: string) =>
    page.evaluate(async (wanted) => {
      const tasks = await window.nest!.invoke('tasks.list', {});
      if (!tasks.ok) throw new Error(tasks.error.message);
      return tasks.data.find((candidate) => candidate.title === wanted) ?? null;
    }, title);

  // 1. Default sibling placement: one level above the repo, auto folder & branch.
  await page.getByRole('button', { name: 'New task' }).first().click();
  const dialog = page.locator('.modal');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Title').fill('Sibling default');

  const expectedSiblingPath = path.join(repoParent, 'demo-app-sibling-default');
  await expect(dialog.locator('[data-testid="preview-folder"]')).toHaveText(
    'demo-app-sibling-default',
  );
  await expect(dialog.locator('[data-testid="preview-branch"]')).toHaveText('nest/sibling-default');
  await expect(dialog.locator('[data-testid="preview-path"]')).toHaveText(expectedSiblingPath);
  await expect(dialog.locator('[data-testid="input-parent-dir"]')).toHaveAttribute(
    'placeholder',
    repoParent,
  );

  await dialog.getByRole('button', { name: 'Create task' }).click();
  await expect.poll(() => findTask('Sibling default'), { timeout: 60_000 }).not.toBeNull();
  const siblingTask = (await findTask('Sibling default')) as unknown as TaskRow;
  expect(siblingTask.workspacePath).toBe(expectedSiblingPath);
  expect(siblingTask.branch).toBe('nest/sibling-default');
  expect(existsSync(expectedSiblingPath)).toBe(true);
  expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], expectedSiblingPath)).toBe(
    'nest/sibling-default',
  );

  // 2. Explicit parent directory + independent folder name and branch name.
  await page.getByRole('button', { name: 'New task' }).first().click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Title').fill('Auth rework');
  await dialog.locator('[data-testid="input-parent-dir"]').fill(customParent);
  await dialog.locator('[data-testid="input-folder-name"]').fill('wt-auth');
  await dialog.locator('[data-testid="input-branch-name"]').fill('feat/oauth-login');

  const expectedCustomPath = path.join(customParent, 'wt-auth');
  await expect(dialog.locator('[data-testid="preview-folder"]')).toHaveText('wt-auth');
  await expect(dialog.locator('[data-testid="preview-branch"]')).toHaveText('feat/oauth-login');
  await expect(dialog.locator('[data-testid="preview-path"]')).toHaveText(expectedCustomPath);
  await expect(dialog.getByRole('button', { name: 'Reset' })).toBeVisible();

  await dialog.getByRole('button', { name: 'Create task' }).click();
  await expect.poll(() => findTask('Auth rework'), { timeout: 60_000 }).not.toBeNull();
  const customTask = (await findTask('Auth rework')) as unknown as TaskRow;
  expect(customTask.workspacePath).toBe(expectedCustomPath);
  expect(customTask.branch).toBe('feat/oauth-login');
  expect(existsSync(expectedCustomPath)).toBe(true);
  expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], expectedCustomPath)).toBe('feat/oauth-login');

  // 3. Validation feedback: duplicate folder & duplicate branch block creation.
  await page.getByRole('button', { name: 'New task' }).first().click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Title').fill('Conflict check');
  await dialog.locator('[data-testid="input-parent-dir"]').fill(customParent);
  await dialog.locator('[data-testid="input-folder-name"]').fill('wt-auth');
  await dialog.locator('[data-testid="input-branch-name"]').fill('feat/oauth-login');

  await expect(dialog.locator('.field-error').first()).toContainText('Directory already exists');
  await expect(dialog.locator('.field-error').nth(1)).toContainText('already exists');
  await expect(dialog.getByRole('button', { name: 'Create task' })).toBeDisabled();

  // Reset returns location to sibling default.
  await dialog.getByRole('button', { name: 'Reset' }).click();
  await expect(dialog.locator('[data-testid="input-parent-dir"]')).toHaveValue('');
  await expect(dialog.locator('[data-testid="input-parent-dir"]')).toHaveAttribute(
    'placeholder',
    repoParent,
  );
  await dialog.locator('.modal-foot').getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.locator('.modal')).toHaveCount(0);

  // 4. Settings > Workspace shows the new default clearly.
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.locator('.settings-modal')).toBeVisible();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await expect(page.locator('#settings-worktree-root')).toHaveAttribute(
    'placeholder',
    'One level above each repository',
  );
  await page.keyboard.press('Escape');
});
