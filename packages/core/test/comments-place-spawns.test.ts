import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

/**
 * Placement reads the noted files in a bounded number of git processes: the
 * viewed file keeps its own wide diff and every other noted file travels in one
 * pathspec diff, so a ninth noted file does not spawn a ninth diff.
 */

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-comments-spawns-'));
const repoPath = path.join(tempRoot, 'repo');
const dbPath = path.join(tempRoot, 'nest.db');

const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((name) => `src/${name}.ts`);
const viewed = 'src/a.ts';

let core: Core | null = null;
let taskId = '';

function git(args: string[]): void {
  execFileSync('git', args, { cwd: repoPath, stdio: 'ignore', windowsHide: true });
}

function write(filePath: string, lines: string[]): void {
  const full = path.join(repoPath, filePath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
}

const committed = ['line one', 'line two', 'line three'];
const changed = [...committed, 'line four', 'line five'];

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main']);
  for (const filePath of files) write(filePath, committed);
  git(['add', '.']);
  git(['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init']);
  // Every file changes on its unstaged side, so a `both` diff has one hunk each.
  for (const filePath of files) write(filePath, changed);

  core = createCore({
    dbPath,
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
  const { project } = await core.projects.add(repoPath);
  taskId = core.tasks.ensureCheckout(project.id).id;

  // One note per file, on the first added line of its own hunk.
  for (const filePath of files) {
    await core.comments.create({
      taskId,
      filePath,
      line: 4,
      side: 'new',
      body: `note on ${filePath}`,
      anchor: { mode: 'both', staged: false },
    });
  }
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('comment placement spawns', () => {
  it('does not spawn a git process per noted file', async () => {
    process.env.NEST_PROFILE_STARTUP = '1';
    try {
      const { resetStartupProfile, getStartupProfileSummary } =
        await import('../src/startup-profile.js');
      resetStartupProfile();
      const result = await core!.comments.list(taskId, { mode: 'both', path: viewed });
      const gitSpawns = getStartupProfileSummary().spawns.git.total;

      console.info(`[comments-place-spawns] ${files.length} noted files: ${gitSpawns} git spawns`);

      expect(result).toHaveLength(files.length);
      const own = result.find((comment) => comment.filePath === viewed);
      expect(own?.placement).toEqual({ kind: 'inline' });
      for (const comment of result) {
        expect(comment.placement).toEqual({ kind: 'inline' });
      }
      // Two diff reads for the viewed file, two for the path set and one status.
      expect(gitSpawns).toBeLessThanOrEqual(6);
      expect(gitSpawns).toBeLessThan(12);
    } finally {
      delete process.env.NEST_PROFILE_STARTUP;
    }
  });

  it('does not probe local changes when every note is inline', async () => {
    const diffPaths = vi.spyOn(core!.git, 'diffPaths');
    process.env.NEST_PROFILE_STARTUP = '1';
    try {
      const { resetStartupProfile, getStartupProfileSummary } =
        await import('../src/startup-profile.js');
      resetStartupProfile();
      const result = await core!.comments.list(taskId, { mode: 'unstaged', path: viewed });
      const gitSpawns = getStartupProfileSummary().spawns.git.total;

      console.info(
        `[comments-place-spawns] ${files.length} inline notes (unstaged): ${gitSpawns} git spawns`,
      );

      // One unstaged pathspec diff places the seven other files; nothing asks
      // for a `both` diff just to learn each file's local change.
      const probes = diffPaths.mock.calls.map(([, request]) => request);
      expect(probes).toHaveLength(1);
      expect(probes[0]?.mode).toBe('unstaged');
      expect([...(probes[0]?.paths ?? [])].sort()).toEqual(
        files.filter((filePath) => filePath !== viewed),
      );
      expect(result).toHaveLength(files.length);
      for (const comment of result) {
        expect(comment.placement).toEqual({ kind: 'inline' });
      }
      // One viewed diff, one pathspec diff and its status read: no probe.
      expect(gitSpawns).toBeLessThanOrEqual(3);
    } finally {
      diffPaths.mockRestore();
      delete process.env.NEST_PROFILE_STARTUP;
    }
  });
});
