> Internal implementation plan. Status: implemented in 0.8.0; the text below is the plan as written
> before the work started.

# Composite Projects In The Sidebar

`ProjectService.add` currently resolves one top-level Git directory; `planSidebarRows` renders
projects as a flat list. Keep `Project` equal to one Git repository. A composite root is a saved
sidebar folder, not a Git project: it has no checkout, branch, tasks, or Git actions of its own.

## Product Contract

For a folder selected at `D:\dev\Suite`, the `Project` view can look like this:

```text
Suite                         composite root
  platform                    repository
    Main checkout
    Fix login                 Worktree (even if stored on E:)
    plugins/api               nested repository
      Main checkout
  services/api                repository
    Main checkout
```

- Use the same add flow for the directory picker, sidebar drop, and command palette. Scan the
  selected directory itself and its descendants, even after finding a repository. Show candidates
  by relative path before any writes when there is more than one candidate, or when the only
  repository is below the selected directory. Offer a checkbox for each new repository, mark
  registered repositories as already added, and let the user confirm or cancel. Preserve direct add
  for a folder that is exactly one repository root with no nested candidates. If there are no
  candidates and the chosen folder is inside a main checkout, offer that checkout as the existing
  single-project flow; do not climb out of the folder in a composite import.
- Persist confirmed composite roots across restarts, including when all chosen repositories already
  exist. Membership is by normalized checkout path, not project name or import order. Show nested
  composite roots and projects under their nearest containing node; merge equal paths into one
  visual node. Show each project once, even with overlapping roots. A repository added individually
  joins the tree if its checkout sits under a saved root or a registered parent repository.
- Without a saved root or registered parent, show a compact path qualifier on the repository row
  so standalone siblings and same-name repositories are distinguishable. Show the absolute path
  on hover/focus and include paths in search. Labels must make the actual directory name discoverable
  even after a project rename. Do not group unrelated repositories by guessed common ancestors.
- Determine repository nesting from `Project.path`; attach `checkout` and `worktree` by
  `Task.projectId`, never by `Task.workspacePath`. Keep one `Main checkout` per repository and show
  an explicit `Worktree` label on worktree rows. A linked Git worktree is not an importable project
  or a second main checkout. Existing tasks, settings, sessions, and paths stay put.
- Keep `Pinned`, `Status`, and `None` as alternate views; show a qualified repository label and
  workspace type there too. In the tree, search keeps and opens matching ancestors, filters keep
  their existing task semantics, and a hidden repository must not hide visible nested projects.
  Ordering applies within siblings; keep task sorting and existing project collapse keys.
  Folder rows only toggle expansion. Removing a project uses existing confirmation and affects
  only that project; removing a composite root removes its grouping, not its projects or files.

## Agent Assignments

The coordinator first freezes the contracts below. A and C can then run in parallel; B follows A.
D integrates after B and C. Each agent owns the listed files and returns the targeted test results.

1. **A: Git discovery.** Own new `packages/core/src/git/discover-projects.ts` and its colocated test.
   Return a canonical selected root, deterministically ordered candidates (`path`, `relativePath`),
   and path-specific warnings. Inspect `.git` directories and gitfiles; verify the candidate is the
   actual Git top level and distinguish linked worktrees from main checkouts using Git metadata,
   not marker type. Support initialized submodules; skip bare repos, Git metadata, symlinks and
   junctions, and prune linked-worktree subtrees. Keep walking nested main repos. Bound discovery
   work, make unreadable or truncated scans visible, and never report a partial scan as complete.
   Cover a selected folder that is itself a linked worktree, committed nested repos, an unborn repo,
   a gitfile-backed main checkout, aliases and a path that merely shares a directory prefix.
   Run `pnpm --filter @nest/core test discover-projects`.
2. **B: Registration and IPC.** Own `packages/core/src/services/projects.ts`, its integration tests,
   `packages/core/src/db/migrations.ts`, `packages/shared/src/rpc.ts` and `apps/desktop/src/main/ipc.ts`.
   Keep `projects.add` compatible for valid single main checkouts; reject linked worktrees on that
   route too. Add `projects.discover`, `projects.import`, `projects.listRoots`, and
   `projects.removeRoot`. Persist only root id/path; derive membership. Import accepts root and
   confirmed paths, revalidates containment and eligibility in main/core, and returns added,
   existing, and skipped entries with stable reason codes. Reuse registration without moving
   projects or changing checkout IDs. Commit each new repository and its checkout together, retain
   valid imports when another candidate fails, and report failures by path. Reuse existing
   `tasksChanged()` once after writes, not for every imported repository. Test repeat and concurrent
   imports, old DB migration, a repo that changes between preview and import, and root removal.
   Run `pnpm --filter @nest/core test composite-projects` and `pnpm typecheck`.
3. **C: Sidebar planner.** Own `apps/desktop/src/renderer/src/sidebarPlan.ts`,
   `sidebarPlan.test.ts`, and new pure renderer helpers. Input: projects, tasks and
   `roots: Array<{ id: string; path: string }>`; output: folder/project/workspace rows with stable
   keys, depth and qualified labels. Use path segments and Windows case/separator semantics,
   including UNC paths and different volumes, without Node filesystem APIs. Cover nested and
   overlapping roots, equal paths, same names, hidden parents, collapse/search, alternate views,
   and a linked task outside the tree. Run `pnpm --filter @nest/desktop test sidebarPlan`.
4. **D: Renderer and acceptance.** Own `useTaskLifecycle.ts`, `App.tsx`, `rpc/mock.ts`,
   `components/Sidebar.tsx`, `components/sidebar/`, and new `e2e/composite-projects.spec.ts`.
   Wire preview, confirmation, no-results and partial-import states; cancel writes nothing.
   On import refresh project/task/root queries once and select the first newly added checkout in
   relative-path order; if none was added, keep the current selection. Render hierarchy and type
   labels, preserve keyboard navigation and existing repo/task actions, and add grouping removal.
   Exercise picker flow via the existing E2E conventions or stub only the native directory picker.
   Run `pnpm --filter @nest/desktop test` and `pnpm test:e2e composite-projects.spec.ts`.

## Acceptance

- On Windows, import `Suite` from the example, with one `api` already registered, a new nested
  repo with a path containing spaces or Cyrillic, and a linked worktree under the scanned folder.
  Confirm the selected subset, no duplicate entries, correct depth/labels, and the same tree
  after restart. Verify a separately added nested repo lands under its parent.
- Open a main checkout and a worktree from the tree, then remove the grouping and verify both
  are still available and their disk paths are untouched. Check search by relative path and
  keyboard navigation at the narrow sidebar width.
- Coordinator reviews the merged diff and runs `pnpm typecheck`, `pnpm lint`, `pnpm test`,
  `pnpm check:language`, and the targeted Windows E2E. Record any verification that could not run.
