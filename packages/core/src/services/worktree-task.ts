import { nowIso, slugify, type Task } from '@nest/shared';
import type { Db } from '../db/database.js';

export function nextTaskSlug(title: string, existing: ReadonlySet<string>): string {
  const base = slugify(title);
  let slug = base === 'main' ? 'main-task' : base;
  for (let counter = 2; existing.has(slug); counter += 1) slug = `${base}-${counter}`;
  return slug;
}

export function insertWorktreeTask(
  db: Db,
  task: Pick<Task, 'id' | 'projectId' | 'slug' | 'title' | 'branch' | 'baseRef' | 'workspacePath'>,
): void {
  const timestamp = nowIso();
  // A new task always lands at the end of its project's manual order, whatever
  // the user dragged before: the sidebar sorts by `sort_order`, so the default
  // 0 would put it on top. Archived rows count too, because a restored task
  // keeps its own `sort_order` and must not collide with a fresh one.
  db.exec('BEGIN');
  try {
    const next = db
      .prepare('SELECT COALESCE(MAX(sort_order), 0) AS last FROM tasks WHERE project_id = ?')
      .get(task.projectId) as { last: number | bigint } | undefined;
    const sortOrder = Number(next?.last ?? 0) + 1;
    db.prepare(
      `INSERT INTO tasks (id, project_id, kind, slug, title, branch, base_ref, workspace_path, status, created_at, updated_at, sort_order)
       VALUES (?, ?, 'worktree', ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(
      task.id,
      task.projectId,
      task.slug,
      task.title,
      task.branch,
      task.baseRef,
      task.workspacePath,
      timestamp,
      timestamp,
      sortOrder,
    );
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // preserve original error
    }
    throw error;
  }
}
