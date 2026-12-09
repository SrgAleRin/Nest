import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HarnessProfile, Session } from '@nest/shared';
import {
  ConflictDelegationDialog,
  conflictDelegationTitle,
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

const HARNESSES: HarnessProfile[] = [
  harness({ id: 'claude', label: 'Claude Code' }),
  harness({ id: 'codex', label: 'Codex' }),
];

const prompt = delegationPrompt({
  mode: 'blocks',
  paths: ['src/server.ts'],
  operation: 'merge',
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
    paths: ['src/server.ts'],
    blockCount: 1,
    sessions: [session({ id: 'agent-1' }), session({ id: 'agent-2', harnessId: 'codex' })],
    selectedSessionId: 'agent-1',
    startHarnessId: 'claude',
    startHarnessLabel: 'Claude Code',
    agentHarnesses: HARNESSES,
    prompt,
    instruction: 'keep the incoming timeout',
    sending: false,
    refusal: null,
    onSelectSession: () => undefined,
    onPickHarness: () => undefined,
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
    // The preview is the prompt itself, with the file it names.
    expect(html).toContain('src/server.ts');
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

  it('offers a new session beside the selector while sessions are open', () => {
    const html = render();
    expect(html).toContain('class="ask-agent-session-row"');
    expect(html).toContain('data-testid="conflict-delegate-start-session"');
    expect(html).toContain('data-testid="conflict-delegate-harness-select"');
    expect(html).toContain('Start Claude Code');
  });

  it('never sends without a session, and offers to start one', () => {
    const html = render({ sessions: [], selectedSessionId: null });
    expect(html).toContain('data-testid="conflict-delegate-no-session"');
    expect(html).toContain('data-testid="conflict-delegate-start-session"');
    expect(html).toContain('class="ask-agent-empty-actions"');
    expect(html).toContain('data-testid="conflict-delegate-copy-prompt"');
    expect(html).toContain('Claude Code');
    expect(html).not.toContain('data-testid="conflict-delegate-session"');
    expect(html).toMatch(/data-testid="conflict-delegate-send-btn"[^>]*disabled/);
  });

  it('hides the harness picker when there is only one agent profile', () => {
    const html = render({ agentHarnesses: HARNESSES.slice(0, 1) });
    expect(html).not.toContain('data-testid="conflict-delegate-harness-select"');
    expect(html).toContain('data-testid="conflict-delegate-start-session"');
  });

  it('disables starting a session when no agent profile exists', () => {
    const html = render({
      sessions: [],
      selectedSessionId: null,
      startHarnessId: null,
      startHarnessLabel: null,
      agentHarnesses: [],
    });
    expect(html).toMatch(/data-testid="conflict-delegate-start-session"[^>]*disabled/);
    expect(html).toContain('Start new agent session');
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

  it('promises that only the working files change', () => {
    expect(render()).toContain(
      'The agent edits the file(s) directly on disk and leaves them unstaged for your review.',
    );
  });

  it('titles each target with what it covers', () => {
    expect(conflictDelegationTitle('all', ['a.ts', 'b.ts'], 0)).toBe(
      'Resolve 2 conflicted files with Agent',
    );
    expect(conflictDelegationTitle('all', ['a.ts'], 0)).toBe(
      'Resolve 1 conflicted file with Agent',
    );
    expect(conflictDelegationTitle('file', ['src/a.ts'], 0)).toBe(
      'Ask an agent to resolve src/a.ts',
    );
    expect(conflictDelegationTitle('file', [], 0)).toBe('Ask an agent to resolve file');
    expect(conflictDelegationTitle('blocks', ['a.ts'], 3)).toBe(
      'Ask an agent to resolve 3 selected blocks',
    );
    expect(conflictDelegationTitle('blocks', ['a.ts'], 1)).toBe(
      'Ask an agent to resolve 1 selected block',
    );
  });
});
