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
- review comments and application settings.

Nest does not create an account and does not upload this database anywhere.

Panel preferences, including collapsed folders in Files, are stored in local browser storage in the
same user data directory.

## Network requests

Nest itself makes the following network requests:

- **Update checks.** Nest checks for updates by default in packaged builds: 20 seconds after launch and every six hours. With an empty **Settings → Updates → Update feed** the request goes to the built-in GitHub Releases feed; a saved URL (or `NEST_UPDATE_URL`) replaces it. Each request fetches `latest.yml` from that feed and contains no personal data beyond ordinary HTTP metadata (IP address, user agent, timestamp), which is processed by the feed host. The switch in Settings → Updates turns checks off completely: no request is made, a run in flight is cancelled and a downloaded installer is dropped.
- **Git operations.** Fetch, push and other networked git commands contact the remotes configured in your repository. Creating a worktree also attempts a fetch before choosing its base.
- **Usage and quota.** The status bar reads provider quotas for you: once at launch, then every five minutes while the window is visible, and again when you press refresh. The Codex pill asks the ChatGPT usage endpoint with the token already stored in `~/.codex/auth.json`; when `~/.codex/config.toml` points `model_provider` at a known reseller (Tokenator, KodikRouter), it asks that provider's billing endpoint with the key from the environment variable named there. The Copilot pill asks GitHub's Copilot user endpoint with a token it finds in `GH_TOKEN`/`GITHUB_TOKEN`, `gh auth token` or `~/.config/gh/hosts.yml`. Every request is HTTPS-only, bounded by an 8-second timeout and cancelled at shutdown, and carries only the credential of the provider being asked. Today's token totals are computed locally from Codex rollout files under `~/.codex/sessions`, which never leave the machine.

Nest does not include telemetry, analytics, crash reporting, advertising or cloud sync.

## Coding agents

CLI agents are separate programs launched in a terminal. Nest passes your input to those programs and displays their output, but it does not proxy or inspect their network traffic. Anything you send to an agent is handled by that agent and its provider under their own terms and privacy policy.

## Removing your data

Uninstalling Nest does not delete `%APPDATA%\Nest`; projects, settings and session history remain. Delete that directory manually to remove all locally stored data.

## Contact

Questions and reports: [GitHub Issues](https://github.com/SrgAleRin/Nest/issues).
