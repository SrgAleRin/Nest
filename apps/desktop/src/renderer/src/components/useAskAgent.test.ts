import { describe, expect, it } from 'vitest';
import type { NestClient, Session } from '@nest/shared';
import { askAgentEscapeHandler, askAgentOpenAction, deliverAskAgent } from './useAskAgent';
import type { NoticeAction } from '../hooks/useAppBootstrap';

/** Stable session fixture: a live agent session of the task. */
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

/** Minimal IPC client double for the send transition. */
function client(invoke: (method: string, params: unknown) => Promise<unknown>): NestClient {
  return { invoke } as unknown as NestClient;
}

function keyEvent(key: string): { event: KeyboardEvent; calls: string[] } {
  const calls: string[] = [];
  const event = {
    key,
    defaultPrevented: false,
    preventDefault(): void {
      calls.push('preventDefault');
      (event as { defaultPrevented: boolean }).defaultPrevented = true;
    },
    stopPropagation(): void {
      calls.push('stopPropagation');
    },
  };
  return { event: event as unknown as KeyboardEvent, calls };
}

describe('ask agent escape handler', () => {
  it('closes the dialog on Escape and stops the event', () => {
    let closed = 0;
    const handler = askAgentEscapeHandler(() => {
      closed += 1;
    });
    const { event, calls } = keyEvent('Escape');

    handler(event);

    expect(closed).toBe(1);
    expect(event.defaultPrevented).toBe(true);
    // The panel shortcut behind the dialog must not also act on the key.
    expect(calls).toEqual(['preventDefault', 'stopPropagation']);
  });

  it('ignores every other key', () => {
    let closed = 0;
    const handler = askAgentEscapeHandler(() => {
      closed += 1;
    });
    for (const key of ['Enter', 'Esc', 'a', 'Tab']) {
      const { event, calls } = keyEvent(key);
      handler(event);
      expect(calls).toEqual([]);
    }
    expect(closed).toBe(0);
  });
});

describe('ask agent open action', () => {
  it('opens the terminal tab of the session that received the prompt', () => {
    const calls: string[] = [];
    const action = askAgentOpenAction({
      sessionId: 'agent-1',
      onSelectSession: (sessionId) => calls.push(`select:${sessionId}`),
      onActivateSurface: (surface) => calls.push(`surface:${surface}`),
    });

    expect(action.label).toBe('Open');
    action.onClick();
    expect(calls).toEqual(['select:agent-1', 'surface:terminal']);
  });
});

describe('deliver ask agent', () => {
  it('closes the dialog and leaves a toast with an Open action', async () => {
    const calls: string[] = [];
    const sent: unknown[] = [];
    const notices: {
      level: string;
      message: string;
      action: NoticeAction | undefined;
    }[] = [];

    const refusal = await deliverAskAgent({
      client: client(async (method, params) => {
        if (method === 'sessions.askAgent') sent.push(params);
      }),
      taskId: 'task-a',
      session: session({ id: 'agent-1', title: 'Codex' }),
      displayName: 'Codex #2',
      prompt: 'the prompt',
      onClose: () => calls.push('close'),
      onSelectSession: (sessionId) => calls.push(`select:${sessionId}`),
      onActivateSurface: (surface) => calls.push(`surface:${surface}`),
      onNotify: (level, message, action) => notices.push({ level, message, action }),
    });

    expect(refusal).toBeNull();
    // The dialog closes at once; only the toast keeps the way to the session.
    expect(calls).toEqual(['close']);
    expect(sent).toEqual([{ taskId: 'task-a', sessionId: 'agent-1', prompt: 'the prompt' }]);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.level).toBe('info');
    expect(notices[0]?.message).toBe('Sent to Codex #2');

    const action = notices[0]?.action;
    expect(action?.label).toBe('Open');
    action?.onClick();
    expect(calls).toEqual(['close', 'select:agent-1', 'surface:terminal']);
  });

  it('keeps the dialog open and never notifies when the send fails', async () => {
    const calls: string[] = [];
    const notices: unknown[] = [];

    const refusal = await deliverAskAgent({
      client: client(async () => {
        throw new Error('That session is not running.');
      }),
      taskId: 'task-a',
      session: session({ id: 'agent-1' }),
      displayName: 'Codex #2',
      prompt: 'the prompt',
      onClose: () => calls.push('close'),
      onSelectSession: (sessionId) => calls.push(`select:${sessionId}`),
      onActivateSurface: (surface) => calls.push(`surface:${surface}`),
      onNotify: () => notices.push('notified'),
    });

    expect(refusal).toBe('That session is not running.');
    expect(calls).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('calls onDelivered after a successful send and skips it when the send fails', async () => {
    let delivered = 0;
    const base = {
      taskId: 'task-a',
      session: session({ id: 'agent-1' }),
      displayName: 'Codex #2',
      prompt: 'the prompt',
      onClose: () => {},
      onSelectSession: () => {},
      onActivateSurface: () => {},
      onDelivered: () => {
        delivered += 1;
      },
    };

    const ok = await deliverAskAgent({ ...base, client: client(async () => {}) });
    expect(ok).toBeNull();
    expect(delivered).toBe(1);

    delivered = 0;
    const failed = await deliverAskAgent({
      ...base,
      client: client(async () => {
        throw new Error('nope');
      }),
    });
    expect(failed).toBe('nope');
    // The prompt never left, so nothing was persisted as sent.
    expect(delivered).toBe(0);
  });

  it('still closes and notifies when onDelivered throws', async () => {
    const calls: string[] = [];
    const notices: string[] = [];

    const refusal = await deliverAskAgent({
      client: client(async () => {}),
      taskId: 'task-a',
      session: session({ id: 'agent-1' }),
      displayName: 'Codex #2',
      prompt: 'the prompt',
      onClose: () => calls.push('close'),
      onSelectSession: () => {},
      onActivateSurface: () => {},
      onNotify: () => notices.push('notified'),
      onDelivered: () => {
        throw new Error('persist failed');
      },
    });

    // The send itself succeeded: the side-effect failure must not look like it.
    expect(refusal).toBeNull();
    expect(calls).toEqual(['close']);
    expect(notices).toEqual(['notified']);
  });
});
