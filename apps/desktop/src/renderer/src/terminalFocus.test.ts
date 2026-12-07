import { describe, expect, it } from 'vitest';
import { shouldAutoFocusTerminal, type TerminalFocusInput } from './terminalFocus';

/** Focus on the body, the terminal on screen, a session selected. */
const body: TerminalFocusInput = {
  terminalVisible: true,
  hasSelectedSession: true,
  modalOpen: false,
  activeElementTag: 'BODY',
  activeElementEditable: false,
  insideTerminal: false,
};

describe('shouldAutoFocusTerminal', () => {
  it('focuses the terminal when the body owns the keyboard', () => {
    expect(shouldAutoFocusTerminal(body)).toBe(true);
  });

  it('focuses the terminal from a card, a tab or a panel button', () => {
    expect(shouldAutoFocusTerminal({ ...body, activeElementTag: 'BUTTON' })).toBe(true);
    expect(shouldAutoFocusTerminal({ ...body, activeElementTag: 'A' })).toBe(true);
    expect(shouldAutoFocusTerminal({ ...body, activeElementTag: 'DIV' })).toBe(true);
  });

  it('does not touch the focus while a tool surface is on screen', () => {
    expect(shouldAutoFocusTerminal({ ...body, terminalVisible: false })).toBe(false);
  });

  it('does not focus without a selected session', () => {
    expect(shouldAutoFocusTerminal({ ...body, hasSelectedSession: false })).toBe(false);
  });

  it('leaves the keyboard to an open dialog', () => {
    expect(shouldAutoFocusTerminal({ ...body, modalOpen: true })).toBe(false);
  });

  it('keeps the caret in an editable control outside the terminal', () => {
    expect(
      shouldAutoFocusTerminal({
        ...body,
        activeElementTag: 'INPUT',
        activeElementEditable: true,
      }),
    ).toBe(false);
    // The diff editor has no editable tag of its own: the caller reports it.
    expect(shouldAutoFocusTerminal({ ...body, activeElementEditable: true })).toBe(false);
  });

  it('leaves the terminal find bar its caret', () => {
    expect(
      shouldAutoFocusTerminal({
        ...body,
        activeElementTag: 'INPUT',
        activeElementEditable: true,
        insideTerminal: true,
      }),
    ).toBe(false);
  });

  it('hands xterm its own focus back', () => {
    // xterm types through a hidden `<textarea>`, so the caller reports it as
    // inside the terminal and not editable.
    expect(
      shouldAutoFocusTerminal({
        ...body,
        activeElementTag: 'TEXTAREA',
        activeElementEditable: false,
        insideTerminal: true,
      }),
    ).toBe(true);
  });

  it('tolerates a missing active element', () => {
    expect(shouldAutoFocusTerminal({ ...body, activeElementTag: null })).toBe(true);
  });
});
