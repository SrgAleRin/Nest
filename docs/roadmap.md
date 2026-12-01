# Nest — roadmap and risks

## 1. MVP boundaries

The MVP is done when you can:

1. add a git repository;
2. create a task and get a separate worktree with a branch;
3. open the main checkout and work in it without a worktree;
4. launch [CC] / Codex / [DSH] / OpenCode / pi / Copilot / any CLI;
5. see the status of tasks and sessions on a card in the left panel and in the right panel;
6. look at the diff, stage, commit and push;
7. leave comments on diff lines and send them to the active session;
8. switch to another task and come back without losing context;
9. close and open the app — tasks and scrollback are in place.

The MVP does **not** have: a native chat, a browser, plugins, remote/SSH, mobile, split panes, PR
providers and checks, a background daemon. Closing the window hides Nest in the tray, so the PTYs keep
running; a full quit ends them, but sessions that were alive at that moment resume automatically
through harness resume; metadata and scrollback are preserved.

## 1.1 The near-term plan

Development runs as **one stream**: no dev worktrees and no parallel workstreams. `NEST_PROFILE` stays
a utility for an isolated database and a clean profile while debugging, but a second simultaneous
instance is no longer needed.

The order of work after the current foundation:

| # | Step | Status / why |
|---|---|---|
| 1 | ~~Exact resume by `harness_session_id`~~ | Done: resume continues exactly that conversation, not the last one in the workspace |
| 2 | OpenCode smoke — done, Codex — after the MVP | Verify the TUI, input, resize, exit and resume on live CLIs |
| 3 | NSIS installer — built; a run on a clean Windows — when a machine is available | Verify `node-pty` prebuilds, `node:sqlite`, asar, the first start |
| 4 | The `foundation-v0.1` tag | A base point for rollbacks and comparisons, without a fork point |
| 5 | Phase 2 → 3 → 4 | Tasks and worktrees, terminal, git/diff/comments — in order |
| 6 | Phase 5 | Polish, e2e, delivery |

Exact resume changed the contracts and the database schema, so it was done before the tag. CI does not
block the foundation: there is no remote repository yet.

### Right panel rework (P0) — done

The [right panel plan](right-panel-plan.md) is closed through P0.1–P0.3: staging and commit of the index
only, a compact `Source Control` with a jump from file to diff, Publish/Push/Pull with confirmations,
Windows acceptance and screenshots. The outcome and deviations are in §5 of the plan. Next on the list
is P1 (side-by-side, branch graph) only after demand is confirmed; PR providers stay out of the MVP.

### Left panel rework towards the Orca model — done

The [left panel plan](left-panel-plan.md) (ADR-012) is closed through P0.1–P1: the card-based workspace
panel (`Detailed` / `Compact`) with an aggregated status and a summary of live agents, `Agent Activity`
sorting, grouping (`Project` / `Status` / `None`), the `Pinned` section, search and filters, inline
rename without changing the path, the stages `Todo` / `In progress` / `In review` / `Done`, archiving
without tearing down the worktree, context menus, non-blocking `DeleteTaskDialog` / `RemoveProjectDialog`
and resizing/collapsing the column into a rail and a drawer. The outcome, deviations and confirmations
are in §6 of the plan.

Optional and still open: expanding the list of live tabs right under a card instead of going to
`Sessions`, a separate `New task from branch` dialog and the side-by-side diff from the right panel
plan.

## 2. Development plan

The phases are strictly sequential, each one ending in a working app:

```
Phase 1 Foundation ──► tag foundation-v0.1 ──► Phase 2 tasks/worktrees
     ──► Phase 3 terminal ──► Phase 4 git/diff/comments
     ──► Phase 5 polish and delivery
```

One stream is a deliberate choice: the `packages/shared` contracts, the RPC, the database schema and the
layout change often, and parallel branches on them produce conflicts that cost more than the time won.
Worktrees inside the product (tasks) do not depend on that — that is a Nest feature, not a way to
develop Nest.

### Phase 1 — foundation (1 week)

There is no separate spike: Orca has already proven Electron + PTY + worktrees. We build the vertical
slice right away.

- Electron + electron-vite + React;
- a three-column layout, resize, dark theme;
- `projects.add/list/remove`, base ref detection;
- auto-creation of the main checkout when a project is added;
- the project tree: main checkout + tasks;
- `node-pty` + `xterm.js` on one test terminal;
- SQLite + a baseline migration;
- typed RPC + preload + `MockRpcClient` for the UI;
- `NEST_PROFILE` for an isolated database and a clean profile while debugging;
- CI on Windows: typecheck, lint, unit, build, e2e; a release by tag.

**Exit criteria:** 2–3 repositories can be added, the main checkout opens, the terminal prints, projects
survive a restart, the contracts are frozen.

**foundation-v0.1 status:**

- [x] pnpm monorepo, Electron + React + strict TypeScript, Tailwind;
- [x] three-column layout, project tree, main checkout, New task;
- [x] `packages/shared`: zod schemas and RPC for projects/tasks/sessions/git/comments/harness;
- [x] `packages/core`: SQLite baseline, migrations, project/task/git/session/comment services;
- [x] PTY + xterm, scrollback in SQLite, `exited` recovery after a restart;
- [x] Resume of a finished session in the same tab (`--continue` / `resume --last`);
- [x] Auto-resume of sessions that were alive on close/crash (`resume_on_start`);
- [x] Exact resume by the saved `harness_session_id` (OpenCode verified manually);
- [x] git status/diff/stage/commit/push, inline comments, sending into a session;
- [x] `MockRpcClient` and `FakeHarness`;
- [x] `NEST_PROFILE` isolates userData, the database and the worktree root;
- [x] unit/integration tests and an e2e FakeHarness → restart;
- [x] CI config for Windows: checks on push/PR and a release build by tag;
- [x] `pnpm dist` and the NSIS installer (locally: silent install, launch, PTY, database);
- [x] the first run of `ci.yml` and `release.yml` on GitHub (v0.1.0: green, release published);
- [ ] a smoke test of a real harness ([CC] / Codex) on a colleague's machine;
- [ ] the installer on a clean Windows without Node.js.

### Build and packaged smoke (done)

`pnpm dist` builds `apps/desktop/release/win-unpacked`, `Nest-Setup-0.1.0.exe` (NSIS x64), the
`.blockmap` and `latest.yml`. Verified locally:

1. the asar contains `out/**` and the workspace packages; `node-pty` is unpacked into
   `app.asar.unpacked`, `fake-harness.mjs` sits in `resources/`.
2. `e2e/packaged.spec.ts` launches `win-unpacked\Nest.exe` (or an installed copy through
   `NEST_E2E_EXE`) and checks the window start, `projects.add`, a PTY from the resource
   `fake-harness.mjs`, input and the creation of `nest.db`; without a built release the step is skipped.
3. A silent install of `Nest-Setup-0.1.0.exe /S /D=...` succeeds, the installed `Nest.exe` passes the
   smoke test, `Uninstall Nest.exe /S` removes the directory; the Start menu and desktop shortcuts appear
   and are removed.
4. `e2e/updates.spec.ts` against a local generic feed confirms `Nest is up to date` and the refusal to
   install a partially downloaded update; an insecure HTTP feed is rejected.

`npmRebuild: false` in [electron-builder.yml](../apps/desktop/electron-builder.yml): `node-pty` 1.1.0 is
built on node-addon-api and ships prebuilds for `win32-x64`, so `@electron/rebuild` is not needed and
Visual Studio is not required on the build machine.

Separately: Electron-based shells (an agent harness, for example) may export `ELECTRON_RUN_AS_NODE=1`;
then `Nest.exe` starts as Node and rejects `--remote-debugging-port`. The e2e specs remove that variable
from the child process environment.

### The foundation-v0.1 base point

After checking the current state we place a local tag:

```bash
git tag foundation-v0.1
```

It is just a fixed base point: you can roll back to it and compare changes against it. A fork point, a
dev worktree and separate workstream branches are not needed — the work continues in `main` as one
stream.

The order of phases after the tag: Phase 2 → Phase 3 → Phase 4 → Phase 5, each to a working state.

### Exact resume by session id (done)

`--continue` continues the last harness conversation in the working directory. With several sessions of
the same CLI in one task that is not enough. Nest now stores the conversation id and continues exactly
that one.

Implemented:

1. Migration 3: `sessions.harness_session_id TEXT`,
   `sessions.resume_mode TEXT NOT NULL DEFAULT 'latest'` (`exact` / `latest`).
2. After a session starts, the discovery adapter looks for an id created after `created_at` for the
   current `cwd`. The first attempt is immediate, then retries with backoff for up to ~18 s; input in the
   terminal restarts the search, because many CLIs create a conversation only after the first prompt.
3. Resume: if the id is known, the exact command runs; otherwise the fallback is `--continue` /
   `resume --last`. After a latest-resume the search repeats and can upgrade the session to `exact`.
4. The UI shows the mode: `Resume exact` / `Resume latest`, an `exact`/`latest` badge and a short id in
   the Sessions panel.
5. If an exact-resume fails within the first 20 s, the id is cleared, the session stays and offers
   `Resume latest`; nothing is lost.

Discovery per harness:

| Harness | Where the id is | Resume exact |
|---|---|---|
| [CC] | `~/.claude/projects/<escaped-cwd>/*.jsonl`, `sessionId`/`cwd` in the first lines | `claude --resume <id>` |
| Codex | `~/.codex/sessions/.../rollout-*.jsonl`, `session_meta.payload.id` | `codex resume <id>` |
| OpenCode | `opencode session list --format json` in the cwd | `opencode --session <id>` |
| pi | `~/.pi/agent/sessions/**/*.jsonl`, the first line `{type:"session", id, cwd}` | `pi --session-id <id>` |
| Copilot | `~/.copilot/session-state/<uuid>/workspace.yaml` | `copilot --resume <id>` |
| DSH | not known yet | latest / best effort |
| Fake | `NEST_FAKE_SESSION_DIR/*.json` | the test rig |

Verification: 9 unit tests on id selection by cwd/mtime, a core integration test and an e2e test on
`FakeHarness`, a manual OpenCode smoke test (the id was captured and the same conversation continued
after a restart). The Codex smoke test is postponed until after the MVP.

### Phase 2 — tasks and worktrees (done)

Partly done in the foundation: `worktree add/remove`, the main checkout, New task.

Added in Phase 2: `git fetch --prune` before creation (best effort, the base may be `origin/main`), a
setup script on the project + `.env` / `.env.local` copying, `setup_error` and a `setup` badge when the
script fails, a dirty check before deleting a worktree (`workspace_dirty` without `force`, the files are
listed in the confirmation), the `New worktree` / `Main checkout` choice in the modal
(`tasks.openCheckout` returns the singleton), creation progress (`task:progress`: fetch → worktree →
setup) and a running section in the sidebar.

- [x] the New task modal with the `New worktree` / `Main checkout` choice;
- [x] `git fetch` + `git worktree add` for a worktree;
- [x] creation progress, rollback;
- [x] setup script, `.env` copying (worktree only);
- [x] deleting a worktree task with a dirty check; the main checkout is not deleted;
- [x] the sidebar: main checkout, tasks, statuses, a running section.

**Exit criteria:** a task is created in under 10 seconds on an average repo, the main checkout opens
instantly, errors are shown with a retry.

Shared dirs (`node_modules`) stay in P1.

### Phase 3 — sessions and terminal (done)

Done in the foundation: profiles, start/stop/resume, tabs, resize, scrollback, statuses, PTY shutdown,
exact resume by session id.

Added in Phase 3: terminal search (`Ctrl/Cmd+F`, highlighting of all matches, a counter,
Enter/Shift+Enter), clickable links through the `app.openExternal` allowlist, copy/paste through the
system clipboard (`Ctrl/Cmd+Shift+C/V`, `Ctrl+C` copies only with a selection), a limit of 8 mounted
xterms with LRU eviction and restoration from the scrollback.

- [x] the harness profile registry: [CC], Codex, [DSH], OpenCode, pi, Copilot, custom;
- [x] starting/stopping/restarting a session;
- [x] session tabs, switching tasks without killing PTYs;
- [x] resize, copy/paste, search, links;
- [x] scrollback snapshot;
- [x] the statuses running/idle/exited/failed;
- [x] ending every PTY when the app exits (no daemon);
- [x] a limit of mounted xterms (8, LRU).

**Exit criteria:** 5 parallel sessions, switching between them under 100 ms, memory under 500 MB, the
scrollback in place after a restart, no hung processes.

### Phase 4 — git, diff and comments (done)

Done in the foundation: status/diff/stage/commit/push, inline comments, sending into a session, the
Sessions panel.

Done in Phase 4 (first pass): file and git directory watcher (`@parcel/watcher`, 350 ms debounce,
`git:changed` per task), numstat in the changed file list (`+N −M`, untracked included), a virtualized
diff (only the row window in the DOM, a sticky file header) and Shiki highlighting with lazy grammars.

Then: range comments (Shift+click on `+` extends the range) and re-anchor — the anchor is stored as the
text of the block, the comment follows the text when the file changes, and when the text disappears it
is marked stale and shown at the top of the file.

- [x] `git status` with a watcher;
- [x] the file list, numstat;
- [x] a unified diff with highlighting;
- [x] stage/unstage;
- [x] commit/push;
- [x] branch/ahead/behind;
- [x] comments on diff lines: create, inline, resolve, delete;
- [x] range comments and re-anchor when the diff changes;
- [x] sending comments into the active session (bracketed paste + fallback);
- [x] the Sessions panel;
- [x] the same git/diff for a worktree and the main checkout, with the `main` badge.

**Exit criteria:** the full cycle "changed → looked → left a comment → sent it to the agent → committed
→ pushed" without a terminal, both in a worktree and in the main checkout.

### Phase 5 — integration, polish and delivery (1–2 weeks)

- [x] harness settings: a custom command and on/off for the built-in profiles (⚙ in the status bar,
      SQLite);
- [x] notifications: system toasts about a session finishing/failing and unread badges in the sidebar,
      tabs and Sessions;
- [x] command palette: `Ctrl+Shift+P`, tasks/sessions, launching a harness, panels, settings and git
      actions;
- [x] empty states, errors, skeletons;
- [x] e2e tests (main checkout, FakeHarness, diff comments);
- [x] build: Windows NSIS is mandatory, macOS dmg secondary, Linux best effort;
- [x] auto-update;
- [x] documentation.

**Exit criteria:** the installer on a clean Windows machine, a first run without Node.js, updates
working; the main checkout and at least 2 harnesses pass a smoke test.

State polish is done: the boot skeleton repeats the three-column layout, an initial failure is a
`FatalScreen` with a retry, the Git/Diff panels use `panelPhase` and an inline `ErrorState`, an
`ErrorBoundary` was added, along with settings skeletons and an empty start screen when harnesses are
disabled. Verification: unit tests on `panelPhase`, the e2e `resilience.spec.ts` (error → retry →
recovery) and screenshots of boot/error/settings.

Delivery: NSIS builds with an icon and a stable name `Nest-Setup-<version>.exe`,
`scripts/make-latest-yml.mjs` writes `latest.yml`, auto-update uses the built-in GitHub Releases feed,
`updateFeedUrl` or `NEST_UPDATE_URL` and is verified by the packaged `e2e/updates.spec.ts` against a
local feed. CI on Windows runs the checks on push/PR, and a `v*` tag builds the installer, runs the
packaged smoke test and creates a GitHub Release. The `v0.1.0` run in GitHub Actions passed: `ci` and
`release` were green, the release was published and contains the `.exe`, the `.blockmap` and
`latest.yml`; the public feed was verified with `electron-updater`. The installer was verified by a
silent install, launching the installed copy, the shortcuts and an uninstall on this machine; the clean
Windows checklist without Node.js stays open, see `docs/release.md`.

Estimate for one stream: the foundation is built, three to four weeks of sequential work remain.

| Phase | Estimate |
|---|---|
| Phase 2 — tasks and worktrees | ~1 week |
| Phase 3 — sessions and terminal | ~1 week |
| Phase 4 — git, diff, comments | ~1–2 weeks |
| Phase 5 — polish and delivery | ~1–2 weeks |

Parallelizing phases is no longer planned: the saving from two simultaneous branches is smaller than the
cost of conflicts in the contracts and the database schema. Inside a phase the steps can be cut into
small commits, but the work goes into `main`.

## 3. Priorities after the MVP

### P1 — "convenient every day"

- system notifications + a badge;
- the command palette;
- shared dirs (`node_modules`) through a junction/symlink;
- task archive and cleanup of old worktrees;
- theme and terminal font settings.

### P2 — "like Orca, but not everything"

- a PR provider (GitHub/GitLab) and checks — when there is demand;
- split panes (terminal + diff);
- a background daemon (sessions survive the window closing);
- a native chat;
- browser/design mode;
- plugins;
- usage tracking.

### Long box

- a remote/SSH host;
- a mobile companion.

There is no "agent on another machine" scenario, so remote is not designed. Mobile is a separate
product, not part of the Nest MVP. We can come back only if a real need appears.

Every P2 item is added only if it does not break the three columns and does not turn Nest into a
do-everything machine.

## 4. Risks

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Windows ConPTY and `.cmd` shims | high | high | a vertical slice in Phase 1, launching through `cmd.exe`, tests on real harnesses |
| [CC] cannot be verified locally | high | medium | a basic launch through a generic PTY, `FakeHarness` in e2e, a real smoke test after the MVP from colleagues, recording the CLI version |
| Main checkout: an agent changes the shared checkout | high | medium | the `main` badge, a warning, no automatic reset of changes, recommending a worktree for risky tasks |
| Diff comments: anchoring and sending into a CLI | medium | medium | MVP single-line, file+line, bracketed paste + fallback, no GitHub sync and no threads |
| Agent statuses lie | high | medium | an honest `idle` without hooks, hooks for Claude/Codex, never parsing the TUI as the main signal |
| Git worktree on Windows: file locks, long paths | medium | high | `Force delete`, long path support, clear errors, tests with antivirus |
| Memory leaks with many terminals | medium | medium | a limit of mounted xterms, snapshots, dispose |
| Large repositories: git status/diff are slow | medium | medium | a worker thread, debounce, diff limits, caching |
| Scope drifting into Orca | high | high | the "can this be done with a command?" filter, a hard out-of-scope |
| Native modules break on an Electron upgrade | medium | medium | `@electron/rebuild` in CI, a pinned Electron |
| Data loss when deleting a worktree | low | high | a dirty check, a confirmation, branch preservation |
| The user expects a chat | medium | low | say it explicitly: terminal only; chat is P2 |

## 5. Open questions

1. **[CC] verification.** Which colleague runs the first real smoke test after the MVP, and on which CLI
   version? Plan: `FakeHarness` in e2e now, a real launch after the MVP, the version recorded in
   `harness-compat.md`.
2. **Exact commands/versions.** The launch/resume flags are confirmed for OpenCode (`--continue`,
   `--session`), Codex (`resume --last`, `resume <id>`), pi (`--continue`, `--session-id`) and Copilot
   (`--continue`, `--resume`). Session id discovery is implemented for everything except `dsh`; still
   open: `dsh` resume, hooks and a Codex smoke test after the MVP.
3. **Main checkout.** Allow several sessions at once? Recommendation: yes, but with a warning; a worktree
   is for risky tasks.
4. **Diff comments.** How to send multi-line text into a specific CLI: bracketed paste, line-by-line
   sending or a clipboard fallback? Verify on Claude/Codex/DSH.
5. **Comment anchors.** What to do when a line moved after a new diff: show a warning or try to re-anchor?
   In the MVP — a warning, re-anchor in P1.
6. **Tauri.** When to run a separate spike: after the MVP or only on a hard size requirement?
   Recommendation: after the MVP, if needed.
7. **Name.** Nest is a working title. If there is a name conflict, we change only the branding.

## 6. Definition of Done for the MVP

- the installer installs on a clean Windows without Node.js;
- 3 projects, 10 tasks, 10 sessions — without degradation;
- the main checkout opens without copying and passes the diff → commit cycle;
- a comment on a diff line survives a restart and is sent to `FakeHarness`;
- creating a worktree task and launching an agent — under 30 seconds on an average repo;
- not a single worktree lost in the normal scenarios;
- PTY sessions live while Nest is in the tray; a full quit ends them, live sessions resume automatically
  through resume, the scrollback is restored;
- at least 2 harnesses pass a smoke test; the Claude profile is verified through `FakeHarness`;
- git/PTY errors are shown as human text with an action;
- an e2e test passes the full cycle;
- the README and the docs describe how to build and run.
