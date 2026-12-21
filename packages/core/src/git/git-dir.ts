import { lstat, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { gitReadOrNull } from './exec.js';

/**
 * The git dir of `cwd`, resolved without a child process where possible.
 *
 * A normal checkout has a `.git` directory; a linked worktree has a `.git` file
 * holding `gitdir: <path>`. Reading that file is what git does itself, and it
 * costs no child process, which matters because every conflict read, save and
 * stage asks for the state of the operation. Only when `.git` is absent or
 * unparseable (a subdirectory of the workspace, or a `GIT_DIR` override) does
 * git get asked for the answer.
 *
 * For a linked worktree the answer is that worktree's own metadata directory,
 * so `index`, `HEAD` and their locks are the ones of this workspace alone.
 */
export async function resolveGitDirFast(cwd: string): Promise<string | null> {
  const dotGit = path.join(cwd, '.git');
  try {
    const link = await lstat(dotGit);
    if (link.isDirectory()) return dotGit;
    if (link.isFile()) {
      const content = await readFile(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      const target = match?.[1]?.trim();
      if (target) {
        const dir = path.resolve(cwd, target);
        const exists = await stat(dir).then(
          (info) => info.isDirectory(),
          () => false,
        );
        if (exists) return dir;
      }
    }
  } catch {
    // Missing `.git`: fall through to git, which also knows about `GIT_DIR`.
  }
  const raw = await gitReadOrNull(cwd, ['rev-parse', '--absolute-git-dir']);
  const dir = raw?.trim();
  return dir ? path.resolve(cwd, dir) : null;
}
