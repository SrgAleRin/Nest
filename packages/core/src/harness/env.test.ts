import { describe, expect, it } from 'vitest';
import {
  applyHarnessEnv,
  buildSessionEnv,
  deleteEnvValue,
  fillMissingEnv,
  getEnvValue,
  normalizeHarnessEnv,
  setEnvValue,
  withWindowsLaunch,
} from './env.js';

describe('getEnvValue', () => {
  it('reads the value under any case spelling on Windows', () => {
    const env: Record<string, string> = { Path: 'C:/Windows', term: 'vt100' };
    expect(getEnvValue(env, 'PATH', 'win32')).toBe('C:/Windows');
    expect(getEnvValue(env, 'TERM', 'win32')).toBe('vt100');
  });

  it('keeps other spellings apart on POSIX', () => {
    const env: Record<string, string> = { term: 'vt100' };
    expect(getEnvValue(env, 'TERM', 'linux')).toBeUndefined();
    expect(getEnvValue(env, 'term', 'linux')).toBe('vt100');
  });

  it('returns undefined for a missing key', () => {
    const env: Record<string, string> = { A: '1' };
    expect(getEnvValue(env, 'MISSING', 'win32')).toBeUndefined();
    expect(getEnvValue(env, 'MISSING', 'linux')).toBeUndefined();
  });
});

describe('setEnvValue', () => {
  it('drops every other case spelling before writing on Windows', () => {
    const env: Record<string, string> = { Path: 'C:/Windows', PATH: 'C:/Old', keep: '1' };
    setEnvValue(env, 'PATH', 'C:/Custom', 'win32');
    expect(env).toEqual({ keep: '1', PATH: 'C:/Custom' });
  });

  it('keeps other spellings apart on POSIX', () => {
    const env: Record<string, string> = { path: 'keep', PATH: 'old' };
    setEnvValue(env, 'PATH', '/usr/bin', 'linux');
    expect(env).toEqual({ path: 'keep', PATH: '/usr/bin' });
  });
});

describe('deleteEnvValue', () => {
  it('deletes every case spelling on Windows', () => {
    const env: Record<string, string> = { Electron_Run_As_Node: '1', TERM: 'vt100', KEEP: '1' };
    deleteEnvValue(env, 'ELECTRON_RUN_AS_NODE', 'win32');
    expect(env).toEqual({ TERM: 'vt100', KEEP: '1' });
  });

  it('deletes only the exact name on POSIX', () => {
    const env: Record<string, string> = { term: 'vt100', TERM: 'xterm' };
    deleteEnvValue(env, 'TERM', 'linux');
    expect(env).toEqual({ term: 'vt100' });
  });

  it('does nothing for a missing key', () => {
    const env: Record<string, string> = { A: '1' };
    deleteEnvValue(env, 'MISSING', 'win32');
    expect(env).toEqual({ A: '1' });
  });
});

describe('fillMissingEnv', () => {
  it('sets the names that are absent', () => {
    const env: Record<string, string> = { KEEP: '1' };
    fillMissingEnv(env, { NEST_HOOK_TOKEN: 'from-hook', NEST_HOOK_ENDPOINT: 'http://x' }, 'linux');
    expect(env).toEqual({
      KEEP: '1',
      NEST_HOOK_TOKEN: 'from-hook',
      NEST_HOOK_ENDPOINT: 'http://x',
    });
  });

  it('leaves an existing value alone, whatever its case spelling on Windows', () => {
    const env: Record<string, string> = { nest_hook_token: 'mine' };
    fillMissingEnv(env, { NEST_HOOK_TOKEN: 'from-hook' }, 'win32');
    expect(env).toEqual({ nest_hook_token: 'mine' });
  });

  it('keeps another case spelling apart on POSIX', () => {
    const env: Record<string, string> = { nest_hook_token: 'mine' };
    fillMissingEnv(env, { NEST_HOOK_TOKEN: 'from-hook' }, 'linux');
    expect(env).toEqual({ nest_hook_token: 'mine', NEST_HOOK_TOKEN: 'from-hook' });
  });
});

describe('applyHarnessEnv', () => {
  it('sets values and removes a variable with an empty value', () => {
    const env: Record<string, string> = { SSL_CERT_FILE: 'C:/corp/ca.pem', KEEP: '1' };
    applyHarnessEnv(env, 'SSL_CERT_FILE=\nNEW_VAR=hello', 'linux');
    expect(env).toEqual({ KEEP: '1', NEW_VAR: 'hello' });
  });

  it('sets an empty-string value for the quoted empty forms on POSIX', () => {
    const doubleQuoted: Record<string, string> = { NO_PROXY: 'old', KEEP: '1' };
    applyHarnessEnv(doubleQuoted, 'NO_PROXY=""', 'linux');
    expect(doubleQuoted).toEqual({ NO_PROXY: '', KEEP: '1' });

    const singleQuoted: Record<string, string> = { NO_PROXY: 'old', KEEP: '1' };
    applyHarnessEnv(singleQuoted, "NO_PROXY=''", 'linux');
    expect(singleQuoted).toEqual({ NO_PROXY: '', KEEP: '1' });
  });

  it('sets an empty-string value for the quoted empty forms on Windows', () => {
    for (const line of ['NO_PROXY=""', "NO_PROXY=''"]) {
      const env: Record<string, string> = { no_proxy: 'old', KEEP: '1' };
      applyHarnessEnv(env, line, 'win32');
      expect(env).toEqual({ NO_PROXY: '', KEEP: '1' });
    }
  });

  it('overrides an inherited variable instead of keeping both spellings', () => {
    const env: Record<string, string> = { HTTPS_PROXY: 'http://old' };
    applyHarnessEnv(env, 'HTTPS_PROXY=http://new', 'win32');
    expect(env).toEqual({ HTTPS_PROXY: 'http://new' });
  });

  it('is case-insensitive on Windows, both for setting and for unsetting', () => {
    const env: Record<string, string> = { Path: 'C:/Windows', ssl_cert_file: 'C:/ca.pem' };
    applyHarnessEnv(env, 'PATH=C:/Custom\nSSL_CERT_FILE=', 'win32');
    expect(env).toEqual({ PATH: 'C:/Custom' });
  });

  it('keeps other spellings apart on POSIX', () => {
    const env: Record<string, string> = { path: 'keep', PATH: 'old' };
    applyHarnessEnv(env, 'PATH=/usr/bin', 'linux');
    expect(env).toEqual({ path: 'keep', PATH: '/usr/bin' });
  });

  it('leaves the environment alone when nothing usable is written', () => {
    const env: Record<string, string> = { A: '1' };
    applyHarnessEnv(env, '# nothing\nnot an assignment\n', 'linux');
    expect(env).toEqual({ A: '1' });
  });
});

describe('buildSessionEnv', () => {
  it('carries the inherited env, applies the settings lines and writes the Nest defaults', () => {
    const env = buildSessionEnv({
      inherited: { KEEP: '1' },
      harnessId: 'fake',
      taskId: 'task-1',
      sessionId: 'session-1',
      harnessEnv: 'SSL_CERT_FILE=\nADDED=2',
      platform: 'linux',
    });

    expect(env).toEqual({
      KEEP: '1',
      ADDED: '2',
      COLORTERM: 'truecolor',
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      TERM: 'xterm-256color',
      NEST: '1',
      NEST_TASK_ID: 'task-1',
      NEST_SESSION_ID: 'session-1',
      NEST_HARNESS: 'fake',
    });
    expect(env.SSL_CERT_FILE).toBeUndefined();
  });

  it('keeps an empty-string settings value apart from a removed one', () => {
    const env = buildSessionEnv({
      inherited: { SSL_CERT_FILE: 'C:/ca.pem' },
      harnessId: 'fake',
      taskId: 'task-1',
      sessionId: 'session-1',
      harnessEnv: 'NO_PROXY=""\nSSL_CERT_FILE=',
      platform: 'linux',
    });

    expect(env.NO_PROXY).toBe('');
    expect('NO_PROXY' in env).toBe(true);
    expect('SSL_CERT_FILE' in env).toBe(false);
  });

  it('fills the colour default over an inherited empty COLORTERM', () => {
    const env = buildSessionEnv({
      inherited: { COLORTERM: '' },
      harnessId: 'fake',
      taskId: 'task-1',
      sessionId: 'session-1',
      platform: 'linux',
    });

    expect(env.COLORTERM).toBe('truecolor');
  });

  it('lets the settings lines remove all three encoding defaults for good', () => {
    const env = buildSessionEnv({
      inherited: {},
      harnessId: 'fake',
      taskId: 'task-1',
      sessionId: 'session-1',
      harnessEnv: 'COLORTERM=\nPYTHONUTF8=\nPYTHONIOENCODING=',
      platform: 'linux',
    });

    expect(env.COLORTERM).toBeUndefined();
    expect(env.PYTHONUTF8).toBeUndefined();
    expect(env.PYTHONIOENCODING).toBeUndefined();
  });

  it('keeps the Nest-owned variables over the settings lines and drops ELECTRON_RUN_AS_NODE', () => {
    const env = buildSessionEnv({
      inherited: { ELECTRON_RUN_AS_NODE: '1' },
      harnessId: 'fake',
      taskId: 'task-1',
      sessionId: 'session-1',
      harnessEnv: 'TERM=vt100\nNEST=0\nNEST_HARNESS=other\nELECTRON_RUN_AS_NODE=1',
      platform: 'linux',
    });

    expect(env.TERM).toBe('xterm-256color');
    expect(env.NEST).toBe('1');
    expect(env.NEST_HARNESS).toBe('fake');
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it('keeps one spelling of each Nest-owned name on Windows', () => {
    const env = buildSessionEnv({
      inherited: {},
      harnessId: 'fake',
      taskId: 'task-1',
      sessionId: 'session-1',
      harnessEnv: 'term=vt100\nnest_harness=other\nelectron_run_as_node=1\ncolorterm=',
      platform: 'win32',
    });

    expect(env.TERM).toBe('xterm-256color');
    expect(env.NEST_HARNESS).toBe('fake');
    expect(env.COLORTERM).toBeUndefined();
    const matching = (name: string) => Object.keys(env).filter((key) => key.toLowerCase() === name);
    expect(matching('term')).toEqual(['TERM']);
    expect(matching('nest_harness')).toEqual(['NEST_HARNESS']);
    expect(matching('electron_run_as_node')).toEqual([]);
  });

  it('asks pi to report its program status unless the user set it', () => {
    const base = {
      inherited: {},
      harnessId: 'pi',
      taskId: 'task-1',
      sessionId: 'session-1',
      platform: 'linux' as const,
    };

    expect(buildSessionEnv(base).PI_PROGRAM_STATUS).toBe('1');
    expect(buildSessionEnv({ ...base, harnessEnv: 'PI_PROGRAM_STATUS=0' }).PI_PROGRAM_STATUS).toBe(
      '0',
    );
    expect(buildSessionEnv({ ...base, harnessEnv: 'PI_PROGRAM_STATUS=' }).PI_PROGRAM_STATUS).toBe(
      '1',
    );
    expect(buildSessionEnv({ ...base, harnessId: 'fake' }).PI_PROGRAM_STATUS).toBeUndefined();
  });
});

describe('stored form round trip', () => {
  const text = 'TOKEN="a=b c"\nNO_PROXY=localhost:3128,127.0.0.1\nPATHS=C:/Program Files/x;D:/y';

  it('normalizes to itself, idempotently', () => {
    expect(normalizeHarnessEnv(text)).toBe(text);
    expect(normalizeHarnessEnv(normalizeHarnessEnv(text))).toBe(text);
  });

  it('applies the stored text back unchanged', () => {
    const env = buildSessionEnv({
      inherited: {},
      harnessId: 'fake',
      taskId: 'task-1',
      sessionId: 'session-1',
      harnessEnv: text,
      platform: 'linux',
    });

    expect(env.TOKEN).toBe('"a=b c"');
    expect(env.NO_PROXY).toBe('localhost:3128,127.0.0.1');
    expect(env.PATHS).toBe('C:/Program Files/x;D:/y');
  });
});

describe('withWindowsLaunch', () => {
  it('replaces a lowercase NEST_LAUNCH spelling instead of duplicating it', () => {
    expect(withWindowsLaunch({ nest_launch: 'old', PATH: 'x' }, 'cmd /c agent')).toEqual({
      PATH: 'x',
      NEST_LAUNCH: 'cmd /c agent',
    });
  });
});
