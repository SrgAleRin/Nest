import type { CommitFileChange, CommitFileStat, NestClient } from '@nest/shared';

const CACHE_SIZE = 32;

function createCache<T>() {
  const values = new Map<string, T>();
  const pending = new Map<string, Promise<T>>();
  return {
    peek: (key: string) => values.get(key),
    read(key: string, load: () => Promise<T>): Promise<T> {
      const cached = values.get(key);
      if (cached !== undefined) {
        values.delete(key);
        values.set(key, cached);
        return Promise.resolve(cached);
      }
      const existing = pending.get(key);
      if (existing !== undefined) return existing;
      const request = load()
        .then((value) => {
          values.set(key, value);
          if (values.size > CACHE_SIZE) {
            const oldest = values.keys().next();
            if (!oldest.done) values.delete(oldest.value);
          }
          return value;
        })
        .finally(() => pending.delete(key));
      pending.set(key, request);
      return request;
    },
  };
}

export function createCommitInspectorCache(client: NestClient) {
  const files = createCache<CommitFileChange[]>();
  const stats = createCache<CommitFileStat[]>();
  return {
    peekFiles: files.peek,
    peekStats: stats.peek,
    readFiles: (key: string, taskId: string, hash: string) =>
      files.read(key, () => client.invoke('git.commitFiles', { taskId, hash })),
    readStats: (key: string, taskId: string, hash: string) =>
      stats.read(key, () => client.invoke('git.commitStats', { taskId, hash })),
  };
}

const clients = new WeakMap<NestClient, ReturnType<typeof createCommitInspectorCache>>();

export function commitInspectorCache(client: NestClient) {
  let cache = clients.get(client);
  if (!cache) {
    cache = createCommitInspectorCache(client);
    clients.set(client, cache);
  }
  return cache;
}
