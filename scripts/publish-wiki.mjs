#!/usr/bin/env node
/**
 * Publishes docs/wiki to the GitHub Wiki repository of this project.
 *
 * GitHub stores a wiki in `https://github.com/<owner>/<repo>.wiki.git`, a
 * separate repository that exists only after the wiki has one page. The script
 * therefore stops with instructions when the clone fails, instead of leaving a
 * half-pushed wiki behind.
 *
 * Pages keep their file names (they become URLs), images keep their paths, and
 * `Home.md` is the landing page. `Home.ru.md` and `README.md` of the source
 * folder are not published: the first is an alternative all-Russian home page
 * and the second describes the source folder itself.
 *
 * Usage:
 *   node scripts/publish-wiki.mjs            # publish
 *   node scripts/publish-wiki.mjs --dry-run  # build the copy, skip the push
 */

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const source = path.join(root, 'docs', 'wiki');
const dryRun = process.argv.includes('--dry-run');

/** The wiki repository of the origin remote, derived from the git config. */
function wikiRemote() {
  const origin = execFileSync('git', ['remote', 'get-url', 'origin'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  const match = /github\.com[:/](?<owner>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?$/.exec(origin);
  if (!match?.groups) throw new Error(`cannot derive a GitHub repository from ${origin}`);
  return `https://github.com/${match.groups.owner}/${match.groups.repo}.wiki.git`;
}

const SKIP = new Set(['README.md', 'Home.ru.md']);

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const remote = wikiRemote();
const work = mkdtempSync(path.join(os.tmpdir(), 'nest-wiki-'));

try {
  try {
    git(['clone', '--depth', '1', remote, work], root);
  } catch (error) {
    const detail = (error.stderr ?? error.message).toString().trim();
    process.stderr.write(
      `Could not clone ${remote}:\n${detail}\n\n` +
        'GitHub creates the wiki repository with its first page:\n' +
        '  1. open https://github.com/SrgAleRin/Nest/wiki/_new\n' +
        '  2. create any placeholder page\n' +
        '  3. run pnpm wiki:publish again\n',
    );
    process.exitCode = 1;
    process.exit();
  }

  // The clone is the only thing a second run must not fight with: the wiki is
  // authored here, so its content is replaced wholesale.
  for (const entry of readdirSync(work)) {
    if (entry === '.git') continue;
    rmSync(path.join(work, entry), { recursive: true, force: true });
  }

  for (const entry of readdirSync(source)) {
    if (SKIP.has(entry)) continue;
    cpSync(path.join(source, entry), path.join(work, entry), { recursive: true });
  }

  git(['add', '--all'], work);
  const status = git(['status', '--porcelain'], work).trim();
  if (!status) {
    process.stdout.write('The wiki is already up to date.\n');
    process.exit();
  }

  const pages = status.split('\n').length;
  git(
    [
      '-c',
      'user.name=Nest',
      '-c',
      'user.email=nest@example.com',
      'commit',
      '-m',
      'docs(wiki): publish the user guide',
    ],
    work,
  );
  process.stdout.write(`Prepared ${pages} changed paths from docs/wiki\n`);

  if (dryRun) {
    process.stdout.write(`Dry run: the copy is in ${work}, nothing was pushed.\n`);
    process.exit();
  }

  // GitHub names the default branch of a wiki `master`, not `main`.
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], work).trim();
  git(['push', 'origin', `HEAD:${branch}`], work);
  process.stdout.write(`Published to ${remote} (${branch}).\n`);
  if (existsSync(path.join(work, '.git'))) rmSync(work, { recursive: true, force: true });
} catch (error) {
  process.stderr.write(`${error.stderr?.toString() ?? error.message}\n`);
  process.exitCode = 1;
}
