import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listIgnoredDirectories } from './ignoredPaths';

const tempRoot = mkdtempSync(path.join(tmpdir(), 'nest-ignored-paths-'));
const repoPath = path.join(tempRoot, 'repo');
const plainPath = path.join(tempRoot, 'plain');
const missingPath = path.join(tempRoot, 'missing');

function gitSync(args: string[], cwd: string): void {
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

beforeAll(() => {
  mkdirSync(repoPath, { recursive: true });
  gitSync(['init', '-b', 'main'], repoPath);
  writeFileSync(path.join(repoPath, '.gitignore'), 'bin/\nobj/\nsecret.env\n', 'utf8');
  mkdirSync(path.join(repoPath, 'bin'), { recursive: true });
  writeFileSync(path.join(repoPath, 'bin', 'a.dll'), '', 'utf8');
  mkdirSync(path.join(repoPath, 'obj'), { recursive: true });
  writeFileSync(path.join(repoPath, 'obj', 'b.dll'), '', 'utf8');
  writeFileSync(path.join(repoPath, 'secret.env'), '', 'utf8');
  mkdirSync(path.join(repoPath, 'src', 'bin'), { recursive: true });
  writeFileSync(path.join(repoPath, 'src', 'bin', 'keep.ts'), '', 'utf8');
  gitSync(['add', '-A'], repoPath);
  // `bin/` is ignored, so the tracked file below it is staged explicitly; that
  // is the case where a directory matching an ignore rule is not ignored.
  gitSync(['add', '-f', 'src/bin/keep.ts'], repoPath);
  gitSync(
    ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'],
    repoPath,
  );
  mkdirSync(plainPath, { recursive: true });
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
});

describe('listIgnoredDirectories', () => {
  it('lists ignored directories as absolute paths', async () => {
    const directories = await listIgnoredDirectories(repoPath);
    const expected = [path.resolve(repoPath, 'bin'), path.resolve(repoPath, 'obj')].sort();
    expect(directories.map((dir) => path.resolve(dir)).sort()).toEqual(expected);
  });

  it('leaves tracked directories and single ignored files out', async () => {
    const directories = (await listIgnoredDirectories(repoPath)).map((dir) => path.resolve(dir));
    expect(directories).not.toContain(path.resolve(repoPath, 'src', 'bin'));
    expect(directories).not.toContain(path.resolve(repoPath, 'secret.env'));
  });

  it('answers with an empty list outside a repository', async () => {
    expect(await listIgnoredDirectories(plainPath)).toEqual([]);
  });

  it('answers with an empty list for a missing directory', async () => {
    expect(await listIgnoredDirectories(missingPath)).toEqual([]);
  });
});
