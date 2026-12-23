import { memo, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type {
  ChangeRow,
  ChangeSections as ChangeSectionsModel,
  ChangeSide,
  ConflictRow,
} from '../sourceControl';
import { canDiscardRow, rowTone } from '../sourceControl';
import type { GitFileView, GitSelection } from '../state/gitSnapshot';
import { basename } from '../utils';
import { virtualListHeight, virtualRowTop } from '../fileTree';
import { FileTree, useScrollElement, useVirtualScrollMargin } from './FileTree';
import { CheckIcon, PlusIcon, TrashIcon, TreeFileIcon } from './Icons';

type AnyRow = ChangeRow | ConflictRow;

/**
 * Above this many rows of one section the flat list draws only the rows on
 * screen. A short section keeps the plain DOM every server-rendered test pins.
 */
const VIRTUALIZE_ROWS_AT = 100;
/** Estimated height of one change row; the rows measure themselves. */
const CHANGE_ROW_HEIGHT = 26;
/** Rows drawn outside the viewport, so a fast scroll does not show a gap. */
const OVERSCAN = 10;

interface ChangeSectionsProps {
  sections: ChangeSectionsModel;
  filter: string;
  view: GitFileView;
  selection: GitSelection | null;
  busy: boolean;
  /** The snapshot is stale: a discard reads the status again before it runs. */
  stale: boolean;
  /** `HEAD` exists: a tracked row cannot be discarded without it. */
  hasHead: boolean;
  /** Paths that also have a staged side, so an unstaged row of one is partial. */
  stagedPaths: ReadonlySet<string>;
  onOpen: (path: string, mode: ChangeSide) => void;
  /** Opens the `Resolve Conflict` tab of one unmerged path. */
  onOpenConflict: (path: string) => void;
  onStage: (paths: string[]) => void;
  onUnstage: (paths: string[]) => void;
  /** Stages resolved conflict paths through `git.conflict.stageResolved`. */
  onStageResolved?: (paths: string[]) => void;
  onDiscard: (row: AnyRow) => void;
  onClearSelection: () => void;
  /**
   * Hands every conflicted file to an agent session, which edits them on disk.
   * Optional: without it the `Conflicts` header keeps its hint instead.
   */
  onResolveAllConflicts?: () => void;
  /** The scrolling element around the list; a long section virtualizes in it. */
  scrollRef?: RefObject<HTMLElement | null>;
}

/**
 * `Conflicts`, `Unstaged`, `Staged` and `Untracked` as independent sections,
 * built from the explicit booleans of the status. Arrow keys walk the rows,
 * Enter opens the row's side as a patch and Escape clears the selection. A row
 * of `Conflicts` is never a patch: it opens the conflict editor instead.
 */
export function ChangeList({
  sections,
  filter,
  view,
  selection,
  busy,
  stale,
  hasHead,
  stagedPaths,
  onOpen,
  onOpenConflict,
  onStage,
  onUnstage,
  onStageResolved,
  onDiscard,
  onClearSelection,
  onResolveAllConflicts,
  scrollRef,
}: ChangeSectionsProps) {
  const listRef = useRef<HTMLDivElement | null>(null);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // Escape only belongs to the list while it has a selection; otherwise it
    // must reach the drawer, which closes on it.
    if (event.key === 'Escape') {
      if (selection === null) return;
      event.preventDefault();
      onClearSelection();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    // In `Tree` mode a directory row is a real stop of the same walk, so the
    // arrows visit collapsed and expanded groups too.
    const selector = view === 'tree' ? '.change-open, .tree-dir' : '.change-open';
    const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>(selector) ?? [])];
    if (buttons.length === 0) return;
    event.preventDefault();
    const active = document.activeElement;
    const index = buttons.findIndex((button) => button === active || button.contains(active));
    const last = buttons.length - 1;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? last
          : event.key === 'ArrowDown'
            ? index < 0
              ? 0
              : Math.min(index + 1, last)
            : index <= 0
              ? 0
              : index - 1;
    buttons[next]?.focus();
  };

  if (sections.total === 0) {
    return (
      <div className="change-list" ref={listRef}>
        <div className="git-files">
          <div className="panel-empty" data-testid="changes-empty">
            {filter.trim() ? `No change matches “${filter.trim()}”` : 'Working tree is clean'}
          </div>
        </div>
      </div>
    );
  }

  const groups: Array<{
    id: string;
    title: string;
    rows: AnyRow[];
    action: { label: string; title: string; run: (paths: string[]) => void } | null;
  }> = [
    {
      id: 'conflicts',
      title: 'Conflicts',
      rows: sections.conflicts,
      action: null,
    },
    {
      id: 'unstaged',
      title: 'Unstaged',
      rows: sections.unstaged,
      action: {
        label: 'Stage group',
        title: 'Stage every file of this section (git add)',
        run: onStage,
      },
    },
    {
      id: 'staged',
      title: 'Staged',
      rows: sections.staged,
      action: {
        label: 'Unstage all',
        title: 'Unstage every staged file (git restore --staged)',
        run: onUnstage,
      },
    },
    {
      id: 'untracked',
      title: 'Untracked',
      rows: sections.untracked,
      action: {
        label: 'Stage group',
        title: 'Stage every untracked file of this section (git add)',
        run: onStage,
      },
    },
  ];

  const renderRow = (row: AnyRow, depth: number): ReactNode => (
    <ChangeRowView
      key={`${row.path}:${'side' in row ? row.side : 'conflict'}`}
      row={row}
      depth={depth}
      view={view}
      busy={busy}
      stale={stale}
      hasHead={hasHead}
      stagedPaths={stagedPaths}
      selected={
        selection !== null &&
        selection.path === row.path &&
        'side' in row &&
        selection.mode === row.side
      }
      onOpen={onOpen}
      onOpenConflict={onOpenConflict}
      onStage={onStage}
      onUnstage={onUnstage}
      onStageResolved={onStageResolved}
      onDiscard={onDiscard}
    />
  );

  return (
    <div className="change-list" ref={listRef} onKeyDown={onKeyDown}>
      {groups
        .filter((group) => group.rows.length > 0)
        .map((group) => {
          const clearedConflictPaths =
            group.id === 'conflicts'
              ? group.rows
                  .filter(
                    (row): row is ConflictRow =>
                      !('side' in row) && row.conflictMarkersCleared === true,
                  )
                  .map((row) => row.path)
              : [];
          const allConflictsCleared =
            group.id === 'conflicts' &&
            group.rows.length > 0 &&
            clearedConflictPaths.length === group.rows.length;
          return (
            <section className="change-section" key={group.id} data-testid={`changes-${group.id}`}>
              <div className="git-files-head change-group-head">
                <span className="section-label">
                  {group.title} ({group.rows.length})
                </span>
                {group.action ? (
                  <button
                    type="button"
                    className="mini-btn subtle group-action-btn"
                    disabled={busy}
                    title={group.action.title}
                    onClick={() => group.action?.run(group.rows.map((row) => row.path))}
                  >
                    {group.action.label}
                  </button>
                ) : group.id === 'conflicts' ? (
                  <>
                    {clearedConflictPaths.length > 0 ? (
                      <button
                        type="button"
                        className="mini-btn subtle group-action-btn"
                        data-testid="conflicts-stage-resolved"
                        disabled={busy}
                        title="Stage every resolved conflict (git add)"
                        onClick={() => onStageResolved?.(clearedConflictPaths)}
                      >
                        Stage resolved ({clearedConflictPaths.length})
                      </button>
                    ) : null}
                    {onResolveAllConflicts && !allConflictsCleared ? (
                      <button
                        type="button"
                        className="mini-btn subtle group-action-btn"
                        data-testid="conflicts-resolve-all-agent"
                        disabled={busy}
                        title="Ask an agent to resolve all conflicted files directly on disk"
                        onClick={onResolveAllConflicts}
                      >
                        Resolve all with Agent
                      </button>
                    ) : null}
                    {clearedConflictPaths.length === 0 && !onResolveAllConflicts ? (
                      <span className="change-group-hint">
                        Resolve the conflict, then stage the result
                      </span>
                    ) : null}
                  </>
                ) : (
                  <span className="change-group-hint">
                    Resolve the conflict, then stage the result
                  </span>
                )}
              </div>
              {view === 'tree' ? (
                <FileTree<AnyRow>
                  entries={group.rows}
                  emptyLabel="No files"
                  {...(scrollRef ? { scrollRef } : {})}
                  renderFile={(row, depth) => renderRow(row, depth)}
                />
              ) : scrollRef && group.rows.length > VIRTUALIZE_ROWS_AT ? (
                <VirtualizedChangeGroup
                  rows={group.rows}
                  scrollRef={scrollRef}
                  renderRow={renderRow}
                />
              ) : (
                <div className="git-files">{group.rows.map((row) => renderRow(row, 0))}</div>
              )}
            </section>
          );
        })}
    </div>
  );
}

/**
 * A long section as a flat list of absolutely placed rows. The scroll margin
 * hook keeps the list anchored when a section above it changes height.
 */
function VirtualizedChangeGroup({
  rows,
  scrollRef,
  renderRow,
}: {
  rows: readonly AnyRow[];
  scrollRef: RefObject<HTMLElement | null>;
  renderRow: (row: AnyRow, depth: number) => ReactNode;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const scrollElement = useScrollElement(scrollRef);
  const scrollMargin = useVirtualScrollMargin(scrollRef, listRef, rows.length, scrollElement);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollElement,
    getItemKey: (index) => {
      const row = rows[index];
      if (!row) return index;
      return `${row.path}:${'side' in row ? row.side : 'conflict'}`;
    },
    estimateSize: () => CHANGE_ROW_HEIGHT,
    scrollMargin,
    overscan: OVERSCAN,
  });

  return (
    <div
      className="git-files"
      ref={listRef}
      // The box is exactly the total: the virtualizer already leaves the
      // scroll margin out of it, and every row is placed relative to the box.
      style={{
        position: 'relative',
        height: virtualListHeight(virtualizer.getTotalSize()),
      }}
    >
      {virtualizer.getVirtualItems().map((item) => {
        const row = rows[item.index];
        if (!row) return null;
        return (
          <div
            key={item.key}
            // The row measures itself: the UI density setting scales the real
            // height, so the estimate only has to be close enough for the first
            // frame.
            data-index={item.index}
            ref={virtualizer.measureElement}
            style={{
              position: 'absolute',
              insetInline: 0,
              top: virtualRowTop(item.start, scrollMargin),
            }}
          >
            {renderRow(row, 0)}
          </div>
        );
      })}
    </div>
  );
}

/**
 * One row of a section. Memoized so a re-render of the list (a new selection, a
 * busy flag) only repaints the rows whose own props changed.
 */
const ChangeRowView = memo(function ChangeRowView({
  row,
  depth,
  view,
  busy,
  stale,
  hasHead,
  stagedPaths,
  selected,
  onOpen,
  onOpenConflict,
  onStage,
  onUnstage,
  onStageResolved,
  onDiscard,
}: {
  row: AnyRow;
  depth: number;
  view: GitFileView;
  busy: boolean;
  stale: boolean;
  hasHead: boolean;
  stagedPaths: ReadonlySet<string>;
  selected: boolean;
  onOpen: (path: string, mode: ChangeSide) => void;
  onOpenConflict: (path: string) => void;
  onStage: (paths: string[]) => void;
  onUnstage: (paths: string[]) => void;
  onStageResolved?: (paths: string[]) => void;
  onDiscard: (row: AnyRow) => void;
}) {
  const isConflict = !('side' in row);
  const conflictRow = isConflict ? (row as ConflictRow) : null;
  const conflictCleared = conflictRow?.conflictMarkersCleared === true;
  const conflictState =
    conflictRow === null
      ? null
      : conflictCleared
        ? 'resolved · not staged'
        : conflictRow.conflictBlocks !== null && conflictRow.conflictBlocks > 0
          ? `${conflictRow.conflictBlocks} conflict${conflictRow.conflictBlocks === 1 ? '' : 's'}`
          : 'conflict';
  const side: ChangeSide = 'side' in row ? row.side : 'unstaged';
  const name = view === 'tree' ? basename(row.path) : row.path;
  const label = row.oldPath ? `${basename(row.oldPath)} → ${name}` : name;
  const title = row.oldPath ? `${row.oldPath} → ${row.path}` : row.path;
  const permission = canDiscardRow(row, {
    hasHead,
    hasStagedSide: stagedPaths.has(row.path),
  });

  return (
    <div
      className={`git-file tree-row change-row ${selected ? 'selected' : ''}`}
      style={{ paddingLeft: 6 + depth * 14 }}
      data-testid="change-row"
      data-path={row.path}
      data-side={side}
      data-selected={selected ? 'true' : undefined}
      title={title}
    >
      <button
        type="button"
        className="change-open"
        aria-label={`${row.letter} ${row.path} — open ${isConflict ? 'the conflict editor' : `${side} patch`}`}
        onClick={() => (isConflict ? onOpenConflict(row.path) : onOpen(row.path, side))}
      >
        <span className={`git-letter ${rowTone(row)}`}>{row.letter}</span>
        {view === 'tree' ? <TreeFileIcon path={row.path} /> : null}
        <span className="git-path">{label}</span>
        {!isConflict && row.additions !== null && row.deletions !== null ? (
          <span className="git-stat" title={`${row.additions} added, ${row.deletions} deleted`}>
            <em>+{row.additions}</em> <del>-{row.deletions}</del>
          </span>
        ) : null}
      </button>
      <span className="git-file-actions">
        {isConflict ? (
          <>
            <span className="change-group-hint" data-testid="conflict-row-state">
              {conflictState}
            </span>
            {conflictCleared ? (
              <button
                type="button"
                className="icon-btn tiny row-action"
                data-testid="conflict-row-stage"
                disabled={busy}
                aria-label="Stage resolved file"
                title="Stage this resolved conflict path (git add)"
                onClick={() => onStageResolved?.([row.path])}
              >
                <PlusIcon size={14} />
              </button>
            ) : null}
          </>
        ) : (
          <>
            <button
              type="button"
              className="icon-btn tiny row-action"
              disabled={busy}
              aria-label={side === 'staged' ? 'Unstage' : 'Stage'}
              title={side === 'staged' ? 'Unstage this file' : 'Stage this file'}
              onClick={() => (side === 'staged' ? onUnstage([row.path]) : onStage([row.path]))}
            >
              {side === 'staged' ? <CheckIcon size={14} /> : <PlusIcon size={14} />}
            </button>
            <button
              type="button"
              className="icon-btn tiny row-action danger git-discard"
              disabled={busy || !permission.allowed}
              aria-label="Discard"
              title={
                permission.reason ??
                (stale
                  ? 'Discard this path: the snapshot is stale, so the git status is read again first and the discard stops if the path changed'
                  : 'Discard this path (restores it from HEAD, deletes untracked files)')
              }
              onClick={() => onDiscard(row)}
            >
              <TrashIcon size={14} />
            </button>
          </>
        )}
      </span>
    </div>
  );
});
