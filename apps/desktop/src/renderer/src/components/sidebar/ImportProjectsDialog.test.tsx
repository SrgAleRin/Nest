import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProjectDiscoveryResult } from '@nest/shared';
import type { ImportProjectsState } from '../../hooks/useTaskLifecycle';
import { ImportProjectsDialog } from './ImportProjectsDialog';

/**
 * The import dialog as markup: the linked-worktree explanation and the
 * unchanged no-results screen. The decisions behind both live in
 * `useTaskLifecycle`; this file only checks what the dialog draws.
 */

function discovery(overrides: Partial<ProjectDiscoveryResult> = {}): ProjectDiscoveryResult {
  return {
    rootPath: 'D:/dev/nest-worktrees/nest-demo/external',
    rootName: 'external',
    rootAlreadySaved: false,
    candidates: [],
    enclosingRepoPath: null,
    enclosingProjectId: null,
    warnings: [],
    truncated: false,
    complete: true,
    rootIsLinkedWorktree: false,
    ...overrides,
  };
}

function state(overrides: Partial<ImportProjectsState> = {}): ImportProjectsState {
  return {
    mode: 'no-results',
    discovery: discovery(),
    selectedPaths: [],
    busy: false,
    error: null,
    result: null,
    ...overrides,
  };
}

function render(importState: ImportProjectsState): string {
  return renderToStaticMarkup(
    <ImportProjectsDialog
      state={importState}
      onConfirm={() => {}}
      onAddEnclosing={() => {}}
      onClose={() => {}}
    />,
  );
}

describe('ImportProjectsDialog', () => {
  it('explains a linked worktree and offers the repository that owns it', () => {
    const markup = render(
      state({
        mode: 'linked-worktree',
        discovery: discovery({
          rootIsLinkedWorktree: true,
          enclosingRepoPath: 'D:/dev/nest-demo',
          enclosingProjectId: 'project-nest',
        }),
      }),
    );

    expect(markup).toContain('This folder is a git worktree');
    expect(markup).toContain('D:/dev/nest-demo');
    expect(markup).toContain('Add nest-demo and its worktree');
    expect(markup).toContain('data-mode="linked-worktree"');
  });

  it('leaves the no-results screen unchanged', () => {
    const markup = render(state());

    expect(markup).toContain('No Git repositories in external');
    expect(markup).toContain('Nothing was added, and nothing on disk was changed');
    expect(markup).toContain('>Close<');
    expect(markup).not.toContain('This folder is a git worktree');
    expect(markup).toContain('data-mode="no-results"');
  });
});
