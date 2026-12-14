/**
 * Maps the `path:line` references printed on one xterm buffer line onto the
 * columns xterm needs to draw a link over them. Pure: no xterm import at
 * runtime, the caller passes a buffer line in.
 */
import { findFileReferences } from './fileReference';

/** The parts of an xterm buffer line this module needs; `IBufferLine` satisfies it. */
export interface BufferLineLike {
  readonly length: number;
  getCell(x: number, cell?: unknown): { getChars(): string; getWidth(): number } | undefined;
}

export interface TerminalFileLinkRange {
  /** 1-based column of the first character of the reference. */
  startX: number;
  /** 1-based column of the last character of the reference. */
  endX: number;
  /** The matched text, exactly as printed. */
  text: string;
}

/**
 * The file references of one buffer line with their 1-based columns. Only
 * references that start and end inside this line are reported.
 */
export function findTerminalFileLinks(line: BufferLineLike): TerminalFileLinkRange[] {
  const length = line.length;
  if (!Number.isFinite(length) || length <= 0) return [];

  // The text of the line, and the 0-based column every character came from.
  // A wide character occupies two columns: the spacer cell after it carries
  // width 0 and contributes no character, so the columns stay in step.
  const columns: number[] = [];
  let text = '';
  for (let x = 0; x < length; x += 1) {
    const cell = line.getCell(x);
    if (cell === undefined) continue;
    const width = cell.getWidth();
    if (width === 0) continue;
    const cellChars = cell.getChars();
    if (cellChars === '') {
      // An empty cell is a blank column of the row.
      columns.push(x);
      text += ' ';
      continue;
    }
    // A cell may carry an astral character (a surrogate pair) or a combining
    // sequence; `for...of` would iterate code points and push one column per
    // pair. Every code unit of the cell maps to the same column instead, so a
    // string index always maps back to its cell.
    for (let index = 0; index < cellChars.length; index += 1) columns.push(x);
    text += cellChars;
  }
  if (text === '') return [];

  const ranges: TerminalFileLinkRange[] = [];
  for (const reference of findFileReferences(text)) {
    const startColumn = columns[reference.start];
    const endColumn = columns[reference.end - 1];
    if (startColumn === undefined || endColumn === undefined) continue;
    ranges.push({ startX: startColumn + 1, endX: endColumn + 1, text: reference.text });
  }
  return ranges;
}
