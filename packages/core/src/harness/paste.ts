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
 * Pause between the pasted body and its submit keypress, in milliseconds.
 *
 * Both agent TUIs keep a paste burst open for a moment after the last byte and
 * absorb an Enter that arrives inside that window as one more newline of the
 * pasted text: the prompt then sits in the input box and never runs. Measured
 * on Windows ConPTY with codex-cli 0.174.0 (Rust/ratatui, bracketed paste on,
 * no Kitty keyboard protocol) a 60 ms pause is swallowed and 100 ms already
 * works, so the boundary is near 100 ms; Copilot CLI 1.0.116 (Node/Ink,
 * bracketed paste on, `CSI > 4 ; 2 m`, Kitty flags only queried) re-renders the
 * block asynchronously on top of that. 300 ms clears the window with room for
 * one slow re-render and is still below what a user notices.
 */
export const DEFAULT_PASTE_SUBMIT_DELAY_MS = 300;

/** UTF-16 units of pasted body that one extra millisecond of pause covers. */
const PASTE_BYTES_PER_DELAY_MS = 64;

/** Cap of the size-dependent part of the pause, so a huge prompt still submits. */
const PASTE_SIZE_DELAY_CAP_MS = 500;

/**
 * Pause to use before the submit keypress of a block whose body is
 * `bodyLength` UTF-16 units long.
 *
 * The window a TUI needs before it accepts a keypress starts after the last
 * byte it consumed, not after the write, so a block of many kilobytes buys
 * itself extra time on top of the floor. The extra part is capped: a very large
 * prompt must still submit, only a little later.
 *
 * `floorMs <= 0` returns 0, which callers use to keep the write synchronous.
 */
export function pasteSubmitDelayMs(
  bodyLength: number,
  floorMs: number = DEFAULT_PASTE_SUBMIT_DELAY_MS,
): number {
  if (floorMs <= 0) return 0;
  const extra = Math.min(
    Math.ceil(Math.max(0, bodyLength) / PASTE_BYTES_PER_DELAY_MS),
    PASTE_SIZE_DELAY_CAP_MS,
  );
  return floorMs + extra;
}

/**
 * Default upper bound of the wait for a TUI to echo the pasted block, in
 * milliseconds. An idle agent has an old `lastOutputAt`, so the settle cannot
 * rely on silence alone: it must first see output that arrived after the write
 * before a quiet window means anything.
 */
export const DEFAULT_PASTE_ECHO_MAX_WAIT_MS = 1200;

/** UTF-16 units of pasted body that one extra millisecond of echo wait covers. */
const PASTE_ECHO_BYTES_PER_MS = 32;

/** Cap of the size-dependent part of the echo wait, so a huge prompt still submits. */
const PASTE_ECHO_SIZE_CAP_MS = 600;

/**
 * How long to wait for a TUI to echo the pasted block before submitting anyway.
 *
 * A slow TUI (Copilot, dsh-tui) can take a few hundred milliseconds to paint the
 * block, longer still for a large body, so this scales slightly with
 * `bodyLength`. Once the echo arrived the caller still waits a quiet window; this
 * is only the bound on the first render arriving at all, so a silent CLI never
 * hangs. `baseMs <= 0` returns 0, which callers use to keep the write
 * synchronous.
 */
export function pasteEchoWaitMs(
  bodyLength: number,
  baseMs: number = DEFAULT_PASTE_ECHO_MAX_WAIT_MS,
): number {
  if (baseMs <= 0) return 0;
  const extra = Math.min(
    Math.ceil(Math.max(0, bodyLength) / PASTE_ECHO_BYTES_PER_MS),
    PASTE_ECHO_SIZE_CAP_MS,
  );
  return baseMs + extra;
}

/**
 * A block split into the bytes that go into the input and the keypress that
 * submits it.
 *
 * The two parts are written by separate `pty.write` calls with a pause between
 * them (`pasteSubmitDelayMs`). On Windows ConPTY and in Ink-style TUIs a `\r`
 * that arrives in the same chunk as `CSI 201~`, or inside the paste-burst
 * window right after it, is swallowed while bracketed-paste mode closes, so the
 * prompt would sit in the input box instead of being submitted.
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
  options: { singleSubmission?: boolean; submit?: boolean } = {},
): PasteChunks {
  const normalized = normalize(text);
  if (mode === 'bracketed-paste') {
    // A trailing line break stays part of the block: measured on codex-cli
    // 0.174.0 and Copilot CLI 1.0.116, a pasted `\n` does not continue the
    // prompt past the Enter, both CLIs trim it themselves, so the bytes the
    // caller composed are written unchanged.
    //
    // A literal backslash right before the Enter is a line continuation for
    // TUIs such as pi and Claude Code: they delete the `\` and insert a
    // newline instead of submitting. A trailing space separates the two, but it
    // only matters when the block is submitted, so a quick paste keeps the
    // text exactly as composed.
    const safe =
      options.submit === false || !normalized.endsWith('\\') ? normalized : `${normalized} `;
    return { body: `${PASTE_START}${safe}${PASTE_END}`, submit: '\r' };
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
