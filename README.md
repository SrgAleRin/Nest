# Nest

[![CI](https://github.com/SrgAleRin/Nest/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/SrgAleRin/Nest/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**English** · [Русский](README.ru.md)

Nest is a desktop app for working with CLI agents in parallel: Claude Code, Codex, DeepSeek Harness, OpenCode, pi, GitHub Copilot CLI, ZCode, Qwen Code and any other command.

One git repository, several isolated tasks, each with its own agent terminal, git panel and diff with comments. Tasks do not get in each other's way: Nest creates a separate `git worktree` and branch for each of them, and the main working copy stays untouched.

## Features

- **Projects and tasks.** Add a git repository once. For risky changes create a task — Nest prepares a worktree and a `nest/<name>` branch.
- **Folders of repositories.** Add a folder and Nest finds every repository inside it, asks which ones to import, and keeps the tree in the sidebar. A folder is only a grouping: removing it leaves projects, tasks and files alone.
- **A real terminal.** A full PTY with xterm: TUI agents, colours, interactive input, search over the output and several tabs.
- **Several agents at once.** A task can host several sessions, such as Claude Code and Codex in parallel.
- **Sessions and history.** Resume supported conversations in the same tab, or open a conversation from **Sessions → Harness history**. Copy recent messages to continue the work in another CLI.
- **Git and files.** Stage, commit and push in **Source Control**, open the diff or graph in the centre, and browse the working tree or a branch in **Files**. File previews are read-only and support Git blame.
- **Branches.** The **Branches** subview lists local and remote branches as a tree or a flat list, filtered and sorted, with checkout, rebase, merge, cherry-pick, delete and compare. A rebase, merge or cherry-pick that stopped on conflicts shows a banner with what blocks it.
- **Conflicts.** Conflicted files are resolved in the centre, or delegated to an agent that edits them on disk.
- **Database.** The **Database** tab opens in the centre for PostgreSQL, MySQL/MariaDB and Microsoft SQL Server: a schema sidebar with servers, databases and tables, a free-form SQL editor with syntax highlighting and formatting, and a result grid that copies as TSV, CSV or JSON.
- **Comments for the agent.** Select a range of lines in the diff, write a note and send it to the active session — the agent receives it in the terminal.
- **Selection actions.** Select text in a terminal or a diff and paste it into an agent's input, send it to another agent of the task, or ask an agent about it (`Ctrl+Shift+A`).
- **Usage.** Status bar pills show the remaining Codex, Copilot and Claude quota, read from the CLIs installed on the machine.
- **Notifications.** A system toast when a session finishes, and unread badges on projects, tabs and the session list.
- **Command palette.** `Ctrl+Shift+P` — jump to a task, launch an agent, switch panels, open settings and run git actions.
- **Closing the window** quits Nest and ends the terminals; sessions that were live resume on the next start through harness resume.

## Installation

**Windows 10 and 11 x64** are supported.

1. Download `Nest-Setup-<version>.exe` from the [Releases](https://github.com/SrgAleRin/Nest/releases) page.
2. Run the installer. Administrator rights are not required: Nest installs into the user profile.
3. The installer creates Start menu and desktop shortcuts.

Nest needs **Git for Windows** on `PATH`, but not Node.js. Install CLI agents separately or use the built-in **Terminal** profile without an agent.

> If Windows shows a SmartScreen warning, check that the file came from the Releases page of this repository and choose **More info → Run anyway**.

## First run

1. Click **Add project** and pick the root of a git repository. Nest registers the existing checkout without copying it.
2. Click **New task** to get an isolated worktree, or pick the main checkout if you want to work in it directly.
3. In the terminal panel click **+**: the plus opens a new tab (by default it asks for a profile, a specific one can be set in **Settings → Harnesses → New tab**), the arrow next to it always shows the list. The list has **Terminal** — a plain shell in the task workspace — and the installed agents. If the command you need is missing, install it and check **Settings**: Nest looks for agents on `PATH`.
4. Open **Files**, **Source Control** or **Sessions** on the right. File previews, **Diff** and **Graph** open in the centre.

## Supported agents

Nest does not embed agents — it runs an installed CLI in the terminal and remembers the conversation id for resume.

| Agent | Command | Conversation resume |
| --- | --- | --- |
| Claude Code | `claude` | yes, by session id |
| Codex | `codex` | yes, by session id |
| DeepSeek Harness | `dsh` | last conversation with a configured TUI profile |
| OpenCode | `opencode` | yes, by session id |
| pi | `pi` | yes, by session id |
| GitHub Copilot CLI | `copilot` | yes, by session id |
| ZCode | `zcode` | yes, by session id |
| Qwen Code | `qwen` | yes, by session id |
| Terminal | **Shell command** in Settings, or auto-detected | no resume |
| Custom command | any | no resume |

If an agent does not show up, check that the command is available in `where <command>` and reopen **Settings**. Details on flags and compatibility are in [docs/harness-compat.md](docs/harness-compat.md).

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| `Ctrl+Shift+P` | command palette |
| `Ctrl+N` / `Ctrl+W` | new task / close tab |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | next / previous tab |
| ``Ctrl+` `` | focus the terminal |
| `Ctrl+Shift+B` | show or hide the left panel |
| `F6` / `Shift+F6` | move the focus to the next / previous column (left panel, centre, right panel) |
| `←` `→` `Home` `End` on a tab strip | switch the right panel section, the session tab or the centre tool tab |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | copy / paste in the terminal |
| `Ctrl+F` | search over the terminal output |
| `Ctrl+Shift+A` | ask an agent about the terminal selection |
| `Ctrl+Enter` | add a comment in the diff composer, or commit from the message box |
| `Ctrl+1`–`Ctrl+9` | switch centre tabs by number |
| `Alt+↑` / `Alt+↓` | move the focused workspace card up or down in the left panel |
| `Ctrl`+click | open a `path:line` reference printed in the terminal at that line |

`Ctrl+C` in the terminal stays the interrupt signal; it copies the selection only when there is one. `Ctrl+N`, `Ctrl+W` and `Ctrl+B` are left to the shell while the focus is inside a terminal. Every keyboard control, per panel and per dialog, is in [docs/keyboard.md](docs/keyboard.md).

## How it works

```text
Project (git repository)
├── Main checkout
│   └── Agent session
└── Task (worktree + branch nest/…)
    ├── Agent session
    └── Another session for the same task
```

- **Project** — a registered git repository.
- **Folder** — a saved grouping of repositories that sit under one directory. It owns no project, task or file.
- **Main checkout** — the repository itself, without a worktree. One per project.
- **Task** — a separate worktree and branch. Agent changes do not reach the main checkout until you merge them.
- **Session** — a running CLI agent in a PTY. A task or the main checkout can have several sessions.
- **Comment** — a local note on a line or a range of lines in the diff. It can be sent to the active session.

## Settings

The gear in the top right corner opens **Settings**:

- **Appearance** — interface theme, density, installed font or custom stack, accent colour, and the installed theme packs.
- **Terminal** — installed font or custom stack, size and line height, colour scheme with per-colour overrides, cursor, scrollback, the shell command for the default **Terminal** profile, and any number of **Custom shells** (name, command, arguments) that join the start pickers.
- **Diff** — diff font, size, line height and change contrast.
- **Harnesses** — what the `+` button does (ask every time or launch the selected profile straight away), which profiles to show in the launch list, extra launch arguments and environment variables for each built-in profile (`KEY=value` per line, `KEY=""` sets it to an empty string, and `KEY=` removes a variable for that harness only — except `TERM`, `NEST`, `NEST_TASK_ID`, `NEST_SESSION_ID`, `NEST_HARNESS` and, on Windows, `NEST_LAUNCH`, which Nest writes itself; `ELECTRON_RUN_AS_NODE` is always removed; a **Custom shells** entry has no Environment field), and your own **Custom command** with its own arguments and environment for an agent Nest does not know. On Windows, `cmd.exe`, `pwsh` and `powershell.exe` found on `PATH` are offered as separate terminals. A disabled agent does not disappear from saved sessions and can still be resumed.
- **Workspace** — default worktree location and optional `.env` copying.
- **Extensions** — install theme packs and sandboxed plugins from a local folder, approve their
  permissions, enable, disable and remove them. A theme pack only sets colours; a plugin draws its
  panels, status bar items and commands through the host and never gets the app's window.
- **Updates & About** — the generic-feed URL for auto-updates, a manual check and the app version.
- **Logs** — diagnostic file logging, off by default. The switch, the folder the files go to (empty
  means `logs` inside the Nest data folder), the size of one file, how many files to keep, and
  whether every git command is logged. Nothing is written until it is switched on.

## Updates

Nest checks for updates automatically through GitHub Releases. The built-in feed URL is:

```text
https://github.com/SrgAleRin/Nest/releases/latest/download/
```

It can be overridden in **Settings → Updates** if you run your own update server.

In packaged builds, checks run 20 seconds after start and then every 6 hours unless disabled in **Settings → Updates**. Updates download automatically, but are installed only when you choose **Install and restart**. The installer shows a progress bar while it copies the new files, and Nest restarts by itself when it is done.

## Data and privacy

Nest keeps projects, tasks, settings, comments and terminal scrollback locally:

```text
%APPDATA%\Nest\nest.db
```

- No accounts, no cloud sync, no telemetry.
- Uninstalling the app does not delete `%APPDATA%\Nest`: history and settings stay. Delete the directory by hand if you want a clean start.
- Agents are separate programs and handle your input under their own policies. See [Privacy](docs/privacy.md) for what Nest stores and sends.

## Troubleshooting

**The agent is not found.** Make sure the command is on `PATH` (`where claude`), then reopen **Settings**. For a non-standard location use **Custom command**.

**`git` is not found.** Install Git for Windows and restart Nest. Without git a project cannot be added and a worktree cannot be created.

**The session did not resume.** Not every CLI supports resume. Finished sessions have a **Resume** button; if the CLI can continue the last conversation Nest uses it, otherwise start a new session.

**Updates are not checked.** Make sure checks are enabled and any custom URL is correct in **Settings → Updates**. Development builds do not check for updates.

## Development

You need Node.js 24, pnpm 12.18 and Git.

```powershell
pnpm install
pnpm dev
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm check:language
pnpm test:e2e    # packages the app first, so the packaged specs never run a stale binary
pnpm test:e2e:dev # build only, then playwright; a packaged spec skips itself unless release/win-unpacked is newer than the sources
pnpm dist        # NSIS installer and latest.yml
```

See the [documentation index](docs/README.md) for architecture, releases, roadmap and contributor guidance.

## License

[MIT](LICENSE) © 2026 Serge Baburin.
