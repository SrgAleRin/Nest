# Редактирование по месту в Diff на базе `@codemirror/merge` — план разработки

> Internal document. Russian is fine here; see [docs/language-policy.md](../docs/language-policy.md).

Статус: реализован (этапы 1–6; визуальная и E2E-проверка пройдены).
База осмотра: текущий `DiffPanel.tsx` + `DiffLineEditor.tsx` (включая незакоммиченные правки в рабочем дереве) и реализация в Orca (`DiffViewer` / `CombinedDiffViewer` на Monaco DiffEditor).

Соблюдать правила репозитория из [AGENTS.md](../AGENTS.md):

- код, идентификаторы, комментарии в коде и строки UI — **только на английском**;
- `packages/core` остаётся чистым Node без `electron` и нативных модулей;
- нативные npm-зависимости не добавляются (`@codemirror/*` — чистый JS/ESM, записи в `asarUnpack` не нужны);
- каждый изменённый метод RPC проходит через `packages/shared/src/rpc.ts`, `apps/desktop/src/main/ipc.ts`, renderer и `apps/desktop/src/renderer/src/rpc/mock.ts`;
- критерий завершения реализации: зелёные `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm check:language` и целевые Playwright-тесты (`apps/desktop/e2e/diff.spec.ts`, `apps/desktop/e2e/right-panel.spec.ts`).

---

## 1. Цель и модель работы (по образцу Orca)

Убрать дополнительную боковую панель `.diff-file-editor` («Working file») и ограниченный однострочный редактор по кнопке карандаша, сделав сам diff редактируемым **по месту** для всех изменений, которые ещё не попали в коммит и присутствуют в рабочем дереве:

| Поверхность / режим | Редактируемость | Что редактируется |
| --- | --- | --- |
| `WorkingDiffPanel` — `unstaged` | **Редактируемый по месту** (кроме `deleted`, `binary`, конфликтов, файлов > `MAX_DIFF_EDIT_BYTES`) | Рабочий файл на диске относительно индекса (`:0:<path>`) |
| `WorkingDiffPanel` — `both` (секция `!file.staged`) | **Редактируемый по месту** | Рабочий файл на диске относительно индекса |
| `WorkingDiffPanel` — `both` (секция `file.staged`) | Read-only | Индекс относительно `HEAD` |
| `WorkingDiffPanel` — `staged` | Read-only | Индекс относительно `HEAD` |
| `WorkingDiffPanel` — `base` (`!file.staged`) | **Редактируемый по месту** | Рабочий файл на диске относительно `baseRef` |
| `HistoryDiffPanel`, `CompareDiffPanel` | Read-only | Зафиксированные коммиты / сравнение веток |

Полезные улучшения из текущего незакоммиченного рабочего дерева (`DiffOverview` справа, автоскролл к первому изменению `useInitialDiffScroll`, `worktreeLineCount`) сохраняются и интегрируются с новым редактором.

---

## 2. Выбор стека: почему `@codemirror/merge`, а не `monaco-editor`

В Orca используется Monaco `DiffEditor` (`originalEditable: false`, `readOnly: !editable`, `hideUnchangedRegions`, `Ctrl+S` по модифицируемой стороне). В Nest в [docs/right-panel-review-plan.md](right-panel-review-plan.md) зафиксировано ограничение не тянуть тяжёлый `monaco-editor` с воркерами и сложной синхронизацией тем.

`@codemirror/merge` (CodeMirror 6) закрывает те же пользовательские сценарии без Monaco:

- **Единый редактор по месту:** `unifiedMergeView` отображает удалённые/добавленные строки и даёт курсор, выделение, многострочное редактирование, undo/redo (`Ctrl+Z`/`Ctrl+Y`) прямо в diff; при желании позже добавляется `MergeView` для `Side-by-side`.
- **Сворачивание неизменённых областей:** встроенный `collapseUnchanged` (аналог `hideUnchangedRegions` в Orca) с раскрытием по клику и настраиваемым контекстом.
- **Синхронизация с темой и настройками Nest:** стилизуется через CSS-переменные (`--diff-font`, `--diff-font-size`, `--diff-line-height`, `--density`, `--green`, `--red`, `--panel`, `--text`), включая extension-темы.
- **Виджеты и gutter:** `Decoration.widget({ block: true })` и `gutter()` позволяют встраивать `CommentThread`, `CommentComposer` и кнопку `+` прямо в строки CodeMirror.
- **Поиск и шорткаты:** `@codemirror/search` (`Ctrl+F` по открытому файлу), стандартная обработка `Escape` и `Ctrl+S`.

Планируемые пакеты (в `apps/desktop`):

- `@codemirror/state`, `@codemirror/view`, `@codemirror/language`, `@codemirror/commands`, `@codemirror/search`, `@codemirror/merge`
- языковые грамматики с ленивым `import()` по расширению файла (аналогично `apps/desktop/src/renderer/src/highlight.ts`): `@codemirror/lang-javascript` (JS/JSX/TS/TSX), `@codemirror/lang-json`, `@codemirror/lang-css`, `@codemirror/lang-html`, `@codemirror/lang-markdown`, `@codemirror/lang-python`, `@codemirror/lang-rust`, `@codemirror/lang-go`, `@codemirror/lang-sql`, `@codemirror/lang-yaml`.

---

## 3. Архитектура и ключевые детали

### 3.1 Бэкенд: чтение пары `(originalText, text)` и возврат `fileHash`

Сейчас `git.readDiffEdit` (`packages/core/src/services/git.ts`) возвращает только `{ text, fileHash }` рабочего файла, а `sidesFor` / `readSideLines` (`packages/core/src/git/sides.ts`) уже знают, откуда брать левую сторону для каждого режима (`:0:<path>` для `unstaged`/`both`, `<baseRef>:<path>` для `base`).

Что нужно доработать:

1. Расширить `git.readDiffEdit` (параметры: `taskId`, `path`, `mode`, опционально `oldPath` для переименований):
   - возвращать `originalText: string` (содержимое левой/базовой стороны с нормализованными `\n`, либо `''` для нового/untracked файла и `unborn` HEAD);
   - возвращать `text: string`, `fileHash: string` рабочего файла (из `readDiffEditFile` без искажения BOM и `CRLF`/`LF` при последующем сохранении);
   - если размер файла > `MAX_DIFF_EDIT_BYTES` (512 KiB), бинарный файл или смешанные переводы строк — возвращать предсказуемый код ошибки (`diff_edit_too_large` / `diff_edit_unsupported`), на который UI переключается в read-only просмотр с пояснением.
2. Обновить `git.saveDiffEdit` (в `packages/shared/src/rpc.ts` и `packages/core/src/services/git.ts`):
   - возвращать `{ fileHash: string }` нового содержимого на диске, чтобы редактор сразу обновлял свой `expectedHash` после `Ctrl+S` без race condition с повторным чтением.

### 3.2 Жизненный цикл черновика, защита от watcher и конфликт записи

- Пока в редакторе есть несохранённые правки (`dirty === true`):
  - фоновые события `git:changed` / увеличение `refreshKey` от `@parcel/watcher` **не перезаписывают** буфер CodeMirror;
  - обновляется только `originalText`, если изменился индекс/база (без сброса пользовательского текста в `modified`);
  - в шапке файла отображаются индикатор `Unsaved`, кнопки `Save` (`Ctrl+S`) и `Discard changes` (с подтверждением).
- При конфликте `diff_edit_stale` (файл изменился на диске извне, например агентом в терминале):
  - не терять набранный текст; показать баннер с выбором `Reload from disk` или `Overwrite file` (поверх свежего `fileHash`).
- Хранение несохранённых черновиков в store (по аналогии с `conflictDrafts.ts`, ключ `taskId + path + mode`):
  - переключение на другую вкладку (например, в терминал к агенту) и возврат в `Diff` не теряют набранный черновик;
  - переключение режима сравнения (`unstaged` ↔ `staged`) или закрытие задачи при `dirty` предупреждает пользователя.

### 3.3 Комментарии, `Undo change` и `DiffOverview`

- **Комментарии (`ReviewComment`):**
  - Привязка inline-комментариев и формы создания (`CommentComposer`) через `StateField` с `Decoration.widget({ block: true, side: 1 })` под нужной строкой документа.
  - В левом gutter рядом с номером строки — кнопка `+` по hover и поддержка `Shift+click` для диапазона строк.
  - Поведение `OutsidePatchNotes` и `commentPlacement.ts` сохраняется без изменений.
- **Откат изменения (`Undo change`):**
  - Встроенный revert чанка в `@codemirror/merge` откатывает изменение прямо в буфере документа (с сохранением истории `Ctrl+Z`); при чистом файле можно также сохранять напрямую или вызывать существующий `git.discardChange`.
- **Навигация и `DiffOverview`:**
  - Кнопки `Previous change` / `Next change` в `DiffHead` вызывают переход по чанкам редактора (`goToNextChunk` / `goToPreviousChunk`).
  - Полоса `DiffOverview` справа строится по позициям чанков и скроллит `EditorView` к нужной строке.

---

## 4. Поэтапный план работ

### Этап 1. Контракт и Core (`packages/shared`, `packages/core`, `main/ipc.ts`, `mock.ts`)

**Файлы:**
- `packages/shared/src/files.ts`, `packages/shared/src/rpc.ts`
- `packages/core/src/git/sides.ts`, `packages/core/src/git/diff-edit.ts`, `packages/core/src/services/git.ts`
- `packages/core/test/diff-modes.test.ts`
- `apps/desktop/src/main/ipc.ts`, `apps/desktop/src/renderer/src/rpc/mock.ts`

**Задачи:**
1. Добавить `originalText` в `DiffEditSnapshotSchema` и поддержку `oldPath` в `git.readDiffEdit`; переиспользовать `sidesFor` для чтения базовой стороны (`index` / `baseRef`, пустая строка для untracked и unborn HEAD).
2. Возвращать `{ fileHash }` из `git.saveDiffEdit` и `saveDiffEditFile`.
3. Добавить юнит-тесты в `packages/core/test/diff-modes.test.ts`: `unstaged`, `both`, `base`, untracked, rename (`oldPath`), unborn HEAD, сохранение BOM/CRLF и проверка `diff_edit_stale`.

### Этап 2. Базовый компонент `CodeMirrorDiffEditor` и тема (`apps/desktop/src/renderer`)

**Файлы:**
- `apps/desktop/package.json`
- `apps/desktop/src/renderer/src/diffEditor/languages.ts`
- `apps/desktop/src/renderer/src/diffEditor/theme.ts`
- `apps/desktop/src/renderer/src/components/CodeMirrorDiffEditor.tsx`
- `apps/desktop/src/renderer/src/diffTarget.css`, `apps/desktop/src/renderer/src/styles.css`

**Задачи:**
1. Установить пакеты `@codemirror/*`.
2. Реализовать ленивую загрузку грамматик по расширению/имени файла (`languages.ts`, по аналогии с `highlight.ts`).
3. Собрать тему `EditorView` поверх CSS-переменных Nest (`dark`/`dim`/`light` + кастомные цвета акцента/темы) и `HighlightStyle`.
4. Реализовать `CodeMirrorDiffEditor`:
   - `unifiedMergeView` (`collapseUnchanged`, `gutter: true`, `highlightChanges: true`, `syntaxHighlightDeletions: true`);
   - режим `readOnly` (для `staged`, удалённых, крупных/неподдерживаемых файлов);
   - сохранение по `Ctrl+S` / `Cmd+S`, `Discard`, защита от перезаписи при `dirty === true`, обработка конфликта `diff_edit_stale` (`Reload` / `Overwrite`);
   - `Ctrl+F` внутри редактора, корректная изоляция `Escape` (не сбрасывает выбор файла и не закрывает вкладку при активном фокусе в редакторе).
5. Добавить хранилище черновиков `apps/desktop/src/renderer/src/state/diffDrafts.ts` (и unit-тесты для него).

### Этап 3. Интеграция в однофайловый `WorkingDiffPanel` и удаление доп. панели

**Файлы:**
- `apps/desktop/src/renderer/src/components/DiffPanel.tsx`
- `apps/desktop/src/renderer/src/diffTarget.css`
- удаление `DiffLineEditor.tsx` (или перевод всех мест на новый редактор)

**Задачи:**
1. Полностью удалить `.diff-workspace-editable`, `.diff-file-editor`, `editableFile` и боковую панель «Working file» из `DiffPanel.tsx` и `diffTarget.css`.
2. При открытии одного редактируемого файла (`targetPath !== null` и `!targetFile.staged && !targetFile.binary && targetFile.status !== 'deleted'`) рендерить `CodeMirrorDiffEditor` на всю область `.diff-body`.
3. Подключить к нему `Previous change` / `Next change` в `DiffHead`, полосу `DiffOverview` справа и `Stage` / `Unstage` в шапке файла.
4. При ошибке чтения для редактирования (`diff_edit_too_large` / `diff_edit_unsupported`) автоматически показывать read-only виртуализированный diff с ненавязчивой плашкой, почему редактирование недоступно.

### Этап 4. Inline-комментарии и range-выделение внутри `CodeMirrorDiffEditor`

**Файлы:**
- `apps/desktop/src/renderer/src/diffEditor/commentsExtension.ts`
- `apps/desktop/src/renderer/src/components/CodeMirrorDiffEditor.tsx`
- `apps/desktop/src/renderer/src/components/DiffPanel.tsx`

**Задачи:**
1. Реализовать CodeMirror-расширение:
   - gutter с кнопкой `+` на строках `new` (и на удалённых чанках `old`, если комментарии на `old` сторону поддерживаются в этом режиме);
   - `Shift+click` для диапазона `line..endLine` с подсветкой выбранного диапазона;
   - block-виджеты для `CommentThread` (Send, Edit, Resolve, Delete) и `CommentComposer` с сохранением фокуса при наборе текста.
2. Покрыть чистую логику маппинга строк/чанк-позиций unit-тестами.

### Этап 5. Редактирование по месту в режиме «All files» (`targetPath === null`)

**Файлы:**
- `apps/desktop/src/renderer/src/components/DiffPanel.tsx`
- `apps/desktop/src/renderer/src/components/CodeMirrorDiffSection.tsx` (новый компонент секции)

**Задачи:**
1. В режиме «All files» в `WorkingDiffPanel` заменить однострочное редактирование по карандашу на секционный список файлов (по аналогии с `CombinedDiffViewer` в Orca):
   - каждая секция файла может сворачиваться/разворачиваться;
   - для редактируемых файлов лениво (по попаданию в viewport / раскрытию, с общим бюджетом одновременных загрузок) подгружается `CodeMirrorDiffEditor` с редактированием по месту;
   - для `staged`, `binary`, `deleted` и слишком больших файлов используется read-only представление.
2. Сохранить поведение `OutsidePatchNotes` и навигацию по изменениям между файлами.

### Этап 6. Тестирование, E2E и документация

**Файлы:**
- `apps/desktop/e2e/diff.spec.ts`, `apps/desktop/e2e/right-panel.spec.ts`
- `docs/architecture.md` (обновить строку про стек Diff в §1 после реализации, если решение принято окончательно)

**Задачи:**
1. Обновить E2E-сценарии в `apps/desktop/e2e/diff.spec.ts`:
   - отсутствие дополнительной панели `.diff-file-editor`;
   - редактирование по месту прямо в diff (одиночный файл и «All files»), сохранение по `Ctrl+S`, проверка сохранения `CRLF`/содержимого на диске;
   - read-only для `staged` и коммитов;
   - сохранение черновика при фоновом изменении соседнего файла и конфликт при изменении этого же файла на диске;
   - inline-комментарии (`+`, `Shift+click`, отправка, редактирование) внутри нового редактора;
   - навигация `Previous/Next change` и `DiffOverview`.
2. Прогнать полный набор проверок: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm check:language` и E2E (`diff.spec.ts`, `right-panel.spec.ts`).

---

## 5. Риски и на что обратить внимание при реализации

1. **Комментарии на удалённые строки (`side: 'old'`) в `unifiedMergeView`:** deleted-чанки в CodeMirror рисуются как виджеты, а не строки документа. Если нужно вешать комментарии и на `del`-строки (как сейчас в `DiffPanel.tsx`), кнопку `+` и `CommentThread` нужно уметь привязывать не только к строкам `new`-документа, но и к строкам внутри deleted-чанка.
2. **Производительность в режиме «All files»:** нельзя монтировать 50+ экземпляров `EditorView` одновременно. Нужна виртуализация секций (`@tanstack/react-virtual`) + автосворачивание или отложенная загрузка крупных файлов, а при лимите байтов/строк — мгновенный фолбэк в лёгкий read-only рендер.
3. **Разделение CRLF/BOM:** `CodeMirror` внутри работает с `\n`; преобразование обратно в исходный `eol` и `hasBom` уже корректно делает `saveDiffEditFile` на стороне `packages/core` — важно не менять это поведение.
