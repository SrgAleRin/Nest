# Release notes

One file per release tag: `docs/releases/<tag>.md`, for example `docs/releases/v0.5.0.md`. The release
workflow (`.github/workflows/release.yml`) publishes the file as the body of the GitHub Release when the
tag is built. Without a file the release falls back to generated English notes, which is a mistake for a
public release, not an acceptable default.

## Shape

English first, Russian second, both in one body. Users pick their language with the README switcher and
expect the same split here.

```markdown
## English

<what changed, in English>

**Install:** Windows 10/11 x64, `Nest-Setup-<version>.exe`. No administrator rights. Git must be on
`PATH` and at least one CLI agent installed.

**Updating:** the update arrives automatically; `Install and restart` ends the live PTY sessions and they
resume after the restart through harness resume.

**Full changelog:** https://github.com/SrgAleRin/Nest/compare/<previous-tag>...<tag>

## Русский

<то же самое по-русски>

**Установка:** Windows 10/11 x64, `Nest-Setup-<version>.exe`. Права администратора не нужны. Нужен Git
в `PATH` и хотя бы один установленный CLI-агент.

**Обновление:** обновление придёт автоматически; `Install and restart` завершит живые PTY-сессии, после
перезапуска они возобновятся через resume harness.

**Полный список изменений:** https://github.com/SrgAleRin/Nest/compare/<previous-tag>...<tag>
```

## Checklist before a tag

1. Bump `version` in `apps/desktop/package.json` and in the root `package.json`, commit, push, wait for a
   green `ci`.
2. Write `docs/releases/<tag>.md` and commit it to `main` — the release workflow checks out the tag, so
   the file must be in the tagged commit.
3. Run `pnpm check:language` locally; it fails on Cyrillic in commit messages of the range and in the
   files that must stay English.
4. Tag and push: `git tag <tag> && git push origin <tag>`.
5. Review the draft release the workflow creates, then publish it.

## Fixing a published release

Editing the published body by hand is allowed and sometimes necessary, but the file is the source of
truth: change `docs/releases/<tag>.md` first, then apply it:

```powershell
gh release edit v0.5.0 --notes-file docs/releases/v0.5.0.md
```
