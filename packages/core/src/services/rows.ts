import type {
  CommentAnchorMode,
  CommentSide,
  CommentStatus,
  HarnessId,
  Project,
  ProjectRoot,
  ResumeMode,
  ReviewComment,
  Session,
  SessionStatus,
  SessionTitleSource,
  Task,
  TaskKind,
  TaskStatus,
  TaskWorkflowStatus,
} from '@nest/shared';

export interface ProjectRow {
  id: string;
  name: string;
  path: string;
  setup_script: string | null;
  default_base_ref: string | null;
  sort_order: number | null;
  hidden: number | null;
  created_at: string;
}

export interface TaskRow {
  id: string;
  project_id: string;
  kind: TaskKind;
  slug: string;
  title: string;
  branch: string;
  base_ref: string | null;
  workspace_path: string;
  status: TaskStatus;
  setup_error: string | null;
  workflow_status: TaskWorkflowStatus | null;
  pinned: number | null;
  sort_order: number | null;
  notes: string | null;
  archived_at: string | null;
  unread: number | null;
  created_at: string;
  updated_at: string;
}

export interface SessionRow {
  id: string;
  task_id: string;
  harness_id: HarnessId;
  title: string;
  status: SessionStatus;
  cwd: string;
  exit_code: number | null;
  /**
   * Stored output. Optional because metadata reads never select it: the column
   * is megabytes wide, so `list()`, `get()` and `emitSession()` leave it out.
   */
  scrollback?: string;
  stream_position: number;
  resume_on_start: number;
  stop_requested: number;
  harness_session_id: string | null;
  resume_mode: ResumeMode;
  /** Where `title` came from; null on rows read before the column existed. */
  title_source?: SessionTitleSource | null;
  /** Tab order inside the task; 0 for rows written before it existed. */
  sort_order: number | null;
  created_at: string;
  updated_at: string;
}

export interface CommentRow {
  id: string;
  task_id: string;
  file_path: string;
  line: number;
  end_line: number | null;
  anchor_text: string | null;
  side: CommentSide;
  /** `line` or `file`; says what the note is attached to, the line is a sentinel for `file`. */
  scope: string;
  body: string;
  status: CommentStatus;
  /** Comparison the note was written against; null on rows from before it was stored. */
  anchor_mode: string | null;
  anchor_base: string | null;
  /** New side ref of a branch-diff note; null means the worktree. */
  anchor_head: string | null;
  /** 1 when the note came from the staged side of a `both` view. */
  anchor_staged: number;
  /** When the note last went to an agent; null when unsent or edited since. */
  sent_at: string | null;
  sent_session_id: string | null;
  sent_session_title: string | null;
  created_at: string;
  updated_at: string;
}

/** A composite root: the folder whose subdirectories became projects. */
export interface ProjectRootRow {
  id: string;
  path: string;
  created_at: string;
}

export function toProjectRoot(row: ProjectRootRow): ProjectRoot {
  return {
    id: row.id,
    path: row.path,
    createdAt: row.created_at,
  };
}

export function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    setupScript: row.setup_script,
    defaultBaseRef: row.default_base_ref ?? null,
    sortOrder: Number(row.sort_order ?? 0),
    hidden: Boolean(row.hidden),
    createdAt: row.created_at,
  };
}

export function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    slug: row.slug,
    title: row.title,
    branch: row.branch,
    baseRef: row.base_ref,
    workspacePath: row.workspace_path,
    status: row.status,
    setupError: row.setup_error,
    workflowStatus: row.workflow_status ?? 'in_progress',
    pinned: Boolean(row.pinned),
    sortOrder: Number(row.sort_order ?? 0),
    notes: row.notes ?? null,
    archivedAt: row.archived_at ?? null,
    unread: Boolean(row.unread),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Session metadata without the scrollback blob, the shape every hot read uses. */
export type SessionMetaRow = Omit<SessionRow, 'scrollback'>;

export function toSession(row: SessionMetaRow): Session {
  return {
    id: row.id,
    taskId: row.task_id,
    harnessId: row.harness_id,
    title: row.title,
    status: row.status,
    resumeOnStart: Boolean(row.resume_on_start),
    cwd: row.cwd,
    exitCode: row.exit_code === null ? null : Number(row.exit_code),
    harnessSessionId: row.harness_session_id,
    resumeMode: row.resume_mode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toComment(row: CommentRow): ReviewComment {
  const line = Number(row.line);
  return {
    id: row.id,
    taskId: row.task_id,
    filePath: row.file_path,
    line,
    endLine: row.end_line === null ? line : Number(row.end_line),
    side: row.side,
    scope: row.scope === 'file' ? 'file' : 'line',
    body: row.body,
    status: row.status,
    stale: false,
    excerpt: row.anchor_text,
    anchorMode: toCommentAnchorMode(row.anchor_mode),
    sentAt: row.sent_at ?? null,
    sentSessionId: row.sent_session_id ?? null,
    sentSessionTitle: row.sent_session_title ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toCommentAnchorMode(value: string | null): CommentAnchorMode | null {
  switch (value) {
    case 'both':
    case 'unstaged':
    case 'staged':
    case 'base':
    case 'branch':
      return value;
    default:
      return null;
  }
}
