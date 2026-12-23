import { afterEach, describe, expect, it } from 'vitest';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  parseConflictRanges,
  type ConflictReadResult,
  type ConflictSnapshot,
  type NestClient,
  type Session,
} from '@nest/shared';
import {
  ConflictResolvePanel,
  blockIndexAtOffset,
  reviewDiffDelayMs,
} from './ConflictResolvePanel';
import { conflictDrafts } from '../state/conflictDrafts';

const TWO_BLOCKS = [
  'start',
  '<<<<<<< HEAD',
  'mine 1',
  '=======',
  'theirs 1',
  '>>>>>>> origin/main',
  'middle',
  '<<<<<<< HEAD',
  'mine 2',
  '=======',
  'theirs 2',
  '>>>>>>> origin/main',
  'end',
  '',
].join('\n');

const NESTED = [
  '<<<<<<< HEAD',
  'mine',
  '<<<<<<< HEAD',
  'nested',
  '=======',
  'nested incoming',
  '>>>>>>> origin/main',
  '=======',
  'theirs',
  '>>>>>>> origin/main',
  '',
].join('\n');

const client = {
  invoke: () => new Promise(() => {}),
  on: () => () => {},
} as unknown as NestClient;

const agent: Session = {
  id: 'agent-1',
  taskId: 'task-a',
  harnessId: 'claude',
  title: 'Claude 1',
  status: 'running',
  cwd: 'D:/nest/task-a',
  exitCode: null,
  harnessSessionId: null,
  resumeMode: 'latest',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function snapshot(): ConflictSnapshot {
  return {
    taskId: 'task-a',
    path: 'src/server.ts',
    exists: true,
    fileHash: 'hash-1',
    eol: 'lf',
    hasBom: false,
    encoding: 'utf-8',
    indexEntries: [{ stage: 2, mode: '100644', oid: 'current-oid' }],
    unmerged: true,
    operation: 'merge',
    currentRoleLabel: 'HEAD',
    incomingRoleLabel: 'origin/main',
  };
}

function read(
  text: string,
  sides: {
    current?: string | null;
    incoming?: string | null;
    base?: string | null;
  } = {},
): ConflictReadResult {
  return {
    supported: true,
    unchanged: false,
    snapshot: snapshot(),
    text,
    currentFileText: sides.current ?? null,
    incomingFileText: sides.incoming ?? null,
    baseFileText: sides.base ?? null,
    markerLength: 7,
  };
}

/** A conflict the editor cannot resolve as text, e.g. `modify/delete`. */
function unsupported(reason: 'modify_delete' | 'binary'): ConflictReadResult {
  return {
    supported: false,
    snapshot: snapshot(),
    reason,
    message: `Git cannot show ${reason} here.`,
  };
}

const paths: string[] = [];

/** The panel of one path, as the workspace mounts it for that conflict. */
function panel(path: string, refreshKey = 0): ReactElement {
  return (
    <ConflictResolvePanel
      client={client}
      taskId="task-a"
      path={path}
      refreshKey={refreshKey}
      sessions={[agent]}
      selectedSessionId={agent.id}
      harnesses={[]}
      newSessionDefault="ask"
      onSelectSession={() => undefined}
      onStartSession={() => undefined}
      onActivateSurface={() => undefined}
      onNotify={() => undefined}
      onGitChanged={() => undefined}
    />
  );
}

/** Seeds the shared store, because the panel renders what it already holds. */
function renderPanel(result: ConflictReadResult = read(TWO_BLOCKS)): string {
  const path = `src/server-${paths.length}.ts`;
  paths.push(path);
  conflictDrafts.reload('task-a', path, result);
  return renderToStaticMarkup(panel(path));
}

afterEach(() => {
  for (const path of paths) conflictDrafts.forget('task-a', path);
  paths.length = 0;
});

describe('conflict panel delegation triggers', () => {
  it('offers one rail item per block and both delegation actions', () => {
    const html = renderPanel();
    expect(html).toContain('data-testid="conflict-block-0"');
    expect(html).toContain('data-testid="conflict-block-1"');
    expect(html).toContain('conflict-ask-selection-btn');
    expect(html).toContain('conflict-ask-file-btn');
    // The cards are a rail now: sides and accept buttons live in the editor.
    expect(html).not.toContain('data-testid="conflict-block-select-0"');
    expect(html).not.toContain('data-testid="conflict-accept-current"');
    expect(html).not.toContain('class="conflict-side current"');
    // Nothing is selected yet, so the selection action waits for a tick.
    expect(html).toMatch(/data-testid="conflict-ask-selection-btn"[^>]*disabled/);
    expect(html).not.toMatch(/data-testid="conflict-ask-file-btn"[^>]*disabled/);
  });

  it('marks a block whose markers are ambiguous on its rail item', () => {
    const html = renderPanel(read(NESTED));
    expect(html).toMatch(/data-testid="conflict-block-0"[^>]*data-ambiguous="true"/);
    expect(html).toContain('ambiguous markers');
  });

  it('offers the whole-file delegation for a conflict it cannot edit', () => {
    const html = renderPanel(unsupported('modify_delete'));
    expect(html).toContain('data-testid="conflict-unsupported"');
    expect(html).toContain('data-testid="conflict-ask-file-btn"');
    expect(html).toContain('data-testid="conflict-open-terminal"');
  });

  it('drops the proposal review and keeps the session note', () => {
    const html = renderPanel();
    expect(html).not.toContain('data-testid="conflict-proposal-input"');
    expect(html).not.toContain('data-testid="conflict-review-proposal-btn"');
    expect(html).not.toContain('data-testid="conflict-delegation-request"');
    expect(html).toContain('1 session in this task, selected: Claude 1');
    // No delegation was sent, so no dialog is open.
    expect(html).not.toContain('data-testid="conflict-delegate-dialog"');
  });
});

describe('conflict encoding badge', () => {
  it('shows the detected file encoding', () => {
    const html = renderPanel({
      ...read(TWO_BLOCKS),
      snapshot: { ...snapshot(), encoding: 'windows-1251' },
    });
    expect(html).toContain('data-testid="conflict-encoding"');
    expect(html).toContain('Windows-1251 (likely)');
  });

  it('renders no encoding badge when the bytes were not read', () => {
    const html = renderPanel({
      ...read(TWO_BLOCKS),
      snapshot: { ...snapshot(), encoding: null },
    });
    expect(html).not.toContain('data-testid="conflict-encoding"');
  });
});

describe('post-resolution diff review', () => {
  const RESOLVED = ['start', 'mine 1', 'theirs 2', 'end', ''].join('\n');
  const CURRENT = ['start', 'mine 1', 'mine 2', 'end', ''].join('\n');
  const INCOMING = ['start', 'theirs 1', 'theirs 2', 'end', ''].join('\n');
  const BASE = ['start', 'base 1', 'base 2', 'end', ''].join('\n');

  it('shows the comparison automatically when no conflict markers remain', () => {
    const html = renderPanel(read(RESOLVED, { current: RESOLVED, incoming: INCOMING, base: BASE }));
    expect(html).toContain('data-testid="conflict-review-diff"');
    expect(html).toContain('data-testid="conflict-diff-side-current"');
    expect(html).toContain('data-testid="conflict-diff-side-incoming"');
    expect(html).toContain('data-testid="conflict-diff-side-base"');
    expect(html).toContain('data-testid="conflict-review-match"');
    expect(html).toContain('Matches Current');
    expect(html).toMatch(
      /class="conflict-result-editor"[^>]*data-testid="conflict-editor-textarea"/,
    );
  });

  it('reports a result that matches Incoming', () => {
    const html = renderPanel(read(INCOMING, { current: CURRENT, incoming: INCOMING, base: BASE }));
    expect(html).toContain('Matches Incoming');
  });

  it('keeps the comparison collapsed behind a toggle while blocks remain', () => {
    const html = renderPanel(
      read(TWO_BLOCKS, { current: CURRENT, incoming: INCOMING, base: BASE }),
    );
    expect(html).toContain('data-testid="conflict-toggle-review-diff"');
    expect(html).toMatch(/data-testid="conflict-toggle-review-diff"[^>]*aria-expanded="false"/);
    expect(html).not.toContain('data-testid="conflict-review-diff"');
  });

  it('falls back to Incoming when Current is unavailable', () => {
    const html = renderPanel(read(RESOLVED, { current: null, incoming: INCOMING }));
    expect(html).toContain('data-testid="conflict-review-diff"');
    expect(html).toMatch(/data-testid="conflict-diff-side-current"[^>]*disabled/);
    expect(html).not.toMatch(/data-testid="conflict-diff-side-incoming"[^>]*disabled/);
    expect(html).toMatch(/data-testid="conflict-diff-side-incoming"[^>]*aria-pressed="true"/);
    expect(html).not.toContain('data-testid="conflict-diff-side-base"');
  });

  it('explains when all side snapshots are unavailable', () => {
    const html = renderPanel(read(RESOLVED));
    expect(html).toContain('data-testid="conflict-review-diff"');
    expect(html).toContain('Side snapshots unavailable for diff comparison.');
  });
});

describe('draft state and silent refresh', () => {
  const RESOLVED = ['start', 'mine 1', 'theirs 2', 'end', ''].join('\n');

  it('keeps an unchanged silent refresh a no-op', () => {
    const path = 'src/server-idle.ts';
    paths.push(path);
    conflictDrafts.reload('task-a', path, read(TWO_BLOCKS));
    const before = conflictDrafts.get('task-a', path);
    let emissions = 0;
    const stop = conflictDrafts.subscribe(() => {
      emissions += 1;
    });
    try {
      // The panel skips `startRead` for a silent refresh of a loaded path, so
      // the store sees an idle entry and must not write or notify at all.
      conflictDrafts.load('task-a', path, read(TWO_BLOCKS));
    } finally {
      stop();
    }
    expect(conflictDrafts.get('task-a', path)).toBe(before);
    expect(emissions).toBe(0);
  });

  it('renders blocks and remaining markers of a clean draft', () => {
    const path = 'src/server-clean.ts';
    paths.push(path);
    conflictDrafts.reload('task-a', path, read(TWO_BLOCKS));
    const html = renderToStaticMarkup(panel(path));
    expect(html).toContain('Conflict 1 of 2');
    expect(html).toContain('data-testid="conflict-block-1"');
    expect(html).not.toContain('data-testid="conflict-dirty-badge"');
    // Markers remain, so Mark Resolved waits for the resolution.
    expect(html).toMatch(/data-testid="conflict-mark-resolved-btn"[^>]*disabled/);
    expect(html).toContain('The result still contains conflict markers');
  });

  it('renders a dirty draft without markers and its review comparison at once', () => {
    const path = 'src/server-dirty.ts';
    paths.push(path);
    conflictDrafts.reload('task-a', path, read(TWO_BLOCKS, { current: RESOLVED }));
    conflictDrafts.edit('task-a', path, RESOLVED);
    const html = renderToStaticMarkup(panel(path));
    expect(html).toContain('data-testid="conflict-dirty-badge"');
    expect(html).toMatch(
      /class="conflict-result-editor"[^>]*data-testid="conflict-editor-textarea"/,
    );
    expect(conflictDrafts.get('task-a', path).draftText).toBe(RESOLVED);
    expect(html).toContain('data-testid="conflict-no-blocks"');
    expect(html).toContain('data-testid="conflict-review-diff"');
    // The comparison of a dirty draft is rendered on the same pass, no debounce wait.
    expect(html).toContain('Matches Current');
    expect(html).not.toMatch(/data-testid="conflict-save-btn"[^>]*disabled/);
    expect(html).toMatch(/data-testid="conflict-mark-resolved-btn"[^>]*disabled/);
    expect(html).toContain('data-testid="conflict-save-and-stage-btn"');
  });
});

describe('conflict panel resolution states', () => {
  const RESOLVED = ['start', 'mine 1', 'theirs 2', 'end', ''].join('\n');

  it('promotes Mark Resolved and explains the empty state once markers are gone', () => {
    const html = renderPanel(read(RESOLVED));
    expect(html).toContain('No conflict markers left');
    expect(html).toContain('All markers are gone. Stage the file to finish the conflict.');
    expect(html).toMatch(/class="mini-btn primary"[^>]*data-testid="conflict-mark-resolved-btn"/);
    expect(html).not.toMatch(/data-testid="conflict-mark-resolved-btn"[^>]*disabled/);
    expect(html).not.toMatch(/class="mini-btn primary"[^>]*data-testid="conflict-save-btn"/);
    expect(html).not.toContain('data-testid="conflict-save-and-stage-btn"');
  });

  it('offers Save and Mark Resolved while the resolved draft is dirty', () => {
    const path = 'src/server-resolved-dirty.ts';
    paths.push(path);
    conflictDrafts.reload('task-a', path, read(TWO_BLOCKS));
    conflictDrafts.edit('task-a', path, RESOLVED);
    const html = renderToStaticMarkup(panel(path));
    expect(html).toContain('No conflict markers left');
    expect(html).toContain('All markers are gone. Stage the file to finish the conflict.');
    expect(html).toMatch(/data-testid="conflict-save-and-stage-btn"/);
    expect(html).not.toMatch(/data-testid="conflict-save-and-stage-btn"[^>]*disabled/);
    expect(html).toMatch(/class="mini-btn primary"[^>]*data-testid="conflict-mark-resolved-btn"/);
    expect(html).toMatch(/data-testid="conflict-mark-resolved-btn"[^>]*disabled/);
  });

  it('names stray marker lines instead of claiming the file is resolved', () => {
    const STRAY = ['start', 'mine', '=======', 'end', ''].join('\n');
    const html = renderPanel(read(STRAY));
    expect(html).toContain('Stray conflict markers remain');
    expect(html).not.toContain('No conflict markers left');
    expect(html).toContain('data-testid="conflict-stray-line-3"');
    expect(html).toContain('line 3');
    expect(html).not.toContain('All markers are gone. Stage the file to finish the conflict.');
  });

  it('keeps a normal conflict header and actions unchanged', () => {
    const html = renderPanel(read(TWO_BLOCKS));
    expect(html).toContain('Conflict 1 of 2');
    expect(html).not.toContain('Stray conflict markers remain');
    expect(html).not.toContain('data-testid="conflict-save-and-stage-btn"');
    expect(html).not.toMatch(
      /class="mini-btn primary"[^>]*data-testid="conflict-mark-resolved-btn"/,
    );
  });
});

describe('block navigation', () => {
  const ONE_BLOCK = [
    'start',
    '<<<<<<< HEAD',
    'mine',
    '=======',
    'theirs',
    '>>>>>>> origin/main',
    'end',
    '',
  ].join('\n');

  it('keeps Previous and Next enabled with a single block', () => {
    const html = renderPanel(read(ONE_BLOCK));
    expect(html).toContain('Conflict 1 of 1');
    expect(html).not.toMatch(/data-testid="conflict-prev-btn"[^>]*disabled/);
    expect(html).not.toMatch(/data-testid="conflict-next-btn"[^>]*disabled/);
  });
});

describe('blockIndexAtOffset', () => {
  const text = [
    'head',
    '<<<<<<< HEAD',
    'one',
    '=======',
    'two',
    '>>>>>>> other',
    'gap',
    '<<<<<<< HEAD',
    'three',
    '=======',
    'four',
    '>>>>>>> other',
    'end',
    '',
  ].join('\n');
  const { ranges } = parseConflictRanges(text);

  it('finds a block inside and on its boundaries', () => {
    const first = ranges[0]!;
    const second = ranges[1]!;
    expect(blockIndexAtOffset(ranges, first.current.start + 1)).toBe(0);
    expect(blockIndexAtOffset(ranges, first.start)).toBe(0);
    expect(blockIndexAtOffset(ranges, first.end)).toBe(0);
    expect(blockIndexAtOffset(ranges, second.start)).toBe(1);
    expect(blockIndexAtOffset(ranges, second.end)).toBe(1);
    expect(blockIndexAtOffset(ranges, second.incoming.start + 1)).toBe(1);
  });

  it('answers null between blocks, before the first and after the last', () => {
    const first = ranges[0]!;
    const second = ranges[1]!;
    expect(blockIndexAtOffset(ranges, 0)).toBeNull();
    expect(blockIndexAtOffset(ranges, first.end + 1)).toBeNull();
    expect(blockIndexAtOffset(ranges, second.start - 1)).toBeNull();
    expect(blockIndexAtOffset(ranges, text.length)).toBeNull();
  });

  it('picks the next block when two ranges touch at the boundary', () => {
    const touching = parseConflictRanges(
      [
        '<<<<<<< HEAD',
        'one',
        '=======',
        'two',
        '>>>>>>> other',
        '<<<<<<< HEAD',
        'three',
        '=======',
        'four',
        '>>>>>>> other',
        '',
      ].join('\n'),
    ).ranges;
    expect(touching).toHaveLength(2);
    expect(touching[0]!.end).toBe(touching[1]!.start);
    expect(blockIndexAtOffset(touching, touching[0]!.end)).toBe(1);
  });
});

describe('conflict context and overview', () => {
  it('renders context in each rail item and one overview mark per block', () => {
    const html = renderPanel(read(TWO_BLOCKS));
    expect(html).toContain('lines 2–6');
    expect(html.match(/data-testid="conflict-block-context"/g) ?? []).toHaveLength(2);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('data-testid="conflict-overview"');
    expect(html.match(/data-testid="conflict-overview-mark"/g) ?? []).toHaveLength(2);
    expect(html).toContain('data-testid="conflict-side-preview"');
  });
});

describe('conflict editor polish', () => {
  it('scales the review diff delay with the text size', () => {
    expect(reviewDiffDelayMs(512 * 1024)).toBe(300);
    expect(reviewDiffDelayMs(512 * 1024 + 1)).toBe(600);
    expect(reviewDiffDelayMs(1024 * 1024)).toBe(600);
    expect(reviewDiffDelayMs(1024 * 1024 + 1)).toBe(0);
  });

  it('renders the wrap and whitespace toggles with their pressed state', () => {
    const html = renderPanel();
    expect(html).toMatch(/data-testid="conflict-wrap-toggle"[^>]*aria-pressed="true"/);
    expect(html).toMatch(/data-testid="conflict-whitespace-toggle"[^>]*aria-pressed="false"/);
  });
});
