import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';
import { spawnPipedPty } from './pipedPty.js';

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-core-')));
const repoPath = path.join(tempRoot, 'repo');
const fakeSessionDir = path.join(tempRoot, 'fake-sessions');
let core: Core | null = null;

process.env.NEST_FAKE_SESSION_DIR = fakeSessionDir;

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

async function waitFor(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for condition');
}

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('core vertical slice', () => {
  it('registers a project with a main checkout', async () => {
    mkdirSync(repoPath, { recursive: true });
    git(['init', '-b', 'main'], repoPath);
    writeFileSync(path.join(repoPath, 'README.md'), '# demo\n', 'utf8');
    git(['add', '.'], repoPath);
    git(
      ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'],
      repoPath,
    );

    core = createCore({
      dbPath: path.join(tempRoot, 'nest.db'),
      worktreesRoot: path.join(tempRoot, 'worktrees'),
      fakeHarnessScript,
      sessions: { spawnPty: spawnPipedPty },
    });

    const { project, checkout } = await core.projects.add(repoPath);
    expect(project.name).toBe('repo');
    expect(checkout.kind).toBe('checkout');
    expect(checkout.slug).toBe('@main');
    expect(checkout.branch).toBe('main');
    expect(checkout.workspacePath).toBe(repoPath);

    await expect(core.projects.add(repoPath)).rejects.toThrow(/already added/);
  });

  it('creates a worktree task and commits through the git service', async () => {
    if (!core) throw new Error('core was not created');
    const project = core.projects.list()[0];
    if (!project) throw new Error('project missing');

    const task = await core.tasks.create({ projectId: project.id, title: 'Feature one' });
    expect(task.kind).toBe('worktree');
    expect(task.branch).toBe('nest/feature-one');
    expect(task.workspacePath).toContain('feature-one');

    writeFileSync(path.join(task.workspacePath, 'feature.txt'), 'hello\n', 'utf8');
    const status = await core.git.status(task.id);
    expect(status.files.some((file) => file.path === 'feature.txt')).toBe(true);

    const diff = await core.git.diff(task.id);
    expect(diff.files.some((file) => file.path === 'feature.txt')).toBe(true);

    await core.git.stage(task.id, ['feature.txt']);
    const commit = await core.git.commit(task.id, 'add feature', false);
    expect(commit.hash.length).toBeGreaterThan(3);
  });

  it('runs the fake harness and stores scrollback', async () => {
    if (!core) throw new Error('core was not created');
    const checkout = core.tasks.list().find((task) => task.kind === 'checkout');
    if (!checkout) throw new Error('checkout missing');

    const session = await core.sessions.start({
      taskId: checkout.id,
      harnessId: 'fake',
      cols: 80,
      rows: 24,
    });

    await waitFor(() => core!.sessions.scrollback(session.id).includes('FakeHarness'));
    await waitFor(() => core!.sessions.get(session.id).harnessSessionId !== null);
    const started = core.sessions.get(session.id);
    expect(started.resumeMode).toBe('exact');
    expect(started.harnessSessionId).not.toBeNull();

    core.sessions.write(session.id, 'echo hello-core\r');
    await waitFor(() => core!.sessions.scrollback(session.id).includes('hello-core'));

    core.sessions.stop(session.id);
    await waitFor(() => core!.sessions.get(session.id).status !== 'running', 20_000);

    const stored = core.sessions.scrollback(session.id);
    expect(stored).toContain('hello-core');
    expect(core.sessions.activeForTask(checkout.id)).toBeNull();
  });

  it('resumes an ended session in the same row without creating a tab', async () => {
    if (!core) throw new Error('core was not created');
    const sessions = core.sessions.list();
    const previous = sessions[sessions.length - 1];
    if (!previous) throw new Error('session missing');
    expect(previous.status).toBe('exited');

    const resumed = await core.sessions.resume(previous.id);
    expect(resumed.id).toBe(previous.id);
    expect(resumed.title).toBe(previous.title);
    expect(resumed.resumeMode).toBe('exact');

    await waitFor(() => ['running', 'idle'].includes(core!.sessions.get(previous.id).status));
    await waitFor(() => core!.sessions.scrollback(previous.id).includes('resume Fake harness'));
    await waitFor(() =>
      core!.sessions
        .scrollback(previous.id)
        .includes(`session ${previous.harnessSessionId ?? ''} (exact)`),
    );

    expect(core.sessions.list()).toHaveLength(sessions.length);

    core.sessions.stop(previous.id);
    await waitFor(() => core!.sessions.get(previous.id).status !== 'running', 20_000);
  });

  it('renames a tab without moving it in the recent sort', async () => {
    if (!core) throw new Error('core was not created');
    const sessions = core.sessions.list();
    const target = sessions[sessions.length - 1];
    if (!target) throw new Error('session missing');

    const renamed = core.sessions.rename(target.id, '  Fix   the\nparser  ');
    expect(renamed.title).toBe('Fix the parser');
    // A label is not work: `updated_at` keeps the sidebar's recent sort intact.
    expect(renamed.updatedAt).toBe(target.updatedAt);

    // A blank title is refused before the row is touched.
    expect(() => core!.sessions.rename(target.id, '   ')).toThrow(/cannot be empty/);
    expect(() => core!.sessions.rename('missing', 'Title')).toThrow(/was not found/);
  });
});
