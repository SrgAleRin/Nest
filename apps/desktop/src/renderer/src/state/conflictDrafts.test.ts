import { describe, expect, it } from 'vitest';
import {
  parseConflictBlocks,
  type ConflictIndexEntry,
  type ConflictReadResult,
  type ConflictSnapshot,
} from '@nest/shared';
import {
  EMPTY_CONFLICT_DRAFT,
  MAX_UNDO_BYTES,
  acceptedConflictBlock,
  conflictDraftDirty,
  conflictDraftKey,
  conflictMoved,
  conflictSnapshotRef,
  createConflictDraftsStore,
  editedConflictDraft,
  loadedConflictDraft,
  markedConflictDraft,
  refreshedConflictDraft,
  savedConflictDraft,
  stagedConflictDraft,
  undoneConflictDraft,
} from './conflictDrafts';

const INDEX: ConflictIndexEntry[] = [
  { stage: 1, mode: '100644', oid: 'base-oid' },
  { stage: 2, mode: '100644', oid: 'current-oid' },
  { stage: 3, mode: '100644', oid: 'incoming-oid' },
];

function snapshot(patch: Partial<ConflictSnapshot> = {}): ConflictSnapshot {
  return {
    taskId: 'task-a',
    path: 'src/server.ts',
    exists: true,
    fileHash: 'hash-1',
    eol: 'lf',
    hasBom: false,
    encoding: 'utf-8',
    indexEntries: INDEX,
    unmerged: true,
    operation: 'merge',
    currentRoleLabel: 'HEAD (current branch)',
    incomingRoleLabel: 'origin/main (incoming)',
    ...patch,
  };
}

const ONE_BLOCK = [
  "import express from 'express';",
  '',
  '<<<<<<< HEAD',
  'const port = 3000;',
  '=======',
  'const port = 8080;',
  '>>>>>>> origin/main',
  '',
  'export const app = express();',
  '',
].join('\n');

const TWO_BLOCKS = [
  'start',
  '<<<<<<< HEAD',
  'mine 1',
  '=======',
  'theirs 1',
  '>>>>>>> origin/main',
  'middle',
  '<<<<<<< HEAD',
  'mine 2',
  '=======',
  'theirs 2',
  '>>>>>>> origin/main',
  'end',
  '',
].join('\n');

/** A read of a path that can be edited here. */
function read(
  text: string = ONE_BLOCK,
  patch: { fileHash?: string; indexEntries?: ConflictIndexEntry[]; path?: string } = {},
): ConflictReadResult {
  return {
    supported: true,
    unchanged: false,
    snapshot: snapshot({
      path: patch.path ?? 'src/server.ts',
      fileHash: patch.fileHash ?? 'hash-1',
      indexEntries: patch.indexEntries ?? INDEX,
    }),
    text,
    currentFileText: null,
    incomingFileText: null,
    baseFileText: null,
    markerLength: 7,
  };
}

/** A read of a path that has to be finished elsewhere. */
function unsupported(
  reason: 'binary' | 'not_unmerged',
  message = 'nothing to resolve here',
): ConflictReadResult {
  return { supported: false, snapshot: snapshot(), reason, message };
}

describe('conflict drafts', () => {
  describe('silent refresh', () => {
    it('follows the file while the draft is clean', () => {
      const loaded = loadedConflictDraft(read());
      expect(loaded.draftText).toBe(ONE_BLOCK);
      expect(loaded.savedText).toBe(ONE_BLOCK);
      expect(loaded.dirty).toBe(false);
      expect(loaded.undoStack).toEqual([]);
      expect(loaded.externalChange).toBe(false);

      const next = 'the file somebody else just wrote\n';
      const refreshed = refreshedConflictDraft(loaded, read(next, { fileHash: 'hash-2' }));
      expect(refreshed.draftText).toBe(next);
      expect(refreshed.savedText).toBe(next);
      expect(refreshed.readResult?.snapshot.fileHash).toBe('hash-2');
      // A clean editor never shows a banner: there is no draft to lose.
      expect(refreshed.externalChange).toBe(false);
    });

    it('applies an index change silently while the draft is clean', () => {
      const loaded = loadedConflictDraft(read());
      const moved = refreshedConflictDraft(
        loaded,
        read(ONE_BLOCK, { indexEntries: INDEX.slice(0, 2) }),
      );
      // Clean means silent: the new read is what the editor shows.
      expect(moved.externalChange).toBe(false);
      expect(moved.draftText).toBe(ONE_BLOCK);
      expect(moved.readResult?.snapshot.indexEntries).toEqual(INDEX.slice(0, 2));
    });

    it('reports a moved snapshot and ignores an unchanged one', () => {
      expect(conflictMoved(read(), read())).toBe(false);
      expect(conflictMoved(read(), read(ONE_BLOCK, { fileHash: 'hash-2' }))).toBe(true);
      expect(conflictMoved(read(), read(ONE_BLOCK, { indexEntries: INDEX.slice(0, 1) }))).toBe(
        true,
      );
      // A path that stopped being unmerged is a change too.
      expect(conflictMoved(read(), unsupported('not_unmerged'))).toBe(true);
      // The first read is never "moved": there is nothing to compare it with.
      expect(conflictMoved(null, read())).toBe(false);
    });
  });

  describe('dirty draft', () => {
    it('is preserved when the file changes outside the editor', () => {
      const edited = editedConflictDraft(loadedConflictDraft(read()), 'my own result\n');
      expect(edited.dirty).toBe(true);
      expect(edited.savedText).toBe(ONE_BLOCK);

      const refreshed = refreshedConflictDraft(edited, read('other\n', { fileHash: 'hash-2' }));
      expect(refreshed.draftText).toBe('my own result\n');
      expect(refreshed.dirty).toBe(true);
      expect(refreshed.externalChange).toBe(true);
      // The read that arrived is parked, not applied: saving still names the
      // snapshot the draft was built on.
      expect(refreshed.pendingResult).not.toBeNull();
      expect(refreshed.readResult?.snapshot.fileHash).toBe('hash-1');
    });

    it('is untouched by a refresh that found the same snapshot', () => {
      const edited = editedConflictDraft(loadedConflictDraft(read()), 'draft\n');
      expect(refreshedConflictDraft(edited, read())).toBe(edited);
    });

    it('surfaces a conflict resolved elsewhere as an external change', () => {
      const edited = editedConflictDraft(loadedConflictDraft(read()), 'draft\n');
      const refreshed = refreshedConflictDraft(edited, unsupported('not_unmerged'));
      expect(refreshed.externalChange).toBe(true);
      expect(refreshed.draftText).toBe('draft\n');
      expect(refreshed.dirty).toBe(true);
    });

    it('goes back to clean when the user reloads from disk', () => {
      const edited = editedConflictDraft(loadedConflictDraft(read()), 'draft\n');
      const refreshed = refreshedConflictDraft(edited, read('other\n', { fileHash: 'hash-2' }));
      const reloaded = loadedConflictDraft(refreshed.pendingResult ?? read());

      expect(reloaded.draftText).toBe('other\n');
      expect(reloaded.dirty).toBe(false);
      expect(reloaded.externalChange).toBe(false);
      expect(reloaded.pendingResult).toBeNull();
      expect(reloaded.undoStack).toEqual([]);
    });
  });

  describe('undo', () => {
    it('restores the text from before the edit', () => {
      const loaded = loadedConflictDraft(read());
      const once = editedConflictDraft(loaded, 'first\n', 1000);
      const twice = editedConflictDraft(once, 'second\n', 2000);
      expect(twice.undoStack).toEqual([ONE_BLOCK, 'first\n']);

      const undone = undoneConflictDraft(twice);
      expect(undone.draftText).toBe('first\n');
      expect(undone.dirty).toBe(true);
      expect(undone.undoStack).toEqual([ONE_BLOCK]);

      const back = undoneConflictDraft(undone);
      expect(back.draftText).toBe(ONE_BLOCK);
      // Back at the saved text: not dirty any more.
      expect(back.dirty).toBe(false);
      expect(undoneConflictDraft(back)).toBe(back);
    });

    it('does nothing before the first edit and after a save', () => {
      const loaded = loadedConflictDraft(read());
      expect(undoneConflictDraft(loaded)).toBe(loaded);

      const edited = editedConflictDraft(loaded, 'result\n');
      const saved = savedConflictDraft(edited, snapshot({ fileHash: 'hash-2' }));
      expect(saved.undoStack).toEqual([]);
      expect(undoneConflictDraft(saved)).toBe(saved);
      expect(saved.dirty).toBe(false);
      expect(saved.savedText).toBe('result\n');
    });

    it('ignores an edit that changes nothing', () => {
      const loaded = loadedConflictDraft(read());
      expect(editedConflictDraft(loaded, ONE_BLOCK)).toBe(loaded);
    });

    it('coalesces typing inside 800 ms into one undo step', () => {
      let now = 1000;
      const store = createConflictDraftsStore({ now: () => now });
      store.load('task-a', 'src/a.ts', read('base\n', { path: 'src/a.ts' }));

      let text = 'base\n';
      for (const char of 'hello') {
        now += 100;
        text += char;
        store.edit('task-a', 'src/a.ts', text);
      }

      const entry = store.get('task-a', 'src/a.ts');
      expect(entry.draftText).toBe('base\nhello');
      expect(entry.undoStack).toEqual(['base\n']);
      expect(entry.lastEditAt).toBe(1500);

      store.undo('task-a', 'src/a.ts');
      const undone = store.get('task-a', 'src/a.ts');
      expect(undone.draftText).toBe('base\n');
      expect(undone.dirty).toBe(false);
      expect(undone.lastEditAt).toBeNull();
    });

    it('starts a new undo step after a pause', () => {
      let now = 1000;
      const store = createConflictDraftsStore({ now: () => now });
      store.load('task-a', 'src/a.ts', read('base', { path: 'src/a.ts' }));

      store.edit('task-a', 'src/a.ts', 'baseh');
      now += 801;
      store.edit('task-a', 'src/a.ts', 'basehi');

      const entry = store.get('task-a', 'src/a.ts');
      expect(entry.undoStack).toEqual(['base', 'baseh']);
      store.undo('task-a', 'src/a.ts');
      expect(store.get('task-a', 'src/a.ts').draftText).toBe('baseh');
      store.undo('task-a', 'src/a.ts');
      expect(store.get('task-a', 'src/a.ts').draftText).toBe('base');
    });

    it('starts a new undo step when a line break is inserted', () => {
      let now = 1000;
      const store = createConflictDraftsStore({ now: () => now });
      store.load('task-a', 'src/a.ts', read('abc', { path: 'src/a.ts' }));

      store.edit('task-a', 'src/a.ts', 'abcd');
      now += 10;
      store.edit('task-a', 'src/a.ts', 'abcd\n');

      expect(store.get('task-a', 'src/a.ts').undoStack).toEqual(['abc', 'abcd']);
    });

    it('starts a new undo step for a 200-character paste', () => {
      let now = 1000;
      const store = createConflictDraftsStore({ now: () => now });
      store.load('task-a', 'src/a.ts', read('abc', { path: 'src/a.ts' }));

      store.edit('task-a', 'src/a.ts', 'abcd');
      now += 10;
      store.edit('task-a', 'src/a.ts', `abcd${'x'.repeat(200)}`);

      expect(store.get('task-a', 'src/a.ts').undoStack).toEqual(['abc', 'abcd']);
    });

    it('drops the oldest undo entries when the byte budget is exceeded', () => {
      const large = 'a'.repeat(Math.floor(MAX_UNDO_BYTES * 0.4));
      let now = 1000;
      const store = createConflictDraftsStore({ now: () => now });
      store.load('task-a', 'src/big.ts', read(large, { path: 'src/big.ts' }));

      store.edit('task-a', 'src/big.ts', `${large}1`);
      now += 900;
      store.edit('task-a', 'src/big.ts', `${large}12`);
      now += 900;
      store.edit('task-a', 'src/big.ts', `${large}123`);

      const entry = store.get('task-a', 'src/big.ts');
      expect(entry.undoStack).toHaveLength(2);
      expect(entry.undoStack[0]).toBe(`${large}1`);
      expect(entry.undoStack[1]).toBe(`${large}12`);
      store.undo('task-a', 'src/big.ts');
      expect(store.get('task-a', 'src/big.ts').draftText).toBe(`${large}12`);
    });
  });

  describe('block buttons', () => {
    it('replaces only the block that was clicked', () => {
      const loaded = loadedConflictDraft(read(TWO_BLOCKS));
      const accepted = acceptedConflictBlock(loaded, 'block-0', 'current');

      expect(accepted.draftText).toContain('mine 1');
      expect(accepted.draftText).not.toContain('theirs 1');
      // The neighbouring block keeps its markers and both of its sides.
      expect(accepted.draftText).toContain(
        '<<<<<<< HEAD\nmine 2\n=======\ntheirs 2\n>>>>>>> origin/main',
      );
      expect(accepted.undoStack).toEqual([TWO_BLOCKS]);
      expect(accepted.dirty).toBe(true);
    });

    it('writes the chosen sides in the chosen order', () => {
      const loaded = loadedConflictDraft(read());
      const bothLater = acceptedConflictBlock(loaded, 'block-0', 'both-current-first');
      expect(bothLater.draftText).toContain('const port = 3000;\nconst port = 8080;');

      const bothNow = acceptedConflictBlock(loaded, 'block-0', 'both-incoming-first');
      expect(bothNow.draftText).toContain('const port = 8080;\nconst port = 3000;');

      const incoming = acceptedConflictBlock(loaded, 'block-0', 'incoming');
      expect(incoming.draftText).toContain('const port = 8080;');
      expect(incoming.draftText).not.toContain('const port = 3000;');
      expect(incoming.draftText).not.toContain('<<<<<<<');
    });

    it('refuses a block with ambiguous markers and an unknown id', () => {
      const nested = [
        '<<<<<<< HEAD',
        'mine',
        '<<<<<<< HEAD',
        'nested',
        '=======',
        'nested incoming',
        '>>>>>>> origin/main',
        '=======',
        'theirs',
        '>>>>>>> origin/main',
        '',
      ].join('\n');
      const loaded = loadedConflictDraft(read(nested));
      const block = loaded.readResult;
      expect(
        block !== null && block.supported && block.unchanged === false
          ? parseConflictBlocks(block.text).blocks[0]?.ambiguous
          : null,
      ).toBe(true);
      expect(acceptedConflictBlock(loaded, 'block-0', 'current')).toBe(loaded);

      const plain = loadedConflictDraft(read());
      expect(acceptedConflictBlock(plain, 'block-9', 'current')).toBe(plain);
    });
  });

  describe('save and stage', () => {
    it('drops the dirty flag and the undo stack and takes the new snapshot', () => {
      const edited = editedConflictDraft(loadedConflictDraft(read()), 'result\n');
      const saved = savedConflictDraft(edited, snapshot({ fileHash: 'hash-9' }));

      expect(saved.dirty).toBe(false);
      expect(saved.savedText).toBe('result\n');
      expect(saved.draftText).toBe('result\n');
      expect(saved.undoStack).toEqual([]);
      expect(saved.externalChange).toBe(false);
      expect(saved.readResult?.snapshot.fileHash).toBe('hash-9');
      // The text and the blocks of the read are untouched by a save.
      const result = saved.readResult;
      expect(
        result !== null && result.supported && result.unchanged === false ? result.text : null,
      ).toBe(ONE_BLOCK);
    });

    it('marks a path resolved after staging it', () => {
      const saved = savedConflictDraft(
        editedConflictDraft(loadedConflictDraft(read()), 'result\n'),
        snapshot({ unmerged: false }),
      );
      const staged = stagedConflictDraft(saved);
      expect(staged.staged).toBe(true);
      expect(staged.dirty).toBe(false);
      expect(staged.readResult).toBeNull();
    });

    it('stays resolved when a refresh no longer finds the path unmerged', () => {
      const staged = stagedConflictDraft(
        savedConflictDraft(
          editedConflictDraft(loadedConflictDraft(read()), 'result\n'),
          snapshot({ unmerged: false }),
        ),
      );
      // The watcher reports the same path as staged a moment later. Asking Git
      // gives no unmerged entries, which must not undo the resolved state.
      const refreshed = refreshedConflictDraft(staged, unsupported('not_unmerged'));
      expect(refreshed.staged).toBe(true);
      expect(refreshed.dirty).toBe(false);
      // A read of the same staged path changes nothing and does not re-render.
      expect(refreshedConflictDraft(refreshed, unsupported('not_unmerged'))).toBe(refreshed);
    });

    it('marks the draft externally changed when a save lost the race', () => {
      const edited = editedConflictDraft(loadedConflictDraft(read()), 'result\n');
      const marked = markedConflictDraft(edited);
      expect(marked.externalChange).toBe(true);
      expect(marked.draftText).toBe('result\n');
      expect(markedConflictDraft(marked)).toBe(marked);
    });

    it('names the snapshot a save has to match', () => {
      expect(conflictSnapshotRef(read())).toEqual({
        fileHash: 'hash-1',
        indexEntries: INDEX,
      });
    });
  });

  describe('store', () => {
    it('keeps the drafts of a task and a path apart', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(ONE_BLOCK, { path: 'src/a.ts' }));
      store.load('task-b', 'src/a.ts', read(ONE_BLOCK, { path: 'src/a.ts' }));

      store.edit('task-a', 'src/a.ts', 'draft of task a\n');

      expect(store.get('task-a', 'src/a.ts').draftText).toBe('draft of task a\n');
      expect(store.get('task-a', 'src/a.ts').dirty).toBe(true);
      // The same path in another task is another worktree with its own draft.
      expect(store.get('task-b', 'src/a.ts').draftText).toBe(ONE_BLOCK);
      expect(store.get('task-b', 'src/a.ts').dirty).toBe(false);
      // A path of the same task is a separate editor as well.
      expect(store.get('task-a', 'src/b.ts')).toBe(EMPTY_CONFLICT_DRAFT);
    });

    it('survives a task switch, a refresh and a stale entry', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read());
      store.edit('task-a', 'src/a.ts', 'my draft\n');

      // Coming back to the task re-reads the file; the draft is preserved.
      store.startRead('task-a', 'src/a.ts');
      store.load('task-a', 'src/a.ts', read('changed on disk\n', { fileHash: 'hash-2' }));
      const entry = store.get('task-a', 'src/a.ts');
      expect(entry.draftText).toBe('my draft\n');
      expect(entry.externalChange).toBe(true);

      store.keepDraft('task-a', 'src/a.ts');
      expect(store.get('task-a', 'src/a.ts').externalChange).toBe(false);
      expect(store.get('task-a', 'src/a.ts').draftText).toBe('my draft\n');
    });

    it('replaces the draft when the user asks for a reload', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read());
      store.edit('task-a', 'src/a.ts', 'my draft\n');
      store.reload('task-a', 'src/a.ts', read('from disk\n', { fileHash: 'hash-2' }));

      const entry = store.get('task-a', 'src/a.ts');
      expect(entry.draftText).toBe('from disk\n');
      expect(entry.dirty).toBe(false);
      expect(entry.externalChange).toBe(false);
      expect(entry.undoStack).toEqual([]);
    });

    it('applies the pure transitions through the store', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      store.acceptBlock('task-a', 'src/a.ts', 'block-1', 'incoming');
      expect(store.get('task-a', 'src/a.ts').draftText).toContain('theirs 2');
      expect(store.get('task-a', 'src/a.ts').undoStack).toHaveLength(1);

      store.undo('task-a', 'src/a.ts');
      expect(store.get('task-a', 'src/a.ts').draftText).toBe(TWO_BLOCKS);

      store.edit('task-a', 'src/a.ts', 'result\n');
      store.saved('task-a', 'src/a.ts', snapshot({ fileHash: 'hash-3' }));
      expect(store.get('task-a', 'src/a.ts').dirty).toBe(false);
      expect(store.get('task-a', 'src/a.ts').savedText).toBe('result\n');

      store.markExternal('task-a', 'src/a.ts');
      expect(store.get('task-a', 'src/a.ts').externalChange).toBe(true);

      store.staged('task-a', 'src/a.ts');
      expect(store.get('task-a', 'src/a.ts').staged).toBe(true);
      expect(store.get('task-a', 'src/a.ts').externalChange).toBe(false);
    });

    it('reports a failed read on the entry only', () => {
      const store = createConflictDraftsStore();
      store.load('task-b', 'src/b.ts', read(ONE_BLOCK, { path: 'src/b.ts' }));
      store.startRead('task-a', 'src/a.ts');
      store.fail('task-a', 'src/a.ts', 'the file is gone');

      expect(store.get('task-a', 'src/a.ts').error).toBe('the file is gone');
      expect(store.get('task-a', 'src/a.ts').loading).toBe(false);
      expect(store.get('task-b', 'src/b.ts').error).toBeNull();
    });

    it('selects only the primitive dirty flag of one path', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(ONE_BLOCK, { path: 'src/a.ts' }));
      store.load('task-a', 'src/b.ts', read(ONE_BLOCK, { path: 'src/b.ts' }));
      expect(conflictDraftDirty(store.getSnapshot(), 'task-a', 'src/a.ts')).toBe(false);
      expect(conflictDraftDirty(store.getSnapshot(), 'task-a', 'src/b.ts')).toBe(false);

      store.edit('task-a', 'src/a.ts', 'first\n');
      const whileDirty = conflictDraftDirty(store.getSnapshot(), 'task-a', 'src/a.ts');
      expect(whileDirty).toBe(true);
      // Typing again keeps the same primitive snapshot, so a boolean subscriber
      // does not render for a draft that is already dirty.
      store.edit('task-a', 'src/a.ts', 'second\n');
      expect(conflictDraftDirty(store.getSnapshot(), 'task-a', 'src/a.ts')).toBe(whileDirty);

      // A draft of another path stays false and erasing it changes nothing here.
      store.edit('task-a', 'src/b.ts', 'other draft\n');
      store.edit('task-a', 'src/b.ts', ONE_BLOCK);
      expect(conflictDraftDirty(store.getSnapshot(), 'task-a', 'src/b.ts')).toBe(false);
      expect(conflictDraftDirty(store.getSnapshot(), 'task-a', 'src/a.ts')).toBe(true);
    });

    it('notifies on every change and never for a no-op', () => {
      const store = createConflictDraftsStore();
      const seen: unknown[] = [];
      store.subscribe(() => seen.push(store.getSnapshot()));

      store.load('task-a', 'src/a.ts', read());
      expect(seen).toHaveLength(1);
      store.load('task-a', 'src/a.ts', read());
      expect(seen).toHaveLength(1);
      // Reading a path that was never loaded creates no entry.
      expect(Object.keys(store.getSnapshot())).toEqual([conflictDraftKey('task-a', 'src/a.ts')]);
    });

    it('forgets one draft or a whole task', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read());
      store.load('task-a', 'src/b.ts', read(ONE_BLOCK, { path: 'src/b.ts' }));
      store.load('task-b', 'src/a.ts', read());
      store.edit('task-a', 'src/a.ts', 'draft\n');

      store.forget('task-a', 'src/a.ts');
      expect(store.get('task-a', 'src/a.ts')).toBe(EMPTY_CONFLICT_DRAFT);

      store.forgetTask('task-a');
      expect(store.get('task-a', 'src/b.ts')).toBe(EMPTY_CONFLICT_DRAFT);
      // Another task keeps its own draft.
      expect(store.get('task-b', 'src/a.ts').draftText).toBe(ONE_BLOCK);
    });
  });
});
