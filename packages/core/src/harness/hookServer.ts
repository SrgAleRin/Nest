import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * What a harness hook tells Nest about a session. `ready` is a completed turn
 * (a normal stop), `idle` any other release of the turn (session end, abort,
 * failure).
 */
export type HarnessHookEventKind = 'attention' | 'busy' | 'ready' | 'idle' | 'clear_attention';

/** Normalized hook event handed to the main process. */
export interface HarnessHookDispatch {
  sessionId: string;
  harnessId: string;
  kind: HarnessHookEventKind;
  rawEvent: string;
  detail?: string;
}

export interface HookServerOptions {
  onHook: (dispatch: HarnessHookDispatch) => void;
  /** Largest accepted JSON body; defaults to 64 KiB. */
  maxBodyBytes?: number;
}

export interface HookServer {
  readonly port: number;
  readonly token: string;
  readonly endpoint: string;
  close(): Promise<void>;
}

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

/** Copilot CLI hook events Nest understands. Others are accepted and ignored. */
const COPILOT_EVENTS: ReadonlySet<string> = new Set([
  'permissionRequest',
  'notification',
  'userPromptSubmitted',
  'agentStop',
  'sessionStart',
  'sessionEnd',
]);

/** Notification types that actually mean "the agent needs a human". */
const ATTENTION_NOTIFICATIONS: ReadonlySet<string> = new Set([
  'permission_prompt',
  'elicitation_dialog',
]);

/** Hook events that mean the user submitted a prompt, as opposed to a tool call. */
export const PROMPT_SUBMIT_HOOK_EVENTS: ReadonlySet<string> = new Set([
  'userPromptSubmitted', // GitHub Copilot CLI
  'UserPromptSubmit', // Claude Code
]);

/** Claude Code hook events Nest understands. Others are accepted and ignored. */
const CLAUDE_EVENTS: ReadonlySet<string> = new Set([
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'Notification',
  'Stop',
  'StopFailure',
  'Interrupt',
]);

/**
 * Claude Code notification types that mean the agent is waiting for the user.
 * The `idle_prompt`, `auth_success` and `agent_completed` notifications carry
 * nothing Nest acts on.
 */
const CLAUDE_ATTENTION_NOTIFICATIONS: ReadonlySet<string> = new Set([
  'permission_prompt',
  'elicitation_dialog',
  'elicitation_url_dialog',
  'agent_needs_input',
]);

type JsonObject = Record<string, unknown>;

/**
 * Map one Copilot hook event onto a Nest dispatch, or `null` when the event
 * carries nothing actionable (unknown event, harmless notification).
 */
export function normalizeCopilotHookEvent(
  eventName: string,
  payload: JsonObject,
  sessionId: string,
): HarnessHookDispatch | null {
  switch (eventName) {
    case 'permissionRequest': {
      const dispatch: HarnessHookDispatch = {
        sessionId,
        harnessId: 'copilot',
        kind: 'attention',
        rawEvent: eventName,
      };
      if (typeof payload['toolName'] === 'string') dispatch.detail = payload['toolName'];
      return dispatch;
    }
    case 'notification': {
      const notificationType = payload['notification_type'];
      if (typeof notificationType !== 'string') return null;
      if (!ATTENTION_NOTIFICATIONS.has(notificationType)) return null;
      const dispatch: HarnessHookDispatch = {
        sessionId,
        harnessId: 'copilot',
        kind: 'attention',
        rawEvent: eventName,
      };
      if (typeof payload['message'] === 'string') dispatch.detail = payload['message'];
      return dispatch;
    }
    case 'userPromptSubmitted':
      return { sessionId, harnessId: 'copilot', kind: 'busy', rawEvent: eventName };
    case 'agentStop':
      return { sessionId, harnessId: 'copilot', kind: 'ready', rawEvent: eventName };
    case 'sessionStart':
      return { sessionId, harnessId: 'copilot', kind: 'clear_attention', rawEvent: eventName };
    case 'sessionEnd':
      return { sessionId, harnessId: 'copilot', kind: 'idle', rawEvent: eventName };
    default:
      return null;
  }
}

/**
 * Map one Claude Code hook event onto a Nest dispatch, or `null` when the event
 * carries nothing actionable (unknown event, harmless notification).
 */
export function normalizeClaudeHookEvent(
  eventName: string,
  payload: JsonObject,
  sessionId: string,
): HarnessHookDispatch | null {
  switch (eventName) {
    case 'PermissionRequest':
    case 'PreToolUse': {
      // `AskUserQuestion` is the agent itself asking a multiple-choice question,
      // so that tool call is a wait rather than work.
      const asks = eventName === 'PermissionRequest' || payload['tool_name'] === 'AskUserQuestion';
      const dispatch: HarnessHookDispatch = {
        sessionId,
        harnessId: 'claude',
        kind: asks ? 'attention' : 'busy',
        rawEvent: eventName,
      };
      if (typeof payload['tool_name'] === 'string') dispatch.detail = payload['tool_name'];
      return dispatch;
    }
    case 'Notification': {
      const notificationType = payload['notification_type'];
      if (typeof notificationType !== 'string') return null;
      if (!CLAUDE_ATTENTION_NOTIFICATIONS.has(notificationType)) return null;
      return { sessionId, harnessId: 'claude', kind: 'attention', rawEvent: eventName };
    }
    case 'UserPromptSubmit':
    case 'PostToolUse':
      return { sessionId, harnessId: 'claude', kind: 'busy', rawEvent: eventName };
    case 'Stop':
      return { sessionId, harnessId: 'claude', kind: 'ready', rawEvent: eventName };
    case 'StopFailure':
    case 'Interrupt':
      return { sessionId, harnessId: 'claude', kind: 'idle', rawEvent: eventName };
    default:
      return null;
  }
}

/** Constant-time token comparison that never throws on length mismatch. */
function tokenMatches(header: string | undefined, token: string): boolean {
  if (typeof header !== 'string') return false;
  const given = Buffer.from(header, 'utf8');
  const expected = Buffer.from(token, 'utf8');
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

function sendJson(res: ServerResponse, status: number, payload: JsonObject): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/**
 * Read the request body, giving up once it exceeds `maxBytes` (returns `null`).
 * The remainder is drained so the client still sees the response.
 */
function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

/** `/hook/<harnessId>[/<eventName>]` split into its parts, or `null`. */
function parseRoute(url: URL): { harnessId: string; eventName?: string } | null {
  const segments = url.pathname.split('/').filter((segment) => segment.length > 0);
  if (segments.length < 2 || segments.length > 3) return null;
  if (segments[0] !== 'hook') return null;
  const harnessId = segments[1];
  if (harnessId === undefined) return null;
  const eventName = segments[2];
  return eventName === undefined ? { harnessId } : { harnessId, eventName };
}

/** Event name from the path, else the query string, else the JSON body. */
function resolveEventName(
  route: { eventName?: string },
  url: URL,
  body: JsonObject,
): string | null {
  if (route.eventName !== undefined) return route.eventName;
  const fromQuery = url.searchParams.get('event') ?? url.searchParams.get('eventName');
  if (fromQuery !== null && fromQuery.trim().length > 0) return fromQuery.trim();
  for (const key of ['event', 'eventName'] as const) {
    const value = body[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

export async function startHookServer(options: HookServerOptions): Promise<HookServer> {
  const token = randomBytes(32).toString('hex');
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, {});
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const route = parseRoute(url);
    if (route === null || (route.harnessId !== 'copilot' && route.harnessId !== 'claude')) {
      sendJson(res, 404, {});
      return;
    }
    if (!tokenMatches(req.headers['x-nest-hook-token'] as string | undefined, token)) {
      sendJson(res, 401, {});
      return;
    }
    const rawSessionId = req.headers['x-nest-session-id'];
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
    if (sessionId.length === 0) {
      sendJson(res, 400, {});
      return;
    }
    const raw = await readBody(req, maxBodyBytes);
    if (raw === null) {
      sendJson(res, 413, {});
      return;
    }
    let payload: JsonObject = {};
    const text = raw.toString('utf8').trim();
    if (text.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        sendJson(res, 400, {});
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        sendJson(res, 400, {});
        return;
      }
      payload = parsed as JsonObject;
    }
    const eventName = resolveEventName(route, url, payload);
    if (eventName === null) {
      sendJson(res, 404, {});
      return;
    }
    if (route.harnessId === 'copilot' && COPILOT_EVENTS.has(eventName)) {
      const dispatch = normalizeCopilotHookEvent(eventName, payload, sessionId);
      if (dispatch !== null) options.onHook(dispatch);
    } else if (route.harnessId === 'claude' && CLAUDE_EVENTS.has(eventName)) {
      const dispatch = normalizeClaudeHookEvent(eventName, payload, sessionId);
      if (dispatch !== null) options.onHook(dispatch);
    }
    sendJson(res, 200, {});
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, {});
      else res.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('hook server did not bind a TCP port');
  }
  const port = address.port;

  return {
    port,
    token,
    endpoint: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        // Keep-alive sockets would otherwise hold the server open.
        server.closeAllConnections?.();
      }),
  };
}
