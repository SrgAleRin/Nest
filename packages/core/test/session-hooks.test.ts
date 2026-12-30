import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { newId, nowIso, type HarnessProfile, type NestEvent } from '@nest/shared';
import { migrate, openDatabase, type Db } from '../src/db/database.js';
import { HarnessDiscovery } from '../src/harness/discovery.js';
import { startHookServer, type HookServer } from '../src/harness/hookServer.js';
import { HarnessRegistry } from '../src/harness/registry.js';
import { CommentsService } from '../src/services/comments.js';
import type { GitService } from '../src/services/git.js';
import { ProjectService } from '../src/services/projects.js';
import { SettingsService } from '../src/services/settings.js';
import {
  SessionService,
  isTerminalProtocolReply,
  type CopilotHookContext,
  type PtyProcess,
  type SessionServiceOptions,
} from '../src/services/sessions.js';
import { TaskService } from '../src/services/tasks.js';

/** In-process PTY: tests decide when output arrives and when the process exits. */
class FakePty implements PtyProcess {
  readonly written: string[] = [];
  killed = false;
  private dataListeners: Array<(data: string) => void> = [];
  private exitListeners: Array<(event: { exitCode: number }) => void> = [];

  onData(listener: (data: string) => void): void {
    this.dataListeners.push(listener);
  }

  onExit(listener: (event: { exitCode: number }) => void): void {
    this.exitListeners.push(listener);
  }

  write(data: string): void {
    this.written.push(data);
  }

  resize(): void {}

  kill(): void {
    this.killed = true;
  }

  emit(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }

  exit(exitCode = 0): void {
    for (const listener of this.exitListeners) listener({ exitCode });
  }
}

interface SpawnRecord {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

/**
 * A registry whose `copilot` profile is always "available": the real probe
 * shells out to `copilot --version`, which CI need not have installed. The PTY
 * is stubbed anyway, so the command name only has to reach the spawn record.
 */
class TestHarnessRegistry extends HarnessRegistry {
  override get(id: string, options: { allowDisabled?: boolean } = {}): HarnessProfile {
    if (id === 'copilot') {
      return {
        id: 'copilot',
        label: 'GitHub Copilot CLI',
        description: 'GitHub Copilot CLI',
        command: 'copilot',
        args: [],
        resumeArgs: ['--continue'],
        available: true,
        source: 'builtin',
      };
    }
    return super.get(id, options);
  }
}

interface Fixture {
  root: string;
  db: Db;
  sessions: SessionService;
  settings: SettingsService;
  comments: CommentsService;
  events: NestEvent[];
  ptys: FakePty[];
  spawns: SpawnRecord[];
  taskId: string;
  pluginDir: string;
  hookServer: HookServer;
}

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

const cleanup: Array<() => void> = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  delete process.env.NEST_AUTO_RESUME;
});

async function createFixture(options: { sessions?: SessionServiceOptions } = {}): Promise<Fixture> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-session-hooks-'));
  const db = openDatabase(path.join(root, 'nest.db'));
  migrate(db);

  const workspace = path.join(root, 'repo');
  mkdirSync(workspace, { recursive: true });

  const projectId = newId();
  const taskId = newId();
  const timestamp = nowIso();
  db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
    projectId,
    'repo',
    workspace,
    timestamp,
  );
  db.prepare(
    `INSERT INTO tasks (id, project_id, kind, slug, title, branch, workspace_path, status, created_at, updated_at)
     VALUES (?, ?, 'checkout', '@main', 'repo', 'main', ?, 'active', ?, ?)`,
  ).run(taskId, projectId, workspace, timestamp, timestamp);

  const pluginDir = path.join(root, 'hooks', 'copilot');
  const events: NestEvent[] = [];
  const ptys: FakePty[] = [];
  const spawns: SpawnRecord[] = [];
  let sessions: SessionService | null = null;

  const hookServer = await startHookServer({
    onHook: (dispatch) => sessions?.handleHookEvent(dispatch),
  });

  const projects = new ProjectService(db);
  const tasks = new TaskService(db, projects, path.join(root, 'worktrees'));
  const harnesses = new TestHarnessRegistry({ fakeHarnessScript });
  const discovery = new HarnessDiscovery({
    homeDir: root,
    env: {},
    run: async () => '',
  });
  const hookContext: CopilotHookContext = {
    pluginDir,
    endpoint: hookServer.endpoint,
    token: hookServer.token,
  };
  const settings = new SettingsService(db);
  sessions = new SessionService(db, tasks, harnesses, discovery, (event) => events.push(event), {
    snapshotIntervalMs: 0,
    pasteSubmitDelayMs: 0,
    getCopilotHookContext: () => hookContext,
    getHarnessEnv: (harnessId) => settings.get().harnessEnv[harnessId] ?? '',
    ...options.sessions,
    spawnPty: (command, args, cwd, input) => {
      spawns.push({ command, args, cwd, env: input.env });
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    },
  });

  // `send` never touches Git; the stub keeps the fixture to one database and no
  // repository on disk.
  const comments = new CommentsService(db, tasks, sessions, {} as unknown as GitService);

  const fixture: Fixture = {
    root,
    db,
    sessions,
    settings,
    comments,
    events,
    ptys,
    spawns,
    taskId,
    pluginDir,
    hookServer,
  };
  cleanup.push(async () => {
    try {
      sessions?.shutdownAll();
    } catch {
      // the database may already be closed
    }
    await hookServer.close().catch(() => {});
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(root, { recursive: true, force: true });
  });
  return fixture;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Posts one Copilot hook event and waits for its dispatch to be handled. */
async function postHook(
  fixture: Fixture,
  event: string,
  sessionId: string,
  body: Record<string, unknown> = {},
): Promise<void> {
  const response = await fetch(`${fixture.hookServer.endpoint}/hook/copilot/${event}`, {
    method: 'POST',
    headers: {
      'x-nest-hook-token': fixture.hookServer.token,
      'x-nest-session-id': sessionId,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  await response.text();
}

function attentionEvents(fixture: Fixture, sessionId: string): NestEvent[] {
  return fixture.events.filter(
    (event) => event.type === 'session:attention' && event.sessionId === sessionId,
  );
}

function lastStatus(fixture: Fixture): string | undefined {
  const statuses = fixture.events.filter(
    (event): event is Extract<NestEvent, { type: 'session:status' }> =>
      event.type === 'session:status',
  );
  return statuses.at(-1)?.session.status;
}

describe('copilot hook spawn wiring', () => {
  it('passes the plugin flags and env to Copilot and writes the plugin files', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'copilot',
    });

    const spawn = fixture.spawns[0]!;
    expect(spawn.args).toEqual(['--plugin-dir', fixture.pluginDir]);
    expect(spawn.env['COPILOT_HOOK_ALLOW_LOCALHOST']).toBe('1');
    expect(spawn.env['NEST_HOOK_TOKEN']).toBe(fixture.hookServer.token);
    expect(spawn.env['NEST_SESSION_ID']).toBe(session.id);

    const manifest = JSON.parse(
      readFileSync(path.join(fixture.pluginDir, 'plugin.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(manifest['name']).toBe('nest-attention-hooks');
    const hooks = JSON.parse(
      readFileSync(path.join(fixture.pluginDir, 'hooks', 'hooks.json'), 'utf8'),
    ) as { hooks: Record<string, unknown> };
    expect(Object.keys(hooks.hooks)).toContain('permissionRequest');
  });

  it('leaves non-copilot harnesses without the plugin flags', async () => {
    const fixture = await createFixture();
    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'shell' });

    for (const spawn of fixture.spawns) {
      expect(spawn.args).not.toContain('--plugin-dir');
      expect(spawn.env['NEST_HOOK_TOKEN']).toBeUndefined();
    }
  });

  it('lets a settings line override the hook token while the rest is still filled', async () => {
    const fixture = await createFixture();
    fixture.settings.update({ harnessEnv: { copilot: 'NEST_HOOK_TOKEN=from-settings' } });
    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'copilot' });

    const spawn = fixture.spawns[0]!;
    expect(spawn.env['NEST_HOOK_TOKEN']).toBe('from-settings');
    expect(spawn.env['COPILOT_HOOK_ALLOW_LOCALHOST']).toBe('1');
  });

  it.skipIf(process.platform !== 'win32')(
    'writes a lowercase hook token setting under one spelling on Windows',
    async () => {
      const fixture = await createFixture();
      fixture.settings.update({ harnessEnv: { copilot: 'nest_hook_token=from-settings' } });
      await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'copilot' });

      const spawn = fixture.spawns[0]!;
      expect(
        Object.keys(spawn.env).filter((key) => key.toLowerCase() === 'nest_hook_token'),
      ).toEqual(['nest_hook_token']);
      expect(spawn.env['nest_hook_token']).toBe('from-settings');
    },
  );
});

describe('hook-driven session status', () => {
  it('turns a permission request into needs_input and an attention event', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'copilot',
    });

    await postHook(fixture, 'permissionRequest', session.id, { toolName: 'bash' });

    expect(fixture.sessions.get(session.id).status).toBe('needs_input');
    expect(lastStatus(fixture)).toBe('needs_input');
    expect(attentionEvents(fixture, session.id)).toEqual([
      { type: 'session:attention', sessionId: session.id },
    ]);
  });

  it('maps attention notifications but ignores auth_success', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'copilot',
    });

    await postHook(fixture, 'notification', session.id, { notification_type: 'permission_prompt' });
    expect(fixture.sessions.get(session.id).status).toBe('needs_input');

    await postHook(fixture, 'userPromptSubmitted', session.id);
    expect(fixture.sessions.get(session.id).status).toBe('running');

    await postHook(fixture, 'notification', session.id, {
      notification_type: 'elicitation_dialog',
    });
    expect(fixture.sessions.get(session.id).status).toBe('needs_input');
    const attention = attentionEvents(fixture, session.id).length;

    await postHook(fixture, 'userPromptSubmitted', session.id);
    await postHook(fixture, 'notification', session.id, { notification_type: 'auth_success' });
    expect(fixture.sessions.get(session.id).status).toBe('running');
    expect(attentionEvents(fixture, session.id)).toHaveLength(attention);
  });

  it('keeps needs_input through passive PTY output', async () => {
    const fixture = await createFixture({ sessions: { idleAfterMs: 100 } });
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'copilot',
    });
    const pty = fixture.ptys[0]!;

    await postHook(fixture, 'permissionRequest', session.id);
    expect(fixture.sessions.get(session.id).status).toBe('needs_input');

    // A frame right after the hook must not reset the status.
    pty.emit('spinner frame');
    expect(fixture.sessions.get(session.id).status).toBe('needs_input');

    // And the idle timer must not overwrite it with `idle` either.
    await sleep(300);
    expect(fixture.sessions.get(session.id).status).toBe('needs_input');
  });

  it('clears needs_input when the user writes or asks the agent', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'copilot',
    });

    await postHook(fixture, 'permissionRequest', session.id);
    fixture.sessions.write(session.id, '\r');
    expect(fixture.sessions.get(session.id).status).toBe('running');

    await postHook(fixture, 'permissionRequest', session.id);
    expect(fixture.sessions.get(session.id).status).toBe('needs_input');
    await fixture.sessions.askAgent({
      taskId: fixture.taskId,
      sessionId: session.id,
      prompt: 'continue',
    });
    expect(fixture.sessions.get(session.id).status).toBe('running');
  });

  it('drives busy and idle transitions from lifecycle hooks', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'copilot',
    });

    await postHook(fixture, 'permissionRequest', session.id);
    expect(fixture.sessions.get(session.id).status).toBe('needs_input');
    await postHook(fixture, 'userPromptSubmitted', session.id);
    expect(fixture.sessions.get(session.id).status).toBe('running');

    await postHook(fixture, 'agentStop', session.id);
    expect(fixture.sessions.get(session.id).status).toBe('idle');

    await postHook(fixture, 'userPromptSubmitted', session.id);
    expect(fixture.sessions.get(session.id).status).toBe('running');

    await postHook(fixture, 'permissionRequest', session.id);
    await postHook(fixture, 'agentStop', session.id);
    expect(fixture.sessions.get(session.id).status).toBe('idle');
  });
});

describe('recoverStale with needs_input', () => {
  it('recovers a needs_input row to exited and marks it resumable', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'copilot',
    });
    fixture.db.prepare("UPDATE sessions SET status = 'needs_input' WHERE id = ?").run(session.id);

    fixture.sessions.recoverStale();

    const row = fixture.db
      .prepare('SELECT status, resume_on_start FROM sessions WHERE id = ?')
      .get(session.id) as { status: string; resume_on_start: number };
    expect(row.status).toBe('exited');
    expect(row.resume_on_start).toBe(1);
  });

  it('leaves a stopped needs_input row non-resumable', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'copilot',
    });
    fixture.db
      .prepare("UPDATE sessions SET status = 'needs_input', stop_requested = 1 WHERE id = ?")
      .run(session.id);

    fixture.sessions.recoverStale();

    const row = fixture.db
      .prepare('SELECT status, resume_on_start FROM sessions WHERE id = ?')
      .get(session.id) as { status: string; resume_on_start: number };
    expect(row.status).toBe('exited');
    expect(row.resume_on_start).toBe(0);
  });
});

describe('live status acceptance', () => {
  it('lets askAgent and CommentsService.send reach a needs_input session', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'copilot',
    });
    await postHook(fixture, 'permissionRequest', session.id);
    expect(fixture.sessions.get(session.id).status).toBe('needs_input');

    await fixture.sessions.askAgent({
      taskId: fixture.taskId,
      sessionId: session.id,
      prompt: 'continue please',
    });
    expect(fixture.sessions.get(session.id).status).toBe('running');

    await postHook(fixture, 'permissionRequest', session.id);
    const commentId = newId();
    const timestamp = nowIso();
    fixture.db
      .prepare(
        `INSERT INTO review_comments
           (id, task_id, file_path, line, end_line, anchor_text, side, body, status,
            anchor_mode, anchor_base, anchor_staged, created_at, updated_at)
         VALUES (?, ?, 'src/notes.txt', 1, NULL, NULL, 'new', 'Please fix', 'open',
            'new', NULL, 0, ?, ?)`,
      )
      .run(commentId, fixture.taskId, timestamp, timestamp);

    const result = fixture.comments.send(commentId, session.id);
    expect(result.sent).toBe(true);
  });

  it('ignores hook events for unknown or stopped sessions', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'copilot',
    });

    // Unknown session id: accepted by the server, ignored by the service.
    await postHook(fixture, 'permissionRequest', 'does-not-exist');
    expect(attentionEvents(fixture, 'does-not-exist')).toEqual([]);

    fixture.sessions.stop(session.id);
    await postHook(fixture, 'permissionRequest', session.id);
    expect(attentionEvents(fixture, session.id)).toEqual([]);
  });
});

describe('terminal protocol replies vs user input', () => {
  const replies = [
    '\x1b[I',
    '\x1b[O',
    '\x1b[?1;2c',
    '\x1b[12;34R',
    '\x1b[?2004;1$y',
    '\x1b]11;rgb:0000/0000/0000\x1b\\',
  ];

  it('classifies protocol replies as not user input', () => {
    for (const data of replies) expect(isTerminalProtocolReply(data)).toBe(true);
    for (const data of [
      '\r',
      'y',
      '1',
      '\x1b',
      '\x1b[A',
      '\x1b[B',
      '\x1b[200~hello\x1b[201~',
      '\x03',
    ]) {
      expect(isTerminalProtocolReply(data)).toBe(false);
    }
  });

  it.each(replies)('keeps needs_input on reply %j but still writes to the pty', async (data) => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'copilot',
    });
    const pty = fixture.ptys[0]!;

    await postHook(fixture, 'permissionRequest', session.id);
    expect(fixture.sessions.get(session.id).status).toBe('needs_input');

    fixture.sessions.write(session.id, data);
    expect(fixture.sessions.get(session.id).status).toBe('needs_input');
    expect(pty.written).toContain(data);
  });

  it.each(['\r', '1', '\x1b', '\x1b[B', '\x03'])(
    'clears needs_input on real keystroke %j',
    async (data) => {
      const fixture = await createFixture();
      const session = await fixture.sessions.start({
        taskId: fixture.taskId,
        harnessId: 'copilot',
      });
      const pty = fixture.ptys[0]!;

      await postHook(fixture, 'permissionRequest', session.id);
      expect(fixture.sessions.get(session.id).status).toBe('needs_input');

      fixture.sessions.write(session.id, data);
      expect(fixture.sessions.get(session.id).status).toBe('running');
      expect(pty.written).toContain(data);
    },
  );
});
