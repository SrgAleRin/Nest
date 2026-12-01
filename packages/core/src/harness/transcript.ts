import { open } from 'node:fs/promises';
import type { HarnessId } from '@nest/shared';

const MAX_BYTES = 512 * 1024;
const MAX_CONTEXT = 24_000;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function plainText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .map(record)
    .filter((part) => ['text', 'input_text', 'output_text'].includes(String(part.type)))
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('\n');
}

export function transcriptTurn(
  harnessId: HarnessId,
  line: string,
): { role: string; text: string } | null {
  let entry: Record<string, unknown>;
  try {
    entry = record(JSON.parse(line));
  } catch {
    return null;
  }
  let role: unknown;
  let content: unknown;
  if (harnessId === 'codex' && entry.type === 'response_item') {
    const payload = record(entry.payload);
    if (payload.type !== 'message') return null;
    ({ role, content } = payload);
  } else if (harnessId === 'copilot') {
    role =
      entry.type === 'user.message'
        ? 'user'
        : entry.type === 'assistant.message'
          ? 'assistant'
          : null;
    content = record(entry.data).content;
  } else if (['claude', 'pi', 'qwen'].includes(harnessId)) {
    ({ role, content } = record(entry.message));
    role ??= entry.type;
  }
  return textTurn(role, content);
}

function textTurn(role: unknown, content: unknown): { role: string; text: string } | null {
  if (role !== 'user' && role !== 'assistant') return null;
  // Do not copy terminal control sequences or tool payloads into a new CLI.
  const text = plainText(content)
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
    .trim();
  return text ? { role, text } : null;
}

export function openCodeContext(
  output: string,
  id: string,
  matchesCwd: (cwd: string) => boolean,
): string {
  const data = record(JSON.parse(output));
  const info = record(data.info);
  const cwd = info.directory ?? record(info.location).directory;
  if (
    info.id !== id ||
    typeof cwd !== 'string' ||
    !matchesCwd(cwd) ||
    !Array.isArray(data.messages)
  )
    return '';
  return formatRecentTurns(data.messages, (value) => {
    const message = record(value);
    if (message.type === 'user') return textTurn('user', message.text);
    if (message.type === 'assistant') return textTurn('assistant', message.content);
    return textTurn(record(message.info).role, message.parts);
  });
}

function formatRecentTurns<T>(
  items: T[],
  parse: (item: T) => { role: string; text: string } | null,
): string {
  const turns: string[] = [];
  let remaining = MAX_CONTEXT;
  for (let index = items.length - 1; index >= 0 && remaining > 32; index--) {
    const turn = parse(items[index]!);
    if (!turn) continue;
    const prefix = `${turn.role === 'user' ? 'User' : 'Assistant'}:\n`;
    const limit = remaining - prefix.length - 2;
    const block = `${prefix}${turn.text.length > limit ? `…${turn.text.slice(-(limit - 1))}` : turn.text}`;
    turns.push(block);
    remaining -= block.length + 2;
  }
  return turns.reverse().join('\n\n');
}

export async function conversationContext(harnessId: HarnessId, file: string): Promise<string> {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return '';
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - MAX_BYTES);
    const bytes = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
    const lines = bytes.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
    if (start > 0) lines.shift();
    return formatRecentTurns(lines, (line) => transcriptTurn(harnessId, line));
  } catch {
    return '';
  } finally {
    await handle.close().catch(() => {});
  }
}
