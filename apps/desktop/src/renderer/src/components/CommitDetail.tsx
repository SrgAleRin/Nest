import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { CommitFileSummary, DiffFile, DiffHunk, GitCommit, NestClient } from '@nest/shared';
import { FileTree } from './FileTree';
import { TreeFileIcon } from './Icons';
import { highlightHunk, tokenStyle, type HunkHighlight } from '../highlight';
import { absoluteTime, diffStatusLetter, diffStatusTone, errorMessage, shortHash } from '../utils';

/** One commit with an aria-label and a copyable hash. */
const MAX_PATCH_LINES = 2000;

/** A summary row has no patch; the History view still passes full `DiffFile`s. */
export type CommitDetailFile = CommitFileSummary | DiffFile;

export interface CommitDetailData {
  commit: GitCommit;
  files: readonly CommitDetailFile[];
}

interface CommitDetailProps {
  client: NestClient;
  detail: CommitDetailData;
  onBack?: () => void;
  /** Label of the way back; the graph and the history view name their own. */
  backLabel?: string;
  /** Opens the commit's tree read-only, without a checkout. */
  onBrowseFiles?: (ref: string) => void;
  /** Inspector mode: the commit is listed without patches and a file row opens
   * its patch in the center's `Diff` tab. */
  onOpenFile?: (file: CommitDetailFile) => void;
  /** Inspector mode: opens every changed file in the center's `Diff` tab. */
  onOpenCommitDiff?: () => void;
  /** The `…` menu of the graph inspector, drawn next to the hash. */
  actionsMenu?: ReactNode;
  onNotify: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export function CommitDetailView({
  client,
  detail,
  onBack,
  backLabel = 'History',
  onBrowseFiles,
  onOpenFile,
  onOpenCommitDiff,
  actionsMenu,
  onNotify,
}: CommitDetailProps) {
  const { commit, files } = detail;
  const inspector = onOpenFile !== undefined;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
      additions += file.additions ?? 0;
      deletions += file.deletions ?? 0;
    }
    return { additions, deletions };
  }, [files]);

  const toggle = (path: string): void => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  async function copyHash(): Promise<void> {
    try {
      await client.invoke('clipboard.write', { text: commit.hash });
      onNotify('info', 'Commit hash copied');
    } catch (error) {
      onNotify('error', errorMessage(error));
    }
  }

  return (
    <div className="panel-scroll commit-detail">
      <div className="commit-detail-head">
        {onBack ? (
          <button className="mini-btn" onClick={onBack}>
            ← {backLabel}
          </button>
        ) : null}
        <button
          className="commit-detail-hash"
          title={`Copy ${commit.hash}`}
          onClick={() => void copyHash()}
        >
          {shortHash(commit.hash, 10)}
        </button>
        {actionsMenu ? <div className="commit-detail-menu">{actionsMenu}</div> : null}
      </div>

      <h3 className="commit-detail-subject">{commit.subject || '(no message)'}</h3>
      <div className="commit-detail-meta">
        {commit.authorName} &lt;{commit.authorEmail}&gt;
        <br />
        {absoluteTime(commit.authoredAt)}
      </div>

      {commit.body ? <pre className="commit-detail-body">{commit.body}</pre> : null}

      {onBrowseFiles || onOpenCommitDiff ? (
        <div className="commit-detail-actions">
          {onOpenCommitDiff ? (
            <button
              type="button"
              className="mini-btn"
              data-testid="commit-open-diff"
              title="Open every changed file of this commit in the read-only Diff tab"
              onClick={onOpenCommitDiff}
            >
              Open commit diff
            </button>
          ) : null}
          {onBrowseFiles ? (
            <button
              type="button"
              className="mini-btn"
              data-testid="commit-browse-files"
              title={`Open the files of ${commit.hash} in the Files panel, read-only`}
              onClick={() => onBrowseFiles(commit.hash)}
            >
              Browse files at this commit
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="commit-detail-refs">
        {commit.refs.map((ref) => (
          <span key={ref} className={`commit-ref ${ref.startsWith('tag: ') ? 'tag' : ''}`}>
            {ref.replace(/^tag: /, '')}
          </span>
        ))}
        <span className="commit-detail-stat">
          {files.length} file{files.length === 1 ? '' : 's'} <em>+{totals.additions}</em>{' '}
          <del>-{totals.deletions}</del>
        </span>
      </div>

      <FileTree
        entries={files}
        emptyLabel="No file changes in this commit"
        renderFile={(file, depth) => (
          <CommitFileRow
            file={file}
            depth={depth}
            inspector={inspector}
            expanded={expanded.has(file.path)}
            onToggle={() => toggle(file.path)}
            onOpen={onOpenFile ? () => onOpenFile(file) : undefined}
          />
        )}
      />
    </div>
  );
}

function CommitFileRow({
  file,
  depth,
  inspector,
  expanded,
  onToggle,
  onOpen,
}: {
  file: CommitDetailFile;
  depth: number;
  inspector: boolean;
  expanded: boolean;
  onToggle: () => void;
  onOpen?: (() => void) | undefined;
}) {
  const name = file.path.split('/').pop() ?? file.path;
  return (
    <>
      <button
        type="button"
        className="git-file tree-row"
        style={{ paddingLeft: 6 + depth * 11 }}
        data-testid="commit-file-row"
        onClick={onOpen ?? onToggle}
        title={onOpen ? `Open the patch of ${file.path} in the Diff tab` : file.path}
      >
        {inspector ? null : <span className={`tree-caret ${expanded ? 'open' : ''}`}>▸</span>}
        <span className={`git-letter ${diffStatusTone(file.status)}`}>
          {diffStatusLetter(file.status)}
        </span>
        <TreeFileIcon path={file.path} />
        <span className="git-path">{name}</span>
        {file.oldPath ? <span className="commit-old-path">← {file.oldPath}</span> : null}
        <span className="git-stat">
          <em>+{file.additions ?? 0}</em> <del>-{file.deletions ?? 0}</del>
        </span>
      </button>
      {!inspector && expanded && hasPatch(file) ? <PatchView file={file} /> : null}
    </>
  );
}

/** A summary row carries no hunks; only the History view passes patches. */
function hasPatch(file: CommitDetailFile): file is DiffFile {
  return 'hunks' in file;
}

function PatchView({ file }: { file: DiffFile }) {
  const lineCount = file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0);
  const truncated = lineCount > MAX_PATCH_LINES;
  const [highlights, setHighlights] = useState<Map<DiffHunk, HunkHighlight>>(new Map());

  // Shiki is loaded per grammar on demand, so the patch is drawn plain first
  // and coloured when the highlighter is ready; a large patch stays plain.
  useEffect(() => {
    if (truncated || file.hunks.length === 0) {
      setHighlights(new Map());
      return;
    }
    let cancelled = false;
    void Promise.all(
      file.hunks.map(async (hunk) => ({ hunk, highlighted: await highlightHunk(hunk, file.path) })),
    ).then((finished) => {
      if (cancelled) return;
      const next = new Map<DiffHunk, HunkHighlight>();
      for (const { hunk, highlighted } of finished) {
        if (highlighted) next.set(hunk, highlighted);
      }
      setHighlights(next);
    });
    return () => {
      cancelled = true;
    };
  }, [file, truncated]);

  let budget = MAX_PATCH_LINES;

  if (file.hunks.length === 0) {
    if (file.binary) return <div className="diff-empty">Binary file</div>;
    if (file.modeChanged) return <div className="diff-empty">File mode changed</div>;
    return <div className="diff-empty">No textual changes</div>;
  }

  return (
    <div className="commit-patch">
      {file.hunks.map((hunk, hunkIndex) => {
        const lines = truncated ? hunk.lines.slice(0, Math.max(0, budget)) : hunk.lines;
        budget -= lines.length;
        if (lines.length === 0) return null;
        const tokens = highlights.get(hunk)?.lines ?? null;
        return (
          <div key={`${hunk.header}:${hunkIndex}`}>
            <div className="diff-hunk-head">{hunk.header}</div>
            {lines.map((line, lineIndex) => {
              const highlighted = tokens?.[lineIndex] ?? null;
              return (
                <div className={`diff-line diff-${line.type}`} key={lineIndex}>
                  <span className="diff-num old">{line.oldLine ?? ''}</span>
                  <span className="diff-num new">{line.newLine ?? ''}</span>
                  <span className="diff-sign">
                    {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                  </span>
                  <span className="diff-text">
                    {highlighted
                      ? highlighted.map((token, tokenIndex) => (
                          <span key={tokenIndex} style={tokenStyle(token)}>
                            {token.content}
                          </span>
                        ))
                      : line.text || ' '}
                  </span>
                  <span />
                </div>
              );
            })}
          </div>
        );
      })}
      {truncated ? (
        <div className="commit-patch-note">Patch truncated at {MAX_PATCH_LINES} lines</div>
      ) : null}
    </div>
  );
}
