/**
 * Pure path helpers for the hierarchical sidebar.
 *
 * The renderer never touches Node's `path` module, so the rules the sidebar
 * needs live here: Windows drive and UNC paths compare without case, POSIX
 * paths compare exactly, and containment is decided per segment so that
 * `D:\dev\Suite` never contains `D:\dev\Suite-other`.
 */

/** A path split into its root and the segments below it. */
interface ParsedPath {
  /** Comparison key of the root: `d:`, `//server/share`, `/` or `''`. */
  volumeKey: string;
  /** How the root looks to the user: `D:`, `//server/share` or `/`. */
  volumeDisplay: string;
  /** Segments below the root, `''`, `.` and `..` removed, casing preserved. */
  segments: string[];
  /** True for Windows drive and UNC paths, which ignore segment case. */
  caseInsensitive: boolean;
}

const UNC_ROOT = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/;
const WINDOWS_DRIVE = /^[A-Za-z]:/;

/** Joins a root and its segments, adding the separator the root still needs. */
function joinRoot(volumeDisplay: string, segments: readonly string[]): string {
  const tail = segments.join('/');
  if (volumeDisplay.length === 0) return tail;
  if (volumeDisplay.endsWith('/')) return `${volumeDisplay}${tail}`;
  return tail.length > 0 ? `${volumeDisplay}/${tail}` : volumeDisplay;
}

/** Splits the part after the root; repeated separators and `.` disappear. */
function splitSegments(rest: string): string[] {
  const segments: string[] = [];
  for (const part of rest.split(/[\\/]+/)) {
    if (part.length === 0 || part === '.') continue;
    if (part === '..') {
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return segments;
}

function parsePath(rawPath: string): ParsedPath {
  const raw = rawPath.trim();

  const unc = UNC_ROOT.exec(raw);
  if (unc) {
    const server = unc[1] ?? '';
    const share = unc[2] ?? '';
    const display = `//${server}/${share}`;
    return {
      volumeKey: display.toLowerCase(),
      volumeDisplay: display,
      segments: splitSegments(raw.slice(unc[0].length)),
      caseInsensitive: true,
    };
  }

  const drive = WINDOWS_DRIVE.exec(raw);
  if (drive) {
    const display = drive[0];
    return {
      volumeKey: display.toLowerCase(),
      volumeDisplay: display,
      segments: splitSegments(raw.slice(display.length)),
      caseInsensitive: true,
    };
  }

  if (raw.startsWith('/')) {
    return {
      volumeKey: '/',
      volumeDisplay: '/',
      segments: splitSegments(raw.slice(1)),
      caseInsensitive: false,
    };
  }

  return {
    volumeKey: '',
    volumeDisplay: '',
    segments: splitSegments(raw),
    caseInsensitive: true,
  };
}

function comparableSegments(parsed: ParsedPath): string[] {
  return parsed.caseInsensitive
    ? parsed.segments.map((segment) => segment.toLowerCase())
    : parsed.segments;
}

function segmentsEqual(left: string | undefined, right: string | undefined, ci: boolean): boolean {
  if (left === undefined || right === undefined) return false;
  return ci ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** True when the path compares without case: a Windows drive or UNC path. */
export function isCaseInsensitivePath(rawPath: string): boolean {
  const parsed = parsePath(rawPath);
  return parsed.caseInsensitive && parsed.volumeKey.length > 0;
}

/**
 * Canonical key for comparison and deduplication: the root plus its normalized
 * segments, lowercased for Windows drive and UNC paths and case preserved for
 * POSIX paths.
 */
export function normalizePathKey(rawPath: string): string {
  const parsed = parsePath(rawPath);
  return joinRoot(parsed.volumeKey, comparableSegments(parsed));
}

export function arePathsEqual(left: string, right: string): boolean {
  return normalizePathKey(left) === normalizePathKey(right);
}

/**
 * Strict segment-level containment: same root, strictly more segments on the
 * candidate, and every ancestor segment matching. A shared name prefix is not
 * containment, so `D:\dev\Suite` does not contain `D:\dev\Suite-other`.
 */
export function isPathDescendant(ancestor: string, candidate: string): boolean {
  const parent = parsePath(ancestor);
  const child = parsePath(candidate);
  if (parent.volumeKey !== child.volumeKey) return false;
  if (child.segments.length <= parent.segments.length) return false;
  return parent.segments.every((segment, index) =>
    segmentsEqual(segment, child.segments[index], parent.caseInsensitive),
  );
}

/**
 * The path of `descendant` below `ancestor`, forward slashes, original casing
 * of the descendant preserved; `null` when `descendant` is not strictly inside
 * `ancestor`.
 */
export function relativeDisplayPath(ancestor: string, descendant: string): string | null {
  if (!isPathDescendant(ancestor, descendant)) return null;
  const parent = parsePath(ancestor);
  const child = parsePath(descendant);
  return child.segments.slice(parent.segments.length).join('/');
}

/** Last segment of the path, or the root itself when the path has none. */
export function pathBasename(rawPath: string): string {
  const parsed = parsePath(rawPath);
  const last = parsed.segments[parsed.segments.length - 1];
  if (last !== undefined) return last;
  if (parsed.volumeDisplay.length > 0) return parsed.volumeDisplay;
  return rawPath;
}

/** True when some sibling path ends with these segments. */
function endsWithSegments(
  segments: readonly string[],
  suffix: readonly string[],
  ci: boolean,
): boolean {
  if (suffix.length === 0 || suffix.length > segments.length) return false;
  const offset = segments.length - suffix.length;
  return suffix.every((segment, index) => segmentsEqual(segment, segments[offset + index], ci));
}

/**
 * A qualifier is ambiguous when a sibling would show the same text: its own
 * name segments or its parent segments end with the candidate.
 */
function collidesWithSibling(
  sibling: ParsedPath,
  candidate: readonly string[],
  ci: boolean,
): boolean {
  return (
    endsWithSegments(sibling.segments, candidate, ci) ||
    endsWithSegments(sibling.segments.slice(0, -1), candidate, ci)
  );
}

/**
 * Compact qualifier for a repository shown on its own, without a saved root or
 * a containing repository around it.
 *
 * It expands parent segments for as long as a sibling could render the same
 * text, so same-name siblings stay apart, and it always exposes the directory
 * name on disk so a renamed project remains identifiable.
 */
export function compactParentQualifier(
  rawPath: string,
  projectName: string,
  siblingPaths: readonly string[],
): string {
  const own = parsePath(rawPath);
  const ownKey = joinRoot(own.volumeKey, comparableSegments(own));
  const ci = own.caseInsensitive;

  const siblings = siblingPaths
    .filter((path) => normalizePathKey(path) !== ownKey)
    .map((path) => parsePath(path));

  const dirName = own.segments[own.segments.length - 1] ?? '';
  const renamed = dirName.length === 0 || !segmentsEqual(projectName, dirName, ci);

  // A renamed project shows only its own name, so the qualifier carries the
  // directory name itself; an unrenamed one already shows it as the label, so
  // the parent segments are what makes it unique.
  const parents = own.segments.slice(0, -1);
  const pool = renamed || parents.length === 0 ? own.segments : parents;

  for (let length = 1; length <= pool.length; length += 1) {
    const candidate = pool.slice(pool.length - length);
    if (!siblings.some((sibling) => collidesWithSibling(sibling, candidate, ci))) {
      return candidate.join('/');
    }
  }

  // Nothing above is unique: add the root, which only same-root twins share.
  return joinRoot(own.volumeDisplay, pool);
}
