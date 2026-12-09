import type { Project } from '@nest/shared';
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { SidebarQuickFilter, SidebarViewState } from '../../sidebarView';
import { PanelLeftCloseIcon, PlusIcon, SearchIcon, SlidersIcon } from '../Icons';
import { SidebarOptionsMenu } from './SidebarOptionsMenu';

/** How many tasks each quick-filter pill would show; all three are optional. */
export interface SidebarQuickFilterCounts {
  all: number;
  active: number;
  /** Tasks with at least one `running` or `starting` session right now. */
  running?: number;
  attention: number;
}

const QUICK_FILTER_PILLS: ReadonlyArray<{ value: SidebarQuickFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'attention', label: 'Attention' },
];

/**
 * The pill the toolbar should show after one is clicked: `All` always wins,
 * and clicking the pill that is already active folds back to `All`, so one
 * click never leaves the list in a state the user cannot undo.
 */
export function nextQuickFilter(
  current: SidebarQuickFilter,
  clicked: SidebarQuickFilter,
): SidebarQuickFilter {
  if (clicked === 'all') return 'all';
  return current === clicked ? 'all' : clicked;
}

export interface SidebarToolbarProps {
  searchQuery: string;
  onSearchChange: (value: string) => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  view: SidebarViewState;
  projects: Project[];
  /** Number of active filter rules; drives the corner badge. */
  activeFilters: number;
  onUpdateView: (updater: (prev: SidebarViewState) => SidebarViewState) => void;
  onCollapse: () => void;
  /** Default project new task, or `Add project` while no project exists. */
  onNewTaskDefault: () => void;
  /** Kept for callers that still offer a per-project New task entry point. */
  onNewTaskForProject?: (projectId: string) => void;
  /** Kept for callers that still offer `Add project` from the toolbar. */
  onAddProject?: () => void;
  /** Task counts behind each quick-filter pill; omit to hide the counts. */
  counts?: SidebarQuickFilterCounts;
}

/**
 * The sidebar head: collapse, search, view options, one create button and the
 * quick-filter pills below them. The options popover is local to the toolbar
 * and closes on an outside pointer down or Escape, so it never obeys a shortcut
 * meant for the list behind it.
 */
export function SidebarToolbar({
  searchQuery,
  onSearchChange,
  searchInputRef,
  view,
  projects,
  activeFilters,
  onUpdateView,
  onCollapse,
  onNewTaskDefault,
  counts,
}: SidebarToolbarProps) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!optionsOpen) return;

    function onPointerDown(event: PointerEvent): void {
      if (optionsRef.current?.contains(event.target as Node)) return;
      setOptionsOpen(false);
    }

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOptionsOpen(false);
    }

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [optionsOpen]);

  const quickFilter = view.filters.quickFilter;

  const pillCount = (value: SidebarQuickFilter): number | undefined => {
    if (!counts) return undefined;
    const count = counts[value];
    return count > 0 ? count : undefined;
  };

  return (
    <div className="sidebar-head">
      <div className="sidebar-toolbar sidebar-toolbar-row">
        <button
          type="button"
          className="sidebar-collapse-btn"
          title="Collapse sidebar (Ctrl+Shift+B)"
          aria-label="Collapse sidebar"
          onClick={onCollapse}
        >
          <PanelLeftCloseIcon size={16} />
        </button>

        <div className="sidebar-search">
          <SearchIcon size={12} />
          <input
            ref={searchInputRef}
            type="search"
            placeholder="Search workspaces…"
            aria-label="Search workspaces"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || searchQuery.length === 0) return;
              // Escape in a filled search box clears it instead of collapsing the panel.
              event.preventDefault();
              event.stopPropagation();
              onSearchChange('');
            }}
          />
          {searchQuery.length > 0 ? (
            <button
              type="button"
              className="sidebar-search-clear"
              title="Clear search"
              aria-label="Clear search"
              onClick={() => {
                onSearchChange('');
                searchInputRef?.current?.focus();
              }}
            >
              ×
            </button>
          ) : null}
        </div>

        <div className="sidebar-options" ref={optionsRef}>
          <button
            type="button"
            className="sidebar-options-btn"
            title="Workspace options"
            aria-label="Workspace options"
            aria-expanded={optionsOpen}
            onClick={() => setOptionsOpen((open) => !open)}
          >
            <SlidersIcon size={15} />
            {activeFilters > 0 ? (
              <span className="sidebar-filter-badge">
                {activeFilters > 9 ? '9+' : String(activeFilters)}
              </span>
            ) : null}
          </button>
          {optionsOpen ? (
            <SidebarOptionsMenu
              view={view}
              projects={projects}
              onUpdateView={onUpdateView}
              onClose={() => setOptionsOpen(false)}
            />
          ) : null}
        </div>

        <button
          type="button"
          className="sidebar-new-btn"
          title="New task (Ctrl+N)"
          aria-label="New task"
          onClick={onNewTaskDefault}
        >
          <PlusIcon size={14} />
        </button>
      </div>

      <div className="sidebar-quick-filters" role="tablist" aria-label="Quick filters">
        {QUICK_FILTER_PILLS.map((pill) => {
          const count = pillCount(pill.value);
          const active = quickFilter === pill.value;
          // Only `Active` narrows down to workspaces that have something running right now.
          const runningCount =
            pill.value === 'active' && (counts?.running ?? 0) > 0
              ? (counts?.running ?? 0)
              : undefined;
          const className = [
            'sidebar-quick-filter',
            active ? 'active' : '',
            pill.value === 'attention' && count !== undefined ? 'has-attention' : '',
            runningCount !== undefined ? 'has-running' : '',
          ]
            .filter(Boolean)
            .join(' ');
          const title =
            pill.value !== 'active'
              ? undefined
              : runningCount !== undefined && count !== undefined
                ? `${runningCount} running, ${count} active`
                : count !== undefined
                  ? `${count} active`
                  : undefined;
          return (
            <button
              key={pill.value}
              type="button"
              role="tab"
              className={className}
              title={title}
              aria-selected={active}
              onClick={() =>
                onUpdateView((prev) => {
                  const next = nextQuickFilter(prev.filters.quickFilter, pill.value);
                  if (next === prev.filters.quickFilter) return prev;
                  return { ...prev, filters: { ...prev.filters, quickFilter: next } };
                })
              }
            >
              <span className="sidebar-quick-filter-label">{pill.label}</span>
              {runningCount !== undefined && count !== undefined ? (
                // One badge so `3/5` reads as three running out of five active, never `3` plus `5`.
                <span
                  className="sidebar-quick-filter-count sidebar-quick-filter-count-running"
                  title={`${runningCount} running of ${count} active`}
                >
                  <span className="sidebar-quick-filter-running-dot" aria-hidden="true" />
                  <span className="sidebar-quick-filter-running-num">{runningCount}</span>
                  {runningCount < count ? (
                    <span className="sidebar-quick-filter-running-total">/{count}</span>
                  ) : null}
                </span>
              ) : count !== undefined ? (
                <span className="sidebar-quick-filter-count">{count}</span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
