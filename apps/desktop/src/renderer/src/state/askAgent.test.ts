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

describe('ask agent about lines of a historical diff', () => {
  const lines = {
    side: 'new' as const,
    startLine: 13,
    endLine: 14,
    excerpt: '+  return attempt(1, backoff);\n+  // second attempt',
  };

  function historyLinesTarget(
    patch: Partial<{ side: 'old' | 'new'; startLine: number; endLine: number; excerpt: string }> = {},
  ): AskAgentTarget {
    return {
      kind: 'history-lines',
      commit: commitContext(),
      file: fileContext(),
      lines: { ...lines, ...patch },
    };
  }

  it('names the commit, the file, the side and the selected lines', () => {
    const prompt = askAgentPrompt({
      target: historyLinesTarget(),
      intent: 'question',
      instruction: 'Why two attempts?',
    });

    expect(prompt).toContain('You are helping with the history of a Git repository');
    expect(prompt).toContain(`Commit: ${COMMIT.hash}`);
    expect(prompt).toContain('Path: src/server.ts');
    expect(prompt).toContain('Status: modified');
    expect(prompt).toContain('Changes: +3 -1');
    expect(prompt).toContain('Side: new');
    expect(prompt).toContain('Lines: 13..14');
    expect(prompt).toContain('Excerpt:');
    expect(prompt).toContain('+  return attempt(1, backoff);');
    // The selection is the only patch a line target carries.
    expect(prompt).not.toContain('Hunk header:');
    expect(prompt).toContain('Why two attempts?');
  });

  it('writes a single line without a range and keeps the old side', () => {
    const prompt = askAgentPrompt({
      target: historyLinesTarget({ side: 'old', startLine: 42, endLine: 42, excerpt: '-old' }),
      intent: 'task',
      instruction: 'Restore this line.',
    });
    expect(prompt).toContain('Side: old');
    expect(prompt).toContain('Lines: 42');
    expect(prompt).not.toContain('Lines: 42..42');
    expect(prompt).toContain('-old');
    expect(prompt).toContain('Task:');
  });

  it('titles and keys a line selection uniquely', () => {
    expect(askAgentTitle(historyLinesTarget())).toBe(
      'Ask an agent about lines 13..14 of src/server.ts',
    );
    expect(askAgentTitle(historyLinesTarget({ startLine: 42, endLine: 42 }))).toBe(
      'Ask an agent about line 42 of src/server.ts',
    );
    expect(askAgentTargetKey(historyLinesTarget())).toBe(
      `history-lines:${COMMIT.hash}:src/server.ts:new:13..14`,
    );
    expect(askAgentTargetKey(historyLinesTarget({ side: 'old' }))).toContain(':old:13..14');
    // Two ranges of the same file never share a key.
    expect(askAgentTargetKey(historyLinesTarget())).not.toBe(
      askAgentTargetKey(historyLinesTarget({ startLine: 20, endLine: 21 })),
    );
  });
});

describe('ask agent about a workspace file', () => {
  function workspaceFile(
    patch: Partial<{
      ref: string | null;
      startLine: number | null;
      endLine: number | null;
      excerpt: string | null;
    }> = {},
  ): AskAgentTarget {
    return {
      kind: 'workspace-file',
      file: {
        path: 'src/app.ts',
        ref: null,
        startLine: null,
        endLine: null,
        excerpt: null,
        ...patch,
      },
    };
  }

  it('describes the whole working-tree file without its contents', () => {
    const prompt = askAgentPrompt({
      target: workspaceFile(),
      intent: 'question',
      instruction: 'What does this module own?',
    });

    expect(prompt).toContain('You are helping with a file in a Nest workspace.');
    expect(prompt).toContain('Do NOT edit, create, delete or rename any file');
    expect(prompt).toContain('Path: src/app.ts');
    expect(prompt).not.toContain('Ref:');
    expect(prompt).not.toContain('Lines:');
    expect(prompt).toContain('read the file in the workspace');
    expect(prompt).toContain('Question:');
    expect(prompt).toContain('What does this module own?');
    // A working-tree question is not a history question.
    expect(prompt).not.toContain('You are helping with the history');
  });

  it('sends the selected lines of a working-tree file', () => {
    const prompt = askAgentPrompt({
      target: workspaceFile({
        startLine: 10,
        endLine: 14,
        excerpt: 'one\ntwo\nthree\nfour\nfive',
      }),
      intent: 'question',
      instruction: 'What do these lines do?',
    });

    expect(prompt).toContain('Lines: 10..14');
    expect(prompt).toContain('Excerpt:');
    expect(prompt).toContain('three');
    expect(prompt).not.toContain('read the file in the workspace');
  });

  it('writes a single line as one number', () => {
    const prompt = askAgentPrompt({
      target: workspaceFile({ startLine: 10, endLine: 10, excerpt: 'const x = 1;' }),
      intent: 'question',
      instruction: '',
    });
    expect(prompt).toContain('Lines: 10');
    expect(prompt).not.toContain('Lines: 10..10');
  });

  it('marks a historical ref as read-only context', () => {
    const question = askAgentPrompt({
      target: workspaceFile({ ref: 'abc123', startLine: 3, endLine: 3, excerpt: 'x' }),
      intent: 'question',
      instruction: 'What changed here?',
    });
    expect(question).toContain('You are helping with a file from Git history in a Nest workspace.');
    expect(question).toContain('Ref: abc123');
    expect(question).toContain('read-only context');
    expect(question).toContain('Lines: 3');

    const task = askAgentPrompt({
      target: workspaceFile({ ref: 'abc123' }),
      intent: 'task',
      instruction: 'Port it.',
    });
    expect(task).toContain('Intent: carry out the task below in the current working tree.');
    expect(task).toContain('read the file at that ref with git');
    expect(task).toContain('Task:');
    expect(task).not.toContain('Do NOT edit');
  });

  it('titles and keys a workspace file selection', () => {
    expect(askAgentTitle(workspaceFile())).toBe('Ask an agent about src/app.ts');
    expect(askAgentTitle(workspaceFile({ startLine: 10, endLine: 10 }))).toBe(
      'Ask an agent about line 10 of src/app.ts',
    );
    expect(askAgentTitle(workspaceFile({ startLine: 10, endLine: 14 }))).toBe(
      'Ask an agent about lines 10..14 of src/app.ts',
    );
    expect(askAgentTargetKey(workspaceFile())).toBe('workspace-file:worktree:src/app.ts:file');
    expect(askAgentTargetKey(workspaceFile({ ref: 'abc123', startLine: 2, endLine: 3 }))).toBe(
      'workspace-file:abc123:src/app.ts:2..3',
    );
    // The same range at a ref is a different selection than in the worktree.
    expect(askAgentTargetKey(workspaceFile({ startLine: 2, endLine: 3 }))).not.toBe(
      askAgentTargetKey(workspaceFile({ ref: 'abc123', startLine: 2, endLine: 3 })),
    );
  });
});

describe('send working-diff review comments via ask agent', () => {
  const singleNote: AskAgentTarget = {
    kind: 'review-comments',
    comments: [
      {
        id: 'note-1',
        filePath: 'src/retry.ts',
        line: 12,
        endLine: 15,
        side: 'new',
        body: 'Extract backoff calculation into a helper.',
      },
    ],
  };

  const batchNotes: AskAgentTarget = {
    kind: 'review-comments',
    comments: [
      ...singleNote.comments,
      {
        id: 'note-2',
        filePath: 'src/app.ts',
        line: 4,
        endLine: 4,
        side: 'old',
        body: 'Why was this guard removed?',
      },
    ],
  };

  it('defaults review comments to task intent and preselects an eligible session', () => {
    const opened = openAskAgent({
      target: singleNote,
      sessions: [
        session({ id: 'shell', harnessId: 'shell' }),
        session({ id: 'agent-1' }),
        session({ id: 'agent-2' }),
      ],
      taskId: 'task-a',
      selectedSessionId: 'agent-2',
    });
    expect(opened.draft.intent).toBe('task');
    expect(opened.draft.sessionId).toBe('agent-2');
  });

  it('formats single and batched notes for both intents and optional extra instructions', () => {
    const taskPrompt = askAgentPrompt({
      target: singleNote,
      intent: 'task',
      instruction: '',
    });
    expect(taskPrompt).toContain('Intent: address the review note below');
    expect(taskPrompt).toContain('Review comment — src/retry.ts:12-15 (new)');
    expect(taskPrompt).toContain('Extract backoff calculation into a helper.');
    expect(taskPrompt).not.toContain('Additional instructions:');

    const questionPrompt = askAgentPrompt({
      target: batchNotes,
      intent: 'question',
      instruction: 'Focus on the second note first.',
    });
    expect(questionPrompt).toContain('Intent: answer the review notes below. Do NOT edit');
    expect(questionPrompt).toContain('Review comment — src/retry.ts:12-15 (new)');
    expect(questionPrompt).toContain('Review comment — src/app.ts:4 (old)');
    expect(questionPrompt).toContain('Why was this guard removed?');
    expect(questionPrompt).toContain('Additional question:\nFocus on the second note first.');
  });

  it('titles and keys single and batched review comments', () => {
    expect(askAgentTitle(singleNote)).toBe('Send review note (src/retry.ts:12-15)');
    expect(askAgentTitle(batchNotes)).toBe('Send 2 review notes to an agent');
    expect(askAgentTargetKey(singleNote)).toBe('review-comments:note-1');
    expect(askAgentTargetKey(batchNotes)).toBe('review-comments:note-1,note-2');
  });
});
