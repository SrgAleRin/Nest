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
 * checkout. Discovery stops at repository boundaries: worktrees belong to
 * their main project, and independent nested repositories can be picked directly.
 */

export type DiscoveryWarningCode =
  | 'unreadable_directory'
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
  /** Optional time budget checked between directories. */
  timeoutMs?: number;
}

export interface DiscoverProjectsResult {
  rootPath: string;
  candidates: DiscoveredGitCandidate[];
  enclosingRepoPath: string | null;
  /** True when the selected folder is a linked worktree of another checkout. */
  rootIsLinkedWorktree: boolean;
  warnings: DiscoveryWarning[];
  truncated: boolean;
  complete: boolean;
}

export type InspectedGitDirectory =
  | { kind: 'main'; topLevel: string; gitDir: string; isSubmodule: boolean; unborn: boolean }
  | { kind: 'linked_worktree'; topLevel: string; gitDir: string; gitCommonDir: string }
  | { kind: 'bare'; gitDir: string }
  | { kind: 'not_a_repository' }
  | {
      kind: 'nested_inside_repo';
      topLevel: string;
      gitCommonDir: string;
      isLinkedWorktree: boolean;
    };

const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_DIRECTORIES = 512;
const DEFAULT_MAX_CANDIDATES = 500;
const DEPENDENCY_DIRECTORIES = new Set(['node_modules', '.pnpm', '.venv', '.cache']);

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

  const metadata = await gitOrNull(canonical, [
    'rev-parse',
    '--is-bare-repository',
    '--path-format=absolute',
    '--git-dir',
    '--git-common-dir',
  ]);
  const [bare, gitDirRaw, commonRaw] = metadata?.split(/\r?\n/) ?? [];
  if (!gitDirRaw) return { kind: 'not_a_repository' };
  const gitDir = await canonicalizeGitPath(canonical, gitDirRaw);

  // `--show-toplevel` fails on a bare repository, so it is only asked after the
  // bare flag has been read.
  if (bare === 'true') return { kind: 'bare', gitDir };

  const topLevelRaw = await gitOrNull(canonical, ['rev-parse', '--show-toplevel']);
  if (!topLevelRaw) return { kind: 'not_a_repository' };
  const topLevel = await canonicalizeExistingDirectory(topLevelRaw);

  const gitCommonDir = commonRaw ? await canonicalizeGitPath(canonical, commonRaw) : gitDir;

  if (!sameDirectory(topLevel, canonical)) {
    if (!isStrictDescendant(topLevel, canonical)) return { kind: 'not_a_repository' };
    return {
      kind: 'nested_inside_repo',
      topLevel,
      gitCommonDir,
      isLinkedWorktree: !sameDirectory(gitDir, gitCommonDir),
    };
  }

  if (!sameDirectory(gitDir, gitCommonDir)) {
    return { kind: 'linked_worktree', topLevel, gitDir, gitCommonDir };
  }

  const [superproject, head] = await Promise.all([
    gitOrNull(canonical, ['rev-parse', '--show-superproject-working-tree']),
    gitOrNull(canonical, ['rev-parse', '--verify', 'HEAD']),
  ]);
  const isSubmodule =
    Boolean(superproject) || (marker?.isFile() === true && looksLikeSubmoduleGitDir(gitDir));
  return { kind: 'main', topLevel, gitDir, isSubmodule, unborn: head === null };
}

/**
 * Main checkout that owns a linked worktree, or null when git metadata does not prove one.
 *
 * A linked worktree keeps its own metadata in `<main>/.git/worktrees/<name>` while the
 * common dir stays `<main>/.git`, so the parent of a `.git` common dir is the candidate.
 * It is only reported after Git confirms that the candidate is a main checkout.
 */
export async function resolveMainCheckout(gitCommonDir: string): Promise<string | null> {
  if (path.basename(gitCommonDir).toLowerCase() !== '.git') return null;
  const candidate = path.dirname(gitCommonDir);
  try {
    const inspected = await inspectGitDirectory(candidate);
    return inspected.kind === 'main' ? inspected.topLevel : null;
  } catch {
    return null;
  }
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
 * deterministic. Repositories are leaves; dependency directories, `.git`
 * metadata and symbolic links are never entered. Limits and unreadable
 * directories mark the scan incomplete.
 */
export async function discoverProjects(
  inputPath: string,
  options: DiscoverProjectsOptions = {},
): Promise<DiscoverProjectsResult> {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxDirectories = options.maxDirectories ?? DEFAULT_MAX_DIRECTORIES;
  const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const { timeoutMs } = options;

  const rootPath = await canonicalizeExistingDirectory(inputPath);
  const candidates: DiscoveredGitCandidate[] = [];
  const warnings: DiscoveryWarning[] = [];
  let truncated = false;
  let unreadable = false;

  const warn = (warningPath: string, code: DiscoveryWarningCode, message: string): void => {
    warnings.push({ path: warningPath, code, message });
  };

  const deadline = timeoutMs === undefined ? null : Date.now() + Math.max(0, timeoutMs);
  const pending: Array<{ dirPath: string; depth: number }> = [{ dirPath: rootPath, depth: 0 }];
  let directoriesRead = 0;
  let depthLimitReported = false;
  let enclosingRepoPath: string | null = null;
  let rootIsLinkedWorktree = false;

  while (pending.length > 0) {
    const current = pending.shift();
    if (!current) break;

    if (deadline !== null && Date.now() >= deadline) {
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

    directoriesRead += 1;
    const marker = await lstat(path.join(current.dirPath, '.git')).catch(() => null);
    const bareHead = marker
      ? null
      : await lstat(path.join(current.dirPath, 'HEAD')).catch(() => null);
    if (current.depth === 0 || marker?.isDirectory() || marker?.isFile() || bareHead?.isFile()) {
      const inspected = await inspectGitDirectory(current.dirPath).catch(
        (): InspectedGitDirectory => ({ kind: 'not_a_repository' }),
      );

      if (inspected.kind === 'bare') {
        warn(current.dirPath, 'bare_repository', 'Bare repositories have no checkout to open');
        continue;
      } else if (inspected.kind === 'linked_worktree') {
        if (current.depth === 0) {
          rootIsLinkedWorktree = true;
          const mainCheckoutPath = await resolveMainCheckout(inspected.gitCommonDir);
          enclosingRepoPath = mainCheckoutPath;
          warn(
            current.dirPath,
            'linked_worktree',
            `This folder is a worktree of ${mainCheckoutPath ?? 'another repository'}. Add it to that project instead.`,
          );
        }
        continue;
      } else if (inspected.kind === 'nested_inside_repo' && current.depth === 0) {
        if (inspected.isLinkedWorktree) {
          rootIsLinkedWorktree = true;
          const mainCheckoutPath = await resolveMainCheckout(inspected.gitCommonDir);
          enclosingRepoPath = mainCheckoutPath;
          warn(
            current.dirPath,
            'linked_worktree',
            `This folder is a worktree of ${mainCheckoutPath ?? 'another repository'}. Add it to that project instead.`,
          );
        } else {
          enclosingRepoPath = inspected.topLevel;
        }
        continue;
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
            'An initial commit is required before this repository can be added',
          );
        }
        continue;
      }
    }

    let entries: Dirent[];
    try {
      entries = await readdir(current.dirPath, { withFileTypes: true });
    } catch (error) {
      unreadable = true;
      warn(
        current.dirPath,
        'unreadable_directory',
        `Could not scan folder: ${describeReason(error)}`,
      );
      continue;
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

    for (const entry of entries) {
      const key = platformKey(entry.name);
      if (!entry.isDirectory() || key === '.git' || DEPENDENCY_DIRECTORIES.has(key)) {
        continue;
      }
      const childPath = path.join(current.dirPath, entry.name);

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
    rootIsLinkedWorktree,
    warnings,
    truncated,
    complete: !truncated && !unreadable,
  };
}
