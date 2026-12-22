import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import {
  MAIN_CHECKOUT_SLUG,
  newId,
  nowIso,
  type NestEvent,
  type Project,
  type Task,
  type TaskPreview,
  type TaskWorkflowStatus,
} from '@nest/shared';
import type { Db } from '../db/database.js';
import { NestError } from '../errors.js';
import { baseRefExists, currentBranch } from '../git/base.js';
import { inspectGitDirectory, resolveMainCheckout } from '../git/discover-projects.js';
import { git, gitOrNull } from '../git/exec.js';
import { listLinkedWorktrees } from '../git/worktrees.js';
import { isInside } from '../paths.js';
import { ProjectService, normalizePath } from './projects.js';
import { prepareWorkspace } from './setup.js';
import { resolveWorktreeParent, type WorktreeParentSource } from './settings.js';
import { toTask, type TaskRow } from './rows.js';
import { insertWorktreeTask, nextTaskSlug } from './worktree-task.js';

export type { TaskPreview };

export interface CreateTaskInput {
  projectId: string;
  title: string;
  /** Overrides the project default base ref. */
  baseRef?: string;
  /** Parent directory of the worktree; overrides settings and the sibling default. */
  parentDir?: string;
  /** Worktree folder name; independent of `branch`. */
  folderName?: string;
  /** New git branch for the worktree; independent of `folderName`. */
  branch?: string;
  /** Create the worktree on an existing local branch instead of creating a new one. */
  reuseBranch?: boolean;
  /** Replaces the project setup script when provided (undefined keeps it). */
  setupScript?: string | null;
  /**
   * Renderer-generated handle for progress events and `tasks.abort`. Optional
   * for internal callers; every creation still runs as one operation.
   */
  operationId?: string;
}

export interface PreviewTaskInput {
  projectId: string;
  title?: string;
  baseRef?: string;
  parentDir?: string;
  folderName?: string;
  branch?: string;
  /** Create the worktree on an existing local branch instead of creating a new one. */
  reuseBranch?: boolean;
}

/**
 * Everything a creation decides before it touches the disk: the slug, the
 * folder, the parent directory, the branch and whether each of them is usable.
 * `workspacePath === path.join(parentDir, folderName)` always holds, so the
 * dialog can show the same two pieces the creation uses.
 */
interface WorkspacePlan {
  slug: string | null;
  folderName: string | null;
  parentDir: string;
  parentDirSource: WorktreeParentSource;
  workspacePath: string | null;
  workspacePathAvailable: boolean;
  workspacePathError: string | null;
  workspacePathCode: string | null;
  branch: string | null;
  branchAvailable: boolean;
  branchError: string | null;
  branchCode: string | null;
  /** True when the explicit branch already exists in git. */
  branchExists: boolean;
  /** True when another worktree or task already holds the branch. */
  branchInUse: boolean;
  /** Workspace holding the branch, when git can name one. */
  branchWorktreePath: string | null;
  /** True when the branch exists and nobody holds it, so it can be reused. */
  branchReusable: boolean;
}

/**
 * One `tasks.create` call. The renderer generates the id, listens for
 * `task:progress` events tagged with it, and can abort it through
 * `tasks.abort` even after the dialog was closed.
 */
interface Operation {
  projectId: string;
  state: 'running' | 'settled';
  aborted: boolean;
  taskId: string | null;
  startedAt: number;
}

/** How long a finished operation stays abortable (its task removable again). */
const OPERATION_TTL_MS = 5 * 60_000;
const MAX_SETTLED_OPERATIONS = 20;

const FETCH_TIMEOUT_MS = 10_000;

/**
 * Upper bound on the `rm` fallback of a worktree removal. `fs.rm` retries a
 * locked directory, but on Windows a handle that is never released makes it
 * stop settling at all, and the renderer's removal would wait forever.
 */
const REMOVE_FALLBACK_TIMEOUT_MS = 15_000;

/**
 * Removes a directory tree, but never longer than
 * `REMOVE_FALLBACK_TIMEOUT_MS`: a stalled `rm` rejects with
 * `worktree_remove_failed` naming the path so the caller's retry loop keeps
 * moving and the user always gets an answer.
 */
export async function removeDirectoryBounded(dirPath: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new NestError(
          'worktree_remove_failed',
          `Could not remove worktree ${dirPath}`,
          `Removing ${dirPath} did not finish within ${REMOVE_FALLBACK_TIMEOUT_MS / 1000} ` +
            'seconds. Close anything using files in it and retry.',
        ),
      );
    }, REMOVE_FALLBACK_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    try {
      await Promise.race([
        rm(dirPath, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }),
        deadline,
      ]);
    } catch (error) {
      if (error instanceof NestError) throw error;
      throw new NestError(
        'worktree_remove_failed',
        `Could not remove worktree ${dirPath}`,
        `${error instanceof Error ? error.message : String(error)}\n\n` +
          'Close anything using files in the worktree and retry. The task was kept.',
      );
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The settings that shape where and how a new worktree is created. */
export interface TaskWorkspaceSettings {
  /** Saved worktree root; empty keeps the default root of this instance. */
  worktreeRoot: string;
  copyEnvFiles: boolean;
}

const DEFAULT_WORKSPACE_SETTINGS: TaskWorkspaceSettings = {
  worktreeRoot: '',
  copyEnvFiles: false,
};

export class TaskService {
  private beforeRemove: (task: Task) => void | Promise<void> = () => {};
  private beforeArchive: (task: Task) => void | Promise<void> = () => {};
  /**
   * One tail per project keeps new and discovered tasks from racing for the
   * same slug, workspace path or branch.
   */
  private readonly creating = new Map<string, Promise<unknown>>();
  /** Live and recently finished creations, keyed by the renderer's operation id. */
  private readonly operations = new Map<string, Operation>();
  /**
   * Tasks whose removal is in flight. While a removal runs, nobody may spawn a
   * child process with its working directory inside that workspace: on Windows
   * such a process keeps the folder handle open and `rmdir` fails with `EBUSY`.
   */
  private readonly removing = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly projects: ProjectService,
    /** Root from the environment; empty means the sibling default next to each repository. */
    private readonly defaultWorktreesRoot: string,
    private readonly emit: (event: NestEvent) => void = () => {},
    /** Read per creation, so a saved root applies to the next task. */
    private readonly workspaceSettings: () => TaskWorkspaceSettings = () =>
      DEFAULT_WORKSPACE_SETTINGS,
  ) {}

  onBeforeRemove(handler: (task: Task) => void | Promise<void>): void {
    this.beforeRemove = handler;
  }

  /**
   * Runs before an archive writes its row. Composition uses it to stop and
   * verify the task's PTYs, the same way removal does.
   */
  onBeforeArchive(handler: (task: Task) => void | Promise<void>): void {
    this.beforeArchive = handler;
  }

  /**
   * `includeArchived` defaults to true so existing callers keep seeing every
   * task; the sidebar asks for the active ones with `{ includeArchived: false }`.
   */
  list(projectId?: string, options: { includeArchived?: boolean } = {}): Task[] {
    const activeOnly = options.includeArchived === false;
    const filters = [
      projectId ? 'project_id = ?' : '',
      activeOnly ? "status = 'active'" : '',
    ].filter(Boolean);
    const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
    const sql = `SELECT * FROM tasks ${where} ORDER BY
      CASE kind WHEN 'checkout' THEN 0 ELSE 1 END, sort_order ASC, created_at ASC`;
    const statement = this.db.prepare(sql);
    const rows = (projectId ? statement.all(projectId) : statement.all()) as unknown as TaskRow[];
    return rows.map(toTask);
  }

  get(taskId: string): Task {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as
      TaskRow | undefined;
    if (!row) throw new NestError('task_not_found', `Task ${taskId} was not found`);
    return toTask(row);
  }

  /**
   * Git is the source of truth for the branch a workspace is on; the row only
   * mirrors it for the places that read task metadata (sidebar, palette,
   * notifications, restart). `base_ref` keeps the original branch, so a switch
   * never rewrites it. Detached HEAD has no branch name to record.
   */
  syncBranch(taskId: string, branch: string): Task | null {
    if (!branch || branch === 'HEAD') return null;
    const task = this.get(taskId);
    if (task.branch === branch) return null;
    this.db
      .prepare('UPDATE tasks SET branch = ?, updated_at = ? WHERE id = ?')
      .run(branch, nowIso(), taskId);
    const updated = this.get(taskId);
    this.emit({ type: 'task:updated', task: updated });
    return updated;
  }

  /** The singleton main checkout of a project; projects.add creates it. */
  ensureCheckout(projectId: string): Task {
    const checkout = this.projects.checkout(projectId);
    if (!checkout) throw new NestError('checkout_missing', 'Project has no main checkout');
    return checkout;
  }

  /**
   * What `tasks.create` would produce right now, so the dialog can show the
   * branch, the worktree path and the effective base before anything exists.
   * Read-only: nothing is fetched, created or stored (except a lazily resolved
   * project default, which is the same value `create` would use).
   */
  async preview(input: PreviewTaskInput): Promise<TaskPreview> {
    const project = this.projects.get(input.projectId);
    const base = await this.effectiveBase(project, input.baseRef);
    const baseAvailable = base.ref ? await baseRefExists(project.path, base.ref) : false;
    const plan = await this.planWorkspace(project, input);
    return {
      branch: plan.branch,
      slug: plan.slug,
      workspacePath: plan.workspacePath,
      baseRef: base.ref,
      baseSource: base.source,
      baseAvailable,
      folderName: plan.folderName,
      parentDir: plan.parentDir,
      parentDirSource: plan.parentDirSource,
      workspacePathAvailable: plan.workspacePathAvailable,
      workspacePathError: plan.workspacePathError,
      branchAvailable: plan.branchAvailable,
      branchError: plan.branchError,
      branchExists: plan.branchExists,
      branchInUse: plan.branchInUse,
      branchWorktreePath: plan.branchWorktreePath,
      branchReusable: plan.branchReusable,
    };
  }

  /** Creates a task, serialized per project. */
  async create(input: CreateTaskInput): Promise<Task> {
    const operationId = input.operationId ?? newId();
    const operation: Operation = {
      projectId: input.projectId,
      state: 'running',
      aborted: false,
      taskId: null,
      startedAt: Date.now(),
    };
    this.pruneOperations();
    this.operations.set(operationId, operation);

    try {
      const task = await this.queueRegistration(input.projectId, () =>
        this.createTask(input, operation, operationId),
      );
      operation.state = 'settled';
      operation.taskId = task.id;
      this.emit({
        type: 'task:operation',
        operationId,
        projectId: input.projectId,
        state: 'done',
        taskId: task.id,
      });
      return task;
    } catch (error) {
      operation.state = 'settled';
      const aborted = isAbort(error);
      this.emit({
        type: 'task:operation',
        operationId,
        projectId: input.projectId,
        state: aborted ? 'aborted' : 'failed',
        ...(operation.taskId ? { taskId: operation.taskId } : {}),
        ...(aborted ? {} : { message: errorText(error) }),
      });
      throw error;
    }
  }

  private async queueRegistration<T>(projectId: string, register: () => Promise<T>): Promise<T> {
    const previous = this.creating.get(projectId) ?? Promise.resolve();
    const run = previous.then(register);
    const tail = run.catch(() => {});
    this.creating.set(projectId, tail);
    try {
      return await run;
    } finally {
      if (this.creating.get(projectId) === tail) this.creating.delete(projectId);
    }
  }

  /**
   * Registers every live linked worktree git reports; one project when
   * `projectId` is given.
   */
  async syncWorktrees(projectId?: string): Promise<boolean> {
    if (projectId) return this.registerLinkedWorktrees(this.projects.get(projectId));
    return this.syncLinkedWorktrees();
  }

  async syncLinkedWorktrees(): Promise<boolean> {
    const projects = this.projects.list();
    let changed = false;
    for (let index = 0; index < projects.length; index += 2) {
      const results = await Promise.all(
        projects.slice(index, index + 2).map((project) => this.registerLinkedWorktrees(project)),
      );
      changed = results.some(Boolean) || changed;
    }
    return changed;
  }

  /** Registers existing checkouts without fetching, creating a branch or running setup. */
  registerLinkedWorktrees(project: Project): Promise<boolean> {
    return this.queueRegistration(project.id, async () => {
      // Include archived tasks so rediscovery preserves their metadata and state.
      const tasks = this.list(project.id);
      const linked = await listLinkedWorktrees(
        project.path,
        tasks.map((task) => task.workspacePath),
      ).catch(() => []);
      if (!linked.length || !this.projects.checkout(project.id)) return false;
      const slugs = new Set(tasks.map((task) => task.slug));
      for (const worktree of linked) {
        const title = path.basename(worktree.path);
        const slug = nextTaskSlug(title, slugs);
        const id = newId();
        insertWorktreeTask(this.db, {
          id,
          projectId: project.id,
          slug,
          title,
          branch: worktree.branch,
          baseRef: null,
          workspacePath: worktree.path,
        });
        this.emit({ type: 'task:updated', task: this.get(id) });
        slugs.add(slug);
      }
      return true;
    });
  }

  /**
   * Registers one existing linked worktree of a registered project as a task.
   * Nothing is created on disk: git has to list the worktree and its main
   * checkout has to be a project already. A worktree that is already registered
   * returns its existing task instead of an error. The row is inserted through
   * the same per-project queue a creation uses, so two adoptions cannot race for
   * a slug or a workspace path.
   */
  async adoptWorktree(worktreePath: string): Promise<Task> {
    const inspected = await inspectGitDirectory(worktreePath);
    if (inspected.kind !== 'linked_worktree' && inspected.kind !== 'nested_inside_repo') {
      throw new NestError('not_a_linked_worktree', `${worktreePath} is not a linked git worktree`);
    }
    // A folder inside a linked worktree resolves to that worktree; a plain
    // subfolder of a main checkout is not a worktree at all.
    if (inspected.kind === 'nested_inside_repo' && !inspected.isLinkedWorktree) {
      throw new NestError('not_a_linked_worktree', `${worktreePath} is not a linked git worktree`);
    }
    const root = inspected.topLevel;

    const mainPath = await resolveMainCheckout(inspected.gitCommonDir);
    if (!mainPath) {
      throw new NestError('not_a_linked_worktree', `${worktreePath} has no main checkout`);
    }

    const project = this.projects.findByPath(mainPath);
    if (!project) {
      throw new NestError(
        'worktree_project_missing',
        `Add ${mainPath} to Nest before adopting this worktree`,
      );
    }

    return this.queueRegistration(project.id, async () => {
      const tasks = this.list(project.id);
      const claimed = normalizePath(root);
      const existing = tasks.find((task) => normalizePath(task.workspacePath) === claimed);
      if (existing) return existing;

      // Git decides whether the folder is still a live worktree; it may also
      // answer with an alias of the path, so only normalized paths are compared.
      const linked = await listLinkedWorktrees(
        project.path,
        tasks.map((task) => task.workspacePath),
      );
      const entry = linked.find((candidate) => normalizePath(candidate.path) === claimed);
      if (!entry) {
        throw new NestError(
          'not_a_linked_worktree',
          `${root} is not a live worktree of ${project.name}`,
        );
      }

      const id = newId();
      const title = path.basename(entry.path);
      insertWorktreeTask(this.db, {
        id,
        projectId: project.id,
        slug: nextTaskSlug(title, new Set(tasks.map((task) => task.slug))),
        title,
        branch: entry.branch,
        baseRef: null,
        workspacePath: entry.path,
      });
      return this.get(id);
    });
  }

  /**
   * Cancels a creation. A running operation is flagged and unwinds at its next
   * checkpoint, removing only the worktree, branch and row it created itself.
   * A just-finished operation can be cancelled too, as long as nobody started a
   * session in its task yet: then the same artefacts are removed here.
   */
  async abort(operationId: string): Promise<{ aborted: boolean }> {
    const operation = this.operations.get(operationId);
    if (!operation) return { aborted: false };

    if (operation.state === 'running') {
      operation.aborted = true;
      return { aborted: true };
    }

    if (!operation.taskId || this.hasSessions(operation.taskId)) return { aborted: false };
    const taskId = operation.taskId;
    const task = this.get(taskId);
    if (task.kind === 'checkout') return { aborted: false };
    const project = this.projects.get(task.projectId);
    // The same rollback an interrupted creation uses: worktree, then the row,
    // then the branch if no worktree uses it any more. The row goes first so the
    // branch check cannot mistake this very task for another owner of it.
    this.operations.delete(operationId);
    this.deleteRow(taskId);
    await this.rollbackCreate(
      project.path,
      task.workspacePath,
      task.branch,
      {
        worktree: existsSync(task.workspacePath),
        branch: true,
      },
      project.id,
    );
    this.emit({
      type: 'task:operation',
      operationId,
      projectId: operation.projectId,
      state: 'aborted',
      taskId,
    });
    return { aborted: true };
  }

  private async createTask(
    input: CreateTaskInput,
    operation: Operation,
    operationId: string,
  ): Promise<Task> {
    let project = this.projects.get(input.projectId);
    if (input.setupScript !== undefined) {
      project = this.projects.update(project.id, { setupScript: input.setupScript });
    }
    const checkout = this.projects.checkout(project.id);
    if (!checkout) throw new NestError('checkout_missing', 'Project has no main checkout');

    const title = input.title.trim();
    if (!title) throw new NestError('invalid_task_title', 'Task title cannot be empty');

    // Everything the caller chose is planned and validated before the fetch, so
    // a bad folder, branch or path fails at once and never touches the disk.
    const plan = await this.planWorkspace(project, input);
    this.assertPlanUsable(plan);
    const { slug, workspacePath, branch } = plan;
    if (!slug || !workspacePath || !branch) {
      throw new NestError('invalid_workspace_path', 'The worktree path could not be planned');
    }
    await ensureWorktreesRoot(plan.parentDir);

    // Refresh remote refs so a task created from origin/main does not start on
    // a stale base. Best effort: offline or remote-less repos still work, and a
    // stale ref only adds a warning to the dialog.
    this.emit({ type: 'task:progress', operationId, projectId: project.id, step: 'fetch' });
    const fetched = await this.fetch(project.path);
    if (!fetched) {
      this.emit({
        type: 'task:progress',
        operationId,
        projectId: project.id,
        step: 'fetch',
        warning: 'Remote refs may be stale',
      });
    }
    this.throwIfAborted(operation);

    // A reused branch already carries its own history, so there is no base to
    // resolve and no new branch to create: the worktree is simply checked out
    // on it.
    const reuse = input.reuseBranch === true;
    let base: string | null = null;
    // --no-track keeps base and upstream apart: nest/<slug> starts at
    // origin/main without inheriting it as its own upstream, so push.default
    // cannot turn the first push into an update of main. A reused branch needs
    // none of that: it is checked out as it is, with no base and no -b.
    let addArgs: string[] = [];
    if (reuse) {
      addArgs = ['worktree', 'add', workspacePath, branch];
    } else {
      base = await this.resolveBase(project, input.baseRef);
      addArgs = ['worktree', 'add', '--no-track', '-b', branch, workspacePath, base];
    }
    // A directory or branch that appeared while the fetch ran is a conflict to
    // report, never something to write into.
    if (existsSync(workspacePath)) {
      throw new NestError('workspace_path_exists', 'Directory already exists');
    }
    const branchExisted = await branchExists(project.path, branch);
    if (!reuse && branchExisted) {
      throw new NestError('branch_exists', `Branch "${branch}" already exists`);
    }

    this.emit({ type: 'task:progress', operationId, projectId: project.id, step: 'worktree' });
    try {
      this.throwIfAborted(operation);
      await git(project.path, addArgs);
      this.throwIfAborted(operation);
    } catch (error) {
      // git may have created the branch or a half-made directory first.
      await this.rollbackCreate(
        project.path,
        workspacePath,
        branch,
        {
          worktree: existsSync(workspacePath),
          // A reused branch is never this call's to delete.
          branch: !reuse && !branchExisted,
        },
        project.id,
      );
      throw error;
    }

    const id = newId();
    try {
      insertWorktreeTask(this.db, {
        id,
        projectId: project.id,
        slug,
        title,
        branch,
        baseRef: base,
        workspacePath,
      });
      operation.taskId = id;
      // Cancelled between the worktree and the row: the row is this operation's
      // own, so it goes away together with the worktree and the branch.
      this.throwIfAborted(operation);
    } catch (error) {
      // Only this call's artifacts: the worktree created just above and, if
      // nobody else uses it, the branch. Other tasks are never touched.
      if (operation.taskId === id) {
        this.deleteRow(id);
        operation.taskId = null;
      }
      await this.rollbackCreate(
        project.path,
        workspacePath,
        branch,
        {
          worktree: true,
          branch: !reuse && !branchExisted,
        },
        project.id,
      );
      throw error;
    }

    // Setup runs after the row exists, so a failing script leaves a visible
    // task with its worktree and an explanation instead of an orphan folder.
    this.emit({ type: 'task:progress', operationId, projectId: project.id, step: 'setup' });
    const setupError = await prepareWorkspace({
      projectPath: project.path,
      workspacePath,
      setupScript: project.setupScript,
      copyEnvFiles: this.workspaceSettings().copyEnvFiles,
    });
    if (setupError) {
      this.db
        .prepare('UPDATE tasks SET setup_error = ?, updated_at = ? WHERE id = ?')
        .run(setupError, nowIso(), id);
    }

    // A cancel that arrived while setup ran still removes everything.
    if (operation.aborted) {
      this.deleteRow(id);
      operation.taskId = null;
      await this.rollbackCreate(
        project.path,
        workspacePath,
        branch,
        {
          worktree: true,
          branch: !reuse && !branchExisted,
        },
        project.id,
      );
      throw new NestError('task_aborted', 'Task creation was cancelled');
    }

    return this.get(id);
  }

  private throwIfAborted(operation: Operation): void {
    if (operation.aborted) {
      throw new NestError('task_aborted', 'Task creation was cancelled');
    }
  }

  /**
   * Where and under what name a task would land, without touching the disk.
   * Used by `preview` and by `create` before its fetch, so both agree exactly
   * and invalid input fails before anything is created.
   */
  private async planWorkspace(
    project: Project,
    input: {
      title?: string;
      parentDir?: string;
      folderName?: string;
      branch?: string;
      reuseBranch?: boolean;
    },
  ): Promise<WorkspacePlan> {
    const title = input.title?.trim() ?? '';
    const requestedFolder = input.folderName?.trim() ?? '';
    const explicitParent = input.parentDir?.trim() ?? '';
    const parentIsAbsolute = !explicitParent || path.isAbsolute(explicitParent);
    // A relative parent is reported as typed; resolving it against the process
    // cwd would invent a directory the user never named.
    const resolvedParent = parentIsAbsolute
      ? resolveWorktreeParent({
          projectPath: project.path,
          explicitParentDir: explicitParent,
          settingWorktreeRoot: this.workspaceSettings().worktreeRoot,
          envWorktreesRoot: this.defaultWorktreesRoot,
        })
      : { dir: explicitParent, source: 'explicit' as const };

    // A central root keeps its per-project container folder, so two checkouts
    // with the same name never share a worktree. A sibling or explicit parent
    // is used as given: `workspacePath` is always `parentDir/folderName`.
    const centralized = resolvedParent.source === 'settings' || resolvedParent.source === 'env';
    const effectiveParentDir = centralized
      ? path.join(resolvedParent.dir, projectDirName(project))
      : resolvedParent.dir;

    const slug = title ? nextTaskSlug(title, this.takenSlugs(project.id)) : null;
    const branchPlan = await this.planBranch(
      project,
      slug,
      input.branch,
      input.reuseBranch === true,
    );
    const plan: WorkspacePlan = {
      slug,
      folderName: null,
      parentDir: effectiveParentDir,
      parentDirSource: resolvedParent.source,
      workspacePath: null,
      workspacePathAvailable: true,
      workspacePathError: null,
      workspacePathCode: null,
      branch: branchPlan.branch,
      branchAvailable: branchPlan.available,
      branchError: branchPlan.error,
      branchCode: branchPlan.code,
      branchExists: branchPlan.exists,
      branchInUse: branchPlan.inUse,
      branchWorktreePath: branchPlan.worktreePath,
      branchReusable: branchPlan.exists && !branchPlan.inUse,
    };

    if (!parentIsAbsolute) {
      plan.folderName = requestedFolder || null;
      return workspaceProblem(
        plan,
        'invalid_workspace_path',
        'Parent directory must be an absolute path',
      );
    }

    // Even without a folder name there is no usable path inside the repository.
    if (isPathInside(project.path, effectiveParentDir)) {
      plan.folderName = requestedFolder || null;
      return workspaceProblem(
        plan,
        'invalid_workspace_path',
        'Worktree path cannot be inside the repository',
      );
    }

    if (requestedFolder) {
      plan.folderName = requestedFolder;
      if (!isValidFolderName(requestedFolder)) {
        return workspaceProblem(
          plan,
          'invalid_folder_name',
          `Invalid folder name "${requestedFolder}"`,
        );
      }
    } else if (slug) {
      plan.folderName = this.autoFolderName(project, effectiveParentDir, slug, centralized);
    }

    if (!plan.folderName) return plan;

    const workspacePath = path.join(effectiveParentDir, plan.folderName);
    plan.workspacePath = workspacePath;

    if (isPathInside(project.path, workspacePath)) {
      return workspaceProblem(
        plan,
        'invalid_workspace_path',
        'Worktree path cannot be inside the repository',
      );
    }
    if (isPathInside(workspacePath, project.path)) {
      return workspaceProblem(
        plan,
        'invalid_workspace_path',
        'Worktree path cannot contain the repository',
      );
    }
    if (existsSync(workspacePath)) {
      return workspaceProblem(plan, 'workspace_path_exists', 'Directory already exists');
    }
    if (this.claimedWorkspacePaths().has(normalizePath(workspacePath))) {
      return workspaceProblem(
        plan,
        'workspace_path_exists',
        'Directory is already used by another task',
      );
    }
    return plan;
  }

  /**
   * A folder name the planner made up never collides: it is bumped with a
   * counter until it is free on disk, unclaimed by a task and outside the
   * repository. A name the user typed is never renamed, only validated.
   */
  private autoFolderName(
    project: Project,
    parentDir: string,
    slug: string,
    centralized: boolean,
  ): string {
    const base = centralized ? slug : `${sanitizeDir(path.basename(project.path))}-${slug}`;
    // A parent inside the repository can never produce a valid path; the path
    // check reports it instead of counting up forever.
    if (isPathInside(project.path, parentDir)) return base;
    const claimed = this.claimedWorkspacePaths();
    let candidate = base;
    for (let counter = 2; ; counter += 1) {
      const candidatePath = path.join(parentDir, candidate);
      if (
        !existsSync(candidatePath) &&
        !claimed.has(normalizePath(candidatePath)) &&
        !isPathInside(candidatePath, project.path)
      ) {
        return candidate;
      }
      candidate = `${base}-${counter}`;
    }
  }

  /**
   * The explicit branch is validated and checked for collisions; without one a
   * `nest/<slug>` name is generated, bumped while it already exists in git.
   * With `reuseBranch` the branch must already exist and be free, because the
   * worktree is created on it instead of on a freshly created branch.
   */
  private async planBranch(
    project: Project,
    slug: string | null,
    requested: string | undefined,
    reuseBranch: boolean,
  ): Promise<{
    branch: string | null;
    available: boolean;
    error: string | null;
    code: string | null;
    exists: boolean;
    inUse: boolean;
    worktreePath: string | null;
  }> {
    const explicit = requested?.trim() ?? '';
    const fresh = { exists: false, inUse: false, worktreePath: null };
    if (explicit) {
      const invalid = {
        branch: explicit,
        available: false,
        error: 'Invalid git branch name',
        code: 'invalid_branch_name',
        ...fresh,
      };
      // `check-ref-format` accepts more than a branch may be; whitespace and
      // HEAD are refused here so git never has to explain it later.
      if (/\s/.test(explicit) || explicit.toUpperCase() === 'HEAD') return invalid;
      if ((await gitOrNull(project.path, ['check-ref-format', '--branch', explicit])) === null) {
        return invalid;
      }
      const exists = await branchExists(project.path, explicit);
      if (!exists) {
        if (reuseBranch) {
          return {
            branch: explicit,
            available: false,
            error: `Branch "${explicit}" does not exist`,
            code: 'branch_missing',
            ...fresh,
          };
        }
        return { branch: explicit, available: true, error: null, code: null, ...fresh };
      }
      if (!reuseBranch) {
        return {
          branch: explicit,
          available: false,
          error: `Branch "${explicit}" already exists`,
          code: 'branch_exists',
          exists: true,
          // The dialog needs to know whether the branch is merely taken as a
          // name or actually checked out somewhere before it offers reuse.
          inUse: await this.branchInUse(project.path, explicit, project.id),
          worktreePath: await this.branchWorktreePath(project.path, explicit),
        };
      }
      // Reusing: the branch has to be free, because a branch can only be
      // checked out in one worktree at a time.
      if (await this.branchInUse(project.path, explicit, project.id)) {
        return {
          branch: explicit,
          available: false,
          error: `Branch "${explicit}" is already checked out in another worktree or task`,
          code: 'branch_in_use',
          exists: true,
          inUse: true,
          worktreePath: await this.branchWorktreePath(project.path, explicit),
        };
      }
      return {
        branch: explicit,
        available: true,
        error: null,
        code: null,
        exists: true,
        inUse: false,
        worktreePath: null,
      };
    }

    if (reuseBranch) {
      return {
        branch: null,
        available: false,
        error: 'Branch name is required to reuse an existing branch',
        code: 'branch_missing',
        ...fresh,
      };
    }

    if (!slug) return { branch: null, available: true, error: null, code: null, ...fresh };
    let branch = `nest/${slug}`;
    let branchCounter = 2;
    while (await branchExists(project.path, branch)) {
      branch = `nest/${slug}-${branchCounter}`;
      branchCounter += 1;
    }
    return { branch, available: true, error: null, code: null, ...fresh };
  }

  /**
   * The workspace Git lists on this branch, when there is one. A branch that
   * only a task row claims has no worktree, so the answer is null.
   */
  private async branchWorktreePath(repoPath: string, branch: string): Promise<string | null> {
    const listing = await gitOrNull(repoPath, [
      '-c',
      'core.quotepath=false',
      'worktree',
      'list',
      '--porcelain',
    ]);
    if (listing === null) return null;
    let current: string | null = null;
    for (const line of listing.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('worktree ')) {
        current = trimmed.slice('worktree '.length).trim();
        continue;
      }
      if (trimmed !== `branch refs/heads/${branch}`) continue;
      if (!current) return null;
      const quoted = current.startsWith('"') && current.endsWith('"');
      return quoted ? current.slice(1, -1) : current;
    }
    return null;
  }

  /** Slugs already used by the project; a new task never reuses one. */
  private takenSlugs(projectId: string): Set<string> {
    const rows = this.db
      .prepare('SELECT slug FROM tasks WHERE project_id = ?')
      .all(projectId) as Array<{ slug: string }>;
    return new Set(rows.map((row) => row.slug));
  }

  /** Workspace paths already owned by a task row, across every project. */
  private claimedWorkspacePaths(): Set<string> {
    const rows = this.db.prepare('SELECT workspace_path FROM tasks').all() as Array<{
      workspace_path: string;
    }>;
    return new Set(rows.map((row) => normalizePath(row.workspace_path)));
  }

  /** Turns an unusable plan into the error `create` would throw for it. */
  private assertPlanUsable(plan: WorkspacePlan): void {
    if (!plan.workspacePathAvailable) {
      throw new NestError(
        plan.workspacePathCode ?? 'invalid_workspace_path',
        plan.workspacePathError ?? 'The worktree path is not usable',
      );
    }
    if (!plan.branchAvailable) {
      const code = plan.branchCode ?? 'invalid_branch_name';
      // The planner's own message is the most specific one: it distinguishes a
      // missing branch name from a branch that merely does not exist yet.
      if (plan.branchError !== null) throw new NestError(code, plan.branchError);
      const name = plan.branch ?? '';
      const message =
        code === 'branch_exists'
          ? `Branch "${name}" already exists`
          : code === 'branch_missing'
            ? `Branch "${name}" does not exist`
            : code === 'branch_in_use'
              ? `Branch "${name}" is already checked out in another worktree or task`
              : `Invalid branch name "${name}"`;
      throw new NestError(code, message);
    }
  }

  /**
   * Explicit base, else the stored project default, else the current branch for
   * projects registered before the default was stored.
   */
  private async effectiveBase(
    project: Project,
    requested?: string,
  ): Promise<{ ref: string | null; source: 'explicit' | 'project' | 'current' }> {
    const explicit = requested?.trim();
    if (explicit) return { ref: explicit, source: 'explicit' };
    const stored = await this.projects.ensureDefaultBase(project.id);
    if (stored) return { ref: stored, source: 'project' };
    return { ref: await currentBranch(project.path), source: 'current' };
  }

  /** The base ref must exist locally or as a remote-tracking branch. */
  private async resolveBase(project: Project, requested?: string): Promise<string> {
    const base = await this.effectiveBase(project, requested);
    if (!base.ref) {
      throw new NestError('detached_head', 'Repository is in detached HEAD state');
    }
    if (!(await baseRefExists(project.path, base.ref))) {
      throw new NestError(
        'base_branch_missing',
        `Branch ${base.ref} does not exist locally or on a remote`,
      );
    }
    return base.ref;
  }

  private hasSessions(taskId: string): boolean {
    const row = this.db.prepare('SELECT 1 AS found FROM sessions WHERE task_id = ?').get(taskId) as
      { found: number } | undefined;
    return Boolean(row);
  }

  /** Keeps the operation map small: finished operations expire after a while. */
  private pruneOperations(): void {
    const cutoff = Date.now() - OPERATION_TTL_MS;
    const settled: Array<[string, Operation]> = [];
    for (const [key, operation] of this.operations) {
      if (operation.state === 'running') continue;
      if (operation.startedAt < cutoff) this.operations.delete(key);
      else settled.push([key, operation]);
    }
    settled
      .sort((a, b) => a[1].startedAt - b[1].startedAt)
      .slice(0, Math.max(0, settled.length - MAX_SETTLED_OPERATIONS))
      .forEach(([key]) => this.operations.delete(key));
  }

  /** True while the removal of this task is in flight; see `removing`. */
  isRemoving(taskId: string): boolean {
    return this.removing.has(taskId);
  }

  async remove(
    taskId: string,
    options: { force?: boolean; deleteBranch?: boolean } = {},
  ): Promise<void> {
    this.removing.add(taskId);
    try {
      await this.removeTask(taskId, options);
    } finally {
      this.removing.delete(taskId);
    }
  }

  private async removeTask(
    taskId: string,
    options: { force?: boolean; deleteBranch?: boolean },
  ): Promise<void> {
    const task = this.get(taskId);
    if (task.kind === 'checkout' || task.slug === MAIN_CHECKOUT_SLUG) {
      throw new NestError('checkout_immutable', 'The main checkout cannot be removed');
    }

    const project = this.projects.get(task.projectId);
    const hasGitMarker = existsSync(path.join(task.workspacePath, '.git'));

    if (!options.force) {
      // An empty directory with no `.git` marker is the remnant of an
      // interrupted removal (e.g. Windows held the root handle after git
      // stripped the worktree); it has no changes to protect.
      const isEmptyRemnant =
        existsSync(task.workspacePath) &&
        !hasGitMarker &&
        (await isEmptyDirectory(task.workspacePath));
      if (!isEmptyRemnant) {
        const changes = await this.worktreeChanges(task.workspacePath);
        if (changes.length > 0) {
          const preview = changes.slice(0, 20).join('\n');
          const more =
            changes.length > 20 ? `\n…and ${changes.length - 20} more changed files` : '';
          throw new NestError(
            'workspace_dirty',
            `Worktree has ${changes.length} uncommitted change${changes.length === 1 ? '' : 's'}`,
            `${preview}${more}\n\nRemove the task only if these changes are not needed.`,
          );
        }
      }
    }

    // Sessions stop first: a live PTY under a deleted row cannot be managed
    // from the UI any more, so an unconfirmed stop keeps the task as it is.
    await this.beforeRemove(task);

    if (!existsSync(task.workspacePath)) {
      await this.removeMissingWorktree(project.path, task.workspacePath);
      this.deleteRow(taskId);
      await this.deleteTaskBranch(project, task, options.deleteBranch);
      return;
    }

    // When `.git` is gone (a previous Windows removal stripped `.git` and
    // failed to rmdir the empty folder, or the marker disappeared), `git
    // worktree remove` refuses with "not a working tree" or "validation
    // failed". Prune first: git keeps locked entries registered, so only an
    // unlocked, prunable entry drops out of git's worktree list and can be
    // cleaned up directly on disk.
    if (!hasGitMarker) {
      await gitOrNull(project.path, ['worktree', 'prune']);
    }

    if (!(await this.isRegistered(project.path, task.workspacePath))) {
      await removeDirectoryBounded(task.workspacePath);
    } else {
      const args = options.force
        ? ['worktree', 'remove', '--force', task.workspacePath]
        : ['worktree', 'remove', task.workspacePath];
      // On Windows a just-unsubscribed filesystem watch or a short-lived git
      // status subprocess can hold a directory handle on the worktree for a few
      // hundred milliseconds. When that happens, `git worktree remove` deletes
      // `.git` and the worktree files, then fails with `Permission denied` on the
      // empty root folder — leaving it unregistered (`not a working tree`) on a
      // second git call. Retry `rm` on the leftover folder once git has already
      // unregistered it, and retry `git worktree remove` on transient busy errors.
      const maxAttempts = process.platform === 'win32' ? 5 : 1;
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          await git(project.path, args);
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          const details = gitDetails(error).toLowerCase();
          const transient =
            details.includes('permission denied') ||
            details.includes('device or resource busy') ||
            details.includes('directory not empty') ||
            (attempt > 1 && details.includes('not a working tree'));
          if (!transient) break;
          // If git already stripped `.git` and unregistered the worktree (only the
          // empty root folder handle was briefly held on Windows), prune git's
          // metadata and remove the leftover directory with retries directly.
          if (
            details.includes('not a working tree') ||
            !(await this.isRegistered(project.path, task.workspacePath))
          ) {
            await gitOrNull(project.path, ['worktree', 'prune']);
            try {
              await removeDirectoryBounded(task.workspacePath);
              lastError = null;
              break;
            } catch {
              // Fall through to the next attempt / normal error reporting below.
            }
          }
          if (attempt === maxAttempts) break;
          await new Promise((resolve) => setTimeout(resolve, attempt * 200));
        }
      }
      if (lastError !== null) {
        throw new NestError(
          'worktree_remove_failed',
          `Could not remove worktree ${task.workspacePath}`,
          `${gitDetails(lastError)}\n\nClose anything holding files in the worktree, ` +
            'unlock it with "git worktree unlock <path>", or retry with force to discard ' +
            'local changes. The task and its worktree were kept.',
        );
      }
    }

    // A zero exit code alone is not proof that the workspace is gone. Anything
    // still on disk or still registered by Git keeps the task row.
    const stillOnDisk = existsSync(task.workspacePath);
    const stillRegistered = await this.isRegistered(project.path, task.workspacePath);
    if (stillOnDisk || stillRegistered) {
      const state = [
        stillOnDisk ? 'The directory still exists.' : '',
        stillRegistered ? 'Git still lists it as a worktree.' : '',
      ]
        .filter(Boolean)
        .join(' ');
      throw new NestError(
        'worktree_remove_failed',
        `git worktree remove reported success but ${task.workspacePath} is still present`,
        `${state}\n\nClose programs using the folder, run "git worktree prune" in the ` +
          'repository, then retry. The task was kept.',
      );
    }

    this.deleteRow(taskId);
    await this.deleteTaskBranch(project, task, options.deleteBranch);
  }

  /**
   * Drops the branch of a removed task, but only when it is this task's own:
   * never the main checkout branch, never the project base ref, and never a
   * branch another worktree still has checked out. An unreadable state keeps
   * the branch.
   */
  private async deleteTaskBranch(
    project: Project,
    task: Task,
    deleteBranch?: boolean,
  ): Promise<void> {
    if (!deleteBranch) return;
    if (!task.branch || task.branch === 'HEAD') return;
    const checkout = this.projects.checkout(project.id);
    if (task.branch === checkout?.branch) return;
    if (task.branch === project.defaultBaseRef) return;
    if (!(await branchExists(project.path, task.branch))) return;
    // An interrupted removal leaves the metadata of a worktree whose directory
    // is gone, and that entry still names this branch as checked out there.
    // Prune drops entries of missing directories — a locked worktree survives
    // prune and keeps blocking the delete — so the listing is read afterwards.
    await gitOrNull(project.path, ['worktree', 'prune']);
    if (await this.branchInUse(project.path, task.branch, project.id)) return;
    await gitOrNull(project.path, ['branch', '-D', task.branch]);
    // A ref lock git could not take on the first try leaves the branch behind
    // without an error worth reporting; one more attempt settles it.
    if (!(await branchExists(project.path, task.branch))) return;
    await gitOrNull(project.path, ['worktree', 'prune']);
    if (await this.branchInUse(project.path, task.branch, project.id)) return;
    await gitOrNull(project.path, ['branch', '-D', task.branch]);
  }

  update(
    taskId: string,
    patch: {
      title?: string;
      workflowStatus?: TaskWorkflowStatus;
      pinned?: boolean;
      notes?: string | null;
      unread?: boolean;
      sortOrder?: number;
    },
  ): Task {
    const task = this.get(taskId);
    const values: Array<string | number | null> = [];
    const assignments: string[] = [];

    if (patch.title !== undefined) {
      if (task.kind === 'checkout' || task.slug === MAIN_CHECKOUT_SLUG) {
        throw new NestError('checkout_immutable', 'Main checkout cannot be renamed');
      }
      const title = patch.title.trim();
      if (!title) throw new NestError('invalid_task_title', 'Task title cannot be empty');
      // The slug, the branch and the workspace path stay as they are: they are
      // the task's identity on disk, not part of its label.
      assignments.push('title = ?');
      values.push(title);
    }
    if (patch.workflowStatus !== undefined) {
      assignments.push('workflow_status = ?');
      values.push(patch.workflowStatus);
    }
    if (patch.pinned !== undefined) {
      assignments.push('pinned = ?');
      values.push(patch.pinned ? 1 : 0);
    }
    if (patch.notes !== undefined) {
      const notes = patch.notes === null || patch.notes.trim() === '' ? null : patch.notes;
      assignments.push('notes = ?');
      values.push(notes);
    }
    if (patch.unread !== undefined) {
      assignments.push('unread = ?');
      values.push(patch.unread ? 1 : 0);
    }
    if (patch.sortOrder !== undefined) {
      assignments.push('sort_order = ?');
      values.push(patch.sortOrder);
    }

    if (assignments.length > 0) {
      this.db
        .prepare(`UPDATE tasks SET ${assignments.join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...values, nowIso(), taskId);
    }

    const updated = this.get(taskId);
    this.emit({ type: 'task:updated', task: updated });
    return updated;
  }

  /**
   * Runs the project setup again in an existing worktree: the script and the
   * env files are read fresh, so a fixed script applies without a new task.
   * `setup_error` is rewritten either way, clearing an earlier failure.
   */
  async setup(taskId: string): Promise<Task> {
    const task = this.get(taskId);
    if (task.kind === 'checkout' || task.slug === MAIN_CHECKOUT_SLUG) {
      throw new NestError('checkout_immutable', 'Main checkout does not run worktree setup');
    }
    const project = this.projects.get(task.projectId);
    const workspaceSettings = this.workspaceSettings();
    const setupError = await prepareWorkspace({
      projectPath: project.path,
      workspacePath: task.workspacePath,
      setupScript: project.setupScript,
      copyEnvFiles: workspaceSettings.copyEnvFiles,
    });
    this.db
      .prepare('UPDATE tasks SET setup_error = ?, updated_at = ? WHERE id = ?')
      .run(setupError, nowIso(), taskId);
    const updated = this.get(taskId);
    this.emit({ type: 'task:updated', task: updated });
    return updated;
  }

  /** Hides a task from the active list; its worktree, branch and sessions stay. */
  async archive(taskId: string): Promise<Task> {
    const task = this.get(taskId);
    if (task.kind === 'checkout' || task.slug === MAIN_CHECKOUT_SLUG) {
      throw new NestError('cannot_archive_checkout', 'Main checkout cannot be archived');
    }
    if (task.status === 'archived') return task;

    // A live PTY under an archived task would keep writing to a row the UI no
    // longer lists, so it is stopped first, exactly like removal.
    await this.beforeArchive(task);
    const timestamp = nowIso();
    this.db
      .prepare(
        "UPDATE tasks SET status = 'archived', archived_at = ?, pinned = 0, updated_at = ? WHERE id = ?",
      )
      .run(timestamp, timestamp, taskId);
    const updated = this.get(taskId);
    this.emit({ type: 'task:updated', task: updated });
    return updated;
  }

  restore(taskId: string): Task {
    const task = this.get(taskId);
    if (task.status === 'active') return task;
    this.db
      .prepare(
        "UPDATE tasks SET status = 'active', archived_at = NULL, updated_at = ? WHERE id = ?",
      )
      .run(nowIso(), taskId);
    const updated = this.get(taskId);
    this.emit({ type: 'task:updated', task: updated });
    return updated;
  }

  /** Stores the sidebar order exactly as given: index becomes `sort_order`. */
  reorder(taskIds: string[]): void {
    const update = this.db.prepare('UPDATE tasks SET sort_order = ? WHERE id = ?');
    this.db.exec('BEGIN');
    try {
      taskIds.forEach((taskId, index) => update.run(index, taskId));
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // preserve original error
      }
      throw error;
    }
  }

  /**
   * The workspace path is gone. Only Git's own registration decides whether the
   * row can be cleaned up; the repo-local prune is a repair step, never a
   * substitute for the check that follows it.
   */
  private async removeMissingWorktree(repoPath: string, workspacePath: string): Promise<void> {
    if (!(await this.isRegistered(repoPath, workspacePath))) return;

    await gitOrNull(repoPath, ['worktree', 'prune']);
    if (await this.isRegistered(repoPath, workspacePath)) {
      throw new NestError(
        'worktree_remove_failed',
        `Worktree ${workspacePath} is missing on disk but still registered in ${repoPath}`,
        'Run "git worktree prune" in the repository and retry. The task was kept so ' +
          'its sessions and comments are not lost.',
      );
    }
  }

  /**
   * Undoes the artifacts of a creation that failed before its row existed. A
   * branch is deleted only when this call created it and no worktree uses it,
   * so another task's worktree or branch is never removed.
   */
  private async rollbackCreate(
    repoPath: string,
    worktreePath: string,
    branch: string,
    created: { worktree: boolean; branch: boolean },
    projectId?: string,
  ): Promise<void> {
    if (created.worktree) {
      await gitOrNull(repoPath, ['worktree', 'remove', '--force', worktreePath]);
      await gitOrNull(repoPath, ['worktree', 'prune']);
    }
    if (created.branch && !(await this.branchInUse(repoPath, branch, projectId))) {
      await gitOrNull(repoPath, ['branch', '-D', branch]);
    }
  }

  /**
   * True when the branch is still claimed: by a task row of the project (active,
   * archived or the main checkout), or by a worktree Git still lists on disk.
   * The row check comes first because it answers without spawning git at all,
   * which is the common case for a task that was just deleted.
   */
  private async branchInUse(
    repoPath: string,
    branch: string,
    projectId?: string,
  ): Promise<boolean> {
    const row = (
      projectId
        ? this.db
            .prepare('SELECT 1 AS found FROM tasks WHERE project_id = ? AND branch = ? LIMIT 1')
            .get(projectId, branch)
        : this.db.prepare('SELECT 1 AS found FROM tasks WHERE branch = ? LIMIT 1').get(branch)
    ) as { found: number } | undefined;
    if (row) return true;

    // No row holds it: an orphan worktree on disk may still need the branch.
    const listing = await gitOrNull(repoPath, [
      '-c',
      'core.quotepath=false',
      'worktree',
      'list',
      '--porcelain',
    ]);
    // An unreadable list makes the answer unknown; never delete on a guess.
    if (listing === null) return true;
    return listing.split('\n').some((line) => line.trim() === `branch refs/heads/${branch}`);
  }

  private deleteRow(taskId: string): void {
    // Sessions and comments are removed by the schema cascade.
    this.db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
  }

  /** Whether Git still registers this exact path as a worktree of the repo. */
  private async isRegistered(repoPath: string, workspacePath: string): Promise<boolean> {
    // core.quotepath=false keeps Cyrillic and spaced paths readable; a failed
    // call throws instead of pretending the worktree is unregistered.
    const { stdout } = await git(repoPath, [
      '-c',
      'core.quotepath=false',
      'worktree',
      'list',
      '--porcelain',
    ]);
    const wanted = normalizePath(workspacePath);
    return stdout.split('\n').some((line) => {
      if (!line.startsWith('worktree ')) return false;
      const listed = line.slice('worktree '.length).trim();
      const unquoted =
        listed.startsWith('"') && listed.endsWith('"') && !listed.includes('\\')
          ? listed.slice(1, -1)
          : listed;
      return normalizePath(unquoted) === wanted;
    });
  }

  /** Tracked, staged and untracked changes; only a missing path counts as clean. */
  private async worktreeChanges(workspacePath: string): Promise<string[]> {
    if (!existsSync(workspacePath)) return [];
    let output: string;
    try {
      output = (await git(workspacePath, ['status', '--porcelain'])).stdout;
    } catch (error) {
      throw new NestError(
        'worktree_status_failed',
        `Could not read the status of ${workspacePath}`,
        `${gitDetails(error)}\n\nThe task was kept. Retry once the repository is reachable.`,
      );
    }
    return output
      .split('\n')
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .map((line) => line.slice(3).trim() || line.trim())
      .filter(Boolean);
  }

  /**
   * Fetches and prunes remote refs. Returns false when a remote exists but the
   * fetch did not succeed, so the caller can warn about a stale base instead of
   * failing the creation. A repository without remotes has nothing to fetch and
   * counts as success.
   */
  private async fetch(repoPath: string): Promise<boolean> {
    const remotes = await gitOrNull(repoPath, ['remote']);
    if (!remotes || !remotes.trim()) return true;
    const result = await gitOrNull(repoPath, ['fetch', '--prune'], { timeout: FETCH_TIMEOUT_MS });
    return result !== null;
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof NestError && error.code === 'task_aborted';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function refExists(repoPath: string, ref: string): Promise<boolean> {
  const value = await gitOrNull(repoPath, ['rev-parse', '--verify', ref]);
  return Boolean(value);
}

function gitDetails(error: unknown): string {
  if (error instanceof NestError) return error.details ?? error.message;
  return error instanceof Error ? error.message : String(error);
}

async function branchExists(repoPath: string, branch: string): Promise<boolean> {
  return refExists(repoPath, `refs/heads/${branch}`);
}

/** True only when `dirPath` exists as a directory and contains no entries. */
async function isEmptyDirectory(dirPath: string): Promise<boolean> {
  try {
    const entries = await readdir(dirPath);
    return entries.length === 0;
  } catch {
    return false;
  }
}

/**
 * Creates the worktree root and proves it is a usable directory. A path that
 * cannot be created (a file in the way, a missing drive, no permission) is a
 * structured error for the creation, never a silent switch to another folder.
 */
async function ensureWorktreesRoot(root: string): Promise<void> {
  try {
    await mkdir(root, { recursive: true });
    const info = await stat(root);
    if (!info.isDirectory()) throw new Error('the path is not a directory');
  } catch (error) {
    throw new NestError(
      'worktree_root_unusable',
      `The worktree root ${root} cannot be used`,
      `${error instanceof Error ? error.message : String(error)}\n\n` +
        'Choose another folder in Settings, or clear the field to use the default root.',
    );
  }
}

function sanitizeDir(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/\.+$/g, '') || 'project';
}

/**
 * Containment check on normalized spellings. On Windows the same folder can be
 * spelled with another drive-letter case (`d:\repos` vs `D:\repos`), and a plain
 * `path.relative` treats the two as unrelated, so a worktree inside the
 * repository could slip through. `normalizePath` resolves and lowercases on
 * Windows, which makes the comparison case-insensitive where the filesystem is.
 */
function isPathInside(root: string, target: string): boolean {
  return isInside(normalizePath(root), normalizePath(target));
}

/** Marks a plan's workspace path unusable with the code `create` will throw. */
function workspaceProblem(plan: WorkspacePlan, code: string, error: string): WorkspacePlan {
  return {
    ...plan,
    workspacePathAvailable: false,
    workspacePathError: error,
    workspacePathCode: code,
  };
}

/** Windows reserved device names, with or without an extension. */
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * A folder name has to be one directory, not a path: no separators, no `.` or
 * `..`, no Windows metacharacters, no trailing dot or space and no reserved
 * device name. This is what keeps the join with `parentDir` predictable.
 */
function isValidFolderName(value: string): boolean {
  if (value === '.' || value === '..') return false;
  // eslint-disable-next-line no-control-regex
  if (/[<>:"|?*\\/\u0000-\u001f]/.test(value)) return false;
  if (/[. ]$/.test(value)) return false;
  return !WINDOWS_RESERVED_NAME.test(value);
}

/**
 * Directory for a project's worktrees. The basename alone is not an identity:
 * two checkouts named `repo` would share it, and so would two of their tasks.
 * A short project-id suffix keeps new paths apart; paths already stored on
 * existing tasks are left as they are.
 */
function projectDirName(project: { id: string; name: string }): string {
  return `${sanitizeDir(project.name)}-${project.id.replace(/-/g, '').slice(0, 8)}`;
}
