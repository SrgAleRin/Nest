/**
 * Global keyboard shortcuts (product §7: `Ctrl+Shift+P`, `Ctrl+N`, `Ctrl+`,
 * `Ctrl+W`, `Ctrl+Tab`, `Ctrl+1..9`).
 *
 * The terminal keeps the keys a shell needs: while focus is inside a terminal,
 * `Ctrl+N` (history-next), `Ctrl+W` (kill-word) and `Ctrl+B` (readline `backward-char`,
 * tmux prefix) are sent to the PTY instead of being stolen. `Ctrl+Tab`, `Ctrl+``
 * and `Ctrl+Shift+B` are not shell bindings, so they work everywhere, like
 * `Ctrl+Shift+P`. `F6` is a function key no shell binds, so the region cycle
 * works everywhere too.
 */

export type Shortcut =
  | 'palette'
  | 'new-task'
  | 'close-tab'
  | 'next-tab'
  | 'previous-tab'
  | 'tab-1'
  | 'tab-2'
  | 'tab-3'
  | 'tab-4'
  | 'tab-5'
  | 'tab-6'
  | 'tab-7'
  | 'tab-8'
  | 'tab-9'
  | 'focus-terminal'
  | 'next-region'
  | 'previous-region'
  | 'toggle-left-panel';

export interface ShortcutEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export interface ShortcutContext {
  /** Focus is inside a terminal, so shell bindings win. */
  terminalFocused: boolean;
}

/** The shortcut this key event triggers, or null when it belongs elsewhere. */
export function resolveShortcut(event: ShortcutEvent, context: ShortcutContext): Shortcut | null {
  // The region cycle needs no modifier: a bare function key is the only way to
  // leave a terminal or an editor without giving up its own bindings. AltGr
  // (ctrl + alt) never means it, and a modified F6 belongs to the window.
  if (event.key === 'F6' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    return event.shiftKey ? 'previous-region' : 'next-region';
  }
  if (event.altKey) return null;
  if (!(event.ctrlKey || event.metaKey)) return null;

  const key = event.key.toLowerCase();
  const isLetter = (letter: string, code: string): boolean => event.code === code || key === letter;
  // No shell binds `Ctrl+1..9` to editing, so the numbered tabs work
  // everywhere, like `Ctrl+Tab`.
  if (!event.shiftKey && /^[1-9]$/.test(event.key)) return `tab-${event.key}` as Shortcut;
  if (event.shiftKey) {
    if (isLetter('p', 'KeyP')) return 'palette';
    if (key === 'tab') return 'previous-tab';
    // `Ctrl+Shift+B` belongs to no shell, so the sidebar toggles even in a terminal.
    if (isLetter('b', 'KeyB')) return 'toggle-left-panel';
    return null;
  }

  if (key === 'tab') return 'next-tab';
  if (event.code === 'Backquote' || key === '`') return 'focus-terminal';
  if (isLetter('n', 'KeyN')) return context.terminalFocused ? null : 'new-task';
  if (isLetter('w', 'KeyW')) return context.terminalFocused ? null : 'close-tab';
  if (isLetter('b', 'KeyB')) return context.terminalFocused ? null : 'toggle-left-panel';
  return null;
}
