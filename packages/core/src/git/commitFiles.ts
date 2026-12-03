import type { CommitFileSummary, DiffFileStatus } from '@nest/shared';
import type { Numstat } from './numstat.js';

/** One record of `git diff --raw -z`: status, both paths and both modes. */
export interface RawDiffEntry {
  path: string;
  oldPath: string | null;
  status: DiffFileStatus;
  modeChanged: boolean;
}

/** The absent side of an added or deleted file reports this mode. */
const NULL_MODE = '000000';

function mapStatus(letter: string): DiffFileStatus {
  switch (letter) {
    case 'A':
    case 'C':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'M':
    case 'T':
      return 'modified';
    default:
      return 'unknown';
  }
}

/**
 * Parses `git diff --raw -z -M`. A record is
 * `:<old mode> <new mode> <old sha> <new sha> <status>\0<path>\0`, and a rename
 * or copy carries the source path before the destination path. The mode pair is
 * the only place a chmod shows up, so it decides `modeChanged`.
 */
export function parseRawDiff(raw: string): RawDiffEntry[] {
  const tokens = raw.split('\u0000');
  const entries: RawDiffEntry[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const header = tokens[index];
    if (!header || !header.startsWith(':')) continue;

    const fields = header.slice(1).split(' ');
    const status = fields[4] ?? '';
    if (!status) continue;
    const letter = status.charAt(0);
    const oldMode = fields[0] ?? NULL_MODE;
    const newMode = fields[1] ?? NULL_MODE;

    if (letter === 'R' || letter === 'C') {
      const oldPath = tokens[index + 1] ?? '';
      const newPath = tokens[index + 2] ?? '';
      index += 2;
      if (!oldPath || !newPath) continue;
      entries.push({
        path: newPath,
        oldPath,
        status: mapStatus(letter),
        modeChanged: oldMode !== newMode && oldMode !== NULL_MODE && newMode !== NULL_MODE,
      });
      continue;
    }

    const filePath = tokens[index + 1] ?? '';
    index += 1;
    if (!filePath) continue;
    entries.push({
      path: filePath,
      oldPath: null,
      status: mapStatus(letter),
      modeChanged: oldMode !== newMode && oldMode !== NULL_MODE && newMode !== NULL_MODE,
    });
  }

  return entries;
}

/**
 * Joins the raw records with the numstat counters. A binary file has no line
 * counts (`-` in numstat), which is exactly the `binary` flag of the summary.
 */
export function toCommitFiles(
  entries: readonly RawDiffEntry[],
  stats: Numstat,
): CommitFileSummary[] {
  return entries.map((entry) => {
    const stat = stats.get(entry.path);
    return {
      path: entry.path,
      oldPath: entry.oldPath,
      status: entry.status,
      // A missing numstat record is a mode-only change: no lines moved. A
      // record with `-` counters is a binary file, whose counts stay unknown.
      additions: stat === undefined ? 0 : stat.additions,
      deletions: stat === undefined ? 0 : stat.deletions,
      binary: stat !== undefined && stat.additions === null && stat.deletions === null,
      modeChanged: entry.modeChanged,
    };
  });
}
