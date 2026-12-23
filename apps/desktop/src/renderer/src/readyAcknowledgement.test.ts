import { describe, expect, it } from 'vitest';
import { READY_ACK_DELAY_MS, shouldAcknowledgeReady } from './readyAcknowledgement';

const viewedReady = {
  sessionId: 'session-1',
  status: 'ready' as const,
  viewingSessionId: 'session-1',
  focused: true,
  visible: true,
};

describe('ready acknowledgement policy', () => {
  it('waits two seconds before acknowledging', () => {
    expect(READY_ACK_DELAY_MS).toBe(2000);
  });

  it('acknowledges an exactly viewed ready session', () => {
    expect(shouldAcknowledgeReady(viewedReady)).toBe(true);
  });

  it('does not acknowledge another session', () => {
    expect(shouldAcknowledgeReady({ ...viewedReady, viewingSessionId: 'session-2' })).toBe(false);
    expect(shouldAcknowledgeReady({ ...viewedReady, viewingSessionId: null })).toBe(false);
  });

  it('does not acknowledge a session that is not ready', () => {
    expect(shouldAcknowledgeReady({ ...viewedReady, status: 'needs_input' })).toBe(false);
    expect(shouldAcknowledgeReady({ ...viewedReady, status: 'running' })).toBe(false);
    expect(shouldAcknowledgeReady({ ...viewedReady, status: 'idle' })).toBe(false);
    expect(shouldAcknowledgeReady({ ...viewedReady, status: 'exited' })).toBe(false);
  });

  it('does not acknowledge a blurred or hidden window', () => {
    expect(shouldAcknowledgeReady({ ...viewedReady, focused: false })).toBe(false);
    expect(shouldAcknowledgeReady({ ...viewedReady, visible: false })).toBe(false);
  });

  it('requires every condition at once', () => {
    expect(
      shouldAcknowledgeReady({
        ...viewedReady,
        viewingSessionId: 'session-1',
        focused: true,
        visible: false,
      }),
    ).toBe(false);
  });
});
