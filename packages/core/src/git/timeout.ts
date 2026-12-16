/** Default timeout of one local read command (diff, log, merge-base), in ms. */
export const DEFAULT_GIT_READ_TIMEOUT_MS = 60_000;

/**
 * Timeout of one local read command. A slow machine or a huge repository can
 * need longer than the default, so `NEST_GIT_TIMEOUT_MS` overrides it; an
 * unparsable or non-positive value keeps the default.
 */
export function gitReadTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.NEST_GIT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_GIT_READ_TIMEOUT_MS;
}
