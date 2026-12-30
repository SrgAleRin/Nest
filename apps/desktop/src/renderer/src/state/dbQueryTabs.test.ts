import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_QUERY_TABS,
  createDbQueryTabsStore,
  dbQueryTabs,
  type DbQueryTabsStore,
} from './dbQueryTabs';

function counterIds(prefix = 'tab'): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `${prefix}-${next}`;
  };
}

type Listener = ReturnType<typeof vi.fn<() => void>>;

function tracked(store: DbQueryTabsStore): {
  store: DbQueryTabsStore;
  listener: Listener;
} {
  const listener: Listener = vi.fn<() => void>();
  store.subscribe(listener);
  return { store, listener };
}

describe('dbQueryTabs', () => {
  it('starts empty and exposes the shared registry', () => {
    const store = createDbQueryTabsStore({ newId: counterIds() });
    expect(store.getSnapshot()).toBe(EMPTY_QUERY_TABS);
    expect(store.getSnapshot()).toEqual({ order: [], activeId: null });
    expect(dbQueryTabs.getSnapshot()).toEqual({ order: [], activeId: null });
  });

  describe('open', () => {
    it('appends the tab, activates it and returns a fresh id', () => {
      const { store, listener } = tracked(createDbQueryTabsStore({ newId: counterIds() }));
      const id = store.open();
      expect(id).toBe('tab-1');
      expect(store.getSnapshot()).toEqual({ order: ['tab-1'], activeId: 'tab-1' });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('keeps two opens in order with the second active', () => {
      const store = createDbQueryTabsStore({ newId: counterIds() });
      const first = store.open();
      const second = store.open();
      expect([first, second]).toEqual(['tab-1', 'tab-2']);
      expect(store.getSnapshot()).toEqual({ order: ['tab-1', 'tab-2'], activeId: 'tab-2' });
    });

    it('skips an id the generator repeats', () => {
      const ids = ['dup', 'dup', 'other'];
      let index = 0;
      const store = createDbQueryTabsStore({
        newId: () => ids[Math.min(index++, ids.length - 1)] ?? 'fallback',
      });
      expect(store.open()).toBe('dup');
      expect(store.open()).toBe('other');
      expect(store.getSnapshot()).toEqual({ order: ['dup', 'other'], activeId: 'other' });
    });
  });

  describe('adopt', () => {
    it('appends an unknown id without stealing the current active tab', () => {
      const { store, listener } = tracked(createDbQueryTabsStore({ newId: counterIds() }));
      const first = store.open();
      listener.mockClear();

      store.adopt('remote');
      expect(store.getSnapshot()).toEqual({ order: [first, 'remote'], activeId: first });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('activates the first adopted tab when nothing was active', () => {
      const store = createDbQueryTabsStore({ newId: counterIds() });
      store.adopt('remote');
      expect(store.getSnapshot()).toEqual({ order: ['remote'], activeId: 'remote' });
    });

    it('neither changes state nor notifies for a known id', () => {
      const { store, listener } = tracked(createDbQueryTabsStore({ newId: counterIds() }));
      const first = store.open();
      const before = store.getSnapshot();
      listener.mockClear();

      store.adopt(first);
      expect(store.getSnapshot()).toBe(before);
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('close', () => {
    function withThree(): { store: DbQueryTabsStore; listener: Listener; ids: string[] } {
      const { store, listener } = tracked(createDbQueryTabsStore({ newId: counterIds() }));
      const ids = [store.open(), store.open(), store.open()];
      listener.mockClear();
      return { store, listener, ids };
    }

    it('keeps the active tab when an inactive one closes', () => {
      const { store, listener, ids } = withThree();
      const [first, second, third] = ids as [string, string, string];
      store.setActive(second);
      listener.mockClear();

      expect(store.close(first)).toBe(second);
      expect(store.getSnapshot()).toEqual({ order: [second, third], activeId: second });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('activates the previous tab when the active one closes', () => {
      const { store, listener, ids } = withThree();
      const [first, second, third] = ids as [string, string, string];
      store.setActive(second);
      listener.mockClear();

      expect(store.close(second)).toBe(first);
      expect(store.getSnapshot()).toEqual({ order: [first, third], activeId: first });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('activates the next tab when the first tab closes', () => {
      const { store, ids } = withThree();
      const [first, second, third] = ids as [string, string, string];
      store.setActive(first);

      expect(store.close(first)).toBe(second);
      expect(store.getSnapshot()).toEqual({ order: [second, third], activeId: second });
    });

    it('leaves activeId null when the last tab closes', () => {
      const { store, listener } = tracked(createDbQueryTabsStore({ newId: counterIds() }));
      const only = store.open();
      listener.mockClear();

      expect(store.close(only)).toBeNull();
      expect(store.getSnapshot()).toEqual({ order: [], activeId: null });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('returns the current active without notifying for an unknown id', () => {
      const { store, listener, ids } = withThree();
      const before = store.getSnapshot();
      listener.mockClear();

      expect(store.close('missing')).toBe(ids[2]);
      expect(store.getSnapshot()).toBe(before);
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('setActive', () => {
    it('activates a known id and notifies once', () => {
      const { store, listener } = tracked(createDbQueryTabsStore({ newId: counterIds() }));
      const first = store.open();
      store.open();
      listener.mockClear();

      store.setActive(first);
      expect(store.getSnapshot().activeId).toBe(first);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('clears the active tab with null', () => {
      const { store } = tracked(createDbQueryTabsStore({ newId: counterIds() }));
      store.open();
      store.setActive(null);
      expect(store.getSnapshot().activeId).toBeNull();
    });

    it('ignores an unknown id without notifying', () => {
      const { store, listener } = tracked(createDbQueryTabsStore({ newId: counterIds() }));
      store.open();
      listener.mockClear();
      const before = store.getSnapshot();

      store.setActive('missing');
      expect(store.getSnapshot()).toBe(before);
      expect(listener).not.toHaveBeenCalled();
    });

    it('does not notify when the id is already active', () => {
      const { store, listener } = tracked(createDbQueryTabsStore({ newId: counterIds() }));
      const first = store.open();
      store.setActive(first);
      listener.mockClear();
      const before = store.getSnapshot();

      store.setActive(first);
      expect(store.getSnapshot()).toBe(before);
      expect(listener).not.toHaveBeenCalled();
    });

    it('does not notify when clearing an already cleared active tab', () => {
      const { store, listener } = tracked(createDbQueryTabsStore({ newId: counterIds() }));
      const before = store.getSnapshot();

      store.setActive(null);
      expect(store.getSnapshot()).toBe(before);
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('subscribe', () => {
    it('notifies once per change and stops after unsubscribe', () => {
      const { store, listener } = tracked(createDbQueryTabsStore({ newId: counterIds() }));
      const first = store.open();
      const second = store.open();
      expect(listener).toHaveBeenCalledTimes(2);

      const unsubscribe = store.subscribe(listener);
      store.close(second);
      expect(listener).toHaveBeenCalledTimes(3);
      unsubscribe();
      store.setActive(first);
      expect(listener).toHaveBeenCalledTimes(3);
    });

    it('survives a listener unsubscribing itself while others still run', () => {
      const store = createDbQueryTabsStore({ newId: counterIds() });
      const first = vi.fn();
      const second = vi.fn();
      let unsubscribeFirst = () => {};
      unsubscribeFirst = store.subscribe(() => {
        first();
        unsubscribeFirst();
      });
      store.subscribe(second);

      expect(() => store.open()).not.toThrow();
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);

      store.open();
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(2);
    });
  });

  describe('snapshot identity', () => {
    it('returns the same object while nothing changes and a new one after a change', () => {
      const store = createDbQueryTabsStore({ newId: counterIds() });
      expect(store.getSnapshot()).toBe(store.getSnapshot());
      expect(store.getSnapshot()).toBe(EMPTY_QUERY_TABS);

      const first = store.open();
      const afterOpen = store.getSnapshot();
      expect(afterOpen).not.toBe(EMPTY_QUERY_TABS);
      expect(store.getSnapshot()).toBe(afterOpen);

      store.setActive(first);
      expect(store.getSnapshot()).toBe(afterOpen);

      const second = store.open();
      expect(store.getSnapshot()).not.toBe(afterOpen);

      store.close(second);
      expect(store.getSnapshot()).not.toBe(afterOpen);
      expect(store.getSnapshot()).toEqual({ order: [first], activeId: first });
    });
  });
});
