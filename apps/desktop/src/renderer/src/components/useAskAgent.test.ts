import { describe, expect, it } from 'vitest';
import { askAgentEscapeHandler } from './useAskAgent';

/**
 * `Escape` inside the composer. The center pane closes the active Diff, File or
 * Graph tab on the same key, so the dialog has to claim the event: these tests
 * check the claim itself, and `AskAgentDialog.test.tsx` checks the markup.
 */

function keyEvent(key: string): { event: KeyboardEvent; calls: string[] } {
  const calls: string[] = [];
  const event = {
    key,
    defaultPrevented: false,
    preventDefault(): void {
      calls.push('preventDefault');
      (event as { defaultPrevented: boolean }).defaultPrevented = true;
    },
    stopPropagation(): void {
      calls.push('stopPropagation');
    },
  };
  return { event: event as unknown as KeyboardEvent, calls };
}

describe('ask agent escape handler', () => {
  it('closes the dialog on Escape and stops the event', () => {
    let closed = 0;
    const handler = askAgentEscapeHandler(() => {
      closed += 1;
    });
    const { event, calls } = keyEvent('Escape');

    handler(event);

    expect(closed).toBe(1);
    expect(event.defaultPrevented).toBe(true);
    // The panel shortcut behind the dialog must not also act on the key.
    expect(calls).toEqual(['preventDefault', 'stopPropagation']);
  });

  it('ignores every other key', () => {
    let closed = 0;
    const handler = askAgentEscapeHandler(() => {
      closed += 1;
    });
    for (const key of ['Enter', 'Esc', 'a', 'Tab']) {
      const { event, calls } = keyEvent(key);
      handler(event);
      expect(calls).toEqual([]);
    }
    expect(closed).toBe(0);
  });
});
