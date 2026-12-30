# Privacy policy

Nest is a local desktop application for running command-line coding agents. This policy describes what Nest stores and what network requests it makes.

## Data Nest stores

Nest keeps its data on the local machine, in the Electron user data directory:

```text
%APPDATA%\Nest\nest.db
```

The SQLite database contains:

- paths and names of projects you add;
- tasks, branches and worktree paths;
- harness/session metadata and terminal scrollback;
- review comments and application settings;
- observed quota history samples for each successful metered provider window: provider, window id and
  label, model scope when the provider exposes one, unit, used, remaining, limit, percent remaining,
  reset time and sampling time, kept for 100 days; they store no account name, token or other
  credential;
- configured database servers: name, kind, host, port, username, default database, TLS and
  read-only flags, and the password encrypted by the OS (Electron `safeStorage`, DPAPI on Windows),
  which never leaves the machine; the last known database names of each server are cached locally so
  the Database tab paints without network; the last SQL script of every connection and database pair
  is stored in `db_drafts` encrypted by the same OS `safeStorage` ciphertext as the passwords (when
  OS encryption is unavailable the draft is kept only in memory for the running session and never
  written to disk in plain text), and never leaves the machine; the recently used database list of
  each connection is kept in the renderer's localStorage under the same app profile under the keys
  `nest.db.recent.<connectionId>` and is never sent anywhere.

Nest does not create an account and does not upload this database anywhere.

Panel preferences, including collapsed folders in Files, are stored in local browser storage in the
same user data directory.

## Network requests

Nest itself makes the following network requests:

- **Update checks.** Nest checks for updates by default in packaged builds: 20 seconds after launch and every six hours. With an empty **Settings → Updates → Update feed** the request goes to the built-in GitHub Releases feed; a saved URL (or `NEST_UPDATE_URL`) replaces it. Each request fetches `latest.yml` from that feed and contains no personal data beyond ordinary HTTP metadata (IP address, user agent, timestamp), which is processed by the feed host. The switch in Settings → Updates turns checks off completely: no request is made, a run in flight is cancelled and a downloaded installer is dropped.
- **Git operations.** Fetch, push and other networked git commands contact the remotes configured in your repository. Creating a worktree also attempts a fetch before choosing its base.
- **Database servers.** Nest connects only to the database servers you configured, when the Database tab refreshes metadata or runs a query, and sends nothing else. Opening the tab paints from the local cache and may refresh the selected server's database list in the background; no other host is contacted.
- **Usage and quota.** The status bar reads provider quotas for you: once after launch, then every five minutes while the window is visible, and again when you press refresh. Independently, while Nest runs a background sampler reads the same provider quotas every five minutes, even when the window is hidden, and every forced refresh reads them once more; each successful metered window is recorded locally as an observed quota history sample kept for 100 days with no account or credential data. Only providers present on this machine are shown. The Codex pill asks the ChatGPT usage endpoint with the token already stored in `~/.codex/auth.json`; when `~/.codex/config.toml` points `model_provider` at a known reseller (Tokenator, KodikRouter), it asks that provider's billing endpoint with the key from the environment variable named there. The Copilot pill asks GitHub's Copilot user endpoint with a token it finds in `GH_TOKEN`/`GITHUB_TOKEN`, `gh auth token` or `~/.config/gh/hosts.yml`, or, when no token is available, by running `gh api /copilot_internal/user`, which lets the GitHub CLI use its own stored login. The Claude pill asks Anthropic's OAuth usage endpoint with the access token stored by the Claude CLI in `~/.claude/.credentials.json` (on macOS, read from the login Keychain through `security`). Every request is HTTPS-only, bounded by an 8-second timeout and cancelled at shutdown, and carries only the credential of the provider being asked. Token totals are computed locally: Nest indexes the session files your CLIs already write — Codex rollouts under `~/.codex/sessions`, pi sessions under `~/.pi/agent/sessions` and the Copilot CLI's own `session-store.db`, opened read-only — into its local database as daily totals per file, model and workspace together with the file path, and keeps them for 100 days; the Copilot CLI's own `copilot-user-cache.json` may be read locally as a fallback. Neither leaves the machine. For Enterprise accounts whose quota is not exposed by the HTTP endpoint, Nest may run the installed `codex app-server` binary once as a local helper; it is the same Codex CLI you already use, and it talks to its provider under Codex's own terms.

Nest does not include telemetry, analytics, crash reporting, advertising or cloud sync.

## Coding agents

CLI agents are separate programs launched in a terminal. Nest passes your input to those programs and displays their output, but it does not proxy or inspect their network traffic. Anything you send to an agent is handled by that agent and its provider under their own terms and privacy policy.

## Removing your data

Uninstalling Nest does not delete `%APPDATA%\Nest`; projects, settings and session history remain. Delete that directory manually to remove all locally stored data.

## Contact

Questions and reports: [GitHub Issues](https://github.com/SrgAleRin/Nest/issues).
