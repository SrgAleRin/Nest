import { describe, expect, it } from 'vitest';
import type { Session } from '@nest/shared';
import { formatCommitMessage, resumeActionLabel, resumeTone } from './utils';

function session(overrides: Partial<Session>): Session {
  return {
    id: 's1',
    taskId: 't1',
    harnessId: 'opencode',
    title: 'OpenCode',
    status: 'exited',
    cwd: 'C:/repo',
    exitCode: 0,
    harnessSessionId: null,
    resumeMode: 'latest',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('resume labels', () => {
  it('promises exact only for a verified conversation id', () => {
    const exact = session({ harnessSessionId: 'ses-1', resumeMode: 'exact' });
    expect(resumeTone(exact)).toBe('exact');
    expect(resumeActionLabel(exact)).toBe('Resume exact');
  });

  it('marks a heuristic id as unverified', () => {
    const heuristic = session({ harnessSessionId: 'ses-1', resumeMode: 'heuristic' });
    expect(resumeTone(heuristic)).toBe('heuristic');
    expect(resumeActionLabel(heuristic)).toBe('Resume unverified');
  });

  it('falls back to latest without an id', () => {
    const latest = session({});
    expect(resumeTone(latest)).toBe('latest');
    expect(resumeActionLabel(latest)).toBe('Resume latest');
  });
});

describe('formatCommitMessage', () => {
  it('keeps a subject-only message on one line', () => {
    expect(formatCommitMessage({ subject: 'Fix the index lock' })).toBe('Fix the index lock');
    expect(formatCommitMessage({ subject: 'Fix the index lock', body: '' })).toBe(
      'Fix the index lock',
    );
  });

  it('separates subject and body with one blank line', () => {
    expect(formatCommitMessage({ subject: 'Add branch tree', body: 'Pure model, no hooks.' })).toBe(
      'Add branch tree\n\nPure model, no hooks.',
    );
  });

  it('trims the surrounding whitespace of both parts', () => {
    expect(
      formatCommitMessage({ subject: '  Subject  ', body: '\n\nBody line\nBody line two\n\n' }),
    ).toBe('Subject\n\nBody line\nBody line two');
  });

  it('returns an empty string when there is nothing to show', () => {
    expect(formatCommitMessage({ subject: '', body: '' })).toBe('');
    expect(formatCommitMessage({ subject: '   ' })).toBe('');
  });

  it('keeps a body-only message without a leading blank line', () => {
    expect(formatCommitMessage({ subject: '   ', body: ' Only the body ' })).toBe('Only the body');
  });
});
