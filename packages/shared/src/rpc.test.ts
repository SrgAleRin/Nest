import { describe, expect, it } from 'vitest';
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
