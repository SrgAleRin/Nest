import { useEffect, useMemo, useState } from 'react';
import type { CommitFileStat, NestClient } from '@nest/shared';
import { commitInspectorCache } from '../state/commitInspectorCache';
import { errorMessage } from '../utils';

export function useCommitInspector(client: NestClient, taskId: string | null, hash: string | null) {
  const cache = commitInspectorCache(client);
  const key = taskId === null || hash === null ? null : `${taskId}:${hash}`;
  const [, setRevision] = useState(0);
  const [failure, setFailure] = useState<{ key: string; kind: 'files' | 'stats'; text: string }>();
  const files = key === null ? undefined : cache.peekFiles(key);
  const counts = key === null ? undefined : cache.peekStats(key);
  const needsStats = !!files?.length && counts === undefined;
  const error = key === failure?.key ? failure : undefined;

  useEffect(() => {
    if (key === null || taskId === null || hash === null) return;
    let active = true;
    setFailure(undefined);
    void cache.readFiles(key, taskId, hash).then(
      () => {
        if (active) setRevision((value) => value + 1);
      },
      (reason: unknown) => {
        if (active) setFailure({ key, kind: 'files', text: errorMessage(reason) });
      },
    );
    return () => {
      active = false;
    };
  }, [cache, hash, key, taskId]);

  useEffect(() => {
    if (key === null || taskId === null || hash === null || !needsStats) return;
    let active = true;
    // Render paths first and skip the expensive read when the selection moves on.
    const timer = window.setTimeout(() => {
      void cache.readStats(key, taskId, hash).then(
        () => {
          if (active) setRevision((value) => value + 1);
        },
        (reason: unknown) => {
          if (active) setFailure({ key, kind: 'stats', text: errorMessage(reason) });
        },
      );
    }, 75);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [cache, hash, key, needsStats, taskId]);

  const stats = useMemo<ReadonlyMap<string, CommitFileStat> | undefined>(
    () => (counts === undefined ? undefined : new Map(counts.map((stat) => [stat.path, stat]))),
    [counts],
  );
  return { files, stats, error };
}
