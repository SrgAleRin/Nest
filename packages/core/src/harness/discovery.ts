import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sanitizeTerminalText, type HarnessConversation, type HarnessId } from '@nest/shared';
import { recordStartupSpawn } from '../startup-profile.js';
import { conversationContext, openCodeContext, transcriptTurn } from './transcript.js';

/**
 * How far before the launch we still look for a conversation that an explicit
 * "continue latest" resume just touched: the CLI rewrites the file a moment
 * after Nest records the launch. A fresh start never uses this slack, so a
 * conversation that already existed when the tab started cannot be mistaken
 * for the new tab's own conversation.
 */
const CONTINUE_SLACK_MS = 15_000;

/**
 * How much of a transcript is read first: enough for the metadata records
 * (`session_meta`, `cwd`, `sessionId`) and a short first prompt. A conversation
 * from another workspace is then rejected after 16 KB instead of a megabyte.
 */
const META_HEAD_BYTES = 16 * 1024;

/**
 * Largest head a transcript scan reads when the metadata prefix is not enough.
 * Codex writes a large AGENTS.md wrapper and dozens of events before the prompt
 * the user typed, so anything smaller can miss the first real user message.
 */
const HEAD_BYTES = 1024 * 1024;

/** Lines `firstUserText` looks through for the first real prompt. */
const PROMPT_SCAN_LINES = 200;

/** Lines a Claude session id and its cwd may be written on inside the header. */
const CLAUDE_META_LINES = 20;

/** Files stat'ed at once while walking a sessions tree. */
const STAT_CONCURRENCY = 16;

/** Candidate files read at once; coarse enough to keep newest-first order. */
const READ_CONCURRENCY = 8;

/** Conversations the history picker shows. */
const HISTORY_LIMIT = 50;

/** Files read for the history picker, with room for duplicate conversation ids. */
const HISTORY_SCAN_LIMIT = HISTORY_LIMIT + 10;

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

/** One day in milliseconds; absorbs UTC/local date folder differences. */
const DAY_MS = 86_400_000;

/** Codex names its rollout folders `YYYY/MM/DD`. */
const DATE_YEAR_DIR = /^\d{4}$/;
const DATE_PART_DIR = /^\d{2}$/;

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
   * Ids already owned earlier by this same session (e.g. before an in-harness
   * `/new`). Excluded before candidate counting so ongoing writes to the old
   * transcript do not make a new conversation look ambiguous.
   */
  ignoreIds?: Iterable<string>;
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

/** Filename check applied before a file is stat'ed, so only candidates cost anything. */
type PathFilter = (filePath: string) => boolean;

/** How much of a scan the caller actually needs; both bounds end it early. */
interface ScanLimits {
  /** Stop reading older files once this many conversations were collected. */
  limit?: number;
  /** Stop as soon as a conversation with this id was collected. */
  targetId?: string;
}

interface ClaudeHeader {
  sessionId: string | null;
  sessionCwd: string | null;
  /** Time of the first record that carries one; null when none does. */
  createdAtMs: number | null;
}

interface QwenHeader {
  cwd: string;
  /** Time of the record that names the workspace; null when it has none. */
  createdAtMs: number | null;
}

/**
 * What a transcript's header says about the workspace that owns it.
 *
 * `matched` is this workspace, `foreign` is another one and ends the scan right
 * there, and `incomplete` means the window ended before the header could be
 * judged, so a wider read may still settle it.
 */
interface HeaderScan<T> {
  kind: 'matched' | 'foreign' | 'incomplete';
  value: T | null;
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
  /**
   * True when a caller injected a stub runner without isolating `homeDir`:
   * reading the host machine's real `opencode.db` would hide the stub.
   */
  private readonly skipOpenCodeDb: boolean;

  constructor(options: HarnessDiscoveryOptions = {}) {
    this.homeDir = options.homeDir ?? os.homedir();
    this.env = options.env ?? process.env;
    this.run = options.run ?? runCommand;
    this.skipOpenCodeDb = options.run !== undefined && options.homeDir === undefined;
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
      ignoreIds: options.ignoreIds ?? [],
      processOutput: options.processOutput ?? '',
      hasSiblingSession: options.hasSiblingSession ?? false,
    });
  }

  async history(harnessId: HarnessId, cwd: string): Promise<HarnessConversation[]> {
    const entries = await this.historyEntries(harnessId, cwd);
    return entries.slice(0, HISTORY_LIMIT).map((entry) => ({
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
    // The id is already proven, so the scan ends as soon as it turns up.
    const entries = await this.collect(harnessId, cwd, 0, true, { targetId: conversationId });
    const entry = entries.find((item) => item.id === conversationId);
    return entry ? cleanConversationTitle(entry.title) : null;
  }

  async context(harnessId: HarnessId, cwd: string, id: string): Promise<string> {
    // Looking one id up must not stop at the newest page of the history.
    const entries = await this.collect(harnessId, cwd, 0, true, { targetId: id });
    const entry = entries.find((item) => item.id === id);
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
    // Newest first, and the picker only shows `HISTORY_LIMIT`, so older files
    // cannot change the answer.
    const entries = await this.collect(harnessId, cwd, 0, true, { limit: HISTORY_SCAN_LIMIT });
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
    limits: ScanLimits = {},
  ): Promise<Conversation[]> {
    switch (harnessId) {
      case 'opencode':
        return this.findOpenCode(cwd, windowStartMs, includeUpdated, limits);
      case 'codex':
        return this.findCodex(cwd, windowStartMs, includeUpdated, limits);
      case 'pi':
        return this.findPi(cwd, windowStartMs, limits);
      case 'copilot':
        return this.findCopilot(cwd, windowStartMs, limits);
      case 'claude':
        return this.findClaude(cwd, windowStartMs, limits);
      case 'qwen':
        return this.findQwen(cwd, windowStartMs, limits);
      case 'fake':
        return this.findFake(cwd, windowStartMs, limits);
      default:
        return Promise.resolve([]);
    }
  }

  private async findOpenCode(
    cwd: string,
    sinceMs: number,
    includeUpdated: boolean,
    limits: ScanLimits = {},
  ): Promise<Conversation[]> {
    // Prefer reading OpenCode's local SQLite store directly: spawning
    // `opencode session list` inside a workspace boots OpenCode's MCP servers
    // with that workspace as cwd (locking worktrees on Windows and burning CPU).
    const fromDb = this.skipOpenCodeDb
      ? null
      : this.readOpenCodeDb(cwd, sinceMs, includeUpdated, limits);
    if (fromDb !== null) return fromDb;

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
      if (
        (typeof record.parentID === 'string' && record.parentID.length > 0) ||
        (typeof record.parentId === 'string' && record.parentId.length > 0)
      ) {
        continue;
      }

      const createdAtMs = validTimestamp(created);
      const updatedAtMs = validTimestamp(updated) ?? createdAtMs;
      const fresh =
        (createdAtMs !== null && createdAtMs >= sinceMs) ||
        (includeUpdated && updatedAtMs !== null && updatedAtMs >= sinceMs);
      if (!fresh) continue;

      const title = cleanOpenCodeTitle(record.title);
      found.push({ id, createdAtMs, updatedAtMs, title });
    }
    return found;
  }

  /**
   * Reads OpenCode sessions directly from `opencode.db` when present, returning
   * `null` if the database or its session table is absent so callers fall back
   * to the CLI.
   */
  private readOpenCodeDb(
    cwd: string,
    sinceMs: number,
    includeUpdated: boolean,
    limits: ScanLimits,
  ): Conversation[] | null {
    const dbPath = openCodeDbPath(this.homeDir, this.env);
    if (!existsSync(dbPath)) return null;

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 1000');
      } catch {
        // Best effort: the read-only query still runs without a busy timeout.
      }
      const tables = new Set(
        (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session')")
            .all() as Array<{ name?: unknown }>
        )
          .map((row) => (typeof row.name === 'string' ? row.name : ''))
          .filter(Boolean),
      );
      const table = tables.has('session_v2') ? 'session_v2' : tables.has('session') ? 'session' : null;
      if (!table) return null;

      const columns = new Set(
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>)
          .map((row) => (typeof row.name === 'string' ? row.name : ''))
          .filter(Boolean),
      );
      if (
        !columns.has('id') ||
        !columns.has('directory') ||
        !columns.has('time_created') ||
        !columns.has('time_updated')
      ) {
        return null;
      }

      const selectArchived = columns.has('time_archived') ? ', time_archived' : '';
      const selectTitle = columns.has('title') ? ', title' : '';
      const whereParts: string[] = [];
      if (columns.has('parent_id')) whereParts.push('parent_id IS NULL');
      if (columns.has('time_archived')) whereParts.push('time_archived IS NULL');
      const params: number[] = [];
      if (sinceMs > 0) {
        if (includeUpdated) {
          whereParts.push('(time_created >= ? OR time_updated >= ?)');
          params.push(sinceMs, sinceMs);
        } else {
          whereParts.push('time_created >= ?');
          params.push(sinceMs);
        }
      }
      const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
      const rows = db
        .prepare(
          `SELECT id, directory, time_created, time_updated${selectTitle}${selectArchived}
             FROM ${table}
             ${whereClause}
            ORDER BY time_updated DESC`,
        )
        .all(...params) as Array<Record<string, unknown>>;

      const found: Conversation[] = [];
      for (const row of rows) {
        const id = row.id;
        const directory = row.directory;
        if (typeof id !== 'string' || typeof directory !== 'string') continue;
        if (!samePath(directory, cwd)) continue;
        const createdAtMs = validTimestamp(row.time_created);
        const updatedAtMs = validTimestamp(row.time_updated) ?? createdAtMs;
        const fresh =
          (createdAtMs !== null && createdAtMs >= sinceMs) ||
          (includeUpdated && updatedAtMs !== null && updatedAtMs >= sinceMs);
        if (!fresh) continue;

        found.push({ id, createdAtMs, updatedAtMs, title: cleanOpenCodeTitle(row.title) });
        if (limits.targetId !== undefined && id === limits.targetId) return found;
        if (limits.limit !== undefined && found.length >= limits.limit) return found;
      }
      return found;
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors on a failed read-only handle.
      }
    }
  }

  private async findCodex(
    cwd: string,
    sinceMs: number,
    includeUpdated: boolean,
    limits: ScanLimits = {},
  ): Promise<Conversation[]> {
    const root = this.env.CODEX_HOME
      ? path.join(this.env.CODEX_HOME, 'sessions')
      : path.join(this.homeDir, '.codex', 'sessions');
    const accept = (filePath: string) =>
      filePath.endsWith('.jsonl') && path.basename(filePath).startsWith('rollout-');
    const read = async (file: Candidate): Promise<Conversation | null> => {
      const scan = await readTranscriptMeta(file.path, (lines) => codexSessionId(lines, cwd));
      const header = scan?.verdict.value;
      if (!scan || scan.verdict.kind !== 'matched' || !header) return null;
      const title = await firstUserTitle('codex', file.path, scan.prefix);
      return transcriptConversation(header.id, file, title, header.createdAtMs);
    };

    const found: Conversation[] = [];
    const satisfied = (): boolean =>
      (limits.targetId !== undefined && found.some((item) => item.id === limits.targetId)) ||
      (limits.limit !== undefined && found.length >= limits.limit);
    const scanFiles = async (files: Candidate[]): Promise<void> => {
      if (files.length === 0 || satisfied()) return;
      const remaining: ScanLimits =
        limits.limit !== undefined ? { ...limits, limit: limits.limit - found.length } : limits;
      found.push(...(await scanCandidates(files, remaining, read)));
    };

    const plan = await planCodexScan(root, sinceMs, includeUpdated, accept);
    // Newest date folders first, so a history page or an id lookup stops as
    // soon as it has what it needs instead of stating every rollout ever written.
    for (const dayDir of plan.dayDirs) {
      if (satisfied()) return found;
      await scanFiles(await recentFiles(dayDir, sinceMs, accept));
    }
    if (satisfied()) return found;

    const looseFiles = [...plan.looseFiles];
    for (const dir of plan.residualDirs) {
      looseFiles.push(...(await recentFiles(dir, sinceMs, accept)));
    }
    looseFiles.sort((left, right) => right.mtimeMs - left.mtimeMs);
    await scanFiles(looseFiles);
    return found;
  }

  private async findPi(
    cwd: string,
    sinceMs: number,
    limits: ScanLimits = {},
  ): Promise<Conversation[]> {
    const root =
      this.env.PI_CODING_AGENT_SESSION_DIR ||
      path.join(
        this.env.PI_CODING_AGENT_DIR || path.join(this.homeDir, '.pi', 'agent'),
        'sessions',
      );
    const files = await recentFiles(root, sinceMs, (filePath) => filePath.endsWith('.jsonl'));

    return scanCandidates(files, limits, async (file) => {
      const scan = await readTranscriptMeta(file.path, (lines) => piSessionId(lines, cwd));
      const header = scan?.verdict.value;
      if (!scan || scan.verdict.kind !== 'matched' || !header) return null;
      const title = await firstUserTitle('pi', file.path, scan.prefix);
      return transcriptConversation(header.id, file, title, header.createdAtMs);
    });
  }

  private async findCopilot(
    cwd: string,
    sinceMs: number,
    limits: ScanLimits = {},
  ): Promise<Conversation[]> {
    const root = path.join(this.homeDir, '.copilot', 'session-state');
    // `workspace.yaml` is written when the session starts, before any turn, and
    // Copilot refuses to resume a session it has no conversation for ("No
    // session, task, or name matched"). `events.jsonl` is the conversation
    // itself, so it only appears once the session is actually resumable.
    const files = await recentFiles(
      root,
      sinceMs,
      (filePath) => path.basename(filePath) === 'events.jsonl',
    );

    return scanCandidates(files, limits, async (file) => {
      const dir = path.dirname(file.path);
      const text = await readText(path.join(dir, 'workspace.yaml'));
      if (!text) return null;
      const id = yamlField(text, 'id') ?? path.basename(dir);
      const sessionCwd = yamlField(text, 'cwd');
      if (!sessionCwd || !samePath(sessionCwd, cwd)) return null;
      // The conversation was created when its workspace was written, however
      // recently it was updated, so a session that already existed before this
      // tab started can never be adopted as `exact`.
      const createdAtMs = parseTimestamp(yamlField(text, 'created_at')) ?? file.mtimeMs;
      // Copilot writes `summary` only after it has something to summarise, so
      // early in a session the first user message of `events.jsonl` is the only
      // title there is.
      const summary = yamlField(text, 'summary');
      const title = summary
        ? capConversationTitle(summary)
        : capConversationTitle(await firstUserTitleFromFile('copilot', file.path));
      return {
        id,
        createdAtMs,
        updatedAtMs: file.mtimeMs,
        title,
        transcriptPath: file.path,
      };
    });
  }

  private async findClaude(
    cwd: string,
    sinceMs: number,
    limits: ScanLimits = {},
  ): Promise<Conversation[]> {
    const root = path.join(this.homeDir, '.claude', 'projects');
    const encodedDir = encodeCwd(cwd);
    const preferredRoot = path.join(root, encodedDir);
    // Subagent transcripts live under `<sessionId>/subagents/agent-*.jsonl`
    // and carry `isSidechain: true`; never adopt a subagent as the tab itself.
    const accept = (filePath: string) =>
      filePath.endsWith('.jsonl') && path.basename(path.dirname(filePath)) !== 'subagents';
    const read = async (file: Candidate): Promise<Conversation | null> => {
      const scan = await readTranscriptMeta(file.path, (lines, widened) =>
        claudeHeader(lines, cwd, widened),
      );
      if (!scan || scan.verdict.kind === 'foreign') return null;
      const header = scan.verdict.value ?? { sessionId: null, sessionCwd: null, createdAtMs: null };
      const id = header.sessionId ?? path.basename(file.path, '.jsonl');
      if (scan.verdict.kind === 'matched' && header.sessionCwd !== null) {
        const title = await firstUserTitle('claude', file.path, scan.prefix);
        return transcriptConversation(id, file, title, header.createdAtMs);
      }
      // Without a recorded cwd only the encoded project directory can scope the
      // file, and its text must not be exported.
      if (path.basename(path.dirname(file.path)) !== encodedDir) return null;
      return fileConversation(id, file);
    };

    // Phase one: the project folder that encodes this workspace, if any.
    const preferredFiles = await recentFiles(preferredRoot, sinceMs, accept);
    const preferredFound = await scanCandidates(preferredFiles, limits, read);
    if (
      limits.targetId !== undefined &&
      preferredFound.some((item) => item.id === limits.targetId)
    ) {
      return preferredFound;
    }
    if (limits.limit !== undefined && preferredFound.length >= limits.limit) {
      return preferredFound;
    }
    // A history page already has conversations from the encoded folder; other
    // project folders are only scanned when it produced nothing, so a workspace
    // with a handful of conversations never walks every project on the machine.
    if (limits.limit !== undefined && preferredFound.length > 0) return preferredFound;

    // Phase two: a transcript may sit in a folder that does not encode this
    // workspace (older layouts, a custom folder name) and still record the real
    // cwd inside. Skip the encoded folder so it is never scanned twice.
    const fallbackLimits: ScanLimits =
      limits.limit !== undefined
        ? { ...limits, limit: limits.limit - preferredFound.length }
        : limits;
    const fallbackFiles = await recentFiles(root, sinceMs, accept, preferredRoot);
    const fallbackFound = await scanCandidates(fallbackFiles, fallbackLimits, read);
    return [...preferredFound, ...fallbackFound];
  }

  private async findQwen(
    cwd: string,
    sinceMs: number,
    limits: ScanLimits = {},
  ): Promise<Conversation[]> {
    const base =
      this.env.QWEN_HOME || this.env.QWEN_RUNTIME_DIR || path.join(this.homeDir, '.qwen');
    const projectDir = path.join(base, 'projects', encodeQwenCwd(cwd));
    if (!(await directoryExists(projectDir))) return [];

    const files = await recentFiles(path.join(projectDir, 'chats'), sinceMs, (filePath) =>
      filePath.endsWith('.jsonl'),
    );

    return scanCandidates(files, limits, async (file) => {
      const id = path.basename(file.path, '.jsonl');
      const scan = await readTranscriptMeta(file.path, (lines) => qwenHeader(lines, cwd));
      if (!scan) return fileConversation(id, file);
      if (scan.verdict.kind === 'foreign') return null;
      // Older logs may only be scoped by their encoded directory. Do not
      // export text unless the original, unencoded cwd is recorded.
      if (scan.verdict.kind === 'incomplete') return fileConversation(id, file);
      const title = await firstUserTitle('qwen', file.path, scan.prefix);
      return transcriptConversation(id, file, title, scan.verdict.value?.createdAtMs ?? null);
    });
  }

  private async findFake(
    cwd: string,
    sinceMs: number,
    limits: ScanLimits = {},
  ): Promise<Conversation[]> {
    const root = this.env.NEST_FAKE_SESSION_DIR;
    if (!root) return [];

    const files = await recentFiles(root, sinceMs, (filePath) => filePath.endsWith('.json'));

    return scanCandidates(files, limits, async (file) => {
      const text = await readText(file.path);
      if (!text) return null;
      const record = parseJsonObject(text);
      if (!record) return null;
      const id = record.id;
      const sessionCwd = record.cwd;
      if (typeof id !== 'string' || typeof sessionCwd !== 'string') return null;
      if (!samePath(sessionCwd, cwd)) return null;
      return fileConversation(id, file);
    });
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
    ignoreIds: Iterable<string>;
    processOutput: string;
    hasSiblingSession: boolean;
  },
): DiscoveryResult {
  const claimed = new Set(input.claimedIds);
  const ignored = new Set(input.ignoreIds);
  const visible =
    ignored.size > 0
      ? conversations.filter((conversation) => !ignored.has(conversation.id))
      : conversations;
  const ordered = [...visible].sort(
    (left, right) => stamp(right, input.includeUpdated) - stamp(left, input.includeUpdated),
  );

  const output = stripAnsi(input.processOutput);
  const reported = output
    ? ordered.find(
        (conversation) => !claimed.has(conversation.id) && output.includes(conversation.id),
      )
    : undefined;

  // A fresh launch can only own a conversation created after it. One that
  // already existed and is merely still being written — a sibling tab working
  // in the same workspace — must not count as a second candidate and hide the
  // conversation this tab created.
  const fresh = input.includeUpdated
    ? ordered
    : ordered.filter(
        (conversation) =>
          conversation.createdAtMs === null || conversation.createdAtMs >= input.launchMs,
      );
  const candidates = fresh.length;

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
  if (candidates === 0) {
    return {
      id: null,
      confidence: 'heuristic',
      // Conversations that already existed were still found; they just cannot
      // be this tab's, and saying so explains more than "nothing found".
      reason: ordered.length > 0 ? 'predates_launch' : 'no_candidates',
      candidates,
      createdAtMs: null,
      title: null,
    };
  }

  const best = fresh.find((conversation) => !claimed.has(conversation.id));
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
  id: string,
  file: Candidate,
  title: string | undefined,
  createdAtMs: number | null = null,
): Conversation {
  return {
    ...fileConversation(id, file),
    // The header records when the CLI created the conversation. Without it the
    // file timestamp is the only hint, and a conversation that is still being
    // written would look as new as a freshly created one.
    createdAtMs: createdAtMs ?? file.mtimeMs,
    transcriptPath: file.path,
    title: capConversationTitle(title),
  };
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
  const lines = firstLines(head, PROMPT_SCAN_LINES);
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
  acceptPath: PathFilter,
  skipDir?: string,
): Promise<Candidate[]> {
  const files = await walkFiles(root, 6, acceptPath, skipDir);
  return files
    .filter((candidate) => candidate.mtimeMs >= sinceMs)
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
}

/**
 * Collects the files under `root`, newest first.
 *
 * The filename filter runs before `fs.stat`, so a sessions tree full of lock
 * files, images and unrelated logs costs a directory listing, not one stat per
 * file. Stats run in small batches so a deep tree does not serialize syscalls.
 */
async function walkFiles(
  root: string,
  maxDepth: number,
  acceptPath: PathFilter,
  skipDir?: string,
): Promise<Candidate[]> {
  const result: Candidate[] = [];
  const skipped = skipDir === undefined ? undefined : normalizeCwd(skipDir);

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    if (skipped !== undefined && depth > 0 && normalizeCwd(dir) === skipped) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const files: string[] = [];
    const directories: string[] = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) directories.push(full);
      else if (entry.isFile() && acceptPath(full)) files.push(full);
    }

    for (let index = 0; index < files.length; index += STAT_CONCURRENCY) {
      const batch = files.slice(index, index + STAT_CONCURRENCY);
      const stats = await Promise.all(batch.map((filePath) => statOrNull(filePath)));
      for (let offset = 0; offset < batch.length; offset += 1) {
        const filePath = batch[offset];
        const stat = stats[offset];
        // the file may disappear while we scan
        if (filePath && stat) result.push({ path: filePath, mtimeMs: stat.mtimeMs });
      }
    }

    for (const child of directories) await visit(child, depth + 1);
  };

  await visit(root, 0);
  return result;
}

interface CodexScanPlan {
  /** Day folders in newest-first order. */
  dayDirs: string[];
  /** Folders that do not follow the YYYY/MM/DD layout. */
  residualDirs: string[];
  /** Rollout files sitting outside a day folder. */
  looseFiles: Candidate[];
}

/**
 * Plans the Codex sessions walk: date folders newest-first, pruning periods
 * older than the scan window, and collecting loose rollout files and non-date
 * folders as a fallback so flat and legacy layouts still work.
 *
 * Date pruning is only safe for a fresh-session search: a "continue latest"
 * resume updates an existing rollout inside the folder of its creation date.
 */
async function planCodexScan(
  root: string,
  sinceMs: number,
  includeUpdated: boolean,
  acceptPath: PathFilter,
): Promise<CodexScanPlan> {
  const plan: CodexScanPlan = { dayDirs: [], residualDirs: [], looseFiles: [] };
  const sinceDayFloor = !includeUpdated && sinceMs > 0 ? sinceMs - DAY_MS : null;
  const tooOld = (periodEndMs: number): boolean =>
    sinceDayFloor !== null && periodEndMs < sinceDayFloor;
  const descending = (entries: Dirent[]): Dirent[] =>
    [...entries].sort((left, right) => Number(right.name) - Number(left.name));

  const collectLoose = async (dir: string, entries: Dirent[]): Promise<void> => {
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const filePath = path.join(dir, entry.name);
      if (!acceptPath(filePath)) continue;
      const stat = await statOrNull(filePath);
      if (stat) plan.looseFiles.push({ path: filePath, mtimeMs: stat.mtimeMs });
    }
  };

  const rootEntries = await readDirEntries(root);
  await collectLoose(root, rootEntries);
  for (const entry of rootEntries) {
    if (entry.isDirectory() && !DATE_YEAR_DIR.test(entry.name)) {
      plan.residualDirs.push(path.join(root, entry.name));
    }
  }
  const years = descending(
    rootEntries.filter((entry) => entry.isDirectory() && DATE_YEAR_DIR.test(entry.name)),
  );
  for (const yearEntry of years) {
    const year = Number(yearEntry.name);
    if (tooOld(Date.UTC(year + 1, 0, 1))) continue;
    const yearPath = path.join(root, yearEntry.name);
    const yearEntries = await readDirEntries(yearPath);
    await collectLoose(yearPath, yearEntries);
    for (const entry of yearEntries) {
      if (entry.isDirectory() && !isMonthDir(entry.name)) {
        plan.residualDirs.push(path.join(yearPath, entry.name));
      }
    }
    const months = descending(
      yearEntries.filter((entry) => entry.isDirectory() && isMonthDir(entry.name)),
    );
    for (const monthEntry of months) {
      const month = Number(monthEntry.name);
      if (tooOld(Date.UTC(year, month, 1))) continue;
      const monthPath = path.join(yearPath, monthEntry.name);
      const monthEntries = await readDirEntries(monthPath);
      await collectLoose(monthPath, monthEntries);
      for (const entry of monthEntries) {
        if (entry.isDirectory() && !isDayDir(entry.name, year, month)) {
          plan.residualDirs.push(path.join(monthPath, entry.name));
        }
      }
      const days = descending(
        monthEntries.filter((entry) => entry.isDirectory() && isDayDir(entry.name, year, month)),
      );
      for (const dayEntry of days) {
        const day = Number(dayEntry.name);
        if (tooOld(Date.UTC(year, month - 1, day + 1))) continue;
        plan.dayDirs.push(path.join(monthPath, dayEntry.name));
      }
    }
  }
  return plan;
}

function isMonthDir(name: string): boolean {
  if (!DATE_PART_DIR.test(name)) return false;
  const month = Number(name);
  return month >= 1 && month <= 12;
}

function isDayDir(name: string, year: number, month: number): boolean {
  if (!DATE_PART_DIR.test(name)) return false;
  const day = Number(name);
  if (day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

async function readDirEntries(dir: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function statOrNull(filePath: string): Promise<Stats | null> {
  try {
    return await fs.stat(filePath);
  } catch {
    return null;
  }
}

async function readText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

interface Prefix {
  text: string;
  /** Size the read asked for; `HEAD_BYTES` means the whole head was read. */
  maxBytes: number;
  /** The file may hold more bytes than `text` shows. */
  truncated: boolean;
}

async function readPrefix(filePath: string, maxBytes: number): Promise<Prefix | null> {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return {
      text: buffer.subarray(0, bytesRead).toString('utf8'),
      maxBytes,
      truncated: bytesRead === maxBytes,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Lines `prefix` shows whole. A buffer cut mid-line only keeps the lines that
 * were terminated, so a half-written JSON record is never parsed.
 */
function completeLines(prefix: Prefix): string[] {
  const lines = prefix.text.split(/\r?\n/);
  if (prefix.truncated && !prefix.text.endsWith('\n')) lines.pop();
  return lines;
}

/**
 * Reads a transcript's header, and widens the window only when the header could
 * not be judged yet.
 *
 * `matched` and `foreign` are final, so another workspace's transcript costs one
 * 16 KB read instead of a megabyte, which is the whole point of the smaller
 * window. Only a window cut off before a header record appeared is read again,
 * which keeps a session whose first records are huge from regressing.
 */
async function readTranscriptMeta<T>(
  filePath: string,
  extract: (lines: string[], widened: boolean) => HeaderScan<T>,
): Promise<{ verdict: HeaderScan<T>; prefix: Prefix } | null> {
  const first = await readPrefix(filePath, META_HEAD_BYTES);
  if (!first) return null;
  const verdict = extract(completeLines(first), false);
  if (verdict.kind !== 'incomplete' || !first.truncated) return { verdict, prefix: first };
  const full = await readPrefix(filePath, HEAD_BYTES);
  if (!full) return { verdict, prefix: first };
  return { verdict: extract(completeLines(full), true), prefix: full };
}

/**
 * First user prompt of a transcript.
 *
 * The metadata window usually holds it; only when the file continues past that
 * window, no prompt was written in it yet, and the whole head was not read
 * already is the larger head read.
 */
async function firstUserTitle(
  harnessId: HarnessId,
  filePath: string,
  prefix: Prefix,
): Promise<string | undefined> {
  const title = firstUserText(harnessId, prefix.text);
  if (title !== undefined || !prefix.truncated || prefix.maxBytes >= HEAD_BYTES) return title;
  const full = await readPrefix(filePath, HEAD_BYTES);
  return full ? firstUserText(harnessId, full.text) : undefined;
}

async function firstUserTitleFromFile(
  harnessId: HarnessId,
  filePath: string,
): Promise<string | undefined> {
  const prefix = await readPrefix(filePath, META_HEAD_BYTES);
  return prefix ? firstUserTitle(harnessId, filePath, prefix) : undefined;
}

/** Identity and creation time a transcript header records. */
interface TranscriptHeader {
  id: string;
  /** When the CLI created the conversation; null when the record has no time. */
  createdAtMs: number | null;
}

function codexSessionId(lines: string[], cwd: string): HeaderScan<TranscriptHeader> {
  for (const line of lines.slice(0, 5)) {
    const record = parseJsonObject(line);
    if (!record || record.type !== 'session_meta') continue;
    const payload = asRecord(record.payload);
    if (!payload) continue;
    if (
      typeof payload.source === 'object' &&
      payload.source !== null &&
      'subagent' in payload.source
    ) {
      return { kind: 'foreign', value: null };
    }
    const id = payload.id;
    const sessionCwd = payload.cwd;
    if (typeof id !== 'string' || typeof sessionCwd !== 'string') continue;
    return {
      kind: samePath(sessionCwd, cwd) ? 'matched' : 'foreign',
      value: { id, createdAtMs: recordCreatedAtMs(payload) },
    };
  }
  return { kind: 'incomplete', value: null };
}

function piSessionId(lines: string[], cwd: string): HeaderScan<TranscriptHeader> {
  for (const line of lines.slice(0, 5)) {
    const record = parseJsonObject(line);
    if (!record) continue;
    const id = record.id;
    const sessionCwd = record.cwd;
    if (typeof id !== 'string' || typeof sessionCwd !== 'string') continue;
    return {
      kind: samePath(sessionCwd, cwd) ? 'matched' : 'foreign',
      value: { id, createdAtMs: recordCreatedAtMs(record) },
    };
  }
  return { kind: 'incomplete', value: null };
}

/**
 * Claude writes `sessionId` on its first records and the real `cwd` a few lines
 * later, so a window that shows an id but no cwd says nothing yet: only a read
 * wide enough to hold the cwd record may call the workspace foreign.
 */
function claudeHeader(lines: string[], cwd: string, widened: boolean): HeaderScan<ClaudeHeader> {
  let sessionId: string | null = null;
  let sessionCwd: string | null = null;
  let createdAtMs: number | null = null;
  const budget = widened ? PROMPT_SCAN_LINES : CLAUDE_META_LINES;
  for (const line of lines.slice(0, budget)) {
    const record = parseJsonObject(line);
    if (!record) continue;
    if (record.isSidechain === true) return { kind: 'foreign', value: null };
    if (typeof record.sessionId === 'string') sessionId = record.sessionId;
    if (typeof record.cwd === 'string') sessionCwd = record.cwd;
    // The first record that carries a time is when the conversation began.
    if (createdAtMs === null) createdAtMs = recordCreatedAtMs(record);
    if (sessionId !== null && sessionCwd !== null) break;
  }
  const value = { sessionId, sessionCwd, createdAtMs };
  if (sessionCwd === null) return { kind: 'incomplete', value };
  return { kind: samePath(sessionCwd, cwd) ? 'matched' : 'foreign', value };
}

function qwenHeader(lines: string[], cwd: string): HeaderScan<QwenHeader> {
  for (const line of lines.slice(0, 30)) {
    const record = parseJsonObject(line);
    const sessionCwd = record?.cwd;
    if (!record || typeof sessionCwd !== 'string') continue;
    return {
      kind: samePath(sessionCwd, cwd) ? 'matched' : 'foreign',
      value: { cwd: sessionCwd, createdAtMs: recordCreatedAtMs(record) },
    };
  }
  return { kind: 'incomplete', value: null };
}

/** The creation time a transcript record carries, when it has one. */
function recordCreatedAtMs(record: Record<string, unknown>): number | null {
  return parseTimestamp(typeof record.timestamp === 'string' ? record.timestamp : null);
}

/**
 * Reads candidate files newest first and stops as soon as the caller has what
 * it asked for: enough conversations for a history page, or the one id it needs.
 */
async function scanCandidates(
  files: Candidate[],
  limits: ScanLimits,
  read: (file: Candidate) => Promise<Conversation | null>,
): Promise<Conversation[]> {
  const found: Conversation[] = [];

  for (let index = 0; index < files.length; index += READ_CONCURRENCY) {
    const batch = files.slice(index, index + READ_CONCURRENCY);
    const conversations = await Promise.all(batch.map((file) => read(file)));
    for (const conversation of conversations) {
      if (!conversation) continue;
      found.push(conversation);
      if (limits.targetId !== undefined && conversation.id === limits.targetId) return found;
      if (limits.limit !== undefined && found.length >= limits.limit) return found;
    }
  }

  return found;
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

function cleanOpenCodeTitle(raw: unknown): string | undefined {
  const text = typeof raw === 'string' ? raw.trim().slice(0, 160) : '';
  return text && !/^New session - \d{4}-\d{2}-\d{2}T/.test(text) ? text : undefined;
}

function openCodeDbPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  const dataHome =
    xdg && path.isAbsolute(xdg) ? xdg : path.join(homeDir, '.local', 'share');
  return path.join(dataHome, 'opencode', 'opencode.db');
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

    const endProfile = recordStartupSpawn('cli', 'opencode');
    execFile(executable, execArgs, options, (error, stdout) => {
      endProfile();
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function quoteArgument(value: string): string {
  if (!/[\s"]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}
