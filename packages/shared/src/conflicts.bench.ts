import { bench, describe } from 'vitest';
import { parseConflictBlocks, parseConflictRanges } from './conflicts.js';

const BLOCKS = 100;
const TARGET_BYTES = 2 * 1024 * 1024;
const BLOCK =
  '<<<<<<< HEAD\nconst current = 1;\n=======\nconst incoming = 2;\n>>>>>>> origin/main\n';
const FILLER_LINE = 'const contextLine = someValue + 1;\n';

function syntheticConflictFile(): string {
  const gapLength = Math.max(0, Math.floor((TARGET_BYTES - BLOCKS * BLOCK.length) / (BLOCKS + 1)));
  const gap = FILLER_LINE.repeat(Math.floor(gapLength / FILLER_LINE.length));
  const chunks: string[] = [];
  for (let index = 0; index < BLOCKS; index += 1) chunks.push(gap, BLOCK);
  chunks.push(gap);
  return chunks.join('');
}

const text = syntheticConflictFile();

describe('conflict parser on a 2 MB file with 100 blocks', () => {
  bench('parseConflictBlocks', () => {
    parseConflictBlocks(text);
  });

  bench('parseConflictRanges', () => {
    parseConflictRanges(text);
  });
});
