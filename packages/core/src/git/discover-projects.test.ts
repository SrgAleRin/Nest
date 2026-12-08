import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalizeExistingDirectory,
  discoverProjects,
  inspectGitDirectory,
  resolveMainCheckout,
} from './discover-projects.js';

/**
 * Directories whose `readdir` must fail. `chmod` cannot deny an owner access on
 * Windows, so the failure is injected instead of relying on file permissions.
 */
const state = vi.hoisted(() => ({
  unreadable: new Set<string>(),
  onRead: undefined as (() => void) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const { resolve } = await import('node:path');
  const key = (value: string): string => {
    const resolved = resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const realReaddir = actual.readdir as unknown as (
    target: string,
    options?: unknown,
  ) => Promise<unknown>;
  const readdir = (async (target: string, options?: unknown) => {
    if (state.unreadable.has(key(target))) {
      const error = new Error(`EACCES: permission denied, scandir '${target}'`);
      Object.assign(error, { code: 'EACCES' });
      throw error;
    }
    const entries = await realReaddir(target, options);
    state.onRead?.();
    return entries;
  }) as unknown as typeof actual.readdir;
  return { ...actual, default: actual, readdir };
});

const WINDOWS = process.platform === 'win32';

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-discover-')));
let scratchCount = 0;

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

beforeEach(() => {
  state.unreadable.clear();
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

/** Repository with one commit, ready to be discovered as a candidate. */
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

function canonical(target: string): Promise<string> {
  return canonicalizeExistingDirectory(target);
}

function linkType(): 'junction' | 'dir' {
  return WINDOWS ? 'junction' : 'dir';
}

/** Make the injected `readdir` fail for this directory; returns its canonical path. */
async function failReaddir(target: string): Promise<string> {
  const canonicalPath = await canonical(target);
  state.unreadable.add(WINDOWS ? canonicalPath.toLowerCase() : canonicalPath);
  return canonicalPath;
}

describe('canonicalizeExistingDirectory', () => {
  it('rejects a missing path and a file', async () => {
    const root = scratch('errors');
    const file = path.join(root, 'file.txt');
    writeFileSync(file, 'not a directory', 'utf8');

    await expect(canonicalizeExistingDirectory(path.join(root, 'missing'))).rejects.toMatchObject({
      code: 'not_a_directory',
    });
    await expect(canonicalizeExistingDirectory(file)).rejects.toMatchObject({
      code: 'not_a_directory',
    });
  });

  it('resolves an alias of a folder to one canonical path', async () => {
    const root = scratch('alias');
    const repo = repoWithCommit(path.join(root, 'Проект с пробелом'));
    const alias = path.join(scratch('alias-link'), 'alias');
    symlinkSync(repo, alias, linkType());

    const expected = await canonical(repo);
    expect(await canonical(alias)).toBe(expected);
    if (WINDOWS) {
      expect(await canonical(repo.toUpperCase())).toBe(expected);
    }
  });
});

describe('inspectGitDirectory', () => {
  it('reports a plain folder as not a repository', async () => {
    const root = scratch('plain');
    expect(await inspectGitDirectory(root)).toEqual({ kind: 'not_a_repository' });
  });
});

describe('resolveMainCheckout', () => {
  it('returns null for a path that is not a .git directory', async () => {
    const root = scratch('main-checkout-not-dot-git');
    const repo = repoWithCommit(path.join(root, 'repo'));

    expect(await resolveMainCheckout(path.join(repo, '.git'))).toBe(await canonical(repo));
    expect(await resolveMainCheckout(repo)).toBeNull();
    expect(await resolveMainCheckout(path.join(root, 'missing', '.git'))).toBeNull();
  });
});

describe('discoverProjects', () => {
  it('reports a checkout selected directly', async () => {
    const root = scratch('single');
    const repo = repoWithCommit(path.join(root, 'Проект с пробелом'));
    const expected = await canonical(repo);
    await failReaddir(repo);

    const result = await discoverProjects(repo);

    expect(result.rootPath).toBe(expected);
    expect(result.candidates).toEqual([
      {
        path: expected,
        relativePath: '.',
        name: 'Проект с пробелом',
        isSubmodule: false,
        unborn: false,
      },
    ]);
    expect(result.enclosingRepoPath).toBeNull();
    expect(result.rootIsLinkedWorktree).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.complete).toBe(true);
  });

  it('reports a plain repository selected directly as not a linked worktree', async () => {
    const root = scratch('plain-selected');
    const repo = repoWithCommit(path.join(root, 'repo'));

    const result = await discoverProjects(repo);

    expect(result.rootIsLinkedWorktree).toBe(false);
    expect(result.enclosingRepoPath).toBeNull();
    expect(result.warnings).toEqual([]);
    expect(result.complete).toBe(true);
  });

  it('finds repositories through plain folders and stops at checkouts and dependency folders', async () => {
    const root = scratch('composite');
    const alpha = repoWithCommit(path.join(root, 'alpha'));
    const beta = repoWithCommit(path.join(root, 'beta'));
    const inner = repoWithCommit(path.join(alpha, 'packages', 'inner'));
    const other = repoWithCommit(path.join(root, 'vendor', 'lib'));
    repoWithCommit(path.join(root, 'node_modules', 'ignored'));

    const result = await discoverProjects(root);

    expect(result.candidates.map((candidate) => candidate.relativePath)).toEqual([
      'alpha',
      'beta',
      'vendor/lib',
    ]);
    const byRelativePath = new Map(
      result.candidates.map((candidate) => [candidate.relativePath, candidate]),
    );
    expect(byRelativePath.get('alpha')?.path).toBe(await canonical(alpha));
    expect(byRelativePath.get('alpha')?.name).toBe('alpha');
    expect(byRelativePath.get('beta')?.path).toBe(await canonical(beta));
    expect(byRelativePath.get('vendor/lib')?.path).toBe(await canonical(other));
    expect((await discoverProjects(inner)).candidates[0]?.path).toBe(await canonical(inner));
    expect(result.enclosingRepoPath).toBeNull();
    expect(result.warnings).toEqual([]);
    expect(result.complete).toBe(true);
  });

  it('recognizes an initialized submodule when selected directly', async () => {
    const root = scratch('submodule');
    const parent = repoWithCommit(path.join(root, 'parent'));
    const source = repoWithCommit(path.join(root, 'source'));
    git(
      ['-c', 'protocol.file.allow=always', 'submodule', 'add', source, path.join('vendor', 'lib')],
      parent,
    );
    commit(parent, 'add submodule');

    const result = await discoverProjects(root);
    const byRelativePath = new Map(
      result.candidates.map((candidate) => [candidate.relativePath, candidate]),
    );

    expect(byRelativePath.get('parent')).toMatchObject({ isSubmodule: false });
    expect(byRelativePath.has('parent/vendor/lib')).toBe(false);
    const submodule = await discoverProjects(path.join(parent, 'vendor', 'lib'));
    expect(submodule.candidates[0]).toMatchObject({
      isSubmodule: true,
      unborn: false,
      name: 'lib',
      path: await canonical(path.join(parent, 'vendor', 'lib')),
    });
    expect(result.warnings.some((warning) => warning.code === 'linked_worktree')).toBe(false);
    expect(result.complete).toBe(true);
  });

  it('skips a linked worktree and prunes its subtree', async () => {
    const root = scratch('worktree');
    const main = repoWithCommit(path.join(root, 'main'));
    const linked = path.join(root, 'linked worktree');
    git(['worktree', 'add', '-b', 'feature', linked], main);
    const hidden = repoWithCommit(path.join(linked, 'nested'));

    const result = await discoverProjects(root);

    expect(result.candidates.map((candidate) => candidate.relativePath)).toEqual(['main']);
    expect(result.warnings).toEqual([]);
    expect(result.candidates.some((candidate) => candidate.path === path.resolve(hidden))).toBe(
      false,
    );
    expect(result.truncated).toBe(false);
    expect(result.complete).toBe(true);
  });

  it('reports a selected folder that is itself a linked worktree', async () => {
    const root = scratch('worktree-selected');
    const main = repoWithCommit(path.join(root, 'main'));
    const linked = path.join(root, 'linked');
    git(['worktree', 'add', '-b', 'feature', linked], main);

    const selected = await discoverProjects(linked);
    const mainPath = await canonical(main);

    expect(selected.candidates).toEqual([]);
    expect(selected.rootIsLinkedWorktree).toBe(true);
    expect(selected.enclosingRepoPath).toBe(mainPath);
    expect(selected.warnings).toEqual([
      {
        path: await canonical(linked),
        code: 'linked_worktree',
        message: `This folder is a worktree of ${mainPath}. Add it to that project instead.`,
      },
    ]);
    expect(selected.complete).toBe(true);
  });

  it('reports the main checkout of a subfolder selected inside a linked worktree', async () => {
    const root = scratch('worktree-subfolder');
    const main = repoWithCommit(path.join(root, 'main'));
    const linked = path.join(root, 'linked');
    git(['worktree', 'add', '-b', 'feature', linked], main);
    const selection = path.join(linked, 'src', 'app');
    mkdirSync(selection, { recursive: true });
    writeFileSync(path.join(selection, 'index.ts'), 'export {};\n', 'utf8');

    const result = await discoverProjects(selection);

    expect(result.candidates).toEqual([]);
    expect(result.rootIsLinkedWorktree).toBe(true);
    expect(result.enclosingRepoPath).toBe(await canonical(main));
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.code).toBe('linked_worktree');
    expect(result.warnings[0]?.path).toBe(await canonical(selection));
    expect(result.complete).toBe(true);
  });

  it('reports the enclosing checkout when the selection holds no repository', async () => {
    const root = scratch('inside-main');
    const repo = repoWithCommit(path.join(root, 'repo'));
    const selection = path.join(repo, 'src', 'app');
    mkdirSync(selection, { recursive: true });

    const result = await discoverProjects(selection);

    expect(result.candidates).toEqual([]);
    expect(result.enclosingRepoPath).toBe(await canonical(repo));
    expect(result.warnings).toEqual([]);
    expect(result.complete).toBe(true);
  });

  it('opens the enclosing checkout without scanning a selected subfolder', async () => {
    const root = scratch('inside-main-nested');
    const repo = repoWithCommit(path.join(root, 'repo'));
    const selection = path.join(repo, 'tools');
    repoWithCommit(path.join(selection, 'inner'));
    await failReaddir(selection);

    const result = await discoverProjects(selection);

    expect(result.candidates).toEqual([]);
    expect(result.enclosingRepoPath).toBe(await canonical(repo));
    expect(result.warnings).toEqual([]);
  });

  it('skips a bare repository and prunes its subtree', async () => {
    const root = scratch('bare');
    const bare = path.join(root, 'mirror.git');
    mkdirSync(bare, { recursive: true });
    git(['init', '--bare', '-b', 'main'], bare);
    repoWithCommit(path.join(bare, 'inner'));

    const result = await discoverProjects(root);

    expect(result.candidates).toEqual([]);
    expect(result.warnings).toEqual([
      {
        path: await canonical(bare),
        code: 'bare_repository',
        message: expect.any(String),
      },
    ]);
    expect(result.enclosingRepoPath).toBeNull();
    expect(result.complete).toBe(true);
  });

  it('marks a repository without commits as unborn', async () => {
    const root = scratch('unborn');
    const repo = emptyRepo(path.join(root, 'fresh'));

    const result = await discoverProjects(root);

    expect(result.candidates).toEqual([
      {
        path: await canonical(repo),
        relativePath: 'fresh',
        name: 'fresh',
        isSubmodule: false,
        unborn: true,
      },
    ]);
    expect(result.warnings).toEqual([
      { path: await canonical(repo), code: 'empty_repository', message: expect.any(String) },
    ]);
    expect(result.complete).toBe(true);
  });

  it('treats a gitfile-backed checkout as a main checkout', async () => {
    const root = scratch('separate-git-dir');
    const worktree = path.join(root, 'work');
    const gitDir = path.join(scratch('separate-git-dir-metadata'), 'metadata');
    mkdirSync(worktree, { recursive: true });
    git(['init', '-b', 'main', `--separate-git-dir=${gitDir}`], worktree);
    writeFileSync(path.join(worktree, 'README.md'), '# fixture\n', 'utf8');
    git(['add', '.'], worktree);
    commit(worktree);

    const result = await discoverProjects(worktree);

    expect(result.candidates).toEqual([
      {
        path: await canonical(worktree),
        relativePath: '.',
        name: 'work',
        isSubmodule: false,
        unborn: false,
      },
    ]);
    expect(result.warnings).toEqual([]);
    expect(result.complete).toBe(true);

    const parent = await discoverProjects(root);
    expect(parent.candidates.map((candidate) => candidate.relativePath)).toEqual(['work']);
    expect(parent.warnings).toEqual([]);
  });

  it('skips symbolic links and junctions without following them', async () => {
    const root = scratch('links');
    const externalRepo = repoWithCommit(path.join(scratch('links-outside'), 'external-repo'));
    const container = scratch('links-container');
    repoWithCommit(path.join(container, 'hidden'));

    const repoLink = path.join(root, 'linked-repo');
    const folderLink = path.join(root, 'linked-folder');
    symlinkSync(externalRepo, repoLink, linkType());
    symlinkSync(container, folderLink, linkType());

    const result = await discoverProjects(root);

    expect(result.candidates).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.complete).toBe(true);
  });

  it('canonicalizes an alias of the selected folder', async () => {
    const root = scratch('alias-root');
    const repo = repoWithCommit(path.join(root, 'Проект'));
    const alias = path.join(scratch('alias-root-link'), 'alias');
    symlinkSync(repo, alias, linkType());

    const result = await discoverProjects(alias);

    expect(result.rootPath).toBe(await canonical(repo));
    expect(result.candidates).toEqual([
      {
        path: await canonical(repo),
        relativePath: '.',
        name: 'Проект',
        isSubmodule: false,
        unborn: false,
      },
    ]);
    expect(result.complete).toBe(true);
  });

  it('does not treat a shared directory prefix as containment', async () => {
    const root = scratch('prefix');
    const suite = repoWithCommit(path.join(root, 'Suite'));
    repoWithCommit(path.join(root, 'Suite-other'));
    const repo = repoWithCommit(path.join(root, 'repo'));
    repoWithCommit(path.join(root, 'repo-2'));

    const result = await discoverProjects(root);
    expect(result.candidates.map((candidate) => candidate.relativePath)).toEqual([
      'Suite',
      'Suite-other',
      'repo',
      'repo-2',
    ]);

    // `Suite-other` sits beside `Suite`, not inside it, and is no repository.
    const beside = path.join(root, 'Suite-other-plain');
    mkdirSync(beside, { recursive: true });
    const plain = await discoverProjects(beside);
    expect(plain.candidates).toEqual([]);
    expect(plain.enclosingRepoPath).toBeNull();

    // A selection inside a checkout resolves to that checkout and not to the
    // sibling whose path merely starts with the same characters.
    mkdirSync(path.join(root, 'Suite-other', 'src'), { recursive: true });
    const insideOther = await discoverProjects(path.join(root, 'Suite-other', 'src'));
    expect(insideOther.candidates).toEqual([]);
    expect(insideOther.enclosingRepoPath).toBe(await canonical(path.join(root, 'Suite-other')));

    mkdirSync(path.join(repo, 'src'), { recursive: true });
    const insideRepo = await discoverProjects(path.join(repo, 'src'));
    expect(insideRepo.enclosingRepoPath).toBe(await canonical(repo));
    expect(insideRepo.enclosingRepoPath).not.toBe(await canonical(path.join(root, 'repo-2')));
    expect(await canonical(suite)).not.toBe(await canonical(path.join(root, 'Suite-other')));
  });

  it('keeps scanning siblings when the depth limit only cuts one subtree', async () => {
    const root = scratch('bounds-depth-siblings');
    const sibling = repoWithCommit(path.join(root, 'b'));
    const deep = repoWithCommit(path.join(root, 'a', 'deep', 'repo'));

    const result = await discoverProjects(root, { maxDepth: 1 });

    // `a` is walked first, its child at depth 2 is out of bounds, and that must
    // not stop the sibling `b` which sits at depth 1 and is a real repository.
    expect(result.candidates.map((candidate) => candidate.relativePath)).toEqual(['b']);
    expect(result.candidates[0]?.path).toBe(await canonical(sibling));
    expect(result.candidates.some((candidate) => candidate.path === path.resolve(deep))).toBe(
      false,
    );
    expect(result.truncated).toBe(true);
    expect(result.complete).toBe(false);
    const truncationWarnings = result.warnings.filter(
      (warning) => warning.code === 'scan_truncated',
    );
    expect(truncationWarnings).toHaveLength(1);
    expect(truncationWarnings[0]?.path).toBe(await canonical(path.join(root, 'a', 'deep')));
  });

  it('finishes discovery even when scanning takes more than five seconds', async () => {
    const root = scratch('slow-scan');
    repoWithCommit(path.join(root, 'alpha'));
    repoWithCommit(path.join(root, 'beta'));

    const started = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(started);
    try {
      // Advance the clock when the root has been read but before any child is visited.
      state.onRead = () => clock.mockReturnValue(started + 6_000);

      const result = await discoverProjects(root);
      expect(result.candidates.map((candidate) => candidate.relativePath)).toEqual(['alpha', 'beta']);
      expect(result.complete).toBe(true);
      expect(result.warnings).toEqual([]);
    } finally {
      state.onRead = undefined;
      clock.mockRestore();
    }
  });

  it('reports a truncated scan when a bound stops the walk', async () => {
    const root = scratch('bounds');
    repoWithCommit(path.join(root, 'a', 'deep', 'repo'));

    const depth = await discoverProjects(root, { maxDepth: 1 });
    expect(depth.candidates).toEqual([]);
    expect(depth.truncated).toBe(true);
    expect(depth.complete).toBe(false);
    expect(depth.warnings.some((warning) => warning.code === 'scan_truncated')).toBe(true);

    const directories = await discoverProjects(root, { maxDirectories: 1 });
    expect(directories.truncated).toBe(true);
    expect(directories.complete).toBe(false);
    expect(directories.warnings.some((warning) => warning.code === 'scan_truncated')).toBe(true);

    const timedOut = await discoverProjects(root, { timeoutMs: 0 });
    expect(timedOut.truncated).toBe(true);
    expect(timedOut.complete).toBe(false);
    expect(timedOut.warnings.some((warning) => warning.code === 'scan_truncated')).toBe(true);
  });

  it('stops at the candidate limit and only reports a complete scan when nothing was cut', async () => {
    const root = scratch('bounds-candidates');
    repoWithCommit(path.join(root, 'one'));
    repoWithCommit(path.join(root, 'two'));

    const limited = await discoverProjects(root, { maxCandidates: 1 });
    expect(limited.candidates.map((candidate) => candidate.relativePath)).toEqual(['one']);
    expect(limited.truncated).toBe(true);
    expect(limited.complete).toBe(false);
    expect(limited.warnings.some((warning) => warning.code === 'scan_truncated')).toBe(true);

    const exact = await discoverProjects(root, { maxCandidates: 2 });
    expect(exact.candidates.map((candidate) => candidate.relativePath)).toEqual(['one', 'two']);
    expect(exact.truncated).toBe(false);
    expect(exact.complete).toBe(true);
    expect(exact.warnings).toEqual([]);
  });

  it('reports an unreadable directory and never calls the scan complete', async () => {
    const root = scratch('unreadable');
    repoWithCommit(path.join(root, 'readable'));
    const blocked = path.join(root, 'blocked');
    repoWithCommit(path.join(blocked, 'hidden'));
    const blockedPath = await failReaddir(blocked);

    const result = await discoverProjects(root);

    expect(result.candidates.map((candidate) => candidate.relativePath)).toEqual(['readable']);
    expect(result.warnings).toEqual([
      { path: blockedPath, code: 'unreadable_directory', message: expect.any(String) },
    ]);
    expect(result.truncated).toBe(false);
    expect(result.complete).toBe(false);
  });

  it('orders candidates and warnings deterministically', async () => {
    const root = scratch('ordering');
    repoWithCommit(path.join(root, 'zeta'));
    repoWithCommit(path.join(root, 'Alpha'));
    emptyRepo(path.join(root, 'beta'));
    const bare = path.join(root, 'mirror.git');
    mkdirSync(bare, { recursive: true });
    git(['init', '--bare', '-b', 'main'], bare);

    const first = await discoverProjects(root);
    const second = await discoverProjects(root);

    expect(first.candidates.map((candidate) => candidate.relativePath)).toEqual([
      'Alpha',
      'beta',
      'zeta',
    ]);
    expect(first.candidates.map((candidate) => candidate.relativePath)).toEqual(
      second.candidates.map((candidate) => candidate.relativePath),
    );
    expect(first.warnings.map((warning) => `${warning.code}|${warning.path}`)).toEqual(
      second.warnings.map((warning) => `${warning.code}|${warning.path}`),
    );
    expect(first.warnings.map((warning) => warning.code)).toEqual([
      'empty_repository',
      'bare_repository',
    ]);
    expect(first.complete).toBe(true);
  });

  it('returns only the selected checkout even when it contains other repositories', async () => {
    const root = repoWithCommit(scratch('dot-first'));
    repoWithCommit(path.join(root, 'nested'));

    const result = await discoverProjects(root);

    expect(result.candidates.map((candidate) => candidate.relativePath)).toEqual(['.']);
    expect(result.candidates[0]?.name).toBe(path.basename(root));
    expect(result.complete).toBe(true);
  });
});
