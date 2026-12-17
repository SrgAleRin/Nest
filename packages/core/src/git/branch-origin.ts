import type { BaseRefSource } from '@nest/shared';
import { gitReadOrNull } from './exec.js';

/**
 * Answers "from which branch was this branch cut?" for the branch diff base.
 *
 * Pure git: no db, no electron, no network. Every signal comes from the local
 * repository, in order of how explicit it is: the base recorded on the task,
 * the branch's own reflog, its upstream, the commit graph, and finally the
 * repository default. Only a real branch (local or remote-tracking) is ever
 * returned: a reflog entry such as `Created from HEAD~1` names a commit, not a
 * branch, and is skipped.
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

/**
 * Upper bound on refs probed through the commit graph. Every candidate costs
 * one `merge-base` process, so a repository with hundreds of stale branches
 * still resolves in one short batch.
 */
const MAX_CANDIDATES = 24;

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
 * the well-known base names, then the most recently committed remote branches.
 */
function shortlist(
  candidates: string[],
  input: BranchOriginInput,
  committedAt: Map<string, number>,
): string[] {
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
  const rest = remote
    .filter((name) => !chosenSet.has(name))
    .sort((a, b) => (committedAt.get(b) ?? 0) - (committedAt.get(a) ?? 0) || a.localeCompare(b));
  for (const name of rest) {
    if (chosen.length >= MAX_CANDIDATES) break;
    chosen.push(name);
  }
  return chosen;
}

/** One candidate that survived the graph probe. */
interface Probe {
  name: string;
  /** Commits between the fork point and HEAD; smaller is a closer ancestor. */
  distance: number;
}

export async function resolveBranchOrigin(
  repoPath: string,
  input: BranchOriginInput,
): Promise<BranchOriginResult> {
  // The branch under inspection need not be checked out: every graph command
  // names it explicitly, so a worktree branch is resolved from the project's
  // main checkout too.
  const headRef = input.branch === null ? 'HEAD' : `refs/heads/${input.branch}`;
  const headSha = await gitReadOrNull(repoPath, [
    'rev-parse',
    '--verify',
    '-q',
    `${headRef}^{commit}`,
  ]);
  if (!headSha) return { base: null, source: 'default' };

  const refTips = new Map<string, string>();
  const committedAt = new Map<string, number>();
  const refs = await gitReadOrNull(repoPath, [
    'for-each-ref',
    '--format=%(refname:short)%00%(objectname)%00%(committerdate:unix)',
    'refs/heads',
    'refs/remotes',
  ]);
  for (const line of (refs ?? '').split('\n')) {
    if (!line) continue;
    const [name, tip, seconds] = line.split('\0');
    if (!name || !tip) continue;
    refTips.set(name, tip);
    const value = Number(seconds ?? '');
    if (!Number.isNaN(value)) committedAt.set(name, value);
  }

  const cacheKey = [
    repoPath,
    headSha,
    input.branch ?? '',
    input.upstream ?? '',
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

  // Only a branch git actually has counts as a base: a commit hash or a rev
  // expression (`HEAD~1`, a tag) from the reflog or from a task row is skipped.
  const known = new Set<string>([...input.local, ...input.remote]);
  if (input.originHead) known.add(input.originHead);
  const branchName = (candidate: string | null | undefined): string | null => {
    if (!candidate) return null;
    const name = candidate.trim();
    if (!name || !known.has(name)) return null;
    if (name === input.branch) return null;
    if (input.branch !== null && selfMirror(name, input.branch)) return null;
    return name;
  };

  const fromTask = branchName(input.taskBaseRef);
  if (fromTask) return remember({ base: fromTask, source: 'task' });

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
      const fromReflog = branchName(created);
      if (fromReflog) return remember({ base: fromReflog, source: 'reflog' });
    }
  }

  if (input.branch !== null && input.upstream && !selfMirror(input.upstream, input.branch)) {
    const upstream = branchName(input.upstream);
    if (upstream) return remember({ base: upstream, source: 'upstream' });
  }

  const localSet = new Set(input.local);
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const name of [...input.local, ...input.remote]) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (branchName(name) === null) continue;
    const tip = refTips.get(name);
    if (!tip || tip === headSha) continue;
    candidates.push(name);
  }

  const probes = await mapLimited(
    shortlist(candidates, input, committedAt),
    PROBE_CONCURRENCY,
    async (name): Promise<{ name: string; mb: string; tip: string } | null> => {
      const tip = refTips.get(name);
      if (tip === undefined) return null;
      const mb = await gitReadOrNull(repoPath, ['merge-base', headRef, name]);
      if (!mb || mb === headSha) return null;
      return { name, mb, tip };
    },
  );
  const merged = probes.filter(
    (probe): probe is { name: string; mb: string; tip: string } => probe !== null,
  );

  // A candidate whose tip is already an ancestor of the branch is either the
  // base that has not moved since the fork, or a side branch merged into it.
  // The first-parent chain tells them apart: a base sits on it, a merged side
  // branch only reaches us through a merge commit.
  const unchanged = merged.filter((probe) => probe.mb === probe.tip);
  const suspicious = unchanged.filter((probe) => preferenceIndex(probe.name, input) === 6);
  const sideMerged = new Set<string>();
  if (suspicious.length > 0) {
    const chain = await gitReadOrNull(repoPath, [
      'rev-list',
      '--first-parent',
      '--max-count=1000',
      headRef,
    ]);
    const firstParent = new Set((chain ?? '').split('\n').filter((sha) => sha.length > 0));
    for (const probe of suspicious) {
      if (!firstParent.has(probe.tip)) sideMerged.add(probe.name);
    }
  }

  const divergent = merged.filter((probe) => probe.mb !== probe.tip);
  const graph = [...divergent, ...unchanged.filter((probe) => !sideMerged.has(probe.name))];
  const distinctBases = [...new Set(graph.map((probe) => probe.mb))];
  const distances = new Map<string, number>();
  await mapLimited(distinctBases, PROBE_CONCURRENCY, async (mb) => {
    const raw = await gitReadOrNull(repoPath, ['rev-list', '--count', `${mb}..${headRef}`]);
    const count = Number(raw ?? '');
    if (raw !== null && !Number.isNaN(count)) distances.set(mb, count);
  });

  const survivors: Probe[] = graph
    .map((probe) => ({ name: probe.name, distance: distances.get(probe.mb) }))
    .filter((probe): probe is Probe => probe.distance !== undefined);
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

  const fromOriginHead = branchName(input.originHead);
  if (fromOriginHead) return remember({ base: fromOriginHead, source: 'default' });
  for (const name of PREFERRED_BASES) {
    const picked = branchName(name);
    if (picked) return remember({ base: picked, source: 'default' });
  }
  if (input.branch !== null) return remember({ base: input.branch, source: 'default' });
  const first = [...input.local, ...input.remote][0];
  if (first) return remember({ base: first, source: 'default' });
  return remember({ base: null, source: 'default' });
}
