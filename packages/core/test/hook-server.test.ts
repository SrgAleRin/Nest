import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  normalizeCopilotHookEvent,
  startHookServer,
  type HarnessHookDispatch,
  type HookServer,
} from '../src/harness/hookServer.js';

interface CallOptions {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
}

interface CallResult {
  status: number;
  text: string;
}

const servers: HookServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function track(server: HookServer): HookServer {
  servers.push(server);
  return server;
}

function authHeaders(server: HookServer, sessionId = 'session-1'): Record<string, string> {
  return {
    'x-nest-hook-token': server.token,
    'x-nest-session-id': sessionId,
    'content-type': 'application/json',
  };
}

async function call(
  server: HookServer,
  path: string,
  options: CallOptions = {},
): Promise<CallResult> {
  const method = options.method ?? 'POST';
  const response = await fetch(`${server.endpoint}${path}`, {
    method,
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  return { status: response.status, text: await response.text() };
}

async function postEvent(
  server: HookServer,
  event: string,
  body: Record<string, unknown>,
): Promise<CallResult> {
  return call(server, `/hook/copilot/${event}`, {
    headers: authHeaders(server),
    body: JSON.stringify(body),
  });
}

describe('startHookServer binding', () => {
  it('binds an ephemeral loopback port with a random token', async () => {
    const server = track(await startHookServer({ onHook: () => undefined }));
    const other = track(await startHookServer({ onHook: () => undefined }));
    expect(server.port).toBeGreaterThan(0);
    expect(server.endpoint).toBe(`http://127.0.0.1:${server.port}`);
    expect(server.token).toMatch(/^[0-9a-f]{64}$/);
    expect(other.port).not.toBe(server.port);
    expect(other.token).not.toBe(server.token);
  });
});

describe('startHookServer request guards', () => {
  it('rejects non-POST methods with 405', async () => {
    const server = track(await startHookServer({ onHook: () => undefined }));
    const result = await call(server, '/hook/copilot/agentStop', {
      method: 'GET',
      headers: authHeaders(server),
    });
    expect(result.status).toBe(405);
    expect(result.text).toBe('{}');
  });

  it('returns 404 for unknown paths', async () => {
    const server = track(await startHookServer({ onHook: () => undefined }));
    for (const path of ['/nope', '/hook', '/hook/copilot/agentStop/extra']) {
      const result = await call(server, path, {
        headers: authHeaders(server),
        body: '{}',
      });
      expect(result.status, path).toBe(404);
      expect(result.text).toBe('{}');
    }
  });

  it('returns 404 for an unsupported harness', async () => {
    const server = track(await startHookServer({ onHook: () => undefined }));
    const result = await call(server, '/hook/codex/agentStop', {
      headers: authHeaders(server),
      body: '{}',
    });
    expect(result.status).toBe(404);
  });

  it('rejects a missing or wrong token with 401', async () => {
    const server = track(await startHookServer({ onHook: () => undefined }));
    const missing = await call(server, '/hook/copilot/agentStop', {
      headers: { 'x-nest-session-id': 'session-1' },
      body: '{}',
    });
    expect(missing.status).toBe(401);

    const wrongLength = await call(server, '/hook/copilot/agentStop', {
      headers: { 'x-nest-hook-token': 'short', 'x-nest-session-id': 'session-1' },
      body: '{}',
    });
    expect(wrongLength.status).toBe(401);

    const wrongSameLength = await call(server, '/hook/copilot/agentStop', {
      headers: {
        'x-nest-hook-token': 'f'.repeat(64),
        'x-nest-session-id': 'session-1',
      },
      body: '{}',
    });
    expect(wrongSameLength.status).toBe(401);
  });

  it('requires a non-empty session id header', async () => {
    const server = track(await startHookServer({ onHook: () => undefined }));
    const noSession = await call(server, '/hook/copilot/agentStop', {
      headers: { 'x-nest-hook-token': server.token },
      body: '{}',
    });
    expect(noSession.status).toBe(400);

    const blankSession = await call(server, '/hook/copilot/agentStop', {
      headers: { 'x-nest-hook-token': server.token, 'x-nest-session-id': '   ' },
      body: '{}',
    });
    expect(blankSession.status).toBe(400);
  });

  it('rejects an oversized body with 413', async () => {
    const dispatches: HarnessHookDispatch[] = [];
    const server = track(
      await startHookServer({ onHook: (dispatch) => dispatches.push(dispatch), maxBodyBytes: 256 }),
    );
    const result = await postEvent(server, 'notification', {
      notification_type: 'permission_prompt',
      message: 'x'.repeat(4096),
    });
    expect(result.status).toBe(413);
    expect(result.text).toBe('{}');
    expect(dispatches).toHaveLength(0);
  });

  it('rejects invalid JSON with 400', async () => {
    const server = track(await startHookServer({ onHook: () => undefined }));
    const broken = await call(server, '/hook/copilot/agentStop', {
      headers: authHeaders(server),
      body: '{"event":',
    });
    expect(broken.status).toBe(400);
    expect(broken.text).toBe('{}');

    const notAnObject = await call(server, '/hook/copilot/agentStop', {
      headers: authHeaders(server),
      body: '[1,2]',
    });
    expect(notAnObject.status).toBe(400);
  });
});

describe('startHookServer copilot normalization', () => {
  it('emits attention for permissionRequest with the tool name', async () => {
    const dispatches: HarnessHookDispatch[] = [];
    const server = track(await startHookServer({ onHook: (d) => dispatches.push(d) }));
    const result = await postEvent(server, 'permissionRequest', { toolName: 'shell' });
    expect(result.status).toBe(200);
    expect(result.text).toBe('{}');
    expect(dispatches).toEqual([
      {
        sessionId: 'session-1',
        harnessId: 'copilot',
        kind: 'attention',
        rawEvent: 'permissionRequest',
        detail: 'shell',
      },
    ]);
  });

  it('emits attention for permission_prompt and elicitation_dialog notifications', async () => {
    const dispatches: HarnessHookDispatch[] = [];
    const server = track(await startHookServer({ onHook: (d) => dispatches.push(d) }));

    await postEvent(server, 'notification', {
      notification_type: 'permission_prompt',
      message: 'Allow the agent to write?',
    });
    await postEvent(server, 'notification', { notification_type: 'elicitation_dialog' });

    expect(dispatches).toEqual([
      {
        sessionId: 'session-1',
        harnessId: 'copilot',
        kind: 'attention',
        rawEvent: 'notification',
        detail: 'Allow the agent to write?',
      },
      {
        sessionId: 'session-1',
        harnessId: 'copilot',
        kind: 'attention',
        rawEvent: 'notification',
      },
    ]);
  });

  it('ignores harmless notifications', async () => {
    const dispatches: HarnessHookDispatch[] = [];
    const server = track(await startHookServer({ onHook: (d) => dispatches.push(d) }));

    const authSuccess = await postEvent(server, 'notification', {
      notification_type: 'auth_success',
      message: 'Logged in',
    });
    const typingOnly = await postEvent(server, 'notification', { message: 'no type' });

    expect(authSuccess.status).toBe(200);
    expect(authSuccess.text).toBe('{}');
    expect(typingOnly.status).toBe(200);
    expect(dispatches).toHaveLength(0);
  });

  it('maps status events to busy, ready, idle and clear_attention', async () => {
    const dispatches: HarnessHookDispatch[] = [];
    const server = track(await startHookServer({ onHook: (d) => dispatches.push(d) }));

    await postEvent(server, 'userPromptSubmitted', {});
    await postEvent(server, 'agentStop', {});
    await postEvent(server, 'sessionStart', {});
    await postEvent(server, 'sessionEnd', {});

    expect(dispatches).toEqual([
      {
        sessionId: 'session-1',
        harnessId: 'copilot',
        kind: 'busy',
        rawEvent: 'userPromptSubmitted',
      },
      { sessionId: 'session-1', harnessId: 'copilot', kind: 'ready', rawEvent: 'agentStop' },
      {
        sessionId: 'session-1',
        harnessId: 'copilot',
        kind: 'clear_attention',
        rawEvent: 'sessionStart',
      },
      { sessionId: 'session-1', harnessId: 'copilot', kind: 'idle', rawEvent: 'sessionEnd' },
    ]);
  });

  it('accepts unknown events and empty bodies without a dispatch', async () => {
    const dispatches: HarnessHookDispatch[] = [];
    const server = track(await startHookServer({ onHook: (d) => dispatches.push(d) }));

    const unknown = await postEvent(server, 'someFutureEvent', { anything: true });
    const empty = await call(server, '/hook/copilot/someFutureEvent', {
      headers: authHeaders(server),
    });
    const queryEvent = await call(server, '/hook/copilot?event=agentStop', {
      headers: authHeaders(server),
    });
    const bodyEvent = await call(server, '/hook/copilot', {
      headers: authHeaders(server),
      body: JSON.stringify({ event: 'sessionStart' }),
    });

    expect(unknown.status).toBe(200);
    expect(unknown.text).toBe('{}');
    expect(empty.status).toBe(200);
    expect(queryEvent.status).toBe(200);
    expect(bodyEvent.status).toBe(200);
    expect(dispatches).toEqual([
      { sessionId: 'session-1', harnessId: 'copilot', kind: 'ready', rawEvent: 'agentStop' },
      {
        sessionId: 'session-1',
        harnessId: 'copilot',
        kind: 'clear_attention',
        rawEvent: 'sessionStart',
      },
    ]);
  });
});

describe('normalizeCopilotHookEvent', () => {
  it('returns null for unknown events and typeless notifications', () => {
    expect(normalizeCopilotHookEvent('mystery', {}, 's')).toBeNull();
    expect(normalizeCopilotHookEvent('notification', { notification_type: 42 }, 's')).toBeNull();
    expect(
      normalizeCopilotHookEvent('notification', { notification_type: 'auth_success' }, 's'),
    ).toBeNull();
  });

  it('keeps detail out when the payload has no matching string', () => {
    expect(normalizeCopilotHookEvent('permissionRequest', { toolName: 7 }, 's')).toEqual({
      sessionId: 's',
      harnessId: 'copilot',
      kind: 'attention',
      rawEvent: 'permissionRequest',
    });
    expect(
      normalizeCopilotHookEvent('notification', { notification_type: 'permission_prompt' }, 's'),
    ).toEqual({
      sessionId: 's',
      harnessId: 'copilot',
      kind: 'attention',
      rawEvent: 'notification',
    });
  });
});

describe('close', () => {
  it('shuts down cleanly after keep-alive requests', async () => {
    const server = await startHookServer({ onHook: () => undefined });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

    const request = (): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: server.port,
            path: '/hook/copilot/agentStop',
            method: 'POST',
            agent,
            headers: { ...authHeaders(server), 'content-length': '2' },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end('{}');
      });

    await expect(request()).resolves.toBe(200);
    await expect(request()).resolves.toBe(200);

    const outcome = await Promise.race([
      server.close().then(() => 'closed' as const),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5000)),
    ]);
    agent.destroy();
    expect(outcome).toBe('closed');
  });
});
