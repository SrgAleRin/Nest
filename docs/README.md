# Documentation

Index of the repository documentation, with the language each file is written in. The rule behind the
split is [language-policy.md](language-policy.md).

## Public documentation — English

| Document                                 | What it covers                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [`../README.md`](../README.md)           | the product, install, first run, agents, shortcuts, settings, troubleshooting                          |
| [`../README.ru.md`](../README.ru.md)     | the Russian translation of the README                                                                  |
| [architecture.md](architecture.md)       | decisions (ADR), layers, RPC contract, PTY, git, persistence, security, testing, delivery              |
| [databases.md](databases.md)             | Database tab: supported engines, architecture, RPC contract, dialect rules, security and limitations   |
| [product.md](product.md)                 | positioning, data model, user scenarios, screens, functional and non-functional requirements, UX rules |
| [roadmap.md](roadmap.md)                 | open work and current scope boundaries                                                                 |
| [release.md](release.md)                 | build, CI release, installer verification, update feed, clean Windows checklist                        |
| [harness-compat.md](harness-compat.md)   | supported CLI agents, resume, hooks, multi-line input, smoke test protocol                             |
| [keyboard.md](keyboard.md)               | every keyboard control: global shortcuts, the `F6` region cycle, tab strips, panels, dialogs           |
| [privacy.md](privacy.md)                 | what Nest stores and which network requests it makes                                                   |
| [language-policy.md](language-policy.md) | the rule of record for languages in this repository                                                    |
| [releases/](releases/)                   | bilingual release notes, one file per tag                                                              |
| [wiki/](wiki/Home.md)                    | the illustrated user guide, published as the GitHub Wiki (English first, then Russian)                 |

## Internal documents — Russian

Working papers: plans, audits and stage breakdowns. They are history, not product documentation, so
they stay in the language they were written in.

| Document                                                                 | What it covers                                                                                                                                            |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [left-panel-plan.md](left-panel-plan.md)                                 | the left workspace panel rework (ADR-012)                                                                                                                 |
| [composite-projects-plan.md](composite-projects-plan.md)                 | composite project import and nested workspace navigation                                                                                                  |
| [right-panel-plan.md](right-panel-plan.md)                               | the right panel rework (ADR-011)                                                                                                                          |
| [right-panel-review-plan.md](right-panel-review-plan.md)                 | the right panel review and the follow-up work plan                                                                                                        |
| [extensions-plan.md](extensions-plan.md)                                 | proposed implementation of plugin packages, themes and the plugin API                                                                                     |
| [merge-conflicts-plan.md](merge-conflicts-plan.md)                       | Source Control conflict resolution and agent delegation                                                                                                   |
| [conflict-resolve-ux-plan.md](conflict-resolve-ux-plan.md)               | conflict editor rework: syntax highlighting, block navigation, resolved-but-unstaged state in Source Control                                              |
| [git-graph-plan.md](git-graph-plan.md)                                   | commit diffs, graph navigation, history actions and agent requests                                                                                        |
| [diff-editor-plan.md](diff-editor-plan.md)                               | in-place diff editing on `@codemirror/merge` without a separate editor panel                                                                              |
| [worktree-ux-plan.md](worktree-ux-plan.md)                               | showing externally created worktrees, worktrees on an existing branch, background creation and deletion                                                   |
| [branches-and-conflict-ux-plan.md](branches-and-conflict-ux-plan.md)     | Source Control Branches subview (list/tree + branch operations), copy branch/commit metadata, direct agent conflict resolution                            |
| [branch-diff-plan.md](branch-diff-plan.md)                               | center Branch Diff tab (file tree + CodeMirrorDiffEditor + Ask Agent) replacing Open diff in Source Control                                               |
| [branch-diff-fix-plan.md](branch-diff-fix-plan.md)                       | diagnosis and fix plan for the Branch Diff base detection and its per-tick git cost                                                                       |
| [mixed-eol-diff-plan.md](mixed-eol-diff-plan.md)                         | diagnosis and fix plan for mixed-EOL files shown as fully rewritten in the diff                                                                           |
| [usage-statistics-plan.md](usage-statistics-plan.md)                     | local token history: per-day index of agent session files and a statistics dialog (in / out / cache / total)                                              |
| [ready-and-usage-statistics-plan.md](ready-and-usage-statistics-plan.md) | viewed ready turns, Today and model breakdown in statistics, and observed quota history                                                                   |
| [startup-optimization-plan.md](startup-optimization-plan.md)             | startup load diagnosis and optimization plan (git concurrency, lazy session resume, deferred background work, code splitting)                             |
| [audit-perf.md](audit-perf.md)                                           | performance audit: untracked counting, merged-into-base probes, status sorting, usage index cadence, graph layout, sidebar subscriptions, highlight cache |
| [resources-panel-plan.md](resources-panel-plan.md)                       | Resources panel rework: group the processes Nest launched by project, task and session tab instead of one flat tree                                       |
| [diff-slow-plan.md](diff-slow-plan.md)                                   | diagnosis and fix plan for a slow Diff tab in a huge repository: cancelled reloads, git queue priority, per-file spawn count, Resources disk rates        |
| [ask-agent-rules-plan.md](ask-agent-rules-plan.md)                       | Ask Agent: make the base rules of the prompt editable per request instead of hand-editing the whole prompt                                                |
| [status-palette-plan.md](status-palette-plan.md)                         | status and git-label palette: per-family hues, OKLCH and a contrast solver, accent-aware presets                                                          |
| [databases-plan.md](databases-plan.md)                                   | database integration: free SQL queries with highlighting and formatting, connections, schema browser                                                      |
| [databases-p6-plan.md](databases-p6-plan.md)                             | database integration P6 follow-up: streaming cursors (OOM protection), background sessions and optional encrypted SQL drafts                              |

`docs/mockups/` holds HTML mockups and screenshots; the HTML sources are internal and may contain
Russian.

## Adding a document

A new public document goes into the first table, is written in English and is linked from here. A new
working paper goes into the second table, may be Russian, and states its status on the first line.
