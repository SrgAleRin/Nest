import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { git, gitOrNull } from './exec.js';

const LOCAL_GIT_TIMEOUT = { timeout: 5_000 };
const VALIDATION_BATCH_SIZE = 4;

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function checkoutMetadata(
  checkout: string,
): Promise<{ commonDir: string; gitDir: string } | null> {
  const metadata = await gitOrNull(
    checkout,
    ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir'],
    LOCAL_GIT_TIMEOUT,
  );
  const [topLevel, commonPath, gitPath] = metadata?.split(/\r?\n/) ?? [];
  if (!topLevel || !commonPath || !gitPath) return null;
  const [top, commonDir, gitDir] = await Promise.all(
    [topLevel, commonPath, gitPath].map((entry) => realpath(entry).catch(() => null)),
  );
  if (!top || !commonDir || !gitDir || path.relative(checkout, top) !== '') return null;
  return { commonDir, gitDir };
}

/** Unregistered, live linked checkouts confirmed by both Git metadata sources. */
export async function listLinkedWorktrees(
  repo: string,
  knownPaths: readonly string[] = [],
): Promise<{ path: string; branch: string }[]> {
  const main = await realpath(repo);
  const { stdout } = await git(main, ['worktree', 'list', '--porcelain', '-z'], LOCAL_GIT_TIMEOUT);
  const mainKey = pathKey(main);
  const known = new Set(knownPaths.map(pathKey));
  const pending = stdout.split('\0\0').flatMap((record) => {
    const [location, ...fields] = record.split('\0');
    if (!location?.startsWith('worktree ')) return [];
    if (fields.some((field) => field === 'bare' || /^prunable(?: |$)/.test(field))) return [];
    const registered = location.slice('worktree '.length);
    if (!path.isAbsolute(registered)) return [];
    const key = pathKey(registered);
    if (key === mainKey || known.has(key)) return [];
    const branch = fields.find((field) => field.startsWith('branch refs/heads/'));
    return [{ registered, branch: branch?.slice('branch refs/heads/'.length) ?? 'HEAD' }];
  });
  if (!pending.length) return [];

  const metadata = await checkoutMetadata(main);
  if (!metadata || path.relative(metadata.commonDir, metadata.gitDir) !== '') return [];

  // Older task paths may use aliases. Resolve them only when Git lists an
  // unfamiliar path, so the no-change case needs just the worktree listing.
  for (const knownPath of knownPaths) {
    const resolved = await realpath(knownPath).catch(() => null);
    if (resolved) known.add(pathKey(resolved));
  }
  const validate = async ({ registered, branch }: (typeof pending)[number]) => {
    const workspace = await realpath(registered).catch(() => null);
    if (!workspace || pathKey(workspace) === mainKey || known.has(pathKey(workspace))) return null;
    const marker = await lstat(path.join(workspace, '.git')).catch(() => null);
    if (!marker?.isFile()) return null;
    const linked = await checkoutMetadata(workspace);
    if (
      !linked ||
      path.relative(metadata.commonDir, linked.commonDir) !== '' ||
      path.relative(linked.commonDir, linked.gitDir) === ''
    )
      return null;
    return { path: workspace, branch };
  };

  const result: { path: string; branch: string }[] = [];
  for (let index = 0; index < pending.length; index += VALIDATION_BATCH_SIZE) {
    const batch = await Promise.all(
      pending.slice(index, index + VALIDATION_BATCH_SIZE).map(validate),
    );
    for (const worktree of batch) {
      if (!worktree) continue;
      const key = pathKey(worktree.path);
      if (known.has(key)) continue;
      known.add(key);
      result.push(worktree);
    }
  }
  return result;
}
