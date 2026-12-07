/**
 * Where the keyboard should land when the window comes back to the front.
 *
 * Returning to the app with `Alt+Tab`, a taskbar click or a tray restore must
 * put the caret back into the terminal the user was typing in — but only when
 * that terminal is the surface on screen and nothing else owns the keyboard.
 */

/** The focus-related facts the decision needs, read off the DOM by the caller. */
export interface TerminalFocusInput {
  /** The center shows the terminals (`centerState.active === 'terminal'`). */
  terminalVisible: boolean;
  /** The selected task has a selected session, so there is a terminal to focus. */
  hasSelectedSession: boolean;
  /** A dialog is on screen and owns the keyboard. */
  modalOpen: boolean;
  /** `document.activeElement.tagName`, `null` when there is no element. */
  activeElementTag: string | null;
  /**
   * The focused element takes typed text: an input, a textarea, a select, a
   * `contenteditable` block or the diff editor. xterm's helper textarea is
   * reported as not editable: it *is* the terminal.
   */
  activeElementEditable: boolean;
  /** The focused element lives inside a `.terminal-view`. */
  insideTerminal: boolean;
}

/** Tags that swallow typing. `contenteditable` has no tag of its own. */
const EDITABLE_TAGS: ReadonlySet<string> = new Set(['INPUT', 'SELECT', 'TEXTAREA']);

/**
 * Whether a window `focus` event should move the caret into the active
 * terminal. Focus on the body, a sidebar card, a tab or a panel button is
 * handed to the terminal so the user can type at once; an editable control
 * outside the terminal (a dialog field, the commit box, the diff editor) keeps
 * the keyboard, and so does the find bar of a terminal, which is an editable
 * control inside the terminal view.
 */
export function shouldAutoFocusTerminal(input: TerminalFocusInput): boolean {
  if (!input.terminalVisible || !input.hasSelectedSession || input.modalOpen) return false;
  // The find bar of a terminal is editable and lives inside the view: coming
  // back to the window must leave the caret in the query being typed.
  if (input.insideTerminal) return !input.activeElementEditable;
  if (input.activeElementEditable) return false;
  const tag = input.activeElementTag?.toUpperCase() ?? null;
  // No element at all, or one that does not take text (the body, a button, a
  // card): the active terminal takes the focus.
  return tag === null || !EDITABLE_TAGS.has(tag);
}
