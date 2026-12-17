import path from 'node:path';
import { realpathSync } from 'node:fs';
import {
  MAIN_CHECKOUT_SLUG,
  MAIN_CHECKOUT_TITLE,
  newId,
  nowIso,
  type NestEvent,
  type Project,
  type ProjectDiscoveryResult,
  type ProjectBaseCheck,
  type ProjectImportResult,
  type ProjectRoot,
  type Task,
} from '@nest/shared';
import type { Db } from '../db/database.js';
import { NestError } from '../errors.js';
import { branchesNotMatchingBase, currentBranch, resolveDefaultBase } from '../git/base.js';
import {
  canonicalizeExistingDirectory,
  discoverProjects,
  inspectGitDirectory,
  type InspectedGitDirectory,
} from '../git/discover-projects.js';
import { git } from '../git/exec.js';
import {
  toProject,
  toProjectRoot,
  toTask,
  type ProjectRootRow,
  type ProjectRow,
  type TaskRow,
} from './rows.js';
import { normalizeSetupScript } from './setup.js';

export class ProjectService {
  private beforeRemove: (project: Project) => void | Promise<void> = () => {};
  private afterAdd: (project: Project) => void | Promise<void> = () => {};

  constructor(
    private readonly db: Db,
    private readonly emit: (event: NestEvent) => void = () => {},
  ) {}

  /**
   * Runs before a project row is deleted. Composition uses it to stop and verify
   * the PTYs of every task of the project.
   */
  onBeforeRemove(handler: (project: Project) => void | Promise<void>): void {
    this.beforeRemove = handler;
  }

  onAfterAdd(handler: (project: Project) => void | Promise<void>): void {
    this.afterAdd = handler;
  }

  list(): Project[] {
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY sort_order ASC, name COLLATE NOCASE ASC')
      .all() as unknown as ProjectRow[];
    return rows.map(toProject);
  }

  get(projectId: string): Project {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
      ProjectRow | undefined;
    if (!row) throw new NestError('project_not_found', `Project ${projectId} was not found`);
    return toProject(row);
  }

  findByPath(projectPath: string): Project | null {
    const rows = this.db.prepare('SELECT * FROM projects').all() as unknown as ProjectRow[];
    const wanted = pathKeys(projectPath);
    const row = rows.find((candidate) =>
      pathKeys(candidate.path).some((key) => wanted.includes(key)),
    );
    return row ? toProject(row) : null;
  }

  /** Composite roots in the order they were confirmed. */
  listRoots(): ProjectRoot[] {
    const rows = this.db
      .prepare('SELECT * FROM project_roots ORDER BY created_at ASC, id ASC')
      .all() as unknown as ProjectRootRow[];
    return rows.map(toProjectRoot);
  }

  findRootByPath(rootPath: string): ProjectRoot | null {
    const rows = this.db
      .prepare('SELECT * FROM project_roots')
      .all() as unknown as ProjectRootRow[];
    const wanted = pathKeys(rootPath);
    const row = rows.find((candidate) =>
      pathKeys(candidate.path).some((key) => wanted.includes(key)),
    );
    return row ? toProjectRoot(row) : null;
  }

  /**
   * Drops only the composite root row. Projects, tasks and the folders on disk
   * are untouched: a root is a shortcut the user can forget, not an owner.
   */
  removeRoot(rootId: string): void {
    const row = this.db.prepare('SELECT * FROM project_roots WHERE id = ?').get(rootId) as
      ProjectRootRow | undefined;
    if (!row) {
      throw new NestError('project_root_not_found', `Project root ${rootId} was not found`);
    }
    this.db.prepare('DELETE FROM project_roots WHERE id = ?').run(rootId);
  }

  checkout(projectId: string): Task | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE project_id = ? AND kind = 'checkout'")
      .get(projectId) as TaskRow | undefined;
    return row ? toTask(row) : null;
  }

  async add(inputPath: string): Promise<{ project: Project; checkout: Task }> {
    // Discovery classifies the folder with Git itself: a subfolder of a main
    // checkout resolves to that checkout, while linked worktrees and bare
    // repositories are refused because neither can own a checkout task.
    const inspected = await inspectGitDirectory(inputPath);
    const projectPath = mainCheckoutPath(inspected, inputPath);

    if (this.findByPath(projectPath)) {
      throw new NestError('project_exists', `${projectPath} is already added to Nest`);
    }

    if (
      inspected.kind === 'main'
        ? inspected.unborn
        : !(await git(projectPath, ['rev-parse', '--verify', 'HEAD']).catch(() => null))
    ) {
      throw new NestError(
        'empty_repository',
        'Repository has no commits yet. Create an initial commit before adding it to Nest.',
      );
    }

    return this.insertProject(projectPath);
  }

  /**
   * Preview of the repositories below a folder. Nothing is written here: the
   * result is enriched with what the database already knows, so the user sees
   * which candidates are new, already registered, or unusable.
   */
  async discover(inputPath: string): Promise<ProjectDiscoveryResult> {
    const discovery = await discoverProjects(inputPath);
    return {
      rootPath: discovery.rootPath,
      rootName: path.basename(discovery.rootPath) || discovery.rootPath,
      rootAlreadySaved: this.findRootByPath(discovery.rootPath) !== null,
      candidates: discovery.candidates.map((candidate) => {
        const existing = this.findByPath(candidate.path);
        return {
          path: candidate.path,
          relativePath: candidate.relativePath,
          name: candidate.name,
          alreadyAdded: existing !== null,
          existingProjectId: existing?.id ?? null,
          eligible: !candidate.unborn,
          reason: candidate.unborn ? ('empty_repository' as const) : null,
          isSubmodule: candidate.isSubmodule,
        };
      }),
      enclosingRepoPath: discovery.enclosingRepoPath,
      enclosingProjectId: discovery.enclosingRepoPath
        ? (this.findByPath(discovery.enclosingRepoPath)?.id ?? null)
        : null,
      rootIsLinkedWorktree: discovery.rootIsLinkedWorktree,
      warnings: discovery.warnings,
      truncated: discovery.truncated,
      complete: discovery.complete,
    };
  }

  /**
   * Registers the confirmed candidates of a composite root.
   *
   * Every path is revalidated here rather than trusted from the preview: the disk
   * may have changed between the two calls. Each repository is registered in its
   * own transaction, so one bad candidate never rolls back its siblings, and an
   * already registered project is reported as `existing` without touching its
   * rows or its sidebar order.
   */
  async import(input: {
    rootPath: string;
    paths: string[];
    saveRoot?: boolean;
  }): Promise<ProjectImportResult> {
    const canonicalRoot = await canonicalizeExistingDirectory(input.rootPath);
    // The root is stored even when every candidate already exists: confirming a
    // composite root is a durable decision of its own.
    const root = (input.saveRoot ?? true) ? this.saveRoot(canonicalRoot) : null;

    const added: ProjectImportResult['added'] = [];
    const existing: ProjectImportResult['existing'] = [];
    const skipped: ProjectImportResult['skipped'] = [];
    const seen = new Set<string>();

    for (const requested of input.paths) {
      const resolved = path.resolve(canonicalRoot, requested);
      const outsideRelative = path.relative(canonicalRoot, resolved).split(path.sep).join('/');
      const relative = relativeInside(canonicalRoot, resolved);
      if (relative === null) {
        skipped.push({
          path: resolved,
          relativePath: outsideRelative || requested,
          reason: 'outside_root',
          message: `${resolved} is not inside ${canonicalRoot}`,
        });
        continue;
      }

      let candidateDir: string;
      try {
        candidateDir = await canonicalizeExistingDirectory(resolved);
      } catch {
        skipped.push({
          path: resolved,
          relativePath: relative,
          reason: 'not_a_directory',
          message: `${resolved} is not a directory`,
        });
        continue;
      }

      // Resolving aliases can land outside the root (a linked child, a junction),
      // so containment is checked again on the canonical path.
      const canonicalRelative = relativeInside(canonicalRoot, candidateDir);
      if (canonicalRelative === null) {
        skipped.push({
          path: candidateDir,
          relativePath: outsideRelative || requested,
          reason: 'outside_root',
          message: `${candidateDir} is not inside ${canonicalRoot}`,
        });
        continue;
      }

      const key = pathKey(candidateDir);
      if (seen.has(key)) {
        skipped.push({
          path: candidateDir,
          relativePath: canonicalRelative,
          reason: 'duplicate_path',
          message: `${candidateDir} was already confirmed in this import`,
        });
        continue;
      }
      seen.add(key);

      let inspected: InspectedGitDirectory;
      try {
        inspected = await inspectGitDirectory(candidateDir);
      } catch (error) {
        skipped.push({
          path: candidateDir,
          relativePath: canonicalRelative,
          reason: 'not_a_directory',
          message: errorMessage(error),
        });
        continue;
      }

      if (inspected.kind === 'linked_worktree') {
        skipped.push({
          path: candidateDir,
          relativePath: canonicalRelative,
          reason: 'linked_worktree',
          message: 'Linked git worktrees cannot be added as separate projects',
        });
        continue;
      }
      if (inspected.kind === 'nested_inside_repo') {
        const linked = inspected.isLinkedWorktree;
        skipped.push({
          path: candidateDir,
          relativePath: canonicalRelative,
          reason: linked ? 'linked_worktree' : 'not_a_repository',
          message: linked
            ? 'Linked git worktrees cannot be added as separate projects'
            : `${candidateDir} is not the root of a git repository`,
        });
        continue;
      }
      if (inspected.kind === 'bare') {
        skipped.push({
          path: candidateDir,
          relativePath: canonicalRelative,
          reason: 'bare_repository',
          message: 'Bare git repositories cannot be added as projects',
        });
        continue;
      }
      if (inspected.kind === 'not_a_repository') {
        skipped.push({
          path: candidateDir,
          relativePath: canonicalRelative,
          reason: 'not_a_repository',
          message: `${candidateDir} is not a git repository`,
        });
        continue;
      }
      if (inspected.unborn) {
        skipped.push({
          path: candidateDir,
          relativePath: canonicalRelative,
          reason: 'empty_repository',
          message:
            'Repository has no commits yet. Create an initial commit before adding it to Nest.',
        });
        continue;
      }
      const projectPath = inspected.topLevel;

      const registered = this.findByPath(projectPath);
      if (registered) {
        existing.push({
          path: projectPath,
          relativePath: canonicalRelative,
          project: registered,
          checkout: this.checkout(registered.id),
        });
        continue;
      }

      try {
        const created = await this.insertProject(projectPath);
        added.push({
          path: projectPath,
          relativePath: canonicalRelative,
          project: created.project,
          checkout: created.checkout,
        });
      } catch (error) {
        // A parallel import may have registered the same repository first; the
        // UNIQUE path constraint decides, and the loser reports it as existing.
        const raced = isUniqueViolation(error) ? this.findByPath(projectPath) : null;
        if (raced) {
          existing.push({
            path: raced.path,
            relativePath: canonicalRelative,
            project: raced,
            checkout: this.checkout(raced.id),
          });
          continue;
        }
        skipped.push({
          path: projectPath,
          relativePath: canonicalRelative,
          reason: 'insert_failed',
          message: errorMessage(error),
        });
      }
    }

    return { root, added, existing, skipped };
  }

  /** Stores a composite root, reusing the row a previous import created. */
  private saveRoot(canonicalRoot: string): ProjectRoot {
    const existing = this.findRootByPath(canonicalRoot);
    if (existing) return existing;

    const id = newId();
    try {
      this.db
        .prepare('INSERT INTO project_roots (id, path, created_at) VALUES (?, ?, ?)')
        .run(id, canonicalRoot, nowIso());
    } catch (error) {
      const raced = this.findRootByPath(canonicalRoot);
      if (raced) return raced;
      throw error;
    }

    const row = this.db.prepare('SELECT * FROM project_roots WHERE id = ?').get(id) as
      ProjectRootRow | undefined;
    if (!row) {
      throw new NestError('project_root_not_found', `Project root ${id} was not found`);
    }
    return toProjectRoot(row);
  }

  /**
   * Registers one main checkout and its checkout task in a single transaction.
   * The transaction is synchronous on purpose: no other import can interleave
   * between BEGIN and COMMIT, so a failed candidate leaves nothing behind.
   */
  private async insertProject(projectPath: string): Promise<{ project: Project; checkout: Task }> {
    // The base is resolved once, here, and stored: a checkout of another branch
    // later must not silently move where new tasks branch from.
    const [branchResult, defaultBaseRef] = await Promise.all([
      git(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
      resolveDefaultBase(projectPath),
    ]);
    const branch = branchResult.stdout.trim();
    const projectId = newId();
    const checkoutId = newId();
    const createdAt = nowIso();
    const name = path.basename(projectPath) || projectPath;

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          'INSERT INTO projects (id, name, path, default_base_ref, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(projectId, name, projectPath, defaultBaseRef, createdAt);
      this.db
        .prepare(
          `INSERT INTO tasks (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
           VALUES (?, ?, 'checkout', ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          checkoutId,
          projectId,
          MAIN_CHECKOUT_SLUG,
          MAIN_CHECKOUT_TITLE,
          branch,
          projectPath,
          createdAt,
          createdAt,
        );
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // A failed BEGIN leaves nothing to roll back; keep the original error.
      }
      throw error;
    }

    const project = this.get(projectId);
    const checkout = this.checkout(projectId);
    if (!checkout) throw new NestError('checkout_missing', 'Failed to create main checkout');
    await this.afterAdd(project);
    return { project, checkout };
  }

  /**
   * Removes the project and its rows (tasks, sessions, comments, settings).
   * Every live PTY of the project must confirm exit first; if that fails the
   * project stays registered and nothing is deleted. Checkouts and worktrees are
   * never removed from disk here: they stay exactly as they are.
   */
  async remove(projectId: string): Promise<void> {
    const project = this.get(projectId);
    await this.beforeRemove(project);
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
  }

  /**
   * Default base ref of the project, resolved once and then reused. Rows that
   * predate migration 12 have no value yet, so the first read resolves and
   * stores one; a repository that cannot answer (no commit, no HEAD) keeps NULL
   * and `tasks.create` falls back to the current branch as before.
   */
  async ensureDefaultBase(projectId: string): Promise<string | null> {
    const project = this.get(projectId);
    if (project.defaultBaseRef) return project.defaultBaseRef;
    const resolved = await resolveDefaultBase(project.path);
    if (!resolved) return null;
    this.db
      .prepare('UPDATE projects SET default_base_ref = ? WHERE id = ?')
      .run(resolved, projectId);
    return resolved;
  }

  /**
   * Whether the project default base ref (the base new tasks branch from) still
   * fits the project: the main checkout branch and every active worktree branch
   * are that branch or were cut from it.
   */
  async baseCheck(projectId: string): Promise<ProjectBaseCheck> {
    const project = this.get(projectId);
    const mainBranch = await currentBranch(project.path);
    const defaultBaseRef = project.defaultBaseRef;
    if (defaultBaseRef === null) {
      return { defaultBaseRef, mainBranch, mismatchedBranches: [], matches: true };
    }
    const worktreeBranches = (
      this.db
        .prepare(
          `SELECT branch FROM tasks
            WHERE project_id = ? AND kind = 'worktree' AND status = 'active'`,
        )
        .all(projectId) as Array<{ branch: string }>
    ).map((row) => row.branch);
    const mismatchedBranches = await branchesNotMatchingBase(project.path, defaultBaseRef, [
      ...(mainBranch === null ? [] : [mainBranch]),
      ...worktreeBranches,
    ]);
    return {
      defaultBaseRef,
      mainBranch,
      mismatchedBranches,
      matches: mismatchedBranches.length === 0,
    };
  }

  update(
    projectId: string,
    patch: {
      name?: string;
      setupScript?: string | null;
      defaultBaseRef?: string | null;
      hidden?: boolean;
    },
  ): Project {
    this.get(projectId);
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name || name.length > 200) {
        throw new NestError('invalid_project_name', 'Project name must be 1 to 200 characters');
      }
      this.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(name, projectId);
    }
    if (patch.setupScript !== undefined) {
      const script = normalizeSetupScript(patch.setupScript);
      if (script && script.length > 2000) {
        throw new NestError('invalid_setup_script', 'Setup script is too long (max 2000 chars)');
      }
      this.db.prepare('UPDATE projects SET setup_script = ? WHERE id = ?').run(script, projectId);
    }
    if (patch.defaultBaseRef !== undefined) {
      this.db
        .prepare('UPDATE projects SET default_base_ref = ? WHERE id = ?')
        .run(normalizeBaseRef(patch.defaultBaseRef), projectId);
    }
    if (patch.hidden !== undefined) {
      this.db
        .prepare('UPDATE projects SET hidden = ? WHERE id = ?')
        .run(patch.hidden ? 1 : 0, projectId);
    }
    const updated = this.get(projectId);
    this.emit({ type: 'project:updated', project: updated });
    return updated;
  }

  /** Stores the sidebar order exactly as given: index becomes `sort_order`. */
  reorder(projectIds: string[]): void {
    const update = this.db.prepare('UPDATE projects SET sort_order = ? WHERE id = ?');
    this.db.exec('BEGIN');
    try {
      projectIds.forEach((projectId, index) => update.run(index, projectId));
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
}

/** Empty or whitespace-only means "no override": the project falls back to HEAD. */
function normalizeBaseRef(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 250) {
    throw new NestError('invalid_base_ref', 'Base ref is too long (max 250 chars)');
  }
  return trimmed;
}

export function normalizePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * The main checkout `add` may register, or a refusal. A subfolder of a main
 * checkout resolves to that checkout, exactly as before; a linked worktree and a
 * bare repository are refused because neither can own a checkout task.
 */
function mainCheckoutPath(inspected: InspectedGitDirectory, inputPath: string): string {
  switch (inspected.kind) {
    case 'main':
      return inspected.topLevel;
    case 'nested_inside_repo':
      if (inspected.isLinkedWorktree) throw linkedWorktreeError();
      return inspected.topLevel;
    case 'linked_worktree':
      throw linkedWorktreeError();
    case 'bare':
      throw new NestError('bare_repository', 'Bare git repositories cannot be added as projects');
    case 'not_a_repository':
      throw new NestError('not_a_repository', `${path.resolve(inputPath)} is not a git repository`);
  }
}

function linkedWorktreeError(): NestError {
  return new NestError(
    'linked_worktree',
    'Linked git worktrees cannot be added as separate projects',
  );
}

/**
 * Spellings of one location. Aliases (junctions, symlinks, short 8.3 names) and
 * Windows casing resolve to the same key, while a path that no longer exists
 * keeps its resolved spelling so lookups never throw.
 */
function pathKeys(value: string): string[] {
  const keys = [normalizePath(value)];
  try {
    keys.push(normalizePath(realpathSync.native(path.resolve(value))));
  } catch {
    // Missing path: the resolved spelling is the only key there is.
  }
  return keys;
}

/** One comparable key for a path that exists; used to spot duplicates in a batch. */
function pathKey(value: string): string {
  return pathKeys(value)[1] ?? pathKeys(value)[0] ?? normalizePath(value);
}

/**
 * `target` below `root` in URL style (`sub/repo`), `'.'` for the root itself, or
 * null when it is not inside. Compares whole segments, never a string prefix.
 */
function relativeInside(root: string, target: string): string | null {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === '') return '.';
  if (path.isAbsolute(relative)) return null;
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) return null;
  return relative.split(path.sep).join('/');
}

/** The path constraint is the arbiter when two imports race for one repository. */
function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique constraint failed/i.test(message);
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message || 'Registration failed';
}
