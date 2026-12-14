/**
 * Maps a file reference printed in terminal text onto one path of the task
 * workspace. Pure: no I/O, no DOM, no React — the caller passes the
 * `files.list` result in.
 */
export type FileReferenceMatch =
  /** The reference names this path exactly (separators and case may differ). */
  | { kind: 'exact'; path: string }
  /** Exactly one workspace path ends with the reference. */
  | { kind: 'suffix'; path: string }
  /** Several workspace paths end with the reference; the caller has to ask. */
  | { kind: 'ambiguous'; candidates: string[] }
  | { kind: 'missing' };

/** At most this many candidates are reported for an ambiguous reference. */
export const MAX_AMBIGUOUS_CANDIDATES = 10;

/** A Windows drive prefix at the start of a reference: `C:` or `d:`. */
const DRIVE_PREFIX = /^[A-Za-z]:/;

/**
 * Normalises a reference to the shape `files.list` returns: `/`-separated,
 * relative to the workspace root. Returns `null` for anything that cannot name
 * a file inside the workspace.
 */
function normalizeReference(reference: string): string | null {
  let path = reference.replace(/\\/g, '/');

  // A reference may be absolute (`D:\src\NetTools\File.cs`) or explicitly
  // relative (`./src/a.ts`); the workspace list is relative to its root, so
  // both prefixes are dropped, in either order (`./D:/src/a.ts`). `.` segments
  // are not dropped, only `..` is refused. The leading trim lets a padded
  // ` ./a.ts ` lose its prefix as well.
  path = path.trim();
  let stripped = true;
  while (stripped) {
    stripped = false;
    if (DRIVE_PREFIX.test(path)) {
      path = path.replace(DRIVE_PREFIX, '');
      stripped = true;
    }
    if (path.startsWith('./')) {
      path = path.slice(2);
      stripped = true;
    }
    if (path.startsWith('/')) {
      path = path.replace(/^\/+/, '');
      stripped = true;
    }
  }
  path = path.replace(/\/{2,}/g, '/');
  path = path.trim();

  if (path === '') return null;
  // Never resolve outside the workspace, and never accept a `path:line`
  // reference here — the caller strips the line/column suffix first.
  if (path.split('/').includes('..')) return null;
  if (path.includes(':')) return null;
  return path;
}

/**
 * Maps one reference path onto a workspace path. `workspacePaths` is the
 * `files.list` result: `/`-separated, relative to the workspace root.
 */
export function resolveWorkspacePath(
  reference: string,
  workspacePaths: readonly string[],
): FileReferenceMatch {
  const target = normalizeReference(reference);
  if (target === null) return { kind: 'missing' };

  const lowered = target.toLowerCase();
  // A suffix match is `/` + reference, so the separator is part of the needle.
  const suffix = '/' + lowered;
  const bareName = !lowered.includes('/');

  let exact: string | null = null;
  const matches: string[] = [];
  const seen = new Set<string>();

  // One pass, no regex, no sort of the whole list: it can hold 100k+ entries.
  // Case is compared through `toLowerCase`, which allocates one string per
  // entry, and only matching entries are collected.
  for (const candidate of workspacePaths) {
    const loweredCandidate = candidate.toLowerCase();

    if (loweredCandidate === lowered) {
      // The first path wins, so the result is stable for a given list.
      exact = candidate;
      break;
    }

    // A reference may also point below a root the list does not carry, such as
    // the `src` of `D:\src\NetTools\File.cs` for `NetTools/File.cs`; then the
    // reference ends with the workspace path. That direction is skipped for a
    // bare name, which is already compared on its last segment.
    const matchesReference = bareName
      ? lastSegment(loweredCandidate) === lowered
      : loweredCandidate.endsWith(suffix) || lowered.endsWith('/' + loweredCandidate);
    if (!matchesReference) continue;

    // A list cannot repeat a path, but the same one printed with different case
    // could; deduplicate on the lowered form and keep the stored path.
    if (seen.has(loweredCandidate)) continue;
    seen.add(loweredCandidate);
    matches.push(candidate);
  }

  if (exact !== null) return { kind: 'exact', path: exact };
  if (matches.length === 0) return { kind: 'missing' };
  if (matches.length === 1) return { kind: 'suffix', path: matches[0] ?? '' };

  // Only the matches are sorted, never the whole list.
  const candidates = matches.sort((a, b) => a.localeCompare(b)).slice(0, MAX_AMBIGUOUS_CANDIDATES);
  return { kind: 'ambiguous', candidates };
}

/** The text after the last `/` of an already lowered path. */
function lastSegment(loweredPath: string): string {
  return loweredPath.slice(loweredPath.lastIndexOf('/') + 1);
}
