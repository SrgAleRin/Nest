import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { _electron as electron, type ElectronApplication } from 'playwright';
import { startFakeMysql } from './fakeMysql';
import { electronArgs, pinWideWindow } from './helpers';

declare global {
  interface Window {
    nest: import('@nest/shared').NestBridge;
  }
}

/**
 * Launches the built app against one temporary root without the e2e harness
 * fixtures, so the screenshots show only the profiles a user has installed.
 */
function launchWikiApp(root: string, appDir: string): Promise<ElectronApplication> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NEST_FAKE_SESSION_DIR;
  delete env.NEST_ENABLE_FAKE_HARNESS;
  return electron.launch({
    args: electronArgs(),
    cwd: appDir,
    env: {
      ...env,
      NEST_USER_DATA: path.join(root, 'user-data'),
      NEST_DB_PATH: path.join(root, 'nest.db'),
      NEST_WORKTREES_ROOT: path.join(root, 'worktrees'),
      NEST_DISABLE_SINGLE_INSTANCE: '1',
      NEST_DISABLE_NOTIFICATIONS: '1',
      NEST_DISABLE_UPDATES: '1',
      NEST_SHELL: 'powershell.exe',
    },
  });
}

/**
 * Captures the screenshots used by `docs/wiki`. This is not a test: it builds a
 * demo repository and drives the real app, so the images match the shipped UI
 * instead of a mockup. It runs only on demand:
 *
 *   NEST_WIKI_SHOT_DIR=docs/wiki/images NEST_WIKI_SHOT_ROOT=/d/nest-demo \
 *     pnpm --filter @nest/desktop exec playwright test e2e/wiki-shots.spec.ts
 *
 * `NEST_WIKI_SHOT_ROOT` should be short: every path it holds ends up in the
 * screenshots.
 */
const shotDir = process.env.NEST_WIKI_SHOT_DIR ?? '';
const shotRoot = process.env.NEST_WIKI_SHOT_ROOT ?? '';

test.skip(!shotDir || !shotRoot, 'set NEST_WIKI_SHOT_DIR and NEST_WIKI_SHOT_ROOT to capture');

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function write(root: string, name: string, content: string): void {
  const target = path.join(root, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

function initRepo(repo: string): void {
  mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Nest'], repo);
  git(['config', 'user.email', 'nest@example.com'], repo);
}

function commit(repo: string, message: string): void {
  git(['add', '.'], repo);
  git(['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', message], repo);
}

/** The demo storefront: a small ESM package with `node --test` suites. */
function seedShop(root: string): string {
  const repo = path.join(root, 'projects', 'acme-shop');
  initRepo(repo);

  write(
    repo,
    'package.json',
    JSON.stringify(
      {
        name: 'acme-shop',
        private: true,
        type: 'module',
        scripts: { test: 'node --test', start: 'node src/server.js' },
      },
      null,
      2,
    ) + '\n',
  );
  write(
    repo,
    'README.md',
    '# acme-shop\n\nThe storefront and its checkout. Prices arrive as cents from the catalog API and\nare formatted in the UI.\n',
  );
  commit(repo, 'chore: scaffold the storefront');

  write(
    repo,
    'src/money.js',
    `export function roundMoney(value) {
  return Math.round(value * 100) / 100;
}

export function formatMoney(value) {
  return \`$\${value.toFixed(2)}\`;
}
`,
  );
  write(
    repo,
    'src/money.test.js',
    `import test from 'node:test';
import assert from 'node:assert/strict';
import { formatMoney, roundMoney } from './money.js';

test('rounds to cents', () => {
  assert.equal(roundMoney(10.005), 10.01);
});

test('formats with two decimals', () => {
  assert.equal(formatMoney(12.5), '$12.50');
});
`,
  );
  commit(repo, 'feat(money): add rounding helpers');

  write(
    repo,
    'src/cart.js',
    `import { roundMoney } from './money.js';

export function total(items) {
  return items.reduce((sum, item) => {
    const unit = roundMoney(item.price);
    return sum + unit * item.quantity;
  }, 0);
}

export function applyDiscount(items, pct) {
  return items.map((item) => ({
    ...item,
    price: roundMoney(item.price * (1 - pct / 100)),
  }));
}
`,
  );
  commit(repo, 'feat(cart): add the cart total and discounts');

  write(
    repo,
    'src/cart.test.js',
    `import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDiscount, total } from './cart.js';

test('sums price times quantity', () => {
  assert.equal(total([{ price: 10, quantity: 2 }]), 20);
});

test('applies a percentage discount', () => {
  const items = applyDiscount([{ price: 20, quantity: 1 }], 10);
  assert.equal(items[0].price, 18);
});
`,
  );
  commit(repo, 'test(cart): cover totals and discounts');

  write(
    repo,
    'docs/checkout.md',
    `# Checkout\n\n1. The cart sums \`price * quantity\` per line.\n2. A discount is applied per line before the sum.\n3. The total is rounded once, at the end.\n`,
  );
  commit(repo, 'docs: describe the checkout flow');

  git(['tag', '-a', 'v1.0.0', '-m', 'First storefront release'], repo);

  // A merged feature branch, so the graph has a merge line.
  git(['checkout', '-b', 'feature/bulk-discount'], repo);
  write(
    repo,
    'src/discount.js',
    `export const TIERS = [
  { minQuantity: 10, pct: 5 },
  { minQuantity: 25, pct: 10 },
];

export function tierFor(quantity) {
  return TIERS.filter((tier) => quantity >= tier.minQuantity).at(-1) ?? { pct: 0 };
}
`,
  );
  commit(repo, 'feat(discount): add bulk discount tiers');
  git(['checkout', 'main'], repo);
  git(
    [
      '-c',
      'user.name=Nest',
      '-c',
      'user.email=nest@example.com',
      'merge',
      '--no-ff',
      'feature/bulk-discount',
      '-m',
      "Merge branch 'feature/bulk-discount'",
    ],
    repo,
  );

  // A remote, so the panel has an upstream and remote-tracking branches.
  const origin = path.join(root, 'remotes', 'acme-shop.git');
  mkdirSync(path.dirname(origin), { recursive: true });
  git(['clone', '--bare', repo, origin], root);
  git(['remote', 'add', 'origin', origin], repo);
  git(['push', '-u', 'origin', 'main'], repo);
  git(['push', 'origin', 'feature/bulk-discount'], repo);
  return repo;
}

/** A second, smaller repository, so the sidebar shows more than one project. */
function seedApi(root: string): string {
  const repo = path.join(root, 'projects', 'acme-api');
  initRepo(repo);
  write(repo, 'README.md', '# acme-api\n\nCatalog and pricing endpoints.\n');
  write(
    repo,
    'src/server.js',
    `import { createServer } from 'node:http';

export function start(port = 3000) {
  return createServer((request, response) => {
    response.end(JSON.stringify({ ok: true, path: request.url }));
  }).listen(port);
}
`,
  );
  commit(repo, 'chore: scaffold the catalog api');
  write(
    repo,
    'src/pricing.js',
    `export function priceWithTax(price, taxPct) {
  return Math.round(price * (1 + taxPct / 100));
}
`,
  );
  commit(repo, 'feat(pricing): add tax helper');
  write(repo, 'docs/pricing.md', '# Pricing\n\nAll amounts are integer cents.\n');
  commit(repo, 'docs: document the pricing units');
  return repo;
}

async function shot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shotDir, `${name}.png`) });
}

async function shotOf(page: Page, selector: string, name: string): Promise<void> {
  await page.waitForTimeout(300);
  await page.locator(selector).screenshot({ path: path.join(shotDir, `${name}.png`) });
}

async function addProject(page: Page, projectPath: string): Promise<void> {
  const added = await page.evaluate(
    (target) => window.nest!.invoke('projects.add', { path: target }),
    projectPath,
  );
  expect(added.ok).toBe(true);
  await page.reload();
  await page.waitForSelector('.app', { timeout: 60_000 });
}

async function createTask(
  page: Page,
  projectId: string,
  title: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const created = await page.evaluate(
    async ({ projectId: id, title: name, extra: options }) =>
      window.nest!.invoke('tasks.create', {
        projectId: id,
        title: name,
        operationId: `wiki-${name.replace(/\W+/g, '-')}`,
        ...options,
      }),
    { projectId, title, extra },
  );
  if (!created.ok) throw new Error(created.error.message);
  return created.data.id;
}

async function updateTask(
  page: Page,
  taskId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const updated = await page.evaluate(
    ({ taskId: id, patch: changes }) =>
      window.nest!.invoke('tasks.update', { taskId: id, ...changes }),
    { taskId, patch },
  );
  if (!updated.ok) throw new Error(updated.error.message);
}

/** Starts the plain shell in the selected workspace and runs a few commands. */
async function runInShell(page: Page, lines: string[]): Promise<void> {
  await page.locator('.terminal-new-caret').click();
  const menu = page.locator('.new-tab-menu');
  await expect(menu).toBeVisible({ timeout: 15_000 });
  await page.locator('[data-harness-id="shell"]').click();
  const textarea = page.locator('.terminal-view.active .xterm-helper-textarea');
  await expect(textarea).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(2_500);
  for (const line of lines) {
    await textarea.focus();
    await page.keyboard.type(line);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1_200);
  }
}

test('captures the wiki screenshots', async () => {
  test.setTimeout(300_000);
  mkdirSync(shotDir, { recursive: true });
  const root = shotRoot;
  const shop = seedShop(root);
  const api = seedApi(root);

  // Start from an empty data directory so the screenshots never show leftovers.
  for (const name of ['user-data', 'nest.db', 'worktrees', 'fake-sessions']) {
    rmSync(path.join(root, name), { recursive: true, force: true });
  }
  const app = await launchWikiApp(root, path.resolve(__dirname, '..'));
  try {
    const page = await app.firstWindow();
    await pinWideWindow(app);
    await page.waitForSelector('.app', { timeout: 60_000 });
    // A wide window: 1600x1000 tells the layout the side columns have more room.
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => candidate.isVisible());
      window?.setSize(1600, 1000);
    });
    await page.waitForTimeout(500);
    // The plain-terminal profile is the user's own shell. A profile-less
    // Windows PowerShell keeps the screenshots free of the user's host name and
    // of the errors a custom PowerShell profile prints.
    // `NEST_SHELL` is read before the auto-detected `pwsh`, so the launch args
    // below reach the same executable.
    await page.evaluate(async () => {
      const result = await window.nest!.invoke('settings.update', {
        harnessArgs: { shell: '-NoLogo -NoProfile -NonInteractive' },
      });
      if (!result.ok) throw new Error(result.error.message);
    });
    // Wider workspace and right columns for readable cards and commit boxes.
    await page.evaluate(() => {
      window.localStorage.setItem(
        'nest.leftPanel',
        JSON.stringify({ width: 300, collapsed: false }),
      );
      window.localStorage.setItem(
        'nest.rightPanel',
        JSON.stringify({ width: 380, collapsed: false }),
      );
    });

    await addProject(page, shop);
    await addProject(page, api);

    const projects = await page.evaluate(async () => {
      const listed = await window.nest!.invoke('projects.list', {});
      if (!listed.ok) throw new Error(listed.error.message);
      return listed.data.map((project) => ({ id: project.id, name: project.name }));
    });
    const shopId = projects.find((project) => project.name === 'acme-shop')?.id ?? '';
    const apiId = projects.find((project) => project.name === 'acme-api')?.id ?? '';
    expect(shopId).not.toBe('');
    expect(apiId).not.toBe('');

    // The scenario task, plus a second one and an archived one for the sidebar.
    const taskId = await createTask(page, shopId, 'Checkout redesign');
    const reviewId = await createTask(page, shopId, 'Search filters');
    const archivedId = await createTask(page, shopId, 'Product page notes');
    await updateTask(page, taskId, {
      workflowStatus: 'in_progress',
      notes: 'Round the total once and keep the tests green.',
      pinned: true,
    });
    await updateTask(page, reviewId, { workflowStatus: 'in_review' });
    await updateTask(page, archivedId, { workflowStatus: 'done' });

    const tasks = await page.evaluate(async () => {
      const listed = await window.nest!.invoke('tasks.list', {});
      if (!listed.ok) throw new Error(listed.error.message);
      return listed.data.map((task) => ({
        id: task.id,
        title: task.title,
        workspacePath: task.workspacePath,
        kind: task.kind,
      }));
    });
    const worktree = tasks.find((task) => task.title === 'Checkout redesign');
    if (!worktree) throw new Error('the worktree task was not created');

    // Uncommitted work: two staged files, a changed README and a new module.
    write(
      worktree.workspacePath,
      'src/cart.js',
      `import { roundMoney } from './money.js';

export function total(items) {
  const sum = items.reduce((total, item) => total + item.price * item.quantity, 0);
  return roundMoney(sum);
}

export function applyDiscount(items, pct) {
  return items.map((item) => ({
    ...item,
    price: roundMoney(item.price * (1 - pct / 100)),
  }));
}
`,
    );
    write(
      worktree.workspacePath,
      'src/cart.test.js',
      `import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDiscount, total } from './cart.js';

test('sums price times quantity', () => {
  assert.equal(total([{ price: 10, quantity: 2 }]), 20);
});

test('rounds the total once, not every line', () => {
  assert.equal(total([{ price: 0.1, quantity: 1 }, { price: 0.2, quantity: 1 }]), 0.3);
});

test('applies a percentage discount', () => {
  const items = applyDiscount([{ price: 20, quantity: 1 }], 10);
  assert.equal(items[0].price, 18);
});
`,
    );
    write(
      worktree.workspacePath,
      'src/checkout/summary.js',
      `import { formatMoney } from '../money.js';
import { total } from '../cart.js';

export function summary(items) {
  return { total: formatMoney(total(items)), lines: items.length };
}
`,
    );
    write(
      worktree.workspacePath,
      'README.md',
      '# acme-shop\n\nThe storefront and its checkout. Prices arrive as cents from the catalog API and\nare formatted in the UI.\n\nThe checkout summary is built in `src/checkout/summary.js`.\n',
    );
    const wt = worktree.workspacePath;
    // Two commits on the task branch, so the branch view has history and ahead/behind.
    write(
      wt,
      'src/checkout/summary.js',
      `import { formatMoney } from '../money.js';\nimport { total } from '../cart.js';\n\nexport function summary(items) {\n  return { total: formatMoney(total(items)), lines: items.length };\n}\n`,
    );
    git(['add', 'src/checkout/summary.js'], wt);
    git(
      [
        '-c',
        'user.name=Nest',
        '-c',
        'user.email=nest@example.com',
        'commit',
        '-m',
        'feat(checkout): add the order summary',
      ],
      wt,
    );
    write(
      wt,
      'src/cart.js',
      `import { roundMoney } from './money.js';\n\nexport function total(items) {\n  const sum = items.reduce((total, item) => total + item.price * item.quantity, 0);\n  return roundMoney(sum);\n}\n\nexport function applyDiscount(items, pct) {\n  return items.map((item) => ({\n    ...item,\n    price: roundMoney(item.price * (1 - pct / 100)),\n  }));\n}\n`,
    );
    write(
      wt,
      'src/cart.test.js',
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { applyDiscount, total } from './cart.js';\n\ntest('sums price times quantity', () => {\n  assert.equal(total([{ price: 10, quantity: 2 }]), 20);\n});\n\ntest('rounds the total once, not every line', () => {\n  assert.equal(total([{ price: 0.1, quantity: 1 }, { price: 0.2, quantity: 1 }]), 0.3);\n});\n\ntest('applies a percentage discount', () => {\n  const items = applyDiscount([{ price: 20, quantity: 1 }], 10);\n  assert.equal(items[0].price, 18);\n});\n`,
    );
    git(['add', 'src/cart.js', 'src/cart.test.js'], wt);
    git(
      [
        '-c',
        'user.name=Nest',
        '-c',
        'user.email=nest@example.com',
        'commit',
        '-m',
        'fix(checkout): round the total once',
      ],
      wt,
    );
    // Uncommitted work on top: the README edit, a changed module and an untracked file.
    write(
      wt,
      'README.md',
      '# acme-shop\n\nThe storefront and its checkout. Prices arrive as cents from the catalog API and\nare formatted in the UI.\n\nThe checkout summary is built in `src/checkout/summary.js`.\n',
    );
    write(
      wt,
      'src/checkout/receipt.js',
      `import { total } from '../cart.js';\n\nexport function receipt(items) {\n  return { lines: items.length, total: total(items) };\n}\n`,
    );
    const archived = await page.evaluate(async (taskId) => {
      const result = await window.nest!.invoke('tasks.archive', { taskId });
      if (!result.ok) throw new Error(result.error.message);
    }, archivedId);
    expect(archived).toBeUndefined();

    // Reload onto the prepared state and open the scenario task.
    await page.reload();
    await page.waitForSelector('.app', { timeout: 60_000 });
    await page.locator(`[data-testid="workspace-card"]`, { hasText: 'Checkout redesign' }).click();
    await page.waitForTimeout(800);

    // 01 — the whole window: cards, terminal, source control.
    await runInShell(page, ['git status -sb', 'node --test']);
    await shot(page, '01-workspace');

    // 03 — the workspace panel on its own, for the tasks page.
    await shotOf(page, '.sidebar', '03-workspace-panel');

    // 16 — selecting output in the terminal reveals the selection actions.
    const screen = await page.locator('.terminal-view.active .xterm-screen').boundingBox();
    if (!screen) throw new Error('the terminal screen is not rendered');
    // Drag across the green test-result lines in the middle of the scrollback.
    await page.mouse.move(screen.x + 8, screen.y + 150);
    await page.mouse.down();
    await page.mouse.move(screen.x + 330, screen.y + 195, { steps: 12 });
    await page.mouse.up();
    await expect(page.locator('.terminal-selection-actions')).toBeVisible({ timeout: 15_000 });
    await shot(page, '16-terminal-selection');

    // 16b — Ask Agent about the selected terminal output.
    await page.locator('[data-testid="terminal-ask-agent-btn"]').click();
    await expect(page.locator('[data-testid="ask-agent-dialog"]')).toBeVisible({
      timeout: 30_000,
    });
    await page.waitForTimeout(400);
    await shot(page, '16-terminal-ask-agent');
    await page.locator('[data-testid="ask-agent-cancel"]').click();

    // 12 — the start screen of a workspace without sessions.
    await page.locator(`[data-testid="workspace-card"]`, { hasText: 'Search filters' }).click();
    await expect(page.locator('.start-screen')).toBeVisible({ timeout: 30_000 });
    await shot(page, '12-start-screen');
    await page.locator(`[data-testid="workspace-card"]`, { hasText: 'Checkout redesign' }).click();

    // 02 — the new task dialog with a filled title and its preview.
    await page.getByRole('button', { name: 'New task' }).first().click();
    const dialog = page.locator('.modal');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Title').fill('Discount tiers');
    await expect(dialog.locator('[data-testid="preview-folder"]')).toBeVisible();
    await shot(page, '02-new-task');
    await dialog.getByRole('button', { name: 'Close' }).first().click();

    // 04 — the terminal with its tab strip.
    await shot(page, '04-terminal');

    // 06 — Source Control alone.
    await shotOf(page, '[data-testid="source-control-panel"]', '06-source-control');

    // 05 — the diff in the centre with a line note. Open it from the Source
    // Control menu so the active workspace is the one with the changes.
    await page.locator('.source-control-head .panel-menu-trigger').click();
    await page.getByRole('menuitem', { name: 'Open diff' }).click();
    await expect(page.locator('.cm-comment-add-btn').first()).toBeVisible({ timeout: 30_000 });
    // Syntax highlighting arrives asynchronously and re-renders the gutter.
    await page.waitForTimeout(2_500);
    await page.locator('.cm-comment-add-btn:not([disabled])').nth(2).click();
    await page
      .locator('.comment-composer textarea')
      .fill('Round once at the end — the per-line rounding is what made the cent disappear.');
    await page.getByRole('button', { name: 'Add comment' }).dispatchEvent('click');
    await expect(page.locator('.comment-thread')).toHaveCount(1);
    await page.waitForTimeout(600);
    await shot(page, '05-diff-comment');

    // 17 — the review notes drawer: tabs by lifecycle and the bulk cleanup.
    await page.locator('[data-testid="diff-file-note"][data-path="README.md"]').click();
    const fileComposer = page.getByTestId('diff-file-composer');
    await expect(fileComposer).toBeVisible();
    await fileComposer
      .locator('textarea')
      .fill('The checkout summary link belongs in the setup section too.');
    await page.getByRole('button', { name: 'Add comment' }).dispatchEvent('click');
    await expect(page.locator('.comment-thread')).toHaveCount(2);
    await page.getByTestId('diff-notes-toggle').click();
    await expect(page.getByTestId('notes-drawer')).toBeVisible();
    await page.waitForTimeout(400);
    await shot(page, '17-notes-drawer');
    await page.getByTestId('notes-drawer-close').click();

    // 07 — the Branches subview.
    await page.locator('#right-tab-source-control').click();
    await page.locator('[data-testid="sc-open-branches"]').click();
    await expect(page.locator('[data-testid="branches-panel"]')).toBeVisible({ timeout: 30_000 });
    await shot(page, '07-branches');
    await page.getByRole('button', { name: '← Source Control' }).click();

    // 08 — the Git graph in the centre.
    await page.locator('.source-control-head .panel-menu-trigger').click();
    await page.getByRole('menuitem', { name: 'Git graph (all branches)' }).click();
    await expect(page.locator('[data-testid="center-graph-tab"]')).toHaveAttribute(
      'aria-selected',
      'true',
      { timeout: 30_000 },
    );
    await page.waitForTimeout(1_200);
    await shot(page, '08-graph');

    // 09 — Files with a preview.
    await page.locator('#right-tab-files').click();
    await page.waitForTimeout(600);
    await page.locator('.tree-dir[title="src"]').click();
    await page.locator('.tree-dir[title="src/checkout"]').click();
    await page.locator('.tree-file[data-file-path="src/cart.js"]').click();
    await page.waitForTimeout(1_500);
    await shot(page, '09-files');

    // 10 — Settings.
    const settings = page.locator('.settings-modal');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(settings).toBeVisible();
    await page.waitForTimeout(600);
    await shot(page, '10-settings');

    // 18 — the built-in System Monitor plugin, installed from Extensions.
    await settings.getByRole('tab', { name: 'Extensions', exact: true }).click();
    const offer = page.locator('.extensions-bundled-item').filter({ hasText: 'System Monitor' });
    await expect(offer).toBeVisible({ timeout: 30_000 });
    await offer.getByRole('button', { name: 'Install', exact: true }).click();
    const monitorRow = page.locator('.extensions-item').filter({ hasText: 'System Monitor' });
    await expect(monitorRow).toBeVisible({ timeout: 60_000 });
    await monitorRow.getByRole('button', { name: 'Approve & Enable' }).click();
    await expect(monitorRow.locator('.extensions-badge')).toHaveText('active', { timeout: 60_000 });
    await shot(page, '18-system-monitor-settings');

    // 19 — the terminal colour scheme picker with its swatch preview.
    await settings.getByRole('tab', { name: 'Terminal', exact: true }).click();
    const scheme = settings.getByRole('combobox', { name: 'Color scheme' });
    await scheme.scrollIntoViewIfNeeded();
    await scheme.click();
    await expect(page.getByRole('listbox', { name: 'Terminal colour schemes' })).toBeVisible();
    await page.waitForTimeout(400);
    await shot(page, '19-terminal-schemes');
    await page.keyboard.press('Escape');

    await settings.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(settings).toHaveCount(0);

    // 18b — the Resources panel the plugin draws, opened from the status bar.
    const monitorPill = page.locator('.status-plugin-item').filter({ hasText: /CPU \d+%/ });
    await expect(monitorPill).toHaveCount(1, { timeout: 60_000 });
    await monitorPill.click();
    const resources = page.locator('.right-body .plugin-panel');
    await expect(resources).toContainText('System Resources', { timeout: 30_000 });
    // The wiki page describes the sections, so the shot keeps the machine load
    // the panel opens with and expands the machine table that starts collapsed.
    await expect(resources.locator('[data-testid="plugin-section-machine"]')).toHaveAttribute(
      'aria-expanded',
      'true',
      { timeout: 30_000 },
    );
    const machineProcesses = resources.locator('[data-testid="plugin-section-machine-processes"]');
    await expect(machineProcesses).toHaveAttribute('aria-expanded', 'false', { timeout: 30_000 });
    await machineProcesses.click();
    await expect(machineProcesses).toHaveAttribute('aria-expanded', 'true', { timeout: 30_000 });
    await page.waitForTimeout(2_500);
    await shot(page, '18-system-monitor');
    await page.locator('#right-tab-source-control').click();

    // 13 — the branch diff: the whole branch against its base.
    await page.locator('#right-tab-source-control').click();
    await page.locator('[data-testid="sc-open-branch-diff"]').click();
    await expect(page.locator('[data-testid="branch-diff-panel"]')).toBeVisible({
      timeout: 30_000,
    });
    await page.waitForTimeout(1_500);
    await shot(page, '13-branch-diff');

    // 15 — Ask Agent from the branch diff: what is sent and to which session.
    await page.getByTestId('branch-diff-ask').click();
    await expect(page.locator('[data-testid="ask-agent-dialog"]')).toBeVisible({
      timeout: 30_000,
    });
    await page.waitForTimeout(400);
    await shot(page, '15-ask-agent');
    await page.locator('[data-testid="ask-agent-cancel"]').click();

    // 14 — the new-tab picker with the installed profiles.
    await page.locator('.terminal-new-caret').click();
    await expect(page.locator('.new-tab-menu')).toBeVisible();
    await page.waitForTimeout(400);
    await shot(page, '14-new-tab');
    await page.keyboard.press('Escape');

    // 11 — the command palette.
    await page.keyboard.press('Control+Shift+P');
    await page.locator('.palette-search input').fill('task');
    await shot(page, '11-palette');
    await page.keyboard.press('Escape');

    // 20 — the Database tab. The demo repository has no server behind it, so a
    // tiny fake MySQL answers the handshake, the sidebar lookups, Describe and
    // one paged SELECT; the driver, the cursor and the grid are the real ones.
    const mysql = await startFakeMysql();
    try {
      // The connections live in the right column's Database section: open it
      // from the rail when collapsed, then create the connection in the dialog
      // so the panel refreshes itself.
      const databaseTab = page.locator('#right-tab-database');
      if (!(await databaseTab.isVisible())) {
        await page.getByRole('button', { name: 'Expand right panel' }).click();
      }
      await databaseTab.click();
      await expect(page.getByTestId('db-manage')).toBeVisible();

      await page.getByTestId('db-manage-add').click();
      const connDialog = page.getByTestId('db-connection-dialog');
      await expect(connDialog).toBeVisible();
      await connDialog
        .getByRole('group', { name: 'Database kind' })
        .getByRole('button', { name: /MySQL/ })
        .click();
      await connDialog.getByLabel('Name', { exact: true }).fill('acme-shop');
      await connDialog.getByLabel('Database', { exact: true }).fill('acme_shop');
      await connDialog.getByLabel('Host', { exact: true }).fill('127.0.0.1');
      await connDialog.getByLabel('Port', { exact: true }).fill(String(mysql.port));
      await connDialog.getByLabel('User', { exact: true }).fill('demo');
      await connDialog.getByLabel('Password', { exact: true }).fill('demo');
      await connDialog.getByRole('button', { name: 'Save connection' }).click();
      await expect(connDialog).toHaveCount(0);
      await expect(
        page.getByTestId('db-manage-connection').filter({ hasText: 'acme-shop' }),
      ).toBeVisible({ timeout: 10_000 });

      await page.getByTestId('db-new-query').click();
      await expect(page.getByTestId('db-panel')).toBeVisible({ timeout: 30_000 });
      const sidebar = page.getByTestId('db-sidebar');
      const shop = page
        .locator('.db-tree-db')
        .filter({ has: page.locator('.db-tree-name', { hasText: /^acme_shop$/ }) });
      await expect(shop.locator('.db-tree-db-name')).toBeVisible({ timeout: 30_000 });
      await shop.locator('.db-tree-twisty').click();
      await expect(sidebar.getByRole('button', { name: 'orders', exact: true })).toBeVisible({
        timeout: 30_000,
      });

      const editor = page.locator('[data-testid="db-editor"] .cm-content');
      await editor.click();
      await page.keyboard.press('Control+A');
      await page.keyboard.insertText(
        [
          'SELECT o.id, c.email, o.status, o.total_cents',
          'FROM orders o',
          'JOIN customers c ON c.id = o.customer_id',
          "WHERE o.status = 'paid'",
          'ORDER BY o.placed_at DESC',
        ].join('\n'),
      );
      // The editor offers completions while typing; close the popup so it does not cover the grid.
      await page.waitForTimeout(300);
      if ((await page.locator('.cm-tooltip-autocomplete').count()) > 0) {
        await page.keyboard.press('Escape');
      }
      await expect(page.getByTestId('db-panel')).toBeVisible();
      await page.getByTestId('db-run').click();
      await expect(page.getByTestId('db-load-more')).toBeVisible({ timeout: 30_000 });
      // Describe folds the right panel; make sure this shot shows it open.
      const foldToggle = page.getByRole('button', { name: 'Expand right panel' });
      if ((await foldToggle.count()) > 0) {
        await foldToggle.click();
      }
      await expect(sidebar.getByRole('button', { name: 'orders', exact: true })).toBeVisible();
      await page.waitForTimeout(600);
      await shot(page, '20-database');

      // 21 — Describe: the right column shows the columns, indexes and keys.
      await sidebar.getByRole('button', { name: 'orders', exact: true }).click();
      await expect(page.locator('.db-desc-name')).toBeVisible({ timeout: 30_000 });
      await expect(page.locator('.db-desc-colname').first()).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(600);
      await shot(page, '21-database-describe');
    } finally {
      await mysql.close();
    }
  } finally {
    await app.close().catch(() => undefined);
  }
});
