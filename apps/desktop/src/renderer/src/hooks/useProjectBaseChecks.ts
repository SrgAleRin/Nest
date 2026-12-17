import { useEffect, useState } from 'react';
import type { NestClient, Project, ProjectBaseCheck, Task } from '@nest/shared';

/** Changes whenever a project base or a main checkout branch changes. */
export function projectBaseCheckKey(projects: readonly Project[], tasks: readonly Task[]): string {
  const parts = projects
    .map((project) => `${project.id}\u0000${project.path}\u0000${project.defaultBaseRef ?? ''}`)
    .join('|');
  const checkouts = tasks
    .filter((task) => task.kind === 'checkout')
    .map((task) => `${task.projectId}\u0000${task.branch}`)
    .sort()
    .join('|');
  return `${parts}||${checkouts}`;
}

/**
 * Reads `projects.baseCheck` for every project, once per key change. A failed
 * check is simply absent from the map, so the indicator stays hidden.
 */
export function useProjectBaseChecks(
  client: NestClient,
  projects: readonly Project[],
  tasks: readonly Task[],
): Record<string, ProjectBaseCheck> {
  const [checks, setChecks] = useState<Record<string, ProjectBaseCheck>>({});
  const key = projectBaseCheckKey(projects, tasks);
  useEffect(() => {
    let cancelled = false;
    const ids = projects.map((project) => project.id);
    if (ids.length === 0) {
      setChecks({});
      return;
    }
    void Promise.all(
      ids.map((projectId) =>
        client.invoke('projects.baseCheck', { projectId }).then(
          (check) => [projectId, check] as const,
          () => null,
        ),
      ),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<string, ProjectBaseCheck> = {};
      for (const entry of entries) {
        if (entry !== null) next[entry[0]] = entry[1];
      }
      setChecks(next);
    });
    return () => {
      cancelled = true;
    };
    // `key` encodes every `projects` field the effect reads; `projects` itself
    // is a fresh array on each render.
  }, [client, key]);
  return checks;
}
