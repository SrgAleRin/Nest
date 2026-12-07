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
