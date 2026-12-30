import { describe, expect, it } from 'vitest';
import { DbQueryResultSchema } from './databases.js';
import { TaskPreviewSchema, rpcMethods } from './rpc.js';

const projectId = '11111111-1111-4111-8111-111111111111';

const preview = {
  branch: 'nest/task-1',
  slug: 'task-1',
  workspacePath: 'D:/repos/task-1',
  baseRef: 'main',
  baseSource: 'project' as const,
  baseAvailable: true,
  folderName: 'task-1',
  parentDir: 'D:/repos',
  parentDirSource: 'sibling' as const,
  workspacePathAvailable: true,
  workspacePathError: null,
  branchAvailable: true,
  branchError: null,
};

describe('tasks.preview params', () => {
  it('accepts a bare projectId and an optional title', () => {
    const parsed = rpcMethods['tasks.preview'].params.parse({ projectId });
    expect(parsed).toEqual({ projectId });
  });

  it('accepts explicit parentDir, folderName and branch', () => {
    const parsed = rpcMethods['tasks.preview'].params.parse({
      projectId,
      title: '  My task  ',
      baseRef: 'develop',
      parentDir: '  D:/worktrees  ',
      folderName: '  custom-folder  ',
      branch: '  feat/custom  ',
    });
    expect(parsed).toEqual({
      projectId,
      title: 'My task',
      baseRef: 'develop',
      parentDir: 'D:/worktrees',
      folderName: 'custom-folder',
      branch: 'feat/custom',
    });
  });

  it('rejects blank values', () => {
    expect(() =>
      rpcMethods['tasks.preview'].params.parse({ projectId, parentDir: '   ' }),
    ).toThrow();
    expect(() => rpcMethods['tasks.preview'].params.parse({ projectId, folderName: '' })).toThrow();
    expect(() => rpcMethods['tasks.preview'].params.parse({ projectId, branch: '  ' })).toThrow();
  });
});

describe('tasks.create params', () => {
  it('accepts a minimal request without the new fields', () => {
    const parsed = rpcMethods['tasks.create'].params.parse({
      projectId,
      title: 'My task',
      operationId: 'op-1',
    });
    expect(parsed).toEqual({ projectId, title: 'My task', operationId: 'op-1' });
  });

  it('accepts explicit parentDir, folderName and branch', () => {
    const parsed = rpcMethods['tasks.create'].params.parse({
      projectId,
      title: 'My task',
      baseRef: 'main',
      parentDir: 'D:/worktrees',
      folderName: 'custom-folder',
      branch: 'feat/custom',
      setupScript: null,
      operationId: 'op-1',
    });
    expect(parsed).toEqual({
      projectId,
      title: 'My task',
      baseRef: 'main',
      parentDir: 'D:/worktrees',
      folderName: 'custom-folder',
      branch: 'feat/custom',
      setupScript: null,
      operationId: 'op-1',
    });
  });

  it('requires a title and an operationId', () => {
    expect(() =>
      rpcMethods['tasks.create'].params.parse({ projectId, title: '  ', operationId: 'op-1' }),
    ).toThrow();
    expect(() => rpcMethods['tasks.create'].params.parse({ projectId, title: 'x' })).toThrow();
  });
});

describe('TaskPreviewSchema', () => {
  it('parses a complete preview including the new fields', () => {
    expect(TaskPreviewSchema.parse(preview)).toEqual(preview);
  });

  it('accepts every parentDirSource and nullable error fields', () => {
    for (const parentDirSource of ['explicit', 'settings', 'sibling', 'env'] as const) {
      expect(TaskPreviewSchema.parse({ ...preview, parentDirSource }).parentDirSource).toBe(
        parentDirSource,
      );
    }
    const unavailable = TaskPreviewSchema.parse({
      ...preview,
      folderName: null,
      workspacePathAvailable: false,
      workspacePathError: 'Directory already exists',
      branchAvailable: false,
      branchError: 'Branch already exists',
    });
    expect(unavailable.workspacePathAvailable).toBe(false);
    expect(unavailable.workspacePathError).toBe('Directory already exists');
    expect(unavailable.branchAvailable).toBe(false);
    expect(unavailable.branchError).toBe('Branch already exists');
  });

  it('rejects an unknown parentDirSource', () => {
    expect(() => TaskPreviewSchema.parse({ ...preview, parentDirSource: 'other' })).toThrow();
  });
});

describe('comments.create params', () => {
  const commentParams = {
    taskId: '22222222-2222-4222-8222-222222222222',
    filePath: 'src/a.ts',
    body: 'Looks wrong',
  };

  it('keeps parsing legacy line params without a scope', () => {
    const parsed = rpcMethods['comments.create'].params.parse({
      ...commentParams,
      line: 12,
      endLine: 15,
      side: 'new',
      anchor: { mode: 'unstaged' },
    });
    expect(parsed).toMatchObject({ line: 12, endLine: 15, side: 'new' });
    expect(parsed.scope).toBeUndefined();
  });

  it('accepts a file note without any line field', () => {
    const parsed = rpcMethods['comments.create'].params.parse({
      ...commentParams,
      scope: 'file',
    });
    expect(parsed).toEqual({ ...commentParams, scope: 'file' });
  });

  it('rejects a file note that also carries a line, a side or an anchor', () => {
    const params = rpcMethods['comments.create'].params;
    expect(() => params.parse({ ...commentParams, scope: 'file', line: 3 })).toThrow();
    expect(() => params.parse({ ...commentParams, scope: 'file', side: 'new' })).toThrow();
    expect(() =>
      params.parse({ ...commentParams, scope: 'file', anchor: { mode: 'both' } }),
    ).toThrow();
  });

  it('requires a line and a side for a line note', () => {
    const params = rpcMethods['comments.create'].params;
    expect(() => params.parse({ ...commentParams, side: 'new' })).toThrow();
    expect(() => params.parse({ ...commentParams, line: 3 })).toThrow();
    expect(() => params.parse({ ...commentParams, scope: 'line', side: 'new' })).toThrow();
    expect(() => params.parse({ ...commentParams, scope: 'line', line: 3 })).toThrow();
  });
});

describe('dialog.pickDirectory params', () => {
  it('accepts an empty object', () => {
    expect(rpcMethods['dialog.pickDirectory'].params.parse({})).toEqual({});
  });

  it('accepts an optional defaultPath', () => {
    expect(rpcMethods['dialog.pickDirectory'].params.parse({ defaultPath: 'D:/repos' })).toEqual({
      defaultPath: 'D:/repos',
    });
  });

  it('rejects an empty defaultPath', () => {
    expect(() => rpcMethods['dialog.pickDirectory'].params.parse({ defaultPath: '' })).toThrow();
  });
});

const gitFile = {
  path: 'src/App.tsx',
  oldPath: null,
  copied: false,
  indexStatus: ' ',
  worktreeStatus: 'M',
  conflict: false,
  staged: false,
  unstaged: true,
  untracked: false,
  additions: 12,
  deletions: 4,
  stagedAdditions: null,
  stagedDeletions: null,
  unstagedAdditions: 12,
  unstagedDeletions: 4,
};

const gitStatus = {
  branch: 'main',
  upstream: null,
  ahead: 0,
  behind: 0,
  unborn: false,
  files: [gitFile],
};

describe('git.discardAll params', () => {
  const taskId = 'task-1';

  it('accepts a bare taskId, leaving the side absent', () => {
    const parsed = rpcMethods['git.discardAll'].params.parse({ taskId });
    expect(parsed).toEqual({ taskId });
    expect(parsed.side).toBeUndefined();
  });

  it('accepts each side', () => {
    for (const side of ['staged', 'unstaged', 'both'] as const) {
      expect(rpcMethods['git.discardAll'].params.parse({ taskId, side }).side).toBe(side);
    }
  });

  it('rejects an unknown side', () => {
    expect(() => rpcMethods['git.discardAll'].params.parse({ taskId, side: 'index' })).toThrow();
  });

  it('accepts a result with a status and both counters', () => {
    const parsed = rpcMethods['git.discardAll'].result.parse({
      status: gitStatus,
      discarded: 3,
      skippedConflicts: 0,
    });
    expect(parsed.discarded).toBe(3);
    expect(parsed.skippedConflicts).toBe(0);
    expect(parsed.status.files).toHaveLength(1);
  });

  it('rejects a negative count', () => {
    expect(() =>
      rpcMethods['git.discardAll'].result.parse({
        status: gitStatus,
        discarded: -1,
        skippedConflicts: 0,
      }),
    ).toThrow();
    expect(() =>
      rpcMethods['git.discardAll'].result.parse({
        status: gitStatus,
        discarded: 0,
        skippedConflicts: -2,
      }),
    ).toThrow();
  });

  it('rejects a missing field', () => {
    expect(() =>
      rpcMethods['git.discardAll'].result.parse({ status: gitStatus, discarded: 0 }),
    ).toThrow();
    expect(() => rpcMethods['git.discardAll'].result.parse({ skippedConflicts: 0 })).toThrow();
  });
});

describe('branch diff params', () => {
  const taskId = 'task-1';
  const baseSummary = {
    base: 'main',
    resolvedBaseName: 'main',
    baseSource: 'topology' as const,
    baseRemoteStatus: null,
    headLabel: 'feature',
    mergeBase: null,
    ahead: 0,
    behind: 0,
    commits: [],
    commitsTruncated: false,
    uncommittedCount: 0,
    files: [],
    totalFiles: 0,
    truncated: false,
  };

  it('accepts a bare taskId for the summary and rejects a blank base', () => {
    expect(rpcMethods['git.branchDiffSummary'].params.parse({ taskId })).toEqual({ taskId });
    expect(
      rpcMethods['git.branchDiffSummary'].params.parse({ taskId, base: null }).base,
    ).toBeNull();
    expect(() => rpcMethods['git.branchDiffSummary'].params.parse({ taskId, base: '' })).toThrow();
  });

  it('requires base and path for one file, with an optional oldPath', () => {
    const params = rpcMethods['git.branchDiffFile'].params;
    expect(params.parse({ taskId, base: 'main', path: 'src/a.ts' })).toEqual({
      taskId,
      base: 'main',
      path: 'src/a.ts',
    });
    expect(params.parse({ taskId, base: 'main', path: 'b.ts', oldPath: 'a.ts' }).oldPath).toBe(
      'a.ts',
    );
    // An unborn branch has no base side, so null and an omitted base both pass.
    expect(params.parse({ taskId, base: null, path: 'a.ts' })).toEqual({
      taskId,
      base: null,
      path: 'a.ts',
    });
    expect(params.parse({ taskId, path: 'a.ts' }).base).toBeUndefined();
    expect(() => params.parse({ taskId, base: 'main' })).toThrow();
    expect(() => params.parse({ taskId, base: 'main', path: '' })).toThrow();
  });

  it('requires a non-empty search query', () => {
    const params = rpcMethods['git.branchDiffSearch'].params;
    expect(params.parse({ taskId, base: 'main', query: 'needle' }).query).toBe('needle');
    expect(params.parse({ taskId, base: null, query: 'needle' }).base).toBeNull();
    expect(() => params.parse({ taskId, base: 'main', query: '' })).toThrow();
    expect(() => params.parse({ taskId, base: 'main' })).toThrow();
  });

  it('parses a complete summary and rejects a missing field', () => {
    const result = rpcMethods['git.branchDiffSummary'].result;
    expect(result.parse(baseSummary).base).toBe('main');
    expect(() => result.parse({ ...baseSummary, files: [{ path: 'a.ts' }] })).toThrow();
    const { base: _base, ...incomplete } = baseSummary;
    expect(() => result.parse(incomplete)).toThrow();
  });
});

describe('projects.baseCheck params', () => {
  it('accepts a projectId and rejects an empty one', () => {
    const params = rpcMethods['projects.baseCheck'].params;
    expect(params.parse({ projectId })).toEqual({ projectId });
    expect(() => params.parse({ projectId: '' })).toThrow();
  });

  it('parses a result and rejects one without matches', () => {
    const result = rpcMethods['projects.baseCheck'].result;
    const check = {
      defaultBaseRef: 'origin/main',
      mainBranch: 'develop',
      mismatchedBranches: ['develop'],
      matches: false,
    };
    expect(result.parse(check)).toEqual(check);
    const { matches: _matches, ...incomplete } = check;
    expect(() => result.parse(incomplete)).toThrow();
    const { mismatchedBranches: _mismatched, ...withoutBranches } = check;
    expect(() => result.parse(withoutBranches)).toThrow();
  });
});

describe('files.reveal params', () => {
  it('accepts a task id and a path', () => {
    const parsed = rpcMethods['files.reveal'].params.parse({
      taskId: 'task-1',
      path: 'src/app.ts',
    });
    expect(parsed).toEqual({ taskId: 'task-1', path: 'src/app.ts' });
  });

  it('rejects a missing path and an empty path', () => {
    expect(() => rpcMethods['files.reveal'].params.parse({ taskId: 'task-1' })).toThrow();
    expect(() => rpcMethods['files.reveal'].params.parse({ taskId: 'task-1', path: '' })).toThrow();
  });
});

describe('db.connections.save params', () => {
  const connection = {
    name: 'Local',
    kind: 'postgres' as const,
    host: 'localhost',
    port: 5432,
    username: 'postgres',
  };

  it('accepts a minimal payload with every optional field omitted', () => {
    const parsed = rpcMethods['db.connections.save'].params.parse(connection);
    expect(parsed).toEqual(connection);
  });

  it('rejects a port out of range', () => {
    const params = rpcMethods['db.connections.save'].params;
    expect(() => params.parse({ ...connection, port: 0 })).toThrow();
    expect(() => params.parse({ ...connection, port: 70000 })).toThrow();
  });

  it('trims defaultDatabase and keeps an explicit null', () => {
    const params = rpcMethods['db.connections.save'].params;
    expect(params.parse({ ...connection, defaultDatabase: '  app  ' }).defaultDatabase).toBe('app');
    expect(params.parse({ ...connection, defaultDatabase: null }).defaultDatabase).toBeNull();
  });

  it('normalizes an empty defaultDatabase to null and leaves an omitted one undefined', () => {
    const params = rpcMethods['db.connections.save'].params;
    expect(params.parse({ ...connection, defaultDatabase: '' }).defaultDatabase).toBeNull();
    expect(params.parse({ ...connection, defaultDatabase: '   ' }).defaultDatabase).toBeNull();
    expect(params.parse(connection).defaultDatabase).toBeUndefined();
  });
});

describe('db.test params', () => {
  const test = {
    kind: 'postgres' as const,
    host: 'localhost',
    port: 5432,
    username: 'postgres',
  };

  it('accepts a payload without an id', () => {
    const parsed = rpcMethods['db.test'].params.parse({ ...test, password: 'secret' });
    expect(parsed).toEqual({ ...test, password: 'secret' });
  });

  it('accepts a string id', () => {
    const parsed = rpcMethods['db.test'].params.parse({ ...test, id: 'conn-1' });
    expect(parsed).toEqual({ ...test, id: 'conn-1' });
  });

  it('rejects a non-string id', () => {
    const params = rpcMethods['db.test'].params;
    expect(() => params.parse({ ...test, id: 42 })).toThrow();
    expect(() => params.parse({ ...test, id: null })).toThrow();
  });
});

describe('db.query params', () => {
  const query = {
    sessionId: 'session-1',
    sql: 'select 1',
    queryId: 'query-1',
  };

  it('accepts an in-range maxRows', () => {
    expect(rpcMethods['db.query'].params.parse({ ...query, maxRows: 500 }).maxRows).toBe(500);
  });

  it('rejects a maxRows above the cap', () => {
    expect(() => rpcMethods['db.query'].params.parse({ ...query, maxRows: 5000 })).toThrow();
  });

  it('accepts empty sql so the main process can report it', () => {
    const parsed = rpcMethods['db.query'].params.parse({
      sessionId: 'session-1',
      sql: '',
      queryId: 'query-1',
    });
    expect(parsed.sql).toBe('');
  });
});

describe('DbQueryResultSchema', () => {
  it('parses one ok statement with rows and one error statement', () => {
    const result = DbQueryResultSchema.parse({
      queryId: 'query-1',
      totalMs: 12.5,
      results: [
        {
          index: 0,
          sql: 'select id, name from users',
          status: 'ok',
          columns: [
            { name: 'id', dataType: 'int4', kind: 'number' },
            { name: 'name', dataType: 'text', kind: 'text' },
          ],
          rows: [
            [1, 'Ada'],
            [2, null],
          ],
          rowCount: 2,
          affectedRows: null,
          durationMs: 4.2,
          truncated: false,
          hasMore: false,
          cursorId: null,
          error: null,
        },
        {
          index: 1,
          sql: 'select * from missing_table',
          status: 'error',
          columns: null,
          rows: null,
          rowCount: null,
          affectedRows: null,
          durationMs: 0.3,
          truncated: false,
          hasMore: false,
          cursorId: null,
          error: {
            message: 'relation "missing_table" does not exist',
            code: '42P01',
            position: 15,
            line: 1,
            column: 15,
            detail: null,
            hint: null,
          },
        },
      ],
    });
    expect(result.results).toHaveLength(2);
    expect(result.results[0]?.rows?.[1]?.[1]).toBeNull();
    expect(result.results[0]?.rows?.[0]?.[0]).toBe(1);
    expect(result.results[1]?.error?.code).toBe('42P01');
  });
});

describe('db.databases params', () => {
  it('parses with and without refresh', () => {
    const params = rpcMethods['db.databases'].params;
    expect(params.parse({ connectionId: 'conn-1' })).toEqual({ connectionId: 'conn-1' });
    expect(params.parse({ connectionId: 'conn-1', refresh: true })).toEqual({
      connectionId: 'conn-1',
      refresh: true,
    });
  });
});

describe('db.drafts.save params', () => {
  const draft = { connectionId: 'conn-1', database: 'shop', sql: 'select 1' };

  it('accepts a sql string at the length cap', () => {
    const parsed = rpcMethods['db.drafts.save'].params.parse({
      ...draft,
      sql: 'a'.repeat(1_000_000),
    });
    expect(parsed.sql).toHaveLength(1_000_000);
  });

  it('rejects a sql string above the cap', () => {
    expect(() =>
      rpcMethods['db.drafts.save'].params.parse({ ...draft, sql: 'a'.repeat(1_000_001) }),
    ).toThrow();
  });
});

describe('db.cursor.fetch params', () => {
  it('accepts cursorId alone with both optional fields absent', () => {
    const parsed = rpcMethods['db.cursor.fetch'].params.parse({ cursorId: 'c1' });
    expect(parsed).toEqual({ cursorId: 'c1' });
  });

  it('rejects maxRows outside the allowed range', () => {
    const params = rpcMethods['db.cursor.fetch'].params;
    expect(() => params.parse({ cursorId: 'c1', maxRows: 0 })).toThrow();
    expect(() => params.parse({ cursorId: 'c1', maxRows: 2001 })).toThrow();
  });

  it('rejects a timeoutMs below the floor', () => {
    expect(() =>
      rpcMethods['db.cursor.fetch'].params.parse({ cursorId: 'c1', timeoutMs: 99 }),
    ).toThrow();
  });
});
