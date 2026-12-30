# Nest roadmap

Nest already supports isolated worktrees, parallel terminals, conversation resume and history,
Git review with inline comments, and Windows delivery. See the [README](../README.md) for the
current workflow and the [release notes](releases/) for shipped changes.

## Open work

- Run the [clean Windows checklist](release.md#6-clean-windows) on a machine without Node.js.
- Expand real-CLI smoke coverage for launch, resize, resume and review-note input. Record the CLI
  version and outcome in [Harness compatibility](harness-compat.md).
- Evaluate sharing large dependency directories between worktrees without coupling task cleanup.
- Consider showing live terminal tabs under workspace cards and a shortcut to create a task from
  a branch.
- Database tab follow-ups ([databases.md](databases.md#10-known-limitations)): run the manual
  live-server memory and MySQL close-before-EOF checks against local Docker PostgreSQL / MySQL /
  MSSQL, and add streaming export to a file for result sets beyond the 50 000-row grid cap.

## Not committed

PR providers and checks, split terminal panes, a background daemon, native chat, browser tools,
plugins, remote/SSH workspaces and mobile are outside the current scope. Closing the window quits
Nest and ends the PTYs; live sessions resume on the next start.

See the [documentation index](README.md) for historical plans.
