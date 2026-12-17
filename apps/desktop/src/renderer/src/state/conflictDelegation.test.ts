import { describe, expect, it } from 'vitest';
import { parseConflictBlocks, type Session } from '@nest/shared';
import {
  DELEGATION_CONTEXT_LINES,
  delegationBlockFor,
  delegationBlocksForBlocks,
  delegationBlocksForSelection,
  delegationFailureMessage,
  delegationPrompt,
  delegationSentNotice,
  eligibleDelegationSessions,
  liveBlockSelection,
  liveBlockSelectionIn,
  pickDelegationSession,
  selectableBlock,
  toggledBlockSelection,
} from './conflictDelegation';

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

describe('conflict delegation', () => {
  describe('eligible sessions', () => {
    const sessions = [
      session({ id: 'shell-a', harnessId: 'shell' }),
      session({ id: 'stopped', status: 'exited' }),
      session({ id: 'failed', status: 'failed' }),
      session({ id: 'other-task', taskId: 'task-b' }),
      session({ id: 'starting-agent', status: 'starting', harnessId: 'codex' }),
      session({ id: 'idle-agent', status: 'idle', harnessId: 'codex' }),
      session({ id: 'running-agent' }),
    ];

    it('offers only live agent sessions of the task, starting ones included', () => {
      // A session that is still booting already has its PTY, so the dialog may
      // hand it the prompt exactly like `Ask Agent` does.
      expect(eligibleDelegationSessions(sessions, 'task-a').map((item) => item.id)).toEqual([
        'starting-agent',
        'idle-agent',
        'running-agent',
      ]);
    });

    it('preselects the selected session, else the first eligible one', () => {
      expect(pickDelegationSession(sessions, 'task-a', 'running-agent')?.id).toBe('running-agent');
      // A selected shell or a session of another task is not eligible at all.
      expect(pickDelegationSession(sessions, 'task-a', 'shell-a')?.id).toBe('starting-agent');
      expect(pickDelegationSession(sessions, 'task-a', 'other-task')?.id).toBe('starting-agent');
      expect(pickDelegationSession(sessions, 'task-a', 'stopped')?.id).toBe('starting-agent');
      expect(pickDelegationSession(sessions, 'task-a', null)?.id).toBe('starting-agent');
      expect(
        pickDelegationSession([session({ id: 'shell', harnessId: 'shell' })], 'task-a', null),
      ).toBeNull();
    });

    it('explains a refused send in words', () => {
      expect(delegationFailureMessage('unsupported_harness')).toBe(
        'A plain shell cannot resolve conflicts. Pick an agent session.',
      );
      expect(delegationFailureMessage('session_not_running')).toContain('not running');
      expect(delegationFailureMessage('no_active_session')).toContain('No agent session');
      expect(delegationFailureMessage('session_belongs_to_another_task')).toContain('another task');
      expect(delegationFailureMessage(undefined)).toContain('not sent');
    });

    it('announces a send without promising an answer', () => {
      expect(delegationSentNotice('Claude 1')).toBe(
        'Sent conflict resolution task to Claude 1. Review the edited files and mark them resolved when ready.',
      );
      expect(delegationSentNotice(null)).toContain('the session');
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

    it('gives the same selection and blocks from an already parsed draft', () => {
      const parsed = parseConflictBlocks(TWO_BLOCKS).blocks;
      expect(liveBlockSelectionIn(parsed, ['block-0', 'block-9'])).toEqual(
        liveBlockSelection(TWO_BLOCKS, ['block-0', 'block-9']),
      );
      expect(liveBlockSelectionIn(parsed, [])).toEqual([]);
      expect(delegationBlocksForBlocks(TWO_BLOCKS, parsed, ['block-1'])).toEqual(
        delegationBlocksForSelection(TWO_BLOCKS, ['block-1']),
      );
      expect(delegationBlocksForBlocks(TWO_BLOCKS, parsed, [])).toEqual([]);
    });
  });

  describe('prompt', () => {
    it('carries the sides of the selected block with limited context', () => {
      const block = parseConflictBlocks(LONG).blocks[0]!;
      const sent = delegationBlockFor(LONG, block);
      const lines = LONG.split('\n');
      expect(sent.contextBefore.split('\n')).toEqual(
        lines.slice(12 - DELEGATION_CONTEXT_LINES, 12),
      );
      expect(sent.contextAfter.split('\n')).toEqual(lines.slice(17, 17 + DELEGATION_CONTEXT_LINES));

      const prompt = delegationPrompt({
        mode: 'blocks',
        paths: ['src/server.ts'],
        operation: 'merge',
        instruction: 'keep the incoming timeout',
        blocks: [sent],
      });
      expect(prompt).toContain('src/server.ts');
      expect(prompt).toContain('mine');
      expect(prompt).toContain('theirs');
      expect(prompt).toContain('keep the incoming timeout');
      // The whole file never goes out for a block request.
      expect(prompt).not.toContain('above 7');
      expect(prompt).toContain('above 12');
      // The agent edits on disk and never touches the index.
      expect(prompt).toContain('Edit and save the conflicted file(s) directly on disk');
      expect(prompt).toContain('Do NOT run git add');
    });

    it('sends only the blocks the request names', () => {
      const blocks = delegationBlocksForSelection(TWO_BLOCKS, ['block-1']);
      expect(blocks.map((block) => block.blockId)).toEqual(['block-1']);
    });

    it('sends no file body for a whole-file request', () => {
      const prompt = delegationPrompt({
        mode: 'file',
        paths: ['src/server.ts'],
        operation: 'rebase',
      });
      // Only the path travels: the agent reads the file in the workspace.
      expect(prompt).toContain('File: src/server.ts');
      expect(prompt).toContain('File contents are not included');
      expect(prompt).not.toContain('<<<<<<< HEAD');
      expect(prompt).toContain('git rebase');
    });

    it('lists every conflicted path for an all-files request', () => {
      const prompt = delegationPrompt({
        mode: 'all',
        paths: ['src/a.ts', 'src/b.ts'],
        operation: 'merge',
      });
      expect(prompt).toContain('Resolve all merge conflicts');
      expect(prompt).toContain('Conflicted files (2):');
      expect(prompt).toContain('- src/a.ts');
      expect(prompt).toContain('- src/b.ts');
      expect(prompt).toContain('File contents are not included');
    });
  });
});
