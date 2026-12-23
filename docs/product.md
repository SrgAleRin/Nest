# Nest — product

> Working title. It can be renamed later without affecting the architecture.

## 1. What it is

Nest is a desktop app for working with CLI agents in parallel. It does not replace a harness and does
not try to be a full IDE. It gives three things:

1. **Order.** Project → task → session. It is always clear whose terminal is whose and which code is
   changing.
2. **Isolation.** A regular task lives in a separate git worktree and branch. Plus the main checkout is
   always available — for quick edits without creating a worktree.
3. **Control.** Terminal, git, diff and the status of running harnesses on one screen.

The key formula:

```
Project (repository)
├── Main checkout (singleton, no worktree)
│   └── Session (PTY + harness CLI)
└── Task (worktree + branch)
    ├── Session (PTY + harness CLI)
    └── Session (PTY + harness CLI)
```

Nest does not build its own chat interface. The centre is a real terminal running `claude`, `codex`,
`dsh`, `opencode`, `pi`, `copilot` or any other CLI. Everything the harness can do works as is.

## 2. Positioning

Orca is a powerful agent development environment: bots, browser, mobile, plugins, remote hosts, a
native chat, split panes. Nest is "the core of Orca" without everything that is not needed every day.

| Capability | Orca | Nest (MVP) |
|---|---|---|
| Git worktrees for isolated tasks | yes | yes |
| Several harness sessions per task | yes | yes |
| Terminal (xterm + PTY) | yes | yes |
| Git status / diff / commit / push | yes | yes |
| Diff comments → send to the agent | yes | yes |
| Session and status panel | yes | yes |
| Native chat interface | yes | **no** |
| Browser / Design Mode | yes | **no** |
| Bots, Slack, Linear, Jira | yes | **no** |
| Plugins and a marketplace | yes | **no** |
| Remote / SSH / mobile | yes | long box |
| Split panes | yes | later (plain tabs first) |
| Monaco / file editing | yes | later |
| Accounts, usage tracking | yes | **no** |

Nest has to stay small: if a feature can be done with a command in the terminal, it does not become a
separate button.

## 3. Who it is for

- A solo developer running 2–5 tasks in parallel.
- A small team where everyone has their own set of worktrees and agents.
- People who already use Claude Code, Codex, DeepSeek Harness or OpenCode and want to keep their CLI.
- Windows first, macOS second, Linux where possible.

The main scenario: "I start an agent on a task, go do something else, come back and see what it did".

### 3.1 Accepted technical decisions

- **Desktop: Electron.** Tauri 2 is not in the MVP but stays as a separate future experiment: if an
  installer under 30 MB or a mobile client is needed, a spike can compare the numbers.
- **Windows-first.** The packaged release targets Windows 10 and 11 x64.
- **The main checkout is supported.** One singleton workspace per project, without a worktree.
- **No daemon in the MVP.** Closing the window quits Nest and ends the CLI/PTY; sessions that were alive
  resume automatically on the next start through harness resume. The scrollback is preserved.
- **Diff comments are in the MVP.** A diff line → a comment → sending it to the active session.
- **PR providers later.** The MVP has commit/push only; GitHub/GitLab PRs and checks are out.
- **Remote/SSH/mobile is a long box.** There is no scenario; we do not design a UI for it and do not
  spend time on it.

## 4. Data model

### Project

A registered git repository.

- the path to the main checkout;
- a name;
- a base ref (usually `origin/main`);
- settings: setup script, shared paths, `.env` files;
- the main checkout is created automatically when the project is added.

### Task

The unit of work. A regular task creates a separate worktree. A separate singleton `kind=checkout`
represents the project's main checkout.

- `kind`: `worktree` (default) or `checkout`;
- title and slug;
- branch (`nest/<slug>` for a worktree, the current branch for a checkout);
- base ref;
- the workspace path (the worktree or the repository root);
- lifecycle: `active` or `archived` (the `main checkout` is always `active`);
- workflow stage (`workflowStatus`): `todo`, `in_progress`, `in_review`, `done`;
- pinning in the `Pinned` section, a short note (`notes`) and an unread flag (`unread`);
- creation, last activity and archive timestamps.

### Main checkout

The main checkout is the project's singleton workspace, not a regular task.

- created automatically when the project is added;
- one per project, it cannot be deleted (only the whole project can);
- it creates no worktree and runs no setup script;
- sessions can be started in it, and its diff, stage, commit and push work;
- its changes are shared with the main checkout, hence the `main` badge in the UI;
- it can host several sessions, but a second task on the same main checkout cannot be created: if
  isolation is needed, create a worktree task.

> Rule: **the main checkout is for quick edits and inspection, a worktree is for parallel work.** If an
> agent that may break something works on a task, prefer a worktree.

### Session

A running harness process in a PTY.

- the task;
- the harness profile (command, arguments, env);
- status: `starting`, `running`, `idle`, `needs_input`, `ready`, `exited`, `failed`.
  `needs_input` is set when a harness hook or an OSC 7501 `blocked` report says the agent waits for
  a human. `ready` is set only when a harness explicitly reports a completed turn (`Stop` /
  `agentStop`, or OSC 7501 `done`) that lasted at least 3 seconds; silence alone never becomes
  `ready`, because a silent agent may still be working. Viewing that exact session for 2 seconds in a
  focused, visible window settles `ready` back to `idle`; an unseen `ready` has no timeout and
  `needs_input` is never acknowledged. Without either an agent's question cannot be told from a
  finished turn, so an agent silent for 15 seconds is `idle`;
- PID, start time, duration, exit code;
- scrollback (raw log + snapshot);
- the harness session id, if one could be obtained (for resume).

### Harness

A CLI agent profile.

- name and icon;
- command and arguments;
- extra env;
- the resume command;
- optional hooks for an exact status.

Supported profiles, commands and test status are listed in [Harness compatibility](harness-compat.md).

A Nest session is a terminal tab with PTY scrollback, not a native chat. Harness history reads saved
conversations from supported CLIs separately from that scrollback.

## 5. User scenarios

### 5.1 Add a project

1. Click `+` in the sidebar or "Add project".
2. Pick a folder.
3. Nest checks that it is a git repository and remembers the default base ref: `origin/HEAD` if it
   resolves, otherwise the current branch. Without the network: a stale `origin/HEAD` is acceptable,
   `fetch` stays a separate action.
4. The project and its existing Git worktrees appear in the tree. Nest does not create a worktree,
   run setup or start a session. Existing worktrees get the same workspace actions as new tasks.

### 5.2 Create a task

1. `Ctrl+N` or `+` next to the project.
2. In the modal: the project, **location** (`New worktree` / `Main checkout`), the title, the base
   branch, the agent.
3. Nest shows the future branch and path.
4. The modal has two buttons:
   - `Create task` — only the worktree and the task row;
   - `Create & start` — the same plus the selected agent starts right away.
   The order for a worktree: `git fetch`; `git worktree add --no-track -b nest/<slug> <path> <base>`;
   optionally the setup script and `.env` copying (when enabled in settings); starting the session.
5. If `Main checkout` is chosen, no worktree is created: the project's existing main workspace opens and
   a session starts in it. If the main checkout is already open, one more session is simply added.
6. Creation runs in the background by `operationId`: the tree shows an operation row with the current
   step, and you can switch to another task — focus is not stolen if the selection has already changed.
7. `Cancel` in the modal aborts the operation: the session does not start, and the worktree and branch
   this operation created are removed. `Close` only closes the modal and lets the operation finish.
8. If the agent launch failed after the worktree was created, a retry is offered without a second copy
   of the repository.

### 5.3 Working with an agent

1. The user types straight into the terminal.
2. The sidebar shows the status: running / idle / waiting for input / ready / exited. A harness that
   reports a blocked prompt (a hook, or OSC 7501) shows `needs_input`; a completed turn reported by
   the harness after at least 3 seconds shows `ready`; otherwise an agent silent for 15 seconds is
   shown as `idle`. Viewing that exact `ready` session for 2 seconds in a focused, visible window
   settles it to `idle`; an unseen `ready` stays `ready` and `needs_input` is never acknowledged.
3. When the agent goes quiet without an explicit end of turn, the status and the badge say `Idle`,
   without claiming "waiting for you" or "ready".
4. A second session can be opened on the same task (Codex for review, for example) — it lives in the
   same worktree.
5. When the agent prints a file reference (`src/a.ts:12`, `src/a.ts:12:5`, `src/a.ts(12,5)`,
   `src/a.ts#L12`), holding
   **Ctrl** turns it into a link; Ctrl+click reveals the file in the `Files` tree and opens it at that
   line. A reference that matches no file or several files only shows a notice.

### 5.4 Reviewing changes

1. Right panel → `Source Control`: index and working tree sections, search, statuses and per-side `+/-`;
   a partially staged file has two rows, each with its own numbers.
2. A click on a file or Enter opens the patch of the right side **in the centre**, while the list and the
   commit block stay on screen on the right: the next file is one more click, without going back to
   another tab. The width of the right panel does not change when a patch opens.
3. `Show all files` in the target bar resets the filter to the full task patch; `Open diff` is always
   available and means the whole patch — with no file selected, on a clean tree and in `Base` mode.
   Side-by-side comes later.
4. A file or a group can be staged/unstaged explicitly; `Discard` names its scope, and on an `Unstaged`
   row of a partially staged file it reverts only the working tree and keeps the staged part. A
   comparison against the base ref is a separate mode. `Undo` in a file header drops every change of
   that file, and `Undo all` in the toolbar drops every change of the current comparison; both sit
   behind a destructive confirmation that names what is dropped (the working tree only, back to `HEAD`,
   or both), and an unmerged path is refused with `Resolve the conflict before undoing this file`.
5. A click on a line number opens a comment on that line; a `Note` button in the file header writes a
   note on the whole file instead.
6. The comment is stored locally and shown inline in the diff — a line note under its lines, a file note
   under the file header; it can be edited, resolved or deleted. A note whose hunk left the current
   comparison (staged, committed, another mode, file not in this diff) stays available in a separate
   "Outside this patch" area with the reason — it is not considered stale and does not disappear.
7. One or several comments can be sent to the active session: Nest formats `file:line` + the text and
   writes it into the PTY. A batch send takes every open note of the selected area and reports how many
   went out.
8. If there is no live session, the send does not silently fail: the reason is shown, the note is copied
   to the clipboard, and the UI offers to start a session.
9. `Graph` in the centre shows the whole repository tree: local branches, remote-tracking ones and tags
   with merge lines and badges, search by message, author and hash prefix, the scopes
   `All branches` / `Local branches` / `Current (HEAD)` and a pick of a specific branch or tag.
10. Any branch or commit can be inspected without `checkout`: the branch inspector shows its tip and
    `↑ahead ↓behind`, `Compare with HEAD` opens a read-only patch in the centre, `Browse files` shows the
    revision's file tree in `Files` with a `Viewing <ref> (read-only)` banner, `New task from branch`
    creates a task from that branch. The working tree, the index and running sessions are untouched;
    `Switch here` is a separate explicit action and is unavailable for a branch occupied by another
    worktree.

### 5.5 Commit / push

The target scenario:

1. `Source Control` shows the current branch, the upstream, ahead/behind and `Main checkout` if this is
   the shared checkout.
2. `Commit` records only staged changes; `Stage all` is a separate action. The first commit works without
   a HEAD, amend does not.
3. `Publish branch` / `Push` / `Pull` are available by branch state; pull is fast-forward only. Network
   commands do not run when the panel opens.
4. If a push fails, the commit stays local: the UI shows the reason and offers to retry the push, not the
   commit.
5. PR providers (GitHub/GitLab) and checks come later, not in the MVP.

### 5.6 Monitoring sessions

1. In the left panel (see the [left panel plan](left-panel-plan.md)) every task card carries an
   aggregated status indicator of its sessions (`failed > working > idle > unread > inactive`) and a
   concise summary of live agents, and `Agent Activity` sorting raises tasks that need attention without
   a separate jumping `Activity` block. `Idle` means "the agent is silent", not "waiting for you":
   without hooks we do not know about a question.
2. Right panel → `Sessions` — the full list of live and finished sessions of the current task; the live
   sessions of any card can also be expanded right under it.
3. A click on a session focuses its terminal.
4. An exited session offers `Resume exact` (by the saved id), `Resume latest` (fallback to the last
   conversation) and `View log`.

### 5.7 Coming back to a task

1. `Ctrl+Shift+P` → the name of a task or a session.
2. The last active session of the task opens, the right panel keeps its tab.
3. If the app was restarted, the metadata and the scrollback are restored; sessions that were alive at a
   quit resume automatically in the same tabs through harness resume. Closing the window quits Nest.
   Full PTY survival after closing the window comes later with a background daemon.

### 5.8 Working in the main checkout

1. The project tree always has a `main checkout` row with the `main` badge.
2. A click opens the main checkout; sessions can be started, the diff viewed and commits made.
3. The header and the Git panel state explicitly that this is the main checkout, not an isolated
   worktree.
4. If parallel work or risky changes are needed, a worktree task is created.

### 5.9 Archiving and deleting a task

1. Right click or the `⋯` menu on a worktree task card → `Archive workspace`: the task's live PTYs are
   stopped, the file watcher is released, and the card moves to the `Archived` section at the bottom of
   the sidebar. The worktree itself, the branch, the scrollback and the diff notes stay in place and are
   restored with `Restore`.
2. For a full delete from disk: right click or `⋯` → `Delete worktree…` (a non-blocking confirmation
   dialog opens, not the system `window.confirm`).
3. If there are uncommitted changes or unpushed commits, the dialog shows the file list and a warning.
4. The worktree is deleted; the local branch is deleted only with the explicit
   `Also delete local branch` checkbox.
5. If git could not delete because of a file lock (Windows), offer `Force delete` and retry.
6. The `main checkout` can be neither archived nor deleted: its sessions can be stopped, the project can
   be hidden from the sidebar, or the project can be removed from Nest entirely.

## 6. Screens

### 6.1 Workspace

Three zones:

- **Left** — the card-based workspace panel modelled on Orca: search, appearance settings (`Group by`,
  `Sort by`, `Detailed` / `Compact`, filters), the `Pinned` section, collapsible projects with `main` and
  task cards, and a footer with `Add project` and `Archived` (see §6.1.1 and the
  [left panel plan](left-panel-plan.md)).
- **Centre** — terminal tabs and read-only `File`, `Diff` and `Graph` tool tabs.
  Terminals stay alive underneath: switching the surface does not kill
  the PTY.
- **Right** — `Files`, `Source Control`, `Sessions` for the current workspace and `Compare` as a sub-mode
  of `Source Control`. The patch and the history no longer take panel tabs: `Diff` and `Graph` live in the
  centre, so the change list and the patch are visible at the same time.
- **Files** remembers collapsed folders separately for each task and inspected revision. File previews
  support Git blame. A right-click on a file row offers `Reveal in Explorer`, which selects the file in
  the OS file manager (working tree only).

Details:

- the active card is highlighted and has an accent bar;
- the `main checkout` is marked with the `main` badge and always comes first in its project;
- a task card shows the status slot, the unread dot, the branch, the stage
  (`Todo` / `In progress` / `In review` / `Done`) and a summary of live agents;
- a comment on a line can be left in the diff and sent to the active session;
- `Diff`/`Graph` in a narrow window close the right panel drawer so the centre is fully visible; in a wide
  window the column keeps its width;
- the terminal header carries a breadcrumb, the branch and the agent status;
- the status bar shows the workspace path, the encoding, the shell and the session duration.

### 6.1.1 The left panel

- a pinned top bar: collapsing the panel (`Ctrl+B` outside the terminal / `Ctrl+Shift+B`), quick search, a
  `Workspace options` menu with a badge of active filters and a `+▾` create button;
- workspace cards (`Detailed` and `Compact`) instead of a sheet of every historical PTY session:
  aggregated status, an unread dot, the branch, a summary of live agents, notes and inline rename
  (`F2` / double click) without renaming the directory on disk;
- the `Pinned` section, collapsible groups with an activity summary in the header, grouping
  `Project` / `Status` / `None` and sorting `Agent Activity` / `Recent` / `Name` / `Manual`;
- a right-click and `⋯` context menu (no bare trash buttons on the row), a split between `Archive` and
  `Delete worktree…`, `Move up` / `Move down`, a footer with `Add project` and the `Archived` drawer, and
  drag-and-drop of a repository folder;
- resizing (`220…440 px`), collapsing into a `28 px` rail and an automatic drawer in a narrow window;
  details and stages are in the [left panel plan](left-panel-plan.md).

### 6.2 Source Control

- a pinned header: branch, upstream, synchronisation and the `Main checkout` marker;
- scrollable changes: conflicts, `Unstaged`, `Staged`, `Untracked`, a filter and a jump to the patch;
- a commit block available without scrolling the list; history and comparison are secondary views;
- the panel resizes and collapses; in a narrow window it opens on demand and does not stop the terminal;
- the contents of the first delivery and the criteria are in the [right panel plan](right-panel-plan.md).

### 6.3 Sessions

- **Terminal tabs** lists the selected workspace's tabs with status and controls to focus, stop or resume.
- **Harness history** lists saved conversations for that workspace, including conversations started
  outside Nest. Open one by ID or copy its recent messages and open another harness.

### 6.4 New task

- project, **location** (`New worktree` / `Main checkout`), title, base branch;
- a preview of the branch, the path and the effective base (the project default or the explicit one);
- harness selection — needed for `Create & start`, defaults to the new-session setting;
- setup script and `.env` copying (worktree only, per settings);
- the `Create task` and `Create & start` buttons; `Open checkout` for the main checkout.

### 6.5 Empty state

First run, no projects yet:

```
sidebar:  No projects yet.
          Add a git repository

center:   Add your first repository
          Nest creates isolated worktrees for every task.
          [ Add project ]
```

No task selected but projects exist: "No task selected" in the centre with a hint to pick a task on the
left.

No sessions for a task: a "Start a harness" start screen with the available profiles; if nothing is found
on `PATH`, a hint about installing a CLI and the Fake harness. If every profile is disabled in settings —
"Every harness profile is disabled" and a link into Settings.

No changes: Git shows "Working tree is clean", Diff shows "No changes to review"; a status or diff read
error is shown in the panel with a `Try again` button.

### 6.6 Command palette

`Ctrl+Shift+P` (not `Ctrl+K`: that is kill-line in a shell, and Nest does not take it away from the
terminal):

- tasks and sessions by name;
- launching an available harness, stop/resume of the current session;
- target jumps: Files / Source Control / Sessions, and Diff / History / Compare;
- commands: `New task`, `Add project`, `Settings`, `Reveal workspace`, `Refresh git`;
- jump to a file comes later.

### 6.7 Settings and updates

The gear in the window header opens **Settings**:

- on/off for the built-in harness profiles; a disabled profile is hidden from the start lists, but
  existing sessions keep resuming;
- the worktree directory: the path for new worktrees. An empty value means the default path
  (`NEST_WORKTREES_ROOT` or `userData/worktrees`), shown in the field hint. Existing worktrees are not
  moved; an unusable path is reported when a task is created, without silently substituting the
  directory;
- copying `.env` and `.env.local` into a new worktree — off by default: copies of keys may end up in a
  workspace that does not ignore them. When enabled, the copy still refuses files that lead outside the
  project or the worktree;
- plain terminals: the auto-detected Windows shells (`cmd.exe`, `pwsh`, `powershell.exe`) appear
  as their own profiles, and **Settings → Terminal → Custom shells** declares any number of extra
  terminals with a name, a command and arguments;
- custom command: a path or a name on `PATH` for an agent Nest does not know, with optional launch
  arguments in a separate field;
- the update feed — the URL of a static directory with `latest.yml`; an empty value means the built-in
  GitHub Releases feed; a public feed is HTTPS only, HTTP is allowed for localhost;
- the update check switch (on by default): turning it off cancels the current check or download, drops the
  downloaded installer and gives the status `disabled`;
- the update status: the current version, "up to date", downloading with a percentage, "ready", an error;
  the `Check now` and `Install and restart` buttons;
- while an update is being installed a full-window indicator says so, then the installer window shows
  the copying progress with a percentage, and Nest restarts by itself when it is done;
- when an update is ready, an "Update ready" badge appears in the status bar and an install command in the
  command palette.

Updates are checked only in a packaged build and only while the switch is on: 20 seconds after start and
every 6 hours. `NEST_UPDATE_URL` overrides the address from settings.

## 7. Functional requirements

Priorities: **P0** — no MVP without it, **P1** — right after the MVP, **P2** — later.

| ID | Requirement | Priority |
|---|---|---|
| FR-01 | Adding/removing a project, checking it is a git repository, detecting and saving the default base ref (`origin/HEAD`, otherwise the current branch) | P0 |
| FR-02 | Creating a task: worktree + branch, asynchronously, with progress and a rollback on error | P0 |
| FR-02a | Main checkout: a singleton per project, auto-creation, sessions, diff/commit/push, no deletion | P0 |
| FR-03 | Left workspace panel: `main checkout` and task cards with an aggregated status and live agents, search, grouping (`Project`/`Status`/`None`), sorting (`Agent Activity`/`Recent`/`Name`/`Manual`), manual `Move up` / `Move down` (`Alt+↑` / `Alt+↓`, switching to `Manual`), filters, the `Pinned` section, inline rename, resize/collapse and keyboard navigation | P0 |
| FR-04 | Launching an arbitrary harness CLI in a PTY, several sessions per task | P0 |
| FR-05 | Terminal: xterm, resize, copy/paste, search, links, scrollback | P0 |
| FR-05a | Ctrl+click on a `path:line` reference in the terminal output opens the file at that line in the task workspace | P1 |
| FR-06 | Session statuses: starting/running/idle/needs_input/ready/exited/failed. needs_input comes from a harness hook or an OSC 7501 `blocked` report; ready comes only from an explicit completed turn (hook or OSC 7501 `done`) that lasted at least 3 seconds; a viewed ready settles to idle after 2 seconds, an unseen ready has no timeout and needs_input is never acknowledged; otherwise an agent silent for 15 seconds is `idle` | P0 |
| FR-07 | Git status: branch, ahead/behind, staged/unstaged/untracked | P0 |
| FR-08 | Diff: file list, unified diff, highlighting, stage/unstage | P0 |
| FR-09 | Commit and push as separate actions; a failed push does not roll back the commit | P0 |
| FR-10 | Sessions panel: list, focus, stop, restart/resume, view log | P0 |
| FR-11 | SQLite persistence for tasks and sessions; scrollback recovery. A PTY ends with the app, live sessions resume automatically through resume | P0 |
| FR-12 | Settings: harness profiles, worktree root, theme, setup hooks | P0 |
| FR-13 | PR provider (GitHub/GitLab) and checks — later | P2 |
| FR-14 | System notifications: exit and failure (needs input is not detected) | P1 |
| FR-15 | Command palette | P1 |
| FR-16 | Comments on diff lines: create, inline, resolve, send to the active session | P0 |
| FR-17 | Resume of a harness session after exit/restart | P1 |
| FR-18 | Setup script, `.env` copying, shared dirs (`node_modules`) | P1 |
| FR-19 | Task workflow stages (`Todo`/`In progress`/`In review`/`Done`), notes, archiving without deleting the worktree (`Archived`) and restore | P0 |
| FR-20 | Split panes (terminal + diff side by side) | P2 |
| FR-21 | Remote/SSH host | long box |
| FR-22 | Mobile companion | long box |
| FR-23 | Native chat UI | P2 |
| FR-24 | Browser / Design Mode | P2 |
| FR-25 | Plugins | P2 |
| FR-26 | Rework target: open a file's patch and its side from `Source Control` in one action; a regular commit takes only the index; state and drafts are not mixed between tasks | P0 |
| FR-27 | Orca-style card navigation without duplicating finished sessions, context menus instead of bare delete buttons and a non-blocking `DeleteTaskDialog` with a delete-branch option | P0 |

### 7.1 Non-functional requirements

| ID | Requirement |
|---|---|
| NFR-01 | Cold start to an interactive UI — under 1.5 s; sessions load progressively |
| NFR-02 | Terminal input → output — p95 under 50 ms; task switching — under 100 ms |
| NFR-03 | 10 parallel sessions without degradation; idle RAM with 3 sessions — under 300 MB |
| NFR-04 | Works offline; no mandatory network calls |
| NFR-05 | Windows-first: Windows 11 is the primary target and the testing priority; macOS secondary; Linux best effort |
| NFR-06 | All data is local; telemetry is off by default |
| NFR-07 | The renderer is isolated: sandbox, contextIsolation, an IPC allowlist |
| NFR-08 | Git/PTY errors do not crash the app; the session and the task stay in a consistent state |
| NFR-09 | Updates over HTTPS |
| NFR-10 | Keyboard navigation for the main scenarios; focus is visible |
| NFR-11 | The MVP has no background daemon: closing the window quits Nest and ends the PTYs; live sessions resume automatically through resume, metadata and scrollback are preserved |

## 8. UX rules

1. **Three columns are the base.** The sidebars can be collapsed but not swapped.
2. **One main action per screen.** In the new-task modal it is `Create & start` (with `Create task`
   next to it); in the diff it is `Commit`.
3. **Status is a dot + text.** Colour is never the only carrier of meaning.
4. **Dangerous actions show consequences.** Deleting a worktree lists uncommitted files.
5. **No blocking loads.** Creating a worktree, fetch and git status run in the background.
6. **Keyboard first.** `Ctrl+Shift+P` — the palette, `Ctrl+N` — a new task, `Ctrl+B` / `Ctrl+Shift+B` —
   the left panel, `Ctrl+W` — close the tab, `Ctrl+Tab`/`Ctrl+Shift+Tab` — switch tabs, `Ctrl+`` — focus
   the terminal, `F6` / `Shift+F6` — the next / previous column. While the terminal has focus, `Ctrl+N`,
   `Ctrl+B` and `Ctrl+W` stay with the shell (history-next / backward-char / kill-word). The complete
   list is in [keyboard.md](keyboard.md).
7. **Errors come with an action.** Not "Something went wrong" but the text + `Retry` / `Open terminal`.
8. **Never hide the terminal.** Every panel goes around the terminal, not instead of it.
9. **Minimal modals.** A modal only for creating a task and confirming a delete.
10. **No telemetry by default.**
11. **The minimum window is 1100×700.** When the width is not enough the right panel becomes a drawer and
    the sidebar an overlay; the terminal stays.
12. **The main checkout is explicitly marked.** A `main` badge and a warning in the Git panel; the user
    always knows they are working in the shared checkout, not in an isolated worktree.
13. **Diff comments do not block a commit.** Sending to the agent is an explicit action; comments can be
    left open or resolved.

## 9. Metrics

- time from adding a project to the first running session — under 60 seconds;
- task switching — under 100 ms;
- a correct session status — over 95% (with hooks) / over 80% (without hooks);
- crash-free sessions — over 99%;
- idle RAM with 3 sessions — under 300 MB;
- terminal input → output — p95 under 50 ms.

## 10. What we deliberately do not do

- Our own chat and parsing of agent answers.
- A built-in browser.
- Bots/Slack/Linear/Jira.
- A plugin marketplace.
- Our own code editor.
- Cloud sync.
- Accounts and billing.
- Automatic agent management (an "orchestrator").
- A background daemon and PTY sessions surviving the app closing (P2).
- PR providers (GitHub/GitLab) and checks — later.
- Remote/SSH/mobile — a long box, there is no scenario.

That does not mean "never". It means "not in the MVP".
