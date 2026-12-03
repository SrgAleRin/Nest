import { describe, expect, it } from 'vitest';
import type { DiffFile, DiffHunk, GitCommit, Session } from '@nest/shared';
import {
  ASK_AGENT_INTENTS,
  ROOT_COMMIT_LABEL,
  askAgentDelivered,
  askAgentDeliveryNotice,
  askAgentDraftChanged,
  askAgentFailureMessage,
  askAgentPrompt,
  askAgentRefused,
  askAgentSessions,
  askAgentTargetKey,
  askAgentTitle,
  askCommitContext,
  askFileContext,
  askHunkContext,
  askHunkRanges,
  openAskAgent,
  pickAskAgentSession,
  type AskAgentState,
  type AskAgentTarget,
  type AskFileContext,
  type AskCommitContext,
} from './askAgent';

/**
 * The prompt, the eligibility and the draft of `Ask Agent`.
 *
 * The point of these tests is the contract the dialog shows: the preview is the
 * payload, a commit target never carries a patch, a hunk target does, and a
 * refusal leaves the instruction exactly as the user wrote it.
 */

const COMMIT: GitCommit = {
  hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
  parents: ['0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c'],
  authorName: 'Ada',
  authorEmail: 'ada@example.com',
  authoredAt: '2026-01-01T00:00:00Z',
  committedAt: '2026-01-01T00:00:00Z',
  subject: 'feat: add the retry loop',
  body: '',
  refs: ['HEAD -> main'],
};

const ROOT: GitCommit = {
  ...COMMIT,
  hash: '1111111111111111111111111111111111111111',
  parents: [],
  subject: 'init',
};

function diffFile(patch: Partial<DiffFile> = {}): DiffFile {
  return {
    path: 'src/server.ts',
    oldPath: null,
    status: 'modified',
    staged: false,
    hunks: [],
    additions: 3,
    deletions: 1,
    raw: '',
    ...patch,
  };
}

const HUNK: DiffHunk = {
  header: '@@ -12,4 +12,6 @@ export function retry() {',
  section: 'export function retry() {',
  lines: [
    { type: 'context', oldLine: 12, newLine: 12, text: 'export function retry() {' },
    { type: 'del', oldLine: 13, newLine: null, text: '  return attempt(1);' },
    { type: 'add', oldLine: null, newLine: 13, text: '  return attempt(1, backoff);' },
    { type: 'add', oldLine: null, newLine: 14, text: '  // second attempt' },
    { type: 'context', oldLine: 14, newLine: 15, text: '}' },
  ],
};

function fileContext(patch: Partial<AskFileContext> = {}): AskFileContext {
  return {
    path: 'src/server.ts',
    oldPath: null,
    status: 'modified',
    additions: 3,
    deletions: 1,
    ...patch,
  };
}

function commitContext(patch: Partial<AskCommitContext> = {}): AskCommitContext {
  return {
    hash: COMMIT.hash,
    parentHash: COMMIT.parents[0] ?? null,
    subject: COMMIT.subject,
    files: [fileContext()],
    ...patch,
  };
}

function session(patch: Partial<Session> & { id: string }): Session {
  return {
    taskId: 'task-a',
    harnessId: 'claude',
    title: patch.id,
    status: 'running',
    cwd: 'D:/nest/task-a',
    exitCode: null,
    harnessSessionId: null,
    resumeMode: 'fresh',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  } as Session;
}

describe('ask agent prompt', () => {
  it('names every selected commit by its full hash, its parent and its summary', () => {
    const prompt = askAgentPrompt({
      target: {
        kind: 'commits',
        commits: [
          commitContext(),
          commitContext({
            hash: ROOT.hash,
            parentHash: null,
            subject: 'init',
            files: [],
          }),
        ],
      },
      intent: 'question',
      instruction: 'Which commit introduced the retry loop?',
    });

    expect(prompt).toContain(`Commit: ${COMMIT.hash}`);
    expect(prompt).toContain(`Parent: ${COMMIT.parents[0]}`);
    expect(prompt).toContain('Subject: feat: add the retry loop');
    expect(prompt).toContain(ROOT_COMMIT_LABEL);
    expect(prompt).toContain('Commit: 1111111111111111111111111111111111111111');
    // A commit target sends the file summary and never the patch.
    expect(prompt).toContain('modified src/server.ts (+3 -1)');
    expect(prompt).not.toContain('@@');
    expect(prompt).not.toContain('  return attempt(1);');
    expect(prompt).toContain('Which commit introduced the retry loop?');
  });

  it('sends only the selected commits', () => {
    const selected = commitContext({ hash: 'a'.repeat(40), subject: 'selected' });
    const prompt = askAgentPrompt({
      target: { kind: 'commits', commits: [selected] },
      intent: 'question',
      instruction: '',
    });
    expect(prompt).toContain('selected');
    expect(prompt).not.toContain(COMMIT.hash);
    expect(prompt).not.toContain('feat: add the retry loop');
  });

  it('describes one historical file by ref, status and counts, without its patch', () => {
    const prompt = askAgentPrompt({
      target: { kind: 'file', commit: commitContext(), file: fileContext() },
      intent: 'task',
      instruction: 'Port the retry change to the working tree.',
    });

    expect(prompt).toContain(`Commit: ${COMMIT.hash}`);
    expect(prompt).toContain(`Parent: ${COMMIT.parents[0]}`);
    expect(prompt).toContain('Path: src/server.ts');
    expect(prompt).toContain('Status: modified');
    expect(prompt).toContain('Changes: +3 -1');
    expect(prompt).not.toContain('Old path:');
    expect(prompt).not.toContain('@@');
    expect(prompt).toContain('Port the retry change to the working tree.');
  });

  it('shows the rename as oldPath -> path and keeps the deleted lines of a hunk', () => {
    const renamedFile = diffFile({
      path: 'src/client.ts',
      oldPath: 'src/server.ts',
      status: 'renamed',
      additions: 4,
      deletions: 2,
      hunks: [HUNK],
    });
    const prompt = askAgentPrompt({
      target: {
        kind: 'hunk',
        commit: askCommitContext(COMMIT, [renamedFile]),
        file: askFileContext(renamedFile),
        hunk: askHunkContext(HUNK),
      },
      intent: 'question',
      instruction: 'Why was the single attempt replaced?',
    });

    expect(prompt).toContain('Path: src/client.ts');
    expect(prompt).toContain('Old path: src/server.ts');
    expect(prompt).toContain('Status: renamed');
    expect(prompt).toContain('Changes: +4 -2');
    expect(prompt).toContain('Old lines: 12..14');
    expect(prompt).toContain('New lines: 12..15');
    expect(prompt).toContain('Hunk header: @@ -12,4 +12,6 @@');
    // The hunk is the one target that carries its patch, deleted lines included.
    expect(prompt).toContain('-  return attempt(1);');
    expect(prompt).toContain('+  return attempt(1, backoff);');
    expect(prompt).toContain('@@ -12,4');
  });

  it('tells the agent not to edit anything for a question', () => {
    const base: { target: AskAgentTarget } = {
      target: { kind: 'commits', commits: [commitContext()] },
    };
    const question = askAgentPrompt({ ...base, intent: 'question', instruction: 'Why?' });
    const task = askAgentPrompt({ ...base, intent: 'task', instruction: 'Apply it.' });

    expect(question).toContain('Do NOT edit, create, delete or rename any file');
    expect(question).toContain('Question:');
    expect(question).not.toContain('Task:');

    expect(task).toContain('current working tree');
    expect(task).toContain('history used as context');
    expect(task).toContain('Task:');
    expect(task).not.toContain('Do NOT edit');
    // The two intents are never the same prompt.
    expect(question).not.toBe(task);
  });

  it('is deterministic and is exactly what the send hands to the session', () => {
    const target = { kind: 'file', commit: commitContext(), file: fileContext() } as const;
    const preview = askAgentPrompt({ target, intent: 'task', instruction: 'Do it.' });
    expect(askAgentPrompt({ target, intent: 'task', instruction: 'Do it.' })).toBe(preview);

    // The panel sends `askAgentPrompt(state.draft)`, so the payload is the preview.
    const opened = openAskAgent({
      target,
      sessions: [session({ id: 'agent-a' })],
      taskId: 'task-a',
      selectedSessionId: null,
    });
    const drafted = askAgentDraftChanged(askAgentDraftChanged(opened, { intent: 'task' }), {
      instruction: 'Do it.',
    });
    const payload = askAgentPrompt({
      target: drafted.draft.target,
      intent: drafted.draft.intent,
      instruction: drafted.draft.instruction,
    });
    expect(payload).toBe(preview);
  });

  it('labels the intents the dialog offers', () => {
    expect(ASK_AGENT_INTENTS.map((entry) => entry.label)).toEqual([
      'Ask question (no edits)',
      'Assign task (edit working tree)',
    ]);
  });

  it('titles a selection and keys it', () => {
    expect(askAgentTitle({ kind: 'commits', commits: [commitContext()] })).toBe(
      'Ask an agent about 1 commit',
    );
    expect(
      askAgentTitle({ kind: 'commits', commits: [commitContext(), commitContext({ hash: 'b' })] }),
    ).toBe('Ask an agent about 2 commits');
    expect(
      askAgentTitle({
        kind: 'hunk',
        commit: commitContext(),
        file: fileContext({ oldPath: 'src/old.ts', status: 'renamed' }),
        hunk: askHunkContext(HUNK),
      }),
    ).toBe('Ask an agent about lines 12..14 of src/old.ts -> src/server.ts');

    expect(askAgentTargetKey({ kind: 'commits', commits: [commitContext()] })).toBe(
      `commits:${COMMIT.hash}`,
    );
    expect(
      askAgentTargetKey({
        kind: 'hunk',
        commit: commitContext(),
        file: fileContext(),
        hunk: askHunkContext(HUNK),
      }),
    ).toContain(HUNK.header);
  });
});

describe('ask agent context helpers', () => {
  it('takes only the previous path of a rename', () => {
    expect(askFileContext(diffFile({ oldPath: 'src/old.ts', status: 'renamed' })).oldPath).toBe(
      'src/old.ts',
    );
    expect(askFileContext(diffFile({ oldPath: 'src/old.ts', status: 'modified' })).oldPath).toBe(
      null,
    );
  });

  it('uses the first parent and the root label for a parentless commit', () => {
    const withParent = askCommitContext(COMMIT, [diffFile()]);
    expect(withParent.parentHash).toBe(COMMIT.parents[0]);
    expect(withParent.files).toHaveLength(1);
    expect(askCommitContext(ROOT).parentHash).toBeNull();
    expect(askCommitContext(ROOT).files).toEqual([]);
  });

  it('derives both line ranges of a hunk', () => {
    expect(askHunkRanges(HUNK)).toEqual({ oldStart: 12, oldEnd: 14, newStart: 12, newEnd: 15 });
    // A header without counts still names a range, and the lines fill the rest.
    const single: DiffHunk = {
      header: '@@ -5 +7 @@',
      section: '',
      lines: [{ type: 'add', oldLine: null, newLine: 7, text: 'added' }],
    };
    expect(askHunkRanges(single)).toEqual({ oldStart: 5, oldEnd: 5, newStart: 7, newEnd: 7 });
  });
});

describe('ask agent sessions', () => {
  const sessions = [
    session({ id: 'shell-a', harnessId: 'shell' }),
    session({ id: 'stopped', status: 'exited' }),
    session({ id: 'failed', status: 'failed' }),
    session({ id: 'other-task', taskId: 'task-b' }),
    session({ id: 'booting', status: 'starting', harnessId: 'codex' }),
    session({ id: 'idle-agent', status: 'idle', harnessId: 'codex' }),
    session({ id: 'running-agent' }),
  ];

  it('offers only agent sessions of this task that own a PTY', () => {
    expect(askAgentSessions(sessions, 'task-a').map((item) => item.id)).toEqual([
      'booting',
      'idle-agent',
      'running-agent',
    ]);
  });

  it('preselects the remembered session, else the first eligible one', () => {
    expect(pickAskAgentSession(sessions, 'task-a', 'running-agent')?.id).toBe('running-agent');
    expect(pickAskAgentSession(sessions, 'task-a', 'shell-a')?.id).toBe('booting');
    expect(pickAskAgentSession(sessions, 'task-a', 'other-task')?.id).toBe('booting');
    expect(pickAskAgentSession(sessions, 'task-a', null)?.id).toBe('booting');
    expect(
      pickAskAgentSession([session({ id: 'shell', harnessId: 'shell' })], 'task-a', null),
    ).toBeNull();
  });

  it('opens on a question with no instruction and the chosen session', () => {
    const state = openAskAgent({
      target: { kind: 'commits', commits: [commitContext()] },
      sessions,
      taskId: 'task-a',
      selectedSessionId: 'running-agent',
    });
    expect(state.draft.intent).toBe('question');
    expect(state.draft.instruction).toBe('');
    expect(state.draft.sessionId).toBe('running-agent');
    expect(state.refusal).toBeNull();
    expect(state.delivery).toBeNull();
  });
});

describe('ask agent draft preservation', () => {
  const opened = (): AskAgentState =>
    openAskAgent({
      target: { kind: 'commits', commits: [commitContext()] },
      sessions: [session({ id: 'agent-a', title: 'Claude 1' })],
      taskId: 'task-a',
      selectedSessionId: null,
    });

  it('keeps the instruction and the intent when a send is refused', () => {
    const drafted = askAgentDraftChanged(askAgentDraftChanged(opened(), { intent: 'task' }), {
      instruction: 'Apply the rename here.',
    });
    const refused = askAgentRefused({ ...drafted, sending: true }, 'The session is gone.');

    expect(refused.refusal).toBe('The session is gone.');
    expect(refused.sending).toBe(false);
    expect(refused.draft.instruction).toBe('Apply the rename here.');
    expect(refused.draft.intent).toBe('task');
    expect(refused.draft.sessionId).toBe('agent-a');
    // Nothing was delivered, so no `Open session` action is offered.
    expect(refused.delivery).toBeNull();
  });

  it('remembers a delivered prompt and keeps the draft for the preview', () => {
    const drafted = askAgentDraftChanged(opened(), { instruction: 'Why this loop?' });
    const delivered = askAgentDelivered(drafted, {
      sessionId: 'agent-a',
      sessionTitle: 'Claude 1',
      prompt: 'the prompt',
    });

    expect(delivered.delivery?.sessionId).toBe('agent-a');
    expect(delivered.refusal).toBeNull();
    expect(delivered.draft.instruction).toBe('Why this loop?');
    expect(askAgentDeliveryNotice(delivered.delivery!)).toContain('Claude 1');
  });

  it('explains every refusal code in words', () => {
    expect(askAgentFailureMessage('no_session')).toContain('No agent session');
    expect(askAgentFailureMessage('session_wrong_task')).toContain('another task');
    expect(askAgentFailureMessage('session_not_alive')).toContain('not running');
    expect(askAgentFailureMessage('session_is_shell')).toContain('shell');
    expect(askAgentFailureMessage('session_not_found')).toContain('gone');
    expect(askAgentFailureMessage('empty_prompt')).toContain('empty');
    expect(askAgentFailureMessage('send_failed')).toContain('not sent');
  });
});
