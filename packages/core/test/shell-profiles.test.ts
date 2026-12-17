import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { isShellHarnessId } from '@nest/shared';
import { HarnessRegistry } from '../src/harness/registry.js';

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);
const root = mkdtempSync(path.join(os.tmpdir(), 'nest-shell-profiles-'));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function binFolder(name: string, files: string[]): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const file of files) writeFileSync(path.join(dir, file), '', 'utf8');
  return dir;
}

interface ShellSettings {
  disabledHarnesses: string[];
  customCommand: string;
  harnessArgs: Record<string, string>;
  shellCommand: string;
  customShells: { id: string; label: string; command: string; args: string }[];
}

function settings(overrides: Partial<ShellSettings> = {}): ShellSettings {
  return {
    disabledHarnesses: [],
    customCommand: '',
    harnessArgs: {},
    shellCommand: '',
    customShells: [],
    ...overrides,
  };
}

describe('shell profiles', () => {
  it('exposes cmd.exe, pwsh and powershell.exe on Windows next to the default shell', () => {
    const dir = binFolder('win-all', ['cmd.exe', 'pwsh.exe', 'powershell.exe']);
    const registry = new HarnessRegistry({
      fakeHarnessScript,
      platform: 'win32',
      env: { PATH: dir, PATHEXT: '.EXE', ComSpec: 'cmd.exe' },
      getSettings: () => settings(),
    });
    const profiles = registry.list({ includeDisabled: true });
    const shells = profiles.filter((profile) => profile.id.startsWith('shell:'));

    expect(shells.map((profile) => profile.id)).toEqual([
      'shell:cmd',
      'shell:pwsh',
      'shell:powershell',
    ]);
    expect(shells.map((profile) => profile.command)).toEqual(['cmd.exe', 'pwsh', 'powershell.exe']);
    expect(shells.every((profile) => profile.available)).toBe(true);
    expect(shells.every((profile) => profile.source === 'builtin')).toBe(true);

    // The default Terminal follows the heuristic unless the setting overrides it.
    expect(profiles.find((profile) => profile.id === 'shell')?.command).toBe('pwsh');
    expect(isShellHarnessId('shell:pwsh')).toBe(true);
    expect(registry.inputMode('shell:pwsh')).toBe('line');
  });

  it('marks a Windows shell that is not installed as unavailable', () => {
    const dir = binFolder('win-only-cmd', ['cmd.exe']);
    const registry = new HarnessRegistry({
      fakeHarnessScript,
      platform: 'win32',
      env: { PATH: dir, PATHEXT: '.EXE', ComSpec: 'cmd.exe' },
      getSettings: () => settings(),
    });
    const profiles = registry.list({ includeDisabled: true });
    expect(profiles.find((profile) => profile.id === 'shell:cmd')?.available).toBe(true);
    expect(profiles.find((profile) => profile.id === 'shell:pwsh')?.available).toBe(false);
    expect(profiles.find((profile) => profile.id === 'shell:powershell')?.available).toBe(false);
    expect(profiles.find((profile) => profile.id === 'shell')?.command).toBe('cmd.exe');
  });

  it('does not invent Windows shells on other platforms', () => {
    const registry = new HarnessRegistry({
      fakeHarnessScript,
      platform: 'linux',
      env: { SHELL: '/bin/bash', PATH: '' },
      getSettings: () => settings(),
    });
    const shells = registry
      .list({ includeDisabled: true })
      .filter((profile) => profile.id.startsWith('shell:'));
    expect(shells).toEqual([]);
    expect(registry.list({ includeDisabled: true }).find((p) => p.id === 'shell')?.command).toBe(
      '/bin/bash',
    );
  });

  it('turns every custom shell into a shell:<id> profile with its own arguments', () => {
    const dir = binFolder('custom', ['cmd.exe', 'pwsh.exe', 'nu.exe']);
    const registry = new HarnessRegistry({
      fakeHarnessScript,
      platform: 'win32',
      env: { PATH: dir, PATHEXT: '.EXE' },
      getSettings: () =>
        settings({
          harnessArgs: { 'shell:work': '--ignored' },
          customShells: [
            { id: 'work', label: 'PowerShell (work)', command: 'pwsh', args: '-NoLogo -NoProfile' },
            { id: 'nu', label: '', command: 'nu', args: '' },
            { id: 'empty', label: 'Broken', command: '  ', args: '' },
          ],
        }),
    });
    const profiles = registry.list({ includeDisabled: true });
    const work = profiles.find((profile) => profile.id === 'shell:work');
    expect(work).toMatchObject({
      label: 'PowerShell (work)',
      description: 'pwsh -NoLogo -NoProfile',
      command: 'pwsh',
      args: ['-NoLogo', '-NoProfile'],
      source: 'custom',
      available: true,
    });
    // The label falls back to the command when the row has no name.
    const nu = profiles.find((profile) => profile.id === 'shell:nu');
    expect(nu).toMatchObject({ label: 'nu', command: 'nu', args: [], available: true });
    expect(profiles.some((profile) => profile.id === 'shell:empty')).toBe(false);
    expect(registry.inputMode('shell:work')).toBe('line');
  });

  it('keeps custom shells after a settings change without recreating the registry', () => {
    const dir = binFolder('live', ['pwsh.exe']);
    const state = settings();
    const registry = new HarnessRegistry({
      fakeHarnessScript,
      platform: 'win32',
      env: { PATH: dir, PATHEXT: '.EXE' },
      getSettings: () => state,
    });
    expect(registry.list({ includeDisabled: true }).some((p) => p.id === 'shell:one')).toBe(false);

    state.customShells = [{ id: 'one', label: 'One', command: 'pwsh', args: '' }];
    expect(registry.list({ includeDisabled: true }).find((p) => p.id === 'shell:one')).toBeTruthy();

    state.disabledHarnesses = ['shell:one'];
    expect(registry.list().some((p) => p.id === 'shell:one')).toBe(false);
    expect(registry.get('shell:one', { allowDisabled: true }).id).toBe('shell:one');
  });
});
