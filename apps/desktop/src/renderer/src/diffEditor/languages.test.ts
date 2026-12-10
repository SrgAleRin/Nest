import { describe, expect, it } from 'vitest';
import { LanguageSupport } from '@codemirror/language';
import { diffLanguageKey, getLoadedDiffLanguage, loadDiffLanguage } from './languages';

describe('diffLanguageKey', () => {
  it('maps a known extension whatever the case and the separator', () => {
    expect(diffLanguageKey('src/renderer/App.ts')).toBe('typescript');
    expect(diffLanguageKey('C:\\repo\\App.TSX')).toBe('tsx');
    expect(diffLanguageKey('docs/readme.md')).toBe('markdown');
    expect(diffLanguageKey('config/main.yaml')).toBe('yaml');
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

  it('resolves an unsupported path to null without touching the cache', async () => {
    await expect(loadDiffLanguage('src/notes.txt')).resolves.toBeNull();
    expect(getLoadedDiffLanguage('src/notes.txt')).toBeNull();
  });
});
