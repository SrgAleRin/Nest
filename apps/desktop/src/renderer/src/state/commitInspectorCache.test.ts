import { expect, it, vi } from 'vitest';
import type { CommitFileChange, NestClient } from '@nest/shared';
import { createCommitInspectorCache } from './commitInspectorCache';

it('shares concurrent and repeat reads without requesting stats or mixing workspaces', async () => {
  let finish!: (files: CommitFileChange[]) => void;
  const invoke = vi
    .fn()
    .mockReturnValueOnce(
      new Promise<CommitFileChange[]>((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce([]);
  const cache = createCommitInspectorCache({ invoke } as unknown as NestClient);
  const read = cache.readFiles('task-a:hash', 'task-a', 'hash');
  expect(cache.readFiles('task-a:hash', 'task-a', 'hash')).toBe(read);
  const files: CommitFileChange[] = [
    { path: 'file.txt', oldPath: null, status: 'added', modeChanged: false },
  ];
  finish(files);
  await expect(read).resolves.toBe(files);
  expect(cache.peekFiles('task-a:hash')).toBe(files);
  await expect(cache.readFiles('task-a:hash', 'task-a', 'hash')).resolves.toBe(files);
  await expect(cache.readFiles('task-b:hash', 'task-b', 'hash')).resolves.toEqual([]);
  expect(invoke.mock.calls).toEqual([
    ['git.commitFiles', { taskId: 'task-a', hash: 'hash' }],
    ['git.commitFiles', { taskId: 'task-b', hash: 'hash' }],
  ]);
});

it('can retry errors and keeps cached stats separate from the file paths', async () => {
  const counts = [{ path: 'file.txt', additions: 1, deletions: 0 }];
  const invoke = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(counts);
  const cache = createCommitInspectorCache({ invoke } as unknown as NestClient);
  await expect(cache.readStats('task:hash', 'task', 'hash')).rejects.toThrow('unavailable');
  await expect(cache.readStats('task:hash', 'task', 'hash')).resolves.toBe(counts);
  expect(cache.peekStats('task:hash')).toBe(counts);
  expect(cache.peekFiles('task:hash')).toBeUndefined();
  expect(invoke).toHaveBeenCalledTimes(2);
});
