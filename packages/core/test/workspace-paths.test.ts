import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId, nowIso } from '@nest/shared';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-paths-')));
const worktreesRoot = path.join(tempRoot, 'worktrees');
let core: Core | null = null;
/** A second instance without a worktree root, so it uses the sibling default. */
let siblingCore: Core | null = null;

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    windowsHide: true,
  })
    .replace(/\r\n/g, '\n')
    .trim();
}

function gitOrNull(args: string[], cwd: string): string | null {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

/** Git prints worktree paths with forward slashes on every platform. */
function samePath(a: string, b: string): boolean {
  const normalize = (value: string): string =>
    path.resolve(value).replace(/\\/g, '/').toLowerCase();
  return normalize(a) === normalize(b);
}

function registeredWorktrees(repoPath: string): string[] {
  return git(['worktree', 'list', '--porcelain'], repoPath)
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
}

/** Same path with the case of its first letter flipped, to test Windows casing. */
function flipCase(value: string): string {
  const index = value.search(/[A-Za-z]/);
  if (index === -1) return value;
  const char = value.charAt(index);
  const flipped = char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase();
  return value.slice(0, index) + flipped + value.slice(index + 1);
}

/** A repository whose directory name is `repo`, under its own parent. */
function makeRepo(parent: string): string {
  const repoPath = path.join(tempRoot, parent, 'repo');
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);
  writeFileSync(path.join(repoPath, 'README.md'), `# ${parent}\n`, 'utf8');
  git(['add', '.'], repoPath);
  git(['commit', '-m', 'init'], repoPath);
  return repoPath;
}

beforeAll(() => {
  core = createCore({
    dbPath: path.join(tempRoot, 'nest.db'),
    worktreesRoot,
    fakeHarnessScript,
  });
  siblingCore = createCore({
    dbPath: path.join(tempRoot, 'sibling.db'),
    fakeHarnessScript,
  });
});

afterAll(() => {
  siblingCore?.close();
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

function mainCore(): Core {
  if (!core) throw new Error('core was not created');
  return core;
}

function nextDoorCore(): Core {
  if (!siblingCore) throw new Error('the sibling core was not created');
  return siblingCore;
}

describe('workspace paths', () => {
  it('keeps same-named repositories in different directories', async () => {
    if (!core) throw new Error('core was not created');

    const first = await core.projects.add(makeRepo('one'));
    const second = await core.projects.add(makeRepo('two'));
    expect(first.project.name).toBe('repo');
    expect(second.project.name).toBe('repo');
    const firstRepo = first.project.path;
    const secondRepo = second.project.path;

    const a = await core.tasks.create({
      projectId: first.project.id,
      title: 'Same title',
      setupScript: null,
    });
    const b = await core.tasks.create({
      projectId: second.project.id,
      title: 'Same title',
      setupScript: null,
    });

    expect(a.workspacePath).not.toBe(b.workspacePath);
    expect(path.dirname(a.workspacePath)).not.toBe(path.dirname(b.workspacePath));
    expect(existsSync(a.workspacePath)).toBe(true);
    expect(existsSync(b.workspacePath)).toBe(true);
    // Each worktree belongs to its own repository, nothing is shared.
    expect(registeredWorktrees(firstRepo).some((entry) => samePath(entry, a.workspacePath))).toBe(
      true,
    );
    expect(registeredWorktrees(secondRepo).some((entry) => samePath(entry, b.workspacePath))).toBe(
      true,
    );
  });

  it('serializes concurrent creations so they never share a path or branch', async () => {
    if (!core) throw new Error('core was not created');

    const { project } = await core.projects.add(makeRepo('race'));
    const [first, second] = await Promise.all([
      core.tasks.create({ projectId: project.id, title: 'Race', setupScript: null }),
      core.tasks.create({ projectId: project.id, title: 'Race', setupScript: null }),
    ]);

    expect(first.workspacePath).not.toBe(second.workspacePath);
    expect(first.branch).not.toBe(second.branch);
    expect(first.slug).not.toBe(second.slug);
    expect(existsSync(first.workspacePath)).toBe(true);
    expect(existsSync(second.workspacePath)).toBe(true);
  });

  it('rolls back only its own artifacts when creation fails after the worktree exists', async () => {
    if (!core) throw new Error('core was not created');

    const { project } = await core.projects.add(makeRepo('rollback'));
    const repoPath = project.path;
    const keep = await core.tasks.create({
      projectId: project.id,
      title: 'Keep me',
      setupScript: null,
    });

    // Fail the task INSERT, which happens after the worktree and branch exist.
    core.db.exec(
      "CREATE TRIGGER nest_fail_create BEFORE INSERT ON tasks WHEN NEW.title = 'Explode' " +
        "BEGIN SELECT RAISE(ABORT, 'simulated failure'); END",
    );
    let failure: unknown = null;
    try {
      await core.tasks.create({ projectId: project.id, title: 'Explode', setupScript: null });
    } catch (error) {
      failure = error;
    } finally {
      core.db.exec('DROP TRIGGER nest_fail_create');
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('simulated failure');

    // The failed creation left no directory, branch or row behind.
    const explodePath = path.join(path.dirname(keep.workspacePath), 'explode');
    expect(existsSync(explodePath)).toBe(false);
    expect(gitOrNull(['rev-parse', '--verify', 'refs/heads/nest/explode'], repoPath)).toBeNull();
    expect(core.tasks.list(project.id).some((task) => task.title === 'Explode')).toBe(false);

    // Another task's worktree and branch were never touched.
    expect(existsSync(keep.workspacePath)).toBe(true);
    expect(git(['rev-parse', '--verify', `refs/heads/${keep.branch}`], repoPath)).toHaveLength(40);
    expect(registeredWorktrees(repoPath).some((entry) => samePath(entry, keep.workspacePath))).toBe(
      true,
    );

    // The same title works again once the failure is gone.
    const retried = await core.tasks.create({
      projectId: project.id,
      title: 'Explode',
      setupScript: null,
    });
    expect(existsSync(retried.workspacePath)).toBe(true);
  });

  it('keeps tasks whose workspace uses the old path scheme working', async () => {
    if (!core) throw new Error('core was not created');

    const { project } = await core.projects.add(makeRepo('legacy'));
    const repoPath = project.path;
    // The pre-suffix layout: worktreesRoot/<project basename>/<slug>.
    const legacyPath = path.join(worktreesRoot, 'repo', 'legacy');
    git(['worktree', 'add', '--no-track', '-b', 'nest/legacy', legacyPath, 'main'], repoPath);

    const id = newId();
    const timestamp = nowIso();
    core.db
      .prepare(
        `INSERT INTO tasks (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
         VALUES (?, ?, 'worktree', 'legacy', 'Legacy task', 'nest/legacy', ?, 'active', ?, ?)`,
      )
      .run(id, project.id, legacyPath, timestamp, timestamp);

    const status = await core.git.status(id);
    expect(status.branch).toBe('nest/legacy');

    // A new task of the same name is created under the new scheme instead of
    // reusing the legacy directory.
    const fresh = await core.tasks.create({
      projectId: project.id,
      title: 'Legacy task',
      setupScript: null,
    });
    expect(fresh.workspacePath).not.toBe(legacyPath);
    expect(fresh.slug).toBe('legacy-task');
    expect(existsSync(legacyPath)).toBe(true);
  });
});

describe('sibling and explicit worktree placement', () => {
  it('puts the default worktree next to the repository', async () => {
    const service = nextDoorCore();
    const { project } = await service.projects.add(makeRepo('sibling'));
    const parent = path.dirname(project.path);

    const preview = await service.tasks.preview({ projectId: project.id, title: 'Next door' });
    expect(preview.parentDirSource).toBe('sibling');
    expect(preview.parentDir).toBe(parent);
    expect(preview.folderName).toBe('repo-next-door');
    expect(preview.workspacePath).toBe(path.join(parent, 'repo-next-door'));
    expect(preview.workspacePathAvailable).toBe(true);
    expect(preview.workspacePathError).toBeNull();
    expect(preview.branch).toBe('nest/next-door');
    expect(preview.branchAvailable).toBe(true);

    const task = await service.tasks.create({
      projectId: project.id,
      title: 'Next door',
      setupScript: null,
    });
    expect(task.workspacePath).toBe(path.join(parent, 'repo-next-door'));
    expect(task.branch).toBe('nest/next-door');
    expect(existsSync(task.workspacePath)).toBe(true);
    // The worktree is a sibling of the checkout, never a folder inside it.
    expect(path.dirname(task.workspacePath)).toBe(parent);
  });

  it('bumps an auto-generated sibling folder that already exists on disk', async () => {
    const service = nextDoorCore();
    const { project } = await service.projects.add(makeRepo('sibling-collision'));
    const parent = path.dirname(project.path);
    const taken = path.join(parent, 'repo-taken');
    mkdirSync(taken, { recursive: true });

    const preview = await service.tasks.preview({ projectId: project.id, title: 'Taken' });
    expect(preview.folderName).toBe('repo-taken-2');
    expect(preview.workspacePath).toBe(path.join(parent, 'repo-taken-2'));

    const task = await service.tasks.create({
      projectId: project.id,
      title: 'Taken',
      setupScript: null,
    });
    expect(task.workspacePath).toBe(path.join(parent, 'repo-taken-2'));
    expect(existsSync(task.workspacePath)).toBe(true);
    // The folder that was already there is left alone.
    expect(existsSync(taken)).toBe(true);
  });

  it('creates the worktree directly under an explicit parent directory', async () => {
    const service = nextDoorCore();
    const { project } = await service.projects.add(makeRepo('explicit-parent'));
    const parentDir = path.join(tempRoot, 'explicit-worktrees');

    const preview = await service.tasks.preview({
      projectId: project.id,
      title: 'Direct',
      parentDir,
    });
    expect(preview.parentDirSource).toBe('explicit');
    expect(preview.parentDir).toBe(path.resolve(parentDir));
    expect(preview.folderName).toBe('repo-direct');
    expect(preview.workspacePath).toBe(path.join(path.resolve(parentDir), 'repo-direct'));

    const task = await service.tasks.create({
      projectId: project.id,
      title: 'Direct',
      parentDir,
      setupScript: null,
    });
    expect(task.workspacePath).toBe(path.join(path.resolve(parentDir), 'repo-direct'));
    expect(existsSync(task.workspacePath)).toBe(true);
    // No project container folder is added under an explicit parent.
    expect(path.dirname(task.workspacePath)).toBe(path.resolve(parentDir));
  });

  it('keeps the folder name and the branch independent', async () => {
    const service = nextDoorCore();
    const { project } = await service.projects.add(makeRepo('separate-names'));
    const parentDir = path.join(tempRoot, 'separate-worktrees');

    const task = await service.tasks.create({
      projectId: project.id,
      title: 'Auth refactor',
      folderName: 'wt-auth',
      branch: 'feat/oauth2',
      parentDir,
      setupScript: null,
    });

    expect(task.workspacePath).toBe(path.join(path.resolve(parentDir), 'wt-auth'));
    expect(task.branch).toBe('feat/oauth2');
    expect(task.slug).toBe('auth-refactor');
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], task.workspacePath)).toBe('feat/oauth2');
  });

  it('removes a sibling worktree and its custom branch', async () => {
    const service = nextDoorCore();
    const { project } = await service.projects.add(makeRepo('remove-custom'));
    const task = await service.tasks.create({
      projectId: project.id,
      title: 'Custom branch',
      folderName: 'wt-custom',
      branch: 'feat/custom-remove',
      setupScript: null,
    });
    expect(existsSync(task.workspacePath)).toBe(true);

    await service.tasks.remove(task.id, { deleteBranch: true });

    expect(existsSync(task.workspacePath)).toBe(false);
    expect(
      gitOrNull(['rev-parse', '--verify', 'refs/heads/feat/custom-remove'], project.path),
    ).toBeNull();
    expect(service.tasks.list(project.id).some((entry) => entry.id === task.id)).toBe(false);
  });
});

describe('explicit path and branch validation', () => {
  it('refuses an explicit folder name that already exists', async () => {
    const service = mainCore();
    const { project } = await service.projects.add(makeRepo('folder-collision'));
    const parentDir = path.join(tempRoot, 'folder-collision-worktrees');
    const existing = path.join(parentDir, 'wt-taken');
    mkdirSync(existing, { recursive: true });

    const preview = await service.tasks.preview({
      projectId: project.id,
      title: 'Collision',
      parentDir,
      folderName: 'wt-taken',
    });
    expect(preview.folderName).toBe('wt-taken');
    expect(preview.workspacePath).toBe(existing);
    expect(preview.workspacePathAvailable).toBe(false);
    expect(preview.workspacePathError).toBe('Directory already exists');

    await expect(
      service.tasks.create({
        projectId: project.id,
        title: 'Collision',
        parentDir,
        folderName: 'wt-taken',
        setupScript: null,
      }),
    ).rejects.toMatchObject({ code: 'workspace_path_exists' });
    // Nothing was created next to the user's own folder.
    expect(existsSync(path.join(parentDir, 'wt-taken-2'))).toBe(false);
    expect(service.tasks.list(project.id).some((task) => task.kind === 'worktree')).toBe(false);
  });

  it('refuses an explicit branch that already exists', async () => {
    const service = mainCore();
    const { project } = await service.projects.add(makeRepo('branch-collision'));
    git(['branch', 'feat/taken'], project.path);

    const preview = await service.tasks.preview({
      projectId: project.id,
      title: 'Collision',
      branch: 'feat/taken',
    });
    expect(preview.branch).toBe('feat/taken');
    expect(preview.branchAvailable).toBe(false);
    expect(preview.branchError).toBe('Branch "feat/taken" already exists');

    await expect(
      service.tasks.create({
        projectId: project.id,
        title: 'Collision',
        branch: 'feat/taken',
        setupScript: null,
      }),
    ).rejects.toMatchObject({ code: 'branch_exists' });
    expect(service.tasks.list(project.id).some((task) => task.kind === 'worktree')).toBe(false);
  });

  it('refuses invalid folder names without creating anything', async () => {
    const service = mainCore();
    const { project } = await service.projects.add(makeRepo('bad-folder'));
    const parentDir = path.join(tempRoot, 'bad-folder-worktrees');

    for (const folderName of ['../escape', 'a/b', 'bad:name', 'CON', 'trailing.']) {
      const preview = await service.tasks.preview({
        projectId: project.id,
        title: 'Bad folder',
        parentDir,
        folderName,
      });
      expect(preview.folderName).toBe(folderName);
      expect(preview.workspacePath).toBeNull();
      expect(preview.workspacePathAvailable).toBe(false);
      expect(preview.workspacePathError).toBe(`Invalid folder name "${folderName}"`);

      await expect(
        service.tasks.create({
          projectId: project.id,
          title: 'Bad folder',
          parentDir,
          folderName,
          setupScript: null,
        }),
      ).rejects.toMatchObject({ code: 'invalid_folder_name' });
    }

    expect(existsSync(parentDir)).toBe(false);
    expect(service.tasks.list(project.id).some((task) => task.kind === 'worktree')).toBe(false);
  });

  it('refuses invalid branch names without creating anything', async () => {
    const service = mainCore();
    const { project } = await service.projects.add(makeRepo('bad-branch'));

    for (const branch of ['bad..branch', 'foo bar', 'HEAD', 'feat~1']) {
      const preview = await service.tasks.preview({
        projectId: project.id,
        title: 'Bad branch',
        branch,
      });
      expect(preview.branch).toBe(branch);
      expect(preview.branchAvailable).toBe(false);
      expect(preview.branchError).toBe('Invalid git branch name');

      await expect(
        service.tasks.create({
          projectId: project.id,
          title: 'Bad branch',
          branch,
          setupScript: null,
        }),
      ).rejects.toMatchObject({ code: 'invalid_branch_name' });
    }

    expect(service.tasks.list(project.id).some((task) => task.kind === 'worktree')).toBe(false);
  });

  it('refuses a worktree path inside the repository', async () => {
    const service = mainCore();
    const { project } = await service.projects.add(makeRepo('inside-repo'));
    const nested = path.join(project.path, 'nested');

    for (const parentDir of [project.path, nested]) {
      const preview = await service.tasks.preview({
        projectId: project.id,
        title: 'Inside',
        parentDir,
      });
      expect(preview.workspacePathAvailable).toBe(false);
      expect(preview.workspacePathError).toBe('Worktree path cannot be inside the repository');

      await expect(
        service.tasks.create({
          projectId: project.id,
          title: 'Inside',
          parentDir,
          setupScript: null,
        }),
      ).rejects.toMatchObject({ code: 'invalid_workspace_path' });
    }

    // An explicit folder that would be the repository itself is refused too.
    const samePath = await service.tasks.preview({
      projectId: project.id,
      title: 'Inside',
      parentDir: path.dirname(project.path),
      folderName: path.basename(project.path),
    });
    expect(samePath.workspacePath).toBe(project.path);
    expect(samePath.workspacePathAvailable).toBe(false);
    expect(samePath.workspacePathError).toBe('Worktree path cannot be inside the repository');

    // No folder was created inside the checkout.
    expect(existsSync(nested)).toBe(false);
  });

  it('refuses a worktree path that would contain the repository', async () => {
    const service = mainCore();
    const { project } = await service.projects.add(makeRepo('contained-repo'));
    const repoParent = path.dirname(project.path);
    const grandParent = path.dirname(repoParent);

    // The parent folder of the checkout as "worktree": it would swallow the
    // repository instead of sitting next to it.
    const preview = await service.tasks.preview({
      projectId: project.id,
      title: 'Contain',
      parentDir: grandParent,
      folderName: path.basename(repoParent),
    });
    expect(preview.workspacePath).toBe(repoParent);
    expect(preview.workspacePathAvailable).toBe(false);
    expect(preview.workspacePathError).toBe('Worktree path cannot contain the repository');

    await expect(
      service.tasks.create({
        projectId: project.id,
        title: 'Contain',
        parentDir: grandParent,
        folderName: path.basename(repoParent),
        setupScript: null,
      }),
    ).rejects.toMatchObject({ code: 'invalid_workspace_path' });
    // The repository and its parent folder were left exactly as they were.
    expect(existsSync(project.path)).toBe(true);
    expect(
      service.tasks.list(project.id).some((task) => task.kind === 'worktree'),
    ).toBe(false);
  });

  it('refuses a saved worktree root inside the repository', async () => {
    const service = mainCore();
    const { project } = await service.projects.add(makeRepo('root-inside-repo'));
    const insideRoot = path.join(project.path, 'worktrees');
    service.settings.update({ worktreeRoot: insideRoot });
    try {
      const preview = await service.tasks.preview({ projectId: project.id, title: 'Inside root' });
      expect(preview.parentDirSource).toBe('settings');
      expect(preview.workspacePathAvailable).toBe(false);
      expect(preview.workspacePathError).toBe('Worktree path cannot be inside the repository');

      await expect(
        service.tasks.create({ projectId: project.id, title: 'Inside root', setupScript: null }),
      ).rejects.toMatchObject({ code: 'invalid_workspace_path' });
      // Validation runs before the root is created, so nothing lands in the repo.
      expect(existsSync(insideRoot)).toBe(false);
    } finally {
      service.settings.update({ worktreeRoot: '' });
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'detects a repository path that only differs in case',
    async () => {
      const service = mainCore();
      const { project } = await service.projects.add(makeRepo('case-variant'));
      const otherCase = flipCase(project.path);
      // The same folder, spelled with another letter case.
      expect(otherCase).not.toBe(project.path);

      const preview = await service.tasks.preview({
        projectId: project.id,
        title: 'Case variant',
        parentDir: otherCase,
      });
      expect(preview.workspacePathAvailable).toBe(false);
      expect(preview.workspacePathError).toBe('Worktree path cannot be inside the repository');

      await expect(
        service.tasks.create({
          projectId: project.id,
          title: 'Case variant',
          parentDir: otherCase,
          setupScript: null,
        }),
      ).rejects.toMatchObject({ code: 'invalid_workspace_path' });
    },
  );

  it('refuses a relative parent directory', async () => {
    const service = mainCore();
    const { project } = await service.projects.add(makeRepo('relative-parent'));

    const preview = await service.tasks.preview({
      projectId: project.id,
      title: 'Relative',
      parentDir: 'relative-worktrees',
    });
    expect(preview.parentDirSource).toBe('explicit');
    expect(preview.parentDir).toBe('relative-worktrees');
    expect(preview.workspacePath).toBeNull();
    expect(preview.workspacePathAvailable).toBe(false);
    expect(preview.workspacePathError).toBe('Parent directory must be an absolute path');

    await expect(
      service.tasks.create({
        projectId: project.id,
        title: 'Relative',
        parentDir: 'relative-worktrees',
        setupScript: null,
      }),
    ).rejects.toMatchObject({ code: 'invalid_workspace_path' });
  });

  it('previews an explicit folder name and branch while the title is empty', async () => {
    const service = mainCore();
    const { project } = await service.projects.add(makeRepo('empty-title'));

    const empty = await service.tasks.preview({ projectId: project.id, title: '' });
    expect(empty.slug).toBeNull();
    expect(empty.folderName).toBeNull();
    expect(empty.workspacePath).toBeNull();
    expect(empty.branch).toBeNull();
    expect(empty.workspacePathAvailable).toBe(true);
    expect(empty.workspacePathError).toBeNull();
    expect(empty.branchAvailable).toBe(true);
    expect(empty.parentDirSource).toBe('env');
    expect(empty.parentDir.startsWith(worktreesRoot)).toBe(true);

    const explicit = await service.tasks.preview({
      projectId: project.id,
      folderName: 'empty-folder',
      branch: 'feat/empty-title',
    });
    expect(explicit.slug).toBeNull();
    expect(explicit.folderName).toBe('empty-folder');
    expect(explicit.workspacePath).toBe(path.join(explicit.parentDir, 'empty-folder'));
    expect(explicit.workspacePathAvailable).toBe(true);
    expect(explicit.branch).toBe('feat/empty-title');
    expect(explicit.branchAvailable).toBe(true);
  });

  it('keeps workspacePath equal to parentDir plus folderName in every preview', async () => {
    const service = mainCore();
    const { project } = await service.projects.add(makeRepo('invariant'));
    const parentDir = path.join(tempRoot, 'invariant-worktrees');

    const previews = await Promise.all([
      service.tasks.preview({ projectId: project.id, title: 'Invariant' }),
      service.tasks.preview({ projectId: project.id, title: 'Invariant', parentDir }),
      service.tasks.preview({
        projectId: project.id,
        title: 'Invariant',
        folderName: 'wt-invariant',
      }),
    ]);

    for (const preview of previews) {
      expect(preview.folderName).not.toBeNull();
      expect(preview.workspacePath).toBe(
        path.join(preview.parentDir, preview.folderName as string),
      );
    }
  });
});
