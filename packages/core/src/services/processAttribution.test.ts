import { describe, expect, it } from 'vitest';
import {
  attributeProcesses,
  type AttributableProcess,
  type AttributionRoot,
} from './processAttribution.js';

function processRow(pid: number, parentPid: number, name = `proc-${pid}`): AttributableProcess {
  return {
    pid,
    parentPid,
    name,
    cpuPercent: 1,
    workingSetBytes: 1024,
    diskReadBytesPerSec: 0,
    diskWriteBytesPerSec: 0,
  };
}

function pidsOf(rows: readonly AttributableProcess[] | undefined): number[] {
  return (rows ?? []).map((row) => row.pid);
}

describe('attributeProcesses', () => {
  it('walks a three-level chain under one session', () => {
    const processes = [
      processRow(10, 1, 'cmd.exe'),
      processRow(20, 10, 'node.exe'),
      processRow(30, 20, 'codex.exe'),
    ];
    const roots: AttributionRoot[] = [{ sessionId: 'session-a', rootPid: 10 }];

    const result = attributeProcesses(processes, roots, 1);

    expect(pidsOf(result.sessions.get('session-a'))).toEqual([10, 20, 30]);
    expect(result.sessions.get('session-a')?.map((row) => row.name)).toEqual([
      'cmd.exe',
      'node.exe',
      'codex.exe',
    ]);
    expect(result.background).toEqual([]);
  });

  it('keeps two sessions apart', () => {
    const processes = [
      processRow(10, 1),
      processRow(11, 10),
      processRow(200, 1),
      processRow(201, 200),
      processRow(202, 201),
    ];
    const roots: AttributionRoot[] = [
      { sessionId: 'session-a', rootPid: 10 },
      { sessionId: 'session-b', rootPid: 200 },
    ];

    const result = attributeProcesses(processes, roots, 1);

    expect(pidsOf(result.sessions.get('session-a'))).toEqual([10, 11]);
    expect(pidsOf(result.sessions.get('session-b'))).toEqual([200, 201, 202]);
    expect(result.background).toEqual([]);
  });

  it('gives a process reached by two roots to the first root only', () => {
    // 200 is a child of session-a's root 10, and is also listed as a root.
    const processes = [processRow(10, 1), processRow(200, 10), processRow(201, 200)];
    const roots: AttributionRoot[] = [
      { sessionId: 'session-a', rootPid: 10 },
      { sessionId: 'session-b', rootPid: 200 },
    ];

    const result = attributeProcesses(processes, roots, 1);

    expect(pidsOf(result.sessions.get('session-a'))).toEqual([10, 200, 201]);
    expect(result.sessions.get('session-b')).toEqual([]);
  });

  it('makes a session whose root is missing own nothing', () => {
    const processes = [processRow(10, 1), processRow(11, 10)];
    const roots: AttributionRoot[] = [
      { sessionId: 'session-a', rootPid: 10 },
      { sessionId: 'gone', rootPid: 999 },
    ];

    const result = attributeProcesses(processes, roots, 1);

    expect(pidsOf(result.sessions.get('session-a'))).toEqual([10, 11]);
    expect(result.sessions.get('gone')).toEqual([]);
    expect(result.background).toEqual([]);
  });

  it('puts the session root first and the descendants in input order', () => {
    // The snapshot lists the grandchildren before the root and the middle.
    const processes = [
      processRow(30, 20),
      processRow(20, 10),
      processRow(40, 20),
      processRow(10, 1),
    ];
    const roots: AttributionRoot[] = [{ sessionId: 'session-a', rootPid: 10 }];

    const result = attributeProcesses(processes, roots, 1);

    expect(pidsOf(result.sessions.get('session-a'))).toEqual([10, 30, 20, 40]);
  });

  it('collects Nest descendants that belong to no session as background', () => {
    const processes = [
      processRow(1, 0, 'nest.exe'),
      processRow(10, 1, 'cmd.exe'),
      processRow(50, 1, 'git.exe'),
      processRow(51, 50, 'git-remote.exe'),
      processRow(60, 1, 'conhost.exe'),
    ];
    const roots: AttributionRoot[] = [{ sessionId: 'session-a', rootPid: 10 }];

    const result = attributeProcesses(processes, roots, 1);

    expect(pidsOf(result.sessions.get('session-a'))).toEqual([10]);
    expect(pidsOf(result.background)).toEqual([50, 51, 60]);
  });

  it('never lists the Nest pid itself in background', () => {
    const processes = [processRow(1, 0, 'nest.exe'), processRow(50, 1, 'git.exe')];

    const background = attributeProcesses(processes, [], 1);
    expect(pidsOf(background.background)).toEqual([50]);

    // A session root is a child of Nest, so background must not repeat it.
    const result = attributeProcesses(processes, [{ sessionId: 'session-a', rootPid: 50 }], 1);
    expect(pidsOf(result.sessions.get('session-a'))).toEqual([50]);
    expect(result.background).toEqual([]);
  });

  it('leaves processes outside the Nest tree unattributed', () => {
    const processes = [
      processRow(1, 0, 'nest.exe'),
      processRow(500, 400, 'explorer.exe'),
      processRow(501, 500, 'notepad.exe'),
    ];
    const roots: AttributionRoot[] = [{ sessionId: 'session-a', rootPid: 10 }];

    const result = attributeProcesses(processes, roots, 1);

    expect(result.sessions.get('session-a')).toEqual([]);
    expect(result.background).toEqual([]);
  });

  it('terminates on a parentPid cycle and a self-parent', () => {
    const processes = [
      processRow(10, 1, 'cmd.exe'),
      // 21 and 22 are each other's parent; 23 is its own parent.
      processRow(21, 22),
      processRow(22, 21),
      processRow(23, 23),
      // Reachable only through a cycle hanging off the session root.
      processRow(24, 10),
      processRow(24, 24),
    ];
    const roots: AttributionRoot[] = [{ sessionId: 'session-a', rootPid: 10 }];

    const result = attributeProcesses(processes, roots, 1);

    // 21 and 22 are not reachable from 10, so they stay out of every group.
    expect(pidsOf(result.sessions.get('session-a'))).toEqual([10, 24]);
    expect(result.background).toEqual([]);

    // A cycle rooted at the session root must not loop either.
    const cyclic = [
      processRow(100, 1, 'cmd.exe'),
      processRow(101, 100),
      processRow(102, 101),
      processRow(101, 102),
    ];
    const cyclicResult = attributeProcesses(cyclic, [{ sessionId: 'session-c', rootPid: 100 }], 1);
    expect(pidsOf(cyclicResult.sessions.get('session-c'))).toEqual([100, 101, 102]);
  });

  it('counts a pid that appears twice in the input once', () => {
    const first = processRow(20, 10, 'node.exe');
    const second = processRow(20, 10, 'node-duplicate.exe');
    const processes = [processRow(10, 1, 'cmd.exe'), first, second];
    const roots: AttributionRoot[] = [{ sessionId: 'session-a', rootPid: 10 }];

    const result = attributeProcesses(processes, roots, 1);

    expect(result.sessions.get('session-a')).toEqual([processes[0], first]);
    expect(pidsOf(result.sessions.get('session-a'))).toEqual([10, 20]);
  });

  it('does not let a duplicate pid in the background appear twice', () => {
    const first = processRow(50, 1, 'git.exe');
    const second = processRow(50, 1, 'git-copy.exe');
    const processes = [processRow(1, 0, 'nest.exe'), first, second];

    const result = attributeProcesses(processes, [], 1);

    expect(result.background).toEqual([first]);
  });
});
