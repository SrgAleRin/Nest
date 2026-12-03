import {
  sanitizeTerminalText,
  type DiffFileStatus,
  type DiffHunk,
  type GitCommit,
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

/** The three selections the graph, the historical file view and a hunk offer. */
export type AskAgentKind = 'commits' | 'file' | 'hunk';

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

export type AskAgentTarget =
  | { kind: 'commits'; commits: AskCommitContext[] }
  | { kind: 'file'; commit: AskCommitContext; file: AskFileContext }
  | { kind: 'hunk'; commit: AskCommitContext; file: AskFileContext; hunk: AskHunkContext };

/** The part of the dialog the user controls; a refusal never resets it. */
export interface AskAgentDraft {
  target: AskAgentTarget;
  intent: AskAgentIntent;
  instruction: string;
  sessionId: string | null;
}

/** One prompt that reached a session, so the dialog can offer `Open session`. */
export interface AskAgentDelivery {
  sessionId: string;
  sessionTitle: string;
  /** The exact text that was handed to the PTY. */
  prompt: string;
}

export interface AskAgentState {
  draft: AskAgentDraft;
  sending: boolean;
  /** Why the last send did not leave; the draft above is untouched. */
  refusal: string | null;
  delivery: AskAgentDelivery | null;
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
      session.harnessId !== 'shell' &&
      (session.status === 'starting' || session.status === 'running' || session.status === 'idle'),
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

/** The patch text of one hunk: the lines as git printed them, `+`/`-`/space. */
export function askHunkPatch(hunk: DiffHunk): string {
  return hunk.lines
    .map((line) => {
      if (line.type === 'add') return `+${line.text}`;
      if (line.type === 'del') return `-${line.text}`;
      if (line.type === 'meta') return line.text;
      return ` ${line.text}`;
    })
    .join('\n');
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
export function askFilePath(file: AskFileContext): string {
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

export interface AskAgentPromptInput {
  target: AskAgentTarget;
  intent: AskAgentIntent;
  instruction: string;
}

/**
 * The prompt of one request. It is deterministic on purpose: the dialog shows
 * exactly this string and `sessions.askAgent` receives exactly this string, so
 * the preview cannot drift from what the agent reads.
 *
 * The default carries a Git object ref and a summary, never a patch. A commit
 * target sends no diff at all, a file target sends its status and counts, and
 * only a hunk target sends the hunk itself.
 */
export function askAgentPrompt(input: AskAgentPromptInput): string {
  const { target } = input;
  const lines: string[] = [];

  lines.push('You are helping with the history of a Git repository in a Nest workspace.');
  lines.push('');
  lines.push(
    input.intent === 'question'
      ? 'Intent: answer the question below. Do NOT edit, create, delete or rename any file, and do not run git commands that change state. Reading files and history is fine.'
      : 'Intent: carry out the task below in the current working tree. The commits below are history used as context, not a base to restore: whatever you change applies to the files of the current working tree as they are now.',
  );
  lines.push('');
  lines.push('Rules:');
  lines.push(
    '- The history below is read-only; this workspace is not checked out at those commits.',
  );
  lines.push(
    input.intent === 'question'
      ? '- An answer in the chat is the whole deliverable: no file may be written.'
      : '- Only the current working tree may change; no commit, checkout, reset or rebase.',
  );
  lines.push('- Hashes are full Git object names; you can read them with git when you need more.');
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

  if (target.kind === 'file' || target.kind === 'hunk') {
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
  const file = askFilePath(target.file);
  if (target.kind === 'file') return `Ask an agent about ${file}`;
  return `Ask an agent about lines ${target.hunk.oldStart}..${target.hunk.oldEnd} of ${file}`;
}

/** A key that names the selection, so the dialog resets when it changes. */
export function askAgentTargetKey(target: AskAgentTarget): string {
  if (target.kind === 'commits') {
    return `commits:${target.commits.map((commit) => commit.hash).join(',')}`;
  }
  const base = `${target.kind}:${target.commit.hash}:${target.file.path}`;
  return target.kind === 'hunk' ? `${base}:${target.hunk.header}` : base;
}

/** Opens the dialog on one selection, with the remembered session pre-picked. */
export function openAskAgent(input: {
  target: AskAgentTarget;
  sessions: readonly Session[];
  taskId: string;
  selectedSessionId: string | null;
}): AskAgentState {
  const picked = pickAskAgentSession(input.sessions, input.taskId, input.selectedSessionId);
  return {
    draft: {
      target: input.target,
      intent: 'question',
      instruction: '',
      sessionId: picked?.id ?? null,
    },
    sending: false,
    refusal: null,
    delivery: null,
  };
}

/** The state after one control of the dialog changed; a draft is never cleared. */
export function askAgentDraftChanged(
  state: AskAgentState,
  patch: Partial<Pick<AskAgentDraft, 'intent' | 'instruction' | 'sessionId'>>,
): AskAgentState {
  return { ...state, draft: { ...state.draft, ...patch }, refusal: null };
}

/**
 * A refusal keeps the instruction and the intent exactly as the user wrote
 * them: the reason is shown next to the draft instead of replacing it.
 */
export function askAgentRefused(state: AskAgentState, message: string): AskAgentState {
  return { ...state, sending: false, refusal: message };
}

/** A delivered prompt; the draft stays so the dialog still shows what it sent. */
export function askAgentDelivered(state: AskAgentState, delivery: AskAgentDelivery): AskAgentState {
  return { ...state, sending: false, refusal: null, delivery };
}

/** The confirmation the dialog shows above the preview after a send. */
export function askAgentDeliveryNotice(delivery: AskAgentDelivery): string {
  return `Sent to ${delivery.sessionTitle}. Nothing in the workspace changed.`;
}
