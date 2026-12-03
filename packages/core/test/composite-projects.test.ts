import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createCore, migrate, NestError, openDatabase, type Core } from '../src/index.js';
import { migrations } from '../src/db/migrations.js';
import * as gitExec from '../src/git/exec.js';
import './gitEnv.js';

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-composite-')));
const cores: Core[] = [];
let scratchCount = 0;

afterAll(() => {
  for (const core of cores) {
    try {
      core.close();
    } catch {
      // an already closed core is fine
    }
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

/** Fresh directory below the temp root; every test owns its own tree. */
function scratch(label: string): string {
  scratchCount += 1;
  const dir = path.join(tempRoot, `${scratchCount}-${label}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function commit(cwd: string, message = 'initial'): void {
  git(
    [
      '-c',
      'user.name=Nest Test',
      '-c',
      'user.email=nest-test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--no-verify',
      '-m',
      message,
    ],
    cwd,
  );
}

/** Repository with one commit on `main`. */
function repoWithCommit(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true });
  git(['init', '-b', 'main'], dirPath);
  writeFileSync(path.join(dirPath, 'README.md'), '# fixture\n', 'utf8');
  git(['add', '.'], dirPath);
  commit(dirPath);
  return dirPath;
}

/** Repository without any commit, so HEAD is unborn. */
function emptyRepo(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true });
  git(['init', '-b', 'main'], dirPath);
  return dirPath;
}

function bareRepo(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true });
  git(['init', '--bare', '-b', 'main'], dirPath);
  return dirPath;
}

/** A linked worktree of `mainRepo`, which cannot be registered as a project. */
function linkedWorktree(mainRepo: string, target: string, branch = 'feature'): string {
  git(['worktree', 'add', '-b', branch, target], mainRepo);
  return target;
}

function plainDirectory(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true });
  writeFileSync(path.join(dirPath, 'notes.txt'), 'not a repository\n', 'utf8');
  return dirPath;
}

let coreCount = 0;

function makeCore(label: string): Core {
  coreCount += 1;
  const core = createCore({
    dbPath: path.join(tempRoot, `${label}-${coreCount}.db`),
    worktreesRoot: path.join(tempRoot, `${label}-${coreCount}-worktrees`),
    fakeHarnessScript,
  });
  cores.push(core);
  return core;
}

function countRows(core: Core, sql: string, ...params: string[]): number {
  const row = core.db.prepare(sql).get(...params) as { count: number | bigint } | undefined;
  return Number(row?.count ?? 0);
}

describe('projects.add', () => {
  it('registers a main checkout and its checkout task', async () => {
    const core = makeCore('add-main');
    const repo = repoWithCommit(scratch('add-main-repo'));

    const { project, checkout } = await core.projects.add(repo);

    expect(project.path).toBe(repo);
    expect(project.name).toBe(path.basename(repo));
    expect(project.defaultBaseRef).toBe('main');
    expect(checkout).toMatchObject({
      projectId: project.id,
      kind: 'checkout',
      workspacePath: repo,
      branch: 'main',
      status: 'active',
    });
    expect(core.projects.findByPath(repo)?.id).toBe(project.id);
  });

  it('registers live nested and sibling Git worktrees as ordinary tasks', async () => {
    const core = makeCore('external-worktrees');
    const parent = scratch('external-worktrees');
    const repo = repoWithCommit(path.join(parent, 'main'));
    const nested = linkedWorktree(repo, path.join(repo, 'worktrees', 'nested'), 'feature/nested');
    const sibling = path.join(parent, 'sibling worktree');
    git(['worktree', 'add', '--detach', sibling], repo);
    const missing = linkedWorktree(repo, path.join(parent, 'missing'), 'missing');
    rmSync(missing, { recursive: true, force: true });
    const unrelated = linkedWorktree(repo, path.join(parent, 'unrelated'), 'unrelated');
    rmSync(unrelated, { recursive: true, force: true });
    repoWithCommit(unrelated);

    const { project } = await core.projects.add(repo);
    const tasks = core.tasks.list(project.id);
    expect(tasks).toHaveLength(3);
    expect(tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workspacePath: nested,
          branch: 'feature/nested',
          kind: 'worktree',
          slug: 'nested',
          baseRef: null,
        }),
        expect.objectContaining({ workspacePath: sibling, branch: 'HEAD', kind: 'worktree' }),
      ]),
    );
    const external = tasks.find((task) => task.workspacePath === sibling)!;
    await expect(core.tasks.setup(external.id)).resolves.toMatchObject({ setupError: null });
    await core.tasks.archive(external.id);

    expect(await core.tasks.syncLinkedWorktrees()).toBe(false);
    expect(core.tasks.list(project.id)).toHaveLength(3);
    expect(core.tasks.get(external.id).status).toBe('archived');
    expect(existsSync(sibling)).toBe(true);
    core.tasks.restore(external.id);
    writeFileSync(path.join(sibling, 'dirty.txt'), 'local change');
    await expect(core.tasks.remove(external.id)).rejects.toMatchObject({ code: 'workspace_dirty' });
    await core.tasks.remove(external.id, { force: true });
    expect(existsSync(sibling)).toBe(false);
  });

  it('backfills a previously registered project and leaves managed tasks unchanged', async () => {
    const core = makeCore('backfill-worktrees');
    const repo = repoWithCommit(scratch('backfill-main'));
    const { project } = await core.projects.add(repo);
    const external = linkedWorktree(repo, path.join(scratch('backfill-linked'), 'linked'));
    const [managed, changed] = await Promise.all([
      core.tasks.create({ projectId: project.id, title: 'Linked' }),
      core.tasks.syncLinkedWorktrees(),
    ]);

    expect(changed).toBe(true);
    const gitCalls = vi.spyOn(gitExec, 'git');
    const metadataCalls = vi.spyOn(gitExec, 'gitOrNull');
    try {
      expect(await core.tasks.syncLinkedWorktrees()).toBe(false);
      expect(gitCalls.mock.calls.map(([, args]) => args)).toEqual([
        ['worktree', 'list', '--porcelain', '-z'],
      ]);
      expect(metadataCalls).not.toHaveBeenCalled();
    } finally {
      gitCalls.mockRestore();
      metadataCalls.mockRestore();
    }
    expect(core.tasks.list(project.id)).toHaveLength(3);
    expect(core.tasks.get(managed.id)).toEqual(managed);
    expect(core.tasks.list(project.id)).toContainEqual(
      expect.objectContaining({ workspacePath: external, kind: 'worktree', slug: 'linked-2' }),
    );
  });

  it('resolves a subfolder of a main checkout to that checkout', async () => {
    const core = makeCore('add-subfolder');
    const repo = repoWithCommit(scratch('add-subfolder-repo'));
    const nested = path.join(repo, 'packages', 'app');
    mkdirSync(nested, { recursive: true });

    const { project } = await core.projects.add(nested);

    expect(project.path).toBe(repo);
    expect(core.projects.list()).toHaveLength(1);
  });

  it('rejects a linked worktree and a folder inside one', async () => {
    const core = makeCore('add-linked');
    const main = repoWithCommit(scratch('add-linked-main'));
    const linked = linkedWorktree(main, path.join(tempRoot, `${scratchCount}-linked-wt`));
    const inside = path.join(linked, 'src');
    mkdirSync(inside, { recursive: true });

    await expect(core.projects.add(linked)).rejects.toMatchObject({ code: 'linked_worktree' });
    await expect(core.projects.add(inside)).rejects.toMatchObject({ code: 'linked_worktree' });
    expect(core.projects.list()).toEqual([]);
  });

  it('rejects a bare repository', async () => {
    const core = makeCore('add-bare');
    const bare = bareRepo(scratch('add-bare-repo'));

    await expect(core.projects.add(bare)).rejects.toMatchObject({ code: 'bare_repository' });
    expect(core.projects.list()).toEqual([]);
  });

  it('rejects an unborn repository, a plain folder and a duplicate', async () => {
    const core = makeCore('add-refusals');
    const unborn = emptyRepo(scratch('add-unborn'));
    const plain = plainDirectory(scratch('add-plain'));
    const repo = repoWithCommit(scratch('add-duplicate'));
    const missing = path.join(tempRoot, 'does-not-exist');

    await expect(core.projects.add(unborn)).rejects.toMatchObject({ code: 'empty_repository' });
    await expect(core.projects.add(plain)).rejects.toMatchObject({ code: 'not_a_repository' });
    await expect(core.projects.add(missing)).rejects.toMatchObject({ code: 'not_a_directory' });

    await core.projects.add(repo);
    await expect(core.projects.add(repo)).rejects.toMatchObject({ code: 'project_exists' });
    expect(core.projects.list()).toHaveLength(1);
  });
});

describe('projects.discover', () => {
  it('enriches candidates with what the database already knows', async () => {
    const core = makeCore('discover');
    const root = scratch('discover-root');
    const added = repoWithCommit(path.join(root, 'added'));
    repoWithCommit(path.join(root, 'fresh'));
    emptyRepo(path.join(root, 'unborn'));
    plainDirectory(path.join(root, 'plain'));
    const bare = bareRepo(path.join(root, 'mirror.git'));

    await core.projects.add(added);

    const result = await core.projects.discover(root);
    const byRelative = new Map(result.candidates.map((entry) => [entry.relativePath, entry]));

    expect(result.rootPath).toBe(root);
    expect(result.rootName).toBe(path.basename(root));
    expect(result.rootAlreadySaved).toBe(false);
    expect(result.enclosingRepoPath).toBeNull();
    expect(result.enclosingProjectId).toBeNull();
    expect(result.complete).toBe(true);
    expect(result.truncated).toBe(false);

    expect([...byRelative.keys()]).toEqual(['added', 'fresh', 'unborn']);
    expect(byRelative.get('added')).toMatchObject({
      alreadyAdded: true,
      eligible: true,
      reason: null,
      isSubmodule: false,
    });
    expect(byRelative.get('added')?.existingProjectId).toBe(core.projects.findByPath(added)?.id);
    expect(byRelative.get('fresh')).toMatchObject({
      alreadyAdded: false,
      existingProjectId: null,
      eligible: true,
      reason: null,
    });
    expect(byRelative.get('unborn')).toMatchObject({
      alreadyAdded: false,
      eligible: false,
      reason: 'empty_repository',
    });
    expect(result.warnings.map((warning) => warning.code).sort()).toEqual([
      'bare_repository',
      'empty_repository',
    ]);
    expect(result.warnings.some((warning) => warning.path === bare)).toBe(true);

    await core.projects.import({ rootPath: root, paths: [] });
    await expect(core.projects.discover(root)).resolves.toMatchObject({ rootAlreadySaved: true });
  });

  it('reports the enclosing checkout of a plain subfolder', async () => {
    const core = makeCore('discover-enclosing');
    const repo = repoWithCommit(scratch('discover-enclosing-repo'));
    const nested = path.join(repo, 'packages', 'app');
    mkdirSync(nested, { recursive: true });

    const before = await core.projects.discover(nested);
    expect(before.candidates).toEqual([]);
    expect(before.enclosingRepoPath).toBe(repo);
    expect(before.enclosingProjectId).toBeNull();

    const { project } = await core.projects.add(repo);
    const after = await core.projects.discover(nested);
    expect(after.enclosingRepoPath).toBe(repo);
    expect(after.enclosingProjectId).toBe(project.id);
  });
});

describe('projects.import', () => {
  it('registers the valid subset, keeps the root and reports every skip', async () => {
    const core = makeCore('import-subset');
    const root = scratch('import-subset-root');
    const first = repoWithCommit(path.join(root, 'first'));
    const second = repoWithCommit(path.join(root, 'second'));
    emptyRepo(path.join(root, 'unborn'));
    plainDirectory(path.join(root, 'plain'));

    const result = await core.projects.import({
      rootPath: root,
      paths: [
        path.join(root, 'first'),
        path.join(root, 'second'),
        path.join(root, 'unborn'),
        path.join(root, 'plain'),
      ],
    });

    expect(result.root).toMatchObject({ path: root });
    expect(result.added.map((entry) => entry.path).sort()).toEqual([first, second].sort());
    expect(result.added.map((entry) => entry.relativePath).sort()).toEqual(['first', 'second']);
    expect(result.existing).toEqual([]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ relativePath: 'unborn', reason: 'empty_repository' }),
      expect.objectContaining({ relativePath: 'plain', reason: 'not_a_repository' }),
    ]);

    // One transaction per repository: both projects and both checkout tasks exist.
    expect(countRows(core, 'SELECT COUNT(*) AS count FROM projects')).toBe(2);
    expect(countRows(core, "SELECT COUNT(*) AS count FROM tasks WHERE kind = 'checkout'")).toBe(2);
    for (const entry of result.added) {
      expect(entry.project.path).toBe(entry.path);
      expect(entry.checkout).toMatchObject({
        projectId: entry.project.id,
        kind: 'checkout',
        workspacePath: entry.path,
      });
      expect(core.projects.checkout(entry.project.id)?.id).toBe(entry.checkout.id);
    }
    expect(core.projects.listRoots()).toEqual([
      expect.objectContaining({ path: root, id: result.root?.id }),
    ]);
  });

  it('reuses an existing registration without moving it or changing its ids', async () => {
    const core = makeCore('import-existing');
    const root = scratch('import-existing-root');
    const first = repoWithCommit(path.join(root, 'first'));
    const second = repoWithCommit(path.join(root, 'second'));

    const before = await core.projects.add(first);
    const beforeCheckout = core.projects.checkout(before.project.id);
    // Sidebar order is user state: an import must never rewrite it.
    core.projects.reorder([before.project.id]);

    const result = await core.projects.import({
      rootPath: root,
      paths: [first, second],
    });

    expect(result.added.map((entry) => entry.path)).toEqual([second]);
    expect(result.existing).toEqual([
      expect.objectContaining({ path: first, relativePath: 'first', project: before.project }),
    ]);
    expect(result.existing[0]?.checkout?.id).toBe(beforeCheckout?.id);
    expect(core.projects.get(before.project.id)).toMatchObject({
      id: before.project.id,
      sortOrder: 0,
      path: first,
    });
    expect(core.projects.checkout(before.project.id)?.id).toBe(beforeCheckout?.id);

    // A repeat import adds nothing and still keeps the ids and the order.
    const again = await core.projects.import({ rootPath: root, paths: [first, second] });
    expect(again.added).toEqual([]);
    expect(again.existing).toHaveLength(2);
    expect(again.root?.id).toBe(result.root?.id);
    expect(core.projects.list()).toHaveLength(2);
    expect(countRows(core, 'SELECT COUNT(*) AS count FROM projects')).toBe(2);
  });

  it('persists the confirmed root even when every repository already exists', async () => {
    const core = makeCore('import-existing-root');
    const root = scratch('import-existing-root-dir');
    const first = repoWithCommit(path.join(root, 'first'));
    await core.projects.add(first);

    const result = await core.projects.import({ rootPath: root, paths: [first] });

    expect(result.added).toEqual([]);
    expect(result.existing).toHaveLength(1);
    expect(result.root).toMatchObject({ path: root });
    expect(core.projects.listRoots()).toHaveLength(1);
  });

  it('skips a root when the caller does not want it saved', async () => {
    const core = makeCore('import-no-root');
    const root = scratch('import-no-root-dir');
    const repo = repoWithCommit(path.join(root, 'repo'));

    const result = await core.projects.import({ rootPath: root, paths: [repo], saveRoot: false });

    expect(result.root).toBeNull();
    expect(result.added).toHaveLength(1);
    expect(core.projects.listRoots()).toEqual([]);
  });

  it('revalidates every confirmed path and keeps the valid ones of the batch', async () => {
    const core = makeCore('import-revalidate');
    const root = scratch('import-revalidate-root');
    const valid = repoWithCommit(path.join(root, 'valid'));
    const outside = repoWithCommit(scratch('import-revalidate-outside'));
    const deleted = path.join(root, 'deleted');
    const nonRepo = plainDirectory(path.join(root, 'non-repo'));
    const unborn = emptyRepo(path.join(root, 'unborn'));
    const bare = bareRepo(path.join(root, 'mirror.git'));
    const nested = repoWithCommit(path.join(root, 'nested'));
    mkdirSync(path.join(nested, 'pkg'), { recursive: true });

    // A main checkout is replaced by a linked worktree between preview and import.
    const swapped = repoWithCommit(path.join(root, 'swapped'));
    rmSync(swapped, { recursive: true, force: true });
    linkedWorktree(nested, swapped, 'swapped-branch');

    const result = await core.projects.import({
      rootPath: root,
      paths: [
        valid,
        outside,
        deleted,
        nonRepo,
        unborn,
        bare,
        path.join(nested, 'pkg'),
        swapped,
        valid,
      ],
    });

    const byRelative = new Map(result.skipped.map((entry) => [entry.relativePath, entry]));
    expect(result.added.map((entry) => entry.relativePath)).toEqual(['valid']);
    expect(result.added[0]?.path).toBe(valid);
    expect(byRelative.get('deleted')?.reason).toBe('not_a_directory');
    expect(byRelative.get('non-repo')?.reason).toBe('not_a_repository');
    expect(byRelative.get('unborn')?.reason).toBe('empty_repository');
    expect(byRelative.get('mirror.git')?.reason).toBe('bare_repository');
    expect(byRelative.get('nested/pkg')?.reason).toBe('not_a_repository');
    expect(byRelative.get('swapped')?.reason).toBe('linked_worktree');
    expect(result.skipped.some((entry) => entry.reason === 'outside_root')).toBe(true);
    expect(result.skipped.some((entry) => entry.reason === 'duplicate_path')).toBe(true);

    // Only the valid repository was registered, and the batch kept going after
    // every skip.
    expect(core.projects.list().map((project) => project.path)).toEqual([valid]);
    expect(countRows(core, 'SELECT COUNT(*) AS count FROM projects')).toBe(1);
  });

  it('reports a candidate that is not inside the root', async () => {
    const core = makeCore('import-outside');
    const root = scratch('import-outside-root');
    const repo = repoWithCommit(path.join(root, 'repo'));
    const outside = repoWithCommit(scratch('import-outside-other'));

    const result = await core.projects.import({
      rootPath: root,
      paths: [repo, outside, path.join(root, '..', path.basename(outside))],
    });

    expect(result.added.map((entry) => entry.path)).toEqual([repo]);
    expect(result.skipped.map((entry) => entry.reason)).toEqual(['outside_root', 'outside_root']);
    expect(core.projects.list()).toHaveLength(1);
  });

  it('treats a repeated path inside one batch as a duplicate', async () => {
    const core = makeCore('import-duplicate');
    const root = scratch('import-duplicate-root');
    const repo = repoWithCommit(path.join(root, 'repo'));

    const result = await core.projects.import({
      rootPath: root,
      paths: [repo, repo, path.join(root, 'repo', '.')],
    });

    expect(result.added).toHaveLength(1);
    expect(result.skipped.map((entry) => entry.reason)).toEqual([
      'duplicate_path',
      'duplicate_path',
    ]);
    expect(core.projects.list()).toHaveLength(1);
  });

  it('survives two imports of the same batch at once', async () => {
    const core = makeCore('import-concurrent');
    const root = scratch('import-concurrent-root');
    const first = repoWithCommit(path.join(root, 'first'));
    const second = repoWithCommit(path.join(root, 'second'));

    const [left, right] = await Promise.all([
      core.projects.import({ rootPath: root, paths: [first, second] }),
      core.projects.import({ rootPath: root, paths: [first, second] }),
    ]);

    expect(left.added.length + left.existing.length).toBe(2);
    expect(right.added.length + right.existing.length).toBe(2);
    expect(left.skipped).toEqual([]);
    expect(right.skipped).toEqual([]);
    expect(countRows(core, 'SELECT COUNT(*) AS count FROM projects')).toBe(2);
    expect(countRows(core, "SELECT COUNT(*) AS count FROM tasks WHERE kind = 'checkout'")).toBe(2);
    expect(core.projects.listRoots()).toHaveLength(1);
    expect(left.root?.id).toBe(right.root?.id);
  });

  it('persists composite roots across a restart', async () => {
    const root = scratch('import-restart-root');
    const repo = repoWithCommit(path.join(root, 'repo'));
    const dbPath = path.join(tempRoot, 'import-restart.db');
    const worktreesRoot = path.join(tempRoot, 'import-restart-worktrees');

    const first = createCore({ dbPath, worktreesRoot, fakeHarnessScript });
    const imported = await first.projects.import({ rootPath: root, paths: [repo] });
    const projectId = imported.added[0]?.project.id;
    first.close();

    const second = createCore({ dbPath, worktreesRoot, fakeHarnessScript });
    cores.push(second);
    expect(second.projects.listRoots()).toEqual([
      expect.objectContaining({ id: imported.root?.id, path: root }),
    ]);
    expect(second.projects.list()).toHaveLength(1);
    expect(second.projects.get(projectId ?? '')).toMatchObject({ path: repo });
    await expect(second.projects.discover(root)).resolves.toMatchObject({ rootAlreadySaved: true });
  });
});

describe('composite roots', () => {
  it('lists roots in creation order and removes only the root row', async () => {
    const core = makeCore('roots');
    const firstRoot = scratch('roots-first');
    const secondRoot = scratch('roots-second');
    const firstRepo = repoWithCommit(path.join(firstRoot, 'repo'));
    const secondRepo = repoWithCommit(path.join(secondRoot, 'repo'));

    const first = await core.projects.import({ rootPath: firstRoot, paths: [firstRepo] });
    const second = await core.projects.import({ rootPath: secondRoot, paths: [secondRepo] });

    expect(core.projects.listRoots().map((root) => root.id)).toEqual([
      first.root?.id,
      second.root?.id,
    ]);
    expect(core.projects.findRootByPath(firstRoot)?.id).toBe(first.root?.id);
    expect(core.projects.findRootByPath(path.join(tempRoot, 'nowhere'))).toBeNull();

    const projectsBefore = core.projects.list();
    const tasksBefore = core.tasks.list();

    core.projects.removeRoot(first.root?.id ?? '');

    expect(core.projects.listRoots().map((root) => root.id)).toEqual([second.root?.id]);
    expect(core.projects.list()).toEqual(projectsBefore);
    expect(core.tasks.list()).toEqual(tasksBefore);
    expect(existsSync(firstRepo)).toBe(true);
    expect(existsSync(firstRoot)).toBe(true);

    expect(() => core.projects.removeRoot('missing-root')).toThrow();
    let caught: unknown;
    try {
      core.projects.removeRoot('missing-root');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NestError);
    expect((caught as NestError).code).toBe('project_root_not_found');
  });
});

describe('migration 17', () => {
  it('adds project_roots without touching existing projects and tasks', async () => {
    const root = scratch('migration-root');
    const legacyRepo = repoWithCommit(path.join(root, 'legacy'));
    const freshRepo = repoWithCommit(path.join(root, 'fresh'));
    const dbPath = path.join(tempRoot, 'migration.db');

    // A database that predates composite roots: migrations 1..16 already applied
    // and a project with its checkout already stored.
    const legacy = openDatabase(dbPath);
    legacy.exec(`
      CREATE TABLE schema_migrations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    for (const migration of migrations.filter((candidate) => candidate.id <= 16)) {
      legacy.exec(migration.sql);
      legacy
        .prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.id, migration.name, '2026-01-01T00:00:00.000Z');
    }
    legacy
      .prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)')
      .run('legacy-project', 'legacy', legacyRepo, '2026-01-01T00:00:00.000Z');
    legacy
      .prepare(
        `INSERT INTO tasks (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
         VALUES (?, ?, 'checkout', '@main', 'main checkout', 'main', ?, 'active', ?, ?)`,
      )
      .run(
        'legacy-task',
        'legacy-project',
        legacyRepo,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
      );
    legacy.close();

    const core = createCore({
      dbPath,
      worktreesRoot: path.join(tempRoot, 'migration-worktrees'),
      fakeHarnessScript,
    });
    cores.push(core);

    const applied = core.db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as Array<{
      id: number;
    }>;
    expect(applied.map((row) => row.id)).toEqual(migrations.map((migration) => migration.id));

    expect(core.projects.list()).toEqual([
      expect.objectContaining({ id: 'legacy-project', path: legacyRepo, defaultBaseRef: null }),
    ]);
    expect(core.tasks.list('legacy-project')).toEqual([
      expect.objectContaining({ id: 'legacy-task', workspacePath: legacyRepo }),
    ]);
    expect(core.projects.listRoots()).toEqual([]);

    const result = await core.projects.import({
      rootPath: root,
      paths: [legacyRepo, freshRepo],
    });

    expect(result.existing).toEqual([
      expect.objectContaining({
        path: legacyRepo,
        project: expect.objectContaining({ id: 'legacy-project' }),
      }),
    ]);
    expect(result.added.map((entry) => entry.path)).toEqual([freshRepo]);
    expect(core.projects.list()).toHaveLength(2);
    expect(core.tasks.list('legacy-project')).toHaveLength(1);
    expect(core.projects.listRoots()).toHaveLength(1);

    // Re-running the migrator on a migrated database changes nothing.
    migrate(core.db);
    expect(core.projects.list()).toHaveLength(2);
  });
});
