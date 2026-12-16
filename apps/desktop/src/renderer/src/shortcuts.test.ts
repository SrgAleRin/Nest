import { describe, expect, it } from 'vitest';
import { resolveShortcut, type ShortcutEvent } from './shortcuts';

function key(overrides: Partial<ShortcutEvent>): ShortcutEvent {
  return { key: '', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, ...overrides };
}

const away = { terminalFocused: false };
const inTerminal = { terminalFocused: true };

describe('shortcuts', () => {
  it('opens the palette on Ctrl+Shift+P from anywhere, including a terminal', () => {
    expect(resolveShortcut(key({ key: 'P', shiftKey: true }), inTerminal)).toBe('palette');
    expect(resolveShortcut(key({ key: 'p', shiftKey: true }), away)).toBe('palette');
  });

  it('creates tasks and closes tabs only when the shell does not own the key', () => {
    expect(resolveShortcut(key({ key: 'n' }), away)).toBe('new-task');
    expect(resolveShortcut(key({ key: 'w' }), away)).toBe('close-tab');
    // Bash uses both: history-next and kill-word must reach the PTY.
    expect(resolveShortcut(key({ key: 'n' }), inTerminal)).toBeNull();
    expect(resolveShortcut(key({ key: 'w' }), inTerminal)).toBeNull();
  });

  it('toggles the left panel on Ctrl+B, but leaves the shell its own binding', () => {
    expect(resolveShortcut(key({ key: 'b' }), away)).toBe('toggle-left-panel');
    // Readline `backward-char` and the tmux prefix must reach the PTY.
    expect(resolveShortcut(key({ key: 'b' }), inTerminal)).toBeNull();
  });

  it('toggles the left panel on Ctrl+Shift+B from anywhere, including a terminal', () => {
    expect(resolveShortcut(key({ key: 'B', shiftKey: true }), away)).toBe('toggle-left-panel');
    expect(resolveShortcut(key({ key: 'B', shiftKey: true }), inTerminal)).toBe(
      'toggle-left-panel',
    );
  });

  it('cycles tabs in both directions, from anywhere', () => {
    expect(resolveShortcut(key({ key: 'Tab' }), inTerminal)).toBe('next-tab');
    expect(resolveShortcut(key({ key: 'Tab', shiftKey: true }), inTerminal)).toBe('previous-tab');
  });

  it('switches to a numbered tab on Ctrl+1..9, from anywhere', () => {
    for (let index = 1; index <= 9; index += 1) {
      const digit = key({ key: String(index) });
      expect(resolveShortcut(digit, away)).toBe(`tab-${index}`);
      expect(resolveShortcut(digit, inTerminal)).toBe(`tab-${index}`);
    }
  });

  it('leaves Ctrl+0, Ctrl+Shift+1 and Alt+1 to the shell', () => {
    expect(resolveShortcut(key({ key: '0' }), away)).toBeNull();
    expect(resolveShortcut(key({ key: '0' }), inTerminal)).toBeNull();
    expect(resolveShortcut(key({ key: '1', shiftKey: true }), away)).toBeNull();
    expect(resolveShortcut(key({ key: '1', altKey: true }), away)).toBeNull();
  });

  it('focuses the terminal on Ctrl+` and ignores other modifiers', () => {
    expect(resolveShortcut(key({ key: '`' }), away)).toBe('focus-terminal');
    expect(resolveShortcut(key({ key: '`', altKey: true }), away)).toBeNull();
    expect(resolveShortcut(key({ key: '`', ctrlKey: false }), away)).toBeNull();
    expect(resolveShortcut(key({ key: 'x' }), away)).toBeNull();
  });

  it('cycles the regions on a bare F6, from anywhere', () => {
    expect(resolveShortcut(key({ key: 'F6', ctrlKey: false }), inTerminal)).toBe('next-region');
    expect(resolveShortcut(key({ key: 'F6', ctrlKey: false }), away)).toBe('next-region');
    expect(resolveShortcut(key({ key: 'F6', ctrlKey: false, shiftKey: true }), inTerminal)).toBe(
      'previous-region',
    );
  });

  it('leaves a modified F6 to the window and to the shell', () => {
    expect(resolveShortcut(key({ key: 'F6' }), away)).toBeNull();
    expect(resolveShortcut(key({ key: 'F6', metaKey: true }), away)).toBeNull();
    expect(resolveShortcut(key({ key: 'F6', ctrlKey: false, altKey: true }), away)).toBeNull();
  });

  it('matches physical key codes on non-Latin keyboard layouts', () => {
    expect(resolveShortcut(key({ key: '\u0417', code: 'KeyP', shiftKey: true }), inTerminal)).toBe(
      'palette',
    );
    expect(resolveShortcut(key({ key: '\u0418', code: 'KeyB', shiftKey: true }), inTerminal)).toBe(
      'toggle-left-panel',
    );
    expect(resolveShortcut(key({ key: '\u0442', code: 'KeyN' }), away)).toBe('new-task');
    expect(resolveShortcut(key({ key: '\u0446', code: 'KeyW' }), away)).toBe('close-tab');
    expect(resolveShortcut(key({ key: '\u0451', code: 'Backquote' }), away)).toBe('focus-terminal');
  });
});
