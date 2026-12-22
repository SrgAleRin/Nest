import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { commandExistsInEnv, HarnessRegistry } from '../src/harness/registry.js';

/**
 * `list()` asks whether every harness command exists, so the lookup must not
 * spawn `where.exe`/`which`. These tests describe a Windows and a POSIX
 * machine explicitly, so the PATH lookup is never the machine's own.
 *
 * Fixtures carry uppercase suffixes: the Windows branch runs on any host, and
 * a case-sensitive filesystem must still match `.EXE` from `PATHEXT`. A POSIX
 * `PATH` splits on `:`, and every Windows path carries a drive colon, so the
 * PATH-scanning tests for that branch can only run on a POSIX host.
 */

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-registry-perf-'));

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

let counter = 0;

/** A folder holding the named files; a `null` entry becomes a directory. */
function binFolder(files: Record<string, string | null>): string {
  const dir = path.join(tempRoot, `bin-${(counter += 1)}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    if (content === null) mkdirSync(target, { recursive: true });
    else writeFileSync(target, content, 'utf8');
  }
  return dir;
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

describe('command lookup on Windows', () => {
  it('finds an .exe named by the command on PATH', () => {
    const dir = binFolder({ 'claude.EXE': '' });
    expect(commandExistsInEnv('claude', { PATH: dir, PATHEXT: DEFAULT_PATHEXT }, 'win32')).toBe(
      true,
    );
    expect(commandExistsInEnv('missing', { PATH: dir, PATHEXT: DEFAULT_PATHEXT }, 'win32')).toBe(
      false,
    );
  });

  it('finds a .cmd shim and falls back to the default PATHEXT', () => {
    const dir = binFolder({ 'opencode.CMD': '@echo off\r\n' });
    // No PATHEXT in the environment: the shell default still covers .CMD.
    expect(commandExistsInEnv('opencode', { PATH: dir }, 'win32')).toBe(true);
  });

  it('looks a name that already carries a PATHEXT suffix up verbatim', () => {
    const dir = binFolder({ 'tool.EXE': '' });
    expect(commandExistsInEnv('tool.EXE', { PATH: dir, PATHEXT: '.EXE;.CMD' }, 'win32')).toBe(true);
    // Case does not matter on Windows, and neither does PATHEXT's.
    expect(commandExistsInEnv('tool.exe', { PATH: dir, PATHEXT: '.EXE;.CMD' }, 'win32')).toBe(true);
  });

  it('ignores a directory that carries the command name', () => {
    const dir = binFolder({ 'agent.EXE': null, shim: null });
    expect(commandExistsInEnv('agent', { PATH: dir, PATHEXT: DEFAULT_PATHEXT }, 'win32')).toBe(
      false,
    );
    expect(commandExistsInEnv('shim', { PATH: dir, PATHEXT: DEFAULT_PATHEXT }, 'win32')).toBe(
      false,
    );
  });

  it('unwraps quoted PATH entries, skips blanks and keeps looking', () => {
    const empty = binFolder({});
    const dir = binFolder({ 'zcode.EXE': '' });
    const env: NodeJS.ProcessEnv = { PATH: `"${empty}";;;   ;"${dir}"` };
    expect(commandExistsInEnv('zcode', env, 'win32')).toBe(true);
  });

  it('reads PATH and PATHEXT regardless of the environment key case', () => {
    const dir = binFolder({ 'qwen.EXE': '' });
    const env = { Path: dir, Pathext: '.EXE' } as NodeJS.ProcessEnv;
    expect(commandExistsInEnv('qwen', env, 'win32')).toBe(true);
  });

  it('finds a name with an extension of its own as written', () => {
    const dir = binFolder({ 'agent.ps1': '' });
    // .PS1 is not in PATHEXT, so only the literal name can match.
    expect(commandExistsInEnv('agent.ps1', { PATH: dir }, 'win32')).toBe(true);
    expect(commandExistsInEnv('agent', { PATH: dir }, 'win32')).toBe(false);
  });

  it('completes an explicit path with a PATHEXT suffix', () => {
    const dir = binFolder({ 'tool.CMD': '@echo off\r\n' });
    const bare = path.join(dir, 'tool');
    expect(commandExistsInEnv(bare, { PATHEXT: DEFAULT_PATHEXT }, 'win32')).toBe(true);
    expect(commandExistsInEnv(path.join(dir, 'gone'), { PATHEXT: DEFAULT_PATHEXT }, 'win32')).toBe(
      false,
    );
  });
});

describe('command lookup on POSIX', () => {
  it('takes an explicit path as it is written', () => {
    const dir = binFolder({ agent: '' });
    expect(commandExistsInEnv(path.join(dir, 'agent'), {}, 'linux')).toBe(true);
    expect(commandExistsInEnv(path.join(dir, 'gone'), {}, 'linux')).toBe(false);
  });

  it('reports false when PATH is missing or the name is blank', () => {
    expect(commandExistsInEnv('agent', {}, 'linux')).toBe(false);
    expect(commandExistsInEnv('', { PATH: '/usr/bin' }, 'linux')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('finds an executable file on PATH', () => {
    const empty = binFolder({});
    const dir = binFolder({ agent: '#!/bin/sh\n' });
    const env: NodeJS.ProcessEnv = { PATH: `${empty}:${dir}` };
    expect(commandExistsInEnv('agent', env, 'linux')).toBe(true);
    expect(commandExistsInEnv('gone', env, 'linux')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('ignores a directory that carries the name', () => {
    const dir = binFolder({ tool: null });
    expect(commandExistsInEnv('tool', { PATH: dir }, 'linux')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('requires the execute bit', () => {
    const dir = binFolder({ plain: '#!/bin/sh\n', run: '#!/bin/sh\n' });
    chmodSync(path.join(dir, 'plain'), 0o644);
    chmodSync(path.join(dir, 'run'), 0o755);
    const env: NodeJS.ProcessEnv = { PATH: dir };

    expect(commandExistsInEnv('run', env, 'linux')).toBe(true);
    expect(commandExistsInEnv('plain', env, 'linux')).toBe(false);
  });
});

describe('HarnessRegistry PATH index', () => {
  it('finds commands across PATH folders and refreshes after invalidate', () => {
    const first = binFolder({ 'Claude.EXE': '' });
    const second = binFolder({ 'pi.CMD': '@echo off\r\n', 'copilot.EXE': null });
    const missing = path.join(tempRoot, `missing-${(counter += 1)}`);
    const registry = new HarnessRegistry({
      fakeHarnessScript: path.join(tempRoot, 'fake-harness.mjs'),
      platform: 'win32',
      env: {
        PATH: `"${first}";${missing};"${second}"`,
        PATHEXT: DEFAULT_PATHEXT,
        ComSpec: 'cmd.exe',
      },
      getSettings: () => ({
        disabledHarnesses: [],
        customCommand: '',
        harnessArgs: {},
        shellCommand: 'cmd.exe',
        customShells: [],
      }),
    });

    expect(registry.isActive('claude')).toBe(true);
    expect(registry.isActive('pi')).toBe(true);
    // A directory carrying the command name is not an executable.
    expect(registry.isActive('copilot')).toBe(false);
    expect(registry.isActive('codex')).toBe(false);

    // A new command appears on PATH: picked up once the cache is dropped.
    writeFileSync(path.join(second, 'codex.EXE'), '', 'utf8');
    registry.invalidate();
    expect(registry.isActive('codex')).toBe(true);
  });
});

describe('command lookup against the real environment', () => {
  it('resolves the running node binary', () => {
    // The runtime that executes the tests is by definition on this machine.
    expect(commandExistsInEnv(process.execPath, process.env)).toBe(true);
  });

  it('does not resolve a name that cannot be installed anywhere', () => {
    expect(commandExistsInEnv('nest-no-such-command-xyz', process.env)).toBe(false);
  });
});
