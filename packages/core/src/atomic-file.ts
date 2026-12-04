import { randomUUID } from 'node:crypto';
import { chmod, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/** Write a complete replacement beside the target, keeping its permissions. */
export async function writeFileAtomically(
  target: string,
  bytes: Uint8Array,
  mode: number,
  beforeReplace?: () => Promise<void>,
): Promise<void> {
  const temporary = path.join(path.dirname(target), `.nest-${randomUUID()}.tmp`);
  let created = false;
  try {
    const handle = await open(temporary, 'wx', mode);
    created = true;
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    await chmod(temporary, mode);
    await beforeReplace?.();
    await rename(temporary, target);
  } finally {
    if (created) await rm(temporary, { force: true }).catch(() => undefined);
  }
}
