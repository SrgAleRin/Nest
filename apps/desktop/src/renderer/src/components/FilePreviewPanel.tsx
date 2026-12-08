import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MAX_FILE_PREVIEW_LINES } from '@nest/shared';
import type { FileBlameRange, FileContent, NestClient, Session } from '@nest/shared';
import { ErrorState } from '@nest/ui';
import type { ThemedToken } from 'shiki/core';
import { highlightLines, tokenStyle } from '../highlight';
import type { Notify } from '../hooks/useAppBootstrap';
import type { FilePreviewTarget } from '../state/centerTabs';
import { errorMessage } from '../utils';
import { AskAgentDialog } from './AskAgentDialog';
import type { AskAgentHost } from './DiffPanel';
import { PlusIcon } from './Icons';
import { useAskAgent } from './useAskAgent';

/** Clamps a 1-based jump line to `[1, totalLines]`, or `null` when absent. */
export function clampPreviewLine(
  line: number | null | undefined,
  totalLines: number,
): number | null {
  if (line === null || line === undefined || !Number.isFinite(line) || totalLines <= 0) {
    return null;
  }
  return Math.min(Math.max(1, Math.round(line)), totalLines);
}

/**
 * The lines a preview draws: the text of the file, split the way the editor
 * splits it. Exported because the `Ask Agent` excerpt must quote exactly what
 * the user selected, and a second split of the same text could drift.
 */
export function previewFileLines(content: FileContent): { lines: string[]; truncated: boolean } {
  if (content.binary) return { lines: [], truncated: false };
  const text = content.text.replace(/\r\n/g, '\n');
  const all =
    text === '' ? [] : text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  return {
    lines: all.slice(0, MAX_FILE_PREVIEW_LINES),
    truncated: all.length > MAX_FILE_PREVIEW_LINES,
  };
}

/** A prompt never carries more than this many lines of a file. */
export const MAX_ASK_EXCERPT_LINES = 200;

/**
 * The excerpt of one line range: the lines themselves, capped so a selection of
 * a whole large file cannot turn into a megabyte of prompt. The cap is stated in
 * the text, so the agent knows it did not read everything.
 */
export function previewLineExcerpt(
  lines: readonly string[],
  startLine: number,
  endLine: number,
): string {
  const from = Math.min(startLine, endLine);
  const to = Math.max(startLine, endLine);
  const picked = lines.slice(from - 1, to);
  if (picked.length <= MAX_ASK_EXCERPT_LINES) return picked.join('\n');
  const dropped = picked.length - MAX_ASK_EXCERPT_LINES;
  return `${picked.slice(0, MAX_ASK_EXCERPT_LINES).join('\n')}\n… (${dropped} more lines not included)`;
}

const MAX_HIGHLIGHT_LINES = 4000;

type BlameResult = { content: FileContent } & (
  | { ranges: FileBlameRange[]; error?: never }
  | { ranges?: never; error: string }
);

export function FilePreviewPanel({
  client,
  taskId,
  target,
  refreshKey,
  sessions = [],
  selectedSessionId = null,
  askAgent = null,
  onNotify,
}: {
  client: NestClient;
  taskId: string;
  target: FilePreviewTarget;
  refreshKey: number;
  /** Every session of the task; `Ask Agent` filters them itself. */
  sessions?: Session[];
  selectedSessionId?: string | null;
  /** The `Ask Agent` hand-off; absent, the preview simply shows no action. */
  askAgent?: AskAgentHost | null;
  /** Shows the toast a successful send leaves behind. */
  onNotify?: Notify;
}) {
  const { path, ref, line: targetLine = null, lineNonce = 0 } = target;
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

  /**
   * `Ask Agent` of the preview: the whole file or the line range the user
   * clicked. A send reaches a session PTY and never touches the workspace, so
   * the preview stays exactly where the user left it.
   */
  const ask = useAskAgent({
    client,
    taskId,
    sessions,
    selectedSessionId,
    harnesses: askAgent?.harnesses ?? [],
    newSessionDefault: askAgent?.newSessionDefault ?? '',
    onSelectSession: askAgent?.onSelectSession ?? (() => undefined),
    onStartSession: askAgent?.onStartSession ?? (() => undefined),
    onActivateSurface: askAgent?.onActivateSurface ?? (() => undefined),
    onNotify,
  });
  const openAsk = ask.open;
  /** The line the last `+` clicked, so `Shift+click` asks about a range. */
  const lineAnchor = useRef<number | null>(null);
  const [askRange, setAskRange] = useState<{ start: number; end: number } | null>(null);
  const lines = useMemo(() => (content === null ? [] : previewFileLines(content).lines), [content]);

  // Another file starts a new selection: the anchor of the old one means nothing
  // here, even though the panel is normally remounted per target.
  useEffect(() => {
    lineAnchor.current = null;
    setAskRange(null);
  }, [path, ref]);

  // The highlight belongs to the open composer, so it goes when the dialog does,
  // whether the user closed it, pressed Escape or opened the session instead.
  const dialogOpen = ask.dialog !== null;
  useEffect(() => {
    if (dialogOpen) return;
    setAskRange(null);
  }, [dialogOpen]);

  const openWholeFile = useCallback((): void => {
    lineAnchor.current = null;
    setAskRange(null);
    openAsk({
      kind: 'workspace-file',
      file: { path, ref, startLine: null, endLine: null, excerpt: null },
    });
  }, [openAsk, path, ref]);

  const openLine = useCallback(
    (lineNumber: number, extend: boolean): void => {
      const anchor = extend ? lineAnchor.current : null;
      const from = anchor ?? lineNumber;
      const startLine = Math.min(from, lineNumber);
      const endLine = Math.max(from, lineNumber);
      lineAnchor.current = lineNumber;
      setAskRange({ start: startLine, end: endLine });
      openAsk({
        kind: 'workspace-file',
        file: {
          path,
          ref,
          startLine,
          endLine,
          excerpt: previewLineExcerpt(lines, startLine, endLine),
        },
      });
    },
    [lines, openAsk, path, ref],
  );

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
        {askAgent !== null ? (
          <button
            type="button"
            className="mini-btn"
            data-testid="file-preview-ask"
            title="Ask an agent about this file"
            onClick={openWholeFile}
          >
            Ask Agent
          </button>
        ) : null}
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
        <FilePreview
          content={content}
          path={path}
          blame={blame?.ranges}
          targetLine={targetLine}
          lineNonce={lineNonce}
          onAskLine={askAgent === null ? undefined : openLine}
          selectedRange={askRange}
        />
      ) : (
        <div className="files-preview">
          <div className="panel-loading">Loading…</div>
        </div>
      )}
      {ask.dialog !== null ? <AskAgentDialog {...ask.dialog} /> : null}
    </div>
  );
}

export function FilePreview({
  content,
  path,
  blame,
  targetLine = null,
  lineNonce = 0,
  onAskLine,
  selectedRange = null,
}: {
  content: FileContent;
  path: string;
  blame: FileBlameRange[] | undefined;
  targetLine?: number | null;
  lineNonce?: number;
  /**
   * Opens `Ask Agent` on one line; `extend` is the `Shift` of a range request,
   * measured from the line of the previous click.
   */
  onAskLine?: ((lineNumber: number, extend: boolean) => void) | undefined;
  /** The line range the last `Ask Agent` click selected, marked in the gutter. */
  selectedRange?: { start: number; end: number } | null;
}) {
  const previewRef = useRef<HTMLDivElement | null>(null);
  const { lines, truncated } = useMemo(() => previewFileLines(content), [content]);
  const activeLine = clampPreviewLine(targetLine, lines.length);

  useEffect(() => {
    if (activeLine === null) return;
    const container = previewRef.current;
    if (!container) return;
    const row = container.querySelector<HTMLElement>(`.code-line[data-line="${activeLine}"]`);
    row?.scrollIntoView({ block: 'center' });
  }, [activeLine, lineNonce]);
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
    <div className="files-preview" ref={previewRef}>
      <div className="code-lines">
        {lines.map((line, index) => {
          const lineNumber = index + 1;
          const highlightedLine = activeLine === lineNumber;
          const inRange =
            selectedRange !== null &&
            lineNumber >= Math.min(selectedRange.start, selectedRange.end) &&
            lineNumber <= Math.max(selectedRange.start, selectedRange.end);
          return (
            <div
              className={`code-line${highlightedLine ? ' code-line-target' : ''}${
                inRange ? ' code-line-ask-range' : ''
              }`}
              data-line={lineNumber}
              key={index}
            >
              {onAskLine ? (
                <button
                  type="button"
                  className="code-ask-btn"
                  data-testid="file-line-ask"
                  data-line={lineNumber}
                  aria-label={`Ask agent about line ${lineNumber}`}
                  title="Ask agent about this line (Shift+click to select a range)"
                  onClick={(event) => onAskLine(lineNumber, event.shiftKey)}
                >
                  <PlusIcon size={12} />
                </button>
              ) : null}
              {attribution ? <BlameLabel range={attribution[index]} /> : null}
              <span className="code-num">{lineNumber}</span>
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
          );
        })}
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
