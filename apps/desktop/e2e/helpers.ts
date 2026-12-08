import { execFileSync } from 'node:child_process';
import { realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { _electron as electron, type ElectronApplication } from 'playwright';
import type { NestBridge } from '@nest/shared';

declare global {
  interface Window {
    nest: NestBridge;
  }
}

/** The built app `electron-vite` writes next to the specs. */
const appDir = path.resolve(__dirname, '..');

/** Opens the new-tab picker anchored to the plus button. */
export async function openNewTabPicker(page: Page): Promise<void> {
  await page.locator('.terminal-new-caret').click();
}

/** Opens the picker and starts one harness by its profile id. */
export async function startHarness(page: Page, harnessId: string): Promise<void> {
  await openNewTabPicker(page);
  const item = page.locator(`[data-harness-id="${harnessId}"]`);
  await expect(item).toBeVisible();
  await item.click();
}

export interface LaunchNestOptions {
  /** Isolated user-data, database, worktree and harness root. */
  root: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Extra Chromium switches for headless/sandboxed runners that cannot nest the
 * Windows AppContainer sandbox inside an agent job object.
 */
export function electronArgs(...extra: string[]): string[] {
  const args = ['.'];
  if (process.env.NEST_E2E_NO_SANDBOX === '1') args.push('--no-sandbox');
  args.push(...extra);
  return args;
}

/**
 * Starts the built app with its state pointed at one temporary root, so a spec
 * never reads or writes the user's own data directory.
 */
export async function launchNest(options: LaunchNestOptions): Promise<ElectronApplication> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    args: electronArgs(),
    cwd: appDir,
    env: {
      ...env,
      ...options.env,
      NEST_USER_DATA: path.join(options.root, 'user-data'),
      NEST_DB_PATH: path.join(options.root, 'nest.db'),
      NEST_WORKTREES_ROOT: path.join(options.root, 'worktrees'),
      NEST_FAKE_SESSION_DIR: path.join(options.root, 'fake-sessions'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
      NEST_DISABLE_TRAY: '1',
      NEST_DISABLE_NOTIFICATIONS: '1',
      NEST_DISABLE_UPDATES: '1',
    },
  });
  await pinWideWindow(app);
  return app;
}

/** The window a spec that expects the column layout asks for. */
export const WIDE_WINDOW = { width: 1440, height: 900 } as const;

/**
 * Asks for a window wide enough for the right column.
 *
 * The panel is a column in a wide window and a drawer below
 * `RIGHT_PANEL_NARROW_WIDTH` (1180). Windows clamps a newly created window to
 * the work area, so on a 1024-wide CI desktop every spec would silently get the
 * drawer and the column assertions would never run. A resize after the window
 * exists is not clamped — that is what the 1440x900 default in `main` relies on
 * — so the size is asked for here, and the spec fails loudly if the window
 * stays narrow instead of testing a layout it did not expect.
 */
export async function pinWideWindow(app: ElectronApplication): Promise<void> {
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 60_000 });
  const resize = (): Promise<void> =>
    app.evaluate(({ BrowserWindow }, size) => {
      // Plugin sandboxes are hidden windows of the same process; only the window
      // that shows the app is the one that has to be wide.
      const window = BrowserWindow.getAllWindows().find((candidate) => candidate.isVisible());
      if (window) window.setSize(size.width, size.height);
    }, WIDE_WINDOW);
  await resize();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if ((await page.evaluate(() => window.innerWidth)) > 1200) return;
    await page.waitForTimeout(200);
    await resize();
  }
  throw new Error('the window stayed narrower than the right column needs');
}

/**
 * How long a spec waits for Windows to let go of its temp root. A closed
 * Electron process releases the handles of its own children (PTY sessions, the
 * crash reporter) and of any antivirus scan of the files it just wrote a
 * moment later, and deleting a directory that is still open anywhere inside
 * fails with `EPERM` for that whole moment. A single `rmSync` therefore loses a
 * race it cannot see and turns teardown into a red spec that says nothing
 * about the feature under test.
 */
const TEMP_ROOT_REMOVE_TIMEOUT_MS = 30_000;
const TEMP_ROOT_REMOVE_INTERVAL_MS = 250;

/** The directory a path resolves to, following links when the path exists. */
function comparableDir(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Whether `target` is `base` itself or lies below it, comparing what the paths
 * resolve to so a link in `os.tmpdir()` cannot make a valid root look foreign.
 */
function isBelow(target: string, base: string): boolean {
  const relative = path.relative(base, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Deletes the temp root a spec owns, once nothing holds a handle inside it.
 *
 * Windows answers `EPERM` while any process still has the directory or a file
 * below it open, and the processes an Electron app leaves behind release their
 * handles asynchronously after `app.close()` resolves. Retrying is the only
 * reliable answer: there is no handle to close from here, and waiting for one
 * fixed delay just moves the race. The retries are bounded so a root that is
 * genuinely locked still fails the spec, with the path and the last error in
 * the message instead of a bare `EPERM` in the teardown hook.
 *
 * Only a path below `os.tmpdir()` is accepted, so a wrong variable can never
 * delete a checkout.
 */
export async function removeTempRoot(root: string): Promise<void> {
  if (!root) return;
  const resolved = path.resolve(root);
  if (!isBelow(comparableDir(resolved), comparableDir(os.tmpdir()))) {
    throw new Error(`refusing to remove ${resolved}: it is not inside ${os.tmpdir()}`);
  }

  const deadline = Date.now() + TEMP_ROOT_REMOVE_TIMEOUT_MS;
  for (;;) {
    try {
      rmSync(resolved, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      if (Date.now() >= deadline) {
        throw new Error(
          `the temp root ${resolved} stayed locked for ` +
            `${Math.round(TEMP_ROOT_REMOVE_TIMEOUT_MS / 1000)} s: ${String(error)}`,
          { cause: error },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, TEMP_ROOT_REMOVE_INTERVAL_MS));
    }
  }
}

/** Opens the panel when the window is narrow enough to show the rail instead. */
export async function openRightPanel(page: Page): Promise<void> {
  const rail = page.locator('.right-rail');
  if (await rail.count()) {
    await page.locator('.rail-toggle').click();
  }
  await expect(
    page.locator('.right-drawer, [data-testid="source-control-panel"]').first(),
  ).toBeVisible({ timeout: 30_000 });
}

/**
 * Registers a repository. The native folder picker cannot be driven by a test,
 * so the project goes through the bridge and the window reloads onto it; every
 * task below is then created through the interface.
 */
export async function addProject(page: Page, repoPath: string): Promise<string> {
  const added = await page.evaluate(
    async (projectPath) => window.nest!.invoke('projects.add', { path: projectPath }),
    repoPath,
  );
  expect(added.ok).toBe(true);
  if (!added.ok) throw new Error(added.error.message);
  await page.reload();
  await page.waitForSelector('.app', { timeout: 60_000 });
  return added.data.project.id;
}

/**
 * Runs one palette command by its text. The palette closes before the command
 * runs, so the caller only has to wait for the surface the command opens.
 */
export async function runPaletteCommand(page: Page, text: string): Promise<void> {
  await page.keyboard.press('Control+Shift+P');
  const input = page.locator('.palette-search input');
  await expect(input).toBeVisible();
  await input.fill(text);
  await page.keyboard.press('Enter');
  await expect(page.locator('.command-palette')).toHaveCount(0);
}

/**
 * A tool tab of the center workbench. `Diff` and `Graph` open in `.center` and
 * leave the right panel on its own section, so a spec that is about the patch
 * never has to look inside the column to find it.
 */
export function centerTab(page: Page, tab: 'diff' | 'graph'): Locator {
  return page.locator(`[data-testid="center-${tab}-tab"]`);
}

/** `git` in a fixture repository; the tests read the real index, not the UI. */
export function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** The same call where an absent answer (no upstream, no HEAD) is not a failure. */
export function gitOrNull(args: string[], cwd: string): string | null {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

/** A commit that works on a machine without a global git identity. */
export function commit(repoPath: string, message: string): void {
  git(
    ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', message],
    repoPath,
  );
}

/** One row of the change list, by path and (optionally) side. */
export function changeRow(page: Page, filePath: string, side?: 'staged' | 'unstaged'): Locator {
  const selector = side
    ? `[data-testid="change-row"][data-path="${filePath}"][data-side="${side}"]`
    : `[data-testid="change-row"][data-path="${filePath}"]`;
  return page.locator(selector);
}

/** The remote action of the `Source Control` head. */
export function syncAction(page: Page): Locator {
  return page.locator('.sync-action');
}

/** Opens the `⋯` menu of the `Source Control` head. */
export async function openPanelMenu(page: Page): Promise<Locator> {
  await page.locator('.source-control-head .panel-menu-trigger').click();
  const menu = page.locator('.panel-menu-popup[role="menu"]');
  await expect(menu).toBeVisible();
  return menu;
}

/** The `⋯` menu of the commit block, which holds `Amend` and `Push`. */
export async function openCommitMenu(page: Page): Promise<Locator> {
  await page.locator('[data-testid="commit-box"] .panel-menu-trigger').click();
  const menu = page.locator('.panel-menu-popup[role="menu"]');
  await expect(menu).toBeVisible();
  return menu;
}

/**
 * A remote that is a path on this disk is reached with git's shell helper. A
 * locked down Windows session can refuse the named objects that helper needs
 * (`NtCreateDirectoryObject … 0xC0000022`). That failure happens outside Nest,
 * so a spec can say why the remote part cannot run here instead of reporting a
 * broken panel.
 */
export const SHELL_HELPER_FAILURE = /NtCreateDirectoryObject|Could not read from remote repository/;

export type RemoteOutcome = 'pushed' | 'blocked';

/**
 * What the remote action left behind. The report is either a toast or the
 * panel's own inline note, and the note keeps git's text inside a folded
 * `<details>`, so `textContent` is read instead of `innerText`.
 */
export async function waitForRemoteOutcome(page: Page): Promise<RemoteOutcome> {
  let outcome: RemoteOutcome | null = null;
  await expect
    .poll(
      async () => {
        const text = (
          await page
            .locator('.toast, [data-testid="panel-note"]')
            .evaluateAll((elements) => elements.map((element) => element.textContent ?? ''))
        ).join(' | ');
        if (SHELL_HELPER_FAILURE.test(text)) return (outcome = 'blocked');
        if (/\[new branch\]|Published|Pushed|set up to track/.test(text)) {
          return (outcome = 'pushed');
        }
        return null;
      },
      { timeout: 90_000 },
    )
    .not.toBeNull();
  if (outcome === null) throw new Error('the remote action reported no outcome');
  return outcome;
}

/**
 * The panel's report of a remote action, whichever surface carries it: the
 * inline note that names the target and the retry, or the toast that came
 * before it.
 */
export function remoteFailure(page: Page, text: RegExp): Locator {
  return page.locator('.toast, [data-testid="panel-note"]', { hasText: text }).first();
}

/** The confirmation a destructive action asks for, from either affordance. */
export async function confirmAction(page: Page): Promise<Locator> {
  const confirm = page.locator('[data-testid="confirm-action"]');
  await expect(confirm).toBeVisible({ timeout: 30_000 });
  return confirm;
}

/** Records an environment limitation on the test instead of hiding it. */
export function annotateEnvironment(description: string): void {
  test.info().annotations.push({ type: 'environment', description });
}
