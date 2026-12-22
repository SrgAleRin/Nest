import { describe, expect, it } from 'vitest';
import { findFileReferences, parseFileReference } from './fileReference';

const finds = (text: string): string[] =>
  findFileReferences(text).map((reference) => reference.text);

describe('findFileReferences', () => {
  it('parses a relative path with a line, position and text included', () => {
    const text = 'NetTools/PX.DbServices/Commands/Ddl/CmdDatabaseEnsureSettings.cs:46';
    expect(findFileReferences(text)).toEqual([
      {
        path: 'NetTools/PX.DbServices/Commands/Ddl/CmdDatabaseEnsureSettings.cs',
        line: 46,
        column: null,
        text,
        start: 0,
        end: text.length,
      },
    ]);
  });

  it('parses a line and column suffix', () => {
    expect(findFileReferences('src/a.ts:12:5')).toEqual([
      { path: 'src/a.ts', line: 12, column: 5, text: 'src/a.ts:12:5', start: 0, end: 13 },
    ]);
  });

  it('parses a leading ./ and keeps it in the path', () => {
    expect(finds('./src/a.ts:12')).toEqual(['./src/a.ts:12']);
    expect(findFileReferences('./src/a.ts:12')[0]?.path).toBe('./src/a.ts');
  });

  it('accepts backslash separators and keeps them in the path', () => {
    const [reference] = findFileReferences('src\\a.ts:12');
    expect(reference).toMatchObject({ path: 'src\\a.ts', line: 12, column: null });
    expect(reference?.text).toBe('src\\a.ts:12');
  });

  it('keeps a Windows drive prefix in the path', () => {
    const [reference] = findFileReferences('C:\\repo\\src\\a.ts:12');
    expect(reference).toMatchObject({ path: 'C:\\repo\\src\\a.ts', line: 12, column: null });
    expect(reference?.text).toBe('C:\\repo\\src\\a.ts:12');
    expect(reference?.start).toBe(0);
  });

  it('parses the compiler (line) and (line, column) suffixes', () => {
    expect(findFileReferences('src/a.ts(12)')[0]).toMatchObject({
      path: 'src/a.ts',
      line: 12,
      column: null,
      text: 'src/a.ts(12)',
    });
    expect(findFileReferences('src/a.ts(12,5)')[0]).toMatchObject({
      path: 'src/a.ts',
      line: 12,
      column: 5,
      text: 'src/a.ts(12,5)',
    });
    expect(findFileReferences('src/a.ts(12, 5)')[0]).toMatchObject({ line: 12, column: 5 });
  });

  it('parses a GitHub-style #L anchor, range and column', () => {
    expect(findFileReferences('NetTools/PX.Data/BQL/BqlCommand.cs#L1170')).toEqual([
      {
        path: 'NetTools/PX.Data/BQL/BqlCommand.cs',
        line: 1170,
        column: null,
        text: 'NetTools/PX.Data/BQL/BqlCommand.cs#L1170',
        start: 0,
        end: 40,
      },
    ]);
    expect(findFileReferences('src/a.ts#L12-L20')[0]).toMatchObject({
      path: 'src/a.ts',
      line: 12,
      column: null,
      text: 'src/a.ts#L12-L20',
    });
    expect(findFileReferences('src/a.ts#L12C5')[0]).toMatchObject({
      path: 'src/a.ts',
      line: 12,
      column: 5,
      text: 'src/a.ts#L12C5',
    });
    expect(finds('(NetTools/PX.Data/BQL/BqlCommand.cs#L1170)')).toEqual([
      'NetTools/PX.Data/BQL/BqlCommand.cs#L1170',
    ]);
  });

  it('parses a bare file name with an extension and no separator', () => {
    expect(findFileReferences('README.md:3')).toEqual([
      { path: 'README.md', line: 3, column: null, text: 'README.md:3', start: 0, end: 11 },
    ]);
  });

  it('finds two references on one line with correct offsets', () => {
    const text = 'see src/a.ts:1 and src/b.ts:2';
    expect(findFileReferences(text)).toEqual([
      { path: 'src/a.ts', line: 1, column: null, text: 'src/a.ts:1', start: 4, end: 14 },
      { path: 'src/b.ts', line: 2, column: null, text: 'src/b.ts:2', start: 19, end: 29 },
    ]);
    // The offsets address the matched text in the source.
    for (const reference of findFileReferences(text)) {
      expect(text.slice(reference.start, reference.end)).toBe(reference.text);
    }
  });

  it('leaves trailing punctuation outside the match', () => {
    expect(finds('see src/a.ts:12.')).toEqual(['src/a.ts:12']);
    expect(finds('(src/a.ts:12)')).toEqual(['src/a.ts:12']);
    expect(finds('`src/a.ts:12`')).toEqual(['src/a.ts:12']);
    expect(finds('at src/a.ts:12, then more')).toEqual(['src/a.ts:12']);
  });

  it('reads a long compiler line', () => {
    const text =
      '  D:\\src\\NetTools\\PX.DbServices\\Commands\\Ddl\\CmdDatabaseEnsureSettings.cs(46,9): ' +
      'error CS1002: ; expected';
    const references = findFileReferences(text);
    expect(references).toHaveLength(1);
    expect(references[0]).toMatchObject({
      path: 'D:\\src\\NetTools\\PX.DbServices\\Commands\\Ddl\\CmdDatabaseEnsureSettings.cs',
      line: 46,
      column: 9,
      start: 2,
      end: 79,
    });
  });

  it('accepts a 512-character path and rejects a 513-character one', () => {
    const path512 = `${'a'.repeat(509)}.ts`;
    const path513 = `${'a'.repeat(510)}.ts`;
    expect(path512).toHaveLength(512);
    expect(path513).toHaveLength(513);
    expect(finds(`${path512}:1`)).toEqual([`${path512}:1`]);
    expect(findFileReferences(`${path513}:1`)).toEqual([]);
  });

  it('parses non-ASCII (Cyrillic) path segments', () => {
    expect(findFileReferences('Проект/Модуль/Файл.cs:12')).toEqual([
      {
        path: 'Проект/Модуль/Файл.cs',
        line: 12,
        column: null,
        text: 'Проект/Модуль/Файл.cs:12',
        start: 0,
        end: 24,
      },
    ]);
    expect(findFileReferences('src/Модуль/a.ts:4:2')).toEqual([
      {
        path: 'src/Модуль/a.ts',
        line: 4,
        column: 2,
        text: 'src/Модуль/a.ts:4:2',
        start: 0,
        end: 19,
      },
    ]);
  });

  it('accepts a bare non-ASCII name with an extension', () => {
    expect(findFileReferences('файл.txt:3')).toEqual([
      { path: 'файл.txt', line: 3, column: null, text: 'файл.txt:3', start: 0, end: 10 },
    ]);
  });
});

describe('findFileReferences rejections', () => {
  it.each([
    ['a URL with a port', 'https://host:8080/a.ts:12'],
    ['a file URL', 'file:///x/y.ts:1'],
    ['a bare word', 'foo:12'],
    ['a plain word', 'note:3'],
    ['another plain word', 'at:1'],
    ['a bare non-ASCII word without an extension', 'привет:12'],
    ['another bare non-ASCII word', 'заметка:3'],
    ['a version-like token', 'v1.2.3:4'],
    ['a time stamp', '12:30:45'],
    ['plain numbers', '3:4'],
    ['a zero line', 'src/a.ts:0'],
    ['a zero column', 'src/a.ts:12:0'],
    ['a leading parent segment', '../x.ts:1'],
    ['an inner parent segment', 'a/../b.ts:2'],
    ['a backslash parent segment', 'a\\..\\b.ts:2'],
    ['a suffix glued to a longer word', 'src/a.ts:12abc'],
    ['a zero #L anchor', 'src/a.ts#L0'],
    ['a zero #L range end', 'src/a.ts#L10-L0'],
    ['a zero #L column', 'src/a.ts#L10C0'],
    ['an empty #L anchor', 'src/a.ts#L'],
    ['an empty string', ''],
  ])('rejects %s', (_name, text) => {
    expect(findFileReferences(text)).toEqual([]);
    expect(parseFileReference(text)).toBeNull();
  });
});

describe('parseFileReference', () => {
  it('returns the first of several references', () => {
    expect(parseFileReference('see src/a.ts:1 and src/b.ts:2')).toMatchObject({
      path: 'src/a.ts',
      line: 1,
      start: 4,
    });
  });

  it('returns null when there is no reference', () => {
    expect(parseFileReference('nothing to see here')).toBeNull();
  });

  it('is the first entry of findFileReferences', () => {
    const text = 'src/a.ts:1, src/b.ts:2, src/c.ts:3';
    expect(parseFileReference(text)).toEqual(findFileReferences(text)[0]);
  });
});
