#!/usr/bin/env node
/**
 * Verifies the built renderer keeps the Database panel out of the startup chunk.
 *
 * Fails when:
 *  - no `DbPanel-*.js` lazy chunk exists in the renderer assets;
 *  - an entry chunk referenced from index.html contains a Database panel marker.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = join(ROOT, 'apps', 'desktop', 'out', 'renderer');
const HTML = join(OUT, 'index.html');
const ASSETS = join(OUT, 'assets');
const MARKERS = ['linesBetweenQueries', 'db-panel', 'sql-formatter'];

if (!existsSync(HTML)) {
  console.error(
    'check:chunks: apps/desktop/out/renderer/index.html not found; run pnpm build first.',
  );
  process.exit(1);
}

const html = readFileSync(HTML, 'utf8');
const refs = [...html.matchAll(/(?:src|href)="([^"]+\.js)"/g)].map((m) => m[1]);
const entries = refs.map((ref) => join(OUT, ref)).filter((file) => existsSync(file));

if (entries.length === 0) {
  console.error('check:chunks: index.html references no existing entry script.');
  process.exit(1);
}

const dbChunk = readdirSync(ASSETS).find((name) => /^DbPanel-.*\.js$/.test(name));
if (!dbChunk) {
  console.error('check:chunks: no DbPanel-*.js chunk in apps/desktop/out/renderer/assets.');
  process.exit(1);
}

for (const entry of entries) {
  const text = readFileSync(entry, 'utf8');
  for (const marker of MARKERS) {
    if (text.includes(marker)) {
      console.error(`check:chunks: entry chunk ${entry} contains forbidden marker "${marker}".`);
      process.exit(1);
    }
  }
}

const dbKb = (statSync(join(ASSETS, dbChunk)).size / 1024).toFixed(0);
const entryNames = entries.map((file) => file.split(/[\\/]/).pop()).join(', ');
console.log(`check:chunks ok: ${dbChunk} (${dbKb} kB), entry ${entryNames} clean`);
