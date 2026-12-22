import { useEffect, useRef, useState } from 'react';
import type { NestClient, Project, ProjectBaseCheck, Task } from '@nest/shared';

/** Delay before the first check after mount, keeping startup free of extra git spawns. */
export const BASE_CHECK_INITIAL_DELAY_MS = 1_500;

/** Maximum concurrent `projects.baseCheck` RPCs. */
export const BASE_CHECK_CONCURRENCY = 2;

export interface ProjectBaseChecksOptions {
  /** Delay before the first check after mount, keeping startup free of extra git spawns. */
  initialDelayMs?: number;
  /** Maximum concurrent `projects.baseCheck` RPCs. */
  concurrency?: number;
  /** Project id checked before the rest (typically the selected task's project). */
  priorityProjectId?: string | null;
}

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
 * Checks every project once with bounded concurrency. A failed check is simply
 * absent from the map, so the indicator stays hidden. Cancellation stops new
 * projects from starting; whatever already finished is still returned.
 */
export async function runProjectBaseChecks(
  projectIds: readonly string[],
  checkOne: (projectId: string) => Promise<ProjectBaseCheck>,
  options: {
    concurrency?: number;
    priorityProjectId?: string | null;
    isCancelled?: () => boolean;
  } = {},
): Promise<Record<string, ProjectBaseCheck>> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const projectId of projectIds) {
    if (seen.has(projectId)) continue;
    seen.add(projectId);
    unique.push(projectId);
  }
  const priority = options.priorityProjectId ?? null;
  const ordered =
    priority !== null && seen.has(priority)
      ? [priority, ...unique.filter((projectId) => projectId !== priority)]
      : unique;

  const results: Record<string, ProjectBaseCheck> = {};
  const limit = Math.max(1, Math.floor(options.concurrency ?? BASE_CHECK_CONCURRENCY));
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (options.isCancelled?.()) return;
      const projectId = ordered[cursor];
      cursor += 1;
      if (projectId === undefined) return;
      try {
        results[projectId] = await checkOne(projectId);
      } catch {
        // Failed checks stay out of the map.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, ordered.length) }, () => worker()));
  return results;
}

/**
 * Reads `projects.baseCheck` for every project, once per key change. A failed
 * check is simply absent from the map, so the indicator stays hidden.
 *
 * The very first run after mount waits `initialDelayMs` so app startup stays
 * free of extra git spawns; later key changes run immediately, still bounded by
 * `concurrency`.
 */
export function useProjectBaseChecks(
  client: NestClient,
  projects: readonly Project[],
  tasks: readonly Task[],
  options: ProjectBaseChecksOptions = {},
): Record<string, ProjectBaseCheck> {
  const [checks, setChecks] = useState<Record<string, ProjectBaseCheck>>({});
  const hasRunRef = useRef(false);
  // The priority is read at run time, not at schedule time: switching the
  // selected project must never re-run the check for every project.
  const priorityProjectIdRef = useRef(options.priorityProjectId ?? null);
  priorityProjectIdRef.current = options.priorityProjectId ?? null;
  const key = projectBaseCheckKey(projects, tasks);
  const initialDelayMs = options.initialDelayMs ?? BASE_CHECK_INITIAL_DELAY_MS;
  const concurrency = options.concurrency ?? BASE_CHECK_CONCURRENCY;
  useEffect(() => {
    let cancelled = false;
    const ids = projects.map((project) => project.id);
    if (ids.length === 0) {
      setChecks({});
      return;
    }
    const run = () => {
      if (cancelled) return;
      hasRunRef.current = true;
      void runProjectBaseChecks(
        ids,
        (projectId) => client.invoke('projects.baseCheck', { projectId }),
        {
          concurrency,
          priorityProjectId: priorityProjectIdRef.current,
          isCancelled: () => cancelled,
        },
      ).then((next) => {
        if (cancelled) return;
        setChecks(next);
      });
    };
    if (hasRunRef.current || initialDelayMs <= 0) {
      run();
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setTimeout(run, initialDelayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // `key` encodes every `projects` field the effect reads; `projects` itself
    // is a fresh array on each render.
  }, [client, key, concurrency, initialDelayMs]);
  return checks;
}
