import { describe, expect, it } from 'vitest';
import { fileIconKind } from './fileIcon';

describe('fileIconKind', () => {
  it.each([
    ['src\\main\\App.TSX', 'code'],
    ['src/index.html', 'markup'],
    ['theme.module.css', 'style'],
    ['.env.local', 'config'],
    ['Dockerfile.dev', 'config'],
    ['.gitignore', 'config'],
    ['pnpm-lock.yaml', 'data'],
    ['README', 'document'],
    ['docs/guide.md', 'document'],
    ['assets/logo.svg', 'image'],
    ['assets/intro.ogg', 'audio'],
    ['assets/demo.webm', 'video'],
    ['backup.tar.gz', 'archive'],
    ['assets.svg/unknown', 'file'],
    ['file.unknown', 'file'],
    ['.png', 'file'],
  ])('classifies %s as %s', (path, kind) => {
    expect(fileIconKind(path)).toBe(kind);
  });
});
