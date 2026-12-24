import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  readBranchOriginRefs,
  resolveBranchOrigin,
  type BranchOriginInput,
} from './branch-origin.js';
import '../../test/gitEnv.js';

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-branch-origin-')));

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  }).trim();
}

function gitOrNull(args: string[], cwd: string): string | null {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

function commit(cwd: string, message: string): void {
  git(['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', message], cwd);
}

/** Stages one new file and commits it, so each commit has a distinct tree. */
function commitFile(cwd: string, name: string, message: string): void {
  writeFileSync(path.join(cwd, name), `${message}\n`, 'utf8');
  git(['add', '.'], cwd);
  commit(cwd, message);
}

/** Repository with a bare `origin` holding `main` and a resolved `origin/HEAD`. */
function withOrigin(name: string): { repo: string; origin: string } {
  const root = path.join(tempRoot, name);
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  mkdirSync(origin, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(['init', '--bare', '-b', 'main', origin], root);
  git(['init', '-b', 'main'], repo);
  writeFileSync(path.join(repo, 'README.md'), '# base\n', 'utf8');
  git(['add', '.'], repo);
  commit(repo, 'init');
  git(['remote', 'add', 'origin', origin], repo);
  git(['push', '-u', 'origin', 'main'], repo);
  git(['remote', 'set-head', 'origin', '-a'], repo);
  return { repo, origin };
}

function localRepo(name: string): string {
  const repo = path.join(tempRoot, name);
  mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  commitFile(repo, 'README.md', 'init');
  return repo;
}

function branchesOf(repo: string): { local: string[]; remote: string[] } {
  const names = (refspec: string): string[] =>
    git(['for-each-ref', '--format=%(refname:short)', refspec], repo)
      .split('\n')
      .filter((name) => name.length > 0);
  return {
    local: names('refs/heads'),
    remote: names('refs/remotes').filter((name) => !name.endsWith('/HEAD')),
  };
}

function currentBranchOf(repo: string): string | null {
  return gitOrNull(['symbolic-ref', '--short', 'HEAD'], repo);
}

function inputFor(repo: string, overrides: Partial<BranchOriginInput> = {}): BranchOriginInput {
  const { local, remote } = branchesOf(repo);
  return { branch: currentBranchOf(repo), local, remote, ...overrides };
}

/** Turns reflog recording off and deletes existing logs, so only refs and graph remain. */
function removeLogs(repo: string): void {
  git(['config', 'core.logAllRefUpdates', 'false'], repo);
  rmSync(path.join(repo, '.git', 'logs'), { recursive: true, force: true });
}

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('resolveBranchOrigin', () => {
  it('returns null for an unborn repository', async () => {
    const repo = path.join(tempRoot, 'unborn');
    mkdirSync(repo, { recursive: true });
    git(['init', '-b', 'main'], repo);
    await expect(resolveBranchOrigin(repo, inputFor(repo))).resolves.toEqual({
      base: null,
      source: 'default',
    });
  });

  it('uses the reflog, with the task base beating it', async () => {
    const repo = localRepo('reflog');
    git(['branch', 'develop'], repo);
    git(['checkout', '-b', 'feature', 'develop'], repo);
    const input = inputFor(repo);
    expect(input.branch).toBe('feature');

    await expect(resolveBranchOrigin(repo, input)).resolves.toEqual({
      base: 'develop',
      source: 'reflog',
    });
    await expect(resolveBranchOrigin(repo, { ...input, taskBaseRef: 'main' })).resolves.toEqual({
      base: 'main',
      source: 'task',
    });
  });

  it('never returns a commit when the reflog names a revision instead of a branch', async () => {
    const repo = localRepo('reflog-rev');
    commitFile(repo, 'main.txt', 'main work');
    git(['checkout', '-b', 'feature', 'HEAD~1'], repo);
    commitFile(repo, 'feature.txt', 'feature work');
    expect(git(['reflog', 'show', '--format=%gs', 'refs/heads/feature'], repo)).toContain(
      'Created from HEAD~1',
    );

    await expect(resolveBranchOrigin(repo, inputFor(repo))).resolves.toEqual({
      base: 'main',
      source: 'topology',
    });
  });

  it('uses the upstream once the reflog is gone', async () => {
    const { repo } = withOrigin('upstream');
    git(['checkout', '-b', 'develop'], repo);
    commitFile(repo, 'develop.txt', 'develop work');
    git(['push', 'origin', 'develop'], repo);
    git(['checkout', '-b', 'feature'], repo);
    commitFile(repo, 'feature.txt', 'feature work');
    git(['branch', '--set-upstream-to=origin/develop', 'feature'], repo);
    removeLogs(repo);
    expect(gitOrNull(['reflog', 'show', '--format=%gs', 'refs/heads/feature'], repo)).toBe('');
    await expect(
      resolveBranchOrigin(repo, inputFor(repo, { upstream: 'origin/develop' })),
    ).resolves.toEqual({ base: 'origin/develop', source: 'upstream' });
  });

  it('skips an upstream that is the branch own remote mirror', async () => {
    const { repo } = withOrigin('upstream-mirror');
    git(['checkout', '-b', 'feature'], repo);
    commitFile(repo, 'feature.txt', 'feature work');
    git(['push', '-u', 'origin', 'feature'], repo);
    removeLogs(repo);
    expect(gitOrNull(['reflog', 'show', '--format=%gs', 'refs/heads/feature'], repo)).toBe('');

    const result = await resolveBranchOrigin(repo, inputFor(repo, { upstream: 'origin/feature' }));
    expect(result.base).not.toBe('origin/feature');
    expect(result).toEqual({ base: 'origin/main', source: 'topology' });
  });

  it('picks the closest fork point in the commit graph', async () => {
    const repo = localRepo('fork');
    commitFile(repo, 'main.txt', 'main work');
    git(['branch', 'develop', 'main~1'], repo);
    git(['checkout', 'develop'], repo);
    commitFile(repo, 'develop.txt', 'develop work');
    removeLogs(repo);
    git(['checkout', '-b', 'feature', 'develop'], repo);
    commitFile(repo, 'feature.txt', 'feature work');
    expect(gitOrNull(['reflog', 'show', '--format=%gs', 'refs/heads/feature'], repo)).toBe('');

    await expect(resolveBranchOrigin(repo, inputFor(repo))).resolves.toEqual({
      base: 'develop',
      source: 'topology',
    });
  });

  it('does not pick a side branch merged into the current branch', async () => {
    const repo = localRepo('side-merge');
    commitFile(repo, 'main.txt', 'main work');
    git(['branch', 'side', 'main~1'], repo);
    git(['checkout', 'side'], repo);
    commitFile(repo, 'side.txt', 'side work');
    git(['checkout', '-b', 'feature', 'main'], repo);
    commitFile(repo, 'feature.txt', 'feature work');
    git(['merge', '--no-ff', '-m', 'merge side', 'side'], repo);
    removeLogs(repo);

    await expect(resolveBranchOrigin(repo, inputFor(repo))).resolves.toEqual({
      base: 'main',
      source: 'topology',
    });
  });

  it('skips a merged side branch that forked later than main', async () => {
    const repo = localRepo('side-rule');
    git(['checkout', '-b', 'feature'], repo);
    commitFile(repo, 'a.txt', 'feature one');
    git(['checkout', '-b', 'side'], repo);
    commitFile(repo, 'side.txt', 'side work');
    git(['checkout', 'feature'], repo);
    commitFile(repo, 'b.txt', 'feature two');
    git(['merge', '--no-ff', '-m', 'merge side', 'side'], repo);
    removeLogs(repo);

    // Without the side-parent rule `side` would win on distance; the fork point is main.
    await expect(resolveBranchOrigin(repo, inputFor(repo))).resolves.toEqual({
      base: 'main',
      source: 'topology',
    });
  });

  it('falls back to the default branch for a detached HEAD', async () => {
    const repo = localRepo('detached');
    git(['checkout', '--detach'], repo);
    expect(currentBranchOf(repo)).toBeNull();
    await expect(resolveBranchOrigin(repo, inputFor(repo, { originHead: null }))).resolves.toEqual({
      base: 'main',
      source: 'default',
    });
  });

  it('breaks a topology tie in favour of origin/HEAD', async () => {
    const { repo } = withOrigin('tie-break');
    commitFile(repo, 'main.txt', 'main work');
    git(['push', 'origin', 'main'], repo);
    git(['remote', 'set-head', 'origin', '-a'], repo);
    removeLogs(repo);
    git(['checkout', '-b', 'feature', 'main'], repo);
    commitFile(repo, 'feature.txt', 'feature work');
    expect(gitOrNull(['reflog', 'show', '--format=%gs', 'refs/heads/feature'], repo)).toBe('');
    expect(git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repo)).toBe('origin/main');

    await expect(
      resolveBranchOrigin(repo, inputFor(repo, { originHead: 'origin/main' })),
    ).resolves.toEqual({ base: 'origin/main', source: 'topology' });
  });

  it('resolves a branch that is not checked out in this workspace', async () => {
    const repo = localRepo('not-checked-out');
    git(['branch', 'develop'], repo);
    git(['checkout', 'develop'], repo);
    commitFile(repo, 'develop.txt', 'develop work');
    git(['checkout', 'main'], repo);
    git(['checkout', '-b', 'feature', 'develop'], repo);
    commitFile(repo, 'feature.txt', 'feature work');
    git(['checkout', 'main'], repo);
    removeLogs(repo);

    // HEAD is on main; the queried branch was cut from develop.
    await expect(resolveBranchOrigin(repo, inputFor(repo, { branch: 'feature' }))).resolves.toEqual(
      { base: 'develop', source: 'topology' },
    );
  });

  it('falls back to the lone branch of a single-branch repository', async () => {
    const repo = localRepo('single');
    expect(currentBranchOf(repo)).toBe('main');
    await expect(resolveBranchOrigin(repo, inputFor(repo))).resolves.toEqual({
      base: 'main',
      source: 'default',
    });
  });

  it('resolves the trunk to its remote mirror, not to a branch merged into it', async () => {
    const { repo } = withOrigin('trunk-mirror');
    git(['checkout', '-b', 'stale'], repo);
    commitFile(repo, 'stale.txt', 'stale work');
    git(['checkout', 'main'], repo);
    git(['merge', '--ff-only', 'stale'], repo);
    commitFile(repo, 'main.txt', 'main work');
    const input = inputFor(repo, { originHead: 'origin/main' });
    expect(input.branch).toBe('main');

    await expect(resolveBranchOrigin(repo, input)).resolves.toEqual({
      base: 'origin/main',
      source: 'default',
    });
  });

  it('resolves the trunk to itself when no remote mirror exists', async () => {
    const repo = localRepo('trunk-solo');
    git(['checkout', '-b', 'stale'], repo);
    commitFile(repo, 'stale.txt', 'stale work');
    git(['checkout', 'main'], repo);
    git(['merge', '--ff-only', 'stale'], repo);
    commitFile(repo, 'main.txt', 'main work');

    await expect(resolveBranchOrigin(repo, inputFor(repo))).resolves.toEqual({
      base: 'main',
      source: 'default',
    });
  });

  it('resolves a branch the trunk already contains to the trunk', async () => {
    const { repo } = withOrigin('contained');
    git(['checkout', '-b', 'feature'], repo);
    commitFile(repo, 'one.txt', 'feature one');
    commitFile(repo, 'two.txt', 'feature two');
    git(['branch', 'old', 'HEAD~1'], repo);
    git(['checkout', 'main'], repo);
    git(['merge', '--ff-only', 'feature'], repo);
    commitFile(repo, 'main.txt', 'main work');
    git(['push', 'origin', 'main'], repo);
    removeLogs(repo);

    await expect(
      resolveBranchOrigin(repo, inputFor(repo, { branch: 'feature', originHead: 'origin/main' })),
    ).resolves.toEqual({ base: 'origin/main', source: 'default' });
  });

  it('prefers the reflog over a trunk that contains the branch', async () => {
    const repo = localRepo('contained-reflog');
    git(['checkout', '-b', 'develop'], repo);
    commitFile(repo, 'develop.txt', 'develop work');
    git(['checkout', 'main'], repo);
    git(['merge', '--ff-only', 'develop'], repo);
    git(['checkout', '-b', 'feature', 'develop'], repo);
    commitFile(repo, 'feature.txt', 'feature work');
    git(['checkout', 'main'], repo);
    git(['merge', '--ff-only', 'feature'], repo);
    commitFile(repo, 'main.txt', 'main work');

    await expect(resolveBranchOrigin(repo, inputFor(repo, { branch: 'feature' }))).resolves.toEqual(
      { base: 'develop', source: 'reflog' },
    );
  });

  it('reads the refs of a repository in one pass', async () => {
    const { repo } = withOrigin('refs-table');
    const refs = await readBranchOriginRefs(repo);

    expect(refs.current).toBe('main');
    expect(refs.local).toEqual(['main']);
    expect(refs.remote).toEqual(['origin/main']);
    expect(refs.originHead).toBe('origin/main');
    expect(refs.upstreams.get('main')).toBe('origin/main');
    expect(refs.tips.get('main')?.tip).toBe(git(['rev-parse', 'main'], repo));
    expect(refs.tips.get('origin/main')?.tip).toBe(git(['rev-parse', 'origin/main'], repo));
    expect(refs.tips.has('origin')).toBe(false);
    expect(refs.tips.has('origin/HEAD')).toBe(false);
  });

  it('keeps a cached base across branch movement until force re-resolves it', async () => {
    const repo = localRepo('cache-branch');
    commitFile(repo, 'main.txt', 'main work');
    git(['branch', 'develop', 'main~1'], repo);
    git(['checkout', 'develop'], repo);
    commitFile(repo, 'develop.txt', 'develop work');
    git(['checkout', '-b', 'feature', 'develop'], repo);
    commitFile(repo, 'feature.txt', 'feature work');
    removeLogs(repo);

    await expect(resolveBranchOrigin(repo, inputFor(repo))).resolves.toEqual({
      base: 'develop',
      source: 'topology',
    });

    commitFile(repo, 'feature2.txt', 'feature two');
    git(['branch', 'closer', 'feature~1'], repo);
    await expect(resolveBranchOrigin(repo, inputFor(repo))).resolves.toEqual({
      base: 'develop',
      source: 'topology',
    });

    await expect(resolveBranchOrigin(repo, inputFor(repo, { force: true }))).resolves.toEqual({
      base: 'closer',
      source: 'topology',
    });
  });

  it('does not return a cached base that no longer exists', async () => {
    const repo = localRepo('cache-gone');
    commitFile(repo, 'main.txt', 'main work');
    git(['branch', 'develop'], repo);
    git(['checkout', 'develop'], repo);
    commitFile(repo, 'develop.txt', 'develop work');
    git(['checkout', '-b', 'feature', 'develop'], repo);
    commitFile(repo, 'feature.txt', 'feature work');
    removeLogs(repo);

    await expect(resolveBranchOrigin(repo, inputFor(repo))).resolves.toEqual({
      base: 'develop',
      source: 'topology',
    });

    git(['branch', '-D', 'develop'], repo);
    const result = await resolveBranchOrigin(repo, inputFor(repo));
    expect(result.base).not.toBe('develop');
    expect(result).toEqual({ base: 'main', source: 'topology' });
  });

  it('uses the refs the caller already read', async () => {
    const repo = localRepo('refs-input');
    commitFile(repo, 'main.txt', 'main work');
    git(['branch', 'develop', 'main~1'], repo);
    git(['checkout', 'develop'], repo);
    commitFile(repo, 'develop.txt', 'develop work');
    removeLogs(repo);
    git(['checkout', '-b', 'feature', 'develop'], repo);
    commitFile(repo, 'feature.txt', 'feature work');
    const refs = await readBranchOriginRefs(repo);

    await expect(resolveBranchOrigin(repo, { ...inputFor(repo), refs })).resolves.toEqual({
      base: 'develop',
      source: 'topology',
    });
  });
});
