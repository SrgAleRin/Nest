import { useCallback, useEffect, useRef, useState } from 'react';
import type { GitBranch, GitBranches, NestClient, Task, WorkspaceFiles } from '@nest/shared';
import { EmptyState, ErrorState } from '@nest/ui';
import { FileTree } from './FileTree';
import { FilesPanelSkeleton } from './PanelSkeletons';
import { ChevronIcon, TreeFileIcon } from './Icons';
import { panelPhase } from '../panelState';
import type { FilePreviewTarget } from '../state/centerTabs';
import { filesViewActions, useInspectedRef } from '../state/filesView';
import { useGitSnapshot, useGitSnapshotStore } from '../state/GitSnapshotProvider';
import { basename, errorMessage } from '../utils';

interface FilesPanelProps {
  client: NestClient;
  task: Task | null;
  refreshKey: number;
  onOpenFile: (target: FilePreviewTarget) => void;
}

/**
 * The workspace file tree, optionally at another revision. The revision is a
 * branch read from git objects, so browsing another task's branch never checks
 * it out and never touches the working tree the session writes to. The
 * inspected revision lives in `filesView`, which the center `Browse files`
 * action writes to, so a handoff between the two panels needs no prop.
 */
export function FilesPanel({ client, task, refreshKey, onOpenFile }: FilesPanelProps) {
  const taskId = task?.id ?? null;
  const store = useGitSnapshotStore();
  const snapshot = useGitSnapshot(taskId);
  const branches = snapshot?.branches.data ?? null;
  const branchesLoading = snapshot?.branches.loading ?? false;
  const branchesError = snapshot?.branches.error ?? null;
  const inspectedRef = useInspectedRef(taskId);

  // The branch list comes from the snapshot the whole right panel reads; the
  // picker never starts a second `git.branches` call of its own.
  useEffect(() => {
    if (!taskId || branches || branchesLoading || branchesError) return;
    void store.requestBranches(taskId);
  }, [branches, branchesError, branchesLoading, store, taskId]);

  const [listing, setListing] = useState<{ ref: string | null; data: WorkspaceFiles } | null>(null);
  const list = listing?.ref === inspectedRef ? listing.data : null;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadVersion = useRef(0);

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    if (!taskId) {
      setListing(null);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next = await client.invoke('files.list', {
        taskId,
        ...(inspectedRef ? { ref: inspectedRef } : {}),
      });
      if (version === loadVersion.current) setListing({ ref: inspectedRef, data: next });
    } catch (loadError) {
      if (version === loadVersion.current) setError(errorMessage(loadError));
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, [client, inspectedRef, taskId]);

  useEffect(() => {
    void load();
    return () => {
      loadVersion.current++;
    };
  }, [load, refreshKey]);

  const phase = panelPhase({ loading, error, hasData: list !== null });

  const pickRef = useCallback(
    (next: string | null) => {
      if (!taskId) return;
      filesViewActions.setInspectedRef(taskId, next);
    },
    [taskId],
  );

  const readonlyBanner =
    inspectedRef && task ? (
      <div className="files-readonly" data-testid="files-readonly" role="status">
        <span className="files-readonly-label">
          Viewing <code>{inspectedRef}</code> (read-only)
        </span>
        <button
          type="button"
          className="mini-btn"
          title="Show the working tree again"
          onClick={() => pickRef(null)}
        >
          × Working tree
        </button>
      </div>
    ) : null;

  if (!task) {
    return (
      <EmptyState title="No workspace selected">Select a task to browse its files.</EmptyState>
    );
  }

  if (phase === 'error') {
    return (
      <div className="files-panel">
        <FilesHead
          count={null}
          loading={loading}
          onRefresh={() => void load()}
          inspectedRef={inspectedRef}
          branches={branches}
          branchesLoading={branchesLoading}
          onPickRef={pickRef}
        />
        {readonlyBanner}
        <ErrorState title="Files unavailable" onRetry={() => void load()}>
          {error}
        </ErrorState>
      </div>
    );
  }

  if (phase !== 'ready' || !list) {
    return <FilesPanelSkeleton />;
  }

  const treeKey = `nest.files.collapsed:${JSON.stringify([task.id, inspectedRef])}`;

  return (
    <div className="files-panel">
      <FilesHead
        count={list.files.length}
        loading={loading}
        onRefresh={() => void load()}
        inspectedRef={inspectedRef}
        branches={branches}
        branchesLoading={branchesLoading}
        onPickRef={pickRef}
      />
      {readonlyBanner}

      {list.truncated ? (
        <div className="files-note">Only the first {list.files.length} files are listed.</div>
      ) : null}

      <div className="files-scroll">
        {list.files.length === 0 ? (
          <div className="panel-empty">No files</div>
        ) : (
          <FileTree
            key={treeKey}
            storageKey={treeKey}
            entries={list.files}
            emptyLabel="No files"
            renderFile={(file, depth) => (
              <button
                type="button"
                className="files-row"
                style={{ paddingLeft: 6 + depth * 11 }}
                title={file.path}
                onClick={() => onOpenFile({ path: file.path, ref: inspectedRef })}
              >
                <TreeFileIcon path={file.path} />
                <span className="files-name">{basename(file.path)}</span>
              </button>
            )}
          />
        )}
      </div>
    </div>
  );
}

function FilesHead({
  count,
  loading,
  onRefresh,
  inspectedRef,
  branches,
  branchesLoading,
  onPickRef,
}: {
  count: number | null;
  loading: boolean;
  onRefresh: () => void;
  inspectedRef: string | null;
  branches: GitBranches | null;
  branchesLoading: boolean;
  onPickRef: (ref: string | null) => void;
}) {
  return (
    <div className="files-head">
      <span className="section-label">Files{count !== null ? ` · ${count}` : ''}</span>
      <RevisionPicker
        value={inspectedRef}
        branches={branches}
        loading={branchesLoading}
        onSelect={onPickRef}
      />
      <button className="mini-btn" onClick={onRefresh} disabled={loading}>
        {loading ? 'Loading…' : 'Refresh'}
      </button>
    </div>
  );
}

/**
 * `Working tree` plus every local and remote branch, with a filter. Choosing a
 * branch does not check it out: the tree below is read from git objects.
 */
function RevisionPicker({
  value,
  branches,
  loading,
  onSelect,
}: {
  value: string | null;
  branches: GitBranches | null;
  loading: boolean;
  onSelect: (ref: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const needle = filter.trim().toLowerCase();
  const matches = (branch: GitBranch): boolean =>
    !needle || branch.name.toLowerCase().includes(needle);
  const local = (branches?.local ?? []).filter(matches);
  const remote = (branches?.remote ?? []).filter(matches);

  function choose(next: string | null): void {
    setOpen(false);
    setFilter('');
    onSelect(next);
  }

  return (
    <div className="revision-picker" ref={rootRef}>
      <button
        type="button"
        className="revision-button"
        title="Revision shown in the Files panel"
        aria-expanded={open}
        onClick={() => {
          setFilter('');
          setOpen((previous) => !previous);
        }}
      >
        <span className="revision-label">{value ?? 'Working tree'}</span>
        <ChevronIcon size={10} />
      </button>

      {open ? (
        <div className="revision-menu">
          <div className="branch-menu-search">
            <input
              className="branch-input"
              type="search"
              value={filter}
              placeholder="Filter branches"
              aria-label="Filter revisions"
              autoFocus
              onChange={(event) => setFilter(event.target.value)}
            />
          </div>
          <div className="branch-menu-list">
            <button
              type="button"
              className={`branch-item ${value === null ? 'current' : ''}`}
              onClick={() => choose(null)}
            >
              <span className="branch-item-name">Working tree</span>
              {value === null ? <span className="branch-item-badge">current</span> : null}
            </button>
          </div>

          <div className="branch-menu-head">Local</div>
          <div className="branch-menu-list">
            {loading || branches === null ? (
              <div className="branch-menu-empty">Loading branches…</div>
            ) : local.length === 0 ? (
              <div className="branch-menu-empty">
                {needle ? 'No local branch matches the filter' : 'No local branches'}
              </div>
            ) : (
              local.map((branch) => (
                <RevisionRow
                  key={`local:${branch.name}`}
                  branch={branch}
                  selected={value === branch.name}
                  onSelect={() => choose(branch.name)}
                />
              ))
            )}
          </div>

          {remote.length > 0 ? (
            <>
              <div className="branch-menu-head">Remote</div>
              <div className="branch-menu-list">
                {remote.map((branch) => (
                  <RevisionRow
                    key={`remote:${branch.name}`}
                    branch={branch}
                    selected={value === branch.name}
                    onSelect={() => choose(branch.name)}
                  />
                ))}
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RevisionRow({
  branch,
  selected,
  onSelect,
}: {
  branch: GitBranch;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      className={`branch-item ${selected ? 'current' : ''}`}
      onClick={onSelect}
      title={branch.subject}
    >
      <span className="branch-item-name">{branch.name}</span>
      {selected ? <span className="branch-item-badge">viewing</span> : null}
      {branch.worktreePath ? (
        <span className="branch-item-badge worktree" title={branch.worktreePath}>
          worktree
        </span>
      ) : null}
    </button>
  );
}
