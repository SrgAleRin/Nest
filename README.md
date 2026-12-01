# Nest

[![CI](https://github.com/SrgAleRin/Nest/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/SrgAleRin/Nest/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**English** · [Русский](README.ru.md)

Nest is a desktop app for working with CLI agents in parallel: [CC], Codex, [DSH], OpenCode, pi, GitHub Copilot CLI, ZCode, Qwen Code and any other command.

One git repository, several isolated tasks, each with its own agent terminal, git panel and diff with comments. Tasks do not get in each other's way: Nest creates a separate `git worktree` and branch for each of them, and the main working copy stays untouched.

## Features

- **Projects and tasks.** Add a git repository once. For risky changes create a task — Nest prepares a worktree and a `nest/<name>` branch.
- **A real terminal.** A full PTY with xterm: TUI agents, colours, interactive input, search over the output and several tabs.
- **Several agents at once.** A task can host several sessions — [CC] and Codex in parallel, for example.
- **Session resume.** Close the window — Nest stays in the tray and the agents keep working. After a full quit, live sessions resume in the same tabs; finished ones can be continued with the **Resume** button.
- **Git and diff.** Status, staging files, commit and push; a large diff with syntax highlighting and line comments opens fast.
- **Comments for the agent.** Select a range of lines in the diff, write a note and send it to the active session — the agent receives it in the terminal.
- **Notifications.** A system toast when a session finishes, and unread badges on projects, tabs and the session list.
- **Command palette.** `Ctrl+Shift+P` — jump to a task, launch an agent, switch panels, open settings and run git actions.
- **Tray.** Closing the window does not kill the terminals. A full exit is **Quit Nest** in the tray menu.
- **Settings.** Turn agent profiles on and off, set a custom command and the update feed URL.

## Installation

**Windows 10 and 11 x64** are supported.

1. Download `Nest-Setup-<version>.exe` from the [Releases](https://github.com/SrgAleRin/Nest/releases) page.
2. Run the installer. Administrator rights are not required: Nest installs into the user profile.
3. The installer creates Start menu and desktop shortcuts.

Nest itself does not need Node.js. It does need:

- **Git for Windows** — `git` must be on `PATH`;
- at least one installed CLI agent. For example `claude`, `codex`, `opencode` or `copilot`. Agents are installed separately and may need Node.js themselves.

> If Windows shows a SmartScreen warning, check that the file came from the Releases page of this repository and choose **More info → Run anyway**.

## First run

1. Click **Add project** and pick the root of a git repository. Nest creates the main checkout and shows it in the tree.
2. Click **New task** to get an isolated worktree, or pick the main checkout if you want to work in it directly.
3. In the terminal panel click **+**: the plus opens a new tab (by default it asks for a profile, a specific one can be set in **Settings → New tab**), the arrow next to it always shows the list. The list has **Terminal** — a plain shell in the task workspace — and the installed agents. If the command you need is missing, install it and check **Settings**: Nest looks for agents on `PATH`.
4. Work as usual. **Git**, **Diff** and **Sessions** open on the right.

Closing the window hides Nest in the tray. To stop the app and all PTY processes, choose **Quit Nest** in the tray menu.

## Supported agents

Nest does not embed agents — it runs an installed CLI in the terminal and remembers the conversation id for resume.

| Agent | Command | Conversation resume |
| --- | --- | --- |
| [CC] | `claude` | yes, by session id |
| Codex | `codex` | yes, by session id |
| [DSH] | `dsh` | not yet |
| OpenCode | `opencode` | yes, by session id |
| pi | `pi` | yes, by session id |
| GitHub Copilot CLI | `copilot` | yes, by session id |
| ZCode | `zcode` | yes, by session id |
| Qwen Code | `qwen` | yes, by session id |
| Terminal | `$NEST_SHELL` / Settings / `pwsh` / `$SHELL` | no resume |
| Custom command | any | no resume |

If an agent does not show up, check that the command is available in `where <command>` and reopen **Settings**. Details on flags and compatibility are in [docs/harness-compat.md](docs/harness-compat.md).

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| `Ctrl+Shift+P` | command palette |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | copy / paste in the terminal |
| `Ctrl+F` | search over the terminal output |
| `Ctrl+Enter` | send a diff comment |

`Ctrl+C` in the terminal stays the interrupt signal; it copies the selection only when there is one.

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
- **Main checkout** — the repository itself, without a worktree. One per project.
- **Task** — a separate worktree and branch. Agent changes do not reach the main checkout until you merge them.
- **Session** — a running CLI agent in a PTY. A task or the main checkout can have several sessions.
- **Comment** — a local note on a line or a range of lines in the diff. It can be sent to the active session.

## Settings

The gear in the top right corner opens **Settings**:

- **Terminal** — font, size and line height, colour scheme, cursor, scrollback and the shell command for the Terminal profile.
- **Harnesses** — which profiles to show in the launch list and extra launch arguments for each. A disabled agent does not disappear from saved sessions and can still be resumed.
- **New tab** — what the `+` button does: ask every time or launch the selected profile straight away.
- **Custom command** — your own command or a full path to an executable, plus its arguments. It runs in the task working directory.
- **Updates** — the generic-feed URL for auto-updates and a manual check.

## Updates

Nest checks for updates automatically through GitHub Releases. The built-in feed URL is:

```text
https://github.com/SrgAleRin/Nest/releases/latest/download/
```

It can be overridden in **Settings → Updates** if you run your own update server.

The check runs 20 seconds after start and then every 6 hours. The update is downloaded automatically; you can install it with **Install and restart** or on the next exit.

## Data and privacy

Nest keeps projects, tasks, settings, comments and terminal scrollback locally:

```text
%APPDATA%\Nest\nest.db
```

- No accounts, no cloud sync, no telemetry.
- Uninstalling the app does not delete `%APPDATA%\Nest`: history and settings stay. Delete the directory by hand if you want a clean start.
- Agents are separate programs. Everything you send to [CC], Codex, OpenCode and other CLIs goes to their own services under their own rules.

## Troubleshooting

**SmartScreen warns.** Check that you downloaded Nest from the Releases page of this repository and choose **More info → Run anyway**.

**The agent is not found.** Make sure the command is on `PATH` (`where claude`), then reopen **Settings**. For a non-standard location use **Custom command**.

**`git` is not found.** Install Git for Windows and restart Nest. Without git a project cannot be added and a worktree cannot be created.

**The window closed but the process is still there.** That is intended: Nest lives in the tray so that agents are not killed. A full exit is **Quit Nest**.

**The session did not resume.** Not every CLI supports resume. Finished sessions have a **Resume** button; if the CLI can continue the last conversation Nest uses it, otherwise start a new session.

**Updates are not checked.** Make sure **Settings → Updates** does not hold a wrong URL. Auto-update is disabled in a dev build.

## Development

You need Node.js 24, pnpm 12.18 and Git.

```powershell
pnpm install
pnpm dev
pnpm typecheck
pnpm lint
pnpm test
pnpm test:e2e
pnpm dist        # NSIS installer and latest.yml
```

Architecture, contracts and decisions are in [docs/architecture.md](docs/architecture.md). Build and publishing are in [docs/release.md](docs/release.md). The plan and known limitations are in [docs/roadmap.md](docs/roadmap.md). The language rules are in [docs/language-policy.md](docs/language-policy.md).

## License

[MIT](LICENSE) © 2026 Serge Baburin.
