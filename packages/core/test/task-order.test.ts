import { describe, expect, it } from 'vitest';
import { migrate, openDatabase, type Db } from '../src/db/database.js';
import { insertWorktreeTask } from '../src/services/worktree-task.js';

const PROJECT_ID = 'p1';
const PROJECT_PATH = '/tmp/nest-project';

function openTestDb(): Db {
  const db = openDatabase(':memory:');
  migrate(db);
  db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
    PROJECT_ID,
    'project',
    PROJECT_PATH,
    '2024-01-01T00:00:00.000Z',
  );
  return db;
}

function insert(
  db: Db,
  id: string,
  projectId = PROJECT_ID,
  title = id,
): ReturnType<typeof insertWorktreeTask> {
  return insertWorktreeTask(db, {
    id,
    projectId,
    slug: `${projectId}-${id}`,
    title,
    branch: `nest/${id}`,
    baseRef: 'main',
    workspacePath: `/tmp/nest-project/${id}`,
  });
}

function orders(db: Db, projectId = PROJECT_ID): number[] {
  const rows = db
    .prepare('SELECT id, sort_order FROM tasks WHERE project_id = ? ORDER BY sort_order')
    .all(projectId) as Array<{ id: string; sort_order: number }>;
  return rows.map((row) => row.sort_order);
}

describe('insertWorktreeTask sort_order', () => {
  it('appends each new task to the end of its project order', () => {
    const db = openTestDb();
    try {
      insert(db, 't1');
      insert(db, 't2');
      insert(db, 't3');
      expect(orders(db)).toEqual([1, 2, 3]);
    } finally {
      db.close();
    }
  });

  it('keeps an independent sequence per project', () => {
    const db = openTestDb();
    try {
      db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
        'p2',
        'other',
        '/tmp/nest-other',
        '2024-01-01T00:00:00.000Z',
      );
      insert(db, 't1');
      insert(db, 't2');
      insert(db, 't3');
      insert(db, 'u1', 'p2');
      expect(orders(db)).toEqual([1, 2, 3]);
      expect(orders(db, 'p2')).toEqual([1]);
      expect(orders(db, 'p2')).toEqual([1]);
    } finally {
      db.close();
    }
  });

  it('counts archived tasks when picking the next order', () => {
    const db = openTestDb();
    try {
      insert(db, 't1');
      insert(db, 't2');
      insert(db, 't3');
      db.prepare("UPDATE tasks SET status = 'archived' WHERE id = ?").run('t3');
      insert(db, 't4');
      expect(orders(db)).toEqual([1, 2, 3, 4]);
    } finally {
      db.close();
    }
  });

  it('still writes an active worktree task with timestamps', () => {
    const db = openTestDb();
    try {
      insert(db, 't1');
      const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get('t1') as {
        kind: string;
        status: string;
        created_at: string;
        updated_at: string;
        sort_order: number;
      };
      expect(row.kind).toBe('worktree');
      expect(row.status).toBe('active');
      expect(row.created_at.length).toBeGreaterThan(0);
      expect(row.updated_at).toBe(row.created_at);
      expect(row.sort_order).toBe(1);
    } finally {
      db.close();
    }
  });
});
