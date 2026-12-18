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

/** Session stores keep one project directory per cwd; three levels is plenty. */
const MAX_DEPTH = 3;

/** A session file above this size is not worth the parse time. */
const MAX_FILE_BYTES = 128 * 1024 * 1024;

function sessionRoot(options: UsageSourceOptions): string {
  return (
    options.env.PI_CODING_AGENT_SESSION_DIR ||
    path.join(
      options.env.PI_CODING_AGENT_DIR || path.join(options.homeDir, '.pi', 'agent'),
      'sessions',
    )
  );
}

async function collect(dir: string, depth: number, files: UsageSourceFile[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < MAX_DEPTH) await collect(full, depth + 1, files);
      continue;
    }
    if (!entry.name.endsWith('.jsonl')) continue;
    try {
      const info = await stat(full);
      if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
      files.push({ path: full, size: info.size, mtimeMs: info.mtimeMs });
    } catch {
      // Unreadable file: skip it, never fail discovery.
    }
  }
}

async function discover(options: UsageSourceOptions): Promise<UsageSourceFile[]> {
  const files: UsageSourceFile[] = [];
  try {
    await collect(sessionRoot(options), 0, files);
  } catch {
    return [];
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function localDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function compareSlices(a: UsageSlice, b: UsageSlice): number {
  if (a.day !== b.day) return a.day < b.day ? -1 : 1;
  if (a.model !== b.model) return a.model < b.model ? -1 : 1;
  if (a.project !== b.project) return a.project < b.project ? -1 : 1;
  return 0;
}

/**
 * No de-duplication: the same response id in two session files is counted twice
 * (about 0.02 % of tokens on the reference machine).
 */
async function parse(file: UsageSourceFile, _options: UsageSourceOptions): Promise<UsageFileUsage> {
  const slices = new Map<string, UsageSlice>();
  let project = '';
  try {
    const input = createReadStream(file.path, { encoding: 'utf8' });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.includes('"usage"') && !line.includes('"session"')) continue;
      let record: Record<string, unknown> | null;
      try {
        record = asRecord(JSON.parse(line));
      } catch {
        continue;
      }
      if (!record) continue;

      if (record.type === 'session') {
        if (!project) project = text(record.cwd) ?? '';
        continue;
      }
      if (record.type !== 'message') continue;

      const message = asRecord(record.message);
      if (!message || message.role !== 'assistant') continue;
      const usage = asRecord(message.usage);
      if (!usage) continue;

      const inputTokens = num(usage.input);
      const outputTokens = num(usage.output);
      if (inputTokens === null && outputTokens === null) continue;
      const cacheRead = num(usage.cacheRead) ?? 0;
      const cacheWrite = num(usage.cacheWrite) ?? 0;
      const reasoning = num(usage.reasoning) ?? 0;

      const stamp = typeof record.timestamp === 'string' ? record.timestamp : message.timestamp;
      const at = typeof stamp === 'string' ? new Date(stamp) : null;
      if (!at || Number.isNaN(at.getTime())) continue;

      const day = localDay(at);
      const model = text(message.model) ?? '';
      const key = `${day}\u0000${model}\u0000${project}`;
      let slice = slices.get(key);
      if (!slice) {
        slice = {
          day,
          model,
          project,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        };
        slices.set(key, slice);
      }
      // pi reports input without the cached tokens:
      // totalTokens = input + output + cacheRead + cacheWrite.
      slice.inputTokens += inputTokens ?? 0;
      slice.cachedInputTokens += cacheRead;
      slice.cacheWriteTokens += cacheWrite;
      slice.outputTokens += outputTokens ?? 0;
      slice.reasoningTokens += reasoning;
    }
  } catch {
    return { slices: [] };
  }
  return { slices: [...slices.values()].sort(compareSlices) };
}

export const piUsageSource: UsageSource = { id: 'pi', discover, parse };
