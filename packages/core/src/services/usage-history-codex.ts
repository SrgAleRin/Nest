import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import type {
  UsageFileUsage,
  UsageSlice,
  UsageSource,
  UsageSourceFile,
  UsageSourceOptions,
} from './usage-history-types.js';
import { asRecord, num, text } from './usage-net.js';

/** Deep enough for `sessions/YYYY/MM/DD/rollout-*.jsonl` and a bit more. */
const MAX_DEPTH = 5;
/** A rollout nobody is reading anymore still should not be slurped into memory. */
const MAX_FILE_BYTES = 128 * 1024 * 1024;
/** The index keeps 100 days; two more cover local timezone and clock skew. */
const RETENTION_MARGIN_DAYS = 102;
const YEAR_DIR = /^\d{4}$/;
const MONTH_OR_DAY_DIR = /^\d{2}$/;

interface Totals {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

function localDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function resolveSessionsRoot(options: UsageSourceOptions): string {
  const configured = text(options.env.CODEX_HOME);
  const codexDir =
    configured && path.isAbsolute(configured) ? configured : path.join(options.homeDir, '.codex');
  return path.join(codexDir, 'sessions');
}

function isRolloutFile(name: string): boolean {
  return name.startsWith('rollout-') && name.endsWith('.jsonl');
}

/** Date parts of the `YYYY/MM/DD` chain walked so far. */
interface DateCursor {
  year?: number;
  month?: number;
}

/**
 * Whether a `YYYY/MM/DD` directory lies entirely before `cutoffMs`, skipping
 * its `readdir` altogether. Non-date directories are always walked.
 */
function pruneDirectory(
  name: string,
  depth: number,
  cursor: DateCursor,
  cutoffMs: number,
): { skip: boolean; next: DateCursor } {
  if (depth === 0 && YEAR_DIR.test(name)) {
    const year = Number(name);
    return { skip: Date.UTC(year + 1, 0, 1) <= cutoffMs, next: { year } };
  }
  if (depth === 1 && cursor.year !== undefined && MONTH_OR_DAY_DIR.test(name)) {
    const month = Number(name);
    if (month >= 1 && month <= 12) {
      return {
        skip: Date.UTC(cursor.year, month, 1) <= cutoffMs,
        next: { year: cursor.year, month },
      };
    }
  }
  if (depth === 2 && cursor.year !== undefined && cursor.month !== undefined) {
    if (MONTH_OR_DAY_DIR.test(name)) {
      const day = Number(name);
      if (day >= 1 && day <= 31) {
        return {
          skip: Date.UTC(cursor.year, cursor.month - 1, day + 1) <= cutoffMs,
          next: { year: cursor.year, month: cursor.month },
        };
      }
    }
  }
  return { skip: false, next: {} };
}

async function collect(
  directory: string,
  depth: number,
  files: UsageSourceFile[],
  cutoffMs: number,
  cursor: DateCursor = {},
): Promise<void> {
  if (depth > MAX_DEPTH) return;
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const branch = pruneDirectory(entry.name, depth, cursor, cutoffMs);
      if (!branch.skip) await collect(entryPath, depth + 1, files, cutoffMs, branch.next);
      continue;
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!isRolloutFile(entry.name)) continue;
    try {
      const stats = await stat(entryPath);
      if (!stats.isFile() || stats.size > MAX_FILE_BYTES) continue;
      files.push({ path: entryPath, size: stats.size, mtimeMs: stats.mtimeMs });
    } catch {
      continue;
    }
  }
}

async function discover(options: UsageSourceOptions): Promise<UsageSourceFile[]> {
  try {
    const files: UsageSourceFile[] = [];
    const cutoffMs = options.now().getTime() - RETENTION_MARGIN_DAYS * 86_400_000;
    await collect(resolveSessionsRoot(options), 0, files, cutoffMs);
    files.sort((left, right) => right.mtimeMs - left.mtimeMs);
    return files;
  } catch {
    return [];
  }
}

function sliceFor(slices: Map<string, UsageSlice>, day: string, model: string): UsageSlice {
  const key = `${day}\u0000${model}`;
  const existing = slices.get(key);
  if (existing) return existing;
  const created: UsageSlice = {
    day,
    model,
    project: '',
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
  slices.set(key, created);
  return created;
}

function wholeNumber(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

function readsInterestingLine(line: string): boolean {
  return (
    line.includes('token_count') ||
    line.includes('turn_context') ||
    line.includes('session_meta') ||
    line.includes('token_usage_record')
  );
}

async function parse(file: UsageSourceFile): Promise<UsageFileUsage> {
  let project = '';
  let model = '';
  let prev: Totals | null = null;
  const slices = new Map<string, UsageSlice>();
  const input = createReadStream(file.path, { encoding: 'utf8' });

  try {
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!readsInterestingLine(line)) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // A rollout being written ends in a half line.
        continue;
      }
      const record = asRecord(parsed);
      if (!record) continue;
      const payload = asRecord(record.payload);

      if (record.type === 'session_meta') {
        if (!project) project = text(payload?.cwd) ?? '';
        continue;
      }
      if (record.type === 'turn_context' || record.type === 'token_usage_record') {
        model = text(payload?.model) ?? model;
        continue;
      }
      if (record.type !== 'event_msg' || payload?.type !== 'token_count') continue;

      const info = asRecord(payload.info);
      const total = info ? asRecord(info.total_token_usage) : null;
      if (!total) continue;

      if (typeof record.timestamp !== 'string') continue;
      const at = new Date(record.timestamp);
      if (Number.isNaN(at.getTime())) continue;

      const cur: Totals = {
        input: num(total.input_tokens) ?? 0,
        cached: num(total.cached_input_tokens) ?? 0,
        cacheWrite: num(total.cache_write_input_tokens) ?? 0,
        output: num(total.output_tokens) ?? 0,
        reasoning: num(total.reasoning_output_tokens) ?? 0,
      };
      if (
        !Number.isFinite(cur.input) ||
        !Number.isFinite(cur.cached) ||
        !Number.isFinite(cur.cacheWrite) ||
        !Number.isFinite(cur.output) ||
        !Number.isFinite(cur.reasoning)
      ) {
        continue;
      }

      // A lower total means the session counter restarted: count it as fresh use.
      const reset =
        prev !== null &&
        (cur.input < prev.input || cur.cached < prev.cached || cur.output < prev.output);
      let delta: Totals = cur;
      if (prev && !reset) {
        delta = {
          input: cur.input - prev.input,
          cached: cur.cached - prev.cached,
          cacheWrite: cur.cacheWrite - prev.cacheWrite,
          output: cur.output - prev.output,
          reasoning: cur.reasoning - prev.reasoning,
        };
      }
      prev = cur;

      const slice = sliceFor(slices, localDay(at), model);
      // Codex counts cached input inside `input_tokens`.
      slice.inputTokens += wholeNumber(Math.max(0, delta.input - delta.cached));
      slice.cachedInputTokens += wholeNumber(delta.cached);
      slice.cacheWriteTokens += wholeNumber(delta.cacheWrite);
      slice.outputTokens += wholeNumber(delta.output);
      slice.reasoningTokens += wholeNumber(delta.reasoning);
    }
  } catch {
    return { slices: [] };
  } finally {
    input.destroy();
  }

  for (const slice of slices.values()) slice.project = project;
  const result = [...slices.values()].sort(
    (left, right) => left.day.localeCompare(right.day) || left.model.localeCompare(right.model),
  );
  return { slices: result };
}

export const codexUsageSource: UsageSource = { id: 'codex', discover, parse };
