import type { RefObject } from 'react';
import { getChunks, getOriginalDoc } from '@codemirror/merge';
import type { Chunk } from '@codemirror/merge';
import { Facet, StateField, Text } from '@codemirror/state';
import type { EditorState, Extension, Range } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, WidgetType, gutter } from '@codemirror/view';
import type { DecorationSet } from '@codemirror/view';
import { commentAnchorLabel } from '@nest/shared';
import type { CommentSide, CommentView, ReviewComment } from '@nest/shared';

/**
 * Review notes inside the in-place diff editor: a `+` in a gutter of their own,
 * one block widget per saved thread, and one block widget for the composer.
 *
 * The editor is the only surface where a note can be anchored to a line of the
 * working file rather than to a row of a virtualised patch, so the geometry
 * lives here and is unit-tested without a DOM: `resolveInlineCommentPosition`
 * maps a note's stored `(line, side)` to a document position, and everything
 * else is DOM that is only built when a view is actually mounted.
 *
 * Two CodeMirror rules shape the file:
 *
 * - block widgets must come from a `StateField`, never a `ViewPlugin` (the view
 *   throws `Block decorations may not be specified via plugins`);
 * - a widget's `eq` decides whether its DOM survives a rebuild, so a textarea
 *   the user is typing in keeps its focus and its value while the document,
 *   the draft list or the handler closures change around it.
 */

/* ---------- geometry ---------- */

/** `line` inside `[1, lines]`, as every document position helper expects. */
function clampLine(line: number, lines: number): number {
  if (!Number.isFinite(line)) return 1;
  return Math.min(Math.max(1, Math.round(line)), Math.max(1, lines));
}

/**
 * The first chunk that holds `offset` in the baseline, or the first one after
 * it. A note on a line the diff no longer touches still belongs somewhere near
 * the change that swallowed it, so the search falls forward instead of giving
 * up on the first miss.
 */
function findChunk(chunks: readonly Chunk[], offset: number): Chunk | undefined {
  const inside = chunks.find(
    (chunk) => chunk.fromA <= offset && offset <= Math.max(chunk.fromA, chunk.endA),
  );
  return inside ?? chunks.find((chunk) => chunk.fromA > offset);
}

/**
 * Where a note on a deleted line is pinned in the editable document.
 *
 * `fromB` is the start of the text that replaced the deleted block: when it is
 * a line start, a widget with `side: -1` sits directly above it, right next to
 * the deleted chunk. An inline change starts mid-line, where a block widget
 * cannot go, so the note lands after the last line of the block instead.
 */
function oldSideAnchor(doc: Text, chunk: Chunk): number {
  const start = Math.min(Math.max(0, chunk.fromB), doc.length);
  if (doc.lineAt(start).from === start) return start;
  return doc.lineAt(Math.min(Math.max(0, chunk.endB), doc.length)).to;
}

/**
 * Document position of a note's thread.
 *
 * A note on the new side sits at the end of its line, where a widget with
 * `side: 1` renders right below it. A note on the old side has no line of its
 * own in a unified view: its baseline line is mapped through the chunks onto
 * the working file, and a note on a file with no chunks at all falls back to
 * the top of the document.
 */
export function resolveInlineCommentPosition(
  doc: Text,
  originalDoc: Text,
  chunks: readonly Chunk[],
  comment: Pick<ReviewComment, 'line' | 'side'>,
): number {
  if (comment.side === 'new') {
    return doc.line(clampLine(comment.line, doc.lines)).to;
  }
  const line = clampLine(comment.line, originalDoc.lines);
  const offset = originalDoc.line(line).from;
  const chunk = findChunk(chunks, offset);
  return chunk === undefined ? doc.line(1).to : oldSideAnchor(doc, chunk);
}

/** The baseline of the mounted merge view; empty when there is none. */
function mergeOriginalDoc(state: EditorState): Text {
  try {
    return getOriginalDoc(state);
  } catch {
    return Text.empty;
  }
}

/* ---------- public contract ---------- */

/** The draft note the panel is composing, as the editor draws it. */
export interface DiffCommentComposerState {
  filePath: string;
  /**
   * Identifies this composer session. A new `+` click starts a new one, a
   * `Shift+click` keeps it, and the typed text is stored against it so a fresh
   * draft never inherits the text of the one before it.
   */
  id: number;
  /** First line of the range; equals `endLine` for a single-line note. */
  line: number;
  endLine: number;
  side: CommentSide;
  /** The row was the staged side of a mixed view, which decides its anchor. */
  staged: boolean;
}

/**
 * Everything the widgets call back into. Handlers are read through a ref, so a
 * re-render of the panel never rebuilds the DOM of a thread the user is
 * reading, and the newest closure always wins.
 */
export interface DiffCommentsCallbacks {
  activeSessionTitle: string | null;
  busy: boolean;
  /** False while the file has unsaved edits: line numbers must match the disk. */
  canComment: boolean;
  /** `extend` is the `Shift+click` that grows the range instead of replacing it. */
  onOpenComposer: (line: number, extend: boolean) => void;
  onSubmitComposer: (body: string) => void;
  onCancelComposer: () => void;
  onSend: (comment: ReviewComment) => void;
  onResolve: (comment: ReviewComment) => void;
  onSaveEdit: (comment: ReviewComment, body: string) => void;
  onDelete: (comment: ReviewComment) => void;
}

/* ---------- DOM helpers ---------- */

const SVG_NS = 'http://www.w3.org/2000/svg';

/** The `PlusIcon` of the patch rows, at the size a gutter can hold. */
const PLUS_PATH = 'M8 3v10M3 8h10';
const SEND_PATH = 'M14 2 7 9M14 2l-4.5 12-2.5-5-5-2.5z';
const CHECK_PATH = 'm3 8.5 3 3 7-7';
const TRASH_PATHS = [
  'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8',
  'M6.8 7v4M9.2 7v4',
];

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

/** One inline icon, drawn with the same geometry as `components/Icons.tsx`. */
function icon(paths: readonly string[], size: number): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** A `.comment-action` button, with its icon in front of the label. */
function commentAction(
  label: string,
  className: string,
  onClick: () => void,
  paths?: readonly string[],
): HTMLButtonElement {
  const button = element('button', className);
  button.type = 'button';
  if (paths !== undefined) button.append(icon(paths, 11));
  button.append(document.createTextNode(label));
  button.addEventListener('click', (event) => {
    event.preventDefault();
    onClick();
  });
  return button;
}

/** A `Button` of `@nest/ui`, in the classes that component emits. */
function uiButton(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const button = element('button', className);
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', (event) => {
    event.preventDefault();
    onClick();
  });
  return button;
}

/* ---------- widgets ---------- */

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

/**
 * One saved note, drawn exactly like the patch row's `CommentThread` of
 * `DiffPanel.tsx`: same classes, same labels, same order of actions.
 */
class CommentThreadWidget extends WidgetType {
  private readonly comment: CommentView;
  private readonly activeSessionTitle: string | null;
  private readonly busy: boolean;
  private readonly callbacksRef: RefObject<DiffCommentsCallbacks>;

  constructor(
    comment: CommentView,
    activeSessionTitle: string | null,
    busy: boolean,
    callbacksRef: RefObject<DiffCommentsCallbacks>,
  ) {
    super();
    this.comment = comment;
    this.activeSessionTitle = activeSessionTitle;
    this.busy = busy;
    this.callbacksRef = callbacksRef;
  }

  /**
   * Rebuilds the decoration set without touching the DOM while the note, the
   * session and the busy flag are unchanged: an open `Edit` box survives a
   * reload of the draft list. The sent state is part of the comparison, so a
   * note that just went out redraws its badge and its button at once.
   */
  override eq(other: CommentThreadWidget): boolean {
    return (
      this.comment.id === other.comment.id &&
      this.comment.body === other.comment.body &&
      this.comment.status === other.comment.status &&
      this.comment.stale === other.comment.stale &&
      this.comment.scope === other.comment.scope &&
      this.comment.line === other.comment.line &&
      this.comment.endLine === other.comment.endLine &&
      this.comment.sentAt === other.comment.sentAt &&
      this.comment.sentSessionTitle === other.comment.sentSessionTitle &&
      this.activeSessionTitle === other.activeSessionTitle &&
      this.busy === other.busy
    );
  }

  /** The textarea of the edit box owns its events, not the editor. */
  override ignoreEvent(): boolean {
    return true;
  }

  override get estimatedHeight(): number {
    return 96;
  }

  override toDOM(): HTMLElement {
    const callbacksRef = this.callbacksRef;
    const comment = this.comment;
    const root = element(
      'div',
      `comment-thread${comment.status === 'resolved' ? ' resolved' : ''}`,
    );

    const head = element('div', 'comment-head');
    const status = element('span', `comment-status ${comment.status}`);
    status.textContent = comment.status;
    const anchor = element('span', 'comment-anchor');
    anchor.textContent = commentAnchorLabel(comment);
    head.append(status, anchor);
    // An open note that was already delivered shows where it went, so the user
    // can tell a fresh draft from one they sent and forgot about.
    const badge = commentSentBadgeLabel(comment);
    if (badge !== null) {
      const sent = element('span', 'comment-sent-badge');
      sent.textContent = badge;
      sent.title = `Sent at ${comment.sentAt}`;
      head.append(sent);
    }
    root.append(head);

    if (comment.stale) {
      const stale = element('div', 'comment-stale');
      stale.textContent =
        comment.sentAt === null
          ? 'The anchored line was removed or changed; this note may no longer apply.'
          : 'Code changed since this note was sent — it may already be addressed.';
      root.append(stale);
    }

    const body = element('div', 'comment-body');
    body.textContent = comment.body;
    root.append(body);

    const edit = element('div', 'comment-edit');
    edit.hidden = true;
    const textarea = element('textarea');
    textarea.rows = 3;
    const editActions = element('div', 'comment-actions');
    editActions.append(
      commentAction('Save', 'comment-action primary', () => save()),
      commentAction('Cancel', 'comment-action', () => closeEdit()),
    );
    edit.append(textarea, editActions);
    root.append(edit);

    function closeEdit(): void {
      edit.hidden = true;
      body.hidden = false;
    }

    function save(): void {
      const next = textarea.value.trim();
      if (next.length === 0 || next === comment.body) {
        closeEdit();
        return;
      }
      callbacksRef.current.onSaveEdit(comment, next);
      closeEdit();
    }

    textarea.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        save();
        return;
      }
      // `CenterPane` closes the whole Diff tab on Escape: the edit box only
      // closes itself and stops the key before the document sees it.
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeEdit();
      }
    });

    const actions = element('div', 'comment-actions');
    const send = commentAction(
      commentSendActionLabel(comment),
      'comment-action primary',
      () => callbacksRef.current.onSend(comment),
      [SEND_PATH],
    );
    send.disabled = this.busy;
    send.title =
      this.activeSessionTitle === null
        ? 'Send to an agent or copy to the clipboard'
        : `Send to an agent (default: ${this.activeSessionTitle})`;
    const editButton = commentAction('Edit', 'comment-action', () => {
      textarea.value = comment.body;
      body.hidden = true;
      edit.hidden = false;
      textarea.focus();
    });
    editButton.disabled = this.busy;
    const resolve = commentAction(
      comment.status === 'resolved' ? 'Reopen' : 'Resolve',
      'comment-action',
      () => callbacksRef.current.onResolve(comment),
      [CHECK_PATH],
    );
    resolve.disabled = this.busy;
    const remove = commentAction(
      'Delete',
      'comment-action danger',
      () => callbacksRef.current.onDelete(comment),
      TRASH_PATHS,
    );
    remove.disabled = this.busy;
    actions.append(send, editButton, resolve, remove);
    root.append(actions);

    return root;
  }
}

/** One half-typed note and the composer session it was typed in. */
interface ComposerDraft {
  id: number;
  text: string;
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

function composerDraftKey(composer: Pick<DiffCommentComposerState, 'filePath' | 'side'>): string {
  return `${composer.filePath}\u0000${composer.side}`;
}

/**
 * Remembers what a composer session typed. One entry per file and side, owned
 * by the session that wrote it, so starting a new note in the same place never
 * leaves the old text behind.
 */
export function rememberDiffComposerDraft(
  composer: Pick<DiffCommentComposerState, 'filePath' | 'side' | 'id'>,
  text: string,
): void {
  composerDrafts.set(composerDraftKey(composer), { id: composer.id, text });
}

/** What this composer session typed; `''` when it typed nothing of its own. */
export function diffComposerDraft(
  composer: Pick<DiffCommentComposerState, 'filePath' | 'side' | 'id'>,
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
function forgetDiffComposerDraft(
  composer: Pick<DiffCommentComposerState, 'filePath' | 'side' | 'id'>,
): void {
  const key = composerDraftKey(composer);
  const entry = composerDrafts.get(key);
  if (entry === undefined || entry.id === composer.id) composerDrafts.delete(key);
}

/** Drops every half-typed note; the panel calls this when it goes away. */
export function resetDiffComposerDrafts(): void {
  composerDrafts.clear();
}

/** The draft note being written, in the same markup as the patch row's form. */
class CommentComposerWidget extends WidgetType {
  private readonly composer: DiffCommentComposerState;
  private readonly busy: boolean;
  private readonly callbacksRef: RefObject<DiffCommentsCallbacks>;

  constructor(
    composer: DiffCommentComposerState,
    busy: boolean,
    callbacksRef: RefObject<DiffCommentsCallbacks>,
  ) {
    super();
    this.composer = composer;
    this.busy = busy;
    this.callbacksRef = callbacksRef;
  }

  /**
   * `draft` is deliberately missing: the textarea owns its value, so typing
   * never recreates the widget and never loses the caret.
   */
  override eq(other: CommentComposerWidget): boolean {
    return (
      this.composer.filePath === other.composer.filePath &&
      this.composer.id === other.composer.id &&
      this.composer.line === other.composer.line &&
      this.composer.endLine === other.composer.endLine &&
      this.composer.side === other.composer.side &&
      this.busy === other.busy
    );
  }

  override ignoreEvent(): boolean {
    return true;
  }

  override get estimatedHeight(): number {
    return 128;
  }

  override toDOM(): HTMLElement {
    const callbacksRef = this.callbacksRef;
    const composer = this.composer;
    const draft = diffComposerDraft(composer);

    const root = element('div', 'comment-composer');

    const head = element('div', 'comment-composer-head');
    // The composer only ever writes a line note, so its anchor is line-scoped.
    head.append(document.createTextNode(`${commentAnchorLabel({ ...composer, scope: 'line' })} `));
    const side = element('span', 'muted');
    side.textContent = `(${composer.side} line)`;
    head.append(side);
    root.append(head);

    const textarea = element('textarea');
    textarea.rows = 3;
    textarea.placeholder = 'Leave a review note…';
    textarea.value = draft;
    root.append(textarea);

    const hint = element('div', 'comment-composer-hint');
    hint.textContent = 'Shift+click another + to extend the range; Esc cancels.';
    root.append(hint);

    const actions = element('div', 'comment-composer-actions');
    const forget = (): void => forgetDiffComposerDraft(composer);
    const cancel = (): void => {
      forget();
      callbacksRef.current.onCancelComposer();
    };
    const submit = (): void => {
      const body = textarea.value.trim();
      if (body.length === 0) return;
      forget();
      callbacksRef.current.onSubmitComposer(body);
    };
    const add = uiButton('Add comment', 'btn btn-primary btn-sm', submit);
    add.disabled = this.busy || textarea.value.trim().length === 0;
    actions.append(add, uiButton('Cancel', 'btn btn-ghost btn-sm', cancel));
    root.append(actions);

    textarea.addEventListener('input', () => {
      rememberDiffComposerDraft(composer, textarea.value);
      add.disabled = this.busy || textarea.value.trim().length === 0;
    });
    textarea.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        submit();
        return;
      }
      // The composer owns Escape: the tab stays open, only the draft closes.
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    });

    // The widget is mounted by the editor, not by React: mount is the only
    // moment at which the textarea exists and can take the caret.
    queueMicrotask(() => textarea.focus());

    return root;
  }
}

/* ---------- gutter ---------- */

/** The `+` of one line: the only way to start a note in the editor. */
class CommentAddMarker extends GutterMarker {
  private readonly lineNumber: number;
  private readonly canComment: boolean;
  private readonly callbacksRef: RefObject<DiffCommentsCallbacks>;

  constructor(
    lineNumber: number,
    canComment: boolean,
    callbacksRef: RefObject<DiffCommentsCallbacks>,
  ) {
    super();
    this.lineNumber = lineNumber;
    this.canComment = canComment;
    this.callbacksRef = callbacksRef;
  }

  override eq(other: CommentAddMarker): boolean {
    return this.lineNumber === other.lineNumber && this.canComment === other.canComment;
  }

  override toDOM(): HTMLElement {
    const lineNumber = this.lineNumber;
    const callbacksRef = this.callbacksRef;
    const button = element(
      'button',
      `diff-comment-btn cm-comment-add-btn${this.canComment ? '' : ' cm-comment-add-btn-off'}`,
    );
    button.type = 'button';
    button.append(icon([PLUS_PATH], 12));
    button.disabled = !this.canComment;
    button.setAttribute('aria-label', `Comment on new line ${lineNumber}`);
    button.title = this.canComment
      ? `Comment on new line ${lineNumber} (Shift+click to extend a range)`
      : 'Save changes before commenting';
    // The gutter sits next to the text: pressing the button must not move the
    // cursor or start a selection in the document below it.
    button.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener('click', (event) => {
      if (!callbacksRef.current.canComment) return;
      callbacksRef.current.onOpenComposer(lineNumber, event.shiftKey);
    });
    return button;
  }
}

/**
 * The `+` column. One marker per line, cached by line number: CodeMirror
 * compares markers by identity, so a cached marker means a scrolling gutter
 * reuses the same button instead of rebuilding it on every frame.
 */
function commentAddGutter(callbacksRef: RefObject<DiffCommentsCallbacks>): Extension {
  const markers = new Map<number, GutterMarker>();
  return gutter({
    class: 'cm-comment-gutter',
    lineMarker(view, line) {
      const lineNumber = view.state.doc.lineAt(line.from).number;
      const cached = markers.get(lineNumber);
      if (cached !== undefined) return cached;
      const marker = new CommentAddMarker(
        lineNumber,
        callbacksRef.current.canComment,
        callbacksRef,
      );
      markers.set(lineNumber, marker);
      return marker;
    },
  });
}

/* ---------- decorations ---------- */

const selectedLine = Decoration.line({ class: 'diff-line-selected' });

interface DiffCommentsConfig {
  comments: readonly CommentView[];
  composer: DiffCommentComposerState | null;
  callbacksRef: RefObject<DiffCommentsCallbacks>;
}

/**
 * The one config of the mounted editor. A facet, not a closure, so the field
 * below can stay the same instance across reconfigurations: the decoration set
 * is rebuilt, the field itself is not swapped for a new one.
 */
const commentsConfig = Facet.define<DiffCommentsConfig, DiffCommentsConfig | null>({
  combine: (values) => values[values.length - 1] ?? null,
});

/**
 * Threads, the composer and the highlighted range, in one set.
 *
 * Everything is position-derived from the state that is passed in, which is why
 * a document change rebuilds the whole set instead of mapping it: block widgets
 * map badly over insertions at their own position, and the chunk geometry of
 * the merge view is only correct for the new document. Unchanged widgets are
 * `eq` and keep their DOM, so the rebuild is invisible.
 */
function buildDecorations(state: EditorState): DecorationSet {
  const config = state.facet(commentsConfig);
  if (config === null) return Decoration.none;

  const { comments, composer, callbacksRef } = config;
  const doc = state.doc;
  const ranges: Range<Decoration>[] = [];
  const activeSessionTitle = callbacksRef.current.activeSessionTitle;
  const busy = callbacksRef.current.busy;

  if (composer !== null && composer.side === 'new') {
    const first = clampLine(composer.line, doc.lines);
    const last = clampLine(composer.endLine, doc.lines);
    for (let number = first; number <= last; number += 1) {
      ranges.push(selectedLine.range(doc.line(number).from));
    }
  }

  if (comments.length > 0 || composer !== null) {
    const originalDoc = mergeOriginalDoc(state);
    const chunks = getChunks(state)?.chunks ?? [];
    for (const comment of comments) {
      // A file note is drawn by the panel under the file header, never pinned
      // to a line: skip it even if a future caller passes one in.
      if (comment.scope === 'file') continue;
      const position = resolveInlineCommentPosition(doc, originalDoc, chunks, comment);
      ranges.push(
        Decoration.widget({
          widget: new CommentThreadWidget(comment, activeSessionTitle, busy, callbacksRef),
          block: true,
          side: comment.side === 'old' ? -1 : 1,
        }).range(position),
      );
    }
    if (composer !== null) {
      const position =
        composer.side === 'new'
          ? doc.line(clampLine(composer.endLine, doc.lines)).to
          : resolveInlineCommentPosition(doc, originalDoc, chunks, composer);
      ranges.push(
        Decoration.widget({
          widget: new CommentComposerWidget(composer, busy, callbacksRef),
          block: true,
          side: composer.side === 'old' ? -1 : 1,
        }).range(position),
      );
    }
  }

  // `sort` keeps `Decoration.set` from rejecting ranges that share a line: two
  // notes on one line and the line highlight itself all start at the same spot.
  return Decoration.set(ranges, true);
}

/**
 * The decoration set of the comments, provided to the editor.
 *
 * Exported for the headless test: block widgets are the one piece of this
 * extension that CodeMirror validates at state-build time, so a test can prove
 * the field is well formed without a DOM.
 */
export const diffCommentsDecorations = StateField.define<DecorationSet>({
  create: (state) => buildDecorations(state),
  update(value, tr) {
    const configChanged = tr.startState.facet(commentsConfig) !== tr.state.facet(commentsConfig);
    if (tr.docChanged || configChanged) return buildDecorations(tr.state);
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/**
 * The whole Stage 4 surface of the in-place editor.
 *
 * `comments` are the notes that belong on a visible line of this file; notes
 * core placed outside the patch or kept as stale are the panel's own business.
 * Recreate the extension when either list or the composer changes — the
 * `extraCompartment` of the editor reconfigures without losing the document,
 * the undo history or the cursor.
 */
export function createDiffCommentsExtension(config: {
  comments: readonly CommentView[];
  composer: DiffCommentComposerState | null;
  callbacksRef: RefObject<DiffCommentsCallbacks>;
}): Extension {
  return [
    commentsConfig.of({
      comments: config.comments,
      composer: config.composer,
      callbacksRef: config.callbacksRef,
    }),
    diffCommentsDecorations,
    commentAddGutter(config.callbacksRef),
  ];
}
