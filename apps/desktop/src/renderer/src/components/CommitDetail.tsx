import { useEffect, useMemo, useState } from 'react';
import type { DiffFile, DiffHunk, GitCommitDetail, NestClient } from '@nest/shared';
import { FileTree } from './FileTree';
import { TreeFileIcon } from './Icons';
import { PanelMenu } from './PanelMenu';
import { highlightHunk, tokenStyle, type HunkHighlight } from '../highlight';
import {
  askCommitContext,
  askFileContext,
  askHunkContext,
  type AskAgentTarget,
} from '../state/askAgent';
import { absoluteTime, diffStatusLetter, diffStatusTone, errorMessage, shortHash } from '../utils';

/** One commit with an aria-label and a copyable hash. */
const MAX_PATCH_LINES = 2000;

interface CommitDetailProps {
  client: NestClient;
  detail: GitCommitDetail;
  onBack: () => void;
  /** Label of the way back; the graph and the history view name their own. */
  backLabel?: string;
  /** Opens the commit's tree read-only, without a checkout. */
  onBrowseFiles?: (ref: string) => void;
  /**
   * Hands one commit, file or hunk of this historical diff to an agent session.
   * Absent when the view is shown where no session can be reached.
   */
  onAskAgent?: (target: AskAgentTarget) => void;
  onNotify: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export function CommitDetailView({
  client,
  detail,
  onBack,
  backLabel = 'History',
  onBrowseFiles,
  onAskAgent,
  onNotify,
}: CommitDetailProps) {
  const { commit, files } = detail;
  // The file summary of the commit travels with every request, so the agent
  // sees what else changed even when the user asks about a single file.
  const commitContext = useMemo(() => askCommitContext(commit, files), [commit, files]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
      additions += file.additions;
      deletions += file.deletions;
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
        <button className="mini-btn" onClick={onBack}>
          ← {backLabel}
        </button>
        <button
          className="commit-detail-hash"
          title={`Copy ${commit.hash}`}
          onClick={() => void copyHash()}
        >
          {shortHash(commit.hash, 10)}
        </button>
        {onAskAgent ? (
          <PanelMenu
            label="Commit actions"
            title="More actions for this commit"
            className="commit-detail-menu"
            items={[
              {
                id: 'ask-agent',
                label: 'Ask Agent about this commit',
                detail: 'Sends the commit ref and its file summary, not the patch',
                onSelect: () => onAskAgent({ kind: 'commits', commits: [commitContext] }),
              },
            ]}
          />
        ) : null}
      </div>

      <h3 className="commit-detail-subject">{commit.subject || '(no message)'}</h3>
      <div className="commit-detail-meta">
        {commit.authorName} &lt;{commit.authorEmail}&gt;
        <br />
        {absoluteTime(commit.authoredAt)}
      </div>

      {commit.body ? <pre className="commit-detail-body">{commit.body}</pre> : null}

      {onBrowseFiles ? (
        <div className="commit-detail-actions">
          <button
            type="button"
            className="mini-btn"
            data-testid="commit-browse-files"
            title={`Open the files of ${commit.hash} in the Files panel, read-only`}
            onClick={() => onBrowseFiles(commit.hash)}
          >
            Browse files at this commit
          </button>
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
            expanded={expanded.has(file.path)}
            onToggle={() => toggle(file.path)}
            onAskAgent={
              onAskAgent
                ? () =>
                    onAskAgent({
                      kind: 'file',
                      commit: commitContext,
                      file: askFileContext(file),
                    })
                : undefined
            }
            onAskHunk={
              onAskAgent
                ? (hunk) =>
                    onAskAgent({
                      kind: 'hunk',
                      commit: commitContext,
                      file: askFileContext(file),
                      hunk: askHunkContext(hunk),
                    })
                : undefined
            }
          />
        )}
      />
    </div>
  );
}

function CommitFileRow({
  file,
  depth,
  expanded,
  onToggle,
  onAskAgent,
  onAskHunk,
}: {
  file: DiffFile;
  depth: number;
  expanded: boolean;
  onToggle: () => void;
  /** Asks about the file of this commit; the patch itself is not sent. */
  onAskAgent?: () => void;
  onAskHunk?: (hunk: DiffHunk) => void;
}) {
  const name = file.path.split('/').pop() ?? file.path;
  return (
    <>
      <div className="commit-file-row" title={file.path}>
        <button
          type="button"
          className="git-file tree-row commit-file-toggle"
          style={{ paddingLeft: 6 + depth * 11 }}
          onClick={onToggle}
          title={file.path}
        >
          <span className={`tree-caret ${expanded ? 'open' : ''}`}>▸</span>
          <span className={`git-letter ${diffStatusTone(file.status)}`}>
            {diffStatusLetter(file.status)}
          </span>
          <TreeFileIcon path={file.path} />
          <span className="git-path">{name}</span>
          {file.oldPath ? <span className="commit-old-path">← {file.oldPath}</span> : null}
          <span className="git-stat">
            <em>+{file.additions}</em> <del>-{file.deletions}</del>
          </span>
        </button>
        {onAskAgent ? (
          <button
            type="button"
            className="mini-btn commit-file-ask"
            data-testid="commit-file-ask"
            data-path={file.path}
            title={`Ask an agent about ${file.path} in this commit: its ref and summary, not the patch`}
            onClick={onAskAgent}
          >
            Ask Agent
          </button>
        ) : null}
      </div>
      {expanded ? <PatchView file={file} onAskHunk={onAskHunk} /> : null}
    </>
  );
}

function PatchView({ file, onAskHunk }: { file: DiffFile; onAskHunk?: (hunk: DiffHunk) => void }) {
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
            <div className="diff-hunk-head">
              <span className="diff-hunk-title">{hunk.header}</span>
              {onAskHunk ? (
                <button
                  type="button"
                  className="mini-btn diff-hunk-ask"
                  data-testid="commit-hunk-ask"
                  data-hunk={hunk.header}
                  title="Ask an agent about this hunk: both line ranges and its patch"
                  onClick={() => onAskHunk(hunk)}
                >
                  Ask Agent
                </button>
              ) : null}
            </div>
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
