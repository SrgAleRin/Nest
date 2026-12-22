import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import {
  formatMatchCounter,
  searchDiffRows,
  stepSearchMatchIndex,
  type DiffRowSearchMatch,
  type InFileSearchResult,
} from '../../inFileSearch';
import type { DiffRow } from './rows';

/** No rows to search: the closed find bar reads this instead of scanning rows. */
const EMPTY_DIFF_SEARCH: InFileSearchResult<DiffRowSearchMatch> = { matches: [], capped: false };

/** Effects and document listeners only exist in the browser, never during SSR. */
const isServerRender = typeof document === 'undefined';

/** One search match inside a rendered row, with its global index in the search. */
export interface DiffRowMatch {
  start: number;
  end: number;
  globalIndex: number;
}

/** Everything the plain-row find bar and its row highlights read and call. */
export interface DiffRowSearch {
  findOpen: boolean;
  query: string;
  caseSensitive: boolean;
  activeIndex: number;
  matches: DiffRowSearchMatch[];
  capped: boolean;
  matchesByRow: Map<number, DiffRowMatch[]>;
  activeMatch: DiffRowSearchMatch | null;
  activeMatchRow: number;
  activeMatchGlobalIndex: number | null;
  inputRef: RefObject<HTMLInputElement | null>;
  setQuery: (value: string) => void;
  toggleCase: () => void;
  toggle: () => void;
  close: () => void;
  step: (direction: 'next' | 'prev') => void;
}

/**
 * In-file search over the virtualised plain rows of a diff.
 *
 * An embedded `CodeMirrorDiffEditor` owns `Ctrl+F` itself, so `enabled` is false
 * while one fills the panel; the `Ctrl+F` listener also steps aside while focus
 * sits inside a terminal or a CodeMirror editor, because an `All files` patch
 * can hold embedded editors beside plain rows.
 */
export function useDiffRowSearch({
  enabled,
  rows,
  scrollRef,
  virtualizer,
  rootRef,
}: {
  enabled: boolean;
  rows: readonly DiffRow[];
  /** The plain scroll container: null while the in-place editor is drawn. */
  scrollRef: RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  /** The panel root, so a hidden center layer keeps its keystrokes. */
  rootRef: RefObject<HTMLDivElement | null>;
}): DiffRowSearch {
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const searchResult = useMemo(
    () =>
      enabled && findOpen && query !== ''
        ? searchDiffRows(rows, query, caseSensitive)
        : EMPTY_DIFF_SEARCH,
    [enabled, findOpen, query, caseSensitive, rows],
  );
  const matches = searchResult.matches;

  const matchesByRow = useMemo(() => {
    const map = new Map<number, DiffRowMatch[]>();
    matches.forEach((match, globalIndex) => {
      const item: DiffRowMatch = { start: match.start, end: match.end, globalIndex };
      const existing = map.get(match.rowIndex);
      if (existing) existing.push(item);
      else map.set(match.rowIndex, [item]);
    });
    return map;
  }, [matches]);

  /**
   * A new query, case mode or open state starts on the first match; a row list
   * that merely changed under the same search clamps the index instead of
   * sending the user back to match one.
   */
  const searchToken = `${findOpen ? 'open' : 'closed'}\u0000${caseSensitive ? 'case' : 'nocase'}\u0000${query}`;
  const [lastSearchToken, setLastSearchToken] = useState(searchToken);
  if (lastSearchToken !== searchToken) {
    setLastSearchToken(searchToken);
    setActiveIndex(matches.length > 0 ? 0 : -1);
  } else if (findOpen) {
    if (matches.length === 0) {
      if (activeIndex !== -1) setActiveIndex(-1);
    } else if (activeIndex < 0 || activeIndex >= matches.length) {
      setActiveIndex(activeIndex >= matches.length ? matches.length - 1 : 0);
    }
  }

  const activeMatch = activeIndex >= 0 ? (matches[activeIndex] ?? null) : null;
  const activeMatchRow = activeMatch?.rowIndex ?? -1;
  const activeMatchGlobalIndex = activeMatch !== null ? activeIndex : null;

  const scrollToRow = useCallback(
    (rowIndex: number): void => {
      // No plain scroll container means the rows are not drawn at all.
      if (scrollRef.current === null) return;
      virtualizer.scrollToIndex(rowIndex, { align: 'center' });
    },
    [scrollRef, virtualizer],
  );

  const step = useCallback(
    (direction: 'next' | 'prev'): void => {
      const total = matches.length;
      if (total === 0) return;
      const next = stepSearchMatchIndex(activeIndex, total, direction);
      setActiveIndex(next);
      const match = matches[next];
      if (match) scrollToRow(match.rowIndex);
    },
    [activeIndex, matches, scrollToRow],
  );

  const focusFindInput = useCallback((): void => {
    const input = inputRef.current;
    input?.focus();
    input?.select();
  }, []);

  const openFind = useCallback((): void => {
    setFindOpen(true);
    // The input mounts on the next render: focus it then, and once more in a
    // microtask so a click landing right after cannot keep the focus.
    queueMicrotask(focusFindInput);
  }, [focusFindInput]);

  useEffect(() => {
    if (findOpen) focusFindInput();
  }, [findOpen, focusFindInput]);

  const close = useCallback((): void => setFindOpen(false), []);
  const toggleCase = useCallback((): void => setCaseSensitive((value) => !value), []);
  const toggle = useCallback((): void => {
    if (findOpen) setFindOpen(false);
    else openFind();
  }, [findOpen, openFind]);

  // A new query or case mode brings its first match into view: the same one the
  // counter names.
  const firstMatchRow = matches[0]?.rowIndex ?? -1;
  useEffect(() => {
    if (!enabled || !findOpen || firstMatchRow < 0) return;
    scrollToRow(firstMatchRow);
  }, [enabled, findOpen, query, caseSensitive, firstMatchRow, scrollToRow]);

  // Ctrl+F / Cmd+F opens the find bar while this panel is the visible center
  // layer and neither a modal nor a terminal/editor owns the keystroke.
  useEffect(() => {
    if (!enabled || isServerRender) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (!(event.code === 'KeyF' || event.key.toLowerCase() === 'f')) return;
      const root = rootRef.current;
      if (root === null || root.closest('.center-layer.is-hidden') !== null) return;
      if (document.querySelector('.modal-overlay') !== null) return;
      const active = document.activeElement;
      if (active instanceof Element && active.closest('.terminal-view, .cm-editor') !== null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      openFind();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [enabled, openFind, rootRef]);

  // Escape closes the find bar before the center pane can close the Diff tab:
  // the capture listener runs ahead of `CenterPane`'s bubble listener.
  useEffect(() => {
    if (!enabled || !findOpen || isServerRender) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const root = rootRef.current;
      if (root === null || root.closest('.center-layer.is-hidden') !== null) return;
      if (document.querySelector('.modal-overlay') !== null) return;
      event.preventDefault();
      event.stopPropagation();
      setFindOpen(false);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [enabled, findOpen, rootRef]);

  return {
    findOpen,
    query,
    caseSensitive,
    activeIndex,
    matches,
    capped: searchResult.capped,
    matchesByRow,
    activeMatch,
    activeMatchRow,
    activeMatchGlobalIndex,
    inputRef,
    setQuery,
    toggleCase,
    toggle,
    close,
    step,
  };
}

/** The find bar of the plain diff rows: query, case toggle, counter and steps. */
export function DiffFindBar({ search }: { search: DiffRowSearch }) {
  const total = search.matches.length;
  return (
    <div className="in-file-find" data-testid="diff-find-bar" role="search">
      <input
        ref={search.inputRef}
        type="search"
        value={search.query}
        placeholder="Find in diff"
        aria-label="Find in diff"
        data-testid="diff-find-input"
        spellCheck={false}
        onChange={(event) => search.setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            search.step(event.shiftKey ? 'prev' : 'next');
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            search.close();
          }
        }}
      />
      <button
        type="button"
        className={`mini-btn in-file-find-case${search.caseSensitive ? ' active' : ''}`}
        data-testid="diff-find-case"
        aria-pressed={search.caseSensitive}
        title="Match case"
        onClick={search.toggleCase}
      >
        Aa
      </button>
      <span className="find-count" data-testid="diff-find-count">
        {formatMatchCounter(search.activeIndex, total, search.capped)}
      </span>
      <button
        type="button"
        className="mini-btn"
        data-testid="diff-find-prev"
        aria-label="Previous match"
        title="Previous match (Shift+Enter)"
        disabled={total === 0}
        onClick={() => search.step('prev')}
      >
        ↑
      </button>
      <button
        type="button"
        className="mini-btn"
        data-testid="diff-find-next"
        aria-label="Next match"
        title="Next match (Enter)"
        disabled={total === 0}
        onClick={() => search.step('next')}
      >
        ↓
      </button>
      <button
        type="button"
        className="icon-btn"
        data-testid="diff-find-close"
        aria-label="Close search"
        title="Close search (Escape)"
        onClick={search.close}
      >
        ×
      </button>
    </div>
  );
}
