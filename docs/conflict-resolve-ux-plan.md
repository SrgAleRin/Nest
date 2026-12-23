> Internal document. Russian is fine here; see [docs/language-policy.md](language-policy.md).

Статус: план, ничего не реализовано.

База осмотра: `apps/desktop/src/renderer/src/components/ConflictResolvePanel.tsx`, `state/conflictDrafts.ts`,
`packages/shared/src/conflicts.ts`, `packages/core/src/git/conflicts.ts`,
`packages/core/src/services/git.ts` (status/numstat), `packages/core/src/git/numstat.ts`,
`renderer/src/sourceControl.ts`, `components/ChangeSections.tsx`, `components/SourceControlPanel.tsx`,
`components/SequenceBanner.tsx`, `components/CodeMirrorDiffEditor.tsx`, `renderer/src/diffEditor/*`,
`apps/desktop/e2e/conflicts.spec.ts`.

## 1. Что болит

1. **Нет подсветки синтаксиса.** Стороны блока — голый `<pre>` (`.conflict-side pre`), результат — `<textarea>`
   (`conflict-editor-textarea`). Подсвечен только блок «Changes in result», и то read-only.
2. **Не понятно, где в коде конфликт.** Карточка показывает только «lines 723–729» и текст сторон, без
   окружения. Результат — отдельный textarea внизу, к блоку не привязан: непонятно, какую строку править.
3. **Нет навигации между конфликтами.** `Previous` / `Next` (строки 640–660) только скроллят карточку,
   отключены при одном блоке, не ставят курсор в результат, не имеют горячих клавиш; после `Accept` выбор
   никуда не переходит.
4. **Баг «+0 −0».** У конфликтной строки в Source Control рисуются бессмысленные счётчики.
5. **Баг «всё разрешено, а панель показывает конфликты».** Файл без маркеров остаётся в `Conflicts (1)` с
   подписью `conflict`, без действия `Stage`; баннер пишет «one file still has conflicts».

## 2. Диагноз

### 2.1 `+0 −0` у конфликтной строки

- Для unmerged-пути `git diff --numstat --cached` печатает `0\t0\t<path>`, а `git diff --numstat` — **две**
  записи на один путь (запись `U` с `0 0` и запись worktree). Проверено на временном репозитории:
  `0 0 f.txt` + `1 1 f.txt` и `0 0 f.txt` соответственно.
- `parseNumstat` (`packages/core/src/git/numstat.ts:48`) делает `stats.set(filePath, …)` — последняя запись
  молча затирает предыдущую; `sumNumstat` складывает стороны. Итог — произвольные числа, зависящие от
  набора сторон.
- `projectChanges` (`sourceControl.ts`) переносит `file.additions/deletions` в `ConflictRow`, а
  `ChangeSections.tsx:384` рисует `+N −N`.

### 2.2 «Разрешено, а панель показывает конфликт»

- Git считает путь конфликтным, пока в индексе есть стадии 1/2/3, то есть до `git add`. Файл без маркеров
  остаётся `UU`. Это осознанное поведение (`docs/merge-conflicts-plan.md`, §1 п. 5), но UI нигде его не
  объясняет.
- Правая панель знает только `file.conflict`. Признака «маркеров больше нет» у неё нет вообще, поэтому
  строка выглядит как активный конфликт. Кнопки `Stage` у неё нет — только подпись `conflict`
  (`ChangeSections.tsx:391`); в шапке группы — только `Resolve all with Agent`.
- `SequenceBanner` считает конфликты через `git.operationStatus` → `readUnmergedPaths` (`git ls-files -u`)
  и пишет «one file still has conflicts». Кнопка `Continue` при этом не заблокирована: нажатие уходит в git
  и падает с ошибкой, потому что путь всё ещё unmerged.
- В редакторе `Mark Resolved` — вторичная кнопка, а путь до неё — два шага (`Save Result`, затем
  `Mark Resolved`); в состоянии «маркеров нет» главного действия нет.

### 2.3 «No conflict markers left» при неактивном `Mark Resolved`

- Заголовок смотрит на `blocks.length === 0`, а `canStage` — на `parsed.hasAnyMarkers`
  (`ConflictResolvePanel.tsx:416`). Одиночный маркер без открывающего (`=======`, `>>>>>>>`, `|||||||`)
  даёт `hasAnyMarkers = true` без блоков (`packages/shared/src/conflicts.ts:296-297`), и core откажет
  staging с `conflict_markers_remaining` (`packages/core/src/git/conflicts.ts:652`). Пользователь видит
  «маркеров нет», кнопка неактивна, куда смотреть — неизвестно.

### 2.4 Чего не хватает редактору

- `parseConflictBlocks` возвращает только номера строк. Для декораций и перехода к блоку в CodeMirror
  нужны смещения.
- Подсветка уже есть: `diffEditor/languages.ts` (`getLoadedDiffLanguage`, `loadDiffLanguage`) и
  `diffEditor/theme.ts`. Новых зависимостей не нужно.
- `docs/wiki/Conflicts.md` описывает несуществующие `Take current` и `Ctrl+S` — расхождение с кодом
  (`Accept Current`, сохранения по `Ctrl+S` в панели нет).

## 3. Целевое поведение

- Результат — один CodeMirror-редактор: подсветка, номера строк, выделенные маркеры, кнопки принятия
  прямо над блоком.
- У каждого блока видны контекст (±3 строки) и место в файле; список блоков — навигационная рейка.
- Перемещение: `F7` / `Shift+F7`, кнопки, клик по рейке; после `Accept` — переход к следующему блоку.
- Source Control: у конфликтной строки вместо `+0 −0` — «N conflicts» либо «resolved · not staged»,
  кнопка `Stage` и групповое `Stage resolved (N)`; баннер говорит «resolved, not staged».
- Редактор в состоянии «маркеров нет» предлагает одно главное действие: `Save & Mark Resolved`
  (или `Mark Resolved`, если черновик чистый).

## 4. Этапы

### Этап 0. Честное состояние (багфикс, без нового редактора)

0.1. **Счётчики unmerged-путей.** `packages/core/src/git/numstat.ts`: повторная запись одного пути больше
не затирает предыдущую, а помечает счётчики неизвестными (`null`). `packages/core/src/services/git.ts`,
`readStatusAndCounts`: для `file.conflict` счётчики не заполняются.

0.2. **Проба маркеров в статусе.** Новая функция в `packages/core/src/git/conflicts.ts`
(`summarizeConflictMarkers(cwd, paths)`): для каждого unmerged-пути читает рабочий файл (симлинк, > 2 МБ,
бинарный, не-UTF-8 → `null`) и считает блоки и «маркеров нет» через `parseConflictBlocks`. Длина маркеров —
одним `git check-attr -z --stdin conflict-marker-size` на все пути. Кэш по `path + size + mtimeMs`, лимит
50 путей и 1 МБ на файл, `mapLimited`, пропуск при `countsOmitted`. Заполняется только в
`statusWithCounts`, не в дешёвом `status`. Кэш переиспользуется в `readConflict` (см. 0.6).

0.3. **Source Control.** `GitFileSchema` получает `conflictBlocks` и `conflictMarkersCleared`
(оба `nullable().optional()`). `sourceControl.ts` переносит их в `ConflictRow`; `ChangeSections.tsx` для
конфликтной строки не рисует `git-stat`, а рисует состояние (`N conflicts` / `resolved · not staged` /
`conflict`) и кнопку `Stage` для очищенных строк; в шапке группы — `Stage resolved (N)`, а
`Resolve all with Agent` скрывается, когда очищены все строки.

0.4. **Баннер.** `SequenceBanner` получает число очищенных путей: «one file is resolved but not staged»,
кнопка `Stage resolved`. `Continue` остаётся нажатой, но git откажет, пока путь не застейджен; подсказка
говорит об этом прямо, а не намекает.

0.5. **Редактор.** Заголовок: `No conflict markers left` только когда `blocks.length === 0 && !markersLeft`;
иначе — «Stray conflict markers remain» со списком строк и переходом к ним. В состоянии «маркеров нет»
`Mark Resolved` становится главной кнопкой, появляется `Save & Mark Resolved` для грязного черновика
(последовательно save → stage, при `conflict_stale_snapshot` цепочка останавливается). Текст
`conflict-blocks-empty` переформулируется: «All markers are gone. Stage the file to finish the conflict.»

0.6. **Тихий рефреш без полного чтения.** `git.conflict.read` получает необязательный
`known: ConflictSnapshotRef`. Core сначала читает индекс и рабочий файл; если хеш файла и записи индекса
совпали с `known`, он отвечает `{ supported: true, unchanged: true, snapshot }` и не запускает ни
`check-attr`, ни `cat-file --batch`. Панель передаёт `known` при `read('silent')`, а `reload` читает всё.
Результат больше не несёт `blocks`: renderer их не использует (`ConflictResolvePanel.tsx:185`,
`conflictDrafts.ts:282` парсят черновик сами), а core тратит на них разбор и половину ответа.

0.7. **Утечка черновиков.** `conflictDrafts.forgetTask` в проде не вызывается: `forgetTaskViews`
(`state/centerTabs.ts:409`, вызовы в `App.tsx:868` и в четырёх местах `useTaskLifecycle.ts`) очищает
`diffDrafts`, но не `conflictDrafts`. Добавить цель в `forgetTaskViews` и во все места вызова.

0.8. **Подписка `CenterPane`.** `CenterPane.tsx:172` подписывается на весь стор черновиков ради одного
флага `dirty` (строка 341), поэтому каждая клавиша в редакторе конфликта перерисовывает центральную
панель. Заменить на селектор с примитивным снимком (`useSyncExternalStore` поверх `dirty`) или на
`subscribeEntry`, как у `diffDrafts`.

### Этап 1. Результат на CodeMirror

1.1. `packages/shared/src/conflicts.ts`: новая `parseConflictRanges(text, markerLength?)` →
`{ ranges, strayMarkerLines }`, где у блока есть смещения начала/конца, сторон и строк-маркеров.
`parseEntries` уже считает офсеты внутри — рефакторинг без изменения существующего API.

1.2. Новый `components/ConflictResultEditor.tsx` (lazy-импорт, как `CodeMirrorDiffEditor`): `EditorView`
над `entry.draftText`. Источник истины — `conflictDrafts`: правки уходят в `drafts.edit`, внешние изменения
(accept, undo, reload) приходят в view транзакцией с аннотацией (по образцу
`diffEditor/externalSnapshot.ts`). Собственный `history()` CodeMirror выключен, `Mod-z` вызывает
`drafts.undo` — иначе две истории разойдутся. Набор текста склеивается в шаги undo (пауза или граница
слова), а стек ограничивается не только числом шагов, но и суммарным объёмом (см. 9.4).

1.3. Расширения: `lineNumbers()`, `highlightActiveLine()`, `search({ top: true })`, `diffEditorTheme` +
`diffHighlightStyle`, язык через `getLoadedDiffLanguage` / `loadDiffLanguage(path)` в compartment,
`Mod-s` → сохранение.

1.4. Декорации (новый модуль `diffEditor/conflictDecorations.ts`, чистые функции «диапазоны → описание
декораций»): строки-маркеры, фон стороны Current (зелёный), Base (янтарный), Incoming (синий), виджет над
открывающим маркером с кнопками `CHOICES` и чекбоксом делегирования. Список карточек `.conflict-blocks`
превращается в рейку. `data-testid="conflict-editor-textarea"` переезжает на хост редактора. Декорации
строятся один раз на ревизию черновика (`StateField` + `RangeSet`), а виджеты с кнопками рисуются только
для блоков рядом с областью видимости.

### Этап 2. Навигация и контекст

2.1. `F7` / `Shift+F7` — следующий / предыдущий блок (функциональные клавиши свободны: `F6` занят циклом
регионов, `resolveShortcut` их не перехватывает). Кнопки `Previous` / `Next` ставят курсор в редактор и
скроллят к блоку; при одном блоке они перестают быть бесполезными.

2.2. Выбор синхронизируется в обе стороны: клик по рейке — переход в редакторе; курсор внутри блока —
подсветка элемента рейки. После `Accept` фокус переходит к блоку, который занял тот же индекс.

2.3. Контекст: ±3 строки вокруг блока в рейке и в превью сторон. Превью сторон — read-only CodeMirror с
подсветкой; для блока по умолчанию показывается диф Current ↔ Incoming через `CodeMirrorDiffEditor` с
`externalSnapshot` (`collapseUnchanged: false`, `hideBar`) вместо двух `<pre>`. Контекст берётся по
смещениям из `parseConflictRanges`, а не через `text.split('\n')` на каждый блок, как сейчас в
`delegationBlockFor`.

2.4. Полоса обзора файла с отметками конфликтов — переиспользовать `buildChunkOverviewMarks` из
`diffEditor/chunks.ts`.

### Этап 3. Полировка

3.1. Переключатели переноса строк и пробелов — как в diff-редакторе. Задержка пересчёта «Changes in
result» растёт с размером файла (см. 9.3).

3.2. Документация: `docs/keyboard.md` (`F7`, `Ctrl+S` в редакторе конфликтов), `docs/wiki/Conflicts.md`
(обе половины, English и Русский). `docs/architecture.md` не трогаем: решения не меняются, а методы
`git.conflict.*` там вообще не перечислены.

## 5. Контракты

| Что                                                           | Где                                                                                |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `GitFile.conflictBlocks`, `conflictMarkersCleared`            | `packages/shared/src/git.ts`; мок `renderer/src/rpc/mock.ts`                       |
| `git.conflict.stageResolved`                                  | `packages/shared/src/rpc.ts` → `apps/desktop/src/main/ipc.ts` → `GitService` → мок |
| `parseConflictRanges`, `strayMarkerLines`                     | `packages/shared/src/conflicts.ts`                                                 |
| `git.conflict.read`: `known`, ответ `unchanged`, без `blocks` | те же три места плюс `packages/shared/src/conflicts.ts`                            |

`git.conflict.stageResolved`: params `{ taskId, paths: string[] }`, result
`{ status: GitStatus, staged: string[], skipped: { path, reason }[] }`. Core повторно читает файл и индекс
каждого пути и делает `git add -- <path>` только для путей без маркеров; причины пропуска:
`markers_remaining`, `not_unmerged`, `unreadable`. Обычный `git.stage` для этого не годится: он не проверяет
маркеры и разрешил бы конфликт с ними.

## 6. Тесты

- **shared:** диапазоны и одиночные маркеры в `packages/shared/src/conflicts.test.ts`; существующие тесты
  парсера не меняются.
- **core:** дубликаты записей в `parseNumstat`; `statusWithCounts` на реальном конфликте (у конфликтной
  строки счётчики `null`); проба маркеров (есть / нет / бинарный / большой / симлинк / лимит);
  `stageResolvedConflicts` (стейджит только очищенные, отказывает при маркерах, не трогает чужие пути).
- **renderer:** состояния панели в `ConflictResolvePanel.test.tsx` (очищенный файл → главное действие;
  одиночные маркеры → отдельный заголовок; `Stage resolved`); чистые функции декораций — отдельным
  тестом, потому что CodeMirror в тестовой среде не монтируется; `conflictDrafts.forgetTask` через
  `forgetTaskViews`; подписка `CenterPane` не будит панель на чужом черновике.
- **e2e:** `apps/desktop/e2e/conflicts.spec.ts` — чип состояния вместо `+0 −0`, `Stage` из строки,
  проверки текста через `.cm-content` вместо `toHaveValue`, переход по `F7`.
- **бенчмарки** (`*.bench.ts`, `pnpm bench`): `parseConflictRanges` и `summarizeConflictMarkers` на
  файле 2 МБ; в ответе `git.conflict.read` без `known` не должно быть чтения блобов при совпавшем хеше.

## 7. Критерии готовности

`pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm check:language`, `pnpm bench` и целевой
`pnpm test:e2e` (`conflicts.spec.ts`). Отдельно ручная проверка: файл разрешён агентом в обход редактора —
строка в Source Control показывает «resolved · not staged», `Stage resolved` её закрывает, `Continue`
становится доступной. Бюджеты производительности — в разделе 9.

## 8. Риски

- **Две истории правок.** Решено в 1.2: историю ведёт только `conflictDrafts`, шаги склеиваются, стек
  ограничен по объёму (9.4).
- **Цена пробы.** Статус читает файлы конфликтов при каждом обновлении: кэш по размеру и mtime, лимит
  50 путей и 1 МБ, только в `statusWithCounts`.
- **Массовый staging без снимка.** `stageResolved` не имеет `expectedSnapshot`, поэтому проверка повторяется
  непосредственно перед `git add`; гонка с внешним процессом остаётся, как и в остальных операциях.
- **Большие файлы.** Лимит 2 МБ сохраняется; при тысячах блоков декорации строятся один раз на ревизию
  черновика, а не на транзакцию.
- **Windows.** Пути с пробелами и кириллицей: аргументы массивом, `--`, `-z`.

## 9. Производительность

Замеры ниже сделаны разовыми скриптами на синтетическом файле 3.2 МБ / 50 000 строк (100 конфликтных
блоков); это ориентир, а не CI-порог.

### 9.1. Тихий рефреш читает всё заново

`read('silent')` уходит на каждый `refreshKey`, то есть на каждое `git:changed` (дебаунс 350 мс, при
всплеске 1200 мс). На тик: `git ls-files --stage`, `git check-attr`, `git cat-file --batch` — три
процесса, — плюс чтение и sha256 рабочего файла и декодирование до трёх блобов. Ответ — четыре текста до
2 МБ каждый и массив `blocks` с копиями сторон; main проверяет результат через zod
(`apps/desktop/src/main/ipc.ts:657`), дальше идёт structured clone. `sameConflictRead` понимает, что ничего
не изменилось, уже после всего этого.

Что делаем: 0.6 (`known` → короткий ответ без `check-attr` и блобов), отказ от `blocks` в ответе.
Бюджет: при открытой вкладке и неизменном файле — не больше одного процесса git и ни одного чтения блобов
на тик (сейчас три).

### 9.2. Каждая клавиша перерисовывает лишнее

`drafts.edit` эмитит стор, на который подписаны и панель, и `CenterPane` (0.8), поэтому центр перерисовывается
на каждую клавишу. Панель пересчитывает `parsed` — разбор всего файла, 1–10 мс на 3.2 МБ, — и заново
строит карточки всех блоков. `acceptedConflictBlock` разбирает текст дважды (поиск блока и
`replaceConflictBlocks`), `delegationBlockFor` делает `text.split('\n')` на каждый выбранный блок.

Что делаем: селектор в `CenterPane` (0.8), memo-подкомпоненты панели (шапка, рейка, редактор), один разбор
на ревизию черновика с повторным использованием в `acceptedConflictBlock`, контекст по смещениям (2.3).
Бюджет: набор текста не будит `CenterPane`; на клавишу — один разбор.

### 9.3. «Changes in result» считается во время набора

`REVIEW_DIFF_DEBOUNCE_MS = 150`: каждые 150 мс документ заменяется целиком и `diffForEditor` считает диф
всего файла в основном потоке — 20–35 мс на 3.2 МБ, — плюс перерисовка CodeMirror.

Что делаем: задержка растёт с размером файла (от 300 мс, от 600 мс выше 1 МБ), пересчёт только после паузы
в наборе, а для файлов выше порога — только по кнопке `Review diff` или после `Save Result`.

### 9.4. Стек undo хранит полные копии

`MAX_UNDO = 100` в `conflictDrafts.ts` держит до ста полных текстов на путь, и каждая клавиша кладёт ещё
одну копию. На лимите 2 МБ это до ~200 МБ на один конфликтный путь, а с CodeMirror-редактором копии
растут на транзакцию.

Что делаем: склейка набора в шаги undo и лимит стека по суммарному объёму (например, 8 МБ на путь);
решение фиксируется в 1.2.

### 9.5. Черновики удалённых задач не вычищаются

`conflictDrafts.forgetTask` в проде не вызывается (0.7): записи с текстами и стеками undo живут до конца
сеанса. После 0.7 и 9.4 это перестаёт быть заметной утечкой.

### 9.6. Цена пробы маркеров

Проба (0.2) читает файлы конфликтов на каждом `statusWithCounts`. Ограничения: кэш по
`path + size + mtimeMs`, не больше 50 путей и 1 МБ на файл, пропуск при `countsOmitted`, ни одного чтения
в дешёвом `status`, переиспользование кэша в `readConflict`. Иначе статус с конфликтами начнёт читать
диск на каждом тике watcher.

### 9.7. Новый редактор

Декорации строятся один раз на ревизию черновика, виджеты с кнопками — только для блоков рядом с областью
видимости (1.4). `doc.toString()` на транзакцию стоит O(file) и кормит стек undo (9.4), поэтому текст в
стор уходит только при реальном изменении документа, как в `CodeMirrorDiffEditor`.

### 9.8. Итоговые бюджеты

- тихий рефреш при неизменном файле: ≤ 1 процесса git, 0 чтений блобов;
- набор текста: один разбор на клавишу, `CenterPane` не перерисовывается;
- «Changes in result»: не чаще раза в 300 мс и не во время набора;
- стек undo: ≤ 8 МБ на путь;
- `git.conflict.read` без `known` не трогает блобы, если хеш и индекс совпали.

## 10. Не входит

Авто-staging после сохранения, `rebase --continue` из редактора, изменение делегирования агенту,
JSON-протокол предложений агента, поддержка modify/delete и rename/delete в редакторе.
