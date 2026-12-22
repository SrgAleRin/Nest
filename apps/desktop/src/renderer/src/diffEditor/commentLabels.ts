import type { CommentSide, CommentView } from '@nest/shared';

/**
 * Pure review-note helpers shared by the patch panel and the in-place editor.
 *
 * Nothing here touches CodeMirror: `DiffPanel` reads the labels and resets the
 * composer drafts on startup, so importing them must not pull the editor (and
 * with it all of `@codemirror/*`) into the renderer's startup bundle.
 */

/**
 * Text of the sent badge on an open note, or `null` when it shows none. Only an
 * open note that already went out is marked; a resolved one reads as resolved.
 */
export function commentSentBadgeLabel(
  comment: Pick<CommentView, 'sentAt' | 'sentSessionTitle' | 'status'>,
): string | null {
  if (comment.sentAt === null || comment.status !== 'open') return null;
  return comment.sentSessionTitle === null ? 'Sent' : `Sent · ${comment.sentSessionTitle}`;
}

/** The send action reads `Resend…` once an open note has been delivered. */
export function commentSendActionLabel(comment: Pick<CommentView, 'sentAt' | 'status'>): string {
  return comment.sentAt !== null && comment.status === 'open' ? 'Resend…' : 'Send to agent…';
}

/** One half-typed note and the composer session it was typed in. */
interface ComposerDraft {
  id: number;
  text: string;
}

/** The part of a composer the draft store keys and owns entries by. */
interface ComposerDraftOwner {
  filePath: string;
  side: CommentSide;
  id: number;
}

/**
 * Text typed into a composer, kept outside its widget.
 *
 * A `Shift+click` that extends the range replaces the widget (its `line` and
 * `endLine` changed), and a widget rebuild would otherwise drop the draft the
 * user had already typed. The session `id` is what stops that text from leaking
 * into the *next* composer: there is one entry per file and side, the session
 * that owns it overwrites it, and no other session ever reads it.
 */
const composerDrafts = new Map<string, ComposerDraft>();

function composerDraftKey(composer: Pick<ComposerDraftOwner, 'filePath' | 'side'>): string {
  return `${composer.filePath}\u0000${composer.side}`;
}

/**
 * Remembers what a composer session typed. One entry per file and side, owned
 * by the session that wrote it, so starting a new note in the same place never
 * leaves the old text behind.
 */
export function rememberDiffComposerDraft(
  composer: Pick<ComposerDraftOwner, 'filePath' | 'side' | 'id'>,
  text: string,
): void {
  composerDrafts.set(composerDraftKey(composer), { id: composer.id, text });
}

/** What this composer session typed; `''` when it typed nothing of its own. */
export function diffComposerDraft(
  composer: Pick<ComposerDraftOwner, 'filePath' | 'side' | 'id'>,
): string {
  const key = composerDraftKey(composer);
  const entry = composerDrafts.get(key);
  if (entry === undefined) return '';
  if (entry.id !== composer.id) {
    // The leftover of an earlier composer on this file and side: reading it is
    // exactly the leak this store avoids, so drop it here.
    composerDrafts.delete(key);
    return '';
  }
  return entry.text;
}

/** Forgets one session's text, never another session's entry. */
export function forgetDiffComposerDraft(
  composer: Pick<ComposerDraftOwner, 'filePath' | 'side' | 'id'>,
): void {
  const key = composerDraftKey(composer);
  const entry = composerDrafts.get(key);
  if (entry === undefined || entry.id === composer.id) composerDrafts.delete(key);
}

/** Drops every half-typed note; the panel calls this when it goes away. */
export function resetDiffComposerDrafts(): void {
  composerDrafts.clear();
}
