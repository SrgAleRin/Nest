import { useEffect, useMemo, useState } from 'react';
import { MAX_FILE_PREVIEW_LINES } from '@nest/shared';
import type { FileBlameRange, FileContent, NestClient } from '@nest/shared';
import { ErrorState } from '@nest/ui';
import type { ThemedToken } from 'shiki/core';
import { highlightLines, tokenStyle } from '../highlight';
import type { FilePreviewTarget } from '../state/centerTabs';
import { errorMessage } from '../utils';

const MAX_HIGHLIGHT_LINES = 4000;

type BlameResult = { content: FileContent } & (
  { ranges: FileBlameRange[]; error?: never } | { ranges?: never; error: string }
);

export function FilePreviewPanel({
  client,
  taskId,
  target,
  refreshKey,
}: {
  client: NestClient;
  taskId: string;
  target: FilePreviewTarget;
  refreshKey: number;
}) {
  const { path, ref } = target;
  const [content, setContent] = useState<FileContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [readVersion, setReadVersion] = useState(0);
  const [showBlame, setShowBlame] = useState(false);
  const [blameResult, setBlameResult] = useState<BlameResult | null>(null);
  const canBlame = content !== null && !content.binary && content.text !== '';

  useEffect(() => {
    let cancelled = false;
    setError(null);
    void client
      .invoke('files.read', { taskId, path, ...(ref ? { ref } : {}) })
      .then((next) => {
        if (!cancelled) setContent(next);
      })
      .catch((readError) => {
        if (cancelled) return;
        setContent(null);
        setError(errorMessage(readError));
      });
    return () => {
      cancelled = true;
    };
  }, [client, taskId, path, ref, refreshKey, readVersion]);

  useEffect(() => {
    if (!showBlame || !canBlame || !content) return;
    let cancelled = false;
    void client
      .invoke('files.blame', { taskId, path, ...(ref ? { ref } : {}) })
      .then((ranges) => {
        if (!cancelled) setBlameResult({ content, ranges });
      })
      .catch((blameError) => {
        if (!cancelled) setBlameResult({ content, error: errorMessage(blameError) });
      });
    return () => {
      cancelled = true;
    };
  }, [client, taskId, path, ref, content, canBlame, showBlame]);

  const blame = showBlame && blameResult?.content === content ? blameResult : null;
  const blameStatus =
    showBlame && canBlame
      ? blame?.error
        ? `Blame unavailable: ${blame.error}`
        : !blame
          ? 'Loading blame...'
          : blame.ranges?.length === 0
            ? 'No Git history for this file.'
            : null
      : null;

  return (
    <div className="files-panel">
      <div className="files-head">
        <span className="files-preview-path" title={path}>
          {path}
        </span>
        {ref ? (
          <span className="files-size files-preview-ref" title={`${ref} (read-only)`}>
            {ref} (read-only)
          </span>
        ) : null}
        {content ? <span className="files-size">{formatBytes(content.size)}</span> : null}
        <button
          type="button"
          className={`mini-btn${showBlame ? ' primary' : ''}`}
          aria-pressed={showBlame}
          disabled={!canBlame}
          title={showBlame ? 'Hide Git blame' : 'Show Git blame'}
          onClick={() => {
            setBlameResult(null);
            setShowBlame(!showBlame);
          }}
        >
          Blame
        </button>
      </div>
      {blameStatus ? (
        <div className="files-note" role="status">
          {blameStatus}
        </div>
      ) : null}
      {error !== null ? (
        <ErrorState title="File unavailable" onRetry={() => setReadVersion((value) => value + 1)}>
          {error}
        </ErrorState>
      ) : content ? (
        <FilePreview content={content} path={path} blame={blame?.ranges} />
      ) : (
        <div className="files-preview">
          <div className="panel-loading">Loading…</div>
        </div>
      )}
    </div>
  );
}

function FilePreview({
  content,
  path,
  blame,
}: {
  content: FileContent;
  path: string;
  blame: FileBlameRange[] | undefined;
}) {
  const { lines, truncated } = useMemo(() => {
    if (content.binary) return { lines: [], truncated: false };
    const text = content.text.replace(/\r\n/g, '\n');
    const all =
      text === '' ? [] : text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
    return {
      lines: all.slice(0, MAX_FILE_PREVIEW_LINES),
      truncated: all.length > MAX_FILE_PREVIEW_LINES,
    };
  }, [content]);
  const attribution = useMemo(() => {
    if (!blame?.length) return null;
    const rows: (FileBlameRange | undefined)[] = Array(lines.length);
    for (const range of blame) {
      const start = range.startLine - 1;
      rows.fill(range, start, start + range.lineCount);
    }
    return rows;
  }, [blame, lines.length]);
  const [highlighted, setHighlighted] = useState<{
    lines: string[];
    tokens: ThemedToken[][] | null;
  } | null>(null);

  useEffect(() => {
    if (lines.length === 0 || lines.length > MAX_HIGHLIGHT_LINES) return;
    let cancelled = false;
    void highlightLines(lines.join('\n'), path).then((tokens) => {
      if (!cancelled) setHighlighted({ lines, tokens });
    });
    return () => {
      cancelled = true;
    };
  }, [lines, path]);

  if (content.binary) {
    return (
      <div className="files-preview">
        <div className="panel-empty">Binary file · {formatBytes(content.size)}</div>
      </div>
    );
  }

  if (lines.length === 0) {
    return (
      <div className="files-preview">
        <div className="panel-empty">Empty file</div>
      </div>
    );
  }

  const tokens = highlighted?.lines === lines ? highlighted.tokens : null;
  const tokenLines = tokens && tokens.length === lines.length ? tokens : null;

  return (
    <div className="files-preview">
      <div className="code-lines">
        {lines.map((line, index) => (
          <div className="code-line" key={index}>
            {attribution ? <BlameLabel range={attribution[index]} /> : null}
            <span className="code-num">{index + 1}</span>
            <span className="code-text">
              {tokenLines
                ? (tokenLines[index] ?? []).map((token, tokenIndex) => (
                    <span key={tokenIndex} style={tokenStyle(token)}>
                      {token.content}
                    </span>
                  ))
                : line || ' '}
            </span>
          </div>
        ))}
      </div>
      {content.truncated ? <div className="files-note">Preview truncated.</div> : null}
      {truncated ? (
        <div className="files-note">Showing the first {MAX_FILE_PREVIEW_LINES} lines.</div>
      ) : null}
    </div>
  );
}

function BlameLabel({ range }: { range: FileBlameRange | undefined }) {
  const commit = range?.commit;
  return (
    <span
      className="code-blame"
      title={commit ? `${commit.author}\n${commit.hash}\n${commit.summary}` : undefined}
    >
      {commit ? `${commit.hash.slice(0, 8)}  ${commit.author}` : range ? 'Uncommitted' : null}
    </span>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
