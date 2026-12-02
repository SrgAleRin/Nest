import { describe, expect, it } from 'vitest';
import {
  arePathsEqual,
  compactParentQualifier,
  isCaseInsensitivePath,
  isPathDescendant,
  normalizePathKey,
  pathBasename,
  relativeDisplayPath,
} from './sidebarPaths';

describe('normalizePathKey', () => {
  it('treats Windows separators and case as one path', () => {
    expect(normalizePathKey('D:\\dev\\Suite')).toBe('d:/dev/suite');
    expect(normalizePathKey('d:/dev/Suite/')).toBe('d:/dev/suite');
    expect(normalizePathKey('D:\\DEV\\suite\\\\')).toBe('d:/dev/suite');
    expect(normalizePathKey('D:\\dev\\Suite')).toBe(normalizePathKey('d:/dev/suite/'));
  });

  it('collapses repeated separators and drops dot segments', () => {
    expect(normalizePathKey('D:\\\\dev\\\\\\Suite')).toBe('d:/dev/suite');
    expect(normalizePathKey('D:\\dev\\.\\Suite')).toBe('d:/dev/suite');
    expect(normalizePathKey('D:\\dev\\platform\\..\\Suite')).toBe('d:/dev/suite');
  });

  it('keeps a UNC share as the root, never as a segment of the server', () => {
    expect(normalizePathKey('\\\\server\\share\\suite\\repo')).toBe('//server/share/suite/repo');
    expect(normalizePathKey('//SERVER/Share/Suite/Repo')).toBe('//server/share/suite/repo');
    expect(normalizePathKey('\\\\server\\share\\')).toBe('//server/share');
  });

  it('keeps POSIX paths case sensitive', () => {
    expect(normalizePathKey('/home/user/Suite')).toBe('/home/user/Suite');
    expect(normalizePathKey('/home/user/suite')).toBe('/home/user/suite');
    expect(normalizePathKey('/home/user/Suite/')).toBe('/home/user/Suite');
  });
});

describe('arePathsEqual', () => {
  it('matches Windows paths regardless of case and trailing separator', () => {
    expect(arePathsEqual('D:\\dev\\Suite', 'd:/dev/suite/')).toBe(true);
    expect(arePathsEqual('\\\\server\\share\\suite', '//SERVER/share/Suite')).toBe(true);
  });

  it('separates different volumes and different POSIX casing', () => {
    expect(arePathsEqual('C:\\dev\\Suite', 'D:\\dev\\Suite')).toBe(false);
    expect(arePathsEqual('/home/user/Suite', '/home/user/suite')).toBe(false);
  });
});

describe('isPathDescendant', () => {
  it('accepts a strict segment-level child', () => {
    expect(isPathDescendant('D:\\dev\\Suite', 'D:\\dev\\Suite\\platform')).toBe(true);
    expect(isPathDescendant('D:\\dev\\Suite', 'D:\\dev\\Suite\\platform\\plugins\\api')).toBe(true);
    expect(isPathDescendant('d:/dev/suite', 'D:\\DEV\\Suite\\Services\\Api')).toBe(true);
  });

  it('never treats a shared name prefix as containment', () => {
    expect(isPathDescendant('D:\\dev\\Suite', 'D:\\dev\\Suite-other')).toBe(false);
    expect(isPathDescendant('D:\\dev\\Suite', 'D:\\dev\\Suite2\\api')).toBe(false);
  });

  it('rejects a path itself and a parent', () => {
    expect(isPathDescendant('D:\\dev\\Suite', 'D:\\dev\\Suite')).toBe(false);
    expect(isPathDescendant('D:\\dev\\Suite', 'd:/dev/suite/')).toBe(false);
    expect(isPathDescendant('D:\\dev\\Suite\\platform', 'D:\\dev\\Suite')).toBe(false);
  });

  it('rejects another volume', () => {
    expect(isPathDescendant('C:\\dev\\Suite', 'D:\\dev\\Suite\\platform')).toBe(false);
    expect(isPathDescendant('/home/user/Suite', 'D:\\home\\user\\Suite\\api')).toBe(false);
  });

  it('handles UNC paths without splitting the server off the share', () => {
    expect(isPathDescendant('\\\\server\\share\\suite', '\\\\server\\share\\suite\\repo')).toBe(
      true,
    );
    expect(isPathDescendant('\\\\server\\share', '\\\\server\\share\\suite\\repo')).toBe(true);
    expect(isPathDescendant('\\\\server', '\\\\server\\share\\suite')).toBe(false);
    expect(isPathDescendant('\\\\server\\share', '\\\\other\\share\\suite')).toBe(false);
  });

  it('compares POSIX segments case sensitively', () => {
    expect(isPathDescendant('/home/user/Suite', '/home/user/Suite/api')).toBe(true);
    expect(isPathDescendant('/home/user/Suite', '/home/user/suite/api')).toBe(false);
    expect(isPathDescendant('/home/user/Suite', '/home/user/Suite-other')).toBe(false);
  });
});

describe('relativeDisplayPath', () => {
  it('returns the path below the ancestor with the descendant casing', () => {
    expect(relativeDisplayPath('D:\\dev\\Suite', 'D:\\dev\\Suite\\platform')).toBe('platform');
    expect(relativeDisplayPath('D:\\dev\\Suite', 'd:/dev/suite/Platform/Api')).toBe('Platform/Api');
    expect(relativeDisplayPath('/home/user/Suite', '/home/user/Suite/services/api')).toBe(
      'services/api',
    );
    expect(relativeDisplayPath('\\\\server\\share', '\\\\server\\share\\suite\\repo')).toBe(
      'suite/repo',
    );
  });

  it('returns null outside the ancestor', () => {
    expect(relativeDisplayPath('D:\\dev\\Suite', 'D:\\dev\\Suite-other')).toBeNull();
    expect(relativeDisplayPath('D:\\dev\\Suite', 'D:\\dev\\Suite')).toBeNull();
    expect(relativeDisplayPath('C:\\dev\\Suite', 'D:\\dev\\Suite\\api')).toBeNull();
    expect(relativeDisplayPath('/home/user/Suite', '/home/user/suite/api')).toBeNull();
  });
});

describe('pathBasename', () => {
  it('returns the last segment of any supported path', () => {
    expect(pathBasename('D:\\dev\\Suite')).toBe('Suite');
    expect(pathBasename('d:/dev/Suite/')).toBe('Suite');
    expect(pathBasename('\\\\server\\share\\suite')).toBe('suite');
    expect(pathBasename('/home/user/Suite')).toBe('Suite');
  });

  it('falls back to the root or the raw text', () => {
    expect(pathBasename('D:\\')).toBe('D:');
    expect(pathBasename('/')).toBe('/');
    expect(pathBasename('\\\\server\\share')).toBe('//server/share');
    expect(pathBasename('')).toBe('');
  });
});

describe('isCaseInsensitivePath', () => {
  it('is true for drives and UNC shares and false for POSIX paths', () => {
    expect(isCaseInsensitivePath('D:\\dev\\Suite')).toBe(true);
    expect(isCaseInsensitivePath('\\\\server\\share\\suite')).toBe(true);
    expect(isCaseInsensitivePath('/home/user/Suite')).toBe(false);
  });
});

describe('compactParentQualifier', () => {
  it('shows one parent segment for an unrenamed repository', () => {
    expect(
      compactParentQualifier('D:\\work\\team-a\\api', 'api', [
        'D:\\work\\team-a\\api',
        'D:\\work\\team-b\\api',
      ]),
    ).toBe('team-a');
  });

  it('exposes the directory name for a renamed repository', () => {
    expect(compactParentQualifier('D:\\work\\team-a\\api', 'Payments API', [])).toBe('api');
  });

  it('keeps renamed same-name siblings apart', () => {
    expect(
      compactParentQualifier('D:\\work\\team-a\\api', 'Payments API', [
        'D:\\work\\team-a\\api',
        'D:\\work\\team-b\\api',
      ]),
    ).toBe('team-a/api');
  });

  it('distinguishes repositories that only share a directory name', () => {
    const first = compactParentQualifier('D:\\work\\team-a\\api', 'api', [
      'D:\\work\\team-a\\api',
      'D:\\work\\team-b\\api',
    ]);
    const second = compactParentQualifier('D:\\work\\team-b\\api', 'api', [
      'D:\\work\\team-a\\api',
      'D:\\work\\team-b\\api',
    ]);
    expect(first).toBe('team-a');
    expect(second).toBe('team-b');
  });

  it('expands to the volume when two siblings share the segments below it', () => {
    const qualifier = compactParentQualifier('C:\\work\\api', 'api', [
      'C:\\work\\api',
      'D:\\work\\api',
    ]);
    expect(qualifier).toBe('C:/work');
    expect(compactParentQualifier('D:\\work\\api', 'api', ['C:\\work\\api', 'D:\\work\\api'])).toBe(
      'D:/work',
    );
  });

  it('keeps a renamed POSIX repository distinct by case', () => {
    expect(compactParentQualifier('/home/me/Api', 'api', ['/home/me/api'])).toBe('Api');
  });
});
