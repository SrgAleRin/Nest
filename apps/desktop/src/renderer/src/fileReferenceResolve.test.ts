import { describe, expect, it } from 'vitest';
import { MAX_AMBIGUOUS_CANDIDATES, resolveWorkspacePath } from './fileReferenceResolve';

/** Builds a Windows path from segments, so no separator is written literally. */
const win = (...segments: string[]): string => segments.join(String.fromCharCode(92));

const workspace = [
  'NetTools/PX.DbServices/File.cs',
  'NetTools/PX.DbServices/Commands/Ddl/CmdDatabaseEnsureSettings.cs',
  'NetTools/PX.Web/File.cs',
  'src/a.ts',
  'src/a/x.ts',
  'README.md',
];

describe('resolveWorkspacePath', () => {
  it('resolves an exact reference and returns the stored path', () => {
    expect(resolveWorkspacePath('src/a.ts', workspace)).toEqual({
      kind: 'exact',
      path: 'src/a.ts',
    });
    expect(resolveWorkspacePath('NetTools/A.cs', ['NetTools/A.cs'])).toEqual({
      kind: 'exact',
      path: 'NetTools/A.cs',
    });
  });

  it('compares the exact match case-insensitively', () => {
    expect(resolveWorkspacePath('nettools/a.cs', ['NetTools/A.cs'])).toEqual({
      kind: 'exact',
      path: 'NetTools/A.cs',
    });
  });

  it('normalises separators, a leading ./ and repeated slashes', () => {
    const expected = { kind: 'exact', path: 'src/a.ts' };
    expect(resolveWorkspacePath(win('src', 'a.ts'), workspace)).toEqual(expected);
    expect(resolveWorkspacePath('./src/a.ts', workspace)).toEqual(expected);
    expect(resolveWorkspacePath('./' + win('src', 'a.ts'), workspace)).toEqual(expected);
    expect(resolveWorkspacePath('.//src//a.ts', workspace)).toEqual(expected);
    expect(resolveWorkspacePath('/src/a.ts', workspace)).toEqual(expected);
    expect(resolveWorkspacePath(' src/a.ts ', workspace)).toEqual(expected);
    expect(resolveWorkspacePath(' ./src/a.ts', workspace)).toEqual(expected);
  });

  it('drops a Windows drive prefix', () => {
    expect(resolveWorkspacePath(win('D:', 'src', 'a.ts'), workspace)).toEqual({
      kind: 'exact',
      path: 'src/a.ts',
    });
    expect(resolveWorkspacePath(win('c:', 'SRC', 'A.TS'), workspace)).toEqual({
      kind: 'exact',
      path: 'src/a.ts',
    });
    expect(resolveWorkspacePath('./' + win('D:', 'src', 'a.ts'), workspace)).toEqual({
      kind: 'exact',
      path: 'src/a.ts',
    });
  });

  it('resolves a Windows absolute reference by suffix', () => {
    const reference = win('D:', 'src', 'NetTools', 'PX.DbServices', 'File.cs');
    expect(resolveWorkspacePath(reference, ['NetTools/PX.DbServices/File.cs'])).toEqual({
      kind: 'suffix',
      path: 'NetTools/PX.DbServices/File.cs',
    });
  });

  it('resolves a unique bare file name by suffix', () => {
    expect(resolveWorkspacePath('CmdDatabaseEnsureSettings.cs', workspace)).toEqual({
      kind: 'suffix',
      path: 'NetTools/PX.DbServices/Commands/Ddl/CmdDatabaseEnsureSettings.cs',
    });
    expect(resolveWorkspacePath('README.md', workspace)).toEqual({
      kind: 'exact',
      path: 'README.md',
    });
  });

  it('reports an ambiguous bare file name with sorted candidates', () => {
    expect(resolveWorkspacePath('File.cs', workspace)).toEqual({
      kind: 'ambiguous',
      candidates: ['NetTools/PX.DbServices/File.cs', 'NetTools/PX.Web/File.cs'],
    });
  });

  it('reports an ambiguous relative reference with sorted candidates', () => {
    expect(
      resolveWorkspacePath(win('Ddl', 'CmdDatabaseEnsureSettings.cs'), [
        'z/Commands/Ddl/CmdDatabaseEnsureSettings.cs',
        'a/Commands/Ddl/CmdDatabaseEnsureSettings.cs',
      ]),
    ).toEqual({
      kind: 'ambiguous',
      candidates: [
        'a/Commands/Ddl/CmdDatabaseEnsureSettings.cs',
        'z/Commands/Ddl/CmdDatabaseEnsureSettings.cs',
      ],
    });
  });

  it('caps the ambiguous candidates at MAX_AMBIGUOUS_CANDIDATES', () => {
    const paths = Array.from({ length: 25 }, (_, index) => `dir${String(index)}/File.cs`);
    const result = resolveWorkspacePath('File.cs', paths);
    expect(result.kind).toBe('ambiguous');
    if (result.kind !== 'ambiguous') return;
    expect(result.candidates).toHaveLength(MAX_AMBIGUOUS_CANDIDATES);
    // The matches are sorted first and the cap keeps the first ones, so `dir10`
    // sorts before `dir2`.
    expect(result.candidates).toEqual(
      [...paths].sort((a, b) => a.localeCompare(b)).slice(0, MAX_AMBIGUOUS_CANDIDATES),
    );
  });

  it('returns missing for references that name nothing', () => {
    expect(resolveWorkspacePath('nope.ts', workspace)).toEqual({ kind: 'missing' });
    expect(resolveWorkspacePath('', workspace)).toEqual({ kind: 'missing' });
    expect(resolveWorkspacePath('   ', workspace)).toEqual({ kind: 'missing' });
    expect(resolveWorkspacePath('../src/a.ts', workspace)).toEqual({ kind: 'missing' });
    expect(resolveWorkspacePath('src/../a.ts', workspace)).toEqual({ kind: 'missing' });
    expect(resolveWorkspacePath(win('src', '..', 'a.ts'), workspace)).toEqual({ kind: 'missing' });
    expect(resolveWorkspacePath('src/a.ts:12', workspace)).toEqual({ kind: 'missing' });
    expect(resolveWorkspacePath('File.cs:3', workspace)).toEqual({ kind: 'missing' });
    expect(resolveWorkspacePath('a.ts', [])).toEqual({ kind: 'missing' });
  });

  it('does not match a path that only contains the reference in the middle', () => {
    expect(resolveWorkspacePath('x.ts', ['src/ax.ts', 'src/a/xx.ts'])).toEqual({ kind: 'missing' });
    expect(resolveWorkspacePath('a.ts', ['src/ba.ts'])).toEqual({ kind: 'missing' });
  });

  it('returns missing for a reference that is only separators', () => {
    expect(resolveWorkspacePath('/', workspace)).toEqual({ kind: 'missing' });
    expect(resolveWorkspacePath(win('\\'), workspace)).toEqual({ kind: 'missing' });
    expect(resolveWorkspacePath('./', workspace)).toEqual({ kind: 'missing' });
  });

  it('resolves one reference against a 100k-entry list', () => {
    const paths = Array.from(
      { length: 100_000 },
      (_, index) => `src/module${String(index)}/a${String(index)}.ts`,
    );
    paths.push('src/target/Deep/File.cs');
    expect(resolveWorkspacePath(win('Deep', 'File.cs'), paths)).toEqual({
      kind: 'suffix',
      path: 'src/target/Deep/File.cs',
    });
    expect(resolveWorkspacePath('SRC/MODULE99999/A99999.TS', paths)).toEqual({
      kind: 'exact',
      path: 'src/module99999/a99999.ts',
    });
  });
});
