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
import { ProjectService } from '../src/services/projects.js';
import {
  SessionService,
  type CopilotHookContext,
  type PtyProcess,
} from '../src/services/sessions.js';
import { TaskService } from '../src/services/tasks.js';

/** In-process PTY: the test decides when output arrives. */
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
}

interface SpawnRecord {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

/**
 * A registry whose `claude` and `copilot` profiles are always "available": the
 * real probe shells out to `--version`, which CI need not have installed. The
 * PTY is stubbed anyway, so the command name only has to reach the spawn record.
 */
class TestHarnessRegistry extends HarnessRegistry {
  override get(id: string, options: { allowDisabled?: boolean } = {}): HarnessProfile {
    if (id === 'claude') {
      return {
        id: 'claude',
        label: 'Claude Code',
        description: 'Claude Code',
        command: 'claude',
        args: [],
        resumeArgs: ['--continue'],
        available: true,
        source: 'builtin',
      };
    }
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
  events: NestEvent[];
  ptys: FakePty[];
  spawns: SpawnRecord[];
  taskId: string;
  hookServer: HookServer;
  settingsPath: string;
}

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function createFixture(): Promise<Fixture> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nest-claude-hooks-'));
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
  const copilotContext: CopilotHookContext = {
    pluginDir: path.join(root, 'hooks', 'copilot'),
    endpoint: hookServer.endpoint,
    token: hookServer.token,
  };
  const claudeContext: CopilotHookContext = {
    pluginDir: path.join(root, 'hooks', 'claude'),
    endpoint: hookServer.endpoint,
    token: hookServer.token,
  };
  sessions = new SessionService(db, tasks, harnesses, discovery, (event) => events.push(event), {
    snapshotIntervalMs: 0,
    pasteSubmitDelayMs: 0,
    getCopilotHookContext: () => copilotContext,
    getClaudeHookContext: () => claudeContext,
    spawnPty: (command, args, cwd, input) => {
      spawns.push({ command, args, cwd, env: input.env });
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    },
  });

  const fixture: Fixture = {
    root,
    db,
    sessions,
    events,
    ptys,
    spawns,
    taskId,
    hookServer,
    settingsPath: path.join(claudeContext.pluginDir, 'settings.json'),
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

/** Posts one Claude Code hook event and waits for its dispatch to be handled. */
async function postHook(
  fixture: Fixture,
  event: string,
  sessionId: string,
  body: Record<string, unknown> = {},
): Promise<void> {
  const response = await fetch(`${fixture.hookServer.endpoint}/hook/claude/${event}`, {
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

const status = (fixture: Fixture, id: string): string => fixture.sessions.get(id).status;

function attentionEvents(fixture: Fixture, sessionId: string): NestEvent[] {
  return fixture.events.filter(
    (event) => event.type === 'session:attention' && event.sessionId === sessionId,
  );
}

describe('Claude Code hook spawn wiring', () => {
  it('passes the settings flag and writes the settings file', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'claude',
    });

    const spawn = fixture.spawns[0]!;
    expect(spawn.args).toEqual(['--settings', fixture.settingsPath]);
    expect(spawn.env['NEST_HOOK_TOKEN']).toBe(fixture.hookServer.token);
    expect(spawn.env['NEST_SESSION_ID']).toBe(session.id);

    const document = JSON.parse(readFileSync(fixture.settingsPath, 'utf8')) as {
      hooks: Record<string, Array<{ hooks: unknown[] }>>;
    };
    const events = [
      'UserPromptSubmit',
      'PreToolUse',
      'PermissionRequest',
      'PostToolUse',
      'Notification',
      'Stop',
      'StopFailure',
      'Interrupt',
    ];
    expect(Object.keys(document.hooks)).toEqual(events);
    for (const event of events) {
      expect(document.hooks[event]).toEqual([
        {
          hooks: [
            {
              type: 'http',
              url: `${fixture.hookServer.endpoint}/hook/claude/${event}`,
              headers: {
                'x-nest-hook-token': '$NEST_HOOK_TOKEN',
                'x-nest-session-id': '$NEST_SESSION_ID',
              },
              allowedEnvVars: ['NEST_HOOK_TOKEN', 'NEST_SESSION_ID'],
              timeout: 2,
            },
          ],
        },
      ]);
    }
  });

  it('leaves other harnesses without the settings flag', async () => {
    const fixture = await createFixture();
    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'fake' });
    await fixture.sessions.start({ taskId: fixture.taskId, harnessId: 'copilot' });

    for (const spawn of fixture.spawns) {
      expect(spawn.args).not.toContain('--settings');
    }
  });
});

describe('Claude Code hook-driven session status', () => {
  it('maps Claude Code hook events to session statuses', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'claude',
    });

    await postHook(fixture, 'UserPromptSubmit', session.id);
    expect(status(fixture, session.id)).toBe('running');

    await postHook(fixture, 'PreToolUse', session.id, { tool_name: 'Bash' });
    expect(status(fixture, session.id)).toBe('running');

    await postHook(fixture, 'PermissionRequest', session.id, { tool_name: 'Bash' });
    expect(status(fixture, session.id)).toBe('needs_input');
    expect(attentionEvents(fixture, session.id)).toEqual([
      { type: 'session:attention', sessionId: session.id },
    ]);

    await postHook(fixture, 'PostToolUse', session.id);
    expect(status(fixture, session.id)).toBe('running');

    await postHook(fixture, 'PreToolUse', session.id, { tool_name: 'AskUserQuestion' });
    expect(status(fixture, session.id)).toBe('needs_input');

    await postHook(fixture, 'PostToolUse', session.id);
    expect(status(fixture, session.id)).toBe('running');

    await postHook(fixture, 'Stop', session.id);
    expect(status(fixture, session.id)).toBe('idle');

    await postHook(fixture, 'UserPromptSubmit', session.id);
    expect(status(fixture, session.id)).toBe('running');

    await postHook(fixture, 'StopFailure', session.id);
    expect(status(fixture, session.id)).toBe('idle');

    await postHook(fixture, 'UserPromptSubmit', session.id);
    expect(status(fixture, session.id)).toBe('running');

    await postHook(fixture, 'Interrupt', session.id);
    expect(status(fixture, session.id)).toBe('idle');
  });

  it('treats a permission notification as a wait and ignores the other notification types', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'claude',
    });

    await postHook(fixture, 'Notification', session.id, {
      notification_type: 'permission_prompt',
    });
    expect(status(fixture, session.id)).toBe('needs_input');

    await postHook(fixture, 'UserPromptSubmit', session.id);
    expect(status(fixture, session.id)).toBe('running');

    await postHook(fixture, 'Notification', session.id, { notification_type: 'idle_prompt' });
    await postHook(fixture, 'Notification', session.id, { notification_type: 'agent_completed' });
    expect(status(fixture, session.id)).toBe('running');
  });

  it('ignores an event Claude Code sends that Nest does not use', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'claude',
    });

    await postHook(fixture, 'UserPromptSubmit', session.id);
    expect(status(fixture, session.id)).toBe('running');

    await postHook(fixture, 'SubagentStop', session.id);
    expect(status(fixture, session.id)).toBe('running');
  });

  it('keeps a hook idle through the frames that follow', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'claude',
    });
    const pty = fixture.ptys[0]!;

    await postHook(fixture, 'Stop', session.id);
    expect(status(fixture, session.id)).toBe('idle');

    const timer = setInterval(() => pty.emit('frame'), 20);
    try {
      await sleep(500);
      expect(status(fixture, session.id)).toBe('idle');
    } finally {
      clearInterval(timer);
    }
  });

  it('watches for a new conversation only after a submitted prompt', async () => {
    const fixture = await createFixture();
    const session = await fixture.sessions.start({
      taskId: fixture.taskId,
      harnessId: 'claude',
    });
    const discoveryState = (sessionId: string): { watchNewConversation: boolean } | null =>
      (
        fixture.sessions as unknown as {
          runtimes: Map<string, { discovery: { watchNewConversation: boolean } | null }>;
        }
      ).runtimes.get(sessionId)?.discovery ?? null;

    expect(discoveryState(session.id)?.watchNewConversation).toBe(false);

    await postHook(fixture, 'PreToolUse', session.id, { tool_name: 'Bash' });
    await postHook(fixture, 'PostToolUse', session.id);
    expect(discoveryState(session.id)?.watchNewConversation).toBe(false);

    await postHook(fixture, 'UserPromptSubmit', session.id);
    expect(discoveryState(session.id)?.watchNewConversation).toBe(true);
  });
});
