# Documentation

Index of the repository documentation, with the language each file is written in. The rule behind the
split is [language-policy.md](language-policy.md).

## Public documentation — English

| Document | What it covers |
| --- | --- |
| [`../README.md`](../README.md) | the product, install, first run, agents, shortcuts, settings, troubleshooting |
| [`../README.ru.md`](../README.ru.md) | the Russian translation of the README |
| [architecture.md](architecture.md) | decisions (ADR), layers, RPC contract, PTY, git, persistence, security, testing, delivery |
| [product.md](product.md) | positioning, data model, user scenarios, screens, functional and non-functional requirements, UX rules |
| [roadmap.md](roadmap.md) | MVP boundaries, phases, priorities after the MVP, risks, open questions, Definition of Done |
| [release.md](release.md) | build, CI release, installer verification, update feed, clean Windows checklist |
| [harness-compat.md](harness-compat.md) | supported CLI agents, resume, hooks, multi-line input, smoke test protocol |
| [privacy.md](privacy.md) | what Nest stores and which network requests it makes |
| [language-policy.md](language-policy.md) | the rule of record for languages in this repository |
| [releases/](releases/) | bilingual release notes, one file per tag |

## Internal documents — Russian

Working papers: plans, audits and stage breakdowns. They are history, not product documentation, so
they stay in the language they were written in.

| Document | What it covers |
| --- | --- |
| [audit-2026-11-26.md](audit-2026-11-26.md) | the requirements and code audit of 26.11.2026 |
| [left-panel-plan.md](left-panel-plan.md) | the left workspace panel rework (ADR-012) |
| [right-panel-plan.md](right-panel-plan.md) | the right panel rework (ADR-011) |
| [right-panel-review-plan.md](right-panel-review-plan.md) | the right panel review and the follow-up work plan |
| [`../plan/`](../plan) | dated working plans |

`docs/mockups/` holds HTML mockups and screenshots; the HTML sources are internal and may contain
Russian.

## Adding a document

A new public document goes into the first table, is written in English and is linked from here. A new
working paper goes into the second table, may be Russian, and states its status on the first line.
