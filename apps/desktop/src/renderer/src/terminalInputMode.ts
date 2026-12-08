/**
 * Modified-Enter input for agent terminals.
 *
 * A bare `\r` submits a prompt in every TUI agent, so `Shift+Enter` (and
 * `Ctrl+Enter`) have to reach the PTY as a *modified* key instead. There is no
 * single encoding that all of them understand: modern terminals negotiate the
 * Kitty keyboard protocol (`CSI u`) or xterm's `modifyOtherKeys`, and Windows
 * ConPTY hosts differ from a plain Unix PTY. The helpers below track which
 * protocol the running program asked for and pick the sequence that the
 * harness on the other end actually accepts.
 *
 * Everything here is pure: no DOM, no xterm, no React.
 */

/** Kitty keyboard protocol: `Shift+Enter`. */
export const SHIFT_ENTER_CSI_U = '\x1b[13;2u';

/** Kitty keyboard protocol: `Ctrl+Enter`. */
export const CTRL_ENTER_CSI_U = '\x1b[13;5u';

/** What a TUI agent reads as "insert a newline" when no protocol is active. */
export const SHIFT_ENTER_ALT_FALLBACK = '\x1b\r';

/**
 * xterm `modifyOtherKeys` form of a modified Enter. Modifier numbers follow
 * the xterm table: 2 is Shift, 3 is Alt, 5 is Ctrl.
 */
export function modifyOtherKeysEnter(modifier: number): string {
  return `\x1b[27;${modifier};13~`;
}

/** How a harness wants `Shift+Enter` and `Ctrl+Enter` encoded. */
export interface HarnessEnterConfig {
  /**
   * Windows ConPTY does not forward a real `Shift+Enter`, so it has to be
   * synthesized: `csi-u` for harnesses that parse the Kitty sequence, `alt-enter`
   * (ESC + CR) for the ones that only know that idiom.
   */
  windowsShiftEnterEncoding: 'csi-u' | 'alt-enter';
  /** `Ctrl+Enter` is sent as `CSI u` even where the protocol is not active. */
  ctrlEnterCsiU: boolean;
}

const DEFAULT_ENTER_CONFIG: HarnessEnterConfig = {
  windowsShiftEnterEncoding: 'alt-enter',
  ctrlEnterCsiU: false,
};

const HARNESS_ENTER_CONFIG: Record<string, HarnessEnterConfig> = {
  pi: { windowsShiftEnterEncoding: 'csi-u', ctrlEnterCsiU: false },
  claude: { windowsShiftEnterEncoding: 'alt-enter', ctrlEnterCsiU: true },
  opencode: { windowsShiftEnterEncoding: 'alt-enter', ctrlEnterCsiU: true },
};

/** The per-harness defaults, mirroring Orca's `tui-agent-config` table. */
export function getHarnessEnterConfig(harnessId: string): HarnessEnterConfig {
  return HARNESS_ENTER_CONFIG[harnessId] ?? DEFAULT_ENTER_CONFIG;
}

/** `Shift+Enter` for the given protocol state. */
export function encodeShiftEnter(options: {
  canSendCsiU: boolean;
  modifyOtherKeys: number;
}): string {
  if (options.canSendCsiU) return SHIFT_ENTER_CSI_U;
  if (options.modifyOtherKeys > 0) return modifyOtherKeysEnter(2);
  return SHIFT_ENTER_ALT_FALLBACK;
}

/** `Ctrl+Enter` for the given protocol state. */
export function encodeCtrlEnter(options: { canSendCsiU: boolean }): string {
  if (options.canSendCsiU) return CTRL_ENTER_CSI_U;
  return '\r';
}

/** The subset of a DOM keyboard event the resolver needs. */
export interface ModifiedEnterKeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/** The protocol and harness state a modified-Enter decision depends on. */
export interface ModifiedEnterContext {
  harnessId: string;
  isWindows: boolean;
  kittyFlags: number;
  modifyOtherKeys: number;
}

/**
 * The bytes to write to the PTY for a modified Enter, or `null` when the event
 * is not a modified Enter and xterm should handle it on its own.
 *
 * An IME composition never matches: Enter is how a candidate is committed.
 */
export function resolveModifiedEnterSequence(
  event: ModifiedEnterKeyEvent,
  context: ModifiedEnterContext,
): string | null {
  if (event.isComposing === true || event.keyCode === 229) return null;
  if (event.key !== 'Enter') return null;

  const { shiftKey, ctrlKey, metaKey, altKey } = event;

  if (shiftKey && !ctrlKey && !metaKey && !altKey) {
    const config = getHarnessEnterConfig(context.harnessId);
    const canSendCsiU =
      context.kittyFlags > 0 || (context.isWindows && config.windowsShiftEnterEncoding === 'csi-u');
    return encodeShiftEnter({ canSendCsiU, modifyOtherKeys: context.modifyOtherKeys });
  }

  if (altKey && !shiftKey && !ctrlKey && !metaKey) {
    // Only intercept when `modifyOtherKeys` is the only thing listening: the
    // rest of the time xterm already sends the right Alt+Enter.
    if (context.kittyFlags === 0 && context.modifyOtherKeys > 0) return modifyOtherKeysEnter(3);
    return null;
  }

  if (ctrlKey && !metaKey && !altKey && !shiftKey) {
    const config = getHarnessEnterConfig(context.harnessId);
    const canSendCsiU = !context.isWindows || context.kittyFlags > 0 || config.ctrlEnterCsiU;
    // Without a protocol the plain `\r` of xterm is already correct, so leave
    // the event alone instead of re-sending it.
    return canSendCsiU ? CTRL_ENTER_CSI_U : null;
  }

  return null;
}

const ESC = '\x1b';
const CSI_8BIT = '\x9b';
/** A partial sequence kept between chunks is bounded, so a broken stream cannot grow. */
const MAX_SCAN_TAIL = 4096;
/** Kitty's own stack depth limit. */
const MAX_KITTY_STACK = 16;

/** One screen's keyboard state: the active flags and the push stack behind them. */
interface KeyboardState {
  flags: number;
  stack: number[];
}

/** End index of the CSI that starts at `start`, or `-1` when it is incomplete. */
function findCsiEnd(data: string, start: number): number {
  for (let index = start; index < data.length; index += 1) {
    const code = data.charCodeAt(index);
    if (code >= 0x40 && code <= 0x7e) return index;
  }
  return -1;
}

/**
 * Follows the keyboard-protocol state of a PTY stream.
 *
 * Agent TUIs switch the Kitty keyboard protocol on (`CSI > 1 u`) and restore
 * the previous state on exit (`CSI < u`), and some emit xterm's
 * `modifyOtherKeys` (`CSI > 4 ; 2 m`) instead. The tracker reads those
 * sequences out of the output and keeps a separate state for the main and the
 * alternate screen, because a full-screen TUI runs on the alternate screen and
 * its sequences never apply to the shell prompt underneath.
 */
export class TerminalInputModeTracker {
  private main: KeyboardState = { flags: 0, stack: [] };
  private alt: KeyboardState = { flags: 0, stack: [] };
  private alternateScreen = false;
  private otherKeys = 0;
  private scanTail = '';

  /** Kitty keyboard flags the running program asked for. */
  get flags(): number {
    return this.active.flags;
  }

  /** xterm `modifyOtherKeys` level, `0` when the program never set it. */
  get modifyOtherKeys(): number {
    return this.otherKeys;
  }

  get isAlternateScreen(): boolean {
    return this.alternateScreen;
  }

  /** Back to the initial state, e.g. when the session restarts. */
  reset(): void {
    this.main = { flags: 0, stack: [] };
    this.alt = { flags: 0, stack: [] };
    this.alternateScreen = false;
    this.otherKeys = 0;
    this.scanTail = '';
  }

  /** Reads the protocol sequences out of one output chunk. */
  scan(chunk: string): void {
    if (chunk.length === 0) return;
    const data = this.scanTail + chunk;
    this.scanTail = '';
    let index = 0;
    while (index < data.length) {
      const char = data[index];
      if (char === ESC) {
        // A chunk boundary can split a sequence: keep the tail for the next one.
        if (index + 1 >= data.length) {
          this.keepTail(data.slice(index));
          return;
        }
        const next = data[index + 1];
        if (next === '[') {
          const end = findCsiEnd(data, index + 2);
          if (end < 0) {
            this.keepTail(data.slice(index));
            return;
          }
          this.applyCsi(data.slice(index + 2, end), data.charAt(end));
          index = end + 1;
          continue;
        }
        // RIS: a full terminal reset clears the protocol state as well.
        if (next === 'c') {
          this.reset();
          index += 2;
          continue;
        }
        // A second ESC starts a new sequence right away (e.g. `ESC ESC [ > 1 u`):
        // consume only this one so the next pass reads the real introducer.
        if (next === ESC) {
          index += 1;
          continue;
        }
        // Other escape sequences carry no keyboard state; skip the introducer.
        index += 2;
        continue;
      }
      if (char === CSI_8BIT) {
        const end = findCsiEnd(data, index + 1);
        if (end < 0) {
          this.keepTail(data.slice(index));
          return;
        }
        this.applyCsi(data.slice(index + 1, end), data.charAt(end));
        index = end + 1;
        continue;
      }
      index += 1;
    }
  }

  private get active(): KeyboardState {
    return this.alternateScreen ? this.alt : this.main;
  }

  private keepTail(tail: string): void {
    this.scanTail = tail.length > MAX_SCAN_TAIL ? tail.slice(-MAX_SCAN_TAIL) : tail;
  }

  private applyCsi(params: string, final: string): void {
    if (final === 'p') {
      if (params === '!') this.softReset();
      return;
    }
    if (final === 'u') {
      if (params.startsWith('>')) this.kittyPush(params.slice(1));
      else if (params.startsWith('<')) this.kittyPop(params.slice(1));
      else if (params.startsWith('=')) this.kittySet(params.slice(1));
      return;
    }
    if (final === 'm') {
      // `CSI > 4 ; n m` is `modifyOtherKeys`, `CSI > 4 m` turns it back off.
      // `>40` / `>41;2` are different parameters and must not match.
      if (params === '>4' || params.startsWith('>4;')) {
        this.setModifyOtherKeys(params.slice(2));
      }
      return;
    }
    if (final === 'h' || final === 'l') this.setAlternateScreen(params, final === 'h');
  }

  /** DECSTR keeps `modifyOtherKeys`, exactly like a real terminal reset. */
  private softReset(): void {
    this.main = { flags: 0, stack: [] };
    this.alt = { flags: 0, stack: [] };
  }

  private setAlternateScreen(params: string, enter: boolean): void {
    if (!params.startsWith('?')) return;
    const modes = params.slice(1).split(';');
    if (!modes.some((mode) => mode === '47' || mode === '1047' || mode === '1049')) return;
    this.alternateScreen = enter;
  }

  private kittyPush(raw: string): void {
    const state = this.active;
    const flags = Number(raw) || 0;
    // A stack deeper than the protocol limit drops the oldest entry instead of
    // growing without bound.
    if (state.stack.length >= MAX_KITTY_STACK) state.stack.shift();
    state.stack.push(state.flags);
    state.flags = flags;
  }

  private kittyPop(raw: string): void {
    const state = this.active;
    const count = Math.max(1, Number(raw) || 1);
    for (let step = 0; step < count; step += 1) {
      const previous = state.stack.pop();
      // Popping an empty stack means "no protocol": flags go back to zero.
      if (previous === undefined) {
        state.flags = 0;
        return;
      }
      state.flags = previous;
    }
  }

  private kittySet(raw: string): void {
    const [flagsPart, modePart] = raw.split(';');
    const flags = Number(flagsPart) || 0;
    const mode = Number(modePart ?? '') || 1;
    const state = this.active;
    if (mode === 2) state.flags |= flags;
    else if (mode === 3) state.flags &= ~flags;
    else state.flags = flags;
  }

  private setModifyOtherKeys(rest: string): void {
    const parts = rest.split(';');
    this.otherKeys = Number(parts[1] ?? '') || 0;
  }
}
