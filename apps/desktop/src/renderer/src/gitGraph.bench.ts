import { bench } from 'vitest';
import type { GitCommit } from '@nest/shared';
import { buildGitGraph } from './gitGraph';

function commit(hash: string, parents: string[] = [], refs: string[] = []): GitCommit {
  return {
    hash,
    parents,
    authorName: 'Ada',
    authorEmail: 'ada@example.com',
    authoredAt: '2026-01-01T10:00:00.000Z',
    committedAt: '2026-01-01T10:00:00.000Z',
    subject: hash,
    body: '',
    refs,
  };
}

/**
 * 5 000 commits, newest first: a linear chain on `main`, plus every 25th commit
 * a side branch two commits long that merges back three commits down the chain.
 * That is a couple of hundred merge rows, where the lane layout does its work.
 */
function buildCommits(count: number): { commits: GitCommit[]; mainTip: string } {
  const main = Array.from({ length: count }, (_value, index) => `m${count - index}` as string);
  const commits: GitCommit[] = [];

  for (let index = 0; index < count; index += 1) {
    const hash = main[index] as string;
    const next = main[index + 1];
    const mergeBase = main[index + 3];
    const parents: string[] = [];
    if (next !== undefined) parents.push(next);
    // The side branch forks off the merge base three commits down, so the merge
    // row appears before both sides of it in this newest-first page.
    if (index % 25 === 0 && mergeBase !== undefined) {
      const sideTip = `s${index}a`;
      const sideBase = `s${index}b`;
      parents.push(sideTip);
      commits.push(commit(hash, parents));
      commits.push(commit(sideTip, [sideBase]));
      commits.push(commit(sideBase, [mergeBase]));
      continue;
    }
    commits.push(commit(hash, parents));
  }

  return { commits, mainTip: main[0] as string };
}

const { commits, mainTip } = buildCommits(5_000);

bench('buildGitGraph 5k commits', () => {
  buildGitGraph(commits, { headHash: mainTip, hasMore: false });
});
