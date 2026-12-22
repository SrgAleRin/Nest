import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export interface CopilotHookPluginConfig {
  pluginDir: string;
  hookEndpoint: string;
}

/** Copilot CLI events the generated plugin subscribes to, in write order. */
const HOOK_EVENTS = [
  'sessionStart',
  'userPromptSubmitted',
  'permissionRequest',
  'notification',
  'agentStop',
  'sessionEnd',
] as const;

const PLUGIN_MANIFEST = {
  name: 'nest-attention-hooks',
  version: '0.1.0',
  description: 'Nest session attention and status hooks',
  hooks: 'hooks/hooks.json',
} as const;

const FILE_MODE = 0o644;

/**
 * Synchronous atomic replace. `atomic-file.ts` only offers an async writer and
 * the spawn path needs the plugin on disk before the process starts.
 */
export function writeFileSyncAtomically(target: string, text: string): void {
  const temporary = path.join(path.dirname(target), `.nest-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, text, { encoding: 'utf8', mode: FILE_MODE, flag: 'wx' });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Write `text` only when the file is missing or holds different content. */
export function writeIfChanged(target: string, text: string): void {
  try {
    if (readFileSync(target, 'utf8') === text) return;
  } catch {
    // Missing or unreadable: fall through and write it.
  }
  writeFileSyncAtomically(target, text);
}

function buildHooksDocument(hookEndpoint: string): Record<string, unknown> {
  const base = hookEndpoint.replace(/\/+$/, '');
  const hooks: Record<string, unknown> = {};
  for (const event of HOOK_EVENTS) {
    hooks[event] = [
      {
        type: 'http',
        url: `${base}/hook/copilot/${event}`,
        headers: {
          'x-nest-hook-token': '$NEST_HOOK_TOKEN',
          'x-nest-session-id': '$NEST_SESSION_ID',
        },
        allowedEnvVars: ['NEST_HOOK_TOKEN', 'NEST_SESSION_ID'],
        timeoutSec: 2,
      },
    ];
  }
  return { version: 1, hooks };
}

/**
 * Materialize the Copilot CLI `--plugin-dir` hook plugin and return its
 * directory. Identical files are left untouched so parallel spawns are cheap.
 */
export function ensureCopilotHookPlugin(config: CopilotHookPluginConfig): string {
  const hooksDir = path.join(config.pluginDir, 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  writeIfChanged(
    path.join(config.pluginDir, 'plugin.json'),
    `${JSON.stringify(PLUGIN_MANIFEST, null, 2)}\n`,
  );
  writeIfChanged(
    path.join(hooksDir, 'hooks.json'),
    `${JSON.stringify(buildHooksDocument(config.hookEndpoint), null, 2)}\n`,
  );
  return config.pluginDir;
}

/** Extra Copilot CLI arguments and environment that activate the plugin. */
export function copilotHookSpawnConfig(
  pluginDir: string,
  token: string,
): { args: string[]; env: Record<string, string> } {
  return {
    args: ['--plugin-dir', pluginDir],
    env: { COPILOT_HOOK_ALLOW_LOCALHOST: '1', NEST_HOOK_TOKEN: token },
  };
}
