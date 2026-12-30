import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import type { SpawnPty } from '../src/services/sessions.js';
import './gitEnv.js';

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-harness-env-')));
const dbPath = path.join(tempRoot, 'nest.db');
const worktreesRoot = path.join(tempRoot, 'worktrees');
let core: Core | null = null;

const envs: Array<Record<string, string>> = [];

/** In-process PTY: captures the env of every spawn, spawns nothing. */
const capturingPty: SpawnPty = (_command, _args, _cwd, input) => {
  envs.push(input.env);
  return {
    onData: () => {},
    onExit: () => {},
    write: () => {},
    resize: () => {},
    kill: () => {},
  };
};

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

function makeRepo(name: string): string {
  const repo = path.join(tempRoot, name);
  mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  writeFileSync(path.join(repo, 'README.md'), '# demo\n', 'utf8');
  git(['add', '.'], repo);
  git(['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'], repo);
  return repo;
}

function openCore(): Core {
  return createCore({
    dbPath,
    worktreesRoot,
    fakeHarnessScript,
    autoResumeSessions: false,
    sessions: { spawnPty: capturingPty, snapshotIntervalMs: 0 },
  });
}

afterAll(() => {
  try {
    core?.close();
  } catch {
    // the database may already be closed
  }
  try {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch {
    // The temp tree is reclaimed by the OS.
  }
});

describe('harness environment wiring', () => {
  it('reads the harness env text at spawn time, not from a cache', async () => {
    core = openCore();
    const { checkout } = await core.projects.add(makeRepo('repo'));

    core.settings.update({ harnessEnv: { shell: 'NEST_ENV_WIRING=1' } });
    await core.sessions.start({ taskId: checkout.id, harnessId: 'shell' });
    expect(envs).toHaveLength(1);
    expect(envs[0]?.NEST_ENV_WIRING).toBe('1');

    // Clearing the text applies to the next spawn without reopening the core.
    core.settings.update({ harnessEnv: {} });
    await core.sessions.start({ taskId: checkout.id, harnessId: 'shell' });
    expect(envs).toHaveLength(2);
    expect(envs[1]?.NEST_ENV_WIRING).toBeUndefined();
  });
});
