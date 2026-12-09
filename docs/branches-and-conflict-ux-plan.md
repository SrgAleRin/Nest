> Internal development plan. Russian is fine here.

# Ветки в Source Control, копирование метаданных и прямой резолв конфликтов агентом

План объединяет три связанных улучшения Git-workflow в Nest:

1. **Просмотр и триаж веток (`Source Control → Branches`)** — отдельное subview справа со списком и деревом локальных веток (плюс опционально remote) и базовыми операциями: `Checkout`, `Rebase`, `Merge`, `Cherry-pick commit from branch`, `Delete branch`, `Compare`.
2. **Копирование имени ветки и commit message** — во всех местах, где пользователь видит ветки и коммиты.
3. **Прямой резолв конфликтов агентом** — кнопка «Resolve all conflicts with agent» в `Source Control`, возможность запустить новую агентскую сессию прямо из диалога делегирования, передача пути/списка путей вместо копирования тела файла целиком (текст уходит только при явном выборе блоков/строк), и прямое редактирование файлов на диске без JSON-протокола `Review Proposal` и без `git add`.

---

## Блок 1. Subview `Branches` в `Source Control` и операции с ветками

### 1.1. Контракт и Core (`packages/shared`, `packages/core`, `apps/desktop/src/main/ipc.ts`, `rpc/mock.ts`)

Уже существуют и переиспользуются:
- `git.branches` (возвращает `local`, `remote`, `current`, `detached`, `baseRef`, `worktreePath`, `upstream`, `ahead`, `behind`, `gone`, `tip`, `subject`, `committedAt`)
- `git.checkout` (switch на локальную/удалённую ветку и создание новой)
- `git.log` (`{ taskId, ref, limit, skip }` для просмотра коммитов выбранной ветки)
- `git.cherryPick` (возвращает `GitSequenceResult`: `completed`, `conflicted`, `operation`, `status`)
- `git.operationStatus`, `git.operationContinue`, `git.operationAbort`

Добавляем **три новых RPC**:

1. **`git.rebase`**
   - Params:
     ```ts
     {
       taskId: string;
       onto: string; // локальная или remote ветка (assertRef)
       expectedHead?: string;
       expectedBranch?: string | null;
     }
     ```
   - Result: `GitSequenceResultSchema` (`{ status, completed, conflicted, operation }`).
   - Core (`GitService.rebase`):
     - `assertNotRemoving`, `mutations.run(cwd, ...)`.
     - `assertSequenceReady(cwd, { expectedHead, expectedBranch })` — проверяет, что HEAD/ветка не уехали, рабочее дерево чистое и нет активного merge/rebase/cherry-pick/revert.
     - Проверяет, что HEAD не detached (`symbolic-ref --short -q HEAD` не null) — иначе `NestError('detached_head', ...)`.
     - Проверяет `assertRevision(cwd, onto, 'branch')`.
     - Проверяет, что `onto !== currentBranch` — иначе `NestError('same_branch', ...)`.
     - Запускает `git(cwd, ['rebase', '--no-autostash', onto])`.
     - При ошибке проверяет `readOperationState(cwd)`: если `state.operation === 'rebase'` или `state.conflicts.length > 0`, эмитит `git:changed` и возвращает `{ status, completed: false, conflicted: true, operation: 'rebase' }`. Иначе пробрасывает ошибку.
     - При успехе эмитит `git:changed` и возвращает `{ status, completed: true, conflicted: false, operation: null }`.

2. **`git.merge`**
   - Params:
     ```ts
     {
       taskId: string;
       branch: string; // локальная или remote ветка (assertRef)
       expectedHead?: string;
       expectedBranch?: string | null;
     }
     ```
   - Result: `GitSequenceResultSchema`.
   - Core (`GitService.merge`):
     - Те же проверки: `assertSequenceReady`, не detached HEAD, `assertRevision(cwd, branch, 'branch')`, `branch !== currentBranch`.
     - Запускает `git(cwd, ['merge', '--no-edit', branch])`.
     - При конфликте (`state.operation === 'merge'` или `state.conflicts.length > 0`) эмитит `git:changed` и возвращает `{ status, completed: false, conflicted: true, operation: 'merge' }`.
     - При успехе эмитит `git:changed` и возвращает `{ status, completed: true, conflicted: false, operation: null }`.

3. **`git.deleteBranch`**
   - Params:
     ```ts
     {
       taskId: string;
       branch: string;
       force?: boolean; // false → git branch -d, true → git branch -D
     }
     ```
   - Result: `GitBranchesSchema`.
   - Core (`GitService.deleteBranch`):
     - `assertRef(branch, 'branch')`, проверка существования `refs/heads/${branch}` (`branch_missing`).
     - Запрет удаления текущей ветки (`branch_is_current`).
     - Проверка `worktreePath` через `git.branches` / `for-each-ref`: если ветка checked out в другом worktree, отказ с понятным `NestError('branch_in_worktree', ...)`.
     - Запуск `git(cwd, ['branch', force ? '-D' : '-d', branch])`.
     - Если `-d` отказал из-за невлитых коммитов (`not fully merged`), бросаем типизированный `NestError('branch_not_merged', ...)` — UI сможет предложить явное подтверждение `Force delete (-D)`.
     - Эмитит `git:changed` и возвращает свежий `this.branches(taskId)`.

Во всех трёх методах: обновить `packages/shared/src/rpc.ts`, `apps/desktop/src/main/ipc.ts` и `apps/desktop/src/renderer/src/rpc/mock.ts`.

### 1.2. Модель дерева и сортировки веток (`apps/desktop/src/renderer/src/branchesTree.ts`)

Чистый тестируемый модуль (без React/DOM):
- `buildBranchTree(branches: readonly GitBranch[])`: строит иерархию папок по разделителю `/` (например `feat/auth/login` → `feat` → `auth` → лист `login` с `fullName: 'feat/auth/login'`).
- Сжатие одиночных промежуточных сегментов опционально не делаем (или делаем как в `FileTree.ts`), папки сортируются перед листьями, текущая ветка подсвечена.
- `filterBranches(branches, query)`: регистронезависимый поиск по имени ветки, `upstream` и `subject`.
- `sortBranches(branches, mode: 'recent' | 'name')`: текущая ветка всегда сверху (в flat-режиме), далее по `committedAt desc` или по имени.
- Гейты доступности операций для конкретной ветки `branchActions(branch, context)` (чистая функция с `enabled` и `disabledReason`, по образцу `gitGraphActions.ts`):
  - `checkout`: недоступно для `current` и занятых другим worktree (`worktreePath !== null`).
  - `rebase`: недоступно для `current`, при грязном дереве, при активном sequencer, при detached HEAD.
  - `merge`: те же условия, что у `rebase`.
  - `delete`: только для локальных (`!branch.remote`), недоступно для `current`, занятых worktree, а для protected (`isProtectedBranch(branch.name, baseRef)`) — либо заблокировано с объяснением, либо с усиленным предупреждением (безопаснее заблокировать удаление `main`/`master`/project `baseRef` как в `drop`, или предупреждать — зафиксируем запрет удаления текущей/занятой и предупреждение для protected).
  - `compare`: доступно для любой ветки кроме `current` (открывает `ComparePanel` с `base = branch.name`, `head = current ?? 'HEAD'`).
  - `inspect-graph`: всегда доступно (`onOpenGraph({ scope: 'ref', ref: branch.name })`).
  - `copy-name`: всегда доступно.

### 1.3. UI `BranchesPanel` и интеграция в `RightPanel` / `SourceControlPanel`

- **`RightPanel.tsx`**:
  - Расширить `BuiltInRightTab`: `'files' | 'source-control' | 'sessions' | 'compare' | 'branches'`.
  - `rightSectionOf('branches') === 'source-control'` (как у `'compare'`).
  - В `right-subhead` показывать `← Source Control` и заголовок `Branches`.
  - Передать в `BranchesPanel` нужные колбэки: `onOpenGraph`, `onOpenCompare(base, head)` (передаёт начальную пару в `ComparePanel`), `onOpenConflict`, `onOpenCommitDiff`, `onGitChanged`, `onNotify`.
- **`SourceControlPanel.tsx` и `SourceControlHeader.tsx`**:
  - В `SourceControlWorkbenchBar` добавить кнопку **`Branches`** (с `BranchIcon`) рядом с `Open diff`, `Graph`, `Compare`.
  - В `PanelMenu` (`SourceControlHeader`) добавить пункт `Branches`.
  - В Command Palette (`usePaletteCommands.ts`) добавить команду `Source Control: Branches`.
- **`BranchesPanel.tsx`**:
  - Верхняя панель: поиск (`Filter branches`), переключатель **`Tree` / `Flat`** (как в `ChangeToolbar`), переключатель сортировки (`Recent` / `Name`), кнопка `+` (создать новую ветку от текущей), кнопка `Refresh`.
  - Если в репозитории идёт merge/rebase/cherry-pick/revert — показывать тот же `SequenceBanner` (включая кнопку резолва конфликтов агентом из Блока 3).
  - Секция **Local (`N`)** (развёрнута по умолчанию) и сворачиваемая секция **Remote (`M`)** ниже.
  - Строка ветки:
    - имя (в дереве — последний сегмент, tooltip — полное имя + subject),
    - бейджи: `current`, `worktree` (с путём в tooltip), `gone`, `↑ahead / ↓behind`, относительное время,
    - quick-actions по наведению / контекстное меню (`ContextMenu`) / кнопка `…`:
      - `Checkout`
      - `Rebase current onto <branch>…` (с `ConfirmAction`; если `isProtectedBranch(currentBranch)` — явное предупреждение о перезаписи истории)
      - `Merge <branch> into current…` (с `ConfirmAction`)
      - `Compare with current`
      - `Inspect in Graph`
      - `Copy branch name`
      - `Delete branch…` (для локальных; при ошибке `branch_not_merged` показать диалог/кнопку `Force delete (-D)` с явным подтверждением)
  - **Просмотр коммитов ветки и `Cherry-pick commit from branch`**:
    - Клик по ветке выбирает её и открывает нижнюю секцию (или раскрывает блок под веткой) с последними коммитами этой ветки через `git.log({ taskId, ref: branch.name, limit: 30 })` + кнопка «Open all in Graph».
    - У каждого коммита ветки (если ветка не текущая — особенно удобно для cherry-pick):
      - subject, short hash, author, relative time,
      - действия: **`Cherry-pick`** (с `ConfirmAction`, при конфликте — переход/подсветка `SequenceBanner` + открытие первого конфликта), `Open diff`, `Copy commit message`, `Copy hash`.
    - Если при `Rebase` / `Merge` / `Cherry-pick` возник конфликт: показывается `SequenceBanner`, уведомление со списком конфликтов и переходом к резолву (ручному или через агента).

---

## Блок 2. Копирование имени ветки и commit message

Единый хелпер форматирования сообщения коммита (например в `apps/desktop/src/renderer/src/utils.ts`):
- `formatCommitMessage(commit: Pick<GitCommit, 'subject' | 'body'>): string` → `[subject.trim(), body.trim()].filter(Boolean).join('\n\n')`.

Точки в UI, где добавляем копирование (через `client.invoke('clipboard.write', { text })` + toast):

1. **Имя ветки:**
   - **`SourceControlHeader.tsx`**: компактная icon-кнопка `Copy branch name` рядом с `BranchSwitcher` (когда `status.branch` есть и не detached).
   - **`BranchSwitcher.tsx`**: кнопка/иконка копирования в `BranchRow` (рядом с `Inspect`), чтобы можно было скопировать любую локальную/удалённую ветку из дропдауна.
   - **`BranchesPanel.tsx`**: действие `Copy branch name` в контекстном меню и быстрой панели строки ветки.
   - **`GitGraphPanel.tsx`**: контекстное меню (или кнопка в popover) на ref-бейдже коммита (`Copy branch name` / `Copy tag name`) + кнопка копирования у строки в ref-пикере.
   - **`StatusBar.tsx`**: контекстное меню (ПКМ) на кнопке ветки в статус-баре → `Copy branch name` (и `Open git graph`, `Open Branches`).

2. **Commit message (и hash):**
   - **`CommitDetail.tsx`** (используется и в инспекторе `GitGraphPanel`, и в `HistoryPanel`):
     - рядом с `Copy commit hash` добавить кнопку `Copy commit message` (копирует `formatCommitMessage(commit)`).
     - на самом заголовке `commit-detail-subject` — tooltip/кнопка копирования, чтобы не искать.
   - **`gitGraphActions.ts` + `GitGraphPanel.tsx`**:
     - добавить действия `'copy-hash'` (`Copy commit hash`) и `'copy-message'` (`Copy commit message`) в `graphActions` (доступны и в контекстном меню строки коммита, и в `…` меню тулбара/инспектора; не зависят от чистоты рабочего дерева и активных операций).
     - для мультивыделения: `Copy commit hashes` (через `\n`) и `Copy commit messages` (через `\n\n`).
   - **`BranchesPanel.tsx`** (список коммитов ветки) и **`ComparePanel.tsx`** (`CommitRow`):
     - контекстное меню / кнопки действий на строке коммита: `Copy commit message`, `Copy commit hash`.

---

## Блок 3. Резолв конфликтов агентом (все файлы, новая сессия, прямая правка)

### 3.1. Изменение философии делегирования

Отказываемся полностью от старого JSON-протокола (`Review Proposal`, `parseAndValidateProposal`, вставка JSON вручную):
- Агент получает **задачу на прямое редактирование файлов на диске**, без копирования тела файла в промпт.
- **Строгий запрет на git-мутации в промпте:** агент **НЕ** выполняет `git add`, `git commit`, `git merge --continue`, `git rebase --continue`, `git cherry-pick --continue`, `git revert --continue`, `git checkout`, `git reset`, `git restore`, `git push`. Он только читает файлы/конфликты (и при необходимости `git status` / `git diff` / `git log` read-only), правит файлы на диске так, чтобы не осталось маркеров конфликта (`<<<<<<<`, `=======`, `>>>>>>>`), и кратко отчитывается о сделанных изменениях.
- После правок агента watcher (`git:changed`) автоматически обновляет `SourceControlPanel` и `ConflictResolvePanel`:
  - пользователь проверяет diff / результат в `ConflictResolvePanel` (или в `Diff`),
  - сам нажимает `Mark Resolved` (`git add`) по каждому файлу и затем `Continue` в `SequenceBanner`.

### 3.2. Три режима промпта (`packages/shared/src/conflicts.ts` и `rpc.ts`)

Расширяем `git.conflict.delegate` (или приводим его контракт в чистый вид):

- Params `git.conflict.delegate`:
  ```ts
  {
    taskId: string;
    sessionId: string;
    mode: 'all' | 'file' | 'blocks';
    operation?: ConflictOperation; // 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'other'
    /** Для mode: 'all' — список всех unmerged путей; для 'file' / 'blocks' — один путь. */
    paths: string[]; // min(1)
    instruction?: string;
    /** Только для mode: 'blocks' — выбранные пользователем блоки с диапазонами строк и фрагментами. */
    blocks?: ConflictDelegateBlock[];
  }
  ```
  - Поля `requestId` и `fileText` **удаляются** (больше нет JSON-ответа и копирования целого файла).
  - В `ipc.ts`: проверка статуса сессии должна принимать `'starting' | 'running' | 'idle'` (как `sessions.askAgent`), чтобы свежезапущенная сессия из диалога сразу работала.

- Форматирование промпта `formatConflictDelegationPrompt`:
  1. **Общий заголовок и правила (для всех 3 режимов):**
     - Описание текущей git-операции (`merge` / `rebase` / `cherry-pick` / `revert`), включая пояснение ролей при `rebase` (`ours/Current` = onto/upstream, `theirs/Incoming` = rebased commit).
     - Прямая инструкция **отредактировать файлы в рабочем дереве самостоятельно**:
       - `Resolve the merge conflicts directly by editing and saving the file(s) on disk.`
       - `Do NOT just explain or suggest how to resolve them — apply the resolution directly to the file(s).`
       - `Remove all conflict markers ("<<<<<<<", "=======", ">>>>>>>") from every resolved region.`
       - `Do NOT run git add, git commit, git rebase/merge/cherry-pick/revert --continue/--abort, git reset, git restore, git checkout, or git push. Leave the edited files unstaged so the user can review them and stage/continue manually.`
       - `Read-only git commands (git status, git diff, git log, git show) and reading related files in the repository are allowed to understand the intent of both sides.`
       - `After editing, summarize concisely what you changed in each file.`
  2. **Режим `mode: 'all'` (все конфликтные файлы):**
     - Перечисляется только список путей:
       ```text
       Conflicted files to resolve (3):
       - src/foo.ts
       - src/bar.ts
       - package.json
       ```
     - Содержимое файлов **не вставляется** в промпт — агент читает их сам.
  3. **Режим `mode: 'file'` (один файл):**
     - Указывается только путь:
       ```text
       File to resolve: src/foo.ts
       ```
     - Текст файла **не вставляется** в промпт — агент читает его сам.
  4. **Режим `mode: 'blocks'` (выбранные блоки/фрагменты):**
     - Указывается путь + **только выбранные блоки** (`lines start-end`, Current / Incoming / Base + контекст до/после), с явным указанием править только эти блоки в файле и не трогать остальные.
  5. **Опциональный блок `Additional instructions:`** — если пользователь ввёл комментарий в диалоге.

### 3.3. Диалог делегирования и создание новой сессии

Переиспользуем паттерн из `AskAgentDialog.tsx` + `useAskAgent.ts`:
- Вынести общий компонент `NewAgentSessionControl` (выбор harness + кнопка `Start <agent>`) и/или общий хук `useConflictDelegation` (аналогичный `useAskAgent`):
  - Показывает `NewAgentSessionControl` **всегда**: и когда сессий нет, и рядом с выпадающим списком существующих сессий (чтобы создать новую сессию прямо в диалоге, даже если уже открыты другие).
  - При нажатии `Start <agent>` запускается новая сессия, и как только она появляется в `eligible` (`starting | running | idle`), селектор автоматически переключается на неё (как `pendingNewSession` в `useAskAgent.ts`).
  - Пользователь видит превью ровно того промпта, который уйдёт агенту, может добавить опциональную инструкцию и нажать `Send` (или `Ctrl+Enter`), либо `Copy Prompt`.
  - После успешной отправки диалог закрывается и показывается toast `Sent to <Session>` с кнопкой `Open` (переключает на терминал этой сессии — как в `useAskAgent`), при этом пользователь остаётся там, где был, если не нажал `Open`.

### 3.4. Точки входа в UI

1. **`SourceControlPanel.tsx` / `SequenceBanner.tsx` / `ChangeSections.tsx`:**
   - В `SequenceBanner` (когда `conflicts.length > 0`): кнопка **`Resolve all with Agent`** рядом с `Continue` / `Abort`.
   - В заголовке секции **`Conflicts (N)`** в `ChangeSections.tsx`: кнопка **`Resolve all with Agent`** (сработает даже если конфликты возникли без стандартного sequencer, например при `git stash apply`).
   - Пробрасываем `harnesses`, `newSessionDefault`, `onStartSession`, `onSelectSession`, `onActivateSurface` из `App.tsx` → `RightPanel.tsx` → `SourceControlPanel.tsx` (часть пропов уже есть в `RightPanel`).
2. **`ConflictResolvePanel.tsx`:**
   - Остаются кнопки:
     - `Ask Agent to Resolve Selection` (активна при выбранных блоках — отправляет `mode: 'blocks'` с текстом только этих блоков),
     - `Ask Agent to Resolve File` (отправляет `mode: 'file'` — только путь к файлу, без тела файла).
   - Убираем полностью:
     - `ConflictProposalReview.tsx` и `ConflictProposalReview.test.tsx`,
     - поля `delegation` / `proposal` и методы `reviewProposal` / `acceptProposal` / `rejectProposal` из `state/conflictDrafts.ts` и `state/conflictDelegation.ts`,
     - `parseAndValidateProposal` из `packages/shared/src/conflicts.ts` (если больше нигде не используется).
   - Обновляем поведение на `git:changed` в `ConflictResolvePanel`:
     - если у пользователя нет несохранённого ручного черновика (`!entry.dirty`), правка файла агентом на диске автоматически и тихо подгружается в редактор (`refreshedConflictDraft` уже делает это!), конфликтные маркеры пропадают, и кнопка `Mark Resolved` становится активной;
     - если черновик был грязным, показывается существующий `conflict-external-banner` с `Reload from disk`.
   - В футере диалога вместо старой фразы про proposal пишем честно:
     `The agent edits the file(s) directly on disk and leaves them unstaged for your review.`

---

## Порядок реализации по этапам

1. **Этап 1 — Core & RPC для веток (`git.rebase`, `git.merge`, `git.deleteBranch`)**
   - `packages/shared/src/rpc.ts`, `packages/core/src/services/git.ts`, `apps/desktop/src/main/ipc.ts`, `apps/desktop/src/renderer/src/rpc/mock.ts`.
   - Unit-тесты в `packages/core/src/services/git.test.ts` (реальные временные git-репозитории: успешный rebase/merge, конфликт + continue/abort, запрет при dirty worktree / detached HEAD / same branch, delete `-d`, отказ `branch_not_merged`, force `-D`, запрет удаления текущей ветки и ветки в другом worktree).

2. **Этап 2 — Рефакторинг делегирования конфликтов (прямая правка + all files + новая сессия)**
   - Обновить `packages/shared/src/conflicts.ts`, `packages/shared/src/rpc.ts`, `apps/desktop/src/main/ipc.ts`, `apps/desktop/src/renderer/src/rpc/mock.ts`.
   - Вынести `NewAgentSessionControl` (переиспользуется в `AskAgentDialog` и `ConflictDelegationDialog`).
   - Убрать `ConflictProposalReview` и JSON-протокол; добавить `useConflictDelegation` с поддержкой `'all' | 'file' | 'blocks'` и запуска новой сессии.
   - Добавить `Resolve all with Agent` в `SequenceBanner` и секцию `Conflicts` (`ChangeSections` / `SourceControlPanel`).
   - Обновить unit-тесты (`packages/shared/src/conflicts.test.ts`, `conflictDelegation.test.ts`, `conflictDrafts.test.ts`, `ConflictDelegationDialog.test.tsx`, `ConflictResolvePanel.test.tsx`, `SourceControlPanel.test.tsx`) и E2E (`apps/desktop/e2e/conflicts.spec.ts`).

3. **Этап 3 — `BranchesPanel` (список/дерево, checkout, rebase, merge, cherry-pick, delete, compare)**
   - Чистый модуль `apps/desktop/src/renderer/src/branchesTree.ts` + unit-тесты.
   - `BranchesPanel.tsx` + интеграция в `RightPanel.tsx`, `SourceControlPanel.tsx`, `SourceControlHeader.tsx`, `ComparePanel.tsx` (передача предвыбранной пары `base/head` при переходе из `Branches`), `usePaletteCommands.ts`.
   - Стили в `styles.css`.
   - Unit-тесты для `BranchesPanel` и `RightPanel`.

4. **Этап 4 — Копирование имени ветки и commit message**
   - Хелпер `formatCommitMessage` + тесты.
   - Добавить кнопки/пункты копирования в `SourceControlHeader`, `BranchSwitcher`, `BranchesPanel`, `CommitDetail`, `GitGraphPanel` (`gitGraphActions.ts`), `ComparePanel`, `StatusBar`.
   - Обновить unit-тесты (`gitGraphActions.test.ts`, `StatusBar.test.tsx`, `SourceControlHeader.test.tsx`).

5. **Этап 5 — Верификация**
   - `pnpm typecheck`
   - `pnpm lint`
   - `pnpm test`
   - `pnpm check:language`
   - Целевой `pnpm test:e2e:dev` (как минимум `conflicts.spec.ts` и `right-panel.spec.ts`).
   - Обновить `docs/README.md` (добавить ссылку на этот внутренний план, как требует `docs/README.md`).

---

## Открытые вопросы / детали, которые стоит проверить перед кодом

- **Удаление protected веток (`main`, `master`, project `defaultBaseRef`) в `BranchesPanel`:**
  Запретить удаление полностью (как в `Drop from current branch`) или разрешать с усиленным предупреждением? Предлагаю **запрещать удаление текущей ветки, ветки занятой другим worktree и protected-веток (`main`, `master`, project `defaultBaseRef`)** с явным `disabledReason` — это соответствует текущим правилам безопасности в Nest.
- **Rebase текущей ветки, если текущая — protected (`main`/`master`):**
  Показывать явное предупреждение в `ConfirmAction` (что история локальной `main` будет переписана), но не блокировать полностью, т.к. иногда пользователь ребейзит локальный `main` на `origin/main` или другую ветку.
- **Документ `docs/merge-conflicts-plan.md`:** оставить как исторический рабочий документ (как указано в `docs/README.md`), а новые изменения зафиксированы в этом плане.
