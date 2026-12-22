import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CommentView, DiffMode } from '@nest/shared';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

/**
 * Saved notes and the side they belong to:
 *
 * - A7: a note whose hunk leaves the current patch stays live (not stale), is
 *   reported as off-patch with a reason, and is still there after a restart.
 * - A15: the old side of an unstaged diff is the index, so a partially staged
 *   file anchors a deleted line to the index text instead of the HEAD text.
 * - W4: placement diffs only the files that carry notes, and a `both` answer
 *   doubles as the local change of the file it covers.
 */

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-comments-live-')));
const repoPath = path.join(tempRoot, 'repo');
const dbPath = path.join(tempRoot, 'nest.db');
const filePath = 'src/notes.txt';
const modes: DiffMode[] = ['both', 'unstaged'];

let core: Core | null = null;
let projectId = '';
let taskId = '';

class FakePty {
  readonly written: string[] = [];
  killed = false;
  onData(): void {}
  onExit(): void {}
  write(data: string): void {
    this.written.push(data);
  }
  resize(): void {}
  kill(): void {
    this.killed = true;
  }
}

const ptys: FakePty[] = [];

function git(args: string[], cwd = repoPath): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function writeNotes(lines: string[]): void {
  mkdirSync(path.dirname(path.join(repoPath, filePath)), { recursive: true });
  writeFileSync(path.join(repoPath, filePath), `${lines.join('\n')}\n`, 'utf8');
}

/** One line of a side, so a test can state what the anchor had to store. */
function sideLine(spec: string, line: number): string {
  return (git(['show', spec]).split('\n')[line - 1] ?? '').trimEnd();
}

function openCore(): Core {
  // These tests own the PTYs; a restart must not auto-resume stored sessions.
  process.env.NEST_AUTO_RESUME = '0';
  return createCore({
    dbPath,
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript,
    sessions: {
      snapshotIntervalMs: 0,
      // `comments.send` is synchronous, so the submit keypress must be too.
      pasteSubmitDelayMs: 0,
      spawnPty: () => {
        const pty = new FakePty();
        ptys.push(pty);
        return pty;
      },
    },
  });
}

async function find(id: string, mode: DiffMode = 'unstaged'): Promise<CommentView> {
  const list = await core!.comments.list(taskId, { mode });
  const found = list.find((item) => item.id === id);
  if (!found) throw new Error(`comment ${id} is not listed`);
  return found;
}

/** New-side line number of an added line, straight from the diff. */
async function addedLine(text: string, mode: DiffMode = 'both'): Promise<number> {
  const diff = await core!.git.diff(taskId, { mode });
  for (const file of diff.files) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === 'add' && line.text.trimEnd() === text && line.newLine !== null) {
          return line.newLine;
        }
      }
    }
  }
  throw new Error(`line ${text} is not an addition in the ${mode} diff`);
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Nest']);
  git(['config', 'user.email', 'nest@example.com']);
  writeNotes(['alpha', 'beta', 'gamma']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);

  core = openCore();
  const { project } = await core.projects.add(repoPath);
  projectId = project.id;
  taskId = core.tasks.ensureCheckout(projectId).id;
});

afterAll(() => {
  core?.close();
  delete process.env.NEST_AUTO_RESUME;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('A15 · old-side anchor of a partially staged file', () => {
  it('stores the index text of a line deleted only in the workspace', async () => {
    // The index gets a new first line, so `beta` sits on index line 3 while
    // HEAD still has it on line 2 and on line 3 has `gamma`.
    writeNotes(['inserted', 'alpha', 'beta', 'gamma']);
    git(['add', filePath]);
    writeNotes(['inserted', 'alpha', 'gamma']);

    const diff = await core!.git.diff(taskId, { mode: 'unstaged' });
    const deleted = diff.files
      .find((file) => file.path === filePath)
      ?.hunks.flatMap((hunk) => hunk.lines)
      .find((line) => line.type === 'del' && line.text.trimEnd() === 'beta');
    expect(deleted?.oldLine).toBe(3);
    expect(sideLine(`:0:${filePath}`, 3)).toBe('beta');
    expect(sideLine(`HEAD:${filePath}`, 3)).toBe('gamma');

    const comment = await core!.comments.create({
      taskId,
      filePath,
      line: deleted?.oldLine ?? 0,
      side: 'old',
      body: 'Why drop beta here?',
      anchor: { mode: 'unstaged' },
    });

    expect(comment).toMatchObject({ side: 'old', line: 3, stale: false, anchorMode: 'unstaged' });
    // The load-bearing assertion: the anchor quotes the index, not HEAD.
    expect(comment.excerpt).toBe('beta');
  });

  it('keeps the note live while the hunk is off the viewed side', async () => {
    const [old] = await core!.comments.list(taskId, { mode: 'unstaged' });
    expect(old).toMatchObject({ stale: false, excerpt: 'beta' });
  });
});

describe('A7 · a note outside the current patch stays live and sendable', () => {
  let noteId = '';

  it('lists a note whose hunk was staged as off-patch, with the reason', async () => {
    writeNotes(['inserted', 'alpha', 'beta', 'gamma', 'delta']);
    const line = await addedLine('delta', 'unstaged');
    const note = await core!.comments.create({
      taskId,
      filePath,
      line,
      side: 'new',
      body: 'Should delta be covered by a test?',
      anchor: { mode: 'unstaged' },
    });
    noteId = note.id;
    expect(note).toMatchObject({ excerpt: 'delta', stale: false, anchorMode: 'unstaged' });

    // The unstaged view draws the note on its line.
    const viewed = await core!.comments.list(taskId, { mode: 'unstaged' });
    expect(viewed.find((item) => item.id === note.id)).toMatchObject({
      placement: { kind: 'inline' },
    });

    // Stage: the hunk moved into the index, so the unstaged side is empty.
    git(['add', filePath]);
    const staged = await find(noteId);
    expect(staged).toMatchObject({
      stale: false,
      placement: { kind: 'outside', reason: 'staged' },
    });

    // Commit: nothing is left locally, so the change is in history now.
    git(['commit', '-m', 'keep delta']);
    const committed = await find(noteId);
    expect(committed).toMatchObject({
      stale: false,
      placement: { kind: 'outside', reason: 'committed' },
    });
  });

  it('survives a restart of the core services on the same database', async () => {
    const before = await core!.comments.list(taskId, { mode: 'unstaged' });
    core!.close();
    core = openCore();

    const after = await core!.comments.list(taskId, { mode: 'unstaged' });
    expect(after.map((item) => item.id)).toEqual(before.map((item) => item.id));
    expect(after.find((item) => item.id === noteId)).toMatchObject({
      stale: false,
      placement: { kind: 'outside', reason: 'committed' },
    });
  });

  it('sends an off-patch note through the fake harness', async () => {
    const session = await core!.sessions.start({ taskId, harnessId: 'fake' });
    const result = core!.comments.send(noteId, session.id);

    expect(result.sent).toBe(true);
    expect(result.text).toContain('Review comment — src/notes.txt');
    expect(result.text).toContain('Should delta be covered by a test?');
    // Bracketed paste, then one Enter as its own write.
    expect(ptys.at(-1)?.written).toEqual([`\x1b[200~${result.text}\x1b[201~`, '\r']);
  });

  it('reports a missing live session instead of dropping the note', () => {
    core!.sessions.stop(core!.sessions.list(taskId)[0]!.id);
    const result = core!.comments.send(noteId);
    if (result.sent) {
      // A stop is asynchronous: once the runtime is gone the send must fail.
      expect(core!.sessions.activeForTask(taskId)).not.toBeNull();
      return;
    }
    expect(result).toMatchObject({ sent: false, reason: 'no_active_session' });
    expect(result.text).toContain('Should delta be covered by a test?');
  });

  it('groups every reason the panel shows, per view', async () => {
    for (const mode of modes) {
      const list = await core!.comments.list(taskId, { mode });
      for (const item of list) {
        expect(['inline', 'stale', 'outside']).toContain(item.placement.kind);
        if (item.placement.kind === 'outside') {
          expect(item.placement.reason).toBeTruthy();
        }
      }
    }
  });

  it('submits open notes across files in one paste and excludes resolved notes', async () => {
    const otherPath = 'another.txt';
    writeFileSync(path.join(repoPath, otherPath), 'one\ntwo\n', 'utf8');
    await core!.comments.create({
      taskId,
      filePath: otherPath,
      line: 1,
      endLine: 2,
      side: 'new',
      body: 'Review both lines',
    });
    const resolved = await core!.comments.create({
      taskId,
      filePath: otherPath,
      line: 2,
      side: 'new',
      body: 'Already handled',
    });
    core!.comments.update(resolved.id, { status: 'resolved' });
    const open = (await core!.comments.list(taskId)).filter((comment) => comment.status === 'open');
    const session = await core!.sessions.start({ taskId, harnessId: 'fake' });
    const result = await core!.comments.sendAll(taskId, session.id);
    expect(result).toMatchObject({ count: open.length, sent: true });
    expect(result.text).toContain(`${otherPath}:1-2 (new)\n\nReview both lines`);
    expect(result.text).toContain('Should delta be covered by a test?');
    expect(result.text).not.toContain('Already handled');
    expect(ptys.at(-1)?.written).toEqual([`\x1b[200~${result.text}\x1b[201~`, '\r']);

    const unavailable = await core!.comments.sendAll(taskId, 'closed-session');
    expect(unavailable).toEqual({ ...result, sent: false, reason: 'session_not_running' });
  });
});

/**
 * Lifecycle of a note: unsent, sent to an agent, back to unsent when its body
 * is edited, plus the bulk cleanup of notes whose hunk left the view.
 */
describe('note lifecycle and bulk cleanup', () => {
  const lifeRoot = path.join(tempRoot, 'lifecycle');
  const lifeRepo = path.join(lifeRoot, 'repo');
  const lifeDb = path.join(lifeRoot, 'nest.db');
  const lifeFile = 'notes.txt';
  let live: Core;
  let lifeTaskId = '';

  function lifeGit(args: string[]): string {
    return execFileSync('git', args, { cwd: lifeRepo, encoding: 'utf8', windowsHide: true }).trim();
  }

  function writeLife(lines: string[]): void {
    writeFileSync(path.join(lifeRepo, lifeFile), `${lines.join('\n')}\n`, 'utf8');
  }

  function openLife(): Core {
    process.env.NEST_AUTO_RESUME = '0';
    return createCore({
      dbPath: lifeDb,
      worktreesRoot: path.join(lifeRoot, 'worktrees'),
      fakeHarnessScript,
      sessions: {
        snapshotIntervalMs: 0,
        pasteSubmitDelayMs: 0,
        spawnPty: () => {
          const pty = new FakePty();
          ptys.push(pty);
          return pty;
        },
      },
    });
  }

  /** Creates a note on a workspace line of the unstaged view. */
  async function noteOn(line: number, body: string) {
    return live.comments.create({
      taskId: lifeTaskId,
      filePath: lifeFile,
      line,
      side: 'new',
      body,
      anchor: { mode: 'unstaged' },
    });
  }

  beforeAll(async () => {
    mkdirSync(lifeRepo, { recursive: true });
    lifeGit(['init', '-b', 'main']);
    lifeGit(['config', 'user.name', 'Nest']);
    lifeGit(['config', 'user.email', 'nest@example.com']);
    writeLife(['one', 'two', 'three']);
    lifeGit(['add', '-A']);
    lifeGit(['commit', '-m', 'init']);

    live = openLife();
    const { project } = await live.projects.add(lifeRepo);
    lifeTaskId = live.tasks.ensureCheckout(project.id).id;
  });

  afterAll(() => {
    live.close();
    delete process.env.NEST_AUTO_RESUME;
  });

  it('starts every new note unsent', async () => {
    writeLife(['one', 'two', 'three', 'four']);
    const note = await noteOn(4, 'Does four belong here?');
    expect(note).toMatchObject({ sentAt: null, sentSessionId: null, sentSessionTitle: null });
  });

  it('records the session when one note is sent', async () => {
    const [note] = await live.comments.list(lifeTaskId, { mode: 'unstaged' });
    const session = await live.sessions.start({ taskId: lifeTaskId, harnessId: 'fake' });
    const result = live.comments.send(note!.id, session.id);
    expect(result.sent).toBe(true);

    const sent = live.comments.get(note!.id);
    expect(sent.sentAt).toBeTruthy();
    expect(sent.sentSessionId).toBe(session.id);
    expect(sent.sentSessionTitle).toBe(session.title);
  });

  it('records the session for every note in one paste', async () => {
    writeLife(['one', 'two', 'three', 'four', 'five']);
    await noteOn(5, 'Is five covered by a test?');
    const session = await live.sessions.start({ taskId: lifeTaskId, harnessId: 'fake' });
    const result = await live.comments.sendAll(lifeTaskId, session.id);
    expect(result.sent).toBe(true);

    const open = (await live.comments.list(lifeTaskId)).filter(
      (comment) => comment.status === 'open',
    );
    expect(open.length).toBeGreaterThanOrEqual(2);
    for (const comment of open) {
      expect(comment.sentAt).toBeTruthy();
      expect(comment.sentSessionId).toBe(session.id);
      expect(comment.sentSessionTitle).toBe(session.title);
    }
  });

  it('marks several notes sent at once and keeps it across a restart', async () => {
    const ids = (await live.comments.list(lifeTaskId)).map((comment) => comment.id);
    const result = live.comments.markSent({ commentIds: ids, sessionTitle: 'pi #1' });
    expect(result.updated).toBe(ids.length);

    live.close();
    live = openLife();
    const reopened = await live.comments.list(lifeTaskId);
    for (const comment of reopened) {
      expect(comment.sentAt).toBeTruthy();
      expect(comment.sentSessionTitle).toBe('pi #1');
    }
  });

  it('clears the sent state only when the body changes', async () => {
    const [note] = await live.comments.list(lifeTaskId);
    const resolved = live.comments.update(note!.id, { status: 'resolved' });
    expect(resolved.status).toBe('resolved');
    expect(resolved.sentAt).toBe(note!.sentAt);
    expect(resolved.sentSessionTitle).toBe('pi #1');

    const edited = live.comments.update(note!.id, { body: 'Rewritten request' });
    expect(edited).toMatchObject({
      status: 'resolved',
      body: 'Rewritten request',
      sentAt: null,
      sentSessionId: null,
      sentSessionTitle: null,
    });
    live.comments.update(note!.id, { status: 'open' });
  });

  /** Creates a tracked-then-committed file, then a note on a change of it. */
  async function committedNote(file: string, body: string) {
    writeFileSync(path.join(lifeRepo, file), 'alpha\nbeta\n', 'utf8');
    lifeGit(['add', '-A']);
    lifeGit(['commit', '-m', `add ${file}`]);
    writeFileSync(path.join(lifeRepo, file), 'alpha\nbeta\ngamma\n', 'utf8');
    const note = await live.comments.create({
      taskId: lifeTaskId,
      filePath: file,
      line: 3,
      side: 'new',
      body,
      anchor: { mode: 'unstaged' },
    });
    lifeGit(['add', '-A']);
    lifeGit(['commit', '-m', `${file} gamma`]);
    return note;
  }

  it('resolves the notes whose hunk left the view and keeps the live ones open', async () => {
    // This note is in history now: its file has no local change left.
    const committed = await committedNote('old.txt', 'Is gamma needed?');
    const listed = (await live.comments.list(lifeTaskId, { mode: 'unstaged' })).find(
      (comment) => comment.id === committed.id,
    );
    expect(listed?.placement).toEqual({ kind: 'outside', reason: 'committed' });

    // A note on a fresh line stays inline, one whose line disappears goes stale.
    writeLife(['one', 'two', 'three', 'four', 'five', 'six', 'seven']);
    const inline = await noteOn(6, 'Six is on screen');
    const stale = await noteOn(7, 'Seven disappears');

    // A note whose hunk moved into the index while the file keeps an unstaged
    // hunk is off-patch as `staged`, not stale: it must stay open.
    writeFileSync(path.join(lifeRepo, 'mix.txt'), 'a\nb\n', 'utf8');
    lifeGit(['add', '-A']);
    lifeGit(['commit', '-m', 'mix file']);
    writeFileSync(path.join(lifeRepo, 'mix.txt'), 'a\nb\nd\n', 'utf8');
    const stagedOnly = await live.comments.create({
      taskId: lifeTaskId,
      filePath: 'mix.txt',
      line: 3,
      side: 'new',
      body: 'd is staged',
      anchor: { mode: 'unstaged' },
    });
    lifeGit(['add', 'mix.txt']);
    writeFileSync(path.join(lifeRepo, 'mix.txt'), 'a\nb\nd\ne\n', 'utf8');

    writeLife(['one', 'two', 'three', 'four', 'five', 'six']);
    expect(
      (await live.comments.list(lifeTaskId, { mode: 'unstaged' })).find(
        (comment) => comment.id === stale.id,
      )?.placement,
    ).toEqual({ kind: 'stale' });

    const { affected } = await live.comments.bulkAction({
      taskId: lifeTaskId,
      action: 'resolve_stale',
      mode: 'unstaged',
    });
    expect(affected).toBe(2);
    expect(live.comments.get(committed.id).status).toBe('resolved');
    expect(live.comments.get(stale.id).status).toBe('resolved');
    expect(live.comments.get(inline.id).status).toBe('open');
    // A note whose hunk merely moved into the index is not stale: it stays open.
    expect(live.comments.get(stagedOnly.id).status).toBe('open');
  });

  it('clears the resolved notes and keeps the open ones', async () => {
    const before = await live.comments.list(lifeTaskId);
    const resolved = before.filter((comment) => comment.status === 'resolved');
    expect(resolved.length).toBe(2);

    const { affected } = await live.comments.bulkAction({
      taskId: lifeTaskId,
      action: 'clear_resolved',
    });
    expect(affected).toBe(resolved.length);
    const after = await live.comments.list(lifeTaskId);
    expect(after.every((comment) => comment.status === 'open')).toBe(true);
    for (const comment of resolved) {
      expect(after.map((item) => item.id)).not.toContain(comment.id);
    }
  });

  it('clears the stale notes and keeps the ones on the patch', async () => {
    const committed = await committedNote('gone.txt', 'z is in history');
    writeLife(['one', 'two', 'three', 'four', 'five', 'six', 'eight']);
    const inline = await noteOn(7, 'Eight is on screen');

    const { affected } = await live.comments.bulkAction({
      taskId: lifeTaskId,
      action: 'clear_stale',
      mode: 'unstaged',
    });
    expect(affected).toBeGreaterThanOrEqual(1);
    const after = await live.comments.list(lifeTaskId, { mode: 'unstaged' });
    expect(after.map((comment) => comment.id)).toContain(inline.id);
    expect(after.map((comment) => comment.id)).not.toContain(committed.id);
  });

  it('clears every note of the task', async () => {
    const { affected } = await live.comments.bulkAction({
      taskId: lifeTaskId,
      action: 'clear_all',
    });
    expect(affected).toBeGreaterThanOrEqual(1);
    expect(await live.comments.list(lifeTaskId)).toEqual([]);
  });

  it('reports an unknown task instead of touching another one', async () => {
    await expect(
      live.comments.bulkAction({ taskId: 'missing-task', action: 'clear_all' }),
    ).rejects.toMatchObject({ code: 'task_not_found' });
  });

  it('marks a whole batch in one transaction and counts only real rows', async () => {
    await noteOn(7, 'Eight again');
    await noteOn(7, 'And a second one');
    const ids = (await live.comments.list(lifeTaskId)).map((comment) => comment.id);
    expect(ids.length).toBeGreaterThanOrEqual(2);

    const { updated } = live.comments.markSent({
      commentIds: [...ids, 'missing-comment'],
      sessionTitle: 'pi #2',
    });
    expect(updated).toBe(ids.length);
    // One timestamp for the batch: the rows are written together, not one by one.
    const stamps = new Set(ids.map((id) => live.comments.get(id).sentAt));
    expect(stamps.size).toBe(1);
    for (const id of ids) expect(live.comments.get(id).sentSessionTitle).toBe('pi #2');
  });
});

/**
 * Placement is the hot path of a file switch: it must cost one diff per file
 * that carries a note, never a whole-repository diff, and a `both` answer
 * already covers the local change of the file it belongs to.
 */
describe('W4 · placement diffs only the files that carry notes', () => {
  const placeRepo = path.join(tempRoot, 'place-repo');
  let placeTaskId = '';
  let committedId = '';
  let viewedId = '';
  let outsideId = '';
  let otherModeId = '';
  let stagedId = '';

  /** Sixty numbered lines, so a change on line 1 and a note on line 40 differ. */
  function numbered(count: number): string[] {
    return Array.from({ length: count }, (_, index) => `line ${index + 1}`);
  }

  function writeIn(name: string, lines: string[]): void {
    writeFileSync(path.join(placeRepo, name), `${lines.join('\n')}\n`, 'utf8');
  }

  function placementOf(list: CommentView[], id: string): unknown {
    const found = list.find((item) => item.id === id);
    if (!found) throw new Error(`comment ${id} is not listed`);
    return found.placement;
  }

  beforeAll(async () => {
    mkdirSync(placeRepo, { recursive: true });
    git(['init', '-b', 'main'], placeRepo);
    git(['config', 'user.name', 'Nest'], placeRepo);
    git(['config', 'user.email', 'nest@example.com'], placeRepo);
    writeIn('history.txt', ['keep']);
    writeIn('wide.txt', numbered(60));
    writeIn('far.txt', numbered(60));
    writeIn('mode.txt', numbered(60));
    writeIn('indexed.txt', ['i01']);
    git(['add', '.'], placeRepo);
    git(['commit', '-m', 'init'], placeRepo);

    const { project } = await core!.projects.add(placeRepo);
    placeTaskId = core!.tasks.ensureCheckout(project.id).id;

    // A note whose hunk was committed: nothing local is left to draw it.
    writeIn('history.txt', ['keep', 'extra']);
    committedId = (
      await core!.comments.create({
        taskId: placeTaskId,
        filePath: 'history.txt',
        line: 2,
        side: 'new',
        body: 'Is extra covered?',
        anchor: { mode: 'both' },
      })
    ).id;
    git(['add', 'history.txt'], placeRepo);
    git(['commit', '-m', 'keep extra'], placeRepo);

    // A note 19 rows from the only change of another file: the whole-tree patch
    // the panel used to read keeps three context rows, so the note stays
    // off-patch even though a wide one-file diff would draw its line.
    writeIn('far.txt', ['LINE 1', ...numbered(60).slice(1)]);
    outsideId = (
      await core!.comments.create({
        taskId: placeTaskId,
        filePath: 'far.txt',
        line: 20,
        side: 'new',
        body: 'What about line 20?',
        anchor: { mode: 'both' },
      })
    ).id;

    // The viewed file is read alone with its wide context, so its own note on
    // line 20 sits on a drawn row.
    writeIn('wide.txt', ['LINE 1', ...numbered(60).slice(1)]);
    viewedId = (
      await core!.comments.create({
        taskId: placeTaskId,
        filePath: 'wide.txt',
        line: 20,
        side: 'new',
        body: 'Does line 20 still belong here?',
        anchor: { mode: 'both' },
      })
    ).id;

    // A note written against another comparison, on a line off this patch.
    writeIn('mode.txt', ['LINE 1', ...numbered(60).slice(1)]);
    otherModeId = (
      await core!.comments.create({
        taskId: placeTaskId,
        filePath: 'mode.txt',
        line: 40,
        side: 'new',
        body: 'Written against the staged view',
        anchor: { mode: 'staged' },
      })
    ).id;

    // A note whose whole change sits in the index.
    writeIn('indexed.txt', ['INDEX 01']);
    git(['add', 'indexed.txt'], placeRepo);
    stagedId = (
      await core!.comments.create({
        taskId: placeTaskId,
        filePath: 'indexed.txt',
        line: 1,
        side: 'new',
        body: 'Is the staged text right?',
        anchor: { mode: 'both' },
      })
    ).id;
  });

  it('places a task whose notes all went stale without asking git for a diff', async () => {
    const staleRepo = path.join(tempRoot, 'stale-repo');
    mkdirSync(staleRepo, { recursive: true });
    git(['init', '-b', 'main'], staleRepo);
    git(['config', 'user.name', 'Nest'], staleRepo);
    git(['config', 'user.email', 'nest@example.com'], staleRepo);
    writeFileSync(path.join(staleRepo, 'a.txt'), 'alpha\n', 'utf8');
    git(['add', '.'], staleRepo);
    git(['commit', '-m', 'init'], staleRepo);

    const { project } = await core!.projects.add(staleRepo);
    const staleTask = core!.tasks.ensureCheckout(project.id);
    const note = await core!.comments.create({
      taskId: staleTask.id,
      filePath: 'a.txt',
      line: 1,
      side: 'new',
      body: 'Is alpha enough?',
    });
    // The anchored text is gone, so no patch can ever draw the note again.
    writeFileSync(path.join(staleRepo, 'a.txt'), 'ALPHA\n', 'utf8');

    const diff = vi.spyOn(core!.git, 'diff');
    let list: CommentView[];
    let calls: Array<[string, { mode?: DiffMode; path?: string } | undefined]>;
    try {
      list = await core!.comments.list(staleTask.id, { mode: 'both', path: 'a.txt' });
      calls = diff.mock.calls.map((call) => call as [string, { mode?: DiffMode } | undefined]);
    } finally {
      diff.mockRestore();
    }
    expect(list!).toHaveLength(1);
    expect(list![0]).toMatchObject({ id: note.id, stale: true, placement: { kind: 'stale' } });
    expect(calls!).toEqual([]);
  });

  it('answers one exact reason per file and reuses the both patch', async () => {
    const diff = vi.spyOn(core!.git, 'diff');
    const diffPaths = vi.spyOn(core!.git, 'diffPaths');
    let list: CommentView[];
    let requests: Array<{ mode?: DiffMode; path?: string }>;
    let batches: Array<{ mode?: DiffMode; paths: readonly string[] }>;
    try {
      list = await core!.comments.list(placeTaskId, { mode: 'both', path: 'wide.txt' });
      requests = diff.mock.calls.map(([, request]) => request ?? {});
      batches = diffPaths.mock.calls.map(([, request]) => request);
    } finally {
      diff.mockRestore();
      diffPaths.mockRestore();
    }

    expect(placementOf(list, outsideId)).toEqual({ kind: 'outside', reason: 'not_in_patch' });
    expect(placementOf(list, viewedId)).toEqual({ kind: 'inline' });
    expect(placementOf(list, committedId)).toEqual({ kind: 'outside', reason: 'committed' });
    expect(placementOf(list, otherModeId)).toEqual({ kind: 'outside', reason: 'other_mode' });
    // The staged side of `both` draws this one, so it needs no reason.
    expect(placementOf(list, stagedId)).toEqual({ kind: 'inline' });

    // The viewed file keeps its own diff, and the other noted files travel in
    // one batched pathspec call: no per-file diff, no whole-repository diff, and
    // no file asked twice (a `both` answer already tells the local change).
    expect(requests).toEqual([{ mode: 'both', path: 'wide.txt' }]);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.mode).toBe('both');
    expect([...(batches[0]?.paths ?? [])].sort()).toEqual([
      'far.txt',
      'history.txt',
      'indexed.txt',
      'mode.txt',
    ]);

    // In the unstaged view the same file has nothing left to draw locally.
    const unstaged = await core!.comments.list(placeTaskId, {
      mode: 'unstaged',
      path: 'wide.txt',
    });
    expect(placementOf(unstaged, stagedId)).toEqual({ kind: 'outside', reason: 'staged' });
  });
});
