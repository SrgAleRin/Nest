import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startShutdownTrace } from './shutdownTrace';

/** `<ISO time> +<ms>ms <source> <phase>` with an optional detail. */
const LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \+\d+ms (\S+) (\S+)(?: (.*))?$/;

function parseLines(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0);
}

describe('startShutdownTrace', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'nest-shutdown-trace-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appends one line per phase, in order, with source and detail', () => {
    const file = path.join(makeTempDir(), 'shutdown.log');
    const trace = startShutdownTrace(file, 'window-closed');

    trace('quit-requested', 'soft=8000ms hard=12000ms');
    trace('plugins-stopped');
    trace('core:interrupt');

    const lines = parseLines(file);
    expect(lines).toHaveLength(3);

    const first = LINE.exec(lines[0] ?? '');
    expect(first?.[1]).toBe('window-closed');
    expect(first?.[2]).toBe('quit-requested');
    expect(first?.[3]).toBe('soft=8000ms hard=12000ms');

    const second = LINE.exec(lines[1] ?? '');
    expect(second?.[1]).toBe('window-closed');
    expect(second?.[2]).toBe('plugins-stopped');
    expect(second?.[3]).toBeUndefined();

    const third = LINE.exec(lines[2] ?? '');
    expect(third?.[1]).toBe('window-closed');
    expect(third?.[2]).toBe('core:interrupt');
  });

  it('counts milliseconds from the start of the trace', () => {
    const file = path.join(makeTempDir(), 'shutdown.log');
    const trace = startShutdownTrace(file, 'before-quit');
    trace('quit-requested');

    const match = LINE.exec(parseLines(file)[0] ?? '');
    expect(match).not.toBeNull();
    expect(Number(match?.[0].match(/\+(\d+)ms/)?.[1])).toBeGreaterThanOrEqual(0);
  });

  it('truncates the file when a second trace starts on it', () => {
    const file = path.join(makeTempDir(), 'shutdown.log');
    const first = startShutdownTrace(file, 'window-closed');
    first('old-phase', 'old-detail');

    const second = startShutdownTrace(file, 'window-all-closed');
    second('new-phase');

    const lines = parseLines(file);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('old-phase');
    expect(lines[0]).toContain('window-all-closed new-phase');
  });

  it('returns a no-op sink when the file cannot be written', () => {
    // A directory can neither be truncated nor appended to.
    const dir = makeTempDir();
    const trace = startShutdownTrace(dir, 'window-closed');

    expect(() => trace('quit-requested', 'soft=8000ms hard=12000ms')).not.toThrow();
  });
});
