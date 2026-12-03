import {
  formatConflictDelegationPrompt,
  parseAndValidateProposal,
  parseConflictBlocks,
  type ConflictBlock,
  type ConflictDelegateBlock,
  type ConflictDelegateFailureReason,
  type ConflictReadResult,
  type ConflictSnapshotRef,
  type Session,
} from '@nest/shared';

/**
 * Agent delegation and proposal review for the manual conflict editor.
 *
 * Everything here is a pure function of plain data: which sessions may answer,
 * how much context goes to the agent, what the prompt looks like, how a
 * pasted answer is validated against the request that produced it, and how a
 * whole-file proposal is compared with the draft. The panel only renders the
 * result and the store only keeps it; no function in this file reads a file,
 * writes one or touches git.
 *
 * The trust boundary is the point of the module. An agent answer never carries
 * paths or offsets: it names block ids of one request, and Nest recomputes the
 * block ranges from the draft itself. A proposal whose `requestId`, request
 * mode, block ids, snapshot or draft revision no longer match is rejected
 * instead of being fitted to the file by similar lines.
 */

/** The two ways one conflict can be handed to an agent. */
export type ConflictDelegationMode = 'blocks' | 'file';

/** Lines of untouched code around a selected block that the agent also sees. */
export const DELEGATION_CONTEXT_LINES = 5;

/** One delegation that was sent, bound to a snapshot and a draft revision. */
export interface ConflictDelegationRequest {
  requestId: string;
  mode: ConflictDelegationMode;
  /** Blocks the agent was asked about, empty for a whole-file request. */
  selectedBlockIds: readonly string[];
  instruction: string;
  /** The file and index the request was built on. */
  snapshotRef: ConflictSnapshotRef;
  /** `draftRevision` of the editor when the request was sent. */
  draftRevision: number;
  /** Blocks exactly as they went into the prompt. */
  blocks: readonly ConflictDelegateBlock[];
  /** The whole file that went into the prompt, for `mode: 'file'`. */
  fileText: string | null;
}

/** What a validated agent answer says. */
export type ConflictProposalValue =
  | { mode: 'blocks'; blocks: ReadonlyArray<{ blockId: string; replacement: string }> }
  | { mode: 'file'; replacementText: string };

/** A validated answer waiting for the user, with the request it belongs to. */
export interface ConflictProposalState {
  request: ConflictDelegationRequest;
  value: ConflictProposalValue;
  /** Blocks that were already written into the draft, one accept at a time. */
  appliedBlockIds: readonly string[];
  /** Draft revision the remaining blocks still address. */
  draftRevision: number;
}

/** A request id no other request can share, so an old answer never matches. */
export function newDelegationRequestId(): string {
  const random = globalThis.crypto;
  if (typeof random?.randomUUID === 'function') return `req-${random.randomUUID()}`;
  const stamp = Date.now().toString(36);
  const noise = Math.random().toString(36).slice(2, 10);
  return `req-${stamp}-${noise}`;
}

/**
 * The sessions a conflict may be delegated to: agent profiles of this task that
 * are live. A plain shell is never offered (it cannot answer the structured
 * prompt) and a stopped session has no PTY to write into.
 */
export function eligibleDelegationSessions(
  sessions: readonly Session[],
  taskId: string,
): Session[] {
  return sessions.filter(
    (session) =>
      session.taskId === taskId &&
      session.harnessId !== 'shell' &&
      (session.status === 'running' || session.status === 'idle'),
  );
}

/**
 * The session the dialog preselects: the selected one while it is eligible,
 * otherwise the first eligible session, otherwise none.
 */
export function pickDelegationSession(
  sessions: readonly Session[],
  taskId: string,
  selectedSessionId: string | null,
): Session | null {
  const eligible = eligibleDelegationSessions(sessions, taskId);
  const selected = eligible.find((session) => session.id === selectedSessionId);
  return selected ?? eligible[0] ?? null;
}

/** Same bytes and same index entries as the request was built on. */
export function requestSnapshotMoved(
  request: ConflictDelegationRequest,
  result: ConflictReadResult | null,
): boolean {
  if (result === null || !result.supported) return true;
  if (request.snapshotRef.fileHash !== result.snapshot.fileHash) return true;
  return (
    JSON.stringify(request.snapshotRef.indexEntries) !==
    JSON.stringify(result.snapshot.indexEntries)
  );
}

/**
 * A block may be delegated only as a whole and only when its markers are
 * unambiguous; a broken block has to be finished by hand.
 */
export function selectableBlock(block: ConflictBlock): boolean {
  return !block.ambiguous;
}

/** Adds a block id to the selection, or removes it when it is already there. */
export function toggledBlockSelection(selected: readonly string[], blockId: string): string[] {
  return selected.includes(blockId)
    ? selected.filter((id) => id !== blockId)
    : [...selected, blockId];
}

/**
 * The selection that still means something for the draft: ids of blocks that
 * are present and unambiguous right now. An id that a manual edit removed
 * silently drops out instead of being sent.
 */
export function liveBlockSelection(
  draftText: string,
  selected: readonly string[],
  markerLength?: number,
): string[] {
  const blocks = new Map(
    parseConflictBlocks(draftText, markerLength).blocks.map((block) => [block.id, block]),
  );
  return selected.filter((id) => {
    const block = blocks.get(id);
    return block !== undefined && selectableBlock(block);
  });
}

/** One block as the agent receives it: both sides plus limited context. */
export function delegationBlockFor(
  text: string,
  block: ConflictBlock,
  contextLines: number = DELEGATION_CONTEXT_LINES,
): ConflictDelegateBlock {
  const lines = text.split('\n');
  const before = lines.slice(Math.max(0, block.startLine - 1 - contextLines), block.startLine - 1);
  const after = lines.slice(block.endLine, block.endLine + contextLines);
  return {
    blockId: block.id,
    startLine: block.startLine,
    endLine: block.endLine,
    currentText: block.currentText,
    incomingText: block.incomingText,
    baseText: block.baseText,
    contextBefore: before.join('\n'),
    contextAfter: after.join('\n'),
  };
}

/** The selected blocks of one draft, in file order, ready for the prompt. */
export function delegationBlocksForSelection(
  text: string,
  selectedBlockIds: readonly string[],
  markerLength?: number,
  contextLines: number = DELEGATION_CONTEXT_LINES,
): ConflictDelegateBlock[] {
  const wanted = new Set(selectedBlockIds);
  return parseConflictBlocks(text, markerLength)
    .blocks.filter((block) => wanted.has(block.id) && selectableBlock(block))
    .map((block) => delegationBlockFor(text, block, contextLines));
}

/** The prompt a delegation sends; it is also what the dialog previews. */
export function delegationPrompt(input: {
  requestId: string;
  path: string;
  mode: ConflictDelegationMode;
  instruction?: string;
  blocks?: ConflictDelegateBlock[];
  fileText?: string;
}): string {
  return formatConflictDelegationPrompt({
    requestId: input.requestId,
    path: input.path,
    mode: input.mode,
    instruction: input.instruction,
    blocks: input.blocks === undefined ? undefined : [...input.blocks],
    fileText: input.fileText,
  });
}

/** Why a send was refused, in words the panel can show without a switch. */
export function delegationFailureMessage(
  reason: ConflictDelegateFailureReason | undefined,
): string {
  switch (reason) {
    case 'no_active_session':
      return 'No agent session is open for this task. Start one and send the request again.';
    case 'session_not_running':
      return 'That session is not running. Resume it, or pick another session.';
    case 'session_belongs_to_another_task':
      return 'That session belongs to another task, so the request did not leave.';
    case 'unsupported_harness':
      return 'A plain shell cannot answer the proposal prompt. Pick an agent session.';
    default:
      return 'The request was not sent to the session.';
  }
}

/** What the panel says after a successful send. */
export function delegationSentNotice(sessionTitle: string | null): string {
  const where = sessionTitle === null ? 'the session' : sessionTitle;
  return `Sent to ${where}. Paste the JSON answer into Review Proposal when it arrives.`;
}

export interface ConflictDiffRow {
  kind: 'same' | 'remove' | 'add';
  text: string;
  /** 1-based line of the current draft; null on a line the proposal adds. */
  currentLine: number | null;
  /** 1-based line of the proposal; null on a line it removes. */
  proposalLine: number | null;
}

/** Beyond this the comparison degrades instead of allocating a huge table. */
const MAX_DIFF_CELLS = 1_000_000;

/**
 * A line-by-line comparison of the draft and a whole-file proposal. The last
 * element of a text that ends with a newline is the empty string, so a file
 * that lost or gained its final newline shows up as a change.
 */
export function diffLines(current: string, proposed: string): ConflictDiffRow[] {
  const left = current.split('\n');
  const right = proposed.split('\n');
  const rows: ConflictDiffRow[] = [];

  if (left.length * right.length > MAX_DIFF_CELLS) {
    left.forEach((text, index) =>
      rows.push({ kind: 'remove', text, currentLine: index + 1, proposalLine: null }),
    );
    right.forEach((text, index) =>
      rows.push({ kind: 'add', text, currentLine: null, proposalLine: index + 1 }),
    );
    return rows;
  }

  const width = right.length + 1;
  const table = new Uint32Array((left.length + 1) * width);
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        left[i] === right[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }

  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      rows.push({ kind: 'same', text: left[i]!, currentLine: i + 1, proposalLine: j + 1 });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
      rows.push({ kind: 'remove', text: left[i]!, currentLine: i + 1, proposalLine: null });
      i += 1;
    } else {
      rows.push({ kind: 'add', text: right[j]!, currentLine: null, proposalLine: j + 1 });
      j += 1;
    }
  }
  while (i < left.length) {
    rows.push({ kind: 'remove', text: left[i]!, currentLine: i + 1, proposalLine: null });
    i += 1;
  }
  while (j < right.length) {
    rows.push({ kind: 'add', text: right[j]!, currentLine: null, proposalLine: j + 1 });
    j += 1;
  }
  return rows;
}

/** `3 removed · 4 added` (or `no lines changed`) for the comparison header. */
export function diffSummary(rows: readonly ConflictDiffRow[]): string {
  const removed = rows.filter((row) => row.kind === 'remove').length;
  const added = rows.filter((row) => row.kind === 'add').length;
  if (removed === 0 && added === 0) return 'no lines changed';
  const parts: string[] = [];
  if (removed > 0) parts.push(`${removed} removed`);
  if (added > 0) parts.push(`${added} added`);
  return parts.join(' · ');
}

/** What the review step needs to know about the editor, without a store. */
export interface ProposalReviewContext {
  delegation: ConflictDelegationRequest | null;
  draftText: string;
  /** `revision` of the draft entry the answer is compared with. */
  revision: number;
  markerLength: number;
  readResult: ConflictReadResult | null;
  externalChange: boolean;
}

export type ProposalRejectionCode =
  | 'no_request'
  | 'external_change'
  | 'stale_snapshot'
  | 'stale_draft'
  | 'stale_blocks'
  | 'invalid_proposal';

export type ProposalReviewResult =
  | { ok: true; proposal: ConflictProposalState }
  | { ok: false; code: ProposalRejectionCode; error: string };

/**
 * Validates a pasted agent answer against the request that produced it.
 *
 * The answer is only accepted while the editor still holds the revision the
 * request was built on and the file and the index still have the same snapshot.
 * Anything else is refused with a message that says which of the two moved: an
 * answer is never applied by matching similar lines.
 */
export function reviewConflictProposal(
  context: ProposalReviewContext,
  rawJson: string,
): ProposalReviewResult {
  const request = context.delegation;
  if (request === null) {
    return {
      ok: false,
      code: 'no_request',
      error: 'This file has no delegation request, so there is no answer to review.',
    };
  }
  if (context.externalChange) {
    return {
      ok: false,
      code: 'external_change',
      error:
        'The file or its index changed on disk since the request was sent. Reload the conflict before importing a proposal.',
    };
  }
  if (requestSnapshotMoved(request, context.readResult)) {
    return {
      ok: false,
      code: 'stale_snapshot',
      error:
        'The file or its index is not the snapshot this request was built on. Reload the conflict and ask again.',
    };
  }
  if (context.revision !== request.draftRevision) {
    return {
      ok: false,
      code: 'stale_draft',
      error:
        'The draft changed after the request was sent, so the proposal no longer matches it. Ask the agent again.',
    };
  }
  if (request.mode === 'blocks') {
    const blocks = new Map(
      parseConflictBlocks(context.draftText, context.markerLength).blocks.map((block) => [
        block.id,
        block,
      ]),
    );
    const stillThere = request.selectedBlockIds.every((id) => {
      const block = blocks.get(id);
      return block !== undefined && selectableBlock(block);
    });
    if (request.selectedBlockIds.length === 0 || !stillThere) {
      return {
        ok: false,
        code: 'stale_blocks',
        error:
          'The conflict blocks the request named are not in the draft any more. Ask the agent again.',
      };
    }
  }

  const parsed = parseAndValidateProposal(rawJson, {
    requestId: request.requestId,
    mode: request.mode,
    selectedBlockIds: request.selectedBlockIds,
    markerLength: context.markerLength,
  });
  if (!parsed.ok) return { ok: false, code: 'invalid_proposal', error: parsed.error };

  const value: ConflictProposalValue =
    parsed.mode === 'file'
      ? { mode: 'file', replacementText: parsed.replacementText }
      : { mode: 'blocks', blocks: parsed.blocks };

  return {
    ok: true,
    proposal: {
      request,
      value,
      appliedBlockIds: [],
      draftRevision: context.revision,
    },
  };
}

/** The blocks of a proposal that were not written into the draft yet. */
export function proposalRemainingBlocks(
  proposal: ConflictProposalState,
): ReadonlyArray<{ blockId: string; replacement: string }> {
  if (proposal.value.mode !== 'blocks') return [];
  return proposal.value.blocks.filter((block) => !proposal.appliedBlockIds.includes(block.blockId));
}

/** The draft moved after the proposal was reviewed: nothing more can apply. */
export function proposalIsStale(proposal: ConflictProposalState, revision: number): boolean {
  return proposal.draftRevision !== revision;
}

/** The block of the draft a proposal entry replaces, for the comparison. */
export function currentProposalBlock(
  draftText: string,
  blockId: string,
  markerLength?: number,
): ConflictBlock | null {
  return (
    parseConflictBlocks(draftText, markerLength).blocks.find((block) => block.id === blockId) ??
    null
  );
}
