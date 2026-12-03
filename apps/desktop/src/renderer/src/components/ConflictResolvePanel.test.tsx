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

function read(text: string): ConflictReadResult {
  return {
    supported: true,
    snapshot: snapshot(),
    text,
    blocks: parseConflictBlocks(text).blocks,
    currentFileText: null,
    incomingFileText: null,
    baseFileText: null,
    markerLength: 7,
  };
}

const paths: string[] = [];

/** Seeds the shared store, because the panel renders what it already holds. */
function renderPanel(text: string = TWO_BLOCKS): string {
  const path = `src/server-${paths.length}.ts`;
  paths.push(path);
  conflictDrafts.reload('task-a', path, read(text));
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
      onStartSession={() => undefined}
      onActivateSurface={() => undefined}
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
    const html = renderPanel(NESTED);
    expect(html).toMatch(/data-testid="conflict-block-select-0"[^>]*disabled/);
    expect(html).toContain('ambiguous markers');
  });

  it('carries the review area and the session note', () => {
    const html = renderPanel();
    expect(html).toContain('data-testid="conflict-proposal-input"');
    expect(html).toContain('data-testid="conflict-review-proposal-btn"');
    expect(html).toContain('1 session in this task, selected: Claude 1');
    // No delegation was sent, so no dialog is open.
    expect(html).not.toContain('data-testid="conflict-delegate-dialog"');
  });
});
