import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { HarnessRegistry } from '../src/harness/registry.js';

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);
const root = mkdtempSync(path.join(os.tmpdir(), 'nest-registry-active-'));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

interface RegistrySettings {
  disabledHarnesses: string[];
  customCommand: string;
  harnessArgs: Record<string, string>;
  shellCommand: string;
  customShells: { id: string; label: string; command: string; args: string }[];
}

function settings(disabledHarnesses: string[] = []): RegistrySettings {
  return {
    disabledHarnesses,
    customCommand: '',
    harnessArgs: {},
    shellCommand: '',
    customShells: [],
  };
}

const windows = process.platform === 'win32';

function binFolder(name: string, files: string[]): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const file of files) {
    const target = path.join(dir, file);
    writeFileSync(target, '#!/bin/sh\n', 'utf8');
    if (!windows) chmodSync(target, 0o755);
  }
  return dir;
}

function registryWith(bin: string, disabledHarnesses: string[] = []): HarnessRegistry {
  return new HarnessRegistry({
    fakeHarnessScript,
    platform: windows ? 'win32' : 'linux',
    env: windows ? { PATH: bin, PATHEXT: '.EXE' } : { PATH: bin },
    getSettings: () => settings(disabledHarnesses),
  });
}

const piExecutable = windows ? 'pi.exe' : 'pi';

describe('HarnessRegistry.isActive', () => {
  it('is true for an installed harness that is not disabled', () => {
    const bin = binFolder('active', [piExecutable]);
    expect(registryWith(bin).isActive('pi')).toBe(true);
  });

  it('is false when the harness is disabled in Settings', () => {
    const bin = binFolder('disabled', [piExecutable]);
    expect(registryWith(bin, ['pi']).isActive('pi')).toBe(false);
  });

  it('is false when the command is not on PATH', () => {
    const bin = binFolder('empty', []);
    expect(registryWith(bin).isActive('pi')).toBe(false);
  });

  it('is false for an unknown id', () => {
    const bin = binFolder('unknown', [piExecutable]);
    expect(registryWith(bin).isActive('no-such-harness')).toBe(false);
  });
});
