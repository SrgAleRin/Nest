import { describe, expect, it } from 'vitest';
import type { DiffFile, DiffHunk, GitCommit, Session } from '@nest/shared';
import {
  ASK_AGENT_INTENTS,
  MAX_TERMINAL_SELECTION_CHARS,
  ROOT_COMMIT_LABEL,
  askAgentBaseRules,
  askAgentDraftChanged,
  askAgentEffectivePrompt,
  askAgentFailureMessage,
  askAgentPrompt,
  askAgentRefused,
  askAgentSessions,
  askAgentSending,
  askAgentTargetKey,
  askAgentTitle,
  askCommitContext,
  askBranchDiffFileContext,
  askFileContext,
  askHunkContext,
  askHunkRanges,
  formatQuickTerminalExcerpt,
  formatReviewCommentNote,
  openAskAgent,
  pickAskAgentSession,
  pickQuickSendTargets,
  truncateTerminalExcerpt,
  type AskAgentState,
  type AskAgentTarget,
  type AskFileContext,
  type AskBranchDiffFileContext,
  type AskCommitContext,
  type AskTerminalSelectionContext,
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
    expect(state.sending).toBe(false);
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
  });

  it('marks the state as sending while a send is in flight', () => {
    const drafted = askAgentDraftChanged(opened(), { instruction: 'Why this loop?' });
    const sending = askAgentSending(drafted);

    expect(sending.sending).toBe(true);
    expect(sending.refusal).toBeNull();
    expect(sending.draft.instruction).toBe('Why this loop?');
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
    patch: Partial<{
      side: 'old' | 'new';
      startLine: number;
      endLine: number;
      excerpt: string;
    }> = {},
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

describe('ask agent about a branch-diff file', () => {
  function branchFile(patch: Partial<AskBranchDiffFileContext> = {}): AskBranchDiffFileContext {
    return {
      ...askBranchDiffFileContext(diffFile(), { base: 'main', headLabel: 'feature/retry' }),
      ...patch,
    };
  }

  function target(patch: Partial<AskBranchDiffFileContext> = {}): AskAgentTarget {
    return { kind: 'branch-diff-file', file: branchFile(patch) };
  }

  it('names the comparison, the file, its status and its counts without a patch', () => {
    const prompt = askAgentPrompt({
      target: target(),
      intent: 'question',
      instruction: 'What changed here?',
    });

    expect(prompt).toContain('You are helping with a file of a branch diff in a Nest workspace.');
    expect(prompt).toContain('Comparison: main -> feature/retry');
    expect(prompt).toContain('Path: src/server.ts');
    expect(prompt).toContain('Status: modified');
    expect(prompt).toContain('Changes: +3 -1');
    expect(prompt).toContain('The patch is not included');
    expect(prompt).not.toContain('Excerpt:');
    expect(prompt).not.toContain('@@');
    expect(prompt).toContain('Question:\nWhat changed here?');
    // A branch diff is not history of a commit, so no commit wording leaks in.
    expect(prompt).not.toContain('Commit:');
    expect(prompt).not.toContain('You are helping with the history');
  });

  it('sends the selected lines of the head side', () => {
    const prompt = askAgentPrompt({
      target: target({ startLine: 12, endLine: 14, excerpt: 'one\ntwo\nthree' }),
      intent: 'question',
      instruction: 'Why three lines?',
    });

    expect(prompt).toContain('Comparison: main -> feature/retry');
    expect(prompt).toContain('Lines: 12..14');
    expect(prompt).toContain('Excerpt:');
    expect(prompt).toContain('three');
    expect(prompt).not.toContain('The patch is not included');
    expect(prompt).not.toContain('Lines: 12..12');
  });

  it('writes a single selected line as one number', () => {
    const prompt = askAgentPrompt({
      target: target({ startLine: 7, endLine: 7, excerpt: 'const x = 1;' }),
      intent: 'question',
      instruction: '',
    });
    expect(prompt).toContain('Lines: 7');
    expect(prompt).not.toContain('Lines: 7..7');
  });

  it('keeps the comparison read-only for both intents', () => {
    const question = askAgentPrompt({
      target: target(),
      intent: 'question',
      instruction: 'Explain it.',
    });
    expect(question).toContain('Do NOT edit, create, delete or rename any file');
    expect(question).toContain('read-only context');
    expect(question).toContain('not checked out at that comparison');

    const task = askAgentPrompt({
      target: target(),
      intent: 'task',
      instruction: 'Port it.',
    });
    expect(task).toContain('Intent: carry out the task below in the current working tree.');
    expect(task).toContain('Only the current working tree may change');
    expect(task).toContain('read-only context');
    expect(task).toContain('Task:\nPort it.');
    expect(task).not.toContain('Do NOT edit');
  });

  it('shows a rename as old path -> path', () => {
    const prompt = askAgentPrompt({
      target: target({ oldPath: 'src/old.ts', path: 'src/new.ts', status: 'renamed' }),
      intent: 'question',
      instruction: '',
    });
    expect(prompt).toContain('Old path: src/old.ts');
    expect(prompt).toContain('Status: renamed');
  });

  it('titles and keys a whole file and a line selection differently', () => {
    expect(askAgentTitle(target())).toBe(
      'Ask an agent about src/server.ts (main -> feature/retry)',
    );
    expect(askAgentTitle(target({ startLine: 12, endLine: 14 }))).toBe(
      'Ask an agent about lines 12..14 of src/server.ts (main -> feature/retry)',
    );
    expect(askAgentTitle(target({ startLine: 12, endLine: 12 }))).toBe(
      'Ask an agent about line 12 of src/server.ts (main -> feature/retry)',
    );

    expect(askAgentTargetKey(target())).toBe(
      'branch-diff-file:main:feature/retry:src/server.ts:file',
    );
    expect(askAgentTargetKey(target({ startLine: 12, endLine: 14 }))).toBe(
      'branch-diff-file:main:feature/retry:src/server.ts:12..14',
    );
    // Another comparison of the same file is another selection.
    expect(askAgentTargetKey(target())).not.toBe(
      askAgentTargetKey({ kind: 'branch-diff-file', file: branchFile({ headLabel: 'main' }) }),
    );
  });

  it('builds the context from a file summary and an optional selection', () => {
    const whole = askBranchDiffFileContext(diffFile(), { base: 'main', headLabel: 'HEAD' });
    expect(whole).toEqual({
      path: 'src/server.ts',
      oldPath: null,
      status: 'modified',
      additions: 3,
      deletions: 1,
      base: 'main',
      headLabel: 'HEAD',
      startLine: null,
      endLine: null,
      excerpt: null,
    });

    const lines = askBranchDiffFileContext(
      diffFile({ oldPath: 'src/a.ts', status: 'renamed' }),
      { base: 'main', headLabel: 'HEAD' },
      { startLine: 4, endLine: 6, excerpt: 'a\nb\nc' },
    );
    expect(lines.oldPath).toBe('src/a.ts');
    expect(lines.startLine).toBe(4);
    expect(lines.endLine).toBe(6);
    expect(lines.excerpt).toBe('a\nb\nc');
  });

  it('opens on a question with the remembered session', () => {
    const opened = openAskAgent({
      target: target({ startLine: 1, endLine: 2, excerpt: 'a\nb' }),
      sessions: [session({ id: 'agent-1' })],
      taskId: 'task-a',
      selectedSessionId: 'agent-1',
    });
    expect(opened.draft.intent).toBe('question');
    expect(opened.draft.sessionId).toBe('agent-1');
  });
});

describe('ask agent custom prompt', () => {
  const opened = (): AskAgentState =>
    openAskAgent({
      target: { kind: 'commits', commits: [commitContext()] },
      sessions: [session({ id: 'agent-a' })],
      taskId: 'task-a',
      selectedSessionId: null,
    });

  it('starts with no custom prompt and follows intent and instruction', () => {
    const initial = opened();
    expect(initial.draft.customPrompt).toBeNull();
    const drafted = askAgentDraftChanged(askAgentDraftChanged(initial, { intent: 'task' }), {
      instruction: 'Do it.',
    });
    expect(drafted.draft.customPrompt).toBeNull();
    expect(askAgentEffectivePrompt(drafted.draft)).toBe(
      askAgentPrompt({ target: drafted.draft.target, intent: 'task', instruction: 'Do it.' }),
    );
  });

  it('uses the hand-edited prompt while it exists and resets to generated', () => {
    const custom = askAgentDraftChanged(opened(), { customPrompt: 'my own prompt' });
    expect(custom.draft.customPrompt).toBe('my own prompt');
    expect(askAgentEffectivePrompt(custom.draft)).toBe('my own prompt');

    const reset = askAgentDraftChanged(custom, { customPrompt: null });
    expect(reset.draft.customPrompt).toBeNull();
    expect(askAgentEffectivePrompt(reset.draft)).toBe(
      askAgentPrompt({ target: reset.draft.target, intent: 'question', instruction: '' }),
    );
  });

  it('drops the hand-edited prompt when intent or instruction changes', () => {
    const custom = askAgentDraftChanged(opened(), { customPrompt: 'my own prompt' });
    const byIntent = askAgentDraftChanged(custom, { intent: 'task' });
    expect(byIntent.draft.customPrompt).toBeNull();
    const byInstruction = askAgentDraftChanged(custom, { instruction: 'Why?' });
    expect(byInstruction.draft.customPrompt).toBeNull();
    // Changing the session keeps the edited prompt.
    const bySession = askAgentDraftChanged(custom, { sessionId: 'agent-a' });
    expect(bySession.draft.customPrompt).toBe('my own prompt');
  });
});

describe('send working-diff review comments via ask agent', () => {
  const singleNote: AskAgentTarget = {
    kind: 'review-comments',
    comments: [
      {
        id: 'note-1',
        filePath: 'src/retry.ts',
        scope: 'line',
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
        scope: 'line',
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

  it('formats a file note like core, without a side or range', () => {
    const note = formatReviewCommentNote({
      id: 'note-file',
      filePath: 'src/a.ts',
      scope: 'file',
      line: 1,
      endLine: 1,
      side: 'new',
      body: 'Move this into a helper.',
    });
    expect(note).toBe('Review comment — src/a.ts (file)\n\nMove this into a helper.\n');
  });

  it('keeps the existing header for a line note', () => {
    const note = formatReviewCommentNote({
      id: 'note-line',
      filePath: 'src/a.ts',
      scope: 'line',
      line: 12,
      endLine: 15,
      side: 'new',
      body: 'Body',
    });
    expect(note).toBe('Review comment — src/a.ts:12-15 (new)\n\nBody\n');
  });
});

describe('ask agent about a terminal selection', () => {
  function selection(
    patch: Partial<AskTerminalSelectionContext> = {},
  ): AskTerminalSelectionContext {
    return {
      sourceLabel: 'Claude #1',
      excerpt: 'Error: connect ECONNREFUSED 127.0.0.1:5432',
      sourceSessionId: 'agent-1',
      ...patch,
    };
  }

  function target(patch: Partial<AskTerminalSelectionContext> = {}): AskAgentTarget {
    return { kind: 'terminal-selection', selection: selection(patch) };
  }

  it('names the source tab and carries the captured output for a question', () => {
    const prompt = askAgentPrompt({
      target: target(),
      intent: 'question',
      instruction: 'What does this error mean?',
    });

    expect(prompt).toContain(
      'You are helping with terminal output captured from Claude #1 in a Nest workspace.',
    );
    expect(prompt).toContain('Do NOT edit, create, delete or rename any file');
    expect(prompt).toContain('Terminal output:');
    expect(prompt).toContain('```text');
    expect(prompt).toContain('Error: connect ECONNREFUSED 127.0.0.1:5432');
    expect(prompt).toContain('Question:\nWhat does this error mean?');
    expect(prompt).not.toContain('Task:');
    // Nothing in the selection is a commit, so no history wording leaks in.
    expect(prompt).not.toContain('You are helping with the history');
    expect(prompt).not.toContain('Commit:');
  });

  it('tells the agent it may edit the working tree for a task', () => {
    const prompt = askAgentPrompt({
      target: target(),
      intent: 'task',
      instruction: 'Fix the connection.',
    });

    expect(prompt).toContain('Intent: carry out the task below in the current working tree.');
    expect(prompt).toContain('Only the current working tree may change');
    expect(prompt).toContain('Task:\nFix the connection.');
    expect(prompt).not.toContain('Do NOT edit');
    expect(prompt).not.toContain('Question:');
  });

  it('says so when no instruction was given', () => {
    const prompt = askAgentPrompt({ target: target(), intent: 'question', instruction: '  ' });
    expect(prompt).toContain('Question:\n(none given)');
  });

  it('strips control characters from the output and the source label', () => {
    const prompt = askAgentPrompt({
      target: target({
        sourceLabel: 'Shell\u0007',
        excerpt: '\u001b[31mError\u001b[0m: boom',
      }),
      intent: 'question',
      instruction: '\u0007Why?',
    });

    expect(prompt).toContain('captured from Shell in a Nest workspace.');
    expect(prompt).toContain('[31mError[0m: boom');
    expect(prompt).not.toContain('\u001b');
    expect(prompt).not.toContain('\u0007');
    expect(prompt).toContain('Question:\nWhy?');
  });

  it('cannot be closed early by a fence inside the output', () => {
    const prompt = askAgentPrompt({
      target: target({ excerpt: 'before\n```js\nconst a = 1;\n```\nafter' }),
      intent: 'question',
      instruction: 'What is this?',
    });

    // Every fence line of the content gets a zero-width space, so the block
    // the prompt opened stays the only fence the agent can see.
    expect(prompt).toContain('\u200b```js');
    expect(prompt).toContain('\u200b```\nafter');
    expect(prompt).toContain('```text\nbefore');
  });

  it('truncates an oversized selection and says so', () => {
    const prompt = askAgentPrompt({
      target: target({ excerpt: 'x'.repeat(MAX_TERMINAL_SELECTION_CHARS + 500) }),
      intent: 'question',
      instruction: 'Summarize this.',
    });

    expect(prompt).toContain('Note: selection was truncated to fit the prompt budget.');
    expect(prompt).toContain('… (truncated)');
    expect(prompt.length).toBeLessThan(MAX_TERMINAL_SELECTION_CHARS + 2_000);
  });

  it('titles and keys a terminal selection', () => {
    const captured = selection();
    expect(askAgentTitle(target())).toBe('Ask an agent about output from Claude #1');
    expect(askAgentTitle(target({ sourceLabel: '   ' }))).toBe(
      'Ask an agent about terminal selection',
    );
    expect(askAgentTargetKey(target())).toBe(
      `terminal-selection:agent-1:${captured.excerpt.length}:${captured.excerpt.slice(0, 64)}`,
    );
    // A different capture of the same tab is a different selection.
    expect(askAgentTargetKey(target())).not.toBe(askAgentTargetKey(target({ excerpt: 'other' })));
  });

  it('opens on a question and prefers the session the output came from', () => {
    const sessions = [session({ id: 'agent-1' }), session({ id: 'agent-2', harnessId: 'codex' })];
    const opened = openAskAgent({
      target: target(),
      sessions,
      taskId: 'task-a',
      selectedSessionId: null,
      sourceSessionId: 'agent-2',
    });
    expect(opened.draft.intent).toBe('question');
    expect(opened.draft.sessionId).toBe('agent-2');

    // A remembered session still wins over the source tab.
    expect(
      openAskAgent({
        target: target(),
        sessions,
        taskId: 'task-a',
        selectedSessionId: 'agent-1',
        sourceSessionId: 'agent-2',
      }).draft.sessionId,
    ).toBe('agent-1');
  });
});

describe('terminal selection helpers', () => {
  it('trims the blank lines a selection carries and keeps its indentation', () => {
    expect(truncateTerminalExcerpt('\n\n   indented\nsecond\n\n\n')).toEqual({
      text: '   indented\nsecond',
      truncated: false,
    });
    expect(truncateTerminalExcerpt('')).toEqual({ text: '', truncated: false });
  });

  it('drops control characters before measuring the budget', () => {
    const { text } = truncateTerminalExcerpt('\u001b[32mok\u001b[0m');
    expect(text).toBe('[32mok[0m');
  });

  it('slices an oversized selection to the budget and marks it', () => {
    const raw = 'y'.repeat(MAX_TERMINAL_SELECTION_CHARS + 10);
    const truncated = truncateTerminalExcerpt(raw);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text).toBe(`${'y'.repeat(MAX_TERMINAL_SELECTION_CHARS)}\n… (truncated)`);

    const exact = truncateTerminalExcerpt('z'.repeat(MAX_TERMINAL_SELECTION_CHARS));
    expect(exact.truncated).toBe(false);
    expect(exact.text).toHaveLength(MAX_TERMINAL_SELECTION_CHARS);

    // A caller may spend a smaller budget.
    expect(truncateTerminalExcerpt('abcdef', 3)).toEqual({
      text: 'abc\n… (truncated)',
      truncated: true,
    });
  });

  it('formats a quick paste for another tab with its source', () => {
    const note = formatQuickTerminalExcerpt({
      sourceLabel: 'Shell',
      excerpt: 'npm ERR! missing script: build\n  at line 3',
    });
    expect(note).toBe('From Shell:\n```text\nnpm ERR! missing script: build\n  at line 3\n```\n');
    // It ends with a newline so the user can type the question right after it.
    expect(note.endsWith('\n')).toBe(true);
  });

  it('formats a quick paste for the tab the output came from without repeating it', () => {
    const note = formatQuickTerminalExcerpt(
      { sourceLabel: 'Claude #1', excerpt: 'boom' },
      { sameSession: true },
    );
    expect(note).toBe('Regarding this terminal output:\n```text\nboom\n```\n');
    expect(note).not.toContain('From Claude #1');
  });

  it('returns nothing for an empty or whitespace-only selection', () => {
    expect(formatQuickTerminalExcerpt({ sourceLabel: 'Shell', excerpt: '' })).toBe('');
    expect(formatQuickTerminalExcerpt({ sourceLabel: 'Shell', excerpt: ' \n\t\n ' })).toBe('');
  });

  it('strips control characters from a quick paste and never leaks a fence', () => {
    const note = formatQuickTerminalExcerpt({
      sourceLabel: 'Shell\u0007',
      excerpt: '\u001b[31mred\u001b[0m\n```sh\nrm -rf build\n```',
    });
    expect(note).toContain('From Shell:');
    expect(note).toContain('[31mred[0m');
    expect(note).not.toContain('\u001b');
    expect(note).toContain('\u200b```sh');
    expect(note).toContain('\u200b```\n');
  });

  it('truncates a quick paste instead of pasting an unbounded block', () => {
    const note = formatQuickTerminalExcerpt({
      sourceLabel: 'Shell',
      excerpt: 'q'.repeat(MAX_TERMINAL_SELECTION_CHARS + 100),
    });
    expect(note).toContain('… (truncated)');
    expect(note.length).toBeLessThan(MAX_TERMINAL_SELECTION_CHARS + 1_000);
  });

  it('picks the current agent and the other agents of the task', () => {
    const sessions = [
      session({ id: 'shell-a', harnessId: 'shell' }),
      session({ id: 'agent-1' }),
      session({ id: 'stopped', status: 'exited' }),
      session({ id: 'agent-2', harnessId: 'codex' }),
      session({ id: 'other-task', taskId: 'task-b' }),
    ];

    // A shell source has no agent of its own, only the other agents.
    expect(pickQuickSendTargets(sessions, 'task-a', 'shell-a')).toEqual({
      currentAgent: null,
      otherAgents: [sessions[1], sessions[3]],
    });
    // An agent source is its own first target, the rest follow in tab order.
    const fromAgent = pickQuickSendTargets(sessions, 'task-a', 'agent-1');
    expect(fromAgent.currentAgent?.id).toBe('agent-1');
    expect(fromAgent.otherAgents.map((item) => item.id)).toEqual(['agent-2']);
    // The only agent of the task has nobody else to offer.
    const alone = pickQuickSendTargets([session({ id: 'agent-1' })], 'task-a', 'agent-1');
    expect(alone.currentAgent?.id).toBe('agent-1');
    expect(alone.otherAgents).toEqual([]);
    // No agent at all is an empty choice, never an error.
    expect(
      pickQuickSendTargets([session({ id: 'shell-a', harnessId: 'shell' })], 'task-a', 'shell-a'),
    ).toEqual({ currentAgent: null, otherAgents: [] });
  });
});

describe('ask agent base rules', () => {
  const QUESTION_FILES =
    'Intent: answer the question below. Do NOT edit, create, delete or rename any file, and do not run git commands that change state. Reading files is fine.';
  const QUESTION_HISTORY =
    'Intent: answer the question below. Do NOT edit, create, delete or rename any file, and do not run git commands that change state. Reading files and history is fine.';
  const TASK_PLAIN = 'Intent: carry out the task below in the current working tree.';
  const TASK_HISTORY =
    'Intent: carry out the task below in the current working tree. The commits below are history used as context, not a base to restore: whatever you change applies to the files of the current working tree as they are now.';
  const ASK_RULE = '- An answer in the chat is the whole deliverable: no file may be written.';
  const TASK_RULE =
    '- Only the current working tree may change; no commit, checkout, reset or rebase.';
  const HISTORY_READ_ONLY =
    '- The history below is read-only; this workspace is not checked out at those commits.';
  const HASHES_RULE =
    '- Hashes are full Git object names; you can read them with git when you need more.';

  const COMMITS_TARGET: AskAgentTarget = { kind: 'commits', commits: [commitContext()] };
  const FILE_TARGET: AskAgentTarget = {
    kind: 'file',
    commit: commitContext(),
    file: fileContext(),
  };
  const HUNK_TARGET: AskAgentTarget = {
    kind: 'hunk',
    commit: commitContext(),
    file: fileContext(),
    hunk: askHunkContext(HUNK),
  };
  const HISTORY_LINES_TARGET: AskAgentTarget = {
    kind: 'history-lines',
    commit: commitContext(),
    file: fileContext(),
    lines: {
      side: 'new',
      startLine: 13,
      endLine: 14,
      excerpt: '+  return attempt(1, backoff);',
    },
  };
  const WORKTREE_FILE_TARGET: AskAgentTarget = {
    kind: 'workspace-file',
    file: { path: 'src/app.ts', ref: null, startLine: null, endLine: null, excerpt: null },
  };
  const HISTORICAL_FILE_TARGET: AskAgentTarget = {
    kind: 'workspace-file',
    file: { path: 'src/app.ts', ref: 'abc123', startLine: 4, endLine: 4, excerpt: 'const x = 1;' },
  };
  const BRANCH_DIFF_TARGET: AskAgentTarget = {
    kind: 'branch-diff-file',
    file: askBranchDiffFileContext(diffFile(), { base: 'main', headLabel: 'feature/retry' }),
  };
  const REVIEW_TARGET: AskAgentTarget = {
    kind: 'review-comments',
    comments: [
      {
        id: 'note-1',
        filePath: 'src/retry.ts',
        scope: 'line',
        line: 12,
        endLine: 15,
        side: 'new',
        body: 'Extract backoff calculation into a helper.',
      },
    ],
  };
  const TERMINAL_TARGET: AskAgentTarget = {
    kind: 'terminal-selection',
    selection: {
      sourceLabel: 'Claude #1',
      excerpt: 'Error: connect ECONNREFUSED 127.0.0.1:5432',
      sourceSessionId: 'agent-1',
    },
  };

  const ALL_TARGETS: ReadonlyArray<{ name: string; target: AskAgentTarget }> = [
    { name: 'commits', target: COMMITS_TARGET },
    { name: 'file', target: FILE_TARGET },
    { name: 'hunk', target: HUNK_TARGET },
    { name: 'history-lines', target: HISTORY_LINES_TARGET },
    { name: 'working-tree file', target: WORKTREE_FILE_TARGET },
    { name: 'historical file', target: HISTORICAL_FILE_TARGET },
    { name: 'branch diff file', target: BRANCH_DIFF_TARGET },
    { name: 'review comments', target: REVIEW_TARGET },
    { name: 'terminal selection', target: TERMINAL_TARGET },
  ];

  const RULES: ReadonlyArray<{
    name: string;
    target: AskAgentTarget;
    intent: 'question' | 'task';
    lines: string[];
  }> = [
    {
      name: 'history as a question',
      target: COMMITS_TARGET,
      intent: 'question',
      lines: [QUESTION_HISTORY, '', 'Rules:', HISTORY_READ_ONLY, ASK_RULE, HASHES_RULE],
    },
    {
      name: 'history as a task',
      target: COMMITS_TARGET,
      intent: 'task',
      lines: [TASK_HISTORY, '', 'Rules:', HISTORY_READ_ONLY, TASK_RULE, HASHES_RULE],
    },
    {
      name: 'working-tree file as a question',
      target: WORKTREE_FILE_TARGET,
      intent: 'question',
      lines: [QUESTION_FILES, '', 'Rules:', ASK_RULE],
    },
    {
      name: 'working-tree file as a task',
      target: WORKTREE_FILE_TARGET,
      intent: 'task',
      lines: [TASK_PLAIN, '', 'Rules:', TASK_RULE],
    },
    {
      name: 'historical file as a question',
      target: HISTORICAL_FILE_TARGET,
      intent: 'question',
      lines: [
        QUESTION_FILES,
        '',
        'Rules:',
        '- The ref abc123 is read-only context; this workspace is not checked out at that revision.',
        ASK_RULE,
      ],
    },
    {
      name: 'historical file as a task',
      target: HISTORICAL_FILE_TARGET,
      intent: 'task',
      lines: [
        TASK_PLAIN,
        '',
        'Rules:',
        '- The ref abc123 is read-only context; this workspace is not checked out at that revision.',
        TASK_RULE,
      ],
    },
    {
      name: 'branch diff file as a question',
      target: BRANCH_DIFF_TARGET,
      intent: 'question',
      lines: [
        QUESTION_FILES,
        '',
        'Rules:',
        '- The comparison main -> feature/retry is read-only context; this workspace is not checked out at that comparison.',
        ASK_RULE,
      ],
    },
    {
      name: 'branch diff file as a task',
      target: BRANCH_DIFF_TARGET,
      intent: 'task',
      lines: [
        TASK_PLAIN,
        '',
        'Rules:',
        '- The comparison main -> feature/retry is read-only context; this workspace is not checked out at that comparison.',
        TASK_RULE,
      ],
    },
    {
      name: 'review notes as a question',
      target: REVIEW_TARGET,
      intent: 'question',
      lines: [
        'Intent: answer the review note below. Do NOT edit, create, delete or rename any file, and do not run git commands that change state. Reading files is fine.',
      ],
    },
    {
      name: 'review notes as a task',
      target: REVIEW_TARGET,
      intent: 'task',
      lines: [
        'Intent: address the review note below in the current working tree. No commit, checkout, reset or rebase.',
      ],
    },
    {
      name: 'terminal selection as a question',
      target: TERMINAL_TARGET,
      intent: 'question',
      lines: [QUESTION_FILES, '', 'Rules:', ASK_RULE],
    },
    {
      name: 'terminal selection as a task',
      target: TERMINAL_TARGET,
      intent: 'task',
      lines: [TASK_PLAIN, '', 'Rules:', TASK_RULE],
    },
  ];

  it.each(RULES)('describes $name', ({ target, intent, lines }) => {
    expect(askAgentBaseRules(target, intent)).toBe(lines.join('\n'));
  });

  it('gives every historical target the same rules for one intent', () => {
    for (const intent of ['question', 'task'] as const) {
      const expected = askAgentBaseRules(COMMITS_TARGET, intent);
      expect(askAgentBaseRules(FILE_TARGET, intent)).toBe(expected);
      expect(askAgentBaseRules(HUNK_TARGET, intent)).toBe(expected);
      expect(askAgentBaseRules(HISTORY_LINES_TARGET, intent)).toBe(expected);
    }
  });

  it('names the plural review notes', () => {
    const target: AskAgentTarget = {
      kind: 'review-comments',
      comments: [
        { ...REVIEW_TARGET.comments[0]!, id: 'note-1' },
        { ...REVIEW_TARGET.comments[0]!, id: 'note-2' },
      ],
    };
    expect(askAgentBaseRules(target, 'question')).toContain('answer the review notes below');
    expect(askAgentBaseRules(target, 'task')).toContain('address the review notes below');
  });

  it('replaces only the rules section of a prompt', () => {
    const rules = 'Intent: carry out the task below.\n\nRules:\n- You may commit the change.';
    const prompt = askAgentPrompt({
      target: HUNK_TARGET,
      intent: 'task',
      instruction: 'Do it.',
      rules,
    });

    expect(prompt).toContain(rules);
    expect(prompt).toContain(`Commit: ${COMMIT.hash}`);
    expect(prompt).toContain('Path: src/server.ts');
    expect(prompt).toContain('```text');
    expect(prompt).toContain('Task:');
    expect(prompt).toContain('Do it.');
    expect(prompt).not.toContain('Do NOT edit');
    expect(prompt).not.toContain('The history below is read-only');
    expect(prompt).not.toContain('Hashes are full Git object names');
    expect(prompt).not.toContain('Only the current working tree may change');
  });

  const CONTEXTS: ReadonlyArray<{ name: string; target: AskAgentTarget; keeps: string }> = [
    { name: 'commits', target: COMMITS_TARGET, keeps: `Commit: ${COMMIT.hash}` },
    { name: 'hunk', target: HUNK_TARGET, keeps: '```text' },
    { name: 'working-tree file', target: WORKTREE_FILE_TARGET, keeps: 'Path: src/app.ts' },
    { name: 'historical file', target: HISTORICAL_FILE_TARGET, keeps: 'Ref: abc123' },
    {
      name: 'branch diff file',
      target: BRANCH_DIFF_TARGET,
      keeps: 'Comparison: main -> feature/retry',
    },
    {
      name: 'review comments',
      target: REVIEW_TARGET,
      keeps: 'Extract backoff calculation into a helper.',
    },
    { name: 'terminal selection', target: TERMINAL_TARGET, keeps: 'Terminal output:' },
  ];

  it.each(CONTEXTS)('honours the replacement text for $name', ({ target, keeps }) => {
    const rules = 'Intent: custom rules only.';
    const prompt = askAgentPrompt({ target, intent: 'task', instruction: '', rules });

    expect(prompt).toContain(rules);
    expect(prompt).toContain(keeps);
    expect(prompt).not.toContain('Rules:');
    expect(prompt).not.toContain('Only the current working tree may change');
    expect(prompt).not.toContain('No commit, checkout, reset or rebase');
  });

  it.each(CONTEXTS)(
    'leaves no rules section when the replacement is empty for $name',
    ({ target, keeps }) => {
      const prompt = askAgentPrompt({ target, intent: 'question', instruction: '', rules: '' });

      expect(prompt).not.toContain('Intent:');
      expect(prompt).not.toContain('Rules:');
      expect(prompt).not.toContain('Do NOT edit');
      expect(prompt).toContain(keeps);
      // Review notes have no Question/Task tail unless an instruction is given.
      if (target.kind !== 'review-comments') expect(prompt).toContain('Question:');
    },
  );

  it.each(ALL_TARGETS)('strips control characters from the replacement for $name', ({ target }) => {
    const prompt = askAgentPrompt({
      target,
      intent: 'question',
      instruction: '',
      rules: 'Intent: custom \u001b[31mrule\u0007 text',
    });

    expect(prompt).toContain('Intent: custom [31mrule text');
    expect(prompt).not.toContain('\u001b');
    expect(prompt).not.toContain('\u0007');
  });

  it('gives the same prompt with explicit defaults as without them', () => {
    for (const { target } of ALL_TARGETS) {
      for (const intent of ['question', 'task'] as const) {
        expect(
          askAgentPrompt({
            target,
            intent,
            instruction: 'Why?',
            rules: askAgentBaseRules(target, intent),
          }),
        ).toBe(askAgentPrompt({ target, intent, instruction: 'Why?' }));
      }
    }
  });
});

describe('ask agent edited rules in the draft', () => {
  const opened = (): AskAgentState =>
    openAskAgent({
      target: { kind: 'commits', commits: [commitContext()] },
      sessions: [session({ id: 'agent-a' })],
      taskId: 'task-a',
      selectedSessionId: null,
    });

  const RULES = 'Intent: carry out the task below.\n\nRules:\n- You may commit the change.';

  it('starts with default rules and applies the edited ones to the prompt', () => {
    const initial = opened();
    expect(initial.draft.customRules).toBeNull();

    const edited = askAgentDraftChanged(initial, { customRules: RULES });
    expect(edited.draft.customRules).toBe(RULES);
    expect(askAgentEffectivePrompt(edited.draft)).toBe(
      askAgentPrompt({
        target: edited.draft.target,
        intent: 'question',
        instruction: '',
        rules: RULES,
      }),
    );
    expect(askAgentEffectivePrompt(edited.draft)).toContain('You may commit the change.');

    // An empty edit drops the rules section altogether, context stays.
    const bare = askAgentDraftChanged(initial, { customRules: '' });
    expect(bare.draft.customRules).toBe('');
    expect(askAgentEffectivePrompt(bare.draft)).not.toContain('Intent:');
    expect(askAgentEffectivePrompt(bare.draft)).toContain(`Commit: ${COMMIT.hash}`);
  });

  it('keeps a hand-edited prompt ahead of the edited rules', () => {
    const withRules = askAgentDraftChanged(opened(), { customRules: RULES });
    const both = askAgentDraftChanged(withRules, { customPrompt: 'my own prompt' });
    expect(askAgentEffectivePrompt(both.draft)).toBe('my own prompt');

    const reset = askAgentDraftChanged(both, { customPrompt: null });
    expect(reset.draft.customRules).toBe(RULES);
    expect(askAgentEffectivePrompt(reset.draft)).toBe(
      askAgentPrompt({
        target: reset.draft.target,
        intent: 'question',
        instruction: '',
        rules: RULES,
      }),
    );
  });

  it('drops edited rules and prompt on intent, only prompt on instruction, neither on session', () => {
    const withRules = askAgentDraftChanged(opened(), { customRules: RULES });
    const both = askAgentDraftChanged(withRules, { customPrompt: 'my own prompt' });

    const byIntent = askAgentDraftChanged(both, { intent: 'task' });
    expect(byIntent.draft.customRules).toBeNull();
    expect(byIntent.draft.customPrompt).toBeNull();

    const byInstruction = askAgentDraftChanged(both, { instruction: 'Why?' });
    expect(byInstruction.draft.customRules).toBe(RULES);
    expect(byInstruction.draft.customPrompt).toBeNull();

    const bySession = askAgentDraftChanged(both, { sessionId: 'agent-b' });
    expect(bySession.draft.customRules).toBe(RULES);
    expect(bySession.draft.customPrompt).toBe('my own prompt');
  });
});
