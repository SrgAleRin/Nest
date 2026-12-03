import { describe, expect, it } from 'vitest';
import {
  parseConflictBlocks,
  type ConflictIndexEntry,
  type ConflictReadResult,
  type ConflictSnapshot,
  type Session,
} from '@nest/shared';
import {
  DELEGATION_CONTEXT_LINES,
  delegationBlockFor,
  delegationBlocksForSelection,
  delegationFailureMessage,
  delegationPrompt,
  delegationSentNotice,
  diffLines,
  diffSummary,
  eligibleDelegationSessions,
  liveBlockSelection,
  newDelegationRequestId,
  pickDelegationSession,
  proposalIsStale,
  proposalRemainingBlocks,
  requestSnapshotMoved,
  reviewConflictProposal,
  selectableBlock,
  toggledBlockSelection,
  type ConflictDelegationRequest,
  type ProposalReviewContext,
  type ProposalReviewResult,
} from './conflictDelegation';

const INDEX: ConflictIndexEntry[] = [
  { stage: 1, mode: '100644', oid: 'base-oid' },
  { stage: 2, mode: '100644', oid: 'current-oid' },
  { stage: 3, mode: '100644', oid: 'incoming-oid' },
];

function snapshot(patch: Partial<ConflictSnapshot> = {}): ConflictSnapshot {
  return {
    taskId: 'task-a',
    path: 'src/server.ts',
    exists: true,
    fileHash: 'hash-1',
    eol: 'lf',
    hasBom: false,
    indexEntries: INDEX,
    unmerged: true,
    operation: 'merge',
    currentRoleLabel: 'HEAD (current branch)',
    incomingRoleLabel: 'origin/main (incoming)',
    ...patch,
  };
}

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

/** A file with enough lines around the block to fill the context window. */
const LONG = [
  ...Array.from({ length: 12 }, (_, index) => `above ${index + 1}`),
  '<<<<<<< HEAD',
  'mine',
  '=======',
  'theirs',
  '>>>>>>> origin/main',
  ...Array.from({ length: 12 }, (_, index) => `below ${index + 1}`),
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

function read(
  text: string = TWO_BLOCKS,
  patch: Partial<ConflictSnapshot> = {},
): ConflictReadResult {
  return {
    supported: true,
    snapshot: snapshot(patch),
    text,
    blocks: parseConflictBlocks(text).blocks,
    currentFileText: null,
    incomingFileText: null,
    baseFileText: null,
    markerLength: 7,
  };
}

function session(patch: Partial<Session> & { id: string }): Session {
  return {
    taskId: 'task-a',
    harnessId: 'claude',
    title: patch.id,
    status: 'running',
    cwd: 'D:/nest/task-a',
    exitCode: null,
    harnessSessionId: null,
    resumeMode: 'latest',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function request(
  patch: Partial<ConflictDelegationRequest> = {},
  result: ConflictReadResult = read(),
): ConflictDelegationRequest {
  return {
    requestId: 'req-1',
    mode: 'blocks',
    selectedBlockIds: ['block-0'],
    instruction: '',
    snapshotRef: {
      fileHash: result.snapshot.fileHash,
      indexEntries: result.snapshot.indexEntries,
    },
    draftRevision: 0,
    blocks: delegationBlocksForSelection(
      result.supported ? result.text : '',
      patch.selectedBlockIds ?? ['block-0'],
    ),
    fileText: null,
    ...patch,
  };
}

function context(
  patch: Partial<ProposalReviewContext> = {},
  result: ConflictReadResult = read(),
): ProposalReviewContext {
  return {
    delegation: request({}, result),
    draftText: result.supported ? result.text : '',
    revision: 0,
    markerLength: 7,
    readResult: result,
    externalChange: false,
    ...patch,
  };
}

function rejected(result: ProposalReviewResult): { code: string; error: string } {
  if (result.ok) throw new Error('expected the proposal to be rejected');
  return { code: result.code, error: result.error };
}

describe('conflict delegation', () => {
  describe('eligible sessions', () => {
    const sessions = [
      session({ id: 'shell-a', harnessId: 'shell' }),
      session({ id: 'stopped', status: 'exited' }),
      session({ id: 'other-task', taskId: 'task-b' }),
      session({ id: 'idle-agent', status: 'idle', harnessId: 'codex' }),
      session({ id: 'running-agent' }),
    ];

    it('offers only live agent sessions of the task', () => {
      expect(eligibleDelegationSessions(sessions, 'task-a').map((item) => item.id)).toEqual([
        'idle-agent',
        'running-agent',
      ]);
    });

    it('preselects the selected session, else the first eligible one', () => {
      expect(pickDelegationSession(sessions, 'task-a', 'running-agent')?.id).toBe('running-agent');
      // A selected shell or a session of another task is not eligible at all.
      expect(pickDelegationSession(sessions, 'task-a', 'shell-a')?.id).toBe('idle-agent');
      expect(pickDelegationSession(sessions, 'task-a', 'other-task')?.id).toBe('idle-agent');
      expect(pickDelegationSession(sessions, 'task-a', null)?.id).toBe('idle-agent');
      expect(
        pickDelegationSession([session({ id: 'shell', harnessId: 'shell' })], 'task-a', null),
      ).toBeNull();
    });

    it('explains a refused send in words', () => {
      expect(delegationFailureMessage('unsupported_harness')).toContain('shell');
      expect(delegationFailureMessage('session_not_running')).toContain('not running');
      expect(delegationFailureMessage('no_active_session')).toContain('No agent session');
      expect(delegationFailureMessage(undefined)).toContain('not sent');
      expect(delegationSentNotice('Claude 1')).toContain('Claude 1');
    });
  });

  describe('request id', () => {
    it('is unique and prefixed', () => {
      const first = newDelegationRequestId();
      const second = newDelegationRequestId();
      expect(first.startsWith('req-')).toBe(true);
      expect(first).not.toBe(second);
    });
  });

  describe('block selection', () => {
    it('toggles ids without touching the others', () => {
      expect(toggledBlockSelection(['block-0'], 'block-1')).toEqual(['block-0', 'block-1']);
      expect(toggledBlockSelection(['block-0', 'block-1'], 'block-0')).toEqual(['block-1']);
    });

    it('drops ids that left the draft or are ambiguous', () => {
      const blocks = parseConflictBlocks(TWO_BLOCKS).blocks;
      expect(liveBlockSelection(TWO_BLOCKS, ['block-0', 'block-1'])).toEqual([
        'block-0',
        'block-1',
      ]);
      expect(liveBlockSelection(TWO_BLOCKS, ['block-0', 'block-9'])).toEqual(['block-0']);
      expect(blocks.length).toBe(2);

      const nested = parseConflictBlocks(NESTED).blocks[0];
      expect(nested !== undefined && selectableBlock(nested)).toBe(false);
      // An ambiguous block cannot be delegated: the user has to finish it.
      expect(liveBlockSelection(NESTED, ['block-0'])).toEqual([]);
    });
  });

  describe('prompt', () => {
    it('carries the sides of the selected block with limited context', () => {
      const block = parseConflictBlocks(LONG).blocks[0]!;
      const sent = delegationBlockFor(LONG, block);
      const contextLines = LONG.split('\n');
      expect(sent.contextBefore.split('\n')).toEqual(
        contextLines.slice(12 - DELEGATION_CONTEXT_LINES, 12),
      );
      expect(sent.contextAfter.split('\n')).toEqual(
        contextLines.slice(17, 17 + DELEGATION_CONTEXT_LINES),
      );

      const prompt = delegationPrompt({
        requestId: 'req-1',
        path: 'src/server.ts',
        mode: 'blocks',
        instruction: 'keep the incoming timeout',
        blocks: [sent],
        fileText: LONG,
      });
      expect(prompt).toContain('req-1');
      expect(prompt).toContain('mine');
      expect(prompt).toContain('theirs');
      expect(prompt).toContain('keep the incoming timeout');
      // The whole file never goes out for a block request.
      expect(prompt).not.toContain('above 7');
      expect(prompt).toContain('above 12');
    });

    it('sends only the blocks the request names', () => {
      const blocks = delegationBlocksForSelection(TWO_BLOCKS, ['block-1']);
      expect(blocks.map((block) => block.blockId)).toEqual(['block-1']);
    });

    it('sends the whole file for a whole-file request', () => {
      const prompt = delegationPrompt({
        requestId: 'req-2',
        path: 'src/server.ts',
        mode: 'file',
        fileText: TWO_BLOCKS,
      });
      expect(prompt).toContain('whole conflicted file');
      expect(prompt).toContain('mine 1');
      expect(prompt).toContain('theirs 2');
      expect(prompt).toContain('replacementText');
    });
  });

  describe('snapshot of a request', () => {
    it('moves with the bytes or the index', () => {
      expect(requestSnapshotMoved(request(), read())).toBe(false);
      expect(requestSnapshotMoved(request(), read(TWO_BLOCKS, { fileHash: 'hash-2' }))).toBe(true);
      expect(
        requestSnapshotMoved(
          request({}, read(TWO_BLOCKS, { indexEntries: INDEX.slice(0, 2) })),
          read(),
        ),
      ).toBe(true);
      expect(requestSnapshotMoved(request(), null)).toBe(true);
    });
  });

  describe('proposal validation', () => {
    const valid = JSON.stringify({
      requestId: 'req-1',
      blocks: [{ blockId: 'block-0', replacement: 'resolved 0\n' }],
    });

    it('accepts an answer that names the request and its blocks', () => {
      const result = reviewConflictProposal(context(), valid);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.proposal.value).toEqual({
        mode: 'blocks',
        blocks: [{ blockId: 'block-0', replacement: 'resolved 0\n' }],
      });
      expect(result.proposal.appliedBlockIds).toEqual([]);
      expect(result.proposal.draftRevision).toBe(0);
    });

    it('accepts a fenced answer', () => {
      const fenced = `\`\`\`json\n${valid}\n\`\`\``;
      expect(reviewConflictProposal(context(), fenced).ok).toBe(true);
    });

    it('rejects invalid JSON and an answer for another request', () => {
      expect(rejected(reviewConflictProposal(context(), '{ not json'))).toMatchObject({
        code: 'invalid_proposal',
      });
      const wrongId = JSON.stringify({ requestId: 'req-2', blocks: [] });
      expect(rejected(reviewConflictProposal(context(), wrongId))).toMatchObject({
        code: 'invalid_proposal',
      });
    });

    it('rejects a block that was not selected, a duplicate and a marker', () => {
      const extra = JSON.stringify({
        requestId: 'req-1',
        blocks: [{ blockId: 'block-1', replacement: 'x\n' }],
      });
      expect(rejected(reviewConflictProposal(context(), extra)).error).toContain('not part');

      const duplicate = JSON.stringify({
        requestId: 'req-1',
        blocks: [
          { blockId: 'block-0', replacement: 'a\n' },
          { blockId: 'block-0', replacement: 'b\n' },
        ],
      });
      expect(rejected(reviewConflictProposal(context(), duplicate)).error).toContain(
        'more than once',
      );

      const marker = JSON.stringify({
        requestId: 'req-1',
        blocks: [
          {
            blockId: 'block-0',
            replacement: '<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> origin/main\n',
          },
        ],
      });
      expect(rejected(reviewConflictProposal(context(), marker)).error).toContain('markers');
    });

    it('rejects a whole-file answer in a block request and the other way round', () => {
      const fileAnswer = JSON.stringify({ requestId: 'req-1', replacementText: 'x\n' });
      expect(rejected(reviewConflictProposal(context(), fileAnswer)).error).toContain(
        'blocks array',
      );

      const fileRequest = context({
        delegation: request({ mode: 'file', selectedBlockIds: [], fileText: TWO_BLOCKS }),
      });
      expect(rejected(reviewConflictProposal(fileRequest, valid)).error).toContain(
        'replacementText',
      );
      expect(
        reviewConflictProposal(
          fileRequest,
          JSON.stringify({ requestId: 'req-1', replacementText: 'a\n' }),
        ).ok,
      ).toBe(true);
    });

    it('rejects without a request', () => {
      expect(rejected(reviewConflictProposal(context({ delegation: null }), valid)).code).toBe(
        'no_request',
      );
    });

    it('rejects when the file or the index moved since the request', () => {
      const movedFile = context({
        delegation: request(),
        readResult: read(TWO_BLOCKS, { fileHash: 'hash-2' }),
      });
      const staleFile = rejected(reviewConflictProposal(movedFile, valid));
      expect(staleFile.code).toBe('stale_snapshot');
      expect(staleFile.error).toContain('snapshot');

      const movedIndex = context({
        delegation: request(),
        readResult: read(TWO_BLOCKS, { indexEntries: INDEX.slice(0, 1) }),
      });
      expect(rejected(reviewConflictProposal(movedIndex, valid)).code).toBe('stale_snapshot');
    });

    it('rejects when the draft moved since the request', () => {
      const edited = rejected(
        reviewConflictProposal(context({ draftText: 'my own result\n', revision: 1 }), valid),
      );
      expect(edited.code).toBe('stale_draft');
      expect(edited.error).toContain('draft changed');
    });

    it('rejects while an external change is showing', () => {
      expect(rejected(reviewConflictProposal(context({ externalChange: true }), valid)).code).toBe(
        'external_change',
      );
    });

    it('rejects when the requested blocks are gone from the draft', () => {
      const result = reviewConflictProposal(context({ draftText: 'no markers here\n' }), valid);
      expect(rejected(result).code).toBe('stale_blocks');
    });
  });

  describe('proposal bookkeeping', () => {
    it('lists the blocks still to apply and spots a stale revision', () => {
      const result = reviewConflictProposal(
        context({ delegation: request({ selectedBlockIds: ['block-0', 'block-1'] }) }),
        JSON.stringify({
          requestId: 'req-1',
          blocks: [
            { blockId: 'block-0', replacement: 'resolved 0\n' },
            { blockId: 'block-1', replacement: 'resolved 1\n' },
          ],
        }),
      );
      if (!result.ok) throw new Error(result.error);
      expect(proposalRemainingBlocks(result.proposal)).toHaveLength(2);
      expect(proposalIsStale(result.proposal, 0)).toBe(false);
      expect(proposalIsStale(result.proposal, 1)).toBe(true);

      const partial = { ...result.proposal, appliedBlockIds: ['block-0'] };
      expect(proposalRemainingBlocks(partial).map((block) => block.blockId)).toEqual(['block-1']);
    });
  });

  describe('whole-file diff', () => {
    it('compares every line of the draft with the proposal', () => {
      const rows = diffLines('one\ntwo\nthree\n', 'one\nTWO\nthree\nfour\n');
      expect(rows).toEqual([
        { kind: 'same', text: 'one', currentLine: 1, proposalLine: 1 },
        { kind: 'remove', text: 'two', currentLine: 2, proposalLine: null },
        { kind: 'add', text: 'TWO', currentLine: null, proposalLine: 2 },
        { kind: 'same', text: 'three', currentLine: 3, proposalLine: 3 },
        { kind: 'add', text: 'four', currentLine: null, proposalLine: 4 },
        // The trailing newline is a line of its own, so losing it shows up.
        { kind: 'same', text: '', currentLine: 4, proposalLine: 5 },
      ]);
      expect(diffSummary(rows)).toBe('1 removed · 2 added');
    });

    it('summarizes an unchanged proposal', () => {
      const rows = diffLines(TWO_BLOCKS, TWO_BLOCKS);
      expect(rows.every((row) => row.kind === 'same')).toBe(true);
      expect(diffSummary(rows)).toBe('no lines changed');
    });
  });
});
