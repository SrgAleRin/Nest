import { describe, expect, it } from 'vitest';
import type { DiffEditMode, DiffEditSnapshot } from '@nest/shared';
import {
  EMPTY_DIFF_DRAFT,
  createDiffDraftsStore,
  diffDraftIsCurrent,
  diffDraftKey,
  resetTaskDrafts,
  taskHasDirtyDraft,
  unavailableDiffDrafts,
  type DiffDraftsStore,
} from './diffDrafts';

const HASH_1 = '1'.repeat(64);
const HASH_2 = '2'.repeat(64);

const PATH = 'src/renderer/App.tsx';
const OTHER_PATH = 'src/renderer/main.tsx';
const TASK = 'task-a';
const OTHER_TASK = 'task-b';
const MODE: DiffEditMode = 'unstaged';

function snapshot(patch: Partial<DiffEditSnapshot> = {}): DiffEditSnapshot {
  return {
    text: 'const a = 1;\nconst b = 2;\n',
    originalText: 'const a = 0;\n',
    fileHash: HASH_1,
    ...patch,
  };
}

/** A store with one clean loaded entry, the state every case starts from. */
function loaded(
  store: DiffDraftsStore = createDiffDraftsStore(),
  patch: Partial<DiffEditSnapshot> = {},
): DiffDraftsStore {
  store.applyLoaded(TASK, PATH, MODE, snapshot(patch));
  return store;
}

function entryOf(
  store: DiffDraftsStore,
  taskId = TASK,
  path = PATH,
  mode: DiffEditMode = MODE,
): ReturnType<DiffDraftsStore['getEntry']> {
  return store.getEntry(taskId, path, mode);
}

describe('diffDraftKey', () => {
  it('separates the three parts so no draft can collide with another', () => {
    expect(diffDraftKey(TASK, PATH, 'unstaged')).not.toBe(diffDraftKey(TASK, PATH, 'both'));
    expect(diffDraftKey(TASK, PATH, MODE)).not.toBe(diffDraftKey(OTHER_TASK, PATH, MODE));
    expect(diffDraftKey(TASK, PATH, MODE)).not.toBe(diffDraftKey(TASK, OTHER_PATH, MODE));
  });
});

it('recovers dirty files missing from the current diff without mixing tasks or modes', () => {
  const store = loaded();
  store.applyLoaded(TASK, OTHER_PATH, MODE, snapshot());
  store.applyLoaded(OTHER_TASK, OTHER_PATH, MODE, snapshot());
  store.applyLoaded(TASK, OTHER_PATH, 'base', snapshot());
  store.setDraftText(TASK, PATH, MODE, 'my draft');
  store.setDraftText(OTHER_TASK, OTHER_PATH, MODE, 'other task draft');
  store.setDraftText(TASK, OTHER_PATH, 'base', 'other mode draft');

  const state = store.getSnapshot();
  const missing = [{ path: PATH, text: 'my draft' }];
  expect(unavailableDiffDrafts(state, TASK, MODE, null, new Set())).toEqual(missing);
  expect(unavailableDiffDrafts(state, TASK, MODE, PATH, new Set())).toEqual(missing);
  expect(unavailableDiffDrafts(state, TASK, MODE, OTHER_PATH, new Set())).toEqual([]);
  expect(unavailableDiffDrafts(state, TASK, MODE, null, new Set([PATH]))).toEqual([]);
});

describe('loading', () => {
  it('starts from the shared default with nothing dirty', () => {
    const entry = entryOf(createDiffDraftsStore());
    expect(entry).toBe(EMPTY_DIFF_DRAFT);
    expect(entry.dirty).toBe(false);
    expect(entry.fileHash).toBeNull();
  });

  it('a clean load takes both sides and the hash of the snapshot', () => {
    const entry = entryOf(loaded(createDiffDraftsStore()));
    expect(entry.originalText).toBe('const a = 0;\n');
    expect(entry.savedText).toBe('const a = 1;\nconst b = 2;\n');
    expect(entry.draftText).toBe('const a = 1;\nconst b = 2;\n');
    expect(entry.fileHash).toBe(HASH_1);
    expect(entry.dirty).toBe(false);
    expect(entry.externalChange).toBe(false);
    expect(entry.pendingSnapshot).toBeNull();
    expect(entry.loading).toBe(false);
    expect(entry.error).toBeNull();
  });

  it('beginLoad raises the loading flag and a failure clears it with a message', () => {
    const store = createDiffDraftsStore();
    store.beginLoad(TASK, PATH, MODE);
    expect(entryOf(store).loading).toBe(true);
    store.applyLoadError(TASK, PATH, MODE, 'diff_edit_too_large');
    const entry = entryOf(store);
    expect(entry.loading).toBe(false);
    expect(entry.error).toBe('diff_edit_too_large');
  });

  it('never emits for a read that changes nothing', () => {
    const store = loaded(createDiffDraftsStore());
    const before = store.getSnapshot();
    let emits = 0;
    store.subscribe(() => {
      emits += 1;
    });
    store.applyLoaded(TASK, PATH, MODE, snapshot());
    expect(emits).toBe(0);
    expect(store.getSnapshot()).toBe(before);
  });
});

describe('freshness and invalidation', () => {
  it('applyLoaded records the version it was read at and clears stale', () => {
    const store = loaded();
    expect(entryOf(store).loadedVersion).toBeNull();

    store.applyLoaded(TASK, PATH, MODE, snapshot(), 2);
    expect(entryOf(store).loadedVersion).toBe(2);
    expect(entryOf(store).stale).toBe(false);

    store.invalidateTask(TASK);
    expect(entryOf(store).stale).toBe(true);

    store.applyLoaded(TASK, PATH, MODE, snapshot(), 2);
    expect(entryOf(store).stale).toBe(false);
    expect(entryOf(store).loadedVersion).toBe(2);
  });

  it('the current-version rule is what makes switching back to a file free', () => {
    const store = loaded();
    store.applyLoaded(TASK, PATH, MODE, snapshot(), 2);
    const current = entryOf(store);

    // Read at this git version: opening the file needs no IPC.
    expect(diffDraftIsCurrent(current, 2)).toBe(true);
    // Another version, or a commit that invalidated the entry, needs a read.
    expect(diffDraftIsCurrent(current, 3)).toBe(false);
    store.invalidateTask(TASK);
    expect(diffDraftIsCurrent(entryOf(store), 2)).toBe(false);

    // The rule never excuses an entry that was never read.
    expect(diffDraftIsCurrent(EMPTY_DIFF_DRAFT, 0)).toBe(false);
  });

  it('a dirty draft stays current through an invalidation, so it is never dropped', () => {
    const store = loaded();
    store.applyLoaded(TASK, PATH, MODE, snapshot(), 2);
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');

    store.invalidateTask(TASK);

    // `invalidateTask` leaves dirty entries alone, so the mount keeps the draft.
    expect(diffDraftIsCurrent(entryOf(store), 2)).toBe(true);
    expect(entryOf(store).dirty).toBe(true);
  });

  it('a read without a version keeps the recorded one', () => {
    const store = loaded();
    store.applyLoaded(TASK, PATH, MODE, snapshot(), 3);
    store.applyLoaded(TASK, PATH, MODE, snapshot({ text: 'newer\n', fileHash: HASH_2 }));
    expect(entryOf(store).loadedVersion).toBe(3);
  });

  it('a new version emits even when the content is identical, the same version does not', () => {
    const store = loaded();
    store.applyLoaded(TASK, PATH, MODE, snapshot(), 2);
    const before = store.getSnapshot();
    let emits = 0;
    store.subscribe(() => {
      emits += 1;
    });

    store.applyLoaded(TASK, PATH, MODE, snapshot(), 2);
    expect(emits).toBe(0);
    expect(store.getSnapshot()).toBe(before);

    store.applyLoaded(TASK, PATH, MODE, snapshot(), 3);
    expect(emits).toBe(1);
    expect(entryOf(store).loadedVersion).toBe(3);
  });

  it('invalidateTask marks clean entries stale and leaves dirty ones untouched', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    store.applyLoaded(TASK, OTHER_PATH, MODE, snapshot());
    store.applyLoaded(OTHER_TASK, PATH, MODE, snapshot());

    store.invalidateTask(TASK);

    // The dirty draft keeps its text and stays mounted: it was never stale.
    expect(entryOf(store).dirty).toBe(true);
    expect(entryOf(store).draftText).toBe('my draft\n');
    expect(entryOf(store).stale).toBe(false);
    // The clean entry of the task is stale; the other task is untouched.
    expect(entryOf(store, TASK, OTHER_PATH).stale).toBe(true);
    expect(entryOf(store, OTHER_TASK).stale).toBe(false);
  });

  it('invalidateTask neither writes nor emits when nothing changes', () => {
    const store = loaded();
    const before = store.getSnapshot();
    let emits = 0;
    store.subscribe(() => {
      emits += 1;
    });

    // An empty draft map and an already stale entry are both no-ops.
    store.invalidateTask(OTHER_TASK);
    expect(emits).toBe(0);
    expect(store.getSnapshot()).toBe(before);

    store.invalidateTask(TASK);
    expect(emits).toBe(1);
    const stale = store.getSnapshot();
    store.invalidateTask(TASK);
    expect(emits).toBe(1);
    expect(store.getSnapshot()).toBe(stale);
  });

  it('invalidateTask skips entries that were never read', () => {
    const store = createDiffDraftsStore();
    store.beginLoad(TASK, PATH, MODE);
    store.invalidateTask(TASK);
    expect(entryOf(store).stale).toBe(false);
  });
});

describe('editing', () => {
  it('typing makes the draft dirty and reverting makes it clean again', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'const a = 1;\nconst b = 3;\n');
    expect(entryOf(store).dirty).toBe(true);
    expect(entryOf(store).draftText).toBe('const a = 1;\nconst b = 3;\n');

    store.setDraftText(TASK, PATH, MODE, 'const a = 1;\nconst b = 2;\n');
    expect(entryOf(store).dirty).toBe(false);
  });

  it('never becomes dirty before a hash is known', () => {
    const store = createDiffDraftsStore();
    store.setDraftText(TASK, PATH, MODE, 'draft of an unreadable file');
    const entry = entryOf(store);
    expect(entry.draftText).toBe('draft of an unreadable file');
    expect(entry.fileHash).toBeNull();
    expect(entry.dirty).toBe(false);
  });
});

describe('refresh while dirty', () => {
  it('a moved file keeps the draft and parks the fresh snapshot', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    const fresh = snapshot({ text: 'agent edit\n', fileHash: HASH_2 });
    store.applyLoaded(TASK, PATH, MODE, fresh);

    const entry = entryOf(store);
    expect(entry.draftText).toBe('my draft\n');
    expect(entry.savedText).toBe('const a = 1;\nconst b = 2;\n');
    expect(entry.originalText).toBe('const a = 0;\n');
    expect(entry.fileHash).toBe(HASH_1);
    expect(entry.dirty).toBe(true);
    expect(entry.externalChange).toBe(true);
    expect(entry.pendingSnapshot).toBe(fresh);
  });

  it('the same file with a moved baseline refreshes originalText only', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    store.applyLoaded(
      TASK,
      PATH,
      MODE,
      snapshot({ originalText: 'const a = -1;\n', fileHash: HASH_1 }),
    );

    const entry = entryOf(store);
    expect(entry.originalText).toBe('const a = -1;\n');
    expect(entry.draftText).toBe('my draft\n');
    expect(entry.savedText).toBe('const a = 1;\nconst b = 2;\n');
    expect(entry.dirty).toBe(true);
    expect(entry.externalChange).toBe(false);
    expect(entry.pendingSnapshot).toBeNull();
  });

  it('a later read of the same hash clears an earlier external change', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    store.applyLoaded(TASK, PATH, MODE, snapshot({ text: 'agent edit\n', fileHash: HASH_2 }));
    expect(entryOf(store).externalChange).toBe(true);

    // The agent reverted its own edit: disk is back to the hash the draft was made from.
    store.applyLoaded(TASK, PATH, MODE, snapshot({ originalText: 'const a = 0;\n' }));
    const entry = entryOf(store);
    expect(entry.externalChange).toBe(false);
    expect(entry.pendingSnapshot).toBeNull();
    expect(entry.draftText).toBe('my draft\n');
  });

  it('a clean draft follows the file silently', () => {
    const store = loaded();
    store.applyLoaded(TASK, PATH, MODE, snapshot({ text: 'newer\n', fileHash: HASH_2 }));
    const entry = entryOf(store);
    expect(entry.draftText).toBe('newer\n');
    expect(entry.savedText).toBe('newer\n');
    expect(entry.dirty).toBe(false);
    expect(entry.externalChange).toBe(false);
  });
});

describe('saving', () => {
  it('a successful save moves the baseline and clears the draft flag', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'saved text\n');
    store.beginSave(TASK, PATH, MODE);
    expect(entryOf(store).saving).toBe(true);
    store.applySaved(TASK, PATH, MODE, 'saved text\n', HASH_2);

    const entry = entryOf(store);
    expect(entry.savedText).toBe('saved text\n');
    expect(entry.fileHash).toBe(HASH_2);
    expect(entry.draftText).toBe('saved text\n');
    expect(entry.dirty).toBe(false);
    expect(entry.saving).toBe(false);
    expect(entry.error).toBeNull();
    expect(entry.saveConflict).toBe(false);
  });

  it('typing during the save keeps the draft dirty against the new baseline', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'first edit\n');
    store.beginSave(TASK, PATH, MODE);
    store.setDraftText(TASK, PATH, MODE, 'first edit\nsecond edit\n');
    store.applySaved(TASK, PATH, MODE, 'first edit\n', HASH_2);

    const entry = entryOf(store);
    expect(entry.savedText).toBe('first edit\n');
    expect(entry.draftText).toBe('first edit\nsecond edit\n');
    expect(entry.fileHash).toBe(HASH_2);
    expect(entry.dirty).toBe(true);
    expect(entry.saving).toBe(false);
  });

  it('a stale save marks the conflict without losing the draft', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    store.beginSave(TASK, PATH, MODE);
    store.applySaveError(TASK, PATH, MODE, 'diff_edit_stale', true);

    const entry = entryOf(store);
    expect(entry.saving).toBe(false);
    expect(entry.error).toBe('diff_edit_stale');
    expect(entry.saveConflict).toBe(true);
    expect(entry.draftText).toBe('my draft\n');
    expect(entry.dirty).toBe(true);
    expect(entry.fileHash).toBe(HASH_1);
  });

  it('a non-stale save error keeps saveConflict false', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    store.beginSave(TASK, PATH, MODE);
    store.applySaveError(TASK, PATH, MODE, 'disk full', false);
    expect(entryOf(store).saveConflict).toBe(false);
    expect(entryOf(store).error).toBe('disk full');
    expect(entryOf(store).draftText).toBe('my draft\n');
  });
});

describe('resolving an external change', () => {
  function externallyChanged(): DiffDraftsStore {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    store.applyLoaded(
      TASK,
      PATH,
      MODE,
      snapshot({ text: 'agent edit\n', originalText: 'const a = 7;\n', fileHash: HASH_2 }),
    );
    return store;
  }

  it('acceptExternalReload applies the parked snapshot', () => {
    const store = externallyChanged();
    store.acceptExternalReload(TASK, PATH, MODE);

    const entry = entryOf(store);
    expect(entry.draftText).toBe('agent edit\n');
    expect(entry.savedText).toBe('agent edit\n');
    expect(entry.originalText).toBe('const a = 7;\n');
    expect(entry.fileHash).toBe(HASH_2);
    expect(entry.dirty).toBe(false);
    expect(entry.externalChange).toBe(false);
    expect(entry.pendingSnapshot).toBeNull();
    expect(entry.saveConflict).toBe(false);
    expect(entry.error).toBeNull();
  });

  it('discardDraft without a parked snapshot goes back to the saved text', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    store.discardDraft(TASK, PATH, MODE);

    const entry = entryOf(store);
    expect(entry.draftText).toBe(entry.savedText);
    expect(entry.draftText).toBe('const a = 1;\nconst b = 2;\n');
    expect(entry.dirty).toBe(false);
    expect(entry.externalChange).toBe(false);
    expect(entry.saveConflict).toBe(false);
  });

  it('discardDraft with a parked snapshot takes the disk version', () => {
    const store = externallyChanged();
    store.discardDraft(TASK, PATH, MODE);

    const entry = entryOf(store);
    expect(entry.draftText).toBe('agent edit\n');
    expect(entry.savedText).toBe('agent edit\n');
    expect(entry.fileHash).toBe(HASH_2);
    expect(entry.dirty).toBe(false);
    expect(entry.externalChange).toBe(false);
    expect(entry.pendingSnapshot).toBeNull();
  });

  it('a save conflict and an external change clear together on reload', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    store.beginSave(TASK, PATH, MODE);
    store.applySaveError(TASK, PATH, MODE, 'diff_edit_stale', true);
    store.applyLoaded(TASK, PATH, MODE, snapshot({ text: 'agent edit\n', fileHash: HASH_2 }));

    expect(entryOf(store).saveConflict).toBe(true);
    store.acceptExternalReload(TASK, PATH, MODE);
    expect(entryOf(store).saveConflict).toBe(false);
    expect(entryOf(store).draftText).toBe('agent edit\n');
  });
});

describe('closing the diff tab', () => {
  /** Two dirty drafts of one task, on different files and modes. */
  function twoDirtyDrafts(): DiffDraftsStore {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    store.applyLoaded(TASK, OTHER_PATH, 'both', snapshot({ fileHash: HASH_2 }));
    store.setDraftText(TASK, OTHER_PATH, 'both', 'other draft\n');
    return store;
  }

  it('taskHasDirtyDraft looks at the task prefix only', () => {
    const store = loaded();
    expect(taskHasDirtyDraft(store.getSnapshot(), TASK)).toBe(false);

    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    expect(taskHasDirtyDraft(store.getSnapshot(), TASK)).toBe(true);
    expect(taskHasDirtyDraft(store.getSnapshot(), OTHER_TASK)).toBe(false);
    // A task id that is a prefix of another must not borrow its drafts.
    expect(taskHasDirtyDraft(store.getSnapshot(), 'task')).toBe(false);
  });

  it('hasDirtyForTask follows typing and discarding', () => {
    const store = loaded();
    expect(store.hasDirtyForTask(TASK)).toBe(false);

    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    expect(store.hasDirtyForTask(TASK)).toBe(true);

    store.discardDraft(TASK, PATH, MODE);
    expect(store.hasDirtyForTask(TASK)).toBe(false);
  });

  it('resetTaskDrafts keeps the map identity when nothing is dirty', () => {
    const store = loaded();
    const before = store.getSnapshot();
    expect(resetTaskDrafts(before, TASK)).toBe(before);
  });

  it('countDirtyForTask counts the dirty drafts of the task and no other', () => {
    const store = twoDirtyDrafts();
    store.applyLoaded(OTHER_TASK, PATH, MODE, snapshot({ fileHash: HASH_2 }));
    store.setDraftText(OTHER_TASK, PATH, MODE, 'other task draft\n');

    expect(store.countDirtyForTask(TASK)).toBe(2);
    expect(store.countDirtyForTask(OTHER_TASK)).toBe(1);

    store.discardDraft(TASK, OTHER_PATH, 'both');
    expect(store.countDirtyForTask(TASK)).toBe(1);
    expect(store.countDirtyForTask('task')).toBe(0);
  });

  it('discardDirtyForTask drops every dirty draft of the task and nothing else', () => {
    const store = twoDirtyDrafts();
    store.applyLoaded(OTHER_TASK, PATH, MODE, snapshot({ fileHash: HASH_2 }));
    store.setDraftText(OTHER_TASK, PATH, MODE, 'other task draft\n');

    store.discardDirtyForTask(TASK);

    expect(entryOf(store).draftText).toBe('const a = 1;\nconst b = 2;\n');
    expect(entryOf(store).dirty).toBe(false);
    expect(entryOf(store, TASK, OTHER_PATH, 'both').draftText).toBe('const a = 1;\nconst b = 2;\n');
    expect(entryOf(store, TASK, OTHER_PATH, 'both').dirty).toBe(false);
    expect(store.hasDirtyForTask(TASK)).toBe(false);
    // Another task keeps its draft.
    expect(entryOf(store, OTHER_TASK).draftText).toBe('other task draft\n');
    expect(store.hasDirtyForTask(OTHER_TASK)).toBe(true);
  });

  it('discardDirtyForTask takes the parked read of an external change', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    store.applyLoaded(TASK, PATH, MODE, snapshot({ text: 'agent edit\n', fileHash: HASH_2 }));

    store.discardDirtyForTask(TASK);

    const entry = entryOf(store);
    expect(entry.draftText).toBe('agent edit\n');
    expect(entry.fileHash).toBe(HASH_2);
    expect(entry.dirty).toBe(false);
    expect(entry.externalChange).toBe(false);
    expect(entry.pendingSnapshot).toBeNull();
  });

  it('discardDirtyForTask neither writes nor emits when nothing is dirty', () => {
    const store = twoDirtyDrafts();
    store.discardDirtyForTask(TASK);
    const before = store.getSnapshot();
    let emits = 0;
    store.subscribe(() => {
      emits += 1;
    });

    store.discardDirtyForTask(TASK);
    expect(emits).toBe(0);
    expect(store.getSnapshot()).toBe(before);
  });
});

describe('isolation and cleanup', () => {
  it('keeps a separate draft per task, path and mode', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'unstaged draft\n');
    store.applyLoaded(TASK, PATH, 'both', snapshot({ text: 'both text\n', fileHash: HASH_2 }));
    store.applyLoaded(OTHER_TASK, PATH, MODE, snapshot({ text: 'other task\n', fileHash: HASH_2 }));

    expect(entryOf(store).draftText).toBe('unstaged draft\n');
    expect(entryOf(store).dirty).toBe(true);
    expect(entryOf(store, TASK, PATH, 'both').draftText).toBe('both text\n');
    expect(entryOf(store, TASK, PATH, 'both').dirty).toBe(false);
    expect(entryOf(store, OTHER_TASK).draftText).toBe('other task\n');
    expect(entryOf(store, TASK, OTHER_PATH)).toBe(EMPTY_DIFF_DRAFT);
  });

  it('clear drops one draft, clearTask every draft of a task', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'draft\n');
    store.applyLoaded(OTHER_TASK, PATH, MODE, snapshot({ fileHash: HASH_2 }));

    store.clear(TASK, PATH, MODE);
    expect(entryOf(store)).toBe(EMPTY_DIFF_DRAFT);
    expect(entryOf(store, OTHER_TASK).draftText).toBe('const a = 1;\nconst b = 2;\n');

    store.clearTask(OTHER_TASK);
    expect(entryOf(store, OTHER_TASK)).toBe(EMPTY_DIFF_DRAFT);
    expect(store.getSnapshot()).toEqual({});
  });

  it('emits on every real change and stops after unsubscribe', () => {
    const store = createDiffDraftsStore();
    let emits = 0;
    const stop = store.subscribe(() => {
      emits += 1;
    });

    store.applyLoaded(TASK, PATH, MODE, snapshot());
    store.setDraftText(TASK, PATH, MODE, 'draft\n');
    store.setDraftText(TASK, PATH, MODE, 'draft\n');
    expect(emits).toBe(2);

    const snapshotBefore = store.getSnapshot();
    store.setDraftText(TASK, PATH, MODE, 'draft\n');
    expect(store.getSnapshot()).toBe(snapshotBefore);

    stop();
    store.setDraftText(TASK, PATH, MODE, 'after stop\n');
    expect(emits).toBe(2);
  });
});

describe('per-entry subscriptions', () => {
  /** Counts the emits of one entry while the case runs. */
  function counter(): { count: number; listener: () => void } {
    const box = { count: 0, listener: () => (box.count += 1) };
    return box;
  }

  it('fires for its own entry on load, typing, save and clear', () => {
    const store = createDiffDraftsStore();
    const own = counter();
    store.subscribeEntry(TASK, PATH, MODE, own.listener);

    store.applyLoaded(TASK, PATH, MODE, snapshot());
    expect(own.count).toBe(1);

    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    expect(own.count).toBe(2);

    store.beginSave(TASK, PATH, MODE);
    store.applySaved(TASK, PATH, MODE, 'my draft\n', HASH_2);
    expect(own.count).toBe(4);

    store.clear(TASK, PATH, MODE);
    expect(own.count).toBe(5);
  });

  it('stays silent for another path, mode or task', () => {
    const store = loaded();
    const own = counter();
    store.subscribeEntry(TASK, PATH, MODE, own.listener);

    store.applyLoaded(TASK, OTHER_PATH, MODE, snapshot({ fileHash: HASH_2 }));
    store.setDraftText(TASK, OTHER_PATH, MODE, 'other path draft\n');
    store.applyLoaded(TASK, PATH, 'both', snapshot({ fileHash: HASH_2 }));
    store.setDraftText(TASK, PATH, 'both', 'other mode draft\n');
    store.applyLoaded(OTHER_TASK, PATH, MODE, snapshot({ fileHash: HASH_2 }));
    store.setDraftText(OTHER_TASK, PATH, MODE, 'other task draft\n');
    store.clear(TASK, OTHER_PATH, MODE);
    store.clearTask(OTHER_TASK);

    expect(own.count).toBe(0);
    // The other entries did change, so the store still emitted globally.
    expect(store.getEntry(TASK, PATH, 'both').dirty).toBe(true);
  });

  it('still emits globally on every change, as it always did', () => {
    const store = createDiffDraftsStore();
    const global = counter();
    const own = counter();
    store.subscribe(global.listener);
    store.subscribeEntry(TASK, PATH, MODE, own.listener);

    store.applyLoaded(TASK, OTHER_PATH, MODE, snapshot());
    expect(global.count).toBe(1);
    expect(own.count).toBe(0);
  });

  it('invalidateTask reaches a clean entry and leaves a dirty one alone', () => {
    const store = loaded();
    store.applyLoaded(TASK, OTHER_PATH, MODE, snapshot({ fileHash: HASH_2 }));
    store.setDraftText(TASK, OTHER_PATH, MODE, 'dirty draft\n');

    const clean = counter();
    const dirty = counter();
    store.subscribeEntry(TASK, PATH, MODE, clean.listener);
    store.subscribeEntry(TASK, OTHER_PATH, MODE, dirty.listener);

    store.invalidateTask(TASK);

    expect(clean.count).toBe(1);
    expect(entryOf(store).stale).toBe(true);
    // A dirty draft is the user's text, not history: nothing changed for it.
    expect(dirty.count).toBe(0);
    expect(entryOf(store, TASK, OTHER_PATH).dirty).toBe(true);
  });

  it('discardDirtyForTask reaches the entries it reset and nothing of another task', () => {
    const store = loaded();
    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    store.applyLoaded(TASK, OTHER_PATH, MODE, snapshot({ fileHash: HASH_2 }));
    store.setDraftText(TASK, OTHER_PATH, MODE, 'other draft\n');
    store.applyLoaded(OTHER_TASK, PATH, MODE, snapshot({ fileHash: HASH_2 }));
    store.setDraftText(OTHER_TASK, PATH, MODE, 'other task draft\n');

    const reset = counter();
    const alsoReset = counter();
    const foreign = counter();
    store.subscribeEntry(TASK, PATH, MODE, reset.listener);
    store.subscribeEntry(TASK, OTHER_PATH, MODE, alsoReset.listener);
    store.subscribeEntry(OTHER_TASK, PATH, MODE, foreign.listener);

    store.discardDirtyForTask(TASK);

    expect(reset.count).toBe(1);
    expect(alsoReset.count).toBe(1);
    expect(foreign.count).toBe(0);
    expect(entryOf(store, OTHER_TASK).dirty).toBe(true);
  });

  it('clearTask reaches every entry of the task and nothing of another task', () => {
    const store = loaded();
    store.applyLoaded(TASK, PATH, 'both', snapshot({ fileHash: HASH_2 }));
    store.applyLoaded(OTHER_TASK, PATH, MODE, snapshot({ fileHash: HASH_2 }));

    const unstaged = counter();
    const both = counter();
    const foreign = counter();
    store.subscribeEntry(TASK, PATH, MODE, unstaged.listener);
    store.subscribeEntry(TASK, PATH, 'both', both.listener);
    store.subscribeEntry(OTHER_TASK, PATH, MODE, foreign.listener);

    store.clearTask(TASK);

    expect(unstaged.count).toBe(1);
    expect(both.count).toBe(1);
    expect(foreign.count).toBe(0);
    expect(entryOf(store, OTHER_TASK).fileHash).toBe(HASH_2);
  });

  it('an unsubscribed entry listener stops hearing about the entry', () => {
    const store = loaded();
    const own = counter();
    const stop = store.subscribeEntry(TASK, PATH, MODE, own.listener);

    store.setDraftText(TASK, PATH, MODE, 'my draft\n');
    expect(own.count).toBe(1);

    stop();
    store.setDraftText(TASK, PATH, MODE, 'my second draft\n');
    store.clear(TASK, PATH, MODE);
    expect(own.count).toBe(1);
  });

  it('two editors on the same entry both hear about it', () => {
    const store = loaded();
    const first = counter();
    const second = counter();
    store.subscribeEntry(TASK, PATH, MODE, first.listener);
    store.subscribeEntry(TASK, PATH, MODE, second.listener);

    store.setDraftText(TASK, PATH, MODE, 'my draft\n');

    expect(first.count).toBe(1);
    expect(second.count).toBe(1);
  });
});
