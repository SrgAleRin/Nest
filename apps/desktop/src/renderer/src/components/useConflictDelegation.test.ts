import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConflictDelegateBlock, HarnessProfile, NestClient, Session } from '@nest/shared';
import { eligibleDelegationSessions } from '../state/conflictDelegation';
import type { NoticeAction } from '../hooks/useAppBootstrap';
import {
  agentHarnessChoices,
  conflictDelegationParams,
  delegationSessionAfterSessionsChange,
  deliverConflictDelegation,
  startHarnessFor,
} from './useConflictDelegation';
import { SequenceBanner } from './SequenceBanner';

/**
 * The delegation hook's rules, checked without a DOM: eligibility, harness
 * picking, the auto-selection of a session the dialog just started, the exact
 * RPC payload of each of the three targets, and the buttons the panels render.
 */

function session(patch: Partial<Session> & { id: string }): Session {
  return {
    taskId: 'task-a',
    harnessId: 'codex',
    title: patch.id,
    status: 'running',
    cwd: 'D:/nest/task-a',
    exitCode: null,
    harnessSessionId: null,
    resumeMode: 'latest',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function harness(patch: Partial<HarnessProfile> & { id: HarnessProfile['id'] }): HarnessProfile {
  return {
    label: patch.id,
    description: `${patch.id} agent`,
    command: patch.id,
    args: [],
    resumeArgs: [],
    available: true,
    source: 'builtin',
    ...patch,
  };
}

function client(invoke: (method: string, params: unknown) => Promise<unknown>): NestClient {
  return { invoke } as unknown as NestClient;
}

const BLOCK: ConflictDelegateBlock = {
  blockId: 'block-0',
  startLine: 2,
  endLine: 6,
  currentText: 'mine 1\n',
  incomingText: 'theirs 1\n',
  baseText: null,
  contextBefore: 'start',
  contextAfter: 'middle',
};

describe('delegation session eligibility', () => {
  it('offers and accepts a session that is still starting', () => {
    const sessions = [
      session({ id: 'booting', status: 'starting' }),
      session({ id: 'stopped', status: 'exited' }),
      session({ id: 'shell', harnessId: 'shell' }),
    ];
    expect(eligibleDelegationSessions(sessions, 'task-a').map((item) => item.id)).toEqual([
      'booting',
    ]);
  });
});

describe('delegation RPC payload', () => {
  it('carries every conflicted path for an all-files request', () => {
    expect(
      conflictDelegationParams({
        taskId: 'task-a',
        sessionId: 'agent-1',
        mode: 'all',
        paths: ['src/a.ts', 'src/b.ts'],
        operation: 'merge',
        instruction: '  ',
      }),
    ).toEqual({
      taskId: 'task-a',
      sessionId: 'agent-1',
      mode: 'all',
      paths: ['src/a.ts', 'src/b.ts'],
      operation: 'merge',
    });
  });

  it('sends the path alone for a whole-file request, without a file body', () => {
    const params = conflictDelegationParams({
      taskId: 'task-a',
      sessionId: 'agent-1',
      mode: 'file',
      paths: ['src/a.ts'],
      operation: 'rebase',
      instruction: 'keep ours',
    });
    expect(params).toEqual({
      taskId: 'task-a',
      sessionId: 'agent-1',
      mode: 'file',
      paths: ['src/a.ts'],
      operation: 'rebase',
      instruction: 'keep ours',
    });
    expect(params).not.toHaveProperty('fileText');
    expect(params).not.toHaveProperty('blocks');
  });

  it('sends only the selected blocks for a block request', () => {
    expect(
      conflictDelegationParams({
        taskId: 'task-a',
        sessionId: 'agent-1',
        mode: 'blocks',
        paths: ['src/a.ts'],
        instruction: '',
        blocks: [BLOCK],
      }),
    ).toEqual({
      taskId: 'task-a',
      sessionId: 'agent-1',
      mode: 'blocks',
      paths: ['src/a.ts'],
      blocks: [BLOCK],
    });
  });

  it('closes and leaves an Open toast when the send lands', async () => {
    const calls: string[] = [];
    const sent: unknown[] = [];
    const notices: { message: string; action: NoticeAction | undefined }[] = [];
    const refusal = await deliverConflictDelegation({
      client: client(async (method, params) => {
        if (method === 'git.conflict.delegate') sent.push(params);
        return { sent: true, text: 'the prompt' };
      }),
      params: conflictDelegationParams({
        taskId: 'task-a',
        sessionId: 'agent-1',
        mode: 'file',
        paths: ['src/a.ts'],
        instruction: '',
      }),
      displayName: 'Codex #2',
      sessionId: 'agent-1',
      onClose: () => calls.push('close'),
      onSelectSession: (sessionId) => calls.push(`select:${sessionId}`),
      onActivateSurface: (surface) => calls.push(`surface:${surface}`),
      onNotify: (_level, message, action) => notices.push({ message, action }),
    });

    expect(refusal).toBeNull();
    expect(calls).toEqual(['close']);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ mode: 'file', paths: ['src/a.ts'], sessionId: 'agent-1' });
    expect(notices[0]?.message).toBe(
      'Sent conflict resolution task to Codex #2. Review the edited files and mark them resolved when ready.',
    );
    expect(notices[0]?.action?.label).toBe('Open');
    notices[0]?.action?.onClick();
    expect(calls).toEqual(['close', 'select:agent-1', 'surface:terminal']);
  });

  it('keeps the dialog open and never notifies when the session refuses', async () => {
    const calls: string[] = [];
    const notices: string[] = [];
    const refusal = await deliverConflictDelegation({
      client: client(async () => ({ sent: false, reason: 'unsupported_harness', text: 'x' })),
      params: conflictDelegationParams({
        taskId: 'task-a',
        sessionId: 'agent-1',
        mode: 'all',
        paths: ['src/a.ts'],
        instruction: '',
      }),
      displayName: 'Codex #2',
      sessionId: 'agent-1',
      onClose: () => calls.push('close'),
      onSelectSession: () => calls.push('select'),
      onActivateSurface: () => calls.push('surface'),
      onNotify: () => notices.push('notified'),
    });

    expect(refusal).toBe('A plain shell cannot resolve conflicts. Pick an agent session.');
    expect(calls).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('reports a thrown invocation as the refusal text', async () => {
    const refusal = await deliverConflictDelegation({
      client: client(async () => {
        throw new Error('The session is gone.');
      }),
      params: conflictDelegationParams({
        taskId: 'task-a',
        sessionId: 'agent-1',
        mode: 'blocks',
        paths: ['src/a.ts'],
        instruction: '',
        blocks: [BLOCK],
      }),
      displayName: 'Codex #2',
      sessionId: 'agent-1',
      onClose: () => undefined,
      onSelectSession: () => undefined,
      onActivateSurface: () => undefined,
    });
    expect(refusal).toBe('The session is gone.');
  });
});

describe('new session auto-selection', () => {
  const sessions = [session({ id: 'agent-1' }), session({ id: 'agent-2' })];

  it('keeps the session the dialog points at while nothing new appears', () => {
    expect(
      delegationSessionAfterSessionsChange({
        eligible: sessions,
        previousIds: new Set(['agent-1', 'agent-2']),
        sessionId: 'agent-2',
        pendingNewSession: false,
      }),
    ).toEqual({ sessionId: 'agent-2', pendingNewSession: false });
  });

  it('takes the first eligible session for a draft without one', () => {
    expect(
      delegationSessionAfterSessionsChange({
        eligible: sessions,
        previousIds: new Set(),
        sessionId: null,
        pendingNewSession: false,
      }),
    ).toEqual({ sessionId: 'agent-1', pendingNewSession: false });
  });

  it('switches to the session a Start click created, even over an older pick', () => {
    const started = [...sessions, session({ id: 'agent-3', status: 'starting' })];
    expect(
      delegationSessionAfterSessionsChange({
        eligible: started,
        previousIds: new Set(['agent-1', 'agent-2']),
        sessionId: 'agent-1',
        pendingNewSession: true,
      }),
    ).toEqual({ sessionId: 'agent-3', pendingNewSession: false });
  });

  it('waits for the new session instead of dropping the wish', () => {
    expect(
      delegationSessionAfterSessionsChange({
        eligible: sessions,
        previousIds: new Set(['agent-1', 'agent-2']),
        sessionId: 'agent-2',
        pendingNewSession: true,
      }),
    ).toEqual({ sessionId: 'agent-2', pendingNewSession: true });
  });
});

describe('harness picking', () => {
  const profiles = [
    harness({ id: 'shell' }),
    harness({ id: 'claude', label: 'Claude Code' }),
    harness({ id: 'codex', label: 'Codex', available: false }),
  ];

  it('never offers a plain shell, and prefers an available profile', () => {
    expect(agentHarnessChoices(profiles).map((item) => item.id)).toEqual(['claude']);
    // Nothing available: every agent profile stays offered rather than none.
    expect(
      agentHarnessChoices([harness({ id: 'codex', available: false })]).map((i) => i.id),
    ).toEqual(['codex']);
  });

  it('launches the configured default while it is offered, else the first', () => {
    const choices = agentHarnessChoices([
      harness({ id: 'claude', label: 'Claude Code' }),
      harness({ id: 'codex', label: 'Codex' }),
    ]);
    expect(startHarnessFor(choices, 'codex')?.id).toBe('codex');
    expect(startHarnessFor(choices, 'ask')?.id).toBe('claude');
    expect(startHarnessFor(choices, 'shell')?.id).toBe('claude');
    expect(startHarnessFor([], 'claude')).toBeNull();
  });
});

describe('resolve all with agent', () => {
  it('renders in the sequence banner right before Continue', () => {
    const onResolveAllWithAgent = vi.fn();
    const html = renderToStaticMarkup(
      createElement(SequenceBanner, {
        operation: 'merge',
        conflicts: ['src/a.ts', 'src/b.ts'],
        busy: false,
        onContinue: () => undefined,
        onAbort: () => undefined,
        onResolveAllWithAgent,
      }),
    );
    expect(html).toContain('data-testid="sequence-resolve-all-agent"');
    expect(html).toContain('Resolve all with Agent');
    expect(html.indexOf('sequence-resolve-all-agent')).toBeLessThan(
      html.indexOf('sequence-continue'),
    );
    expect(html).toContain('title="Ask an agent to resolve all conflicted files directly on disk"');
  });

  it('leaves the banner alone without the action and with no conflicts', () => {
    const plain = renderToStaticMarkup(
      createElement(SequenceBanner, {
        operation: 'merge',
        conflicts: ['src/a.ts'],
        busy: false,
        onContinue: () => undefined,
        onAbort: () => undefined,
      }),
    );
    expect(plain).not.toContain('sequence-resolve-all-agent');

    const resolved = renderToStaticMarkup(
      createElement(SequenceBanner, {
        operation: 'merge',
        conflicts: [],
        busy: false,
        onContinue: () => undefined,
        onAbort: () => undefined,
        onResolveAllWithAgent: () => undefined,
      }),
    );
    expect(resolved).not.toContain('sequence-resolve-all-agent');
  });
});
