import { z } from 'zod';
import type { Project, Session, Task, UpdateStatus } from './schemas.js';
import { CommentViewSchema } from './comments.js';
import {
  AppSettingsPatchSchema,
  AppSettingsSchema,
  CommentAnchorModeSchema,
  CommentBulkActionSchema,
  CommentScopeSchema,
  HarnessProfileSchema,
  ProjectBaseCheckSchema,
  ProjectDiscoveryResultSchema,
  ProjectImportResultSchema,
  ProjectRootSchema,
  ProjectSchema,
  ReviewCommentSchema,
  HarnessConversationSchema,
  HarnessIdSchema,
  SessionSchema,
  TaskSchema,
  TaskWorkflowStatusSchema,
  UpdateStatusSchema,
} from './schemas.js';
import {
  CommitFileChangeSchema,
  CommitFileStatSchema,
  DiffHunkSchema,
  DiffModeSchema,
  GitBranchesSchema,
  GitBranchDiffFileContentSchema,
  GitBranchDiffSearchResultSchema,
  GitBranchDiffSummarySchema,
  GitCommitDetailSchema,
  GitCommitDiffSchema,
  GitCommitSummarySchema,
  GitCompareDiffSchema,
  GitCompareSchema,
  GitDiffSchema,
  GitDropPreviewSchema,
  GitDropResultSchema,
  GitLogSchema,
  GitOperationStateSchema,
  GitSequenceResultSchema,
  GitStatusSchema,
} from './git.js';
import {
  DiffEditModeSchema,
  DiffEditSnapshotSchema,
  FileBlameRangeSchema,
  FileContentSchema,
  FileEncodingSchema,
  MAX_DIFF_EDIT_BYTES,
  WorkspaceFilesSchema,
} from './files.js';
import {
  ConflictDelegateBlockSchema,
  ConflictDelegateResultSchema,
  ConflictDelegationModeSchema,
  ConflictOperationSchema,
  ConflictReadResultSchema,
  ConflictSaveResultSchema,
  ConflictSnapshotRefSchema,
} from './conflicts.js';
import {
  BundledExtensionSchema,
  ExtensionIdSchema,
  ExtensionInstallResultSchema,
  ExtensionRecordSchema,
} from './extensions.js';
import {
  PluginCommandArgsSchema,
  PluginScopedIdSchema,
  PluginSettingValuesSchema,
  PluginSlotSnapshotSchema,
  type PluginSlotSnapshot,
} from './plugins.js';
import {
  DbConnectionSaveSchema,
  DbConnectionSchema,
  DbCursorFetchResultSchema,
  DbDatabaseSchema,
  DbDatabasesResultSchema,
  DbDraftSchema,
  DbKindSchema,
  DbQueryResultSchema,
  DbSessionSummarySchema,
  DbTableDescriptionSchema,
  DbTablesResultSchema,
} from './databases.js';
import {
  UsageDaySchema,
  UsageDimensionSchema,
  UsageHistorySchema,
  UsageQuotaHistorySchema,
  UsageSnapshotSchema,
} from './usage.js';

export const AppInfoSchema = z.object({
  version: z.string(),
  electron: z.string(),
  platform: z.string(),
  profile: z.string().nullable(),
  userData: z.string(),
  dbPath: z.string(),
  /** Root new worktrees actually use now (settings value or the default). */
  worktreesRoot: z.string(),
  /** What an empty worktree root setting means. */
  defaultWorktreesRoot: z.string(),
});
export type AppInfo = z.infer<typeof AppInfoSchema>;

const id = z.string().min(1);
const empty = z.object({});

/**
 * What the New Task dialog shows before anything is created: the branch, the
 * worktree path and the base ref `tasks.create` would actually use. `branch`,
 * `slug` and `workspacePath` are null while the title is still empty.
 */
export const TaskPreviewSchema = z.object({
  branch: z.string().min(1).nullable(),
  slug: z.string().min(1).nullable(),
  workspacePath: z.string().min(1).nullable(),
  baseRef: z.string().min(1).nullable(),
  /** `explicit` from the dialog, `project` from the stored default, `current` as a last resort. */
  baseSource: z.enum(['explicit', 'project', 'current']),
  /** False when the ref does not exist locally or as a remote-tracking branch. */
  baseAvailable: z.boolean(),
  /** Computed or explicit directory name for the worktree (last path segment). */
  folderName: z.string().min(1).nullable(),
  /** Resolved parent directory the worktree folder is created in. */
  parentDir: z.string().min(1),
  /** Where `parentDir` came from: the request, settings, the repo sibling or the environment. */
  parentDirSource: z.enum(['explicit', 'settings', 'sibling', 'env']),
  /** False when `workspacePath` already exists on disk or is not a valid target. */
  workspacePathAvailable: z.boolean(),
  /** Human-readable reason when `workspacePathAvailable` is false, else null. */
  workspacePathError: z.string().min(1).nullable(),
  /** False when the explicit branch name is invalid or already exists in git. */
  branchAvailable: z.boolean(),
  /** Human-readable reason when `branchAvailable` is false, else null. */
  branchError: z.string().min(1).nullable(),
  /** True when the explicit branch name already exists in git. */
  branchExists: z.boolean().optional(),
  /** True when the branch is checked out in a worktree or claimed by a task. */
  branchInUse: z.boolean().optional(),
  /** Workspace that holds the branch, when known. */
  branchWorktreePath: z.string().min(1).nullable().optional(),
  /** True when the branch exists and nobody holds it, so a worktree can use it. */
  branchReusable: z.boolean().optional(),
});
export type TaskPreview = z.infer<typeof TaskPreviewSchema>;

export const rpcMethods = {
  'app.info': { params: empty, result: AppInfoSchema },

  'app.openExternal': {
    params: z.object({ url: z.string().min(1).max(2048) }),
    result: z.void(),
  },

  'clipboard.read': { params: empty, result: z.object({ text: z.string() }) },
  'clipboard.write': { params: z.object({ text: z.string() }), result: z.void() },

  'dialog.pickDirectory': {
    params: z.object({ defaultPath: z.string().min(1).max(2000).optional() }),
    result: z.string().nullable(),
  },

  'projects.list': { params: empty, result: z.array(ProjectSchema) },
  'projects.add': {
    params: z.object({ path: z.string().min(1) }),
    result: z.object({ project: ProjectSchema, checkout: TaskSchema }),
  },
  'projects.remove': { params: z.object({ projectId: id }), result: z.void() },
  'projects.reveal': { params: z.object({ projectId: id }), result: z.void() },
  'projects.update': {
    params: z.object({
      projectId: id,
      name: z.string().trim().min(1).max(200).optional(),
      setupScript: z.string().max(2000).nullable().optional(),
      defaultBaseRef: z.string().trim().min(1).max(250).nullable().optional(),
      hidden: z.boolean().optional(),
    }),
    result: ProjectSchema,
  },
  'projects.baseCheck': { params: z.object({ projectId: id }), result: ProjectBaseCheckSchema },
  'projects.reorder': {
    params: z.object({ projectIds: z.array(id) }),
    result: z.void(),
  },

  // Discovery previews the repositories below a folder the user picked. Nothing
  // is registered until `projects.import` revalidates every confirmed path.
  'projects.discover': {
    params: z.object({ path: z.string().min(1) }),
    result: ProjectDiscoveryResultSchema,
  },
  'projects.import': {
    params: z.object({
      rootPath: z.string().min(1),
      paths: z.array(z.string().min(1)),
      saveRoot: z.boolean().optional(),
    }),
    result: ProjectImportResultSchema,
  },
  'projects.listRoots': {
    params: empty,
    result: z.array(ProjectRootSchema),
  },
  'projects.removeRoot': {
    params: z.object({ rootId: id }),
    result: z.void(),
  },

  'tasks.list': {
    params: z.object({ projectId: id.optional(), includeArchived: z.boolean().optional() }),
    result: z.array(TaskSchema),
  },
  'tasks.preview': {
    params: z.object({
      projectId: id,
      title: z.string().trim().max(200).optional(),
      /** Overrides the project default, exactly like `tasks.create`. */
      baseRef: z.string().min(1).max(250).optional(),
      /** Explicit parent directory for the worktree; overrides settings and sibling default. */
      parentDir: z.string().trim().min(1).max(2000).optional(),
      /** Explicit folder name under `parentDir`; separate from `branch`. */
      folderName: z.string().trim().min(1).max(200).optional(),
      /** Explicit new git branch name; separate from `folderName`. */
      branch: z.string().trim().min(1).max(250).optional(),
      /** Create the worktree on an existing local branch instead of creating a new one. */
      reuseBranch: z.boolean().optional(),
    }),
    result: TaskPreviewSchema,
  },
  'tasks.create': {
    params: z.object({
      projectId: id,
      title: z.string().trim().min(1).max(200),
      /** Overrides the project default base ref. */
      baseRef: z.string().min(1).max(250).optional(),
      /** Explicit parent directory for the worktree; overrides settings and sibling default. */
      parentDir: z.string().trim().min(1).max(2000).optional(),
      /** Explicit folder name under `parentDir`; separate from `branch`. */
      folderName: z.string().trim().min(1).max(200).optional(),
      /** Explicit new git branch name; separate from `folderName`. */
      branch: z.string().trim().min(1).max(250).optional(),
      /** Create the worktree on an existing local branch instead of creating a new one. */
      reuseBranch: z.boolean().optional(),
      setupScript: z.string().max(2000).nullable().optional(),
      /** Renderer-generated handle for `task:progress` and `tasks.abort`. */
      operationId: z.string().min(1).max(200),
    }),
    result: TaskSchema,
  },
  'tasks.abort': {
    params: z.object({ operationId: z.string().min(1).max(200) }),
    /**
     * True when the operation was still running and will roll itself back, or
     * when it had already finished but its task could be removed again because
     * no session was started from it.
     */
    result: z.object({ aborted: z.boolean() }),
  },
  'tasks.remove': {
    params: z.object({
      taskId: id,
      force: z.boolean().optional(),
      /** Delete the task branch too, when nothing else uses it. */
      deleteBranch: z.boolean().optional(),
    }),
    result: z.void(),
  },
  'tasks.update': {
    params: z.object({
      taskId: id,
      title: z.string().trim().min(1).max(200).optional(),
      workflowStatus: TaskWorkflowStatusSchema.optional(),
      pinned: z.boolean().optional(),
      notes: z.string().max(10000).nullable().optional(),
      unread: z.boolean().optional(),
      sortOrder: z.number().optional(),
    }),
    result: TaskSchema,
  },
  'tasks.setup': { params: z.object({ taskId: id }), result: TaskSchema },
  'tasks.archive': { params: z.object({ taskId: id }), result: TaskSchema },
  'tasks.restore': { params: z.object({ taskId: id }), result: TaskSchema },
  'tasks.reorder': {
    params: z.object({ taskIds: z.array(id) }),
    result: z.void(),
  },
  'tasks.openCheckout': { params: z.object({ projectId: id }), result: TaskSchema },
  /** Registers one existing linked worktree as a task. */
  'tasks.adoptWorktree': {
    params: z.object({ path: z.string().min(1).max(2000) }),
    result: TaskSchema,
  },
  /** Registers every live linked worktree git reports for a project, or for all projects. */
  'tasks.syncWorktrees': {
    params: z.object({ projectId: id.optional() }),
    result: z.object({ changed: z.boolean() }),
  },
  'tasks.reveal': { params: z.object({ taskId: id }), result: z.void() },

  'git.status': { params: z.object({ taskId: id }), result: GitStatusSchema },
  'git.statusWithCounts': { params: z.object({ taskId: id }), result: GitStatusSchema },
  'git.diff': {
    params: z.object({
      taskId: id,
      path: z.string().min(1).optional(),
      /** Which comparison to run; core defaults to `both`. */
      mode: DiffModeSchema.optional(),
    }),
    result: GitDiffSchema,
  },
  'git.stage': {
    params: z.object({ taskId: id, paths: z.array(z.string().min(1)).min(1) }),
    result: GitStatusSchema,
  },
  'git.unstage': {
    params: z.object({ taskId: id, paths: z.array(z.string().min(1)).min(1) }),
    result: GitStatusSchema,
  },
  'git.commit': {
    params: z.object({
      taskId: id,
      message: z.string().trim().min(1).max(5000),
      stageAll: z.boolean().optional(),
      amend: z.boolean().optional(),
    }),
    result: z.object({ hash: z.string(), summary: z.string() }),
  },
  'git.push': {
    params: z.object({
      taskId: id,
      force: z.boolean().optional(),
      /**
       * Publish the current branch as its own remote branch even when its
       * upstream points somewhere else; the upstream is switched only with it.
       */
      publish: z.boolean().optional(),
    }),
    result: z.object({ output: z.string() }),
  },
  'git.log': {
    params: z.object({
      taskId: id,
      /** Start from this ref instead of HEAD. */
      ref: z.string().min(1).max(250).optional(),
      /**
       * Which history to walk: `head` is the current branch only, `branches`
       * adds every local branch and tag, `all` adds the remote-tracking refs.
       * A `ref` wins over the scope and is walked on its own.
       */
      scope: z.enum(['head', 'branches', 'all']).optional(),
      /** Case-insensitive substring of the message, author or hash prefix. */
      search: z.string().min(1).max(200).optional(),
      limit: z.number().int().min(1).max(5000).optional(),
      skip: z.number().int().min(0).max(100_000).optional(),
    }),
    result: GitLogSchema,
  },
  'git.commitDetail': {
    params: z.object({ taskId: id, hash: z.string().min(1).max(250) }),
    result: GitCommitDetailSchema,
  },
  'git.commitSummary': {
    params: z.object({ taskId: id, hash: z.string().min(1).max(250) }),
    result: GitCommitSummarySchema,
  },
  'git.commitFiles': {
    params: z.object({ taskId: id, hash: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i) }),
    result: z.array(CommitFileChangeSchema),
  },
  'git.commitStats': {
    params: z.object({ taskId: id, hash: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i) }),
    result: z.array(CommitFileStatSchema),
  },
  'git.commitDiff': {
    params: z.object({
      taskId: id,
      hash: z.string().min(1).max(250),
      /** Restrict the patch to one path of the commit. */
      path: z.string().min(1).max(4096).optional(),
      /**
       * Source path of a renamed file. Passing both paths after `--` keeps the
       * rename detection of `git diff -M` when only one file is requested.
       */
      oldPath: z.string().min(1).max(4096).optional(),
    }),
    result: GitCommitDiffSchema,
  },
  'git.branches': { params: z.object({ taskId: id }), result: GitBranchesSchema },
  'git.compare': {
    params: z.object({
      taskId: id,
      base: z.string().min(1).max(250),
      head: z.string().min(1).max(250).optional(),
    }),
    result: GitCompareSchema,
  },
  'git.compareDiff': {
    params: z.object({
      taskId: id,
      base: z.string().min(1).max(250),
      head: z.string().min(1).max(250).optional(),
      /** Restrict the patch to one path of the comparison. */
      path: z.string().min(1).max(4096).optional(),
    }),
    result: GitCompareDiffSchema,
  },

  /**
   * Everything the Branch Diff tab shows for one task: committed, staged,
   * unstaged and untracked work against a base, or one commit of the branch.
   */
  'git.branchDiffSummary': {
    params: z.object({
      taskId: id,
      /**
       * Base ref; core picks the task or project default when omitted and
       * reports the only status of an unborn branch when null.
       */
      base: z.string().min(1).max(250).nullable().optional(),
      /** Show one commit instead of the whole branch when set. */
      commitHash: z.string().min(1).max(250).optional(),
      /** Re-resolve the base ignoring the cached answer. */
      forceBase: z.boolean().optional(),
    }),
    result: GitBranchDiffSummarySchema,
  },

  'git.branchDiffFile': {
    params: z.object({
      taskId: id,
      /** Null for an unborn branch, which has no base side at all. */
      base: z.string().min(1).max(250).nullable().optional(),
      path: z.string().min(1).max(4096),
      /** Source path of a renamed file, so its base side is read too. */
      oldPath: z.string().min(1).max(4096).nullable().optional(),
      commitHash: z.string().min(1).max(250).optional(),
    }),
    result: GitBranchDiffFileContentSchema,
  },

  'git.branchDiffSearch': {
    params: z.object({
      taskId: id,
      /** Null for an unborn branch: only staged and untracked text is searched. */
      base: z.string().min(1).max(250).nullable().optional(),
      query: z.string().min(1).max(200),
      commitHash: z.string().min(1).max(250).optional(),
    }),
    result: GitBranchDiffSearchResultSchema,
  },
  'git.fetch': { params: z.object({ taskId: id }), result: z.object({ output: z.string() }) },
  'git.pull': { params: z.object({ taskId: id }), result: z.object({ output: z.string() }) },
  'git.checkout': {
    params: z.object({
      taskId: id,
      branch: z.string().min(1).max(250),
      /** Create the branch instead of switching to an existing one. */
      create: z.boolean().optional(),
      /** Start point for a created branch; defaults to the current HEAD. */
      from: z.string().min(1).max(250).optional(),
    }),
    result: GitStatusSchema,
  },
  'git.checkoutCommit': {
    params: z.object({
      taskId: id,
      hash: z.string().min(1).max(250),
      /**
       * Commit HEAD resolved to when the tree was read; a checkout is refused
       * if HEAD moved meanwhile, so a stale row cannot detach a newer checkout.
       */
      expectedHead: z.string().min(1).max(250).optional(),
    }),
    result: GitStatusSchema,
  },
  'git.createBranch': {
    params: z.object({
      taskId: id,
      name: z.string().min(1).max(250),
      /** Commit the new branch starts from. */
      from: z.string().min(1).max(250),
      /** Switch to the new branch; without it the working tree is untouched. */
      checkout: z.boolean().optional(),
    }),
    result: GitBranchesSchema,
  },

  /**
   * `git branch -d|-D <branch>`. The answer is the branch list after the
   * deletion, so the panel repaints from one source instead of guessing which
   * row left.
   */
  'git.deleteBranch': {
    params: z.object({
      taskId: id,
      branch: z.string().min(1).max(250),
      /** `-D`: delete even though the commits are not merged anywhere. */
      force: z.boolean().optional(),
    }),
    result: GitBranchesSchema,
  },

  'git.discard': {
    params: z.object({
      taskId: id,
      paths: z.array(z.string().min(1)).min(1),
      /**
       * Which side to drop. `unstaged` restores the worktree from the index and
       * keeps a staged part of the same file; `staged` and the default `both`
       * drop the path entirely.
       */
      side: z.enum(['staged', 'unstaged', 'both']).optional(),
    }),
    result: GitStatusSchema,
  },
  /**
   * Every pending change of one side, read from an uncapped status by core.
   * Conflicted paths are never touched; the answer says how many were skipped.
   */
  'git.discardAll': {
    params: z.object({
      taskId: id,
      /** Which side to drop; `both` when omitted. */
      side: z.enum(['staged', 'unstaged', 'both']).optional(),
    }),
    result: z.object({
      status: GitStatusSchema,
      discarded: z.number().int().nonnegative(),
      skippedConflicts: z.number().int().nonnegative(),
    }),
  },
  'git.discardChange': {
    params: z.object({
      taskId: id,
      path: z.string().min(1),
      expanded: z.boolean(),
      hunk: DiffHunkSchema,
      start: z.number().int().nonnegative(),
    }),
    result: z.null(),
  },
  'git.readDiffEdit': {
    params: z.object({
      taskId: id,
      path: z.string().min(1).max(4096),
      mode: DiffEditModeSchema,
      /** Source path of a rename; the baseline is read from there. */
      oldPath: z.string().min(1).max(4096).nullable().optional(),
    }),
    result: DiffEditSnapshotSchema,
  },
  'git.saveDiffEdit': {
    params: z.object({
      taskId: id,
      path: z.string().min(1).max(4096),
      mode: DiffEditModeSchema,
      expectedHash: DiffEditSnapshotSchema.shape.fileHash,
      text: z.string().max(MAX_DIFF_EDIT_BYTES),
    }),
    result: z.object({ fileHash: DiffEditSnapshotSchema.shape.fileHash }),
  },

  'git.operationStatus': { params: z.object({ taskId: id }), result: GitOperationStateSchema },

  /**
   * One `git cherry-pick <hashes...>` sequence. A conflict in the middle is a
   * state the user resolves, not a thrown error.
   */
  'git.cherryPick': {
    params: z.object({
      taskId: id,
      /** Commits to replay, in graph order (newest first); core orders them. */
      hashes: z.array(z.string().min(1).max(250)).min(1).max(64),
      /**
       * Commit HEAD resolved to when the graph was read; the series is refused
       * if HEAD moved. Omitted only by a caller that cannot name HEAD, which is
       * a graph opened in a detached HEAD: `expectedBranch` still pins the
       * checkout to what the user saw.
       */
      expectedHead: z.string().min(1).max(250).optional(),
      /** Branch the series must run on; `null` means detached HEAD. */
      expectedBranch: z.string().min(1).max(250).nullable().optional(),
    }),
    result: GitSequenceResultSchema,
  },

  /** One `git revert --no-edit <hashes...>` sequence; same contract as the cherry-pick. */
  'git.revert': {
    params: z.object({
      taskId: id,
      hashes: z.array(z.string().min(1).max(250)).min(1).max(64),
      expectedHead: z.string().min(1).max(250).optional(),
      expectedBranch: z.string().min(1).max(250).nullable().optional(),
    }),
    result: GitSequenceResultSchema,
  },

  /**
   * One `git rebase --no-autostash <onto>` of the current branch. A conflict
   * stops the rebase with the commits still queued, which is a state the user
   * resolves rather than a failed call.
   */
  'git.rebase': {
    params: z.object({
      taskId: id,
      /** Branch or ref the current branch is replayed onto. */
      onto: z.string().min(1).max(250),
      expectedHead: z.string().min(1).max(250).optional(),
      expectedBranch: z.string().min(1).max(250).nullable().optional(),
    }),
    result: GitSequenceResultSchema,
  },

  /** One `git merge --no-edit <branch>`; same contract as the rebase. */
  'git.merge': {
    params: z.object({
      taskId: id,
      branch: z.string().min(1).max(250),
      expectedHead: z.string().min(1).max(250).optional(),
      expectedBranch: z.string().min(1).max(250).nullable().optional(),
    }),
    result: GitSequenceResultSchema,
  },

  /**
   * Whether the selected commits may be dropped from the current local branch,
   * and the exact range the rewrite would touch. A refusal is a result here, so
   * the panel can explain it before the user confirms anything.
   */
  'git.dropPreview': {
    params: z.object({
      taskId: id,
      /** Commits to drop, in graph order (newest first). */
      hashes: z.array(z.string().min(1).max(250)).min(1).max(64),
    }),
    result: GitDropPreviewSchema,
  },

  /**
   * Drops the selected commits with one controlled interactive rebase. The
   * HEAD and the branch the caller saw are required: a rewrite is never run on
   * a checkout that moved since the graph was read.
   */
  'git.drop': {
    params: z.object({
      taskId: id,
      hashes: z.array(z.string().min(1).max(250)).min(1).max(64),
      expectedHead: z.string().min(1).max(250),
      expectedBranch: z.string().min(1).max(250),
    }),
    result: GitDropResultSchema,
  },

  /** Finishes the merge, rebase, cherry-pick or revert that is in progress. */
  'git.operationContinue': {
    params: z.object({ taskId: id }),
    result: GitSequenceResultSchema,
  },

  /** Throws the in-progress operation away and restores the pre-operation HEAD. */
  'git.operationAbort': { params: z.object({ taskId: id }), result: GitStatusSchema },

  'git.conflict.read': {
    params: z.object({
      taskId: id,
      path: z.string().min(1).max(4096),
      /** Snapshot the caller holds; a match answers `unchanged: true` without blobs. */
      known: ConflictSnapshotRefSchema.optional(),
    }),
    result: ConflictReadResultSchema,
  },
  'git.conflict.save': {
    params: z.object({
      taskId: id,
      path: z.string().min(1).max(4096),
      /** The snapshot the draft was built on; the write is refused if it moved. */
      expectedSnapshot: ConflictSnapshotRefSchema,
      /** The whole file, conflict markers already resolved. */
      content: z.string().max(4_000_000),
    }),
    result: ConflictSaveResultSchema,
  },
  'git.conflict.stage': {
    params: z.object({
      taskId: id,
      path: z.string().min(1).max(4096),
      expectedSnapshot: ConflictSnapshotRefSchema,
    }),
    result: GitStatusSchema,
  },
  /**
   * Stages every path of the batch that no longer carries a conflict marker.
   * Paths with markers, without unmerged entries or unreadable on disk are
   * reported in `skipped`; nothing is staged for them.
   */
  'git.conflict.stageResolved': {
    params: z.object({
      taskId: id,
      paths: z.array(z.string().min(1).max(4096)).min(1).max(200),
    }),
    result: z.object({
      status: GitStatusSchema,
      staged: z.array(z.string()),
      skipped: z.array(
        z.object({
          path: z.string(),
          reason: z.enum(['markers_remaining', 'not_unmerged', 'unreadable']),
        }),
      ),
    }),
  },
  'git.conflict.delegate': {
    params: z.object({
      taskId: id,
      sessionId: id,
      mode: ConflictDelegationModeSchema,
      operation: ConflictOperationSchema.optional(),
      /** All conflicted paths for 'all', exactly one for 'file' and 'blocks'. */
      paths: z.array(z.string().min(1).max(4096)).min(1),
      instruction: z.string().max(4000).optional(),
      blocks: z.array(ConflictDelegateBlockSchema).optional(),
    }),
    result: ConflictDelegateResultSchema,
  },

  'files.list': {
    params: z.object({
      taskId: id,
      /** Read the tree of this revision instead of the working tree. */
      ref: z.string().min(1).max(250).optional(),
    }),
    result: WorkspaceFilesSchema,
  },
  'files.read': {
    params: z.object({
      taskId: id,
      path: z.string().min(1).max(4096),
      /** Read the blob of this revision instead of the file on disk. */
      ref: z.string().min(1).max(250).optional(),
    }),
    result: FileContentSchema,
  },
  /** Detected encodings of working-tree files; a path that cannot be read has no entry. */
  'files.encodings': {
    params: z.object({
      taskId: id,
      paths: z.array(z.string().min(1).max(4096)).min(1).max(500),
    }),
    result: z.object({ encodings: z.record(z.string(), FileEncodingSchema) }),
  },
  'files.blame': {
    params: z.object({
      taskId: id,
      path: z.string().min(1).max(4096),
      ref: z.string().min(1).max(250).optional(),
    }),
    result: z.array(FileBlameRangeSchema),
  },
  'files.reveal': {
    params: z.object({
      taskId: id,
      /** Workspace-relative path of the file to show in the OS file manager. */
      path: z.string().min(1).max(4096),
    }),
    result: z.void(),
  },

  'comments.list': {
    params: z.object({
      taskId: id,
      /** File opened with expanded context; all notes are still returned. */
      path: z.string().min(1).optional(),
      /**
       * Comparison the panel is showing; `branch` for the Branch Diff view. The
       * server keeps every saved note and reports where it belongs in this
       * view: on a row, stale, or outside the patch with a reason.
       */
      mode: CommentAnchorModeSchema.optional(),
    }),
    result: z.array(CommentViewSchema),
  },
  'comments.create': {
    params: z
      .object({
        taskId: id,
        filePath: z.string().min(1),
        /** `line` when omitted. */
        scope: CommentScopeSchema.optional(),
        line: z.number().int().positive().optional(),
        endLine: z.number().int().positive().optional(),
        side: z.enum(['old', 'new']).optional(),
        body: z.string().trim().min(1).max(10000),
        /**
         * The comparison the line numbers came from. Its sides decide which
         * content the anchor text is read from (index for the unstaged old side,
         * HEAD for staged, the task base for `base`).
         */
        anchor: z
          .object({
            mode: CommentAnchorModeSchema,
            /** Base ref of the diff that was on screen; required for `base`. */
            baseRef: z.string().min(1).max(250).nullable().optional(),
            /** The row was the staged side of a `both` view. */
            staged: z.boolean().optional(),
            /** New side ref of a branch-diff note; null/omitted means the worktree. */
            headRef: z.string().min(1).max(250).nullable().optional(),
          })
          .optional(),
      })
      .superRefine((value, ctx) => {
        if (value.scope !== 'file') {
          // A line note needs the row it sits on; `scope` omitted means `line`.
          if (value.line === undefined) {
            ctx.addIssue({
              code: 'custom',
              path: ['line'],
              message: 'A line note needs a line',
            });
          }
          if (value.side === undefined) {
            ctx.addIssue({
              code: 'custom',
              path: ['side'],
              message: 'A line note needs a side',
            });
          }
          return;
        }
        // A file note carries no anchor at all: its line fields are sentinels
        // filled in by core, and no side text is ever read for it.
        for (const field of ['line', 'endLine', 'side', 'anchor'] as const) {
          if (value[field] === undefined) continue;
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `A file note carries no ${field}`,
          });
        }
      }),
    result: ReviewCommentSchema,
  },
  'comments.update': {
    params: z.object({
      commentId: id,
      body: z.string().trim().min(1).max(10000).optional(),
      status: z.enum(['open', 'resolved']).optional(),
    }),
    result: ReviewCommentSchema,
  },
  'comments.remove': { params: z.object({ commentId: id }), result: z.void() },
  'comments.send': {
    params: z.object({ commentId: id, sessionId: id.optional() }),
    /**
     * `sent: false` with a reason is a failure, never a silent drop: the panel
     * shows the reason and offers the formatted `text` for the clipboard.
     */
    result: z.object({
      sent: z.boolean(),
      reason: z
        .enum(['no_active_session', 'session_not_running', 'session_belongs_to_another_task'])
        .optional(),
      text: z.string(),
    }),
  },
  'comments.sendAll': {
    params: z.object({ taskId: id, sessionId: id.optional() }),
    result: z.object({
      count: z.number().int().nonnegative(),
      sent: z.boolean(),
      reason: z
        .enum(['no_active_session', 'session_not_running', 'session_belongs_to_another_task'])
        .optional(),
      text: z.string(),
    }),
  },
  'comments.markSent': {
    params: z.object({
      commentIds: z.array(id).min(1).max(500),
      sessionId: id.optional(),
      sessionTitle: z.string().trim().min(1).max(200).optional(),
    }),
    result: z.object({ updated: z.number().int().nonnegative() }),
  },
  'comments.bulkAction': {
    params: z.object({
      taskId: id,
      action: CommentBulkActionSchema,
      /** Comparison the cleanup judges stale notes against; `branch` for Branch Diff. */
      mode: CommentAnchorModeSchema.optional(),
    }),
    result: z.object({ affected: z.number().int().nonnegative() }),
  },

  'sessions.list': {
    params: z.object({ taskId: id.optional() }),
    result: z.array(SessionSchema),
  },
  'sessions.history': {
    params: z.object({ taskId: id }),
    result: z.array(HarnessConversationSchema),
  },
  'sessions.openConversation': {
    params: z.object({ taskId: id, harnessId: HarnessIdSchema, conversationId: id }),
    result: SessionSchema,
  },
  'sessions.conversationContext': {
    params: z.object({ taskId: id, harnessId: HarnessIdSchema, conversationId: id }),
    result: z.object({ text: z.string() }),
  },
  'sessions.start': {
    params: z.object({
      taskId: id,
      harnessId: z.string().min(1),
      cols: z.number().int().positive().max(1000).optional(),
      rows: z.number().int().positive().max(1000).optional(),
    }),
    result: SessionSchema,
  },
  'sessions.write': {
    params: z.object({ sessionId: id, data: z.string() }),
    result: z.void(),
  },
  'sessions.stop': { params: z.object({ sessionId: id }), result: z.void() },
  'sessions.close': { params: z.object({ sessionId: id }), result: z.void() },
  /**
   * The user viewed a completed turn: core may settle a `ready` session to
   * `idle`. Sessions in any other state are left alone.
   */
  'sessions.acknowledgeReady': { params: z.object({ sessionId: id }), result: z.void() },
  'sessions.resume': {
    params: z.object({ sessionId: id, auto: z.boolean().optional() }),
    result: SessionSchema,
  },
  /**
   * Renames one tab. The title is the user's own, so discovery never replaces
   * it afterwards; `updated_at` is left alone and the workspace keeps its place
   * in the sidebar's recent sort.
   */
  'sessions.rename': {
    params: z.object({
      sessionId: id,
      title: z.string().trim().min(1).max(160),
    }),
    result: SessionSchema,
  },
  /**
   * Stores the tab order of one task exactly as given: index becomes
   * `sort_order`. Sessions the caller did not list keep their relative order
   * and land after the listed ones.
   */
  'sessions.reorder': {
    params: z.object({ taskId: id, sessionIds: z.array(id) }),
    result: z.void(),
  },
  /**
   * Starts a fresh session in an existing tab: no conversation is continued.
   * `clearScrollback` (default true) drops the previous output, otherwise it
   * stays above a separator.
   */
  'sessions.restart': {
    params: z.object({ sessionId: id, clearScrollback: z.boolean().optional() }),
    result: SessionSchema,
  },
  'sessions.resize': {
    params: z.object({
      sessionId: id,
      cols: z.number().int().positive().max(1000),
      rows: z.number().int().positive().max(1000),
    }),
    result: z.void(),
  },
  'sessions.scrollback': {
    params: z.object({ sessionId: id }),
    /**
     * `data` is the stored output snapshot and `position` is the stream
     * position it covers: every `session:data` chunk that ends at or before
     * `position` is already inside `data`. The renderer writes the snapshot
     * first and then only the buffered chunks that end after `position`.
     */
    result: z.object({ data: z.string(), position: z.number().int().min(0) }),
  },

  /**
   * Hands one composed prompt (a commit, a historical file or a hunk) to an
   * agent session of the same task. It writes to the session PTY and to
   * nothing else: no checkout, no index entry and no workspace file.
   */
  'sessions.askAgent': {
    params: z.object({
      taskId: id,
      sessionId: id,
      /** The exact text the dialog previewed; capped at the prompt budget. */
      prompt: z.string().min(1).max(200_000),
      /**
       * When false, pastes the text into the agent's input without pressing
       * Enter; defaults to true.
       */
      submit: z.boolean().optional(),
    }),
    result: z.object({ delivered: z.literal(true) }),
  },

  'db.connections.list': { params: empty, result: z.array(DbConnectionSchema) },
  'db.connections.save': {
    params: DbConnectionSaveSchema,
    result: DbConnectionSchema,
  },
  'db.connections.remove': { params: z.object({ id }), result: z.void() },
  'db.test': {
    params: z.object({
      id: id.optional(),
      kind: DbKindSchema,
      host: z.string().trim().min(1).max(255),
      port: z.number().int().min(1).max(65535),
      username: z.string().trim().min(1).max(128),
      password: z.string().max(1024).optional(),
      database: z.string().max(128).nullable().optional(),
      ssl: z.boolean().optional(),
      allowSelfSigned: z.boolean().optional(),
    }),
    result: z.object({ serverVersion: z.string().nullable() }),
  },
  'db.databases': {
    params: z.object({ connectionId: id, refresh: z.boolean().optional() }),
    result: DbDatabasesResultSchema,
  },
  'db.createDatabase': {
    params: z.object({ connectionId: id, name: z.string().trim().min(1).max(128) }),
    result: DbDatabaseSchema,
  },
  'db.dropDatabase': {
    params: z.object({ connectionId: id, name: z.string().trim().min(1).max(128) }),
    result: z.void(),
  },
  'db.tables': {
    params: z.object({
      connectionId: id,
      database: z.string().min(1).max(128),
      refresh: z.boolean().optional(),
    }),
    result: DbTablesResultSchema,
  },
  'db.describeTable': {
    params: z.object({
      connectionId: id,
      database: z.string().min(1).max(128),
      schema: z.string().max(128).nullable().optional(),
      table: z.string().min(1).max(128),
    }),
    result: DbTableDescriptionSchema,
  },
  'db.sessions.open': {
    params: z.object({
      tabId: id,
      connectionId: id,
      database: z.string().min(1).max(128),
    }),
    result: z.object({ sessionId: id }),
  },
  'db.sessions.close': { params: z.object({ sessionId: id }), result: z.void() },
  'db.query': {
    params: z.object({
      sessionId: id,
      sql: z.string().max(1_000_000),
      queryId: id,
      maxRows: z.number().int().min(1).max(2000).optional(),
      timeoutMs: z.number().int().min(100).max(600_000).optional(),
    }),
    result: DbQueryResultSchema,
  },
  'db.cancel': { params: z.object({ queryId: id }), result: z.void() },
  'db.cursor.fetch': {
    params: z.object({
      cursorId: id,
      maxRows: z.number().int().min(1).max(2000).optional(),
      timeoutMs: z.number().int().min(100).max(600_000).optional(),
      /** Registers the fetch so `db.cancel` can interrupt it while it is in flight. */
      queryId: id.optional(),
    }),
    result: DbCursorFetchResultSchema,
  },
  'db.cursor.close': { params: z.object({ cursorId: id }), result: z.void() },
  'db.sessions.list': {
    params: z.object({ tabId: id.optional() }),
    result: z.array(DbSessionSummarySchema),
  },
  'db.sessions.lastResult': {
    params: z.object({ sessionId: id }),
    result: DbQueryResultSchema.nullable(),
  },
  'db.drafts.get': {
    params: z.object({ connectionId: id, database: z.string().min(1).max(128) }),
    result: DbDraftSchema,
  },
  'db.drafts.save': {
    params: z.object({
      connectionId: id,
      database: z.string().min(1).max(128),
      sql: z.string().max(1_000_000),
    }),
    result: z.void(),
  },

  'harness.list': {
    params: z.object({ includeDisabled: z.boolean().optional() }),
    result: z.array(HarnessProfileSchema),
  },

  'settings.get': { params: empty, result: AppSettingsSchema },
  'settings.update': { params: AppSettingsPatchSchema, result: AppSettingsSchema },

  'logs.info': {
    params: empty,
    result: z.object({
      enabled: z.boolean(),
      directory: z.string(),
      file: z.string(),
      sizeBytes: z.number().int().nonnegative(),
      error: z.string().nullable(),
    }),
  },
  'logs.open': { params: empty, result: z.object({ opened: z.boolean() }) },

  'extensions.list': { params: empty, result: z.array(ExtensionRecordSchema) },
  'extensions.install': { params: empty, result: ExtensionInstallResultSchema.nullable() },
  'extensions.setEnabled': {
    params: z.object({ id: ExtensionIdSchema, enabled: z.boolean() }),
    result: ExtensionRecordSchema,
  },
  'extensions.remove': { params: z.object({ id: ExtensionIdSchema }), result: z.void() },
  'extensions.listBundled': { params: empty, result: z.array(BundledExtensionSchema) },
  'extensions.installBundled': {
    params: z.object({ id: ExtensionIdSchema }),
    result: ExtensionInstallResultSchema,
  },

  'extensions.grantConsent': {
    params: z.object({ id: ExtensionIdSchema }),
    result: ExtensionRecordSchema,
  },
  'extensions.getPluginSettings': {
    params: z.object({ id: ExtensionIdSchema }),
    result: PluginSettingValuesSchema,
  },
  'extensions.updatePluginSettings': {
    params: z.object({ id: ExtensionIdSchema, values: PluginSettingValuesSchema }),
    result: PluginSettingValuesSchema,
  },

  'plugins.snapshot': { params: empty, result: PluginSlotSnapshotSchema },
  'plugins.runCommand': {
    params: z.object({
      extensionId: ExtensionIdSchema,
      command: PluginScopedIdSchema,
      args: PluginCommandArgsSchema.optional(),
    }),
    result: z.void(),
  },
  /** Tells the host whether a plugin panel is on screen right now. */
  'plugins.setPanelVisibility': {
    params: z.object({
      extensionId: ExtensionIdSchema,
      panelId: PluginScopedIdSchema,
      visible: z.boolean(),
    }),
    result: z.void(),
  },

  'updates.status': { params: empty, result: UpdateStatusSchema },
  'updates.check': { params: empty, result: UpdateStatusSchema },
  'updates.install': { params: empty, result: z.void() },

  'usage.get': {
    params: z.object({ force: z.boolean().optional() }),
    result: UsageSnapshotSchema,
  },
  'usage.history': {
    params: z.object({
      from: UsageDaySchema,
      to: UsageDaySchema,
      groupBy: z.array(UsageDimensionSchema).min(1).max(4).optional(),
      refresh: z.boolean().optional(),
    }),
    result: UsageHistorySchema,
  },
  'usage.quotaHistory': {
    params: z.object({
      from: UsageDaySchema,
      to: UsageDaySchema,
    }),
    result: UsageQuotaHistorySchema,
  },
  'usage.refresh': {
    params: empty,
    result: z.object({ pending: z.number().int().nonnegative() }),
  },

  'notifications.show': {
    params: z.object({
      title: z.string().min(1).max(200),
      body: z.string().min(1).max(500),
      sessionId: id.optional(),
      urgent: z.boolean().optional(),
    }),
    result: z.object({ shown: z.boolean() }),
  },
  'notifications.badge': {
    params: z.object({ count: z.number().int().min(0).max(999) }),
    result: z.void(),
  },
} as const;

export type RpcMethod = keyof typeof rpcMethods;
export type RpcParams<M extends RpcMethod> = z.infer<(typeof rpcMethods)[M]['params']>;
export type RpcResult<M extends RpcMethod> = z.infer<(typeof rpcMethods)[M]['result']>;

export type RpcHandlers = {
  [M in RpcMethod]: (params: RpcParams<M>) => RpcResult<M> | Promise<RpcResult<M>>;
};

export interface RpcErrorShape {
  code: string;
  message: string;
  details?: string;
}

export type RpcResponse<T> = { ok: true; data: T } | { ok: false; error: RpcErrorShape };

export type TaskProgressStep = 'fetch' | 'worktree' | 'setup';

export type NestEvent =
  | {
      type: 'session:data';
      sessionId: string;
      data: string;
      /**
       * Stream position of the first unit in `data`; `end` is the position just
       * after the last one. Positions count UTF-16 units from the first unit
       * Nest ever received for the session, so they keep increasing across
       * scrollback truncation and across resume. `end - start` always equals
       * `data.length`.
       */
      start: number;
      end: number;
    }
  | { type: 'session:status'; session: Session }
  /**
   * The session restarted in place with a cleared scrollback. A mounted
   * terminal drops its xterm content and its replay position, so the first
   * chunk of the new stream (position 0) is written instead of being dropped
   * as already covered.
   */
  | { type: 'session:reset'; sessionId: string }
  | { type: 'session:attention'; sessionId: string }
  /**
   * A prompt or note paste+submit is actively in flight for `sessionId`: the
   * body has been written and Nest is waiting to write the submit keypress
   * (or the quick paste is still settling). `active` turns true when the first
   * send starts and false only once the last concurrent send settles.
   */
  | { type: 'session:sending'; sessionId: string; active: boolean }
  | { type: 'project:updated'; project: Project }
  | { type: 'task:updated'; task: Task }
  | {
      type: 'task:progress';
      /** Matches the id the renderer sent to `tasks.create`. */
      operationId: string;
      projectId: string;
      step: TaskProgressStep;
      /** Non-fatal problem with this step, e.g. a stale base after a failed fetch. */
      warning?: string;
    }
  | {
      type: 'task:operation';
      operationId: string;
      projectId: string;
      state: 'done' | 'failed' | 'aborted';
      taskId?: string;
      message?: string;
    }
  | { type: 'git:changed'; taskId: string }
  | { type: 'notification'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'notification:activated'; sessionId?: string }
  | { type: 'updates:status'; status: UpdateStatus }
  | { type: 'extensions:changed' }
  | { type: 'plugins:updated'; snapshot: PluginSlotSnapshot }
  /**
   * Lifecycle of one database session. Carries identity, state and the active
   * query id only: never a password, SQL text or result rows.
   */
  | {
      type: 'db:session';
      sessionId: string;
      tabId: string;
      connectionId: string;
      database: string;
      state: 'idle' | 'running' | 'closed';
      queryId?: string | null;
      reason?: string;
    }
  /** A background or foreground query settled; the result is read via `db.sessions.lastResult`. */
  | {
      type: 'db:query:done';
      sessionId: string;
      tabId: string;
      queryId: string;
      status: 'ok' | 'error';
      totalMs: number;
    };

export interface NestClient {
  invoke<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>>;
  on(handler: (event: NestEvent) => void): () => void;
}

export interface NestBridge {
  invoke<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResponse<RpcResult<M>>>;
  on(handler: (event: NestEvent) => void): () => void;
  platform: string;
}
