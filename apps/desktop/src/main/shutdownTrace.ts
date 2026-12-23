import { appendFileSync } from 'node:fs';

/** Receives one shutdown phase, with an optional short detail. */
export type ShutdownTrace = (phase: string, detail?: string) => void;

/**
 * Starts a trace of the quit sequence in `file`, tagged with the `source` that
 * asked for the quit (a closed window, `window-all-closed`, or the quit event
 * itself).
 *
 * The file is truncated first, so it only ever holds the latest quit attempt.
 * The sink is synchronous and holds no handles or timers, because the quit it
 * records has to be able to end the process at any point. A trace that cannot
 * be written never breaks the quit: an unwritable path yields a no-op sink and
 * a failed append is dropped.
 */
export function startShutdownTrace(file: string, source: string): ShutdownTrace {
  const startedAt = Date.now();
  try {
    // The truncating write creates the file as well, so a failed quit from an
    // earlier run leaves nothing behind to confuse this one.
    appendFileSync(file, '', { flag: 'w' });
  } catch {
    return () => {};
  }
  return (phase, detail) => {
    const elapsed = Date.now() - startedAt;
    const suffix = detail === undefined ? '' : ` ${detail}`;
    const line = `${new Date().toISOString()} +${elapsed}ms ${source} ${phase}${suffix}\n`;
    try {
      appendFileSync(file, line);
    } catch {
      // The trace is diagnostic only; losing a line must not affect the quit.
    }
  };
}
