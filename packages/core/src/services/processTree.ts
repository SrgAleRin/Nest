import { execFile } from 'node:child_process';

/**
 * How long `taskkill` is allowed to take before its own process is killed and
 * the caller is released. A stuck tree kill must never hang the quit path.
 */
const DEFAULT_KILL_TREE_TIMEOUT_MS = 1500;

/**
 * Force-kills a process and every descendant it spawned.
 *
 * On Windows a ConPTY session is a console process tree: killing the shell
 * alone leaves the harness (and the tools it started) running, so `taskkill`
 * runs with `/T` for the descendants and `/F` for a forced kill. Any failure
 * (an already dead pid, a missing `taskkill`) is a success for the caller: the
 * goal is the tree being gone, not the command reporting it. On other platforms
 * the caller's own `kill()` already signals the process group, so nothing is
 * spawned here.
 */
export function killProcessTree(
  pid: number,
  timeoutMs: number = DEFAULT_KILL_TREE_TIMEOUT_MS,
): Promise<void> {
  if (process.platform !== 'win32') return Promise.resolve();

  return new Promise<void>((resolve) => {
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };

    let child: ReturnType<typeof execFile> | undefined;
    // A deadline instead of waiting for a `taskkill` that never reports back.
    const giveUp = (): void => {
      try {
        child?.kill();
      } catch {
        // the command already exited between the deadline and this kill
      }
      settle();
    };
    const timer = setTimeout(giveUp, timeoutMs);
    // A pending timeout must never keep the process alive on its own.
    timer.unref();

    try {
      // Arguments stay an array: a pid is safe, but Windows command-line
      // quoting is not worth a concatenated string.
      child = execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
        clearTimeout(timer);
        settle();
      });
    } catch {
      clearTimeout(timer);
      settle();
    }
  });
}
