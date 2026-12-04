import { z } from 'zod';

export const MAX_FILE_PREVIEW_LINES = 5000;
export const MAX_DIFF_EDIT_BYTES = 512 * 1024;

export const DiffEditModeSchema = z.enum(['both', 'unstaged', 'base']);
export type DiffEditMode = z.infer<typeof DiffEditModeSchema>;
export const DiffEditSnapshotSchema = z.object({
  /** Working file content, normalized to `\n` with any BOM stripped. */
  text: z.string().max(MAX_DIFF_EDIT_BYTES),
  /** Baseline side of the diff (index or base ref), with the same normalization. */
  originalText: z.string(),
  fileHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type DiffEditSnapshot = z.infer<typeof DiffEditSnapshotSchema>;

/** One file of the task workspace; the path is relative to its root. */
export const WorkspaceFileSchema = z.object({
  path: z.string().min(1),
});
export type WorkspaceFile = z.infer<typeof WorkspaceFileSchema>;

export const WorkspaceFilesSchema = z.object({
  files: z.array(WorkspaceFileSchema),
  /** True when the workspace has more files than the panel lists. */
  truncated: z.boolean(),
});
export type WorkspaceFiles = z.infer<typeof WorkspaceFilesSchema>;

export const FileContentSchema = z.object({
  path: z.string().min(1),
  /** Size on disk in bytes, even when the preview is truncated. */
  size: z.number().int().nonnegative(),
  /** UTF-8 text; empty for binary files. */
  text: z.string(),
  binary: z.boolean(),
  /** True when only the first bytes of a large file are included. */
  truncated: z.boolean(),
});
export type FileContent = z.infer<typeof FileContentSchema>;

export const FileBlameRangeSchema = z.object({
  startLine: z.number().int().positive(),
  lineCount: z.number().int().positive(),
  commit: z.object({ hash: z.string(), author: z.string(), summary: z.string() }).nullable(),
});
export type FileBlameRange = z.infer<typeof FileBlameRangeSchema>;
