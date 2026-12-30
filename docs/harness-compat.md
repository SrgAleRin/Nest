# Harness compatibility

Nest launches a harness as a plain CLI in a PTY. The basic scenario therefore needs no per-agent
integration. The specific parts — resume, hooks, an exact `needs_input` status — are done according to
what each CLI supports.

## Statuses

The sidebar does not infer questions from terminal output or silence. A background agent session
becomes unread when its CLI sends a live terminal bell (`BEL`) or a terminal notification
(`OSC 9` or `OSC 777;notify`). The exact events depend on the harness and its notification
settings. A CLI that does not emit these signals may still be waiting for input without a badge.

A harness with a hook protocol also reports a completed turn exactly, as the `ready` status: a
normal end of turn (`Stop`, `agentStop`, or OSC 7501 `done`) that lasted at least 3 seconds. Silence
alone never becomes `ready` — the 15-second window only ends a turn as `idle`, because a quiet
agent may still be working — and a cancelled or failed turn is `idle` too. That window also closes
the tracked turn, so a report that arrives after it stays `idle`, and a later abort, failure or
session end clears `ready` again. A `ready` session settles back to `idle` once you view that exact
session for 2 seconds in a focused, visible window; an unseen `ready` has no timeout and stays
`ready`.

A harness with a hook protocol reports the wait exactly instead, as the `needs_input` status. Nest
runs a loopback HTTP hook server (`startHookServer` in `packages/core/src/harness/hookServer.ts`):
it binds `127.0.0.1` on a random port, requires the per-process `x-nest-hook-token` header and takes
the session from the `x-nest-session-id` header. A harness is wired by pointing its hooks at
`/hook/<harnessId>/<event>`. Two CLIs are wired. GitHub Copilot CLI: Nest writes a `--plugin-dir`
plugin (`ensureCopilotHookPlugin`, `plugin.json` + `hooks/hooks.json`), launches it with
`--plugin-dir <dir>` and `COPILOT_HOOK_ALLOW_LOCALHOST=1`, and maps `permissionRequest` plus
`notification` types `permission_prompt` / `elicitation_dialog` to `needs_input` — a permission or
question dialog is as much a wait as a bell. `userPromptSubmitted` marks the session busy,
`agentStop` reports a completed turn (`ready` when it lasted at least 3 seconds, else `idle`),
`sessionEnd` releases it to `idle`, `sessionStart` clears a stale wait. Claude Code:
Nest writes a `--settings` file (`ensureClaudeHookSettings`) with `type: http` hooks on
`UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `Notification`, `Stop`,
`StopFailure` and `Interrupt`, and launches the CLI with `--settings <path>`; `PermissionRequest`,
a `PreToolUse` of `AskUserQuestion` and the `permission_prompt` / `elicitation_dialog` /
`elicitation_url_dialog` / `agent_needs_input` notifications become `needs_input`, `Stop` reports a
completed turn (`ready` when it lasted at least 3 seconds, else `idle`), and `StopFailure` and
`Interrupt` release it to `idle`. Hook lists from `--settings` merge with the
user's own settings. The hooks need Claude Code 2.1.63 or later and the folder's workspace trust.
Every other harness still relies on `BEL` / `OSC` or the 15-second silence that ends a turn, unless
it reports its state over OSC 7501 (see below). The hook path is covered by unit and integration
tests (`packages/core/test/hook-server.test.ts`, `copilot-hooks.test.ts`,
`session-hooks.test.ts`) and verified end-to-end against GitHub Copilot CLI 1.0.124.

- **tested** — the author ran it manually and the scenario works.
- **supported** — the profile exists and a basic PTY launch should work; no manual test has been done.
- **generic** — launched as an arbitrary command, without an adapter.

## Program status (OSC 7501)

A harness that speaks the Program Status Protocol tells the terminal what it is doing: `working`,
`blocked` (a permission prompt, a question or a login), `done`, `idle`, `error`. Nest reads those
reports from the PTY stream and lets them drive the session status, so a `blocked` session is
`needs_input` instead of `idle`, a turn stays `running` for as long as the program says it works,
and `done` marks a turn of at least 3 seconds as `ready` (`idle` otherwise); `idle` and `error` are
`idle`. Details: architecture §8.2.

- **Codex** (current releases) — `working`, `blocked` (an approval as `kind=permission`, a question
  as `kind=question`, a startup dialog such as folder trust or hook review as a child record),
  `done`, `error`, `idle`. Reports are sent without detection.
- **Claude Code** (2.1.295 and later) — `working`, `blocked` (waiting on you), `done`. Reports only
  after the terminal answers `OSC 7501 ; ?`, which Windows ConPTY drops, so on Windows Claude Code
  is wired through HTTP hooks instead (see above).
- **pi** (since 1.1.0; tested 1.6.1) — `working` on a run or compaction, `blocked` on an extension
  dialog or login, `done` when a run finishes, `idle` at start and after a cancel. Reports only
  after the terminal answers `OSC 7501 ; ?`; Nest starts pi with `PI_PROGRAM_STATUS=1` because
  Windows ConPTY drops that answer.
- **dsh-tui** (tested 0.20.2) — `working`, `blocked` (questionnaires and tool approvals), `done`,
  `error`, `idle`. Reports are sent without detection.

## Compatibility matrix

| Harness            | id         | Command                                     | Launch | Resume                                                      | Hooks / status                                                                                                                     | Test                                   |
| ------------------ | ---------- | ------------------------------------------- | ------ | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Claude Code        | `claude`   | `claude`                                    | PTY    | `claude --resume <id>` / `claude --continue`                | HTTP hooks (`--settings`): `PermissionRequest`, `PreToolUse` (`AskUserQuestion`), `Notification`; OSC 7501 since 2.1.295           | supported                              |
| Codex              | `codex`    | `codex`                                     | PTY    | `codex resume <id>` / `codex resume --last`                 | OSC 7501: working / blocked (permission, question) / done / error / idle                                                              | tested                                 |
| DeepSeek Harness   | `dsh`      | `dsh --profile <tui>`                       | PTY    | `dsh --profile <tui> --continue`; no automatic ID discovery | OSC 7501: working / blocked / done / error / idle                                                                                                                            | tested                                 |
| OpenCode           | `opencode` | `opencode`                                  | PTY    | `opencode --session <id>` / `opencode --continue`           | generic                                                                                                                            | tested: exact resume verified manually |
| pi                 | `pi`       | `pi`                                        | PTY    | `pi --session <id>` / `pi --continue`                       | OSC 7501: working / blocked / done / idle                                                                                                                            | supported                              |
| GitHub Copilot CLI | `copilot`  | `copilot`                                   | PTY    | `copilot --resume <id>` / `copilot --continue`              | HTTP hooks (`--plugin-dir`): `permissionRequest`, `notification`, `userPromptSubmitted`, `agentStop`, `sessionStart`, `sessionEnd` | supported                              |
| ZCode              | `zcode`    | `zcode`                                     | PTY    | `zcode --resume <id>` / `zcode --continue`                  | generic                                                                                                                            | supported                              |
| Qwen Code          | `qwen`     | `qwen`                                      | PTY    | `qwen --resume <id>` / `qwen --continue`                    | generic                                                                                                                            | supported                              |
| Terminal           | `shell`    | Shell command in Settings, or auto-detected | PTY    | —                                                           | —                                                                                                                                  | tested                                 |
| Custom             | `custom`   | any                                         | PTY    | —                                                           | —                                                                                                                                  | generic                                |

`fake` is a service profile for e2e and development; it is hidden from the regular lists and appears
only when `NEST_FAKE_SESSION_DIR` or `NEST_ENABLE_FAKE_HARNESS=1` is set. Through `get()` it stays
available to saved sessions and tests.

`dsh` is a launcher only: without `--profile <name>` it exits with
`error: --profile <name> is required`. The registry reads the profile name from disk
(`$DSH_HOME/profiles`, `~/.dsh/profiles` by default): first `tui`, then any profile that loads the TUI
bundle (`@deepseek-harness-tui/dsh-tui`; in some releases the profile is called `dsh-tui`). Without
profiles the profile stays empty and the launcher prints its own error. Launcher flags always come
first, arguments from Settings after them.

If **Shell command** is empty, `shell` uses `NEST_SHELL` if set; on Windows `pwsh` when it is on
`PATH`, otherwise `powershell.exe`, otherwise `ComSpec`/`cmd.exe`; on other platforms `$SHELL` or
`bash`.

## Multi-line input (review notes and pastes)

Nest writes a multi-line block into the PTY itself; it never passes free text to a shell. The mode lives
in the registry (`HarnessRegistry.inputMode`, `packages/core/src/harness/paste.ts`):

| Mode              | Profiles                                                                       | What is written                                                                         |
| ----------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `bracketed-paste` | `claude`, `codex`, `dsh`, `opencode`, `pi`, `copilot`, `zcode`, `qwen`, `fake` | `ESC[200~` + text (line breaks as `\n`) + `ESC[201~`, then one `\r` as a separate write |
| `line`            | `shell`, `custom`                                                              | no escape sequences: every non-empty line + `\r`, so each is sent separately            |

Why: agent TUIs enable bracketed paste and treat the whole block as one input — a single `Enter` sends
the note as a whole. `shell` (especially `cmd.exe`) and an arbitrary `custom` command do not confirm
that mode: a literal `ESC[200~` would land in the transcript, so they get the text without escape
sequences. Live testing of `dsh-tui` confirms it enables bracketed paste (`CSI ?2004h`), so `dsh` uses
`bracketed-paste` too. A profile that is not registered gets `bracketed-paste` — the common case does
not regress.

The submit `\r` always follows the body as its own PTY write, never in the same chunk as `ESC[201~`, and
not before the block has settled. A TUI keeps a paste burst open for a moment after the last byte it
consumed and absorbs an Enter that arrives inside that window as one more newline of the pasted text,
which is why the prompt used to sit in the input box until the user pressed Enter by hand. Measured on
Windows ConPTY with codex-cli 0.174.0 (Rust/ratatui, `ESC[?2004h`, no Kitty keyboard protocol and no
`ESC[>4;2m`, so a plain `\r` is the Enter it expects): a 60 ms pause is swallowed and 100 ms already
submits. Copilot CLI 1.0.116 (Node/Ink, `ESC[?2004h`, `ESC[>4;2m`, Kitty flags only queried with
`ESC[?u`) re-renders the block asynchronously on top of that window.

A trailing literal backslash in `bracketed-paste` mode would sit immediately before the `\r`, and TUIs
such as `pi` and Claude Code read `\` + Enter as a line continuation: they delete the backslash and
insert a newline instead of submitting. When the block is submitted, a trailing `\` therefore gets one
space appended inside the paste; a quick paste (`submit: false`) keeps the text exactly as composed.

The Enter therefore waits in two phases (`writeTextAndSettle` in
`packages/core/src/services/sessions.ts`):

1. A minimum pause from `pasteSubmitDelayMs()` in `packages/core/src/harness/paste.ts` — 300 ms by
   default, plus one millisecond per 64 characters of body (capped at 500 ms), because the window starts
   after the last byte the TUI consumed and a large block takes longer to arrive.
2. A **post-paste echo** before any quiet window counts. An idle agent has an old last-output time, so
   silence alone would look settled before the TUI echoed the block. The settle captures an output
   sequence number before the write and remembers whether output arrived after it, up to a bounded echo
   wait (`pasteEchoWaitMs()`, 1200 ms by default, scaling slightly with the body and scaled down when the
   pause is configured small). Once the echo arrived, the Enter waits for a 200 ms quiet window after the
   last output byte, polled every 40 ms. A CLI that never echoes still submits when the echo bound is
   reached, and a spinner or streaming status line is released by a further bound (1200 ms after the
   echo), so nothing can block submission forever.

ConPTY delivers a large write intact (1024-character reads, nothing dropped up to at least 16 KB,
measured), so the body is written in one call. A keypress whose session stops, closes or exits inside
the settle window is dropped instead of written, and `askAgent` reports `session_not_alive` rather than
a delivered prompt.

Verification: `packages/core/test/paste.test.ts` pins the exact bytes for both modes, the mode choice
by `harnessId`, the size-dependent pause and echo wait, the trailing-backslash guard and the settle
behaviour (output that keeps arriving holds the Enter, an idle session waits for the echo before its
quiet window, output that never arrives or never stops still releases it). Use the protocol below to
verify input against a real CLI and record its version.

## Conversation history

The right panel **Sessions → Harness history** shows up to 50 recent conversations of every supported
installed CLI for the selected working directory. That is the CLI's own history: conversations started
outside Nest or after a tab was closed appear there too. **Open conversation** opens the selected
conversation by ID, reusing its tab if one already exists. Nest's own tabs stay in **Terminal tabs**.

History is supported for Claude Code, Codex, Copilot, OpenCode, pi and Qwen Code. If text can be read from a
conversation, **Continue in… → Copy context & open** can open another CLI and paste the recent user and
assistant messages from the clipboard. Nest does not send them automatically. It is a new conversation:
the ID, the tool state and attachments are not carried over.

## Resume in Nest

A finished session continues **in the same tab and the same database row**; no new session is created:

1. closing the window quits Nest and ends the PTY, like a full quit;
2. sessions alive at that moment are eligible for automatic resume on the next start if the
   profile supports it and Nest can choose a resume command without claiming another tab's conversation;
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

For Codex, pi, Claude and Qwen the creation time is the `timestamp` of the transcript's first record
(Codex: `session_meta`), so a conversation of another tab that already existed and is merely still being
written is not a candidate of a tab that starts later.

Selection rules:

- `exact` — only if the launched process printed the id itself, or it is the single conversation created
  after the start and no other live tab of the same harness on that `cwd` is still waiting for a
  conversation of its own;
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
  "name": "Claude Code",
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

Configure your CLI under **Settings → Custom command**:

- **Command** takes an executable name on `PATH` or a full path; **Launch arguments** and
  **Environment** are separate fields. The process starts in the task workspace;
- an empty field removes the profile from the new-tab picker and the start screen;
- the built-in profiles are switched off with checkboxes: they disappear from the selection, but existing
  sessions keep resuming;
- the list shows `found` / `not found`, so it is visible that the command really is on `PATH`.

The settings live in the local SQLite database, so they survive a restart; the `NEST_CUSTOM_COMMAND` env
is a dev fallback for an empty field. Exact resume and discovery are not supported for custom, only a new
session. Every built-in profile (the agents and the built-in terminals) and the Custom command have an
**Environment** field: one `KEY=value` per line. `KEY=value` sets the variable for that harness only,
`KEY=` with nothing after the `=` removes it from that harness's process, and `KEY=""` or `KEY=''` sets
it to an empty string (for example `SSL_CERT_FILE=` when a CLI trips over an inherited certificate path,
or `SSL_CERT_FILE=""` when the setting has to be present but blank). Values are trimmed and quotes are
kept as written, so only `""`/`''` is the empty form; the stored form keeps the difference, `KEY=''` is
stored as `KEY=""` and a whitespace-only value as the removal form. `TERM`, `NEST`, `NEST_TASK_ID`,
`NEST_SESSION_ID`, `NEST_HARNESS` (and `NEST_LAUNCH` on Windows) are written after the settings lines and
always win, so `KEY=` cannot remove them; for `pi`, `PI_PROGRAM_STATUS` is written after them only as a
default, so a line can give it a value but `KEY=` cannot remove it. `ELECTRON_RUN_AS_NODE` is always
removed. The UTF-8 and colour defaults `COLORTERM`, `PYTHONUTF8` and `PYTHONIOENCODING` are filled in
before the settings lines when the inherited value is missing or empty, so a line can override or remove
them. A user-declared entry in **Custom shells** has no Environment field: its command and arguments
live in the Custom shells row. The icon is not editable in the UI.

The renderer cannot pass an arbitrary shell command: the only entry is a `harnessId` from the registry,
and the custom command is stored in the database. Custom **terminals** are a separate list under
**Settings → Terminal → Custom shells**; they start a plain shell without resume support.

## What to check first on Windows

- `.cmd` / `.bat` shims (`claude.cmd`, `codex.cmd`, `dsh.cmd`);
- spaces and Cyrillic in the path;
- PowerShell vs cmd;
- clipboard and IME;
- ConPTY resize;
- long TUI sessions and the scrollback.
