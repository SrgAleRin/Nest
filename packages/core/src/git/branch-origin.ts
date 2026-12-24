import type { BaseRefSource } from '@nest/shared';
import { gitReadOrNull } from './exec.js';
import { mapLimited } from './map-limited.js';

/**
 * Answers "from which branch was this branch cut?" for the branch diff base.
 *
 * Pure git: no db, no electron, no network. Every signal comes from the local
 * repository, in order of how explicit it is: the base recorded on the task,
 * the trunk rule (a branch that is the repository trunk resolves to its remote
 * mirror or to itself), the branch's own reflog, its upstream, the containment
 * rule (a branch the trunk already contains resolves to the trunk), the commit
 * graph, and finally the repository default. Only a real branch (local or
 * remote-tracking) is ever returned: a reflog entry such as `Created from
 * HEAD~1` names a commit, not a branch, and is skipped.
 */

/** One ref of the repository as the origin resolution sees it. */
export interface BranchOriginRef {
  /** Tip commit of the ref. */
  tip: string;
  /** Committer date in unix seconds, or null when git reported none. */
  committedAt: number | null;
}

/** Everything one `for-each-ref` pass tells about the branches of a repository. */
export interface BranchOriginRefs {
  /** Local branch names, in git order. */
  local: string[];
  /** Remote-tracking names, without any `<remote>/HEAD`. */
  remote: string[];
  /** Tip and committer date by short ref name (`main`, `origin/main`). */
  tips: Map<string, BranchOriginRef>;
  /** Configured upstream short name by local branch name; absent when there is none. */
  upstreams: Map<string, string>;
  /** Local branch `HEAD` points at; null when detached or unborn. */
  current: string | null;
  /** `origin/HEAD` short name when that symbolic ref resolves to a commit, else null. */
  originHead: string | null;
}

/** Reads every branch ref of `repoPath` in one git process. */
export async function readBranchOriginRefs(repoPath: string): Promise<BranchOriginRefs> {
  const raw = await gitReadOrNull(repoPath, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(symref)%00%(upstream:short)%00%(HEAD)',
    'refs/heads',
    'refs/remotes',
  ]);
  const refs: BranchOriginRefs = {
    local: [],
    remote: [],
    tips: new Map(),
    upstreams: new Map(),
    current: null,
    originHead: null,
  };
  if (raw === null) return refs;
  const headsPrefix = 'refs/heads/';
  const remotesPrefix = 'refs/remotes/';
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const fields = line.split('\0');
    const refname = fields[0] ?? '';
    const objectname = fields[1] ?? '';
    const seconds = (fields[2] ?? '').trim();
    const symref = fields[3] ?? '';
    const upstream = fields[4] ?? '';
    const head = fields[5] ?? '';
    if (refname === 'refs/remotes/origin/HEAD') {
      // Resolved symbolic ref; never a branch of its own.
      if (objectname.length > 0 && symref.startsWith('refs/remotes/origin/')) {
        refs.originHead = symref.slice(remotesPrefix.length);
      }
      continue;
    }
    const isLocal = refname.startsWith(headsPrefix);
    const isRemote = !isLocal && refname.startsWith(remotesPrefix);
    if (!isLocal && !isRemote) continue;
    const name = isLocal ? refname.slice(headsPrefix.length) : refname.slice(remotesPrefix.length);
    if (!name || name.endsWith('/HEAD')) continue;
    if (isLocal) {
      refs.local.push(name);
      if (upstream.length > 0) refs.upstreams.set(name, upstream);
      if (head === '*') refs.current = name;
    } else {
      refs.remote.push(name);
    }
    if (objectname.length > 0) {
      const value = seconds.length > 0 ? Number(seconds) : Number.NaN;
      refs.tips.set(name, {
        tip: objectname,
        committedAt: Number.isFinite(value) ? value : null,
      });
    }
  }
  return refs;
}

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
  /** Ignore a cached answer and resolve again. */
  force?: boolean;
  /** Refs the caller already read; without them the function reads them itself. */
  refs?: BranchOriginRefs;
}

export interface BranchOriginResult {
  /** Resolved base ref, or null when the repository has no commit yet. */
  base: string | null;
  source: BaseRefSource;
}

/** Remote names seen in `input.remote`: `origin` for `origin/main`. */
function remotePrefixes(input: BranchOriginInput): Set<string> {
  const prefixes = new Set<string>();
  for (const name of input.remote) {
    const slash = name.indexOf('/');
    if (slash > 0) prefixes.add(name.slice(0, slash));
  }
  return prefixes;
}

/** `origin/main` becomes `main` when `origin` is a known remote; any other name is unchanged. */
function branchOfRef(name: string, prefixes: ReadonlySet<string>): string {
  const slash = name.indexOf('/');
  if (slash <= 0) return name;
  const prefix = name.slice(0, slash);
  return prefixes.has(prefix) ? name.slice(slash + 1) : name;
}

/**
 * Branch the repository treats as its trunk, or null when the inputs do not
 * show one: the branch of `origin/HEAD`, else the branch of `projectBaseRef`,
 * else `main` or `master`. A detached HEAD has no trunk branch.
 */
function trunkBranch(input: BranchOriginInput): string | null {
  if (input.branch === null) return null;
  const prefixes = remotePrefixes(input);
  if (input.originHead) return branchOfRef(input.originHead, prefixes);
  if (input.projectBaseRef) return branchOfRef(input.projectBaseRef, prefixes);
  return input.branch === 'main' || input.branch === 'master' ? input.branch : null;
}

/**
 * Base of the trunk: its configured upstream when the repository has that
 * branch, else its remote mirror (`origin/<branch>` first, then any
 * `<remote>/<branch>`), else the branch itself.
 */
function trunkBase(input: BranchOriginInput, known: ReadonlySet<string>): string {
  const branch = input.branch ?? '';
  const upstream = input.upstream?.trim();
  if (upstream && upstream !== branch && known.has(upstream)) return upstream;
  const prefixes = remotePrefixes(input);
  const mirror =
    input.remote.find((name) => name === `origin/${branch}`) ??
    input.remote.find((name) => name !== branch && branchOfRef(name, prefixes) === branch);
  return mirror ?? branch;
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
  const refs = input.refs ?? (await readBranchOriginRefs(repoPath));
  const refTips = new Map<string, string>();
  const committedAt = new Map<string, number>();
  for (const [name, ref] of refs.tips) {
    refTips.set(name, ref.tip);
    if (ref.committedAt !== null) committedAt.set(name, ref.committedAt);
  }
  const knownTip = input.branch === null ? undefined : refs.tips.get(input.branch)?.tip;
  const headSha =
    knownTip !== undefined && knownTip.length > 0
      ? knownTip
      : await gitReadOrNull(repoPath, ['rev-parse', '--verify', '-q', `${headRef}^{commit}`]);
  if (!headSha) return { base: null, source: 'default' };

  // Only a branch git actually has counts as a base: a commit hash or a rev
  // expression (`HEAD~1`, a tag) from the reflog or from a task row is skipped.
  const known = new Set<string>([...input.local, ...input.remote]);
  if (input.originHead) known.add(input.originHead);

  // A named branch keeps its answer while its identity and explicit inputs stay
  // the same: new commits and moved ref tips do not invalidate it. A detached
  // HEAD has no branch identity, so its key stays exact.
  const cacheKey =
    input.branch !== null
      ? [
          repoPath,
          'branch',
          input.branch,
          headSha ? 'head' : 'unborn',
          input.upstream ?? '',
          input.taskBaseRef ?? '',
          input.projectBaseRef ?? '',
          input.originHead ?? '',
        ].join('|')
      : [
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
  if (!input.force) {
    const cached = originCache.get(cacheKey);
    if (cached && (cached.base === null || known.has(cached.base))) return cached;
  }

  const remember = (result: BranchOriginResult): BranchOriginResult => {
    if (!originCache.has(cacheKey) && originCache.size >= ORIGIN_CACHE_LIMIT) {
      const oldest = originCache.keys().next();
      if (!oldest.done) originCache.delete(oldest.value);
    }
    originCache.set(cacheKey, result);
    return result;
  };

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

  const trunk = trunkBranch(input);
  if (input.branch !== null && trunk === input.branch) {
    return remember({ base: trunkBase(input, known), source: 'default' });
  }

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

  if (input.branch !== null && trunk !== null && trunk !== input.branch) {
    const trunkRefs = [input.originHead, input.projectBaseRef, trunk].filter(
      (name): name is string =>
        typeof name === 'string' && name.length > 0 && name !== input.branch && known.has(name),
    );
    for (const trunkRef of trunkRefs) {
      // A trunk on the very same commit says nothing; the fork point is unknown.
      if (refTips.get(trunkRef) === headSha) continue;
      const mb = await gitReadOrNull(repoPath, ['merge-base', headRef, trunkRef]);
      if (mb === headSha) return remember({ base: trunkRef, source: 'default' });
    }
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
