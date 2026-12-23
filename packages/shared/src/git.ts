import { z } from 'zod';

export const GitFileSchema = z.object({
  path: z.string(),
  /**
   * Source path of a rename or copy reported by porcelain status; null for
   * every other kind of change. Both paths belong to the entry: git actions
   * must receive the pair, or only half of the change is undone.
   */
  oldPath: z.string().nullable(),
  /** True when the entry is a detected copy (C) rather than a rename (R). */
  copied: z.boolean(),
  indexStatus: z.string(),
  worktreeStatus: z.string(),
  /**
   * Unmerged entry (`DD`, `AU`, `UD`, `UA`, `DU`, `AA`, `UU`). A conflict is
   * its own state: it is neither staged nor unstaged, so a panel cannot offer
   * a stage action that would resolve it by accident.
   */
  conflict: z.boolean(),
  /**
   * The index side has changes. Not exclusive with `unstaged`: a partially
   * staged file reports both sides in one entry.
   */
  staged: z.boolean(),
  /** The worktree side has changes, or the file is untracked. */
  unstaged: z.boolean(),
  untracked: z.boolean(),
  /**
   * Untracked directory entry (`dir/`): `normal` untracked-files mode collapses
   * a newly created tree into one entry. Optional so a caller that builds a
   * status itself does not have to repeat it.
   */
  untrackedDir: z.boolean().optional(),
  /** Lines added/deleted against HEAD; null for binary or unreadable files. */
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
  /**
   * Lines added/deleted of the index side (HEAD → index). A partially staged
   * file reports its own counters per side, so the `Staged` and `Unstaged`
   * sections never show the sum of both. Null for binary or untracked files.
   */
  stagedAdditions: z.number().int().nonnegative().nullable(),
  stagedDeletions: z.number().int().nonnegative().nullable(),
  /** Lines added/deleted of the worktree side (index → worktree). */
  unstagedAdditions: z.number().int().nonnegative().nullable(),
  unstagedDeletions: z.number().int().nonnegative().nullable(),
  /**
   * Conflict blocks left in the working file. Only filled for a conflict row
   * by `statusWithCounts`; null when the file was not probed (symlink, binary,
   * oversized, unreadable or beyond the probe limit).
   */
  conflictBlocks: z.number().int().nonnegative().nullable().optional(),
  /** True when the working file has no conflict marker at all. */
  conflictMarkersCleared: z.boolean().nullable().optional(),
});
export type GitFile = z.infer<typeof GitFileSchema>;

export const GitStatusSchema = z.object({
  branch: z.string(),
  upstream: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  /**
   * The branch has no commit yet, so `HEAD` cannot be resolved and nothing can
   * be restored from it. Taken from `git status --branch` itself, so a panel
   * never has to infer it from a branch list that may still be loading.
   */
  unborn: z.boolean(),
  /**
   * The worktree branch already landed in the task's `baseRef`: `HEAD` is an
   * ancestor of that ref. The equal-tip case stays `false` on purpose — a
   * worktree that was just branched off its base and a branch that was
   * fast-forwarded into it share the base tip, and a fresh worktree has
   * nothing to clean up. Only ever set for a `worktree` task with a known
   * `baseRef` and a commit of its own.
   */
  mergedIntoBase: z.boolean().optional(),
  files: z.array(GitFileSchema),
  /**
   * Number of changed entries `git status` reported before `files` was capped.
   * Absent on a status a caller built itself.
   */
  totalFiles: z.number().int().nonnegative().optional(),
  /** `files` was capped, so it is a prefix of the whole change set. */
  truncated: z.boolean().optional(),
  /**
   * Numstat and untracked line counting were skipped because the change set is
   * too large: the rows show the file list without counts.
   */
  countsOmitted: z.boolean().optional(),
});
export type GitStatus = z.infer<typeof GitStatusSchema>;

/**
 * A sequencer operation a workspace can be in the middle of. Git stops the
 * sequence and parks its state in the git dir until the user continues or
 * aborts, so the working tree is not a normal checkout in the meantime.
 */
export const GitOperationSchema = z.enum(['merge', 'rebase', 'cherry-pick', 'revert', 'other']);
export type GitOperation = z.infer<typeof GitOperationSchema>;

/** What is in progress right now, and which paths it left unmerged. */
export const GitOperationStateSchema = z.object({
  /** `null` when the workspace is not in the middle of anything. */
  operation: GitOperationSchema.nullable(),
  /** Repository-relative paths whose index entries are still unmerged. */
  conflicts: z.array(z.string()),
  /** Unmerged paths whose working file has no conflict marker left. */
  resolved: z.array(z.string()),
});
export type GitOperationState = z.infer<typeof GitOperationStateSchema>;

/**
 * The outcome of one `git cherry-pick` or `git revert` series. A conflict in
 * the middle of a series is a state, not a failure: `operation` names what is
 * still in progress, and `git.operationContinue` or `git.operationAbort` ends
 * it.
 */
export const GitSequenceResultSchema = z.object({
  status: GitStatusSchema,
  /** The whole series was applied. */
  completed: z.boolean(),
  /** The series stopped on a conflict that is still unmerged. */
  conflicted: z.boolean(),
  /** The operation still in progress; `null` once the series finished. */
  operation: z.string().nullable(),
});
export type GitSequenceResult = z.infer<typeof GitSequenceResultSchema>;

export const DiffLineTypeSchema = z.enum(['add', 'del', 'context', 'meta']);
export type DiffLineType = z.infer<typeof DiffLineTypeSchema>;

export const DiffLineSchema = z.object({
  type: DiffLineTypeSchema,
  oldLine: z.number().int().positive().nullable(),
  newLine: z.number().int().positive().nullable(),
  text: z.string(),
});
export type DiffLine = z.infer<typeof DiffLineSchema>;

export const DiffHunkSchema = z.object({
  header: z.string(),
  section: z.string(),
  lines: z.array(DiffLineSchema),
});
export type DiffHunk = z.infer<typeof DiffHunkSchema>;

export const DiffFileStatusSchema = z.enum(['modified', 'added', 'deleted', 'renamed', 'unknown']);
export type DiffFileStatus = z.infer<typeof DiffFileStatusSchema>;

export const DiffFileSchema = z.object({
  path: z.string(),
  oldPath: z.string().nullable(),
  status: DiffFileStatusSchema,
  staged: z.boolean(),
  hunks: z.array(DiffHunkSchema),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  raw: z.string(),
  /** True when Git reported a binary diff; such files have no textual hunks. */
  binary: z.boolean().optional(),
  /** True when only the file mode changed (chmod), so there are no textual hunks. */
  modeChanged: z.boolean().optional(),
  /** Total lines on disk when a single working file was read for the overview. */
  worktreeLineCount: z.number().int().nonnegative().optional(),
});
export type DiffFile = z.infer<typeof DiffFileSchema>;

/** What the Diff panel compares. */
export const DiffModeSchema = z.enum(['both', 'unstaged', 'staged', 'base']);
export type DiffMode = z.infer<typeof DiffModeSchema>;

/** Staged and unstaged work both stay visible by default. */
export const DEFAULT_DIFF_MODE: DiffMode = 'both';

/**
 * Side that new-side line numbers and comment anchors point at: the working
 * tree, the index, or both (`both` mode reports it per file via `staged`).
 */
export const DiffAnchorSideSchema = z.enum(['worktree', 'index', 'mixed']);
export type DiffAnchorSide = z.infer<typeof DiffAnchorSideSchema>;

/**
 * Every diff response carries the comparison it was computed for, so the panel
 * can label the current mode and drop a response that arrives after the user
 * switched modes.
 */
export const DiffDescriptorSchema = z.object({
  mode: DiffModeSchema,
  /** Ref the workspace is compared against in `base` mode; null otherwise. */
  baseRef: z.string().nullable(),
  /**
   * True when the workspace side is the working tree with the index applied,
   * so staged work is part of the comparison (`base` mode).
   */
  workspaceIncludesIndex: z.boolean(),
  /** Which side new line numbers and comment anchors refer to. */
  anchorSide: DiffAnchorSideSchema,
});
export type DiffDescriptor = z.infer<typeof DiffDescriptorSchema>;

export const GitDiffSchema = z.object({
  descriptor: DiffDescriptorSchema,
  files: z.array(DiffFileSchema),
  /**
   * A whole-tree diff over a huge change set is refused instead of read: the
   * panel shows the count and asks for one file at a time.
   */
  truncated: z.boolean().optional(),
  /** Changed files the refused whole-tree diff would have covered. */
  totalFiles: z.number().int().nonnegative().optional(),
  /**
   * The requested path differs from its baseline only in line endings, so the
   * EOL-insensitive patch has no entry for it. Never set for a whole-tree diff.
   */
  eolOnly: z.boolean().optional(),
});
export type GitDiff = z.infer<typeof GitDiffSchema>;

/** Ref names shown next to a commit: branches, remote-tracking refs, `tag: v1`. */
export const GitCommitSchema = z.object({
  hash: z.string(),
  parents: z.array(z.string()),
  authorName: z.string(),
  authorEmail: z.string(),
  authoredAt: z.string(),
  committedAt: z.string(),
  subject: z.string(),
  body: z.string(),
  refs: z.array(z.string()),
});
export type GitCommit = z.infer<typeof GitCommitSchema>;

/**
 * The refs a `Drop from current branch` must never be offered on: the well-known
 * default branches, plus the project's own base ref when it is a local branch.
 */
export const DROP_PROTECTED_BRANCHES: readonly string[] = ['main', 'master'];

/**
 * What every drop answer carries, because no local check can promise more: the
 * refs Nest can read are the ones on this disk, and the server may have moved
 * past them since the last fetch.
 */
export const DROP_LIMITATION_NOTICE =
  'This check reads the refs known to this local repository only. It cannot prove the server has no newer state; fetch and compare before rewriting anything you did not create here.';

/**
 * A protected branch is one the project never rewrites by accident: the
 * well-known defaults, and the base ref new tasks branch from when it is a
 * local branch of the same name.
 */
export function isProtectedBranch(branch: string, baseRef: string | null = null): boolean {
  if (DROP_PROTECTED_BRANCHES.includes(branch)) return true;
  return baseRef !== null && baseRef === branch;
}

/**
 * The answer to a `Drop from current branch` confirmation: whether the selected
 * commits may be removed, and the exact range git would rewrite if they were.
 * A refusal is data, not an error, so the panel can show the concrete reason.
 */
export const GitDropPreviewSchema = z.object({
  allowed: z.boolean(),
  /** Why the drop is refused; `null` when it is allowed. */
  reason: z.string().nullable(),
  /** Current local branch; `null` in a detached HEAD. */
  branch: z.string().nullable(),
  /** Commit HEAD resolved to; `null` in an unborn repository. */
  head: z.string().nullable(),
  /** Parent of the oldest selected commit: the base of the rebase. */
  baseParent: z.string().nullable(),
  /** Every commit the rebase rewrites, newest first, dropped ones included. */
  rewrittenCommits: z.array(GitCommitSchema),
  /** The selected commits actually dropped, in graph order. */
  dropHashes: z.array(z.string()),
  /** What local ref checks can and cannot promise. */
  limitationNotice: z.string(),
});
export type GitDropPreview = z.infer<typeof GitDropPreviewSchema>;

/**
 * The outcome of one drop. A conflict stops the rebase with the commits still
 * queued: `operation` is then `rebase`, and `git.operationContinue` or
 * `git.operationAbort` ends it. The recovery ref exists either way.
 */
export const GitDropResultSchema = z.object({
  status: GitStatusSchema,
  completed: z.boolean(),
  conflicted: z.boolean(),
  operation: z.string().nullable(),
  /** Ref pointing at the pre-drop HEAD, kept after the rewrite on purpose. */
  recoveryRef: z.string(),
  /** The one command that puts the original history back. */
  restoreCommand: z.string(),
});
export type GitDropResult = z.infer<typeof GitDropResultSchema>;

export const GitLogSchema = z.object({
  commits: z.array(GitCommitSchema),
  /** More commits exist past the requested window. */
  hasMore: z.boolean(),
});
export type GitLog = z.infer<typeof GitLogSchema>;

export const GitCommitDetailSchema = z.object({
  commit: GitCommitSchema,
  files: z.array(DiffFileSchema),
});
export type GitCommitDetail = z.infer<typeof GitCommitDetailSchema>;

/**
 * One changed file of a commit, read without its patch text: the graph's
 * inspector lists files and asks for a single patch only when one is opened.
 */
export const CommitFileChangeSchema = z.object({
  path: z.string(),
  /** Source path of a rename or copy; null for every other kind of change. */
  oldPath: z.string().nullable(),
  status: DiffFileStatusSchema,
  modeChanged: z.boolean(),
});
export type CommitFileChange = z.infer<typeof CommitFileChangeSchema>;

export const CommitFileStatSchema = z.object({
  path: z.string(),
  /** Lines added/deleted; null for binary files. */
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
});
export type CommitFileStat = z.infer<typeof CommitFileStatSchema>;

export const CommitFileSummarySchema = CommitFileChangeSchema.extend({
  ...CommitFileStatSchema.omit({ path: true }).shape,
  /** Git reported a binary diff; such a file has no textual hunks. */
  binary: z.boolean(),
});
export type CommitFileSummary = z.infer<typeof CommitFileSummarySchema>;

/** Commit metadata plus the summary of its changed files, without patches. */
export const GitCommitSummarySchema = z.object({
  commit: GitCommitSchema,
  files: z.array(CommitFileSummarySchema),
});
export type GitCommitSummary = z.infer<typeof GitCommitSummarySchema>;

/** Commit metadata plus its patch against the first parent. */
export const GitCommitDiffSchema = z.object({
  commit: GitCommitSchema,
  files: z.array(DiffFileSchema),
});
export type GitCommitDiff = z.infer<typeof GitCommitDiffSchema>;

export const GitBranchSchema = z.object({
  name: z.string(),
  remote: z.boolean(),
  current: z.boolean(),
  /** Short upstream name, e.g. `origin/main`; null when the branch has none. */
  upstream: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  /** Upstream was configured but no longer exists on the remote. */
  gone: z.boolean(),
  tip: z.string(),
  subject: z.string(),
  committedAt: z.string(),
  /**
   * Workspace path that already has this branch checked out, when it is another
   * worktree of the same repository; null for a branch nobody holds. Git forbids
   * a second checkout of the same branch, so the UI must show it as taken.
   */
  worktreePath: z.string().nullable(),
});
export type GitBranch = z.infer<typeof GitBranchSchema>;

export const GitRemoteSchema = z.object({
  name: z.string(),
  fetchUrl: z.string(),
  pushUrl: z.string(),
});
export type GitRemote = z.infer<typeof GitRemoteSchema>;

/**
 * Where the base ref of a branch diff came from, in order of trust: the base
 * recorded when the task was created, the branch reflog, a configured upstream,
 * the closest ancestor branch found by topology, and the repository default.
 * `explicit` only appears in a diff summary whose caller passed a base in the
 * request.
 */
export const BaseRefSourceSchema = z.enum([
  'task',
  'reflog',
  'upstream',
  'topology',
  'default',
  'explicit',
]);
export type BaseRefSource = z.infer<typeof BaseRefSourceSchema>;

/** The branch the current checkout was cut from, resolved from git. */
export const BranchOriginSchema = z.object({
  base: z.string().nullable(),
  source: BaseRefSourceSchema,
});
export type BranchOrigin = z.infer<typeof BranchOriginSchema>;

export const GitBranchesSchema = z.object({
  /** Current branch, null in detached HEAD. */
  current: z.string().nullable(),
  detached: z.boolean(),
  /** Repository has no commits yet. */
  unborn: z.boolean(),
  /** Repository default base ref: origin/HEAD, origin/main|master or the first branch. */
  baseRef: z.string().nullable(),
  /** Branch the current checkout was cut from, resolved from git rather than settings. */
  branchOrigin: BranchOriginSchema,
  remotes: z.array(GitRemoteSchema),
  local: z.array(GitBranchSchema),
  remote: z.array(GitBranchSchema),
});
export type GitBranches = z.infer<typeof GitBranchesSchema>;

export const GitCompareFileSchema = z.object({
  path: z.string(),
  oldPath: z.string().nullable(),
  status: DiffFileStatusSchema,
  /** Lines added/deleted; null for binary files. */
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
});
export type GitCompareFile = z.infer<typeof GitCompareFileSchema>;

/** Patch of one file (or of the whole tree) between two revisions. */
export const GitCompareDiffSchema = z.object({
  base: z.string(),
  head: z.string(),
  /** Common ancestor the comparison starts from; null without one. */
  mergeBase: z.string().nullable(),
  files: z.array(DiffFileSchema),
});
export type GitCompareDiff = z.infer<typeof GitCompareDiffSchema>;

/**
 * How a local base branch relates to its remote-tracking ref, read from the
 * refs already on disk (no network). `remoteAhead` counts commits the remote
 * has that the local branch does not; `remoteBehind` counts the local commits
 * the remote has not seen yet. `gone` means the configured upstream no longer
 * exists.
 */
export const BranchDiffRemoteStatusSchema = z.object({
  remoteRef: z.string(),
  remoteAhead: z.number().int().nonnegative(),
  remoteBehind: z.number().int().nonnegative(),
  gone: z.boolean(),
});
export type BranchDiffRemoteStatus = z.infer<typeof BranchDiffRemoteStatusSchema>;

/** One changed path of the branch diff: committed, staged, unstaged or untracked. */
export const GitBranchDiffFileSchema = z.object({
  path: z.string(),
  /** Source path of a rename; null for every other kind of change. */
  oldPath: z.string().nullable(),
  status: DiffFileStatusSchema,
  /** Lines added/deleted; null for binary or uncounted files. */
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
  binary: z.boolean(),
  /** The file also has local changes beyond HEAD (staged, unstaged or untracked). */
  uncommitted: z.boolean(),
});
export type GitBranchDiffFile = z.infer<typeof GitBranchDiffFileSchema>;

/** Everything the Branch Diff tab shows for one task and one base (or commit). */
export const GitBranchDiffSummarySchema = z.object({
  /** Base the summary was computed against; null for an unborn branch. */
  base: z.string().nullable(),
  /** Default base hint for the UI when the caller did not pass one. */
  resolvedBaseName: z.string().nullable(),
  /** Where `base` came from; `explicit` when the caller passed a base. */
  baseSource: BaseRefSourceSchema,
  baseRemoteStatus: BranchDiffRemoteStatusSchema.nullable(),
  /** Current branch name, or `HEAD` in a detached checkout. */
  headLabel: z.string(),
  mergeBase: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  commits: z.array(GitCommitSchema),
  commitsTruncated: z.boolean(),
  /** Changed files that also carry staged, unstaged or untracked edits. */
  uncommittedCount: z.number().int().nonnegative(),
  files: z.array(GitBranchDiffFileSchema),
  totalFiles: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type GitBranchDiffSummary = z.infer<typeof GitBranchDiffSummarySchema>;

/** Both textual sides of one file of the branch diff. */
export const GitBranchDiffFileContentSchema = z.object({
  path: z.string(),
  oldPath: z.string().nullable(),
  status: DiffFileStatusSchema,
  /** Base side of the file; empty for an added or untracked file. */
  oldText: z.string(),
  /** HEAD/worktree side; empty for a deleted file. */
  newText: z.string(),
  binary: z.boolean(),
  /** A side exceeds the editor size cap, so the UI falls back to a patch view. */
  tooLarge: z.boolean(),
  /** Revision the old side was read from; null when there is no base. */
  fromRef: z.string().nullable(),
  /** Commit the new side was read from; null means the working tree. */
  toRef: z.string().nullable(),
});
export type GitBranchDiffFileContent = z.infer<typeof GitBranchDiffFileContentSchema>;

/** One changed line matching a search query in the branch diff. */
export const GitBranchDiffSearchMatchSchema = z.object({
  path: z.string(),
  line: z.number().int().nonnegative(),
  text: z.string(),
});
export type GitBranchDiffSearchMatch = z.infer<typeof GitBranchDiffSearchMatchSchema>;

export const GitBranchDiffSearchResultSchema = z.object({
  matches: z.array(GitBranchDiffSearchMatchSchema),
  /** More matches exist past the capped list. */
  truncated: z.boolean(),
});
export type GitBranchDiffSearchResult = z.infer<typeof GitBranchDiffSearchResultSchema>;

export const GitCompareSchema = z.object({
  base: z.string(),
  head: z.string(),
  mergeBase: z.string().nullable(),
  /** Commits in head that base does not have. */
  ahead: z.number().int().nonnegative(),
  /** Commits in base that head does not have. */
  behind: z.number().int().nonnegative(),
  commits: z.array(GitCommitSchema),
  /** Commits beyond the requested window; `commits` is truncated. */
  commitsTruncated: z.boolean(),
  files: z.array(GitCompareFileSchema),
});
export type GitCompare = z.infer<typeof GitCompareSchema>;
