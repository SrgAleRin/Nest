#!/usr/bin/env node
/**
 * Language guard for the repository (see docs/language-policy.md).
 *
 * Fails when:
 *  - a commit message in the checked range contains Cyrillic characters;
 *  - a file that must stay English contains Cyrillic characters.
 *
 * Cyrillic is allowed where it is data rather than prose: the transliteration
 * table in packages/shared/src/util.ts and test fixtures with Cyrillic paths.
 * Those files are not in the English list below.
 *
 * Usage:
 *   node scripts/check-language.mjs                  # check the files only
 *   node scripts/check-language.mjs <base>..<head>    # files + that commit range
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const CYRILLIC = /[\u0400-\u04FF]/;

/**
 * The language switch label is the one Cyrillic word allowed in an English file:
 * `**English** · [Русский](README.ru.md)` and `## Русский` in a release body.
 */
const ALLOWED_WORD = 'Русский';

/** Files that must contain no Cyrillic at all. */
const ENGLISH_FILES = [
  'AGENTS.md',
  'README.md',
  'docs/README.md',
  'docs/architecture.md',
  'docs/databases.md',
  'docs/harness-compat.md',
  'docs/keyboard.md',
  'docs/language-policy.md',
  'docs/privacy.md',
  'docs/product.md',
  'docs/release.md',
  'docs/roadmap.md',
  'docs/releases/README.md',
];

const range = process.argv[2];
const failures = [];

for (const file of ENGLISH_FILES) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    failures.push(`${file}: missing, but the language policy lists it as an English document`);
    continue;
  }

  let inFence = false;
  text.split('\n').forEach((raw, index) => {
    // Fenced blocks hold examples and the Russian half of a template.
    if (raw.trimStart().startsWith('```')) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;

    const line = raw.split(ALLOWED_WORD).join('');
    if (CYRILLIC.test(line)) {
      failures.push(`${file}:${index + 1}: Cyrillic in a file that must stay English`);
    }
  });
}

if (range) {
  let log = '';
  try {
    log = execFileSync('git', ['log', '--format=%H%n%s%n%b%n---END---', range], {
      encoding: 'utf8',
    });
  } catch (error) {
    failures.push(`git log ${range} failed: ${error.message}`);
  }

  let hash = '';
  for (const chunk of log.split('---END---\n')) {
    if (!chunk.trim()) continue;
    const [sha, ...rest] = chunk.trim().split('\n');
    hash = (sha ?? '').slice(0, 7);
    for (const line of rest) {
      if (CYRILLIC.test(line)) {
        failures.push(`${hash}: Cyrillic in a commit message: "${line.trim().slice(0, 80)}"`);
      }
    }
  }
}

if (failures.length > 0) {
  console.error('Language check failed (docs/language-policy.md):\n');
  for (const failure of failures) console.error(`  ${failure}`);
  console.error(
    '\nCommit messages, code, comments, agent files and the public docs are English. ' +
      'Russian is allowed in internal documents only.',
  );
  process.exit(1);
}

console.log(`Language check passed${range ? ` for ${range}` : ''}.`);
