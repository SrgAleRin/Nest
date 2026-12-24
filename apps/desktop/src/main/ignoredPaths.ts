import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Most ignored directories one workspace contributes to its watch. */
const MAX_IGNORED_DIRECTORIES = 200;
const LIST_TIMEOUT_MS = 15_000;
const LIST_MAX_BUFFER = 8 * 1024 * 1024;

/**
 * Directories of a workspace that git ignores, as absolute paths.
 *
 * `@parcel/watcher` takes an entry that is not a glob as a path and prunes
 * everything below it, so an absolute directory path is exactly what its
 * `ignore` list needs. A build writing thousands of files below an ignored
 * directory cannot change what git reports, so those events never reach the
 * debounce. A single ignored file is left out: it is one event, not a storm.
 *
 * Anything that goes wrong answers with an empty list: the watch then keeps the
 * static ignore globs and stays correct, only busier.
 */
export async function listIgnoredDirectories(workspacePath: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        '--no-optional-locks',
        'ls-files',
        '-z',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
      ],
      {
        cwd: workspacePath,
        encoding: 'utf8',
        windowsHide: true,
        timeout: LIST_TIMEOUT_MS,
        maxBuffer: LIST_MAX_BUFFER,
      },
    );
    const directories: string[] = [];
    for (const entry of stdout.split('\0')) {
      if (directories.length >= MAX_IGNORED_DIRECTORIES) break;
      // `--directory` reports a whole ignored directory as `dir/`; `-z` prints
      // paths verbatim, so nothing is quoted or escaped.
      if (!entry.endsWith('/')) continue;
      directories.push(path.resolve(workspacePath, entry.slice(0, -1)));
    }
    return directories;
  } catch {
    return [];
  }
}
