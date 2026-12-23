import * as pty from 'node-pty';
import {
  isLiveSessionStatus,
  isShellHarnessId,
  newId,
  nowIso,
  type HarnessConversation,
  type HarnessId,
  type HarnessProfile,
  type NestEvent,
  type ResumeMode,
  type Session,
  type SessionStatus,
  type SessionTitleSource,
  sanitizeTerminalText,
} from '@nest/shared';
import type { Db } from '../db/database.js';
import { NestError } from '../errors.js';
import {
  HarnessDiscovery,
  isNativeConversationId,
  samePath,
  type DiscoveryResult,
} from '../harness/discovery.js';
import {
  DEFAULT_PASTE_ECHO_MAX_WAIT_MS,
  DEFAULT_PASTE_SUBMIT_DELAY_MS,
  buildPasteChunks,
  pasteEchoWaitMs,
  pasteSubmitDelayMs,
} from '../harness/paste.js';
import { claudeHookSpawnConfig, ensureClaudeHookSettings } from '../harness/claudeHooks.js';
import { copilotHookSpawnConfig, ensureCopilotHookPlugin } from '../harness/copilotHooks.js';
import { PROMPT_SUBMIT_HOOK_EVENTS, type HarnessHookDispatch } from '../harness/hookServer.js';
import { HarnessRegistry } from '../harness/registry.js';
import { ProgramStatusTracker, PROGRAM_STATUS_REPLY } from '../harness/programStatus.js';
import { TerminalAttention } from '../harness/terminalAttention.js';
import {
  stopSessionsAndWait,
  waitFor,
  type SessionStopper,
  type StopSessionsOptions,
} from './lifecycle.js';
import { killProcessTree } from './processTree.js';
import { toSession, type SessionMetaRow } from './rows.js';
import type { TaskService } from './tasks.js';
import { recordStartupSpawn } from '../startup-profile.js';

/**
 * Re-exported so a caller that imported the pause from this module keeps
 * working; the value and its measurements live in `harness/paste.ts`.
 */
export { DEFAULT_PASTE_SUBMIT_DELAY_MS };

/**
 * Total time the harnesses get on quit to exit on their own after the first
 * Ctrl+C, before their process trees are force-killed.
 */
export const DEFAULT_SHUTDOWN_GRACE_MS = 3_000;

/** How long the force-killed pids get to actually disappear from the map. */
const TREE_KILL_SETTLE_MS = 300;

/** The stages of a graceful shutdown, reported in order. */
export type SessionShutdownPhase = 'interrupt' | 'tree-kill' | 'forced' | 'done';

export interface GracefulShutdownOptions {
  /** Total time the harnesses get to exit on their own after the first interrupt. */
  graceMs?: number;
  /** Kills a pid and its descendants; defaults to `killProcessTree`. */
  killTree?: (pid: number) => Promise<void>;
  onPhase?: (phase: SessionShutdownPhase) => void;
}

export interface SessionShutdownReport {
  /** Sessions that exited on their own before any forced kill. */
  exited: number;
  /** Sessions that were still alive when the grace period ran out. */
  forced: number;
}

/** What `askAgent` needs: which session of which task, and the exact prompt. */
export interface AskAgentInput {
  taskId: string;
  sessionId: string;
  prompt: string;
  /**
   * When false the text only fills the agent's input and no Enter follows it;
   * a quick paste then needs no submit pause and reports delivery at once.
   */
  submit?: boolean;
}

const MAX_SCROLLBACK = 4 * 1024 * 1024;
const MAX_PROCESS_OUTPUT = 64 * 1024;

/**
 * Columns `toSession()` reads. `scrollback` is deliberately absent: it holds up
 * to `MAX_SCROLLBACK` characters, and a tab strip that asks for it on every
 * list would move megabytes per keystroke. `snapshot()` is the only reader.
 */
const SESSION_META_COLUMNS = `id, task_id, harness_id, title, title_source, status, cwd,
  exit_code, stream_position, resume_on_start, stop_requested, harness_session_id,
  resume_mode, sort_order, created_at, updated_at`;

/** Hot statements: the connection's statement cache compiles each SQL text once. */
const SQL_SESSION_META_BY_ID = `SELECT ${SESSION_META_COLUMNS} FROM sessions WHERE id = ?`;
const SQL_SESSION_STATUS_BY_ID = 'UPDATE sessions SET status = ? WHERE id = ?';
const SQL_SCROLLBACK_BY_ID =
  'UPDATE sessions SET scrollback = ?, stream_position = ?, updated_at = ? WHERE id = ?';

/** Silence that ends a turn when no hook reported its end. */
const IDLE_AFTER_MS = 15_000;
/**
 * Shortest observed turn that may end as `ready`. A harness that reports a
 * finished turn after a blip must not claim a long background task is done.
 */
const READY_MIN_TURN_MS = 3000;
/** Output must keep arriving this long before an idle session counts as busy. */
const OUTPUT_PROMOTE_MS = 500;
/** Output right after a resize or a terminal protocol reply is a repaint. */
const REPAINT_COOLDOWN_MS = 250;
/** Output right after the user's own input is the echo of that input. */
const INPUT_ECHO_MS = 1000;
const DISCOVERY_DELAYS = [1000, 2500, 5000, 10_000];
const NEW_CONVERSATION_DELAYS = [2500];
const DISCOVERY_NUDGE_MS = 1500;
const EXACT_RESUME_GRACE_MS = 20_000;
/** Longest tab title a user or a discovered conversation may set. */
const MAX_SESSION_TITLE = 160;

/**
 * Quiet window on the PTY output that marks the end of a TUI re-render of the
 * pasted block. The Enter is written once the agent has been silent this long,
 * but only after the echo of the paste itself has been seen.
 */
export const DEFAULT_PASTE_QUIET_MS = 100;

/** How often the pending submit re-checks the settle conditions. */
const PASTE_SETTLE_POLL_MS = 20;

/**
 * Upper bound of the extra wait for quiet output. An agent that keeps drawing
 * (a spinner, a streaming status line) must never block the Enter forever, so
 * past this point the keypress goes out regardless.
 */
const PASTE_QUIET_MAX_WAIT_MS = 450;

/**
 * Output batching. TUI agents emit many tiny escape sequences, so one IPC
 * round-trip per chunk would dominate the main process. Chunks are coalesced
 * into a single `session:data` event either after this window or as soon as
 * the pending queue reaches the byte threshold, which bounds the queue.
 */
const DATA_BATCH_INTERVAL_MS = 8;
const DATA_BATCH_MAX_BYTES = 64 * 1024;

/**
 * Crash protection. While a session runs, the tail of its output is written to
 * SQLite on a dirty-flag timer, so a crash loses at most one interval of
 * output instead of everything since the last exit. The write stays off the
 * per-chunk path and its size is capped, so ten sessions do not rewrite
 * megabytes every few seconds. Exit and graceful shutdown still store the full
 * in-memory buffer.
 */
export const DEFAULT_SNAPSHOT_INTERVAL_MS = 5_000;
export const DEFAULT_SNAPSHOT_BYTES = 256 * 1024;

/** Stored output of one session plus the stream position it covers. */
export interface SessionSnapshot {
  data: string;
  /** Position covered by `data`: nothing before it has to be replayed. */
  position: number;
}

/** The slice of `node-pty` this service needs, injectable for tests. */
export interface PtyProcess {
  /** Pid of the spawned process; absent only on a fake PTY that has none. */
  readonly pid?: number;
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface SpawnPtyInput {
  cols?: number;
  rows?: number;
  env: Record<string, string>;
}

/** One live (not yet exited) session runtime, without any database read. */
export interface LiveSession {
  sessionId: string;
  taskId: string;
  /** Pty pid, or `null` when the PTY does not expose one. */
  pid: number | null;
  /** Epoch milliseconds at which the runtime was created. */
  startedAt: number;
}

/**
 * Where the Copilot hook plugin should point: a writable directory for the
 * generated plugin and the loopback endpoint/token it talks back to. `null`
 * from the getter means the hook server is disabled or not running.
 */
export interface CopilotHookContext {
  pluginDir: string;
  endpoint: string;
  token: string;
}

export type SpawnPty = (
  command: string,
  args: string[],
  cwd: string,
  input: SpawnPtyInput,
) => PtyProcess;

export interface SessionServiceOptions {
  /** Replaces PTY creation; tests drive a deterministic in-process PTY. */
  spawnPty?: SpawnPty;
  /** Crash snapshot interval; 0 disables the timer (`flushSnapshots` still works). */
  snapshotIntervalMs?: number;
  /** Upper bound of the periodically persisted snapshot, in UTF-16 units. */
  snapshotBytes?: number;
  /**
   * Floor of the pause between the pasted body and its submit keypress, in
   * milliseconds; a larger body adds a little more on top. 0 writes the
   * keypress immediately, which tests use for determinism.
   */
  pasteSubmitDelayMs?: number;
  /**
   * Upper bound of the wait for the TUI to echo the pasted block before the
   * submit keypress goes out anyway, in milliseconds. Defaults to
   * `DEFAULT_PASTE_ECHO_MAX_WAIT_MS`, scaled down when `pasteSubmitDelayMs` is
   * set to a small value (a test or a CLI that needs no real pause).
   */
  pasteEchoWaitMs?: number;
  /** Quiet window on the output after the echo before the Enter, in ms. */
  pasteQuietMs?: number;
  /**
   * Silence that ends a turn no hook reported, in milliseconds. Defaults to
   * `IDLE_AFTER_MS`: long enough that a thinking pause inside a turn does not
   * read as idle.
   */
  idleAfterMs?: number;
  /**
   * Shortest turn, in milliseconds, an explicit harness turn-end may report as
   * `ready`. Shorter turns settle in `idle`, so a startup blip is not a ready
   * task. Defaults to `READY_MIN_TURN_MS`.
   */
  readyMinTurnMs?: number;
  /**
   * How long output must keep arriving before an idle session is promoted to
   * `running`, in milliseconds. One repaint burst must not light the tab up.
   */
  outputPromoteMs?: number;
  /**
   * Window after a resize or a terminal protocol reply during which output is
   * the repaint it caused, not a turn waking up, in milliseconds.
   */
  repaintCooldownMs?: number;
  /**
   * Window after the user's own write during which output is the echo of that
   * input rather than a turn starting, in milliseconds.
   */
  inputEchoMs?: number;
  /**
   * Copilot CLI hook wiring. Returns `null` when the hook server is not started
   * or disabled, in which case Copilot launches without the hook plugin.
   */
  getCopilotHookContext?: () => CopilotHookContext | null;
  /**
   * Claude Code hook wiring. Returns `null` when the hook server is not started
   * or disabled, in which case Claude Code launches without Nest hooks.
   */
  getClaudeHookContext?: () => CopilotHookContext | null;
}

interface DiscoveryState {
  harnessId: HarnessId;
  cwd: string;
  since: Date;
  includeUpdated: boolean;
  attempts: number;
  timer: NodeJS.Timeout | null;
  running: boolean;
  /** Conversation ids we already warned about, so the notification is sent once. */
  warnedFor: string | null;
  /**
   * True after a user submission (or `sessionStart` hook) asks an already-bound
   * tab to check whether the CLI started a newer conversation (e.g. `/new`).
   */
  watchNewConversation: boolean;
  /**
   * Re-arms one more lookup when another prompt is submitted while a lookup is
   * already in flight, so the new prompt is not dropped.
   */
  rescanAfterCurrent: boolean;
}

interface Runtime {
  pty: PtyProcess;
  taskId: string;
  /**
   * Bounded history of the session stream as the chunks the PTY delivered.
   * Chunks below `bufferHead` are already dropped; `bufferHead` exists so the
   * trim is an O(1) index bump instead of an `Array.shift()` per chunk.
   */
  bufferChunks: string[];
  /** UTF-16 units held by `bufferChunks[bufferHead..]`. */
  bufferBytes: number;
  bufferHead: number;
  /**
   * End of the output stream: UTF-16 units appended over the whole life of the
   * session, including parts already dropped from the buffer or from the
   * snapshot. Monotonic, and the only clock that orders chunks against the
   * scrollback snapshot.
   */
  position: number;
  /** Chunks appended but not yet emitted as one batched event. */
  pending: string[];
  pendingBytes: number;
  flushTimer: NodeJS.Timeout | null;
  /** Crash snapshot timer and its dirty flag. */
  snapshotTimer: NodeJS.Timeout | null;
  dirty: boolean;
  status: SessionStatus;
  stopping: boolean;
  idleTimer: NodeJS.Timeout | null;
  harnessSessionId: string | null;
  /** The stored id is proven to be this session's own conversation. */
  exactId: boolean;
  /**
   * Conversation ids already observed for this live PTY (including earlier
   * conversations before an in-harness `/new`), so ongoing writes to an old
   * transcript do not hide a newly started one.
   */
  seenConversationIds: Set<string>;
  /**
   * Where the tab title came from. Discovery may only replace a `default`
   * title, so a user rename is final.
   */
  titleSource: SessionTitleSource;
  /** Output of the launched process itself, used as ownership evidence. */
  processOutput: string;
  discovery: DiscoveryState | null;
  exactResume: boolean;
  keepExactId: boolean;
  startedAt: number;
  /** Paste bodies written but not submitted yet, with their settle callback. */
  pasteTimers: Map<NodeJS.Timeout, (delivered: boolean) => void>;
  /**
   * Async sends still settling on this session. The renderer is told the
   * session is sending while this is above zero, so overlapping sends cannot
   * clear the indicator until the last one finishes.
   */
  sendingCount: number;
  /** Last time the PTY produced output, used as the settle signal. */
  lastOutputAt: number;
  /** Start of the current run of output on a session that is not running; null when none. */
  burstStartAt: number | null;
  /** Output before this time is a repaint of a resize or a terminal reply. */
  repaintUntil: number;
  /** Last time the user wrote input; output right after it is the echo. */
  lastInputAt: number;
  /**
   * Number of output chunks the PTY produced over the life of the session.
   * A paste captures it before its write so the settle can tell whether the
   * block was echoed after the write, not merely whether the agent is silent.
   */
  outputSeq: number;
  /** True once a harness hook reported this session's state; hook state then outranks PTY output. */
  hookDriven: boolean;
  /**
   * When the current turn started, in ms; `null` while no turn is tracked. Only
   * an explicit harness turn-end may turn a tracked turn into `ready`, and both
   * that report and the idle window close it.
   */
  turnStartedAt: number | null;
  /** What the program reported over OSC 7501; it outranks PTY output. */
  programStatus: ProgramStatusTracker;
}

type BindOutcome = 'bound' | 'kept' | 'claimed';

/** One discovery attempt: the candidates to bind, or just the missing title. */
interface DiscoveryLookup {
  /** Set by `find` only; a title-only lookup has no candidate to bind. */
  result: DiscoveryResult | null;
  title: string | null;
}

interface SessionScope {
  id: string;
  harnessId: HarnessId;
  cwd: string;
  taskId: string;
}

export interface StartSessionInput {
  taskId: string;
  harnessId: string;
  cols?: number;
  rows?: number;
}

export class SessionService {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly spawnPty: SpawnPty;
  private readonly snapshotIntervalMs: number;
  private readonly snapshotBytes: number;
  private readonly pasteSubmitDelayMs: number;
  private readonly pasteEchoWaitMs: number;
  private readonly pasteQuietMs: number;
  private readonly idleAfterMs: number;
  private readonly readyMinTurnMs: number;
  private readonly outputPromoteMs: number;
  private readonly repaintCooldownMs: number;
  private readonly inputEchoMs: number;
  private readonly getCopilotHookContext?: () => CopilotHookContext | null;
  private readonly getClaudeHookContext?: () => CopilotHookContext | null;

  constructor(
    private readonly db: Db,
    private readonly tasks: TaskService,
    private readonly harnesses: HarnessRegistry,
    private readonly discovery: HarnessDiscovery,
    private readonly emit: (event: NestEvent) => void,
    options: SessionServiceOptions = {},
  ) {
    this.spawnPty = options.spawnPty ?? spawnHarness;
    this.snapshotIntervalMs = options.snapshotIntervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MS;
    this.snapshotBytes = options.snapshotBytes ?? DEFAULT_SNAPSHOT_BYTES;
    this.pasteSubmitDelayMs = options.pasteSubmitDelayMs ?? DEFAULT_PASTE_SUBMIT_DELAY_MS;
    // A caller that shortened the submit pause (a test, or a CLI that needs no
    // real pause) also wants a shorter echo wait: the defaults are sized for a
    // real TUI, and waiting the full bound there would only slow the test down.
    this.pasteEchoWaitMs =
      options.pasteEchoWaitMs ??
      (this.pasteSubmitDelayMs === DEFAULT_PASTE_SUBMIT_DELAY_MS
        ? DEFAULT_PASTE_ECHO_MAX_WAIT_MS
        : Math.min(DEFAULT_PASTE_ECHO_MAX_WAIT_MS, Math.max(this.pasteSubmitDelayMs * 4, 120)));
    this.pasteQuietMs = options.pasteQuietMs ?? DEFAULT_PASTE_QUIET_MS;
    this.idleAfterMs = options.idleAfterMs ?? IDLE_AFTER_MS;
    this.readyMinTurnMs = options.readyMinTurnMs ?? READY_MIN_TURN_MS;
    this.outputPromoteMs = options.outputPromoteMs ?? OUTPUT_PROMOTE_MS;
    this.repaintCooldownMs = options.repaintCooldownMs ?? REPAINT_COOLDOWN_MS;
    this.inputEchoMs = options.inputEchoMs ?? INPUT_ECHO_MS;
    this.getCopilotHookContext = options.getCopilotHookContext;
    this.getClaudeHookContext = options.getClaudeHookContext;
  }

  list(taskId?: string): Session[] {
    // `sort_order` is the tab order the user dragged into place; rows written
    // before it existed all share 0 and keep their creation order.
    const order = 'ORDER BY sort_order ASC, created_at ASC, id ASC';
    const rows = taskId
      ? (this.db
          .prepare(`SELECT ${SESSION_META_COLUMNS} FROM sessions WHERE task_id = ? ${order}`)
          .all(taskId) as unknown as SessionMetaRow[])
      : (this.db
          .prepare(`SELECT ${SESSION_META_COLUMNS} FROM sessions ${order}`)
          .all() as unknown as SessionMetaRow[]);
    return rows.map(toSession);
  }

  /**
   * Stores the tab order of one task exactly as given: index becomes
   * `sort_order`. Sessions the caller did not list (a start that raced the
   * drag) keep their relative order and land after the listed ones, so no tab
   * is ever dropped from the strip. `updated_at` is deliberately untouched: a
   * drag must not move the workspace in the sidebar's recent sort.
   */
  reorder(taskId: string, sessionIds: string[]): void {
    this.tasks.get(taskId);
    const rows = this.db
      .prepare(
        'SELECT id FROM sessions WHERE task_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC',
      )
      .all(taskId) as Array<{ id: string }>;
    const known = new Set(rows.map((row) => row.id));

    const seen = new Set<string>();
    for (const sessionId of sessionIds) {
      if (seen.has(sessionId)) {
        throw new NestError(
          'session_duplicate_id',
          `Session ${sessionId} is listed twice in one tab order`,
        );
      }
      seen.add(sessionId);
      if (known.has(sessionId)) continue;
      const other = this.db.prepare('SELECT task_id FROM sessions WHERE id = ?').get(sessionId) as
        { task_id: string } | undefined;
      if (!other) {
        throw new NestError('session_not_found', `Session ${sessionId} was not found`);
      }
      throw new NestError(
        'session_wrong_task',
        `Session ${sessionId} belongs to another task, so the tab order was not stored`,
      );
    }

    const order = [...seen, ...rows.map((row) => row.id).filter((id) => !seen.has(id))];
    const update = this.db.prepare(
      'UPDATE sessions SET sort_order = ? WHERE id = ? AND task_id = ?',
    );
    this.db.exec('BEGIN');
    try {
      order.forEach((sessionId, index) => update.run(index, sessionId, taskId));
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // preserve original error
      }
      throw error;
    }
  }

  get(sessionId: string): Session {
    const row = this.db.prepare(SQL_SESSION_META_BY_ID).get(sessionId) as
      SessionMetaRow | undefined;
    if (!row) throw new NestError('session_not_found', `Session ${sessionId} was not found`);
    return toSession(row);
  }

  /**
   * Renames one tab with the user's own title.
   *
   * The row records `title_source = 'user'` and discovery only ever replaces a
   * `default` title, so a later lookup cannot undo the rename. `updated_at` is
   * deliberately untouched, like `reorder`: renaming a tab must not move the
   * workspace in the sidebar's recent sort.
   */
  rename(sessionId: string, title: string): Session {
    this.get(sessionId);
    const normalized = normalizeSessionTitle(title);
    if (normalized.length === 0) {
      throw new NestError('invalid_title', 'Session title cannot be empty');
    }
    this.db
      .prepare("UPDATE sessions SET title = ?, title_source = 'user' WHERE id = ?")
      .run(normalized.slice(0, MAX_SESSION_TITLE), sessionId);

    const runtime = this.runtimes.get(sessionId);
    if (runtime) {
      runtime.titleSource = 'user';
      // A proven conversation needs no title-only lookup once the user named
      // the tab; keep the discovery slot dormant until a future submission
      // switches to a new conversation.
      if (runtime.exactId && runtime.discovery) {
        if (runtime.discovery.timer) {
          clearTimeout(runtime.discovery.timer);
          runtime.discovery.timer = null;
        }
        runtime.discovery.watchNewConversation = false;
        runtime.discovery.rescanAfterCurrent = false;
      }
    }

    this.emitSession(sessionId);
    return this.get(sessionId);
  }

  /**
   * The user has viewed a completed turn: a `ready` session settles back to
   * `idle`. Only an exact `ready` state is cleared, so a turn started in the
   * meantime wins and `needs_input`, stopped or missing sessions are untouched.
   * `setPtyActivity` keeps `updated_at` and emits `session:status` without an
   * attention event.
   */
  acknowledgeReady(sessionId: string): void {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime || runtime.stopping || runtime.status !== 'ready') return;
    this.setPtyActivity(sessionId, 'idle');
    runtime.status = 'idle';
  }

  activeForTask(taskId: string, options: { agentOnly?: boolean } = {}): Session | null {
    for (const [id, runtime] of this.runtimes) {
      if (
        runtime.taskId === taskId &&
        (runtime.status === 'running' ||
          runtime.status === 'idle' ||
          runtime.status === 'needs_input' ||
          runtime.status === 'ready')
      ) {
        const session = this.get(id);
        if (!options.agentOnly || !isShellHarnessId(session.harnessId)) return session;
      }
    }
    return null;
  }

  async history(taskId: string): Promise<HarnessConversation[]> {
    const task = this.tasks.get(taskId);
    // Bounded concurrency: scanning every harness's transcript store at once
    // multiplies disk I/O during startup, so at most two run in parallel.
    const profiles = this.harnesses
      .list({ includeDisabled: true })
      .filter(({ id, available }) => available && this.harnesses.supportsDiscovery(id));
    const groups: HarnessConversation[][] = [];
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < profiles.length) {
        const profile = profiles[cursor];
        cursor += 1;
        if (!profile) continue;
        groups.push(await this.discovery.history(profile.id, task.workspacePath));
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, profiles.length) }, () => worker()));
    return groups.flat().sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  }

  async conversationContext(
    taskId: string,
    harnessId: HarnessId,
    conversationId: string,
  ): Promise<{ text: string }> {
    const { workspacePath } = this.tasks.get(taskId);
    const text = await this.discovery.context(harnessId, workspacePath, conversationId);
    if (!text)
      throw new NestError(
        'context_unavailable',
        'No recent text is available for this conversation.',
      );
    return { text };
  }

  async openConversation(
    taskId: string,
    harnessId: HarnessId,
    conversationId: string,
  ): Promise<Session> {
    const { workspacePath } = this.tasks.get(taskId);
    const harness = this.harnesses.get(harnessId, { allowDisabled: true });
    const extraArgs = isNativeConversationId(conversationId)
      ? this.harnesses.exactResumeArgs(harnessId, conversationId)
      : null;
    if (!extraArgs || !this.harnesses.supportsDiscovery(harnessId)) {
      throw new NestError('resume_unsupported', 'This conversation cannot be opened by ID.');
    }
    const conversation = (await this.discovery.history(harnessId, workspacePath)).find(
      (entry) => entry.id === conversationId,
    );
    const task = this.tasks.get(taskId);
    if (!conversation || !samePath(task.workspacePath, workspacePath)) {
      throw new NestError(
        'conversation_not_found',
        'Conversation was not found in this workspace. Refresh the list.',
      );
    }
    const existing = this.list(taskId).find(
      (session) =>
        session.harnessId === harnessId &&
        session.harnessSessionId === conversationId &&
        samePath(session.cwd, workspacePath),
    );
    if (existing) {
      const runtime = this.runtimes.get(existing.id);
      if (runtime) {
        if (runtime.exactId && !runtime.stopping) return existing;
        throw new NestError(
          'session_running',
          'Stop the existing tab before reopening this conversation by ID.',
        );
      }
      return this.resume(existing.id, { exactOnly: true });
    }
    const claimed = this.db
      .prepare(
        `SELECT 1 FROM sessions JOIN tasks ON tasks.id = sessions.task_id
        WHERE tasks.project_id = ? AND sessions.harness_session_id = ? LIMIT 1`,
      )
      .get(task.projectId, conversationId);
    if (
      claimed ||
      [...this.runtimes.values()].some((runtime) => runtime.harnessSessionId === conversationId)
    ) {
      throw new NestError(
        'conversation_claimed',
        `Conversation ${conversationId} already belongs to another tab`,
      );
    }
    return this.launch({ taskId, harnessId }, workspacePath, harness, conversation, extraArgs);
  }

  async start(input: StartSessionInput): Promise<Session> {
    const task = this.tasks.get(input.taskId);
    const harness = this.harnesses.get(input.harnessId);
    return this.launch(input, task.workspacePath, harness);
  }

  private launch(
    input: StartSessionInput,
    cwd: string,
    harness: HarnessProfile,
    conversation?: HarnessConversation,
    extraArgs: string[] = [],
  ): Session {
    const id = newId();
    const timestamp = nowIso();
    const title = conversation?.title ?? harness.label;
    // A title that came from the saved conversation is not the harness label
    // any more, so discovery must not replace it with a guessed one.
    const titleSource: SessionTitleSource = conversation?.title ? 'auto' : 'default';
    // A new tab always lands at the end of its strip, whatever the user
    // dragged before: `list()` sorts by `sort_order`, and this is the largest
    // one of the task plus one.
    const next = this.db
      .prepare('SELECT COALESCE(MAX(sort_order), 0) AS last FROM sessions WHERE task_id = ?')
      .get(input.taskId) as { last: number | bigint } | undefined;
    const sortOrder = Number(next?.last ?? 0) + 1;

    this.db
      .prepare(
        `INSERT INTO sessions (id, task_id, harness_id, title, title_source, status, cwd, exit_code, scrollback, stream_position, created_at, updated_at, harness_session_id, resume_mode, sort_order)
         VALUES (?, ?, ?, ?, ?, 'starting', ?, NULL, '', 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        harness.id,
        title,
        titleSource,
        cwd,
        timestamp,
        timestamp,
        conversation?.id ?? null,
        conversation ? 'exact' : 'latest',
        sortOrder,
      );

    this.spawnRuntime({
      sessionId: id,
      taskId: input.taskId,
      cwd,
      harness,
      extraArgs,
      initialBuffer: '',
      initialPosition: 0,
      cols: input.cols,
      rows: input.rows,
      discovery: conversation ? undefined : { since: new Date(timestamp), includeUpdated: false },
      exactResume: Boolean(conversation),
      keepExactId: Boolean(conversation),
      harnessSessionId: conversation?.id ?? null,
      exactId: Boolean(conversation),
      titleSource,
    });

    return this.get(id);
  }

  async resume(
    sessionId: string,
    options: { auto?: boolean; exactOnly?: boolean } = {},
  ): Promise<Session> {
    // `NEST_AUTO_RESUME=0` disables automatic startup resume for both the eager
    // startup pass and the lazy renderer-triggered one.
    if (options.auto && process.env.NEST_AUTO_RESUME === '0') return this.get(sessionId);
    const session = this.get(sessionId);
    if (this.runtimes.has(sessionId) || isLiveSessionStatus(session.status)) {
      throw new NestError('session_running', 'Session is already running');
    }

    // A profile disabled in Settings only disappears from the start pickers:
    // resuming a conversation that already exists must keep working.
    const harness = this.harnesses.get(session.harnessId, { allowDisabled: true });
    const storedId = session.harnessSessionId;
    const verified = session.resumeMode === 'exact';

    if (storedId && this.conversationClaimedByOther(sessionId, storedId) && !options.auto) {
      throw new NestError(
        'conversation_claimed',
        `Conversation ${storedId} already belongs to another tab in this project`,
      );
    }
    // Heuristic ids are only used when the user asks for them explicitly: an
    // automatic restart must never continue a conversation we could not prove.
    const useStoredId =
      storedId !== null &&
      (verified || !options.auto) &&
      this.canClaimConversation(sessionId, storedId);

    let extraArgs: string[] | null = null;
    let discovery: { since: Date; includeUpdated: boolean } | undefined;
    let exactResume = false;

    if (useStoredId) {
      const exactArgs = this.harnesses.exactResumeArgs(session.harnessId, storedId);
      if (exactArgs && exactArgs.length > 0) {
        extraArgs = exactArgs;
        exactResume = true;
        // An id proves which conversation the tab owns, not what it is about:
        // a resumed tab that still shows the harness label keeps looking for
        // the conversation's own title, exactly like a freshly bound one.
        if (
          this.titleSourceOf(sessionId) === 'default' &&
          this.harnesses.supportsDiscovery(session.harnessId)
        ) {
          discovery = { since: new Date(), includeUpdated: true };
        }
      }
    }

    if (!extraArgs) {
      if (options.exactOnly)
        throw new NestError('resume_unsupported', 'This conversation cannot be opened by ID.');
      if (isShellHarnessId(harness.id)) {
        // A plain shell has no conversation to continue, so reopening it starts
        // a fresh shell in the same tab and keeps the previous scrollback.
        extraArgs = [];
      } else {
        if (harness.resumeArgs.length === 0) {
          throw new NestError(
            'resume_unsupported',
            `${harness.label} has no resume command configured yet. Start a new session instead.`,
          );
        }
        // "Continue the latest conversation" picks whatever is newest in this
        // workspace. With another tab on the same cwd and harness that may be
        // that tab's conversation, so an automatic resume waits for the user.
        if (options.auto && this.siblingConversation(session)) {
          this.db.prepare('UPDATE sessions SET resume_on_start = 0 WHERE id = ?').run(sessionId);
          this.emit({
            type: 'notification',
            level: 'warn',
            message: `${harness.label}: another tab uses this workspace, so "Resume latest" could open its conversation. Resume this session manually.`,
          });
          return this.get(sessionId);
        }
        extraArgs = harness.resumeArgs;
        // We just continued the newest conversation in this workspace. Give the
        // CLI a chance to reveal which one it picked; the result is heuristic
        // because "latest" is chosen by the CLI, not by us.
        discovery = { since: new Date(), includeUpdated: true };
      }
    }

    const task = this.tasks.get(session.taskId);
    const markerVerb = isShellHarnessId(harness.id) ? 'restart' : 'resume';
    const marker = `\r\n\x1b[90m── ${markerVerb} ${harness.label} ──\x1b[0m\r\n`;
    // The marker is appended to the stored snapshot, so it also advances the
    // stream position: the row and the event below describe the same range.
    const snapshot = this.snapshot(sessionId);
    const initialBuffer = `${snapshot.data}${marker}`;
    const initialPosition = snapshot.position + marker.length;

    this.db
      .prepare(
        `UPDATE sessions
            SET status = ?, scrollback = ?, stream_position = ?, stop_requested = 0,
                resume_on_start = 0, updated_at = ?, resume_mode = ?
          WHERE id = ?`,
      )
      .run(
        'starting',
        initialBuffer,
        initialPosition,
        nowIso(),
        options.exactOnly ? 'exact' : session.resumeMode,
        sessionId,
      );
    this.emit({ type: 'session:status', session: this.get(sessionId) });
    this.emit({
      type: 'session:data',
      sessionId,
      data: marker,
      start: initialPosition - marker.length,
      end: initialPosition,
    });

    this.spawnRuntime({
      sessionId,
      taskId: task.id,
      cwd: task.workspacePath,
      harness,
      extraArgs,
      initialBuffer,
      initialPosition,
      discovery,
      exactResume,
      keepExactId: options.exactOnly,
      harnessSessionId: exactResume ? storedId : null,
      exactId: exactResume,
      deferDiscovery: Boolean(options.auto),
    });

    return this.get(sessionId);
  }

  /**
   * Starts a fresh session in an existing tab. Unlike `resume` it never
   * continues a conversation: the row keeps its id and its place in the tab
   * strip, and the previous output is either dropped or kept above a
   * separator. That is what the `New session` button of an ended tab calls.
   */
  async restart(sessionId: string, options: { clearScrollback?: boolean } = {}): Promise<Session> {
    const session = this.get(sessionId);
    if (this.runtimes.has(sessionId) || isLiveSessionStatus(session.status)) {
      throw new NestError('session_running', 'Session is already running');
    }

    // A profile disabled in Settings only disappears from the start pickers:
    // restarting a tab that already exists must keep working, like resume.
    const harness = this.harnesses.get(session.harnessId, { allowDisabled: true });
    const task = this.tasks.get(session.taskId);
    const clear = options.clearScrollback ?? true;
    const timestamp = nowIso();

    // A fresh conversation starts unbound, with a fresh title, so an old
    // conversation id never leaks into the new one.
    const resetColumns = `status = 'starting', title = ?, title_source = 'default', exit_code = NULL,
                stop_requested = 0, resume_on_start = 0, harness_session_id = NULL,
                resume_mode = 'latest', updated_at = ?`;

    let initialBuffer: string;
    let initialPosition: number;
    let marker = '';

    if (clear) {
      initialBuffer = '';
      initialPosition = 0;
      this.db
        .prepare(
          `UPDATE sessions SET ${resetColumns}, scrollback = '', stream_position = 0 WHERE id = ?`,
        )
        .run(harness.label, timestamp, sessionId);
      // Before the status event: a mounted terminal drops its xterm and its
      // replay position first, so the first chunk of the new stream is written.
      this.emit({ type: 'session:reset', sessionId });
    } else {
      marker = `\r\n\x1b[90m── new session ${harness.label} ──\x1b[0m\r\n`;
      // The marker joins the stored snapshot, so the row and the event below
      // describe the same range.
      const snapshot = this.snapshot(sessionId);
      initialBuffer = `${snapshot.data}${marker}`;
      initialPosition = snapshot.position + marker.length;
      this.db
        .prepare(
          `UPDATE sessions SET ${resetColumns}, scrollback = ?, stream_position = ? WHERE id = ?`,
        )
        .run(harness.label, timestamp, initialBuffer, initialPosition, sessionId);
    }

    this.emit({ type: 'session:status', session: this.get(sessionId) });
    if (marker) {
      this.emit({
        type: 'session:data',
        sessionId,
        data: marker,
        start: initialPosition - marker.length,
        end: initialPosition,
      });
    }

    this.spawnRuntime({
      sessionId,
      taskId: task.id,
      cwd: task.workspacePath,
      harness,
      extraArgs: [],
      initialBuffer,
      initialPosition,
      discovery: { since: new Date(timestamp), includeUpdated: false },
      exactResume: false,
      keepExactId: false,
      harnessSessionId: null,
      exactId: false,
      titleSource: 'default',
    });

    return this.get(sessionId);
  }

  private spawnRuntime(input: {
    sessionId: string;
    taskId: string;
    cwd: string;
    harness: HarnessProfile;
    extraArgs: string[];
    initialBuffer: string;
    /** Position already covered by `initialBuffer`. */
    initialPosition: number;
    cols?: number;
    rows?: number;
    discovery?: { since: Date; includeUpdated: boolean };
    /** Delay the first discovery scan instead of running it synchronously. */
    deferDiscovery?: boolean;
    exactResume: boolean;
    keepExactId?: boolean;
    harnessSessionId: string | null;
    exactId: boolean;
    /** Defaults to the stored row, so a resume keeps what the user chose. */
    titleSource?: SessionTitleSource;
  }): void {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    env.TERM = 'xterm-256color';
    // UTF-8 and truecolour everywhere; only filled in when the shell profile
    // has no opinion, so a user override still wins.
    if (!env.COLORTERM) env.COLORTERM = 'truecolor';
    if (!env.PYTHONUTF8) env.PYTHONUTF8 = '1';
    if (!env.PYTHONIOENCODING) env.PYTHONIOENCODING = 'utf-8';
    env.NEST = '1';
    env.NEST_TASK_ID = input.taskId;
    env.NEST_SESSION_ID = input.sessionId;
    env.NEST_HARNESS = input.harness.id;
    delete env.ELECTRON_RUN_AS_NODE;

    // pi reports its state over OSC 7501 only after a terminal answers its detection
    // query, and Windows ConPTY swallows that answer, so pi is asked to report
    // unconditionally. An explicit setting from the user's environment still wins.
    if (input.harness.id === 'pi' && env.PI_PROGRAM_STATUS === undefined) {
      env.PI_PROGRAM_STATUS = '1';
    }

    // Copilot attention hooks are best effort: a plugin directory that cannot
    // be written must never stop the CLI from launching.
    let hookArgs: string[] = [];
    if (input.harness.id === 'copilot') {
      const hookContext = this.getCopilotHookContext?.() ?? null;
      if (hookContext) {
        try {
          ensureCopilotHookPlugin({
            pluginDir: hookContext.pluginDir,
            hookEndpoint: hookContext.endpoint,
          });
          const hookConfig = copilotHookSpawnConfig(hookContext.pluginDir, hookContext.token);
          for (const [key, value] of Object.entries(hookConfig.env)) {
            if (env[key] === undefined) env[key] = value;
          }
          hookArgs = hookConfig.args;
        } catch (error) {
          console.warn(
            `Nest: could not prepare the Copilot hook plugin, launching without it: ${(error as Error).message}`,
          );
        }
      }
    }

    if (input.harness.id === 'claude') {
      const hookContext = this.getClaudeHookContext?.() ?? null;
      if (hookContext) {
        try {
          const settingsPath = ensureClaudeHookSettings({
            pluginDir: hookContext.pluginDir,
            hookEndpoint: hookContext.endpoint,
          });
          const hookConfig = claudeHookSpawnConfig(settingsPath, hookContext.token);
          for (const [key, value] of Object.entries(hookConfig.env)) {
            if (env[key] === undefined) env[key] = value;
          }
          hookArgs = hookConfig.args;
        } catch (error) {
          console.warn(
            `Nest: could not prepare the Claude Code hooks, launching without them: ${(error as Error).message}`,
          );
        }
      }
    }

    const { sessionId } = input;
    let child: PtyProcess;
    const endProfile = recordStartupSpawn('pty', input.harness.id);
    try {
      child = this.spawnPty(
        input.harness.command,
        [...input.harness.args, ...hookArgs, ...input.extraArgs],
        input.cwd,
        { cols: input.cols, rows: input.rows, env },
      );
    } catch (error) {
      this.setStatus(sessionId, 'failed');
      this.db.prepare('UPDATE sessions SET exit_code = NULL WHERE id = ?').run(sessionId);
      throw new NestError(
        'session_spawn_failed',
        `Failed to start ${input.harness.label}`,
        (error as Error).message,
      );
    } finally {
      endProfile();
    }

    const runtime: Runtime = {
      pty: child,
      taskId: input.taskId,
      bufferChunks: input.initialBuffer.length > 0 ? [input.initialBuffer] : [],
      bufferBytes: input.initialBuffer.length,
      bufferHead: 0,
      position: input.initialPosition,
      pending: [],
      pendingBytes: 0,
      flushTimer: null,
      snapshotTimer: null,
      dirty: false,
      status: 'running',
      stopping: false,
      idleTimer: null,
      harnessSessionId: input.harnessSessionId,
      exactId: input.exactId,
      seenConversationIds: new Set(input.harnessSessionId ? [input.harnessSessionId] : []),
      titleSource: input.titleSource ?? this.titleSourceOf(sessionId),
      processOutput: '',
      discovery: null,
      exactResume: input.exactResume,
      keepExactId: input.keepExactId ?? false,
      startedAt: Date.now(),
      pasteTimers: new Map(),
      sendingCount: 0,
      lastOutputAt: Date.now(),
      burstStartAt: null,
      repaintUntil: 0,
      lastInputAt: 0,
      outputSeq: 0,
      hookDriven: false,
      turnStartedAt: null,
      programStatus: new ProgramStatusTracker(),
    };
    this.runtimes.set(sessionId, runtime);
    this.startSnapshotTimer(sessionId, runtime);
    const attention = isShellHarnessId(input.harness.id) ? null : new TerminalAttention();

    child.onData((data) => {
      // A closed or already-deleted session must not reach the renderer: the
      // runtime entry is removed before its rows are (close) or together with
      // the confirmed stop that precedes row deletion.
      const active = this.runtimes.get(sessionId);
      if (active !== runtime) return;
      const now = Date.now();
      const previousOutputAt = active.lastOutputAt;
      active.lastOutputAt = now;
      active.outputSeq += 1;
      this.appendOutput(sessionId, active, data);
      if (!active.stopping && attention?.push(data)) {
        this.emit({ type: 'session:attention', sessionId });
      }
      // The evidence buffer is bounded: once full, later output cannot add
      // anything to it, so the concatenation is skipped entirely.
      if (active.processOutput.length < MAX_PROCESS_OUTPUT) {
        active.processOutput = (active.processOutput + data).slice(0, MAX_PROCESS_OUTPUT);
      }
      // The Program Status Protocol: the program itself says whether it works or
      // waits for the user, so its reports outrank anything the output suggests.
      for (const event of active.programStatus.push(data)) {
        if (event.type === 'query') {
          // The terminal side of the protocol: answering tells the program its
          // reports are read. It is not user input, so it never starts a turn.
          try {
            active.pty.write(PROGRAM_STATUS_REPLY);
          } catch {
            // the PTY may have exited between the chunk and this write
          }
        } else {
          this.applyProgramStatus(sessionId, active);
        }
      }
      if (!active.programStatus.hasRecords()) {
        // `needs_input` is authoritative: a permission prompt is rendered in the
        // PTY as well, and a frame arriving right after the HTTP hook must not
        // wipe it or let the idle timer turn it into `idle`. A session a harness
        // hook already reported is left to the hook: the frames the TUI prints
        // after the end of a turn must not promote it back to `running`.
        if (active.status === 'running') {
          // Output of a running turn keeps it running.
          this.armIdleTimer(sessionId, active);
        } else if (active.status !== 'needs_input' && !active.hookDriven) {
          // An idle session only becomes busy when output keeps arriving: a one-off
          // repaint, or the echo of what the user just typed, must not light it up.
          const noise = now < active.repaintUntil || now - active.lastInputAt < this.inputEchoMs;
          if (noise) {
            active.burstStartAt = null;
          } else {
            if (active.burstStartAt === null || now - previousOutputAt >= this.outputPromoteMs) {
              active.burstStartAt = now;
            }
            if (now - active.burstStartAt >= this.outputPromoteMs) {
              this.markBusy(sessionId, active, false);
            }
          }
        }
      }
    });

    child.onExit(({ exitCode }) => {
      const active = this.runtimes.get(sessionId);
      if (!active) return;
      if (active.idleTimer) clearTimeout(active.idleTimer);
      this.stopDiscovery(active);

      const failed = !active.stopping && exitCode !== 0;
      if (
        failed &&
        active.exactResume &&
        !active.keepExactId &&
        active.harnessSessionId &&
        Date.now() - active.startedAt < EXACT_RESUME_GRACE_MS
      ) {
        // The stored conversation could not be continued. Keep the session and
        // let the user retry with the "latest conversation" fallback instead of
        // leaving a stale id that fails every time.
        this.db
          .prepare(
            "UPDATE sessions SET harness_session_id = NULL, resume_mode = 'latest' WHERE id = ?",
          )
          .run(sessionId);
        this.emit({
          type: 'notification',
          level: 'warn',
          message: `Exact resume failed for ${input.harness.label}. The next Resume will continue its latest conversation.`,
        });
      }

      const status: SessionStatus = active.stopping || exitCode === 0 ? 'exited' : 'failed';
      // The whole in-memory buffer is written on exit, so a graceful end keeps
      // the full scrollback regardless of the periodic snapshot cap.
      this.clearOutputTimers(active);
      this.flushOutput(sessionId, active);
      const buffer = this.readBuffer(active);
      this.persistScrollback(sessionId, buffer, active.position);
      this.runtimes.delete(sessionId);
      this.setStatus(sessionId, status, exitCode);
    });

    this.setStatus(sessionId, 'running');
    // A session that never prints anything must still go idle.
    this.armIdleTimer(sessionId, runtime);

    if (this.harnesses.supportsDiscovery(input.harness.id)) {
      const runNow = Boolean(input.discovery) && !input.deferDiscovery;
      this.startDiscovery(
        sessionId,
        input.harness.id,
        input.cwd,
        input.discovery?.since ?? new Date(),
        input.discovery?.includeUpdated ?? false,
        runNow,
        Boolean(input.discovery) && !runNow,
      );
    }
  }

  write(sessionId: string, data: string): void {
    const runtime = this.runtime(sessionId);
    // Focus events and terminal capability replies (e.g. `\x1b[I` from xterm's
    // focus reporting when a tab is clicked) travel through `write` but are not
    // the user answering a prompt, so they must not clear `needs_input`; they
    // are also not a turn, and the repaint they cause is not output.
    const protocolReply = isTerminalProtocolReply(data);
    const submitted = data.length > 0 && !protocolReply && isSubmitWrite(data);
    if (data.length > 0 && !protocolReply) {
      runtime.lastInputAt = Date.now();
      this.clearNeedsInput(sessionId, runtime);
      if (submitted) this.markBusy(sessionId, runtime, true);
    } else if (data.length > 0) {
      runtime.repaintUntil = Date.now() + this.repaintCooldownMs;
    }
    runtime.pty.write(data);
    if (data.length > 0 && !protocolReply) {
      this.nudgeDiscovery(sessionId, { submitted: data.includes('\r') || data.includes('\n') });
    }
  }

  /**
   * Writes a composed block (a review note) into the PTY. Bracketed paste plus
   * one Enter when the profile understands it; otherwise plain submitted lines.
   * See `buildPasteChunks` and `HarnessRegistry.inputMode` for the choice per
   * profile. The Enter is its own write once the block settled, so a TUI cannot
   * swallow it while closing bracketed-paste mode.
   */
  writeText(sessionId: string, text: string, options: { singleSubmission?: boolean } = {}): void {
    void this.writeTextAndSettle(sessionId, text, options);
  }

  /**
   * `writeText` plus a promise that reports whether the block really left:
   * true when the body and its submit keypress were written (or the body
   * submits itself), false when the session stopped, closed or exited before
   * the keypress could be written. A caller that promises the user a delivered
   * prompt must not report success on `false`.
   *
   * The body goes out in one write. ConPTY delivers such a write intact (it
   * hands the process 1024-character reads, nothing is dropped up to at least
   * 16 KB, measured), so splitting the block into chunks would only make the
   * paste visible to the TUI in pieces for no gain.
   *
   * A `\r` in the same chunk as `CSI 201~`, or inside the paste burst a TUI
   * keeps open right after it, is absorbed as text instead of submitting the
   * block, so the Enter waits in two phases: first for output that arrived
   * after the write (an idle agent's old `lastOutputAt` proves nothing), then
   * for a quiet window after the last of it. Both waits are bounded, so a
   * silent CLI or a spinner still submits.
   */
  private writeTextAndSettle(
    sessionId: string,
    text: string,
    options: { singleSubmission?: boolean; submit?: boolean } = {},
  ): Promise<boolean> {
    const runtime = this.runtime(sessionId);
    this.clearNeedsInput(sessionId, runtime);
    const mode = this.harnesses.inputMode(this.get(sessionId).harnessId);
    const chunks = buildPasteChunks(text, mode, options);
    if (options.submit === false) {
      // A quick paste only fills the input: no Enter is written and none is
      // awaited, so the text is already where the user wants it.
      runtime.lastInputAt = Date.now();
      runtime.pty.write(chunks.body.replace(/\r$/, ''));
      this.nudgeDiscovery(sessionId);
      return Promise.resolve(true);
    }
    // Captured before the write: the settle must see output that arrived after
    // this point, otherwise an idle agent's stale `lastOutputAt` would look
    // quiet and the Enter would land in the middle of paste ingestion.
    const outputSeqBeforeWrite = runtime.outputSeq;
    runtime.lastInputAt = Date.now();
    runtime.pty.write(chunks.body);
    const submit = chunks.submit;
    if (submit === null) {
      this.markBusy(sessionId, runtime, true);
      this.nudgeDiscovery(sessionId, { submitted: true });
      return Promise.resolve(true);
    }
    this.nudgeDiscovery(sessionId);
    if (this.pasteSubmitDelayMs <= 0) {
      return Promise.resolve(this.writeSubmit(sessionId, runtime, submit));
    }

    const floorMs = pasteSubmitDelayMs(chunks.body.length, this.pasteSubmitDelayMs);
    const echoWaitMs = pasteEchoWaitMs(chunks.body.length, this.pasteEchoWaitMs);
    // The async settle outlives this call, so the UI is told the session is
    // sending until the submit keypress lands (or the session goes away).
    runtime.sendingCount += 1;
    if (runtime.sendingCount === 1) {
      this.emit({ type: 'session:sending', sessionId, active: true });
    }
    return new Promise<boolean>((resolve) => {
      const startedAt = Date.now();
      // The first render of the block must arrive before the quiet window can
      // mean anything; a silent CLI submits when this bound is reached.
      const echoDeadline = startedAt + Math.max(floorMs, echoWaitMs);
      // Anchored to the echo, not to the write: a TUI that echoes near the echo
      // deadline must still get its full quiet window, and a continuously
      // drawing one is bounded from the echo. Null until the echo is seen.
      let quietDeadline: number | null = null;
      let done = false;

      // Settles the caller once, whether the Enter was written or the session
      // went away first, and drops the poll that owns this block.
      const finish = (delivered: boolean): void => {
        if (done) return;
        done = true;
        clearInterval(timer);
        runtime.pasteTimers.delete(timer);
        runtime.sendingCount = Math.max(0, runtime.sendingCount - 1);
        if (runtime.sendingCount === 0) {
          this.emit({ type: 'session:sending', sessionId, active: false });
        }
        resolve(delivered);
      };

      // One poll for the minimum pause, the echo and the quiet window.
      const timer = setInterval(() => {
        const active = this.runtimes.get(sessionId);
        if (active !== runtime || runtime.stopping) {
          finish(false);
          return;
        }
        const now = Date.now();
        if (now - startedAt < floorMs) return;
        const sawEcho = runtime.outputSeq !== outputSeqBeforeWrite;
        if (sawEcho) {
          // Never shorter than the quiet window itself, so an echo close to the
          // old bound cannot cut the quiet window short.
          quietDeadline ??= Math.max(
            now + PASTE_QUIET_MAX_WAIT_MS,
            runtime.lastOutputAt + this.pasteQuietMs,
          );
          const quiet = now - runtime.lastOutputAt >= this.pasteQuietMs;
          if (quiet || now >= quietDeadline) {
            finish(this.writeSubmit(sessionId, runtime, submit));
          }
        } else if (now >= echoDeadline) {
          finish(this.writeSubmit(sessionId, runtime, submit));
        }
      }, PASTE_SETTLE_POLL_MS);
      // A pending Enter must never keep the process alive on its own.
      timer.unref();
      runtime.pasteTimers.set(timer, finish);
    });
  }

  /**
   * Writes the submit keypress of a paste. The PTY can die between the body and
   * the keypress, and a throw inside a timer callback would be an uncaught
   * exception, so the failure is reported as `false` instead.
   */
  private writeSubmit(sessionId: string, runtime: Runtime, submit: string): boolean {
    try {
      runtime.pty.write(submit);
      runtime.lastInputAt = Date.now();
      this.markBusy(sessionId, runtime, true);
      this.nudgeDiscovery(sessionId, { submitted: true });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Hands one composed prompt from the Git Graph to an agent session of the
   * same task.
   *
   * This is the only Git Graph path that writes anywhere, and it writes to a
   * PTY only: no checkout, no index entry and no workspace file is touched, so
   * asking about history can never move the user's working tree. A plain shell
   * is refused because there is no agent there to read the prompt, and a
   * stopped session is refused because it has no PTY left.
   */
  async askAgent(input: AskAgentInput): Promise<{ delivered: true }> {
    const session = this.get(input.sessionId);
    if (session.taskId !== input.taskId) {
      throw new NestError(
        'session_wrong_task',
        `Session ${session.id} belongs to another task, so the prompt did not leave`,
      );
    }
    if (!isLiveSessionStatus(session.status)) {
      throw new NestError(
        'session_not_alive',
        `Session ${session.id} is ${session.status}, so there is no agent to ask`,
      );
    }
    if (isShellHarnessId(session.harnessId)) {
      throw new NestError(
        'session_is_shell',
        'A plain shell cannot answer the prompt: pick an agent session',
      );
    }
    // Control characters would let a prompt drive the terminal itself; the
    // sanitizer keeps tabs and newlines and drops everything else.
    const text = sanitizeTerminalText(input.prompt);
    if (text.trim().length === 0) {
      throw new NestError('empty_prompt', 'The prompt is empty after sanitizing');
    }
    // The prompt is one submission for line-mode profiles too, and awaiting
    // the short pause guarantees the Enter already reached the agent before
    // the UI reports the prompt as sent. A quick paste (`submit: false`) is
    // written at once instead: it never submits anything.
    if (
      !(await this.writeTextAndSettle(session.id, text, {
        singleSubmission: true,
        submit: input.submit,
      }))
    ) {
      throw new NestError(
        'session_not_alive',
        'The session stopped before the prompt could be submitted',
      );
    }
    return { delivered: true };
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return;
    runtime.repaintUntil = Date.now() + this.repaintCooldownMs;
    try {
      runtime.pty.resize(cols, rows);
    } catch {
      // the process may have exited between the renderer resize and this call
    }
  }

  stop(sessionId: string): void {
    // The explicit marker is written before the kill: recovery must not infer
    // resumability from a status a concurrent shutdown may still rewrite.
    this.db
      .prepare(
        'UPDATE sessions SET resume_on_start = 0, stop_requested = 1, updated_at = ? WHERE id = ?',
      )
      .run(nowIso(), sessionId);
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return;
    runtime.stopping = true;
    this.clearPasteTimers(runtime);
    this.stopDiscovery(runtime);
    try {
      runtime.pty.kill();
    } catch {
      // already gone
    }
  }

  /**
   * Closes a tab for good: stops the PTY when it is alive and deletes the
   * session row with its scrollback. Closing is intentionally different from
   * Stop, which keeps the row so the conversation can be resumed.
   */
  close(sessionId: string): void {
    this.get(sessionId);
    const runtime = this.runtimes.get(sessionId);
    if (runtime) {
      if (runtime.idleTimer) clearTimeout(runtime.idleTimer);
      this.clearOutputTimers(runtime);
      this.stopDiscovery(runtime);
      runtime.stopping = true;
      // onExit must not persist or broadcast a session that no longer exists.
      this.runtimes.delete(sessionId);
      try {
        runtime.pty.kill();
      } catch {
        // already gone
      }
    }
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  }

  /**
   * Stops every live session of the given tasks and waits for confirmed process
   * exit. Task and project removal call this before touching Git or SQLite: a
   * row must never disappear while its PTY still runs, and a stop that cannot
   * be confirmed is reported as an error instead of a success.
   */
  async stopTasksAndWait(
    taskIds: readonly string[],
    options: StopSessionsOptions = {},
  ): Promise<void> {
    const stopper: SessionStopper = {
      liveSessions: (ids) => this.liveSessions(ids),
      requestStop: (sessionId) => this.stop(sessionId),
      isLive: (sessionId) => this.runtimes.has(sessionId),
    };
    await stopSessionsAndWait(stopper, taskIds, options);
  }

  /**
   * Every live session runtime in creation order, with its pty pid: the roots
   * the resources panel attributes processes from. No database read happens
   * here, so a poller may call it on every tick.
   */
  liveSessions(): LiveSession[];
  /** Session ids that still have a live PTY, limited to the given tasks. */
  liveSessions(taskIds: readonly string[]): string[];
  liveSessions(taskIds?: readonly string[]): LiveSession[] | string[] {
    if (taskIds === undefined) {
      return [...this.runtimes].map(([sessionId, runtime]) => ({
        sessionId,
        taskId: runtime.taskId,
        pid: runtime.pty.pid ?? null,
        startedAt: runtime.startedAt,
      }));
    }
    const wanted = new Set(taskIds);
    const ids: string[] = [];
    for (const [id, runtime] of this.runtimes) {
      if (wanted.has(runtime.taskId)) ids.push(id);
    }
    return ids;
  }

  /** Output snapshot plus the stream position it covers. */
  snapshot(sessionId: string): SessionSnapshot {
    const runtime = this.runtimes.get(sessionId);
    if (runtime) return { data: this.readBuffer(runtime), position: runtime.position };
    const row = this.db
      .prepare('SELECT scrollback, stream_position FROM sessions WHERE id = ?')
      .get(sessionId) as { scrollback: string; stream_position: number } | undefined;
    return { data: row?.scrollback ?? '', position: Number(row?.stream_position ?? 0) };
  }

  scrollback(sessionId: string): string {
    return this.snapshot(sessionId).data;
  }

  /**
   * Persists the crash snapshot of every live session that produced output
   * since the last write. The periodic timer calls the same path; a caller can
   * also force it (tests, or before a long blocking operation).
   */
  flushSnapshots(): void {
    for (const [id, runtime] of this.runtimes) {
      if (!runtime.dirty) continue;
      this.persistSnapshot(id, runtime);
    }
  }

  recoverStale(): void {
    // The explicit stop marker wins over the unfinished status: a user who
    // pressed Stop must not get the session back as resumable, even when Quit
    // raced the asynchronous exit and left the row mid-flight.
    this.db
      .prepare(
        `UPDATE sessions SET resume_on_start = CASE WHEN stop_requested = 1 THEN 0 ELSE 1 END
         WHERE status IN ('starting', 'running', 'idle', 'needs_input', 'ready')`,
      )
      .run();
    this.db
      .prepare(
        `UPDATE sessions SET status = 'exited', exit_code = NULL, updated_at = ?
         WHERE status IN ('starting', 'running', 'idle', 'needs_input', 'ready')`,
      )
      .run(nowIso());
  }

  resumePending(): void {
    if (process.env.NEST_AUTO_RESUME === '0') return;
    const rows = this.db
      .prepare('SELECT id FROM sessions WHERE resume_on_start = 1 ORDER BY updated_at')
      .all() as Array<{ id: string }>;

    for (const row of rows) {
      void this.resume(row.id, { auto: true }).catch(() => {
        this.db.prepare('UPDATE sessions SET resume_on_start = 0 WHERE id = ?').run(row.id);
      });
    }
  }

  /**
   * Stops every live session gracefully: an interrupt, a bounded grace period
   * for the harness to save its own state and exit, a forced kill of the whole
   * process tree, and finally the immediate kill `shutdownAll` already does.
   *
   * Windows force-kills a console process on the way out, so a harness gets no
   * chance to write its session file and children below the shell can survive
   * the quit. The interrupt lets the harness end itself; the tree kill catches
   * whatever is still standing afterwards.
   *
   * A session the user already stopped gets no keypress and keeps its
   * `stop_requested` marker. The force phase always runs, even when an earlier
   * step throws, so no PTY is ever left behind.
   */
  async shutdownGracefully(options: GracefulShutdownOptions = {}): Promise<SessionShutdownReport> {
    const ids = [...this.runtimes.keys()];
    if (ids.length === 0) return { exited: 0, forced: 0 };

    const graceMs = options.graceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    const killTree = options.killTree ?? killProcessTree;
    const onPhase = options.onPhase;
    const firstHalfMs = Math.floor(graceMs / 2);
    const secondHalfMs = graceMs - firstHalfMs;
    // Sessions the user stopped before Quit: they get no interrupt at all.
    const alreadyStopping = new Set(ids.filter((id) => this.runtimes.get(id)?.stopping === true));
    let alive: string[] = [];
    let exited = 0;

    try {
      for (const id of ids) {
        if (alreadyStopping.has(id)) continue;
        const runtime = this.runtimes.get(id);
        if (!runtime) continue;
        runtime.stopping = true;
        // The session stays resumable even when the force phase has to kill it.
        this.db.prepare('UPDATE sessions SET resume_on_start = 1 WHERE id = ?').run(id);
        this.clearPasteTimers(runtime);
        this.stopDiscovery(runtime);
        this.interrupt(runtime);
      }
      onPhase?.('interrupt');

      await waitFor(() => ids.every((id) => !this.runtimes.has(id)), firstHalfMs);

      // One more Ctrl+C for whatever ignored the first one; a TUI that was
      // still drawing its prompt may only now be able to read it.
      for (const id of ids) {
        if (alreadyStopping.has(id)) continue;
        const runtime = this.runtimes.get(id);
        if (!runtime) continue;
        this.interrupt(runtime);
      }
      await waitFor(() => ids.every((id) => !this.runtimes.has(id)), secondHalfMs);

      alive = ids.filter((id) => this.runtimes.has(id));
      exited = ids.length - alive.length;
      if (alive.length > 0) {
        onPhase?.('tree-kill');
        await Promise.all(
          alive.map(async (id) => {
            const pid = this.runtimes.get(id)?.pty.pid;
            // A PTY without a pid has no tree to walk; it still gets killed by
            // the force phase below.
            if (typeof pid !== 'number') return;
            try {
              await killTree(pid);
            } catch {
              // A failed tree kill must not block the remaining sessions.
            }
          }),
        );
        await waitFor(() => alive.every((id) => !this.runtimes.has(id)), TREE_KILL_SETTLE_MS);
      }
    } finally {
      if (this.runtimes.size > 0) onPhase?.('forced');
      this.shutdownAll();
      // `shutdownAll` settles every runtime that was still `stopping` as a user
      // stop and clears its resume flag. These sessions were interrupted here,
      // never stopped by the user, so they stay resumable even when the force
      // phase had to kill them; an explicit `stop_requested` still wins.
      for (const id of ids) {
        if (alreadyStopping.has(id)) continue;
        this.db
          .prepare('UPDATE sessions SET resume_on_start = 1 WHERE id = ? AND stop_requested = 0')
          .run(id);
      }
    }

    onPhase?.('done');
    return { exited, forced: alive.length };
  }

  /** Sends Ctrl+C to one PTY; a PTY that already exited is ignored. */
  private interrupt(runtime: Runtime): void {
    try {
      runtime.pty.write('\x03');
    } catch {
      // the PTY may have exited between the check and the write
    }
  }

  shutdownAll(): void {
    for (const [id, runtime] of this.runtimes) {
      if (runtime.idleTimer) clearTimeout(runtime.idleTimer);
      this.clearOutputTimers(runtime);
      this.stopDiscovery(runtime);
      this.persistScrollback(id, this.readBuffer(runtime), runtime.position);
      if (runtime.stopping) {
        // The user stopped this session before Quit. It stays finished: no
        // resume flag, and the status is settled here because onExit may not
        // run once the runtime entry is gone.
        this.db
          .prepare(
            `UPDATE sessions SET status = 'exited', resume_on_start = 0, updated_at = ?
              WHERE id = ?`,
          )
          .run(nowIso(), id);
      } else {
        this.db.prepare('UPDATE sessions SET resume_on_start = 1 WHERE id = ?').run(id);
      }
      runtime.stopping = true;
      try {
        runtime.pty.kill();
      } catch {
        // already gone
      }
    }
    this.runtimes.clear();
  }

  private startDiscovery(
    sessionId: string,
    harnessId: HarnessId,
    cwd: string,
    since: Date,
    includeUpdated: boolean,
    runNow = true,
    scheduleDeferred = false,
  ): void {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime || runtime.discovery) return;
    if (!this.harnesses.supportsDiscovery(harnessId)) return;

    const state: DiscoveryState = {
      harnessId,
      cwd,
      since,
      includeUpdated,
      attempts: 0,
      timer: null,
      running: false,
      warnedFor: null,
      watchNewConversation: false,
      rescanAfterCurrent: false,
    };
    runtime.discovery = state;
    // A proven conversation with its own title already only watches for a new
    // conversation after a submission; neither scan applies to it.
    if (runtime.exactId && runtime.titleSource !== 'default') return;
    if (runNow) {
      this.runDiscovery(sessionId);
    } else if (scheduleDeferred) {
      this.scheduleNextDiscovery(sessionId, runtime, state);
    }
  }

  private runDiscovery(sessionId: string): void {
    const runtime = this.runtimes.get(sessionId);
    const state = runtime?.discovery;
    if (!runtime || !state || state.running) return;

    const findNewOnly = runtime.exactId && runtime.titleSource !== 'default';
    if (findNewOnly && !state.watchNewConversation) return;

    // A proven conversation needs no more candidates, but its title may still
    // be missing: harnesses write the first user prompt (Copilot also writes
    // `summary`) a moment after the id, so the tab keeps a title-only lookup
    // for the remaining attempts instead of staying on the harness label.
    const titleOnly = runtime.exactId && runtime.titleSource === 'default';

    state.running = true;
    state.rescanAfterCurrent = false;
    let pending: Promise<DiscoveryLookup | null>;
    try {
      if (findNewOnly) {
        pending = this.findNewConversation(sessionId, state, runtime).then((result) => ({
          result,
          title: result.title,
        }));
      } else if (titleOnly) {
        pending = this.titleLookup(state, runtime).then(async (lookup) => {
          if (lookup.title !== null || !state.watchNewConversation) return lookup;
          const replacement = await this.findNewConversation(sessionId, state, runtime);
          return replacement.id && replacement.confidence === 'exact'
            ? { result: replacement, title: replacement.title }
            : lookup;
        });
      } else {
        pending = this.discovery
          .find(state.harnessId, state.cwd, state.since, {
            includeUpdated: state.includeUpdated,
            processOutput: runtime.processOutput,
            claimedIds: this.claimedConversationIds(sessionId),
            ignoreIds: runtime.seenConversationIds,
            hasSiblingSession: this.siblingConversation(
              {
                id: sessionId,
                harnessId: state.harnessId,
                cwd: state.cwd,
                taskId: runtime.taskId,
              },
              { pendingOnly: true },
            ),
          })
          .then(async (result) => {
            if (
              (!result.id || result.confidence !== 'exact') &&
              runtime.harnessSessionId !== null &&
              state.watchNewConversation
            ) {
              const replacement = await this.findNewConversation(sessionId, state, runtime);
              if (replacement.id && replacement.confidence === 'exact') {
                return { result: replacement, title: replacement.title };
              }
            }
            return { result, title: result.title };
          });
      }
    } catch {
      // The database was closed under a timer that was already scheduled
      // (shutdown, quit, test teardown). Discovery is optional: drop it.
      state.running = false;
      return;
    }
    void pending
      .catch(() => null)
      .then((found) => {
        const current = this.runtimes.get(sessionId);
        if (!current || current.discovery !== state) return;
        state.running = false;

        const result = found?.result;
        const resultId = result?.id ?? null;
        if (result && resultId) {
          const isNewCheck = findNewOnly || titleOnly;
          if (
            isNewCheck &&
            (result.confidence !== 'exact' || current.seenConversationIds.has(resultId))
          ) {
            this.scheduleNextDiscovery(sessionId, current, state);
            return;
          }

          const previousId = current.harnessSessionId;
          const outcome = this.bindConversation(sessionId, result);
          if (outcome === 'claimed' && state.warnedFor !== resultId) {
            state.warnedFor = resultId;
            this.emit({
              type: 'notification',
              level: 'warn',
              message: `Conversation ${resultId} already belongs to another tab, so this one keeps the "Resume latest" fallback.`,
            });
          }
          // Only the conversation this tab really owns may name the tab.
          if (outcome !== 'claimed' && current.harnessSessionId === resultId) {
            if (result.confidence === 'exact') {
              current.seenConversationIds.add(resultId);
            }
            if (outcome === 'bound') {
              if (previousId) current.seenConversationIds.add(previousId);
              if (result.createdAtMs !== null) {
                state.since = new Date(Math.max(state.since.getTime(), result.createdAtMs));
              }
              state.includeUpdated = false;
              state.watchNewConversation = false;
            }
            if (outcome === 'bound' && previousId !== null) {
              if (result.title) {
                this.applyReplacementTitle(sessionId, result.title);
              } else {
                this.resetAutoTitlePending(sessionId);
              }
            } else {
              this.applyAutoTitle(sessionId, result.title);
            }
          }
          if (
            outcome !== 'claimed' &&
            result.confidence === 'exact' &&
            current.titleSource !== 'default'
          ) {
            this.finishDiscoveryCycle(sessionId, state);
            return;
          }
          if (outcome === 'bound' && previousId !== null && current.titleSource === 'default') {
            state.attempts = 0;
          }
        } else if (titleOnly) {
          this.applyAutoTitle(sessionId, found?.title ?? null);
          if (current.titleSource !== 'default') {
            state.watchNewConversation = false;
            this.finishDiscoveryCycle(sessionId, state);
            return;
          }
        }

        this.scheduleNextDiscovery(sessionId, current, state);
      });
  }

  private findNewConversation(
    sessionId: string,
    state: DiscoveryState,
    runtime: Runtime,
  ): Promise<DiscoveryResult> {
    const ignoreIds = new Set(runtime.seenConversationIds);
    if (runtime.harnessSessionId) ignoreIds.add(runtime.harnessSessionId);
    return this.discovery.find(state.harnessId, state.cwd, state.since, {
      includeUpdated: false,
      processOutput: '',
      claimedIds: this.claimedConversationIds(sessionId),
      ignoreIds,
      hasSiblingSession: this.siblingConversation(
        {
          id: sessionId,
          harnessId: state.harnessId,
          cwd: state.cwd,
          taskId: runtime.taskId,
        },
        { pendingOnly: true },
      ),
    });
  }

  private finishDiscoveryCycle(sessionId: string, state: DiscoveryState): void {
    state.attempts = 0;
    if (!state.rescanAfterCurrent) return;
    state.rescanAfterCurrent = false;
    state.timer = setTimeout(() => {
      state.timer = null;
      this.runDiscovery(sessionId);
    }, DISCOVERY_NUDGE_MS);
    state.timer.unref();
  }

  private scheduleNextDiscovery(sessionId: string, runtime: Runtime, state: DiscoveryState): void {
    if (state.rescanAfterCurrent) {
      state.rescanAfterCurrent = false;
      state.attempts = 0;
      state.timer = setTimeout(() => {
        state.timer = null;
        this.runDiscovery(sessionId);
      }, DISCOVERY_NUDGE_MS);
      state.timer.unref();
      return;
    }

    const delays =
      runtime.exactId && runtime.titleSource !== 'default'
        ? NEW_CONVERSATION_DELAYS
        : DISCOVERY_DELAYS;
    const delay = delays[state.attempts];
    state.attempts += 1;
    if (delay === undefined) {
      state.watchNewConversation = false;
      return;
    }

    state.timer = setTimeout(() => {
      state.timer = null;
      this.runDiscovery(sessionId);
    }, delay);
    state.timer.unref();
  }

  /**
   * Title-only lookup for a tab whose conversation is already proven. It never
   * re-runs the candidate claiming logic: the id is final, only the title that
   * was missing at bind time is fetched.
   */
  private titleLookup(state: DiscoveryState, runtime: Runtime): Promise<DiscoveryLookup> {
    const id = runtime.harnessSessionId;
    if (!id) return Promise.resolve({ result: null, title: null });
    return this.discovery
      .titleFor(state.harnessId, state.cwd, id)
      .then((title) => ({ result: null, title }));
  }

  /**
   * Gives a tab the title of its own conversation. The UPDATE keeps
   * `title_source = 'default'` in its WHERE clause, so a rename that lands
   * while a lookup is in flight wins over the discovered title.
   *
   * `updated_at` stays untouched: the label of a tab is not a change of work.
   */
  private applyAutoTitle(sessionId: string, title: string | null): void {
    const runtime = this.runtimes.get(sessionId);
    if (!title || !runtime || runtime.titleSource !== 'default') return;
    const written = this.db
      .prepare(
        `UPDATE sessions SET title = ?, title_source = 'auto'
          WHERE id = ? AND title_source = 'default'`,
      )
      .run(title, sessionId);
    if (Number(written.changes) === 0) return;
    runtime.titleSource = 'auto';
    this.emitSession(sessionId);
  }

  /**
   * Updates an auto-titled tab when the running harness switches to a brand-new
   * conversation (for example after `/new`). A manual user rename (`user`) is
   * never overwritten.
   */
  private applyReplacementTitle(sessionId: string, title: string | null): void {
    const runtime = this.runtimes.get(sessionId);
    if (!title || !runtime || runtime.titleSource === 'user') return;
    const written = this.db
      .prepare(
        `UPDATE sessions SET title = ?, title_source = 'auto'
          WHERE id = ? AND title_source <> 'user'`,
      )
      .run(title, sessionId);
    if (Number(written.changes) === 0) return;
    runtime.titleSource = 'auto';
    this.emitSession(sessionId);
  }

  /**
   * Marks an auto-titled tab as waiting for the new conversation's first
   * prompt without clearing the visible title until that prompt arrives.
   */
  private resetAutoTitlePending(sessionId: string): void {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime || runtime.titleSource !== 'auto') return;
    const written = this.db
      .prepare(
        `UPDATE sessions SET title_source = 'default'
          WHERE id = ? AND title_source = 'auto'`,
      )
      .run(sessionId);
    if (Number(written.changes) === 0) return;
    runtime.titleSource = 'default';
  }

  /**
   * Most harnesses create their conversation lazily, after the first prompt.
   * Every keystroke re-arms a short lookup while unbound, and a submission
   * (`Enter` / `writeText` / `sessionStart`) also checks whether an already
   * bound harness started a fresh conversation (e.g. `/new`).
   */
  private nudgeDiscovery(sessionId: string, options: { submitted?: boolean } = {}): void {
    const runtime = this.runtimes.get(sessionId);
    const state = runtime?.discovery;
    if (!runtime || !state) return;

    const needsInitialOrTitle = !runtime.exactId || runtime.titleSource === 'default';
    const submitted = options.submitted ?? false;
    if (!needsInitialOrTitle && !submitted) return;

    if (submitted) state.watchNewConversation = true;

    if (state.running) {
      if (submitted || needsInitialOrTitle) state.rescanAfterCurrent = true;
      return;
    }

    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      state.attempts = 0;
      this.runDiscovery(sessionId);
    }, DISCOVERY_NUDGE_MS);
    state.timer.unref();
  }

  /**
   * Stores a discovered conversation id, but only when no other session in the
   * project already holds it. The claim check lives inside the UPDATE so two
   * tabs discovering the same conversation cannot both win.
   */
  private bindConversation(sessionId: string, result: DiscoveryResult): BindOutcome {
    const runtime = this.runtimes.get(sessionId);
    const id = result.id;
    if (!runtime || !id) return 'kept';

    const exact = result.confidence === 'exact';
    const mode: ResumeMode = exact ? 'exact' : 'heuristic';
    if (runtime.harnessSessionId === id) {
      runtime.exactId = exact;
      return 'kept';
    }
    // A second guess is not better evidence than the first one: only a
    // process-reported id may replace a heuristic binding.
    if (runtime.harnessSessionId && !exact) return 'kept';
    if (!this.canClaimConversation(sessionId, id)) return 'claimed';

    const written = this.db
      .prepare(
        `UPDATE sessions
            SET harness_session_id = ?, resume_mode = ?, updated_at = ?
          WHERE id = ?
            AND NOT EXISTS (
              SELECT 1
                FROM sessions other
                JOIN tasks other_task ON other_task.id = other.task_id
                JOIN tasks own_task ON own_task.id = sessions.task_id
               WHERE other.harness_session_id = ?
                 AND other.id <> sessions.id
                 AND other_task.project_id = own_task.project_id
            )`,
      )
      .run(id, mode, nowIso(), sessionId, id);
    if (Number(written.changes) === 0) return 'claimed';

    runtime.harnessSessionId = id;
    runtime.exactId = exact;
    this.emitSession(sessionId);
    return 'bound';
  }

  /** Conversation ids another session in the same project already owns. */
  private claimedConversationIds(sessionId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT other.harness_session_id AS id
           FROM sessions other
           JOIN tasks other_task ON other_task.id = other.task_id
          WHERE other.id <> ?
            AND other.harness_session_id IS NOT NULL
            AND other_task.project_id = (SELECT project_id FROM tasks WHERE id = ?)`,
      )
      .all(sessionId, this.taskIdOf(sessionId)) as Array<{ id: string }>;

    const ids = rows.map((row) => row.id);
    for (const [otherId, runtime] of this.runtimes) {
      if (otherId !== sessionId && runtime.harnessSessionId) ids.push(runtime.harnessSessionId);
    }
    return ids;
  }

  private canClaimConversation(sessionId: string, harnessSessionId: string): boolean {
    for (const [otherId, runtime] of this.runtimes) {
      if (otherId !== sessionId && runtime.harnessSessionId === harnessSessionId) return false;
    }
    return !this.conversationClaimedByOther(sessionId, harnessSessionId);
  }

  private conversationClaimedByOther(sessionId: string, harnessSessionId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit
           FROM sessions other
           JOIN tasks other_task ON other_task.id = other.task_id
          WHERE other.id <> ?
            AND other.harness_session_id = ?
            AND other_task.project_id = (SELECT project_id FROM tasks WHERE id = ?)
          LIMIT 1`,
      )
      .get(sessionId, harnessSessionId, this.taskIdOf(sessionId));
    return Boolean(row);
  }

  /**
   * Another tab runs the same harness in the same workspace.
   *
   * `pendingOnly` narrows the question to a live tab that has not proven a
   * conversation yet. Only such a tab can still create the conversation a
   * lookup would otherwise take for this tab's own; a tab that already owns one
   * is no contender, so a second tab of the same harness may bind its own.
   */
  private siblingConversation(
    session: SessionScope,
    options: { pendingOnly?: boolean } = {},
  ): boolean {
    const pending = options.pendingOnly
      ? `AND other.harness_session_id IS NULL
            AND other.status IN ('starting', 'running', 'idle', 'needs_input', 'ready')`
      : '';
    const row = this.db
      .prepare(
        `SELECT 1 AS hit
           FROM sessions other
           JOIN tasks other_task ON other_task.id = other.task_id
          WHERE other.id <> ?
            AND other.harness_id = ?
            AND other.cwd = ?
            AND other_task.project_id = (SELECT project_id FROM tasks WHERE id = ?)
            ${pending}
          LIMIT 1`,
      )
      .get(session.id, session.harnessId, session.cwd, session.taskId);
    return Boolean(row);
  }

  private taskIdOf(sessionId: string): string {
    const row = this.db.prepare('SELECT task_id FROM sessions WHERE id = ?').get(sessionId) as
      { task_id: string } | undefined;
    return row?.task_id ?? '';
  }

  /** Where the stored title of one session came from. */
  private titleSourceOf(sessionId: string): SessionTitleSource {
    const row = this.db.prepare('SELECT title_source FROM sessions WHERE id = ?').get(sessionId) as
      { title_source?: string | null } | undefined;
    const value = row?.title_source;
    return value === 'auto' || value === 'user' ? value : 'default';
  }

  private stopDiscovery(runtime: Runtime): void {
    if (!runtime.discovery) return;
    if (runtime.discovery.timer) clearTimeout(runtime.discovery.timer);
    runtime.discovery = null;
  }

  private runtime(sessionId: string): Runtime {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) {
      throw new NestError('session_not_running', 'Session is not running');
    }
    return runtime;
  }

  private persistScrollback(sessionId: string, buffer: string, position: number): void {
    this.db
      .prepare(SQL_SCROLLBACK_BY_ID)
      .run(buffer.slice(-MAX_SCROLLBACK), position, nowIso(), sessionId);
  }

  /**
   * Crash snapshot: a bounded tail plus the position it covers, so recovery
   * restores exactly the bytes it can prove and never claims output that was
   * only in memory.
   */
  private persistSnapshot(sessionId: string, runtime: Runtime): void {
    this.persistScrollback(
      sessionId,
      this.readBuffer(runtime, this.snapshotBytes),
      runtime.position,
    );
    runtime.dirty = false;
  }

  private startSnapshotTimer(sessionId: string, runtime: Runtime): void {
    if (this.snapshotIntervalMs <= 0) return;
    const timer = setInterval(() => {
      const current = this.runtimes.get(sessionId);
      if (!current || !current.dirty) return;
      this.persistSnapshot(sessionId, current);
    }, this.snapshotIntervalMs);
    // Never keep the process alive just for a snapshot.
    timer.unref();
    runtime.snapshotTimer = timer;
  }

  /**
   * Appends a PTY chunk to the session stream. The position advances and the
   * buffer grows here, before the chunk reaches the renderer, so a snapshot
   * taken while an event is still queued already covers that event.
   */
  private appendOutput(sessionId: string, runtime: Runtime, data: string): void {
    if (data.length === 0) return;
    this.appendBuffer(runtime, data);
    runtime.position += data.length;
    runtime.dirty = true;
    runtime.pending.push(data);
    runtime.pendingBytes += data.length;
    if (runtime.pendingBytes >= DATA_BATCH_MAX_BYTES) {
      this.flushOutput(sessionId, runtime);
      return;
    }
    if (runtime.flushTimer) return;
    const timer = setTimeout(() => {
      runtime.flushTimer = null;
      const current = this.runtimes.get(sessionId);
      if (current === runtime) this.flushOutput(sessionId, runtime);
    }, DATA_BATCH_INTERVAL_MS);
    timer.unref();
    runtime.flushTimer = timer;
  }

  /**
   * Adds one chunk to the bounded buffer, dropping whole or partial head chunks
   * so the joined text stays exactly the last `MAX_SCROLLBACK` units, the same
   * window a string concatenation and `slice(-MAX_SCROLLBACK)` would produce.
   */
  private appendBuffer(runtime: Runtime, data: string): void {
    if (data.length >= MAX_SCROLLBACK) {
      // One chunk already covers the whole window; older chunks are dead.
      runtime.bufferChunks = [data.slice(-MAX_SCROLLBACK)];
      runtime.bufferHead = 0;
      runtime.bufferBytes = MAX_SCROLLBACK;
      return;
    }
    runtime.bufferChunks.push(data);
    runtime.bufferBytes += data.length;
    while (runtime.bufferBytes > MAX_SCROLLBACK) {
      const head = runtime.bufferChunks[runtime.bufferHead];
      if (head === undefined) break;
      const excess = runtime.bufferBytes - MAX_SCROLLBACK;
      if (head.length <= excess) {
        runtime.bufferHead += 1;
        runtime.bufferBytes -= head.length;
      } else {
        runtime.bufferChunks[runtime.bufferHead] = head.slice(excess);
        runtime.bufferBytes -= excess;
      }
    }
    this.compactBuffer(runtime);
  }

  /** Releases the dropped head of the queue once it is worth a copy. */
  private compactBuffer(runtime: Runtime): void {
    if (runtime.bufferHead > 64 && runtime.bufferHead * 2 >= runtime.bufferChunks.length) {
      runtime.bufferChunks = runtime.bufferChunks.slice(runtime.bufferHead);
      runtime.bufferHead = 0;
    }
  }

  /**
   * The last `maxBytes` UTF-16 units of the buffer, or the whole buffer when
   * omitted. A bounded read only walks the chunks it needs, so a snapshot never
   * concatenates four megabytes to keep 256 KB.
   */
  private readBuffer(runtime: Runtime, maxBytes?: number): string {
    const limit =
      maxBytes === undefined ? runtime.bufferBytes : Math.min(maxBytes, runtime.bufferBytes);
    if (limit <= 0) return '';
    const parts: string[] = [];
    let collected = 0;
    for (let index = runtime.bufferChunks.length - 1; index >= runtime.bufferHead; index -= 1) {
      const chunk = runtime.bufferChunks[index];
      if (chunk === undefined) continue;
      parts.push(chunk);
      collected += chunk.length;
      if (collected >= limit) break;
    }
    const joined = parts.reverse().join('');
    return joined.length > limit ? joined.slice(joined.length - limit) : joined;
  }

  /** Emits the pending chunks as one `session:data` event with its range. */
  private flushOutput(sessionId: string, runtime: Runtime): void {
    if (runtime.flushTimer) {
      clearTimeout(runtime.flushTimer);
      runtime.flushTimer = null;
    }
    if (runtime.pending.length === 0) return;
    const data = runtime.pending.join('');
    const end = runtime.position;
    const start = end - runtime.pendingBytes;
    runtime.pending = [];
    runtime.pendingBytes = 0;
    this.emit({ type: 'session:data', sessionId, data, start, end });
  }

  /**
   * Drops pending submit keypresses of a session that is going away: a stray
   * `\r` must never reach a PTY that already exited, and the callers waiting
   * on those writes are told the keypress never left.
   */
  private clearPasteTimers(runtime: Runtime): void {
    for (const [timer, settle] of runtime.pasteTimers) {
      clearInterval(timer);
      settle(false);
    }
    runtime.pasteTimers.clear();
  }

  private clearOutputTimers(runtime: Runtime): void {
    this.clearPasteTimers(runtime);
    if (runtime.flushTimer) {
      clearTimeout(runtime.flushTimer);
      runtime.flushTimer = null;
    }
    if (runtime.snapshotTimer) {
      clearInterval(runtime.snapshotTimer);
      runtime.snapshotTimer = null;
    }
  }

  private setPtyActivity(
    sessionId: string,
    status: 'running' | 'idle' | 'needs_input' | 'ready',
  ): void {
    // PTY chatter must not move the workspace in the sidebar's recent sort.
    this.db.prepare(SQL_SESSION_STATUS_BY_ID).run(status, sessionId);
    this.emitSession(sessionId);
  }

  /**
   * Publishes one normalized harness hook dispatch as a session status change.
   * A missing or already-stopping runtime is ignored: a hook can arrive after
   * the tab was closed or while it is being stopped.
   */
  handleHookEvent(dispatch: HarnessHookDispatch): void {
    const runtime = this.runtimes.get(dispatch.sessionId);
    if (!runtime || runtime.stopping) return;
    runtime.hookDriven = true;

    switch (dispatch.kind) {
      case 'attention': {
        if (runtime.idleTimer) {
          clearTimeout(runtime.idleTimer);
          runtime.idleTimer = null;
        }
        runtime.burstStartAt = null;
        if (runtime.status !== 'needs_input') {
          this.setPtyActivity(dispatch.sessionId, 'needs_input');
          runtime.status = 'needs_input';
        }
        this.emit({ type: 'session:attention', sessionId: dispatch.sessionId });
        return;
      }
      case 'busy': {
        const submitted = PROMPT_SUBMIT_HOOK_EVENTS.has(dispatch.rawEvent);
        this.markBusy(dispatch.sessionId, runtime, submitted);
        // Only a submitted prompt may start a new conversation; a tool call must
        // not reschedule a discovery scan on every step of an agentic loop.
        this.nudgeDiscovery(dispatch.sessionId, { submitted });
        return;
      }
      case 'ready': {
        this.markTurnEnd(dispatch.sessionId, runtime, true);
        return;
      }
      case 'idle': {
        this.markTurnEnd(dispatch.sessionId, runtime, false);
        return;
      }
      case 'clear_attention': {
        if (runtime.status === 'needs_input') {
          this.markBusy(dispatch.sessionId, runtime, true);
        }
        this.nudgeDiscovery(dispatch.sessionId, { submitted: true });
        return;
      }
    }
  }

  /**
   * A turn started: the session is busy until it goes quiet or a hook says it
   * stopped. `newTurn` marks a user submission (or a new conversation), which
   * starts the clock again; other signals only set it when no turn was tracked.
   */
  private markBusy(sessionId: string, runtime: Runtime, newTurn: boolean): void {
    runtime.burstStartAt = null;
    if (newTurn || runtime.turnStartedAt === null) runtime.turnStartedAt = Date.now();
    if (runtime.status !== 'running') {
      this.setPtyActivity(sessionId, 'running');
      runtime.status = 'running';
    }
    this.armIdleTimer(sessionId, runtime);
  }

  /**
   * The output went quiet for the idle window, so the turn is over as far as
   * Nest can tell. The tracked turn is closed with it: a report that arrives
   * later belongs to no turn Nest observed, so it can no longer claim `ready`,
   * and the next burst of output starts a fresh clock instead of inheriting a
   * stale one.
   */
  private markIdle(sessionId: string, runtime: Runtime): void {
    if (runtime.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = null;
    }
    runtime.burstStartAt = null;
    runtime.turnStartedAt = null;
    if (runtime.status === 'idle') return;
    this.setPtyActivity(sessionId, 'idle');
    runtime.status = 'idle';
  }

  /**
   * A harness explicitly ended the turn. Only a completed turn that lasted at
   * least `readyMinTurnMs` becomes `ready`, so a cancelled or failed turn, a
   * startup idle report, a blip or a report for a turn the silence window
   * already closed never claims the task is ready. Silence alone never reaches
   * this path: it settles in `idle` (`markIdle`).
   */
  private markTurnEnd(sessionId: string, runtime: Runtime, completed: boolean): void {
    if (runtime.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = null;
    }
    runtime.burstStartAt = null;
    const startedAt = runtime.turnStartedAt;
    runtime.turnStartedAt = null;
    // A repeated completed-turn report must not turn an already `ready` session
    // back into `idle`; an explicit abort, failure or session end still has to
    // clear it, because `ready` outranks every other live state in the UI.
    if (startedAt === null && completed && runtime.status === 'ready') return;
    const ready = completed && startedAt !== null && Date.now() - startedAt >= this.readyMinTurnMs;
    const next = ready ? 'ready' : 'idle';
    if (runtime.status === next) return;
    this.setPtyActivity(sessionId, next);
    runtime.status = next;
    if (next === 'ready') this.emit({ type: 'session:attention', sessionId });
  }

  /** (Re)starts the silence window after which a running session becomes idle. */
  private armIdleTimer(sessionId: string, runtime: Runtime): void {
    if (runtime.idleTimer) clearTimeout(runtime.idleTimer);
    runtime.idleTimer = setTimeout(() => {
      runtime.idleTimer = null;
      const current = this.runtimes.get(sessionId);
      if (!current) return;
      this.settle(sessionId, current);
    }, this.idleAfterMs);
  }

  /** The silence window elapsed: a program that reports its state decides, otherwise the turn is over. */
  private settle(sessionId: string, runtime: Runtime): void {
    if (runtime.programStatus.hasRecords()) {
      // A program that says it is working stays running: the silence window
      // must not end its turn, and nothing is re-armed, so there is no loop.
      if (runtime.programStatus.summary() === 'working') return;
      this.applyProgramStatus(sessionId, runtime);
      return;
    }
    if (runtime.status !== 'running') return;
    this.markIdle(sessionId, runtime);
  }

  /**
   * Applies what the program itself reported. `blocked` is the agent waiting
   * for the user, so it becomes `needs_input`; `working` is a turn; anything
   * else means no turn is in progress.
   */
  private applyProgramStatus(sessionId: string, runtime: Runtime): void {
    const summary = runtime.programStatus.summary();
    if (summary === 'none') return;
    if (summary === 'blocked') {
      if (runtime.idleTimer) {
        clearTimeout(runtime.idleTimer);
        runtime.idleTimer = null;
      }
      runtime.burstStartAt = null;
      if (runtime.status !== 'needs_input') {
        this.setPtyActivity(sessionId, 'needs_input');
        runtime.status = 'needs_input';
        this.emit({ type: 'session:attention', sessionId });
      }
      return;
    }
    if (summary === 'working') {
      this.markBusy(sessionId, runtime, false);
      return;
    }
    this.markTurnEnd(sessionId, runtime, summary === 'done');
  }

  /**
   * Clears `needs_input` when the user actually sends input. Passive PTY output
   * deliberately leaves the status alone, so the user's own write is the signal
   * that the prompt was answered.
   */
  private clearNeedsInput(sessionId: string, runtime: Runtime): void {
    if (runtime.status !== 'needs_input') return;
    this.markBusy(sessionId, runtime, true);
  }

  private setStatus(sessionId: string, status: SessionStatus, exitCode?: number): void {
    const updatedAt = nowIso();
    if (exitCode === undefined) {
      this.db
        .prepare('UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, updatedAt, sessionId);
    } else {
      this.db
        .prepare('UPDATE sessions SET status = ?, exit_code = ?, updated_at = ? WHERE id = ?')
        .run(status, exitCode, updatedAt, sessionId);
    }
    this.emitSession(sessionId);
  }

  private emitSession(sessionId: string): void {
    const row = this.db.prepare(SQL_SESSION_META_BY_ID).get(sessionId) as
      SessionMetaRow | undefined;
    if (row) this.emit({ type: 'session:status', session: toSession(row) });
  }
}

/** A tab title: one line, no control characters, no doubled spaces. */
function normalizeSessionTitle(title: string): string {
  return sanitizeTerminalText(title).replace(/\s+/g, ' ').trim();
}

function quote(value: string): string {
  if (!/[\s"]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Windows ConPTY inherits the OEM/ANSI codepage, so Cyrillic names and
 * box-drawing output reach the renderer mangled. `chcp 65001` switches the
 * console to UTF-8 before the harness starts; the `&` keeps the chain going
 * regardless, and `%NEST_LAUNCH%` carries a command line that is already quoted
 * so node-pty does not re-quote paths that contain spaces.
 */
export function buildWindowsConptyLaunch(
  command: string,
  args: string[],
): { commandLine: string; cmdArgs: string[] } {
  return {
    commandLine: [command, ...args].map(quote).join(' '),
    cmdArgs: ['/d', '/s', '/c', 'chcp 65001 >nul & %NEST_LAUNCH%'],
  };
}

function spawnHarness(
  command: string,
  args: string[],
  cwd: string,
  input: { cols?: number; rows?: number; env: Record<string, string> },
): PtyProcess {
  const cols = input.cols ?? 100;
  const rows = input.rows ?? 30;

  if (process.platform === 'win32') {
    // cmd.exe is required so that .cmd shims (npm-installed harnesses) resolve.
    // Passing the command line through an environment variable avoids node-pty
    // re-quoting arguments that already contain quotes (paths with spaces).
    const { commandLine, cmdArgs } = buildWindowsConptyLaunch(command, args);
    return pty.spawn(process.env.ComSpec || 'cmd.exe', cmdArgs, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: { ...input.env, NEST_LAUNCH: commandLine },
      useConpty: true,
    });
  }

  return pty.spawn(command, args, {
    name: 'xterm-256color',
    cols,
    rows,
    cwd,
    env: input.env,
  });
}

/**
 * True when `data` is a non-empty burst of terminal protocol replies and focus
 * events (the answers xterm sends by itself), and therefore carries no user
 * keystroke. Clicking a background tab focuses xterm, which — with focus
 * reporting on — writes `ESC [ I` focus-in, DA/DSR, kitty/OSC colour and DECRPM
 * replies straight to the PTY; those must not be mistaken for the user
 * answering a `needs_input` prompt.
 *
 * A hand-rolled parser keyed on the ESC dispatch byte keeps control characters
 * out of a regex literal (`no-control-regex`) and, unlike `startsWith` checks,
 * proves the whole string is replies with no stray user input in between.
 */
export function isTerminalProtocolReply(data: string): boolean {
  if (data.length === 0) return false;
  let i = 0;
  while (i < data.length) {
    const end = matchProtocolReply(data, i);
    if (end < 0) return false;
    i = end;
  }
  return true;
}

function matchProtocolReply(data: string, start: number): number {
  if (data[start] !== '\x1b') return -1;
  switch (data[start + 1]) {
    case '[':
      return matchCsi(data, start + 2);
    case ']':
      return matchOsc(data, start + 2);
    case 'P':
      return matchDcs(data, start + 2);
    default:
      return -1;
  }
}

/** Focus in/out, DA, cursor-position/DSR, DECRPM and kitty keyboard replies. */
function matchCsi(data: string, i: number): number {
  const first = data[i];
  if (first === 'I' || first === 'O') return i + 1;

  let j = i;
  let priv = '';
  if (data[j] === '?' || data[j] === '>') {
    priv = data[j]!;
    j++;
  }
  const paramsStart = j;
  while (j < data.length && isParamChar(data[j]!)) j++;
  const params = data.slice(paramsStart, j);
  const final = data[j];

  if (final === '$') {
    return (priv === '' || priv === '?') && data[j + 1] === 'y' && isDigitParts(params)
      ? j + 2
      : -1;
  }
  switch (final) {
    case 'c':
      return (priv === '?' || priv === '>') && (params.length === 0 || isDigitsOrSemicolons(params))
        ? j + 1
        : -1;
    case 'R':
      return priv === '' && isTwoDigitParts(params) ? j + 1 : -1;
    case 'n':
      return priv === '' && isDigits(params) ? j + 1 : -1;
    case 'u':
      return priv === '?' && isDigits(params) ? j + 1 : -1;
    default:
      return -1;
  }
}

/** OSC colour/palette query reply: `ESC ] digits ; ... (BEL | ESC \)`. */
function matchOsc(data: string, i: number): number {
  let j = i;
  while (j < data.length && isDigit(data[j]!)) j++;
  if (j === i || data[j] !== ';') return -1;
  j++;
  while (j < data.length) {
    const ch = data[j];
    if (ch === '\x07') return j + 1;
    if (ch === '\x1b') return data[j + 1] === '\\' ? j + 2 : -1;
    j++;
  }
  return -1;
}

/** DCS reply: `ESC P ... ESC \`. */
function matchDcs(data: string, i: number): number {
  let j = i;
  while (j < data.length && data[j] !== '\x1b') j++;
  return data[j] === '\x1b' && data[j + 1] === '\\' ? j + 2 : -1;
}

function isParamChar(ch: string): boolean {
  return isDigit(ch) || ch === ';';
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (const ch of value) if (!isDigit(ch)) return false;
  return true;
}

function isDigitsOrSemicolons(value: string): boolean {
  if (value.length === 0) return false;
  for (const ch of value) if (!isParamChar(ch)) return false;
  return true;
}

/**
 * True when a write submits a prompt: a CR or LF outside any bracketed-paste
 * block. Newlines inside `CSI 200~ ... CSI 201~` are pasted text, not Enter.
 */
function isSubmitWrite(data: string): boolean {
  const start = '\x1b[200~';
  const end = '\x1b[201~';
  let from = 0;
  for (;;) {
    const open = data.indexOf(start, from);
    if (open < 0) return hasLineBreak(data, from);
    if (hasLineBreak(data, from, open)) return true;
    const close = data.indexOf(end, open + start.length);
    if (close < 0) return false;
    from = close + end.length;
  }
}

function hasLineBreak(data: string, from: number, to: number = data.length): boolean {
  for (let index = from; index < to; index += 1) {
    const char = data[index];
    if (char === '\r' || char === '\n') return true;
  }
  return false;
}

/** `\d+;\d+` — the two coordinates of a cursor-position report. */
function isTwoDigitParts(value: string): boolean {
  const parts = value.split(';');
  return parts.length === 2 && isDigits(parts[0]!) && isDigits(parts[1]!);
}

/** One or more `\d+` groups separated by `;`. */
function isDigitParts(value: string): boolean {
  return value.split(';').every(isDigits);
}
