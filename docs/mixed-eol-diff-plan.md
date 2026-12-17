> Internal document. Russian is fine here; see [docs/language-policy.md](language-policy.md).

Статус: сделано. Шаги 1–5 плана выполнены, решения из §6 приняты: правило действует везде (включая историю и
сравнение), переключателя «показывать изменения переносов» нет, байтовая проба одного пути есть.
Поверх плана понадобилось ещё одно изменение, которого план не предусматривал: `keepWorktreeEndings`
в `discardChange` — без него откат блока в CRLF-файле писал восстановленную строку с окончанием из
индекса.

# Mixed EOL: файл выглядит полностью переписанным — диагноз и план

## 1. Симптом

Файл, у которого в рабочей копии часть строк заканчивается на `CRLF`, а часть на `LF`, показывается в
Nest как изменённый целиком: сотни `+` и `-` вместо одной-двух реальных правок. Счётчики `+N/-N` в
Source Control и в списке Branch Diff такие же.

## 2. Причина

### 2.1. Nest показывает вердикт git как есть

Все «обычные» диффы Nest получает из `git diff` без единого флага про переносы строк и рисуют ответ
дословно:

- `DIFF_ARGS` (`packages/core/src/services/git.ts:128`) — `diff()` (все режимы), `commitDiff`,
  `discardChange`;
- `compareDiff` (`git.ts:839`) и `branchDiffSearch` (`git.ts:1258`) — свои списки аргументов;
- счётчики и списки файлов — `git diff --numstat` / `--name-status` (`readNumstat` `git.ts:3378`,
  `branchDiffSummary` `git.ts:1104`, `readBranchDiffEntries` `git.ts:2294`, `compare` `git.ts:947`,
  `commitSummary` `git.ts:738`).

Git сравнивает байты. Если для пути нет нормализации переносов (`core.autocrlf=false` и нет атрибута
`text`, либо атрибут `-text`), строка с другим терминатором — изменённая строка. Проверено на файле из
5 строк, где 3 строки стали `CRLF`:

```
git diff --numstat            → 3  3  mixed.txt
git diff --ignore-cr-at-eol   → (пусто)
```

То есть «полностью переписан» — это не баг парсера, а то, что git честно сообщает. `parseUnifiedDiff`
(`packages/core/src/git/diff.ts:254`) разбирает такой патч корректно; `\r` остаётся в `DiffLine.text`,
и это видно по JSON: `{"type":"add","text":"a\r"}`.

### 2.2. Второй дифф Nest говорит обратное

Везде, где Nest читает текст сам, он нормализует переносы к `LF` (`decodeUtf8Normalized`,
`packages/shared/src/conflicts.ts:178`):

- редактор на месте (`readDiffEditFile` + `readOriginalDiffEditText`) — рабочая копия и baseline;
- содержимое файла в Branch Diff (`branchDiffSideFromBytes`, `git.ts:2500`);
- якоря заметок (`readSideLines` + `splitLines`, `packages/core/src/git/sides.ts:102`);
- патч неотслеживаемого файла (`buildUntrackedDiff`, `diff.ts:358`).

Поэтому один и тот же файл в Nest одновременно «полностью переписан» (обычный дифф, счётчики, список
Branch Diff) и «не изменён» (редактор на месте и вкладка Branch Diff). Противоречие двух поверхностей
и есть дефект: обычный дифф для mixed-EOL файла непригоден.

### 2.3. Nest сам умеет создавать такую разницу

`saveConflict` (`packages/core/src/git/conflicts.ts:605`) пишет весь файл с тем переносом, который
встретился первым:

```ts
const bytes = encodeWithBomAndEol(content, state.snapshot.hasBom, state.snapshot.eol);
```

Проверено: `a\r\nb\nc\r\nd\ne\r\n` после сохранения становится `a\r\nb\r\nc\r\nd\r\ne\r\n`. Все
незатронутые строки получают другой терминатор, и после `git add` файл выглядит переписанным целиком.
У редактора диффа для этого есть `encodePreservingMixedEol` (`packages/core/src/git/diff-edit.ts:156`),
у редактора конфликтов — нет.

### 2.4. Условие воспроизведения

Симптом появляется только там, где git не нормализует переносы. На этой машине глобально
`core.autocrlf=true` (`C:/Program Files/Git/etc/gitconfig`), и mixed-EOL файл в `git diff` не даёт
ничего — воспроизводилось с явным `core.autocrlf=false`. Проверка на проблемном репозитории:

```
git config --show-origin --get-all core.autocrlf
git check-attr text eol -- <путь>
git diff --stat -- <путь>            # байт в байт
git diff --ignore-cr-at-eol --stat   # без учёта переносов
```

## 3. План исправления

### Шаг 1. Сделать диффы Nest нечувствительными к переносам (основной)

Одна константа рядом с `DIFF_ARGS`:

```ts
/** A terminator is not content: CRLF/LF-only differences are not changes. */
const EOL_INSENSITIVE = ['--ignore-cr-at-eol'];
```

Добавить её в:

- патчи: `DIFF_ARGS` (`diff()`, `commitDiff`, чтение в `discardChange`), `compareDiff`,
  `branchDiffSearch`;
- счётчики и списки файлов: `readNumstat`, `branchDiffSummary`, `readBranchDiffEntries`, `compare`,
  `commitSummary`, `commitStats`/`commitFiles`.

Не трогать (это не отображение, а проверки существования и предохранители):

- `editableSide` (`git.ts:3562`) — «есть ли рабочая сторона»;
- `countWholeTreeDiff` (`git.ts:2618`), `hasIndexChanges` — предохранитель и проверка индекса;
- `readBranchDiffFileStatus` (`git.ts:2481`) — иначе файл без записи читается как `added`, хотя обе
  стороны одинаковы.

Что проверено заранее:

- `--ignore-cr-at-eol` работает с `--numstat` и `--name-status`;
- контекстные строки git берёт с новой стороны, поэтому патч из `buildChangePatch` применяется
  (`git apply --reverse` откатил только реальную правку, `CRLF`-строки остались);
- файл, у которого отличаются только переносы, даёт пустой патч и пустой numstat.

### Шаг 2. Не прятать файл, у которого изменились только переносы

После шага 1 такой файл исчезает из патча, но `git status` (Source Control) продолжает показывать его
изменённым. Нужно явное состояние:

- `GitDiff` (`packages/shared/src/git.ts:193`) получает `eolOnly?: boolean`;
- `GitService.diff` при запросе одного пути, которого нет в ответе, один раз спрашивает
  байтовый `git diff --name-only -z -- <path>` и ставит флаг. Для дерева целиком лишнего процесса
  git не добавлять (это горячий путь: см. `docs/branch-diff-fix-plan.md`);
- `DiffPanel` (`emptyDiffMessage`, `apps/desktop/src/renderer/src/diffMode.ts:99`) показывает
  «Only line endings changed — nothing to review» вместо «No changes».

### Шаг 3. Перестать переписывать переносы при сохранении конфликта

Вынести `splitRawLines`, `dominantEol`, `encodePreservingMixedEol` из `diff-edit.ts` в общий модуль
(`packages/core/src/git/eol.ts`) и использовать в `saveConflict`: текст редактора уже нормализован к
`LF`, поэтому достаточно сохранить терминаторы незатронутых строк, как это делает редактор диффа.

### Шаг 4. Показать невидимый `CR` (мелкое)

`DiffLine.text` хранит байты как есть — это нужно `buildChangePatch`. Вместо очистки текста:

- `splitWhitespaceSegments` (`apps/desktop/src/renderer/src/diffWhitespace.ts`) получает сегмент
  `cr`, чтобы режим «показывать пробелы» рисовал `␍` в конце строки;
- поиск по файлу не должен совпадать с невидимым `\r`.

### Шаг 5. Документация

- `docs/architecture.md`: строка в таблице git-команд (`--ignore-cr-at-eol`) и одно предложение в
  решении про диффы: «перенос строки не считается изменением содержимого».

## 4. Тесты

- `packages/core/src/services/git.test.ts` (или `test/diff-modes.test.ts`), репозиторий с
  `core.autocrlf=false`:
  - mixed-EOL файл с одной реальной правкой → в патче только эта правка, счётчики `1/1`;
  - файл, отличающийся только переносами → `files: []`, `eolOnly: true`, счётчики `0/0`;
  - `branchDiffSummary` не показывает такой файл;
  - `discardChange` на `CRLF`-файле откатывает правку и не трогает переносы.
- `packages/core/src/git/conflicts.test.ts` (или новый): `saveConflict` сохраняет терминаторы
  незатронутых строк mixed-EOL файла.
- `packages/core/test/diff.test.ts`: `parseUnifiedDiff` по-прежнему не теряет `\r` в `text` и `raw`.

## 5. Проверка

`pnpm typecheck`, `pnpm lint`, `pnpm test`. Вручную — на репозитории с `core.autocrlf=false`: файл со
смешанными переносами и одной правкой в Diff panel, в Branch Diff и в инспекторе коммита.

## 6. Решения, которые нужно принять до кода

1. Правило «перенос не считается изменением» — везде, включая историю (`commitDiff`) и сравнение
   (`compareDiff`), или только там, где сравнение идёт с рабочей копией? **Решение: везде.**
2. Нужен ли в первой версии переключатель «показывать изменения переносов»? **Решение: нет.**
3. Согласен ли лишний `git diff --name-only` на один файл ради шага 2 (только когда запрошенный путь
   не попал в ответ). **Решение: да.**
