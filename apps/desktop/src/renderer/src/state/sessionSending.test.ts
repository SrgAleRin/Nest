import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createSessionSendingStore,
  sessionSending,
  useSendingSessionIds,
  useSessionSending,
} from './sessionSending';

describe('sessionSending store', () => {
  it('tracks the server source from session:sending events', () => {
    const store = createSessionSendingStore();
    expect(store.isSending('s1')).toBe(false);

    store.setServerSending('s1', true);
    expect(store.isSending('s1')).toBe(true);
    expect(store.getSnapshot().has('s1')).toBe(true);

    store.setServerSending('s1', false);
    expect(store.isSending('s1')).toBe(false);
    expect(store.getSnapshot().has('s1')).toBe(false);
  });

  it('keeps a stable snapshot until a session enters or leaves sending', () => {
    const store = createSessionSendingStore();
    const first = store.getSnapshot();

    store.setServerSending('s1', false);
    expect(store.getSnapshot()).toBe(first);

    store.setServerSending('s1', true);
    const second = store.getSnapshot();
    expect(second).not.toBe(first);
    expect(second.has('s1')).toBe(true);

    // Repeating the same state changes nothing, so no listener is notified.
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });
    store.setServerSending('s1', true);
    expect(calls).toBe(0);
    expect(store.getSnapshot()).toBe(second);

    store.setServerSending('s1', false);
    expect(calls).toBe(1);
    expect(store.getSnapshot()).not.toBe(second);
  });

  it('ref-counts overlapping optimistic sends and makes finish idempotent', () => {
    const store = createSessionSendingStore();
    const first = store.begin('s1');
    expect(store.isSending('s1')).toBe(true);

    const second = store.beginSending('s1');
    first();
    // Calling the same disposer twice must not decrement the second send.
    first();
    expect(store.isSending('s1')).toBe(true);

    second();
    expect(store.isSending('s1')).toBe(false);
    // An extra end below zero is ignored, never negative.
    store.endSending('s1');
    expect(store.isSending('s1')).toBe(false);
  });

  it('combines the server and pending sources independently', () => {
    const store = createSessionSendingStore();

    // Server says sending while an optimistic call is in flight.
    store.setServerSending('s1', true);
    const done = store.begin('s1');
    // The server settles, but the IPC call has not resolved yet.
    store.setServerSending('s1', false);
    expect(store.isSending('s1')).toBe(true);

    // The IPC resolves while the server is still pasting.
    store.setServerSending('s1', true);
    done();
    expect(store.isSending('s1')).toBe(true);

    store.setServerSending('s1', false);
    expect(store.isSending('s1')).toBe(false);
  });

  it('clears both sources for a closed, reset or ended session', () => {
    const store = createSessionSendingStore();
    store.setServerSending('s1', true);
    const done = store.begin('s1');
    store.setServerSending('s2', true);

    store.clear('s1');
    expect(store.isSending('s1')).toBe(false);
    expect(store.isSending('s2')).toBe(true);

    // Clearing makes pending sends of that session harmless.
    done();
    expect(store.isSending('s1')).toBe(false);
    expect(store.getSnapshot().has('s1')).toBe(false);
  });

  it('never marks a null session as sending', () => {
    const store = createSessionSendingStore();
    store.setServerSending('s1', true);
    expect(store.isSending(null)).toBe(false);
  });
});

describe('sessionSending hooks', () => {
  it('renders under renderToStaticMarkup with a server snapshot', () => {
    function Probe({ sessionId }: { sessionId: string }) {
      const sending = useSessionSending(sessionId);
      const ids = useSendingSessionIds();
      return createElement('div', null, `${sessionId}:${sending ? 'sending' : 'idle'}:${ids.size}`);
    }

    sessionSending.clear('ssr-session');
    expect(renderToStaticMarkup(createElement(Probe, { sessionId: 'ssr-session' }))).toBe(
      '<div>ssr-session:idle:0</div>',
    );

    sessionSending.setServerSending('ssr-session', true);
    expect(renderToStaticMarkup(createElement(Probe, { sessionId: 'ssr-session' }))).toBe(
      '<div>ssr-session:sending:1</div>',
    );
    sessionSending.clear('ssr-session');
  });
});
