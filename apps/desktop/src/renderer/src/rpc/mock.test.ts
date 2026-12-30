import { describe, expect, it } from 'vitest';
import { UsageQuotaHistorySchema, UsageSnapshotSchema, type NestEvent } from '@nest/shared';
import { createMockClient } from './mock';

/**
 * The browser preview has no filesystem, so discovery answers from the mock
 * projects themselves. These tests pin the contract the renderer relies on:
 * candidates are relative to the scanned folder, an import registers what the
 * user confirmed, roots persist until they are removed, and removal never
 * touches projects or tasks.
 */
describe('mock composite projects', () => {
  it('reports registered repositories below a scanned folder', async () => {
    const client = createMockClient();

    const discovery = await client.invoke('projects.discover', { path: 'D:\\dev' });

    expect(discovery.rootName).toBe('dev');
    expect(discovery.complete).toBe(true);
    expect(discovery.rootAlreadySaved).toBe(false);
    expect(discovery.candidates.map((candidate) => candidate.relativePath)).toEqual(['nest-demo']);
    expect(discovery.candidates[0]).toMatchObject({
      alreadyAdded: true,
      eligible: true,
      existingProjectId: 'project-nest',
    });
  });

  it('returns a single candidate of `.` for the repository itself', async () => {
    const client = createMockClient();

    const discovery = await client.invoke('projects.discover', { path: 'D:/dev/nest-demo/' });

    expect(discovery.candidates.map((candidate) => candidate.relativePath)).toEqual(['.']);
    expect(discovery.rootAlreadySaved).toBe(false);
  });

  it('imports new paths, keeps existing ones and saves the root once', async () => {
    const client = createMockClient();

    const first = await client.invoke('projects.import', {
      rootPath: 'D:\\dev',
      paths: ['D:\\dev\\suite\\platform', 'D:\\dev\\nest-demo'],
      saveRoot: true,
    });

    expect(first.root?.path).toBe('D:\\dev');
    expect(first.added.map((entry) => entry.relativePath)).toEqual(['suite/platform']);
    expect(first.existing.map((entry) => entry.relativePath)).toEqual(['nest-demo']);
    expect(first.skipped).toEqual([]);

    const roots = await client.invoke('projects.listRoots', {});
    expect(roots).toHaveLength(1);

    // A second import of the same root reuses the saved row.
    const second = await client.invoke('projects.import', {
      rootPath: 'd:/dev/',
      paths: ['D:\\dev\\suite\\platform'],
      saveRoot: true,
    });
    expect(second.root?.id).toBe(first.root?.id);
    expect(second.existing).toHaveLength(1);
    expect(second.added).toEqual([]);
    expect(await client.invoke('projects.listRoots', {})).toHaveLength(1);
  });

  it('skips a path outside the root without registering it', async () => {
    const client = createMockClient();

    const result = await client.invoke('projects.import', {
      rootPath: 'D:\\dev\\suite',
      paths: ['D:\\elsewhere\\api'],
      saveRoot: false,
    });

    expect(result.added).toEqual([]);
    expect(result.skipped.map((entry) => entry.reason)).toEqual(['outside_root']);
    expect(await client.invoke('projects.listRoots', {})).toEqual([]);
  });

  it('removes only the grouping, never the projects it grouped', async () => {
    const client = createMockClient();
    const imported = await client.invoke('projects.import', {
      rootPath: 'D:\\dev\\suite',
      paths: ['D:\\dev\\suite\\platform'],
      saveRoot: true,
    });
    const rootId = imported.root?.id;
    expect(rootId).toBeTruthy();

    await client.invoke('projects.removeRoot', { rootId: rootId ?? '' });

    expect(await client.invoke('projects.listRoots', {})).toEqual([]);
    const projects = await client.invoke('projects.list', {});
    expect(projects.some((project) => project.path === 'D:\\dev\\suite\\platform')).toBe(true);
    const tasks = await client.invoke('tasks.list', {});
    expect(tasks.some((task) => task.projectId === imported.added[0]?.project.id)).toBe(true);
  });
});

/**
 * The preview's `New session` button restarts an ended tab in place. These
 * tests pin the two things the renderer depends on: the row keeps its id and
 * the stream starts over at position 0.
 */
describe('mock session restart', () => {
  it('restarts an ended tab in place and resets the stream', async () => {
    const client = createMockClient();
    const events: NestEvent[] = [];
    client.on((event) => events.push(event));
    await client.invoke('sessions.stop', { sessionId: 'session-old' });
    events.length = 0;

    const restarted = await client.invoke('sessions.restart', {
      sessionId: 'session-old',
      clearScrollback: true,
    });

    expect(restarted.id).toBe('session-old');
    expect(restarted.status).toBe('running');
    expect(restarted.exitCode).toBeNull();
    expect(restarted.harnessSessionId).toBeNull();
    expect(restarted.resumeMode).toBe('latest');
    expect(events[0]).toEqual({ type: 'session:reset', sessionId: 'session-old' });
    expect(events[1]?.type).toBe('session:status');
  });

  it('keeps the scrollback without a reset event', async () => {
    const client = createMockClient();
    const events: NestEvent[] = [];
    client.on((event) => events.push(event));

    const restarted = await client.invoke('sessions.restart', {
      sessionId: 'session-old',
      clearScrollback: false,
    });

    expect(restarted.status).toBe('running');
    expect(events.some((event) => event.type === 'session:reset')).toBe(false);
  });
});

/**
 * The preview renames a tab through the same call as the app, so the mock keeps
 * the core rules: one clean line, a title that is not empty, and no reorder.
 */
describe('mock session rename', () => {
  it('normalizes the title and emits a status event', async () => {
    const client = createMockClient();
    const events: NestEvent[] = [];
    client.on((event) => events.push(event));
    const before = await client.invoke('sessions.list', {});
    const target = before.find((session) => session.id === 'session-fake');
    if (!target) throw new Error('session-fake is missing from the mock');

    const renamed = await client.invoke('sessions.rename', {
      sessionId: 'session-fake',
      title: '  Parser   work\n ',
    });

    expect(renamed.title).toBe('Parser work');
    expect(renamed.updatedAt).toBe(target.updatedAt);
    expect(events.at(-1)).toMatchObject({ type: 'session:status', session: renamed });
  });

  it('refuses an empty title and an unknown session', async () => {
    const client = createMockClient();

    await expect(
      client.invoke('sessions.rename', { sessionId: 'session-fake', title: '   ' }),
    ).rejects.toThrow(/cannot be empty/);
    await expect(
      client.invoke('sessions.rename', { sessionId: 'missing', title: 'Title' }),
    ).rejects.toThrow(/not found/);
  });
});

/**
 * A worktree can also land on a branch that git already knows. The mock has no
 * git, so it marks a branch as existing when a task holds it or the name is an
 * explicit `existing/...` fixture, and then follows the core rules: reuse needs
 * a branch that exists and that nobody holds.
 */
describe('mock branch reuse', () => {
  it('reports a branch an existing task holds as in use', async () => {
    const client = createMockClient();

    const preview = await client.invoke('tasks.preview', {
      projectId: 'project-nest',
      title: 'Fix x',
      branch: 'nest/terminal-reconnect',
    });

    expect(preview.branchExists).toBe(true);
    expect(preview.branchInUse).toBe(true);
    expect(preview.branchWorktreePath).toBe(
      'D:\\dev\\nest-worktrees\\nest-demo\\terminal-reconnect',
    );
    expect(preview.branchReusable).toBe(false);
    // Without reuse a known name is just a taken name.
    expect(preview.branchAvailable).toBe(false);
    expect(preview.branchError).toBe('Branch is already used by another task');

    const reused = await client.invoke('tasks.preview', {
      projectId: 'project-nest',
      title: 'Fix x',
      branch: 'nest/terminal-reconnect',
      reuseBranch: true,
    });
    expect(reused.branchAvailable).toBe(false);
    expect(reused.branchError).toBe(
      'Branch "nest/terminal-reconnect" is already checked out in another worktree or task',
    );
  });

  it('reports a free `existing/...` branch as reusable', async () => {
    const client = createMockClient();

    const preview = await client.invoke('tasks.preview', {
      projectId: 'project-nest',
      title: 'Fix x',
      branch: 'existing/parser-work',
      reuseBranch: true,
    });

    expect(preview.branchExists).toBe(true);
    expect(preview.branchInUse).toBe(false);
    expect(preview.branchWorktreePath).toBeNull();
    expect(preview.branchReusable).toBe(true);
    expect(preview.branchAvailable).toBe(true);
    expect(preview.branchError).toBeNull();
  });

  it('reports any other name as a branch that does not exist yet', async () => {
    const client = createMockClient();

    const preview = await client.invoke('tasks.preview', {
      projectId: 'project-nest',
      title: 'Fix x',
      branch: 'nest/brand-new',
    });

    expect(preview.branchExists).toBe(false);
    expect(preview.branchInUse).toBe(false);
    expect(preview.branchWorktreePath).toBeNull();
    expect(preview.branchReusable).toBe(false);
    expect(preview.branchAvailable).toBe(true);

    const missing = await client.invoke('tasks.preview', {
      projectId: 'project-nest',
      title: 'Fix x',
      branch: 'nest/brand-new',
      reuseBranch: true,
    });
    expect(missing.branchAvailable).toBe(false);
    expect(missing.branchError).toBe('Branch "nest/brand-new" does not exist');
  });

  it('creates on a reusable branch and refuses a held or missing one', async () => {
    const client = createMockClient();

    await expect(
      client.invoke('tasks.create', {
        projectId: 'project-nest',
        title: 'Fix x',
        operationId: 'op-held',
        branch: 'nest/terminal-reconnect',
        reuseBranch: true,
      }),
    ).rejects.toMatchObject({ name: 'branch_in_use' });

    await expect(
      client.invoke('tasks.create', {
        projectId: 'project-nest',
        title: 'Fix x',
        operationId: 'op-missing',
        branch: 'nest/brand-new',
        reuseBranch: true,
      }),
    ).rejects.toMatchObject({ name: 'branch_missing' });

    const created = await client.invoke('tasks.create', {
      projectId: 'project-nest',
      title: 'Fix x',
      operationId: 'op-reuse',
      branch: 'existing/parser-work',
      reuseBranch: true,
    });
    expect(created.branch).toBe('existing/parser-work');
    expect(created.baseRef).toBeNull();
    expect(created.kind).toBe('worktree');
  });
});

/**
 * The usage pills of the preview read the same `usage.get` result as the app,
 * so the mock has to answer with a snapshot both providers and the zod contract
 * accept; a browser tab can never reach the real quotas.
 */
describe('mock usage', () => {
  it('answers with a schema-valid snapshot of both providers', async () => {
    const client = createMockClient();

    const usage = await client.invoke('usage.get', {});

    const parsed = UsageSnapshotSchema.safeParse(usage);
    expect(parsed.success).toBe(true);
    expect(usage.providers.map((provider) => provider.provider)).toEqual(['codex', 'copilot']);
    expect(usage.providers.every((provider) => provider.status === 'ok')).toBe(true);
    expect(await client.invoke('usage.get', { force: true })).toEqual(usage);
  });

  it('answers with deterministic schema-valid quota history for the range', async () => {
    const client = createMockClient();

    const history = await client.invoke('usage.quotaHistory', {
      from: '2026-11-18',
      to: '2026-11-20',
    });

    expect(UsageQuotaHistorySchema.safeParse(history).success).toBe(true);
    expect(history.recordingStartedAt).toBe('2026-11-17T08:00:00.000Z');
    expect(history.rows).toHaveLength(12);
    expect(
      await client.invoke('usage.quotaHistory', { from: '2026-11-18', to: '2026-11-20' }),
    ).toEqual(history);
    expect(
      await client.invoke('usage.quotaHistory', { from: '2026-11-19', to: '2026-11-19' }),
    ).toMatchObject({
      rows: expect.arrayContaining([expect.objectContaining({ day: '2026-11-19' })]),
    });
  });
});

/**
 * A worktree created outside Nest shows up in the preview through the same two
 * calls the app uses: discovery says the folder is a linked worktree, and
 * adopting it is idempotent, so a second pick never duplicates the row.
 */
describe('mock external worktrees', () => {
  it('reports a folder ending in -worktree as a linked worktree of the first project', async () => {
    const client = createMockClient();

    const linked = await client.invoke('projects.discover', {
      path: 'D:\\dev\\nest-worktrees\\nest-demo\\external-worktree',
    });
    expect(linked.rootIsLinkedWorktree).toBe(true);
    expect(linked.enclosingProjectId).toBe('project-nest');
    expect(linked.enclosingRepoPath).toBe('D:\\dev\\nest-demo');

    const plain = await client.invoke('projects.discover', { path: 'D:\\dev\\nest-demo' });
    expect(plain.rootIsLinkedWorktree).toBe(false);
    expect(plain.enclosingProjectId).toBeNull();
  });

  it('returns the task that already claims the adopted path', async () => {
    const client = createMockClient();
    const before = await client.invoke('tasks.list', {});
    const path = 'D:\\dev\\nest-worktrees\\nest-demo\\terminal-reconnect';

    const adopted = await client.invoke('tasks.adoptWorktree', { path });

    expect(adopted.id).toBe('task-term');
    expect(adopted.kind).toBe('worktree');
    expect(await client.invoke('tasks.list', {})).toHaveLength(before.length);
  });

  it('creates one task for a path no task claims yet', async () => {
    const client = createMockClient();
    const before = await client.invoke('tasks.list', {});
    const path = 'D:\\dev\\nest-worktrees\\nest-demo\\external';

    const first = await client.invoke('tasks.adoptWorktree', { path });
    const second = await client.invoke('tasks.adoptWorktree', { path });

    expect(first.kind).toBe('worktree');
    expect(first.projectId).toBe('project-nest');
    expect(first.slug).toBe('external');
    expect(first.title).toBe('external');
    expect(first.branch).toBe('nest/external');
    expect(first.baseRef).toBeNull();
    expect(first.workspacePath).toBe(path);
    expect(second.id).toBe(first.id);
    expect(await client.invoke('tasks.list', {})).toHaveLength(before.length + 1);
  });

  it('reports no change when worktrees are rescanned', async () => {
    const client = createMockClient();

    expect(await client.invoke('tasks.syncWorktrees', {})).toEqual({ changed: false });
    expect(await client.invoke('tasks.syncWorktrees', { projectId: 'project-nest' })).toEqual({
      changed: false,
    });
  });
});

/**
 * The Database panel adopts whatever `db.sessions.list` reports, so the preview
 * keeps the sessions it opened instead of inventing one per tab: an empty tab
 * stays empty, an open session keeps its connection and database, and closing
 * it removes it from the list.
 */
describe('mock database sessions', () => {
  it('lists no session for a tab that never opened one', async () => {
    const client = createMockClient();

    expect(await client.invoke('db.sessions.list', { tabId: 'tab-empty' })).toEqual([]);
  });

  it('lists the opened session and reuses it for the same connection and database', async () => {
    const client = createMockClient();

    const opened = await client.invoke('db.sessions.open', {
      tabId: 'tab-1',
      connectionId: 'db-demo-postgres',
      database: 'shop',
    });
    const listed = await client.invoke('db.sessions.list', { tabId: 'tab-1' });

    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      sessionId: opened.sessionId,
      tabId: 'tab-1',
      connectionId: 'db-demo-postgres',
      database: 'shop',
      state: 'idle',
      activeQueryId: null,
      activeQueryStartedAt: null,
      hasUnreadResult: false,
      hasOpenCursor: false,
    });

    const reopened = await client.invoke('db.sessions.open', {
      tabId: 'tab-1',
      connectionId: 'db-demo-postgres',
      database: 'shop',
    });
    expect(reopened.sessionId).toBe(opened.sessionId);
    expect(await client.invoke('db.sessions.list', { tabId: 'tab-1' })).toHaveLength(1);
  });

  it('drops the session when it is closed', async () => {
    const client = createMockClient();
    const opened = await client.invoke('db.sessions.open', {
      tabId: 'tab-1',
      connectionId: 'db-demo-postgres',
      database: 'shop',
    });

    await client.invoke('db.sessions.close', { sessionId: opened.sessionId });

    expect(await client.invoke('db.sessions.list', { tabId: 'tab-1' })).toEqual([]);
  });

  it('keeps another tab out of the list', async () => {
    const client = createMockClient();
    await client.invoke('db.sessions.open', {
      tabId: 'tab-1',
      connectionId: 'db-demo-postgres',
      database: 'shop',
    });

    expect(await client.invoke('db.sessions.list', { tabId: 'tab-2' })).toEqual([]);
  });

  it('marks the session unread after a query until the last result is read', async () => {
    const client = createMockClient();
    const opened = await client.invoke('db.sessions.open', {
      tabId: 'tab-1',
      connectionId: 'db-demo-postgres',
      database: 'shop',
    });

    await client.invoke('db.query', {
      sessionId: opened.sessionId,
      sql: 'select 1',
      queryId: 'query-1',
    });

    const afterQuery = await client.invoke('db.sessions.list', { tabId: 'tab-1' });
    expect(afterQuery[0]).toMatchObject({
      sessionId: opened.sessionId,
      state: 'idle',
      activeQueryId: null,
      activeQueryStartedAt: null,
      hasUnreadResult: true,
    });

    const lastResult = await client.invoke('db.sessions.lastResult', {
      sessionId: opened.sessionId,
    });
    expect(lastResult?.queryId).toBe('query-1');

    const afterRead = await client.invoke('db.sessions.list', { tabId: 'tab-1' });
    expect(afterRead[0]).toMatchObject({ hasUnreadResult: false });
  });

  it('answers no last result for a session that never ran a query', async () => {
    const client = createMockClient();
    const opened = await client.invoke('db.sessions.open', {
      tabId: 'tab-1',
      connectionId: 'db-demo-postgres',
      database: 'shop',
    });

    expect(
      await client.invoke('db.sessions.lastResult', { sessionId: opened.sessionId }),
    ).toBeNull();
  });
});
