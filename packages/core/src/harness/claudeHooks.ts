import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { writeIfChanged } from './copilotHooks.js';

export interface ClaudeHookSettingsConfig {
  /** Directory the settings file is written to. */
  pluginDir: string;
  hookEndpoint: string;
}

/** Claude Code lifecycle events Nest subscribes to, in write order. */
const HOOK_EVENTS = [
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'Notification',
  'Stop',
  'StopFailure',
  'Interrupt',
] as const;

/**
 * Materializes the `--settings` file that points Claude Code's HTTP hooks at
 * Nest and returns its path. Identical files are left untouched so parallel
 * spawns are cheap.
 */
export function ensureClaudeHookSettings(config: ClaudeHookSettingsConfig): string {
  const base = config.hookEndpoint.replace(/\/+$/, '');
  const hooks: Record<string, unknown> = {};
  for (const event of HOOK_EVENTS) {
    hooks[event] = [
      {
        hooks: [
          {
            type: 'http',
            url: `${base}/hook/claude/${event}`,
            headers: {
              'x-nest-hook-token': '$NEST_HOOK_TOKEN',
              'x-nest-session-id': '$NEST_SESSION_ID',
            },
            allowedEnvVars: ['NEST_HOOK_TOKEN', 'NEST_SESSION_ID'],
            timeout: 2,
          },
        ],
      },
    ];
  }
  const target = path.join(config.pluginDir, 'settings.json');
  mkdirSync(config.pluginDir, { recursive: true });
  writeIfChanged(target, `${JSON.stringify({ hooks }, null, 2)}\n`);
  return target;
}

/**
 * Extra Claude Code arguments and environment that activate the hooks. The
 * settings file is passed by path, not as inline JSON: an argument full of
 * double quotes would have to survive Windows `cmd.exe` quoting.
 */
export function claudeHookSpawnConfig(
  settingsPath: string,
  token: string,
): { args: string[]; env: Record<string, string> } {
  return { args: ['--settings', settingsPath], env: { NEST_HOOK_TOKEN: token } };
}
