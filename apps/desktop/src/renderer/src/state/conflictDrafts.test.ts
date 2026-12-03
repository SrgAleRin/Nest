import { describe, expect, it } from 'vitest';
import {
  parseConflictBlocks,
  type ConflictIndexEntry,
  type ConflictReadResult,
  type ConflictSnapshot,
} from '@nest/shared';
import {
  EMPTY_CONFLICT_DRAFT,
  acceptedConflictBlock,
  acceptedConflictProposal,
  conflictDraftKey,
  conflictMoved,
  conflictSnapshotRef,
  createConflictDraftsStore,
  editedConflictDraft,
  loadedConflictDraft,
  markedConflictDraft,
  refreshedConflictDraft,
  rejectedConflictProposal,
  reloadedConflictDraft,
  requestedConflictDelegation,
  savedConflictDraft,
  stagedConflictDraft,
  undoneConflictDraft,
} from './conflictDrafts';
import { delegationBlocksForSelection, type ConflictDelegationRequest } from './conflictDelegation';
import type { ConflictDraftEntry } from './conflictDrafts';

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
    snapshot: snapshot({
      path: patch.path ?? 'src/server.ts',
      fileHash: patch.fileHash ?? 'hash-1',
      indexEntries: patch.indexEntries ?? INDEX,
    }),
    text,
    blocks: parseConflictBlocks(text).blocks,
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
      const once = editedConflictDraft(loaded, 'first\n');
      const twice = editedConflictDraft(once, 'second\n');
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
      expect(block !== null && block.supported ? block.blocks[0]?.ambiguous : null).toBe(true);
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
      expect(result !== null && result.supported ? result.text : null).toBe(ONE_BLOCK);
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

  describe('delegation and proposal review', () => {
    /** The request a panel would send for this entry, bound to its revision. */
    function delegation(
      entry: ConflictDraftEntry,
      patch: Partial<ConflictDelegationRequest> = {},
    ): ConflictDelegationRequest {
      const selectedBlockIds = patch.selectedBlockIds ?? ['block-0'];
      return {
        requestId: 'req-1',
        mode: 'blocks',
        selectedBlockIds,
        instruction: '',
        snapshotRef:
          entry.readResult === null
            ? { fileHash: null, indexEntries: [] }
            : conflictSnapshotRef(entry.readResult),
        draftRevision: entry.revision,
        blocks: delegationBlocksForSelection(entry.draftText, selectedBlockIds),
        fileText: null,
        ...patch,
      };
    }

    /** The answer a fake agent gives for the blocks of one request. */
    function answer(
      blocks: ReadonlyArray<{ blockId: string; replacement: string }>,
      requestId = 'req-1',
    ): string {
      return JSON.stringify({ requestId, blocks });
    }

    it('keeps the request and applies nothing until the user accepts', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      const request = delegation(store.get('task-a', 'src/a.ts'));
      store.requestDelegation('task-a', 'src/a.ts', request);

      expect(store.get('task-a', 'src/a.ts').delegation?.requestId).toBe('req-1');
      const reviewed = store.reviewProposal(
        'task-a',
        'src/a.ts',
        answer([{ blockId: 'block-0', replacement: 'resolved 0\n' }]),
      );
      expect(reviewed.ok).toBe(true);
      // Reviewing is not applying: the draft still holds every marker.
      expect(store.get('task-a', 'src/a.ts').draftText).toBe(TWO_BLOCKS);
      expect(store.get('task-a', 'src/a.ts').dirty).toBe(false);
      expect(store.get('task-a', 'src/a.ts').proposal).not.toBeNull();
    });

    it('leaves the neighbouring block and the manual edits alone', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      // The user already edited the file by hand around the blocks.
      const edited = TWO_BLOCKS.replace('start', 'start (edited by hand)').replace(
        'end',
        'end (edited by hand)',
      );
      store.edit('task-a', 'src/a.ts', edited);
      const request = delegation(store.get('task-a', 'src/a.ts'), {
        selectedBlockIds: ['block-0', 'block-1'],
      });
      store.requestDelegation('task-a', 'src/a.ts', request);
      expect(
        store.reviewProposal(
          'task-a',
          'src/a.ts',
          answer([
            { blockId: 'block-0', replacement: 'resolved 0\n' },
            { blockId: 'block-1', replacement: 'resolved 1\n' },
          ]),
        ).ok,
      ).toBe(true);

      // Accept one block of the answer only.
      store.acceptProposal('task-a', 'src/a.ts', 'block-0');
      const partial = store.get('task-a', 'src/a.ts');
      expect(partial.draftText).toContain('resolved 0');
      expect(partial.draftText).not.toContain('theirs 1');
      // The other block keeps its markers and both of its sides.
      expect(partial.draftText).toContain(
        '<<<<<<< HEAD\nmine 2\n=======\ntheirs 2\n>>>>>>> origin/main',
      );
      // The edits outside the blocks survive.
      expect(partial.draftText).toContain('start (edited by hand)');
      expect(partial.draftText).toContain('end (edited by hand)');
      // The rest of the answer is still waiting for review.
      expect(partial.proposal?.appliedBlockIds).toEqual(['block-0']);
      expect(partial.delegation).not.toBeNull();

      // Undo before save puts the replaced block back.
      store.undo('task-a', 'src/a.ts');
      expect(store.get('task-a', 'src/a.ts').draftText).toBe(edited);
    });

    it('applies the rest of the answer when the last block is accepted', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      store.requestDelegation('task-a', 'src/a.ts', delegation(store.get('task-a', 'src/a.ts')));
      const reviewed = store.reviewProposal(
        'task-a',
        'src/a.ts',
        answer([{ blockId: 'block-0', replacement: 'resolved 0\n' }]),
      );
      expect(reviewed.ok).toBe(true);

      store.acceptProposal('task-a', 'src/a.ts');
      const entry = store.get('task-a', 'src/a.ts');
      expect(entry.draftText).toBe(
        'start\nresolved 0\nmiddle\n<<<<<<< HEAD\nmine 2\n=======\ntheirs 2\n>>>>>>> origin/main\nend\n',
      );
      // Accepting the whole answer closes it and the request with it.
      expect(entry.proposal).toBeNull();
      expect(entry.delegation).toBeNull();
      expect(entry.dirty).toBe(true);
      // Unity: nothing was saved or staged by accepting.
      expect(entry.savedText).toBe(TWO_BLOCKS);
      expect(entry.undoStack).toHaveLength(1);
    });

    it('replaces the whole draft with a file proposal, undoably', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      store.requestDelegation(
        'task-a',
        'src/a.ts',
        delegation(store.get('task-a', 'src/a.ts'), {
          mode: 'file',
          selectedBlockIds: [],
          fileText: TWO_BLOCKS,
        }),
      );
      const reviewed = store.reviewProposal(
        'task-a',
        'src/a.ts',
        JSON.stringify({ requestId: 'req-1', replacementText: 'the whole file, resolved\n' }),
      );
      expect(reviewed.ok).toBe(true);
      // The comparison runs on the draft, which is untouched by the review.
      expect(store.get('task-a', 'src/a.ts').draftText).toBe(TWO_BLOCKS);

      store.acceptProposal('task-a', 'src/a.ts');
      const entry = store.get('task-a', 'src/a.ts');
      expect(entry.draftText).toBe('the whole file, resolved\n');
      expect(entry.dirty).toBe(true);
      expect(entry.proposal).toBeNull();

      store.undo('task-a', 'src/a.ts');
      expect(store.get('task-a', 'src/a.ts').draftText).toBe(TWO_BLOCKS);
    });

    it('rejects an answer and keeps both the draft and the request', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      store.requestDelegation('task-a', 'src/a.ts', delegation(store.get('task-a', 'src/a.ts')));
      expect(
        store.reviewProposal(
          'task-a',
          'src/a.ts',
          answer([{ blockId: 'block-0', replacement: 'resolved 0\n' }]),
        ).ok,
      ).toBe(true);

      store.rejectProposal('task-a', 'src/a.ts');
      const entry = store.get('task-a', 'src/a.ts');
      expect(entry.proposal).toBeNull();
      expect(entry.draftText).toBe(TWO_BLOCKS);
      expect(entry.dirty).toBe(false);
      // Rejecting is not giving up: another answer can still be pasted.
      expect(entry.delegation?.requestId).toBe('req-1');
    });

    it('refuses a wrong, unselected or stale answer and never applies it', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      store.requestDelegation('task-a', 'src/a.ts', delegation(store.get('task-a', 'src/a.ts')));

      const wrongRequest = store.reviewProposal(
        'task-a',
        'src/a.ts',
        answer([{ blockId: 'block-0', replacement: 'x\n' }], 'req-2'),
      );
      expect(wrongRequest.ok).toBe(false);

      const unselected = store.reviewProposal(
        'task-a',
        'src/a.ts',
        answer([{ blockId: 'block-1', replacement: 'x\n' }]),
      );
      expect(unselected.ok).toBe(false);

      const marker = store.reviewProposal(
        'task-a',
        'src/a.ts',
        answer([
          { blockId: 'block-0', replacement: '<<<<<<< HEAD\nmine\n=======\nx\n>>>>>>> y\n' },
        ]),
      );
      expect(marker.ok).toBe(false);

      // The draft moved after the request: the answer is stale now.
      store.edit('task-a', 'src/a.ts', 'my own result\n');
      const stale = store.reviewProposal(
        'task-a',
        'src/a.ts',
        answer([{ blockId: 'block-0', replacement: 'x\n' }]),
      );
      expect(stale.ok).toBe(false);
      if (!stale.ok) expect(stale.code).toBe('stale_draft');

      const entry = store.get('task-a', 'src/a.ts');
      expect(entry.draftText).toBe('my own result\n');
      expect(entry.proposal).toBeNull();
    });

    it('follows a watcher read of a clean draft and drops its request with it', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      store.requestDelegation('task-a', 'src/a.ts', delegation(store.get('task-a', 'src/a.ts')));

      // Somebody else resolved the file while the agent was thinking. The draft
      // was clean, so it follows the file and the stale request goes away.
      store.load('task-a', 'src/a.ts', read('resolved elsewhere\n', { fileHash: 'hash-2' }));
      const entry = store.get('task-a', 'src/a.ts');
      expect(entry.draftText).toBe('resolved elsewhere\n');
      expect(entry.delegation).toBeNull();

      const reviewed = store.reviewProposal(
        'task-a',
        'src/a.ts',
        answer([{ blockId: 'block-0', replacement: 'x\n' }]),
      );
      expect(reviewed.ok).toBe(false);
      if (!reviewed.ok) expect(reviewed.code).toBe('no_request');
      expect(store.get('task-a', 'src/a.ts').draftText).toBe('resolved elsewhere\n');
    });

    it('refuses a dirty draft as soon as the file changes externally', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      store.edit('task-a', 'src/a.ts', 'draft\n');
      store.requestDelegation('task-a', 'src/a.ts', delegation(store.get('task-a', 'src/a.ts')));
      store.load('task-a', 'src/a.ts', read('changed\n', { fileHash: 'hash-2' }));

      const reviewed = store.reviewProposal(
        'task-a',
        'src/a.ts',
        answer([{ blockId: 'block-0', replacement: 'x\n' }]),
      );
      expect(reviewed.ok).toBe(false);
      if (!reviewed.ok) expect(reviewed.code).toBe('external_change');
      expect(store.get('task-a', 'src/a.ts').draftText).toBe('draft\n');
    });

    it('stops accepting once the draft moved after the review', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      store.requestDelegation('task-a', 'src/a.ts', delegation(store.get('task-a', 'src/a.ts')));
      expect(
        store.reviewProposal(
          'task-a',
          'src/a.ts',
          answer([{ blockId: 'block-0', replacement: 'resolved 0\n' }]),
        ).ok,
      ).toBe(true);

      store.edit('task-a', 'src/a.ts', 'rewritten by hand\n');
      store.acceptProposal('task-a', 'src/a.ts');
      // The stale acceptance is a no-op, not a fuzzy apply.
      expect(store.get('task-a', 'src/a.ts').draftText).toBe('rewritten by hand\n');
    });

    it('never leaks a request or a proposal into another task or path', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      store.requestDelegation('task-a', 'src/a.ts', delegation(store.get('task-a', 'src/a.ts')));
      expect(
        store.reviewProposal(
          'task-a',
          'src/a.ts',
          answer([{ blockId: 'block-0', replacement: 'resolved 0\n' }]),
        ).ok,
      ).toBe(true);

      // The same path in another worktree knows nothing about that request.
      store.load('task-b', 'src/a.ts', read());
      expect(store.get('task-b', 'src/a.ts').delegation).toBeNull();
      const elsewhere = store.reviewProposal(
        'task-b',
        'src/a.ts',
        answer([{ blockId: 'block-0', replacement: 'x\n' }]),
      );
      expect(elsewhere.ok).toBe(false);
      if (!elsewhere.ok) expect(elsewhere.code).toBe('no_request');
      // Another path of the same task is separate as well.
      expect(store.get('task-a', 'src/b.ts').delegation).toBeNull();
      expect(store.get('task-a', 'src/b.ts').proposal).toBeNull();

      // The reviewed proposal of task a survived the switch.
      expect(store.get('task-a', 'src/a.ts').proposal).not.toBeNull();
      store.acceptProposal('task-a', 'src/a.ts');
      expect(store.get('task-a', 'src/a.ts').draftText).toContain('resolved 0');
      expect(store.get('task-b', 'src/a.ts').draftText).toBe(ONE_BLOCK);
    });

    it('drops the request and the proposal when the path is staged', () => {
      const store = createConflictDraftsStore();
      store.load('task-a', 'src/a.ts', read(TWO_BLOCKS));
      store.requestDelegation('task-a', 'src/a.ts', delegation(store.get('task-a', 'src/a.ts')));
      expect(
        store.reviewProposal(
          'task-a',
          'src/a.ts',
          answer([{ blockId: 'block-0', replacement: 'resolved 0\n' }]),
        ).ok,
      ).toBe(true);

      store.staged('task-a', 'src/a.ts');
      const entry = store.get('task-a', 'src/a.ts');
      expect(entry.staged).toBe(true);
      expect(entry.delegation).toBeNull();
      expect(entry.proposal).toBeNull();
    });

    it('exposes the pure transitions for the panel', () => {
      const loaded = loadedConflictDraft(read(TWO_BLOCKS));
      expect(loaded.revision).toBe(0);
      expect(loaded.delegation).toBeNull();
      expect(loaded.proposal).toBeNull();

      const request = delegation(loaded);
      const requested = requestedConflictDelegation(loaded, request);
      expect(requested.delegation?.requestId).toBe('req-1');

      // A reload keeps the revision climbing, so the old request cannot match.
      const reloaded = reloadedConflictDraft(requested, read('other\n', { fileHash: 'hash-2' }));
      expect(reloaded.revision).toBe(1);
      expect(reloaded.delegation).toBeNull();
      expect(reloaded.proposal).toBeNull();

      const rejected = rejectedConflictProposal(requested);
      expect(rejected).toBe(requested);
      expect(acceptedConflictProposal(requested)).toBe(requested);
    });
  });
});
