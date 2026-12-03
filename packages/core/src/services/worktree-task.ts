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
  db.prepare(
    `INSERT INTO tasks (id, project_id, kind, slug, title, branch, base_ref, workspace_path, status, created_at, updated_at)
     VALUES (?, ?, 'worktree', ?, ?, ?, ?, ?, 'active', ?, ?)`,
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
  );
}
