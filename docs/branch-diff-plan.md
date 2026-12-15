> Internal development plan. Russian is fine here.

# Вкладка `Branch Diff` (PR-просмотр изменений текущей ветки)

План проектирования новой центральной вкладки **`Branch Diff`** в духе Bitbucket PR Diff: слева — дерево всех изменённых в ветке файлов и выбор базы/коммита, справа — область изменений на базе `CodeMirrorDiffEditor` с поддержкой `Ask Agent`.

---

## Зафиксированные решения

1. **Расположение:** вкладка инструмента в `CenterPane` (`branch-diff` в `CenterToolTabs`), рядом с `Diff`, `Graph`, `File`, `Conflict`. Слои в центре по-прежнему скрываются через CSS (`display: none`), живые терминалы не размонтируются, состояние вкладки хранится per-task в `centerTabs.ts`.
2. **Охват изменений по умолчанию:** **вся работа в ветке** — от точки ответвления (`merge-base(baseRef, HEAD)`) до текущего `working tree` (включая `staged`, `unstaged` и `untracked` файлы). В верхнем селекторе можно также переключиться на просмотр конкретного коммита ветки.
3. **Diff-вьюер и `Ask Agent`:** основной рендер — **`CodeMirrorDiffEditor`** (`@codemirror/merge` `unifiedMergeView`: сворачиваемый контекст `^`/`v`, inline word-diff, поиск `Ctrl+F`, подсветка синтаксиса). Возможность **`Ask Agent`** сохраняется — как для всего файла, так и для выделенных строк/блока. Для бинарных и слишком больших файлов (`> 512 KiB`) используется лёгкий fallback.
4. **Базовая ветка:** по умолчанию сравниваем с базовой веткой, от которой бранчевались (`task.baseRef`, иначе базовая ветка проекта/репозитория — **без** сравнения запушенной ветки со своим же `upstream`), с возможностью вручную выбрать любую другую базу прямо внутри вкладки. Если в качестве базы выбрана локальная ветка, у которой соответствующий remote/origin ушёл вперёд (или разошёлся), показываем явную пометку, что база неактуальна относительно `origin`, с быстрой кнопкой переключения базы на `origin/<branch>`.
5. **Точка входа в `Source Control`:** в `SourceControlWorkbenchBar` кнопка **`Open diff`** заменяется на **`Branch diff`**.

---

## Блок 1. Shared-контракт и Core (`packages/shared`, `packages/core`, `apps/desktop/src/main/ipc.ts`)

### 1.1. Определение базовой ветки по умолчанию

Сейчас `GitService.resolveCompareBase` (`packages/core/src/services/git.ts`) первым приоритетом берёт `upstream` текущей ветки. Для ветки, уже запушенной в `origin/<branch>`, это даёт `upstream === origin/<branch>` и сравнение ветки с самой собой (`0` изменений).

Выделяем явную резолюцию базы для ветки задачи (можно переиспользовать и в `resolveDiffBase`):
1. `task.baseRef` (если задан, существует в git и не совпадает с текущей веткой).
2. `project.defaultBaseRef` (если задана и не совпадает с текущей веткой).
3. `origin/HEAD` (через `git symbolic-ref --short -q refs/remotes/origin/HEAD`), если не равна текущей ветке.
4. Первая найденная из `origin/main`, `origin/master`, `main`, `master`, отличная от текущей ветки.
5. Если пользователь сам переключил базу в пикере — используется выбранная им ветка/ревизия.

### 1.2. Новые схемы и RPC-методы

В `packages/shared/src/git.ts` и `packages/shared/src/rpc.ts` добавляем три метода:

1. **`git.branchDiffSummary`**
   - **Params:**
     ```ts
     {
       taskId: string;
       base?: string;       // опционально; если не передано — core сам выбирает базовую ветку
       commitHash?: string; // опционально; для просмотра одного коммита из селектора
     }
     ```
   - **Result (`GitBranchDiffSummary`):**
     ```ts
     {
       base: string | null;          // фактически использованная база (null для unborn)
       resolvedBaseName: string | null; // подсказка базы по умолчанию для UI
       baseRemoteStatus: {           // заполнено, если `base` — локальная ветка, у которой найден upstream или origin/<base>
         remoteRef: string;          // например, "origin/main"
         remoteAhead: number;        // сколько новых коммитов есть в remoteRef, которых нет в локальной base
         remoteBehind: number;       // сколько локальных коммитов есть в base, которых нет в remoteRef
         gone: boolean;              // upstream удалён на remote
       } | null;
       headLabel: string;            // имя текущей ветки или 'HEAD'
       mergeBase: string | null;     // SHA merge-base(base, HEAD)
       ahead: number;
       behind: number;
       commits: GitCommit[];         // коммиты base..HEAD (до MAX_COMPARE_COMMITS)
       commitsTruncated: boolean;
       uncommittedCount: number;     // сколько файлов имеют staged/unstaged/untracked правки
       files: GitBranchDiffFile[];   // объединённый список изменений
       totalFiles: number;
       truncated: boolean;           // защита на огромных диффах (MAX_COMPARE_FILES = 2000)
     }
     ```
   - Элемент `GitBranchDiffFile`:
     ```ts
     {
       path: string;
       oldPath: string | null;
       status: DiffFileStatus;       // 'modified' | 'added' | 'deleted' | 'renamed' | 'unknown'
       additions: number | null;
       deletions: number | null;
       binary: boolean;
       uncommitted: boolean;         // есть локальные изменения сверх HEAD (staged/unstaged/untracked)
     }
     ```
   - **Как считает Core (`GitService.branchDiffSummary`):**
     - **Режим «Вся работа» (`commitHash` не задан):**
       - Если репозиторий `unborn` (нет `HEAD`), изменения собираются только из `status` (staged/untracked).
       - Иначе находим `mergeBase = git merge-base <base> HEAD`. Берём `diffFrom = mergeBase ?? base`.
       - Выполняем `git diff --numstat -z -M --no-color <diffFrom>` и `git diff --name-status -z -M --no-color <diffFrom>` **без второго ref** — тогда Git сравнивает `<diffFrom>` напрямую с working tree включая index (то есть все коммиты ветки + staged + unstaged схлопнуты в итоговый чистый diff ветки).
       - Отдельно читаем `status` (`readStatusResult`) и добавляем `untracked`-файлы как `status: 'added'`, `uncommitted: true`, подсчитывая строки (с тем же лимитом `MAX_COUNTED_UNTRACKED` и проверкой на бинарность).
       - Помечаем `uncommitted: true` для всех путей, присутствующих в `git status` (`staged || unstaged || untracked`), чтобы в дереве было видно, какие файлы ещё не закоммичены.
     - **Проверка свежести локальной базы (`baseRemoteStatus`):**
       - Если `base` — локальная ветка (не `refs/remotes/...` и не хеш), определяем её удалённую пару: сначала configured `upstream` (из `git for-each-ref` / `git.branches`), иначе при наличии — `origin/<base>`.
       - Без сетевых запросов (по локально известным refs) считаем `git rev-list --left-right --count <base>...<remoteRef>`, возвращаем `remoteAhead` (на сколько коммитов обновился `origin`) и `remoteBehind` (на сколько локальная `base` ушла вперёд). Если `base` уже является remote-веткой (`origin/main`), `baseRemoteStatus = null`.
     - **Режим «Конкретный коммит» (`commitHash` задан):**
       - Берём список коммита относительно первого родителя (`EMPTY_TREE` для root-коммита), `uncommitted: false`.

2. **`git.branchDiffFile`** (данные для `CodeMirrorDiffEditor` по одному выбранному файлу)
   - **Params:**
     ```ts
     {
       taskId: string;
       base: string;
       path: string;
       oldPath?: string | null;
       commitHash?: string;          // если выбран конкретный коммит
     }
     ```
   - **Result (`GitBranchDiffFileContent`):**
     ```ts
     {
       path: string;
       oldPath: string | null;
       status: DiffFileStatus;
       oldText: string;              // содержимое на стороне базы ("" для added/untracked)
       newText: string;              // содержимое на стороне HEAD/working tree ("" для deleted)
       binary: boolean;
       tooLarge: boolean;            // > MAX_DIFF_EDIT_BYTES (512 KiB) — сигнал для fallback
       editable: boolean;            // true для живых файлов в режиме «Вся работа» (при желании)
       fileHash: string | null;      // sha256 файла на диске (если читался с диска)
       fromRef: string | null;       // фактический SHA mergeBase или parent-коммита (для Ask Agent)
       toRef: string | null;         // null = working tree, либо SHA коммита
     }
     ```
   - **Как читает Core (`GitService.branchDiffFile`):**
     - Обязательные проверки безопасности: `assertNotRemoving`, `assertInsideWorkspace(cwd, path)` и `assertRevisionPath` для `oldPath`, `assertRef` для `base`/`commitHash`.
     - `oldText`: читается через `showBlob(cwd, "${fromRef}:${oldPath ?? path}")`; если файла там нет (`added`/`untracked`) → `""`. Если есть `\0` → `{ binary: true }`, если размер `> MAX_DIFF_EDIT_BYTES` → `{ tooLarge: true }`.
     - `newText`:
       - Если задан `commitHash` → `showBlob(cwd, "${commitHash}:${path}")`.
       - Если режим «Вся работа» → пробуем прочитать с диска (`readDiffEditFile(cwd, path)`). Если на диске файла нет (`deleted`) → `""` (`status: 'deleted'`). Если на диске бинарный или `> 512 KiB` → `{ binary: true }` / `{ tooLarge: true }`.

3. **`git.branchDiffSearch`** (для кнопки/режима `Search changes` по тексту изменений во всей ветке)
   - **Params:** `{ taskId: string; base: string; query: string; commitHash?: string }`
   - **Result:** `{ matches: Array<{ path: string; line: number; text: string }> }` (ограничено, например, до 200 совпадений).
   - **Реализация:** `git diff -S <query>` / проход по unified diff (`--unified=0` с ограничением размера вывода), либо в первой фазе клиентский поиск в текущем файле (`Ctrl+F` в CodeMirror) + фильтрация дерева файлов, а `git.branchDiffSearch` — вторым шагом этого же плана.

### 1.3. IPC и Mock
- Зарегистрировать новые методы в `apps/desktop/src/main/ipc.ts` и в `apps/desktop/src/renderer/src/rpc/mock.ts` (чтобы unit/UI-тесты работали без Electron).

---

## Блок 2. Состояние, вкладки и кэш (`apps/desktop/src/renderer/src/state/`)

### 2.1. `centerTabs.ts`
- Расширить `CenterTabId`:
  ```ts
  export type CenterTabId = 'diff' | 'branch-diff' | 'graph' | 'file' | 'conflict';
  ```
- Добавить тип состояния `BranchDiffTarget`:
  ```ts
  export interface BranchDiffTarget {
    /** Базовая ветка; null = автоопределяемая базовая ветка задачи. */
    base: string | null;
    /** true, если пользователь сам выбрал базу (автосид не перезаписывает). */
    baseTouched: boolean;
    /** Выбранный коммит из ветки, или null для всей работы (merge-base → working tree). */
    commitHash: string | null;
    /** Текущий выбранный в дереве файл. */
    selectedPath: string | null;
  }
  ```
- В `TaskCenterState`:
  - `branchDiffOpen: boolean;`
  - `branchDiffTarget: BranchDiffTarget;` (по умолчанию `{ base: null, baseTouched: false, commitHash: null, selectedPath: null }`).
- Действия стора:
  - `openBranchDiff(taskId, partial?)` — открывает и активирует вкладку `branch-diff`;
  - `updateBranchDiff(taskId, partial)` — обновляет `base`, `commitHash` или `selectedPath`;
  - `closeCenterTab(taskId, 'branch-diff')` — закрывает вкладку и возвращает фокус в терминал (сохраняя или сбрасывая `branchDiffOpen = false`; выбранную `base` можно либо сбрасывать, либо запоминать — при желании запоминаем `base` на сессию задачи).
- В `CenterToolTabs` (`TerminalTabs.tsx`): добавить вкладку `{ id: 'branch-diff', label: 'Branch Diff', title: 'All changes in the current branch vs base' }`.

### 2.2. `diffCache.ts` и layout-настройки
- Добавить в `diffCache.ts` секции для `branchDiffSummary` и `branchDiffFile` с привязкой к `refreshKey` (инвалидируются при `git:changed` и очищаются в `clearTask`).
- Создать `apps/desktop/src/renderer/src/branchDiffLayout.ts` (по аналогии с `leftPanelLayout.ts` / `gitGraphLayout.ts`): хранение в `localStorage` ширины левого дерева (`180–460 px`, по умолчанию `260 px`) и флага `treeCollapsed` (`boolean`).

---

## Блок 3. Архитектура UI: `BranchDiffPanel` и адаптация `CodeMirrorDiffEditor`

### 3.1. Макет компонента `BranchDiffPanel.tsx`

Двухпанельный layout внутри `<div className={centerLayerClass(surface, 'branch-diff')}>`:

```text
┌─ Левая панель (resizable, сворачиваемая) ─┬─ Правая панель (область изменений) ──────────────┐
│ [All branch changes (N commits) ▾]        │ [<] path / to / File.tsx [📋] [MODIFIED] +12 -4  │
│ Base: [vs main ▾] [↻]                     │     [↑ File] [↓ File] [↑ Chunk] [↓ Chunk]      │
│ [Filter file tree...] [Search changes]    │     [Whitespace] [Wrap] [Open file] [Ask Agent]  │
├───────────────────────────────────────────┼──────────────────────────────────────────────────┤
│ ▼ src/components                          │  ^  142 142  const foo = ...                   │
│   [M] BranchDiffPanel.tsx  •  +42 -5      │  -  143    - oldLine()                         │
│   [A] branchDiffLayout.ts     +38         │  +      143+ newLine()                         │
│   ...                                     │  v                                               │
└───────────────────────────────────────────┴──────────────────────────────────────────────────┘
```

#### Левая панель
1. **Селектор области («All changes…»):**
   - Первый пункт: `All branch changes` (подзаголовок: `N commits` + `, M uncommitted`, если есть локальные правки).
   - Далее список коммитов ветки (`summary.commits`): при клике на коммит правое дерево и diff показывают изменения этого коммита (`commitHash`).
2. **Выбор базы (`CompareRefPicker`) и индикатор актуальности `origin`:**
   - По умолчанию подставлена `summary.resolvedBaseName` (`task.baseRef` / `main` / `origin/main`).
   - Смена ветки в пикере ставит `baseTouched: true` и перезагружает `git.branchDiffSummary` + текущий файл.
   - Кнопки `Fetch` (обновить remote refs по явному клику, как в `ComparePanel`) и `Refresh` (`↻`). Сеть на открытии вкладки не дёргается.
   - **Пометка об обновлённом `origin` (`summary.baseRemoteStatus`):**
     - Если выбрана локальная база и `remoteAhead > 0` (например, после `fetch` ветка `origin/main` ушла вперёд на 3 коммита, а локальный `main` не подтянут), под селектором базы выводится ненавязчивая жёлтая/информационная плашка:
       - `origin/main updated (+3)` (или `origin/main diverged (+3 / -1)`, если `remoteBehind > 0`; либо `upstream gone`, если `gone === true`).
       - Тултип/пояснение: сравнение идёт с локальной версией ветки, а не с актуальным `origin`.
       - Кнопка в одно действие **`Compare with origin/main`** (переключает `base` на `origin/main` с `baseTouched: true`, не трогая локальную ветку пользователя на диске).
     - Если `remoteAhead === 0 && remoteBehind > 0`, тихая подсказка, что локальная база опережает `origin` (`+1 local ahead of origin/main`).
3. **Фильтр и поиск:**
   - `Filter file tree` — мгновенная фильтрация `summary.files` по `path` и `oldPath` (передаёт `forceExpand={filter !== ''}` в `FileTree`, сбрасывается по `Esc`).
   - `Search changes` — кнопка/инпут для поиска по содержимому изменений (открывает поиск в текущем `CodeMirror` по `Ctrl+F`, а после реализации `git.branchDiffSearch` — показывает выпадающий/встроенный список совпадений по всем изменённым файлам ветки с переходом к файлу и строке).
4. **Дерево файлов (`FileTree`):**
   - Переиспользует `FileTree.tsx` + `storageKey={`nest.branchDiffTree:${taskId}`}`.
   - Каждая строка: `diffStatusLetter` (`M`/`A`/`D`/`R`), `TreeFileIcon`, имя файла, индикатор `•` (если `uncommitted === true`), счётчики `+N -M` (или `bin`).
   - Активный файл выделен, при смене по кнопкам `Prev/Next file` вызывается `revealTarget` в `FileTree`.
   - Клавиатурная навигация `↑`/`↓` в фокусе дерева.

#### Правая панель
1. **Заголовок файла:**
   - Кнопка `<` / `>` для сворачивания/разворачивания левого дерева (экономия места, если открыты оба боковых сайдбара Nest).
   - Кликабельные/читаемые хлебные крошки пути (`a / b / File.tsx`) + кнопка `CopyIcon` (копирует путь через `clipboard.write`).
   - Статус (`MODIFIED` / `ADDED` / `DELETED` / `RENAMED ← oldPath`) и `+N / -M`.
   - Кнопки навигации и инструментов:
     - `Prev file` / `Next file`;
     - `Prev change` / `Next change` (делегируется `CodeMirrorDiffHandle`);
     - `Show whitespace`, `Word wrap`, `Open file` (открывает файл в `FilePreviewPanel` на текущей строке курсора, отключено для `deleted`);
     - **`Ask Agent`** (открывает `AskAgentDialog` — по умолчанию с текущим файлом, либо с выделенным фрагментом текста в редакторе!).
2. **Область Diff на `CodeMirrorDiffEditor`:**
   - **Ключевое рефакторинг-решение по `CodeMirrorDiffEditor.tsx`:**
     Сейчас `CodeMirrorDiffEditor` жёстко привязан к `git.readDiffEdit` и `diffDrafts` (умеет читать только существующий файл на диске и всегда показывает панель сохранения `Saved/Discard/Save`).
     Чтобы не дублировать настройку CodeMirror (`unifiedMergeView`, `collapseUnchanged`, `loadDiffLanguage`, `diffEditorTheme`, `search`, `chunkNavigationState`), выносим/добавляем в `CodeMirrorDiffEditor` (или общий внутренний `CodeMirrorDiffView`):
     - вход `snapshot?: { oldText: string; newText: string; binary?: boolean; tooLarge?: boolean }` (внешний read-only снимок из `git.branchDiffFile`);
     - `readOnly: true` и скрытие `Save/Discard` бара (или отображение компактного тулбара без редактирования; при желании позже можно включить inline-edit для живых файлов, не меняя интерфейс панели);
     - поддержку `onSelectionChange` / gutter `+` или selection-pill **`Ask Agent`**!
   - **Как работает `Ask Agent` внутри `CodeMirrorDiffEditor`:**
     1. **Кнопка `Ask Agent` в шапке файла** (всегда доступна): если в CodeMirror есть непустое выделение — передаёт выделенный диапазон строк и текст; если выделения нет — спрашивает про весь файл относительно `base` (через `AskFileContext` или расширение `AskWorkspaceFileContext` с указанием `base`..`head`).
     2. **Быстрая кнопка при выделении текста в редакторе** (по аналогии с `TerminalPane` / `FilePreviewPanel`) + контекстный вызов с конкретным диапазоном строк (`startLine`–`endLine` + `excerpt`): пользователь выделяет строки в диффе → жмёт `Ask Agent` (или `Ctrl+Shift+A`) → открывается `AskAgentDialog` с прикреплённым путём, диапазоном строк и цитатой.
     3. **(Опционально / в том же стиле)** сохранение существующего `commentsExtension` для review comments, если сравниваем `working tree` (можно привязать к `mode: 'base'`, а для режима просмотра коммита отключать).
   - **Fallback для `binary` и `tooLarge`:**
     - `binary === true` → `EmptyState` («Binary file changed in this branch» + счётчики если есть).
     - `tooLarge === true` → загрузка unified patch через `git.compareDiff({ base, head, path })` / `git.diff({ mode: 'base', path })` и рендер через лёгкий `renderCompareRow` из `DiffPanel.tsx` (с `Ask Agent` на файле/ханке/строке).

---

## Блок 4. Интеграция в `Source Control`, `App.tsx`, `CommandPalette` и обновление тестов

1. **`SourceControlPanel.tsx` & `RightPanel.tsx` & `App.tsx`:**
   - В `SourceControlWorkbenchBar` заменить первую кнопку `Open diff` на **`Branch diff`** (`onOpenBranchDiff`, иконка `DiffSplitIcon` или `CompareArrowsIcon`), оставив `Graph`, `Compare`, `Branches`.
   - `App.tsx` пробрасывает `onOpenBranchDiff={() => selectedTaskId && centerTabs.openBranchDiff(selectedTaskId)}`.
   - В `SourceControlHeader.tsx` (меню `…`), `TerminalPane.tsx` (стартовый экран) и `usePaletteCommands.ts` (`Ctrl+Shift+P`):
     - добавить команду `Branch diff` (`Open branch diff`);
     - `Open diff` (рабочий diff) сохранить в Command Palette / стартовом экране / меню, чтобы существующий рабочий Diff оставался доступен по клику на файл в `Source Control` и через палитру.
2. **Обновление существующих тестов под замену кнопки:**
   - `apps/desktop/src/renderer/src/components/SourceControlPanel.test.tsx` — проверить наличие `Branch diff` вместо `Open diff` в `SourceControlWorkbenchBar`.
   - `apps/desktop/e2e/right-panel.spec.ts` и `apps/desktop/e2e/huge-repo-perf.spec.ts` — адаптировать сценарии, которые нажимали кнопку `Open diff` в `SourceControlWorkbenchBar` (переключить их на кнопку в меню/палитре или на `Branch diff` в зависимости от смысла теста).

---

## Блок 5. Поэтапный порядок реализации

### Этап 1. Core + Shared + IPC
- Реализовать `resolveBranchDiffBase`, `GitService.branchDiffSummary`, `GitService.branchDiffFile` в `packages/core/src/services/git.ts`.
- Добавить Zod-схемы и контракты в `packages/shared/src/git.ts` и `packages/shared/src/rpc.ts`.
- Подключить в `apps/desktop/src/main/ipc.ts` и `apps/desktop/src/renderer/src/rpc/mock.ts`.
- **Тесты:** unit-тесты в `packages/core/src/services/git.test.ts` (запушенная ветка со своим upstream не сравнивается сама с собой; коммиты + staged + unstaged + untracked; `baseRemoteStatus` при опережающем/разошедшемся/удалённом `origin/<base>`; rename/delete/add; binary и `> 512 KiB`; path traversal и unborn repo).

### Этап 2. Renderer State & Cache
- Расширить `centerTabs.ts` (`branch-diff`, `BranchDiffTarget`), `TerminalTabs.tsx` (`CenterToolTabs`), `diffCache.ts`, создать `branchDiffLayout.ts`.
- **Тесты:** `centerTabs.test.ts`, `diffCache.test.ts`.

### Этап 3. `CodeMirrorDiffEditor` + `BranchDiffPanel` + `Ask Agent`
- Выделить/дополнить в `CodeMirrorDiffEditor.tsx` поддержку внешнего read-only снимка (`oldText`/`newText`), отслеживания выделения строк и команды `Ask Agent` (плюс обновление `state/askAgent.ts`, если нужен формат контекста для branch diff).
- Реализовать `BranchDiffPanel.tsx`: левое дерево (`FileTree` + `CompareRefPicker` + селектор коммита + фильтр), правый header (хлебные крошки, копирование пути, навигация по файлам/чанкам, `Open file`, `Ask Agent`), `CodeMirrorDiffEditor` + fallback для `binary`/`tooLarge`, обновление при `refreshKey` (`git:changed`) с сохранением выбранного файла.
- Добавить стили в `styles.css`.
- **Тесты:** unit-тесты `BranchDiffPanel` (выбор файла, смена базы, отображение плашки `origin updated` и переключение на `origin/<base>`, фильтрация дерева, fallback для binary/tooLarge, вызов `Ask Agent`).

### Этап 4. Встраивание в `CenterPane`, `SourceControl` и поиск по изменениям
- Встроить слой `branch-diff` в `CenterPane.tsx`.
- Заменить кнопку `Open diff` на `Branch diff` в `SourceControlWorkbenchBar`, добавить команду в `usePaletteCommands.ts`.
- Добавить `git.branchDiffSearch` (для кнопки `Search changes` по всему диффу ветки).
- Обновить `SourceControlPanel.test.tsx` и e2e-тесты; написать новый e2e-сценарий для `Branch Diff`.
- Финальная проверка: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm check:language`, `pnpm test:e2e:dev`.
