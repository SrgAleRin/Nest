/**
 * How a multi-line block is written into a harness PTY.
 *
 * Agent TUIs that enable bracketed paste keep the pasted block as one input,
 * newlines included, and submit it once with a single Enter. A CLI that does
 * not understand `CSI 200~` shows those bytes literally, so it gets plain
 * lines instead: one submitted line per `\r`.
 */
export type PasteInputMode = 'bracketed-paste' | 'line';

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
/** A terminator inside the note would end the paste early and split it. */
const STRAY_END = PASTE_END;

/**
 * A block split into the bytes that go into the input and the keypress that
 * submits it.
 *
 * The two parts are written by separate `pty.write` calls with a short pause
 * between them. On Windows ConPTY and in Ink-style TUIs a `\r` that arrives in
 * the same chunk as `CSI 201~` is swallowed while bracketed-paste mode closes,
 * so the prompt would sit in the input box instead of being submitted.
 */
export interface PasteChunks {
  /** Text as it enters the input, without the submit keypress. */
  body: string;
  /** Bytes that submit the block, or null when the body already does. */
  submit: string | null;
}

/**
 * The exact bytes written for a block of text.
 *
 * - `bracketed-paste`: `CSI 200~` + text (`\n` newlines) + `CSI 201~` + `\r`.
 * - `line`: every line terminated with `\r`, so each one is submitted on its
 *   own and the last `\r` submits the block. Blank lines are dropped: an empty
 *   input would only submit an empty prompt.
 *
 * Stray `CSI 201~` sequences inside the text are stripped either way: they
 * would end the paste early and split the note.
 */
export function buildPaste(
  text: string,
  mode: PasteInputMode,
  options: { singleSubmission?: boolean } = {},
): string {
  const { body, submit } = buildPasteChunks(text, mode, options);
  return submit === null ? body : `${body}${submit}`;
}

/**
 * Same content as `buildPaste`, split into the input body and its submit
 * keypress so a caller can write them as two separate PTY writes.
 */
export function buildPasteChunks(
  text: string,
  mode: PasteInputMode,
  options: { singleSubmission?: boolean } = {},
): PasteChunks {
  const normalized = normalize(text);
  if (mode === 'bracketed-paste') {
    return { body: `${PASTE_START}${normalized}${PASTE_END}`, submit: '\r' };
  }
  if (options.singleSubmission) {
    // A line-mode harness treats literal newline or tab as a keypress.
    return {
      body: normalized
        .trimEnd()
        .replace(/\r?\n|\r/g, '\\n')
        .replace(/\t/g, ' '),
      submit: '\r',
    };
  }
  const lines = normalized.split('\n').filter((line) => line.length > 0);
  return { body: lines.map((line) => `${line}\r`).join(''), submit: null };
}

/** A stray terminator would end the paste early; CRLF is not a keypress. */
function normalize(text: string): string {
  return text.split(STRAY_END).join('').replace(/\r\n/g, '\n');
}
