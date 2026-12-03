import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GitCommit } from '@nest/shared';
import { DROP_LIMITATION_NOTICE, isProtectedBranch } from '@nest/shared';
import { NestError } from '../errors.js';
import { detectOperation } from './conflicts.js';
import { git, gitOrNull } from './exec.js';
import { LOG_FORMAT, parseLog } from './log.js';
import { assertRef } from './refs.js';
import { parseStatus } from './status.js';

/**
 * `Drop from current branch`: remove commits from the tail of the current local
 * branch with one controlled interactive rebase.
 *
 * A rewrite is the one git action that can lose work, so v1 only allows the case
 * it can verify from this disk:
 *
 * - a local branch, never a detached HEAD and never a protected one;
 * - a clean working tree and no merge, rebase, cherry-pick or revert halfway
 *   done;
 * - only ancestors of HEAD, none of them a root or a merge commit;
 * - a strictly linear `(oldestSelectedParent..HEAD]`, because a rebase of that
 *   range replays exactly those commits and nothing else;
 * - nothing in that range reachable from a remote-tracking ref or a tag, so a
 *   published commit is never rewritten.
 *
 * The checks are a preview (`analyzeDrop`) and the same checks run again inside
 * the mutation slot before the rewrite starts (`runDropRebase` callers). What
 * no local check can promise — that the server has not moved past the refs this
 * disk knows — is returned to the UI as a limitation notice instead of being
 * hidden.
 */

/** Ref namespace of the pre-drop HEAD, one ref per drop. */
export const RECOVERY_REF_PREFIX = 'refs/nest-recovery/';

/** Longest branch fragment a recovery ref keeps, so the ref stays readable. */
const MAX_SAFE_BRANCH = 60;

/** Refusal of one drop: a stable code for the caller and a sentence for the UI. */
export interface DropRefusal {
  code: string;
  message: string;
}

/** The verified state a drop needs, or the concrete reason it cannot run. */
export interface DropAnalysis {
  allowed: boolean;
  /** The refusal; `null` when the drop is allowed. */
  refusal: DropRefusal | null;
  /** Current local branch; `null` in a detached HEAD. */
  branch: string | null;
  /** Commit HEAD resolved to; `null` in an unborn repository. */
  head: string | null;
  /** Parent of the oldest selected commit: the base of the rebase. */
  baseParent: string | null;
  /** Every commit the rewrite touches, newest first, dropped ones included. */
  range: GitCommit[];
  /** The selected commits that are actually dropped, in graph order. */
  dropHashes: string[];
  /** What local ref checks can and cannot promise. */
  notice: string;
}

export interface DropOptions {
  /** Commits the user selected, in graph order (newest first). */
  hashes: readonly string[];
  /**
   * The project's configured base ref (a task's branch point or the project
   * default). A drop on that branch is refused like `main` and `master`.
   */
  baseRef?: string | null;
  /** Commit HEAD resolved to when the graph was read. */
  expectedHead?: string;
  /** Branch the graph was read on. */
  expectedBranch?: string;
}

/** The commit count of one rebase, and whether it stopped on a conflict. */
export interface DropRebaseResult {
  completed: boolean;
  conflicted: boolean;
}

/**
 * The editor git runs on its own rebase todo list: it turns the command of every
 * listed commit into `drop` and leaves every other line untouched, so a commit
 * nobody selected is replayed as `pick`.
 *
 * The commit list arrives through the environment, so no hash is ever spliced
 * into a command line. The todo may abbreviate a hash, so a prefix match is
 * enough; a hash that never appears makes the script fail instead of quietly
 * rebasing without the drop.
 */
export const DROP_SEQUENCE_EDITOR_SCRIPT = `import { readFileSync, writeFileSync } from 'node:fs';

const file = process.argv[2];
const drops = (process.env.NEST_DROP_HASHES ?? '')
  .split(',')
  .map((hash) => hash.trim().toLowerCase())
  .filter(Boolean);
const pending = [...drops];

const lines = readFileSync(file, 'utf8')
  .split('\\n')
  .map((line) => {
    const match = /^(\\s*)(pick|p)(\\s+)(\\S+)/.exec(line);
    if (!match) return line;
    const hash = match[4].toLowerCase();
    const index = pending.findIndex(
      (candidate) => candidate === hash || candidate.startsWith(hash) || hash.startsWith(candidate),
    );
    if (index === -1) return line;
    // The rest of the line (the subject comment) is kept as git wrote it.
    pending.splice(index, 1);
    return match[1] + 'drop' + match[3] + match[4] + line.slice(match[0].length);
  });

if (pending.length > 0) {
  process.stderr.write(
    'nest: the rebase list does not contain ' + pending.length + ' selected commit(s)\\n',
  );
  process.exit(1);
}

writeFileSync(file, lines.join('\\n'));
`;

/** A branch name reduced to what a ref component may contain. */
export function safeBranchForRef(branch: string): string {
  const reduced = branch
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, MAX_SAFE_BRANCH);
  return reduced === '' ? 'head' : reduced;
}

/**
 * A recovery ref for one drop. The timestamp keeps two drops on the same branch
 * apart, and the branch name makes the ref recognizable in `git for-each-ref`.
 */
export function recoveryRefName(branch: string, at: Date = new Date()): string {
  const stamp = at.toISOString().replace(/[-:.]/g, '');
  return `${RECOVERY_REF_PREFIX}${safeBranchForRef(branch)}-${stamp}`;
}

/** `git reset --hard <ref>`: the one command that undoes a drop. */
export function restoreCommand(recoveryRef: string): string {
  return `git reset --hard ${recoveryRef}`;
}

/**
 * Whether the selected commits may be dropped, and what the rewrite would touch.
 * Read-only: every check is a git query, so a preview never changes the
 * repository.
 */
export async function analyzeDrop(cwd: string, options: DropOptions): Promise<DropAnalysis> {
  const notice = DROP_LIMITATION_NOTICE;
  const head = await resolveHead(cwd);
  const branch = (await gitOrNull(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])) || null;

  let baseParent: string | null = null;
  let range: GitCommit[] = [];
  let dropHashes: string[] = [];

  const refuse = (code: string, message: string): DropAnalysis => ({
    allowed: false,
    refusal: { code, message },
    branch,
    head,
    baseParent,
    range,
    dropHashes,
    notice,
  });
  const allow = (): DropAnalysis => ({
    allowed: true,
    refusal: null,
    branch,
    head,
    baseParent,
    range,
    dropHashes,
    notice,
  });

  const hashes: string[] = [];
  for (const value of options.hashes) {
    let hash: string;
    try {
      hash = assertRef(value, 'commit').toLowerCase();
    } catch {
      return refuse('invalid_ref', `${value} is not a commit hash`);
    }
    if (!hashes.includes(hash)) hashes.push(hash);
  }
  if (hashes.length === 0) {
    return refuse('nothing_selected', 'Select at least one commit to drop');
  }

  // An operation in progress is reported before the detached HEAD it leaves
  // behind, so the reason names what the user has to finish first.
  const operation = await detectOperation(cwd);
  if (operation.operation !== 'other') {
    return refuse(
      'operation_in_progress',
      `A ${operation.operation} is in progress; finish or abort it first`,
    );
  }
  const status = await readStatusFiles(cwd);
  if (status.length > 0) {
    return refuse(
      'dirty_worktree',
      'The working tree has uncommitted changes; commit or discard them before dropping',
    );
  }
  if (branch === null) {
    return refuse('detached_head', 'Drop needs a local branch; HEAD is detached');
  }
  if (isProtectedBranch(branch, options.baseRef ?? null)) {
    return refuse(
      'protected_branch',
      `Drop is not allowed on ${branch}: it is a protected branch, so commits are never rewritten there`,
    );
  }
  if (options.expectedHead !== undefined && head !== options.expectedHead) {
    return refuse(
      'stale_head',
      'HEAD moved since the history was read; refresh and pick the commits again',
    );
  }
  if (options.expectedBranch !== undefined && branch !== options.expectedBranch) {
    return refuse(
      'stale_head',
      'The branch changed since the history was read; refresh and pick the commits again',
    );
  }
  if (head === null) {
    return refuse('no_head', 'Nothing is committed yet, so there is nothing to drop');
  }

  const selected = await readSelected(cwd, hashes);
  if (selected === null || selected.length !== hashes.length) {
    return refuse('commit_missing', 'A selected commit is not in this repository anymore');
  }
  for (const commit of selected) {
    if (commit.parents.length === 0) {
      return refuse(
        'root_commit_unsupported',
        `${shortHash(commit.hash)} is the root commit: it has no parent to rebase onto`,
      );
    }
    if (commit.parents.length > 1) {
      return refuse(
        'merge_commit_unsupported',
        `${shortHash(commit.hash)} is a merge commit; a linear rewrite cannot remove it`,
      );
    }
  }
  for (const commit of selected) {
    if (!(await isAncestor(cwd, commit.hash, head))) {
      return refuse(
        'commit_not_on_branch',
        `${shortHash(commit.hash)} is not on ${branch}; only commits of the current branch can be dropped`,
      );
    }
  }

  // The oldest selected commit is the one every other selected commit descends
  // from; commits that are not on one line have no single rewritten range.
  let oldest = selected[0] as GitCommit;
  for (const commit of selected.slice(1)) {
    if (await isAncestor(cwd, commit.hash, oldest.hash)) {
      oldest = commit;
      continue;
    }
    if (!(await isAncestor(cwd, oldest.hash, commit.hash))) {
      return refuse(
        'non_linear_history',
        `${shortHash(oldest.hash)} and ${shortHash(commit.hash)} are not on one line, so no single range can be rewritten`,
      );
    }
  }
  baseParent = oldest.parents[0] ?? null;
  if (baseParent === null) {
    return refuse(
      'root_commit_unsupported',
      `${shortHash(oldest.hash)} has no parent to rebase onto`,
    );
  }

  const linear = await readLinearRange(cwd, baseParent);
  if (!linear.linear) {
    return refuse(
      'non_linear_history',
      `The range from ${shortHash(baseParent)} to HEAD contains a merge or a root commit (${shortHash(linear.offender ?? baseParent)}); drop needs a strictly linear range`,
    );
  }
  range = linear.commits;

  const rangeHashes = new Set(range.map((commit) => commit.hash));
  for (const commit of selected) {
    if (!rangeHashes.has(commit.hash)) {
      return refuse(
        'non_linear_history',
        `${shortHash(commit.hash)} is not inside the rewritten range`,
      );
    }
  }
  dropHashes = range.filter((commit) => hashes.includes(commit.hash)).map((commit) => commit.hash);

  const exposed = await findPublicCommit(cwd, baseParent, range);
  if (exposed !== null) {
    return refuse(
      'public_commit',
      `${shortHash(exposed)} is reachable from a remote-tracking ref or a tag; rewriting it could break other clones`,
    );
  }

  const upstream = await checkUpstream(cwd, branch);
  if (upstream !== null) return refuse('unverifiable_locality', upstream);

  return allow();
}

/**
 * Runs the controlled interactive rebase that marks the selected commits as
 * `drop`. Returns whether it finished; a conflict is a state, not a failure, so
 * the caller can offer `Continue` and `Abort` through the sequencer commands.
 */
export async function runDropRebase(
  cwd: string,
  baseParent: string,
  dropHashes: readonly string[],
): Promise<DropRebaseResult> {
  if (dropHashes.length === 0) {
    throw new NestError('nothing_selected', 'Select at least one commit to drop');
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nest-drop-'));
  const script = path.join(dir, 'sequence-editor.mjs');
  try {
    await writeFile(script, DROP_SEQUENCE_EDITOR_SCRIPT, 'utf8');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      // Git runs its sequence editor through a shell and stops without one;
      // both the interpreter and the script are quoted for that shell.
      GIT_SEQUENCE_EDITOR: `${quoteForShell(process.execPath)} ${quoteForShell(script)}`,
      GIT_EDITOR: 'true',
      NEST_DROP_HASHES: dropHashes.join(','),
      // In the packaged app `process.execPath` is Electron, so the editor script
      // has to be started as plain Node.
      ELECTRON_RUN_AS_NODE: '1',
    };
    try {
      await git(cwd, ['rebase', '--interactive', '--no-autostash', baseParent], { env });
    } catch (error) {
      const state = await detectOperation(cwd);
      if (state.operation === 'rebase') return { completed: false, conflicted: true };
      // Git refuses the editor's own failure with a message about the editor;
      // the caller gets one sentence that names the operation instead.
      if (error instanceof NestError) {
        throw new NestError(
          'drop_rebase_failed',
          'The rebase that drops the commits did not start',
          error.details ?? error.message,
        );
      }
      throw error;
    }
    return { completed: true, conflicted: false };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * One path quoted for the shell git starts the editor with. Git for Windows runs
 * the sequence editor through `sh`, which reads double quotes literally enough
 * for a Windows path; a POSIX path is single-quoted, so `$`, a backtick or a
 * space never expands.
 */
function quoteForShell(value: string): string {
  if (process.platform === 'win32') {
    if (value.includes('"')) {
      throw new NestError('drop_editor_failed', `A path cannot be quoted for git: ${value}`);
    }
    return `"${value}"`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The commits of one selection, read in one `git log` call. */
async function readSelected(cwd: string, hashes: readonly string[]): Promise<GitCommit[] | null> {
  let stdout: string;
  try {
    ({ stdout } = await git(cwd, [
      'log',
      '--no-color',
      '--no-walk=unsorted',
      `--format=${LOG_FORMAT}`,
      ...hashes,
      '--',
    ]));
  } catch {
    // A hash this repository does not have is a refusal, not a failed call.
    return null;
  }
  const byHash = new Map(parseLog(stdout).map((commit) => [commit.hash, commit]));
  return hashes.flatMap((hash) => {
    const commit = byHash.get(hash);
    return commit ? [commit] : [];
  });
}

/**
 * Every commit of `baseParent..HEAD`, newest first, plus whether the range is
 * strictly linear. A merge commit or a root commit inside it means the rebase
 * would rebuild more history than the user selected.
 */
async function readLinearRange(
  cwd: string,
  baseParent: string,
): Promise<{ linear: boolean; commits: GitCommit[]; offender: string | null }> {
  const { stdout } = await git(cwd, [
    'log',
    '--no-color',
    `--format=${LOG_FORMAT}`,
    `${baseParent}..HEAD`,
    '--',
  ]);
  const commits = parseLog(stdout);
  for (const commit of commits) {
    if (commit.parents.length !== 1) {
      return { linear: false, commits: [], offender: commit.hash };
    }
  }
  return { linear: true, commits, offender: null };
}

/**
 * The first commit of the range that some remote-tracking ref or tag already
 * reaches. One `rev-list` call answers the whole range: everything git can reach
 * from `refs/remotes` and `refs/tags` is subtracted, so a missing hash is a
 * published one.
 */
async function findPublicCommit(
  cwd: string,
  baseParent: string,
  range: readonly GitCommit[],
): Promise<string | null> {
  if (range.length === 0) return null;
  const { stdout } = await git(cwd, [
    'rev-list',
    `${baseParent}..HEAD`,
    '--not',
    '--remotes',
    '--tags',
  ]);
  const privateOnly = new Set(
    stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  );
  return range.find((commit) => !privateOnly.has(commit.hash))?.hash ?? null;
}

/**
 * A configured upstream whose remote-tracking ref is not on this disk cannot be
 * checked for shared commits, so the drop is refused instead of assumed safe.
 */
async function checkUpstream(cwd: string, branch: string): Promise<string | null> {
  const remote = await gitOrNull(cwd, ['config', '--get', `branch.${branch}.remote`]);
  if (!remote || remote.trim() === '') return null;
  const merge = await gitOrNull(cwd, ['config', '--get', `branch.${branch}.merge`]);
  const mergeRef = merge?.trim() ?? '';
  if (mergeRef === '') {
    return `${branch} tracks ${remote}, but its upstream branch is not configured locally; set or remove the upstream before dropping`;
  }
  // `.` means the upstream is another local branch, which is on this disk.
  const upstreamRef =
    remote.trim() === '.'
      ? mergeRef
      : `refs/remotes/${remote.trim()}/${mergeRef.replace(/^refs\/heads\//, '')}`;
  const resolved = await gitOrNull(cwd, ['rev-parse', '--verify', '-q', upstreamRef]);
  if (!resolved || resolved.trim() === '') {
    return `${branch} tracks ${upstreamRef}, which cannot be resolved locally; fetch first so the drop can check it`;
  }
  return null;
}

async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await gitOrNull(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
  // A non-zero exit makes `gitOrNull` return null, which is exactly "not an
  // ancestor"; an ancestry git cannot answer is treated the same way.
  return result !== null;
}

async function resolveHead(cwd: string): Promise<string | null> {
  const raw = await gitOrNull(cwd, ['rev-parse', '--verify', '-q', 'HEAD']);
  const hash = raw?.trim() ?? '';
  return hash === '' ? null : hash;
}

/** The changed paths of the working tree, index included. */
async function readStatusFiles(cwd: string): Promise<string[]> {
  const { stdout } = await git(cwd, [
    '-c',
    'status.showUntrackedFiles=normal',
    'status',
    '--porcelain=v1',
    '-z',
    '--branch',
  ]);
  return parseStatus(stdout).files.map((file) => file.path);
}

function shortHash(hash: string): string {
  return hash.slice(0, 10);
}
