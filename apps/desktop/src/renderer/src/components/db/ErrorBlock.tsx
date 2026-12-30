import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react';
import type { DbStatementError } from '@nest/shared';
import { copyErrorText } from './copy';

export interface ErrorBlockProps {
  error: DbStatementError;
  sql: string;
  connectionName: string;
  database: string;
  /** Duration of the failed statement, shown next to the code chip when known. */
  durationMs?: number;
  onJump?: () => void;
  onCopyError: (text: string) => void;
}

/** Ctrl+C on Windows/Linux, Cmd+C on macOS. */
export function isCopyShortcut(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
}): boolean {
  return (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c';
}

/** `line:column` when the driver knows the position, else the raw offset, else nothing. */
export function errorPosition(error: DbStatementError): string {
  if (error.line !== null) {
    return error.column === null ? String(error.line) : `${error.line}:${error.column}`;
  }
  return error.position === null ? '' : String(error.position);
}

/**
 * The failed statement: message, code, position, detail and hint, the SQL that
 * failed and the two actions that matter — copy the whole block for a chat, or
 * jump the caret to the reported position.
 */
export function ErrorBlock({
  error,
  sql,
  connectionName,
  database,
  durationMs,
  onJump,
  onCopyError,
}: ErrorBlockProps): ReactElement {
  const position = errorPosition(error);
  const context = [connectionName, database].filter((part) => part !== '').join(' · ');
  const hasDetail = error.detail !== null && error.detail !== '';
  const hasHint = error.hint !== null && error.hint !== '';
  const hasRows = position !== '' || hasDetail || hasHint;

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (!isCopyShortcut(event)) return;
    event.preventDefault();
    onCopyError(copyErrorText({ error, sql, connectionName, database }));
  }

  return (
    <div
      className="db-err"
      role="alert"
      data-testid="db-error-block"
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      <div className="db-err-head">
        <span className="db-err-ic" aria-hidden="true">
          !
        </span>
        <span className="db-err-title">Query failed</span>
        {error.code !== null && error.code !== '' ? (
          <span className="db-err-code">{error.code}</span>
        ) : null}
        {durationMs !== undefined ? (
          <span className="db-err-ms">{Math.round(durationMs)} ms</span>
        ) : null}
      </div>
      <div className="db-err-msg">{error.message}</div>
      {hasRows ? (
        <div className="db-err-rows">
          {position !== '' ? (
            <>
              <span className="db-err-k">Position</span>
              <span className="db-err-v">{position}</span>
            </>
          ) : null}
          {hasDetail ? (
            <>
              <span className="db-err-k">Detail</span>
              <span className="db-err-v">{error.detail}</span>
            </>
          ) : null}
          {hasHint ? (
            <>
              <span className="db-err-k">Hint</span>
              <span className="db-err-v db-err-v-hint">{error.hint}</span>
            </>
          ) : null}
        </div>
      ) : null}
      {sql !== '' ? <pre className="db-err-sql">{sql}</pre> : null}
      <div className="db-err-foot">
        <button
          type="button"
          className="db-btn db-btn-mini db-btn-danger-ghost"
          onClick={() => onCopyError(copyErrorText({ error, sql, connectionName, database }))}
        >
          Copy error
        </button>
        {onJump !== undefined && error.line !== null ? (
          <button type="button" className="db-btn db-btn-mini" onClick={onJump}>
            Jump to position
          </button>
        ) : null}
        {context !== '' ? <span className="db-err-ctx">{context}</span> : null}
      </div>
    </div>
  );
}
