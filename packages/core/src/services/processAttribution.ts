/**
 * Pure attribution of machine processes to the Nest sessions that launched
 * them. The host hands in one process snapshot (the same rows `system:processes`
 * shows), the pty pid of each live session and its own pid; the result groups
 * the rows under the session that owns them and collects the rest of the Nest
 * tree as `background`.
 *
 * Nothing here reads the process table or the clock: the walk only follows
 * `parentPid`, so a caller can unit test it with plain arrays.
 */

/** One process row, as the system sampler reports it. */
export interface AttributableProcess {
  pid: number;
  /** Pid of the parent process, or `0` when the row did not report one. */
  parentPid: number;
  name: string;
  /** Share of the whole machine's CPU, `0..100`. */
  cpuPercent: number;
  workingSetBytes: number;
  diskReadBytesPerSec: number;
  diskWriteBytesPerSec: number;
}

/** The root process of one live session: its pty pid. */
export interface AttributionRoot {
  sessionId: string;
  rootPid: number;
}

export interface ProcessAttribution {
  /**
   * Processes of each session, the session root first, then descendants in the
   * input order of `processes`. A root that owns nothing (its pid is missing
   * from the snapshot, or an earlier root already reached it) maps to an empty
   * list.
   */
  sessions: Map<string, AttributableProcess[]>;
  /** Descendants of the Nest app that belong to no session. The Nest pid itself is excluded. */
  background: AttributableProcess[];
}

/**
 * Groups `processes` by session root, then by the Nest pid.
 *
 * A process belongs to the first root (in `roots` order) that reaches it: the
 * walk goes down the `parentPid` index from that root and a single `seen` set
 * spans the whole call, so overlapping roots and `parentPid` cycles or a
 * self-parent cannot duplicate or loop. Processes outside the Nest tree that
 * no session root reaches are in neither list, so the caller can keep showing
 * them as machine processes.
 */
export function attributeProcesses(
  processes: readonly AttributableProcess[],
  roots: readonly AttributionRoot[],
  nestPid: number,
): ProcessAttribution {
  const childrenByParent = new Map<number, AttributableProcess[]>();
  const firstByPid = new Map<number, AttributableProcess>();
  for (const process of processes) {
    if (!firstByPid.has(process.pid)) firstByPid.set(process.pid, process);
    const siblings = childrenByParent.get(process.parentPid);
    if (siblings) siblings.push(process);
    else childrenByParent.set(process.parentPid, [process]);
  }

  // Shared by every walk below: a pid is owned by whoever reaches it first.
  const seen = new Set<number>();

  /**
   * Collects the pids reachable from `rootPid`, root included. Iterative so a
   * deep or cyclic parent chain cannot overflow the stack.
   */
  const walk = (rootPid: number): number[] => {
    const root = firstByPid.get(rootPid);
    if (!root) return [];
    const owned: number[] = [];
    const stack: AttributableProcess[] = [root];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || seen.has(current.pid)) continue;
      seen.add(current.pid);
      owned.push(current.pid);
      const children = childrenByParent.get(current.pid);
      if (!children) continue;
      for (const child of children) {
        if (!seen.has(child.pid)) stack.push(child);
      }
    }
    return owned;
  };

  const ownedByPid = new Map<number, string>();
  const groups = new Map<string, { rootPid: number; pids: Set<number> }>();
  for (const root of roots) {
    if (groups.has(root.sessionId)) continue;
    const pids = new Set(walk(root.rootPid));
    for (const pid of pids) ownedByPid.set(pid, root.sessionId);
    groups.set(root.sessionId, { rootPid: root.rootPid, pids });
  }

  // The Nest tree is walked last, so its set only holds what no session claimed.
  const backgroundPids = new Set(walk(nestPid));
  backgroundPids.delete(nestPid);

  const sessions = new Map<string, AttributableProcess[]>();
  const emitted = new Set<number>();
  for (const [sessionId, group] of groups) {
    const rows: AttributableProcess[] = [];
    const root = group.pids.has(group.rootPid) ? firstByPid.get(group.rootPid) : undefined;
    if (root) {
      rows.push(root);
      emitted.add(root.pid);
    }
    sessions.set(sessionId, rows);
  }

  const background: AttributableProcess[] = [];
  for (const process of processes) {
    // A pid that appears twice in the snapshot counts once, at its first row.
    if (emitted.has(process.pid)) continue;
    const sessionId = ownedByPid.get(process.pid);
    if (sessionId !== undefined) {
      sessions.get(sessionId)?.push(process);
      emitted.add(process.pid);
    } else if (backgroundPids.has(process.pid)) {
      background.push(process);
      emitted.add(process.pid);
    }
  }

  return { sessions, background };
}
