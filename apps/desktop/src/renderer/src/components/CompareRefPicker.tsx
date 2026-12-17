import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { CompareRefGroup, CompareRefRow } from '../comparePanel';
import { compareRefBlur, compareRefKey, compareRefOptions, compareRefRows } from '../comparePanel';

/** The tag a row shows for the group it came from. */
const GROUP_TAG: Record<CompareRefGroup, string> = {
  head: 'HEAD',
  stale: 'not listed',
  local: 'local',
  remote: 'remote',
  typed: '',
};

export interface CompareRefPickerProps {
  /** Visible label of the side the picker sets. */
  label: string;
  /** The committed ref the field shows while the list is closed. */
  value: string;
  /** Branch names from the snapshot, in git order. */
  local: readonly string[];
  remote: readonly string[];
  /** A value that is no longer in the branch list, kept pickable. */
  extra?: readonly string[];
  /** Offers `HEAD` as a row; the head side of the comparison. */
  allowHead?: boolean;
  disabled?: boolean;
  /** Called for a committed ref only: a pick, Enter or a blur. */
  onPick: (name: string) => void;
  /** Called when the list opens, so a host can load the refs it lists. */
  onOpen?: () => void;
}

/**
 * Searchable replacement for the native branch `<select>` of the `Compare`
 * panel. The closed field shows the committed ref; opening it lists the stored
 * branches, groups included, and typing filters them by substring, best match
 * first. Enter, a click on a row and a blur with a changed value commit; typing
 * only refilters, so no comparison starts per keystroke. Any ref the user types
 * can be committed, because the backend validates it itself and reports
 * `invalid_ref` / `ref_missing` back to the panel.
 */
export function CompareRefPicker({
  label,
  value,
  local,
  remote,
  extra = [],
  allowHead = false,
  disabled = false,
  onPick,
  onOpen,
}: CompareRefPickerProps) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [active, setActive] = useState(0);

  const inputId = useId();
  const listId = `${inputId}-list`;
  const optionId = useCallback((index: number) => `${inputId}-option-${index}`, [inputId]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  /** The handlers below run outside React's render, so they read these refs. */
  const openRef = useRef(false);
  const draftRef = useRef('');
  const activeRef = useRef(0);

  const options = useMemo(
    () => compareRefOptions(local, remote, { stale: extra, head: allowHead }),
    [allowHead, extra, local, remote],
  );
  const rows = useMemo(() => compareRefRows(options, draft), [draft, options]);
  // A shorter list may leave the highlight past its end.
  const highlighted = rows.length === 0 ? -1 : Math.min(active, rows.length - 1);

  const reset = useCallback((): void => {
    openRef.current = false;
    setOpen(false);
    draftRef.current = '';
    setDraft('');
    activeRef.current = 0;
    setActive(0);
  }, []);

  /**
   * Writes the ref and closes. A ref that is already on screen is not picked
   * again: the panel would only repeat the comparison it is showing.
   */
  const commit = useCallback(
    (name: string): void => {
      const next = name.trim();
      reset();
      if (next && next !== value) onPick(next);
    },
    [onPick, reset, value],
  );

  const openList = useCallback((): void => {
    if (disabled || openRef.current) return;
    openRef.current = true;
    setOpen(true);
    draftRef.current = '';
    setDraft('');
    activeRef.current = 0;
    setActive(0);
    onOpen?.();
  }, [disabled, onOpen]);

  // A click outside closes the list; the blur that follows commits a changed
  // value, so a typed ref is not thrown away by clicking away from the field.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent): void => {
      if (rootRef.current?.contains(event.target as Node)) return;
      openRef.current = false;
      setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  // Keep the highlighted row visible while the arrow keys walk a long list.
  useEffect(() => {
    if (!open || highlighted < 0) return;
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [highlighted, open]);

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    // A closed field is only reachable through Escape, so a key press here can
    // only reopen the list: there is no draft to drop.
    if (!openRef.current) {
      if (event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        openList();
      }
      return;
    }
    const outcome = compareRefKey(event.key, rows, highlighted);
    if (outcome.type === 'move') {
      event.preventDefault();
      activeRef.current = outcome.active;
      setActive(outcome.active);
      return;
    }
    if (outcome.type === 'commit') {
      event.preventDefault();
      commit(outcome.name);
      return;
    }
    if (outcome.type === 'close') {
      event.preventDefault();
      reset();
    }
  }

  function handleBlur(): void {
    const next = compareRefBlur(draftRef.current, value, options);
    reset();
    if (next) onPick(next);
  }

  return (
    <div className="compare-picker" ref={rootRef}>
      <label htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        className="compare-ref-input"
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={open && highlighted >= 0 ? optionId(highlighted) : undefined}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={open ? draft : value}
        placeholder={open && value ? value : 'Pick a ref'}
        onFocus={openList}
        onChange={(event) => {
          openList();
          draftRef.current = event.target.value;
          activeRef.current = 0;
          setDraft(event.target.value);
          setActive(0);
        }}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
      />
      {open ? (
        <CompareRefList
          rows={rows}
          active={highlighted}
          listId={listId}
          listRef={listRef}
          optionId={optionId}
          onPick={commit}
        />
      ) : null}
    </div>
  );
}

export interface CompareRefListProps {
  rows: readonly CompareRefRow[];
  /** Index of the highlighted row, or -1 while nothing matches. */
  active: number;
  listId: string;
  listRef?: RefObject<HTMLDivElement | null>;
  optionId: (index: number) => string;
  onPick: (name: string) => void;
}

/**
 * The open list of a picker. Exported on its own so its markup — the options,
 * the group tags and the manual entry — can be pinned without opening it.
 */
export function CompareRefList({
  rows,
  active,
  listId,
  listRef,
  optionId,
  onPick,
}: CompareRefListProps) {
  return (
    <div className="compare-ref-list" id={listId} role="listbox" ref={listRef}>
      {rows.length === 0 ? <div className="compare-ref-empty">No ref matches</div> : null}
      {rows.map((row, index) => (
        <button
          key={`${row.group}:${row.name}`}
          id={optionId(index)}
          type="button"
          role="option"
          aria-selected={index === active}
          data-active={index === active ? 'true' : 'false'}
          data-group={row.group}
          className={`compare-ref-option ${index === active ? 'active' : ''}`}
          // The field keeps the focus, so the click — not a blur — commits.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(row.name)}
        >
          <span className="compare-ref-name">
            {row.group === 'typed' ? `Use "${row.name}"` : row.name}
          </span>
          {row.group === 'typed' ? null : (
            <span className="compare-ref-tag">{GROUP_TAG[row.group]}</span>
          )}
        </button>
      ))}
    </div>
  );
}
