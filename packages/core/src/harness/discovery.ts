import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sanitizeTerminalText, type HarnessConversation, type HarnessId } from '@nest/shared';
import { conversationContext, openCodeContext, transcriptTurn } from './transcript.js';

/**
 * How far before the launch we still look for a conversation that an explicit
 * "continue latest" resume just touched: the CLI rewrites the file a moment
 * after Nest records the launch. A fresh start never uses this slack, so a
 * conversation that already existed when the tab started cannot be mistaken
 * for the new tab's own conversation.
 */
const CONTINUE_SLACK_MS = 15_000;

const HEAD_BYTES = 1024 * 1024;

/** Longest tab title a discovered conversation may produce. */
const TITLE_MAX = 60;

/**
 * How much of a conversation's first prompt is kept for title extraction.
 *
 * A prompt Nest composed is long: the Ask Agent preamble alone runs past 250
 * characters before the user's own words appear, so the raw text must not be
 * cut down to a tab-sized string here — `cleanConversationTitle` needs the whole
 * thing to find the part worth showing.
 */
const MAX_CONVERSATION_TITLE = 8192;

/** Longest title `history()` reports; the picker has always shown this much. */
const HISTORY_TITLE_MAX = 160;

export interface HarnessDiscoveryOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Injectable for tests; defaults to a short-lived child process. */
  run?: (command: string, args: string[], cwd: string) => Promise<string>;
}

export interface FindOptions {
  /**
   * Also accept conversations whose last activity is recent. Needed after a
   * "continue latest" resume, where the CLI touches an existing conversation
   * instead of creating a new one (OpenCode keeps `created` unchanged).
   */
  includeUpdated?: boolean;
  /** Ids already bound to another Nest session; they are never returned. */
  claimedIds?: Iterable<string>;
  /**
   * Output of the launched process itself. A conversation id printed there is
   * the only positive proof that the conversation belongs to this process.
   */
  processOutput?: string;
  /**
   * Another tab runs the same harness in the same workspace. Timestamps then
   * prove nothing, so only a process-reported id may become `exact`.
   */
  hasSiblingSession?: boolean;
}

export type DiscoveryConfidence = 'exact' | 'heuristic';

export type DiscoveryReason =
  /** The launched process printed the conversation id itself. */
  | 'process_reported'
  /** Exactly one conversation for this cwd appeared after the launch. */
  | 'unique_after_launch'
  /** Several conversations for the same cwd are plausible. */
  | 'ambiguous_candidates'
  /** The only candidate was created before this tab started. */
  | 'predates_launch'
  /** The CLI was asked to continue its latest conversation. */
  | 'continued_latest'
  /** The candidate already belongs to another session or tab. */
  | 'claimed_elsewhere'
  | 'no_candidates';

export interface DiscoveryResult {
  id: string | null;
  confidence: DiscoveryConfidence;
  reason: DiscoveryReason;
  /** Conversations found for the same cwd inside the time window. */
  candidates: number;
  createdAtMs: number | null;
  /** The conversation's own first user prompt, cleaned for a tab title. */
  title: string | null;
}

interface Candidate {
  path: string;
  mtimeMs: number;
}

interface Conversation {
  id: string;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  transcriptPath?: string;
  title?: string;
}

// Native ids become process arguments, including on Windows through cmd.exe.
export function isNativeConversationId(id: string): boolean {
  return /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,199}$/.test(id);
}

/**
 * Finds the harness conversation that belongs to a Nest session.
 *
 * Every adapter gathers the conversations for the working directory that
 * appeared inside the time window; the shared resolver then decides how strong
 * the ownership evidence is. `exact` means the launched process named the
 * conversation itself, or it is the only conversation that appeared after the
 * launch and nobody else claims it. Everything else is `heuristic` and must
 * never be applied automatically. Returning no id is normal and simply keeps
 * the `latest` resume fallback.
 */
export class HarnessDiscovery {
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly run: (command: string, args: string[], cwd: string) => Promise<string>;

  constructor(options: HarnessDiscoveryOptions = {}) {
    this.homeDir = options.homeDir ?? os.homedir();
    this.env = options.env ?? process.env;
    this.run = options.run ?? runCommand;
  }

  async find(
    harnessId: HarnessId,
    cwd: string,
    since: Date,
    options: FindOptions = {},
  ): Promise<DiscoveryResult> {
    const includeUpdated = options.includeUpdated ?? false;
    const launchMs = since.getTime();
    const windowStartMs = includeUpdated ? launchMs - CONTINUE_SLACK_MS : launchMs;
    const conversations = await this.collect(harnessId, cwd, windowStartMs, includeUpdated);

    return resolveCandidates(conversations, {
      includeUpdated,
      launchMs,
      claimedIds: options.claimedIds ?? [],
      processOutput: options.processOutput ?? '',
      hasSiblingSession: options.hasSiblingSession ?? false,
    });
  }

  async history(harnessId: HarnessId, cwd: string): Promise<HarnessConversation[]> {
    const entries = await this.historyEntries(harnessId, cwd);
    return entries.slice(0, 50).map((entry) => ({
      harnessId,
      id: entry.id,
      // The stored title is the raw first prompt, long enough to clean; the
      // history picker keeps the compact one-line form it always had.
      title: collapseWhitespace(entry.title ?? '').slice(0, HISTORY_TITLE_MAX) || entry.id,
      updatedAt: entry.updatedAtMs ? new Date(entry.updatedAtMs).toISOString() : null,
      canCopyContext: Boolean(entry.transcriptPath) || harnessId === 'opencode',
    }));
  }

  /**
   * Title of one conversation the session already owns.
   *
   * A tab that binds its id before the CLI writes the first prompt would stay
   * labelled with the harness name, so it keeps asking for just the title. This
   * lookup never runs the candidate claiming logic: the id is already proven,
   * and re-running `find` could only disturb it.
   */
  async titleFor(
    harnessId: HarnessId,
    cwd: string,
    conversationId: string,
  ): Promise<string | null> {
    const entries = await this.collect(harnessId, cwd, 0, true);
    const entry = entries.find((item) => item.id === conversationId);
    return entry ? cleanConversationTitle(entry.title) : null;
  }

  async context(harnessId: HarnessId, cwd: string, id: string): Promise<string> {
    const entry = (await this.historyEntries(harnessId, cwd)).find((item) => item.id === id);
    if (!entry) return '';
    if (entry.transcriptPath) return conversationContext(harnessId, entry.transcriptPath);
    if (harnessId === 'opencode') {
      for (const args of [
        ['session', 'export', id],
        ['export', id],
      ]) {
        try {
          const output = await this.run('opencode', args, cwd);
          return openCodeContext(output, id, (directory) => samePath(directory, cwd));
        } catch {
          // Older versions expose export as a top-level command.
        }
      }
    }
    return '';
  }

  private async historyEntries(harnessId: HarnessId, cwd: string): Promise<Conversation[]> {
    const entries = await this.collect(harnessId, cwd, 0, true);
    const seen = new Set<string>();
    return entries
      .sort((a, b) => stamp(b, true) - stamp(a, true))
      .filter(({ id }) => {
        if (!isNativeConversationId(id) || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
  }

  private collect(
    harnessId: HarnessId,
    cwd: string,
    windowStartMs: number,
    includeUpdated: boolean,
  ): Promise<Conversation[]> {
    switch (harnessId) {
      case 'opencode':
        return this.findOpenCode(cwd, windowStartMs, includeUpdated);
      case 'codex':
        return this.findCodex(cwd, windowStartMs);
      case 'pi':
        return this.findPi(cwd, windowStartMs);
      case 'copilot':
        return this.findCopilot(cwd, windowStartMs);
      case 'claude':
        return this.findClaude(cwd, windowStartMs);
      case 'qwen':
        return this.findQwen(cwd, windowStartMs);
      case 'fake':
        return this.findFake(cwd, windowStartMs);
      default:
        return Promise.resolve([]);
    }
  }

  private async findOpenCode(
    cwd: string,
    sinceMs: number,
    includeUpdated: boolean,
  ): Promise<Conversation[]> {
    let output: string;
    try {
      output = await this.run('opencode', ['session', 'list', '--format', 'json', '-n', '50'], cwd);
    } catch {
      return [];
    }

    const start = output.indexOf('[');
    const end = output.lastIndexOf(']');
    if (start < 0 || end < start) return [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(output.slice(start, end + 1));
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];

    const found: Conversation[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const id = record.id;
      const directory = record.directory;
      const created = record.created;
      const updated = record.updated;
      if (typeof id !== 'string') continue;
      if (typeof directory !== 'string' || !samePath(directory, cwd)) continue;

      const createdAtMs = validTimestamp(created);
      const updatedAtMs = validTimestamp(updated) ?? createdAtMs;
      const fresh =
        (createdAtMs !== null && createdAtMs >= sinceMs) ||
        (includeUpdated && updatedAtMs !== null && updatedAtMs >= sinceMs);
      if (!fresh) continue;

      const title =
        typeof record.title === 'string' ? record.title.trim().slice(0, 160) : undefined;
      found.push({ id, createdAtMs, updatedAtMs, title });
    }
    return found;
  }

  private async findCodex(cwd: string, sinceMs: number): Promise<Conversation[]> {
    const root = this.env.CODEX_HOME
      ? path.join(this.env.CODEX_HOME, 'sessions')
      : path.join(this.homeDir, '.codex', 'sessions');

    const files = await recentFiles(
      root,
      sinceMs,
      (candidate) =>
        candidate.path.endsWith('.jsonl') && path.basename(candidate.path).startsWith('rollout-'),
    );

    const found: Conversation[] = [];
    for (const file of files) {
      const head = await readHead(file.path);
      if (!head) continue;
      for (const line of firstLines(head, 5)) {
        const record = parseJsonObject(line);
        if (!record) continue;
        if (record.type !== 'session_meta') continue;
        const payload = asRecord(record.payload);
        if (!payload) continue;
        const id = payload.id;
        const sessionCwd = payload.cwd;
        if (typeof id === 'string' && typeof sessionCwd === 'string' && samePath(sessionCwd, cwd)) {
          found.push(transcriptConversation('codex', id, file, head));
          break;
        }
      }
    }
    return found;
  }

  private async findPi(cwd: string, sinceMs: number): Promise<Conversation[]> {
    const root =
      this.env.PI_CODING_AGENT_SESSION_DIR ||
      path.join(
        this.env.PI_CODING_AGENT_DIR || path.join(this.homeDir, '.pi', 'agent'),
        'sessions',
      );
    const files = await recentFiles(root, sinceMs, (candidate) =>
      candidate.path.endsWith('.jsonl'),
    );

    const found: Conversation[] = [];
    for (const file of files) {
      const head = await readHead(file.path);
      if (!head) continue;
      for (const line of firstLines(head, 5)) {
        const record = parseJsonObject(line);
        if (!record) continue;
        const id = record.id;
        const sessionCwd = record.cwd;
        if (typeof id === 'string' && typeof sessionCwd === 'string' && samePath(sessionCwd, cwd)) {
          found.push(transcriptConversation('pi', id, file, head));
          break;
        }
      }
    }
    return found;
  }

  private async findCopilot(cwd: string, sinceMs: number): Promise<Conversation[]> {
    const root = path.join(this.homeDir, '.copilot', 'session-state');
    // `workspace.yaml` is written when the session starts, before any turn, and
    // Copilot refuses to resume a session it has no conversation for ("No
    // session, task, or name matched"). `events.jsonl` is the conversation
    // itself, so it only appears once the session is actually resumable.
    const files = await recentFiles(
      root,
      sinceMs,
      (candidate) => path.basename(candidate.path) === 'events.jsonl',
    );

    const found: Conversation[] = [];
    for (const file of files) {
      const dir = path.dirname(file.path);
      const text = await readText(path.join(dir, 'workspace.yaml'));
      if (!text) continue;
      const id = yamlField(text, 'id') ?? path.basename(dir);
      const sessionCwd = yamlField(text, 'cwd');
      if (!sessionCwd || !samePath(sessionCwd, cwd)) continue;
      // The conversation was created when its workspace was written, however
      // recently it was updated, so a session that already existed before this
      // tab started can never be adopted as `exact`.
      const createdAtMs = parseTimestamp(yamlField(text, 'created_at')) ?? file.mtimeMs;
      // Copilot writes `summary` only after it has something to summarise, so
      // early in a session the first user message of `events.jsonl` is the only
      // title there is.
      const summary = yamlField(text, 'summary');
      const head = summary ? null : await readHead(file.path);
      found.push({
        id,
        createdAtMs,
        updatedAtMs: file.mtimeMs,
        title: capConversationTitle(summary ?? firstUserText('copilot', head ?? '')),
        transcriptPath: file.path,
      });
    }
    return found;
  }

  private async findClaude(cwd: string, sinceMs: number): Promise<Conversation[]> {
    const root = path.join(this.homeDir, '.claude', 'projects');
    const files = await recentFiles(root, sinceMs, (candidate) =>
      candidate.path.endsWith('.jsonl'),
    );
    const encodedDir = encodeCwd(cwd);

    const found: Conversation[] = [];
    for (const file of files) {
      const head = await readHead(file.path);
      if (!head) continue;

      let sessionId: string | null = null;
      let sessionCwd: string | null = null;
      for (const line of firstLines(head, 20)) {
        const record = parseJsonObject(line);
        if (!record) continue;
        if (typeof record.sessionId === 'string') sessionId = record.sessionId;
        if (typeof record.cwd === 'string') sessionCwd = record.cwd;
        if (sessionId && sessionCwd) break;
      }

      const id = sessionId ?? path.basename(file.path, '.jsonl');
      if (sessionCwd && samePath(sessionCwd, cwd)) {
        found.push(transcriptConversation('claude', id, file, head));
      } else if (!sessionCwd && path.basename(path.dirname(file.path)) === encodedDir) {
        found.push(fileConversation(id, file));
      }
    }
    return found;
  }

  private async findQwen(cwd: string, sinceMs: number): Promise<Conversation[]> {
    const base =
      this.env.QWEN_HOME || this.env.QWEN_RUNTIME_DIR || path.join(this.homeDir, '.qwen');
    const projectDir = path.join(base, 'projects', encodeQwenCwd(cwd));
    if (!(await directoryExists(projectDir))) return [];

    const files = await recentFiles(path.join(projectDir, 'chats'), sinceMs, (candidate) =>
      candidate.path.endsWith('.jsonl'),
    );
    const found: Conversation[] = [];
    for (const file of files) {
      const head = await readHead(file.path);
      const sessionCwd =
        head &&
        firstLines(head, 30)
          .map((line) => parseJsonObject(line)?.cwd)
          .find((value): value is string => typeof value === 'string');
      const id = path.basename(file.path, '.jsonl');
      if (sessionCwd && !samePath(sessionCwd, cwd)) continue;
      // Older logs may only be scoped by their encoded directory. Do not
      // export text unless the original, unencoded cwd is recorded.
      found.push(
        sessionCwd ? transcriptConversation('qwen', id, file, head) : fileConversation(id, file),
      );
    }
    return found;
  }

  private async findFake(cwd: string, sinceMs: number): Promise<Conversation[]> {
    const root = this.env.NEST_FAKE_SESSION_DIR;
    if (!root) return [];

    const files = await recentFiles(root, sinceMs, (candidate) => candidate.path.endsWith('.json'));

    const found: Conversation[] = [];
    for (const file of files) {
      const text = await readText(file.path);
      if (!text) continue;
      const record = parseJsonObject(text);
      if (!record) continue;
      const id = record.id;
      const sessionCwd = record.cwd;
      if (typeof id === 'string' && typeof sessionCwd === 'string' && samePath(sessionCwd, cwd)) {
        found.push(fileConversation(id, file));
      }
    }
    return found;
  }
}

/**
 * Turns the candidate list into a binding decision.
 *
 * Only a conversation id that the launched process printed is `exact` on its
 * own; a lone conversation created after the launch is `exact` too, but only
 * while it is the only tab on that workspace. Any second candidate for the same
 * cwd, a parallel tab, a candidate that predates the launch or an id claimed by
 * another session downgrades the answer to `heuristic`. Heuristic ids stay
 * usable on request but are never applied automatically.
 */
function resolveCandidates(
  conversations: Conversation[],
  input: {
    includeUpdated: boolean;
    launchMs: number;
    claimedIds: Iterable<string>;
    processOutput: string;
    hasSiblingSession: boolean;
  },
): DiscoveryResult {
  const claimed = new Set(input.claimedIds);
  const ordered = [...conversations].sort(
    (left, right) => stamp(right, input.includeUpdated) - stamp(left, input.includeUpdated),
  );
  const candidates = ordered.length;
  if (candidates === 0) {
    return {
      id: null,
      confidence: 'heuristic',
      reason: 'no_candidates',
      candidates,
      createdAtMs: null,
      title: null,
    };
  }

  const output = stripAnsi(input.processOutput);
  const reported = output
    ? ordered.find(
        (conversation) => !claimed.has(conversation.id) && output.includes(conversation.id),
      )
    : undefined;
  if (reported) {
    return {
      id: reported.id,
      confidence: 'exact',
      reason: 'process_reported',
      candidates,
      createdAtMs: reported.createdAtMs,
      title: cleanConversationTitle(reported.title),
    };
  }

  const best = ordered.find((conversation) => !claimed.has(conversation.id));
  if (!best) {
    return {
      id: null,
      confidence: 'heuristic',
      reason: 'claimed_elsewhere',
      candidates,
      createdAtMs: null,
      title: null,
    };
  }

  const unbound = (reason: DiscoveryReason): DiscoveryResult => ({
    id: null,
    confidence: 'heuristic',
    reason,
    candidates,
    createdAtMs: null,
    title: null,
  });

  // "Continue latest" means the CLI picked the conversation, not us: the id is
  // a hint the user may act on, never an automatic choice.
  if (input.includeUpdated) {
    return {
      id: best.id,
      confidence: 'heuristic',
      reason: 'continued_latest',
      candidates,
      createdAtMs: best.createdAtMs,
      title: cleanConversationTitle(best.title),
    };
  }

  // Ambiguity is judged on every conversation for the cwd, not only on the
  // unclaimed ones: a parallel tab may simply not have bound its id yet. A
  // guess here would let two tabs adopt each other's conversation, so no id is
  // stored at all and the session keeps the "latest" fallback.
  if (candidates > 1 || input.hasSiblingSession) return unbound('ambiguous_candidates');
  if (best.createdAtMs === null || best.createdAtMs < input.launchMs) {
    return unbound('predates_launch');
  }

  return {
    id: best.id,
    confidence: 'exact',
    reason: 'unique_after_launch',
    candidates,
    createdAtMs: best.createdAtMs,
    title: cleanConversationTitle(best.title),
  };
}

function stamp(conversation: Conversation, includeUpdated: boolean): number {
  const primary = includeUpdated ? conversation.updatedAtMs : conversation.createdAtMs;
  return primary ?? conversation.createdAtMs ?? conversation.updatedAtMs ?? 0;
}

function fileConversation(id: string, file: Candidate): Conversation {
  // File adapters only know the file timestamp; the scan window already limits
  // it to the launch, so it is good enough for ordering and the freshness test.
  return { id, createdAtMs: file.mtimeMs, updatedAtMs: file.mtimeMs };
}

function transcriptConversation(
  harnessId: HarnessId,
  id: string,
  file: Candidate,
  head: string,
): Conversation {
  const title = capConversationTitle(firstUserText(harnessId, head));
  return { ...fileConversation(id, file), transcriptPath: file.path, title };
}

/** Keeps the raw first prompt whole enough for `cleanConversationTitle`. */
function capConversationTitle(value: string | undefined): string | undefined {
  return value?.slice(0, MAX_CONVERSATION_TITLE);
}

const CODEX_USER_MESSAGE_BEGIN = '## My request for Codex:';

function stripCodexUserMessagePrefix(text: string): string {
  const index = text.indexOf(CODEX_USER_MESSAGE_BEGIN);
  if (index < 0) return text.trim();
  return text.slice(index + CODEX_USER_MESSAGE_BEGIN.length).trim();
}

function isSyntheticInstructionText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith('<')) return true;
  if (/^#\s*AGENTS\.md instructions\b/i.test(trimmed)) return true;
  return (
    trimmed.startsWith(
      'Warning: The maximum number of unified exec processes you can keep open is',
    ) ||
    (trimmed.startsWith('Warning: apply_patch was requested via ') &&
      trimmed.endsWith('Use the apply_patch tool instead of exec_command.')) ||
    trimmed.startsWith('Warning: Your account was flagged for potentially high-risk cyber activity')
  );
}

/**
 * Codex records the human's actual prompt structurally as an `event_msg`
 * (`payload.type = "user_message"` in older releases, or `payload.type =
 * "item_completed"` with `item.type = "UserMessage"` in 0.153+), separate from
 * injected `response_item` user context (AGENTS.md, environment_context, skills,
 * hooks, warnings). Prefer those events when present so synthetic context can
 * never masquerade as a tab title.
 */
function codexEventUserText(lines: string[]): string | undefined {
  for (const line of lines) {
    const record = parseJsonObject(line);
    if (!record || record.type !== 'event_msg') continue;
    const payload = asRecord(record.payload);
    if (!payload) continue;

    let raw: string | null = null;
    if (payload.type === 'user_message' && typeof payload.message === 'string') {
      raw = payload.message;
    } else if (payload.type === 'item_completed') {
      const item = asRecord(payload.item);
      if (item?.type === 'UserMessage' && Array.isArray(item.content)) {
        raw = item.content
          .map(asRecord)
          .filter(
            (part): part is Record<string, unknown> =>
              part !== null && ['text', 'input_text'].includes(String(part.type)),
          )
          .map((part) => (typeof part.text === 'string' ? part.text : ''))
          .join('\n');
      }
    }
    if (raw === null) continue;
    const text = stripCodexUserMessagePrefix(sanitizeTerminalText(raw));
    if (text.length > 0 && !isSyntheticInstructionText(text)) return text;
  }
  return undefined;
}

/**
 * Codex may pack injected context (`# AGENTS.md instructions...`,
 * `<environment_context>...`) and the real user text into separate `content`
 * parts of one `response_item`, or emit synthetic user `response_item` messages
 * before the first prompt. Filter out synthetic parts before falling back to
 * `response_item` messages.
 */
function codexResponseUserText(lines: string[]): string | undefined {
  for (const line of lines) {
    const record = parseJsonObject(line);
    if (!record || record.type !== 'response_item') continue;
    const payload = asRecord(record.payload);
    if (!payload || payload.type !== 'message' || payload.role !== 'user') continue;
    const content = payload.content;
    const parts: string[] = [];
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const item of content) {
        const part = asRecord(item);
        if (!part || !['text', 'input_text', 'output_text'].includes(String(part.type))) continue;
        if (typeof part.text === 'string') parts.push(part.text);
      }
    }
    const kept = parts
      .map((part) => stripCodexUserMessagePrefix(sanitizeTerminalText(part)))
      .filter((part) => part.length > 0 && !isSyntheticInstructionText(part));
    if (kept.length > 0) return kept.join('\n');
  }
  return undefined;
}

/**
 * The first user message of a transcript head, if it has one yet.
 *
 * The scan is generous on purpose: a CLI may write its environment, system
 * prompt and tool setup as their own events before the prompt the user typed.
 */
function firstUserText(harnessId: HarnessId, head: string): string | undefined {
  const lines = firstLines(head, 200);
  if (harnessId === 'codex') {
    return codexEventUserText(lines) ?? codexResponseUserText(lines);
  }
  return lines
    .map((line) => transcriptTurn(harnessId, line))
    .find((turn) => turn?.role === 'user' && !isSyntheticInstructionText(turn.text))?.text;
}

/**
 * Turns a conversation's first user prompt into a tab title.
 *
 * A transcript stores whatever reached the CLI, and a prompt Nest itself sent
 * opens with pages of instructions: a tab labelled "You are helping with the
 * history of a Git repository in a Nest workspace." says nothing about the
 * work. The user's own words are therefore pulled out first — the instruction
 * block of an Ask Agent prompt, the body of a review note — and only a plain
 * prompt is used as it is.
 */
export function cleanConversationTitle(raw: string | undefined | null): string | null {
  if (!raw) return null;
  if (isSyntheticInstructionText(raw)) return null;
  const text = collapseWhitespace(sanitizeTerminalText(raw));
  if (text.length === 0) return null;
  const title = nestPromptTitle(text) ?? text;
  return truncateTitle(title);
}

/**
 * The title of a prompt Nest composed itself, or null for anything else.
 *
 * The two shapes Nest sends start with a fixed preamble and carry the user's
 * own words in a known place; everything else is the user's prompt as typed.
 */
function nestPromptTitle(text: string): string | null {
  return instructionTitle(text) ?? reviewNoteTitle(text) ?? gitPromptTitle(text);
}

/**
 * The instruction the Ask Agent dialog appended to its own prompt: everything
 * after the last `Question:` / `Task:` marker. `(none given)` is the dialog's
 * placeholder for an empty instruction and carries no title.
 *
 * Only a prompt Nest composed is dissected this way: a user prompt such as
 * "Implement Task: sidebar" must stay whole instead of losing everything before
 * its own `Task:` word.
 */
function instructionTitle(text: string): string | null {
  if (!text.startsWith('You are helping with') && !text.startsWith('Intent: ')) return null;
  const marker = /(?:Additional question|Additional instructions|Question|Task):\s*/g;
  let end = -1;
  for (let match = marker.exec(text); match !== null; match = marker.exec(text)) {
    end = match.index + match[0].length;
  }
  if (end < 0) return null;
  const value = text.slice(end).trim();
  if (value.length === 0 || value === '(none given)') return null;
  return value;
}

/**
 * A review note prompt: the note body is what the user wrote, so it wins over
 * the file and range the note is anchored to.
 */
function reviewNoteTitle(text: string): string | null {
  const match = /Review comment — (.+?):(\d+(?:-\d+)?) \((?:old|new)\)\s*/.exec(text);
  if (!match) return null;
  const file = match[1] ?? '';
  const range = match[2] ?? '';
  const body = text.slice(match.index + match[0].length).trim();
  if (body.length > 0) return body;
  return `Review ${baseName(file)}:${range}`;
}

/**
 * A Git Graph prompt: its own preamble is generic, so the subject of the commit
 * or the basename of the file it is about becomes the title.
 */
function gitPromptTitle(text: string): string | null {
  if (!text.startsWith('You are helping with')) return null;
  const file = /(?:^|\s)Path: (\S+)/.exec(text)?.[1];
  if (file) return baseName(file);
  const subject =
    /(?:^|\s)Subject: (.+?)(?=\s+(?:Parent|Commit|Changed files|Path|Old path|Status|Changes|Old lines|New lines|Hunk header|Patch|Side|Lines|Excerpt|Question|Task):|$)/.exec(
      text,
    )?.[1];
  return subject?.trim() || null;
}

function baseName(value: string): string {
  const parts = value.split(/[\\/]/).filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? value;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** A title that fits a tab, cut on a code point and never mid-surrogate. */
function truncateTitle(value: string): string | null {
  const trimmed = collapseWhitespace(value);
  if (trimmed.length === 0) return null;
  const chars = [...trimmed];
  if (chars.length <= TITLE_MAX) return trimmed;
  return `${chars
    .slice(0, TITLE_MAX - 1)
    .join('')
    .trimEnd()}…`;
}

function stripAnsi(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

export function samePath(left: string, right: string): boolean {
  return normalizeCwd(left) === normalizeCwd(right);
}

export function normalizeCwd(value: string): string {
  let normalized = path.resolve(value);
  normalized = normalized.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function encodeCwd(cwd: string): string {
  return normalizeCwd(cwd).replace(/[^a-z0-9]/g, '-');
}

function encodeQwenCwd(cwd: string): string {
  return normalizeCwd(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    return (await fs.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function recentFiles(
  root: string,
  sinceMs: number,
  accept: (candidate: Candidate) => boolean,
): Promise<Candidate[]> {
  const files = await walkFiles(root);
  return files
    .filter((candidate) => candidate.mtimeMs >= sinceMs && accept(candidate))
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
}

async function walkFiles(root: string, maxDepth = 6): Promise<Candidate[]> {
  const result: Candidate[] = [];

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.stat(full);
          result.push({ path: full, mtimeMs: stat.mtimeMs });
        } catch {
          // the file may disappear while we scan
        }
      }
    }
  };

  await visit(root, 0);
  return result;
}

async function readHead(filePath: string): Promise<string | null> {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

function firstLines(text: string, count: number): string[] {
  const lines = text.split(/\r?\n/);
  return lines.length <= count ? lines : lines.slice(0, count);
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return asRecord(value);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function yamlField(text: string, key: string): string | null {
  const match = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(text);
  if (!match?.[1]) return null;
  return match[1].trim().replace(/^['"]|['"]$/g, '');
}

function validTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(new Date(value).getTime()) ? value : null;
}

function parseTimestamp(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function runCommand(command: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const options = {
      cwd,
      timeout: 4000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    };

    const executable = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : command;
    const execArgs =
      process.platform === 'win32'
        ? ['/d', '/s', '/c', [command, ...args].map(quoteArgument).join(' ')]
        : args;

    execFile(executable, execArgs, options, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function quoteArgument(value: string): string {
  if (!/[\s"]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}
