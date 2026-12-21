import { describe, expect, it } from 'vitest';
import { LanguageSupport } from '@codemirror/language';
import { languageForPath } from '../highlight';
import { diffLanguageKey, getLoadedDiffLanguage, loadDiffLanguage } from './languages';

/** The extensions `highlight.ts` knows; the editor must cover each of them. */
const SHIKI_EXTENSIONS = [
  'ts',
  'mts',
  'cts',
  'tsx',
  'js',
  'mjs',
  'cjs',
  'jsx',
  'json',
  'jsonc',
  'css',
  'scss',
  'html',
  'htm',
  'md',
  'mdx',
  'yml',
  'yaml',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'py',
  'go',
  'rs',
  'java',
  'c',
  'h',
  'cs',
  'sql',
  'toml',
  'ini',
  'cfg',
  'conf',
];

describe('diffLanguageKey', () => {
  it('maps a known extension whatever the case and the separator', () => {
    expect(diffLanguageKey('src/renderer/App.ts')).toBe('typescript');
    expect(diffLanguageKey('C:\\repo\\App.TSX')).toBe('tsx');
    expect(diffLanguageKey('docs/readme.md')).toBe('markdown');
    expect(diffLanguageKey('config/main.yaml')).toBe('yaml');
  });

  it('maps the legacy-mode languages the plain rows also highlight', () => {
    expect(diffLanguageKey('Cargo.toml')).toBe('toml');
    expect(diffLanguageKey('scripts/deploy.sh')).toBe('shell');
    expect(diffLanguageKey('scripts/setup.ps1')).toBe('powershell');
    expect(diffLanguageKey('build/Dockerfile')).toBe('dockerfile');
    expect(diffLanguageKey('.npmrc')).toBeNull();
    expect(diffLanguageKey('app.ini')).toBe('ini');
    expect(diffLanguageKey('src/Main.java')).toBe('java');
    expect(diffLanguageKey('src/main.c')).toBe('c');
    expect(diffLanguageKey('src/Program.cs')).toBe('csharp');
  });

  it('covers every extension Shiki highlights, so the editor never loses colours', () => {
    for (const extension of SHIKI_EXTENSIONS) {
      expect(languageForPath(`file.${extension}`)).not.toBeNull();
      expect(diffLanguageKey(`file.${extension}`)).not.toBeNull();
    }
    expect(languageForPath('Dockerfile')).not.toBeNull();
    expect(diffLanguageKey('Dockerfile')).toBe('dockerfile');
  });

  it('returns null for an unknown extension and for a name without one', () => {
    expect(diffLanguageKey('src/app.unknownext')).toBeNull();
    expect(diffLanguageKey('Makefile')).toBeNull();
    expect(diffLanguageKey('.gitignore')).toBeNull();
  });
});

describe('getLoadedDiffLanguage', () => {
  it('is null before the load and the same LanguageSupport synchronously after it', async () => {
    expect(getLoadedDiffLanguage('services/api/main.rs')).toBeNull();

    const loaded = await loadDiffLanguage('services/api/main.rs');
    expect(loaded).toBeInstanceOf(LanguageSupport);
    expect(getLoadedDiffLanguage('services/api/main.rs')).toBe(loaded);
    // The grammar is cached per language, not per path.
    expect(getLoadedDiffLanguage('services/worker/other.rs')).toBe(loaded);
  });

  it('returns null for an extension no grammar covers', () => {
    expect(getLoadedDiffLanguage('src/notes.txt')).toBeNull();
    expect(getLoadedDiffLanguage('LICENSE')).toBeNull();
  });

  it('loads a legacy-mode grammar like a dedicated one', async () => {
    const loaded = await loadDiffLanguage('Cargo.toml');
    expect(loaded).toBeInstanceOf(LanguageSupport);
    expect(getLoadedDiffLanguage('other.toml')).toBe(loaded);
    await expect(loadDiffLanguage('scripts/deploy.sh')).resolves.toBeInstanceOf(LanguageSupport);
    await expect(loadDiffLanguage('build/Dockerfile')).resolves.toBeInstanceOf(LanguageSupport);
  });

  it('resolves an unsupported path to null without touching the cache', async () => {
    await expect(loadDiffLanguage('src/notes.txt')).resolves.toBeNull();
    expect(getLoadedDiffLanguage('src/notes.txt')).toBeNull();
  });
});
