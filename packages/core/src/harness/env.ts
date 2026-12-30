import { parseHarnessEnv } from '@nest/shared';

export {
  parseHarnessEnv,
  normalizeHarnessEnv,
  harnessEnvIssues,
  type EnvAssignment,
} from '@nest/shared';

/**
 * Reads `key` from a plain environment object, matching any case spelling on
 * Windows where variable names are case-insensitive.
 */
export function getEnvValue(
  env: Record<string, string>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (platform !== 'win32') return undefined;
  const upper = key.toUpperCase();
  for (const existing of Object.keys(env)) {
    if (existing.toUpperCase() === upper) return env[existing];
  }
  return undefined;
}

/**
 * Writes `key` into a plain environment object. On Windows every other case
 * spelling is deleted first, so the block never holds two spellings of one name.
 */
export function setEnvValue(
  env: Record<string, string>,
  key: string,
  value: string,
  platform: NodeJS.Platform = process.platform,
): void {
  deleteEnvValue(env, key, platform);
  env[key] = value;
}

/**
 * Fills `values` into `env`, writing each entry with `setEnvValue` only when
 * `getEnvValue` finds nothing under any case spelling for `platform`. A value
 * already present under any case spelling wins and is never duplicated.
 */
export function fillMissingEnv(
  env: Record<string, string>,
  values: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): void {
  for (const [key, value] of Object.entries(values)) {
    if (getEnvValue(env, key, platform) === undefined) setEnvValue(env, key, value, platform);
  }
}

/**
 * Removes `key` from a plain environment object, every case spelling on Windows
 * and exactly that name otherwise.
 */
export function deleteEnvValue(
  env: Record<string, string>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const insensitive = platform === 'win32';
  const upper = key.toUpperCase();
  for (const existing of Object.keys(env)) {
    if (existing === key || (insensitive && existing.toUpperCase() === upper)) delete env[existing];
  }
}

/**
 * Applies an env text to a process environment in place.
 *
 * The grammar (`KEY=value` per line, comments, unusable lines) lives in
 * `packages/shared/src/env.ts` and is re-exported here; this module owns the
 * platform-aware part.
 *
 * Windows variable names are case-insensitive, so there a `PATH=` override
 * replaces an existing `Path=` instead of leaving both in the block.
 */
export function applyHarnessEnv(
  env: Record<string, string>,
  text: string,
  platform: NodeJS.Platform = process.platform,
): void {
  for (const { key, value } of parseHarnessEnv(text)) {
    if (value === null) deleteEnvValue(env, key, platform);
    else setEnvValue(env, key, value, platform);
  }
}

export interface SessionEnvInput {
  inherited: NodeJS.ProcessEnv;
  harnessId: string;
  taskId: string;
  sessionId: string;
  harnessEnv?: string;
  platform?: NodeJS.Platform;
}

/**
 * Builds the whole session environment in order: the defined inherited
 * entries, the encoding and colour defaults when the inherited value is
 * missing or empty, the settings lines, then the Nest-owned variables.
 */
export function buildSessionEnv(input: SessionEnvInput): Record<string, string> {
  const platform = input.platform ?? process.platform;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.inherited)) {
    if (value !== undefined) env[key] = value;
  }

  // UTF-8 and truecolour everywhere; only filled in when the inherited
  // environment has no opinion. These come before the settings block, so a
  // settings line can still override or remove them.
  if (!getEnvValue(env, 'COLORTERM', platform))
    setEnvValue(env, 'COLORTERM', 'truecolor', platform);
  if (!getEnvValue(env, 'PYTHONUTF8', platform)) setEnvValue(env, 'PYTHONUTF8', '1', platform);
  if (!getEnvValue(env, 'PYTHONIOENCODING', platform)) {
    setEnvValue(env, 'PYTHONIOENCODING', 'utf-8', platform);
  }

  // Settings' env overrides come after the inherited block and the encoding
  // defaults (so `KEY=` can drop an inherited variable or a default) and
  // before the terminal and Nest variables below, which the session protocol
  // depends on and Settings may not break.
  if (input.harnessEnv) applyHarnessEnv(env, input.harnessEnv, platform);

  // Nest-owned variables are written through the case-aware helpers, so on
  // Windows no other spelling of the same name survives in the block.
  setEnvValue(env, 'TERM', 'xterm-256color', platform);
  setEnvValue(env, 'NEST', '1', platform);
  setEnvValue(env, 'NEST_TASK_ID', input.taskId, platform);
  setEnvValue(env, 'NEST_SESSION_ID', input.sessionId, platform);
  setEnvValue(env, 'NEST_HARNESS', input.harnessId, platform);
  deleteEnvValue(env, 'ELECTRON_RUN_AS_NODE', platform);

  // pi reports its state over OSC 7501 only after a terminal answers its detection
  // query, and Windows ConPTY swallows that answer, so pi is asked to report
  // unconditionally. An explicit setting from the user's environment still wins.
  if (input.harnessId === 'pi' && getEnvValue(env, 'PI_PROGRAM_STATUS', platform) === undefined) {
    setEnvValue(env, 'PI_PROGRAM_STATUS', '1', platform);
  }

  return env;
}

/**
 * Copy of `env` carrying the Windows cmd.exe launch line in `NEST_LAUNCH`,
 * replacing any other case spelling of the name instead of duplicating it.
 */
export function withWindowsLaunch(
  env: Record<string, string>,
  commandLine: string,
): Record<string, string> {
  const next: Record<string, string> = { ...env };
  setEnvValue(next, 'NEST_LAUNCH', commandLine, 'win32');
  return next;
}
