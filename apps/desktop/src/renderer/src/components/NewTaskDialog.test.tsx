import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  HarnessProfile,
  NestClient,
  Project,
  ProjectBaseCheck,
  TaskProgressStep,
} from '@nest/shared';
import { NewTaskBaseMismatch, NewTaskDialog } from './NewTaskDialog';

/**
 * The dialog as markup: the separate folder name, branch name and worktree
 * location fields, the folder picker, and the facts block that still shows the
 * preview of what core would create.
 *
 * The rules behind the values live in `newTask.ts` and are checked there.
 */

// The dialog only talks to the client from effects and handlers, and static
// markup runs neither. `projects.baseCheck` answers anyway, so the stub stays a
// full client once the notice gets a DOM-based test.
const client = {
  invoke: (method: string) =>
    method === 'projects.baseCheck'
      ? Promise.resolve({ defaultBaseRef: 'origin/main', mainBranch: 'main', matches: true })
      : new Promise(() => {}),
  on: () => () => {},
} as unknown as NestClient;

const project: Project = {
  id: 'project-a',
  name: 'nest',
  path: 'C:\\repo\\nest',
  setupScript: 'pnpm install',
  defaultBaseRef: 'origin/main',
  sortOrder: 0,
  hidden: false,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const harnesses: HarnessProfile[] = [
  {
    id: 'fake',
    label: 'Fake harness',
    description: 'A harness the tests can launch.',
    command: 'fake-harness',
    args: [],
    resumeArgs: [],
    available: true,
    source: 'builtin',
  },
];

function render(): string {
  return renderToStaticMarkup(
    <NewTaskDialog
      client={client}
      project={project}
      harnesses={harnesses}
      newSessionDefault="ask"
      busy={false}
      step={null}
      error={null}
      retryStart={null}
      onCreate={() => undefined}
      onCancel={() => undefined}
      onClose={() => undefined}
      onRetryStart={() => undefined}
    />,
  );
}

/** The same dialog with a creation in flight, which changes the whole footer. */
function renderBusy(step: TaskProgressStep | null): string {
  return renderToStaticMarkup(
    <NewTaskDialog
      client={client}
      project={project}
      harnesses={harnesses}
      newSessionDefault="ask"
      busy
      step={step}
      error={null}
      retryStart={null}
      onCreate={() => undefined}
      onCancel={() => undefined}
      onClose={() => undefined}
      onRetryStart={() => undefined}
    />,
  );
}

/** The footer only, because field hints elsewhere name the create buttons too. */
function footer(html: string): string {
  const index = html.indexOf('<footer');
  return index === -1 ? '' : html.slice(index);
}

/** The whole tag of one element, so attributes can be checked in any order. */
function tag(html: string, testId: string): string {
  const index = html.indexOf(`data-testid="${testId}"`);
  if (index === -1) return '';
  const start = html.lastIndexOf('<', index);
  const end = html.indexOf('>', index);
  return html.slice(start, end + 1);
}

describe('new task dialog', () => {
  it('keeps the worktree a new task creates visible', () => {
    const html = render();
    expect(html).toContain('data-testid="preview-branch"');
    expect(html).toContain('data-testid="preview-folder"');
    expect(html).toContain('data-testid="preview-path"');
    expect(html).toContain('data-testid="preview-base"');
    expect(html).toContain('New worktree');
    expect(html).toContain('Main checkout');
    expect(html).toContain('data-testid="input-folder-name"');
  });

  it('edits the folder name and the branch name as two separate fields', () => {
    const html = render();
    const folder = tag(html, 'input-folder-name');
    const branch = tag(html, 'input-branch-name');

    expect(folder).toContain('aria-label="Folder name"');
    expect(folder).toContain('placeholder="auto from title"');
    expect(branch).toContain('aria-label="Branch name"');
    expect(branch).toContain('placeholder="nest/task-name"');
    // Neither field is filled in from a preview: empty means "core decides".
    expect(folder).toContain('value=""');
    expect(branch).toContain('value=""');
  });

  it('shows the worktree location with a picker and the default parent', () => {
    const html = render();
    const location = tag(html, 'input-parent-dir');

    expect(location).toContain('aria-label="Worktree location"');
    expect(location).toContain('placeholder="C:\\repo"');
    expect(location).toContain('spellCheck="false"');
    expect(html).toContain('Worktree location');
    expect(html).toContain('next to repository');
    expect(html).toContain('Browse…');
    // Reset only appears once the user overrides the default.
    expect(html).not.toContain('>Reset<');
  });

  it('offers a new branch or an existing one above the branch fields', () => {
    const html = render();

    expect(html).toContain('aria-label="Branch mode"');
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('name="branchMode"');
    expect(html).toContain('New branch');
    expect(html).toContain('Existing branch');
    // `new` is the default, so the branch and base fields stay as they were.
    expect(html).toContain('aria-label="Base branch"');
    expect(tag(html, 'input-branch-name')).toContain('placeholder="nest/task-name"');
    expect(tag(html, 'input-branch-name')).toContain('aria-label="Branch name"');
  });

  it('keeps the existing accessible labels of the dialog', () => {
    const html = render();
    expect(html).toContain('aria-label="Title"');
    expect(html).toContain('aria-label="Base branch"');
    expect(html).toContain('aria-label="Agent"');
    expect(html).toContain('aria-label="Setup script"');
    expect(html).toContain('modal-new-task');
  });

  it('offers to run the creation in the background while it is busy', () => {
    const html = renderBusy('worktree');
    expect(html).toContain('Run in background');
    expect(html).toContain('Cancel creation');
    expect(html).toContain('Creating worktree…');
    expect(html).toContain(
      'Creating keeps running after you close this window — watch the row in the tree.',
    );
    expect(html).toContain('task-spinner');
    // While a creation runs the footer has only those two buttons.
    expect(footer(html)).not.toContain('Create task');
    expect(footer(html)).not.toContain('Create &amp; start');
    expect(footer(html)).not.toContain('Close');
  });

  it('shows the starting label while the first step is unknown', () => {
    const html = renderBusy(null);
    expect(html).toContain('Starting…');
  });

  it('keeps the create buttons when nothing is running', () => {
    const html = render();
    expect(footer(html)).toContain('Create &amp; start');
    expect(footer(html)).not.toContain('Run in background');
    expect(footer(html)).not.toContain('Cancel creation');
  });

  it('marks the form busy only while a creation runs', () => {
    expect(renderBusy('worktree')).toContain('aria-busy="true"');
    expect(render()).toContain('aria-busy="false"');
  });
});

/**
 * The renderer tests run in a node environment: no DOM, so the effect that
 * reads `projects.baseCheck` never runs in static markup. The notice is checked
 * as markup of the component the dialog places under the base branch field.
 */
describe('new task dialog base mismatch', () => {
  const mismatch: ProjectBaseCheck = {
    defaultBaseRef: 'origin/main',
    mainBranch: 'develop',
    mismatchedBranches: ['develop'],
    matches: false,
  };

  it('warns that the project default differs from the main checkout branch', () => {
    const markup = renderToStaticMarkup(<NewTaskBaseMismatch check={mismatch} />);

    expect(markup).toContain('data-testid="new-task-base-mismatch"');
    expect(markup).toContain('role="status"');
    expect(markup).toContain('Project default <code>origin/main</code>');
    expect(markup).toContain('is not the base of <code>develop</code>');
  });

  it('stays quiet when the project default matches the main checkout', () => {
    expect(
      renderToStaticMarkup(<NewTaskBaseMismatch check={{ ...mismatch, matches: true }} />),
    ).toBe('');
    expect(renderToStaticMarkup(<NewTaskBaseMismatch check={null} />)).toBe('');
    expect(render()).not.toContain('new-task-base-mismatch');
  });
});
