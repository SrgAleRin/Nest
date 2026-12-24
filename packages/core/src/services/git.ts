import path from 'node:path';
import { lstat, open, readFile, realpath, stat, type FileHandle } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  decodeUtf8Normalized,
  DEFAULT_DIFF_MODE,
  isProtectedBranch,
  MAX_DIFF_EDIT_BYTES,
} from '@nest/shared';
import type {
  BaseRefSource,
  BranchDiffRemoteStatus,
  BranchOrigin,
  ConflictReadResult,
  ConflictSaveResult,
  ConflictSnapshotRef,
  DiffDescriptor,
  DiffEditMode,
  DiffEditSnapshot,
  DiffFile,
  DiffFileStatus,
  DiffHunk,
  DiffMode,
  GitBranches,
  GitBranch,
  GitBranchDiffFile,
  GitBranchDiffFileContent,
  GitBranchDiffSearchMatch,
  GitBranchDiffSearchResult,
  GitBranchDiffSummary,
  GitCommit,
  GitCommitDetail,
  GitCommitDiff,
  GitCommitSummary,
  CommitFileChange,
  CommitFileStat,
  GitCompare,
  GitCompareDiff,
  GitDiff,
  GitDropPreview,
  GitDropResult,
  GitFile,
  GitLog,
  GitOperationState,
  GitRemote,
  GitSequenceResult,
  GitStatus,
  NestEvent,
  Task,
} from '@nest/shared';
import type { Db } from '../db/database.js';
import { NestError } from '../errors.js';
import {
  git,
  gitOrNull,
  gitRead,
  gitReadOrNull,
  type GitOptions,
  type GitPriority,
  type GitResult,
} from '../git/exec.js';
import { gitReadTimeoutMs } from '../git/timeout.js';
import {
  BRANCH_FORMAT,
  BRANCH_FORMAT_LEGACY,
  parseBranches,
  type BranchRecord,
} from '../git/branches.js';
import { LOG_FORMAT, parseLog } from '../git/log.js';
import { parseNameStatus, toCompareFiles, type NameStatusEntry } from '../git/compare.js';
import { parseRawDiff, toCommitFiles } from '../git/commitFiles.js';
import { buildChangePatch, buildUntrackedDiff, parseUnifiedDiff } from '../git/diff.js';
import { readWithUnlockedIndex } from '../git/index-lock.js';
import {
  readDiffEditFile,
  readOriginalDiffEditText,
  saveDiffEditFile,
  showBlob,
} from '../git/diff-edit.js';
import { parseNumstat, sumNumstat, type Numstat, type NumstatSides } from '../git/numstat.js';
import { assertRef } from '../git/refs.js';
import { resolveInsideWorkspace } from '../paths.js';
import { sidesFor } from '../git/sides.js';
import { parseStatus, type StatusFile } from '../git/status.js';
import { readBranchOriginRefs, resolveBranchOrigin } from '../git/branch-origin.js';
import { mapLimited } from '../git/map-limited.js';
import { readOriginHead } from '../git/base.js';
import {
  readConflict,
  saveConflict,
  stageConflict,
  stageResolvedConflicts,
  detectOperation,
  summarizeConflictMarkers,
} from '../git/conflicts.js';
import { analyzeDrop, recoveryRefName, restoreCommand, runDropRebase } from '../git/drop.js';
import type { TaskService } from './tasks.js';

const BINARY_CHECK_BYTES = 8000;
const MAX_UNTRACKED_BYTES = 1024 * 1024;
/** Counting untracked lines reads files; a huge untracked tree only needs a hint. */
const MAX_COUNTED_UNTRACKED = 200;
/** Counting reads up to 1 MB per file; hundreds at once is a disk burst and as many open handles. */
const UNTRACKED_COUNT_CONCURRENCY = 8;
/** Line counts of untracked files by path, valid while size and mtime are unchanged. */
const UNTRACKED_COUNT_CACHE_LIMIT = 256;
const untrackedCountCache = new Map<string, { size: number; mtimeMs: number; additions: number }>();
const REMOTE_TIMEOUT_MS = 60_000;
const PULL_TIMEOUT_MS = 120_000;
const DEFAULT_LOG_LIMIT = 50;
/**
 * The graph asks for a full page of every branch, and a refresh reloads the
 * whole window the reader already had (300 rows per page), so the cap is well
 * above one page.
 */
const MAX_LOG_LIMIT = 5000;
/** `search` is applied in code, so the walk is capped to keep one page cheap. */
const SEARCH_SCAN_LIMIT = 2000;
const MAX_COMPARE_COMMITS = 100;
const MAX_COMPARE_FILES = 2000;
/** Matches `git.branchDiffSearch` returns before it reports the list truncated. */
const MAX_BRANCH_DIFF_SEARCH_MATCHES = 200;
/** Reading untracked files costs IO; a huge untracked tree only needs a sample. */
const MAX_UNTRACKED_FILES = 200;
/** Pathspecs one `git ls-files` call carries: a long command line is a Windows limit. */
const LS_FILES_PATHS_PER_CALL = 50;
/**
 * A status answer is capped. The panel virtualizes its rows, but a 61,000-entry
 * answer still costs a JSON round trip and a re-render on every poll, and no
 * reader scrolls past a couple of thousand rows. Conflicts are never dropped by
 * the cap.
 */
export const MAX_STATUS_FILES = 2000;
/**
 * Above this many changed entries the per-file numstat and the untracked line
 * counting are skipped: the panel shows the file list without counts instead of
 * spawning diffs over the whole tree.
 */
export const MAX_NUMSTAT_FILES = 500;
/** A whole-tree diff over more files than this is refused; one file still works. */
export const MAX_WHOLE_DIFF_FILES = 200;
/**
 * One comparator for every path sort. `localeCompare` builds a collator per
 * call, and a capped status still sorts thousands of paths on every poll.
 */
const PATH_COLLATOR = new Intl.Collator(undefined, { numeric: false });

function comparePaths(left: string, right: string): number {
  return PATH_COLLATOR.compare(left, right);
}

/**
 * A line terminator is not content: a line that differs only by a trailing CR
 * is not a change. Without it a file whose working copy mixes CRLF and LF is
 * reported as fully rewritten, while the in-place editor, which normalizes to
 * LF, reports no change at all.
 */
const EOL_INSENSITIVE = ['--ignore-cr-at-eol'];
const DIFF_ARGS = ['--no-color', '-M', '--src-prefix=a/', '--dst-prefix=b/', ...EOL_INSENSITIVE];
const FILE_DIFF_CONTEXT = 80;
/** The well-known empty tree: the baseline of a root commit's own changes. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export interface DiffRequest {
  mode?: DiffMode;
  /** Restrict the diff to one workspace-relative path. */
  path?: string;
}

export interface LogRequest {
  ref?: string;
  /** Which history to walk; a `ref` wins over the scope. */
  scope?: 'head' | 'branches' | 'all';
  /** Case-insensitive substring of the message, author or hash prefix. */
  search?: string;
  limit?: number;
  skip?: number;
}

export interface CompareDiffRequest {
  base: string;
  head?: string;
  /** Restrict the patch to one path of the comparison. */
  path?: string;
}

export interface BranchDiffSummaryRequest {
  /**
   * Base ref; core picks the task or project default when omitted or null.
   * `null` is what the UI holds for an unborn branch.
   */
  base?: string | null;
  /** Show one commit of the branch instead of the whole branch. */
  commitHash?: string;
  /** Resolve the branch base again, ignoring the cached answer. */
  forceBase?: boolean;
}

export interface BranchDiffFileRequest {
  /** Null for an unborn branch: there is no base side to read. */
  base?: string | null;
  path: string;
  /** Source path of a renamed file, so its base side is read too. */
  oldPath?: string | null;
  commitHash?: string;
}

export interface BranchDiffSearchRequest {
  /** Null for an unborn branch: only staged and untracked text is searched. */
  base?: string | null;
  query: string;
  commitHash?: string;
}

export interface CommitDiffRequest {
  /** Restrict the patch to one path of the commit. */
  path?: string;
  /**
   * Source path of a rename. Git only detects the rename of a single requested
   * file when both paths are given after `--`.
   */
  oldPath?: string;
}

/** Which side of a change `discard` drops. */
export type DiscardSide = 'staged' | 'unstaged' | 'both';

/** What `discardAll` threw away and what it had to leave alone. */
export interface DiscardAllResult {
  /** Fresh, capped status after the discard. */
  status: GitStatus;
  /** Number of changed paths that were discarded (unique paths, not rename-expanded targets). */
  discarded: number;
  /** Conflicted paths that were left untouched. */
  skippedConflicts: number;
}

/** The state a cherry-pick or revert series is refused on. */
export interface SequenceOptions {
  /** Commit HEAD resolved to when the caller read the graph. */
  expectedHead?: string;
  /** Branch the series must run on; `null` means detached HEAD. */
  expectedBranch?: string | null;
}

/**
 * The checkout a drop must still be on. It pins both halves, because a drop
 * rewrites the branch ref instead of adding commits to it.
 */
export interface DropOptions {
  /** Commit HEAD resolved to when the caller read the graph. */
  expectedHead: string;
  /** Branch the graph was read on; a rewrite never runs on another one. */
  expectedBranch: string;
}

/** The two sequencer operations that replay or undo a series of commits. */
export type SequenceKind = 'cherry-pick' | 'revert';

/**
 * One promise chain per workspace: the mutating git commands of the same
 * checkout run one after another, so two clicks (or a click racing a fetch)
 * cannot collide on `.git/index.lock`. Reads never wait.
 *
 * A failed mutation settles its slot and the chain moves on, so one broken
 * command does not block every later one.
 */
export class MutationQueue {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      // Forget the key once nothing is queued behind this operation anymore.
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}

export interface PushOptions {
  /** Lease-guarded force push; only the current branch is rewritten. */
  force?: boolean;
  /**
   * Publish the branch as its own remote branch even though its upstream names
   * something else. Without it a mismatched upstream is reported, never
   * rewritten silently.
   */
  publish?: boolean;
}

export class GitService {
  private readonly mutations = new MutationQueue();

  constructor(
    private readonly db: Db,
    private readonly tasks: TaskService,
    private readonly emit: (event: NestEvent) => void,
  ) {}

  /**
   * A workspace whose removal is in flight is off limits. Every git command runs
   * with its working directory set to the workspace, and on Windows a process
   * whose current directory is a folder makes deleting that folder fail with
   * `EBUSY`: one status poll landing inside the removal keeps the worktree on
   * disk and the removal loses the race. Refusing before anything is spawned
   * closes that hole for every caller, polling included.
   */
  private assertNotRemoving(taskId: string): void {
    if (this.tasks.isRemoving(taskId)) {
      throw new NestError('task_removing', 'This workspace is being removed');
    }
  }

  /**
   * Reading the status also reconciles the persisted branch: a switch made in
   * the UI or by an external git command is visible to the header and the
   * status bar as soon as they read the same status the Git panel reads.
   */
  async status(taskId: string): Promise<GitStatus> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    return this.readAndSync(task);
  }

  /**
   * The status with the line counts a panel shows. Counting reads two numstat
   * diffs and, for untracked files, the files themselves, so it is a separate
   * call: the header and the status bar only need the cheap `status`.
   */
  async statusWithCounts(taskId: string): Promise<GitStatus> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    // The probe runs beside the status read: it only needs refs and commits.
    const merged = beginMergedIntoBase(task);
    const status = await readStatusWithCounts(task.workspacePath);
    status.mergedIntoBase = await settleMergedIntoBase(merged, task, status);
    this.tasks.syncBranch(task.id, status.branch);
    return status;
  }

  /** `git status` plus the branch mirror; the single source of truth is Git. */
  private async readAndSync(task: Task): Promise<GitStatus> {
    // The probe runs beside the status read: it only needs refs and commits.
    const merged = beginMergedIntoBase(task);
    const status = await readStatus(task.workspacePath);
    status.mergedIntoBase = await settleMergedIntoBase(merged, task, status);
    this.tasks.syncBranch(task.id, status.branch);
    return status;
  }

  /**
   * The Diff panel's review view. Each mode names its two sides explicitly and
   * returns the descriptor it was computed with, so the panel never labels a
   * patch with a comparison it does not describe.
   *
   * - `unstaged`: index → working tree (untracked files as additions)
   * - `staged`: HEAD → index
   * - `both`: per-file union of the two; a partially staged file appears once
   *   per side, so the stage state is never hidden in a merged patch
   * - `base`: task base ref → working tree *including the index*
   */
  async diff(taskId: string, request: DiffRequest = {}): Promise<GitDiff> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const mode = request.mode ?? DEFAULT_DIFF_MODE;
    const requestPath = request.path;
    const pathspec = requestPath ? ['--', requestPath] : [];
    if (requestPath !== undefined) {
      assertInsideWorkspace(cwd, requestPath);
    }
    const args = ['diff', ...DIFF_ARGS, `--unified=${requestPath ? FILE_DIFF_CONTEXT : 3}`];
    // `base` compares against a ref, resolved once for the size guard and for
    // the patch itself.
    const baseRef = mode === 'base' ? await this.resolveDiffBase(cwd, task) : null;
    // Only the modes that append untracked files need a status; a staged diff is
    // answered by git alone. It is read at most once per call, and the counts it
    // carries come from the uncapped parse, so a capped list cannot undercount.
    let statusRead: Promise<StatusRead> | null = null;
    const loadStatus = (): Promise<StatusRead> => (statusRead ??= readStatusResult(cwd));

    // Untracked files are missing from `git diff`. A whole-tree view builds them
    // from the status it already read; a single-file view lists that one path
    // from git, because a whole-repository status has nothing more to say about
    // it and costs the spawn that switching files must not pay. Returns the
    // paths built from disk, so their line count is not read a second time.
    const untrackedEntries = async (files: DiffFile[]): Promise<string[]> =>
      requestPath === undefined
        ? appendUntracked(cwd, files, (await loadStatus()).status)
        : appendUntrackedAt(cwd, files, requestPath);

    // A whole-tree diff over a huge change set is not a page anybody reads: it
    // blows the output buffer and takes tens of seconds. The panel shows the
    // count instead, and one file at a time still works (`request.path`).
    if (requestPath === undefined) {
      const totalFiles = await countWholeTreeDiff(cwd, mode, baseRef, loadStatus);
      if (totalFiles > MAX_WHOLE_DIFF_FILES) {
        return {
          descriptor: descriptorFor(mode, baseRef),
          files: [],
          truncated: true,
          totalFiles,
        };
      }
    }

    async function workingResult(
      files: DiffFile[],
      baseRef: string | null,
      synthetic: readonly string[],
    ): Promise<GitDiff> {
      const file = files.find(
        (entry) =>
          entry.path === requestPath &&
          !entry.staged &&
          !entry.binary &&
          entry.status !== 'deleted',
      );
      if (file) {
        if (synthetic.includes(file.path)) {
          // An untracked file was read once to build its patch, and that patch
          // already counts its lines.
          file.worktreeLineCount = file.additions;
        } else {
          const snapshot = await readDiffEditFile(cwd, file.path).catch(() => null);
          if (snapshot) {
            const { text } = snapshot;
            file.worktreeLineCount =
              text === '' ? 0 : text.split('\n').length - Number(text.endsWith('\n'));
          }
        }
      }
      return { descriptor: descriptorFor(mode, baseRef), files: sortDiffFiles(files) };
    }

    const build = async (): Promise<GitDiff> => {
      switch (mode) {
        case 'staged':
          return {
            descriptor: descriptorFor('staged', null),
            files: sortDiffFiles(
              await this.readDiff(cwd, [...args, '--cached', ...pathspec], true, 'interactive'),
            ),
          };

        case 'base': {
          const ref = baseRef ?? 'HEAD';
          const files = await this.readDiff(cwd, [...args, ref, ...pathspec], false, 'interactive');
          return workingResult(files, ref, await untrackedEntries(files));
        }

        case 'unstaged': {
          const files = await this.readDiff(cwd, [...args, ...pathspec], false, 'interactive');
          return workingResult(files, null, await untrackedEntries(files));
        }

        case 'both': {
          const [unstaged, staged] = await Promise.all([
            this.readDiff(cwd, [...args, ...pathspec], false, 'interactive'),
            this.readDiff(cwd, [...args, '--cached', ...pathspec], true, 'interactive'),
          ]);
          const files = [...unstaged, ...staged];
          return workingResult(files, null, await untrackedEntries(files));
        }
      }
    };
    const answer = await build();
    // Only a single-file view that produced no entry can be an EOL-only change:
    // an untracked file is already an addition above, and a whole-tree diff is a
    // hot path that never pays for the probe.
    if (
      requestPath === undefined ||
      answer.truncated === true ||
      answer.files.some((file) => file.path === requestPath)
    ) {
      return answer;
    }
    const differs = async (): Promise<boolean> => {
      switch (mode) {
        case 'staged':
          return pathDiffersBytewise(cwd, ['--cached'], requestPath);
        case 'unstaged':
          return pathDiffersBytewise(cwd, [], requestPath);
        case 'base':
          return pathDiffersBytewise(cwd, [baseRef ?? 'HEAD'], requestPath);
        case 'both':
          return (
            (await pathDiffersBytewise(cwd, [], requestPath)) ||
            pathDiffersBytewise(cwd, ['--cached'], requestPath)
          );
      }
    };
    return (await differs()) ? { ...answer, eolOnly: true } : answer;
  }

  /**
   * One diff restricted to the given paths, read with the whole-tree context
   * (3 lines). The review panel places the notes of many files at once: one
   * process pair over the noted paths replaces one pair per file.
   */
  async diffPaths(
    taskId: string,
    request: { mode?: DiffMode; paths: readonly string[] },
  ): Promise<GitDiff> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const mode = request.mode ?? DEFAULT_DIFF_MODE;
    // The paths come from stored notes, so they are checked before git sees them.
    for (const filePath of request.paths) assertInsideWorkspace(cwd, filePath);
    const options = ['diff', ...DIFF_ARGS, '--unified=3'];
    const pathspec = ['--', ...request.paths];

    const readPath = (extra: string[], staged: boolean): Promise<DiffFile[]> =>
      this.readDiff(cwd, [...options, ...extra, ...pathspec], staged);

    /** Untracked files are missing from `git diff`; only the requested paths are listed. */
    const addUntracked = async (files: DiffFile[]): Promise<void> => {
      await appendUntrackedPaths(cwd, files, request.paths);
    };

    const descriptor = async (): Promise<DiffDescriptor> =>
      descriptorFor(mode, mode === 'base' ? await this.resolveDiffBase(cwd, task) : null);

    if (request.paths.length === 0) {
      return { descriptor: await descriptor(), files: [] };
    }

    switch (mode) {
      case 'staged':
        return {
          descriptor: await descriptor(),
          files: sortDiffFiles(await readPath(['--cached'], true)),
        };

      case 'base': {
        const ref = await this.resolveDiffBase(cwd, task);
        const files = await readPath([ref], false);
        await addUntracked(files);
        return { descriptor: descriptorFor('base', ref), files: sortDiffFiles(files) };
      }

      case 'unstaged': {
        const files = await readPath([], false);
        await addUntracked(files);
        return { descriptor: await descriptor(), files: sortDiffFiles(files) };
      }

      case 'both': {
        const [unstaged, staged] = await Promise.all([
          readPath([], false),
          readPath(['--cached'], true),
        ]);
        const files = [...unstaged, ...staged];
        await addUntracked(files);
        return { descriptor: await descriptor(), files: sortDiffFiles(files) };
      }
    }
  }

  private async readDiff(
    cwd: string,
    args: string[],
    staged: boolean,
    priority: GitPriority = 'background',
  ): Promise<DiffFile[]> {
    // A hung diff must end as `git_timeout` instead of leaving the panel on its skeleton forever.
    const { stdout } = await gitRead(cwd, args, { priority, timeout: gitReadTimeoutMs() });
    return parseUnifiedDiff(stdout, { staged });
  }

  /**
   * Ref the task base mode compares against: the base resolved for the branch
   * (recorded task base, then git). A checkout on its own base branch would
   * otherwise diff against itself, so HEAD is used and labelled instead. The
   * whole context comes from one ref read.
   */
  private async resolveDiffBase(cwd: string, task: Task): Promise<string> {
    const refs = await readBranchOriginRefs(cwd);
    const current = refs.current;
    const headSha =
      current === null
        ? await gitReadOrNull(cwd, ['rev-parse', '--verify', '-q', 'HEAD'])
        : (refs.tips.get(current)?.tip ?? null);
    if (!headSha) {
      throw new NestError(
        'no_head',
        'Nothing is committed yet, so there is no base to compare against',
      );
    }
    const origin = await resolveBranchOrigin(cwd, {
      branch: current,
      local: refs.local,
      remote: refs.remote,
      upstream: current === null ? null : (refs.upstreams.get(current) ?? null),
      taskBaseRef: task.baseRef,
      projectBaseRef: projectDefaultBaseRef(this.db, task.projectId),
      originHead: refs.originHead,
      refs,
    });
    return !origin.base || origin.base === current ? 'HEAD' : origin.base;
  }

  async stage(taskId: string, paths: string[]): Promise<GitStatus> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    assertPathsInside(task.workspacePath, paths);
    return this.mutations.run(task.workspacePath, async () => {
      // A huge selection is staged in batches: one `git add` per chunk keeps the
      // command line under the platform limit.
      for (const chunk of chunkPaths(paths)) {
        await git(task.workspacePath, ['add', '--', ...chunk]);
      }
      this.emit({ type: 'git:changed', taskId });
      return readStatus(task.workspacePath);
    });
  }

  async unstage(taskId: string, paths: string[]): Promise<GitStatus> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    assertPathsInside(task.workspacePath, paths);
    return this.mutations.run(task.workspacePath, async () => {
      // A rename lives in the index as an addition plus a deletion, so undoing
      // only the new path leaves the original staged as deleted. The lookup is
      // uncapped: a path beyond `MAX_STATUS_FILES` must still be unstageable.
      const status = await readStatus(task.workspacePath, { maxFiles: Infinity });
      const targets = expandChangedPaths(status.files, paths);
      for (const chunk of chunkPaths(targets)) {
        await unstageTargets(task.workspacePath, chunk);
      }
      this.emit({ type: 'git:changed', taskId });
      return readStatus(task.workspacePath);
    });
  }

  /**
   * Reads one conflicted path: the snapshot the editor is bound to, the blocks
   * of the working file and the three index sides. Reading never waits on the
   * mutation queue.
   */
  async readConflict(
    taskId: string,
    filePath: string,
    known?: ConflictSnapshotRef,
  ): Promise<ConflictReadResult> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    return readConflict(task.workspacePath, task.id, filePath, known);
  }

  /**
   * Saves an editor draft. The write is guarded by the snapshot the draft was
   * built on and never stages anything, so the path stays unmerged.
   */
  async saveConflict(
    taskId: string,
    filePath: string,
    expectedSnapshot: ConflictSnapshotRef,
    content: string,
  ): Promise<ConflictSaveResult> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    return this.mutations.run(task.workspacePath, () =>
      saveConflict(task.workspacePath, task.id, filePath, expectedSnapshot, content),
    );
  }

  /**
   * Stages exactly one path as resolved. The saved file has to be free of
   * conflict markers, and the snapshot has to still match the disk and index.
   */
  async stageConflict(
    taskId: string,
    filePath: string,
    expectedSnapshot: ConflictSnapshotRef,
  ): Promise<GitStatus> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    return this.mutations.run(task.workspacePath, async () => {
      await stageConflict(task.workspacePath, task.id, filePath, expectedSnapshot, this.emit);
      return this.readAndSync(task);
    });
  }

  /**
   * Stages every path of the batch that has no conflict markers left. Paths
   * that cannot be staged are reported with a reason instead of failing the
   * whole call.
   */
  async stageResolvedConflicts(
    taskId: string,
    paths: string[],
  ): Promise<{
    status: GitStatus;
    staged: string[];
    skipped: { path: string; reason: 'markers_remaining' | 'not_unmerged' | 'unreadable' }[];
  }> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    return this.mutations.run(task.workspacePath, async () => {
      const { staged, skipped } = await stageResolvedConflicts(
        task.workspacePath,
        task.id,
        paths,
        this.emit,
      );
      return { status: await this.readAndSync(task), staged, skipped };
    });
  }

  async commit(
    taskId: string,
    message: string,
    stageAll = false,
    amend = false,
  ): Promise<{ hash: string; summary: string }> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    return this.mutations.run(task.workspacePath, async () => {
      // Amending replaces the current commit, so it needs one; the first commit
      // on an unborn branch does not (git creates the root commit without HEAD).
      if (amend && !(await hasHead(task.workspacePath))) {
        throw new NestError(
          'amend_without_head',
          'There is no commit to amend: this branch has no commits yet',
        );
      }
      // `stageAll` is the only path that touches the index; a normal commit
      // records exactly what is staged and leaves the worktree alone.
      if (stageAll) {
        await git(task.workspacePath, ['add', '-A']);
      }
      // Amending only the message is a valid operation, so the staged check is
      // skipped for it; a normal commit still needs something to record. A
      // conflict is let through so git explains the unmerged files instead of
      // Nest reporting an empty index.
      if (!amend && !(await indexHasChanges(task.workspacePath))) {
        // The index itself answers whether that empty index still holds an
        // unmerged path, so no full status is needed here.
        if ((await readUnmergedPaths(task.workspacePath)).length === 0) {
          throw new NestError('nothing_staged', 'Nothing is staged for commit');
        }
      }
      await git(
        task.workspacePath,
        amend ? ['commit', '--amend', '-m', message] : ['commit', '-m', message],
      );
      const hash = (await git(task.workspacePath, ['rev-parse', '--short', 'HEAD'])).stdout.trim();
      this.emit({ type: 'git:changed', taskId });
      return { hash, summary: message.split('\n')[0] ?? message };
    });
  }

  /**
   * Publishes the current branch. A task branch created with --no-track has no
   * upstream yet, so the first push names both the remote and the branch
   * explicitly; a plain `git push` would follow push.default and, for a branch
   * still tracking its base, try to update that base instead.
   */
  async push(taskId: string, options: PushOptions = {}): Promise<{ output: string }> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    return this.mutations.run(cwd, async () => {
      const branch = (await gitOrNull(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']))?.trim();
      if (!branch) {
        throw new NestError(
          'detached_head',
          'Check out a branch before pushing: a detached HEAD has no branch to publish',
        );
      }

      const remotes = ((await gitOrNull(cwd, ['remote'])) ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      if (remotes.length === 0) {
        throw new NestError('no_remotes', 'This repository has no remotes to push to');
      }

      const upstream =
        (
          await gitOrNull(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
        )?.trim() || null;
      const remote = pushRemote(remotes, upstream);
      const target = `${remote}/${branch}`;

      if (upstream && upstream !== target && !options.publish) {
        throw new NestError(
          'upstream_mismatch',
          `Branch ${branch} tracks ${upstream}, so a plain push would update ${upstream}`,
          `Nest never rewrites an upstream you did not choose.\n\n` +
            `Publish ${branch} as ${target} instead: the branch is pushed explicitly ` +
            `("git push -u ${remote} ${branch}") and ${upstream} is left untouched.`,
        );
      }

      // Force is lease-guarded: it rewrites the remote branch only if nobody
      // else pushed to it since the last fetch.
      const forceArgs = options.force ? ['--force-with-lease'] : [];
      const explicit = !upstream || upstream !== target;
      const result = explicit
        ? await git(cwd, ['push', ...forceArgs, '-u', remote, branch])
        : await git(cwd, ['push', ...forceArgs]);

      this.emit({ type: 'git:changed', taskId });
      return { output: [result.stdout, result.stderr].filter(Boolean).join('\n').trim() };
    });
  }

  /**
   * Commits reachable from `ref` or from a whole scope (newest first), one page
   * at a time. `scope: 'all'` walks every branch, remote-tracking ref and tag,
   * which is what the graph needs to draw the repository without a checkout.
   */
  async log(taskId: string, options: LogRequest = {}): Promise<GitLog> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_LOG_LIMIT, 1), MAX_LOG_LIMIT);
    const skip = Math.max(options.skip ?? 0, 0);

    // An unborn repository has no HEAD to walk; the panel shows an empty state.
    if (!(await hasHead(cwd))) return { commits: [], hasMore: false };

    // An explicit `ref` wins over `scope` and is walked on its own.
    const ref = options.ref ? assertRef(options.ref, 'ref') : null;
    if (ref) await assertRevision(cwd, ref);

    const roots = logRootArguments(ref, options.scope);

    const search = options.search?.trim() ?? '';
    if (!search) {
      const { stdout } = await gitRead(
        cwd,
        [
          'log',
          '--no-color',
          ...roots,
          `--max-count=${limit + 1}`,
          `--skip=${skip}`,
          `--format=${LOG_FORMAT}`,
          '--',
        ],
        { timeout: gitReadTimeoutMs() },
      );
      const commits = parseLog(stdout);
      return { commits: commits.slice(0, limit), hasMore: commits.length > limit };
    }

    // Git has no single argument that ORs message and author, so the search runs
    // on the parsed page: walk `skip + SEARCH_SCAN_LIMIT` commits from the start
    // of the walk (one more, to tell a capped scan from a short walk), drop the
    // non-matching ones, then apply `skip` and `limit` to what is left. Running
    // out of the scan window is what `hasMore` then means.
    const scanWindow = skip + SEARCH_SCAN_LIMIT;
    const { stdout } = await gitRead(
      cwd,
      [
        'log',
        '--no-color',
        ...roots,
        `--max-count=${scanWindow + 1}`,
        `--format=${LOG_FORMAT}`,
        '--',
      ],
      { timeout: gitReadTimeoutMs() },
    );
    const walked = parseLog(stdout);
    const capped = walked.length > scanWindow;
    const matches = (capped ? walked.slice(0, scanWindow) : walked).filter((commit) =>
      matchesLogSearch(commit, search),
    );

    return {
      commits: matches.slice(skip, skip + limit),
      hasMore: capped || matches.length > skip + limit,
    };
  }

  /** Commit metadata plus its patch against the first parent. */
  async commitDetail(taskId: string, hash: string): Promise<GitCommitDetail> {
    this.assertNotRemoving(taskId);
    return this.commitDiff(taskId, hash);
  }

  /**
   * Commit metadata plus a summary of its changed files. No patch text is read,
   * so the graph inspector can list a huge commit cheaply; the patch of one
   * file is loaded on demand with `commitDiff`.
   */
  async commitSummary(taskId: string, hash: string): Promise<GitCommitSummary> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const commit = await readCommit(cwd, hash);
    const [from, to] = commitDiffRange(commit);
    const [raw, numstat] = await Promise.all([
      gitRead(cwd, ['diff', '--raw', '-z', '-M', from, to, '--'], { timeout: gitReadTimeoutMs() }),
      gitRead(cwd, ['diff', '--numstat', '-z', '-M', ...EOL_INSENSITIVE, from, to, '--'], {
        timeout: gitReadTimeoutMs(),
      }),
    ]);

    return { commit, files: toCommitFiles(parseRawDiff(raw.stdout), parseNumstat(numstat.stdout)) };
  }

  /** Fast path for a commit whose metadata is already in the graph. */
  async commitFiles(taskId: string, hash: string): Promise<CommitFileChange[]> {
    this.assertNotRemoving(taskId);
    return parseRawDiff(await this.readCommitTreeDiff(taskId, hash, '--raw'));
  }

  async commitStats(taskId: string, hash: string): Promise<CommitFileStat[]> {
    this.assertNotRemoving(taskId);
    const stats = parseNumstat(await this.readCommitTreeDiff(taskId, hash, '--numstat'));
    return Array.from(stats, ([path, counts]) => ({ path, ...counts }));
  }

  private async readCommitTreeDiff(
    taskId: string,
    hash: string,
    format: '--raw' | '--numstat',
  ): Promise<string> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(hash)) {
      throw new NestError('invalid_ref', 'Expected a full commit hash.');
    }
    const { stdout } = await gitRead(
      this.tasks.get(taskId).workspacePath,
      [
        'log',
        '-1',
        '-m',
        '--first-parent',
        '--root',
        '--format=',
        '--no-notes',
        '--no-show-signature',
        '--no-ext-diff',
        format,
        ...(format === '--numstat' ? EOL_INSENSITIVE : []),
        '-z',
        '-M',
        `${hash}^{commit}`,
        '--',
      ],
      { timeout: gitReadTimeoutMs() },
    );
    return stdout;
  }

  /**
   * Commit metadata plus its patch against the first parent. A merge is shown
   * against its first parent, because that is what the branch actually
   * changed; a root commit is shown against the empty tree.
   */
  async commitDiff(
    taskId: string,
    hash: string,
    request: CommitDiffRequest = {},
  ): Promise<GitCommitDiff> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const commit = await readCommit(cwd, hash);
    const paths = commitDiffPaths(request);
    const [from, to] = commitDiffRange(commit);
    const { stdout } = await gitRead(
      cwd,
      ['diff', '--no-ext-diff', ...DIFF_ARGS, '--unified=3', from, to, '--', ...paths],
      {
        timeout: gitReadTimeoutMs(),
      },
    );

    return { commit, files: parseUnifiedDiff(stdout) };
  }

  /**
   * Patch between two revisions (three-dot: from their merge base), used to
   * read a branch that is not checked out here without touching the worktree.
   */
  async compareDiff(taskId: string, request: CompareDiffRequest): Promise<GitCompareDiff> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const base = assertRef(request.base, 'base ref');
    const head = assertRef(request.head ?? 'HEAD', 'head ref');
    await assertRevision(cwd, base, 'base ref');
    await assertRevision(cwd, head, 'head ref');
    const filePath = request.path ? assertRevisionPath(request.path) : null;

    // Same rule as `compare()`: start from the common ancestor when the two
    // revisions share one, otherwise compare the trees directly. Only the
    // object database is read, so the index and the worktree stay untouched.
    const mergeBase = await gitReadOrNull(cwd, ['merge-base', base, head]);
    const from = mergeBase?.trim() || base;
    const { stdout } = await gitRead(
      cwd,
      [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '-M',
        '--unified=3',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        ...EOL_INSENSITIVE,
        from,
        head,
        '--',
        ...(filePath ? [filePath] : []),
      ],
      { timeout: gitReadTimeoutMs() },
    );

    return {
      base,
      head,
      mergeBase: mergeBase?.trim() || null,
      files: parseUnifiedDiff(stdout).sort((a, b) => comparePaths(a.path, b.path)),
    };
  }

  async branches(taskId: string): Promise<GitBranches> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const [refs, remotesRaw, currentRaw, headRaw] = await Promise.all([
      readBranchRefs(cwd),
      gitReadOrNull(cwd, ['remote', '-v']),
      gitReadOrNull(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']),
      gitReadOrNull(cwd, ['rev-parse', '--verify', '-q', 'HEAD']),
    ]);

    const records = parseBranches(refs.stdout);
    const local = records
      .filter((record) => !record.remote)
      .map(toPublicBranch)
      .sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
    const remote = records
      .filter((record) => record.remote)
      .map(toPublicBranch)
      .sort((a, b) => a.name.localeCompare(b.name));

    const current = currentRaw?.trim() || null;
    const originHead = await readOriginHead(cwd);
    const baseRef = this.resolveRepoDefaultBase(local, remote, originHead);
    const branchOrigin = await this.resolveTaskBranchOrigin(
      cwd,
      task,
      { current, local, remote },
      originHead,
    );

    return {
      current,
      detached: current === null,
      unborn: !headRaw || !headRaw.trim(),
      baseRef,
      branchOrigin,
      remotes: parseRemotes(remotesRaw ?? ''),
      local,
      remote,
    };
  }

  /**
   * Branch-to-branch comparison: commits that `head` adds on top of the
   * merge-base with `base`, plus the files those commits touch. This is the
   * three-dot view, so commits merged into `base` after the divergence are not
   * reported as deletions of `head`'s work.
   */
  async compare(taskId: string, baseInput: string, headInput?: string): Promise<GitCompare> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const base = assertRef(baseInput, 'base ref');
    const head = assertRef(headInput ?? 'HEAD', 'head ref');
    await assertRevision(cwd, base, 'base ref');
    await assertRevision(cwd, head, 'head ref');

    const counts = await gitRead(
      cwd,
      ['rev-list', '--left-right', '--count', `${base}...${head}`],
      { timeout: gitReadTimeoutMs() },
    );
    const [behindRaw, aheadRaw] = counts.stdout.trim().split(/\s+/);
    const mergeBaseRaw = await gitReadOrNull(cwd, ['merge-base', base, head]);

    const logRaw = await gitRead(
      cwd,
      [
        'log',
        '--no-color',
        `--max-count=${MAX_COMPARE_COMMITS + 1}`,
        `--format=${LOG_FORMAT}`,
        `${base}..${head}`,
        '--',
      ],
      { timeout: gitReadTimeoutMs() },
    );
    const allCommits = parseLog(logRaw.stdout);
    const commits = allCommits.slice(0, MAX_COMPARE_COMMITS);

    // Without a common ancestor there is no merge base; comparing the two trees
    // directly still tells the user which files differ.
    const diffBase = mergeBaseRaw?.trim() || base;
    const [numstatRaw, nameStatusRaw] = await Promise.all([
      gitRead(
        cwd,
        ['diff', '--numstat', '-z', '-M', '--no-color', ...EOL_INSENSITIVE, diffBase, head],
        { timeout: gitReadTimeoutMs() },
      ),
      gitRead(cwd, ['diff', '--name-status', '-z', '-M', '--no-color', diffBase, head], {
        timeout: gitReadTimeoutMs(),
      }),
    ]);

    const files = toCompareFiles(
      parseNameStatus(nameStatusRaw.stdout),
      parseNumstat(numstatRaw.stdout),
    )
      .slice(0, MAX_COMPARE_FILES)
      .sort((a, b) => comparePaths(a.path, b.path));

    return {
      base,
      head,
      mergeBase: mergeBaseRaw?.trim() || null,
      ahead: Number(aheadRaw ?? 0),
      behind: Number(behindRaw ?? 0),
      commits,
      commitsTruncated: allCommits.length > MAX_COMPARE_COMMITS,
      files,
    };
  }

  /**
   * Base ref the Branch Diff tab compares the current branch against. The chain
   * is the task's recorded base, then git (reflog, upstream, closest ancestor
   * branch, repository default); a pushed branch is never compared with its own
   * remote mirror. Returns `{ base: null, source: 'default' }` when the
   * repository has no commit yet.
   */
  private resolveTaskBranchOrigin(
    cwd: string,
    task: Task,
    branches: Pick<GitBranches, 'current' | 'local' | 'remote'>,
    originHead: string | null,
  ): Promise<BranchOrigin> {
    const upstream =
      branches.local.find((branch) => branch.name === branches.current)?.upstream ?? null;
    return resolveBranchOrigin(cwd, {
      branch: branches.current,
      local: branches.local.map((branch) => branch.name),
      remote: branches.remote.map((branch) => branch.name),
      upstream,
      taskBaseRef: task.baseRef,
      projectBaseRef: projectDefaultBaseRef(this.db, task.projectId),
      originHead,
    });
  }

  /**
   * Everything the Branch Diff tab shows: the whole branch work against `base`
   * (commits, index, worktree and untracked files) or the files one commit of
   * the branch changed. A caller-supplied `base` wins over the default.
   */
  async branchDiffSummary(
    taskId: string,
    request: BranchDiffSummaryRequest = {},
  ): Promise<GitBranchDiffSummary> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const refs = await readBranchOriginRefs(cwd);
    const current = refs.current;
    const headSha =
      current === null
        ? await gitReadOrNull(cwd, ['rev-parse', '--verify', '-q', 'HEAD'])
        : (refs.tips.get(current)?.tip ?? null);
    const unborn = !headSha;
    const headLabel = current ?? 'HEAD';
    const resolved: BranchOrigin = unborn
      ? { base: null, source: 'default' }
      : await resolveBranchOrigin(cwd, {
          branch: current,
          local: refs.local,
          remote: refs.remote,
          upstream: current === null ? null : (refs.upstreams.get(current) ?? null),
          taskBaseRef: task.baseRef,
          projectBaseRef: projectDefaultBaseRef(this.db, task.projectId),
          originHead: refs.originHead,
          refs,
          force: request.forceBase,
        });
    const resolvedBaseName = resolved.base;
    const base = await this.resolveBranchDiffRequestBase(cwd, request.base, resolvedBaseName);
    const baseSource: BaseRefSource = request.base ? 'explicit' : resolved.source;
    const baseRemoteStatus = base
      ? await readBaseRemoteStatus(cwd, base, {
          current,
          local: refs.local.map((name) => ({ name, upstream: refs.upstreams.get(name) ?? null })),
          remote: refs.remote.map((name) => ({ name })),
        })
      : null;

    // Without HEAD there is nothing to compare against: the status alone tells
    // which files the first commit will carry.
    if (unborn || !base) {
      const files = await branchDiffStatusFiles(
        cwd,
        (await readStatusResult(cwd, { maxFiles: Infinity })).status.files,
      );
      const sorted = files.sort((a, b) => comparePaths(a.path, b.path));
      return {
        base: null,
        resolvedBaseName,
        baseSource,
        baseRemoteStatus: null,
        headLabel,
        mergeBase: null,
        ahead: 0,
        behind: 0,
        commits: [],
        commitsTruncated: false,
        uncommittedCount: sorted.filter((file) => file.uncommitted).length,
        files: sorted,
        totalFiles: files.length,
        truncated: false,
      };
    }

    // The branch metadata is read in both modes: the commit picker and the
    // ahead/behind header stay populated while one commit is being looked at.
    const mergeBase = await readMergeBase(cwd, base);
    const [counts, logRaw] = await Promise.all([
      gitRead(cwd, ['rev-list', '--left-right', '--count', `${base}...HEAD`], {
        timeout: gitReadTimeoutMs(),
      }),
      gitRead(
        cwd,
        [
          'log',
          '--no-color',
          `--max-count=${MAX_COMPARE_COMMITS + 1}`,
          `--format=${LOG_FORMAT}`,
          `${base}..HEAD`,
          '--',
        ],
        { timeout: gitReadTimeoutMs() },
      ),
    ]);
    const [behindRaw, aheadRaw] = counts.stdout.split(/\s+/);
    const allCommits = parseLog(logRaw.stdout);

    let files: GitBranchDiffFile[];
    let uncommittedCount: number;
    if (request.commitHash) {
      const commit = await readCommit(cwd, request.commitHash);
      files = await readBranchDiffEntries(cwd, commitDiffRange(commit));
      uncommittedCount = 0;
    } else {
      const diffFrom = mergeBase ?? base;
      const options = { timeout: gitReadTimeoutMs() };
      const [numstatRaw, nameStatusRaw, statusRead] = await Promise.all([
        // A single revision compares it with the working tree including the
        // index, so committed, staged and unstaged work arrive as one diff.
        gitRead(
          cwd,
          ['diff', '--numstat', '-z', '-M', '--no-color', ...EOL_INSENSITIVE, diffFrom],
          options,
        ),
        gitRead(cwd, ['diff', '--name-status', '-z', '-M', '--no-color', diffFrom], options),
        readStatusResult(cwd, { maxFiles: Infinity }),
      ]);
      const statusFiles = statusRead.status.files;
      // Every path git status reports has local work beyond HEAD.
      const dirty = new Set(
        statusFiles
          .filter((file) => file.staged || file.unstaged || file.untracked)
          .map((file) => file.path),
      );
      files = toBranchDiffFiles(
        parseNameStatus(nameStatusRaw.stdout),
        parseNumstat(numstatRaw.stdout),
        dirty,
      );
      await appendBranchDiffUntracked(cwd, files, statusFiles);
      // Counted from the files the tree actually shows, so the uncommitted
      // badge matches the number of dirty rows in the list.
      uncommittedCount = files.filter((file) => file.uncommitted).length;
    }

    const totalFiles = files.length;
    return {
      base,
      resolvedBaseName,
      baseSource,
      baseRemoteStatus,
      headLabel,
      mergeBase,
      ahead: Number(aheadRaw ?? 0),
      behind: Number(behindRaw ?? 0),
      commits: allCommits.slice(0, MAX_COMPARE_COMMITS),
      commitsTruncated: allCommits.length > MAX_COMPARE_COMMITS,
      uncommittedCount,
      files: files.slice(0, MAX_COMPARE_FILES).sort((a, b) => comparePaths(a.path, b.path)),
      totalFiles,
      truncated: totalFiles > MAX_COMPARE_FILES,
    };
  }

  /**
   * Both textual sides of one file of the branch diff: the base side from the
   * object database and the new side from the working tree, or both sides of
   * one commit when `commitHash` is given. A missing base (an unborn branch)
   * has no old side, so the working-tree file is the whole content.
   */
  async branchDiffFile(
    taskId: string,
    request: BranchDiffFileRequest,
  ): Promise<GitBranchDiffFileContent> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const filePath = assertRevisionPath(request.path);
    assertInsideWorkspace(cwd, filePath);
    const oldPath = request.oldPath ? assertRevisionPath(request.oldPath) : null;
    if (oldPath !== null) assertInsideWorkspace(cwd, oldPath);

    let fromRef: string | null = null;
    let toRef: string | null = null;
    let status: DiffFileStatus = 'added';
    let resolvedOldPath: string | null = oldPath;
    let newSide: BranchDiffSide;
    let oldSide: BranchDiffSide = EMPTY_BRANCH_SIDE;

    if (request.commitHash) {
      if (request.base) await assertRevision(cwd, assertRef(request.base, 'base ref'), 'base ref');
      const commit = await readCommit(cwd, request.commitHash);
      const commitRange = commitDiffRange(commit);
      fromRef = commitRange[0];
      toRef = commit.hash;
      const [resolved, blob] = await Promise.all([
        readBranchDiffFileStatus(cwd, commitRange, filePath, oldPath),
        readBranchDiffBlob(cwd, `${toRef}:${filePath}`),
      ]);
      status = resolved.status;
      resolvedOldPath = resolved.oldPath;
      newSide = blob;
    } else if (request.base && (await hasHead(cwd))) {
      const base = assertRef(request.base, 'base ref');
      await assertRevision(cwd, base, 'base ref');
      const mergeBase = await readMergeBase(cwd, base);
      const diffFrom = mergeBase ?? base;
      fromRef = diffFrom;
      toRef = null;
      const [resolved, worktree] = await Promise.all([
        readBranchDiffFileStatus(cwd, [diffFrom], filePath, oldPath),
        readBranchDiffWorktreeSide(cwd, filePath),
      ]);
      status = resolved.status;
      resolvedOldPath = resolved.oldPath;
      newSide = worktree;
    } else {
      // No base side exists (an unborn branch): the file on disk is all there is.
      newSide = await readBranchDiffWorktreeSide(cwd, filePath);
    }

    if (fromRef !== null) {
      oldSide = await readBranchDiffBlob(cwd, `${fromRef}:${resolvedOldPath ?? filePath}`);
    }
    const binary = oldSide.binary || newSide.binary;
    const tooLarge = oldSide.tooLarge || newSide.tooLarge;

    return {
      path: filePath,
      oldPath: resolvedOldPath,
      status,
      oldText: binary || tooLarge ? '' : oldSide.text,
      newText: binary || tooLarge ? '' : newSide.text,
      binary,
      tooLarge,
      fromRef,
      toRef,
    };
  }

  /**
   * Case-insensitive search across the lines the branch diff adds or removes,
   * untracked files included. Matches are capped and the answer says whether
   * the list was cut. Without a base (an unborn branch) the staged and
   * untracked text is searched.
   */
  async branchDiffSearch(
    taskId: string,
    request: BranchDiffSearchRequest,
  ): Promise<GitBranchDiffSearchResult> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const needle = request.query.toLowerCase();
    if (!needle) return { matches: [], truncated: false };

    let range: string[];
    let includeUntracked = false;
    if (request.commitHash) {
      if (request.base) await assertRevision(cwd, assertRef(request.base, 'base ref'), 'base ref');
      const commit = await readCommit(cwd, request.commitHash);
      range = commitDiffRange(commit);
    } else if (request.base && (await hasHead(cwd))) {
      const base = assertRef(request.base, 'base ref');
      await assertRevision(cwd, base, 'base ref');
      const mergeBase = await readMergeBase(cwd, base);
      range = [mergeBase ?? base];
      includeUntracked = true;
    } else {
      // Unborn branch: the index is the only committed-ish side and untracked
      // files are the rest of the work.
      range = ['--cached'];
      includeUntracked = true;
    }

    const { stdout } = await gitRead(
      cwd,
      ['diff', '--no-color', '--no-ext-diff', '-M', '-U0', ...EOL_INSENSITIVE, ...range],
      { timeout: gitReadTimeoutMs() },
    );
    const matches: GitBranchDiffSearchMatch[] = [];
    let truncated = false;

    for (const file of parseUnifiedDiff(stdout)) {
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.type !== 'add' && line.type !== 'del') continue;
          if (!line.text.toLowerCase().includes(needle)) continue;
          if (matches.length >= MAX_BRANCH_DIFF_SEARCH_MATCHES) {
            truncated = true;
            break;
          }
          matches.push({
            path: file.path,
            line: line.newLine ?? line.oldLine ?? 0,
            text: line.text,
          });
        }
        if (truncated) break;
      }
      if (truncated) break;
    }

    if (includeUntracked && !truncated) {
      truncated = await collectUntrackedSearchMatches(cwd, needle, matches);
    }

    return { matches, truncated };
  }

  /**
   * The base the summary compares against: the caller's ref when given (it has
   * to resolve), otherwise the default the task or project implies.
   */
  private async resolveBranchDiffRequestBase(
    cwd: string,
    requested: string | null | undefined,
    fallback: string | null,
  ): Promise<string | null> {
    if (!requested) return fallback;
    const ref = assertRef(requested, 'base ref');
    await assertRevision(cwd, ref, 'base ref');
    return ref;
  }

  async fetch(taskId: string): Promise<{ output: string }> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    return this.mutations.run(task.workspacePath, async () => {
      const remotes = await gitOrNull(task.workspacePath, ['remote']);
      if (!remotes || !remotes.trim()) {
        throw new NestError('no_remotes', 'This repository has no remotes to fetch from');
      }
      const result = await git(task.workspacePath, ['fetch', '--prune'], {
        timeout: REMOTE_TIMEOUT_MS,
      });
      this.emit({ type: 'git:changed', taskId });
      return { output: combineOutput(result) };
    });
  }

  /** Fast-forward only: Nest never creates merge commits behind the user's back. */
  async pull(taskId: string): Promise<{ output: string }> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    return this.mutations.run(task.workspacePath, async () => {
      const upstream = await gitOrNull(task.workspacePath, [
        'rev-parse',
        '--abbrev-ref',
        '--symbolic-full-name',
        '@{u}',
      ]);
      if (!upstream || !upstream.trim()) {
        throw new NestError('no_upstream', 'The current branch has no upstream to pull from');
      }
      let result: GitResult;
      try {
        result = await git(task.workspacePath, ['pull', '--ff-only'], {
          timeout: PULL_TIMEOUT_MS,
        });
      } catch (error) {
        if (
          error instanceof NestError &&
          /fast-forward|diverg|reconcile/i.test(error.details ?? '')
        ) {
          throw new NestError(
            'pull_not_fast_forward',
            'The branch has diverged from its upstream; merge or rebase it manually',
            error.details,
          );
        }
        throw error;
      }
      this.emit({ type: 'git:changed', taskId });
      return { output: combineOutput(result) };
    });
  }

  async checkout(
    taskId: string,
    branch: string,
    options: { create?: boolean; from?: string } = {},
  ): Promise<GitStatus> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const name = assertRef(branch, 'branch');

    return this.mutations.run(cwd, async () => {
      if (options.create) {
        await git(cwd, ['check-ref-format', '--branch', name]).catch((error) => {
          if (error instanceof NestError) {
            throw new NestError('invalid_ref', `Invalid branch name: ${name}`, error.details);
          }
          throw error;
        });
        if (await revisionExists(cwd, `refs/heads/${name}`)) {
          throw new NestError('branch_exists', `Branch ${name} already exists`);
        }
        const from = options.from ? assertRef(options.from, 'start point') : null;
        if (from) await assertRevision(cwd, from, 'start point');
        await git(cwd, from ? ['switch', '-c', name, from] : ['switch', '-c', name]);
      } else if (await revisionExists(cwd, `refs/heads/${name}`)) {
        await git(cwd, ['switch', name]);
      } else if (await revisionExists(cwd, `refs/remotes/${name}`)) {
        const localName = name.slice(name.indexOf('/') + 1);
        if (await revisionExists(cwd, `refs/heads/${localName}`)) {
          throw new NestError(
            'branch_exists',
            `Local branch ${localName} already exists; switch to it instead`,
          );
        }
        await git(cwd, ['switch', '--track', name]);
      } else {
        throw new NestError('branch_missing', `Branch ${name} was not found`);
      }

      this.emit({ type: 'git:changed', taskId });
      return this.readAndSync(task);
    });
  }

  /**
   * Detached checkout of one commit. HEAD stops pointing at a branch and the
   * working tree becomes that commit's files, so the tree must be clean and no
   * merge, rebase, cherry-pick or revert may be halfway through. `expectedHead`
   * is the commit the caller saw as HEAD: if HEAD moved since, nothing happens.
   */
  async checkoutCommit(
    taskId: string,
    hash: string,
    options: { expectedHead?: string } = {},
  ): Promise<GitStatus> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const commit = assertRef(hash, 'commit');

    return this.mutations.run(cwd, async () => {
      await assertRevision(cwd, commit, 'commit');
      if (options.expectedHead !== undefined) {
        const head = await resolveHead(cwd);
        if (head !== options.expectedHead) {
          throw new NestError(
            'stale_head',
            'HEAD moved since the history was read; refresh and pick the commit again',
          );
        }
      }
      await assertSwitchReady(cwd);
      await git(cwd, ['switch', '--detach', commit]);
      this.emit({ type: 'git:changed', taskId });
      return this.readAndSync(task);
    });
  }

  /**
   * Creates a branch at one commit. Creating the ref only writes to `.git`, so
   * a dirty working tree is fine; switching to it is a checkout of a new
   * branch, so it asks for the same clean state `checkoutCommit` does.
   */
  async createBranch(
    taskId: string,
    name: string,
    from: string,
    options: { checkout?: boolean } = {},
  ): Promise<GitBranches> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const branch = assertRef(name, 'branch');
    const start = assertRef(from, 'start point');

    return this.mutations.run(cwd, async () => {
      await git(cwd, ['check-ref-format', '--branch', branch]).catch((error) => {
        if (error instanceof NestError) {
          throw new NestError('invalid_ref', `Invalid branch name: ${branch}`, error.details);
        }
        throw error;
      });
      if (await revisionExists(cwd, `refs/heads/${branch}`)) {
        throw new NestError('branch_exists', `Branch ${branch} already exists`);
      }
      await assertRevision(cwd, start, 'start point');
      if (options.checkout === true) {
        await assertSwitchReady(cwd);
        await git(cwd, ['switch', '-c', branch, start]);
      } else {
        await git(cwd, ['branch', branch, start]);
      }
      this.emit({ type: 'git:changed', taskId });
      return this.branches(taskId);
    });
  }

  /**
   * What the workspace is in the middle of, and what it left unmerged. A
   * sequencer state lives in the git dir, so it survives a renderer reload and
   * is read from git itself instead of being remembered by the UI.
   */
  async operationStatus(taskId: string): Promise<GitOperationState> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    return readOperationState(task.workspacePath);
  }

  /**
   * Replays a series of commits on the current branch as one `git cherry-pick`
   * sequence, oldest commit first. The order comes from the commit graph, not
   * from the order of the clicks: a parent has to land before its child, or the
   * child's patch applies to the wrong tree.
   *
   * A conflict in the middle of the series does not throw: git stops with the
   * series still queued, and `operationContinue` or `operationAbort` ends it.
   */
  async cherryPick(
    taskId: string,
    hashes: string[],
    options: SequenceOptions = {},
  ): Promise<GitSequenceResult> {
    this.assertNotRemoving(taskId);
    return this.runSequence(taskId, hashes, options, 'cherry-pick');
  }

  /**
   * Undoes a series of commits as one `git revert --no-edit` sequence, newest
   * commit first: undoing a child before its parent keeps every patch valid.
   * The pre-checks and the conflict handling match the cherry-pick.
   */
  async revert(
    taskId: string,
    hashes: string[],
    options: SequenceOptions = {},
  ): Promise<GitSequenceResult> {
    this.assertNotRemoving(taskId);
    return this.runSequence(taskId, hashes, options, 'revert');
  }

  /**
   * Replays the commits of the current branch onto `onto` with
   * `git rebase --no-autostash`. The working tree must be clean and no other
   * operation may be halfway done, because the replay rewrites every patch on
   * top of a tree nobody has edited yet.
   *
   * A conflict does not throw: git stops with the rebase still queued, and
   * `operationContinue` or `operationAbort` ends it.
   */
  async rebase(
    taskId: string,
    onto: string,
    options: SequenceOptions = {},
  ): Promise<GitSequenceResult> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const target = assertRef(onto, 'branch');

    return this.mutations.run(cwd, async () => {
      const readyBranch = await assertSequenceReady(cwd, options);
      // A rebase rewrites the branch the checkout is on, so a detached HEAD has
      // nothing to rewrite and no branch to move afterwards.
      const currentBranch =
        readyBranch === undefined
          ? await gitReadOrNull(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])
          : readyBranch;
      if (!currentBranch) {
        throw new NestError(
          'detached_head',
          'Cannot rebase in detached HEAD; switch to a branch first',
        );
      }
      if (currentBranch === target) {
        throw new NestError('same_branch', `Branch ${target} is already checked out`);
      }
      await assertRevision(cwd, target, 'branch');

      try {
        await git(cwd, ['rebase', '--no-autostash', target]);
      } catch (error) {
        // Git exits non-zero for a conflict and leaves the rebase queued. Any
        // other failure (a missing object, a hook) is the caller's to see.
        const state = await readOperationState(cwd);
        if (state.operation === 'rebase' || state.conflicts.length > 0) {
          this.emit({ type: 'git:changed', taskId });
          return {
            status: await this.readAndSync(task),
            completed: false,
            conflicted: true,
            operation: state.operation ?? 'rebase',
          };
        }
        throw error;
      }

      this.emit({ type: 'git:changed', taskId });
      return {
        status: await this.readAndSync(task),
        completed: true,
        conflicted: false,
        operation: null,
      };
    });
  }

  /**
   * Merges `branch` into the current one with `git merge --no-edit`. The
   * pre-checks and the conflict handling match the rebase: a merge that stops
   * on a conflict is a state, not a failed call.
   */
  async merge(
    taskId: string,
    branch: string,
    options: SequenceOptions = {},
  ): Promise<GitSequenceResult> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const target = assertRef(branch, 'branch');

    return this.mutations.run(cwd, async () => {
      const readyBranch = await assertSequenceReady(cwd, options);
      // A merge commits on the current branch, so a detached HEAD has nowhere
      // to put the result.
      const currentBranch =
        readyBranch === undefined
          ? await gitReadOrNull(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])
          : readyBranch;
      if (!currentBranch) {
        throw new NestError(
          'detached_head',
          'Cannot merge in detached HEAD; switch to a branch first',
        );
      }
      if (currentBranch === target) {
        throw new NestError('same_branch', `Branch ${target} is already checked out`);
      }
      await assertRevision(cwd, target, 'branch');

      try {
        await git(cwd, ['merge', '--no-edit', target]);
      } catch (error) {
        const state = await readOperationState(cwd);
        if (state.operation === 'merge' || state.conflicts.length > 0) {
          this.emit({ type: 'git:changed', taskId });
          return {
            status: await this.readAndSync(task),
            completed: false,
            conflicted: true,
            operation: state.operation ?? 'merge',
          };
        }
        throw error;
      }

      this.emit({ type: 'git:changed', taskId });
      return {
        status: await this.readAndSync(task),
        completed: true,
        conflicted: false,
        operation: null,
      };
    });
  }

  /**
   * Deletes a local branch. Four refusals run before git does anything: the
   * branch the checkout is on, a protected one, one that another worktree
   * holds, and — through git itself — one whose commits are not merged.
   */
  async deleteBranch(
    taskId: string,
    branch: string,
    options: { force?: boolean } = {},
  ): Promise<GitBranches> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const name = assertRef(branch, 'branch');

    return this.mutations.run(cwd, async () => {
      if (!(await revisionExists(cwd, `refs/heads/${name}`))) {
        throw new NestError('branch_missing', `Branch ${name} was not found`);
      }
      const currentBranch = await gitReadOrNull(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
      if (currentBranch === name) {
        throw new NestError(
          'branch_is_current',
          `Cannot delete the currently checked out branch ${name}`,
        );
      }
      if (isProtectedBranch(name, this.projectBaseRef(task.projectId))) {
        throw new NestError('branch_protected', `Cannot delete protected branch ${name}`);
      }
      // A branch checked out in another worktree belongs to that checkout; git
      // would refuse it anyway, but naming the holder is the useful answer.
      const worktreePath = await branchWorktreePath(cwd, name);
      if (worktreePath !== null) {
        throw new NestError(
          'branch_in_worktree',
          `Branch ${name} is checked out in ${worktreePath}`,
        );
      }

      try {
        await git(cwd, ['branch', options.force ? '-D' : '-d', name]);
      } catch (error) {
        // `-d` refuses a branch whose commits are in no other ref; that refusal
        // is the confirmation the panel needs, so it gets its own code.
        if (
          !options.force &&
          error instanceof NestError &&
          /not fully merged/i.test(`${error.details ?? ''}\n${error.message}`)
        ) {
          throw new NestError(
            'branch_not_merged',
            `Branch ${name} is not fully merged`,
            error.details,
          );
        }
        throw error;
      }

      this.emit({ type: 'git:changed', taskId });
      return this.branches(taskId);
    });
  }

  /**
   * Whether the selected commits may be dropped from the current branch, and
   * the exact range the rewrite would touch. Read-only: the panel asks this
   * before it shows a confirmation, and the answer explains a refusal instead
   * of throwing.
   */
  async dropPreview(taskId: string, hashes: string[]): Promise<GitDropPreview> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const analysis = await analyzeDrop(task.workspacePath, {
      hashes,
      baseRef: this.projectBaseRef(task.projectId),
    });
    return {
      allowed: analysis.allowed,
      reason: analysis.refusal?.message ?? null,
      branch: analysis.branch,
      head: analysis.head,
      baseParent: analysis.baseParent,
      rewrittenCommits: analysis.range,
      dropHashes: analysis.dropHashes,
      limitationNotice: analysis.notice,
    };
  }

  /**
   * `Drop from current branch`: one controlled interactive rebase that marks the
   * selected commits as `drop` and every other commit of the range as `pick`.
   *
   * The whole safety analysis runs again inside the mutation slot, so a fetch, a
   * click or a checkout that landed meanwhile cannot slip between the preview
   * and the rewrite. The recovery ref points at the pre-drop HEAD and is created
   * before the rebase starts: `git reset --hard <recoveryRef>` restores the exact
   * original history, even after a conflict was aborted the wrong way.
   */
  async drop(taskId: string, hashes: string[], options: DropOptions): Promise<GitDropResult> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    return this.mutations.run(cwd, async () => {
      const analysis = await analyzeDrop(cwd, {
        hashes,
        baseRef: this.projectBaseRef(task.projectId),
        expectedHead: options.expectedHead,
        expectedBranch: options.expectedBranch,
      });
      if (!analysis.allowed || analysis.baseParent === null) {
        throw new NestError(
          analysis.refusal?.code ?? 'drop_not_allowed',
          analysis.refusal?.message ?? 'Drop is not allowed in this checkout',
        );
      }

      const recoveryRef = recoveryRefName(analysis.branch ?? 'head');
      await git(cwd, ['update-ref', recoveryRef, options.expectedHead]);

      const result = await runDropRebase(cwd, analysis.baseParent, analysis.dropHashes);
      this.emit({ type: 'git:changed', taskId });
      return {
        status: await this.readAndSync(task),
        completed: result.completed,
        conflicted: result.conflicted,
        operation: result.conflicted ? 'rebase' : null,
        recoveryRef,
        restoreCommand: restoreCommand(recoveryRef),
      };
    });
  }

  /**
   * The project's configured base ref, read from the row instead of the git
   * state: a drop must refuse the branch new tasks branch from even when it is
   * not called `main`.
   */
  private projectBaseRef(projectId: string): string | null {
    const row = this.db
      .prepare('SELECT default_base_ref AS baseRef FROM projects WHERE id = ?')
      .get(projectId) as { baseRef: string | null } | undefined;
    return row?.baseRef ?? null;
  }

  /**
   * Finishes whatever operation is in progress. The editor is pinned to `true`
   * through a config override, so `--continue` never blocks on one, and an
   * operation that hits the next conflict of the series stops again instead of
   * throwing: that is a state the user resolves, not a failed call.
   */
  async operationContinue(taskId: string): Promise<GitSequenceResult> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    return this.mutations.run(cwd, async () => {
      const state = await readOperationState(cwd);
      if (state.operation === null) {
        throw new NestError(
          'no_operation',
          'No merge, rebase, cherry-pick or revert is in progress',
        );
      }
      if (state.conflicts.length > 0) {
        throw new NestError(
          'conflicts_remaining',
          state.conflicts.length === 1
            ? 'One file still has conflicts; resolve and stage it before continuing'
            : `${state.conflicts.length} files still have conflicts; resolve and stage them before continuing`,
        );
      }

      try {
        await git(cwd, ['-c', 'core.editor=true', state.operation, '--continue']);
      } catch (error) {
        const next = await readOperationState(cwd);
        if (next.operation !== null && next.conflicts.length > 0) {
          this.emit({ type: 'git:changed', taskId });
          return {
            status: await this.readAndSync(task),
            completed: false,
            conflicted: true,
            operation: next.operation,
          };
        }
        throw error;
      }

      this.emit({ type: 'git:changed', taskId });
      return {
        status: await this.readAndSync(task),
        completed: true,
        conflicted: false,
        operation: null,
      };
    });
  }

  /**
   * Throws the in-progress operation away. Git restores the HEAD and the working
   * tree of the moment the operation started, so an aborted series leaves no
   * partially replayed commit behind.
   */
  async operationAbort(taskId: string): Promise<GitStatus> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    return this.mutations.run(cwd, async () => {
      const state = await readOperationState(cwd);
      if (state.operation === null) {
        throw new NestError(
          'no_operation',
          'No merge, rebase, cherry-pick or revert is in progress',
        );
      }
      await git(cwd, [state.operation, '--abort']);
      this.emit({ type: 'git:changed', taskId });
      return this.readAndSync(task);
    });
  }

  /**
   * One sequence, in one mutation slot: HEAD, the branch, the working tree and
   * the operation state are checked and used without a click or a fetch slipping
   * in between.
   */
  private async runSequence(
    taskId: string,
    hashes: string[],
    options: SequenceOptions,
    kind: SequenceKind,
  ): Promise<GitSequenceResult> {
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    if (hashes.length === 0) {
      throw new NestError('nothing_selected', 'Select at least one commit first');
    }

    return this.mutations.run(cwd, async () => {
      await assertSequenceReady(cwd, options);
      const series = await readSeries(cwd, hashes);
      const order = await orderCommitSeries(cwd, series, kind);
      const args =
        kind === 'cherry-pick' ? ['cherry-pick', ...order] : ['revert', '--no-edit', ...order];

      try {
        await git(cwd, args);
      } catch (error) {
        // Git exits non-zero for a conflict and leaves the series queued. Any
        // other failure (a missing object, a hook) is the caller's to see.
        const state = await readOperationState(cwd);
        if (state.operation === kind || state.conflicts.length > 0) {
          this.emit({ type: 'git:changed', taskId });
          return {
            status: await this.readAndSync(task),
            completed: false,
            conflicted: true,
            operation: kind,
          };
        }
        throw error;
      }

      this.emit({ type: 'git:changed', taskId });
      return {
        status: await this.readAndSync(task),
        completed: true,
        conflicted: false,
        operation: null,
      };
    });
  }

  /**
   * Throws away pending changes for the given paths. The paths must currently be
   * reported as changed, so a stale click cannot wipe an unrelated file.
   *
   * `side` names the part that goes away: `unstaged` restores only the working
   * tree from the index, so a staged part of the same file survives; `staged`
   * and `both` drop the path back to HEAD. Untracked files have no index or HEAD
   * entry at all, so every side deletes them from disk — that works on a branch
   * without commits too, where a tracked file instead fails with `no_head`.
   *
   * An unmerged path is refused before any git command runs: `git restore` exits
   * 0 on a conflict and takes both sides with it, which is work the user has not
   * resolved yet. The refusal is all-or-nothing, like `path_not_changed`.
   */
  async discard(taskId: string, paths: string[], side: DiscardSide = 'both'): Promise<GitStatus> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    return this.mutations.run(cwd, async () => {
      // Uncapped on purpose: a path beyond `MAX_STATUS_FILES` must still be
      // discardable, and the answer below is a fresh, capped status.
      const status = await readStatus(cwd, { maxFiles: Infinity });
      const changed = new Map(status.files.map((file) => [file.path, file]));

      const tracked: string[] = [];
      const untracked: string[] = [];
      for (const filePath of paths) {
        assertInsideWorkspace(cwd, filePath);
        const file = changed.get(filePath);
        if (!file) {
          throw new NestError('path_not_changed', `${filePath} has no pending changes`);
        }
        if (file.conflict) {
          throw new NestError(
            'conflict_not_discardable',
            'Resolve the conflict before discarding this path',
          );
        }
        if (file.untracked) {
          untracked.push(filePath);
          continue;
        }
        // A rename is restored as a pair: the original name comes back from HEAD
        // while the new one leaves the index and the workspace. A copy only
        // removes the new file; its source was never changed.
        for (const target of expandChangedPaths([file], [filePath])) tracked.push(target);
      }

      await this.restoreChanges(cwd, tracked, untracked, side);

      this.emit({ type: 'git:changed', taskId });
      return readStatus(cwd);
    });
  }

  /**
   * Throws away every pending change of one side, reading the path list itself.
   * The status is read uncapped, so a change set beyond `MAX_STATUS_FILES` is
   * undone completely instead of only down to the panel's cap.
   *
   * Conflicted paths are never restored or cleaned: an unmerged file is work in
   * progress the user still has to resolve, so it is counted and left alone.
   */
  async discardAll(taskId: string, side: DiscardSide = 'both'): Promise<DiscardAllResult> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    return this.mutations.run(cwd, async () => {
      const status = await readStatus(cwd, { maxFiles: Infinity });
      const tracked: string[] = [];
      const untracked: string[] = [];
      let discarded = 0;
      let skippedConflicts = 0;

      for (const file of status.files) {
        if (file.conflict) {
          skippedConflicts += 1;
          continue;
        }
        const selected =
          side === 'unstaged'
            ? file.unstaged
            : side === 'staged'
              ? file.staged
              : file.staged || file.unstaged;
        if (!selected) continue;
        discarded += 1;
        if (file.untracked) {
          untracked.push(file.path);
          continue;
        }
        // A rename goes back as a pair, exactly as in `discard`.
        for (const target of expandChangedPaths([file], [file.path])) tracked.push(target);
      }

      await this.restoreChanges(cwd, tracked, untracked, side);
      this.emit({ type: 'git:changed', taskId });
      return { status: await readStatus(cwd), discarded, skippedConflicts };
    });
  }

  /**
   * The git commands that undo a classified change set: tracked paths go back to
   * the index (`unstaged`) or to HEAD (`staged`/`both`), untracked ones are
   * deleted from disk. The `no_head` refusal runs before the first command, so a
   * refused call leaves the index and the working tree untouched.
   */
  private async restoreChanges(
    cwd: string,
    tracked: readonly string[],
    untracked: readonly string[],
    side: DiscardSide,
  ): Promise<void> {
    if (tracked.length > 0) {
      if (side === 'unstaged') {
        // The index is the baseline: restoring from it needs no HEAD, keeps a
        // staged part of the file, and works on an unborn branch.
        for (const chunk of chunkPaths(tracked)) {
          await git(cwd, ['restore', '--worktree', '--', ...chunk]);
        }
      } else {
        if (!(await hasHead(cwd))) {
          throw new NestError(
            'no_head',
            'Nothing is committed yet, so tracked changes cannot be restored',
          );
        }
        for (const chunk of chunkPaths(tracked)) {
          await git(cwd, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...chunk]);
        }
      }
    }
    if (untracked.length > 0) {
      // `-d` also removes an untracked directory entry (`dir/`), which the
      // `normal` untracked-files mode reports instead of its files.
      for (const chunk of chunkPaths(untracked)) {
        await git(cwd, ['clean', '-f', '-d', '--', ...chunk]);
      }
    }
  }

  async discardChange(
    taskId: string,
    change: { path: string; expanded: boolean; hunk: DiffHunk; start: number },
  ): Promise<null> {
    this.assertNotRemoving(taskId);
    const cwd = this.tasks.get(taskId).workspacePath;
    const filePath = assertRevisionPath(change.path);
    assertInsideWorkspace(cwd, filePath);
    return this.mutations.run(cwd, async () => {
      const absolute = path.join(cwd, filePath);
      const info = await lstat(absolute).catch(() => null);
      if (!info?.isFile()) {
        throw new NestError(
          'change_not_discardable',
          'Only changes in existing files can be undone',
        );
      }
      const [root, resolved] = await Promise.all([realpath(cwd), realpath(absolute)]);
      assertInsideWorkspace(root, path.relative(root, resolved));

      const files = await this.readDiff(
        cwd,
        [
          '--literal-pathspecs',
          'diff',
          ...DIFF_ARGS,
          '--no-ext-diff',
          '--no-textconv',
          `--unified=${change.expanded ? FILE_DIFF_CONTEXT : 3}`,
          '--',
          filePath,
        ],
        false,
      );
      const file = files.find((entry) => entry.path === filePath);
      const hunk =
        file?.status === 'modified' && file.oldPath === file.path && !file.binary
          ? file.hunks.find((entry) => isDeepStrictEqual(entry, change.hunk))
          : undefined;
      if (!hunk) {
        throw new NestError(
          'stale_change',
          'This change no longer matches the working file. Refresh the diff and try again.',
        );
      }
      const input = buildChangePatch(
        filePath,
        keepWorktreeEndings(hunk, change.start),
        change.start,
      );
      if (input === null) {
        throw new NestError('change_not_discardable', 'This block cannot be undone on its own');
      }
      await git(
        cwd,
        [
          '-c',
          'apply.ignoreWhitespace=no',
          'apply',
          '--reverse',
          '--unidiff-zero',
          '--whitespace=nowarn',
          '-',
        ],
        { input },
      );
      this.emit({ type: 'git:changed', taskId });
      return null;
    });
  }

  async readDiffEdit(
    taskId: string,
    filePath: string,
    mode: DiffEditMode,
    oldPath?: string | null,
  ): Promise<DiffEditSnapshot> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const relative = assertRevisionPath(filePath);
    const normalizedOldPath = oldPath ? assertRevisionPath(oldPath) : null;
    if (normalizedOldPath) assertInsideWorkspace(cwd, normalizedOldPath);
    // The editability check resolves the base ref of `base` mode itself, once,
    // and hands it back so the snapshot compares against the same one.
    const baseRef = await this.assertDiffEditable(task, cwd, relative, mode, null, 'interactive');
    // Editable modes compare the worktree against the index or a base ref,
    // never against itself.
    const old = sidesFor({ mode, baseRef, staged: false }).old;
    if (old.kind === 'worktree') {
      throw new NestError('diff_edit_unavailable', 'The worktree is not a diff baseline.');
    }
    // The working file and its baseline are independent reads, so they run
    // together instead of one after the other.
    const [{ text, fileHash }, originalText] = await Promise.all([
      readDiffEditFile(cwd, relative),
      readOriginalDiffEditText(cwd, relative, old, normalizedOldPath, { priority: 'interactive' }),
    ]);
    return { text, originalText, fileHash };
  }

  async saveDiffEdit(
    taskId: string,
    edit: { path: string; mode: DiffEditMode; expectedHash: string; text: string },
  ): Promise<{ fileHash: string }> {
    this.assertNotRemoving(taskId);
    const task = this.tasks.get(taskId);
    const cwd = task.workspacePath;
    const relative = assertRevisionPath(edit.path);
    return this.mutations.run(cwd, async () => {
      await this.assertDiffEditable(task, cwd, relative, edit.mode);
      const saved = await saveDiffEditFile(cwd, relative, edit.expectedHash, edit.text);
      this.emit({ type: 'git:changed', taskId });
      return saved;
    });
  }

  /**
   * Refuses a file the diff editor cannot open, without the whole single-file
   * diff this used to read: an unmerged path has no editable side, and the
   * mode's own `git diff` answers whether a non-deleted working-tree side
   * exists at all. Returns the ref `base` mode compares against.
   *
   * `baseRef` is that ref when the caller already has it; a caller that does
   * not (a save) gets it resolved here.
   */
  private async assertDiffEditable(
    task: Task,
    cwd: string,
    filePath: string,
    mode: DiffEditMode,
    baseRef: string | null = null,
    priority: GitPriority = 'background',
  ): Promise<string | null> {
    // The conflict answer and the resolved ref are independent reads, so they
    // run together, and the side check follows the ref it needs. A broken base
    // ref is reported only after the conflict one, exactly as it was before,
    // because a conflicted path is what the user has to act on.
    const side = (
      mode === 'base' && baseRef === null
        ? this.resolveDiffBase(cwd, task)
        : Promise.resolve(baseRef)
    )
      .then(async (ref) => ({
        ref,
        editable: await editableSide(cwd, filePath, mode, ref, { priority }),
      }))
      .then(
        (checked) => ({ ...checked, error: undefined as unknown }),
        (error: unknown) => ({ ref: null, editable: false, error }),
      );
    const [unmerged, checked] = await Promise.all([
      hasUnmergedEntry(cwd, filePath, { priority }),
      side,
    ]);
    if (unmerged) {
      throw new NestError('diff_edit_conflict', 'Resolve this file in the conflict editor.');
    }
    if (checked.error) throw checked.error;
    if (!checked.editable) {
      throw new NestError(
        'diff_edit_unavailable',
        'This file is not editable in the current diff.',
      );
    }
    return checked.ref;
  }

  /**
   * Repository default base ref: `origin/HEAD`, then the well-known remote or
   * local default branch, then the first branch. The branch's own push upstream
   * is never a candidate.
   */
  private resolveRepoDefaultBase(
    local: GitBranch[],
    remote: GitBranch[],
    originHead: string | null,
  ): string | null {
    if (originHead) return originHead;

    const remoteDefault = remote.find(
      (branch) => branch.name === 'origin/main' || branch.name === 'origin/master',
    );
    if (remoteDefault) return remoteDefault.name;

    const localDefault = local.find((branch) => branch.name === 'main' || branch.name === 'master');
    if (localDefault) return localDefault.name;

    return local[0]?.name ?? remote[0]?.name ?? null;
  }
}

/** One textual side of a branch-diff file, plus how it has to be presented. */
interface BranchDiffSide {
  text: string;
  binary: boolean;
  tooLarge: boolean;
}

const EMPTY_BRANCH_SIDE: BranchDiffSide = { text: '', binary: false, tooLarge: false };

/** Default base ref stored on the project row, or null when it has none. */
function projectDefaultBaseRef(db: Db, projectId: string): string | null {
  const row = db.prepare('SELECT default_base_ref FROM projects WHERE id = ?').get(projectId) as
    { default_base_ref: string | null } | undefined;
  return row?.default_base_ref ?? null;
}

/** Common ancestor of `base` and HEAD; null when the histories are unrelated. */
async function readMergeBase(cwd: string, base: string): Promise<string | null> {
  const raw = await gitReadOrNull(cwd, ['merge-base', base, 'HEAD']);
  return raw?.trim() || null;
}

/** Maps a porcelain status entry onto the file status the branch diff shows. */
function branchDiffStatus(file: GitFile): DiffFileStatus {
  if (file.untracked || file.indexStatus === 'A') return 'added';
  if (file.indexStatus === 'D' || file.worktreeStatus === 'D') return 'deleted';
  if (file.indexStatus === 'R') return 'renamed';
  return 'modified';
}

/** Joins name-status entries with line counts and the uncommitted flag. */
function toBranchDiffFiles(
  entries: readonly NameStatusEntry[],
  stats: Numstat,
  dirty: ReadonlySet<string>,
): GitBranchDiffFile[] {
  return entries.map((entry) => {
    const stat = stats.get(entry.path);
    return {
      path: entry.path,
      oldPath: entry.oldPath,
      status: entry.status,
      additions: stat?.additions ?? null,
      deletions: stat?.deletions ?? null,
      // Numstat reports dashes instead of counters for a binary file.
      binary: stat !== undefined && stat.additions === null,
      uncommitted: dirty.has(entry.path) || (entry.oldPath !== null && dirty.has(entry.oldPath)),
    };
  });
}

/** Name-status and numstat of a revision range, with nothing uncommitted. */
async function readBranchDiffEntries(cwd: string, range: string[]): Promise<GitBranchDiffFile[]> {
  const options = { timeout: gitReadTimeoutMs() };
  const [numstatRaw, nameStatusRaw] = await Promise.all([
    gitRead(
      cwd,
      ['diff', '--numstat', '-z', '-M', '--no-color', ...EOL_INSENSITIVE, ...range],
      options,
    ),
    gitRead(cwd, ['diff', '--name-status', '-z', '-M', '--no-color', ...range], options),
  ]);
  return toBranchDiffFiles(
    parseNameStatus(nameStatusRaw.stdout),
    parseNumstat(numstatRaw.stdout),
    new Set(),
  );
}

/**
 * NUL sniff of a file on disk: the same rule git uses to call a file binary.
 * An unreadable path is not binary, it simply has nothing to count.
 */
async function isBinaryOnDisk(absolutePath: string): Promise<boolean> {
  const handle = await open(absolutePath, 'r').catch(() => null);
  if (handle === null) return false;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return false;
    const head = await readFully(handle, Math.min(info.size, BINARY_CHECK_BYTES), 0);
    return head.includes(0);
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Line count of a working-tree file: its whole content is added lines. */
async function readDiskBranchFile(
  cwd: string,
  filePath: string,
  countAllowed: boolean,
): Promise<{ additions: number | null; deletions: number | null; binary: boolean }> {
  const absolute = path.join(cwd, filePath);
  if (await isBinaryOnDisk(absolute)) return { additions: null, deletions: null, binary: true };
  if (!countAllowed) return { additions: null, deletions: null, binary: false };
  const counted = await countLines(absolute);
  if (!counted) return { additions: null, deletions: null, binary: false };
  return { additions: counted.additions, deletions: 0, binary: false };
}

/**
 * Unborn repository: no commit exists, so every entry of the status is the
 * change set and the working tree is the only text there is.
 */
async function branchDiffStatusFiles(
  cwd: string,
  statusFiles: readonly GitFile[],
): Promise<GitBranchDiffFile[]> {
  const files: GitBranchDiffFile[] = [];
  const untracked: string[] = [];
  let budget = MAX_COUNTED_UNTRACKED;

  for (const file of statusFiles) {
    if (!file.staged && !file.unstaged && !file.untracked) continue;
    if (isUntrackedDir(file)) {
      await addListed(cwd, file.path, untracked);
      continue;
    }
    if (file.untracked) {
      untracked.push(file.path);
      continue;
    }
    const stats = await readDiskBranchFile(cwd, file.path, budget > 0);
    if (budget > 0) budget -= 1;
    files.push({
      path: file.path,
      oldPath: file.oldPath,
      status: branchDiffStatus(file),
      additions: stats.additions,
      deletions: stats.deletions,
      binary: stats.binary,
      uncommitted: true,
    });
  }

  for (const target of untracked) {
    const stats = await readDiskBranchFile(cwd, target, budget > 0);
    if (budget > 0) budget -= 1;
    files.push({
      path: target,
      oldPath: null,
      status: 'added',
      additions: stats.additions,
      deletions: stats.deletions,
      binary: stats.binary,
      uncommitted: true,
    });
  }

  return files;
}

/**
 * Untracked files are missing from `git diff`, so the working mode adds them
 * from the status: a new file has no old side and counts its lines like the
 * status panel does.
 */
async function appendBranchDiffUntracked(
  cwd: string,
  files: GitBranchDiffFile[],
  statusFiles: readonly GitFile[],
): Promise<void> {
  const present = new Set(files.map((file) => file.path));
  const untracked: string[] = [];
  for (const file of statusFiles) {
    if (!file.untracked) continue;
    if (isUntrackedDir(file)) {
      await addListed(cwd, file.path, untracked);
      continue;
    }
    untracked.push(file.path);
  }

  let budget = MAX_COUNTED_UNTRACKED;
  for (const target of untracked) {
    if (present.has(target)) continue;
    present.add(target);
    const stats = await readDiskBranchFile(cwd, target, budget > 0);
    if (budget > 0) budget -= 1;
    files.push({
      path: target,
      oldPath: null,
      status: 'added',
      additions: stats.additions,
      deletions: stats.deletions,
      binary: stats.binary,
      uncommitted: true,
    });
  }
}

/** What the remote status of a base needs to know about the branches of the workspace. */
interface BaseRemoteContext {
  current: string | null;
  local: ReadonlyArray<{ name: string; upstream: string | null }>;
  remote: ReadonlyArray<{ name: string }>;
}

/**
 * How the local base branch relates to its remote-tracking ref, read from the
 * refs on disk. Remote refs, hashes and the current branch's own push upstream
 * have no answer here and return null.
 */
async function readBaseRemoteStatus(
  cwd: string,
  base: string,
  branches: BaseRemoteContext,
): Promise<BranchDiffRemoteStatus | null> {
  if (base === branches.current) return null;
  const local = branches.local.find((branch) => branch.name === base);
  if (!local) return null;
  const fallback = `origin/${base}`;
  const hasFallback = branches.remote.some((branch) => branch.name === fallback);
  const remoteRef = local.upstream ?? (hasFallback ? fallback : null);
  if (!remoteRef) return null;
  // A ref the fresh list has is there; anything else (a removed upstream, a
  // local upstream) still has to be asked for.
  const listed = branches.remote.some((branch) => branch.name === remoteRef);
  if (!listed && !(await revisionExists(cwd, remoteRef))) {
    return { remoteRef, remoteAhead: 0, remoteBehind: 0, gone: true };
  }
  const { stdout } = await gitRead(
    cwd,
    ['rev-list', '--left-right', '--count', `${base}...${remoteRef}`],
    { timeout: gitReadTimeoutMs() },
  );
  const [remoteBehindRaw, remoteAheadRaw] = stdout.trim().split(/\s+/);
  return {
    remoteRef,
    remoteAhead: Number(remoteAheadRaw ?? 0),
    remoteBehind: Number(remoteBehindRaw ?? 0),
    gone: false,
  };
}

/** Status of one path inside a revision range; a path without a record is new. */
async function readBranchDiffFileStatus(
  cwd: string,
  range: string[],
  filePath: string,
  oldPath: string | null,
): Promise<{ status: DiffFileStatus; oldPath: string | null }> {
  const targets = oldPath && oldPath !== filePath ? [filePath, oldPath] : [filePath];
  const { stdout } = await gitRead(cwd, [
    'diff',
    '--name-status',
    '-z',
    '-M',
    '--no-color',
    ...range,
    '--',
    ...targets,
  ]);
  const entries = parseNameStatus(stdout);
  const entry = entries.find((candidate) => candidate.path === filePath) ?? entries[0];
  if (!entry) return { status: 'added', oldPath };
  return { status: entry.status, oldPath: entry.oldPath ?? oldPath };
}

/** Decides whether blob or file bytes are text the editor can show. */
function branchDiffSideFromBytes(bytes: Buffer): BranchDiffSide {
  if (bytes.includes(0)) return { text: '', binary: true, tooLarge: false };
  try {
    return { text: decodeUtf8Normalized(bytes).text, binary: false, tooLarge: false };
  } catch {
    // Not decodable UTF-8: nothing textual to show, treated like a binary file.
    return { text: '', binary: true, tooLarge: false };
  }
}

/** Old side of a branch-diff file: a blob of a revision, empty when absent. */
async function readBranchDiffBlob(cwd: string, spec: string): Promise<BranchDiffSide> {
  const bytes = await showBlob(cwd, spec);
  if (bytes === null) return EMPTY_BRANCH_SIDE;
  if (bytes.length > MAX_DIFF_EDIT_BYTES) return { text: '', binary: false, tooLarge: true };
  return branchDiffSideFromBytes(bytes);
}

/** New side of a branch-diff file: the working-tree file, or nothing if gone. */
async function readBranchDiffWorktreeSide(cwd: string, filePath: string): Promise<BranchDiffSide> {
  const absolute = await resolveInsideWorkspace(cwd, filePath);
  const info = await lstat(absolute).catch(() => null);
  // A deleted file or a non-regular path has no new side to show.
  if (!info?.isFile()) return EMPTY_BRANCH_SIDE;
  if (info.size > MAX_DIFF_EDIT_BYTES) return { text: '', binary: false, tooLarge: true };
  const bytes = await readFile(absolute).catch(() => null);
  if (bytes === null) return EMPTY_BRANCH_SIDE;
  return branchDiffSideFromBytes(bytes);
}

/**
 * Matches of untracked files, which `git diff` never carries. Returns true when
 * the match cap was reached, so the caller reports the list truncated.
 */
async function collectUntrackedSearchMatches(
  cwd: string,
  needle: string,
  matches: GitBranchDiffSearchMatch[],
): Promise<boolean> {
  const { status } = await readStatusResult(cwd, { maxFiles: Infinity });
  const targets: string[] = [];
  for (const file of status.files) {
    if (!file.untracked) continue;
    if (isUntrackedDir(file)) {
      await addListed(cwd, file.path, targets);
      continue;
    }
    targets.push(file.path);
  }

  for (const target of targets) {
    const buffer = await readUntrackedTextBuffer(path.join(cwd, target));
    if (buffer === null) continue;
    const lines = buffer.toString('utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const text = lines[index] ?? '';
      if (!text.toLowerCase().includes(needle)) continue;
      if (matches.length >= MAX_BRANCH_DIFF_SEARCH_MATCHES) return true;
      matches.push({ path: target, line: index + 1, text });
    }
  }
  return false;
}

function toPublicBranch(record: BranchRecord): GitBranch {
  const { refname: _refname, ...branch } = record;
  return branch;
}

/**
 * The sides each mode compares, stated once so the panel and the tests agree
 * with what the git command actually asked for.
 */
function descriptorFor(mode: DiffMode, baseRef: string | null): DiffDescriptor {
  switch (mode) {
    case 'staged':
      return { mode, baseRef: null, workspaceIncludesIndex: false, anchorSide: 'index' };
    case 'base':
      // `git diff <base>` reads the working tree with the index applied.
      return { mode, baseRef, workspaceIncludesIndex: true, anchorSide: 'worktree' };
    case 'both':
      // Each file carries its own side, hence the per-file anchor.
      return { mode, baseRef: null, workspaceIncludesIndex: false, anchorSide: 'mixed' };
    case 'unstaged':
      return { mode, baseRef: null, workspaceIncludesIndex: false, anchorSide: 'worktree' };
  }
}

/**
 * Whether a path still differs when a trailing CR counts: an EOL-insensitive
 * patch leaves no entry for a file whose only change is its line endings.
 */
async function pathDiffersBytewise(
  cwd: string,
  sideArgs: string[],
  filePath: string,
): Promise<boolean> {
  const raw = await gitReadOrNull(cwd, ['diff', '--name-only', '-z', ...sideArgs, '--', filePath]);
  return raw !== null && raw.split('\0').includes(filePath);
}

/** Records of a NUL-terminated git listing. */
function countNulRecords(raw: string): number {
  return raw.split('\0').filter(Boolean).length;
}

/**
 * Diff entries of a change set. A file staged and unstaged at once is one entry
 * per side, so `both` adds both counts.
 */
function wholeDiffFileCount(mode: DiffMode, counts: StatusCounts): number {
  if (mode === 'staged') return counts.staged;
  if (mode === 'unstaged') return counts.unstaged;
  return counts.staged + counts.unstaged;
}

/**
 * Exact number of diff entries a whole-tree diff would produce, read without a
 * single line of patch text.
 *
 * The staged set is asked from git itself (`git diff --cached --name-only`), so
 * a status capped at `MAX_STATUS_FILES` can never make it wrong. The worktree
 * modes use the counts of the uncapped parse, and `base` adds the untracked
 * entries to the tracked range. An untracked directory entry stands for the
 * files inside it, so the `base` count is a lower bound there; `appendUntracked`
 * expands at most `MAX_UNTRACKED_FILES` of them anyway.
 */
async function countWholeTreeDiff(
  cwd: string,
  mode: DiffMode,
  baseRef: string | null,
  loadStatus: () => Promise<StatusRead>,
): Promise<number> {
  if (mode === 'staged') {
    const { stdout } = await gitRead(cwd, ['diff', '--cached', '--name-only', '-z']);
    return countNulRecords(stdout);
  }
  const { counts } = await loadStatus();
  if (mode === 'base') {
    const { stdout } = await gitRead(cwd, ['diff', '--name-only', '-z', baseRef ?? 'HEAD']);
    return countNulRecords(stdout) + counts.untracked;
  }
  return wholeDiffFileCount(mode, counts);
}

/** Files by path; the same path appears at most once per side. */
function sortDiffFiles(files: DiffFile[]): DiffFile[] {
  return files.sort((a, b) => comparePaths(a.path, b.path) || Number(a.staged) - Number(b.staged));
}

/**
 * Untracked files are missing from `git diff`, so they are built from disk. The
 * caller passes the status it already read for the size guard, so one diff does
 * not run `git status` twice. Returns the paths it built.
 */
async function appendUntracked(
  cwd: string,
  files: DiffFile[],
  status: GitStatus,
): Promise<string[]> {
  const targets: string[] = [];

  for (const file of status.files) {
    if (!file.untracked || targets.length >= MAX_UNTRACKED_FILES) continue;
    if (isUntrackedDir(file)) {
      // A new directory arrives as one `dir/` entry; its files are what the
      // diff shows, so they are listed from git rather than from the status.
      await addListed(cwd, file.path, targets);
      continue;
    }
    targets.push(file.path);
  }

  return buildUntrackedEntries(cwd, files, targets);
}

/**
 * Untracked entries of a single-file diff, listed from git for that one path.
 *
 * A file the diff already reports on a live unstaged side is tracked, and
 * nothing untracked can share its path, so the listing is skipped. A deleted
 * entry is not a live side — a path removed from the index but still on disk
 * (`git rm --cached`) is untracked as well — and a directory pathspec
 * (`dir with space/`) is never a file entry of its own, so its untracked
 * children are always listed.
 */
async function appendUntrackedAt(
  cwd: string,
  files: DiffFile[],
  filePath: string,
): Promise<string[]> {
  const live = files.some(
    (entry) => entry.path === filePath && !entry.staged && entry.status !== 'deleted',
  );
  if (live && !filePath.endsWith('/')) return [];
  const targets: string[] = [];
  await addListed(cwd, filePath, targets);
  // A directory pathspec already carries the tracked entries inside it, so a
  // listed path the diff reports on a live unstaged side is never added twice.
  const present = new Set(
    files.filter((entry) => !entry.staged && entry.status !== 'deleted').map((entry) => entry.path),
  );
  return buildUntrackedEntries(
    cwd,
    files,
    targets.filter((target) => !present.has(target)),
  );
}

/** Appends `git ls-files --others` results for `prefix`, up to the shared cap. */
async function addListed(cwd: string, prefix: string, targets: string[]): Promise<void> {
  if (targets.length >= MAX_UNTRACKED_FILES) return;
  for (const entry of await listUntrackedFiles(cwd, prefix)) {
    if (targets.length >= MAX_UNTRACKED_FILES) return;
    targets.push(entry);
  }
}

/**
 * Untracked entries of a pathspec diff, listed from git for exactly those paths.
 *
 * A whole-repository status answers with every untracked file of the workspace,
 * and each of them is then read from disk to build its patch. A diff over the
 * handful of files that carry review notes must not pay for the whole tree, so
 * the pathspecs are listed instead — in chunks, because a long command line is
 * a Windows limit.
 */
async function appendUntrackedPaths(
  cwd: string,
  files: DiffFile[],
  paths: readonly string[],
): Promise<string[]> {
  // A directory pathspec already carries the tracked entries inside it, so a
  // listed path the diff reports on a live unstaged side is never added twice.
  const present = new Set(
    files.filter((entry) => !entry.staged && entry.status !== 'deleted').map((entry) => entry.path),
  );
  const targets: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < paths.length; index += LS_FILES_PATHS_PER_CALL) {
    if (targets.length >= MAX_UNTRACKED_FILES) break;
    const chunk = paths.slice(index, index + LS_FILES_PATHS_PER_CALL);
    for (const entry of await listUntrackedPaths(cwd, chunk)) {
      if (targets.length >= MAX_UNTRACKED_FILES) break;
      // Two pathspecs can name the same file; its synthetic entry is built once.
      if (seen.has(entry) || present.has(entry)) continue;
      seen.add(entry);
      targets.push(entry);
    }
  }
  return buildUntrackedEntries(cwd, files, targets);
}

/** Builds the synthetic entries of `targets`, skipping files the diff cannot show. */
async function buildUntrackedEntries(
  cwd: string,
  files: DiffFile[],
  targets: readonly string[],
): Promise<string[]> {
  const built: string[] = [];
  for (const target of targets) {
    const synthetic = await buildUntrackedFile(cwd, target);
    if (!synthetic) continue;
    files.push(synthetic);
    built.push(target);
  }
  return built;
}

/** `normal` untracked-files mode reports a whole new tree as one `dir/` entry. */
function isUntrackedDir(file: GitFile): boolean {
  return file.untracked && (file.untrackedDir === true || file.path.endsWith('/'));
}

/** Files `git ls-files --others` reports under an untracked path. */
async function listUntrackedFiles(
  cwd: string,
  prefix: string,
  options: GitOptions = {},
): Promise<string[]> {
  return listUntrackedPaths(cwd, [prefix], options);
}

/** Files `git ls-files --others` reports for a set of pathspecs, in one call. */
async function listUntrackedPaths(
  cwd: string,
  paths: readonly string[],
  options: GitOptions = {},
): Promise<string[]> {
  const { stdout } = await gitRead(
    cwd,
    ['ls-files', '-z', '--others', '--exclude-standard', '--', ...paths],
    options,
  );
  return stdout.split('\0').filter(Boolean);
}

function combineOutput(result: { stdout: string; stderr: string }): string {
  return [result.stdout, result.stderr]
    .map((value) => value.trim())
    .filter(Boolean)
    .join('\n');
}

async function revisionExists(cwd: string, revision: string): Promise<boolean> {
  return Boolean(await gitReadOrNull(cwd, ['rev-parse', '--verify', '-q', revision]));
}

/**
 * The checkout that already holds a local branch, or null when no worktree has
 * it. `%(worktreepath)` needs Git 2.23: an older Git rejects the atom, and the
 * answer stays null, so the deletion falls back to git's own refusal instead of
 * guessing that the branch is free.
 */
async function branchWorktreePath(cwd: string, name: string): Promise<string | null> {
  const raw = await gitReadOrNull(cwd, [
    'for-each-ref',
    '--format=%(worktreepath)',
    `refs/heads/${name}`,
  ]);
  const trimmed = raw?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

/** The commit HEAD resolves to, or null in an unborn repository. */
async function resolveHead(cwd: string): Promise<string | null> {
  const raw = await gitReadOrNull(cwd, ['rev-parse', '--verify', '-q', 'HEAD']);
  const hash = raw?.trim() ?? '';
  return hash === '' ? null : hash;
}

/**
 * A checkout that moves HEAD over a revision rewrites the working tree, so it
 * refuses a tree with pending changes and an operation that is halfway done.
 */
async function assertSwitchReady(cwd: string): Promise<void> {
  const operation = await detectOperation(cwd);
  if (operation.operation !== 'other') {
    throw new NestError(
      'operation_in_progress',
      `A ${operation.operation} is in progress; finish or abort it before switching`,
    );
  }
  const status = await readStatus(cwd);
  if (status.files.length > 0) {
    throw new NestError(
      'dirty_worktree',
      'The working tree has uncommitted changes; commit or discard them before switching',
    );
  }
}

async function hasHead(cwd: string): Promise<boolean> {
  return revisionExists(cwd, 'HEAD');
}

/** True when the index holds changes against HEAD, or the first commit. */
async function indexHasChanges(cwd: string): Promise<boolean> {
  const { stdout } = await gitRead(cwd, ['diff', '--cached', '--name-only', '-z']);
  return stdout.replace(/\0/g, '').trim().length > 0;
}

/**
 * Un-staging has no single command that works everywhere. `git restore
 * --staged` needs a resolvable HEAD, and on an unborn branch older git also
 * refuses `git reset HEAD --`. There is no baseline to restore from in that
 * case: the entry only exists in the index, so `git rm --cached` drops it and
 * keeps the file in the worktree, where status reports it as untracked.
 * Renames arrive as both halves (see `expandChangedPaths`), so the batch drops
 * the staged addition and the staged deletion together.
 */
async function unstageTargets(cwd: string, targets: string[]): Promise<void> {
  const cachedOnly = ['rm', '--cached', '-r', '--quiet', '--', ...targets];
  const restore = ['restore', '--staged', '--', ...targets];
  const reset = ['reset', 'HEAD', '--', ...targets];
  // With a commit there is a baseline to restore from; without one the entry
  // only lives in the index, so removing it from the index is the whole job.
  const commands: string[][] = (await hasHead(cwd))
    ? [restore, reset, cachedOnly]
    : [cachedOnly, reset, restore];
  let last: NestError | null = null;
  for (const args of commands) {
    try {
      await git(cwd, args);
      return;
    } catch (error) {
      last =
        error instanceof NestError
          ? error
          : new NestError('git_failed', `git ${args.join(' ')} failed`);
    }
  }
  throw last ?? new NestError('git_failed', 'Unstaging failed');
}

/**
 * The commit of a hash. A repository without any commit cannot name one, and a
 * missing or ambiguous hash is reported before any diff command runs.
 */
async function readCommit(cwd: string, hash: string): Promise<GitCommit> {
  const ref = assertRef(hash, 'commit');
  if (!(await hasHead(cwd))) throw new NestError('commit_missing', `Commit ${hash} was not found`);
  await assertRevision(cwd, ref, 'commit');

  const metaRaw = await gitRead(
    cwd,
    ['log', '-1', '--no-color', `--format=${LOG_FORMAT}`, ref, '--'],
    {
      timeout: gitReadTimeoutMs(),
    },
  );
  const commit = parseLog(metaRaw.stdout)[0];
  if (!commit) throw new NestError('commit_missing', `Commit ${hash} was not found`);
  return commit;
}

/**
 * What a commit is compared with: its first parent, or the empty tree when it
 * is a root commit and has none.
 */
function commitDiffRange(commit: GitCommit): [string, string] {
  return [commit.parents[0] ?? EMPTY_TREE, commit.hash];
}

/** Validated paths of a single-file commit diff; both sides of a rename stay. */
function commitDiffPaths(request: CommitDiffRequest): string[] {
  const paths: string[] = [];
  if (request.path) paths.push(assertRevisionPath(request.path));
  if (request.oldPath) {
    const oldPath = assertRevisionPath(request.oldPath);
    if (!paths.includes(oldPath)) paths.push(oldPath);
  }
  return paths;
}

async function assertRevision(cwd: string, revision: string, label = 'ref'): Promise<void> {
  if (!(await revisionExists(cwd, revision))) {
    throw new NestError('ref_missing', `Unknown ${label}: ${revision}`);
  }
}

/**
 * Paths whose index entries are unmerged, read with `ls-files -u -z` instead of
 * a status. The operation check runs on every panel refresh, and a full status
 * over 61,000 files for a two-line answer is wasted work.
 *
 * An unmerged path is listed once per stage (1 base, 2 current, 3 incoming), so
 * the records are deduplicated by path. An unborn repository or an empty index
 * answers with empty stdout.
 */
async function readUnmergedPaths(cwd: string): Promise<string[]> {
  const { stdout } = await gitRead(cwd, ['ls-files', '-u', '-z']);
  const paths = new Set<string>();
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    // `<mode> <oid> <stage>\t<path>`: the path is what follows the first tab,
    // because a name may itself contain spaces.
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    paths.add(record.slice(tab + 1));
  }
  return [...paths].sort(comparePaths);
}

/** What is in progress, the paths it left unmerged and which of them are resolved on disk. */
async function readOperationState(cwd: string): Promise<GitOperationState> {
  const [info, conflicts] = await Promise.all([detectOperation(cwd), readUnmergedPaths(cwd)]);
  const markers = conflicts.length > 0 ? await summarizeConflictMarkers(cwd, conflicts) : null;
  const resolved = conflicts.filter(
    (filePath) => markers?.get(filePath)?.markersCleared === true,
  );
  return {
    operation: info.operation === 'other' ? null : info.operation,
    conflicts,
    resolved,
  };
}

/**
 * The state a series needs before its first commit: the HEAD and the branch the
 * caller saw, a clean working tree, and no merge, rebase, cherry-pick or revert
 * halfway done. An operation of its own would be concatenated onto an unfinished
 * series, and a dirty tree would mix unrelated edits into the replayed patches.
 */
async function assertSequenceReady(
  cwd: string,
  options: SequenceOptions,
): Promise<string | null | undefined> {
  let branch: string | null | undefined;
  if (options.expectedHead !== undefined) {
    const head = await resolveHead(cwd);
    if (head !== options.expectedHead) {
      throw new NestError(
        'stale_head',
        'HEAD moved since the history was read; refresh and pick the commits again',
      );
    }
  }
  if (options.expectedBranch !== undefined) {
    branch = await gitReadOrNull(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
    if (branch !== options.expectedBranch) {
      throw new NestError(
        'stale_head',
        'The branch changed since the history was read; refresh and pick the commits again',
      );
    }
  }
  await assertSwitchReady(cwd);
  // `undefined` means the branch was never read, so a caller that needs it
  // still has to ask; `null` is a detached HEAD and stays a real answer.
  return branch;
}

/**
 * The commits of a series, with merges refused: replaying one patch is not what
 * a merge commit means, so v1 says so instead of guessing a parent.
 */
async function readSeries(cwd: string, hashes: readonly string[]): Promise<GitCommit[]> {
  const commits: GitCommit[] = [];
  const seen = new Set<string>();
  for (const hash of hashes) {
    const commit = await readCommit(cwd, hash);
    if (seen.has(commit.hash)) continue;
    if (commit.parents.length > 1) {
      throw new NestError('merge_commit_unsupported', 'Merge commits are not supported in v1');
    }
    seen.add(commit.hash);
    commits.push(commit);
  }
  return commits;
}

/**
 * The series in the order git replays it, read from the real graph rather than
 * from the order of the clicks. `git merge-base --independent` answers one whole
 * layer at a time: the commits of a set that are not an ancestor of another one,
 * which is the newest layer. Peeling every layer and reversing the list for a
 * cherry-pick gives ancestors before descendants, while a revert keeps the
 * layers as they come (descendants first).
 *
 * Inside a layer the caller's order is kept, so unrelated commits — and a
 * series whose commits are not adjacent, where the graph links two of them only
 * through commits nobody selected — stay in the deterministic order the caller
 * showed and its reverse.
 */
async function orderCommitSeries(
  cwd: string,
  commits: readonly GitCommit[],
  kind: SequenceKind,
): Promise<string[]> {
  let remaining = commits.map((commit) => commit.hash);
  const layered: string[] = [];
  while (remaining.length > 0) {
    const { stdout } = await git(cwd, ['merge-base', '--independent', ...remaining]);
    const layer = new Set(
      stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    );
    const peeled = remaining.filter((hash) => layer.has(hash));
    // Defensive: a hash git does not hand back would otherwise loop forever.
    if (peeled.length === 0) break;
    layered.push(...peeled);
    remaining = remaining.filter((hash) => !layer.has(hash));
  }
  return kind === 'cherry-pick' ? layered.reverse() : layered;
}

/** Which history `git log` walks: never `--all`, which also picks up `refs/stash`. */
function logRootArguments(ref: string | null, scope: LogRequest['scope']): string[] {
  if (ref) return ['--topo-order', ref];
  if (scope === 'all') return ['--topo-order', '--branches', '--remotes', '--tags'];
  if (scope === 'branches') return ['--topo-order', '--branches', '--tags'];
  return ['HEAD'];
}

/**
 * A path inside a revision (`<rev>:<path>`): relative, no empty segment and no
 * `..`, so the expression can never name an object outside the tree.
 */
function assertRevisionPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const invalid =
    normalized.length === 0 ||
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(normalized) ||
    normalized.split('/').some((segment) => segment === '' || segment === '.' || segment === '..');
  if (invalid) throw new NestError('invalid_path', `Invalid file path: ${filePath}`);
  return normalized;
}

/**
 * `git log` filters by message or by author, never by either, so `search` is a
 * case-insensitive substring of the subject or body, of the author name or
 * email, or a prefix of the commit hash.
 */
function matchesLogSearch(commit: GitCommit, query: string): boolean {
  const needle = query.toLowerCase();
  return (
    commit.hash.toLowerCase().startsWith(needle) ||
    commit.subject.toLowerCase().includes(needle) ||
    commit.body.toLowerCase().includes(needle) ||
    commit.authorName.toLowerCase().includes(needle) ||
    commit.authorEmail.toLowerCase().includes(needle)
  );
}

/**
 * `%(worktreepath)` exists since Git 2.23; older versions reject the whole
 * format, so a failed read is retried without the atom. The branch list keeps
 * working and only the worktree ownership stays unknown.
 */
async function readBranchRefs(cwd: string): Promise<GitResult> {
  const format = `--format=${BRANCH_FORMAT}`;
  try {
    return await gitRead(cwd, ['for-each-ref', format, 'refs/heads', 'refs/remotes'], {
      timeout: gitReadTimeoutMs(),
    });
  } catch (error) {
    try {
      return await gitRead(
        cwd,
        ['for-each-ref', `--format=${BRANCH_FORMAT_LEGACY}`, 'refs/heads', 'refs/remotes'],
        { timeout: gitReadTimeoutMs() },
      );
    } catch {
      // Both reads failed, so the first one's failure is the real reason.
      throw error;
    }
  }
}

function parseRemotes(raw: string): GitRemote[] {
  const remotes = new Map<string, GitRemote>();
  for (const line of raw.split('\n')) {
    const match = /^(\S+)\t(.+?) \((fetch|push)\)$/.exec(line.trim());
    if (!match) continue;
    const name = match[1] ?? '';
    const url = match[2] ?? '';
    const kind = match[3];
    if (!name) continue;
    const entry = remotes.get(name) ?? { name, fetchUrl: '', pushUrl: '' };
    if (kind === 'fetch') entry.fetchUrl = url;
    else entry.pushUrl = url;
    remotes.set(name, entry);
  }
  return [...remotes.values()];
}

/** The renderer may only name files inside the task workspace, never `..`. */
function assertInsideWorkspace(workspacePath: string, filePath: string): void {
  const root = path.resolve(workspacePath);
  const target = path.resolve(root, filePath);
  if (path.isAbsolute(filePath) || (target !== root && !target.startsWith(`${root}${path.sep}`))) {
    throw new NestError('invalid_path', `Path is outside the workspace: ${filePath}`);
  }
}

function assertPathsInside(workspacePath: string, paths: string[]): void {
  for (const filePath of paths) assertInsideWorkspace(workspacePath, filePath);
}

/**
 * Splits paths into batches that fit one `argv`. Windows caps a whole command
 * line at 32KB (`CreateProcess`), so a pathspec batch over thousands of files
 * would otherwise fail with ENAMETOOLONG before git ever starts. One path
 * always fits into a chunk, even when it alone exceeds the budget.
 */
export function chunkPaths(paths: readonly string[], maxBytes = 16_000): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let used = 0;
  for (const filePath of paths) {
    // One byte for the NUL separator plus the quoting a long argv adds.
    const cost = Buffer.byteLength(filePath, 'utf8') + 1;
    if (current.length > 0 && used + cost > maxBytes) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push(filePath);
    used += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Expands the requested paths with the source side of a rename. Callers only
 * know the new path from the panel, but git needs both halves to undo or
 * unstage the change. A copy keeps its source untouched, so only its new path
 * is returned.
 */
function expandChangedPaths(files: readonly GitFile[], paths: readonly string[]): string[] {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const targets: string[] = [];
  for (const filePath of paths) {
    targets.push(filePath);
    const file = byPath.get(filePath);
    if (file?.oldPath && !file.copied && !targets.includes(file.oldPath)) {
      targets.push(file.oldPath);
    }
  }
  return targets;
}

/** Remote that carries the branch: the upstream's when it has one, else origin. */
function pushRemote(remotes: readonly string[], upstream: string | null): string {
  const fromUpstream = upstream?.split('/')[0];
  if (fromUpstream && remotes.includes(fromUpstream)) return fromUpstream;
  return remotes.includes('origin') ? 'origin' : (remotes[0] ?? 'origin');
}

export interface ReadStatusOptions {
  /**
   * Cap for `files`. `Infinity` reads the whole change set, which an internal
   * lookup needs: a mutation on a path beyond the cap must still find it.
   */
  maxFiles?: number;
}

/**
 * The entries a capped status keeps, without sorting the whole change set: all
 * conflicts, then the `maxFiles` smallest paths of the rest. A repository with
 * tens of thousands of changed files pays O(n log k) instead of a full sort.
 */
export function selectStatusFiles<T extends { path: string; conflict: boolean }>(
  files: readonly T[],
  maxFiles: number = MAX_STATUS_FILES,
): { files: T[]; truncated: boolean } {
  const truncated = files.length > maxFiles;
  const conflicts: T[] = [];
  const rest: T[] = [];
  for (const file of files) {
    if (file.conflict) conflicts.push(file);
    else rest.push(file);
  }
  conflicts.sort((a, b) => comparePaths(a.path, b.path));
  const room = Math.max(maxFiles - conflicts.length, 0);
  if (room === 0) return { files: conflicts, truncated };
  if (rest.length <= room) {
    rest.sort((a, b) => comparePaths(a.path, b.path));
    return { files: [...conflicts, ...rest], truncated };
  }
  return { files: [...conflicts, ...smallestByPath(rest, room)], truncated };
}

/** Max-heap order: the root holds the largest path of the kept entries. */
function pathOrder<T extends { path: string }>(left: T, right: T): number {
  return comparePaths(left.path, right.path);
}

function siftUp<T>(heap: T[], index: number, compare: (a: T, b: T) => number): void {
  let child = index;
  while (child > 0) {
    const parent = (child - 1) >> 1;
    const parentItem = heap[parent];
    const childItem = heap[child];
    if (parentItem === undefined || childItem === undefined) return;
    if (compare(parentItem, childItem) >= 0) return;
    heap[parent] = childItem;
    heap[child] = parentItem;
    child = parent;
  }
}

function siftDown<T>(heap: T[], index: number, compare: (a: T, b: T) => number): void {
  let current = index;
  for (;;) {
    const item = heap[current];
    if (item === undefined) return;
    let largest = current;
    let largestItem = item;
    for (const child of [current * 2 + 1, current * 2 + 2]) {
      const candidate = heap[child];
      if (candidate === undefined) continue;
      if (compare(candidate, largestItem) <= 0) continue;
      largest = child;
      largestItem = candidate;
    }
    if (largest === current) return;
    heap[current] = largestItem;
    heap[largest] = item;
    current = largest;
  }
}

/** The `count` smallest entries by path, sorted ascending. */
function smallestByPath<T extends { path: string }>(entries: readonly T[], count: number): T[] {
  const heap: T[] = [];
  for (const entry of entries) {
    if (heap.length < count) {
      heap.push(entry);
      siftUp(heap, heap.length - 1, pathOrder);
      continue;
    }
    const root = heap[0];
    if (root === undefined || pathOrder(entry, root) >= 0) continue;
    heap[0] = entry;
    siftDown(heap, 0, pathOrder);
  }
  return heap.sort(pathOrder);
}

/**
 * Caps a status list. Conflicts stay first and are never dropped: they are the
 * entries a user has to act on, and the ones a truncated panel must not hide.
 * Everything else keeps its sorted order behind them.
 */
export function capStatusFiles(
  files: GitFile[],
  maxFiles: number = MAX_STATUS_FILES,
): { files: GitFile[]; truncated: boolean } {
  return selectStatusFiles(files, maxFiles);
}

/** Entries of a change set per side, counted before the list is capped. */
interface StatusCounts {
  staged: number;
  unstaged: number;
  untracked: number;
}

/** A status plus the counts of the change set it was capped from. */
interface StatusRead {
  status: GitStatus;
  counts: StatusCounts;
}

function countStatusEntries(files: readonly StatusFile[]): StatusCounts {
  const counts: StatusCounts = { staged: 0, unstaged: 0, untracked: 0 };
  for (const file of files) {
    if (file.staged) counts.staged += 1;
    if (file.unstaged) counts.unstaged += 1;
    if (file.untracked) counts.untracked += 1;
  }
  return counts;
}

/**
 * One `git status` read: no numstat and no file counting, so a caller that only
 * needs the file list and the branch spends a single git process. Every line
 * counter is null until `readStatusWithCounts` fills it in.
 *
 * `totalFiles` is the exact number of changed entries git reported; `files` is
 * capped at `MAX_STATUS_FILES` unless the caller asks for more. The side counts
 * come from the parse, so they describe the whole change set, not the cap.
 *
 * The read waits for a git command that is rewriting the tree: a status taken
 * in the middle of a `git checkout` lists changes that never existed.
 */
async function readStatusResult(cwd: string, options: ReadStatusOptions = {}): Promise<StatusRead> {
  const { stdout } = await readWithUnlockedIndex(cwd, () =>
    gitRead(cwd, [
      '-c',
      'status.showUntrackedFiles=normal',
      'status',
      '--porcelain=v1',
      '-z',
      '--branch',
    ]),
  );

  const parsed = parseStatus(stdout);
  const totalFiles = parsed.files.length;
  // Only the kept entries become `GitFile`s: sorting a 61k-entry change set
  // costs far more than the capped answer it produces.
  const kept = selectStatusFiles(parsed.files, options.maxFiles ?? MAX_STATUS_FILES);
  const files: GitFile[] = kept.files.map((file) => ({
    ...file,
    additions: null,
    deletions: null,
    stagedAdditions: null,
    stagedDeletions: null,
    unstagedAdditions: null,
    unstagedDeletions: null,
  }));

  return {
    status: { ...parsed, files, totalFiles, truncated: kept.truncated },
    counts: countStatusEntries(parsed.files),
  };
}

async function readStatus(cwd: string, options: ReadStatusOptions = {}): Promise<GitStatus> {
  return (await readStatusResult(cwd, options)).status;
}

/**
 * The status plus the line counts of both sides and of untracked files.
 *
 * The status is read first on purpose: a change set above `MAX_NUMSTAT_FILES`
 * must not spawn a numstat diff over the whole tree, and a clean repository
 * needs neither a diff nor a file read.
 *
 * The whole read is bracketed by the index lock, not only its status half: the
 * counts are read by separate commands, and a `git checkout` that starts in
 * between would attach numbers of a tree that is being replaced to the file
 * list of the previous one.
 */
async function readStatusWithCounts(cwd: string): Promise<GitStatus> {
  return readWithUnlockedIndex(cwd, () => readStatusAndCounts(cwd));
}

async function readStatusAndCounts(cwd: string): Promise<GitStatus> {
  const status = await readStatus(cwd);
  const totalFiles = status.totalFiles ?? status.files.length;

  if (totalFiles === 0) {
    status.countsOmitted = false;
    return status;
  }
  if (totalFiles > MAX_NUMSTAT_FILES) {
    status.countsOmitted = true;
    return status;
  }

  // Only the sides that actually have changes are read: a repository with just
  // untracked files needs no numstat process at all.
  const stats = await readNumstat(cwd, {
    staged: status.files.some((file) => file.staged),
    unstaged: status.files.some((file) => file.unstaged && !file.untracked),
  });
  const totals = sumNumstat(stats);

  for (const file of status.files) {
    // Unmerged paths are reported by numstat on both sides in numbers that do
    // not describe the conflict, so every counter stays empty for them.
    if (file.conflict) continue;
    const total = totals.get(file.path);
    const staged = stats.staged.get(file.path);
    const unstaged = stats.unstaged.get(file.path);
    file.additions = total?.additions ?? null;
    file.deletions = total?.deletions ?? null;
    // Each side carries the counters of its own diff; a side without a
    // numstat record has nothing to report, so the row stays empty there.
    file.stagedAdditions = staged?.additions ?? null;
    file.stagedDeletions = staged?.deletions ?? null;
    file.unstagedAdditions = unstaged?.additions ?? null;
    file.unstagedDeletions = unstaged?.deletions ?? null;
  }

  const conflicts = status.files.filter((file) => file.conflict);
  if (conflicts.length > 0) {
    const markers = await summarizeConflictMarkers(
      cwd,
      conflicts.map((file) => file.path),
    );
    for (const file of conflicts) {
      const summary = markers.get(file.path);
      file.conflictBlocks = summary?.blocks ?? null;
      file.conflictMarkersCleared = summary?.markersCleared ?? null;
    }
  }

  status.countsOmitted = false;
  await countUntracked(status.files, cwd);
  return status;
}

/**
 * `mergedIntoBase` answers already computed, keyed by
 * `<cwd>\0<headSha>\0<baseSha>`. Both commits are part of the key, so a new
 * commit on the branch or a moved base ref misses the cache. Bounded, evicting
 * the oldest entry: a long session polls many worktrees.
 */
const MERGED_INTO_BASE_CACHE_LIMIT = 128;
const mergedIntoBaseCache = new Map<string, boolean>();

/** Starts the merged-into-base probe for a task, or null when the question cannot apply. */
function beginMergedIntoBase(task: Task): Promise<boolean> | null {
  const baseRef = task.baseRef;
  if (task.kind !== 'worktree' || !baseRef) return null;
  // A branch compared with itself says nothing about a merge.
  if (task.branch === baseRef) return null;
  return isMergedIntoBase(task.workspacePath, baseRef).catch(() => false);
}

/** The probe's answer, or false when the status makes the question moot. */
async function settleMergedIntoBase(
  pending: Promise<boolean> | null,
  task: Task,
  status: GitStatus,
): Promise<boolean> {
  if (pending === null || status.unborn) return false;
  if (task.baseRef === status.branch) return false;
  return pending;
}

/**
 * Whether `HEAD` is already contained in `baseRef` via a merge rather than
 * simply sitting on an older commit of `baseRef` itself.
 *
 * Three cases have to stay distinct:
 * 1. `HEAD === baseRef`: a fresh worktree with no commits yet (not merged).
 * 2. `HEAD` sits on the `--first-parent` chain of `baseRef`: an untouched
 *    worktree whose base moved ahead with other commits (not merged).
 * 3. `HEAD` is an ancestor of `baseRef` AND is NOT on its `--first-parent`
 *    chain: the worktree branch had its own commit(s) that landed in `baseRef`
 *    through a merge commit (merged!).
 */
async function isMergedIntoBase(cwd: string, baseRef: string): Promise<boolean> {
  const ref = assertRef(baseRef, 'base ref');
  // One process for both commits: this runs on every status poll of a worktree.
  const shas = await gitReadOrNull(cwd, ['rev-parse', 'HEAD', `${ref}^{commit}`]);
  const [headSha, baseSha] = (shas ?? '').split(/\r?\n/).map((line) => line.trim());
  if (!headSha || !baseSha || headSha === baseSha) return false;
  // A status poll asks this on every refresh, and the answer only changes when
  // one of the two commits does, so the expensive commands below are cached by
  // the triple they were computed from.
  const key = `${cwd}\u0000${headSha}\u0000${baseSha}`;
  const cached = mergedIntoBaseCache.get(key);
  if (cached !== undefined) return cached;
  const remember = (value: boolean): boolean => {
    if (mergedIntoBaseCache.size >= MERGED_INTO_BASE_CACHE_LIMIT) {
      const oldest = mergedIntoBaseCache.keys().next();
      if (!oldest.done) mergedIntoBaseCache.delete(oldest.value);
    }
    mergedIntoBaseCache.set(key, value);
    return value;
  };
  try {
    // Exit code 0 means HEAD is an ancestor of the base; 1 means it is not.
    await gitRead(cwd, ['merge-base', '--is-ancestor', headSha, baseSha]);
  } catch {
    return remember(false);
  }
  // Exclude untouched worktrees left behind on an earlier commit of baseRef:
  // walking `--first-parent` from baseRef stops at HEAD's parents (`HEAD^@`)
  // and only visits HEAD itself if HEAD lies on the base's first-parent line.
  const firstParent = await gitReadOrNull(cwd, [
    'rev-list',
    '--first-parent',
    baseSha,
    '--not',
    `${headSha}^@`,
  ]);
  if (firstParent === null) return false;
  const onBaseLine = firstParent.split(/\r?\n/).includes(headSha);
  return remember(!onBaseLine);
}

/**
 * Both diffs a status row is made of: `HEAD → index` (`--cached`) and
 * `index → worktree`. They are read separately, so a partially staged file
 * keeps its own counters per side instead of one sum shown twice.
 *
 * A repository without commits has no HEAD, but git compares the index against
 * the empty tree there, so the same two commands still describe an unborn
 * branch and no fallback is needed.
 */
async function readNumstat(
  cwd: string,
  sides: { staged: boolean; unstaged: boolean },
): Promise<NumstatSides> {
  const options = { timeout: gitReadTimeoutMs() };
  const [staged, unstaged] = await Promise.all([
    sides.staged
      ? gitRead(
          cwd,
          ['diff', '--numstat', '-z', '-M', '--no-color', ...EOL_INSENSITIVE, '--cached'],
          options,
        )
      : null,
    sides.unstaged
      ? gitRead(cwd, ['diff', '--numstat', '-z', '-M', '--no-color', ...EOL_INSENSITIVE], options)
      : null,
  ]);
  return {
    staged: staged ? parseNumstat(staged.stdout) : new Map(),
    unstaged: unstaged ? parseNumstat(unstaged.stdout) : new Map(),
  };
}

/** Untracked files are missing from git diff, so their lines are counted here. */
async function countUntracked(files: GitFile[], cwd: string): Promise<void> {
  let budget = MAX_COUNTED_UNTRACKED;
  await mapLimited(files, UNTRACKED_COUNT_CONCURRENCY, async (file) => {
    if (!file.untracked || budget <= 0) return;
    // A directory entry has no content of its own to count.
    if (file.untrackedDir === true || file.path.endsWith('/')) return;
    budget -= 1;
    const counted = await countLines(path.join(cwd, file.path));
    if (!counted) return;
    // An untracked file has no index side; its whole content is the worktree,
    // so the counters land on the unstaged side only.
    file.additions = counted.additions;
    file.deletions = counted.deletions;
    file.unstagedAdditions = counted.additions;
    file.unstagedDeletions = counted.deletions;
  });
}

/** An untracked file that passed the size cap and the binary sniff. */
interface UntrackedText {
  handle: FileHandle;
  /** Size from `stat`, never above `MAX_UNTRACKED_BYTES`. */
  size: number;
  /** The checked head of the file: its first bytes, NUL-free. */
  head: Buffer;
}

/**
 * Reads up to `length` bytes at `position`, because one `read` may return fewer
 * than asked for (a short read is not an end of file). The returned buffer holds
 * only the bytes that actually arrived.
 */
async function readFully(handle: FileHandle, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

/**
 * Opens an untracked file and decides whether the diff may carry it as text.
 *
 * The size comes from `stat` and the NUL sniff from one bounded read, so a
 * 500 MB build artifact or a database dump is never loaded only to be thrown
 * away. The caller owns the returned handle and closes it; a refusal leaves
 * nothing open, and any error is a refusal.
 */
async function openUntrackedText(absolutePath: string): Promise<UntrackedText | null> {
  const handle = await open(absolutePath, 'r').catch(() => null);
  if (handle === null) return null;
  let taken = false;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_UNTRACKED_BYTES) return null;
    const head = await readFully(handle, Math.min(info.size, BINARY_CHECK_BYTES), 0);
    // A NUL byte in this window is what makes git call the file binary, and the
    // rest of the file is then not read at all.
    if (head.includes(0)) return null;
    taken = true;
    return { handle, size: info.size, head };
  } catch {
    return null;
  } finally {
    if (!taken) await handle.close().catch(() => {});
  }
}

/** Bytes of an untracked text file, or null when git would not diff it. */
async function readUntrackedTextBuffer(absolutePath: string): Promise<Buffer | null> {
  const opened = await openUntrackedText(absolutePath);
  if (opened === null) return null;
  try {
    if (opened.size <= opened.head.length) return opened.head;
    const rest = await readFully(
      opened.handle,
      opened.size - opened.head.length,
      opened.head.length,
    );
    return Buffer.concat([opened.head, rest]);
  } catch {
    return null;
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

/**
 * Lines of a file the way the diff counts them: a line ends at `\n`, a CRLF
 * ending counts once, a trailing newline adds no empty line, and a file that is
 * nothing but one line ending has none. Counting the bytes directly gives the
 * same numbers without the two strings the text normalization allocated.
 */
function countBufferLines(buffer: Buffer): number {
  let newlines = 0;
  let crlfPairs = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0x0a) continue;
    newlines += 1;
    if (index > 0 && buffer[index - 1] === 0x0d) crlfPairs += 1;
  }
  const finalNewline = buffer.length > 0 && buffer[buffer.length - 1] === 0x0a;
  // A lone `\r` stays a character, so the body is the file less one byte per
  // CRLF pair and less the final newline the count drops.
  const bodyLength = buffer.length - crlfPairs - (finalNewline ? 1 : 0);
  const lines = newlines - (finalNewline ? 1 : 0);
  return lines + (bodyLength > 0 ? 1 : 0);
}

async function countLines(
  absolutePath: string,
): Promise<{ additions: number; deletions: number } | null> {
  const info = await stat(absolutePath).catch(() => null);
  if (info === null || !info.isFile()) return null;
  const cached = untrackedCountCache.get(absolutePath);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
    return { additions: cached.additions, deletions: 0 };
  }
  const buffer = await readUntrackedTextBuffer(absolutePath);
  if (buffer === null) return null;
  const additions = countBufferLines(buffer);
  // Bounded like `mergedIntoBaseCache`: a long session polls many workspaces.
  if (untrackedCountCache.size >= UNTRACKED_COUNT_CACHE_LIMIT) {
    const oldest = untrackedCountCache.keys().next();
    if (!oldest.done) untrackedCountCache.delete(oldest.value);
  }
  untrackedCountCache.set(absolutePath, { size: info.size, mtimeMs: info.mtimeMs, additions });
  return { additions, deletions: 0 };
}

/**
 * Whether an untracked file reaches the diff at all: a regular file within the
 * size cap, without the NUL byte that makes git call it binary. The same rule
 * `buildUntrackedFile` applies, stated without building the patch: the size and
 * the sniff settle it, so the rest of the file is not read at all.
 */
async function isDiffableFile(cwd: string, filePath: string): Promise<boolean> {
  const opened = await openUntrackedText(path.join(cwd, filePath));
  if (opened === null) return false;
  await opened.handle.close().catch(() => {});
  return true;
}

async function buildUntrackedFile(repoPath: string, filePath: string): Promise<DiffFile | null> {
  const buffer = await readUntrackedTextBuffer(path.join(repoPath, filePath));
  if (buffer === null) return null;
  return buildUntrackedDiff(filePath, buffer.toString('utf8'));
}

/** True when the index holds an unmerged entry for this path. */
async function hasUnmergedEntry(
  cwd: string,
  filePath: string,
  options: GitOptions = {},
): Promise<boolean> {
  const { stdout } = await gitRead(
    cwd,
    ['--literal-pathspecs', 'ls-files', '-u', '-z', '--', filePath],
    options,
  );
  return stdout.length > 0;
}

/**
 * The diff ignores a trailing CR, so the old side of its hunks is the index,
 * which may hold LF for a file the worktree keeps as CRLF. Reverse-applying
 * such a patch would rewrite the endings of the lines it restores, so a
 * restored line inherits the CR of the working line it replaces.
 *
 * The rule is per block and per line: `buildChangePatch` undoes only the run of
 * non-context lines it is pointed at, so a block whose working lines are LF
 * keeps its restored lines LF even when another block of the same hunk is CRLF.
 */
function keepWorktreeEndings(hunk: DiffHunk, start: number): DiffHunk {
  const lines = hunk.lines;
  let from = start;
  while (lines[from]?.type === 'meta') from += 1;
  const first = lines[from];
  if (!first || (first.type !== 'add' && first.type !== 'del')) return hunk;
  let to = from;
  while (to < lines.length && lines[to]?.type !== 'context') to += 1;

  const dels: number[] = [];
  const adds: string[] = [];
  for (let index = from; index < to; index += 1) {
    const line = lines[index];
    if (line?.type === 'del') dels.push(index);
    else if (line?.type === 'add') adds.push(line.text);
  }

  const paired = dels.length === adds.length;
  const allCr = adds.length > 0 && adds.every((text) => text.endsWith('\r'));
  // A block with as many working lines as restored ones pairs them up; any
  // other shape inherits the CR only when every working line of it has one.
  if (!paired && !allCr) return hunk;
  let changed = false;
  const next = lines.map((line, index) => {
    const position = dels.indexOf(index);
    if (position < 0 || line.text.endsWith('\r')) return line;
    const inherit = paired ? adds[position]?.endsWith('\r') === true : allCr;
    if (!inherit) return line;
    changed = true;
    return { ...line, text: `${line.text}\r` };
  });
  return changed ? { ...hunk, lines: next } : hunk;
}

/**
 * Whether the diff of `mode` has an editable working-tree side for one path,
 * read with a single `git diff --numstat`.
 *
 * A record for the path means git diffed it: a binary one carries `-` instead
 * of a count, so it has no editable text side. A deleted file keeps its record
 * too (`0` added), but it has no file to edit on disk, which `lstat` answers
 * without a second diff. A path without a record is not in the index: it may
 * still be an untracked file left on disk (`git rm --cached`), and it is then
 * edited against an empty baseline, as long as the diff would show it.
 */
async function editableSide(
  cwd: string,
  filePath: string,
  mode: DiffEditMode,
  baseRef: string | null,
  options: GitOptions = {},
): Promise<boolean> {
  const range = mode === 'base' ? [baseRef ?? 'HEAD'] : [];
  const { stdout } = await gitRead(
    cwd,
    ['diff', '--no-color', '-M', '--numstat', '-z', ...range, '--', filePath],
    options,
  );
  const stat = parseNumstat(stdout).get(filePath);
  if (stat) {
    // Binary files report dashes instead of counters and have no text side.
    if (stat.additions === null || stat.deletions === null) return false;
    return (await lstat(path.join(cwd, filePath)).catch(() => null)) !== null;
  }
  const untracked = await listUntrackedFiles(cwd, filePath, options);
  return untracked.includes(filePath) && (await isDiffableFile(cwd, filePath));
}
