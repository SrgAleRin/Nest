import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * What decides whether a build is current: the app sources, the workspace
 * packages it bundles, the bundled plugins, the files electron-builder copies
 * and the manifests. Paths are relative to `apps/desktop`.
 */
const SOURCE_ROOTS = [
  'src',
  path.join('..', '..', 'packages', 'core', 'src'),
  path.join('..', '..', 'packages', 'shared', 'src'),
  path.join('..', '..', 'packages', 'ui', 'src'),
  path.join('..', '..', 'examples', 'plugins'),
];

const SOURCE_FILES = [
  'package.json',
  'electron.vite.config.ts',
  path.join('..', '..', 'package.json'),
  path.join('..', '..', 'pnpm-lock.yaml'),
  path.join('..', '..', 'scripts', 'fake-harness.mjs'),
];

/** Directories that hold no source: build output, dependencies, reports. */
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'out',
  'release',
  'dist',
  'test-results',
  'playwright-report',
  '.git',
  '.e2e-tmp',
]);

function newestIn(directory: string, newest: number): number {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return newest;
  }
  let result = newest;
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      result = newestIn(full, result);
      continue;
    }
    const mtime = statSync(full, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (mtime > result) result = mtime;
  }
  return result;
}

/** Modification time of the newest source file, in milliseconds; 0 when none is found. */
export function newestSourceMtime(appDir: string): number {
  let newest = 0;
  for (const root of SOURCE_ROOTS) newest = newestIn(path.resolve(appDir, root), newest);
  for (const file of SOURCE_FILES) {
    const mtime = statSync(path.resolve(appDir, file), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

/** True when `binaryPath` is missing or was built before the newest source file changed. */
export function isStaleBinary(binaryPath: string, appDir: string): boolean {
  const built = statSync(binaryPath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return built < newestSourceMtime(appDir);
}

/**
 * Why the packaged specs must not run against `packagedExe`, or null when they may.
 *
 * A binary named by `NEST_E2E_EXE` is the caller's own choice and is never judged.
 * A missing or stale `release/win-unpacked` is skipped with the command that
 * rebuilds it: a packaged spec that runs against an old build reports failures
 * that belong to that build, not to the sources under test.
 */
export function packagedSkipReason(packagedExe: string, appDir: string): string | null {
  if (process.env.NEST_E2E_EXE) return null;
  if (!statSync(packagedExe, { throwIfNoEntry: false })) {
    return 'release/win-unpacked is missing: run pnpm test:e2e (it packages the app first)';
  }
  if (isStaleBinary(packagedExe, appDir)) {
    return 'release/win-unpacked is older than the sources: run pnpm test:e2e (it packages the app first)';
  }
  return null;
}
