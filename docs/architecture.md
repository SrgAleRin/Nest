# Nest — architecture

![MVP architecture](mockups/architecture.png)

## 0. Decisions

| #       | Decision                                                                                                                 | Consequence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-001 | **Electron**, not Tauri                                                                                                  | a proven `node-pty` + `xterm` stack on Windows; Tauri 2 stays a future experiment, not the MVP                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ADR-002 | **Windows-first**                                                                                                        | Windows 11 is the primary target for CI and manual tests; macOS is secondary; Linux is best effort                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ADR-003 | **The main checkout is the project's singleton workspace**                                                               | you can work without a worktree; one per project, never deleted, sessions and git stay available                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ADR-004 | **No daemon in the MVP**                                                                                                 | closing the window quits Nest and ends the PTYs; sessions that were alive resume automatically through harness resume; scrollback is preserved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ADR-005 | **MVP harness profiles**                                                                                                 | [CC], Codex, [DSH], OpenCode, pi, GitHub Copilot CLI, ZCode, Qwen Code, the built-in terminal, custom                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ADR-006 | **Diff comments are in the MVP**                                                                                         | stored in SQLite, anchored to task/file/line, sent to the active PTY session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ADR-007 | **No PR providers in the MVP**                                                                                           | commit/push only; GitHub/GitLab PRs and checks come later                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ADR-008 | **Remote/SSH/mobile is a long box**                                                                                      | `HostAdapter` stays thin and local; remote is not designed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ADR-009 | **No spike**                                                                                                             | Orca confirmed Electron + PTY + worktrees; we start with Phase 1 right away                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ADR-010 | **SQLite through `node:sqlite`**                                                                                         | built into Node 24 inside Electron 45: no native rebuild, WAL, synchronous API; moving to `better-sqlite3` later stays behind the thin `Db` interface                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ADR-011 | **One change context per task** (implemented)                                                                            | `Source Control`, the list and the diff share the state of the selected workspace; git and the existing IPC stay the source of data, see §7.2.2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ADR-012 | **Card-based left workspace panel** (implemented)                                                                        | instead of a session tree and a separate `Activity` block the sidebar is built from task cards following the Orca model: aggregated status, `Agent Activity` smart sorting, grouping/filters in `localStorage` and archive/pin/stage in SQLite, see §6.5.1 and the [plan](left-panel-plan.md)                                                                                                                                                                                                                                                                                                                                                         |
| ADR-013 | **Extensions: data themes, sandboxed plugins** (implemented)                                                             | a theme pack carries colour values only and falls back to the built-in theme when it is missing; plugin code runs in its own hidden window on its own session partition, contributes declarative UI only, gets explicit capabilities with consent and per-plugin storage, see the [plan](extensions-plan.md)                                                                                                                                                                                                                                                                                                                                          |
| ADR-014 | **Composite project folders** (implemented)                                                                              | a project stays exactly one Git repository; a folder the user picked once is stored as a `project_roots` row and the sidebar tree derives its members from the registered project paths, so a grouping owns no project, task or file and removing it changes nothing on disk, see the [plan](composite-projects-plan.md)                                                                                                                                                                                                                                                                                                                              |
| ADR-015 | **Diff base comes from git, not from settings** (implemented)                                                            | the branch diff and the base diff compare a branch against the branch it was cut from, resolved by git (`tasks.base_ref` → reflog → upstream → closest ancestor branch by merge-base → repository default, never a commit hash); `projects.default_base_ref` still picks the base of new tasks only, and a marker shows when it disagrees with the main checkout branch                                                                                                                                                                                                                                                                               |
| ADR-016 | **Local token history is an index** (implemented)                                                                        | token usage of Codex, pi and Copilot sessions is parsed once per file into `usage_files` / `usage_daily` (file, local day, model, project) and kept for 100 days; the status bar and the statistics dialog read the index instead of re-reading session files, see the [plan](usage-statistics-plan.md)                                                                                                                                                                                                                                                                                                                                               |
| ADR-017 | **A viewed `ready` turn settles to `idle`** (implemented)                                                                | the renderer calls `sessions.acknowledgeReady` after the exact session has been viewed for 2 s in a focused, visible window; core changes only an exact live `ready` runtime to `idle`, emits `session:status` without `session:attention` and keeps `updated_at`; unseen `ready` has no timeout and `needs_input` is never acknowledged, see §8.2 and the [plan](ready-and-usage-statistics-plan.md)                                                                                                                                                                                                                                                 |
| ADR-018 | **Quota history stores observed samples** (implemented)                                                                  | `usage_quota_samples` (migration 27) holds successful metered provider windows sampled every 5 minutes while Nest runs, including while hidden, and on forced refresh; samples are kept 100 days with no account or credential data, and only positive comparable deltas become observed spend per local day, never combining units, see §9.4 and the [plan](ready-and-usage-statistics-plan.md)                                                                                                                                                                                                                                                      |
| ADR-019 | **Database support is a global connection list in the right column plus a lazily loaded centre query tab** (implemented) | pure-JS drivers (`pg`, `mysql2`, `mssql`) live in `packages/core/src/db/`, a `ConnectionManager` and `MetadataCache` in `apps/desktop/src/main/db/`, and every query tab of the window (`state/dbQueryTabs.ts`) owns one server session per (connection, database); metadata is served stale-while-revalidate from memory plus the `db_databases` cache in `nest.db`, secrets go through Electron `safeStorage`, the `db.*` RPC methods live in `packages/shared/src/rpc.ts`, and the renderer panel in `apps/desktop/src/renderer/src/components/db/` is loaded as its own chunk, see [databases.md](databases.md) and the [plan](databases-plan.md) |

Tauri note: if an installer under 30 MB, a mobile client or a minimal runtime is needed later, we do a
separate spike on Tauri 2 + `portable-pty` + `xterm`. It is not a one-button migration: the Node core
would have to be rewritten in Rust or shipped as a sidecar. So the Tauri decision is made separately
and on numbers, not by default.

## 1. TL;DR

| Layer           | Choice                                                                                                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop shell   | Electron 45                                                                                                                                                                                       |
| UI              | React 19 + TypeScript + Vite (`electron-vite`)                                                                                                                                                    |
| Styles          | Tailwind CSS 4 + design tokens and own primitives in `packages/ui`                                                                                                                                |
| State           | React state in the foundation; Zustand + TanStack Query when the need appears                                                                                                                     |
| Terminal        | `@xterm/xterm` + `@xterm/addon-fit` + `@xterm/addon-search`                                                                                                                                       |
| PTY             | `node-pty` (ConPTY on Windows)                                                                                                                                                                    |
| DB              | SQLite through `node:sqlite` (Node 24 in Electron 45), WAL                                                                                                                                        |
| Git             | the system `git` through `node:child_process`                                                                                                                                                     |
| Watcher         | `@parcel/watcher` on the workspace and the project git directory; 350 ms debounce, a `git:changed` event per task                                                                                 |
| Diff            | `git diff` + our own parser; `both`/`unstaged`/`staged`/`base` modes, every response carries the comparison descriptor; virtualized viewer and Shiki highlighting (JS engine, grammars on demand) |
| Review comments | SQLite + inline threads in the diff; sending into the active PTY session                                                                                                                          |
| PR              | not in the MVP; GitHub/GitLab and checks later                                                                                                                                                    |
| Validation      | `zod` on the IPC boundary                                                                                                                                                                         |
| Build           | `electron-builder` (NSIS / dmg / AppImage)                                                                                                                                                        |
| Tests           | Vitest + Playwright                                                                                                                                                                               |
| Platforms       | Windows-first; macOS secondary; Linux best effort                                                                                                                                                 |
| Task kinds      | `worktree` (default) + `checkout` (the singleton main checkout)                                                                                                                                   |
| Sessions        | no daemon in the MVP: closing the window quits Nest and ends the PTYs; live sessions resume through `--continue`/`resume`                                                                         |

A pnpm monorepo. The core (`packages/core`) is plain Node code that lives in the main process today
and can later be moved into a separate daemon without rewriting the UI.

## 2. Why Electron and not Tauri

Nest is 70% terminal and processes, not rendering. That is where Electron has a proven stack:

- `node-pty` is the de-facto PTY standard for Electron, ConPTY on Windows included;
- `xterm.js` is the same terminal VS Code uses;
- all the code is TypeScript, with no context switch into Rust;
- Orca itself is built on Electron, so the model is proven on Windows;
- it is easier to hire for and to reuse examples.

The downsides: distribution size (~120–180 MB) and memory. For a tool that holds 3–10 terminals that
is acceptable.

**Tauri 2** is a reasonable alternative if size (~10–20 MB) is critical. But then PTY, git and file
operations move into Rust (`portable-pty`, `git2`/CLI, `rusqlite`), which is more work and more
platform surprises on Windows. The decision: start on Electron, keep the layers separate so the shell
can be replaced if needed. The Tauri spike is a separate experiment after the MVP, not part of the
current scope (ADR-001).

**A VS Code extension** gives a cheap UI but we inherit someone else's limits on layout, processes and
distribution. Not a fit.

## 3. Processes and layers

```
┌──────────────────────────── Electron ────────────────────────────┐
│                                                                  │
│  Renderer (React)                                                │
│  ┌──────────────┬──────────────────────────┬──────────────────┐  │
│  │ Sidebar      │ Terminal (xterm.js)      │ Git / Diff /     │  │
│  │ Projects     │ Session tabs             │ Comments /       │  │
│  │              │                          │ Sessions         │  │
│  └──────────────┴──────────────────────────┴──────────────────┘  │
│          │ typed IPC (contextBridge, zod)                        │
│  Preload │ allowlisted API, no node integration                  │
│          │                                                       │
│  Main process                                                    │
│  ┌────────────────────────────────────────────────────────────┐  │
│  │ RPC router                                                 │  │
│  │   ├─ ProjectService                                        │  │
│  │   ├─ TaskService ── GitService ── git CLI                  │  │
│  │   ├─ SessionService ── node-pty ── harness process         │  │
│  │   ├─ HarnessRegistry                                       │  │
│  │   ├─ CommentService                                        │  │
│  │   ├─ Watcher (@parcel/watcher)                              │  │
│  │   └─ Db (node:sqlite, WAL)                                 │  │
│  └────────────────────────────────────────────────────────────┘  │
│          │                                                       │
│  SQLite (nest.db)   session logs / snapshots   worktrees on disk │
└──────────────────────────────────────────────────────────────────┘
```

Why the core is not in the renderer:

- PTY, files and git must not live in a sandboxed renderer;
- when the window restarts, processes and state must not depend on the UI;
- the core can later be moved into `nestd` and reached over a named pipe / WebSocket.

Why not a separate daemon right away:

- for the MVP that is needless complexity (IPC, lifecycle, protocol versioning);
- but the boundaries (`HostAdapter`, the RPC contract) are designed so that the move is mechanical.

## 4. Modules

### `packages/shared`

- zod schemas for domain objects;
- RPC contract and event types;
- shared utilities: slug, branch name, formatting, paths.

### `packages/core`

Plain Node, no Electron imports.

| Module              | Responsibility                                                                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db`                | SQLite connection, migrations, prepared statements                                                                                                                                                |
| `projects`          | repository registration, base ref, settings                                                                                                                                                       |
| `tasks`             | worktree + main checkout, statuses, archive                                                                                                                                                       |
| `git`               | status, diff, stage, commit, push, worktree list; the project root for a checkout                                                                                                                 |
| `comments`          | review comments: CRUD, anchor task/file/line, sending into a session                                                                                                                              |
| `sessions`          | PTY launch, lifecycle, statuses, scrollback; no daemon in the MVP                                                                                                                                 |
| `settings`          | application settings: disabled harness profiles, custom command, theme selection                                                                                                                  |
| `extensions`        | extension packages: validation, install/enable/remove, theme resolution, consent                                                                                                                  |
| `plugins`           | per-plugin storage and settings, scoped to the extension id                                                                                                                                       |
| `usage`             | provider quotas for the status bar: Codex rate limits, reseller billing, Copilot quota, Claude quota; today's token totals come from the history index; every real snapshot feeds quota history   |
| `usageHistory`      | local token history: incremental index of Codex, pi and Copilot session files in SQLite, 100-day retention, range queries grouped by day, source, model and project                               |
| `usageQuotaHistory` | observed quota history: records successful metered provider windows into `usage_quota_samples`, samples in the background every 5 minutes and aggregates positive comparable deltas per local day |
| `databases`         | database servers: pure-JS drivers in `src/db/*` (PostgreSQL, MySQL/MariaDB, SQL Server), connection storage, secrets, cached database names in `src/services/databases.ts`                        |
| `harness`           | profile registry, installed detection, resume                                                                                                                                                     |
| `hosts`             | `HostAdapter`; only `LocalHost` today                                                                                                                                                             |
| `rpc`               | method registration, validation, errors                                                                                                                                                           |

`watcher` lives in `apps/desktop/src/main`: `@parcel/watcher` is a native module and the main bundle
keeps dependencies external, so `packages/core` stays plain Node code without native requires.

### `apps/desktop/src/main`

- `BrowserWindow` creation;
- wiring of the core services;
- the IPC router;
- `db/`: `ConnectionManager` (one dedicated session per tab and database, read-only guard, cancel)
  and `MetadataCache` (stale-while-revalidate metadata from memory and `db_databases`), secrets through
  Electron `safeStorage`;
- `WorkspaceWatcher`: `@parcel/watcher` on every workspace and on the project's common git directory,
  debounce and `git:changed`;
- `PluginHost`: one hidden `BrowserWindow` and session partition per sandboxed plugin, message
  validation, rate limits and the HTTPS allowlist behind `net:https`;
- system notifications: a click on a notification shows the window and opens the session; deep links
  later;
- graceful shutdown: stop the PTYs, close the watcher, checkpoint the database.

### `apps/desktop/src/preload`

- `contextBridge.exposeInMainWorld('nest', ...)`;
- only `invoke(method, input)` and `on(event, handler)`;
- no direct `ipcRenderer`, `fs`, `child_process`.

### `apps/desktop/src/renderer`

- layout and screens;
- TanStack Query for `projects/tasks/sessions/git`;
- Zustand for the selected task, tab and panel sizes;
- xterm instances in a separate registry so they survive task switching;
- `components/db/`: the lazily loaded **Database** tool tab — SQL editor with highlighting and
  `Format`, result grid with TSV/CSV/JSON copy, structured error block and schema sidebar; plus the
  right column's `Database` panel (connections and the open query tabs).

### `packages/ui`

- buttons, inputs, tabs, dialogs, status dots;
- theme (dark first), typography, icons.

## 5. RPC contract

One typed channel. Every input is validated by zod, every error is structured.

The sketch below fixes the shape of the contract; the current list of methods and schemas lives in
`packages/shared/src/rpc.ts`. The `db.*` methods (`db.connections.*`, `db.databases`, `db.tables`,
`db.describeTable`, `db.sessions.*`, `db.query`, `db.cancel`) also live in `rpc.ts`.

```ts
// packages/shared/src/rpc.ts
import { z } from 'zod';

export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  defaultBaseRef: z.string().nullable(),
  setupScript: z.string().nullable(),
  sortOrder: z.number(),
  hidden: z.boolean(),
  createdAt: z.string(),
});

export const TaskSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  kind: z.enum(['worktree', 'checkout']),
  branch: z.string(),
  workspacePath: z.string(),
  baseRef: z.string().nullable(),
  status: z.enum(['active', 'archived']),
  workflowStatus: z.enum(['todo', 'in_progress', 'in_review', 'done']),
  pinned: z.boolean(),
  sortOrder: z.number(),
  notes: z.string().nullable(),
  archivedAt: z.string().nullable(),
  unread: z.boolean(),
});

export const SessionSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  harnessId: z.string(),
  title: z.string(),
  status: z.enum(['starting', 'running', 'idle', 'needs_input', 'ready', 'exited', 'failed']),
  pid: z.number().optional(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  exitCode: z.number().optional(),
});

export const CommentSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  path: z.string(),
  side: z.enum(['old', 'new']),
  line: z.number().int().positive(),
  body: z.string(),
  status: z.enum(['open', 'sent', 'resolved']),
  sessionId: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  sentAt: z.number().optional(),
});

export const rpcContract = {
  'projects.list': { input: z.void(), output: z.array(ProjectSchema) },
  'projects.add': {
    input: z.object({ path: z.string() }),
    output: z.object({ project: ProjectSchema, checkout: TaskSchema }),
  },
  'projects.update': {
    input: z.object({
      projectId: z.string(),
      name: z.string().optional(),
      setupScript: z.string().nullable().optional(),
      defaultBaseRef: z.string().nullable().optional(),
      hidden: z.boolean().optional(),
    }),
    output: ProjectSchema,
  },
  'projects.reorder': { input: z.object({ projectIds: z.array(z.string()) }), output: z.void() },
  'projects.remove': { input: z.object({ projectId: z.string() }), output: z.void() },
  'projects.discover': {
    input: z.object({ path: z.string() }),
    output: ProjectDiscoveryResultSchema,
  },
  'projects.import': {
    input: z.object({
      rootPath: z.string(),
      paths: z.array(z.string()),
      saveRoot: z.boolean().optional(),
    }),
    output: ProjectImportResultSchema,
  },
  'projects.listRoots': { input: z.void(), output: z.array(ProjectRootSchema) },
  'projects.removeRoot': { input: z.object({ rootId: z.string() }), output: z.void() },

  'tasks.list': {
    input: z.object({ projectId: z.string().optional(), includeArchived: z.boolean().optional() }),
    output: z.array(TaskSchema),
  },
  'tasks.create': {
    input: z.object({
      projectId: z.string(),
      title: z.string().min(1),
      baseRef: z.string().optional(),
      /** Overrides the worktree parent for this task only. */
      parentDir: z.string().optional(),
      /** Worktree folder name, defaulted from the title slug. */
      folderName: z.string().optional(),
      /** Branch to create, defaulted from the title slug. */
      branch: z.string().optional(),
      setupScript: z.string().nullable().optional(),
      operationId: z.string(),
    }),
    output: TaskSchema,
  },
  'tasks.update': {
    input: z.object({
      taskId: z.string(),
      title: z.string().optional(),
      workflowStatus: z.enum(['todo', 'in_progress', 'in_review', 'done']).optional(),
      pinned: z.boolean().optional(),
      notes: z.string().nullable().optional(),
      unread: z.boolean().optional(),
      sortOrder: z.number().optional(),
    }),
    output: TaskSchema,
  },
  'tasks.archive': { input: z.object({ taskId: z.string() }), output: TaskSchema },
  'tasks.restore': { input: z.object({ taskId: z.string() }), output: TaskSchema },
  'tasks.reorder': { input: z.object({ taskIds: z.array(z.string()) }), output: z.void() },
  'tasks.remove': {
    input: z.object({
      taskId: z.string(),
      force: z.boolean().optional(),
      deleteBranch: z.boolean().optional(),
    }),
    output: z.void(),
  },
  'tasks.openCheckout': { input: z.object({ projectId: z.string() }), output: TaskSchema },

  'sessions.start': {
    input: z.object({
      taskId: z.string(),
      harnessId: z.string(),
      cols: z.number(),
      rows: z.number(),
    }),
    output: SessionSchema,
  },
  'sessions.write': { input: z.object({ id: z.string(), data: z.string() }), output: z.void() },
  'sessions.resize': {
    input: z.object({ id: z.string(), cols: z.number(), rows: z.number() }),
    output: z.void(),
  },
  'sessions.stop': {
    input: z.object({ id: z.string(), force: z.boolean().optional() }),
    output: z.void(),
  },
  'sessions.list': {
    input: z.object({ taskId: z.string().optional() }),
    output: z.array(SessionSchema),
  },
  'sessions.acknowledgeReady': {
    input: z.object({ sessionId: z.string() }),
    output: z.void(),
  },

  'git.status': { input: z.object({ taskId: z.string() }), output: GitStatusSchema },
  'git.diff': {
    input: z.object({
      taskId: z.string(),
      path: z.string().optional(),
      mode: DiffModeSchema.optional(),
    }),
    output: GitDiffSchema /* files + descriptor */,
  },
  'git.stage': {
    input: z.object({ taskId: z.string(), paths: z.array(z.string()) }),
    output: GitStatusSchema,
  },
  'git.unstage': {
    input: z.object({ taskId: z.string(), paths: z.array(z.string()) }),
    output: GitStatusSchema,
  },
  'git.commit': {
    input: z.object({
      taskId: z.string(),
      message: z.string().min(1),
      stageAll: z.boolean().optional(),
      amend: z.boolean().optional(),
    }),
    output: z.object({ hash: z.string(), summary: z.string() }),
  },
  'git.push': {
    input: z.object({
      taskId: z.string(),
      force: z.boolean().optional(),
      publish: z.boolean().optional(),
    }),
    output: z.object({ output: z.string() }),
  },
  'git.log': {
    input: z.object({
      taskId: z.string(),
      ref: z.string().optional(),
      limit: z.number().int().optional(),
      skip: z.number().int().optional(),
    }),
    output: GitLogSchema,
  },
  'git.commitDetail': {
    input: z.object({ taskId: z.string(), hash: z.string() }),
    output: GitCommitDetailSchema,
  },
  'git.branches': { input: z.object({ taskId: z.string() }), output: GitBranchesSchema },
  'git.compare': {
    input: z.object({ taskId: z.string(), base: z.string(), head: z.string().optional() }),
    output: GitCompareSchema,
  },
  'git.fetch': {
    input: z.object({ taskId: z.string() }),
    output: z.object({ output: z.string() }),
  },
  'git.pull': { input: z.object({ taskId: z.string() }), output: z.object({ output: z.string() }) },
  'git.checkout': {
    input: z.object({
      taskId: z.string(),
      branch: z.string(),
      create: z.boolean().optional(),
      from: z.string().optional(),
    }),
    output: GitStatusSchema,
  },
  'git.discard': {
    input: z.object({
      taskId: z.string(),
      paths: z.array(z.string()),
      side: z.enum(['staged', 'unstaged', 'both']).optional(),
    }),
    output: GitStatusSchema,
  },
  'git.discardAll': {
    input: z.object({
      taskId: z.string(),
      side: z.enum(['staged', 'unstaged', 'both']).optional(),
    }),
    output: z.object({
      status: GitStatusSchema,
      discarded: z.number().int().nonnegative(),
      skippedConflicts: z.number().int().nonnegative(),
    }),
  },

  'comments.list': {
    input: z.object({ taskId: z.string(), path: z.string().optional() }),
    output: z.array(CommentSchema),
  },
  'comments.create': {
    input: z.object({
      taskId: z.string(),
      path: z.string(),
      // `line` when omitted; a `file` note takes no `line`/`side`/`anchor`.
      scope: z.enum(['line', 'file']).optional(),
      side: z.enum(['old', 'new']).optional(),
      line: z.number().int().positive().optional(),
      body: z.string().min(1),
    }),
    output: CommentSchema,
  },
  'comments.update': {
    input: z.object({
      id: z.string(),
      body: z.string().min(1).optional(),
      status: z.enum(['open', 'sent', 'resolved']).optional(),
    }),
    output: CommentSchema,
  },
  'comments.delete': { input: z.object({ id: z.string() }), output: z.void() },
  'comments.send': {
    input: z.object({
      ids: z.array(z.string()).min(1),
      sessionId: z.string().optional(),
    }),
    output: z.object({ sent: z.number(), sessionId: z.string() }),
  },
};
```

Application settings (the actual methods):

```ts
'harness.list':    { input: z.object({ includeDisabled: z.boolean().optional() }), output: z.array(HarnessProfileSchema) },
'settings.get':    { input: z.void(), output: AppSettingsSchema },
'settings.update': { input: AppSettingsSchema.partial(), output: AppSettingsSchema },
'notifications.show':  { input: z.object({ title: z.string(), body: z.string(), sessionId: z.string().optional(), urgent: z.boolean().optional() }), output: z.object({ shown: z.boolean() }) },
'notifications.badge': { input: z.object({ count: z.number().int() }), output: z.void() },
```

Main → renderer events:

```ts
export type NestEvent =
  | { type: 'session:data'; sessionId: string; data: string }
  | { type: 'session:status'; sessionId: string; status: SessionStatus; exitCode?: number }
  | { type: 'session:attention'; sessionId: string }
  | { type: 'task:updated'; task: Task }
  | { type: 'task:progress'; taskId: string; step: string; message?: string }
  | { type: 'git:changed'; taskId: string }
  | { type: 'notification'; level: 'info' | 'warn' | 'error'; title: string; body: string }
  | { type: 'notification:activated'; sessionId?: string };
```

`git:changed` is addressed to a specific task. The renderer keeps a version counter per `taskId` and
re-fetches status/diff only for the selected task, so events from other worktrees do not disturb the
open panels.

Sessions in the renderer are a reducer (`state/sessions.ts`): an event updates only its own row, a
local close places a tombstone, and `sessions.list` is merged against the revision taken before the
request. A late response therefore does not resurrect closed tabs and does not lose sessions started
while the request was in flight. The selected tab is remembered per task (`state/sessionTabs.ts`), so
A → B → A returns terminal A; the default (the last live one) applies only when it no longer exists.

Preload:

```ts
contextBridge.exposeInMainWorld('nest', {
  invoke: (method: keyof typeof rpcContract, input: unknown) =>
    ipcRenderer.invoke('nest:rpc', method, input),
  on: (handler: (event: NestEvent) => void) => {
    const listener = (_: unknown, event: NestEvent) => handler(event);
    ipcRenderer.on('nest:event', listener);
    return () => ipcRenderer.removeListener('nest:event', listener);
  },
});
```

Rules:

- the renderer never sends arbitrary shell commands; only a `harnessId` from the registry;
- every path is checked: it must be inside the registered project/worktree;
- errors carry a code (`GIT_DIRTY`, `WORKTREE_EXISTS`, `HARNESS_NOT_FOUND`, `PTY_SPAWN_FAILED`);
- long operations return an `operationId` and stream progress as events.

## 6. PTY and terminal

### 6.0 Launch sequence

```
User            Renderer              Main / Core             Machine
 │  New task       │                       │                     │
 ├────────────────►│  tasks.create         │                     │
 │                 ├──────────────────────►│  git worktree add   │
 │                 │                       ├────────────────────►│
 │                 │                       │  insert task row    │
 │                 │  task:updated         │                     │
 │                 │◄──────────────────────┤                     │
 │                 │  sessions.start       │                     │
 │                 ├──────────────────────►│  node-pty.spawn     │
 │                 │                       ├────────────────────►│
 │                 │  session:data         │  stdout/stderr      │
 │                 │◄──────────────────────┤◄────────────────────┤
 │  type in term   │                       │                     │
 ├────────────────►│  sessions.write       │                     │
 │                 ├──────────────────────►│  pty.write          │
 │                 │                       ├────────────────────►│
```

### 6.1 Launch

```ts
import * as pty from 'node-pty';

const proc = pty.spawn(command, args, {
  name: 'xterm-256color',
  cols,
  rows,
  cwd: workspacePath,
  env: { ...process.env, ...profile.env, NEST_SESSION_ID: sessionId },
  useConpty: process.platform === 'win32',
});
```

A Windows nuance: `claude`, `codex` and `dsh` are often `.cmd` shims, and `node-pty` does not launch
`.cmd` directly. The solution:

- resolve the command through `where.exe` / `which`;
- if it is a `.cmd`/`.bat`, launch `cmd.exe /d /s /c "<command> <args>"`;
- escape arguments by Windows rules (`windowsVerbatimArguments` / our own function);
- log the actual command into session metadata for diagnostics;
- encoding: ConPTY inherits the OEM console code page (on a Russian Windows that is `866`), so UTF-8
  output from agents and Cyrillic paths reach the renderer garbled. Before launching the harness, the
  same `cmd.exe /d /s /c` runs `chcp 65001 >nul & %NEST_LAUNCH%`: the console switches to UTF-8, the
  exit code and the already quoted command in `%NEST_LAUNCH%` are preserved, and the session sets
  `COLORTERM=truecolor`, `PYTHONUTF8=1`, `PYTHONIOENCODING=utf-8` — only when the profile and the
  environment are silent, a manual override wins.

### 6.2 Data flow

```
pty.onData(chunk)
  → session buffer + monotonic position (immediately, before sending)
  → batch: 8 ms or 64 KB of pending queue
  → webContents.send('nest:event', { type:'session:data', data, start, end })
  → renderer: subscribe → snapshot → only bytes after position
```

- batching is mandatory: TUI agents emit a lot of small escape sequences; 200 micro-chunks become one
  event, and the queue is capped at 64 KB;
- **stream position** — the number of UTF-16 units the session has received since creation. The
  position grows monotonically even when the buffer is trimmed (4 MB) or the session is restarted
  through resume, so it is the only clock that can stitch history to live output. Every
  `session:data` carries the range `[start, end)` and `end - start === data.length`;
- `pty.pause()` on renderer ack is described in the architecture as backpressure but is not
  implemented in the current slice: the queue is bounded by the batch size, not by an ack window;
- for 10+ sessions we can move to `MessageChannelMain` (one port per session), but that is an
  optimization, not the MVP.

**Stitching history and live output.** `sessions.scrollback` returns `{ data, position }` — the
snapshot and the position it covers. The renderer first subscribes to `session:data`, buffers live
chunks, then gets the snapshot, writes it, and only after that writes the buffered chunks whose
`end > position`, in their original order, trimming the overlap by position. That way a reload or an
LRU remount neither duplicates nor reorders data, and an ANSI sequence is assembled from contiguous
bytes. After `dispose()` xterm receives no writes at all.

### 6.3 Resize

- `FitAddon.fit()` on the container's `ResizeObserver`;
- 50 ms debounce;
- `pty.resize(cols, rows)`;
- a hidden tab is not resized: its size is remembered and applied on show.

### 6.4 Scrollback and recovery

Stored in SQLite in the `scrollback` and `stream_position` columns (the position is the end of the
saved data). Write levels:

1. **Crash snapshot** — every 5 seconds, on a dirty flag, the tail of the buffer (at most 256 KB) and
   its position are written. The write runs on a timer, not from `onData`, so it does not make the
   path of every chunk more expensive. The cost: one 256 KB `UPDATE` per session, ~1–3 ms (WAL, local
   SSD) — about 0.5 MB/s for 10 sessions. The accepted loss window on a crash is the output of the
   last ≤5 s, and a recovered tail never exceeds 256 KB.
2. **Exit / graceful shutdown** — the whole buffer is written (up to 4 MB), so a normal exit loses
   nothing.

Recovery never claims more than was saved: `stream_position` always equals the end of the saved
snapshot, and a resume adds a marker to it and continues counting. The decision to auto-start is made
by the explicit `stop_requested` marker, not by an unfinished status: a session stopped with Stop
stays finished after a Quit/restart.

When a session is opened:

- if the process is alive, an xterm is created, the snapshot is written and the stream continues from
  its position;
- if the process is dead, the saved snapshot is written; there is no more data, so there is no "tail"
  after it (it was lost in the crash and never claimed);
- if the snapshot is empty, the session opens with a blank screen.

Serializing the headless xterm screen (`@xterm/headless` + `@xterm/addon-serialize`) remains a
separate improvement: today a snapshot is a raw ANSI tail, not a screen.

### 6.5 Terminal instances

- Up to 8 xterm instances stay mounted (active + recent).
- LRU order by the selected session: the selected one moves to the front, the ninth is evicted.
- An evicted terminal is disposed; the PTY keeps running, new output accumulates in the scrollback, and
  picking it again mounts a fresh xterm that replays the saved scrollback.
- Switching tasks does not kill PTYs; the container is hidden.
- The cross on a tab (or a middle click) closes it for good: the PTY is stopped, the session row and
  its scrollback are deleted from the database; `Stop` in the terminal, on the contrary, keeps the
  session for resume.
- `New session` on an ended tab restarts in place: the row and the tab stay, the conversation
  binding is cleared and the scrollback is dropped, and `session:reset` tells the mounted xterm to
  start over from stream position 0. `Resume` remains the way to continue a conversation.
- The `+` button opens a new tab, the arrow next to it opens the shared profile picker (Terminal +
  agents). What `+` itself does is set by `newSessionDefault`: `ask` (the picker) or a specific profile.
- The sidebar (ADR-012, see §6.5.1) aggregates session status at the task card level and ranks tasks by
  attention (`Agent Activity`) without duplicating finished tabs under every task. `Idle` still means
  "the agent went quiet, the process is alive"; a harness that reports a hook event while it waits for
  a permission or a question moves the session to `needs_input` (migration 22), and the card, the tab
  and the status bar then say "waiting" instead of guessing from silence. A harness that reports a
  completed turn moves the session to `ready` (migration 26): the turn ran at least 3 seconds, so the
  card, the tab and the status bar distinguish a finished background task from plain silence; viewing
  that exact session for 2 seconds settles it back to `idle` (§8.2).

### 6.5.1 The left workspace panel (ADR-012)

The detailed rework plan, the mockup, the stage breakdown and the outcome are in
[left-panel-plan.md](left-panel-plan.md).

- **The unit of navigation is a task card (`WorkspaceCard`), not a tree of PTY rows.** Historical and
  finished sessions belong to the centre tabs and the `Sessions` panel on the right; a card in the left
  panel shows the task title (with a `main` badge for a `checkout`), the branch, the workflow stage
  (`todo` / `in_progress` / `in_review` / `done`), an aggregated status slot
  (`failed > working > idle > unread > inactive`), a summary of live agents and local git changes
  (`+/-` from `gitSnapshot`, without blocking the cold start). The separate jumping `Activity` block
  above the projects goes away: tasks that need attention rise through `Agent Activity` sorting, and a
  collapsed group shows a combined indicator of working and unread cards in its header.
- **The repository tree (ADR-014).** A project is one Git repository, and a saved composite root is a
  folder, not a project. `planSidebarRows` takes `projects`, `tasks` and `roots` and builds the tree:
  folder rows come from the saved roots and from the path segments of the projects, a project sits
  under its nearest containing folder or repository, and equal paths merge into one node. Labels stay
  short — a relative path qualifier only where the tree does not already explain the directory — and
  search matches paths too. Folder rows only expand and collapse; a drag reorders a repository among
  its own siblings.
- **Discovery follows repository boundaries.** Selecting a checkout does not scan its contents.
  Composite discovery limits depth, directories and candidates rather than imposing a fixed time
  budget, and stops at each repository. Pick independent nested repositories directly.
- **A pure list planner (`sidebarPlan.ts`).** Filtering, search, the `Pinned` section, grouping
  (`Project` / `Status` / `None`), sorting (`Agent Activity` / `Recent` / `Name` / `Manual`, with a
  5-minute `CREATE_GRACE_MS` protection window so that background output in an old task does not sink a
  freshly created one) and `orderMainCheckoutFirst` are computed by a pure function without React or
  the DOM. The result is a flat array of rows for rendering, virtualization and arrow-key navigation.
- **Storage split: the domain in SQLite, layout and appearance in `localStorage`.** Properties of the
  entity itself (`tasks.workflow_status`, `pinned`, `notes`, `archived_at`, `unread`, `sort_order`;
  `projects.sort_order`, `hidden`) live in SQLite (migration 13). The column geometry
  (`leftPanelLayout.ts` → `nest.leftPanel`: width `220…440 px`, collapse into a `28 px` rail, an
  overlay `.left-drawer` when the window is `<= 980 px` wide) and the appearance settings
  (`sidebarView.ts` → `nest.sidebarView`: grouping, sorting, `Detailed`/`Compact`, collapsed groups and
  filters) live in `localStorage` and need no database migrations. A new worktree task takes the next
  `sort_order` of its project, so it lands at the end of the manual order instead of on top of it. `Move
up` / `Move down` in the card's context menu and `Alt+↑` / `Alt+↓` on a focused card move it one step in
  the order it is displayed in right now and switch the sorting to `Manual` on the first move (only
  `Manual` can persist an order); the main checkout never moves and nothing passes it (`sidebarMove.ts`).
- **Renaming without breaking paths.** `tasks.update({ title })` changes only the displayed task title
  and emits `task:updated`; the `workspace_path` directory, the `slug` and the branch on disk are not
  renamed, so live PTYs and open file descriptors keep working without a restart.
- **Archive versus delete.** `tasks.archive` is refused for the `main checkout`
  (`cannot_archive_checkout`); for a worktree task it stops live PTYs (`stop_requested = 1`), clears
  `pinned`, sets `status = 'archived'` and removes the path from `WorkspaceWatcher.sync` so that
  archived worktrees do not consume file watchers. The worktree on disk, the branch, the scrollback and
  the comments are kept; `tasks.restore` returns the task to the active list and re-subscribes the
  watcher. A full delete from disk stays a separate `tasks.remove` action through the non-blocking
  `DeleteTaskDialog` (with a dirty-file check and a `deleteBranch` option, without the system
  `window.confirm`).

### 6.6 Lifecycle and the app

The MVP has **no background daemon**: closing the window quits Nest and ends the work in flight.

- closing the main window ends Nest whatever else is open: the hidden window of a sandboxed plugin
  would otherwise stop Electron from ever emitting `window-all-closed`, so the quit starts from the
  main window's own `closed` event;
- every live session is asked to stop before it is killed: one Ctrl+C, half of a 3 s grace period, a
  second Ctrl+C, the other half — enough for a harness to write its own session file — and only then
  `taskkill /PID <pty pid> /T /F`, which takes the shell, the harness and everything below them; a
  session the user already stopped gets no keypress;
- sessions that were alive at that moment are marked `resume_on_start = 1`;
- on the next start they resume automatically in the same tabs: by the saved `harness_session_id` if it
  is `exact`, otherwise through `--continue` / `resume --last` (latest); a `heuristic` id is never
  applied automatically;
- the conversation id is determined by the discovery adapter after the start: OpenCode through
  `session list --format json`, Codex/pi/Claude/Qwen from fresh JSONL by `cwd`, Copilot from
  `workspace.yaml`; the lookup repeats after input. `exact` is given only to an id the launched process
  printed itself, or to the single conversation created after the start when no other live tab of the
  same harness on the same `cwd` is still waiting for a conversation of its own; in an ambiguous case
  no id is written (it stays latest). One id cannot belong to two sessions of a project: a claim check
  in the database runs before the write;
- automatic latest-resume does not start when another tab of the same harness sits on the same `cwd`:
  `--continue` could open its conversation;
- in the database, sessions that ended on their own or were stopped by the user are marked
  `exited`/`failed`;
- the snapshot/scrollback is preserved and new output is appended after the
  `── resume <harness> ──` marker;
- other finished sessions get a `Resume exact` / `Resume latest` button; a failed exact-resume clears
  the id and leaves the session for a latest retry;
- `NEST_AUTO_RESUME=0` disables auto-start.

The quit itself is bounded. The release (plugin windows, watches, hook server, sessions, database)
ends with `app.exit(0)`; a soft deadline forces the same exit after 8 s, and a hard deadline kills the
process from a worker thread after 12 s, which is the only thing that still works when the main thread
is stuck in a native call. Every phase of the last quit is appended to `shutdown.log` in the user data
directory.

This is a deliberate simplification: a PTY does not survive the window closing or a reboot. Full PTY
survival without restarting the CLI after a quit is a separate stage with `nestd`, after the MVP.

### 6.7 Terminal security

- `allowProposedApi: true` only for the decorations of `@xterm/addon-search`; xterm is pinned by version
  and the app never executes code from the PTY stream as an API;
- links in the output go through `@xterm/addon-web-links` and open on Ctrl/Cmd+click through
  `app.openExternal`, which allows only `http:`, `https:` and `mailto:`;
- a `path:line` reference printed by a harness (`src/a.ts:12`, `src/a.ts:12:5`, `src/a.ts(12,5)`,
  `src/a.ts#L12` / `src/a.ts#L12-L20`) becomes a
  link only while Ctrl is held, so a plain hover and a drag selection look exactly as before. Ctrl+click
  resolves it against the task's `files.list` (`fileReference.ts` parses, `fileReferenceResolve.ts`
  matches: exact, unique suffix, ambiguous or missing), reveals the path in the `Files` tree and opens the
  preview at that line; a reference that matches nothing or several files only shows a toast. A reference
  must carry a line suffix, may not contain spaces and never leaves the workspace (`..` is refused);
- clipboard: `Ctrl+V` / `Ctrl+Shift+V` (and `Cmd+V` / `Cmd+Shift+V` on macOS) paste into the PTY;
  `Ctrl+Shift+C` (`Cmd+Shift+C` on macOS) copies, and `Ctrl+C` copies only when there is a
  selection, otherwise it goes to the PTY as SIGINT; shortcuts match physical `code` so they keep
  working on non-Latin keyboard layouts;
- agent output is never interpreted as HTML.

### 6.8 Notifications and unread

The policy lives in the renderer: only it knows whether this session is open and whether the window has
focus. Main owns the system notifications and the click routing.

- a session moved from any live status (`starting`/`running`/`idle`/`needs_input`/`ready`) to
  `exited`/`failed` → `notifications.show` is called
  if the window is not focused (or is minimized); `failed` is marked `urgent` and carries the
  exit code;
- if the session that finished is not the open one, its unread counter grows: a badge on the terminal
  tab, in the session row, on the task (a sum) and on the Sessions card;
- unread is cleared when the session is selected, when focus returns to the window or on a notification
  click;
- the unread sum goes to `notifications.badge`: `app.setBadgeCount` for the dock/taskbar; on Windows no
  counter is drawn on the icon — the UI badge remains;
- a notification click shows the window, focuses it and sends `notification:activated`, and the renderer
  opens the matching session;
- `NEST_DISABLE_NOTIFICATIONS=1` disables only the system toasts (e2e and silent mode), unread badges
  keep working;
- notifications are best effort: `Notification.isSupported()` is checked, errors do not break a session;
- a session that moves to `needs_input` or `ready` gets its own toast (`sessionAttentionEffect`):
  only while the window is not focused, never `urgent` (`is ready` instead of `needs input`).
  `session:attention` also increments the unread counter when the session is not the open one or the
  window is not focused, so the badge survives the user reading the card while the card keeps showing
  the wait or the finished turn;
- `sessions.acknowledgeReady` emits only a normal `session:status`, never `session:attention`, so
  settling a viewed `ready` turn raises no toast and adds no unread badge.

On Windows toasts require an AppUserModelID; main sets `dev.nest.desktop` (it matches `appId` in
`electron-builder.yml`).

### 6.8.1 Task creation as an operation

`tasks.create` takes an `operationId` from the renderer, `task:progress` repeats it together with
`step` (`fetch`, `worktree`, `setup`, `start`…), and `task:operation` closes the operation with the
state `done | failed | aborted` (with a `taskId` or a message). The tree shows a pending row by
`operationId`, so progress is visible even with the modal closed.

`tasks.preview` is read-only: it computes the slug, folder name, branch, path and effective base and
runs the same name and path checks as `create`, without creating anything and without network calls.
`tasks.abort` clears the operation flag; `create` checks it between steps (`throwIfAborted`) and
rolls back only its own artifacts (worktree, branch, task row) — foreign worktrees are not touched
and the session does not start. `Cancel` in the modal calls `abort`, `Close` just closes the window.

The task base: an explicit `baseRef` → the saved `projects.default_base_ref` (migration 12, filled
lazily for old rows through `ensureDefaultBase`) → the current branch. The default when a project is
added is `origin/HEAD`, otherwise the current branch; `fetch` is not run.

That project default is a creation setting only. Reading a diff resolves the branch's own origin from
git (`packages/core/src/git/branch-origin.ts`, ADR-015): the recorded task base (`tasks.base_ref`) →
the branch reflog (`branch: Created from …`) → a configured upstream that is not the branch's own
remote mirror → the closest ancestor branch by `merge-base` (skipping descendants of HEAD and side
branches already merged into it) → the repository default (`origin/HEAD`, `origin/main|master`,
`main|master`). Only a real branch is ever returned: a reflog entry naming a commit (`HEAD~1`, a
SHA) is skipped. The result carries its source (`BaseRefSource`); the Branch Diff tab shows it
beside the picker, and a base picked by hand is a per-session choice. A resolved base is cached by
repository, branch identity and explicit inputs (task/project base, upstream, `origin/HEAD`) rather
than by ref tips, so new commits do not re-run the graph search; a cached base whose branch no longer
exists is recomputed, and `Find base` (`forceBase` in `git.branchDiffSummary`) forces a fresh search.
`projects.baseCheck` compares
`default_base_ref` with the project's branches — the main checkout and every active worktree — and
a project base still fits each of them when the branch is that base or was cut from it (the same
git resolution names the branch it came from); only branches based on something else are a
mismatch, reported in `mismatchedBranches`. Both dialogs show a marker when they disagree, and the
project header in the sidebar carries a small amber dot.

### 6.9 Command palette

`Ctrl+Shift+P` opens the command palette (deliberately not `Ctrl+K` — that is kill-line in a shell).
The renderer builds a flat list of `CommandItem` on every render: tasks, sessions, launching available
harnesses, stop/resume of the current session, switching the Git/History/Compare/Diff/Sessions panels,
`New task`, `Add project`, `Settings`, `Reveal workspace`, `Refresh git`, `Fetch`, `Pull`.
`filterCommands` sorts matches by prefix > substring > subsequence and takes `detail`/`keywords` into
account.

The palette is a regular `modal-overlay` with `max-height` and scrolling: ↑↓/Enter/Esc, a click on a
row, focus in the search field, the selected row scrolls into view. A command runs after the palette
closes, so `New task`/`Settings` open without stacked modals.

The right column tab is lifted into `App` (`RightTab`) so that the palette can switch it with the same
callbacks as the buttons. When the terminal has focus, the xterm handler recognises `Ctrl+Shift+P` and
returns `false` without sending it to the PTY; the global keydown listener opens the palette. While
another modal is open the shortcut is ignored.

The other global shortcuts are described in `renderer/src/shortcuts.ts` by one pure function
`resolveShortcut(event, { terminalFocused })` and covered by unit tests:

- `Ctrl+N` — the new-task dialog for the selected project;
- `Ctrl+B` / `Ctrl+Shift+B` — collapse or expand the left panel (`Ctrl+B` only outside the terminal,
  `Ctrl+Shift+B` everywhere);
- `Ctrl+W` — close the active task tab;
- `Ctrl+Tab` / `Ctrl+Shift+Tab` — next / previous task tab;
- `Ctrl+`` — return the caret to the active terminal;
- `F6` / `Shift+F6` — move the focus to the next / previous column (see below).

`Ctrl+Tab`, `Ctrl+Shift+B`, `Ctrl+`` and `F6`are not taken by the shell, so the xterm handler always
returns`false`for them.`Ctrl+N`(history-next),`Ctrl+B`(backward-char / tmux prefix) and`Ctrl+W`(kill-word) stay with the
PTY while focus is inside the terminal: the global listener receives them only when focus is outside
xterm, otherwise bash loses its bindings.
While any modal is open (palette, Settings, new task), every shortcut except`Ctrl+Shift+P` is ignored.

**Regions.** The three columns are keyboard regions: `F6` / `Shift+F6` cycle the focus through the
left panel, the center and the right panel. Each column root carries `data-region`, the decision is
the pure `nextRegion` of `renderer/src/regions.ts`, and the focus lands on the first element of
`REGION_TARGETS` that exists inside the column (the selected card, the active layer, the selected
tab; a collapsed panel focuses its rail button). A bare function key is what makes the cycle usable
from inside a terminal or an editor, which keep their own `Ctrl` bindings.

**Tab strips.** The right panel sections, the center session tabs and the center tool tabs are
`role="tablist"` strips with a roving tabindex, so each is one tab stop and `←` / `→` / `Home` / `End`
move inside it, wrapping and activating the tab they land on (`renderer/src/tablist.ts`).

The complete list of keys, per panel and per dialog, is [keyboard.md](keyboard.md).

### 6.10 Loading, empty states and errors

The states are split into three levels:

- **Shell.** Until `loadInitial` answers the renderer shows `BootSkeleton`: the same grid (three columns,
  titlebar, status bar) but with `Skeleton` blocks instead of data. So the first frame already looks like
  Nest, not like an empty window. If the initial load fails, a `FatalScreen` with the error text and a
  `Try again` button is shown, and the button repeats `loadInitial` without restarting the app.
- **Panel.** `panelPhase` (`panelState.ts`) reduces `loading` / `error` / `hasData` to
  `loading | idle | error | ready`: an error outranks stale data, and data does not flash a skeleton while
  refreshing. Git and Diff show an inline `ErrorState` with `Try again` on error; skeletons repeat the
  panel structure (`GitPanelSkeleton`, `DiffPanelSkeleton`). Right column panels are bound to `task.id`
  through `key`, so switching tasks does not show the previous task's files. Action errors stay toasts,
  read errors live in the panel.
- **Empty state.** `EmptyState` is used for "no project", "no task", "no sessions" and "no changes"; on
  the first run the `Add project` button leads straight into the dialog. If every harness profile is
  disabled in settings, the terminal start screen explains that and opens Settings instead of a wrong
  "commands not found in PATH".

The `ErrorBoundary` in `main.tsx` catches a renderer crash: instead of a white window there is a message,
the stack under `Details` and `Reload Nest`; PTY sessions live in main, so reloading the window does not
kill them. Skeletons respect `prefers-reduced-motion`.

## 7. Git and workspace

### 7.0 Two kinds of workspace

| kind       | path                                    | branch             | setup | delete                             |
| ---------- | --------------------------------------- | ------------------ | ----- | ---------------------------------- |
| `worktree` | `<parent>/<folder>`, sibling by default | `nest/<slug>`      | yes   | yes, with a dirty check            |
| `checkout` | the project root                        | the current branch | no    | no, only together with the project |

`checkout` is a singleton: one per project. It is created automatically when a project is added and does
not take part in `git worktree add/remove`. All git operations for it run in the project root.

### 7.1 Creating a task

For a `worktree`:

```
1. validate project path
2. save setup script on the project (if it came from the modal)
3. git fetch --prune            (best effort: 60 s, skipped without remotes)
4. git worktree add --no-track -b <branch> <path> <base>
5. insert task row (kind=worktree, status=active)
6. setup:
   - copy .env / .env.local    (only if the file does not exist in the worktree yet)
   - run setup script in the worktree (10 minutes, the output goes into the error)
7. on setup failure: tasks.setup_error = the reason, the task and the worktree stay
8. start session (optional)
```

The worktree parent takes the first value that exists: the `parentDir` the dialog passed, the saved
`worktreeRoot` in settings, the `NEST_WORKTREES_ROOT` environment override, the repository's own
parent (`path.dirname(project.path)`). With no configured root a worktree is a sibling of the
repository and the folder defaults to `<repo-dir>-<slug>`. A centralized root (settings or env)
keeps the container layout `<root>/<project>-<id8>/<folder>`, the suffix being the first 8 hex
digits of the project id.

Folder and branch are separate: `tasks.preview` and `tasks.create` take `folderName` and `branch`,
both defaulted from the title slug, so a worktree can sit in `fix-login` on `nest/login`. Before the
fetch and the creation both check that the resolved path stays inside the chosen parent, that folder
and branch collide with nothing (task, worktree, directory, ref), that the folder name is usable on
the platform and that the branch is a valid git ref name; `create` repeats them against the state
it sees.

`base` is a local branch (`main`) or a remote-tracking one (`origin/main`); the latter is resolved after
`git fetch`, so a task can start from a fresh upstream. The setup script lives in
`projects.setup_script`, is remembered when a task is created and is pre-filled in the New task modal.

`--no-track` keeps the base and the upstream apart: `nest/<slug>` starts from `origin/main` but does not
inherit it as its own upstream, so the first push publishes the task itself. If an existing task's
upstream points at another branch, `git.push` returns `upstream_mismatch` and the way to publish
(`push -u <remote> <branch>`); a foreign upstream is overwritten only with `publish: true`. Task creation
is serialized inside a project, so two simultaneous tasks share neither slug, path nor branch. A rollback
after a failed INSERT removes only the worktree and branch this operation created (the branch only if no
other worktree uses it).

Creation stays one synchronous RPC, but along the way the core emits `task:progress` events
(`fetch` → `worktree` → `setup`); the modal shows the current step instead of a plain "Creating…".

For a `checkout`:

```
1. validate project path
2. ensure main checkout task exists (create singleton if missing)
3. read current branch: git rev-parse --abbrev-ref HEAD
4. insert/update task row (kind=checkout, status=active)
5. start session (optional)
```

In the UI this is `tasks.openCheckout`: it returns the existing singleton, creates nothing and touches no
files; choosing `Main checkout` in the modal simply opens it.

Rollback:

- if the worktree was created but setup failed, the task stays, the reason is in `tasks.setup_error`, and
  the worktree is not deleted automatically (the user can go in and look, the sidebar shows a `setup`
  badge);
- if the worktree was not created, nothing is written to the database and the error is shown;
- a branch is created only together with a worktree; on rollback only the branch this operation created
  is deleted, and only if no worktree uses it (a foreign worktree or branch is never touched);
- a checkout needs no rollback: we create no files and change no branch.

### 7.2 Commands

| Action            | Command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| repo root         | `git rev-parse --show-toplevel`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| common dir        | `git rev-parse --git-common-dir`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| current branch    | `git rev-parse --abbrev-ref HEAD` (for the main checkout)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| base ref          | `git symbolic-ref refs/remotes/origin/HEAD` → fallback `origin/main`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| branch origin     | `resolveBranchOrigin`: `tasks.base_ref` / trunk rule (the branch of `origin/HEAD`, else of the project default, else `main`/`master`, resolves to its upstream, its `<remote>/<branch>` mirror or itself) / `git reflog show --format=%gs refs/heads/<branch>` / upstream (never its own `<remote>/<branch>`) / containment rule (a branch the trunk already contains resolves to the trunk) / `git merge-base` per shortlisted branch + `git rev-list --count` per distinct fork point / repository default; the refs come from one `git for-each-ref` (`readBranchOriginRefs`) |
| status            | `git status --porcelain=v1 --branch -z --untracked-files=all`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| numstat           | per side: `git diff --numstat -z -M --ignore-cr-at-eol --cached` (staged) and `git diff --numstat -z -M --ignore-cr-at-eol` (unstaged) → `stagedAdditions`/`unstagedAdditions`; `0` for untracked, `null` for binary; a file that differs only in line endings has no record, so its row carries no counts                                                                                                                                                                                                                                                                       |
| diff (unstaged)   | `git diff --no-color -M --unified=3 --src-prefix=a/ --dst-prefix=b/ --ignore-cr-at-eol -- <path>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| staged diff       | `git diff --cached --no-color -M --unified=3 --src-prefix=a/ --dst-prefix=b/ -- <path>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| diff `both`       | both calls above, merged per file: a partially staged file appears twice with its own side (`staged`, `unstaged`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| diff `base`       | `git diff <base_ref>` where `base_ref` is the branch origin above (recorded task base or git-resolved; a base equal to the current branch is `HEAD`); the working side includes the index                                                                                                                                                                                                                                                                                                                                                                                        |
| untracked         | read the file and show it as added; binary ones as a placeholder, Nest counts the lines itself (1 MB and the first 200 files limit)                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| stage             | `git add -A -- <path>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| unstage           | `git restore --staged -- <path>`; for rename/copy both paths are passed (the source only for rename)                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| discard           | `git restore --source=HEAD --staged --worktree -- <path>`; with `side: unstaged` on a partially staged file — `git restore --worktree -- <path>` (the index is kept); both paths for a rename, only the new one for a copy; untracked — `git clean -f -- <path>`; an unmerged path is refused with `conflict_not_discardable` before any command runs, because `git restore` would silently resolve the conflict                                                                                                                                                                 |
| discardAll        | every change of one side, read from an uncapped status: `unstaged` — `git restore --worktree -- <paths>`; `staged`/`both` — `git restore --source=HEAD --staged --worktree -- <paths>`; untracked — `git clean -f -d -- <paths>`; conflicted paths are skipped and counted; `no_head` is refused before any mutation                                                                                                                                                                                                                                                             |
| commit            | `git commit -m <message>`; with `amend` — `git commit --amend -m <message>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| push              | without an upstream — `git push -u <remote> <branch>`; with its own upstream — `git push`; force — `--force-with-lease` after a confirmation; a foreign upstream — `upstream_mismatch`, publishing only with `publish`                                                                                                                                                                                                                                                                                                                                                           |
| log               | `git log --max-count=<n+1> --skip=<m> --format=<NUL fields>`; `scope` → `--topo-order --branches --remotes --tags` (`all`), without `--remotes` (`branches`), `HEAD` (`head`) or a checked `<ref>`; `search` → filtering of the parsed page (subject/body/author/email/hash prefix, a 2000-commit scan window); limit 300; no HEAD — an empty page                                                                                                                                                                                                                               |
| commit detail     | `git log -1 --format=<meta>` + `git diff <parent> <hash>` (the root one — `git show`, a merge — the first parent)                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| branches          | `git for-each-ref --format=... refs/heads refs/remotes` (the format contains `%(worktreepath)`) + `git symbolic-ref --short -q HEAD`, `git remote -v`                                                                                                                                                                                                                                                                                                                                                                                                                            |
| files by revision | `git ls-tree -r -z --name-only <ref> --`, the size — `git cat-file -s <ref>:<path>`, the content — `git show <ref>:<path>`                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| cross-branch diff | `git merge-base <base> <head>` (otherwise `<base>`) + `git diff --no-color -M --unified=3 <from> <head> [-- <path>]`                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| compare           | `git rev-list --left-right --count <base>...<head>`, `git merge-base`, `git log <base>..<head>`, numstat/name-status from the merge base                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| fetch             | `git fetch --prune` (60 s, without remotes — `no_remotes`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| pull              | `git pull --ff-only` (120 s, non-ff — `pull_not_fast_forward`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| checkout          | `git switch <branch>`; remote — `git switch --track <remote>`; new — `git switch -c <name> [<from>]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| delete worktree   | `git worktree remove <path>`; `--force` only after a dirty-file confirmation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| list worktrees    | `git worktree list --porcelain`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Every command goes through `node:child_process.execFile` with an argument array, `windowsHide: true`, a
timeout and `maxBuffer`. Local reads use `gitReadTimeoutMs()` (60 s, overridden by
`NEST_GIT_TIMEOUT_MS`) and a command killed by its timeout fails as `git_timeout` instead of the
bare `Command failed: git ...` node reports. Long ones (`fetch`, `status` on a huge repo, `diff`)
must move to a worker thread or a child process so that main is not blocked.

**A line terminator is not content.** Every patch and every `numstat` Nest renders or counts carries
`--ignore-cr-at-eol`: a line that differs only by a trailing CR is not a change. Without it a file
whose working copy mixes CRLF and LF (an editor or an agent that wrote some lines with another ending)
is reported as fully rewritten, while the in-place editor and the Branch Diff content — both read as
text and normalized to LF — report no change at all. Consequences of the rule:

- a file that differs from its baseline only in line endings has no patch and no counts; `git status`
  still reports it as modified, so a single-file `git.diff` answers `eolOnly: true` (one byte-exact
  `git diff --name-only -z -- <path>` probe, never for a whole-tree diff) and the Diff panel says
  "Only line endings changed — nothing to review" instead of an empty diff;
- `Undo` of one block restores the line's content with the terminator of the working line it replaces
  (`keepWorktreeEndings`), because the old side of an insensitive hunk comes from the index, which may
  hold LF for a file the worktree keeps as CRLF;
- `--name-status`, `--raw` and `--name-only` compare object ids, so they still list such a file;
- Nest itself never rewrites the terminator of an untouched line: the in-place editor and the conflict
  editor both encode through `packages/core/src/git/eol.ts`.

Every ref/commit argument passes `assertRef` (`packages/core/src/git/refs.ts`): a character allowlist, no
leading `-`, no `..`, `@{`, `//` or `.lock`. Paths for stage/discard are additionally checked for
belonging to the workspace and for real changes.

### 7.2.1 The centre workspace: Diff, Git Graph and reading foreign branches

**The centre is the task workspace, not just the terminal.** In the middle column (`section.center`),
next to the session tabs, live the task's tool tabs: `Diff` (a patch or a read-only comparison of
revisions) and `Graph` (the history of the whole repository). The centre state
(`apps/desktop/src/renderer/src/state/centerTabs.ts`) is kept per task: which tabs are open, which
surface is active (`terminal` / `diff` / `graph`), the graph scope and ref, the selected commit, the
cross-branch comparison target. Switching `A → B → A` returns to the surface the user left the task on,
and deleting a task also drops that state (`forgetTaskCenter`), just like the git snapshot.

- **Terminals are not unmounted.** The centre layers sit in one box and switch with a CSS class
  (`display: none`), not with conditional rendering, so `TerminalPane` and the mounted `TerminalView`s
  (limit 8) stay in the DOM under `Diff` and `Graph`. While the layer is hidden, `ResizeObserver` does
  not send a zero size to `sessions.resize` (a `cols <= 0 || rows <= 0` check), and returning to the
  terminal calls `applyFit()`. That is cheaper than saving and restoring xterm and the only way not to
  lose a live PTY while viewing a patch.
- **Closing the tab returns the terminal.** The active tool tab closes on `Escape`, `×` and a middle
  click. The key yields to whoever owns it earlier (the comment composer, a confirmation, the change
  list clearing its selection); the `terminal` surface is not closed by it.
- **The right panel stays a list.** A click on a change row, `Open diff` and `Graph` open a tab in the
  centre and **do not change** the right panel section: `Source Control` with the change tree and the
  commit block stays on screen, so the patch and the list are visible at the same time, and a click on
  a second file changes the patch in one click. The column width does not change when a patch opens
  (`widen` was removed); in a narrow window (`drawer`) a centre tool closes the drawer, because the
  overlay covers the centre.
- **A file is not the whole patch.** A click on a row sets `selection = { path, mode }`; `Show all
files` in the target bar resets the selection without closing the tab. `Open diff` and the palette
  command mean the whole task patch and clear the remembered selection, so "the whole diff" is always
  the same regardless of what was opened before.

**`Git Graph` — the whole repository tree.** The graph reads `git.log` with a `scope`: `all` (default) —
`--topo-order --branches --remotes --tags`, that is local branches, remote-tracking ones and tags, but
deliberately not `--all`, so that `refs/stash` does not clutter the tree; `branches` — without
remote-tracking (noisy repositories); `head` — the history of the current branch only; `ref` — a
specific branch or tag after `assertRef`/`assertRevision`. The lane layout is computed in the renderer
(`gitGraph.ts`) from `hash`/`parents[]` in `--topo-order`, without external libraries: ordinary merges,
octopus merges and a cut at the pagination boundary; the list is virtualized
(`@tanstack/react-virtual`), the ancestors of `HEAD` are highlighted, ref badges are clickable. Search by
message, author and hash prefix is a `search` parameter of `git.log`, not a UI filter, so it works the
same for loaded and not yet loaded pages.

`GitBranchSchema.worktreePath` is filled from `%(worktreepath)` in `git for-each-ref`, so the UI knows
which branch is already open in another worktree without running a second `git worktree list` process.
The specifier exists in Git 2.23 and newer; on older Git the read repeats with a format without that
atom, the field stays `null` and the `worktree` badge is simply not shown.

**A foreign branch is read without `checkout`.** Viewing touches neither the working tree, nor the index,
nor live PTYs:

- `files.list`/`files.read` accept a `ref`: the tree is built through
  `git ls-tree -r -z --name-only <ref> --`, the content is read from the object (`git cat-file -s` +
  `git show <ref>:<path>`), the working copy on disk is not involved; the path passes the same checks as
  a workspace path plus a ban on `<rev>:<path>` expressions outside the tree;
- `git.compareDiff` returns `DiffFile[]` for `git diff <merge-base|base> <head> [-- <path>]` and feeds
  the read-only `Diff` tab from `Compare` and `Compare with HEAD`; stage/unstage and notes are not
  available in that mode, because a revision comparison is not the working tree the comments are
  anchored to;
- `Compare` opens a commit in `Graph`, and a file — its cross-branch patch in the centre; `Browse files`
  puts `Files` into the read-only revision mode, `New task from branch` opens the dialog with a
  pre-filled `baseRef`.

Switching a branch stays a separate explicit action (`Switch here`) and is unavailable for a branch
occupied by another worktree.

**Changes and comparisons in the list.** `Source Control` shows changes as a tree (collapsible
directories, single chains collapse: `apps/desktop/src/main`) or as a flat list. The tree is built in the
renderer (`fileTree.ts`, no core requests) from the flat paths of `git status`/`git diff`/`files.list`,
so it works the same for changes, a commit, a branch comparison and project files. `Files` shows every
tracked and untracked file without ignored ones, with no cap: one
`git ls-files -z --stage --cached --others --exclude-standard` read, where a conflicted path printed
once per index stage is folded into one entry, a submodule gitlink (mode `160000`) and a nested
repository directory are dropped because neither is a file, and a revision is read with
`git ls-tree -r -z` keeping only blobs. A click opens a read-only preview (the first 512 KB, binary
ones without text) with Shiki highlighting, and the path is checked for belonging to the workspace.
A right-click on a file row offers `Reveal in Explorer`: `files.reveal` resolves the path physically
inside the workspace (`packages/core/src/paths.ts`) and the main process hands only that answer to
`shell.showItemInFolder`, or to `shell.openPath` for the nearest existing directory when the file is
gone from disk; a read-only revision offers no such action.
`Compare` is a three-dot
`base...head` comparison (like a PR): commits missing in the base and files changed relative to the merge
base; by default the base is the upstream of the current branch, then `origin/HEAD`, then `origin/main`,
then `main`.

The branch is git state, not task state: `git.status` stays the only source of truth for
`Source Control`, the header and the status bar, and the core copies it into `tasks.branch` on every
status read and after a successful `git.checkout`. So `tasks.branch` is a mirror for the sidebar, the
palette, notifications and restart, while the original task branch lives separately in `tasks.base_ref`;
a detached HEAD (`HEAD`) does not overwrite the mirror.

Pull creates no merge commits: a divergence returns `pull_not_fast_forward` and the user decides. A push
after an amend first takes the normal path, and `--force-with-lease` is offered only after a rejection
and an explicit confirmation. Switching a branch and discard are user actions with a dirty-change
confirmation in the UI; Nest still never resets the main checkout on its own.

The MVP has no PRs and checks. If they come later, that is a separate `CodeHostProvider`
(GitHub/GitLab), not part of GitService.

### 7.2.2 The right panel — the target decision of ADR-011

The order, the acceptance criteria and the outcome are in the [rework plan](right-panel-plan.md); the
centre, the graph and reading foreign branches are in §7.2.1.

- **One owner of state in the renderer.** A controller per `taskId` holds the `git.status` snapshot for
  the app header, the status bar, `Source Control` and the diff counters. A pure projection of
  `indexStatus`/`worktreeStatus` builds staged/unstaged/untracked/conflict; `staged: boolean` is not an
  exclusive classifier. The `unborn` flag arrives directly in `GitStatus` (from
  `## No commits yet on …`) instead of being derived from the branch list: while `git.branches` loads or
  fails, an empty repository must not look like a repository with a `HEAD`. Load branches, history, the
  patch and the comments independently on UI demand; their errors do not become a status error.
- **Counters and `Discard` are computed per side.** `+/-` come per side (`stagedAdditions`/
  `unstagedAdditions` from separate `--cached` and worktree `numstat`), otherwise a partially staged file
  showed the total `HEAD → worktree` difference in both sections and lost numbers when the sides
  cancelled out. `git.discard` takes a `side`: on an `Unstaged` row of a partially staged file only the
  working tree is reverted (`git restore --worktree`), the staged part stays in the index. An untracked
  file is deleted on an unborn branch too; a tracked row without `HEAD` gets `Discard` refused with the
  text "unstage first".
- **Mutations of one task are serialized.** `MutationQueue` keeps one promise chain per workspace, so
  stage/unstage/discard/commit/checkout/pull/push/fetch do not collide on `.git/index.lock`; reads do not
  wait. A failed mutation releases the slot instead of blocking the next ones.
- **Visibility is a subscriber count, not a flag.** The app header and `Source Control` read the same
  task, so visibility is a `Map<taskId, count>`: while the panel is open or collapsed into the rail,
  `git:changed` re-reads the status and the badge in the rail does not freeze. Invalidation for a task
  with no subscribers only marks the snapshot stale.
- **Invalidation, not a UI reset.** `git:changed` stays a signal to re-read that task. Merge the watcher,
  the RPC event and the local completion of an operation into one re-read; tag requests with a revision
  and drop responses to requests started before a newer invalidation or mutation. If the data is stale,
  show that, do not present it as current and do not run dangerous actions on it. Conflicting mutations
  from Nest for one task are serialized in main/core and the inputs are re-checked before applying;
  external processes are not controlled, so a conflict or an error needs a refresh, not an automatic
  write retry. Changes to shared refs through the watcher invalidate the other affected tasks of the
  project too, but hidden panels are not re-fetched immediately.
- **One selection for the list and the diff.** The target `{ taskId, path, mode }` (`staged` / `unstaged`
  for a local row) lives in the task's memory, not in a component: the list and the patch in the centre
  read it at the same time, so the selection survives going to `Diff` and back and never needs a second
  file lookup. The patch keeps its descriptor; the comment area uses the same comparison, and notes
  outside the patch stay available. When the selected file or side disappears, we show the reason and
  offer the other side instead of silently opening another patch. The commit draft, `Amend`, the filter
  and the selection live in renderer memory per task, `Amend` is one-shot and resets on a successful
  commit; the panel width and collapsed state are local UI settings. No SQLite migration is required.
- **The boundary does not change.** Reuse the typed RPC first: `git.status`, `git.diff` with `path` and
  `mode`, stage/unstage/commit, branches/history/compare and the network operations. If a flag needed
  for a decision is missing (a conflict or upstream availability, for example), extend the schema in
  shared and the core/IPC response for that scenario instead of parsing stderr in the renderer.
  Main/core validate workspace binding, literal paths and git targets; commands stay argument arrays. A
  regular commit is without `stageAll`; a pull is fast-forward only. A rejected push alone does not grant
  the right to force: an explicit choice and a lease for that target are required. There is no reset of
  the main checkout and no automatic discard.

### 7.3 Watcher

`WorkspaceWatcher` (main process) keeps a set of subscriptions and rebuilds it whenever the list of
projects/tasks changes (`sync(tasks)`), not on every event:

- **the task workspace** — the working tree without `node_modules` and `.git`: an agent or an editor
  writes a file and Nest sees the change;
- **the project git directory**, one per project (`git rev-parse --absolute-git-dir`): it holds `index`,
  `HEAD`, `refs`, `packed-refs` and also `worktrees/<slug>/…`, so one subscription covers both the main
  checkout and all its worktrees. We ignore `objects`, `logs`, `lfs` and `*.lock` — only service noise
  changes there;
- a 350 ms debounce per task: a burst of events from `pnpm install` or a file save gives one
  `git:changed` event (the event carries a `taskId`);
- on `git:changed` the renderer bumps the version of that task only and re-fetches `git.status`/`git.diff`;
- events are not treated as truth: git stays the source of truth, the watcher only says "read again";
- a missing workspace (a worktree removed between syncs) is simply skipped, the next sync drops the
  subscription;
- on exit `close()` removes every subscription and timer.

`@parcel/watcher` is a native module (N-API, prebuild `@parcel/watcher-win32-x64`), so it is a dependency
of the desktop app, not of core, and is unpacked from asar (`asarUnpack`).

### 7.4 Edge cases

- paths with spaces and Cyrillic — always an argument array, never string concatenation;
- Windows long paths (>260) — enable long path support, warn in settings;
- file locks (antivirus, editor) — `git worktree remove` may fail; offer `Force delete` and retry;
- dirty worktree — deletion returns `workspace_dirty` with the list of files; the UI asks for a
  confirmation first and only then passes `force: true`;
- deleting a task is one lifecycle: first a confirmed PTY stop (`sessions_not_stopped` on a timeout),
  then `git worktree remove`. A successful git exit code is not treated as proof: the `tasks` row is
  deleted only when the path is gone from disk **and** no longer listed in
  `git worktree list --porcelain`. A git or `git status` error gives `worktree_remove_failed` /
  `worktree_status_failed` with the path, stderr and a retry hint; the task, sessions and comments stay.
  `git worktree prune` runs only when the path is already gone but the registration remains, and the
  registration is re-checked afterwards; Nest never deletes branches;
- deleting a project stops and waits for every PTY of the project's tasks, the main checkout included;
  if a stop is not confirmed the project and all rows stay. After a confirmed stop only the records are
  deleted (tasks, sessions, comments, settings), while the checkout and worktrees stay on disk.
  Adding the project back can register the remaining worktrees as tasks, without restoring old
  task metadata. Nest does not run `git worktree remove` to delete a project;
- submodules and LFS are not supported in the MVP, we show a warning;
- a detached HEAD in a worktree task — the task is not created, an error is shown;
- a detached HEAD in the main checkout — you can work, but we show a warning and refuse to create a
  worktree task from a "detached" base;
- the base ref does not exist — offer `git fetch` or another ref;
- the repository already has a worktree on that branch — offer to open the existing one;
- the main checkout is dirty — that is normal: we do not delete, do not reset, we show the changes in
  Diff;
- the main checkout branch was switched outside — we update `branch` on the next `git.status` and do not
  overwrite without a warning;
- an attempt to create a second main checkout returns the existing singleton instead of creating a
  duplicate;
- on project registration and at startup, `git worktree list --porcelain -z` finds existing linked
  worktrees regardless of their location. Nest verifies their Git metadata, skips the main checkout
  and existing tasks, and registers new entries as ordinary worktree tasks without running setup;
- the workspace disappeared or was renamed outside — `git()` checks `cwd` and returns
  `workspace_missing` instead of a misleading `git_not_found`; the panel shows an error with a retry and
  the task stays in the list.

### 7.5 Diff comments

A comment is a local entity, not git and not a PR.

Fields:

- `task_id`, `file_path`, `scope` (`line`/`file`, default `line`) — a `line` note attaches to a row of
  the patch; a `file` note attaches to the whole file and stores the sentinels `line = 1`,
  `end_line = 1`, `side = 'new'`, `anchor_text = NULL`, `anchor_mode = NULL`, so a file note is never
  re-anchored and never `stale`;
- `side` (`old`/`new`), `line`, `end_line` (`end_line = line` for a single line);
- `anchor_text` — the text of the commented block (lines with trailing spaces trimmed, joined with `\n`);
- `anchor_mode`, `anchor_base`, `anchor_head`, `anchor_staged` — the comparison the note was written
  against (the same descriptor the Diff showed). `branch` names the Branch Diff comparison: old side is
  `anchor_base` (null on an unborn branch), new side is the worktree or `anchor_head` for a selected
  commit;
- `body`, `status` (`open`/`resolved`).

UI:

- `+` on a line opens the composer (in the working diff and in the Branch Diff editor); Shift+click on
  the `+` of another line on the same side extends the range, and the selected lines are highlighted;
- a `Note` button in the file header opens the composer for the whole file; that note is drawn once
  under the same header (its header reads `<path> (file)`), not under a line;
- the comment is rendered inline under the last line of the range; the header reads
  `file:line-endLine`;
- you can edit the text, resolve/reopen, delete, send to the active session, or send all open notes
  outside the patch in one action;
- notes fall into three areas: the lines of the current patch (inline), `stale` (the anchor text is
  gone) and "Outside this patch" — real notes whose hunk is not in this comparison; they are grouped by
  reason (staged / committed / another mode / file not in this diff / outside the hunks) with visible
  counters, and from that area a note can be opened, sent, edited and resolved.
- if the anchor is not found, the comment is marked stale and shown at the top of the file (or under a
  synthetic header if the file is no longer in the diff).

Re-anchor:

1. On creation the core reads the content of the needed side **of the comparison the Diff showed**
   (`anchor_mode`/`anchor_base`/`anchor_staged`): `unstaged` — old from the index
   (`git show :0:<path>`), new from the workspace; `staged` — old `HEAD`, new from the index; `base` —
   old base ref, new from the workspace; `both` — by the `staged` flag of the line; `branch` — old
   `anchor_base` (none when null), new the worktree or `anchor_head`. There is no hardcoded `HEAD`
   for old any more: on a partially staged file the old-side anchor quotes the index.
2. Before returning, `comments.list` compares the anchor with the current content: if the text on the
   previous line does not match, it is searched across the whole file.
3. The single or nearest match to the previous position is the new line; the core updates
   `line`/`end_line` in the database and leaves `updated_at` alone.
4. No match — the comment is returned with `stale: true`, the numbers stay as a hint; if the text comes
   back, stale clears itself.
5. `comments.list` takes the mode the panel is looking at and returns a `placement` for every note:
   `inline`, `stale`, `file`, or `outside` with a reason (`staged`, `committed`, `other_mode`,
   `file_not_in_diff`, `not_in_patch`). A `file` note is placed as soon as its file is on the viewed
   patch; when the file is gone it falls into `outside` with only `staged`, `committed` or
   `file_not_in_diff` — it has no hunk and no comparison of its own, so it is never `not_in_patch`, never
   `other_mode` and never `stale`. The decision is made by the core: only it reads git. In the `branch`
   view placement needs no git call — a branch note of the viewed file is inline or stale, a note of
   another comparison is `other_mode`, and a note of another file is `file_not_in_diff`. A note whose
   hunk left the current patch stays in the list and is sent like any other.

Sending:

1. Choose a session: explicitly or the freshest `running`/`idle` session of the task.
2. Format the text:

```
Review comment — src/checkout/total.ts:20-23 (new)

Should we also cover the negative quantity case here?
```

A file note has no side and no line range: it is sent as `Review comment — <path> (file)`.
`commentAnchorLabel` in `packages/shared/src/comments.ts` is the single source of the anchor text, so the
line and file forms come from the same place.

3. Write it into the PTY through `sessions.write`.

Multi-line insertion:

- preferably bracketed paste (`ESC[200~ ... ESC[201~`) if the harness/terminal supports it;
- fallback — write the text and finish with `\r` (like ordinary input);
- if the session is `running`, warn that the text may be queued; if it is `exited`, offer
  "Copy to clipboard" / "Start session" without a hidden send.

The insertion mode comes from the registry: `HarnessRegistry.inputMode(harnessId)` and `buildPaste`
(`packages/core/src/harness/paste.ts`):

- `bracketed-paste` (agent TUIs: claude, codex, opencode, pi, copilot, zcode, qwen, fake) —
  `ESC[200~` + text + `ESC[201~` + one `\r`;
- `line` (shell, dsh, custom — profiles without confirmed bracketed paste support) — no escape
  sequences, every non-empty line ends with `\r`, so it is sent separately.

The submit `\r` is not part of the same PTY write as the block: `buildPasteChunks` returns the body and
the submit keypress separately, and `SessionService` writes the keypress after
`pasteSubmitDelayMs` (default 120 ms). On Windows ConPTY and in Ink-style TUIs a `\r` that arrives in the
same chunk as `ESC[201~` is swallowed while bracketed-paste mode closes, so the note would sit in the
agent's input box instead of being submitted. The pause covers the re-render a TUI does for a multi-line
block of a few kilobytes, and it is still imperceptible. Pending keypresses are dropped when the session
stops, closes or shuts down, and `askAgent` resolves only after the keypress was written: it refuses with
`session_not_alive` when the session ended inside that window.

If there is no live session, `comments.send` returns `sent: false` with the reason and the ready text:
the panel shows the message and copies the note to the clipboard, losing nothing.

MVP limitations:

- no GitHub/GitLab sync;
- no threads and mentions;
- re-anchor looks for the exact text: a rewritten line makes the comment stale (a warning, without
  "smart" semantic matching).

### 7.6 Diff viewer

The diff arrives from the core already parsed into files, hunks and lines (unified, `--unified=3`). The
viewer:

- renders a **flat list of rows** (file header, hunk header, line, comment, composer) through
  `@tanstack/react-virtual`: only the window around the viewport lives in the DOM, heights are measured
  for real — wrapped long lines and comments of different heights work;
- a sticky file header over the viewport shows which file you are in even when the file header scrolled
  away;
- highlighting is Shiki with the JavaScript regex engine (no WASM): the grammar is loaded by dynamic
  import by file extension, and a hunk is tokenized on both sides (old/new), so multi-line strings and
  comments inside a hunk are highlighted correctly;
- tokens are cached by hunk text (500 hunks), so a watcher refresh does not recompute colours;
- files over 4000 lines and diffs over 20000 lines stay unhighlighted but are still virtualized;
- comments and the composer are ordinary rows of the same list, so virtualization needs no separate
  layer for review threads.

## 8. Harness and statuses

### 8.1 Registry

`HarnessRegistry` (`packages/core/src/harness/registry.ts`) is a static list of profiles plus the custom
profile from settings. The renderer and the core see the same profile:

```ts
export interface HarnessProfile {
  id: HarnessId; // claude | codex | dsh | opencode | pi | copilot | zcode | qwen | shell | fake | custom
  label: string;
  description: string;
  command: string;
  args: string[];
  resumeArgs: string[];
  available: boolean; // the command is on PATH or the file exists
  source: 'builtin' | 'custom';
}
```

Built-in:

| id         | command                                                                   | resume                             |
| ---------- | ------------------------------------------------------------------------- | ---------------------------------- |
| `claude`   | `claude`                                                                  | `--resume <id>` / `--continue`     |
| `codex`    | `codex`                                                                   | `resume <id>` / `resume --last`    |
| `dsh`      | `dsh`                                                                     | not wired                          |
| `opencode` | `opencode`                                                                | `--session <id>` / `--continue`    |
| `pi`       | `pi`                                                                      | `--session-id <id>` / `--continue` |
| `copilot`  | `copilot`                                                                 | `--resume <id>` / `--continue`     |
| `zcode`    | `zcode`                                                                   | `--resume <id>` / `--continue`     |
| `qwen`     | `qwen`                                                                    | `--resume <id>` / `--continue`     |
| `shell`    | `$NEST_SHELL`, `pwsh` / `powershell.exe` / `cmd.exe` or `$SHELL` / `bash` | no                                 |
| `shell:*`  | Windows `cmd.exe` / `pwsh` / `powershell.exe`, or a custom shell          | no                                 |
| `fake`     | `node scripts/fake-harness.mjs`                                           | `--session-id <id>` / `--continue` |

`fake` is hidden from the regular lists and appears only when `NEST_FAKE_SESSION_DIR` is set (that is
what e2e does) or `NEST_ENABLE_FAKE_HARNESS=1`; through `get()` it stays available to saved sessions and
tests. Plain terminals are profiles whose id is `shell` or starts with `shell:`. The default `shell`
profile launches a terminal in the task workspace: the command comes from the `shellCommand` setting,
then from `NEST_SHELL`, otherwise on Windows the first found `pwsh` / `powershell.exe` / `ComSpec`, and
on other platforms `$SHELL` or `bash`. On Windows the detected `cmd.exe`, `pwsh` and `powershell.exe`
are additionally offered as `shell:cmd`, `shell:pwsh` and `shell:powershell`, each with its own
availability. `customShells` in settings declares any number of extra terminals (`shell:<id>`), each
with a label, a command and its own arguments; the HarnessId schema accepts the builtin ids and the
`shell:<id>` pattern, so no schema change is needed for another shell.

Availability (`where.exe` / `which`) is cached per process; `harnesses.invalidate()` resets the cache
after a settings change. A missing profile is shown in settings as `not found` and cannot be
launched, but the app does not crash. Conversation id discovery lives in `harness/discovery.ts`; for
`dsh` it is not implemented yet.

The custom command is set in settings (⚙ in the status bar), not as a separate list of profiles: the
Command field is a name on PATH or a full path, the Launch arguments and Environment fields are
optional. Resume is not supported; an empty field removes the profile from the registry. The
`NEST_CUSTOM_COMMAND` env stays a dev fallback when settings are empty.

Settings are a single JSON string in the `settings` table (key `app`):

```ts
{
  disabledHarnesses: HarnessId[];
  customCommand: string;
  harnessArgs: Partial<Record<HarnessId, string>>;
  harnessEnv: Partial<Record<HarnessId, string>>;
  shellCommand: string;
  customShells: { id: string; label: string; command: string; args: string }[];
  terminal: {
    fontFamily: string;
    fontSize: number;
    lineHeight: number;
    scrollback: number;
    cursorStyle: 'block' | 'underline' | 'bar';
    cursorBlink: boolean;
    theme: 'nest' | 'solarized' | 'paper';
  };
  worktreeRoot: string;
  copyEnvFiles: boolean;
  updateFeedUrl: string;
  updatesEnabled: boolean;
  newSessionDefault: HarnessId | 'ask';
}
```

`worktreeRoot` is the saved worktree parent: empty falls back to `NEST_WORKTREES_ROOT`, and without
either a new worktree goes next to the repository (7.1).

`terminal` sets the font, size, line height, scrollback, cursor and palette of every xterm instance;
changes apply to already open tabs without restarting a session. `harnessArgs` holds extra CLI arguments
for a specific profile (split into words with quote support, Windows paths preserved); they are added
after the profile command and before the resume arguments. Empty argument strings are not saved.
`harnessEnv` holds environment overrides per profile, one `KEY=value` per line. The grammar and parser
live in `packages/shared/src/env.ts`; `harness/env.ts` re-exports them and its `applyHarnessEnv` applies
the block to the PTY environment. Everything after the first `=` is the value verbatim (quotes are not
stripped, `=` inside a value is kept) and is trimmed. `KEY=value` sets the variable, `KEY=` with nothing
after the `=` removes it from that harness's process, and `KEY=""` or `KEY=''` — a value that is exactly
`""` or `''` after trimming (so `KEY=""x` and `KEY="  "` stay verbatim) — sets it to an empty string.
The stored form keeps the distinction: `KEY=` is stored as `KEY=`, `KEY=""` as `KEY=""`, `KEY=''` as
`KEY=""`, and a whitespace-only value is the removal form `KEY=`. Only the usable assignments are
stored: blank lines and `#` comments are dropped silently when settings are saved, and the field warns
only about lines that are not a usable `KEY=value` while typing.
Windows names match case-insensitively; the text is read when a session's terminal starts, so a change
applies to the next session. The block is layered on the inherited environment, so the field can
change or remove what the shell passed in. Where Nest's own values come in decides what `KEY=` cannot
touch: `COLORTERM`, `PYTHONUTF8` and `PYTHONIOENCODING` are UTF-8 and colour defaults set before the
settings lines, so the field can override or remove them. `TERM`, `NEST`, `NEST_TASK_ID`,
`NEST_SESSION_ID`, `NEST_HARNESS` and `NEST_LAUNCH` on Windows are written after the settings lines and
always win, so `KEY=` cannot remove them; for `pi`, `PI_PROGRAM_STATUS` is also written after them,
only as a default, so the field can give it a value but cannot remove it. `ELECTRON_RUN_AS_NODE` is
always removed. The Claude and Copilot hook blocks fill `NEST_HOOK_TOKEN` (and
`COPILOT_HOOK_ALLOW_LOCALHOST` for Copilot) only when the variable is still unset, so an Environment
line can override them and break the hook, not the launch. Every other variable, `PATH`, `NODE_OPTIONS`
and `SSL_CERT_FILE` included, is the user's to set. The scope is the session PTY only:
Nest's own background work, such as the `codex app-server` probe used for Codex usage history, keeps
the inherited environment. The field does not change which profiles Nest considers installed: the
`found` / `not found` badge and the PATH lookup still use the environment Nest itself was started
with, so a `PATH=` line cannot make a missing harness launchable. Env values are not sandboxed: they
can carry `PATH`, `NODE_OPTIONS` or `LD_PRELOAD`, which is the same trust level as the Custom command,
not a security boundary.

`newSessionDefault` decides what the `+` button in the tab panel does: `ask` opens the picker, a profile
value launches it right away (the arrow next to it still opens the picker). `disabledHarnesses` hides
profiles from the new-tab picker and the start screen; `harness.list` with `includeDisabled: true`
returns them for the settings dialog. Starting a new session with a disabled profile gives
`harness_disabled`, but `sessions.resume` continues an existing conversation
(`get(id, { allowDisabled: true })`): disabling is about UI choice, not about revoking access to a
conversation.

### 8.2 Status detection

```
spawn ──► starting ──► running (no turn tracked yet)
running ──(user submission, hook: userPromptSubmitted, needs_input answered)──► running
running ──(15 s without output)──► idle
idle ──(output that keeps arriving for 0.5 s, no hook or OSC 7501 report yet)──► running
ready ──(user submission, or a hook / OSC 7501 report that starts a turn)──► running
any live status ──(hook: permissionRequest or question dialog)──► needs_input
any live status ──(OSC 7501: state=blocked)──► needs_input
running ──(OSC 7501: state=working)──► running
needs_input ──(user input, or hook sessionStart)──► running
running | needs_input ──(hook: agentStop / Stop)──► ready when the turn lasted ≥ 3 s, else idle
running | needs_input ──(hook: sessionEnd / StopFailure / Interrupt)──► idle
running | needs_input ──(OSC 7501: state=done after a turn ≥ 3 s)──► ready
running | needs_input ──(OSC 7501: state=idle / error, or a short turn)──► idle
ready ──(hook or OSC 7501: an aborted, failed or ended turn)──► idle
ready ──(user viewed the exact session for 2 s in a focused, visible window; acknowledgeReady)──► idle
any live status ──(process exit)──► exited (code 0) / failed (code != 0)
```

A status describes the agent's turn, not PTY traffic.

- **running** — a turn is in progress: the user submitted a prompt (`write` with a CR/LF outside
  a bracketed-paste block, `writeText`, `askAgent`), a hook reported `userPromptSubmitted`, or the
  user answered a `needs_input` prompt. The turn stays `running` while output flows and for 15 s
  after the last chunk, so a tool call or a slow first token does not read as idle. Output alone
  promotes an idle session only when it keeps arriving for 0.5 s without a 0.5 s pause: a one-off
  repaint never lights a session up. Output within 250 ms of a resize or a terminal protocol reply
  (focus-in, DA/DSR) is that repaint, and output within 1 s of the user's own keystrokes is their
  echo; neither counts;
- **idle** — the process is alive and no turn is in progress: 15 s without output, or the harness
  ended a turn that was aborted, failed, too short to be `ready`, or that the silence window had
  already closed; that does not necessarily mean "waiting for input";
- **needs_input** — the harness waits for a human: a hook said so (Copilot's `permissionRequest`
  or a `notification` of type `permission_prompt` / `elicitation_dialog`; migration 22 adds the
  value to the `sessions` status check), or the program reported `state=blocked` over OSC 7501
  (a permission prompt, a question or a login);
- **ready** — the harness explicitly reported a completed turn (Claude `Stop`, Copilot `agentStop`,
  OSC 7501 `done`) and that turn lasted at least 3 s (`READY_MIN_TURN_MS`; migration 26 adds the
  value to the `sessions` status check). A session that never showed a turn, a cancelled or failed
  turn, and any silence that settles in `idle` never become `ready`, so a background task on its
  way cannot be called ready from silence alone. The silence window closes the tracked turn, so a
  report that arrives after it belongs to no observed turn and stays `idle`; a repeated
  completed-turn report keeps `ready`, while a later abort, failure or session end clears it. Once
  the user views that exact session for 2 seconds (`READY_ACK_DELAY_MS`) with its tab selected, the
  Terminal surface visible and the window focused and visible, the renderer calls
  `sessions.acknowledgeReady`; an unseen `ready` has no timeout and stays `ready`;
- **exited/failed** — the process ended.

`needs_input` is authoritative. The prompt is drawn in the PTY as well, so frames keep arriving after
it is set: PTY output neither clears it nor lets the idle timer turn it into `idle`. Only real user
input (`clearNeedsInput`, called on `write` and `writeTextAndSettle`) or a `userPromptSubmitted` /
`sessionStart` hook releases it back to `running`; `sessions.acknowledgeReady` never touches it.

`acknowledgeReady` is deliberately narrow: core checks the live runtime and only an exact `ready`
state becomes `idle`. A missing or stopping session, a turn that restarted in the meantime, or any
other status is left alone. The change emits a normal `session:status` event, produces no
`session:attention` and does not touch `updated_at`. A repeated acknowledgement is a no-op.

Program status (OSC 7501). Some harnesses report their own state to the terminal with the Program
Status Protocol: `ESC ] 7501 ; state=<state> : key=value ... (BEL | ESC \)` with `working`,
`blocked`, `done`, `idle` or `error`. Nest reads those reports from the PTY stream
(`packages/core/src/harness/programStatus.ts`), answers the detection query `OSC 7501 ; ?` as a
terminal that supports the protocol, and lets the reports drive the status of a session that has
reported at least once: `working` is `running` (the silence window no longer ends such a turn),
`blocked` is `needs_input` plus `session:attention`; `done` is a completed turn, so it becomes
`ready` when the turn lasted at least 3 s and `idle` otherwise, while `idle` and `error` are `idle`.
A `blocked` record outranks a `working` one, so a session with a blocked worker reads as waiting;
`done` outranks `rest` (`idle`/`error`). Until the first report, and after `state=clear`, the turn
rules above apply. pi reports only after
the detection answer, and Windows ConPTY drops an OSC written to the PTY input, so Nest starts pi
with `PI_PROGRAM_STATUS=1`; dsh-tui reports without detection.

Honesty beats beauty: a harness that sends neither hooks nor program status still shows `idle`
for a pending question, because nothing told Nest it is one.

### 8.3 Hooks

Nest runs its own loopback HTTP hook server (`startHookServer`,
`packages/core/src/harness/hookServer.ts`). It binds `127.0.0.1` on an ephemeral port before the core is
created, so a session auto-resumed at start already has an endpoint; a bind failure only costs
attention hooks and `NEST_DISABLE_HOOK_SERVER=1` skips the server. Every request carries the
per-process token in `x-nest-hook-token` (constant-time compare) and the session in
`x-nest-session-id`; the body is JSON, capped at 64 KiB, and the event name comes from the path
`/hook/<harnessId>/<event>`, the query string or the body. An unknown harness, token or an oversized
body is a 4xx the harness ignores; an event the server does not know is accepted and dropped. A normalized dispatch (`attention`, `busy`, `ready`,
`idle`, `clear_attention`) goes to `sessions.handleHookEvent`, which writes the status; `attention`
and `ready` also emit `session:attention` so the renderer can raise a toast and an unread badge.
`ready` is a completed turn and only turns a long-enough tracked turn into the `ready` status;
`idle` releases a turn without claiming completion.

Two CLIs are wired to it. Copilot reads hooks from a plugin directory, so Nest
materializes one in `<userData>/hooks/copilot` (`ensureCopilotHookPlugin`): `plugin.json` plus
`hooks/hooks.json` with one `type: http` hook per event — `sessionStart`, `userPromptSubmitted`,
`permissionRequest`, `notification`, `agentStop`, `sessionEnd` — a 2 s timeout and the two header values
passed as `$NEST_HOOK_TOKEN` / `$NEST_SESSION_ID` through `allowedEnvVars`. The CLI is spawned with
`--plugin-dir <dir>` (before the user's extra arguments) and `COPILOT_HOOK_ALLOW_LOCALHOST=1`;
`NEST_SESSION_ID` already comes with the session env. The plugin files are replaced atomically only when
their content changes, and a write failure logs a warning and launches the CLI without hooks instead of
blocking the tab.

Claude Code reads hooks from settings JSON, and `--settings <file>` loads a settings file for one
session whose hook lists merge with the user's own settings. Nest writes
`<userData>/hooks/claude/settings.json` (`ensureClaudeHookSettings`) with one `type: http` hook per
event — `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `Notification`, `Stop`,
`StopFailure`, `Interrupt` — and launches the CLI with `--settings <path>` and `NEST_HOOK_TOKEN` in
the environment. `PermissionRequest`, a `PreToolUse` of `AskUserQuestion` and a `Notification` of
type `permission_prompt`, `elicitation_dialog`, `elicitation_url_dialog` or `agent_needs_input`
become `needs_input`; `UserPromptSubmit`, `PostToolUse` and any other `PreToolUse` are `busy`;
`Stop` is `ready` (a completed turn), while `StopFailure` and `Interrupt` are `idle`: a failed or
interrupted turn is not a completed one. `SubagentStop` is deliberately not subscribed to.
The hooks need Claude Code 2.1.63 or later (HTTP hooks) and the folder's workspace trust; a
sandboxed session needs `127.0.0.1` in `sandbox.network.allowedDomains`.

The other harnesses are not wired: they rely on `BEL` / `OSC 9` / `OSC 777;notify` for attention, on
the 15-second silence that ends a turn (§8.2) and, where the CLI speaks it, on program status
(OSC 7501). A profile can therefore stay `supported` without ever reporting `needs_input`.

## 9. Persistence

### 9.1 Paths

| What          | Where                                                                                                                                                                                                                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DB            | `app.getPath('userData')/nest.db`                                                                                                                                                                                                                                                                                    |
| Worktrees     | `parentDir` (dialog) → `worktreeRoot` (settings) → `NEST_WORKTREES_ROOT` → `path.dirname(project.path)`, folder `<repo-dir>-<slug>` by default; centralized roots keep `<root>/<project>-<id8>/<folder>`. New roots apply to new tasks, old paths are not migrated, an unusable directory → `worktree_root_unusable` |
| Main checkout | the path of the project itself (no copy)                                                                                                                                                                                                                                                                             |
| Session logs  | `userData/sessions/<session-id>.log`                                                                                                                                                                                                                                                                                 |
| Snapshots     | `userData/sessions/<session-id>.snapshot`                                                                                                                                                                                                                                                                            |
| Settings      | the `settings` table in the database                                                                                                                                                                                                                                                                                 |

### 9.2 Schema

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE projects (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  path             TEXT NOT NULL UNIQUE,
  default_base_ref TEXT,
  setup_script     TEXT,
  sort_order       REAL NOT NULL DEFAULT 0,
  hidden           INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL
);

-- A composite root: the folder whose subdirectories were imported. Only the
-- folder is stored; membership is derived from projects.path, so the row never
-- drifts from the projects and deleting it touches no project or task.
CREATE TABLE project_roots (
  id         TEXT PRIMARY KEY,
  path       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE tasks (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  slug            TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'worktree'
                  CHECK (kind IN ('worktree', 'checkout')),
  branch          TEXT NOT NULL,
  workspace_path  TEXT NOT NULL,
  base_ref        TEXT,
  status          TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active', 'archived')),
  workflow_status TEXT NOT NULL DEFAULT 'in_progress'
                  CHECK (workflow_status IN ('todo', 'in_progress', 'in_review', 'done')),
  pinned          INTEGER NOT NULL DEFAULT 0,
  sort_order      REAL NOT NULL DEFAULT 0,
  notes           TEXT,
  setup_error     TEXT,
  unread          INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  archived_at     TEXT,
  UNIQUE(project_id, slug)
);

-- One main checkout per project. The slug '@main' is reserved.
CREATE UNIQUE INDEX one_checkout_per_project
  ON tasks(project_id) WHERE kind = 'checkout';

CREATE INDEX tasks_by_project_kind ON tasks(project_id, kind);

CREATE TABLE sessions (
  id                 TEXT PRIMARY KEY,
  task_id            TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  harness_id         TEXT NOT NULL,
  title              TEXT NOT NULL,
  status             TEXT NOT NULL,
  pid                INTEGER,
  started_at         INTEGER NOT NULL,
  ended_at           INTEGER,
  exit_code          INTEGER,
  scrollback_path    TEXT,
  harness_session_id TEXT,
  resume_mode        TEXT NOT NULL DEFAULT 'latest', -- exact / heuristic / latest
  last_activity_at   INTEGER
);

CREATE TABLE review_comments (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  file_path   TEXT NOT NULL,
  scope       TEXT NOT NULL DEFAULT 'line'
              CHECK (scope IN ('line', 'file')),
  side        TEXT NOT NULL CHECK (side IN ('old', 'new')),
  line        INTEGER NOT NULL,
  end_line    INTEGER,
  anchor_text TEXT,
  body        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open'
              CHECK (status IN ('open', 'sent', 'resolved')),
  session_id  TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  sent_at     INTEGER
);

CREATE INDEX review_comments_by_task
  ON review_comments(task_id, file_path, line);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Local token history: one row per parsed session file, and one row per file,
-- local day, model and workspace. Only aggregates are stored.
CREATE TABLE usage_files (
  path       TEXT PRIMARY KEY,
  source     TEXT NOT NULL,
  size       INTEGER NOT NULL,
  mtime_ms   REAL NOT NULL,
  parsed_at  TEXT NOT NULL
);

CREATE TABLE usage_daily (
  path                 TEXT NOT NULL REFERENCES usage_files(path) ON DELETE CASCADE,
  day                  TEXT NOT NULL,
  model                TEXT NOT NULL DEFAULT '',
  project              TEXT NOT NULL DEFAULT '',
  input_tokens         INTEGER NOT NULL,
  cached_input_tokens  INTEGER NOT NULL,
  cache_write_tokens   INTEGER NOT NULL,
  output_tokens        INTEGER NOT NULL,
  reasoning_tokens     INTEGER NOT NULL,
  PRIMARY KEY (path, day, model, project)
);

CREATE INDEX usage_daily_day ON usage_daily (day);

-- Observed quota history: one row per successful metered provider window per
-- sample. No account or credential data is stored here.
CREATE TABLE usage_quota_samples (
  id               INTEGER PRIMARY KEY,
  sampled_at       TEXT NOT NULL,
  day              TEXT NOT NULL,
  provider         TEXT NOT NULL,
  window_id        TEXT NOT NULL,
  label            TEXT NOT NULL,
  model            TEXT,
  unit             TEXT NOT NULL,
  used             REAL,
  remaining        REAL,
  "limit"          REAL,
  percent_remaining REAL,
  resets_at        TEXT
);

CREATE INDEX usage_quota_samples_day
  ON usage_quota_samples (day);

CREATE INDEX usage_quota_samples_window
  ON usage_quota_samples (provider, window_id, sampled_at);

-- Configured database servers. The password lives in `secret`, encrypted by the OS
-- (Electron safeStorage) and never written to logs, events or issue text.
CREATE TABLE db_connections (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('postgres', 'mysql', 'mssql')),
  host             TEXT NOT NULL,
  port             INTEGER NOT NULL,
  username         TEXT NOT NULL,
  default_database TEXT,
  ssl              INTEGER NOT NULL DEFAULT 0,
  allow_self_signed INTEGER NOT NULL DEFAULT 0,
  read_only        INTEGER NOT NULL DEFAULT 0,
  secret           TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

-- Last known database names per server: painted before any network answer.
CREATE TABLE db_databases (
  connection_id TEXT NOT NULL REFERENCES db_connections(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  is_default    INTEGER NOT NULL DEFAULT 0,
  fetched_at    TEXT NOT NULL,
  PRIMARY KEY (connection_id, name)
);
```

`slug = '@main'` is reserved for the main checkout; user tasks cannot use it. `workspace_path` is the
project path for a checkout and the worktree path for a worktree. `review_comments` are deleted in
cascade together with the task.

`settings` holds key/value pairs. Today the single key `app` stores the JSON `AppSettings`, validated by
`AppSettingsSchema` with defaults: new fields need no migration, and a broken string falls back to the
defaults.

Migrations: `PRAGMA user_version`, SQL files in `packages/core/src/db/migrations`. A database copy is
taken before a migration. Migration 27 (`usage_quota_history`) creates `usage_quota_samples` with the
`usage_quota_samples_day` and `usage_quota_samples_window` indexes; the table keeps 100 days of
observed quota samples. Migration 29 (`db_connections`) creates `db_connections` (the configured
servers, password encrypted) and `db_databases` (cached database names per server).

### 9.3 Recovery

- on start we read projects/tasks/sessions;
- the main checkout is restored as the project's singleton task, its `branch` is re-read from git;
- diff comments are restored from SQLite and re-anchored to file/line;
- sessions with the status `running`/`idle`/`needs_input`/`ready` are marked `exited` — in the MVP a
  PTY does not survive an app restart;
- the scrollback is restored from the snapshot/log;
- `harness_session_id` and `resume_mode` (`exact` / `heuristic` / `latest`) allow continuing exactly that
  conversation; without an id the latest fallback remains. Migration 7 downgrades previously saved
  `exact` ids to `heuristic` (they came from a directory listing, not from the process) and keeps one id
  per project.

### 9.4 Usage statistics and observed quota history

**Local token statistics.** The statistics dialog (`UsageStatsDialog`, opened from the popover footer
or the `Usage statistics` palette command) reads `usage.history` over local calendar days: `Today`,
7/30/60/90 days, this month and last month, with a source filter, In / Out / Cache / Total against the
previous period and a per-day chart. The **By day** table expands a day into its `day + source + model`
rows under the current source and model filters, with a model selector in the section header. Advanced
is collapsed by default and its **By project** query is enabled lazily only after Advanced is opened;
**Copy CSV**, **Copy model CSV** and **Copy quota CSV** export the daily, model and quota views.

**Observed quota history.** Migration 27 adds `usage_quota_samples` (§9.2) with no account or credential
columns. In the desktop app `usageQuotaPolling` starts `UsageQuotaHistoryService` after an 8-second
initial delay and then every 5 minutes while Nest runs, including while the window is hidden; the
status bar still polls while visible, and forced refreshes also record. `UsageService` calls `onSnapshot`
after every real refresh, never on a cache hit; the recorder stores one row per successful metered
window (`status: 'ok'`, not unlimited, with at least one of `used`, `remaining` or
`percentRemaining`). Recording is best effort and never breaks a usage read. Samples older than 100
days are deleted on record.

`usage.quotaHistory` takes a validated `{from, to}` day range and is read-only: it returns aggregated
daily `rows`, `recordingStartedAt` and `lastSampleAt`, and never samples or retries.

**Aggregation rules.** Samples are partitioned by `(provider, windowId, model, unit)`; units are never
combined. The first sample of a partition is a baseline with zero spend. Each measurement uses one
basis in preference order: `used`, `limit - remaining`, `100 - percentRemaining`, then balance-only
`remaining`. Only a positive delta on the same comparable basis counts as spend. A changed basis, a
changed derived limit, a negative or non-finite delta, or a missing comparable value adds no invented
spend and marks the later day row `partial`; a changed `resetsAt` or a gap over 15 minutes also marks
the later day `partial` (a valid positive delta in that interval still counts). The predecessor before
`from` is used to compute the first in-range sample's spend. Provider quota is never attributed to a
model unless the provider exposes a model-scoped window (`UsageWindow.model`); history cannot be
backfilled, is incomplete while Nest was not running, and rolling windows may undercount.

`usage.refresh` runs the local token index refresh (`refresh({ budgetMs: 1500, rediscover: true })`) and
a forced quota snapshot (`core.usage.getSnapshot({ force: true })`) in parallel and returns the token
refresh's `{ pending }`; a quota failure does not fail the token refresh.

## 10. Repository layout

```
nest/
├── apps/
│   └── desktop/
│       ├── src/main/
│       │   ├── index.ts
│       │   ├── ipc.ts
│       │   ├── windows.ts
│       │   └── notifications.ts
│       ├── src/preload/
│       │   └── index.ts
│       └── src/renderer/
│           ├── app.tsx
│           ├── layout/
│           ├── features/
│           │   ├── sidebar/
│           │   ├── terminal/
│           │   ├── git/
│           │   ├── diff/
│           │   ├── comments/
│           │   └── sessions/
│           └── lib/
├── packages/
│   ├── core/
│   │   └── src/
│   │       ├── db/
│   │       ├── projects/
│   │       ├── tasks/
│   │       ├── git/
│   │       ├── comments/
│   │       ├── sessions/
│   │       ├── harness/
│   │       ├── hosts/
│   │       └── rpc/
│   ├── shared/
│   │   └── src/
│   │       ├── schemas.ts
│   │       ├── rpc.ts
│   │       └── utils/
│   └── ui/
│       └── src/
├── docs/
├── package.json
├── pnpm-workspace.yaml
└── electron-builder.yml
```

## 11. Security

- `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`;
- the renderer has no access to `fs`, `child_process`, `ipcRenderer`;
- every IPC input is validated by zod;
- `nest:rpc` accepts a call only from the top frame of the Nest window whose URL matches the app URL
  (`main/boundaries.ts`); anything else is `untrusted_sender`. `setWindowOpenHandler` opens no windows,
  and `will-navigate`/`will-frame-navigate`/`will-redirect` to a foreign document are blocked;
- paths the core reads files from (comment anchors, `.env` copying) are resolved through `realpath` and
  checked physically rather than by string prefix: a symlink/junction pointing outside gives
  `path_outside_workspace` (`packages/core/src/paths.ts`);
- `files.reveal` hands `shell` only a path the core resolved inside the workspace; the renderer never
  names an absolute path;
- commands are launched only from the harness registry; the custom profile is added by the user;
- comment text is rendered as plain text, with no HTML/Markdown injection;
- CSP: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'`;
- external links only through `shell.openExternal` and only after a single allowlist (`http:`, `https:`,
  `mailto:`) in `main/boundaries.ts`; the same allowlist is used by the window-open handler;
- auto-update is HTTPS;
- we store no secrets; the env is inherited from the user and harness tokens are the harness's business;
- logs contain no env and no tokens.

## 12. Performance

- cold start under 1.5 s to an interactive UI; sessions load progressively;
- git status — debounce + worker, at most once per 300 ms;
- diff — row virtualization; highlighting only for files ≤ 4000 lines and ≤ 20000 lines per diff,
  grammars loaded on demand;
- xterm — `@xterm/addon-webgl` optionally, canvas fallback;
- lists are virtualized;
- SQLite — prepared statements, WAL, batched writes;
- watcher — ignore lists, debounce;
- memory: a limit of 8 mounted terminals, the rest are snapshots.

## 13. Testing

**Unit**

- the `git status --porcelain=v2` parser;
- the diff and numstat parsers;
- slug/branch generation;
- the session state machine;
- path validation;
- RPC schemas;
- comment formatting and the anchor file/side/line;
- `panelPhase`, the notification/unread policy, palette command ranking, update-feed eligibility
  (HTTPS or loopback HTTP).

**Integration**

- a temporary git repository: create worktree → status → diff → commit → delete;
- a PTY echo test (`node -e "process.stdout.write('ok')"`);
- SQLite migrations from scratch and from the previous version;
- watcher: a file change → an event;
- comments CRUD, cascade delete together with the task, sending into FakeHarness.

**E2E (Playwright + Electron)**

- add a project;
- open the main checkout, start a session, see the diff;
- create a worktree task;
- launch `FakeHarness`, see the output;
- change a file, see the diff;
- a large diff: only the row window is in the DOM, highlighting appears, scrolling to the end works;
- leave a comment on a line, send it to `FakeHarness`, see the prompt;
- commit;
- switch tasks, come back, see the scrollback;
- close the app, open it again, see the task and the scrollback but not a live process;
- harness settings: disable a profile, save, make sure it is hidden from the launch list but resume
  still works;
- notifications: a session finishing without focus gives unread and a system toast (toasts are disabled
  in e2e, unread and the click are checked);
- the palette: search, arrows, launching a harness and switching a panel;
- panel errors: a hidden `.git` → inline `ErrorState`, retry after recovery;
- the packaged app: a generic feed with `latest.yml` → `Nest is up to date`; an insecure HTTP feed is
  rejected.

**Harness compatibility**

- `FakeHarness` — a small Node script that prints ANSI, waits for input and exits with code 0/1. It is
  used in e2e instead of real agents.
- A smoke test per profile: the command is found, the PTY starts, the first output arrives, the process
  exits.
- [CC]: a basic smoke test through `FakeHarness` + a check of the `claude` command; a real launch is
  verified by colleagues after the MVP. We record the CLI version it was verified on separately.
- The matrix in [`docs/harness-compat.md`](harness-compat.md): profile, version, launch, resume, hooks,
  who tested it.

**Manual matrix**

- Windows 11 (ConPTY), macOS arm64, Ubuntu;
- PowerShell, cmd, bash, zsh;
- paths with spaces and Cyrillic;
- long paths;
- 10 parallel sessions;
- a repository with 10k files;
- the main checkout: dirty, branch switched outside, detached HEAD.

## 14. Build and delivery

Windows-first:

- **Windows 11** — the primary target: NSIS x64 (arm64 later), the blocking CI and the manual matrix;
- **macOS** — a secondary target: dmg universal, notarization;
- **Linux** — best effort: AppImage + deb, without a blocking CI in the MVP.

- `electron-builder` for all platforms;
- `node-pty` is a native module; prebuilds for Electron win32-x64 already ship in the package,
  `@electron/rebuild` is needed only on an ABI/architecture change, hence `npmRebuild: false` in the
  config and no Visual Studio on the build machine;
- `node:sqlite` is built into Node 24, there is no separate native build;
- `pnpm dist` builds the NSIS x64 installer and `latest.yml`; `apps/desktop/e2e/packaged.spec.ts` checks
  the packaged and installed build (asar, unpacked `node-pty`, the `fake-harness.mjs` resource, PTY,
  database);
- CI: Windows is mandatory; `.github/workflows/ci.yml` runs the checks on push/PR,
  `.github/workflows/release.yml` builds the installer on a `v*` tag (or a manual run with that tag) and
  creates a draft GitHub Release;
- auto-update: `electron-updater` + generic feed (see below);
- crash reporting is opt-in, local logs by default.

### 14.1 Auto-update

Updates work only in a packaged build (`app.isPackaged`), in dev and e2e they are disabled
(`NEST_DISABLE_UPDATES=1` forces them off). The source is a static directory with `latest.yml` and the
installer (generic provider); the URL is set in Settings → Updates and stored in
`app_settings.updateFeedUrl` (an empty value means the built-in GitHub Releases feed); `NEST_UPDATE_URL`
overrides the setting for experiments. The `app_settings.updatesEnabled` switch (default `true`) stops
checks entirely: the status becomes `disabled`, the current run goes stale and the artifact is dropped.
A public feed must be HTTPS — an update executes the downloaded installer; HTTP is allowed only for
loopback during a local check.

- main: `UpdateService` in `apps/desktop/src/main/updates.ts`; the first check 20 s after start, then
  every 6 hours; `autoDownload = true`, `autoInstallOnAppQuit = false` — only `updates.install` launches
  the installer, so that an artifact from a previous feed does not fire on exit;
- contract: `updates.status` / `updates.check` / `updates.install` and the `updates:status` event; the
  renderer shows the status in Settings and an "Update ready" badge in the status bar;
- `updates.install` publishes `installing` before it launches anything and starts the NSIS installer
  only after a short delay, so the renderer can paint its own indicator while the old process quits:
  `UpdateInstallOverlay` covers the window with an indeterminate bar, takes pointer input and makes the
  keyboard shortcuts ignored while it is up, so nothing can start a session or change a task behind it.
  The installer is launched non-silently (`quitAndInstall(false, true)`): the NSIS progress page shows the
  real percentage while files are copied, and for an update `build/installer.nsh` skips the installation
  mode, directory and finish pages that would otherwise wait for clicks — it reuses the existing install
  mode (elevating for a per-machine install), relaunches Nest and exits. The status bar and Settings say
  "Installing" and a second `updates.install` is refused. While the state is `installing` no new check
  starts and a feed or switch change no longer resets the status or drops the installer;
- the installer is launched only after the app has released everything it holds (PTY sessions, database,
  watches). `electron-updater` starts the installer first and quits the app afterwards, and the NSIS
  template kills a `Nest.exe` that is still running about a second after the installer started, so the
  old order could kill Nest in the middle of its shutdown. The release is one shared run
  (`release.ts`): Quit and the updater wait for the same run, and an install whose release fails or
  does not finish inside `RELEASE_TIMEOUT_MS` is refused with `update_install_failed`, keeps the
  artifact and never starts the installer;
- the status, the check, the download and the downloaded artifact are bound to the feed URL that
  produced them. Changing the URL interrupts the download (CancellationToken) or marks the current run
  stale, drops its event subscriptions, clears the artifact and publishes `idle`; the new check starts
  when the updater is free (events and the result of a stale run are ignored). `updates.install`
  requires an artifact of the current feed, a file on disk and no active run, otherwise
  `update_not_ready`;
- saving a new feed URL or flipping the switch makes `settings.update` call `UpdateService.applySettings()`
  and start a check immediately without waiting for the timer;
- after `electron-builder`, `pnpm dist` calls `scripts/make-latest-yml.mjs`, which computes the sha512/size
  of the installer and writes `latest.yml`; the `.blockmap` is produced by electron-builder for
  differential updates;
- `quitAndInstall` restarts Nest and thereby ends the PTY sessions — that is expected when installing an
  update.

## 15. Long box: daemon and remote

The MVP has neither a daemon nor remote. There is no "agent on another machine" scenario, so we do not
design a UI for it and do not build `SshHost`.

We only keep a thin boundary so that processes are not smeared across the UI:

```ts
export interface HostAdapter {
  id: string;
  exec(cmd: string, args: string[], opts?: ExecOptions): Promise<ExecResult>;
  spawnPty(opts: PtyOptions): PtyHandle;
  readFile(path: string): Promise<string>;
  watch(paths: string[], cb: (event: WatchEvent) => void): Disposable;
}
```

Only `LocalHost` exists today. If it is ever needed:

- `nestd` — the same core in a separate process, sessions survive the window closing;
- transport: named pipe (Windows) / Unix socket (macOS/Linux);
- remote/SSH/mobile is a separate project, not "one more button".

**Tauri 2** stays a separate future experiment, not part of the MVP. If an installer under 30 MB is
needed, we do a spike: a Tauri shell + `portable-pty` + xterm, compared with Electron on size, memory,
input latency and Windows edge cases. Important: it is not a free shell replacement — the Node core
would have to be rewritten in Rust or run as a sidecar.

## 16. Alternatives considered

| Option             | Pros                                    | Cons                                        | Decision                                         |
| ------------------ | --------------------------------------- | ------------------------------------------- | ------------------------------------------------ |
| Electron + React   | mature PTY/xterm, TS, development speed | size, memory                                | **chosen**                                       |
| Tauri 2 + Rust     | small binary, memory                    | more Rust code, PTY/git edge cases          | future experiment, a separate spike; not the MVP |
| Web + local server | remote out of the box                   | file/PTY access, desktop integration        | long box, remote is not planned                  |
| VS Code extension  | cheap UI                                | someone else's layout limits                | no                                               |
| Forking Orca       | a fast start                            | we inherit the complexity we want to remove | no                                               |

## 17. The main risk

Not architectural but product: **drifting into Orca**. Every new feature has to pass the filter:

> Can this be done with a command in the terminal or with git? If yes, we do not add a button.

If the filter stops working, Nest loses its point.
