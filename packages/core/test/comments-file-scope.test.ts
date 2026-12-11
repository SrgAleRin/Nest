import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommentView, DiffMode } from '@nest/shared';
import { createCore, type Core } from '../src/index.js';
import { formatSendText } from '../src/services/comments.js';
import './gitEnv.js';

/**
 * Notes scoped to a whole file:
 *
 * - the row carries the sentinel line fields and no anchor at all, so it is
 *   never re-anchored and never turns stale;
 * - the placement is `file` while the file is on the viewed patch, and an
 *   `outside` reason taken from the local change of that file otherwise;
 * - the sent text labels the file instead of a line range.
 */

const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-comments-file-')));
const repoPath = path.join(tempRoot, 'repo');
const dbPath = path.join(tempRoot, 'nest.db');

/** Files of the fixture, each with its own way of being (or not being) changed. */
const alpha = 'src/alpha.txt';
const stagedOnly = 'src/staged.txt';
const committed = 'src/committed.txt';
const otherSide = 'src/other.txt';

let core: Core | null = null;
let projectId = '';
let taskId = '';

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: repoPath, encoding: 'utf8', windowsHide: true }).trim();
}

function write(filePath: string, lines: string[]): void {
  const full = path.join(repoPath, filePath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
}

async function list(mode: DiffMode): Promise<CommentView[]> {
  return core!.comments.list(taskId, { mode });
}

async function find(commentId: string, mode: DiffMode): Promise<CommentView> {
  const found = (await list(mode)).find((item) => item.id === commentId);
  if (!found) throw new Error(`comment ${commentId} is not listed`);
  return found;
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Nest']);
  git(['config', 'user.email', 'nest@example.com']);
  write(alpha, ['alpha one', 'alpha two', 'alpha three']);
  write(stagedOnly, ['staged one']);
  write(committed, ['committed one']);
  write(otherSide, ['other one']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);

  core = createCore({
    dbPath,
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
  const { project } = await core.projects.add(repoPath);
  projectId = project.id;
  taskId = core.tasks.ensureCheckout(projectId).id;
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('file note storage', () => {
  it('stores a note about the whole file without an anchor', async () => {
    write(alpha, ['alpha one', 'alpha two', 'alpha three', 'alpha four']);

    const note = await core!.comments.create({
      taskId,
      filePath: alpha,
      scope: 'file',
      body: 'This file needs a header comment',
    });

    expect(note).toMatchObject({
      filePath: alpha,
      scope: 'file',
      line: 1,
      endLine: 1,
      side: 'new',
      stale: false,
      excerpt: null,
      anchorMode: null,
    });

    const row = core!.db
      .prepare(
        `SELECT line, end_line, side, anchor_text, anchor_mode, anchor_base, anchor_staged, scope
           FROM review_comments WHERE id = ?`,
      )
      .get(note.id) as Record<string, unknown>;
    expect(row).toEqual({
      line: 1,
      end_line: 1,
      side: 'new',
      anchor_text: null,
      anchor_mode: null,
      anchor_base: null,
      anchor_staged: 0,
      scope: 'file',
    });
  });

  it('places it on the file while that file is on the viewed patch', async () => {
    const [note] = await list('both');
    expect(note).toMatchObject({ scope: 'file', placement: { kind: 'file' } });
    expect(note).not.toHaveProperty('stale', true);

    // The unstaged view shows the same change, so the note stays on the file.
    expect((await list('unstaged'))[0]).toMatchObject({
      scope: 'file',
      placement: { kind: 'file' },
    });
  });

  it('is never re-anchored and never turns stale when the content changes', async () => {
    const before = await list('both');
    const id = before[0]!.id;

    write(alpha, ['completely', 'different', 'content']);
    const after = await find(id, 'both');
    expect(after).toMatchObject({ scope: 'file', stale: false, placement: { kind: 'file' } });
  });

  it('formats the note as a file reference instead of a line range', async () => {
    const note = await core!.comments.get((await list('both'))[0]!.id);
    // Same shape as a line note (`header`, blank line, body, blank line), only
    // the anchor label differs.
    expect(formatSendText(note)).toBe(`Review comment — ${alpha} (file)\n\n${note.body}\n`);
  });

  it('sorts a file note before the line notes of the same file', async () => {
    // The line note is created last but must still come after the file note.
    const line = await core!.comments.create({
      taskId,
      filePath: alpha,
      line: 2,
      side: 'new',
      body: 'Line two is off',
    });
    const listed = (await list('both')).filter((item) => item.filePath === alpha);
    expect(listed.map((item) => item.scope)).toEqual(['file', 'line']);
    expect(listed[1]!.id).toBe(line.id);
  });
});

describe('file note placement outside the viewed patch', () => {
  it('reports a change that only sits in the index as staged', async () => {
    write(stagedOnly, ['staged one', 'staged two']);
    git(['add', stagedOnly]);
    const note = await core!.comments.create({
      taskId,
      filePath: stagedOnly,
      scope: 'file',
      body: 'Whole file review',
    });

    expect(await find(note.id, 'unstaged')).toMatchObject({
      scope: 'file',
      stale: false,
      placement: { kind: 'outside', reason: 'staged' },
    });
    // The staged view does show it, so the note is on the file there.
    expect(await find(note.id, 'staged')).toMatchObject({ placement: { kind: 'file' } });
  });

  it('reports a file with nothing left locally as committed', async () => {
    write(committed, ['committed one', 'committed two']);
    const note = await core!.comments.create({
      taskId,
      filePath: committed,
      scope: 'file',
      body: 'Committed review',
    });
    git(['add', committed]);
    git(['commit', '-m', 'write committed file']);

    expect(await find(note.id, 'both')).toMatchObject({
      scope: 'file',
      stale: false,
      placement: { kind: 'outside', reason: 'committed' },
    });
  });

  it('reports a file absent from this mode but changed on the other side', async () => {
    write(otherSide, ['other one', 'other two']);
    const note = await core!.comments.create({
      taskId,
      filePath: otherSide,
      scope: 'file',
      body: 'Only in the workspace',
    });

    // `staged` compares HEAD with the index, where this file has no change.
    expect(await find(note.id, 'staged')).toMatchObject({
      placement: { kind: 'outside', reason: 'file_not_in_diff' },
    });
    expect(await find(note.id, 'unstaged')).toMatchObject({ placement: { kind: 'file' } });

    // `clear_stale` keeps it: only a committed note, or one whose anchored text
    // is gone, is stray. The stale line notes of the other files still go.
    const before = (await list('staged')).length;
    const result = await core!.comments.bulkAction({
      taskId,
      action: 'clear_stale',
      mode: 'staged',
    });
    expect(result.affected).toBeLessThan(before);
    expect(await find(note.id, 'staged')).toMatchObject({
      placement: { kind: 'outside', reason: 'file_not_in_diff' },
    });
  });
});

describe('file note paths', () => {
  it('refuses a path that leaves the workspace', async () => {
    await expect(
      core!.comments.create({ taskId, filePath: '../outside.txt', scope: 'file', body: 'nope' }),
    ).rejects.toMatchObject({ code: 'invalid_path' });

    await expect(
      core!.comments.create({
        taskId,
        filePath: path.join(repoPath, 'inside.txt'),
        scope: 'file',
        body: 'nope',
      }),
    ).rejects.toMatchObject({ code: 'invalid_path' });
  });
});
