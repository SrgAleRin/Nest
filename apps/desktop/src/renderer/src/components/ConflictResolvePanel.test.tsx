import { afterEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  parseConflictBlocks,
  type ConflictReadResult,
  type ConflictSnapshot,
  type NestClient,
  type Session,
} from '@nest/shared';
import { ConflictResolvePanel } from './ConflictResolvePanel';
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
    snapshot: snapshot(),
    text,
    blocks: parseConflictBlocks(text).blocks,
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

/** Seeds the shared store, because the panel renders what it already holds. */
function renderPanel(result: ConflictReadResult = read(TWO_BLOCKS)): string {
  const path = `src/server-${paths.length}.ts`;
  paths.push(path);
  conflictDrafts.reload('task-a', path, result);
  return renderToStaticMarkup(
    <ConflictResolvePanel
      client={client}
      taskId="task-a"
      path={path}
      refreshKey={0}
      sessions={[agent]}
      selectedSessionId={agent.id}
      harnesses={[]}
      newSessionDefault="ask"
      onSelectSession={() => undefined}
      onStartSession={() => undefined}
      onActivateSurface={() => undefined}
      onNotify={() => undefined}
      onGitChanged={() => undefined}
    />,
  );
}

afterEach(() => {
  for (const path of paths) conflictDrafts.forget('task-a', path);
  paths.length = 0;
});

describe('conflict panel delegation triggers', () => {
  it('offers one select box per block and both delegation actions', () => {
    const html = renderPanel();
    expect(html).toContain('data-testid="conflict-block-select-0"');
    expect(html).toContain('data-testid="conflict-block-select-1"');
    expect(html).toContain('data-testid="conflict-ask-selection-btn"');
    expect(html).toContain('data-testid="conflict-ask-file-btn"');
    // Nothing is selected yet, so the selection action waits for a tick.
    expect(html).toMatch(/data-testid="conflict-ask-selection-btn"[^>]*disabled/);
    expect(html).not.toMatch(/data-testid="conflict-ask-file-btn"[^>]*disabled/);
  });

  it('cannot select a block whose markers are ambiguous', () => {
    const html = renderPanel(read(NESTED));
    expect(html).toMatch(/data-testid="conflict-block-select-0"[^>]*disabled/);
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
    expect(html).toContain('data-testid="conflict-editor-textarea"');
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
