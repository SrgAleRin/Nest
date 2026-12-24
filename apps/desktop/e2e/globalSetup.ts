import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { newestSourceMtime } from './freshness';

const appDir = path.resolve(__dirname, '..');
const bundle = path.join(appDir, 'out', 'main', 'index.js');

/**
 * Rebuilds the dev bundle when a source file is newer than it, so a direct
 * `playwright test` run never tests an old build. `pnpm test:e2e` and
 * `pnpm test:e2e:dev` build first, so for them this is a no-op.
 */
export default function globalSetup(): void {
  const built = statSync(bundle, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (built >= newestSourceMtime(appDir)) return;
  console.log('[e2e] the sources are newer than out/: running pnpm build');
  // `pnpm` is a `.cmd` shim on Windows, which `execFileSync` refuses to spawn
  // without a shell. The only argument is the constant script name `build`, so
  // nothing variable ever reaches the shell.
  execFileSync('pnpm', ['build'], { cwd: appDir, stdio: 'inherit', shell: true });
}
