import { diffRequestKey } from './diffTarget';
import type { DiffRequest } from './diffTarget';

/** What the Diff panel must do to show `request` at `version`. */
export type DiffReloadPlan = 'loaded' | 'follow-up' | 'load';

/**
 * Decides how a wanted view is reached, without touching git.
 *
 * - `loaded`: the diff on screen was read at exactly this version.
 * - `follow-up`: this very view is still being read. A watcher tick must not
 *   restart that read; one reload follows once it lands.
 * - `load`: nothing is in flight for this view, so it is read now.
 */
export function planDiffReload(input: {
  request: DiffRequest;
  version: number;
  loaded: { request: DiffRequest; version: number } | null;
  inFlightKey: string | null;
}): DiffReloadPlan {
  if (input.loaded?.request === input.request && input.loaded.version === input.version) {
    return 'loaded';
  }
  if (input.inFlightKey !== null && input.inFlightKey === diffRequestKey(input.request)) {
    return 'follow-up';
  }
  return 'load';
}
