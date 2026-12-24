import {
  DEFAULT_DIFF_MODE,
  isShellHarnessId,
  commentAnchorLabel,
  isLiveSessionStatus,
  newId,
  nowIso,
  sanitizeTerminalText,
  type CommentAnchorMode,
  type CommentBulkAction,
  type CommentOutsideReason,
  type CommentPlacement,
  type CommentSide,
  type CommentStatus,
  type CommentView,
  type DiffFile,
  type DiffLine,
  type DiffMode,
  type GitDiff,
  type ReviewComment,
  type Task,
} from '@nest/shared';
import type { Db } from '../db/database.js';
import { NestError } from '../errors.js';
import {
  readSideLines,
  sidesFor,
  workspaceRelative,
  type AnchorDescriptor,
  type SideSource,
} from '../git/sides.js';
import { anchorBlockText, findAnchorLine } from './anchor.js';
import { toComment, toCommentAnchorMode, type CommentRow } from './rows.js';
import type { GitService } from './git.js';
import type { SessionService } from './sessions.js';
import type { TaskService } from './tasks.js';

/**
 * Context rows a whole-tree diff leaves around a change (`--unified=3`). A
 * single-file diff draws eighty, so its anchors are narrowed back to this.
 */
const WHOLE_DIFF_CONTEXT = 3;

export interface CommentAnchorInput {
  /** Comparison the commented line numbers came from. */
  mode: CommentAnchorMode;
  /** Base ref of the comparison on screen; used by `base`, and the old side of `branch`. */
  baseRef?: string | null;
  /** New side ref of a branch-diff note; null/omitted means the worktree. */
  headRef?: string | null;
  /** The commented row was the staged side of a `both` view. */
  staged?: boolean;
}

export type CreateCommentInput =
  | {
      taskId: string;
      filePath: string;
      /** `line` when omitted. */
      scope?: 'line';
      line: number;
      endLine?: number;
      side: CommentSide;
      body: string;
      anchor?: CommentAnchorInput;
    }
  /**
   * A note about the whole file: it stores no anchor and is never re-anchored,
   * so it carries none of the line fields.
   */
  | { taskId: string; filePath: string; scope: 'file'; body: string };

export type CommentSendFailure =
  'no_active_session' | 'session_not_running' | 'session_belongs_to_another_task';

export interface CommentSendResult {
  sent: boolean;
  reason?: CommentSendFailure;
  /** Formatted note, also when nothing was sent: the panel copies it instead. */
  text: string;
}

export class CommentsService {
  constructor(
    private readonly db: Db,
    private readonly tasks: TaskService,
    private readonly sessions: SessionService,
    private readonly git: GitService,
  ) {}

  /**
   * Every saved note of the task, re-anchored against the content of the side
   * it was written on, plus where it belongs in the requested view: on a
   * visible row, stale, or outside the patch with the reason.
   *
   * A note is never dropped because its hunk left the current diff (staged,
   * committed, another mode): it is real, so it stays listed and sendable.
   */
  async list(
    taskId: string,
    options: { mode?: CommentAnchorMode; path?: string | undefined } = {},
  ): Promise<CommentView[]> {
    const task = this.tasks.get(taskId);
    const comments = await this.readAnchoredComments(task);
    const placements = await this.place(
      taskId,
      options.mode ?? DEFAULT_DIFF_MODE,
      comments,
      options.path,
    );
    return comments.map((comment, index) => ({
      ...comment,
      placement: placements[index] ?? { kind: 'inline' },
    }));
  }

  private async readAnchoredComments(task: Task, openOnly = false): Promise<ReviewComment[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM review_comments WHERE task_id = ? AND (? = 0 OR status = 'open')
         ORDER BY file_path, line, created_at`,
      )
      .all(task.id, Number(openOnly)) as unknown as CommentRow[];

    const contentCache = new Map<string, Promise<string[] | null>>();
    const comments: ReviewComment[] = [];

    // Every side read starts first, then the rows are walked: a note's file and
    // side are independent of the next note's, so awaiting them one after the
    // other costs one spawn or file read per note on the way to the first row.
    for (const row of rows) {
      if (!row.anchor_text) continue;
      const source = sourceForRow(row);
      if (!source) continue;
      const cacheKey = `${row.file_path}\u0000${sourceKey(source)}`;
      if (contentCache.has(cacheKey)) continue;
      const lines = readSideLines(task.workspacePath, row.file_path, source);
      // A refusal (a link leaving the workspace) is raised at the row that owns
      // it, not as an unhandled rejection while earlier rows are still awaited.
      void lines.catch(() => {});
      contentCache.set(cacheKey, lines);
    }

    for (const row of rows) {
      const comment = toComment(row);
      if (!row.anchor_text) {
        comments.push(comment);
        continue;
      }

      const source = sourceForRow(row);
      if (!source) {
        comments.push({ ...comment, stale: true });
        continue;
      }

      const content = await contentCache.get(`${row.file_path}\u0000${sourceKey(source)}`)!;

      const length = comment.endLine - comment.line + 1;
      const line = content ? findAnchorLine(content, row.anchor_text, comment.line) : null;
      if (line === null) {
        comments.push({ ...comment, stale: true });
        continue;
      }
      if (line === comment.line) {
        comments.push(comment);
        continue;
      }

      // The text moved: follow it and keep the same range length.
      const endLine = line + length - 1;
      this.db
        .prepare('UPDATE review_comments SET line = ?, end_line = ? WHERE id = ?')
        .run(line, endLine, row.id);
      comments.push({ ...comment, line, endLine });
    }

    comments.sort(
      (a, b) =>
        a.filePath.localeCompare(b.filePath) ||
        // The note about the whole file is drawn on its header, above the rows.
        scopeWeight(a) - scopeWeight(b) ||
        a.line - b.line ||
        a.createdAt.localeCompare(b.createdAt),
    );

    return comments;
  }

  get(commentId: string): ReviewComment {
    const row = this.db.prepare('SELECT * FROM review_comments WHERE id = ?').get(commentId) as
      CommentRow | undefined;
    if (!row) throw new NestError('comment_not_found', `Comment ${commentId} was not found`);
    return toComment(row);
  }

  async create(input: CreateCommentInput): Promise<ReviewComment> {
    const task = this.tasks.get(input.taskId);

    if (input.scope === 'file') {
      // A file note has nothing to read: no side, no anchor text. The path is
      // still checked, because the note is stored against the workspace.
      if (workspaceRelative(input.filePath) === null) {
        throw new NestError('invalid_path', 'A file note must stay inside the workspace');
      }
      return this.insertComment({
        taskId: input.taskId,
        filePath: input.filePath,
        line: 1,
        endLine: 1,
        side: 'new',
        body: input.body,
        anchorText: null,
        descriptor: null,
        scope: 'file',
      });
    }

    const endLine = Math.max(input.line, input.endLine ?? input.line);
    const descriptor = this.descriptorFor(task.baseRef, input.anchor);
    const sides = sidesFor(descriptor);

    // The line text is stored as the anchor: it is what re-anchoring follows
    // after the file changes. Without readable content the comment still works,
    // it just cannot move.
    const lines = await readSideLines(task.workspacePath, input.filePath, sides[input.side]);
    const anchorText = lines ? anchorBlockText(lines, input.line, endLine) : null;

    return this.insertComment({
      taskId: input.taskId,
      filePath: input.filePath,
      line: input.line,
      endLine,
      side: input.side,
      body: input.body,
      anchorText,
      descriptor,
      scope: 'line',
    });
  }

  /** One insert for both scopes: only the anchor columns differ. */
  private insertComment(input: {
    taskId: string;
    filePath: string;
    line: number;
    endLine: number;
    side: CommentSide;
    body: string;
    anchorText: string | null;
    /** Null for a file note: it is anchored to nothing. */
    descriptor: AnchorDescriptor | null;
    scope: 'line' | 'file';
  }): ReviewComment {
    const id = newId();
    const timestamp = nowIso();
    this.db
      .prepare(
        `INSERT INTO review_comments
           (id, task_id, file_path, line, end_line, anchor_text, side, body, status,
            anchor_mode, anchor_base, anchor_head, anchor_staged, created_at, updated_at, scope)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.filePath,
        input.line,
        input.endLine,
        input.anchorText,
        input.side,
        input.body,
        input.descriptor?.mode ?? null,
        input.descriptor?.baseRef ?? null,
        input.descriptor?.headRef ?? null,
        input.descriptor?.staged ? 1 : 0,
        timestamp,
        timestamp,
        input.scope,
      );
    return this.get(id);
  }

  update(commentId: string, patch: { body?: string; status?: CommentStatus }): ReviewComment {
    const existing = this.get(commentId);
    const body = patch.body ?? existing.body;
    const status = patch.status ?? existing.status;
    const timestamp = nowIso();
    if (body === existing.body) {
      // Only the status moved: the note was already sent to that agent.
      this.db
        .prepare('UPDATE review_comments SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, timestamp, commentId);
      return this.get(commentId);
    }

    // An edited body is a different request, so the sent state is cleared: the
    // note counts as unsent again and `Send unsent` picks it up.
    this.db
      .prepare(
        `UPDATE review_comments
           SET body = ?, status = ?, updated_at = ?,
               sent_at = NULL, sent_session_id = NULL, sent_session_title = NULL
         WHERE id = ?`,
      )
      .run(body, status, timestamp, commentId);
    return this.get(commentId);
  }

  remove(commentId: string): void {
    this.get(commentId);
    this.db.prepare('DELETE FROM review_comments WHERE id = ?').run(commentId);
  }

  /**
   * Sends one note to a session. A missing or finished session is reported,
   * never dropped: the caller keeps the formatted text and offers the
   * clipboard (product §5.4, step 8).
   */
  send(commentId: string, sessionId?: string): CommentSendResult {
    const comment = this.get(commentId);
    const task = this.tasks.get(comment.taskId);
    const text = formatSendText(comment);

    let target;
    try {
      target = sessionId
        ? this.sessions.get(sessionId)
        : this.sessions.activeForTask(comment.taskId, { agentOnly: true });
    } catch (error) {
      if (!(error instanceof NestError) || error.code !== 'session_not_found') throw error;
      return { sent: false, reason: 'session_not_running', text };
    }

    if (!target) {
      return { sent: false, reason: 'no_active_session', text };
    }
    if (target.taskId !== task.id) {
      return { sent: false, reason: 'session_belongs_to_another_task', text };
    }
    if (isShellHarnessId(target.harnessId)) {
      return { sent: false, reason: 'no_active_session', text };
    }
    if (!isLiveSessionStatus(target.status)) {
      return { sent: false, reason: 'session_not_running', text };
    }

    try {
      const prompt = sanitizeTerminalText(text).replace(/\r\n?/g, '\n');
      this.sessions.writeText(target.id, prompt, { singleSubmission: true });
    } catch (error) {
      if (!(error instanceof NestError) || error.code !== 'session_not_running') throw error;
      return { sent: false, reason: 'session_not_running', text };
    }
    this.markSent({
      commentIds: [comment.id],
      sessionId: target.id,
      sessionTitle: target.title,
    });
    return { sent: true, text };
  }

  /**
   * Records that these notes reached an agent. The title is stored next to the
   * id because a session tab can be gone long before the note is.
   */
  markSent(input: {
    commentIds: readonly string[];
    sessionId?: string | undefined;
    sessionTitle?: string | undefined;
  }): { updated: number } {
    const commentIds = [...new Set(input.commentIds)];
    if (commentIds.length === 0) return { updated: 0 };

    const sessionTitle = input.sessionTitle ?? this.sessionTitle(input.sessionId);
    const timestamp = nowIso();
    const statement = this.db.prepare(
      `UPDATE review_comments
         SET sent_at = ?, sent_session_id = ?, sent_session_title = ?, updated_at = ?
       WHERE id = ?`,
    );
    // One transaction for the whole batch: WAL would otherwise fsync per row.
    return this.inTransaction(() => {
      let updated = 0;
      for (const commentId of commentIds) {
        const result = statement.run(
          timestamp,
          input.sessionId ?? null,
          sessionTitle,
          timestamp,
          commentId,
        );
        updated += Number(result.changes);
      }
      return { updated };
    });
  }

  /** Runs synchronous row writes as one atomic batch. */
  private inTransaction<T>(work: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // preserve original error
      }
      throw error;
    }
  }

  /** Title of a live session, or null when it is gone; never a hard failure. */
  private sessionTitle(sessionId: string | undefined): string | null {
    if (sessionId === undefined) return null;
    try {
      return this.sessions.get(sessionId).title;
    } catch (error) {
      if (!(error instanceof NestError) || error.code !== 'session_not_found') throw error;
      return null;
    }
  }

  async sendAll(
    taskId: string,
    sessionId?: string,
  ): Promise<CommentSendResult & { count: number }> {
    const task = this.tasks.get(taskId);
    const comments = await this.readAnchoredComments(task, true);
    const count = comments.length;
    if (count === 0) return { count, sent: false, text: '' };

    const text = comments.map(formatSendText).join('\n');
    let target;
    try {
      target = sessionId
        ? this.sessions.get(sessionId)
        : this.sessions.activeForTask(taskId, { agentOnly: true });
    } catch (error) {
      if (!(error instanceof NestError) || error.code !== 'session_not_found') throw error;
      return { count, sent: false, reason: 'session_not_running', text };
    }
    if (!target) return { count, sent: false, reason: 'no_active_session', text };
    if (target.taskId !== taskId) {
      return { count, sent: false, reason: 'session_belongs_to_another_task', text };
    }
    if (isShellHarnessId(target.harnessId)) {
      return { count, sent: false, reason: 'no_active_session', text };
    }
    if (!isLiveSessionStatus(target.status)) {
      return { count, sent: false, reason: 'session_not_running', text };
    }
    try {
      const prompt = sanitizeTerminalText(text).replace(/\r\n?/g, '\n');
      this.sessions.writeText(target.id, prompt, { singleSubmission: true });
    } catch (error) {
      if (!(error instanceof NestError) || error.code !== 'session_not_running') throw error;
      return { count, sent: false, reason: 'session_not_running', text };
    }
    this.markSent({
      commentIds: comments.map((comment) => comment.id),
      sessionId: target.id,
      sessionTitle: target.title,
    });
    return { count, sent: true, text };
  }

  /**
   * Cleanup of a task's notes in bulk: resolve or delete the ones whose hunk
   * left the current view, or drop every note of the task.
   */
  async bulkAction(input: {
    taskId: string;
    action: CommentBulkAction;
    mode?: CommentAnchorMode | undefined;
  }): Promise<{ affected: number }> {
    this.tasks.get(input.taskId);

    if (input.action === 'clear_all' || input.action === 'clear_resolved') {
      const sql =
        input.action === 'clear_all'
          ? 'DELETE FROM review_comments WHERE task_id = ?'
          : "DELETE FROM review_comments WHERE task_id = ? AND status = 'resolved'";
      const res = this.db.prepare(sql).run(input.taskId);
      return { affected: Number(res.changes) };
    }

    const comments = await this.list(input.taskId, { mode: input.mode });
    const stray = comments.filter(isStrayComment);
    if (input.action === 'resolve_stale') {
      const open = stray.filter((comment) => comment.status === 'open');
      if (open.length === 0) return { affected: 0 };
      const timestamp = nowIso();
      const statement = this.db.prepare(
        "UPDATE review_comments SET status = 'resolved', updated_at = ? WHERE id = ?",
      );
      return this.inTransaction(() => {
        let affected = 0;
        for (const comment of open) {
          affected += Number(statement.run(timestamp, comment.id).changes);
        }
        return { affected };
      });
    }

    // `clear_stale`: the hunk is gone from the view, so the note goes too.
    if (stray.length === 0) return { affected: 0 };
    const remove = this.db.prepare('DELETE FROM review_comments WHERE id = ?');
    return this.inTransaction(() => {
      let affected = 0;
      for (const comment of stray) {
        affected += Number(remove.run(comment.id).changes);
      }
      return { affected };
    });
  }

  /** Comparison a new note is anchored against; `both` when the caller omits it. */
  private descriptorFor(
    taskBaseRef: string | null,
    anchor: CommentAnchorInput | undefined,
  ): AnchorDescriptor {
    if (!anchor) {
      // Legacy callers commented on the default view. Its old side is the
      // index, so anchoring no longer reads HEAD for old-side notes.
      return { mode: DEFAULT_DIFF_MODE, baseRef: null, staged: false };
    }
    if (anchor.mode === 'branch') {
      // The Branch Diff comparison names both sides itself: no fallback to the
      // task base or HEAD, so a null old side stays empty (unborn branch).
      return {
        mode: 'branch',
        baseRef: anchor.baseRef ?? null,
        headRef: anchor.headRef ?? null,
        staged: false,
      };
    }
    const baseRef =
      anchor.mode === 'base' ? (anchor.baseRef ?? taskBaseRef ?? 'HEAD') : (anchor.baseRef ?? null);
    return {
      mode: anchor.mode,
      baseRef,
      staged: anchor.staged ?? false,
    };
  }

  /**
   * Decides where each note belongs in the view the panel is showing. The
   * answer is computed here because only core may read git: the renderer just
   * groups what it is given.
   */
  private async place(
    taskId: string,
    mode: CommentAnchorMode,
    comments: ReviewComment[],
    path?: string,
  ): Promise<CommentPlacement[]> {
    if (comments.length === 0) return [];
    // The Branch Diff comparison needs no git call at all: a branch note is
    // anchored to the sides it was created with, so its placement follows from
    // the row itself and the file the panel is showing.
    if (mode === 'branch') return placeBranch(comments, path);

    // A stale note already lost its hunk on the side it was written on, so no
    // patch can draw it: it needs no diff at all. Switching files in a task
    // whose notes all went stale must not spawn one.
    const livePaths = new Set<string>();
    for (const comment of comments) {
      // A file note has no anchored text to lose, so it never turns stale and
      // always keeps its file in this set.
      if (!comment.stale) livePaths.add(comment.filePath);
    }
    if (livePaths.size === 0) {
      return comments.map((): CommentPlacement => ({ kind: 'stale' }));
    }

    const otherPaths = [...livePaths].filter((filePath) => filePath !== path);
    // The viewed file keeps the wide per-file context the panel draws, so it is
    // read alone. The other files with notes are read together in one bounded
    // pathspec diff, which keeps the number of git processes independent of how
    // many files carry notes.
    const viewedPath = path !== undefined && livePaths.has(path) ? path : undefined;
    const selectedRequest =
      viewedPath !== undefined
        ? this.git.diff(taskId, { mode, path: viewedPath }).catch(() => null)
        : null;
    const othersRequest =
      otherPaths.length > 0
        ? this.git.diffPaths(taskId, { mode, paths: otherPaths }).catch((): GitDiff | null => null)
        : null;
    const [selected, othersDiff] = await Promise.all([selectedRequest, othersRequest]);

    // Without a diff nothing can be matched to a row; notes stay reachable in
    // the outside-patch area instead of disappearing.
    const ownFiles = selected?.files.filter((file) => file.path === path) ?? [];
    // The pathspec diff returns exactly the requested files.
    const otherFiles = othersDiff?.files ?? [];
    const anchors = visibleAnchors(ownFiles);
    // A one-file diff draws eighty context rows where the whole-tree diff drew
    // three. Narrowing them back keeps a note that far from a hunk off the
    // patch, exactly as the whole-tree answer had it.
    for (const file of otherFiles) addAnchors(anchors, file, WHOLE_DIFF_CONTEXT);
    const onPatch = new Set([...ownFiles, ...otherFiles].map((file) => file.path));
    // A `both` patch already says which side of each file it touched, so the
    // local change of a note's file needs no second diff in that mode. A file
    // the answer listed is in the map; a file it left out has no local change,
    // but only when that answer actually arrived.
    const knownChanges: Map<string, LocalChange> | null =
      mode === 'both' ? stagedByPath([...ownFiles, ...otherFiles]) : null;
    const noChange = (): LocalChange => ({ staged: false, unstaged: false });
    if (knownChanges) {
      if (selected && viewedPath !== undefined && !knownChanges.has(viewedPath)) {
        knownChanges.set(viewedPath, noChange());
      }
      if (othersDiff) {
        for (const filePath of otherPaths) {
          if (!knownChanges.has(filePath)) knownChanges.set(filePath, noChange());
        }
      }
    }

    let localAnswer = knownChanges;
    // Only a note the patch cannot place needs the local change: a file note the
    // patch does not list, and a line note whose anchor left the patch. Every
    // other note is already `inline` or `stale` and asks for nothing.
    const needsLocal = [
      ...new Set(
        comments
          .filter((comment) =>
            comment.scope === 'file'
              ? !onPatch.has(comment.filePath)
              : !comment.stale &&
                !anchors.has(anchorKey(comment.filePath, comment.side, comment.line)),
          )
          .map((comment) => comment.filePath),
      ),
    ];
    const unresolved = needsLocal.filter((filePath) => !knownChanges?.has(filePath));
    // What the answers above left unresolved is probed together: one `both`
    // pathspec diff over those files instead of one per file. A rejected batch
    // leaves them unanswered, so the per-file probe still runs.
    if (unresolved.length > 0) {
      const batch = await this.git
        .diffPaths(taskId, { mode: 'both', paths: unresolved })
        .catch((): GitDiff | null => null);
      if (batch) {
        const changes = localAnswer ?? new Map<string, LocalChange>();
        const answered = stagedByPath(batch.files);
        for (const filePath of unresolved) {
          changes.set(filePath, answered.get(filePath) ?? noChange());
        }
        localAnswer = changes;
      }
    }
    const localChanges = new Map<string, Promise<LocalChange>>();
    const indexText = new Map<string, Promise<string[] | null>>();

    // Notes are placed in parallel; the diffs are already read above and the
    // cache below keeps that to one side read per file.
    return Promise.all(
      comments.map(async (comment): Promise<CommentPlacement> => {
        if (comment.scope === 'file') {
          // A file note belongs to the file header: it is on the patch as soon
          // as the file is, and it has no hunk to lose, so it is never stale
          // and never `not_in_patch`.
          if (onPatch.has(comment.filePath)) return { kind: 'file' };
          const local = await this.localChangeOf(
            comment.filePath,
            taskId,
            localAnswer,
            localChanges,
          );
          return { kind: 'outside', reason: fileNoteOutsideReason(local) };
        }
        if (comment.stale) return { kind: 'stale' };
        if (anchors.has(anchorKey(comment.filePath, comment.side, comment.line))) {
          return { kind: 'inline' };
        }

        const local = await this.localChangeOf(comment.filePath, taskId, localAnswer, localChanges);

        const reason = await this.outsideReason({
          comment,
          mode,
          fileOnPatch: onPatch.has(comment.filePath),
          local,
          taskId,
          indexText,
        });
        return { kind: 'outside', reason };
      }),
    );
  }

  private async outsideReason(input: {
    comment: ReviewComment;
    mode: DiffMode;
    fileOnPatch: boolean;
    local: LocalChange;
    taskId: string;
    indexText: Map<string, Promise<string[] | null>>;
  }): Promise<CommentOutsideReason> {
    const { comment, mode, fileOnPatch, local } = input;

    // The whole change of this file sits in the index, so the viewed side
    // (unstaged or both) has nothing left to show for it.
    if (!fileOnPatch && local.staged && !local.unstaged) return 'staged';
    // No local change at all: the hunk the note was written on is in history.
    if (!fileOnPatch && !local.staged && !local.unstaged) return 'committed';
    // The note belongs to another comparison; say so instead of guessing.
    if (comment.anchorMode !== null && comment.anchorMode !== mode) return 'other_mode';
    if (fileOnPatch) {
      // Same file and comparison, but this hunk moved into the index while
      // other hunks of the file are still unstaged.
      if (local.staged && (await this.anchorInIndex(input.taskId, comment, input.indexText))) {
        return 'staged';
      }
      return 'not_in_patch';
    }
    return 'file_not_in_diff';
  }

  /** True when the note's block is part of the staged content of its file. */
  private async anchorInIndex(
    taskId: string,
    comment: ReviewComment,
    cache: Map<string, Promise<string[] | null>>,
  ): Promise<boolean> {
    if (!comment.excerpt) return false;
    const task = this.tasks.get(taskId);
    let lines = cache.get(comment.filePath);
    if (!lines) {
      lines = readSideLines(task.workspacePath, comment.filePath, { kind: 'index' });
      cache.set(comment.filePath, lines);
    }
    const content = await lines;
    return content !== null && findAnchorLine(content, comment.excerpt, comment.line) !== null;
  }

  /** Which of the two local diffs still touch this file, cached per file. */
  private localChangeOf(
    filePath: string,
    taskId: string,
    knownChanges: Map<string, LocalChange> | null,
    localChanges: Map<string, Promise<LocalChange>>,
  ): Promise<LocalChange> {
    const cached = localChanges.get(filePath);
    if (cached) return cached;
    const known = knownChanges?.get(filePath);
    const changes = known ? Promise.resolve(known) : this.localChange(taskId, filePath);
    localChanges.set(filePath, changes);
    return changes;
  }

  /** Which of the two local diffs still touch this file. */
  private async localChange(taskId: string, filePath: string): Promise<LocalChange> {
    try {
      const diff = await this.git.diff(taskId, { mode: 'both', path: filePath });
      return {
        staged: diff.files.some((file) => file.staged),
        unstaged: diff.files.some((file) => !file.staged),
      };
    } catch {
      return { staged: false, unstaged: false };
    }
  }
}

/** Placement of a note in the Branch Diff view, from the rows alone. */
function placeBranch(comments: ReviewComment[], path?: string): CommentPlacement[] {
  return comments.map((comment): CommentPlacement => {
    if (comment.anchorMode !== 'branch') return { kind: 'outside', reason: 'other_mode' };
    const sameFile = path === undefined || comment.filePath === path;
    if (comment.scope === 'file') {
      return sameFile ? { kind: 'file' } : { kind: 'outside', reason: 'file_not_in_diff' };
    }
    if (comment.stale) return { kind: 'stale' };
    return sameFile ? { kind: 'inline' } : { kind: 'outside', reason: 'file_not_in_diff' };
  });
}

interface LocalChange {
  staged: boolean;
  unstaged: boolean;
}

/**
 * Why a file note is off the viewed patch. It has no hunk and no comparison of
 * its own, so the answer comes from the local change of the file alone.
 */
function fileNoteOutsideReason(local: LocalChange): CommentOutsideReason {
  // The whole change sits in the index, so only a `staged` view still shows it.
  if (local.staged && !local.unstaged) return 'staged';
  // Nothing is left locally: the change is in history.
  if (!local.staged && !local.unstaged) return 'committed';
  return 'file_not_in_diff';
}

/**
 * Which side of every file a `both` patch touched, per file: a file with any
 * staged hunk is staged, one with any unstaged hunk is unstaged, and a file can
 * be both.
 */
function stagedByPath(files: DiffFile[]): Map<string, LocalChange> {
  const changes = new Map<string, LocalChange>();
  for (const file of files) {
    const current = changes.get(file.path) ?? { staged: false, unstaged: false };
    if (file.staged) current.staged = true;
    else current.unstaged = true;
    changes.set(file.path, current);
  }
  return changes;
}

/**
 * Anchor keys of every line the patch actually draws. The rule matches the
 * Diff panel: a removed line belongs to the old side, everything else to the
 * new side.
 */
function visibleAnchors(files: DiffFile[]): Set<string> {
  const anchors = new Set<string>();
  for (const file of files) addAnchors(anchors, file, Infinity);
  return anchors;
}

/**
 * Adds the anchors of one file. `context` caps how far a context row may sit
 * from the nearest change and still count, so a diff read with a wide context
 * answers the way the narrow one would have: a line ten rows away from a hunk
 * is not drawn on a patch that keeps three.
 */
function addAnchors(anchors: Set<string>, file: DiffFile, context: number): void {
  for (const hunk of file.hunks) {
    hunk.lines.forEach((line, index) => {
      if (line.type === 'context' && !nearChange(hunk.lines, index, context)) return;
      const side: CommentSide = line.type === 'del' ? 'old' : 'new';
      const anchor = side === 'old' ? line.oldLine : line.newLine;
      if (anchor !== null) anchors.add(anchorKey(file.path, side, anchor));
    });
  }
}

function nearChange(lines: DiffLine[], index: number, context: number): boolean {
  if (context === Infinity) return true;
  const from = Math.max(0, index - context);
  const to = Math.min(lines.length - 1, index + context);
  for (let at = from; at <= to; at += 1) {
    const type = lines[at]?.type;
    if (type === 'add' || type === 'del') return true;
  }
  return false;
}

function anchorKey(filePath: string, side: CommentSide, line: number): string {
  return `${filePath}\u0000${side}\u0000${line}`;
}

/** Side a stored note is read from, from the comparison it was written on. */
function sourceForRow(row: CommentRow): SideSource | null {
  try {
    return sidesFor({
      mode: toCommentAnchorMode(row.anchor_mode) ?? DEFAULT_DIFF_MODE,
      baseRef: row.anchor_base,
      headRef: row.anchor_head,
      staged: Number(row.anchor_staged) === 1,
    })[row.side];
  } catch {
    return null;
  }
}

function sourceKey(source: SideSource): string {
  return source.kind === 'ref' ? `ref:${source.ref}` : source.kind;
}

/** File notes sort before the line notes of the same file. */
function scopeWeight(comment: ReviewComment): number {
  return comment.scope === 'file' ? 0 : 1;
}

export function formatSendText(comment: ReviewComment): string {
  const anchor = commentAnchorLabel(comment);
  // A file note has no side: the label already says the whole file is meant.
  const header = comment.scope === 'file' ? anchor : `${anchor} (${comment.side})`;
  return [`Review comment — ${header}`, '', comment.body, ''].join('\n');
}

export function formatRange(comment: Pick<ReviewComment, 'line' | 'endLine'>): string {
  return comment.endLine > comment.line ? `${comment.line}-${comment.endLine}` : `${comment.line}`;
}

/**
 * True when a listed note no longer sits on the viewed patch: the anchored text
 * is gone, or the hunk is already in history (committed). A hunk that only
 * moved into the index is not stray: the note is still reachable and sendable.
 */
function isStrayComment(comment: CommentView): boolean {
  return (
    comment.stale ||
    comment.placement.kind === 'stale' ||
    (comment.placement.kind === 'outside' && comment.placement.reason === 'committed')
  );
}
