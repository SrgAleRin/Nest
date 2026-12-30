import { fetchedAtMs } from '../../state/dbMetaCache';

/** The part of a metadata answer the polling loop cares about. */
export interface RefreshingResult {
  fetchedAt: string;
  refreshing: boolean;
}

export interface PollMetadataOptions {
  /** Delay between two polls while main keeps reporting a background refresh. */
  delayMs?: number;
  /** How many extra polls to make before giving up on the background refresh. */
  maxAttempts?: number;
  /** Injectable sleep, so tests do not wait. */
  wait?: (ms: number) => Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Loads one metadata key and keeps polling while main reports a background
 * refresh. `load` gets `true` only on the first call, which is where an
 * explicit Refresh is forwarded. Every answer is stored with the server's
 * `fetchedAt`; after `maxAttempts` extra polls the last answer is stored with
 * `refreshing: false` so the tree stops claiming a refresh nobody polls again.
 * A rejection from `load` is not swallowed: the caller reports it.
 */
export async function loadMetadata<T extends RefreshingResult>(
  load: (refresh: boolean) => Promise<T>,
  store: (value: T, fetchedAt: number | undefined) => void,
  options: PollMetadataOptions = {},
): Promise<void> {
  const delayMs = options.delayMs ?? 600;
  const maxAttempts = options.maxAttempts ?? 10;
  const wait = options.wait ?? sleep;
  let attempt = 0;
  for (;;) {
    const value = await load(attempt === 0);
    const exhausted = value.refreshing && attempt >= maxAttempts;
    store(exhausted ? { ...value, refreshing: false } : value, fetchedAtMs(value.fetchedAt));
    if (!value.refreshing || exhausted) return;
    attempt += 1;
    await wait(delayMs);
  }
}
