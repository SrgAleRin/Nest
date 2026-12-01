# Language policy

Nest is a bilingual project with a single source language for the repository and a bilingual
surface on GitHub. This document is the rule of record: when in doubt, follow it, and change it in
a pull request instead of inventing a local exception.

## 1. English is the source language

Everything that a contributor, an agent or a reviewer reads to work on the code is English.

| Surface | Language |
| --- | --- |
| Source code: identifiers, strings, comments, JSDoc | English |
| Commit messages, branch names, tags | English |
| Pull request titles and descriptions, review comments, issues | English |
| `AGENTS.md` and any other agent instruction file (`CLAUDE.md`, `.cursorrules`, skill files, prompts checked into the repo) | English |
| `README.md` | English |
| `docs/architecture.md`, `docs/product.md`, `docs/roadmap.md`, `docs/release.md`, `docs/harness-compat.md`, `docs/privacy.md` | English |
| `.github/` workflows, templates, CI messages | English |
| Code, log and test output | English |

Russian in those places is a defect, not a preference. Cyrillic in source code is allowed only
where it is data rather than prose: test fixtures for Cyrillic paths and branch slugs, the
transliteration table in `packages/shared/src/util.ts`, and the Russian half of a bilingual
document.

## 2. GitHub is bilingual

Anything a user of the app sees on GitHub is published in English and Russian, English first.

| Surface | Shape |
| --- | --- |
| Repository description | One line, English, then the same line in Russian |
| `README.md` | English; language switcher at the top links to `README.ru.md` |
| `README.ru.md` | Russian translation of `README.md`, same structure and links, switcher at the top |
| Release notes | One release body with an `## English` section first and a `## Русский` section after it |

The two README files are kept in sync: a change to one is a change to the other in the same pull
request. Translations are not literal — they use the same UI labels and command names as the app.

### README switcher

Both files start with the same line, with the current language in bold:

```markdown
**English** · [Русский](README.ru.md)
```

```markdown
[English](README.md) · **Русский**
```

### Release notes

Release notes live in `docs/releases/<tag>.md` and are published by
`.github/workflows/release.yml` when the tag is built. The file is the source of truth for that
release: the English section is written first, then the Russian one. See
[`docs/releases/README.md`](releases/README.md) for the template and the checklist.

## 3. Russian is allowed in internal documents

Working documents that describe how the team got somewhere — plans, audits, stage breakdowns,
session notes — may be written in Russian. They are not documentation of the product; they are the
paper trail of the work.

Internal, Russian is fine:

- `docs/*-plan.md` — implementation plans for a feature;
- `docs/audit-*.md` — code and security audits;
- `plan/*.md` — dated working plans.

Each internal document states its status on the first line, for example
`> Internal document. Russian is fine here.` The index in [`docs/README.md`](README.md) records
which documents are public and which are internal.

When an internal document is promoted to public documentation — for example a plan becomes an
architecture decision — it is rewritten in English in the public document and the plan stays
Russian as history.

## 4. How this is enforced

- `scripts/check-language.mjs` runs in CI (`pnpm check:language`). It fails on Cyrillic characters
  in commit messages of the pushed range and in the files that must stay English.
- Reviewers reject a pull request that breaks this policy; the CI check is a safety net, not the
  argument.
- The rule for agents is repeated in `AGENTS.md`, so a coding agent reads it before it writes a
  commit message or a comment.

## 5. Adding a new document

1. Public documentation about the product, the architecture or the workflow → English, linked from
   [`docs/README.md`](README.md) and, if a user needs it, from both READMEs.
2. Working plan, audit or scratch notes → Russian is fine, mark it internal, list it in the index.
3. A user-visible page on GitHub → English first, then Russian, following the shapes in §2.
