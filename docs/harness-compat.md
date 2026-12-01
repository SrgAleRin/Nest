# Harness compatibility

Nest launches a harness as a plain CLI in a PTY. The basic scenario therefore needs no per-agent
integration. The specific parts — resume, hooks, an exact `needs_input` status — are done according to
what each CLI supports.

## Statuses

- **tested** — the author ran it manually and the scenario works.
- **supported** — the profile exists and a basic PTY launch should work; no manual test has been done.
- **generic** — launched as an arbitrary command, without an adapter.
- **planned** — the profile is planned but not in the MVP.

## MVP matrix

| Harness | id | Command | Launch | Resume | Hooks / status | Test |
|---|---|---|---|---|---|---|
| [CC] | `claude` | `claude` | PTY | `claude --resume <id>` / `claude --continue` | best effort per the docs | supported; a real smoke test after the MVP, colleagues |
| Codex | `codex` | `codex` | PTY | `codex resume <id>` / `codex resume --last` | `notify` | tested |
| [DSH] | `dsh` | `dsh --profile <tui>` | PTY | `dsh --profile <tui> --continue` / `dsh --profile <tui> --resume <session>` | generic | tested |
| OpenCode | `opencode` | `opencode` | PTY | `opencode --session <id>` / `opencode --continue` | generic | tested: exact resume verified manually |
| pi | `pi` | `pi` | PTY | `pi --session <id>` / `pi --continue` | generic | supported |
| GitHub Copilot CLI | `copilot` | `copilot` | PTY | `copilot --resume <id>` / `copilot --continue` | generic | supported |
| ZCode | `zcode` | `zcode` | PTY | `zcode --resume <id>` / `zcode --continue` | generic | supported |
| Qwen Code | `qwen` | `qwen` | PTY | `qwen --resume <id>` / `qwen --continue` | generic | supported |
| Blank terminal | `shell` | `$NEST_SHELL` / `pwsh` / `$SHELL` | PTY | — | — | tested |
| Custom | `custom` | any | PTY | — | — | generic |

`fake` is a service profile for e2e and development; it is hidden from the regular lists and appears
only when `NEST_FAKE_SESSION_DIR` or `NEST_ENABLE_FAKE_HARNESS=1` is set. Through `get()` it stays
available to saved sessions and tests.

`dsh` is a launcher only: without `--profile <name>` it exits with
`error: --profile <name> is required`. The registry reads the profile name from disk
(`$DSH_HOME/profiles`, `~/.dsh/profiles` by default): first `tui`, then any profile that loads the TUI
bundle (`@deepseek-harness-tui/dsh-tui`; in some releases the profile is called `dsh-tui`). Without
profiles the profile stays empty and the launcher prints its own error. Launcher flags always come
first, arguments from Settings after them.

For `shell` the command is resolved as follows: `NEST_SHELL` if set; on Windows `pwsh` when it is on
`PATH`, otherwise `powershell.exe`, otherwise `ComSpec`/`cmd.exe`; on other platforms `$SHELL` or
`bash`.

## Multi-line input (review notes and pastes)

Nest writes a multi-line block into the PTY itself; it never passes free text to a shell. The mode lives
in the registry (`HarnessRegistry.inputMode`, `packages/core/src/harness/paste.ts`):

| Mode | Profiles | What is written |
|---|---|---|
| `bracketed-paste` | `claude`, `codex`, `opencode`, `pi`, `copilot`, `zcode`, `qwen`, `fake` | `ESC[200~` + text (line breaks as `\n`) + `ESC[201~` + one `\r` |
| `line` | `shell`, `dsh`, `custom` | no escape sequences: every non-empty line + `\r`, so each is sent separately |

Why: agent TUIs enable bracketed paste and treat the whole block as one input — a single `Enter` sends
the note as a whole. `shell` (especially `cmd.exe`), `dsh` and an arbitrary `custom` command do not
confirm that mode: a literal `ESC[200~` would land in the transcript, so they get the text without
escape sequences. A profile that is not registered gets `bracketed-paste` — the common case does not
regress.

Verification: `packages/core/test/paste.test.ts` pins the exact bytes for both modes and the mode choice
by `harnessId`; a smoke test of the real CLIs (steps 1–7 of the protocol below) is still after the MVP.

## Conversation history

The right panel **Sessions → Harness history** shows up to 50 recent conversations of every supported
installed CLI for the selected working directory. That is the CLI's own history: conversations started
outside Nest or after a tab was closed appear there too. **Open conversation** opens the selected
conversation by ID, reusing its tab if one already exists. Nest's own tabs stay in **Terminal tabs**.

History is supported for [CC], Codex, Copilot, OpenCode, pi and Qwen Code. If text can be read from a
conversation, **Continue in… → Copy context & open** can open another CLI and paste the recent user and
assistant messages from the clipboard. Nest does not send them automatically. It is a new conversation:
the ID, the tool state and attachments are not carried over.

## Resume in Nest

A finished session continues **in the same tab and the same database row**; no new session is created:

1. closing the window does not end the session: Nest stays in the tray and the PTY keeps running;
2. if a session was alive at a **full quit**, it **resumes automatically** on the next start;
3. other finished sessions get a **Resume exact**, **Resume unverified** (a heuristic id) or
   **Resume latest** button;
4. if a confirmed `harness_session_id` is saved (or the user pressed the button for a heuristic one), the
   profile's exact command runs (`--session <id>`, `resume <id>`, `--resume <id>`);
5. if the id has not been found yet, the `--continue` / `resume --last` fallback is used;
6. the marker `── resume <harness> ──` is added to the scrollback, followed by the output of the
   continued session;
7. the `session id`, the title and the tab position are preserved;
8. if the harness cannot resume, only **New session** remains.

`NEST_AUTO_RESUME=0` disables auto-start.

### How the conversation id is determined

After a session starts, Nest runs the discovery adapter: OpenCode through
`opencode session list --format json`, Codex/pi/Claude from fresh JSONL in the CLI home directory, Qwen
from `~/.qwen/projects/<sanitized-cwd>/chats/*.jsonl` (`QWEN_HOME` and `QWEN_RUNTIME_DIR` are honoured),
Copilot from `~/.copilot/session-state/<id>/events.jsonl`. The adapter collects every conversation of
that `cwd` that falls into the time window, and the ownership decision is made separately.

With Copilot the conversation (`events.jsonl`) appears only with the first turn, while `workspace.yaml`
exists at start. So only a session with `events.jsonl` is a candidate: Copilot refuses to continue a
session without a conversation (`No session, task, or name matched`), and binding such an id produced a
Resume that failed every time. The creation time comes from `created_at` in `workspace.yaml`, so an old
conversation continued in another tab is not bound as `exact`.

Selection rules:

- `exact` — only if the launched process printed the id itself, or it is the single conversation created
  after the start and there is no second tab of the same harness on that `cwd`;
- `heuristic` — a conversation the CLI continued through `--continue`; the id is visible in the UI but
  marked unverified and is **never** applied on auto-start — only on an explicit click;
- no id is written at all (`latest` stays) if there are several candidates on the `cwd`, if the
  conversation existed before the tab started, or if the id is already bound to another session of the
  project.

The claim check runs in the same `UPDATE` as the id write and again on resume: one id cannot belong to
two tabs of a project.

The search repeats with backoff and also after input in the terminal: most CLIs create a conversation
only after the first prompt. A `heuristic` id can later be promoted to `exact` if the process prints it
itself.

Limitations:

- discovery is best effort; with a delayed conversation creation or a silent CLI the id may not be found;
- for `dsh` discovery is not wired, so no exact id appears and only latest (`--continue`) is available;
  the exact command is already in the registry in case an id is supplied manually;
- the Claude adapter is written against the `~/.claude/projects` format but has not been verified
  manually;
- automatic resume does not run `--continue` if another tab of the same harness sits on the same `cwd`,
  and never substitutes a `heuristic` id;
- if a normal exact resume fails within the first 20 seconds, Nest clears the id and offers
  `Resume latest`; when opening from history by a specific ID the fallback to the last conversation is
  not used.

> Important: "supported" does not mean "verified on every version". The CLI version is recorded in the
> smoke test report.

## [CC] without author access

[CC] does not block the MVP because:

1. the basic launch is a plain PTY (`claude`), with no API and no chat parsing;
2. the profile can be verified through `FakeHarness` and by any user with an account;
3. resume/hooks are optional improvements that do not affect the launch or the terminal.

The verification plan:

- e2e today: `FakeHarness` with ANSI, input and an exit code;
- a real smoke test — **after the MVP**, by colleagues with Claude access;
- the CLI version and the `--resume` behaviour are recorded in this table;
- if the hooks do not fire, the session stays `running`/`idle` and nothing breaks.

Claude does not block the MVP: the profile can ship as `supported` and a real launch can be confirmed
after the release.

## Smoke test protocol

For every profile:

1. `where <command>` / `which <command>` — the command is found.
2. Launch in an empty worktree.
3. Check the first output and input.
4. Check `Ctrl+C` and a clean exit.
5. Check terminal resize.
6. Check exit code 0 and non-zero.
7. Record the CLI version and the OS.

## Profile format

```json
{
  "id": "claude",
  "name": "[CC]",
  "command": "claude",
  "args": [],
  "env": {},
  "icon": "claude",
  "resumeArgs": ["--continue"],
  "statusHooks": "best-effort"
}
```

`resumeArgs` are the fallback arguments for the last conversation. The exact command is built in the
registry from the id (`--session <id>`, `resume <id>`, `--resume <id>`). If the id has not been found
yet, `Resume latest` is shown; if the profile has no resume arguments at all — only `New session`. The
custom profile does not support exact resume.

## Adding your own harness

Your CLI is connected in **Settings** (⚙ in the status bar):

- the **Custom command** field — an executable name on `PATH` or a full path; there are no arguments, and
  the process starts in the task workspace;
- an empty field removes the profile from the new-tab picker and the start screen;
- the built-in profiles are switched off with checkboxes: they disappear from the selection, but existing
  sessions keep resuming;
- the list shows `found` / `not found`, so it is visible that the command really is on `PATH`.

The settings live in the local SQLite database, so they survive a restart; the `NEST_CUSTOM_COMMAND` env
is a dev fallback for an empty field. Exact resume and discovery are not supported for custom, only a new
session. Arguments, env and the icon are not editable in the UI yet (P2).

The renderer cannot pass an arbitrary shell command: the only entry is a `harnessId` from the registry,
and the custom command is stored in the database.

## What to check first on Windows

- `.cmd` / `.bat` shims (`claude.cmd`, `codex.cmd`, `dsh.cmd`);
- spaces and Cyrillic in the path;
- PowerShell vs cmd;
- clipboard and IME;
- ConPTY resize;
- long TUI sessions and the scrollback.
