import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type {
  CommitFileChange,
  CommitFileStat,
  DiffFile,
  DiffHunk,
  GitCommit,
  NestClient,
} from '@nest/shared';
import { FileTree } from './FileTree';
import { CopyIcon, FileTextIcon, TreeFileIcon } from './Icons';
import { highlightHunk, tokenStyle, type HunkHighlight } from '../highlight';
import {
  absoluteTime,
  diffStatusLetter,
  diffStatusTone,
  errorMessage,
  formatCommitMessage,
  shortHash,
} from '../utils';

/** One commit with an aria-label and a copyable hash. */
const MAX_PATCH_LINES = 2000;

/** The ref without the decorations `git log --decorate` adds. */
function refName(ref: string): string {
  return ref.replace(/^(HEAD -> |tag: )/, '');
}

/** A summary row has no patch; the History view still passes full `DiffFile`s. */
export type CommitDetailFile = CommitFileChange | DiffFile;

const INSPECTOR_ROW_HEIGHT = 28;
const VIRTUALIZE_INSPECTOR_AT = 60;

export interface CommitDetailData {
  commit: GitCommit;
  files: readonly CommitDetailFile[];
}

interface CommitDetailProps {
  client: NestClient;
  detail: CommitDetailData;
  fileStats?: ReadonlyMap<string, CommitFileStat> | undefined;
  filesPending?: boolean;
  filesError?: { kind: 'files' | 'stats'; text: string } | undefined;
  onBack?: () => void;
  /** Label of the way back; the graph and the history view name their own. */
  backLabel?: string;
  /** Opens the commit's tree read-only, without a checkout. */
  onBrowseFiles?: (ref: string) => void;
  onOpenRef?: (ref: string) => void;
  /** Inspector mode: the commit is listed without patches and a file row opens
   * its patch in the center's `Diff` tab. */
  onOpenFile?: (file: CommitDetailFile) => void;
  /** Inspector mode: opens every changed file in the center's `Diff` tab. */
  onOpenCommitDiff?: () => void;
  /** The `…` menu of the graph inspector, drawn next to the hash. */
  actionsMenu?: ReactNode;
  primaryActions?: ReactNode;
  onNotify: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export function CommitDetailView({
  client,
  detail,
  fileStats,
  filesPending = false,
  filesError,
  onBack,
  backLabel = 'History',
  onBrowseFiles,
  onOpenRef,
  onOpenFile,
  onOpenCommitDiff,
  actionsMenu,
  primaryActions,
  onNotify,
}: CommitDetailProps) {
  const { commit, files } = detail;
  const inspector = onOpenFile !== undefined;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  const overviewRef = useRef<HTMLElement>(null);
  const fileHeadRef = useRef<HTMLDivElement>(null);

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
      const stat = 'additions' in file ? file : fileStats?.get(file.path);
      additions += stat?.additions ?? 0;
      deletions += stat?.deletions ?? 0;
    }
    return { additions, deletions };
  }, [fileStats, files]);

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

  /** The whole message: subject, a blank line, then the body when it has one. */
  async function copyMessage(): Promise<void> {
    const text = formatCommitMessage(commit);
    if (!text) return;
    try {
      await client.invoke('clipboard.write', { text });
      onNotify('info', 'Commit message copied');
    } catch (error) {
      onNotify('error', errorMessage(error));
    }
  }

  /** A ref badge copies its plain name: no `HEAD -> ` and no `tag: ` prefix. */
  async function copyRef(ref: string): Promise<void> {
    const text = refName(ref);
    try {
      await client.invoke('clipboard.write', { text });
      onNotify('info', 'Branch name copied');
    } catch (error) {
      onNotify('error', errorMessage(error));
    }
  }

  const messageCopyable = formatCommitMessage(commit) !== '';

  if (inspector) {
    return (
      <div className="panel-scroll commit-detail graph-inspector" ref={scrollRef}>
        <section className="graph-inspector-overview" ref={overviewRef}>
          <div className="graph-inspector-heading">
            <h3 className="commit-detail-subject">{commit.subject || '(no message)'}</h3>
            {actionsMenu}
          </div>
          <div className="graph-inspector-actions">
            {onOpenCommitDiff ? (
              <button
                type="button"
                className="mini-btn primary"
                data-testid="commit-open-diff"
                onClick={onOpenCommitDiff}
              >
                <FileTextIcon size={12} /> Open diff
              </button>
            ) : null}
            {primaryActions}
          </div>
          {commit.body ? <pre className="commit-detail-body">{commit.body}</pre> : null}
          <div className="commit-detail-meta">
            {commit.authorName} &lt;{commit.authorEmail}&gt;
            <br />
            {absoluteTime(commit.authoredAt)}
          </div>
          <div className="graph-copy-row">
            <button
              type="button"
              className="commit-detail-hash graph-copy-hash"
              title="Copy commit hash"
              aria-label={`Copy commit hash ${commit.hash}`}
              onClick={() => void copyHash()}
            >
              <code>{commit.hash}</code>
              <CopyIcon size={13} />
            </button>
            <button
              type="button"
              className="mini-btn graph-copy-message"
              data-testid="commit-copy-message"
              title="Copy commit message"
              aria-label="Copy commit message"
              disabled={!messageCopyable}
              onClick={() => void copyMessage()}
            >
              <CopyIcon size={11} />
              Message
            </button>
          </div>
          {commit.parents.length > 0 ? (
            <div className="graph-inspector-parents">
              <span>{commit.parents.length === 1 ? 'Parent' : 'Parents'}</span>
              {commit.parents.map((hash) => (
                <code key={hash} title={hash}>
                  {shortHash(hash)}
                </code>
              ))}
            </div>
          ) : null}
          {commit.refs.length > 0 && onOpenRef ? (
            <div className="commit-detail-refs">
              {commit.refs.map((ref) => (
                <button
                  key={ref}
                  type="button"
                  className="graph-badge"
                  title={`${refName(ref)} — right-click to copy the name`}
                  onClick={() => onOpenRef(ref)}
                  onContextMenu={(event) => {
                    // The right click copies the name; the left one opens it.
                    event.preventDefault();
                    event.stopPropagation();
                    void copyRef(ref);
                  }}
                >
                  {refName(ref)}
                </button>
              ))}
            </div>
          ) : null}
        </section>
        <section className="graph-inspector-files" aria-label="Changed files">
          <div className="graph-inspector-files-head" ref={fileHeadRef}>
            <h4>Files {!filesPending ? <span>{files.length}</span> : null}</h4>
            {fileStats !== undefined && files.length > 0 ? (
              <span className="commit-detail-stat">
                <em>+{totals.additions}</em> <del>-{totals.deletions}</del>
              </span>
            ) : null}
          </div>
          {filesError ? (
            <div className="panel-empty" role="status" title={filesError.text}>
              {filesError.kind === 'files'
                ? 'Changed files unavailable'
                : 'Line counts unavailable'}
            </div>
          ) : filesPending ? (
            <div className="panel-empty" role="status">
              Loading changed files...
            </div>
          ) : files.length === 0 ? (
            <div className="panel-empty">No file changes in this commit</div>
          ) : null}
          {files.length > VIRTUALIZE_INSPECTOR_AT ? (
            <VirtualInspectorFiles
              files={files}
              stats={fileStats}
              scrollRef={scrollRef}
              overviewRef={overviewRef}
              headRef={fileHeadRef}
              onOpen={onOpenFile}
            />
          ) : (
            files.map((file) => (
              <InspectorFileRow
                key={file.path}
                file={file}
                stat={fileStats?.get(file.path)}
                onOpen={onOpenFile}
              />
            ))
          )}
        </section>
        <div className="graph-inspector-footer">
          {onBrowseFiles ? (
            <button
              type="button"
              className="mini-btn"
              data-testid="commit-browse-files"
              onClick={() => onBrowseFiles(commit.hash)}
            >
              Browse files at this commit
            </button>
          ) : null}
          {onBack ? (
            <button type="button" className="mini-btn" onClick={onBack}>
              &larr; {backLabel}
            </button>
          ) : null}
        </div>
      </div>
    );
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
        <button
          type="button"
          className="mini-btn graph-copy-message"
          data-testid="commit-copy-message"
          title="Copy commit message"
          aria-label="Copy commit message"
          disabled={!messageCopyable}
          onClick={() => void copyMessage()}
        >
          <CopyIcon size={11} />
          Message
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
            expanded={expanded.has(file.path)}
            onToggle={() => toggle(file.path)}
          />
        )}
      />
    </div>
  );
}

function VirtualInspectorFiles({
  files,
  stats,
  scrollRef,
  overviewRef,
  headRef,
  onOpen,
}: {
  files: readonly CommitDetailFile[];
  stats: ReadonlyMap<string, CommitFileStat> | undefined;
  scrollRef: RefObject<HTMLDivElement | null>;
  overviewRef: RefObject<HTMLElement | null>;
  headRef: RefObject<HTMLDivElement | null>;
  onOpen: (file: CommitDetailFile) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const list = listRef.current;
    if (!scroll || !list) return;
    const measure = () =>
      setScrollMargin(
        list.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop,
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    if (list.parentElement) observer.observe(list.parentElement);
    if (overviewRef.current) observer.observe(overviewRef.current);
    if (headRef.current) observer.observe(headRef.current);
    return () => observer.disconnect();
  }, [scrollRef, overviewRef, headRef]);
  const virtualizer = useVirtualizer({
    count: files.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => files[index]?.path ?? index,
    estimateSize: () => INSPECTOR_ROW_HEIGHT,
    scrollMargin,
    overscan: 8,
  });
  return (
    <div ref={listRef} style={{ position: 'relative', height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map((item) => {
        const file = files[item.index];
        if (!file) return null;
        return (
          <div
            key={item.key}
            style={{
              position: 'absolute',
              insetInline: 0,
              top: item.start - scrollMargin,
              height: item.size,
            }}
          >
            <InspectorFileRow file={file} stat={stats?.get(file.path)} onOpen={onOpen} />
          </div>
        );
      })}
    </div>
  );
}

function InspectorFileRow({
  file,
  stat,
  onOpen,
}: {
  file: CommitDetailFile;
  stat: CommitFileStat | undefined;
  onOpen: (file: CommitDetailFile) => void;
}) {
  const slash = file.path.lastIndexOf('/');
  return (
    <button
      type="button"
      className="git-file graph-inspector-file"
      data-testid="commit-file-row"
      style={{ height: INSPECTOR_ROW_HEIGHT }}
      title={file.oldPath ? `${file.oldPath} \u2192 ${file.path}` : file.path}
      onClick={() => onOpen(file)}
    >
      <TreeFileIcon path={file.path} />
      <span className="graph-file-name">{file.path.slice(slash + 1)}</span>
      {slash >= 0 ? <span className="graph-file-dir">{file.path.slice(0, slash)}</span> : null}
      <span className="git-stat">
        {stat && stat.additions !== null && stat.deletions !== null ? (
          <>
            <em>+{stat.additions}</em> <del>-{stat.deletions}</del>
          </>
        ) : null}
      </span>
      <span className={`git-letter ${diffStatusTone(file.status)}`}>
        {diffStatusLetter(file.status)}
      </span>
    </button>
  );
}

function CommitFileRow({
  file,
  depth,
  expanded,
  onToggle,
}: {
  file: CommitDetailFile;
  depth: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const name = file.path.split('/').pop() ?? file.path;
  return (
    <>
      <button
        type="button"
        className="git-file tree-row"
        style={{ paddingLeft: 6 + depth * 11 }}
        data-testid="commit-file-row"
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
          <em>+{'additions' in file ? (file.additions ?? 0) : 0}</em>{' '}
          <del>-{'deletions' in file ? (file.deletions ?? 0) : 0}</del>
        </span>
      </button>
      {expanded && hasPatch(file) ? <PatchView file={file} /> : null}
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
