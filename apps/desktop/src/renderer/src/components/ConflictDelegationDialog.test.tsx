import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Session } from '@nest/shared';
import {
  ConflictDelegationDialog,
  type ConflictDelegationDialogProps,
} from './ConflictDelegationDialog';
import { delegationPrompt } from '../state/conflictDelegation';

function session(patch: Partial<Session> & { id: string }): Session {
  return {
    taskId: 'task-a',
    harnessId: 'claude',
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

const prompt = delegationPrompt({
  requestId: 'req-1',
  path: 'src/server.ts',
  mode: 'blocks',
  instruction: 'keep the incoming timeout',
  blocks: [
    {
      blockId: 'block-0',
      startLine: 2,
      endLine: 6,
      currentText: 'mine 1\n',
      incomingText: 'theirs 1\n',
      baseText: null,
      contextBefore: 'start',
      contextAfter: 'middle',
    },
  ],
});

function props(patch: Partial<ConflictDelegationDialogProps> = {}): ConflictDelegationDialogProps {
  return {
    mode: 'blocks',
    path: 'src/server.ts',
    blockCount: 1,
    sessions: [session({ id: 'agent-1' }), session({ id: 'agent-2', harnessId: 'codex' })],
    selectedSessionId: 'agent-1',
    startHarnessId: 'claude',
    startHarnessLabel: 'Claude Code',
    prompt,
    instruction: 'keep the incoming timeout',
    sending: false,
    refusal: null,
    onSelectSession: () => undefined,
    onInstruction: () => undefined,
    onStartSession: () => undefined,
    onSend: () => undefined,
    onCopyPrompt: () => undefined,
    onClose: () => undefined,
    ...patch,
  };
}

function render(patch: Partial<ConflictDelegationDialogProps> = {}): string {
  return renderToStaticMarkup(<ConflictDelegationDialog {...props(patch)} />);
}

describe('conflict delegation dialog', () => {
  it('is a dialog that names the request and previews the prompt', () => {
    const html = render();
    expect(html).toContain('data-testid="conflict-delegate-dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('1 selected block');
    expect(html).toContain('data-testid="conflict-delegate-session"');
    expect(html).toContain('data-testid="conflict-delegate-instruction"');
    expect(html).toContain('data-testid="conflict-delegate-preview"');
    expect(html).toContain('data-testid="conflict-delegate-send-btn"');
    // The preview is the prompt itself, request id included.
    expect(html).toContain('req-1');
    expect(html).toContain('keep the incoming timeout');
    expect(html).toContain('mine 1');
    expect(html).toMatch(/data-testid="conflict-delegate-send-btn"[^>]*>Confirm &amp; Send/);
  });

  it('offers the eligible sessions only, with the chosen one selected', () => {
    const html = render();
    expect(html).toContain('agent-1');
    expect(html).toContain('agent-2');
    expect(html).toMatch(/<option value="agent-1" selected=""/);
  });

  it('never sends without a session, and offers to start one', () => {
    const html = render({ sessions: [], selectedSessionId: null });
    expect(html).toContain('data-testid="conflict-delegate-no-session"');
    expect(html).toContain('data-testid="conflict-delegate-start-session"');
    expect(html).toContain('Claude Code');
    expect(html).not.toContain('data-testid="conflict-delegate-session"');
    expect(html).toMatch(/data-testid="conflict-delegate-send-btn"[^>]*disabled/);
  });

  it('disables starting a session when no agent profile exists', () => {
    const html = render({
      sessions: [],
      selectedSessionId: null,
      startHarnessId: null,
      startHarnessLabel: null,
    });
    expect(html).toMatch(/data-testid="conflict-delegate-start-session"[^>]*disabled/);
    expect(html).toContain('No agent profile is available');
  });

  it('shows a refusal with a copy button', () => {
    const html = render({
      refusal: 'That session is not running. Resume it, or pick another session.',
    });
    expect(html).toContain('data-testid="conflict-delegate-refusal"');
    expect(html).toContain('not running');
    expect(html).toContain('data-testid="conflict-delegate-copy"');
    // A refusal is not the end: the same prompt can be sent again.
    expect(html).not.toMatch(/data-testid="conflict-delegate-send-btn"[^>]*disabled/);
  });

  it('says the send is in flight and blocks a second one', () => {
    const html = render({ sending: true });
    expect(html).toContain('Sending…');
    expect(html).toMatch(/data-testid="conflict-delegate-send-btn"[^>]*disabled/);
  });
});
