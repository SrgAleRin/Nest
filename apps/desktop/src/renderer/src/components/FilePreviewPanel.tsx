import { useEffect, useMemo, useState } from 'react';
import type { FileContent, NestClient } from '@nest/shared';
import { ErrorState } from '@nest/ui';
import type { ThemedToken } from 'shiki/core';
import { highlightLines, tokenStyle } from '../highlight';
import type { FilePreviewTarget } from '../state/centerTabs';
import { errorMessage } from '../utils';

const MAX_PREVIEW_LINES = 5000;
const MAX_HIGHLIGHT_LINES = 4000;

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

  return (
    <div className="files-panel">
      <div className="files-head">
        <span className="files-preview-path" title={path}>
          {path}
        </span>
        {ref ? <span className="files-size">{ref} (read-only)</span> : null}
        {content ? <span className="files-size">{formatBytes(content.size)}</span> : null}
      </div>
      {error !== null ? (
        <ErrorState title="File unavailable" onRetry={() => setReadVersion((value) => value + 1)}>
          {error}
        </ErrorState>
      ) : content ? (
        <FilePreview content={content} path={path} />
      ) : (
        <div className="files-preview">
          <div className="panel-loading">Loading…</div>
        </div>
      )}
    </div>
  );
}

function FilePreview({ content, path }: { content: FileContent; path: string }) {
  const { lines, truncated } = useMemo(() => {
    if (content.binary) return { lines: [], truncated: false };
    const text = content.text.replace(/\r\n/g, '\n');
    const all =
      text === '' ? [] : text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
    return { lines: all.slice(0, MAX_PREVIEW_LINES), truncated: all.length > MAX_PREVIEW_LINES };
  }, [content]);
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
        <div className="files-note">Showing the first {MAX_PREVIEW_LINES} lines.</div>
      ) : null}
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
