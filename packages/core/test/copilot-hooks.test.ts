import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { copilotHookSpawnConfig, ensureCopilotHookPlugin } from '../src/harness/copilotHooks.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempPluginDir(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'nest-copilot-hooks-'));
  directories.push(directory);
  return path.join(directory, 'plugin');
}

/** Fix a file's timestamps so a rewrite is visible as a newer mtime. */
function pinMtime(target: string): Date {
  const pinned = new Date('2020-01-01T00:00:00.000Z');
  utimesSync(target, pinned, pinned);
  return pinned;
}

function readJson(target: string): Record<string, unknown> {
  return JSON.parse(readFileSync(target, 'utf8')) as Record<string, unknown>;
}

describe('ensureCopilotHookPlugin', () => {
  it('writes the plugin manifest and hook document', () => {
    const pluginDir = tempPluginDir();
    const returned = ensureCopilotHookPlugin({
      pluginDir,
      hookEndpoint: 'http://127.0.0.1:4321/',
    });

    expect(returned).toBe(pluginDir);
    expect(readJson(path.join(pluginDir, 'plugin.json'))).toEqual({
      name: 'nest-attention-hooks',
      version: '0.1.0',
      description: 'Nest session attention and status hooks',
      hooks: 'hooks/hooks.json',
    });

    const document = readJson(path.join(pluginDir, 'hooks', 'hooks.json'));
    expect(document['version']).toBe(1);
    const hooks = document['hooks'] as Record<string, unknown>;
    expect(Object.keys(hooks).sort()).toEqual(
      [
        'agentStop',
        'notification',
        'permissionRequest',
        'sessionEnd',
        'sessionStart',
        'userPromptSubmitted',
      ].sort(),
    );

    expect(hooks['sessionStart']).toEqual([
      {
        type: 'http',
        url: 'http://127.0.0.1:4321/hook/copilot/sessionStart',
        headers: {
          'x-nest-hook-token': '$NEST_HOOK_TOKEN',
          'x-nest-session-id': '$NEST_SESSION_ID',
        },
        allowedEnvVars: ['NEST_HOOK_TOKEN', 'NEST_SESSION_ID'],
        timeoutSec: 2,
      },
    ]);
    expect(hooks['permissionRequest']).toEqual([
      expect.objectContaining({ url: 'http://127.0.0.1:4321/hook/copilot/permissionRequest' }),
    ]);
    expect(hooks['notification']).toEqual([
      expect.objectContaining({ url: 'http://127.0.0.1:4321/hook/copilot/notification' }),
    ]);
    expect(hooks['userPromptSubmitted']).toEqual([
      expect.objectContaining({ url: 'http://127.0.0.1:4321/hook/copilot/userPromptSubmitted' }),
    ]);
    expect(hooks['agentStop']).toEqual([
      expect.objectContaining({ url: 'http://127.0.0.1:4321/hook/copilot/agentStop' }),
    ]);
    expect(hooks['sessionEnd']).toEqual([
      expect.objectContaining({ url: 'http://127.0.0.1:4321/hook/copilot/sessionEnd' }),
    ]);
  });

  it('leaves identical files untouched on a second call', () => {
    const pluginDir = tempPluginDir();
    const config = { pluginDir, hookEndpoint: 'http://127.0.0.1:4321' };
    ensureCopilotHookPlugin(config);

    const manifest = path.join(pluginDir, 'plugin.json');
    const hookDocument = path.join(pluginDir, 'hooks', 'hooks.json');
    const before = readFileSync(hookDocument, 'utf8');
    const pinned = pinMtime(hookDocument);
    pinMtime(manifest);

    ensureCopilotHookPlugin(config);

    expect(readFileSync(hookDocument, 'utf8')).toBe(before);
    expect(statSync(hookDocument).mtimeMs).toBe(pinned.getTime());
    expect(statSync(manifest).mtimeMs).toBe(pinned.getTime());
  });

  it('rewrites the hook document when the endpoint changes', () => {
    const pluginDir = tempPluginDir();
    ensureCopilotHookPlugin({ pluginDir, hookEndpoint: 'http://127.0.0.1:4321' });
    const hookDocument = path.join(pluginDir, 'hooks', 'hooks.json');
    const pinned = pinMtime(hookDocument);

    ensureCopilotHookPlugin({ pluginDir, hookEndpoint: 'http://127.0.0.1:9999' });

    const document = readJson(hookDocument);
    const hooks = document['hooks'] as Record<string, { url: string }[]>;
    expect(hooks['agentStop']?.[0]?.url).toBe('http://127.0.0.1:9999/hook/copilot/agentStop');
    expect(statSync(hookDocument).mtimeMs).toBeGreaterThan(pinned.getTime());
    expect(readFileSync(hookDocument, 'utf8')).not.toContain('4321');
  });
});

describe('copilotHookSpawnConfig', () => {
  it('returns the plugin directory argument and hook environment', () => {
    const config = copilotHookSpawnConfig(path.join(os.tmpdir(), 'nest-plugin'), 'token-abc');
    expect(config.args).toEqual(['--plugin-dir', path.join(os.tmpdir(), 'nest-plugin')]);
    expect(config.env).toEqual({
      COPILOT_HOOK_ALLOW_LOCALHOST: '1',
      NEST_HOOK_TOKEN: 'token-abc',
    });
  });
});
