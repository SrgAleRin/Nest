import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NestEvent, Session, Task } from '@nest/shared';
import { migrate, openDatabase, type Db } from '../src/db/database.js';
import {
  HarnessDiscovery,
  type DiscoveryResult,
  type FindOptions,
} from '../src/harness/discovery.js';
import { HarnessRegistry } from '../src/harness/registry.js';
import { ProjectService } from '../src/services/projects.js';
import { SessionService, type SpawnPty } from '../src/services/sessions.js';
import { TaskService } from '../src/services/tasks.js';
import './gitEnv.js';
import { spawnPipedPty } from './pipedPty.js';

/**
 * Stub harnesses for conversation-identity tests. The scenario lives in the
 * generated script, so each test owns its adapter behaviour:
 *
 * - `print`   — writes its conversation file and prints its id (like a CLI
 *               that announces the session it created);
 * - `silent`  — creates nothing and prints no id;
 * - `delayed` — writes its conversation file 1.2 s after the launch and never
 *               prints the id;
 * - `shared`  — like `print`, but every process reports the same id from
 *               `NEST_TEST_SHARED_ID`, which must never reach two tabs.
 */
type StubMode = 'print' | 'silent' | 'delayed' | 'shared';

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
  delete process.env.NEST_FAKE_SESSION_DIR;
  delete process.env.NEST_TEST_SHARED_ID;
});

interface Fixture {
  root: string;
  repo: string;
  sessionsDir: string;
  db: Db;
  projects: ProjectService;
  tasks: TaskService;
  sessions: SessionService;
  checkout: Task;
  events: NestEvent[];
  stub: string;
}

function stubSource(mode: StubMode): string {
  return `#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MODE = ${JSON.stringify(mode)};
const dir = process.env.NEST_FAKE_SESSION_DIR;
const cwd = process.cwd();
const argv = process.argv.slice(2);
const flag = argv.indexOf('--session-id');
let id = flag >= 0 ? argv[flag + 1] : undefined;
const resumed = id ? 'exact' : argv.includes('--continue') ? 'continue' : 'fresh';
const shared = process.env.NEST_TEST_SHARED_ID;
if (!id) id = MODE === 'shared' && shared ? shared : randomUUID();
const reports = MODE === 'print' || MODE === 'shared';

const write = (text) => process.stdout.write(text);

function record() {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, cwd }), 'utf8');
}

write('stub ready (' + resumed + ')' + (reports ? ' session ' + id : '') + '\\r\\n');
if (reports) record();
if (MODE === 'delayed') setTimeout(() => { record(); write('conversation created\\r\\n'); }, 1200);

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  for (const line of chunk.split(/\\r?\\n/)) {
    if (line.trim() === 'exit') process.exit(0);
    if (line.trim() !== '') write('echo ' + line.trim() + '\\r\\n');
  }
});
`;
}

async function setup(mode: StubMode, spawnPty?: SpawnPty): Promise<Fixture> {
  // realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-identity-')));
  const repo = path.join(root, 'repo');
  const sessionsDir = path.join(root, 'fake-sessions');
  const stub = path.join(root, `stub-${mode}.mjs`);
  mkdirSync(repo, { recursive: true });
  writeFileSync(stub, stubSource(mode), 'utf8');
  writeFileSync(path.join(repo, 'README.md'), '# stub repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], {
    cwd: repo,
    stdio: 'ignore',
    windowsHide: true,
  });

  process.env.NEST_FAKE_SESSION_DIR = sessionsDir;

  const db = openDatabase(path.join(root, 'nest.db'));
  migrate(db);
  const projects = new ProjectService(db);
  const tasks = new TaskService(db, projects, path.join(root, 'worktrees'), () => {});
  const { checkout } = await projects.add(repo);

  const events: NestEvent[] = [];
  const fixture: Fixture = {
    root,
    repo,
    sessionsDir,
    db,
    projects,
    tasks,
    sessions: createSessions(db, tasks, stub, sessionsDir, events, undefined, spawnPty),
    checkout,
    events,
    stub,
  };

  cleanup.push(() => {
    try {
      fixture.sessions.shutdownAll();
    } catch {
      // the database may already be closed
    }
    try {
      db.close();
    } catch {
      // already closed
    }
    try {
      // A stub process that is still exiting holds its working directory on
      // Windows; the retry waits it out, and a tree that stays locked is left to
      // the OS instead of failing a test whose assertions already ran.
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch {
      // The temp tree is reclaimed by the OS.
    }
  });
  return fixture;
}

function createSessions(
  db: Db,
  tasks: TaskService,
  stub: string,
  sessionsDir: string,
  events: NestEvent[],
  discovery?: HarnessDiscovery,
  spawnPty = spawnPipedPty,
): SessionService {
  const harnesses = new HarnessRegistry({ fakeHarnessScript: stub });
  const resolved =
    discovery ??
    new HarnessDiscovery({
      homeDir: path.dirname(sessionsDir),
      env: { NEST_FAKE_SESSION_DIR: sessionsDir },
      run: async () => '[]',
    });
  const sessions = new SessionService(
    db,
    tasks,
    harnesses,
    resolved,
    (event) => events.push(event),
    { spawnPty },
  );
  cleanup.push(() => {
    try {
      sessions.shutdownAll();
    } catch {
      // the database may already be closed
    }
  });
  return sessions;
}

/**
 * A tab whose harness printed a conversation id that another tab already owns.
 * The real stub races the first tab's claim, so the collision is fixed here to
 * test the guard itself rather than the order two processes happened to run in.
 */
function reportingDiscovery(id: string): HarnessDiscovery {
  const result: DiscoveryResult = {
    id,
    confidence: 'exact',
    reason: 'process_reported',
    candidates: 1,
    createdAtMs: Date.now(),
    title: null,
  };
  return { find: async () => result } as unknown as HarnessDiscovery;
}

const NO_CANDIDATES: DiscoveryResult = {
  id: null,
  confidence: 'heuristic',
  reason: 'no_candidates',
  candidates: 0,
  createdAtMs: null,
  title: null,
};

/** A PTY that produces no output and exits when it is killed. */
const silentPty: SpawnPty = () => {
  let exit: ((event: { exitCode: number }) => void) | null = null;
  return {
    onData() {},
    onExit(listener) {
      exit = listener;
    },
    write() {},
    resize() {},
    kill() {
      exit?.({ exitCode: 0 });
    },
  };
};

/** Discovery whose answers the test controls; nothing is read from disk. */
function scriptedDiscovery(script: {
  find?: (options?: FindOptions) => DiscoveryResult;
  titleFor?: (conversationId: string) => string | null;
}): HarnessDiscovery {
  return {
    find: async (_harnessId: string, _cwd: string, _since: Date, options?: FindOptions) =>
      script.find?.(options) ?? NO_CANDIDATES,
    titleFor: async (_harnessId: string, _cwd: string, id: string) => script.titleFor?.(id) ?? null,
  } as unknown as HarnessDiscovery;
}

function boundResult(title: string | null): DiscoveryResult {
  return {
    id: 'conversation-1',
    confidence: 'exact',
    reason: 'process_reported',
    candidates: 1,
    createdAtMs: Date.now(),
    title,
  };
}

function titleSourceOf(fixture: Fixture, sessionId: string): string {
  const row = fixture.db
    .prepare('SELECT title_source FROM sessions WHERE id = ?')
    .get(sessionId) as { title_source: string };
  return row.title_source;
}

/** Fixture whose sessions service answers discovery from the script. */
async function setupTitles(script: {
  find?: (options?: FindOptions) => DiscoveryResult;
  titleFor?: (conversationId: string) => string | null;
}): Promise<Fixture> {
  const fixture = await setup('silent', silentPty);
  fixture.sessions = createSessions(
    fixture.db,
    fixture.tasks,
    fixture.stub,
    fixture.sessionsDir,
    fixture.events,
    scriptedDiscovery(script),
  );
  return fixture;
}

/** Starts one fake-harness tab in the checkout; the silent PTY does not run. */
function startStub(fixture: Fixture): Promise<Session> {
  return fixture.sessions.start({
    taskId: fixture.checkout.id,
    harnessId: 'fake',
    cols: 80,
    rows: 24,
  });
}

/** Simulates a full quit and the next app start on the same database. */
function restart(fixture: Fixture): SessionService {
  fixture.sessions.shutdownAll();
  const sessions = createSessions(
    fixture.db,
    fixture.tasks,
    fixture.stub,
    fixture.sessionsDir,
    fixture.events,
  );
  sessions.recoverStale();
  sessions.resumePending();
  fixture.sessions = sessions;
  return sessions;
}

function conversationFileIds(sessionsDir: string): string[] {
  try {
    return readdirSync(sessionsDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length));
  } catch {
    return [];
  }
}

function claimed(sessions: SessionService): string[] {
  return sessions
    .list()
    .map((session) => session.harnessSessionId)
    .filter((id): id is string => id !== null);
}

function resumeTail(scrollback: string): string {
  const marker = scrollback.indexOf('── resume');
  return marker < 0 ? '' : scrollback.slice(marker);
}

async function waitFor(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for condition');
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('session conversation identity', () => {
  it('opens a saved external conversation by ID and reuses its tab', async () => {
    const launches: string[][] = [];
    const { sessions, sessionsDir, checkout } = await setup('silent', (_command, args) => {
      launches.push(args);
      return { onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
    });
    mkdirSync(sessionsDir);
    writeFileSync(
      path.join(sessionsDir, 'external.json'),
      JSON.stringify({ id: 'external', cwd: checkout.workspacePath }),
    );
    writeFileSync(
      path.join(sessionsDir, 'foreign.json'),
      JSON.stringify({ id: 'foreign', cwd: path.join(checkout.workspacePath, 'other') }),
    );

    expect(sessions.list(checkout.id)).toEqual([]);
    expect(await sessions.history(checkout.id)).toMatchObject([
      { harnessId: 'fake', id: 'external' },
    ]);
    await expect(sessions.openConversation(checkout.id, 'fake', 'foreign')).rejects.toMatchObject({
      code: 'conversation_not_found',
    });
    const [opened, reused] = await Promise.all([
      sessions.openConversation(checkout.id, 'fake', 'external'),
      sessions.openConversation(checkout.id, 'fake', 'external'),
    ]);
    expect(opened).toMatchObject({ harnessSessionId: 'external', resumeMode: 'exact' });
    expect(reused.id).toBe(opened.id);
    expect(launches.map((args) => args.slice(1))).toEqual([['--session-id', 'external']]);
    sessions.close(opened.id);
    const reopened = await sessions.openConversation(checkout.id, 'fake', 'external');
    expect(reopened.id).not.toBe(opened.id);
    expect(reopened.harnessSessionId).toBe('external');
    expect(launches.map((args) => args.slice(1))).toEqual([
      ['--session-id', 'external'],
      ['--session-id', 'external'],
    ]);
  });

  it('gives each parallel tab its own conversation', async () => {
    const fixture = await setup('print');
    const first = await fixture.sessions.start({
      taskId: fixture.checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    const second = await fixture.sessions.start({
      taskId: fixture.checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });

    await waitFor(
      () =>
        fixture.sessions.get(first.id).resumeMode === 'exact' &&
        fixture.sessions.get(second.id).resumeMode === 'exact',
    );

    const one = fixture.sessions.get(first.id);
    const two = fixture.sessions.get(second.id);
    expect(one.harnessSessionId).not.toBeNull();
    expect(one.harnessSessionId).not.toBe(two.harnessSessionId);

    // Each tab kept the id its own process printed, not the other tab's.
    expect(conversationFileIds(fixture.sessionsDir)).toEqual(
      expect.arrayContaining([one.harnessSessionId, two.harnessSessionId]),
    );
    expect(fixture.sessions.scrollback(first.id)).toContain(`session ${one.harnessSessionId}`);
    expect(fixture.sessions.scrollback(second.id)).toContain(`session ${two.harnessSessionId}`);

    // No conversation id is assigned to two sessions.
    const ids = claimed(fixture.sessions);
    expect(ids).toHaveLength(new Set(ids).size);

    fixture.sessions.stop(first.id);
    fixture.sessions.stop(second.id);
  });

  it('binds a second tab next to a sibling that already owns its conversation', async () => {
    const fixture = await setup('delayed');
    const first = await fixture.sessions.start({
      taskId: fixture.checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    await waitFor(() => fixture.sessions.get(first.id).harnessSessionId !== null);

    // The first tab proves its conversation, so it can no longer create the one
    // the second tab is waiting for: the second one binds its own.
    const second = await fixture.sessions.start({
      taskId: fixture.checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    await waitFor(() => fixture.sessions.get(second.id).harnessSessionId !== null);

    const one = fixture.sessions.get(first.id);
    const two = fixture.sessions.get(second.id);
    expect(one.resumeMode).toBe('exact');
    expect(two.resumeMode).toBe('exact');
    expect(two.harnessSessionId).not.toBe(one.harnessSessionId);

    fixture.sessions.stop(first.id);
    fixture.sessions.stop(second.id);
  });

  it('does not trust timestamps while a live sibling has no conversation yet', async () => {
    let candidates = false;
    const fixture = await setupTitles({
      // A sibling that has not proven its conversation blocks the lookup, the
      // way the resolver blocks it for a timestamp-based candidate.
      find: (options) =>
        candidates && !options?.hasSiblingSession ? boundResult(null) : NO_CANDIDATES,
    });
    const first = await startStub(fixture);
    const second = await startStub(fixture);
    candidates = true;
    fixture.sessions.write(first.id, 'x');
    fixture.sessions.write(second.id, 'x');
    await sleep(2500);
    expect(claimed(fixture.sessions)).toEqual([]);

    // The sibling is gone, so its conversation can no longer appear.
    fixture.sessions.stop(first.id);
    await waitFor(() => fixture.sessions.get(first.id).status === 'exited');
    fixture.sessions.write(second.id, 'x');
    await waitFor(() => fixture.sessions.get(second.id).harnessSessionId === 'conversation-1');
  });

  it('does not capture a conversation that already existed', async () => {
    const fixture = await setup('silent');
    mkdirSync(fixture.sessionsDir, { recursive: true });
    const existing = path.join(fixture.sessionsDir, 'other-tab.json');
    writeFileSync(existing, JSON.stringify({ id: 'other-tab', cwd: fixture.repo }), 'utf8');
    // Another tab created it a second before this one started.
    const stamp = new Date(Date.now() - 1000);
    utimesSync(existing, stamp, stamp);

    const session = await fixture.sessions.start({
      taskId: fixture.checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });

    await waitFor(() => fixture.sessions.scrollback(session.id).includes('stub ready'));
    await sleep(3500);

    const stored = fixture.sessions.get(session.id);
    expect(stored.harnessSessionId).toBeNull();
    expect(stored.resumeMode).toBe('latest');
    fixture.sessions.stop(session.id);
  });

  it('binds a conversation that appears after the tab started', async () => {
    const fixture = await setup('delayed');
    const session = await fixture.sessions.start({
      taskId: fixture.checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });

    await waitFor(() => fixture.sessions.get(session.id).harnessSessionId !== null);

    const stored = fixture.sessions.get(session.id);
    expect(stored.resumeMode).toBe('exact');
    expect(conversationFileIds(fixture.sessionsDir)).toEqual([stored.harnessSessionId]);
    fixture.sessions.stop(session.id);
  });

  it('never lets two tabs hold the same conversation id', async () => {
    const fixture = await setup('shared');
    process.env.NEST_TEST_SHARED_ID = 'shared-conversation';
    const first = await fixture.sessions.start({
      taskId: fixture.checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    await waitFor(() => fixture.sessions.get(first.id).harnessSessionId === 'shared-conversation');

    // The second tab's harness reports the same conversation after the first
    // one already owns it: the claim must lose and the tab must keep the
    // "Resume latest" fallback with a warning.
    const second = createSessions(
      fixture.db,
      fixture.tasks,
      fixture.stub,
      fixture.sessionsDir,
      fixture.events,
      reportingDiscovery('shared-conversation'),
    );
    await second.start({
      taskId: fixture.checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });

    await waitFor(() =>
      fixture.events.some(
        (event) => event.type === 'notification' && event.message.includes('another tab'),
      ),
    );

    const owners = fixture.sessions
      .list()
      .filter((session) => session.harnessSessionId === 'shared-conversation');
    expect(owners).toHaveLength(1);
    expect(claimed(fixture.sessions)).toEqual(['shared-conversation']);

    for (const session of fixture.sessions.list()) fixture.sessions.stop(session.id);
  });

  it('never auto-applies a heuristic id on restart', async () => {
    const fixture = await setup('print');
    const session = await fixture.sessions.start({
      taskId: fixture.checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    await waitFor(() => fixture.sessions.get(session.id).resumeMode === 'exact');

    // What a discovery guess or an older Nest release stored for this row.
    fixture.db
      .prepare("UPDATE sessions SET resume_mode = 'heuristic' WHERE id = ?")
      .run(session.id);

    const restarted = restart(fixture);
    await waitFor(() => resumeTail(restarted.scrollback(session.id)).includes('stub ready'));

    const tail = resumeTail(restarted.scrollback(session.id));
    expect(tail).toContain('(continue)');
    expect(tail).not.toContain('(exact)');
    restarted.stop(session.id);
  });

  it('does not resume into another tab conversation on restart', async () => {
    const fixture = await setup('print');
    const first = await fixture.sessions.start({
      taskId: fixture.checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    await waitFor(() => fixture.sessions.get(first.id).resumeMode === 'exact');
    const firstId = fixture.sessions.get(first.id).harnessSessionId;

    const second = await fixture.sessions.start({
      taskId: fixture.checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });
    await waitFor(() => fixture.sessions.get(second.id).harnessSessionId !== null);
    // An unverified tab: the newest conversation may be the other tab's.
    fixture.db
      .prepare("UPDATE sessions SET harness_session_id = NULL, resume_mode = 'latest' WHERE id = ?")
      .run(second.id);

    const restarted = restart(fixture);
    await waitFor(() => restarted.get(first.id).status === 'running');
    await sleep(1500);

    expect(resumeTail(restarted.scrollback(first.id))).toContain(`(exact) session ${firstId}`);
    expect(restarted.get(second.id).status).toBe('exited');
    expect(resumeTail(restarted.scrollback(second.id))).toBe('');
    expect(
      fixture.events.some(
        (event) => event.type === 'notification' && event.message.includes('another tab'),
      ),
    ).toBe(true);

    restarted.stop(first.id);
  });

  it('renames a tab with the user title and leaves the recent sort alone', async () => {
    const fixture = await setupTitles({});
    const session = await startStub(fixture);
    const before = fixture.sessions.get(session.id);

    const renamed = fixture.sessions.rename(session.id, '  Fix   the\nparser  ');
    expect(renamed.title).toBe('Fix the parser');
    // Renaming a tab is not a change of work: the sidebar order stays put.
    expect(renamed.updatedAt).toBe(before.updatedAt);
    expect(titleSourceOf(fixture, session.id)).toBe('user');

    // The RPC layer caps the length too; the service does not trust it.
    expect(fixture.sessions.rename(session.id, 'x'.repeat(200)).title).toHaveLength(160);
    expect(titleSourceOf(fixture, session.id)).toBe('user');

    expect(() => fixture.sessions.rename(session.id, '   ')).toThrow(/cannot be empty/);
    expect(() => fixture.sessions.rename('missing', 'Title')).toThrow(/was not found/);
  });

  it('takes the tab title from the conversation it binds', async () => {
    const fixture = await setupTitles({ find: () => boundResult('Fix the parser crash') });
    const session = await startStub(fixture);

    await waitFor(() => fixture.sessions.get(session.id).title === 'Fix the parser crash');
    expect(titleSourceOf(fixture, session.id)).toBe('auto');
  });

  it('keeps looking for a title after the conversation is bound', async () => {
    // The id is proven before the CLI writes the first prompt, so the tab is
    // bound with no title and must pick it up on a later attempt.
    let late: string | null = null;
    const fixture = await setupTitles({ find: () => boundResult(null), titleFor: () => late });
    const session = await startStub(fixture);

    await waitFor(() => fixture.sessions.get(session.id).harnessSessionId === 'conversation-1');
    expect(fixture.sessions.get(session.id).title).toBe('Fake harness');

    late = 'Later title';
    await waitFor(() => fixture.sessions.get(session.id).title === 'Later title', 10_000);
    expect(titleSourceOf(fixture, session.id)).toBe('auto');
  });

  it('never replaces a user title with a discovered one', async () => {
    const fixture = await setupTitles({
      find: () => boundResult(null),
      titleFor: () => 'Late title',
    });
    const session = await startStub(fixture);

    await waitFor(() => fixture.sessions.get(session.id).harnessSessionId === 'conversation-1');
    fixture.sessions.rename(session.id, 'My own title');
    await sleep(1500);

    expect(fixture.sessions.get(session.id).title).toBe('My own title');
    expect(titleSourceOf(fixture, session.id)).toBe('user');
  });

  it('resets the title and its source on a fresh session', async () => {
    const fixture = await setupTitles({});
    const session = await startStub(fixture);
    fixture.sessions.rename(session.id, 'My own title');

    fixture.sessions.stop(session.id);
    await waitFor(() => fixture.sessions.get(session.id).status !== 'running');

    const restarted = await fixture.sessions.restart(session.id);
    expect(restarted.title).toBe('Fake harness');
    expect(titleSourceOf(fixture, session.id)).toBe('default');
  });

  it('picks up the conversation title when a tab with a default title resumes', async () => {
    // The id was proven before the first prompt existed, so the tab kept the
    // harness label; resuming it must still find the title the CLI now has.
    let late: string | null = null;
    const fixture = await setupTitles({ find: () => boundResult(null), titleFor: () => late });
    const session = await startStub(fixture);

    await waitFor(() => fixture.sessions.get(session.id).harnessSessionId === 'conversation-1');
    expect(fixture.sessions.get(session.id).title).toBe('Fake harness');
    expect(titleSourceOf(fixture, session.id)).toBe('default');

    fixture.sessions.stop(session.id);
    await waitFor(() => fixture.sessions.get(session.id).status !== 'running');

    late = 'Parser work';
    const resumed = await fixture.sessions.resume(session.id);
    expect(resumed.title).toBe('Fake harness');

    await waitFor(() => fixture.sessions.get(session.id).title === 'Parser work');
    expect(titleSourceOf(fixture, session.id)).toBe('auto');
  });

  it('updates the tab title when /new starts a fresh conversation and receives a prompt', async () => {
    const conversations: Array<{ id: string; title: string | null }> = [
      { id: 'conversation-1', title: 'Initial task' },
    ];
    const fixture = await setupTitles({
      find: (options) => {
        const ignored = new Set(options?.ignoreIds ?? []);
        const next = conversations.find((entry) => !ignored.has(entry.id));
        if (!next) return NO_CANDIDATES;
        return {
          id: next.id,
          confidence: 'exact',
          reason: 'unique_after_launch',
          candidates: 1,
          createdAtMs: Date.now(),
          title: next.title,
        };
      },
      titleFor: (id) => conversations.find((entry) => entry.id === id)?.title ?? null,
    });
    const session = await startStub(fixture);

    await waitFor(() => fixture.sessions.get(session.id).title === 'Initial task');
    expect(fixture.sessions.get(session.id).harnessSessionId).toBe('conversation-1');
    expect(titleSourceOf(fixture, session.id)).toBe('auto');

    // Typing without submitting does not replace anything.
    fixture.sessions.write(session.id, 'follow up');
    await sleep(200);
    expect(fixture.sessions.get(session.id).title).toBe('Initial task');

    // `/new` creates an empty conversation first (like pi); the old title stays
    // visible until the user submits the first prompt of that new session.
    conversations.push({ id: 'conversation-2', title: null });
    fixture.sessions.write(session.id, '/new\r');
    await waitFor(() => fixture.sessions.get(session.id).harnessSessionId === 'conversation-2');
    expect(fixture.sessions.get(session.id).title).toBe('Initial task');

    // Submitting the new prompt writes its title into the new conversation.
    conversations[1]!.title = 'Refactor sidebar';
    fixture.sessions.write(session.id, 'Refactor sidebar\r');
    await waitFor(() => fixture.sessions.get(session.id).title === 'Refactor sidebar', 10_000);
    expect(titleSourceOf(fixture, session.id)).toBe('auto');
    expect(fixture.sessions.get(session.id).harnessSessionId).toBe('conversation-2');

    // A third session started lazily on prompt submission also updates the title.
    conversations.push({ id: 'conversation-3', title: 'Fix diff scrolling' });
    fixture.sessions.write(session.id, '/new\rFix diff scrolling\r');
    await waitFor(() => fixture.sessions.get(session.id).title === 'Fix diff scrolling', 10_000);
    expect(fixture.sessions.get(session.id).harnessSessionId).toBe('conversation-3');
    expect(titleSourceOf(fixture, session.id)).toBe('auto');
  });

  it('keeps a manual user title after /new while rebinding to the new conversation', async () => {
    const conversations: Array<{ id: string; title: string | null }> = [
      { id: 'conversation-1', title: 'Initial task' },
    ];
    const fixture = await setupTitles({
      find: (options) => {
        const ignored = new Set(options?.ignoreIds ?? []);
        const next = conversations.find((entry) => !ignored.has(entry.id));
        if (!next) return NO_CANDIDATES;
        return {
          id: next.id,
          confidence: 'exact',
          reason: 'unique_after_launch',
          candidates: 1,
          createdAtMs: Date.now(),
          title: next.title,
        };
      },
    });
    const session = await startStub(fixture);

    await waitFor(() => fixture.sessions.get(session.id).title === 'Initial task');
    fixture.sessions.rename(session.id, 'Pinned tab name');

    conversations.push({ id: 'conversation-2', title: 'Second task' });
    fixture.sessions.write(session.id, '/new\rSecond task\r');
    await waitFor(() => fixture.sessions.get(session.id).harnessSessionId === 'conversation-2');

    expect(fixture.sessions.get(session.id).title).toBe('Pinned tab name');
    expect(titleSourceOf(fixture, session.id)).toBe('user');
  });
});
