/**
 * The one release of the app's handles (PTY sessions, database, watches), with
 * a bound on how long a caller waits for it.
 *
 * Quit and the updater share one run: an update may only start once the app
 * holds nothing, and a second caller must never start a second release over a
 * half-released app. A run that outlives the bound is reported as unfinished
 * rather than waited for, so a stuck handle can neither trap the user in an app
 * that will not close nor let an installer start while something is still open.
 */

/** Runs `release` synchronously and turns a synchronous throw into a rejection. */
function start(release: () => Promise<void>): Promise<void> {
  try {
    return release();
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

/**
 * Resolves `true` once `work` fulfils, `false` when `ms` runs out first, and
 * rejects with the reason when `work` rejects. A rejection is never turned into
 * `true`: a caller that needs the release to have happened must see it failed.
 */
export function settledWithin(work: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    void work.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * A function that runs `release` at most once and reports, on every call,
 * whether that run settled inside `timeoutMs`. Later calls never start a second
 * run: they wait for the first one and answer with its outcome.
 */
export function createBoundedRelease(
  release: () => Promise<void>,
  timeoutMs: number,
): () => Promise<boolean> {
  let run: Promise<void> | null = null;
  return () => {
    run ??= start(release);
    return settledWithin(run, timeoutMs);
  };
}
