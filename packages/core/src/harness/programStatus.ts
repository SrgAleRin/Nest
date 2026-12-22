/**
 * Reads the Program Status Protocol (OSC 7501): a program reports its own state
 * to the terminal, so a harness that knows it is blocked or working no longer
 * has to be guessed from its output. The parser mirrors `TerminalAttention`: a
 * small state machine that survives a sequence split across PTY chunks and that
 * never reads a report out of a DCS/APC string.
 */

export type ProgramStatusState = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear';
export type ProgramStatusKind = 'permission' | 'question' | 'auth';
/** What the stored records say about the program as a whole. */
export type ProgramStatusSummary = 'none' | 'rest' | 'done' | 'working' | 'blocked';
export type ProgramStatusEvent =
  { type: 'query' } | { type: 'report'; summary: ProgramStatusSummary };

/**
 * The terminal's answer to `OSC 7501 ; ?`: this terminal reads the reports.
 */
export const PROGRAM_STATUS_REPLY =
  '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';

const OSC_PREFIX = '7501;';
/** Longest OSC body buffered: a report that does not fit is discarded whole. */
const MAX_BODY = 4096;
/** Cap on stored records; the least recently updated one goes first. */
const MAX_RECORDS = 256;
const MAX_ID_SEGMENTS = 8;

const STATES: ReadonlySet<string> = new Set([
  'idle',
  'working',
  'done',
  'blocked',
  'error',
  'clear',
]);
const KINDS: ReadonlySet<string> = new Set(['permission', 'question', 'auth']);
const KEY_PATTERN = /^[a-z]+$/;
/**
 * What a value may hold. The protocol is data, not shell syntax, so anything
 * else (a raw escape, a space) means the pair is corrupted and is dropped
 * while the rest of the report still counts.
 */
const VALUE_PATTERN = /^[A-Za-z0-9_.,+/=-]*$/;
const ID_SEGMENT_PATTERN = /^[A-Za-z0-9_.+-]{1,32}$/;

interface ProgramStatusRecord {
  state: Exclude<ProgramStatusState, 'clear'>;
  kind: ProgramStatusKind | null;
}

export class ProgramStatusTracker {
  private state: 'text' | 'escape' | 'osc' | 'string' | 'osc-escape' | 'string-escape' = 'text';
  private body = '';
  private tooLong = false;
  private readonly records = new Map<string, ProgramStatusRecord>();

  /** Feeds one PTY chunk; returns what the chunk contained. */
  push(data: string): ProgramStatusEvent[] {
    const events: ProgramStatusEvent[] = [];
    for (const char of data) {
      switch (this.state) {
        case 'text':
          if (char === '\x1b') this.state = 'escape';
          break;
        case 'escape':
          if (char === ']') {
            this.state = 'osc';
            this.body = '';
            this.tooLong = false;
          } else if (char === 'P' || char === 'X' || char === '^' || char === '_') {
            this.state = 'string';
          } else if (char !== '\x1b') {
            this.state = 'text';
          }
          break;
        case 'osc':
          if (char === '\x07') {
            this.state = 'text';
            const event = this.endOsc();
            if (event) events.push(event);
          } else if (char === '\x1b') {
            this.state = 'osc-escape';
          } else if (char === '\x18' || char === '\x1a') {
            this.state = 'text';
            this.resetBody();
          } else if (!this.tooLong) {
            if (this.body.length >= MAX_BODY) {
              // Oversized: drop the body but stay in the sequence, because the
              // terminator still has to be consumed or its bytes would be read
              // as text.
              this.tooLong = true;
              this.body = '';
            } else {
              this.body += char;
            }
          }
          break;
        case 'osc-escape':
          if (char === '\\') {
            this.state = 'text';
            const event = this.endOsc();
            if (event) events.push(event);
          } else {
            // Not a string terminator, so the sequence we were reading is gone.
            this.resetBody();
            this.state = char === '\x1b' ? 'escape' : 'text';
          }
          break;
        case 'string':
          if (char === '\x1b') this.state = 'string-escape';
          else if (char === '\x18' || char === '\x1a') this.state = 'text';
          break;
        case 'string-escape':
          // `\\` ends the string; anything else but ESC drops back to text.
          this.state = char === '\x1b' ? 'escape' : 'text';
          break;
      }
    }
    return events;
  }

  /**
   * `blocked` outranks `working`, which outranks `done` (a turn that finished
   * normally), which outranks everything else (`idle`, `error`).
   */
  summary(): ProgramStatusSummary {
    if (this.records.size === 0) return 'none';
    let working = false;
    let done = false;
    for (const record of this.records.values()) {
      if (record.state === 'blocked') return 'blocked';
      if (record.state === 'working') working = true;
      else if (record.state === 'done') done = true;
    }
    if (working) return 'working';
    return done ? 'done' : 'rest';
  }

  /** True while at least one record exists. */
  hasRecords(): boolean {
    return this.records.size > 0;
  }

  private resetBody(): void {
    this.body = '';
    this.tooLong = false;
  }

  /** Turns a finished OSC body into an event; anything that is not 7501 is ignored. */
  private endOsc(): ProgramStatusEvent | null {
    const body = this.body;
    const tooLong = this.tooLong;
    this.resetBody();
    if (tooLong || !body.startsWith(OSC_PREFIX)) return null;
    const rest = body.slice(OSC_PREFIX.length).trim();
    if (rest === '?') return { type: 'query' };
    return this.applyReport(rest);
  }

  private applyReport(rest: string): ProgramStatusEvent | null {
    // A malformed pair only loses itself: the other pairs of the report still
    // describe the program, and the last value of a repeated key wins.
    const pairs = new Map<string, string>();
    for (const part of rest.split(':')) {
      const separator = part.indexOf('=');
      if (separator < 0) continue;
      const key = part.slice(0, separator).trim();
      const value = part.slice(separator + 1).trim();
      if (!KEY_PATTERN.test(key)) continue;
      // `id` keeps its raw value here: its own segment rule is stricter than
      // the value charset, and a bad id must ignore the whole report instead
      // of being dropped and silently falling back to the root record.
      if (key !== 'id' && !VALUE_PATTERN.test(value)) continue;
      pairs.set(key, value);
    }

    const state = pairs.get('state');
    if (!state || !STATES.has(state)) return null;
    const id = pairs.get('id') ?? '';
    if (!isValidId(id)) return null;

    if (state === 'clear') {
      this.clear(id);
    } else {
      const rawKind = pairs.get('kind');
      const kind = rawKind && KINDS.has(rawKind) ? (rawKind as ProgramStatusKind) : null;
      // Delete before set so the map order stays least-recently-updated first.
      this.records.delete(id);
      this.records.set(id, { state: state as ProgramStatusRecord['state'], kind });
      while (this.records.size > MAX_RECORDS) {
        const oldest = this.records.keys().next().value;
        if (oldest === undefined) break;
        this.records.delete(oldest);
      }
    }
    return { type: 'report', summary: this.summary() };
  }

  /** Removes one record and everything beneath it; the root id clears all. */
  private clear(id: string): void {
    if (id === '') {
      this.records.clear();
      return;
    }
    this.records.delete(id);
    const prefix = `${id}/`;
    for (const key of [...this.records.keys()]) {
      if (key.startsWith(prefix)) this.records.delete(key);
    }
  }
}

/** Empty is the root record; otherwise dot-separated-looking segments joined by `/`. */
function isValidId(id: string): boolean {
  if (id === '') return true;
  const segments = id.split('/');
  if (segments.length > MAX_ID_SEGMENTS) return false;
  return segments.every((segment) => ID_SEGMENT_PATTERN.test(segment));
}
