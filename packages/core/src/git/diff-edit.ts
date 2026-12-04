import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { decodeUtf8Normalized, encodeWithBomAndEol, MAX_DIFF_EDIT_BYTES } from '@nest/shared';
import { writeFileAtomically } from '../atomic-file.js';
import { NestError } from '../errors.js';
import { resolveInsideWorkspace } from '../paths.js';

export async function readDiffEditFile(cwd: string, filePath: string) {
  const target = await resolveInsideWorkspace(cwd, filePath);
  const info = await lstat(path.resolve(cwd, filePath)).catch(() => null);
  if (!info?.isFile()) {
    throw new NestError('diff_edit_unsupported', 'Only existing regular files can be edited.');
  }
  if (info.size > MAX_DIFF_EDIT_BYTES) throw tooLarge();
  const handle = await open(target, 'r');
  let bytes: Buffer;
  try {
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== info.size) throw staleEdit();
    bytes = buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
  if (bytes.includes(0)) throw unsupportedText();
  const decoded = (() => {
    try {
      return decodeUtf8Normalized(bytes);
    } catch {
      throw unsupportedText();
    }
  })();
  const { text, hasBom, eol } = decoded;
  // Reject encodings or mixed line endings that would change untouched lines.
  if (!bytes.equals(encodeWithBomAndEol(text, hasBom, eol))) throw unsupportedText();
  return {
    target,
    mode: info.mode & 0o777,
    hasBom,
    eol,
    text,
    fileHash: createHash('sha256').update(bytes).digest('hex'),
  };
}

export async function saveDiffEditFile(
  cwd: string,
  filePath: string,
  expectedHash: string,
  text: string,
): Promise<void> {
  const current = await readDiffEditFile(cwd, filePath);
  if (current.fileHash !== expectedHash) throw staleEdit();
  if (text === current.text) return;
  if (text.includes('\0') || /[\uD800-\uDFFF]/u.test(text)) throw unsupportedText();
  const bytes = encodeWithBomAndEol(text, current.hasBom, current.eol);
  if (bytes.length > MAX_DIFF_EDIT_BYTES) throw tooLarge();
  try {
    await writeFileAtomically(current.target, bytes, current.mode, async () => {
      const latest = await readDiffEditFile(cwd, filePath).catch(() => null);
      if (
        latest?.fileHash !== expectedHash ||
        latest.target !== current.target ||
        latest.mode !== current.mode
      ) {
        throw staleEdit();
      }
    });
  } catch (error) {
    if (error instanceof NestError) throw error;
    throw new NestError('diff_edit_write_failed', `Could not save ${filePath}.`);
  }
}

function staleEdit(): NestError {
  return new NestError('diff_edit_stale', 'The file changed on disk. Your draft was not saved.');
}

function tooLarge(): NestError {
  return new NestError('diff_edit_too_large', 'The diff editor supports files up to 512 KiB.');
}

function unsupportedText(): NestError {
  return new NestError(
    'diff_edit_unsupported',
    'Only UTF-8 text files with consistent line endings can be edited.',
  );
}
