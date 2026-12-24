import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LogFile,
  closeLogging,
  configureLogging,
  flushLogging,
  log,
  logFileInfo,
  logFileSize,
  loggingEnabled,
  loggingVerbose,
} from './logging.js';

let tempDir: string | null = null;

function freshDir(): string {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'nest-logging-'));
  return tempDir;
}

function linesOf(filePath: string): string[] {
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0);
}

afterEach(async () => {
  await closeLogging();
  if (tempDir !== null) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('LogFile', () => {
  it('writes queued lines in order', async () => {
    const dir = freshDir();
    const file = new LogFile({ directory: dir, maxFileBytes: 1_000_000, maxFiles: 2 });
    for (let index = 0; index < 50; index += 1) {
      file.write('info', 'test', `line-${index}`);
    }
    await file.flush();
    const lines = linesOf(path.join(dir, 'nest.log'));
    expect(lines).toHaveLength(50);
    lines.forEach((line, index) => {
      expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z info test line-\d+$/);
      expect(line.endsWith(`line-${index}`)).toBe(true);
    });
  });

  it('rotates a full file and keeps at most maxFiles rotated files', async () => {
    const dir = freshDir();
    const file = new LogFile({ directory: dir, maxFileBytes: 120, maxFiles: 2 });
    for (let index = 0; index < 40; index += 1) {
      file.write('info', 'test', `line-${String(index).padStart(3, '0')}-${'x'.repeat(40)}`);
    }
    await file.flush();

    const current = path.join(dir, 'nest.log');
    expect(existsSync(current)).toBe(true);
    expect(statSync(current).size).toBeLessThanOrEqual(120);
    expect(existsSync(path.join(dir, 'nest.1.log'))).toBe(true);
    expect(existsSync(path.join(dir, 'nest.2.log'))).toBe(true);
    expect(existsSync(path.join(dir, 'nest.3.log'))).toBe(false);

    expect(readFileSync(current, 'utf8')).toContain('line-039-');
    expect(readFileSync(path.join(dir, 'nest.2.log'), 'utf8')).toContain('line-037-');
  });

  it('appends to an existing file', async () => {
    const dir = freshDir();
    const existing = '2024-01-01T00:00:00.000Z info test pre-existing';
    writeFileSync(path.join(dir, 'nest.log'), `${existing}\n`, 'utf8');
    const file = new LogFile({ directory: dir, maxFileBytes: 1_000_000, maxFiles: 2 });
    file.write('info', 'test', 'second');
    await file.flush();
    const lines = linesOf(path.join(dir, 'nest.log'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(existing);
  });

  it('writes a line larger than the limit into an empty file', async () => {
    const dir = freshDir();
    const file = new LogFile({ directory: dir, maxFileBytes: 10, maxFiles: 2 });
    file.write('info', 'test', 'y'.repeat(200));
    await file.flush();
    const content = readFileSync(path.join(dir, 'nest.log'), 'utf8');
    expect(content).toContain('y'.repeat(200));
    expect(linesOf(path.join(dir, 'nest.log'))).toHaveLength(1);
    expect(existsSync(path.join(dir, 'nest.1.log'))).toBe(false);
  });

  it('never throws when the folder cannot be created', async () => {
    const dir = freshDir();
    const blocker = path.join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory', 'utf8');
    const file = new LogFile({
      directory: path.join(blocker, 'logs'),
      maxFileBytes: 1_000_000,
      maxFiles: 2,
    });
    expect(() => file.write('info', 'test', 'hello')).not.toThrow();
    await file.flush();
    expect(file.error).toBeTruthy();
    expect(typeof file.error).toBe('string');
  });

  it('drops lines after close', async () => {
    const dir = freshDir();
    const file = new LogFile({ directory: dir, maxFileBytes: 1_000_000, maxFiles: 2 });
    file.write('info', 'test', 'first');
    await file.close();
    file.write('info', 'test', 'second');
    await file.flush();
    const lines = linesOf(path.join(dir, 'nest.log'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('first');
  });

  it('reports the size of the current file', async () => {
    const dir = freshDir();
    const file = new LogFile({ directory: dir, maxFileBytes: 1_000_000, maxFiles: 2 });
    expect(await file.size()).toBe(0);
    file.write('info', 'test', 'sized');
    await file.flush();
    expect(await file.size()).toBeGreaterThan(0);
  });
});

describe('process-wide logging', () => {
  it('does nothing while logging is off', async () => {
    const root = freshDir();
    const dir = path.join(root, 'logs');
    await configureLogging({
      enabled: false,
      directory: dir,
      maxFileBytes: 1_000_000,
      maxFiles: 2,
      verbose: false,
    });
    expect(loggingEnabled()).toBe(false);
    expect(loggingVerbose()).toBe(false);
    log('info', 'x', 'y');
    await flushLogging();
    expect(!existsSync(dir) || readdirSync(dir).length === 0).toBe(true);
    const info = logFileInfo();
    expect(info.enabled).toBe(false);
    expect(info.directory).toBe(dir);
  });

  it('writes lines and the start line while on', async () => {
    const root = freshDir();
    const dir = path.join(root, 'logs');
    await configureLogging({
      enabled: true,
      directory: dir,
      maxFileBytes: 1_000_000,
      maxFiles: 2,
      verbose: true,
    });
    expect(loggingEnabled()).toBe(true);
    expect(loggingVerbose()).toBe(true);
    log('warn', 'rpc', 'slow');
    await flushLogging();
    const lines = linesOf(path.join(dir, 'nest.log'));
    expect(lines.some((line) => / info logging enabled directory=/.test(line))).toBe(true);
    expect(lines.some((line) => line.endsWith(' warn rpc slow'))).toBe(true);
    expect(await logFileSize()).toBeGreaterThan(0);
    expect(logFileInfo().enabled).toBe(true);
  });

  it('stops writing after closeLogging', async () => {
    const root = freshDir();
    const dir = path.join(root, 'logs');
    await configureLogging({
      enabled: true,
      directory: dir,
      maxFileBytes: 1_000_000,
      maxFiles: 2,
      verbose: false,
    });
    log('info', 'scope', 'kept');
    await flushLogging();
    const before = linesOf(path.join(dir, 'nest.log')).length;
    await closeLogging();
    expect(loggingEnabled()).toBe(false);
    log('info', 'scope', 'dropped');
    await flushLogging();
    const after = linesOf(path.join(dir, 'nest.log'));
    expect(after).toHaveLength(before);
    expect(after.some((line) => line.endsWith(' info scope kept'))).toBe(true);
  });

  it('replaces the file when the configuration changes', async () => {
    const root = freshDir();
    const dirA = path.join(root, 'a');
    const dirB = path.join(root, 'b');
    await configureLogging({
      enabled: true,
      directory: dirA,
      maxFileBytes: 1_000_000,
      maxFiles: 2,
      verbose: false,
    });
    log('info', 'scope', 'first');
    await flushLogging();
    await configureLogging({
      enabled: true,
      directory: dirB,
      maxFileBytes: 1_000_000,
      maxFiles: 2,
      verbose: false,
    });
    log('info', 'scope', 'second');
    await flushLogging();
    const a = readFileSync(path.join(dirA, 'nest.log'), 'utf8');
    const b = readFileSync(path.join(dirB, 'nest.log'), 'utf8');
    expect(a).toContain('first');
    expect(a).not.toContain('second');
    expect(b).toContain('second');
    expect(b).not.toContain('first');
  });
});
