import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactElement,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { DbCell, DbColumnMeta, DbStatementResult } from '@nest/shared';
import { copyCellText, formatJsonCell } from './copy';
import type { CopyFormat } from './copy';
import { clampMenuPosition } from './dbLayout';
import { MAX_GRID_ROWS } from '../../state/dbTabsStore';

const ROW_HEIGHT = 26;
const ROW_NUMBER_WIDTH = 44;
const OVERSCAN = 8;
const MIN_COLUMN_WIDTH = 104;
const MAX_COLUMN_WIDTH = 340;
const COPY_FORMATS: readonly CopyFormat[] = ['tsv', 'csv', 'json'];

/** Hard cap on rows loaded into one grid; owned by the store and re-exported here. */
export { MAX_GRID_ROWS };
/** Page sizes offered by the toolbar select and its Load buttons. */
export const PAGE_SIZE_OPTIONS = [500, 1000, 2000] as const;
export type PageSize = (typeof PAGE_SIZE_OPTIONS)[number];

export interface ResultGridProps {
  result: DbStatementResult;
  onCopy: (format: CopyFormat, rows?: DbCell[][]) => void;
  /** Copies the plain text of one cell; without it a cell copy does nothing. */
  onCopyCellText?: (text: string) => void;
  /** Fetches the next page; absent disables the Load more controls. */
  onLoadMore?: (maxRows: number) => void;
  /** True while a db.cursor.fetch is in flight. */
  loadingMore?: boolean;
  /** Page size chosen in the toolbar; the primary Load button requests it (default 500). */
  pageSize?: PageSize;
  /** Identity of this result across pages; a new value resets the selection. Defaults to the
   * statement index, SQL and duration. */
  resultKey?: string;
}

interface CellRef {
  row: number;
  col: number;
}

interface JsonViewState extends CellRef {
  name: string;
  value: string;
}

/** Tab label of one statement of a multi-statement run. */
export function statementLabel(index: number): string {
  return `Result ${index + 1}`;
}

/** The footer line of a result: rows for a selection, affected rows for a command. */
export function resultSummary(result: DbStatementResult): string {
  if (result.status === 'error') return '';
  const ms = `${Math.round(result.durationMs)} ms`;
  if (result.columns === null) return `${result.affectedRows ?? 0} affected · ${ms}`;
  const rows = result.rows?.length ?? result.rowCount ?? 0;
  return result.hasMore ? `${rows} rows loaded · ${ms}` : `${rows} rows · ${ms}`;
}

export function gridColumns(result: DbStatementResult): DbColumnMeta[] {
  return result.columns ?? [];
}

/** Identity of one result for the grid's selection reset. */
export function resultResetKey(result: DbStatementResult, resultKey?: string): string {
  return resultKey ?? `${result.index}|${result.sql}|${result.durationMs}`;
}

/** Column width guessed from the header text; long values still truncate with an ellipsis. */
export function columnWidth(column: DbColumnMeta): number {
  const label = `${column.name} ${column.dataType}`;
  const guess = MIN_COLUMN_WIDTH + Math.max(0, label.length - 12) * 7;
  return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, guess));
}

/** Display text of one cell: NULL stays visible, tabs and line breaks collapse to spaces. */
export function cellText(cell: DbCell | undefined): string {
  if (cell === null || cell === undefined) return 'NULL';
  if (typeof cell === 'string') return cell.replace(/[\t\r\n]+/g, ' ');
  return String(cell);
}

/** The sticky header row: a row-number gutter and one header cell per column. */
export function ResultGridHeader({ columns }: { columns: DbColumnMeta[] }): ReactElement {
  return (
    <div className="db-grid-row db-grid-headrow">
      <div
        className="db-grid-cell db-grid-rownum"
        style={{ width: ROW_NUMBER_WIDTH, flex: `0 0 ${ROW_NUMBER_WIDTH}px` }}
      />
      {columns.map((column, index) => {
        const width = columnWidth(column);
        return (
          <div
            key={`${column.name}-${index}`}
            className="db-grid-cell db-grid-headcell"
            style={{ width, flex: `0 0 ${width}px` }}
          >
            <span className="db-grid-colname">{column.name}</span>
            <span
              className={`db-grid-coltype${column.kind === 'json' ? ' db-grid-coltype-json' : ''}`}
            >
              {column.dataType}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * The result table: sticky header with column names and types, virtualised
 * rows, row selection (click, Ctrl/Cmd-click, Shift-click) and clipboard copies
 * of the selection or of the whole result in TSV, CSV or JSON.
 */
export function ResultGrid({
  result,
  onCopy,
  onCopyCellText,
  onLoadMore,
  loadingMore = false,
  pageSize,
  resultKey,
}: ResultGridProps): ReactElement {
  const resetKey = resultResetKey(result, resultKey);
  const columns = gridColumns(result);
  const rows = useMemo(() => result.rows ?? [], [result]);
  const pageable =
    result.status === 'ok' && result.columns !== null && result.hasMore && result.cursorId !== null;
  const atCap = rows.length >= MAX_GRID_ROWS;
  const primaryPageSize = pageSize ?? 500;
  const showTrunc = !pageable && result.cursorId === null && (result.truncated || result.hasMore);
  const summary = resultSummary(result);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const copyWrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<number | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<number>>(() => new Set<number>());
  const [selectedCell, setSelectedCell] = useState<CellRef | null>(null);
  const [jsonView, setJsonView] = useState<JsonViewState | null>(null);
  const [copyOpen, setCopyOpen] = useState(false);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);

  // Another result is another set of rows: the old selection means nothing there.
  // Appending a page keeps the identity, so a loaded selection survives Load more.
  useEffect(() => {
    setSelected(new Set<number>());
    setSelectedCell(null);
    setJsonView(null);
    setMenuAt(null);
    anchorRef.current = null;
  }, [resetKey]);

  useEffect(() => {
    if (!copyOpen) return;
    function onMouseDown(event: MouseEvent): void {
      const wrap = copyWrapRef.current;
      if (wrap !== null && event.target instanceof Node && wrap.contains(event.target)) return;
      setCopyOpen(false);
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setCopyOpen(false);
    }
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [copyOpen]);

  // The context menu closes on Escape, a click anywhere else or an item choice.
  useEffect(() => {
    if (menuAt === null) return;
    function onMouseDown(event: MouseEvent): void {
      const menu = menuRef.current;
      if (menu !== null && event.target instanceof Node && menu.contains(event.target)) return;
      setMenuAt(null);
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setMenuAt(null);
    }
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuAt]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN,
  });

  const totalWidth =
    ROW_NUMBER_WIDTH + columns.reduce((sum, column) => sum + columnWidth(column), 0);

  function selectRow(index: number, event: ReactMouseEvent<HTMLDivElement>): void {
    if (event.shiftKey && anchorRef.current !== null) {
      const start = Math.min(anchorRef.current, index);
      const end = Math.max(anchorRef.current, index);
      const next = new Set<number>();
      for (let row = start; row <= end; row += 1) next.add(row);
      setSelected(next);
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      const next = new Set<number>(selected);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      setSelected(next);
      anchorRef.current = index;
      return;
    }
    setSelected(new Set<number>([index]));
    anchorRef.current = index;
  }

  function selectCell(
    rowIndex: number,
    columnIndex: number,
    column: DbColumnMeta,
    cell: DbCell | undefined,
    event: ReactMouseEvent<HTMLDivElement>,
  ): void {
    event.stopPropagation();
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      setSelectedCell(null);
      setJsonView(null);
      selectRow(rowIndex, event);
      return;
    }
    setSelectedCell({ row: rowIndex, col: columnIndex });
    setSelected(new Set<number>([rowIndex]));
    anchorRef.current = rowIndex;
    if (column.kind !== 'json' || typeof cell !== 'string') {
      setJsonView(null);
      return;
    }
    const sameCell = jsonView !== null && jsonView.row === rowIndex && jsonView.col === columnIndex;
    setJsonView(
      sameCell
        ? null
        : { row: rowIndex, col: columnIndex, name: column.name, value: formatJsonCell(cell) },
    );
  }

  function pickedRows(): DbCell[][] {
    return [...selected]
      .sort((left, right) => left - right)
      .map((index) => rows[index])
      .filter((row): row is DbCell[] => row !== undefined);
  }

  function copyCell(): void {
    if (selectedCell === null) return;
    const cell = rows[selectedCell.row]?.[selectedCell.col];
    onCopyCellText?.(copyCellText(cell));
  }

  function copyRows(format: CopyFormat): void {
    const picked = pickedRows();
    onCopy(format, picked.length > 0 ? picked : undefined);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'c') return;
    if (selectedCell !== null) {
      event.preventDefault();
      copyCell();
      return;
    }
    if (selected.size === 0) return;
    const picked = pickedRows();
    if (picked.length === 0) return;
    event.preventDefault();
    onCopy('tsv', picked);
  }

  function handleContextMenu(event: ReactMouseEvent<HTMLDivElement>): void {
    event.preventDefault();
    setMenuAt(
      clampMenuPosition(event.clientX, event.clientY, 200, 150, {
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    );
  }

  return (
    <div className="db-grid" data-testid="db-grid">
      <div className="db-grid-bar">
        <span className="db-grid-title">Result</span>
        {columns.length > 0 ? (
          <div className="db-grid-copy" ref={copyWrapRef}>
            <button
              type="button"
              className="db-btn db-btn-mini"
              aria-haspopup="menu"
              aria-expanded={copyOpen}
              onClick={() => setCopyOpen((open) => !open)}
            >
              Copy ▾
            </button>
            {copyOpen ? (
              <div className="db-menu db-menu-inline" role="menu">
                {COPY_FORMATS.map((format) => (
                  <button
                    key={format}
                    type="button"
                    role="menuitem"
                    className="db-menu-item"
                    onClick={() => {
                      setCopyOpen(false);
                      onCopy(format);
                    }}
                  >
                    {format.toUpperCase()}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      {pageable ? (
        <div className="db-grid-more">
          <span className="db-grid-more-legend">Loaded {rows.length} rows (more available)</span>
          {onLoadMore !== undefined ? (
            <>
              <button
                type="button"
                className="db-btn db-btn-mini"
                data-testid="db-load-more"
                disabled={loadingMore || atCap}
                onClick={() => onLoadMore(primaryPageSize)}
              >
                Load +{primaryPageSize}
              </button>
              {primaryPageSize !== 2000 ? (
                <button
                  type="button"
                  className="db-btn db-btn-mini"
                  data-testid="db-load-more-2000"
                  disabled={loadingMore || atCap}
                  onClick={() => onLoadMore(2000)}
                >
                  Load +2000
                </button>
              ) : null}
            </>
          ) : null}
          <button
            type="button"
            className="db-btn db-btn-mini"
            data-testid="db-copy-loaded"
            onClick={() => onCopy('tsv')}
          >
            Copy loaded
          </button>
          {atCap ? (
            <span className="db-load-cap" data-testid="db-load-cap">
              Row cap reached ({MAX_GRID_ROWS} rows). Add LIMIT or WHERE to narrow the query.
            </span>
          ) : null}
        </div>
      ) : null}
      {showTrunc ? (
        <div className="db-grid-trunc">
          <button type="button" className="db-grid-trunc-btn" onClick={() => onCopy('tsv')}>
            first {rows.length}
            {result.rowCount !== null && result.rowCount > rows.length
              ? ` of ${result.rowCount}`
              : ''}{' '}
            rows · Copy
          </button>
        </div>
      ) : null}
      {columns.length > 0 ? (
        <div
          className="db-grid-scroll"
          ref={scrollRef}
          tabIndex={0}
          role="grid"
          aria-label="Query result"
          onKeyDown={handleKeyDown}
          onContextMenu={handleContextMenu}
        >
          <div className="db-grid-inner" style={{ width: totalWidth }}>
            <div className="db-grid-header">
              <ResultGridHeader columns={columns} />
            </div>
            <div className="db-grid-body" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((item) => {
                const row = rows[item.index] ?? [];
                const rowSelected = selected.has(item.index);
                return (
                  <div
                    key={item.key}
                    className={`db-grid-row db-grid-datarow${rowSelected ? ' db-grid-row-selected' : ''}`}
                    data-selected={rowSelected ? 'true' : undefined}
                    data-row={item.index}
                    style={{ transform: `translateY(${item.start}px)`, height: ROW_HEIGHT }}
                    onClick={(event) => selectRow(item.index, event)}
                  >
                    <div
                      className="db-grid-cell db-grid-rownum"
                      style={{ width: ROW_NUMBER_WIDTH, flex: `0 0 ${ROW_NUMBER_WIDTH}px` }}
                      onClick={(event) => {
                        event.stopPropagation();
                        setSelectedCell(null);
                        setJsonView(null);
                        selectRow(item.index, event);
                      }}
                    >
                      {item.index + 1}
                    </div>
                    {columns.map((column, columnIndex) => {
                      const cell = row[columnIndex];
                      const width = columnWidth(column);
                      const classes = ['db-grid-cell', 'db-grid-datacell'];
                      if (cell === null || cell === undefined) classes.push('db-grid-null');
                      else if (typeof cell === 'number') classes.push('db-grid-num');
                      if (column.kind === 'json' && cell !== null && cell !== undefined) {
                        classes.push('db-grid-json');
                      }
                      const cellSelected =
                        selectedCell !== null &&
                        selectedCell.row === item.index &&
                        selectedCell.col === columnIndex;
                      if (cellSelected) classes.push('db-grid-cell-selected');
                      const text = cellText(cell);
                      return (
                        <div
                          key={`${column.name}-${columnIndex}`}
                          className={classes.join(' ')}
                          data-selected-cell={cellSelected ? 'true' : undefined}
                          style={{ width, flex: `0 0 ${width}px` }}
                          title={text}
                          onClick={(event) =>
                            selectCell(item.index, columnIndex, column, cell, event)
                          }
                          onContextMenu={() => {
                            setSelectedCell({ row: item.index, col: columnIndex });
                            if (!selected.has(item.index)) {
                              setSelected(new Set<number>([item.index]));
                              anchorRef.current = item.index;
                            }
                          }}
                        >
                          {text}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}
      {jsonView !== null ? (
        <div className="db-json-view" data-testid="db-json-view">
          <div className="db-json-view-head">
            <span className="db-json-view-name">{jsonView.name}</span>
            <button type="button" className="db-btn db-btn-mini" onClick={() => setJsonView(null)}>
              Close
            </button>
          </div>
          <pre className="db-json-view-pre">{jsonView.value}</pre>
        </div>
      ) : null}
      {menuAt !== null ? (
        <div
          className="db-menu db-context-menu"
          role="menu"
          ref={menuRef}
          style={{ left: menuAt.x, top: menuAt.y }}
        >
          <button
            type="button"
            role="menuitem"
            className="db-menu-item"
            disabled={selectedCell === null}
            onClick={() => {
              setMenuAt(null);
              copyCell();
            }}
          >
            Copy cell
          </button>
          {COPY_FORMATS.map((format) => (
            <button
              key={format}
              type="button"
              role="menuitem"
              className="db-menu-item"
              onClick={() => {
                setMenuAt(null);
                copyRows(format);
              }}
            >
              Copy rows as {format.toUpperCase()}
            </button>
          ))}
        </div>
      ) : null}
      {summary !== '' ? <div className="db-grid-foot">{summary}</div> : null}
    </div>
  );
}
