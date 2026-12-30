import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NestClient } from '@nest/shared';
import { DRAFT_PREFIX, DRAFT_SAVE_DELAY_MS, createDbDraftsStore } from './dbDrafts';

const MEMORY_ONLY_WARNING =
  'SQL drafts are kept in memory: OS encryption is unavailable on this machine.';

type Handler = (params: any) => unknown;

function rpcError(code: string, message = code): Error {
  const error = new Error(message);
  error.name = code;
  return error;
}

/** A NestClient whose invoke answers per method; unhandled calls fail loudly. */
function fakeClient(handlers: Record<string, Handler> = {}) {
  const invoke = vi.fn(async (method: string, params: any): Promise<any> => {
    const handler = handlers[method];
    if (handler !== undefined) return handler(params);
    switch (method) {
      case 'db.drafts.get':
        return { sql: null };
      case 'db.drafts.save':
        return undefined;
      default:
        throw new Error(`unexpected invoke: ${method}`);
    }
  });
  return { client: { invoke, on: () => () => undefined } as unknown as NestClient, invoke };
}

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      removeItem: (key: string) => {
        map.delete(key);
      },
    },
  };
}

function calls(invoke: { mock: { calls: unknown[][] } }, method: string): unknown[][] {
  return invoke.mock.calls.filter((call) => call[0] === method);
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Lets the microtasks of a fired timer settle while fake timers are active. */
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe('dbDraftsStore', () => {
  it('loads an encrypted draft once and caches it', async () => {
    const { storage } = fakeStorage();
    const { client, invoke } = fakeClient({
      'db.drafts.get': () => ({ sql: 'select 1' }),
    });
    const store = createDbDraftsStore({ storage });

    await expect(store.load(client, 'c1', 'shop')).resolves.toBe('select 1');
    expect(store.peek('c1', 'shop')).toBe('select 1');
    expect(calls(invoke, 'db.drafts.get')).toHaveLength(1);

    await expect(store.load(client, 'c1', 'shop')).resolves.toBe('select 1');
    expect(calls(invoke, 'db.drafts.get')).toHaveLength(1);
  });

  it('migrates a legacy localStorage draft into encrypted storage and drops the key', async () => {
    const key = `${DRAFT_PREFIX}c1.shop`;
    const { storage, map } = fakeStorage({ [key]: 'select legacy' });
    const { client, invoke } = fakeClient({
      'db.drafts.get': () => ({ sql: null }),
    });
    const store = createDbDraftsStore({ storage });

    await expect(store.load(client, 'c1', 'shop')).resolves.toBe('select legacy');
    expect(calls(invoke, 'db.drafts.save')).toEqual([
      ['db.drafts.save', { connectionId: 'c1', database: 'shop', sql: 'select legacy' }],
    ]);
    expect(map.has(key)).toBe(false);
    expect(store.peek('c1', 'shop')).toBe('select legacy');
    expect(store.warning('c1', 'shop')).toBeNull();
  });

  it('keeps text typed while a legacy migration is in flight and saves it', async () => {
    vi.useFakeTimers();
    const key = `${DRAFT_PREFIX}c1.shop`;
    const { storage, map } = fakeStorage({ [key]: 'select legacy' });
    const migrationSave = deferred<void>();
    const { client, invoke } = fakeClient({
      'db.drafts.get': () => ({ sql: null }),
      'db.drafts.save': () =>
        calls(invoke, 'db.drafts.save').length === 1 ? migrationSave.promise : undefined,
    });
    const store = createDbDraftsStore({ storage, delayMs: DRAFT_SAVE_DELAY_MS });

    const loading = store.load(client, 'c1', 'shop');
    for (let i = 0; i < 20 && calls(invoke, 'db.drafts.save').length === 0; i += 1) {
      await Promise.resolve();
    }
    expect(calls(invoke, 'db.drafts.save')).toEqual([
      ['db.drafts.save', { connectionId: 'c1', database: 'shop', sql: 'select legacy' }],
    ]);

    store.set(client, 'c1', 'shop', 'select typed while migrating');
    migrationSave.resolve();
    await loading;

    expect(store.peek('c1', 'shop')).toBe('select typed while migrating');
    expect(map.has(key)).toBe(false);
    expect(store.warning('c1', 'shop')).toBeNull();

    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    await settle();
    const saves = calls(invoke, 'db.drafts.save');
    expect(saves).toHaveLength(2);
    expect(saves[1]).toEqual([
      'db.drafts.save',
      { connectionId: 'c1', database: 'shop', sql: 'select typed while migrating' },
    ]);
    expect(store.peek('c1', 'shop')).toBe('select typed while migrating');
  });

  it('keeps text typed while db.drafts.get is in flight over a legacy migration', async () => {
    vi.useFakeTimers();
    const key = `${DRAFT_PREFIX}c1.shop`;
    const { storage, map } = fakeStorage({ [key]: 'select legacy' });
    const getDraft = deferred<{ sql: string | null }>();
    const { client, invoke } = fakeClient({
      'db.drafts.get': () => getDraft.promise,
    });
    const store = createDbDraftsStore({ storage, delayMs: DRAFT_SAVE_DELAY_MS });

    const loading = store.load(client, 'c1', 'shop');
    store.set(client, 'c1', 'shop', 'select typed while loading');
    getDraft.resolve({ sql: null });
    await loading;

    expect(store.peek('c1', 'shop')).toBe('select typed while loading');
    expect(map.has(key)).toBe(false);

    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    await settle();
    const saves = calls(invoke, 'db.drafts.save');
    expect(saves).toHaveLength(2);
    expect(saves[0]).toEqual([
      'db.drafts.save',
      { connectionId: 'c1', database: 'shop', sql: 'select legacy' },
    ]);
    expect(saves[1]).toEqual([
      'db.drafts.save',
      { connectionId: 'c1', database: 'shop', sql: 'select typed while loading' },
    ]);
    expect(store.peek('c1', 'shop')).toBe('select typed while loading');
  });

  it('keeps drafts in memory and never saves when the keystore is unavailable on load', async () => {
    vi.useFakeTimers();
    const key = `${DRAFT_PREFIX}c1.shop`;
    const { storage, map } = fakeStorage({ [key]: 'select legacy' });
    const { client, invoke } = fakeClient({
      'db.drafts.get': () => {
        throw rpcError('db_secret_unavailable', 'no keystore');
      },
    });
    const store = createDbDraftsStore({ storage, delayMs: DRAFT_SAVE_DELAY_MS });

    await expect(store.load(client, 'c1', 'shop')).resolves.toBe('select legacy');
    expect(map.has(key)).toBe(false);
    expect(store.peek('c1', 'shop')).toBe('select legacy');
    expect(store.warning('c1', 'shop')).toBe(MEMORY_ONLY_WARNING);

    store.set(client, 'c1', 'shop', 'select 2');
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS * 4);
    await settle();
    expect(calls(invoke, 'db.drafts.save')).toHaveLength(0);
    expect(store.peek('c1', 'shop')).toBe('select 2');
  });

  it('turns a pair memory-only when a debounced save reports no keystore', async () => {
    vi.useFakeTimers();
    const { storage } = fakeStorage();
    const { client, invoke } = fakeClient({
      'db.drafts.get': () => ({ sql: null }),
      'db.drafts.save': () => {
        throw rpcError('db_secret_unavailable', 'no keystore');
      },
    });
    const store = createDbDraftsStore({ storage });
    await store.load(client, 'c1', 'shop');

    store.set(client, 'c1', 'shop', 'select 1');
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    await settle();
    expect(calls(invoke, 'db.drafts.save')).toHaveLength(1);
    expect(store.warning('c1', 'shop')).toBe(MEMORY_ONLY_WARNING);

    store.set(client, 'c1', 'shop', 'select 2');
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS * 4);
    await settle();
    expect(calls(invoke, 'db.drafts.save')).toHaveLength(1);
  });

  it('debounces several edits into one save with the last text', async () => {
    vi.useFakeTimers();
    const { storage } = fakeStorage();
    const { client, invoke } = fakeClient();
    const store = createDbDraftsStore({ storage });
    await store.load(client, 'c1', 'shop');

    store.set(client, 'c1', 'shop', 'select 1');
    vi.advanceTimersByTime(100);
    store.set(client, 'c1', 'shop', 'select 2');
    vi.advanceTimersByTime(100);
    store.set(client, 'c1', 'shop', 'select 3');
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS - 1);
    await settle();
    expect(calls(invoke, 'db.drafts.save')).toHaveLength(0);

    vi.advanceTimersByTime(1);
    await settle();
    expect(calls(invoke, 'db.drafts.save')).toEqual([
      ['db.drafts.save', { connectionId: 'c1', database: 'shop', sql: 'select 3' }],
    ]);
  });

  it('flushes pending text now, cancels its timer and stays quiet without pending text', async () => {
    vi.useFakeTimers();
    const { storage } = fakeStorage();
    const { client, invoke } = fakeClient();
    const store = createDbDraftsStore({ storage });
    await store.load(client, 'c1', 'shop');

    await expect(store.flush(client, 'c1', 'shop')).resolves.toBeUndefined();
    expect(calls(invoke, 'db.drafts.save')).toHaveLength(0);

    store.set(client, 'c1', 'shop', 'select pending');
    await store.flush(client, 'c1', 'shop');
    expect(calls(invoke, 'db.drafts.save')).toEqual([
      ['db.drafts.save', { connectionId: 'c1', database: 'shop', sql: 'select pending' }],
    ]);

    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS * 4);
    await settle();
    expect(calls(invoke, 'db.drafts.save')).toHaveLength(1);

    await store.flush(client);
    expect(calls(invoke, 'db.drafts.save')).toHaveLength(1);
  });

  it('never rejects a flush, even when the save fails or no client is given', async () => {
    const { storage } = fakeStorage();
    const { client } = fakeClient({
      'db.drafts.save': () => {
        throw rpcError('db_invalid_draft', 'too big');
      },
    });
    const store = createDbDraftsStore({ storage });
    await store.load(client, 'c1', 'shop');
    store.set(client, 'c1', 'shop', 'select 1');

    await expect(store.flush(client, 'c1', 'shop')).resolves.toBeUndefined();
    store.set(client, 'c1', 'shop', 'select 2');
    await expect(
      store.flush(undefined as unknown as NestClient, 'c1', 'shop'),
    ).resolves.toBeUndefined();
  });

  it('clearConnection drops entries, warnings and timers of one connection only', async () => {
    vi.useFakeTimers();
    const { storage } = fakeStorage();
    const { client, invoke } = fakeClient({
      'db.drafts.get': () => {
        throw rpcError('db_timeout', 'read failed');
      },
    });
    const store = createDbDraftsStore({ storage });
    await store.load(client, 'c1', 'shop');
    await store.load(client, 'c2', 'shop');
    store.set(client, 'c1', 'shop', 'select c1');
    store.set(client, 'c2', 'shop', 'select c2');
    expect(store.warning('c1', 'shop')).toBe('read failed');

    store.clearConnection('c1');
    expect(store.peek('c1', 'shop')).toBeNull();
    expect(store.warning('c1', 'shop')).toBeNull();
    expect(store.peek('c2', 'shop')).toBe('select c2');

    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    await settle();
    expect(calls(invoke, 'db.drafts.save')).toEqual([
      ['db.drafts.save', { connectionId: 'c2', database: 'shop', sql: 'select c2' }],
    ]);
  });

  it('falls back to the legacy draft with a warning when the read fails otherwise', async () => {
    vi.useFakeTimers();
    const key = `${DRAFT_PREFIX}c1.shop`;
    const { storage, map } = fakeStorage({ [key]: 'select legacy' });
    const { client, invoke } = fakeClient({
      'db.drafts.get': () => {
        throw rpcError('db_connection_not_found', 'unknown connection');
      },
      'db.drafts.save': () => {
        throw rpcError('db_invalid_draft', 'too big');
      },
    });
    const store = createDbDraftsStore({ storage });

    await expect(store.load(client, 'c1', 'shop')).resolves.toBe('select legacy');
    expect(store.warning('c1', 'shop')).toBe('unknown connection');
    expect(map.has(key)).toBe(true);

    store.set(client, 'c1', 'shop', 'select 2');
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    await settle();
    expect(calls(invoke, 'db.drafts.save')).toHaveLength(1);
    expect(store.warning('c1', 'shop')).toBe('unknown connection');
    expect(store.peek('c1', 'shop')).toBe('select 2');
  });

  it('notifies subscribers when a debounced save turns a pair memory-only', async () => {
    vi.useFakeTimers();
    const { storage } = fakeStorage();
    const { client } = fakeClient({
      'db.drafts.get': () => ({ sql: null }),
      'db.drafts.save': () => {
        throw rpcError('db_secret_unavailable', 'no keystore');
      },
    });
    const store = createDbDraftsStore({ storage });
    await store.load(client, 'c1', 'shop');

    const listener = vi.fn();
    store.subscribe(listener);
    store.set(client, 'c1', 'shop', 'select 1');
    expect(listener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    await settle();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.warning('c1', 'shop')).toBe(MEMORY_ONLY_WARNING);
  });

  it('notifies subscribers when a load settles with a warning', async () => {
    const { storage } = fakeStorage();
    const { client } = fakeClient({
      'db.drafts.get': () => {
        throw rpcError('db_secret_unavailable', 'no keystore');
      },
    });
    const store = createDbDraftsStore({ storage });

    const listener = vi.fn();
    store.subscribe(listener);
    await store.load(client, 'c1', 'shop');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.warning('c1', 'shop')).toBe(MEMORY_ONLY_WARNING);
  });

  it('stops notifying a listener after it unsubscribes', async () => {
    const { storage } = fakeStorage();
    const { client } = fakeClient();
    const store = createDbDraftsStore({ storage });
    await store.load(client, 'c1', 'shop');
    await store.load(client, 'c2', 'shop');

    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.clearConnection('c1');
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    store.clearConnection('c2');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('notifies subscribers only when clearConnection removes an entry', async () => {
    const { storage } = fakeStorage();
    const { client } = fakeClient();
    const store = createDbDraftsStore({ storage });

    const listener = vi.fn();
    store.subscribe(listener);
    store.clearConnection('c1');
    expect(listener).not.toHaveBeenCalled();

    await store.load(client, 'c1', 'shop');
    store.clearConnection('c1');
    expect(listener).toHaveBeenCalledTimes(1);

    store.clearConnection('c1');
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
