import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codexUsageSource } from './usage-history-codex.js';
import type { UsageSourceFile, UsageSourceOptions } from './usage-history-types.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTemp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nest-usage-codex-'));
  tempDirs.push(dir);
  return dir;
}

function localDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

interface Totals {
  input: number;
  cached?: number;
  cacheWrite?: number;
  output: number;
  reasoning?: number;
}

function tokenEvent(timestamp: string, totals: Totals, last?: Totals): string {
  const lastUsage = last ?? totals;
  return JSON.stringify({
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: totals.input,
          cached_input_tokens: totals.cached ?? 0,
          cache_write_input_tokens: totals.cacheWrite ?? 0,
          output_tokens: totals.output,
          reasoning_output_tokens: totals.reasoning ?? 0,
          total_tokens: totals.input + totals.output,
        },
        last_token_usage: {
          input_tokens: lastUsage.input,
          cached_input_tokens: lastUsage.cached ?? 0,
          output_tokens: lastUsage.output,
          total_tokens: lastUsage.input + lastUsage.output,
        },
        model_context_window: 272000,
      },
    },
  });
}

function turnContext(model: string): string {
  return JSON.stringify({ type: 'turn_context', payload: { model } });
}

function sessionMeta(cwd: string): string {
  return JSON.stringify({ type: 'session_meta', payload: { cwd } });
}

function writeLines(filePath: string, lines: string[], mtime?: Date): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
  if (mtime) utimesSync(filePath, mtime, mtime);
}

function optionsFor(homeDir: string, env: NodeJS.ProcessEnv = {}): UsageSourceOptions {
  return { homeDir, env, now: () => new Date(2026, 11, 5, 12, 0, 0) };
}

function fileAt(filePath: string): UsageSourceFile {
  return { path: filePath, size: 0, mtimeMs: 0 };
}

const TS_A = '2026-12-01T10:00:00.000Z';
const TS_B = '2026-12-01T23:30:00.000Z';

describe('codexUsageSource', () => {
  it('adds nothing for repeated cumulative totals and sums the last ones', async () => {
    const dir = makeTemp();
    const file = path.join(dir, 'rollout-1.jsonl');
    writeLines(file, [
      tokenEvent(TS_A, { input: 1000, cached: 600, output: 100 }),
      tokenEvent(TS_A, { input: 1000, cached: 600, output: 100 }),
      tokenEvent(TS_A, { input: 2500, cached: 1600, output: 300 }),
    ]);

    const usage = await codexUsageSource.parse(fileAt(file), optionsFor(dir));

    expect(usage.slices).toHaveLength(1);
    expect(usage.slices[0]).toMatchObject({
      day: localDay(new Date(TS_A)),
      model: '',
      project: '',
      inputTokens: 900,
      cachedInputTokens: 1600,
      cacheWriteTokens: 0,
      outputTokens: 300,
    });
  });

  it('ignores last_token_usage when total_token_usage is unchanged', async () => {
    const dir = makeTemp();
    const file = path.join(dir, 'rollout-1.jsonl');
    writeLines(file, [
      tokenEvent(TS_A, { input: 1000, cached: 600, output: 100 }),
      tokenEvent(
        TS_A,
        { input: 1000, cached: 600, output: 100 },
        {
          input: 999_999,
          cached: 50_000,
          output: 88_888,
        },
      ),
    ]);

    const usage = await codexUsageSource.parse(fileAt(file), optionsFor(dir));

    expect(usage.slices).toHaveLength(1);
    expect(usage.slices[0]).toMatchObject({
      inputTokens: 400,
      cachedInputTokens: 600,
      outputTokens: 100,
    });
  });

  it('splits usage across local midnight when the two events fall on different days', async () => {
    const dir = makeTemp();
    const file = path.join(dir, 'rollout-1.jsonl');
    writeLines(file, [
      tokenEvent(TS_A, { input: 1000, cached: 600, output: 100 }),
      tokenEvent(TS_B, { input: 2500, cached: 1600, output: 300 }),
    ]);

    const usage = await codexUsageSource.parse(fileAt(file), optionsFor(dir));

    const dayA = localDay(new Date(TS_A));
    const dayB = localDay(new Date(TS_B));
    if (dayA === dayB) {
      expect(usage.slices).toHaveLength(1);
      expect(usage.slices[0]).toMatchObject({
        day: dayA,
        inputTokens: 900,
        cachedInputTokens: 1600,
        outputTokens: 300,
      });
      return;
    }
    expect(usage.slices.map((slice) => slice.day)).toEqual([dayA, dayB].sort());
    const first = usage.slices.find((slice) => slice.day === dayA);
    const second = usage.slices.find((slice) => slice.day === dayB);
    expect(first).toMatchObject({ inputTokens: 400, cachedInputTokens: 600, outputTokens: 100 });
    expect(second).toMatchObject({ inputTokens: 500, cachedInputTokens: 1000, outputTokens: 200 });
  });

  it('splits usage by the model from turn_context on the same day', async () => {
    const dir = makeTemp();
    const file = path.join(dir, 'rollout-1.jsonl');
    writeLines(file, [
      turnContext('gpt-5-codex'),
      tokenEvent(TS_A, { input: 1000, cached: 600, output: 100 }),
      turnContext('gpt-5-mini'),
      tokenEvent(TS_A, { input: 2500, cached: 1600, output: 300 }),
    ]);

    const usage = await codexUsageSource.parse(fileAt(file), optionsFor(dir));

    expect(usage.slices).toHaveLength(2);
    expect(usage.slices.map((slice) => slice.model)).toEqual(['gpt-5-codex', 'gpt-5-mini']);
    expect(usage.slices[0]).toMatchObject({
      day: localDay(new Date(TS_A)),
      inputTokens: 400,
      cachedInputTokens: 600,
      outputTokens: 100,
    });
    expect(usage.slices[1]).toMatchObject({
      day: localDay(new Date(TS_A)),
      inputTokens: 500,
      cachedInputTokens: 1000,
      outputTokens: 200,
    });
  });

  it('returns no slices for a session_meta only file and carries the project', async () => {
    const dir = makeTemp();
    const execFile = path.join(dir, 'rollout-exec.jsonl');
    writeLines(execFile, [sessionMeta('/home/user/project')]);

    const execUsage = await codexUsageSource.parse(fileAt(execFile), optionsFor(dir));
    expect(execUsage).toEqual({ slices: [] });

    const fullFile = path.join(dir, 'rollout-full.jsonl');
    writeLines(fullFile, [
      sessionMeta('/home/user/project'),
      tokenEvent(TS_A, { input: 1000, cached: 600, output: 100 }),
    ]);
    const fullUsage = await codexUsageSource.parse(fileAt(fullFile), optionsFor(dir));
    expect(fullUsage.slices).toHaveLength(1);
    expect(fullUsage.slices[0]?.project).toBe('/home/user/project');
  });

  it('discovers rollout files under an absolute CODEX_HOME, newest first', async () => {
    const home = makeTemp();
    const codexHome = makeTemp();
    const sessions = path.join(codexHome, 'sessions', '2026', '12', '01');
    const older = path.join(sessions, 'rollout-old.jsonl');
    const newer = path.join(sessions, 'rollout-new.jsonl');
    writeLines(older, [sessionMeta('/p')], new Date(2026, 11, 1, 10, 0, 0));
    writeLines(newer, [sessionMeta('/p')], new Date(2026, 11, 1, 11, 0, 0));
    writeLines(path.join(sessions, 'notes.jsonl'), [sessionMeta('/p')]);
    writeLines(path.join(sessions, 'rollout-bad.txt'), [sessionMeta('/p')]);

    const found = await codexUsageSource.discover(optionsFor(home, { CODEX_HOME: codexHome }));

    expect(found.map((file) => path.basename(file.path))).toEqual([
      'rollout-new.jsonl',
      'rollout-old.jsonl',
    ]);
    expect(found[0]?.size).toBeGreaterThan(0);
    expect(found[0]?.mtimeMs).toBeGreaterThan(found[1]?.mtimeMs ?? 0);
  });

  it('skips YYYY/MM/DD directories older than the retention cutoff', async () => {
    const home = makeTemp();
    const codexHome = makeTemp();
    const sessions = path.join(codexHome, 'sessions');
    // `optionsFor` pins now to 2026-12-05 local, so the cutoff is ~2026-08-25.
    writeLines(path.join(sessions, '2025', '01', '15', 'rollout-old-year.jsonl'), [
      sessionMeta('/p'),
    ]);
    writeLines(path.join(sessions, '2026', '05', '20', 'rollout-old-month.jsonl'), [
      sessionMeta('/p'),
    ]);
    writeLines(path.join(sessions, '2026', '08', '20', 'rollout-old-day.jsonl'), [
      sessionMeta('/p'),
    ]);
    writeLines(path.join(sessions, '2026', '08', '28', 'rollout-recent-day.jsonl'), [
      sessionMeta('/p'),
    ]);
    writeLines(path.join(sessions, '2026', '12', '01', 'rollout-recent.jsonl'), [
      sessionMeta('/p'),
    ]);
    writeLines(
      path.join(sessions, 'rollout-flat.jsonl'),
      [sessionMeta('/p')],
      new Date(2020, 0, 1),
    );

    const found = await codexUsageSource.discover(optionsFor(home, { CODEX_HOME: codexHome }));

    expect(found.map((file) => path.basename(file.path)).sort()).toEqual([
      'rollout-flat.jsonl',
      'rollout-recent-day.jsonl',
      'rollout-recent.jsonl',
    ]);
  });

  it('returns an empty list when the sessions root does not exist', async () => {
    const home = makeTemp();
    const found = await codexUsageSource.discover(optionsFor(home));
    expect(found).toEqual([]);
  });

  it('ignores a half-written last line', async () => {
    const dir = makeTemp();
    const file = path.join(dir, 'rollout-1.jsonl');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${tokenEvent(TS_A, { input: 1000, cached: 600, output: 100 })}\n{"timestamp":"2026-12-01T10:01:00.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usa`,
      'utf8',
    );

    const usage = await codexUsageSource.parse(fileAt(file), optionsFor(dir));

    expect(usage.slices).toHaveLength(1);
    expect(usage.slices[0]).toMatchObject({
      inputTokens: 400,
      cachedInputTokens: 600,
      outputTokens: 100,
    });
  });

  it('returns no slices for a missing file without throwing', async () => {
    const dir = makeTemp();
    const missing = path.join(dir, 'rollout-missing.jsonl');
    const usage = await codexUsageSource.parse(fileAt(missing), optionsFor(dir));
    expect(usage).toEqual({ slices: [] });
  });

  it('counts a counter reset as fresh usage', async () => {
    const dir = makeTemp();
    const file = path.join(dir, 'rollout-1.jsonl');
    writeLines(file, [
      tokenEvent(TS_A, { input: 1000, cached: 600, output: 100 }),
      tokenEvent(TS_A, { input: 200, cached: 100, output: 50 }),
    ]);

    const usage = await codexUsageSource.parse(fileAt(file), optionsFor(dir));

    expect(usage.slices).toHaveLength(1);
    expect(usage.slices[0]).toMatchObject({
      inputTokens: 500,
      cachedInputTokens: 700,
      cacheWriteTokens: 0,
      outputTokens: 150,
    });
  });
});
