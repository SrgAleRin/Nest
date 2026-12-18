import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { UsageSourceFile, UsageSourceOptions } from './usage-history-types.js';
import { piUsageSource } from './usage-history-pi.js';

const MODEL = 'deepseek/deepseek-v4.1-flash-1214';
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nest-usage-pi-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function options(homeDir: string, env: NodeJS.ProcessEnv = {}): UsageSourceOptions {
  return { homeDir, env, now: () => new Date('2026-12-14T12:00:00.000Z') };
}

function sessionLine(cwd: string): unknown {
  return {
    type: 'session',
    version: 3,
    id: '01a2',
    timestamp: '2026-12-14T11:14:20.328Z',
    cwd,
  };
}

function assistantLine(timestamp: string, usage: unknown, model?: string): unknown {
  return {
    type: 'message',
    id: 'm1',
    parentId: null,
    timestamp,
    message: {
      role: 'assistant',
      content: [],
      api: 'openai',
      provider: 'Kodik',
      ...(model === undefined ? {} : { model }),
      usage,
      stopReason: 'stop',
      timestamp,
    },
  };
}

function writeLines(dir: string, name: string, lines: unknown[]): string {
  const file = path.join(dir, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
  return file;
}

function fileOf(filePath: string): UsageSourceFile {
  return { path: filePath, size: 0, mtimeMs: 0 };
}

function expectedDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

describe('piUsageSource.parse', () => {
  it('sums assistant messages of one day and model, ignoring other lines', async () => {
    const dir = tempDir();
    const file = writeLines(dir, 'session.jsonl', [
      sessionLine('D:\\GIT\\Nest'),
      {
        type: 'message',
        id: 'm0',
        timestamp: '2026-12-14T11:14:30.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      },
      assistantLine(
        '2026-12-14T11:15:00.000Z',
        {
          input: 6526,
          output: 257,
          cacheRead: 260,
          cacheWrite: 0,
          reasoning: 134,
          totalTokens: 7043,
        },
        MODEL,
      ),
      assistantLine(
        '2026-12-14T11:16:00.000Z',
        { input: 1000, output: 100, cacheRead: 40, cacheWrite: 12, reasoning: 6 },
        MODEL,
      ),
      {
        type: 'message',
        id: 'm3',
        timestamp: '2026-12-14T11:17:00.000Z',
        message: { role: 'assistant', model: MODEL, content: [] },
      },
    ]);

    const result = await piUsageSource.parse(fileOf(file), options(dir));

    expect(result.slices).toEqual([
      {
        day: expectedDay(new Date('2026-12-14T11:15:00.000Z')),
        model: MODEL,
        project: 'D:\\GIT\\Nest',
        inputTokens: 7526,
        cachedInputTokens: 300,
        cacheWriteTokens: 12,
        outputTokens: 357,
        reasoningTokens: 140,
      },
    ]);
  });

  it('keeps input tokens as reported, without subtracting cached ones', async () => {
    const dir = tempDir();
    const file = writeLines(dir, 'session.jsonl', [
      assistantLine(
        '2026-12-14T11:15:00.000Z',
        { input: 100, output: 10, cacheRead: 50, cacheWrite: 5, reasoning: 3 },
        MODEL,
      ),
    ]);

    const result = await piUsageSource.parse(fileOf(file), options(dir));

    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]).toMatchObject({
      inputTokens: 100,
      cachedInputTokens: 50,
      cacheWriteTokens: 5,
      outputTokens: 10,
      reasoningTokens: 3,
      project: '',
    });
  });

  it('splits models on one day and defaults a missing model to an empty string', async () => {
    const dir = tempDir();
    const file = writeLines(dir, 'session.jsonl', [
      assistantLine('2026-12-14T11:15:00.000Z', { input: 10, output: 2 }, 'model-a'),
      assistantLine('2026-12-14T11:16:00.000Z', { input: 20, output: 4 }, 'model-b'),
      assistantLine('2026-12-14T11:17:00.000Z', { input: 30, output: 6 }),
    ]);

    const result = await piUsageSource.parse(fileOf(file), options(dir));

    expect(result.slices.map((slice) => [slice.model, slice.inputTokens])).toEqual([
      ['', 30],
      ['model-a', 10],
      ['model-b', 20],
    ]);
  });

  it('uses the local calendar day of the line timestamp', async () => {
    const dir = tempDir();
    const morning = '2026-12-01T10:00:00.000Z';
    const late = '2026-12-01T23:30:00.000Z';
    const file = writeLines(dir, 'session.jsonl', [
      assistantLine(morning, { input: 1, output: 1 }, 'model-a'),
      assistantLine(late, { input: 2, output: 2 }, 'model-b'),
      assistantLine('not-a-date', { input: 4, output: 4 }, 'model-c'),
      {
        type: 'message',
        id: 'm4',
        message: { role: 'assistant', model: 'model-d', usage: { input: 8, output: 8 } },
      },
    ]);

    const result = await piUsageSource.parse(fileOf(file), options(dir));

    expect(result.slices.map((slice) => [slice.model, slice.day, slice.inputTokens])).toEqual([
      ['model-a', expectedDay(new Date(morning)), 1],
      ['model-b', expectedDay(new Date(late)), 2],
    ]);
  });

  it('ignores a half-written last line without throwing', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'session.jsonl');
    const complete = JSON.stringify(
      assistantLine('2026-12-14T11:15:00.000Z', { input: 7, output: 3 }, MODEL),
    );
    writeFileSync(file, `${complete}\n{"type":"message","message":{"usage":{"input":`, 'utf8');

    const result = await piUsageSource.parse(fileOf(file), options(dir));

    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]?.inputTokens).toBe(7);
    expect(result.slices[0]?.outputTokens).toBe(3);
  });

  it('returns no slices when the file does not exist', async () => {
    const dir = tempDir();
    const missing = path.join(dir, 'missing.jsonl');

    await expect(piUsageSource.parse(fileOf(missing), options(dir))).resolves.toEqual({
      slices: [],
    });
  });
});

describe('piUsageSource.discover', () => {
  it('honours PI_CODING_AGENT_SESSION_DIR, filters and sorts newest first', async () => {
    const home = tempDir();
    const root = path.join(home, 'custom-sessions');
    const older = writeLines(path.join(root, 'project-a'), 'older.jsonl', []);
    const newer = writeLines(path.join(root, 'project-b'), 'newer.jsonl', []);
    mkdirSync(path.join(root, 'project-c'), { recursive: true });
    writeFileSync(path.join(root, 'project-c', 'notes.txt'), 'not a session', 'utf8');
    utimesSync(older, new Date('2026-12-13T10:00:00.000Z'), new Date('2026-12-13T10:00:00.000Z'));
    utimesSync(newer, new Date('2026-12-14T10:00:00.000Z'), new Date('2026-12-14T10:00:00.000Z'));

    const files = await piUsageSource.discover(
      options(home, { PI_CODING_AGENT_SESSION_DIR: root }),
    );

    expect(files.map((file) => file.path)).toEqual([newer, older]);
    expect(files.map((file) => file.mtimeMs)).toEqual([
      new Date('2026-12-14T10:00:00.000Z').getTime(),
      new Date('2026-12-13T10:00:00.000Z').getTime(),
    ]);
    expect(files[0]?.size).toBeGreaterThan(0);
  });

  it('falls back to <homeDir>/.pi/agent/sessions and tolerates a missing root', async () => {
    const home = tempDir();
    const root = path.join(home, '.pi', 'agent', 'sessions');
    const file = writeLines(root, 'session.jsonl', []);

    await expect(piUsageSource.discover(options(home))).resolves.toMatchObject([{ path: file }]);

    const emptyHome = tempDir();
    await expect(piUsageSource.discover(options(emptyHome))).resolves.toEqual([]);
  });
});
