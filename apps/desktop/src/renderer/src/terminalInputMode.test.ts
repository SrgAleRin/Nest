import { describe, expect, it } from 'vitest';
import {
  CTRL_ENTER_CSI_U,
  SHIFT_ENTER_ALT_FALLBACK,
  SHIFT_ENTER_CSI_U,
  TerminalInputModeTracker,
  encodeCtrlEnter,
  encodeShiftEnter,
  getHarnessEnterConfig,
  modifyOtherKeysEnter,
  resolveModifiedEnterSequence,
  type ModifiedEnterKeyEvent,
} from './terminalInputMode';

describe('getHarnessEnterConfig', () => {
  it('sends Shift+Enter as CSI u for pi on Windows', () => {
    expect(getHarnessEnterConfig('pi')).toEqual({
      windowsShiftEnterEncoding: 'csi-u',
      ctrlEnterCsiU: false,
    });
  });

  it('keeps Alt+Enter for claude and opencode but sends Ctrl+Enter as CSI u', () => {
    for (const harnessId of ['claude', 'opencode']) {
      expect(getHarnessEnterConfig(harnessId)).toEqual({
        windowsShiftEnterEncoding: 'alt-enter',
        ctrlEnterCsiU: true,
      });
    }
  });

  it('falls back to Alt+Enter without Ctrl+Enter CSI u for everything else', () => {
    const fallback = { windowsShiftEnterEncoding: 'alt-enter', ctrlEnterCsiU: false };
    for (const harnessId of [
      'codex',
      'copilot',
      'dsh',
      'qwen',
      'zcode',
      'shell',
      'custom',
      'fake',
    ]) {
      expect(getHarnessEnterConfig(harnessId)).toEqual(fallback);
    }
    expect(getHarnessEnterConfig('unknown-harness')).toEqual(fallback);
  });
});

describe('encodeShiftEnter', () => {
  it('prefers the Kitty sequence, then modifyOtherKeys, then Alt+Enter', () => {
    expect(encodeShiftEnter({ canSendCsiU: true, modifyOtherKeys: 2 })).toBe(SHIFT_ENTER_CSI_U);
    expect(encodeShiftEnter({ canSendCsiU: false, modifyOtherKeys: 2 })).toBe(
      modifyOtherKeysEnter(2),
    );
    expect(encodeShiftEnter({ canSendCsiU: false, modifyOtherKeys: 0 })).toBe(
      SHIFT_ENTER_ALT_FALLBACK,
    );
  });
});

describe('encodeCtrlEnter', () => {
  it('sends CSI u when the protocol is available and a plain CR otherwise', () => {
    expect(encodeCtrlEnter({ canSendCsiU: true })).toBe(CTRL_ENTER_CSI_U);
    expect(encodeCtrlEnter({ canSendCsiU: false })).toBe('\r');
  });
});

describe('TerminalInputModeTracker', () => {
  const tracker = (): TerminalInputModeTracker => new TerminalInputModeTracker();

  it('starts with no protocol and no alternate screen', () => {
    const input = tracker();
    expect(input.flags).toBe(0);
    expect(input.modifyOtherKeys).toBe(0);
    expect(input.isAlternateScreen).toBe(false);
  });

  it('pushes and pops the Kitty keyboard flags', () => {
    const input = tracker();
    input.scan('\x1b[>1u');
    expect(input.flags).toBe(1);
    input.scan('\x1b[>3u');
    expect(input.flags).toBe(3);
    input.scan('\x1b[<u');
    expect(input.flags).toBe(1);
    // Popping the last entry returns to "no protocol".
    input.scan('\x1b[<1u');
    expect(input.flags).toBe(0);
    // Popping an empty stack stays at zero.
    input.scan('\x1b[<5u');
    expect(input.flags).toBe(0);
  });

  it('pops several entries at once', () => {
    const input = tracker();
    input.scan('\x1b[>1u\x1b[>2u\x1b[>4u');
    expect(input.flags).toBe(4);
    input.scan('\x1b[<2u');
    expect(input.flags).toBe(1);
  });

  it('caps the push stack at sixteen entries', () => {
    const input = tracker();
    for (let step = 0; step < 20; step += 1) input.scan('\x1b[>1u');
    // The oldest entries were dropped, so sixteen pops empty the stack.
    for (let step = 0; step < 16; step += 1) input.scan('\x1b[<u');
    expect(input.flags).toBe(1);
    input.scan('\x1b[<u');
    expect(input.flags).toBe(0);
  });

  it('replaces, ORs and clears flags with the set sequence', () => {
    const input = tracker();
    input.scan('\x1b[=1u');
    expect(input.flags).toBe(1);
    input.scan('\x1b[=2;2u');
    expect(input.flags).toBe(3);
    input.scan('\x1b[=1;3u');
    expect(input.flags).toBe(2);
    input.scan('\x1b[=8u');
    expect(input.flags).toBe(8);
  });

  it('keeps a separate state for the main and the alternate screen', () => {
    const input = tracker();
    input.scan('\x1b[=5u');
    expect(input.flags).toBe(5);
    input.scan('\x1b[?1049h');
    expect(input.isAlternateScreen).toBe(true);
    expect(input.flags).toBe(0);
    input.scan('\x1b[>1u');
    expect(input.flags).toBe(1);
    input.scan('\x1b[?1049l');
    expect(input.isAlternateScreen).toBe(false);
    expect(input.flags).toBe(5);
    // The alternate state survives the round trip.
    input.scan('\x1b[?47h');
    expect(input.flags).toBe(1);
    input.scan('\x1b[?47l');
    expect(input.flags).toBe(5);
  });

  it('clears everything on a full reset', () => {
    const input = tracker();
    input.scan('\x1b[>1u\x1b[>4;2m\x1b[?1049h');
    input.scan('\x1bc');
    expect(input.flags).toBe(0);
    expect(input.modifyOtherKeys).toBe(0);
    expect(input.isAlternateScreen).toBe(false);
  });

  it('clears the keyboard flags on a soft reset but keeps modifyOtherKeys', () => {
    const input = tracker();
    input.scan('\x1b[>1u\x1b[>4;2m');
    input.scan('\x1b[!p');
    expect(input.flags).toBe(0);
    expect(input.modifyOtherKeys).toBe(2);
    // The push stack is gone too, so a pop cannot restore the old flags.
    input.scan('\x1b[<u');
    expect(input.flags).toBe(0);
  });

  it('reads the xterm modifyOtherKeys level', () => {
    const input = tracker();
    input.scan('\x1b[>4;2m');
    expect(input.modifyOtherKeys).toBe(2);
    input.scan('\x1b[>4;0m');
    expect(input.modifyOtherKeys).toBe(0);
    input.scan('\x1b[>4;1m');
    expect(input.modifyOtherKeys).toBe(1);
    input.scan('\x1b[>4m');
    expect(input.modifyOtherKeys).toBe(0);
  });

  it('survives a sequence split across chunks', () => {
    const input = tracker();
    input.scan('\x1b');
    input.scan('[>');
    input.scan('1u');
    expect(input.flags).toBe(1);
    input.scan('\x1b[>4;');
    input.scan('2m');
    expect(input.modifyOtherKeys).toBe(2);
    // A split right after the introducer is buffered the same way.
    input.scan('\x1b[?10');
    input.scan('49h');
    expect(input.isAlternateScreen).toBe(true);
  });

  it('starts a new sequence after a doubled ESC', () => {
    const input = tracker();
    // A stray ESC must not swallow the introducer of the sequence behind it.
    input.scan('\x1b\x1b[>1u');
    expect(input.flags).toBe(1);
    input.scan('\x1b\x1b\x1b[>4;2m');
    expect(input.modifyOtherKeys).toBe(2);
    input.scan('\x1b\x1b[<u');
    expect(input.flags).toBe(0);
  });

  it('ignores modifyOtherKeys parameters that only share the prefix', () => {
    const input = tracker();
    input.scan('\x1b[>4;2m');
    expect(input.modifyOtherKeys).toBe(2);
    // `>40` and `>41;2` are not `modifyOtherKeys` levels.
    input.scan('\x1b[>40m');
    expect(input.modifyOtherKeys).toBe(2);
    input.scan('\x1b[>41;2m');
    expect(input.modifyOtherKeys).toBe(2);
    input.scan('\x1b[>4m');
    expect(input.modifyOtherKeys).toBe(0);
  });

  it('reads the 8-bit CSI form', () => {
    const input = tracker();
    input.scan('\x9b>1u');
    expect(input.flags).toBe(1);
    input.scan('\x9b>4;2m');
    expect(input.modifyOtherKeys).toBe(2);
    input.scan('\x9b<u');
    expect(input.flags).toBe(0);
  });

  it('ignores ordinary output', () => {
    const input = tracker();
    input.scan('hello\x1b[1;1Hworld\x07');
    expect(input.flags).toBe(0);
    expect(input.modifyOtherKeys).toBe(0);
    expect(input.isAlternateScreen).toBe(false);
  });

  it('forgets everything on reset', () => {
    const input = tracker();
    input.scan('\x1b[>1u\x1b[>4;2m\x1b[?1049h');
    input.reset();
    expect(input.flags).toBe(0);
    expect(input.modifyOtherKeys).toBe(0);
    expect(input.isAlternateScreen).toBe(false);
  });
});

function enterEvent(overrides: Partial<ModifiedEnterKeyEvent>): ModifiedEnterKeyEvent {
  return {
    key: 'Enter',
    code: 'Enter',
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

describe('resolveModifiedEnterSequence', () => {
  it('sends CSI u for Shift+Enter on pi under Windows even without a protocol', () => {
    expect(
      resolveModifiedEnterSequence(enterEvent({ shiftKey: true }), {
        harnessId: 'pi',
        isWindows: true,
        kittyFlags: 0,
        modifyOtherKeys: 0,
      }),
    ).toBe(SHIFT_ENTER_CSI_U);
  });

  it('falls back to Alt+Enter for Shift+Enter on Windows without a protocol', () => {
    for (const harnessId of ['claude', 'codex', 'copilot', 'shell']) {
      expect(
        resolveModifiedEnterSequence(enterEvent({ shiftKey: true }), {
          harnessId,
          isWindows: true,
          kittyFlags: 0,
          modifyOtherKeys: 0,
        }),
      ).toBe(SHIFT_ENTER_ALT_FALLBACK);
    }
  });

  it('prefers CSI u for Shift+Enter whenever the Kitty protocol is active', () => {
    for (const harnessId of ['pi', 'claude', 'codex', 'copilot', 'shell']) {
      expect(
        resolveModifiedEnterSequence(enterEvent({ shiftKey: true }), {
          harnessId,
          isWindows: false,
          kittyFlags: 1,
          modifyOtherKeys: 0,
        }),
      ).toBe(SHIFT_ENTER_CSI_U);
    }
  });

  it('uses modifyOtherKeys for Shift+Enter when no Kitty protocol is active', () => {
    for (const harnessId of ['claude', 'codex', 'copilot']) {
      expect(
        resolveModifiedEnterSequence(enterEvent({ shiftKey: true }), {
          harnessId,
          isWindows: true,
          kittyFlags: 0,
          modifyOtherKeys: 2,
        }),
      ).toBe(modifyOtherKeysEnter(2));
    }
  });

  it('sends Ctrl+Enter as CSI u for claude and opencode', () => {
    for (const harnessId of ['claude', 'opencode']) {
      expect(
        resolveModifiedEnterSequence(enterEvent({ ctrlKey: true }), {
          harnessId,
          isWindows: true,
          kittyFlags: 0,
          modifyOtherKeys: 0,
        }),
      ).toBe(CTRL_ENTER_CSI_U);
    }
  });

  it('leaves Ctrl+Enter to xterm where the harness does not expect CSI u', () => {
    for (const harnessId of ['codex', 'shell']) {
      expect(
        resolveModifiedEnterSequence(enterEvent({ ctrlKey: true }), {
          harnessId,
          isWindows: true,
          kittyFlags: 0,
          modifyOtherKeys: 0,
        }),
      ).toBeNull();
    }
  });

  it('intercepts Alt+Enter only while modifyOtherKeys is the listener', () => {
    expect(
      resolveModifiedEnterSequence(enterEvent({ altKey: true }), {
        harnessId: 'codex',
        isWindows: true,
        kittyFlags: 0,
        modifyOtherKeys: 2,
      }),
    ).toBe(modifyOtherKeysEnter(3));
    expect(
      resolveModifiedEnterSequence(enterEvent({ altKey: true }), {
        harnessId: 'codex',
        isWindows: true,
        kittyFlags: 0,
        modifyOtherKeys: 0,
      }),
    ).toBeNull();
    // With the Kitty protocol active xterm already sends the right sequence.
    expect(
      resolveModifiedEnterSequence(enterEvent({ altKey: true }), {
        harnessId: 'codex',
        isWindows: true,
        kittyFlags: 1,
        modifyOtherKeys: 2,
      }),
    ).toBeNull();
  });

  it('never intercepts a plain Enter', () => {
    expect(
      resolveModifiedEnterSequence(enterEvent({}), {
        harnessId: 'pi',
        isWindows: true,
        kittyFlags: 1,
        modifyOtherKeys: 2,
      }),
    ).toBeNull();
  });

  it('never intercepts Enter while an IME composition is in progress', () => {
    const context = {
      harnessId: 'pi',
      isWindows: true,
      kittyFlags: 1,
      modifyOtherKeys: 2,
    };
    expect(
      resolveModifiedEnterSequence(enterEvent({ shiftKey: true, isComposing: true }), context),
    ).toBeNull();
    expect(
      resolveModifiedEnterSequence(enterEvent({ shiftKey: true, keyCode: 229 }), context),
    ).toBeNull();
  });

  it('ignores keys that are not Enter', () => {
    expect(
      resolveModifiedEnterSequence(enterEvent({ key: 'a', code: 'KeyA', shiftKey: true }), {
        harnessId: 'pi',
        isWindows: true,
        kittyFlags: 1,
        modifyOtherKeys: 2,
      }),
    ).toBeNull();
  });
});
