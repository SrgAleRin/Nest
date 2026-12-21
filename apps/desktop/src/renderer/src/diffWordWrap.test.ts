import { describe, expect, it } from 'vitest';
import { DIFF_WORD_WRAP_STORAGE_KEY, readDiffWordWrap, writeDiffWordWrap } from './diffWordWrap';

describe('diff word wrap preference', () => {
  function fakeStorage() {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => map.set(key, value),
      removeItem: (key: string) => map.delete(key),
    };
    return { map, getStorage: () => storage };
  }

  it('defaults to true when nothing is stored', () => {
    const { getStorage } = fakeStorage();
    expect(readDiffWordWrap(getStorage)).toBe(true);
  });

  it('stores the disabled state as 0 and reads it back', () => {
    const { map, getStorage } = fakeStorage();
    writeDiffWordWrap(false, getStorage);
    expect(map.get(DIFF_WORD_WRAP_STORAGE_KEY)).toBe('0');
    expect(readDiffWordWrap(getStorage)).toBe(false);
  });

  it('removes the key when wrapping is enabled again', () => {
    const { map, getStorage } = fakeStorage();
    writeDiffWordWrap(false, getStorage);
    writeDiffWordWrap(true, getStorage);
    expect(map.has(DIFF_WORD_WRAP_STORAGE_KEY)).toBe(false);
    expect(readDiffWordWrap(getStorage)).toBe(true);
  });

  it('tolerates unavailable storage', () => {
    const throwing = () => {
      throw new Error('storage blocked');
    };
    expect(readDiffWordWrap(throwing)).toBe(true);
    expect(() => writeDiffWordWrap(true, throwing)).not.toThrow();
  });
});
