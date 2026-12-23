import {
  formatConflictDelegationPrompt,
  isLiveSessionStatus,
  isShellHarnessId,
  parseConflictBlocks,
  parseConflictRanges,
  type ConflictBlock,
  type ConflictRange,
  type ConflictDelegateBlock,
  type ConflictDelegateFailureReason,
  type ConflictDelegationMode,
  type ConflictOperation,
  type Session,
} from '@nest/shared';

/**
 * Agent delegation for the manual conflict editor.
 *
 * Everything here is a pure function of plain data: which sessions may act, how
 * much context goes to the agent and what the prompt looks like. The panel only
 * renders the result and `useConflictDelegation` only sends it; no function in
 * this file reads a file, writes one or touches git.
 *
 * The agent edits the working files itself, so nothing comes back: there is no
 * answer to validate and no proposal to apply. Only `mode: 'blocks'` sends text,
 * and only the blocks the user ticked.
 */

export type { ConflictDelegationMode } from '@nest/shared';

/** Lines of untouched code around a selected block that the agent also sees. */
export const DELEGATION_CONTEXT_LINES = 5;

/**
 * The sessions a conflict may be delegated to: agent profiles of this task that
 * are live. A plain shell is never offered (it cannot act on the prompt the way
 * an agent does) and a stopped session has no PTY to write into. A session that
 * is still starting already has its PTY, so it is offered too, exactly like the
 * `Ask Agent` composer does.
 */
export function eligibleDelegationSessions(
  sessions: readonly Session[],
  taskId: string,
): Session[] {
  return sessions.filter(
    (session) =>
      session.taskId === taskId &&
      !isShellHarnessId(session.harnessId) &&
      isLiveSessionStatus(session.status),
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
  return liveBlockSelectionIn(parseConflictBlocks(draftText, markerLength).blocks, selected);
}

/**
 * The same selection from blocks that were already parsed, so a keystroke that
 * has the parsed draft at hand does not parse it again.
 */
export function liveBlockSelectionIn(
  blocks: readonly ConflictBlock[],
  selected: readonly string[],
): string[] {
  if (selected.length === 0) return [];
  const byId = new Map(blocks.map((block) => [block.id, block]));
  return selected.filter((id) => {
    const block = byId.get(id);
    return block !== undefined && selectableBlock(block);
  });
}

/** One line of the compact context shown around a conflict block. */
export interface ConflictContextLine {
  text: string;
  inBlock: boolean;
}

/** Lines before `endOffset` (a line start), nearest first then reversed. */
function linesBeforeOffset(text: string, endOffset: number, count: number): string[] {
  const lines: string[] = [];
  let cursor = endOffset;
  while (lines.length < count && cursor > 0) {
    const lineEnd = cursor - 1;
    const previousNewline = lineEnd > 0 ? text.lastIndexOf('\n', lineEnd - 1) : -1;
    const lineStart = previousNewline + 1;
    lines.push(text.slice(lineStart, lineEnd));
    cursor = lineStart;
  }
  return lines.reverse();
}

/** Lines starting at `startOffset`, up to `count` lines. */
function linesAfterOffset(text: string, startOffset: number, count: number): string[] {
  const lines: string[] = [];
  let cursor = startOffset;
  while (lines.length < count && cursor < text.length) {
    const newline = text.indexOf('\n', cursor);
    const lineEnd = newline === -1 ? text.length : newline;
    lines.push(text.slice(cursor, lineEnd));
    if (newline === -1) break;
    cursor = newline + 1;
  }
  return lines;
}

/** Lines of the range itself, from its opening marker to its closing marker. */
function linesInRange(text: string, start: number, end: number): string[] {
  const lines: string[] = [];
  let cursor = start;
  while (cursor < end) {
    const newline = text.indexOf('\n', cursor);
    const hasNewline = newline !== -1 && newline < end;
    const lineEnd = hasNewline ? newline : Math.min(end, text.length);
    lines.push(text.slice(cursor, lineEnd));
    if (!hasNewline) break;
    cursor = newline + 1;
  }
  return lines;
}

/** Plain ±context lines around one range, with the block's own lines marked. */
export function conflictContextLines(
  text: string,
  range: ConflictRange,
  contextLines: number = 3,
): ConflictContextLine[] {
  return [
    ...linesBeforeOffset(text, range.start, contextLines).map((line) => ({
      text: line,
      inBlock: false,
    })),
    ...linesInRange(text, range.start, range.end).map((line) => ({
      text: line,
      inBlock: true,
    })),
    ...linesAfterOffset(text, range.end, contextLines).map((line) => ({
      text: line,
      inBlock: false,
    })),
  ];
}

function delegationBlockFromRange(
  text: string,
  block: ConflictBlock,
  range: ConflictRange | undefined,
  contextLines: number,
): ConflictDelegateBlock {
  const contextBefore =
    range === undefined ? '' : linesBeforeOffset(text, range.start, contextLines).join('\n');
  const contextAfter =
    range === undefined ? '' : linesAfterOffset(text, range.end, contextLines).join('\n');
  return {
    blockId: block.id,
    startLine: block.startLine,
    endLine: block.endLine,
    currentText: block.currentText,
    incomingText: block.incomingText,
    baseText: block.baseText,
    contextBefore,
    contextAfter,
  };
}

/** One block as the agent receives it: both sides plus limited context. */
export function delegationBlockFor(
  text: string,
  block: ConflictBlock,
  contextLines: number = DELEGATION_CONTEXT_LINES,
): ConflictDelegateBlock {
  const range = parseConflictRanges(text).ranges.find(
    (candidate) => candidate.block.id === block.id,
  );
  return delegationBlockFromRange(text, block, range, contextLines);
}

/** The selected blocks of one draft, in file order, ready for the prompt. */
export function delegationBlocksForSelection(
  text: string,
  selectedBlockIds: readonly string[],
  markerLength?: number,
  contextLines: number = DELEGATION_CONTEXT_LINES,
): ConflictDelegateBlock[] {
  if (selectedBlockIds.length === 0) return [];
  return delegationBlocksForRanges(
    text,
    parseConflictRanges(text, markerLength).ranges,
    selectedBlockIds,
    contextLines,
  );
}

/**
 * The selected blocks from ranges the panel already parsed, so a keystroke
 * never re-parses the draft for delegation context.
 */
export function delegationBlocksForRanges(
  text: string,
  ranges: readonly ConflictRange[],
  selectedBlockIds: readonly string[],
  contextLines: number = DELEGATION_CONTEXT_LINES,
): ConflictDelegateBlock[] {
  if (selectedBlockIds.length === 0) return [];
  const wanted = new Set(selectedBlockIds);
  return ranges
    .filter((range) => wanted.has(range.block.id) && selectableBlock(range.block))
    .map((range) => delegationBlockFromRange(text, range.block, range, contextLines));
}

/**
 * The same list from blocks that were already parsed: context is still built
 * from the ranges of the draft, not by splitting the whole file per block.
 */
export function delegationBlocksForBlocks(
  text: string,
  blocks: readonly ConflictBlock[],
  selectedBlockIds: readonly string[],
  contextLines: number = DELEGATION_CONTEXT_LINES,
): ConflictDelegateBlock[] {
  if (selectedBlockIds.length === 0) return [];
  const ranges = parseConflictRanges(text).ranges;
  const byId = new Map(ranges.map((range) => [range.block.id, range]));
  const wanted = new Set(selectedBlockIds);
  return blocks
    .filter((block) => wanted.has(block.id) && selectableBlock(block))
    .map((block) => delegationBlockFromRange(text, block, byId.get(block.id), contextLines));
}

/** The prompt a delegation sends; it is also what the dialog previews. */
export function delegationPrompt(input: {
  mode: ConflictDelegationMode;
  paths: readonly string[];
  operation?: ConflictOperation;
  instruction?: string;
  blocks?: readonly ConflictDelegateBlock[];
}): string {
  return formatConflictDelegationPrompt(input);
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
      return 'A plain shell cannot resolve conflicts. Pick an agent session.';
    default:
      return 'The request was not sent to the session.';
  }
}

/** What the panel says after a successful send. */
export function delegationSentNotice(sessionLabel: string | null): string {
  const where = sessionLabel === null ? 'the session' : sessionLabel;
  return `Sent conflict resolution task to ${where}. Review the edited files and mark them resolved when ready.`;
}
