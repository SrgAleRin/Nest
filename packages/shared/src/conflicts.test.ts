import { describe, expect, it } from 'vitest';
import {
  ConflictReadResultSchema,
  decodeUtf8Normalized,
  detectBomAndEol,
  encodeWithBomAndEol,
  formatConflictDelegationPrompt,
  hasConflictMarkers,
  parseConflictBlocks,
  parseConflictRanges,
  replaceConflictBlocks,
  sanitizeTerminalText,
  strayConflictMarkerLines,
  type ConflictDelegateBlock,
} from './conflicts.js';
import { rpcMethods } from './rpc.js';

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

describe('strayConflictMarkerLines', () => {
  it('answers an empty list for clean text', () => {
    expect(strayConflictMarkerLines('one\ntwo\n')).toEqual([]);
  });

  it('reports a lone closing marker line', () => {
    expect(strayConflictMarkerLines('text\n>>>>>>> nope\n')).toEqual([2]);
  });

  it('reports a lone separator and a lone base marker', () => {
    expect(strayConflictMarkerLines('a\n=======\nb\n||||||| base\nc\n')).toEqual([2, 4]);
  });

  it('reports an unclosed opening marker', () => {
    expect(strayConflictMarkerLines('<<<<<<< HEAD\nmine\n')).toEqual([1]);
  });

  it('reports nothing for a well-formed block', () => {
    const text = ['<<<<<<< HEAD', 'mine', '=======', 'yours', '>>>>>>> other', ''].join('\n');
    expect(strayConflictMarkerLines(text)).toEqual([]);
  });

  it('reports only the stray line next to a well-formed block', () => {
    const text = [
      '<<<<<<< HEAD',
      'mine',
      '=======',
      'yours',
      '>>>>>>> other',
      'tail',
      '=======',
      '',
    ].join('\n');
    expect(strayConflictMarkerLines(text)).toEqual([7]);
  });

  it('honours a custom marker length', () => {
    const text = ['<<<<<<<<<< HEAD', 'mine', '==========', 'yours', '>>>>>>>>>> other', ''].join(
      '\n',
    );
    expect(strayConflictMarkerLines(text, 10)).toEqual([]);
    expect(strayConflictMarkerLines(text)).toEqual([]);
    expect(strayConflictMarkerLines('<<<<<<<<<< HEAD\nmine\n', 10)).toEqual([1]);
  });

  it('reports every marker line of an ambiguous block', () => {
    const text = [
      '<<<<<<< HEAD',
      'mine',
      '<<<<<<< nested',
      'nested',
      '=======',
      'incoming nested',
      '>>>>>>> nested',
      '=======',
      'yours',
      '>>>>>>> other',
      '',
    ].join('\n');
    expect(strayConflictMarkerLines(text)).toEqual([1, 3, 5, 7, 8, 10]);
  });
});

describe('parseConflictRanges', () => {
  it('reports offsets and marker spans of a two-way block', () => {
    const text = 'head\n<<<<<<< HEAD\ncurrent line\n=======\nincoming line\n>>>>>>> feature\ntail\n';
    const result = parseConflictRanges(text);
    expect(result.ranges.map((range) => range.block)).toEqual(parseConflictBlocks(text).blocks);
    expect(result.strayMarkerLines).toEqual(strayConflictMarkerLines(text));
    expect(result.ranges).toHaveLength(1);
    const range = result.ranges[0]!;

    expect(text.slice(range.start, range.end)).toBe(
      '<<<<<<< HEAD\ncurrent line\n=======\nincoming line\n>>>>>>> feature\n',
    );
    expect(text.slice(range.current.start, range.current.end)).toBe('current line\n');
    expect(range.base).toBeNull();
    expect(text.slice(range.incoming.start, range.incoming.end)).toBe('incoming line\n');
    expect(range.terminated).toBe(true);
    expect(range.markerLines.map((span) => [span.role, text.slice(span.start, span.end)])).toEqual([
      ['open', '<<<<<<< HEAD\n'],
      ['separator', '=======\n'],
      ['close', '>>>>>>> feature\n'],
    ]);
  });

  it('reports the base and three sides of a diff3 block', () => {
    const text =
      'head\n<<<<<<< HEAD\nmine\n||||||| base\noriginal\n=======\ntheirs\n>>>>>>> other\ntail\n';
    const result = parseConflictRanges(text);
    const range = result.ranges[0]!;
    expect(result.ranges.map((entry) => entry.block)).toEqual(parseConflictBlocks(text).blocks);

    expect(text.slice(range.current.start, range.current.end)).toBe('mine\n');
    expect(range.base).not.toBeNull();
    expect(text.slice(range.base!.start, range.base!.end)).toBe('original\n');
    expect(text.slice(range.incoming.start, range.incoming.end)).toBe('theirs\n');
    expect(range.markerLines.map((span) => span.role)).toEqual([
      'open',
      'base',
      'separator',
      'close',
    ]);
    for (const span of range.markerLines) {
      expect(text.slice(span.start, span.end)).toMatch(/^(<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)/);
    }
  });

  it('keeps an empty side span empty', () => {
    const text = '<<<<<<< HEAD\n=======\nonly incoming\n>>>>>>> other\n';
    const result = parseConflictRanges(text);
    const range = result.ranges[0]!;
    expect(result.ranges.map((entry) => entry.block)).toEqual(parseConflictBlocks(text).blocks);
    expect(range.current.start).toBe(range.current.end);
    expect(text.slice(range.current.start, range.current.end)).toBe('');
    expect(text.slice(range.incoming.start, range.incoming.end)).toBe('only incoming\n');
    expect(range.base).toBeNull();
  });

  it('reports offsets of two blocks in one file', () => {
    const text = [
      'start',
      '<<<<<<< HEAD',
      'one',
      '=======',
      'two',
      '>>>>>>> other',
      'middle',
      '<<<<<<< HEAD',
      'three',
      '=======',
      'four',
      '>>>>>>> other',
      'end',
      '',
    ].join('\n');
    const result = parseConflictRanges(text);
    expect(result.ranges).toHaveLength(2);
    expect(result.ranges.map((entry) => entry.block)).toEqual(parseConflictBlocks(text).blocks);
    expect(result.strayMarkerLines).toEqual([]);
    expect(text.slice(result.ranges[0]!.start, result.ranges[0]!.end)).toBe(
      '<<<<<<< HEAD\none\n=======\ntwo\n>>>>>>> other\n',
    );
    expect(text.slice(result.ranges[1]!.start, result.ranges[1]!.end)).toBe(
      '<<<<<<< HEAD\nthree\n=======\nfour\n>>>>>>> other\n',
    );
    expect(text.slice(result.ranges[1]!.current.start, result.ranges[1]!.current.end)).toBe(
      'three\n',
    );
  });

  it('spans an unclosed block to the end of the text', () => {
    const text = 'head\n<<<<<<< HEAD\nmine\n=======\ntheirs\n';
    const result = parseConflictRanges(text);
    const range = result.ranges[0]!;
    expect(result.ranges.map((entry) => entry.block)).toEqual(parseConflictBlocks(text).blocks);
    expect(range.end).toBe(text.length);
    expect(range.terminated).toBe(false);
    expect(text.slice(range.start, range.end)).toBe('<<<<<<< HEAD\nmine\n=======\ntheirs\n');
    expect(text.slice(range.current.start, range.current.end)).toBe('mine\n');
    expect(text.slice(range.incoming.start, range.incoming.end)).toBe('theirs\n');
    expect(range.markerLines.map((span) => span.role)).toEqual(['open', 'separator']);
    expect(result.strayMarkerLines).toEqual(strayConflictMarkerLines(text));
    expect(result.strayMarkerLines).toEqual([2, 4]);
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

  it('lists every conflicted file in all mode without copying a body', () => {
    const prompt = formatConflictDelegationPrompt({
      mode: 'all',
      operation: 'merge',
      paths: ['src/app.ts', 'src/server/main.ts', 'package.json'],
    });

    expect(prompt).toContain('Resolve all merge conflicts in the listed files in this Nest workspace.');
    expect(prompt).toContain('Conflicted files (3):');
    expect(prompt).toContain('- src/app.ts');
    expect(prompt).toContain('- src/server/main.ts');
    expect(prompt).toContain('- package.json');
    expect(prompt).toContain('File contents are not included; read each file directly in the workspace.');
    expect(prompt).toContain('Edit and save the conflicted file(s) directly on disk');
    expect(prompt).toContain('Do NOT just advise, explain, or output replacement snippets');
    expect(prompt).toContain('Do NOT run git add, git commit');
    expect(prompt).toContain('--continue/--abort');
    expect(prompt).toContain('Leave all edited files unstaged');
    // Nothing of a file body may travel: no fenced block and no marker line.
    expect(prompt).not.toContain('```');
    expect(prompt.split('\n').some((line) => line.startsWith('<<<<<<<'))).toBe(false);
  });

  it('explains the marker roles of every operation, and a rebase swaps them', () => {
    const context = (operation: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | undefined) =>
      formatConflictDelegationPrompt({ mode: 'file', operation, paths: ['src/app.ts'] });

    expect(context('merge')).toContain('git merge');
    expect(context('merge')).toContain('"Current" is HEAD and "Incoming" is the branch being merged');
    expect(context('rebase')).toContain('git rebase');
    expect(context('rebase')).toContain('"Current" is the branch being rebased onto (the upstream)');
    expect(context('rebase')).toContain('"Incoming" is the commit being replayed');
    expect(context('cherry-pick')).toContain('"Incoming" is the cherry-picked commit');
    expect(context('revert')).toContain('"Incoming" is the reverted commit');
    expect(context(undefined)).toContain('unresolved merge conflicts');
  });

  it('names the single file in file mode without copying its body', () => {
    const prompt = formatConflictDelegationPrompt({
      mode: 'file',
      operation: 'cherry-pick',
      paths: ['src/app.ts'],
    });

    expect(prompt).toContain(
      'Resolve all merge conflicts in the specified file in this Nest workspace.',
    );
    expect(prompt).toContain('File: src/app.ts');
    expect(prompt).toContain('File contents are not included; read the file directly in the workspace.');
    expect(prompt).toContain('Edit and save the conflicted file(s) directly on disk');
    expect(prompt).toContain('Do NOT run git add, git commit');
    expect(prompt).not.toContain('```');
    expect(prompt).not.toContain('Conflicted files');
  });

  it('sends only the selected blocks, with their sides, base and context', () => {
    const prompt = formatConflictDelegationPrompt({
      mode: 'blocks',
      operation: 'rebase',
      paths: ['src/app.ts'],
      blocks: [block],
    });

    expect(prompt).toContain(
      'Resolve only the selected merge conflict blocks in the specified file in this Nest workspace.',
    );
    expect(prompt).toContain('File: src/app.ts');
    expect(prompt).toContain('Block block-0 (lines 3-7)');
    expect(prompt).toContain('Context before:');
    expect(prompt).toContain('Current side:');
    expect(prompt).toContain('Incoming side:');
    expect(prompt).toContain('Base (common ancestor):');
    expect(prompt).toContain('Context after:');
    for (const text of ['mine', 'yours', 'base', 'before', 'after']) {
      expect(prompt).toContain(text);
    }
    expect(prompt).toContain('Modify only the selected conflict block(s) listed below');
    expect(prompt).toContain('Edit and save the conflicted file(s) directly on disk');
    expect(prompt).toContain('Do NOT run git add, git commit');
    // A block without a base says nothing about one.
    expect(
      formatConflictDelegationPrompt({
        mode: 'blocks',
        paths: ['src/app.ts'],
        blocks: [{ ...block, baseText: null, contextBefore: '', contextAfter: '' }],
      }),
    ).not.toContain('Base (common ancestor):');
  });

  it('strips control characters from paths, instructions and block text', () => {
    const prompt = formatConflictDelegationPrompt({
      mode: 'blocks',
      paths: ['src/app.ts'],
      instruction: 'hide\u001b[2Jthis',
      blocks: [{ ...block, currentText: 'evil\u001b[31mtext\n' }],
    });
    expect(prompt).not.toContain('\u001b');
    expect(prompt).toContain('evil[31mtext');
    expect(prompt).toContain('hide[2Jthis');
  });

  it('keeps a fence in block text from closing the block it sits in', () => {
    const prompt = formatConflictDelegationPrompt({
      mode: 'blocks',
      paths: ['src/app.ts'],
      blocks: [{ ...block, currentText: '```js\nconst a = 1;\n```\n' }],
    });
    const fences = prompt.split('\n').filter((line) => line.startsWith('```'));
    // Every fence opens or closes a block of its own; none carries a language.
    expect(fences.length % 2).toBe(0);
    expect(fences.filter((line) => line === '```text').length).toBeGreaterThan(1);
    expect(prompt).toContain('\u200b```js');
  });

  it('adds the user instruction only when it has content', () => {
    const withInstruction = formatConflictDelegationPrompt({
      mode: 'file',
      paths: ['src/app.ts'],
      instruction: '  Keep both handlers  ',
    });
    expect(withInstruction).toContain('Additional instructions:');
    expect(withInstruction).toContain('Keep both handlers');
    expect(withInstruction).not.toContain('  Keep both handlers  ');

    for (const instruction of [undefined, '', '   \n\t ']) {
      const prompt = formatConflictDelegationPrompt({
        mode: 'file',
        paths: ['src/app.ts'],
        instruction,
      });
      expect(prompt).not.toContain('Additional instructions:');
    }
  });
});

const snapshot = {
  taskId: 'task-a',
  path: 'src/app.ts',
  exists: true,
  fileHash: 'abc',
  eol: 'lf' as const,
  hasBom: false,
  encoding: 'utf-8' as const,
  indexEntries: [{ stage: 2 as const, mode: '100644', oid: 'current-oid' }],
  unmerged: true,
  operation: 'merge' as const,
  currentRoleLabel: 'HEAD',
  incomingRoleLabel: 'origin/main',
};

describe('ConflictReadResultSchema', () => {
  it('parses an unchanged silent refresh', () => {
    const parsed = ConflictReadResultSchema.parse({
      supported: true,
      unchanged: true,
      snapshot,
    });
    expect(parsed).toEqual({ supported: true, unchanged: true, snapshot });
  });

  it('parses a full supported read without blocks', () => {
    const parsed = ConflictReadResultSchema.parse({
      supported: true,
      unchanged: false,
      snapshot,
      text: 'resolved\n',
      currentFileText: 'current\n',
      incomingFileText: null,
      baseFileText: null,
      markerLength: 7,
    });
    expect(parsed.supported).toBe(true);
    expect(parsed.supported && parsed.unchanged).toBe(false);
    expect(parsed).not.toHaveProperty('blocks');
  });

  it('parses an unsupported read', () => {
    const parsed = ConflictReadResultSchema.parse({
      supported: false,
      snapshot,
      reason: 'binary',
      message: 'No markers here.',
    });
    expect(parsed.supported).toBe(false);
  });
});

describe('git.conflict.read params', () => {
  const params = rpcMethods['git.conflict.read'].params;

  it('accepts a request without known', () => {
    expect(params.parse({ taskId: 'task-a', path: 'src/app.ts' })).toEqual({
      taskId: 'task-a',
      path: 'src/app.ts',
    });
  });

  it('accepts a request with the snapshot the caller holds', () => {
    const known = { fileHash: 'abc', indexEntries: snapshot.indexEntries };
    expect(params.parse({ taskId: 'task-a', path: 'src/app.ts', known })).toEqual({
      taskId: 'task-a',
      path: 'src/app.ts',
      known,
    });
  });
});
