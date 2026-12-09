import { describe, expect, it } from 'vitest';
import { encodePreservingMixedEol, splitRawLines } from './diff-edit.js';

describe('encodePreservingMixedEol', () => {
  it('keeps untouched line endings intact and uses defaultEol for edited or inserted lines', () => {
    const raw = 'a\r\nb\nc\r\nd\r\n';
    const oldLines = splitRawLines(raw);
    const out = encodePreservingMixedEol(oldLines, 'a\nb\nc edited\ninserted\nd\n', false, '\r\n');
    expect(out.toString('utf8')).toBe('a\r\nb\nc edited\r\ninserted\r\nd\r\n');
  });

  it('preserves trailing EOF without newline and handles adding or removing it', () => {
    const oldWithoutNewline = splitRawLines('first\r\nsecond\nlast');
    const kept = encodePreservingMixedEol(
      oldWithoutNewline,
      'first\nsecond\nlast edited',
      false,
      '\r\n',
    );
    expect(kept.toString('utf8')).toBe('first\r\nsecond\nlast edited');

    const added = encodePreservingMixedEol(
      oldWithoutNewline,
      'first\nsecond\nlast\n',
      false,
      '\r\n',
    );
    expect(added.toString('utf8')).toBe('first\r\nsecond\nlast\r\n');

    const oldWithNewline = splitRawLines('first\r\nsecond\n');
    const removed = encodePreservingMixedEol(oldWithNewline, 'first\nsecond', false, '\r\n');
    expect(removed.toString('utf8')).toBe('first\r\nsecond');
  });

  it('preserves standalone CR endings and UTF-8 BOM', () => {
    const oldLines = splitRawLines('one\rtwo\r\nthree\n');
    const out = encodePreservingMixedEol(oldLines, 'one\ntwo edited\nthree\n', true, '\r\n');
    expect(out.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(out.subarray(3).toString('utf8')).toBe('one\rtwo edited\r\nthree\n');
  });

  it('handles edits across multiple separated regions in a large mixed-EOL file', () => {
    const oldText = Array.from(
      { length: 2500 },
      (_, i) => `line ${i}${i % 7 === 0 ? '\n' : '\r\n'}`,
    ).join('');
    const oldLines = splitRawLines(oldText);
    const newLines = Array.from({ length: 2500 }, (_, i) =>
      i === 10 || i === 2400 ? `changed ${i}` : `line ${i}`,
    );
    const out = encodePreservingMixedEol(oldLines, `${newLines.join('\n')}\n`, false, '\r\n');
    const expected = Array.from({ length: 2500 }, (_, i) => {
      if (i === 10 || i === 2400) return `changed ${i}\r\n`;
      return `line ${i}${i % 7 === 0 ? '\n' : '\r\n'}`;
    }).join('');
    expect(out.toString('utf8')).toBe(expected);
  });
});
