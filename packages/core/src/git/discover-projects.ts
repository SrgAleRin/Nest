import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Dirent } from 'node:fs';
import { NestError } from '../errors.js';
import { gitOrNull } from './exec.js';

/**
 * Git project discovery for a folder the user picked.
 *
 * The selected folder may be a single checkout, a folder of repositories, or a
 * subdirectory of a checkout. Discovery never guesses: a candidate is reported
 * only when Git itself confirms that the candidate is the top level of a main
 * checkout. Linked worktrees and bare repositories are reported as warnings and
 * pruned, because neither can be registered as a project.
 */

export type DiscoveryWarningCode =
  | 'unreadable_directory'
  | 'symlink_skipped'
  | 'bare_repository'
  | 'linked_worktree'
  | 'empty_repository'
  | 'scan_truncated';

export interface DiscoveryWarning {
  path: string;
  code: DiscoveryWarningCode;
  message: string;
}

export interface DiscoveredGitCandidate {
  path: string;
  relativePath: string;
  name: string;
  isSubmodule: boolean;
  unborn: boolean;
}

export interface DiscoverProjectsOptions {
  maxDepth?: number;
  maxDirectories?: number;
  maxCandidates?: number;
  timeoutMs?: number;
}

export interface DiscoverProjectsResult {
  rootPath: string;
  candidates: DiscoveredGitCandidate[];
  enclosingRepoPath: string | null;
  warnings: DiscoveryWarning[];
  truncated: boolean;
  complete: boolean;
}

export type InspectedGitDirectory =
  | { kind: 'main'; topLevel: string; gitDir: string; isSubmodule: boolean; unborn: boolean }
  | { kind: 'linked_worktree'; topLevel: string; gitDir: string; gitCommonDir: string }
  | { kind: 'bare'; gitDir: string }
  | { kind: 'not_a_repository' }
  | { kind: 'nested_inside_repo'; topLevel: string; isLinkedWorktree: boolean };

const DEFAULT_MAX_DEPTH = 10;
const DEFAULT_MAX_DIRECTORIES = 10_000;
const DEFAULT_MAX_CANDIDATES = 500;
const DEFAULT_TIMEOUT_MS = 30_000;

const WINDOWS = process.platform === 'win32';

/**
 * Absolute path of an existing directory with every alias resolved, so the same
 * folder reached through a symlink, a junction, a short 8.3 name or a differently
 * cased spelling yields one canonical string.
 */
export async function canonicalizeExistingDirectory(inputPath: string): Promise<string> {
  const resolved = path.resolve(inputPath);
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) {
    throw new NestError('not_a_directory', `${resolved} is not a directory`);
  }
  const real = await realpath(resolved).catch(() => resolved);
  return path.resolve(real);
}

/** Case key for comparing entry names on a case-insensitive Windows filesystem. */
function platformKey(value: string): string {
  return WINDOWS ? value.toLowerCase() : value;
}

/** True when both paths name the same location; never a prefix-only match. */
function sameDirectory(left: string, right: string): boolean {
  return path.relative(path.resolve(left), path.resolve(right)) === '';
}

/** True when `child` sits strictly below `parent`; `Suite` does not contain `Suite-other`. */
function isStrictDescendant(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  if (relative === '' || relative === '..' || path.isAbsolute(relative)) return false;
  return !relative.startsWith(`..${path.sep}`);
}

/** Resolve a `rev-parse` path (absolute or relative to the repo) into a canonical path. */
async function canonicalizeGitPath(dirPath: string, value: string): Promise<string> {
  const absolute = path.resolve(dirPath, value);
  const real = await realpath(absolute).catch(() => null);
  return path.resolve(real ?? absolute);
}

/** `.git/modules/<name>` is where Git stores the metadata of an initialized submodule. */
function looksLikeSubmoduleGitDir(gitDir: string): boolean {
  const segments = gitDir.split(/[\\/]+/).filter(Boolean);
  const dotGit = segments.lastIndexOf('.git');
  return dotGit >= 0 && segments[dotGit + 1] === 'modules';
}

/**
 * Classify one directory with Git metadata. The marker type (a `.git` file vs a
 * `.git` directory) proves nothing on its own: gitfile-backed checkouts and
 * initialized submodules both use a file, and only the common dir tells a linked
 * worktree apart from a main checkout.
 */
export async function inspectGitDirectory(dirPath: string): Promise<InspectedGitDirectory> {
  const canonical = await canonicalizeExistingDirectory(dirPath);
  const marker = await lstat(path.join(canonical, '.git')).catch(() => null);
  // A symlinked `.git` is never followed: it would report a repository that is
  // not actually rooted here.
  if (marker?.isSymbolicLink()) return { kind: 'not_a_repository' };

  const bare = await gitOrNull(canonical, ['rev-parse', '--is-bare-repository']);
  if (bare === null) return { kind: 'not_a_repository' };

  const gitDirRaw = await gitOrNull(canonical, ['rev-parse', '--git-dir']);
  if (!gitDirRaw) return { kind: 'not_a_repository' };
  const gitDir = await canonicalizeGitPath(canonical, gitDirRaw);

  // `--show-toplevel` fails on a bare repository, so it is only asked after the
  // bare flag has been read.
  if (bare === 'true') return { kind: 'bare', gitDir };

  const topLevelRaw = await gitOrNull(canonical, ['rev-parse', '--show-toplevel']);
  if (!topLevelRaw) return { kind: 'not_a_repository' };
  const topLevel = await canonicalizeExistingDirectory(topLevelRaw);

  const commonRaw = await gitOrNull(canonical, ['rev-parse', '--git-common-dir']);
  const gitCommonDir = commonRaw ? await canonicalizeGitPath(canonical, commonRaw) : gitDir;

  if (!sameDirectory(topLevel, canonical)) {
    if (!isStrictDescendant(topLevel, canonical)) return { kind: 'not_a_repository' };
    return {
      kind: 'nested_inside_repo',
      topLevel,
      isLinkedWorktree: !sameDirectory(gitDir, gitCommonDir),
    };
  }

  if (!sameDirectory(gitDir, gitCommonDir)) {
    return { kind: 'linked_worktree', topLevel, gitDir, gitCommonDir };
  }

  const superproject = await gitOrNull(canonical, [
    'rev-parse',
    '--show-superproject-working-tree',
  ]);
  const isSubmodule =
    Boolean(superproject) || (marker?.isFile() === true && looksLikeSubmoduleGitDir(gitDir));
  const head = await gitOrNull(canonical, ['rev-parse', '--verify', 'HEAD']);

  return { kind: 'main', topLevel, gitDir, isSubmodule, unborn: head === null };
}

/** A bare repository keeps HEAD, objects, refs and config without a `.git` entry. */
function looksLikeBareRepository(entries: Dirent[]): boolean {
  const byName = new Map(entries.map((entry) => [platformKey(entry.name), entry]));
  const head = byName.get('head');
  const config = byName.get('config');
  const objects = byName.get('objects');
  const refs = byName.get('refs');
  return (
    head !== undefined &&
    config !== undefined &&
    head.isDirectory() === false &&
    config.isDirectory() === false &&
    objects?.isDirectory() === true &&
    refs?.isDirectory() === true
  );
}

function errorMessage(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  const message = error instanceof Error ? error.message : String(error);
  return code ? `${code}: ${message}` : message;
}

function describeReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
  if (code === 'ENOENT') return 'directory disappeared during the scan';
  return code ?? errorMessage(error);
}

/**
 * Find the Git repositories at or below `inputPath`.
 *
 * The walk is breadth-first over sorted entry names, so the result is
 * deterministic. Directories that cannot contribute nested repositories (bare
 * repositories, linked worktrees) are pruned; `.git` metadata and symbolic links
 * are never entered. A bound that stops the walk, a subtree cut by the depth
 * limit, and any directory that cannot be read, all mark the scan incomplete.
 */
export async function discoverProjects(
  inputPath: string,
  options: DiscoverProjectsOptions = {},
): Promise<DiscoverProjectsResult> {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxDirectories = options.maxDirectories ?? DEFAULT_MAX_DIRECTORIES;
  const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const rootPath = await canonicalizeExistingDirectory(inputPath);
  const candidates: DiscoveredGitCandidate[] = [];
  const warnings: DiscoveryWarning[] = [];
  let truncated = false;
  let unreadable = false;

  const warn = (warningPath: string, code: DiscoveryWarningCode, message: string): void => {
    warnings.push({ path: warningPath, code, message });
  };

  const deadline = Date.now() + Math.max(0, timeoutMs);
  const pending: Array<{ dirPath: string; depth: number }> = [{ dirPath: rootPath, depth: 0 }];
  let directoriesRead = 0;
  let depthLimitReported = false;

  while (pending.length > 0) {
    const current = pending.shift();
    if (!current) break;

    if (Date.now() >= deadline) {
      truncated = true;
      warn(rootPath, 'scan_truncated', `Scan stopped: the ${timeoutMs} ms time budget ran out`);
      break;
    }
    if (directoriesRead >= maxDirectories) {
      truncated = true;
      warn(
        current.dirPath,
        'scan_truncated',
        `Scan stopped: the limit of ${maxDirectories} directories was reached`,
      );
      break;
    }

    let entries: Dirent[];
    try {
      entries = await readdir(current.dirPath, { withFileTypes: true });
    } catch (error) {
      unreadable = true;
      warn(
        current.dirPath,
        'unreadable_directory',
        `Could not read ${current.dirPath}: ${describeReason(error)}`,
      );
      continue;
    }
    directoriesRead += 1;
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

    const hasGitMarker = entries.some((entry) => platformKey(entry.name) === '.git');
    let pruned = false;

    if (hasGitMarker || looksLikeBareRepository(entries)) {
      // Git is only spawned for directories that can plausibly be repositories.
      const inspected = await inspectGitDirectory(current.dirPath).catch(
        (): InspectedGitDirectory => ({ kind: 'not_a_repository' }),
      );

      if (inspected.kind === 'bare') {
        warn(current.dirPath, 'bare_repository', `Skipped bare repository ${current.dirPath}`);
        pruned = true;
      } else if (inspected.kind === 'linked_worktree') {
        warn(current.dirPath, 'linked_worktree', `Skipped linked worktree ${current.dirPath}`);
        pruned = true;
      } else if (inspected.kind === 'main') {
        if (candidates.length >= maxCandidates) {
          truncated = true;
          warn(
            current.dirPath,
            'scan_truncated',
            `Scan stopped: the limit of ${maxCandidates} repositories was reached`,
          );
          break;
        }
        candidates.push({
          path: inspected.topLevel,
          relativePath: sameDirectory(inspected.topLevel, rootPath)
            ? '.'
            : path.relative(rootPath, inspected.topLevel).split(path.sep).join('/'),
          name: path.basename(inspected.topLevel) || inspected.topLevel,
          isSubmodule: inspected.isSubmodule,
          unborn: inspected.unborn,
        });
        if (inspected.unborn) {
          warn(
            inspected.topLevel,
            'empty_repository',
            `Repository ${inspected.topLevel} has no commits yet`,
          );
        }
      }
      // `not_a_repository` and `nested_inside_repo` keep their children in scope:
      // a fake or corrupted marker must not hide real repositories below it.
    }

    if (pruned) continue;

    for (const entry of entries) {
      if (platformKey(entry.name) === '.git') continue;
      const childPath = path.join(current.dirPath, entry.name);

      if (entry.isSymbolicLink()) {
        warn(childPath, 'symlink_skipped', `Skipped symbolic link or junction ${childPath}`);
        continue;
      }
      let isDirectory = entry.isDirectory();
      if (!isDirectory && !entry.isFile()) {
        // File systems that report no type force one extra lstat.
        const info = await lstat(childPath).catch(() => null);
        if (!info) continue;
        if (info.isSymbolicLink()) {
          warn(childPath, 'symlink_skipped', `Skipped symbolic link or junction ${childPath}`);
          continue;
        }
        isDirectory = info.isDirectory();
      }
      if (!isDirectory) continue;

      if (current.depth + 1 > maxDepth) {
        // Only this subtree is cut: siblings already queued at or above the
        // limit are still scanned, so the depth bound never hides a repository
        // beside the branch that happened to be walked first.
        truncated = true;
        if (!depthLimitReported) {
          depthLimitReported = true;
          warn(
            childPath,
            'scan_truncated',
            `Scan incomplete: directories below ${maxDepth} levels were skipped`,
          );
        }
        continue;
      }
      pending.push({ dirPath: childPath, depth: current.depth + 1 });
    }
  }

  let enclosingRepoPath: string | null = null;
  if (candidates.length === 0) {
    // Nothing to register below the selection: report the checkout that contains
    // it so the UI can explain the folder instead of failing silently.
    const inspected = await inspectGitDirectory(rootPath).catch((): InspectedGitDirectory => ({
      kind: 'not_a_repository',
    }));
    if (inspected.kind === 'nested_inside_repo' && !inspected.isLinkedWorktree) {
      enclosingRepoPath = inspected.topLevel;
    } else if (inspected.kind === 'nested_inside_repo' || inspected.kind === 'linked_worktree') {
      const topLevel = inspected.kind === 'nested_inside_repo' ? inspected.topLevel : null;
      const alreadyReported = warnings.some(
        (warning) =>
          warning.code === 'linked_worktree' &&
          (sameDirectory(warning.path, rootPath) ||
            (topLevel !== null && sameDirectory(warning.path, topLevel))),
      );
      if (!alreadyReported) {
        warn(rootPath, 'linked_worktree', `The selected folder belongs to a linked worktree`);
      }
    }
  }

  candidates.sort((left, right) => {
    if (left.relativePath === right.relativePath) return 0;
    if (left.relativePath === '.') return -1;
    if (right.relativePath === '.') return 1;
    return left.relativePath < right.relativePath ? -1 : 1;
  });

  warnings.sort((left, right) => {
    if (left.path !== right.path) return left.path < right.path ? -1 : 1;
    if (left.code !== right.code) return left.code < right.code ? -1 : 1;
    return 0;
  });

  return {
    rootPath,
    candidates,
    enclosingRepoPath,
    warnings,
    truncated,
    complete: !truncated && !unreadable,
  };
}
