import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { decodeUtf8Normalized, encodeWithBomAndEol, MAX_DIFF_EDIT_BYTES } from '@nest/shared';
import { writeFileAtomically } from '../atomic-file.js';
import { NestError } from '../errors.js';
import { resolveInsideWorkspace } from '../paths.js';
import { git, gitBuffer } from './exec.js';
import { assertRef } from './refs.js';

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
): Promise<{ fileHash: string }> {
  const current = await readDiffEditFile(cwd, filePath);
  if (current.fileHash !== expectedHash) throw staleEdit();
  // Nothing changed, so the draft already matches the bytes on disk.
  if (text === current.text) return { fileHash: current.fileHash };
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
  return { fileHash: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * Baseline side of an editable diff: the index blob or a blob of the base ref.
 *
 * A path that is absent from that side (a new file, an untracked file, a base
 * ref that does not contain it) reads as an empty document instead of failing:
 * the editor then shows the whole file as one insertion.
 */
export async function readOriginalDiffEditText(
  cwd: string,
  filePath: string,
  spec: { kind: 'index' } | { kind: 'ref'; ref: string },
  oldPath?: string | null,
): Promise<string> {
  const revision = spec.kind === 'index' ? ':0' : assertRef(spec.ref, 'diff edit base ref');
  // A rename keeps its baseline at the source path; the index may still hold
  // the destination, so both candidates are tried before giving up.
  const candidates =
    spec.kind === 'index'
      ? oldPath && oldPath !== filePath
        ? [filePath, oldPath]
        : [filePath]
      : [oldPath ? oldPath : filePath];
  for (const candidate of candidates) {
    const relative = candidate.replace(/\\/g, '/');
    // The boundary check runs before git names the path in a revision.
    await resolveInsideWorkspace(cwd, relative);
    const bytes = await showBlob(cwd, `${revision}:${relative}`);
    if (bytes === null) continue;
    return decodeBaselineText(bytes);
  }
  return '';
}

/** Blob bytes of a revision path, or null when that side has no such object. */
async function showBlob(cwd: string, spec: string): Promise<Buffer | null> {
  // Existence is probed first: a failed `gitBuffer` call reports its stderr as
  // a Buffer, so the missing-object case has no NestError code to match on.
  if (!(await hasObject(cwd, spec))) return null;
  return gitBuffer(cwd, ['show', spec]);
}

/** True when `spec` names an existing object; a missing one is not an error. */
async function hasObject(cwd: string, spec: string): Promise<boolean> {
  try {
    await git(cwd, ['cat-file', '-e', spec]);
    return true;
  } catch (error) {
    if (error instanceof NestError && error.code === 'git_failed') return false;
    throw error;
  }
}

function decodeBaselineText(bytes: Buffer): string {
  if (bytes.includes(0)) throw unsupportedOriginalText();
  // The editable side is capped, so a bigger baseline would not fit the editor.
  if (bytes.length > MAX_DIFF_EDIT_BYTES) throw tooLarge();
  try {
    return decodeUtf8Normalized(bytes).text;
  } catch {
    throw unsupportedOriginalText();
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

function unsupportedOriginalText(): NestError {
  return new NestError('diff_edit_unsupported', 'Only UTF-8 text files can be edited.');
}
