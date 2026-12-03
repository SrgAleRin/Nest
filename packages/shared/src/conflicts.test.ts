import { describe, expect, it } from 'vitest';
import {
  decodeUtf8Normalized,
  detectBomAndEol,
  encodeWithBomAndEol,
  formatConflictDelegationPrompt,
  hasConflictMarkers,
  parseAndValidateProposal,
  parseConflictBlocks,
  replaceConflictBlocks,
  sanitizeTerminalText,
  type ConflictDelegateBlock,
} from './conflicts.js';

const encode = (value: string): Uint8Array => new TextEncoder().encode(value);

describe('working file encoding', () => {
  it('detects a BOM and CRLF line endings', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0x62, 0x0d, 0x0a]);
    expect(detectBomAndEol(bytes)).toEqual({ hasBom: true, eol: 'crlf' });
  });

  it('detects plain LF and assumes LF for a file without line endings', () => {
    expect(detectBomAndEol(encode('one\ntwo\n'))).toEqual({ hasBom: false, eol: 'lf' });
    expect(detectBomAndEol(encode('one'))).toEqual({ hasBom: false, eol: 'lf' });
  });

  it('decodes to LF and reports what to restore', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...encode('one\r\ntwo\r\n')]);
    expect(decodeUtf8Normalized(bytes)).toEqual({
      text: 'one\ntwo\n',
      hasBom: true,
      eol: 'crlf',
    });
  });

  it('round-trips BOM and CRLF', () => {
    const original = new Uint8Array([0xef, 0xbb, 0xbf, ...encode('one\r\ntwo\r\n')]);
    const decoded = decodeUtf8Normalized(original);
    expect(encodeWithBomAndEol(decoded.text, decoded.hasBom, decoded.eol)).toEqual(original);
  });

  it('encodes LF without a BOM as-is', () => {
    expect(encodeWithBomAndEol('a\nb\n', false, 'lf')).toEqual(encode('a\nb\n'));
    expect(encodeWithBomAndEol('a\nb\n', false, 'crlf')).toEqual(encode('a\r\nb\r\n'));
  });

  it('refuses invalid UTF-8 instead of guessing', () => {
    expect(() => decodeUtf8Normalized(new Uint8Array([0x61, 0xff, 0x62]))).toThrow();
  });
});

describe('conflict marker parsing', () => {
  it('parses a two-way block with labels and line ranges', () => {
    const text = [
      'line one',
      '<<<<<<< HEAD',
      'current line',
      '=======',
      'incoming line',
      '>>>>>>> feature/login',
      'tail',
      '',
    ].join('\n');

    const parsed = parseConflictBlocks(text);
    expect(parsed.hasAnyMarkers).toBe(true);
    expect(parsed.hasAmbiguousMarkers).toBe(false);
    expect(parsed.blocks).toHaveLength(1);

    const block = parsed.blocks[0]!;
    expect(block.id).toBe('block-0');
    expect(block.startLine).toBe(2);
    expect(block.endLine).toBe(6);
    expect(block.currentText).toBe('current line\n');
    expect(block.incomingText).toBe('incoming line\n');
    expect(block.baseText).toBeNull();
    expect(block.hasBase).toBe(false);
    expect(block.markerLength).toBe(7);
    expect(block.currentLabel).toBe('HEAD');
    expect(block.incomingLabel).toBe('feature/login');
    expect(block.baseLabel).toBeNull();
    expect(block.ambiguous).toBe(false);
  });

  it('parses diff3 blocks with a base side', () => {
    const text = [
      '<<<<<<< HEAD',
      'mine',
      '||||||| merged common ancestors',
      'theirs',
      '=======',
      'yours',
      '>>>>>>> other',
      '',
    ].join('\n');

    const block = parseConflictBlocks(text).blocks[0]!;
    expect(block.hasBase).toBe(true);
    expect(block.baseText).toBe('theirs\n');
    expect(block.baseLabel).toBe('merged common ancestors');
    expect(block.currentText).toBe('mine\n');
    expect(block.incomingText).toBe('yours\n');
    expect(block.ambiguous).toBe(false);
  });

  it('supports empty sides, several blocks and already resolved neighbours', () => {
    const text = [
      'resolved by hand',
      '<<<<<<< HEAD',
      '=======',
      'only incoming',
      '>>>>>>> other',
      'middle',
      '<<<<<<< HEAD',
      'only current',
      '=======',
      '>>>>>>> other',
      'tail',
      '',
    ].join('\n');

    const parsed = parseConflictBlocks(text);
    expect(parsed.hasAmbiguousMarkers).toBe(false);
    expect(parsed.blocks.map((block) => block.id)).toEqual(['block-0', 'block-1']);
    expect(parsed.blocks[0]!.currentText).toBe('');
    expect(parsed.blocks[0]!.incomingText).toBe('only incoming\n');
    expect(parsed.blocks[1]!.currentText).toBe('only current\n');
    expect(parsed.blocks[1]!.incomingText).toBe('');
  });

  it('honours a longer marker from conflict-marker-size', () => {
    const text = [
      '<<<<<<<<< HEAD',
      'mine',
      '=========',
      'yours',
      '>>>>>>>>> other',
      '',
    ].join('\n');

    // `markerLength` is a minimum: a nine-character marker matches the default.
    const defaulted = parseConflictBlocks(text);
    expect(defaulted.hasAnyMarkers).toBe(true);
    expect(defaulted.blocks[0]!.markerLength).toBe(9);
    expect(defaulted.blocks[0]!.ambiguous).toBe(false);

    const parsed = parseConflictBlocks(text, 9);
    expect(parsed.hasAnyMarkers).toBe(true);
    expect(parsed.blocks[0]!.markerLength).toBe(9);
    expect(parsed.blocks[0]!.currentText).toBe('mine\n');

    // A larger minimum rejects the whole file instead of half-reading it.
    expect(parseConflictBlocks(text, 10)).toMatchObject({ hasAnyMarkers: false, blocks: [] });
  });

  it('marks an unclosed block ambiguous and still reports it', () => {
    const text = ['<<<<<<< HEAD', 'mine', '=======', 'yours', ''].join('\n');

    const parsed = parseConflictBlocks(text);
    expect(parsed.hasAmbiguousMarkers).toBe(true);
    expect(parsed.blocks[0]!.ambiguous).toBe(true);
    expect(parsed.blocks[0]!.endLine).toBe(4);
  });

  it('marks nested blocks ambiguous', () => {
    const text = [
      '<<<<<<< HEAD',
      '<<<<<<< inner',
      'a',
      '=======',
      'b',
      '>>>>>>> inner',
      '=======',
      'yours',
      '>>>>>>> other',
      '',
    ].join('\n');

    const parsed = parseConflictBlocks(text);
    expect(parsed.hasAmbiguousMarkers).toBe(true);
    expect(parsed.blocks).toHaveLength(1);
    expect(parsed.blocks[0]!.ambiguous).toBe(true);
    expect(parsed.blocks[0]!.endLine).toBe(9);
  });

  it('treats a stray closing marker as ambiguous input without inventing a block', () => {
    const parsed = parseConflictBlocks('text\n>>>>>>> nope\n');
    expect(parsed).toMatchObject({ blocks: [], hasAnyMarkers: true, hasAmbiguousMarkers: true });
  });

  it('keeps ordinary text out of the marker scan', () => {
    const text = 'const a = 1;\n// <<<<<<< half\nconst b = 2;\nlet x = a <= b;\n';
    expect(hasConflictMarkers(text)).toBe(false);
    expect(parseConflictBlocks(text)).toEqual({
      blocks: [],
      hasAnyMarkers: false,
      hasAmbiguousMarkers: false,
    });
  });

  it('reads CRLF files the same way', () => {
    const text = '<<<<<<< HEAD\r\nmine\r\n=======\r\nyours\r\n>>>>>>> other\r\n';
    const block = parseConflictBlocks(text).blocks[0]!;
    expect(block.currentText).toBe('mine\n');
    expect(block.incomingText).toBe('yours\n');
  });
});

describe('hasConflictMarkers', () => {
  it('reports a resolved file as clean', () => {
    expect(hasConflictMarkers('one\ntwo\n')).toBe(false);
  });

  it('reports a marker of the wrong length as clean', () => {
    expect(hasConflictMarkers('<<<<<<\n======\n>>>>>>\n')).toBe(false);
  });
});

describe('replaceConflictBlocks', () => {
  const text = [
    'head',
    '<<<<<<< HEAD',
    'mine',
    '=======',
    'yours',
    '>>>>>>> other',
    'middle',
    '<<<<<<< HEAD',
    'mine two',
    '=======',
    'yours two',
    '>>>>>>> other',
    'tail',
    '',
  ].join('\n');

  it('replaces one block and keeps the others intact', () => {
    const result = replaceConflictBlocks(text, [{ blockId: 'block-1', replacement: 'resolved two' }]);
    expect(result).toEqual({
      ok: true,
      text: [
        'head',
        '<<<<<<< HEAD',
        'mine',
        '=======',
        'yours',
        '>>>>>>> other',
        'middle',
        'resolved two',
        'tail',
        '',
      ].join('\n'),
    });
  });

  it('adds a missing newline after a replacement', () => {
    const single = '<<<<<<< HEAD\nmine\n=======\nyours\n>>>>>>> other\nafter\n';
    expect(replaceConflictBlocks(single, [{ blockId: 'block-0', replacement: 'done' }])).toEqual({
      ok: true,
      text: 'done\nafter\n',
    });
  });

  it('deletes a block with an empty replacement', () => {
    const single = 'before\n<<<<<<< HEAD\nmine\n=======\nyours\n>>>>>>> other\nafter\n';
    expect(replaceConflictBlocks(single, [{ blockId: 'block-0', replacement: '' }])).toEqual({
      ok: true,
      text: 'before\nafter\n',
    });
  });

  it('replaces several blocks in one pass', () => {
    const result = replaceConflictBlocks(text, [
      { blockId: 'block-0', replacement: 'first' },
      { blockId: 'block-1', replacement: 'second' },
    ]);
    expect(result).toEqual({ ok: true, text: 'head\nfirst\nmiddle\nsecond\ntail\n' });
  });

  it('rejects an unknown id, a duplicate id and an ambiguous block', () => {
    expect(replaceConflictBlocks(text, [{ blockId: 'block-9', replacement: 'x' }]).ok).toBe(false);
    expect(
      replaceConflictBlocks(text, [
        { blockId: 'block-0', replacement: 'x' },
        { blockId: 'block-0', replacement: 'y' },
      ]).ok,
    ).toBe(false);

    const ambiguous = '<<<<<<< HEAD\nmine\n';
    const result = replaceConflictBlocks(ambiguous, [{ blockId: 'block-0', replacement: 'x' }]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('ambiguous');
  });

  it('returns the text unchanged for an empty replacement list', () => {
    expect(replaceConflictBlocks(text, [])).toEqual({ ok: true, text });
  });
});

describe('proposal validation', () => {
  const request = { requestId: 'req-1', mode: 'blocks' as const, selectedBlockIds: ['block-0', 'block-1'] };

  it('accepts a block proposal and trims a JSON code fence', () => {
    const raw = '```json\n{ "requestId": "req-1", "blocks": [ { "blockId": "block-0", "replacement": "x" } ] }\n```';
    expect(parseAndValidateProposal(raw, request)).toEqual({
      ok: true,
      mode: 'blocks',
      blocks: [{ blockId: 'block-0', replacement: 'x' }],
    });
  });

  it('rejects a mismatched requestId', () => {
    const raw = '{ "requestId": "req-2", "blocks": [] }';
    const result = parseAndValidateProposal(raw, request);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('requestId');
  });

  it('rejects invalid JSON, a non-object answer and an oversized answer', () => {
    expect(parseAndValidateProposal('not json', request).ok).toBe(false);
    expect(parseAndValidateProposal('[]', request).ok).toBe(false);
    expect(parseAndValidateProposal('', request).ok).toBe(false);
    const oversized = `{"requestId":"req-1","blocks":[],"pad":"${'x'.repeat(2_000_001)}"}`;
    const result = parseAndValidateProposal(oversized, request);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('larger than');
  });

  it('rejects duplicate ids and ids that were not requested', () => {
    const duplicate =
      '{ "requestId": "req-1", "blocks": [ { "blockId": "block-0", "replacement": "x" }, { "blockId": "block-0", "replacement": "y" } ] }';
    const duplicated = parseAndValidateProposal(duplicate, request);
    expect(duplicated.ok).toBe(false);
    if (!duplicated.ok) expect(duplicated.error).toContain('more than once');

    const foreign = '{ "requestId": "req-1", "blocks": [ { "blockId": "block-7", "replacement": "x" } ] }';
    const rejected = parseAndValidateProposal(foreign, request);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error).toContain('not part of the request');
  });

  it('rejects a replacement that keeps conflict markers', () => {
    const raw = JSON.stringify({
      requestId: 'req-1',
      blocks: [{ blockId: 'block-0', replacement: '<<<<<<< HEAD\nmine\n' }],
    });
    const result = parseAndValidateProposal(raw, request);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('conflict markers');
  });

  it('rejects a malformed block entry', () => {
    expect(
      parseAndValidateProposal('{ "requestId": "req-1", "blocks": [ { "blockId": "block-0" } ] }', request)
        .ok,
    ).toBe(false);
    expect(
      parseAndValidateProposal('{ "requestId": "req-1", "blocks": "nope" }', request).ok,
    ).toBe(false);
  });

  it('accepts ids without a selection list, which means no restriction', () => {
    const raw = '{ "requestId": "req-1", "blocks": [ { "blockId": "block-3", "replacement": "x" } ] }';
    expect(parseAndValidateProposal(raw, { requestId: 'req-1', mode: 'blocks' })).toEqual({
      ok: true,
      mode: 'blocks',
      blocks: [{ blockId: 'block-3', replacement: 'x' }],
    });
  });

  it('validates whole-file proposals', () => {
    const file = { requestId: 'req-9', mode: 'file' as const };
    expect(
      parseAndValidateProposal('{ "requestId": "req-9", "replacementText": "resolved\\n" }', file),
    ).toEqual({ ok: true, mode: 'file', replacementText: 'resolved\n' });

    const missing = parseAndValidateProposal('{ "requestId": "req-9" }', file);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain('replacementText');

    const marked = parseAndValidateProposal(
      JSON.stringify({ requestId: 'req-9', replacementText: 'a\n=======\nb\n' }),
      file,
    );
    expect(marked.ok).toBe(false);
  });
});

describe('sanitizeTerminalText', () => {
  it('strips control characters the terminal would execute', () => {
    const dirty = 'a\u0000b\u001bc[31mred\u001b[0m\u0007c\u007f';
    expect(sanitizeTerminalText(dirty)).toBe('abc[31mred[0mc');
  });

  it('keeps tabs, newlines and carriage returns', () => {
    expect(sanitizeTerminalText('a\tb\nc\r\nd')).toBe('a\tb\nc\r\nd');
  });
});

describe('delegation prompt', () => {
  const block: ConflictDelegateBlock = {
    blockId: 'block-0',
    startLine: 3,
    endLine: 7,
    currentText: 'mine\n',
    incomingText: 'yours\n',
    baseText: 'base\n',
    contextBefore: 'before\n',
    contextAfter: 'after\n',
  };

  it('asks for JSON, names the request and shows the blocks', () => {
    const prompt = formatConflictDelegationPrompt({
      requestId: 'req-7',
      path: 'src/app.ts',
      mode: 'blocks',
      instruction: 'Keep both handlers',
      blocks: [block],
    });

    expect(prompt).toContain('req-7');
    expect(prompt).toContain('src/app.ts');
    expect(prompt).toContain('"requestId": "req-7"');
    expect(prompt).toContain('"blocks"');
    expect(prompt).toContain('Block block-0 (lines 3-7)');
    expect(prompt).toContain('Keep both handlers');
    expect(prompt).toContain('Do not edit, create or delete working files');
    expect(prompt).toContain('Do not run git commands that change state');
    expect(prompt).toContain('mine');
    expect(prompt).toContain('yours');
    expect(prompt).toContain('base');
    expect(prompt).toContain('before');
    expect(prompt).toContain('after');
  });

  it('embeds the whole file in file mode', () => {
    const prompt = formatConflictDelegationPrompt({
      requestId: 'req-8',
      path: 'src/app.ts',
      mode: 'file',
      fileText: '<<<<<<< HEAD\nmine\n=======\nyours\n>>>>>>> other\n',
    });
    expect(prompt).toContain('"replacementText"');
    expect(prompt).toContain('Current file (conflict markers included):');
    expect(prompt).toContain('<<<<<<< HEAD');
  });

  it('strips control characters from file content and instructions', () => {
    const prompt = formatConflictDelegationPrompt({
      requestId: 'req-7',
      path: 'src/app.ts',
      mode: 'blocks',
      instruction: 'hide\u001b[2Jthis',
      blocks: [{ ...block, currentText: 'evil\u001b[31mtext\n' }],
    });
    expect(prompt).not.toContain('\u001b');
    expect(prompt).toContain('evil[31mtext');
    expect(prompt).toContain('hide[2Jthis');
  });
});
