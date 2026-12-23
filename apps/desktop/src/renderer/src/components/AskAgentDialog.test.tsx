import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HarnessProfile, Session } from '@nest/shared';
import { AskAgentDialog, askAgentFooterNote, type AskAgentDialogProps } from './AskAgentDialog';
import {
  askAgentBaseRules,
  askAgentPrompt,
  askAgentRefused,
  openAskAgent,
  type AskAgentState,
  type AskAgentTarget,
} from '../state/askAgent';
import { sessionLabels } from '../sessionLabels';

/**
 * The `Ask Agent` composer as markup: the toggle, the preview and the refusal
 * that keeps the draft.
 *
 * The send rules live in `state/askAgent` and `useAskAgent` and are checked
 * there; this file only checks that the dialog draws the state it is handed.
 */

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

const TARGET: AskAgentTarget = {
  kind: 'commits',
  commits: [
    {
      hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      parentHash: '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c',
      subject: 'feat: add the retry loop',
      files: [],
    },
  ],
};

function state(): AskAgentState {
  return openAskAgent({
    target: TARGET,
    sessions: [session({ id: 'agent-1', title: 'the model' })],
    taskId: 'task-a',
    selectedSessionId: null,
  });
}

function props(patch: Partial<AskAgentDialogProps> = {}): AskAgentDialogProps {
  const current = patch.state ?? state();
  return {
    state: current,
    sessions: [session({ id: 'agent-1', title: 'the model' })],
    prompt: askAgentPrompt({
      target: current.draft.target,
      intent: current.draft.intent,
      instruction: current.draft.instruction,
    }),
    rules:
      current.draft.customRules ?? askAgentBaseRules(current.draft.target, current.draft.intent),
    startHarnessId: 'claude',
    startHarnessLabel: '[CC]',
    onSelectSession: () => undefined,
    onIntent: () => undefined,
    onInstruction: () => undefined,
    onPromptChange: () => undefined,
    onResetPrompt: () => undefined,
    onRulesChange: () => undefined,
    onResetRules: () => undefined,
    onStartSession: () => undefined,
    onSend: () => undefined,
    onCopyPrompt: () => undefined,
    onClose: () => undefined,
    ...patch,
  };
}

function render(patch: Partial<AskAgentDialogProps> = {}): string {
  return renderToStaticMarkup(<AskAgentDialog {...props(patch)} />);
}

/** The whole tag of one element, so attributes can be checked in any order. */
function tag(html: string, testId: string): string {
  const index = html.indexOf(`data-testid="${testId}"`);
  if (index === -1) return '';
  const start = html.lastIndexOf('<', index);
  const end = html.indexOf('>', index);
  return html.slice(start, end + 1);
}

describe('ask agent dialog', () => {
  it('is a dialog that names the selection and previews the exact prompt', () => {
    const html = render();
    expect(html).toContain('data-testid="ask-agent-dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('Ask an agent about 1 commit');
    expect(html).toContain('data-testid="ask-agent-session"');
    expect(html).toContain('data-testid="ask-agent-instruction"');
    expect(html).toContain('data-testid="ask-agent-preview"');
    expect(tag(html, 'ask-agent-preview')).toContain('<textarea');
    expect(html).toContain('data-testid="ask-agent-send-btn"');
    expect(html).not.toContain('data-testid="ask-agent-reset-prompt"');
    expect(html).toContain('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678');
    expect(html).toContain('>Send</button>');
  });

  it('offers both intents and marks the current one', () => {
    const question = render();
    expect(question).toContain('Ask question (no edits)');
    expect(question).toContain('Assign task (edit working tree)');
    expect(tag(question, 'ask-agent-intent-question')).toContain('aria-checked="true"');
    expect(tag(question, 'ask-agent-intent-task')).toContain('aria-checked="false"');

    const task = render({ state: { ...state(), draft: { ...state().draft, intent: 'task' } } });
    expect(tag(task, 'ask-agent-intent-task')).toContain('aria-checked="true"');
    expect(tag(task, 'ask-agent-intent-question')).toContain('aria-checked="false"');
    // The wording of the intent reaches the preview.
    expect(task).toContain('current working tree');
    expect(question).toContain('Do NOT edit');
  });

  it('lists the eligible sessions and preselects the chosen one', () => {
    const html = render();
    expect(html).toContain('data-testid="ask-agent-session"');
    expect(html).toContain('the model');
    expect(html).toContain('<option value="agent-1" selected=""');
  });

  it('never sends without a session and offers to start one', () => {
    const html = render({
      sessions: [],
      state: { ...state(), draft: { ...state().draft, sessionId: null } },
    });
    expect(html).toContain('data-testid="ask-agent-no-session"');
    expect(html).toContain('data-testid="ask-agent-start-session"');
    expect(tag(html, 'ask-agent-send-btn')).toContain('disabled');
    // The prompt can still leave by hand.
    expect(html).toContain('data-testid="ask-agent-copy-prompt"');
  });

  it('shows a refusal with the draft kept and both ways forward', () => {
    const refused = askAgentRefused(
      { ...state(), draft: { ...state().draft, instruction: 'why this loop?' } },
      'That session is not running. Resume it, or pick another session.',
    );
    const html = render({ state: refused });
    expect(html).toContain('data-testid="ask-agent-refusal"');
    expect(html).toContain('not running');
    expect(html).toContain('data-testid="ask-agent-copy"');
    expect(html).toContain('data-testid="ask-agent-start-session"');
    expect(html).toContain('why this loop?');
    expect(tag(html, 'ask-agent-send-btn')).not.toContain('disabled');
    // A refusal never notifies: the dialog stays open with the draft intact.
    expect(html).toContain('data-testid="ask-agent-instruction"');
  });

  it('marks an edited prompt, offers reset and disables the template controls', () => {
    const current = state();
    const edited: AskAgentState = {
      ...current,
      draft: { ...current.draft, customPrompt: 'edited prompt text' },
    };
    const html = render({ state: edited, prompt: 'edited prompt text' });
    expect(html).toContain('edited prompt text');
    expect(html).toContain('data-testid="ask-agent-reset-prompt"');
    expect(html).toContain('data-testid="ask-agent-prompt-hint"');
    expect(tag(html, 'ask-agent-intent-question')).toContain('disabled');
    expect(tag(html, 'ask-agent-intent-task')).toContain('disabled');
    expect(tag(html, 'ask-agent-instruction')).toContain('disabled');
    expect(tag(html, 'ask-agent-send-btn')).not.toContain('disabled');
  });

  it('never sends an empty prompt', () => {
    const html = render({ prompt: '   ' });
    expect(tag(html, 'ask-agent-send-btn')).toContain('disabled');
  });

  it('leaves no stale post-send banner: a success closes the dialog', () => {
    // The composer no longer carries a delivery banner; the toast with `Open`
    // replaces it, so neither id may come back into the markup.
    const html = render();
    expect(html).not.toContain('data-testid="ask-agent-sent"');
    expect(html).not.toContain('data-testid="ask-agent-open-session"');
  });
});

describe('ask agent dialog session labels', () => {
  const fullTask = [
    session({ id: 'codex-1', title: 'Codex', harnessId: 'codex' }),
    session({ id: 'shell-1', title: 'Terminal', harnessId: 'shell', status: 'idle' }),
    session({ id: 'codex-2', title: 'Codex', harnessId: 'codex', status: 'idle' }),
    session({ id: 'claude-1', title: 'Fix retry loop', harnessId: 'claude' }),
  ];
  const harness = (id: HarnessProfile['id'], label: string): HarnessProfile => ({
    id,
    label,
    description: '',
    command: id,
    args: [],
    resumeArgs: [],
    available: true,
    source: 'builtin',
  });
  const labels = sessionLabels(
    fullTask,
    [harness('codex', 'Codex'), harness('claude', 'Claude Code'), harness('shell', 'Terminal')],
    'codex-2',
  );

  it('shows harness, tab label and status, numbered like the tab strip', () => {
    const html = render({
      sessions: fullTask.filter((item) => item.id !== 'shell-1'),
      sessionLabels: labels.options,
      activeSessionId: 'codex-2',
      state: { ...state(), draft: { ...state().draft, sessionId: 'codex-2' } },
    });
    // The shell tab in the strip is why the second agent tab is `#2`.
    expect(html).toContain('Codex · running');
    expect(html).toContain('Codex #2 · idle · active');
    // A custom title keeps the agent CLI in front of it.
    expect(html).toContain('Claude Code — Fix retry loop · running');
    expect(html).not.toContain('<option value="shell-1"');
  });

  it('marks the active tab once and only for the session the workspace shows', () => {
    const html = render({
      sessions: fullTask,
      sessionLabels: labels.options,
      activeSessionId: 'codex-2',
      state: { ...state(), draft: { ...state().draft, sessionId: 'codex-1' } },
    });
    expect(html).toContain('Codex · running</option>');
    expect(html).toContain('Codex #2 · idle · active</option>');
    expect(html).toContain('Claude Code — Fix retry loop · running</option>');
  });
});

describe('ask agent dialog new session', () => {
  const harness = (
    patch: Partial<HarnessProfile> & { id: HarnessProfile['id'] },
  ): HarnessProfile => ({
    label: patch.id,
    description: '',
    command: patch.id,
    args: [],
    resumeArgs: [],
    available: true,
    source: 'builtin',
    ...patch,
  });

  it('offers Start new session while sessions are already open', () => {
    const html = render();
    expect(html).toContain('data-testid="ask-agent-session"');
    expect(html).toContain('data-testid="ask-agent-start-session"');
    expect(html).toContain('Start [CC]');
    // The session selector and the new-session control share one row.
    expect(html).toContain('class="ask-agent-session-row"');
  });

  it('shows a harness picker only when more than one agent is available', () => {
    const single = render({
      agentHarnesses: [harness({ id: 'claude', label: '[CC]' })],
    });
    expect(single).not.toContain('data-testid="ask-agent-harness-select"');

    const several = render({
      agentHarnesses: [
        harness({ id: 'claude', label: '[CC]' }),
        harness({ id: 'codex', label: '[CX]' }),
      ],
    });
    expect(several).toContain('data-testid="ask-agent-harness-select"');
    expect(several).toContain('aria-label="Agent profile for new session"');
    expect(several).toContain('<option value="claude" selected="">[CC]</option>');
    expect(several).toContain('<option value="codex">[CX]</option>');
    expect(several).toContain('data-testid="ask-agent-start-session"');
  });

  it('keeps the start action in the empty state as well', () => {
    const html = render({
      sessions: [],
      state: { ...state(), draft: { ...state().draft, sessionId: null } },
      agentHarnesses: [
        harness({ id: 'claude', label: '[CC]' }),
        harness({ id: 'codex', label: '[CX]' }),
      ],
    });
    expect(html).toContain('data-testid="ask-agent-no-session"');
    expect(html).toContain('data-testid="ask-agent-harness-select"');
    expect(html).toContain('data-testid="ask-agent-start-session"');
  });
});

describe('ask agent dialog wording', () => {
  const WORKTREE_FILE: AskAgentTarget = {
    kind: 'workspace-file',
    file: { path: 'src/app.ts', ref: null, startLine: null, endLine: null, excerpt: null },
  };
  const HISTORICAL_FILE: AskAgentTarget = {
    kind: 'workspace-file',
    file: { path: 'src/app.ts', ref: 'abc123', startLine: 4, endLine: 4, excerpt: 'const x = 1;' },
  };

  function drafted(target: AskAgentTarget, intent: 'question' | 'task'): AskAgentState {
    const opened = openAskAgent({
      target,
      sessions: [session({ id: 'agent-1', title: 'the model' })],
      taskId: 'task-a',
      selectedSessionId: null,
    });
    return { ...opened, draft: { ...opened.draft, intent } };
  }

  it('suggests an example of the file, not of a commit, for a working-tree file', () => {
    const html = render({ state: drafted(WORKTREE_FILE, 'question') });
    expect(html).toContain('What does this file do');
    expect(html).not.toContain('Which of these commits introduced the retry loop');
    expect(html).toContain('No file of the workspace is written by this request.');
    expect(html).not.toContain('the selected history stays read-only context');

    const task = render({ state: drafted(WORKTREE_FILE, 'task') });
    expect(task).toContain('Add the retry loop to this file.');
    expect(task).toContain('may edit this file in the current working tree');
    expect(task).not.toContain('the selected history stays read-only context');
  });

  it('calls a file at a ref read-only context', () => {
    const html = render({ state: drafted(HISTORICAL_FILE, 'question') });
    expect(html).toContain('What did this file do at this revision');
    expect(html).toContain('The file at this revision is read-only context');
    // The historical wording of the selection reaches the footer itself.
    expect(html).toContain('data-testid="ask-agent-foot-note"');
    expect(html.slice(html.indexOf('ask-agent-foot-note'))).toContain('read-only context');

    const task = render({ state: drafted(HISTORICAL_FILE, 'task') });
    expect(task).toContain('Port this revision of the file to the current working tree.');
    expect(task).toContain('the file at this revision stays read-only context');
  });

  it('calls a branch diff read-only context in its own words', () => {
    const BRANCH_FILE: AskAgentTarget = {
      kind: 'branch-diff-file',
      file: {
        path: 'src/app.ts',
        oldPath: null,
        status: 'modified',
        additions: 3,
        deletions: 1,
        base: 'main',
        headLabel: 'feature/retry',
        startLine: null,
        endLine: null,
        excerpt: null,
      },
    };
    const html = render({ state: drafted(BRANCH_FILE, 'question') });
    expect(html).toContain('Ask an agent about src/app.ts (main -&gt; feature/retry)');
    expect(html).toContain('What changed in this file between these branches, and why?');
    expect(html).toContain('The branch diff is read-only context');

    const task = render({ state: drafted(BRANCH_FILE, 'task') });
    expect(task).toContain('Port this branch change to the current working tree.');
    expect(task).toContain('the branch diff stays read-only context');
  });

  it('keeps the commit wording for a history selection', () => {
    const question = render();
    expect(question).toContain('Which of these commits introduced the retry loop, and why?');
    expect(question).toContain('No file of the workspace is written by this request.');

    const task = render({ state: { ...state(), draft: { ...state().draft, intent: 'task' } } });
    expect(task).toContain(
      'Apply the renamed helper from this commit to the current working tree.',
    );
    expect(task).toContain('the selected history stays read-only context');
  });

  it('uses review-note wording and defaults to task intent for working-diff comments', () => {
    const target: AskAgentTarget = {
      kind: 'review-comments',
      comments: [
        {
          id: 'note-1',
          filePath: 'src/app.ts',
          scope: 'line',
          line: 8,
          endLine: 8,
          side: 'new',
          body: 'Handle empty input here.',
        },
      ],
    };
    const opened = openAskAgent({
      target,
      sessions: [
        session({ id: 'agent-1', title: 'Agent One' }),
        session({ id: 'agent-2', title: 'Agent Two' }),
      ],
      taskId: 'task-a',
      selectedSessionId: 'agent-1',
    });
    const html = render({
      state: opened,
      sessions: [
        session({ id: 'agent-1', title: 'Agent One' }),
        session({ id: 'agent-2', title: 'Agent Two' }),
      ],
    });
    expect(html).toContain('Send review note (src/app.ts:8)');
    expect(tag(html, 'ask-agent-intent-task')).toContain('aria-checked="true"');
    expect(html).toContain('Handle empty input here.');
    expect(html).toContain('Agent One');
    expect(html).toContain('Agent Two');
    expect(html).toContain('data-testid="ask-agent-start-session"');
    expect(html).toContain('address the review notes; this request makes no commit');
  });
});

describe('ask agent dialog terminal selection', () => {
  const SELECTION: AskAgentTarget = {
    kind: 'terminal-selection',
    selection: {
      sourceLabel: 'Claude #1',
      excerpt: 'Error: connect ECONNREFUSED 127.0.0.1:5432',
      sourceSessionId: 'agent-1',
    },
  };

  function drafted(intent: 'question' | 'task'): AskAgentState {
    const opened = openAskAgent({
      target: SELECTION,
      sessions: [session({ id: 'agent-1', title: 'the model' })],
      taskId: 'task-a',
      selectedSessionId: null,
    });
    return { ...opened, draft: { ...opened.draft, intent } };
  }

  it('asks a question about captured terminal output', () => {
    const html = render({ state: drafted('question') });

    expect(html).toContain('Ask an agent about output from Claude #1');
    expect(html).toContain('What caused this output, and what does this error mean?');
    expect(html).toContain(
      'The agent answers in the chat. No file of the workspace is written by this request.',
    );
    // The preview is the exact prompt, captured output included.
    expect(html).toContain('Terminal output:');
    expect(html).toContain('Error: connect ECONNREFUSED 127.0.0.1:5432');
    expect(html).toContain('Question:');
    expect(html).not.toContain('the selected history stays read-only context');
  });

  it('assigns a task about captured terminal output', () => {
    const html = render({ state: drafted('task') });

    expect(html).toContain('Fix the issue shown in this terminal output.');
    expect(html).toContain(
      'The agent may edit the current working tree to address this terminal output; this request makes no commit.',
    );
    expect(html).toContain('Task:');
    expect(html).not.toContain('No file of the workspace is written by this request.');
  });
});

describe('ask agent dialog base rules', () => {
  const RULES = 'Intent: carry out the task below.\n\nRules:\n- You may commit the change.';

  function withRules(): AskAgentState {
    const current = state();
    return { ...current, draft: { ...current.draft, customRules: RULES } };
  }

  it('shows the default rules in a collapsed section marked default', () => {
    const html = render();
    expect(html).toContain('data-testid="ask-agent-rules"');
    expect(html).toContain('Base rules');
    expect(html).toContain('data-testid="ask-agent-rules-state">default</span>');
    expect(tag(html, 'ask-agent-rules')).toContain('<details');
    expect(tag(html, 'ask-agent-rules')).not.toContain('open');
    expect(tag(html, 'ask-agent-rules-editor')).toContain('<textarea');
    expect(tag(html, 'ask-agent-rules-editor')).not.toContain('readonly');
    expect(html).toContain('The history below is read-only');
    expect(html).toContain('Hashes are full Git object names');
    expect(html).not.toContain('data-testid="ask-agent-reset-rules"');
  });

  it('marks edited rules, offers reset and leaves intent and instruction usable', () => {
    const current = state();
    const html = render({
      state: withRules(),
      rules: RULES,
      prompt: askAgentPrompt({
        target: current.draft.target,
        intent: current.draft.intent,
        instruction: current.draft.instruction,
        rules: RULES,
      }),
    });

    expect(html).toContain('data-testid="ask-agent-rules-state">edited</span>');
    expect(html).toContain('data-testid="ask-agent-reset-rules"');
    expect(html).toContain('You may commit the change.');
    expect(tag(html, 'ask-agent-intent-question')).not.toContain('disabled');
    expect(tag(html, 'ask-agent-intent-task')).not.toContain('disabled');
    expect(tag(html, 'ask-agent-instruction')).not.toContain('disabled');
    // Choosing an intent replaces the edited rules, and the hint says so.
    expect(tag(html, 'ask-agent-intent-question')).toContain('replaces the edited rules');
    expect(tag(html, 'ask-agent-intent-task')).toContain('replaces the edited rules');
    // The footer no longer promises the default rules.
    expect(html.slice(html.indexOf('ask-agent-foot-note'))).toContain(
      'The agent follows the edited rules above, not the default ones.',
    );
  });

  it('keeps a manual prompt blocking the controls and names it in the footer', () => {
    const current = state();
    const edited: AskAgentState = {
      ...current,
      draft: { ...current.draft, customPrompt: 'edited prompt text' },
    };
    const html = render({ state: edited, prompt: 'edited prompt text' });

    expect(tag(html, 'ask-agent-intent-question')).toContain('disabled');
    expect(tag(html, 'ask-agent-intent-task')).toContain('disabled');
    expect(tag(html, 'ask-agent-instruction')).toContain('disabled');
    expect(html.slice(html.indexOf('ask-agent-foot-note'))).toContain(
      'The agent follows the edited prompt above, not the default rules.',
    );
  });

  it('adds the caveat to the footer only when the user edited something', () => {
    const base = askAgentFooterNote(TARGET, 'question');
    expect(base).toContain('No file of the workspace is written by this request.');
    expect(askAgentFooterNote(TARGET, 'question', 'rules')).toBe(
      `${base} The agent follows the edited rules above, not the default ones.`,
    );
    expect(askAgentFooterNote(TARGET, 'question', 'prompt')).toBe(
      `${base} The agent follows the edited prompt above, not the default rules.`,
    );
  });
});
