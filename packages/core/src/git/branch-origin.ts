import type { BaseRefSource } from '@nest/shared';
import { gitOrNull, gitReadOrNull } from './exec.js';
import { assertRef } from './refs.js';

/**
 * Answers "from which branch was this branch cut?" for the branch diff base.
 *
 * Pure git: no db, no electron, no network. Every signal comes from the local
 * repository, in order of how explicit it is: the user's manual base, the base
 * recorded on the task, the branch's own reflog, its upstream, the commit
 * graph, and finally the repository default.
 */

export interface BranchOriginInput {
  /** Branch being diffed, or null in a detached checkout. */
  branch: string | null;
  /** Local branch names (may include `branch`; it is never a candidate). */
  local: string[];
  /** Remote-tracking branch names, without any `<remote>/HEAD`. */
  remote: string[];
  /** Upstream of `branch` as `%(upstream:short)` reports it, or null. */
  upstream?: string | null;
  /** Base the user saved for this task; wins over everything else. */
  manualBaseRef?: string | null;
  /** Base recorded on the task when its worktree was created. */
  taskBaseRef?: string | null;
  /** Project default base; a tie-break hint only, never a primary answer. */
  projectBaseRef?: string | null;
  /** `origin/HEAD` short name when that symbolic ref resolves, else null. */
  originHead?: string | null;
}

export interface BranchOriginResult {
  /** Resolved base ref, or null when the repository has no commit yet. */
  base: string | null;
  source: BaseRefSource;
}

/** Fixed preference order used both for the candidate shortlist and tie-breaks. */
const PREFERRED_BASES = ['origin/main', 'origin/master', 'main', 'master'];

/** Upper bound on candidates probed through the commit graph. */
const MAX_CANDIDATES = 48;

/** Concurrent `merge-base`/`rev-list` probes. */
const PROBE_CONCURRENCY = 8;

/** Recent answers, keyed by the exact inputs and ref tips of the call. */
const originCache = new Map<string, BranchOriginResult>();
const ORIGIN_CACHE_LIMIT = 32;

/** `origin/feature` mirrors branch `feature`; `origin/develop` does not. */
function selfMirror(name: string, branch: string): boolean {
  const cut = name.indexOf('/');
  return cut > 0 && name.slice(cut + 1) === branch;
}

/** Rank of a candidate name in the tie-break preference, lower is better. */
function preferenceIndex(name: string, input: BranchOriginInput): number {
  if (input.originHead && name === input.originHead) return 0;
  if (input.projectBaseRef && name === input.projectBaseRef) return 1;
  const fixed = PREFERRED_BASES.indexOf(name);
  return fixed === -1 ? 6 : 2 + fixed;
}

/** Runs `probe` over every item, at most `limit` in flight. */
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  probe: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await probe(item);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Narrows a long ref list so the graph probe stays cheap: every local branch,
 * the well-known base names, then the remaining remote branches by name.
 */
function shortlist(candidates: string[], input: BranchOriginInput): string[] {
  if (candidates.length <= MAX_CANDIDATES) return candidates;
  const localSet = new Set(input.local);
  const local = candidates.filter((name) => localSet.has(name));
  const remote = candidates.filter((name) => !localSet.has(name));
  const preferred = [input.originHead, input.projectBaseRef, ...PREFERRED_BASES].filter(
    (name): name is string => typeof name === 'string' && name.length > 0,
  );
  const chosen = [...local];
  const chosenSet = new Set(chosen);
  for (const name of preferred) {
    if (chosenSet.has(name) || !remote.includes(name)) continue;
    chosen.push(name);
    chosenSet.add(name);
  }
  const rest = remote.filter((name) => !chosenSet.has(name)).sort((a, b) => a.localeCompare(b));
  for (const name of rest) {
    if (chosen.length >= MAX_CANDIDATES) break;
    chosen.push(name);
  }
  return chosen;
}

export async function resolveBranchOrigin(
  repoPath: string,
  input: BranchOriginInput,
): Promise<BranchOriginResult> {
  const headSha = await gitReadOrNull(repoPath, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (!headSha) return { base: null, source: 'default' };

  const refTips = new Map<string, string>();
  const refs = await gitReadOrNull(repoPath, [
    'for-each-ref',
    '--format=%(refname:short)%00%(objectname)',
    'refs/heads',
    'refs/remotes',
  ]);
  for (const line of (refs ?? '').split('\n')) {
    if (!line) continue;
    const separator = line.indexOf('\0');
    if (separator <= 0) continue;
    refTips.set(line.slice(0, separator), line.slice(separator + 1));
  }

  const cacheKey = [
    repoPath,
    headSha,
    input.branch ?? '',
    input.upstream ?? '',
    input.manualBaseRef ?? '',
    input.taskBaseRef ?? '',
    input.projectBaseRef ?? '',
    input.originHead ?? '',
    input.local.join(','),
    input.remote.join(','),
    [...refTips.entries()]
      .map(([name, tip]) => `${name}=${tip}`)
      .sort()
      .join('|'),
  ].join('|');
  const cached = originCache.get(cacheKey);
  if (cached) return cached;

  const remember = (result: BranchOriginResult): BranchOriginResult => {
    if (originCache.size >= ORIGIN_CACHE_LIMIT) {
      const oldest = originCache.keys().next();
      if (!oldest.done) originCache.delete(oldest.value);
    }
    originCache.set(cacheKey, result);
    return result;
  };

  const usable = async (candidate: string | null | undefined): Promise<string | null> => {
    if (!candidate) return null;
    try {
      assertRef(candidate, 'base ref');
    } catch {
      return null;
    }
    if (candidate === input.branch) return null;
    const tip = await gitReadOrNull(repoPath, [
      'rev-parse',
      '--verify',
      '-q',
      `${candidate}^{commit}`,
    ]);
    return tip ? candidate : null;
  };

  const manual = await usable(input.manualBaseRef);
  if (manual) return remember({ base: manual, source: 'manual' });

  const taskBase = await usable(input.taskBaseRef);
  if (taskBase) return remember({ base: taskBase, source: 'task' });

  if (input.branch !== null) {
    const reflog = await gitReadOrNull(repoPath, [
      'reflog',
      'show',
      '--format=%gs',
      `refs/heads/${input.branch}`,
    ]);
    const lines = (reflog ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const oldest = lines[lines.length - 1];
    const match = oldest === undefined ? null : /^branch: Created from (.+)$/.exec(oldest);
    const created = match?.[1]?.trim();
    if (created && created !== 'HEAD') {
      const fromReflog = await usable(created);
      if (fromReflog) return remember({ base: fromReflog, source: 'reflog' });
    }
  }

  if (input.branch !== null && input.upstream && !selfMirror(input.upstream, input.branch)) {
    const upstream = await usable(input.upstream);
    if (upstream) return remember({ base: upstream, source: 'upstream' });
  }

  const localSet = new Set(input.local);
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const name of [...input.local, ...input.remote]) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (name === input.branch) continue;
    if (input.branch !== null && selfMirror(name, input.branch)) continue;
    const tip = refTips.get(name);
    if (!tip || tip === headSha) continue;
    candidates.push(name);
  }

  const firstParentRaw = await gitReadOrNull(repoPath, ['rev-list', '--first-parent', 'HEAD']);
  const firstParent = new Set((firstParentRaw ?? '').split('\n').filter((sha) => sha.length > 0));

  const probes = await mapLimited(
    shortlist(candidates, input),
    PROBE_CONCURRENCY,
    async (name): Promise<{ name: string; distance: number } | null> => {
      const mb = await gitReadOrNull(repoPath, ['merge-base', 'HEAD', name]);
      if (!mb || mb === headSha) return null;
      const tip = refTips.get(name);
      if (tip !== undefined) {
        // A branch already merged into HEAD on a side parent is behind us, not the fork point.
        const merged = await gitOrNull(repoPath, ['merge-base', '--is-ancestor', tip, 'HEAD']);
        if (merged !== null && !firstParent.has(tip)) return null;
      }
      const count = await gitReadOrNull(repoPath, ['rev-list', '--count', `${mb}..HEAD`]);
      const distance = Number(count);
      if (count === null || Number.isNaN(distance)) return null;
      return { name, distance };
    },
  );

  const survivors = probes.filter(
    (probe): probe is { name: string; distance: number } => probe !== null,
  );
  survivors.sort((a, b) => {
    if (a.distance !== b.distance) return a.distance - b.distance;
    const prefA = preferenceIndex(a.name, input);
    const prefB = preferenceIndex(b.name, input);
    if (prefA !== prefB) return prefA - prefB;
    const localA = localSet.has(a.name);
    const localB = localSet.has(b.name);
    if (localA !== localB) return localA ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const winner = survivors[0];
  if (winner) return remember({ base: winner.name, source: 'topology' });

  const originDefault = await usable(input.originHead);
  if (originDefault) return remember({ base: originDefault, source: 'default' });
  for (const name of PREFERRED_BASES) {
    const picked = await usable(name);
    if (picked) return remember({ base: picked, source: 'default' });
  }
  if (input.branch !== null) return remember({ base: input.branch, source: 'default' });
  const first = [...input.local, ...input.remote][0];
  if (first) return remember({ base: first, source: 'default' });
  return remember({ base: null, source: 'default' });
}
