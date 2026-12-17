import { resolveBranchOrigin } from './branch-origin.js';
import { gitOrNull, gitReadOrNull } from './exec.js';

/**
 * Base ref decisions live here so `projects.add` (stores the default once) and
 * `tasks.create` (falls back for rows registered before migration 12) agree on
 * one rule. Nothing in this module touches the network: a stale `origin/HEAD` is
 * accepted on purpose, and `fetch` stays where it already is.
 */

/** Short name of the branch HEAD points at; null when detached or unborn. */
export async function currentBranch(repoPath: string): Promise<string | null> {
  const branch = await gitOrNull(repoPath, ['symbolic-ref', '--short', 'HEAD']);
  return branch ? branch : null;
}

/**
 * `origin/HEAD` when the repository has one, otherwise the current branch.
 *
 * Falls back cleanly for a repository without a remote, an offline clone whose
 * `origin/HEAD` was never fetched, and an unborn `origin/HEAD` that points at a
 * ref nobody has (a bare remote, or a remote with no default branch yet): only
 * a symbolic ref that actually resolves is used.
 */
export async function resolveDefaultBase(repoPath: string): Promise<string | null> {
  const originHead = await readOriginHead(repoPath);
  return originHead ?? currentBranch(repoPath);
}

/** `origin/HEAD` short name when that symbolic ref resolves to a commit, else null. */
export async function readOriginHead(repoPath: string): Promise<string | null> {
  const raw = await gitReadOrNull(repoPath, [
    'symbolic-ref',
    '--short',
    '-q',
    'refs/remotes/origin/HEAD',
  ]);
  const name = raw?.trim() ?? '';
  if (!name.startsWith('origin/')) return null;
  const resolved = await gitReadOrNull(repoPath, [
    'rev-parse',
    '--verify',
    '-q',
    'refs/remotes/origin/HEAD',
  ]);
  return resolved ? name : null;
}

/** True when the ref resolves to a commit (local branch, remote-tracking or SHA). */
export async function refExists(repoPath: string, ref: string): Promise<boolean> {
  const value = await gitOrNull(repoPath, ['rev-parse', '--verify', ref]);
  return Boolean(value);
}

/**
 * A base is usable when it exists as a local branch or as a remote-tracking ref:
 * `main` and `origin/main` are both accepted, and a repository without a remote
 * only has the first.
 */
export async function baseRefExists(repoPath: string, ref: string): Promise<boolean> {
  if (await refExists(repoPath, `refs/heads/${ref}`)) return true;
  return refExists(repoPath, `refs/remotes/${ref}`);
}

/**
 * Whether two names denote the same branch. They are equal outright, or one is
 * the remote-tracking name of the other (`origin/main` and `main`). Only a known
 * remote is stripped, so a local branch `feature/x` never matches a branch `x`.
 */
export function sameBranchName(a: string, b: string, remotes: readonly string[]): boolean {
  if (a === b) return true;
  const strip = (name: string): string | null => {
    const slash = name.indexOf('/');
    if (slash <= 0) return null;
    return remotes.includes(name.slice(0, slash)) ? name.slice(slash + 1) : null;
  };
  return strip(a) === b || strip(b) === a;
}

interface BranchesContext {
  local: string[];
  remote: string[];
  remotes: string[];
  upstreams: Map<string, string>;
  originHead: string | null;
}

/** Branch names, remotes, upstreams and origin/HEAD, read in one pass. */
async function readBranchesContext(repoPath: string): Promise<BranchesContext> {
  const [remotesRaw, refsRaw, originHead] = await Promise.all([
    gitReadOrNull(repoPath, ['remote']),
    gitReadOrNull(repoPath, [
      'for-each-ref',
      '--format=%(refname:short)%00%(upstream:short)',
      'refs/heads',
      'refs/remotes',
    ]),
    readOriginHead(repoPath),
  ]);
  const local: string[] = [];
  const remote: string[] = [];
  const upstreams = new Map<string, string>();
  const remotes = (remotesRaw ?? '').split('\n').filter((item) => item.length > 0);
  for (const line of (refsRaw ?? '').split('\n')) {
    if (!line) continue;
    const [name, tracked] = line.split('\0');
    if (!name || name.endsWith('/HEAD')) continue;
    const slash = name.indexOf('/');
    if (slash > 0 && remotes.includes(name.slice(0, slash))) {
      remote.push(name);
    } else {
      local.push(name);
      if (tracked) upstreams.set(name, tracked);
    }
  }
  return { local, remote, remotes, upstreams, originHead };
}

/**
 * The branches of a project that do not fit its base ref: neither the base
 * itself (modulo a remote prefix) nor a branch cut from it. The branch a branch
 * was cut from comes from the same git resolution the branch diff uses, so a
 * checkout or worktree on a feature branch based on `origin/main` still fits a
 * project base of `origin/main`, while one based on another feature does not.
 * A branch the repository no longer has is skipped.
 */
export async function branchesNotMatchingBase(
  repoPath: string,
  baseRef: string,
  branches: readonly string[],
): Promise<string[]> {
  const wanted = [...new Set(branches.filter((branch) => branch.length > 0 && branch !== 'HEAD'))];
  if (wanted.length === 0) return [];
  const context = await readBranchesContext(repoPath);
  const mismatched: string[] = [];
  for (const branch of wanted) {
    if (!context.local.includes(branch)) continue;
    if (sameBranchName(baseRef, branch, context.remotes)) continue;
    const origin = await resolveBranchOrigin(repoPath, {
      branch,
      local: context.local,
      remote: context.remote,
      upstream: context.upstreams.get(branch) ?? null,
      projectBaseRef: baseRef,
      originHead: context.originHead,
    });
    if (origin.base === null || !sameBranchName(origin.base, baseRef, context.remotes)) {
      mismatched.push(branch);
    }
  }
  return mismatched;
}
