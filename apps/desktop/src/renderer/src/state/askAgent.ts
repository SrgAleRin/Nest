import {
  commentAnchorLabel,
  isLiveSessionStatus,
  isShellHarnessId,
  sanitizeTerminalText,
  type CommentSide,
  type DiffFileStatus,
  type DiffHunk,
  type DiffLine,
  type GitCommit,
  type ReviewComment,
  type Session,
} from '@nest/shared';

/**
 * `Ask Agent` for the Git Graph: which history a prompt may carry, what the
 * prompt says, which sessions may receive it and what the dialog keeps when a
 * send is refused.
 *
 * Everything here is a pure function of plain data. The dialog renders the
 * result, the graph owns the state and `sessions.askAgent` performs the one
 * write, into a session PTY. No function in this file reads a file, writes one
 * or touches git, and a prompt never contains a patch unless the user asked
 * about a hunk.
 */

/** What the agent is expected to do with the selection. */
export type AskAgentIntent = 'question' | 'task';

/**
 * Every selection the graph, the historical diff, the file preview and the
 * working diff offer: commits, a file, a hunk, a line range of a commit, a
 * file of the workspace, or one or more saved review comments.
 */
export type AskAgentKind =
  | 'commits'
  | 'file'
  | 'hunk'
  | 'history-lines'
  | 'workspace-file'
  | 'branch-diff-file'
  | 'review-comments'
  | 'terminal-selection';

/**
 * One changed file of a commit, as a summary and never as a patch.
 *
 * The counts are nullable because a binary file has none: the prompt says so
 * instead of pretending the file changed by zero lines.
 */
export interface AskFileContext {
  path: string;
  /** Previous path of a rename, `null` for every other status. */
  oldPath: string | null;
  status: DiffFileStatus;
  additions: number | null;
  deletions: number | null;
}

/** What the prompt needs of a file, from a `DiffFile` or a `CommitFileSummary`. */
export type AskFileSummaryInput = Pick<
  AskFileContext,
  'path' | 'oldPath' | 'status' | 'additions' | 'deletions'
>;

/**
 * One file of a branch diff: the comparison between two refs of the workspace,
 * whole or with the selected lines of its head side.
 *
 * The comparison is not a checked-out state of this workspace, so it is
 * read-only context whatever the intent: the agent reads the refs with git
 * instead of trusting a patch the prompt does not carry.
 */
export interface AskBranchDiffFileContext {
  path: string;
  /** Previous path of a rename, `null` for every other status. */
  oldPath: string | null;
  status: DiffFileStatus;
  additions: number | null;
  deletions: number | null;
  /** Base ref the comparison starts from (side A). */
  base: string;
  /** How the compared head is labelled (side B), e.g. a branch name or `working tree`. */
  headLabel: string;
  /** 1-based line range selected in the diff editor; `null` for the whole file. */
  startLine: number | null;
  endLine: number | null;
  /** Selected text of the head side; `null` when the whole file was asked about. */
  excerpt: string | null;
}

/** One commit the prompt names by its Git object ref. */
export interface AskCommitContext {
  /** Full hash, never abbreviated: the agent can look it up. */
  hash: string;
  /** Parent the change is based on; `null` only for a root commit. */
  parentHash: string | null;
  subject: string;
  /** File summary when the caller loaded the commit detail, else empty. */
  files: AskFileContext[];
}

/** One hunk of a historical diff, with both line ranges and its patch. */
export interface AskHunkContext {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
  header: string;
  patch: string;
}

/**
 * One line range of a historical diff, with the exact diff lines selected.
 *
 * `excerpt` keeps the `+`/`-`/space prefixes git printed, so the agent reads the
 * same text the user sees instead of a reconstruction of it.
 */
export interface AskHistoryLinesContext {
  side: CommentSide;
  startLine: number;
  endLine: number;
  /** Exact diff lines selected (formatted with +/-/space prefix). */
  excerpt: string;
}

/** One file of the workspace, whole or a line range of it. */
export interface AskWorkspaceFileContext {
  path: string;
  /** Git ref when previewing a historical revision; null for the current working tree. */
  ref: string | null;
  /** Optional 1-based line range when asking about specific line(s). */
  startLine: number | null;
  endLine: number | null;
  /** Excerpt of the selected line(s); omitted/empty when asking about the whole file. */
  excerpt: string | null;
}

/** One saved review comment of the working diff, as the prompt names it. */
export type AskReviewCommentContext = Pick<
  ReviewComment,
  'id' | 'filePath' | 'scope' | 'line' | 'endLine' | 'side' | 'body'
>;

/** Maximum characters of terminal selection included verbatim before truncation. */
export const MAX_TERMINAL_SELECTION_CHARS = 40_000;

/** Selected text captured from a terminal tab (shell or agent). */
export interface AskTerminalSelectionContext {
  /** Display label of the tab the selection came from, e.g. `Shell` or `Claude #1`. */
  sourceLabel: string;
  /** Raw text returned by `term.getSelection()`. */
  excerpt: string;
  /** Session id the selection came from, so the UI knows whether target === source. */
  sourceSessionId: string;
}

export type AskAgentTarget =
  | { kind: 'commits'; commits: AskCommitContext[] }
  | { kind: 'file'; commit: AskCommitContext; file: AskFileContext }
  | { kind: 'hunk'; commit: AskCommitContext; file: AskFileContext; hunk: AskHunkContext }
  | {
      kind: 'history-lines';
      commit: AskCommitContext;
      file: AskFileContext;
      lines: AskHistoryLinesContext;
    }
  | { kind: 'workspace-file'; file: AskWorkspaceFileContext }
  | { kind: 'branch-diff-file'; file: AskBranchDiffFileContext }
  | { kind: 'review-comments'; comments: AskReviewCommentContext[] }
  | { kind: 'terminal-selection'; selection: AskTerminalSelectionContext };

/** The part of the dialog the user controls; a refusal never resets it. */
export interface AskAgentDraft {
  target: AskAgentTarget;
  intent: AskAgentIntent;
  instruction: string;
  sessionId: string | null;
  /**
   * The prompt the user edited by hand, or `null` while the prompt follows
   * `{ target, intent, instruction }` through `askAgentPrompt`.
   */
  customPrompt: string | null;
  /**
   * The base rules the user edited in the dialog: `null` while the prompt
   * follows `askAgentBaseRules`, `''` when the prompt carries no rules at all.
   */
  customRules: string | null;
}

/** The composer of one request: the draft, the send in flight and a refusal. */
export interface AskAgentState {
  draft: AskAgentDraft;
  sending: boolean;
  /** Why the last send did not leave; the draft above is untouched. */
  refusal: string | null;
}

/** Why a send did not leave, in codes rather than sentences. */
export type AskAgentFailureCode =
  | 'no_session'
  | 'session_not_found'
  | 'session_wrong_task'
  | 'session_not_alive'
  | 'session_is_shell'
  | 'empty_prompt'
  | 'send_failed';

const FAILURE_TEXT: Record<AskAgentFailureCode, string> = {
  no_session:
    'No agent session of this task is running or idle, so there is nobody to ask. Start one and send the prompt again.',
  session_not_found: 'That session is gone. Pick another one or start a new session.',
  session_wrong_task: 'That session belongs to another task, so the prompt did not leave.',
  session_not_alive: 'That session is not running. Resume it, or pick another session.',
  session_is_shell: 'A plain shell cannot answer the prompt. Pick an agent session.',
  empty_prompt: 'The prompt is empty, so there is nothing to send.',
  send_failed: 'The prompt was not sent to the session.',
};

export const ROOT_COMMIT_LABEL = '(root commit)';

/** The two intents as the dialog labels them, with the wording they send. */
export const ASK_AGENT_INTENTS: ReadonlyArray<{
  intent: AskAgentIntent;
  label: string;
  hint: string;
}> = [
  {
    intent: 'question',
    label: 'Ask question (no edits)',
    hint: 'The agent answers without editing any file of the workspace',
  },
  {
    intent: 'task',
    label: 'Assign task (edit working tree)',
    hint: 'The agent may edit the current working tree, with the selected history as context',
  },
];

/** Message of one failure code; a refusal always has a sentence to show. */
export function askAgentFailureMessage(code: AskAgentFailureCode): string {
  return FAILURE_TEXT[code];
}

/**
 * The sessions an `Ask Agent` prompt may reach: agent profiles of this task
 * that have a PTY. It mirrors `eligibleDelegationSessions` and also accepts
 * `starting`, because a session that is still booting already owns its PTY and
 * reads the prompt as soon as it is ready. A plain shell is never offered.
 */
export function askAgentSessions(sessions: readonly Session[], taskId: string): Session[] {
  return sessions.filter(
    (session) =>
      session.taskId === taskId &&
      !isShellHarnessId(session.harnessId) &&
      isLiveSessionStatus(session.status),
  );
}

/** The session the dialog preselects: the remembered one while it can answer. */
export function pickAskAgentSession(
  sessions: readonly Session[],
  taskId: string,
  selectedSessionId: string | null,
): Session | null {
  const eligible = askAgentSessions(sessions, taskId);
  const selected = eligible.find((session) => session.id === selectedSessionId);
  return selected ?? eligible[0] ?? null;
}

/**
 * The session the dialog preselects when the selection knows where it came
 * from: the remembered one, then the session the selection was captured in
 * (it already holds the context), then the first eligible one.
 */
export function pickPreferredAskAgentSession(
  sessions: readonly Session[],
  taskId: string,
  selectedSessionId: string | null,
  sourceSessionId?: string | null,
): Session | null {
  const eligible = askAgentSessions(sessions, taskId);
  const selected = eligible.find((session) => session.id === selectedSessionId);
  if (selected !== undefined) return selected;
  const source = eligible.find((session) => session.id === sourceSessionId);
  return source ?? eligible[0] ?? null;
}

/**
 * Who a quick paste of terminal output can reach: the agent the selection came
 * from (it is the natural target and needs no switching) and every other agent
 * session of the task, in tab order. A shell source has no `currentAgent`,
 * because a plain shell cannot answer.
 */
export function pickQuickSendTargets(
  sessions: readonly Session[],
  taskId: string,
  sourceSessionId: string,
): { currentAgent: Session | null; otherAgents: Session[] } {
  const eligible = askAgentSessions(sessions, taskId);
  return {
    currentAgent: eligible.find((session) => session.id === sourceSessionId) ?? null,
    otherAgents: eligible.filter((session) => session.id !== sourceSessionId),
  };
}

/** A summary of one historical file, without its patch. */
export function askFileContext(file: AskFileSummaryInput): AskFileContext {
  return {
    path: file.path,
    oldPath: file.status === 'renamed' ? file.oldPath : null,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
  };
}

/**
 * Builds the context of one branch-diff file from its summary and, when the
 * user asked about specific lines, the selection the diff editor reported.
 */
export function askBranchDiffFileContext(
  file: AskFileSummaryInput,
  refs: { base: string; headLabel: string },
  selection: { startLine: number; endLine: number; excerpt: string } | null = null,
): AskBranchDiffFileContext {
  const summary = askFileContext(file);
  return {
    ...summary,
    base: refs.base,
    headLabel: refs.headLabel,
    startLine: selection?.startLine ?? null,
    endLine: selection?.endLine ?? null,
    excerpt: selection?.excerpt ?? null,
  };
}

/**
 * One commit as the prompt names it. `files` is a summary the caller already
 * loaded; a commit whose detail was never read still gets a prompt, it just
 * carries no file list.
 */
export function askCommitContext(
  commit: Pick<GitCommit, 'hash' | 'parents' | 'subject'>,
  files: readonly AskFileSummaryInput[] = [],
): AskCommitContext {
  return {
    hash: commit.hash,
    parentHash: commit.parents[0] ?? null,
    subject: commit.subject,
    files: files.map(askFileContext),
  };
}

/** The line ranges of one hunk, read from its header and its lines. */
export function askHunkRanges(hunk: DiffHunk): {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
} {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(hunk.header);
  let oldStart = match ? Number(match[1]) : 0;
  let newStart = match ? Number(match[2]) : 0;
  let oldCount = 0;
  let newCount = 0;
  for (const line of hunk.lines) {
    if (line.oldLine !== null) {
      if (oldCount === 0) oldStart = match ? oldStart : line.oldLine;
      oldCount += 1;
    }
    if (line.newLine !== null) {
      if (newCount === 0) newStart = match ? newStart : line.newLine;
      newCount += 1;
    }
  }
  return {
    oldStart,
    oldEnd: oldCount === 0 ? oldStart : oldStart + oldCount - 1,
    newStart,
    newEnd: newCount === 0 ? newStart : newStart + newCount - 1,
  };
}

/** One diff line as git printed it: a `+`, a `-`, a space, or a meta line. */
export function askDiffLineText(line: DiffLine): string {
  if (line.type === 'add') return `+${line.text}`;
  if (line.type === 'del') return `-${line.text}`;
  if (line.type === 'meta') return line.text;
  return ` ${line.text}`;
}

/** The patch text of one hunk: the lines as git printed them, `+`/`-`/space. */
export function askHunkPatch(hunk: DiffHunk): string {
  return hunk.lines.map(askDiffLineText).join('\n');
}

/** One hunk as the prompt names it: both sides, the header and the patch. */
export function askHunkContext(hunk: DiffHunk): AskHunkContext {
  return { ...askHunkRanges(hunk), header: hunk.header, patch: askHunkPatch(hunk) };
}

/** Which `+`/`-` counts the prompt prints for one file; `?` for binary files. */
function fileStat(file: AskFileContext): string {
  const additions = file.additions === null ? '?' : String(file.additions);
  const deletions = file.deletions === null ? '?' : String(file.deletions);
  return `+${additions} -${deletions}`;
}

/** `src/a.ts`, or `src/old.ts -> src/a.ts` when the commit renamed it. */
export function askFilePath(file: Pick<AskFileContext, 'path' | 'oldPath'>): string {
  return file.oldPath === null || file.oldPath === file.path
    ? file.path
    : `${file.oldPath} -> ${file.path}`;
}

/** Fenced block that cannot be closed by its own content. */
function fenced(text: string): string[] {
  const safe = sanitizeTerminalText(text)
    .split('\n')
    .map((line) => (line.startsWith('```') ? `\u200b${line}` : line))
    .join('\n');
  return ['```text', safe.replace(/\n$/, ''), '```'];
}

/**
 * A terminal selection cut down to what a prompt can carry: control characters
 * are dropped first, the blank lines a terminal pads a selection with are
 * trimmed (the indentation of the first line stays), and only then is the text
 * measured against the budget.
 */
export function truncateTerminalExcerpt(
  raw: string,
  maxChars: number = MAX_TERMINAL_SELECTION_CHARS,
): { text: string; truncated: boolean } {
  const text = sanitizeTerminalText(raw).replace(/^\n+|\n+$/g, '');
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars)}\n… (truncated)`, truncated: true };
}

/**
 * The block a quick send pastes into an agent's input: one line that says
 * where the output came from, the output itself, and nothing else. It ends
 * with a newline so the user can type the question right after it, or submit
 * the paste as it is.
 */
export function formatQuickTerminalExcerpt(
  selection: Pick<AskTerminalSelectionContext, 'sourceLabel' | 'excerpt'>,
  options?: { sameSession?: boolean },
): string {
  const { text } = truncateTerminalExcerpt(selection.excerpt);
  if (text.trim().length === 0) return '';
  const header =
    options?.sameSession === true
      ? 'Regarding this terminal output:'
      : `From ${sanitizeTerminalText(selection.sourceLabel)}:`;
  return `${header}\n${fenced(text).join('\n')}\n`;
}

/** `42` for one line, `42..45` for a range. */
export function askLineRange(startLine: number, endLine: number): string {
  return startLine === endLine ? String(startLine) : `${startLine}..${endLine}`;
}

/** `line 42` for one line, `lines 42..45` for a range. */
function askLineLabel(startLine: number, endLine: number): string {
  return `${startLine === endLine ? 'line' : 'lines'} ${askLineRange(startLine, endLine)}`;
}

export interface AskAgentPromptInput {
  target: AskAgentTarget;
  intent: AskAgentIntent;
  instruction: string;
  /** Replaces the base rules section; omitted while the defaults apply. */
  rules?: string;
}

/**
 * The "political" section of a prompt: the `Intent:` line and the `Rules:`
 * block under it, exactly as the builders push them between the intro and the
 * context. It depends only on the selection and the intent, so the dialog can
 * show it as data, let the user edit it and hand it back through
 * `AskAgentPromptInput.rules`.
 */
export function askAgentBaseRules(target: AskAgentTarget, intent: AskAgentIntent): string {
  const lines: string[] = [];
  const questionIntent =
    'Intent: answer the question below. Do NOT edit, create, delete or rename any file, and do not run git commands that change state. Reading files is fine.';

  if (target.kind === 'workspace-file') {
    const historical = target.file.ref !== null;
    lines.push(
      intent === 'question'
        ? questionIntent
        : 'Intent: carry out the task below in the current working tree.',
    );
    lines.push('');
    lines.push('Rules:');
    if (historical) {
      lines.push(
        `- The ref ${sanitizeTerminalText(target.file.ref ?? '')} is read-only context; this workspace is not checked out at that revision.`,
      );
    }
    lines.push(
      intent === 'question'
        ? '- An answer in the chat is the whole deliverable: no file may be written.'
        : '- Only the current working tree may change; no commit, checkout, reset or rebase.',
    );
    return lines.join('\n');
  }

  if (target.kind === 'branch-diff-file') {
    const base = sanitizeTerminalText(target.file.base);
    const head = sanitizeTerminalText(target.file.headLabel);
    lines.push(
      intent === 'question'
        ? questionIntent
        : 'Intent: carry out the task below in the current working tree.',
    );
    lines.push('');
    lines.push('Rules:');
    lines.push(
      `- The comparison ${base} -> ${head} is read-only context; this workspace is not checked out at that comparison.`,
    );
    lines.push(
      intent === 'question'
        ? '- An answer in the chat is the whole deliverable: no file may be written.'
        : '- Only the current working tree may change; no commit, checkout, reset or rebase.',
    );
    return lines.join('\n');
  }

  if (target.kind === 'review-comments') {
    const count = target.comments.length;
    const notes = count === 1 ? 'note' : 'notes';
    return intent === 'question'
      ? `Intent: answer the review ${notes} below. Do NOT edit, create, delete or rename any file, and do not run git commands that change state. Reading files is fine.`
      : `Intent: address the review ${notes} below in the current working tree. No commit, checkout, reset or rebase.`;
  }

  if (target.kind === 'terminal-selection') {
    lines.push(
      intent === 'question'
        ? questionIntent
        : 'Intent: carry out the task below in the current working tree.',
    );
    lines.push('');
    lines.push('Rules:');
    lines.push(
      intent === 'question'
        ? '- An answer in the chat is the whole deliverable: no file may be written.'
        : '- Only the current working tree may change; no commit, checkout, reset or rebase.',
    );
    return lines.join('\n');
  }

  // commits, file, hunk and history-lines share the historical wording.
  lines.push(
    intent === 'question'
      ? 'Intent: answer the question below. Do NOT edit, create, delete or rename any file, and do not run git commands that change state. Reading files and history is fine.'
      : 'Intent: carry out the task below in the current working tree. The commits below are history used as context, not a base to restore: whatever you change applies to the files of the current working tree as they are now.',
  );
  lines.push('');
  lines.push('Rules:');
  lines.push(
    '- The history below is read-only; this workspace is not checked out at those commits.',
  );
  lines.push(
    intent === 'question'
      ? '- An answer in the chat is the whole deliverable: no file may be written.'
      : '- Only the current working tree may change; no commit, checkout, reset or rebase.',
  );
  lines.push('- Hashes are full Git object names; you can read them with git when you need more.');
  return lines.join('\n');
}

/**
 * The prompt of one workspace file. A working-tree file and a historical file
 * differ in what the agent may do: only the first is a file it could edit, and
 * only the second needs a ref it reads instead of checking out.
 */
function workspaceFilePrompt(
  file: AskWorkspaceFileContext,
  intent: AskAgentIntent,
  instruction: string,
  rules: string,
): string {
  const historical = file.ref !== null;
  const lines: string[] = [];

  lines.push(
    historical
      ? 'You are helping with a file from Git history in a Nest workspace.'
      : 'You are helping with a file in a Nest workspace.',
  );
  lines.push('');
  lines.push(...sanitizeTerminalText(rules).split('\n'));
  lines.push('');

  lines.push(`Path: ${sanitizeTerminalText(file.path)}`);
  if (historical) lines.push(`Ref: ${sanitizeTerminalText(file.ref ?? '')}`);
  if (file.startLine !== null) {
    const endLine = file.endLine ?? file.startLine;
    lines.push(`Lines: ${askLineRange(file.startLine, endLine)}`);
    if (file.excerpt !== null && file.excerpt !== '') {
      lines.push('Excerpt:');
      lines.push(...fenced(file.excerpt));
    }
  } else {
    lines.push(
      historical
        ? 'The file contents are not included: read the file at that ref with git if you need it.'
        : 'The file contents are not included: read the file in the workspace if you need it.',
    );
  }
  lines.push('');

  const instructionText = sanitizeTerminalText(instruction).trim();
  lines.push(intent === 'question' ? 'Question:' : 'Task:');
  lines.push(instructionText.length === 0 ? '(none given)' : instructionText);

  return lines.join('\n');
}

/**
 * The prompt of one file of a branch diff: the comparison is read-only context
 * and the workspace is not checked out at it. A line selection quotes the
 * selected lines of the head side; the whole file carries no patch.
 */
function branchDiffFilePrompt(
  file: AskBranchDiffFileContext,
  intent: AskAgentIntent,
  instruction: string,
  rules: string,
): string {
  const base = sanitizeTerminalText(file.base);
  const head = sanitizeTerminalText(file.headLabel);
  const lines: string[] = [];

  lines.push('You are helping with a file of a branch diff in a Nest workspace.');
  lines.push('');
  lines.push(...sanitizeTerminalText(rules).split('\n'));
  lines.push('');

  lines.push(`Comparison: ${base} -> ${head}`);
  lines.push(`Path: ${sanitizeTerminalText(file.path)}`);
  if (file.oldPath !== null && file.oldPath !== file.path) {
    lines.push(`Old path: ${sanitizeTerminalText(file.oldPath)}`);
  }
  lines.push(`Status: ${file.status}`);
  lines.push(`Changes: ${fileStat(file)}`);
  if (file.startLine !== null) {
    const endLine = file.endLine ?? file.startLine;
    lines.push(`Lines: ${askLineRange(file.startLine, endLine)}`);
    if (file.excerpt !== null && file.excerpt !== '') {
      lines.push('Excerpt:');
      lines.push(...fenced(file.excerpt));
    }
  } else {
    lines.push(
      'The patch is not included: read the diff with git or the file in the workspace if you need it.',
    );
  }
  lines.push('');

  const instructionText = sanitizeTerminalText(instruction).trim();
  lines.push(intent === 'question' ? 'Question:' : 'Task:');
  lines.push(instructionText.length === 0 ? '(none given)' : instructionText);

  return lines.join('\n');
}

/**
 * One saved review comment formatted the same way `comments.send` formats it,
 * so the preview and the prompt delivered to the agent match byte for byte.
 */
export function formatReviewCommentNote(comment: AskReviewCommentContext): string {
  const anchor = sanitizeTerminalText(commentAnchorLabel(comment));
  const header =
    comment.scope === 'file'
      ? `Review comment — ${anchor}`
      : `Review comment — ${anchor} (${comment.side})`;
  return [header, '', sanitizeTerminalText(comment.body), ''].join('\n');
}

/**
 * The prompt for one or more saved review comments from the working diff.
 * The note(s) themselves already carry the file, line range and body; the
 * intent controls whether the agent only answers or edits the working tree,
 * and an optional extra note is appended at the end.
 */
function reviewCommentsPrompt(
  comments: readonly AskReviewCommentContext[],
  intent: AskAgentIntent,
  instruction: string,
  rules: string,
): string {
  const lines: string[] = [];
  lines.push(...sanitizeTerminalText(rules).split('\n'));
  lines.push('');
  lines.push(comments.map(formatReviewCommentNote).join('\n').trimEnd());

  const instructionText = sanitizeTerminalText(instruction).trim();
  if (instructionText.length > 0) {
    lines.push('');
    lines.push(intent === 'question' ? 'Additional question:' : 'Additional instructions:');
    lines.push(instructionText);
  }
  return lines.join('\n');
}

/**
 * One request about terminal output captured from a tab. The output is the
 * only context the agent gets: it is not a file of the workspace, so a
 * question may read files but writes nothing, while a task may edit the
 * current working tree the output came from.
 */
function terminalSelectionPrompt(
  selection: AskTerminalSelectionContext,
  intent: AskAgentIntent,
  instruction: string,
  rules: string,
): string {
  const lines: string[] = [];
  const truncated = truncateTerminalExcerpt(selection.excerpt);

  lines.push(
    `You are helping with terminal output captured from ${sanitizeTerminalText(selection.sourceLabel)} in a Nest workspace.`,
  );
  lines.push('');
  lines.push(...sanitizeTerminalText(rules).split('\n'));
  lines.push('');

  lines.push('Terminal output:');
  lines.push(...fenced(truncated.text));
  if (truncated.truncated) {
    lines.push('Note: selection was truncated to fit the prompt budget.');
  }
  lines.push('');

  const instructionText = sanitizeTerminalText(instruction).trim();
  lines.push(intent === 'question' ? 'Question:' : 'Task:');
  lines.push(instructionText.length === 0 ? '(none given)' : instructionText);

  return lines.join('\n');
}

/**
 * The prompt of one request. It is deterministic on purpose: the dialog shows
 * exactly this string and `sessions.askAgent` receives exactly this string, so
 * the preview cannot drift from what the agent reads.
 *
 * The default carries a Git object ref and a summary, never a patch. A commit
 * target sends no diff at all, a file target sends its status and counts, and
 * only a hunk target or a line range sends the selected diff lines themselves.
 */
export function askAgentPrompt(input: AskAgentPromptInput): string {
  const { target } = input;
  const rules = input.rules ?? askAgentBaseRules(target, input.intent);
  const lines: string[] = [];

  // A workspace file or a working-diff review comment is not history: each has
  // its own intro and rules.
  if (target.kind === 'workspace-file') {
    return workspaceFilePrompt(target.file, input.intent, input.instruction, rules);
  }
  if (target.kind === 'branch-diff-file') {
    return branchDiffFilePrompt(target.file, input.intent, input.instruction, rules);
  }
  if (target.kind === 'review-comments') {
    return reviewCommentsPrompt(target.comments, input.intent, input.instruction, rules);
  }
  if (target.kind === 'terminal-selection') {
    return terminalSelectionPrompt(target.selection, input.intent, input.instruction, rules);
  }

  lines.push('You are helping with the history of a Git repository in a Nest workspace.');
  lines.push('');
  lines.push(...sanitizeTerminalText(rules).split('\n'));
  lines.push('');

  for (const commit of target.kind === 'commits' ? target.commits : [target.commit]) {
    lines.push(`Commit: ${sanitizeTerminalText(commit.hash)}`);
    lines.push(
      `Parent: ${commit.parentHash === null ? ROOT_COMMIT_LABEL : sanitizeTerminalText(commit.parentHash)}`,
    );
    lines.push(`Subject: ${sanitizeTerminalText(commit.subject)}`);
    if (target.kind === 'commits') {
      if (commit.files.length === 0) {
        // The caller only has the summary of a commit whose detail was read.
        lines.push('Changed files: (summary not loaded; read the commit with git if you need it)');
      } else {
        lines.push(`Changed files: ${commit.files.length}`);
        for (const file of commit.files) {
          lines.push(
            `  ${file.status} ${sanitizeTerminalText(askFilePath(file))} (${fileStat(file)})`,
          );
        }
      }
      lines.push('');
    }
  }

  if (target.kind === 'file' || target.kind === 'hunk' || target.kind === 'history-lines') {
    const file = target.file;
    lines.push(`Path: ${sanitizeTerminalText(file.path)}`);
    if (file.oldPath !== null && file.oldPath !== file.path) {
      lines.push(`Old path: ${sanitizeTerminalText(file.oldPath)}`);
    }
    lines.push(`Status: ${file.status}`);
    lines.push(`Changes: ${fileStat(file)}`);
    if (target.kind === 'file') {
      lines.push('');
      lines.push('The patch is not included: ask about the file as a whole.');
    }
    lines.push('');
  }

  if (target.kind === 'hunk') {
    lines.push(`Old lines: ${target.hunk.oldStart}..${target.hunk.oldEnd}`);
    lines.push(`New lines: ${target.hunk.newStart}..${target.hunk.newEnd}`);
    lines.push(`Hunk header: ${sanitizeTerminalText(target.hunk.header)}`);
    lines.push('Patch:');
    lines.push(...fenced(target.hunk.patch));
    lines.push('');
  }

  if (target.kind === 'history-lines') {
    const { lines: selection } = target;
    lines.push(`Side: ${selection.side}`);
    lines.push(`Lines: ${askLineRange(selection.startLine, selection.endLine)}`);
    lines.push('Excerpt:');
    lines.push(...fenced(selection.excerpt));
    lines.push('');
  }

  const instruction = sanitizeTerminalText(input.instruction).trim();
  lines.push(input.intent === 'question' ? 'Question:' : 'Task:');
  lines.push(instruction.length === 0 ? '(none given)' : instruction);

  return lines.join('\n');
}

/** What the dialog calls the current selection. */
export function askAgentTitle(target: AskAgentTarget): string {
  if (target.kind === 'commits') {
    const count = target.commits.length;
    return `Ask an agent about ${count} commit${count === 1 ? '' : 's'}`;
  }
  if (target.kind === 'review-comments') {
    const count = target.comments.length;
    if (count === 1 && target.comments[0] !== undefined) {
      const note = target.comments[0];
      const range = note.endLine > note.line ? `${note.line}-${note.endLine}` : `${note.line}`;
      return `Send review note (${note.filePath}:${range})`;
    }
    return `Send ${count} review notes to an agent`;
  }
  if (target.kind === 'workspace-file') {
    const { path, startLine, endLine } = target.file;
    return startLine === null
      ? `Ask an agent about ${path}`
      : `Ask an agent about ${askLineLabel(startLine, endLine ?? startLine)} of ${path}`;
  }
  if (target.kind === 'branch-diff-file') {
    const { base, headLabel, startLine, endLine } = target.file;
    const file = askFilePath(target.file);
    const comparison = `${base} -> ${headLabel}`;
    return startLine === null
      ? `Ask an agent about ${file} (${comparison})`
      : `Ask an agent about ${askLineLabel(startLine, endLine ?? startLine)} of ${file} (${comparison})`;
  }
  if (target.kind === 'terminal-selection') {
    const label = sanitizeTerminalText(target.selection.sourceLabel).trim();
    return label.length === 0
      ? 'Ask an agent about terminal selection'
      : `Ask an agent about output from ${label}`;
  }
  const file = askFilePath(target.file);
  if (target.kind === 'file') return `Ask an agent about ${file}`;
  if (target.kind === 'history-lines') {
    const { startLine, endLine } = target.lines;
    return `Ask an agent about ${askLineLabel(startLine, endLine)} of ${file}`;
  }
  return `Ask an agent about lines ${target.hunk.oldStart}..${target.hunk.oldEnd} of ${file}`;
}

/** A key that names the selection, so the dialog resets when it changes. */
export function askAgentTargetKey(target: AskAgentTarget): string {
  if (target.kind === 'commits') {
    return `commits:${target.commits.map((commit) => commit.hash).join(',')}`;
  }
  if (target.kind === 'review-comments') {
    return `review-comments:${target.comments.map((comment) => comment.id).join(',')}`;
  }
  if (target.kind === 'workspace-file') {
    const { path, ref, startLine, endLine } = target.file;
    const range = startLine === null ? 'file' : askLineRange(startLine, endLine ?? startLine);
    return `workspace-file:${ref ?? 'worktree'}:${path}:${range}`;
  }
  if (target.kind === 'branch-diff-file') {
    const { base, headLabel, path, startLine, endLine } = target.file;
    const range = startLine === null ? 'file' : askLineRange(startLine, endLine ?? startLine);
    return `branch-diff-file:${base}:${headLabel}:${path}:${range}`;
  }
  if (target.kind === 'terminal-selection') {
    const { sourceSessionId, excerpt } = target.selection;
    return `terminal-selection:${sourceSessionId}:${excerpt.length}:${excerpt.slice(0, 64)}`;
  }
  const base = `${target.kind}:${target.commit.hash}:${target.file.path}`;
  if (target.kind === 'hunk') return `${base}:${target.hunk.header}`;
  if (target.kind === 'history-lines') {
    const { side, startLine, endLine } = target.lines;
    return `${base}:${side}:${askLineRange(startLine, endLine)}`;
  }
  return base;
}

/**
 * The prompt the dialog shows and the send hands to the session: the user's
 * edited text while it exists, else the one generated from the draft.
 */
export function askAgentEffectivePrompt(draft: AskAgentDraft): string {
  return (
    draft.customPrompt ??
    askAgentPrompt({
      target: draft.target,
      intent: draft.intent,
      instruction: draft.instruction,
      ...(draft.customRules !== null ? { rules: draft.customRules } : {}),
    })
  );
}

/** Alias of `askAgentEffectivePrompt`, kept for callers that read it as a helper. */
export const effectiveAskAgentPrompt = askAgentEffectivePrompt;

/** Opens the dialog on one selection, with the remembered session pre-picked. */
export function openAskAgent(input: {
  target: AskAgentTarget;
  sessions: readonly Session[];
  taskId: string;
  selectedSessionId: string | null;
  /** Session the selection came from, if any: it is preferred while eligible. */
  sourceSessionId?: string | null;
}): AskAgentState {
  const picked = pickPreferredAskAgentSession(
    input.sessions,
    input.taskId,
    input.selectedSessionId,
    input.sourceSessionId,
  );
  return {
    draft: {
      target: input.target,
      // Review comments from the working diff default to acting on the code,
      // while history and file inspection default to a read-only question.
      intent: input.target.kind === 'review-comments' ? 'task' : 'question',
      instruction: '',
      sessionId: picked?.id ?? null,
      customPrompt: null,
      customRules: null,
    },
    sending: false,
    refusal: null,
  };
}

/**
 * The state after one control of the dialog changed; a draft is never cleared.
 * Changing `intent` or `instruction` drops a hand-edited prompt so the
 * generated one follows the template controls again, and an intent change
 * also drops edited base rules because they belong to the previous intent.
 */
export function askAgentDraftChanged(
  state: AskAgentState,
  patch: Partial<
    Pick<AskAgentDraft, 'intent' | 'instruction' | 'sessionId' | 'customPrompt' | 'customRules'>
  >,
): AskAgentState {
  const clearsCustomPrompt =
    ('intent' in patch || 'instruction' in patch) && !('customPrompt' in patch);
  const clearsCustomRules = 'intent' in patch && !('customRules' in patch);
  const draft: AskAgentDraft = {
    ...state.draft,
    ...patch,
    ...(clearsCustomPrompt ? { customPrompt: null } : {}),
    ...(clearsCustomRules ? { customRules: null } : {}),
  };
  return { ...state, draft, refusal: null };
}

/**
 * A refusal keeps the instruction and the intent exactly as the user wrote
 * them: the reason is shown next to the draft instead of replacing it.
 */
export function askAgentRefused(state: AskAgentState, message: string): AskAgentState {
  return { ...state, sending: false, refusal: message };
}

/** The state of one send in flight; a second click must not send again. */
export function askAgentSending(state: AskAgentState): AskAgentState {
  return { ...state, sending: true, refusal: null };
}
