> Internal document. Russian is fine here; see [docs/language-policy.md](language-policy.md).

Статус: реализован на ветке `feat/worktree-ux` (задачи T1–T10, см. §7). Четыре независимых дефекта UX
вокруг worktree: внешние worktree, существующая ветка, фоновое создание, фоновое удаление. Код,
идентификаторы, строки UI и комментарии — только на английском (AGENTS.md, language-policy).

Правила, которые план не нарушает: `packages/core` без `electron` и нативных модулей; новый RPC — это три
правки (`packages/shared/src/rpc.ts`, `apps/desktop/src/main/ipc.ts`, вызов в renderer) плюс стаб в
`apps/desktop/src/renderer/src/rpc/mock.ts`; каждый путь проверяется на принадлежность зарегистрированному
проекту; `NestError` со стабильным snake_case-кодом; основная рабочая копия (`kind === 'checkout'`) неприкосновенна.

---

## 1. Что происходит сейчас

### 1.1 Внешний worktree не попадает в дерево

| Факт | Где |
| --- | --- |
| Синхронизация linked-worktree выполняется **один раз за жизнь процесса**: `initialWorktrees` мемоизируется, `tasks.list` её только дожидается | `apps/desktop/src/main/ipc.ts:118-125` |
| Второй вызов `syncLinkedWorktrees` ничего не делает, если worktree появился уже после старта | `packages/core/src/services/tasks.ts:275-305`, `packages/core/src/git/worktrees.ts:31-97` |
| Add Project на папку worktree упирается в отказ: `projects.add` бросает `linked_worktree`, `projects.import` — `skipped: linked_worktree` | `packages/core/src/services/projects.ts:118-135, 549-570, 253-260` |
| Discovery на корне worktree даёт `candidates: []`, `enclosingRepoPath: null` и только warning «Select its main checkout to add this worktree» | `packages/core/src/git/discover-projects.ts:249-257` |
| В диалоге `no-results` кнопка «Add enclosing repository» рисуется только при `enclosingRepoPath && !complete`, то есть для worktree её нет вообще — тупик | `apps/desktop/src/renderer/src/components/sidebar/ImportProjectsDialog.tsx:101-112`, `apps/desktop/src/renderer/src/hooks/useTaskLifecycle.ts:235-288` |

Итог: worktree, созданный из внешнего терминала при открытом Nest, не виден до перезапуска приложения, а
через Add Project его не добавить.

### 1.2 Нельзя создать worktree на существующую ветку

`planBranch` помечает явное имя, которое уже есть в git, как `branch_exists` (`tasks.ts:659-700`),
`assertPlanUsable` превращает это в ошибку (`tasks.ts:721-737`), `createTask` дублирует проверку после
fetch (`tasks.ts:408-412`), а `blockedReason` в диалоге блокирует обе кнопки
(`apps/desktop/src/renderer/src/newTask.ts:56-77`). Режима «взять существующую ветку» нет ни в
`tasks.preview`, ни в `tasks.create` (`packages/shared/src/rpc.ts:85-114, 181-213`).

### 1.3 Создание в фоне есть, но неочевидно

Фон уже реализован: закрытие модалки не отменяет операцию, прогресс живёт в дереве
(`state/taskOperations.ts`, `sidebar/PendingTaskRow.tsx`, `Sidebar.tsx:1082-1088`, `App.tsx:600-616`).
Проблема в подаче: пока `busy`, в подвале остаются две ghost-кнопки `Close` и `Cancel`
(`NewTaskDialog.tsx:444-470`), у модалки нет ни прогресс-строки, ни объяснения, что окно можно закрыть;
клик по оверлею закрывает молча (`NewTaskDialog.tsx:201`). Кнопки выглядят неактивными, и пользователь
не понимает, что работа уже идёт в фоне.

### 1.4 Удаление блокирует приложение

`DeleteTaskDialog` остаётся открытым на всё время `tasks.remove`: `Cancel` заблокирован, `Escape` и клик
по оверлею игнорируются при `busy` (`sidebar/DeleteTaskDialog.tsx:130-155, 205-258`), а
`confirmDeleteTask` ждёт RPC (`hooks/useTaskLifecycle.ts:684-737`). Сам `remove` на Windows делает до пяти
попыток с паузами, плюс `beforeRemove` останавливает PTY, плюс `beforeRemoveTask` снимает watcher
(`packages/core/src/services/tasks.ts:789-905`, `apps/desktop/src/main/ipc.ts:135-142`).

---

## 2. Цели и границы

Цели:

1. Любой живой linked-worktree зарегистрированного проекта можно показать в дереве без перезапуска —
   явным действием и через Add Project.
2. Worktree можно создать на уже существующей локальной ветке, если она не занята другим worktree.
3. Фоновое создание читается как фоновое: явная кнопка «в фон», прогресс в дереве, понятная отмена.
4. Удаление worktree не блокирует UI: подтверждение — модалка, сама операция — фон с индикацией в дереве.

Не-цели: автоматический импорт чужих worktree без подтверждения; удаление worktree, созданных вне Nest,
при снятии проекта; переделка `git worktree` в асинхронную очередь в main.

---

## 3. Работы

### W1. Показать внешний worktree в дереве

**W1.1. Discovery должен знать главный checkout worktree.**
`packages/core/src/git/discover-projects.ts`: для `kind: 'linked_worktree'` (и `nested_inside_repo` с
`isLinkedWorktree`) на глубине 0 вычислять `mainCheckoutPath` из `gitCommonDir` (родитель каталога `.git`),
подтверждая его через `inspectGitDirectory(...)` → `kind: 'main'`; иначе путь не считается валидным.
Результат: `enclosingRepoPath = mainCheckoutPath` (существующее поле, без новой схемы) и новый флаг
`rootIsLinkedWorktree: boolean`. Warning `linked_worktree` оставить, но текст сменить на
«This folder is a worktree of <main checkout>. Nest can add it to that project.»
`packages/core/src/services/projects.ts::discover` прокидывает флаг в `ProjectDiscoveryResult`
(плюс `enclosingProjectId`, который уже есть).

**W1.2. Add Project на папку worktree.**
`hooks/useTaskLifecycle.ts::addProjectPath`: если `discovery.rootIsLinkedWorktree`:
- `enclosingProjectId` есть → вызвать новый `tasks.adoptWorktree { path }`, выбрать задачу, тост
  `Added worktree <name> to <project>`;
- проекта нет → новый режим диалога `linked-worktree` в `ImportProjectsDialog`: «Add <repo> and its
  worktree» → `projects.add(enclosingRepoPath)` (существующий `onAfterAdd` уже регистрирует linked
  worktrees, `packages/core/src/index.ts:83`) → выбрать задачу worktree, а не checkout.

**W1.3. Новый RPC `tasks.adoptWorktree` (точечно, без синхронизации всего).**
- `packages/shared/src/rpc.ts`: `params: { path }`, `result: TaskSchema`.
- `packages/core/src/services/tasks.ts`: `adoptWorktree(worktreePath)` — `inspectGitDirectory` →
  `linked_worktree`; главный checkout → `projects.findByPath`; иначе `NestError('worktree_project_missing')`;
  путь должен присутствовать в `listLinkedWorktrees(project.path, knownPaths)` (эта функция уже
  отсекает prunable/чужие/неживые) — иначе `NestError('not_a_linked_worktree')`; если путь уже занят
  строкой задачи — вернуть эту задачу (adopt идемпотентен, ошибки нет); вставка через существующие
  `nextTaskSlug` + `insertWorktreeTask` (`services/worktree-task.ts`), `baseRef: null`, затем `emit`
  `task:updated` не нужен — вернуть задачу, renderer делает `upsert`.
- `apps/desktop/src/main/ipc.ts`: handler + `tasksChanged()`; стаб в `rpc/mock.ts`.

**W1.4. Явное действие «Rescan worktrees».**
- `packages/shared/src/rpc.ts`: `tasks.syncWorktrees { projectId?: id }` → `{ changed: boolean }`.
- `ipc.ts`: `core.tasks.syncLinkedWorktrees()` (или `registerLinkedWorktrees(project)` при `projectId`),
  `tasksChanged()` при `changed`. Мемоизацию `initialWorktrees` в `tasks.list` оставить как стартовую.
- UI: пункт `Rescan worktrees` в `sidebar/ProjectContextMenu.tsx` и команда палитры
  `worktree:rescan` (`hooks/usePaletteCommands.ts`); после ответа — `refreshAll()` и тост
  `Found N new worktrees` / `No new worktrees`.
- Опционально (отдельным коммитом): повторный скан при возврате фокуса окна, с дебаунсом 5 с и только
  для видимых проектов.

### W2. Worktree на существующую ветку

**W2.1. Контракт.** `packages/shared/src/rpc.ts`: в `tasks.preview` и `tasks.create` добавить
`reuseBranch?: boolean` (по умолчанию `false` — поведение не меняется). В `TaskPreviewSchema` добавить:
`branchExists: boolean`, `branchInUse: boolean`, `branchWorktreePath: string | null`,
`branchReusable: boolean` (существует и нигде не зачекаучена). `branchAvailable`/`branchError` сохраняют
смысл «пригодно для выбранного режима».

**W2.2. Ядро.** `packages/core/src/services/tasks.ts`:
- `planBranch(project, slug, requested, reuseBranch)`: при `reuseBranch` имя обязательно и должно
  существовать (`branch_missing` иначе); занятость проверять через существующий `branchInUse` +
  `git worktree list --porcelain`; занято → код `branch_in_use` с путём в сообщении. Без `reuseBranch`
  текущий `branch_exists` сохраняется (это подсказка для UI, а не тупик).
- `createTask`: при `reuseBranch` — `git worktree add <workspacePath> <branch>` (без `-b`, без
  `--no-track`), базовый ref не резолвится и не проверяется; `rollbackCreate` вызывается с
  `created.branch: false`, чтобы существующая ветка никогда не удалялась при откате/аборте
  (`tasks.ts:341, 423, 458, 490`).
- `abort`/`remove` без изменений: `deleteTaskBranch` и так удаляет ветку только по явному флагу.

**W2.3. Диалог.** `NewTaskDialog.tsx`: переключатель `New branch` / `Existing branch`; в режиме
`Existing branch` поле базовой ветки скрыто, имя ветки вводится вручную, а превью сообщает, существует
ли ветка и кто её держит (выпадающий список локальных веток — возможное расширение, в MVP не делаем).
Если ветка существует, но режим `New branch` — вместо блокировки
показывать действие «Use existing branch» (переключает режим). `newTask.ts::blockedReason` обновить:
`branch_in_use` блокирует, `branch_exists` в режиме `New branch` — нет.

### W3. Фоновое создание должно читаться как фоновое

Изменения только в renderer:

- `NewTaskDialog.tsx`, состояние `busy`: подвал показывает строку прогресса (спиннер + `STEP_LABELS[step]`
  + предупреждение), основную кнопку **`Run in background`** (закрывает окно, операция продолжается) и
  вторичную `Cancel creation` (аборт). Подсказка под прогрессом: «Creating keeps running after you close
  this window — watch the row in the tree.» Клик по оверлею и `Escape` при `busy` = «в фон», с тостом
  `Creating <title> in the background`.
- `PendingTaskRow.tsx`: строка должна быть видна всегда (в том числе в свёрнутой группе проекта —
  проверить `sidebarPlan.ts:327, 804`), показывать шаг и кнопку отмены с `title="Cancel creation"`.
- `useTaskLifecycle.ts::createTask`: по завершении, если диалог закрыт, тост с действием `Open`
  (выбрать задачу); ошибка — тост, а не потерянное сообщение.

### W4. Удаление worktree в фоне

- `hooks/useTaskLifecycle.ts`: новое состояние `removingTasks: Record<taskId, true>`; `confirmDeleteTask`
  больше не держит модалку: сразу `setDeleteTaskTarget(null)`, помечает задачу удаляемой и запускает
  `tasks.remove` в фоне. Успех → убрать строку, `forgetTaskViews`, `refreshAll`, тост `Deleted <title>`.
  Ошибка → снять пометку, тост с сообщением; задача остаётся в дереве, её можно удалить снова.
- `App.tsx` / `Sidebar.tsx`: карточка удаляемой задачи получает индикатор `Deleting…` (тот же
  `task-spinner`, что у `PendingTaskRow`), её контекстное меню и выбор заблокированы, повторный
  `tasks.remove` не отправляется.
- `DeleteTaskDialog.tsx`: убрать `busy`-блокировку `Escape`/оверлея/`Cancel` — диалог закрывается сразу
  после подтверждения; `busy` остаётся только на время чтения `git.status` (это короткая операция).
- Изменить поведение dirty-fallback: сейчас `confirmDeleteTask` молча повторяет удаление с `force`
  (`useTaskLifecycle.ts:720-733`). В фоне это опасно — при `workspace_dirty` не форсировать, а открыть
  диалог заново с явной кнопкой `Force delete worktree`.
- `ipc.ts`: `tasks.remove` без изменений; двойное удаление вернёт `task_not_found` — renderer трактует
  это как успех.

---

## 4. Порядок и коммиты

Независимы: W1, W2, W3, W4. Рекомендуемый порядок — W3 → W4 (общий паттерн «фоновая операция + строка в
дереве»), затем W1, затем W2. Каждый пункт — отдельный Conventional Commit на английском:

```
fix(worktree): show linked worktrees created outside Nest
feat(tasks): create a worktree from an existing branch
fix(ui): make background task creation explicit
fix(ui): run worktree deletion in the background
```

Обновление `docs/architecture.md` — только если меняется решение (фоновая модель удаления и новые RPC
в контракте). Иначе достаточно этого плана.

## 5. Тесты и критерии приёмки

Core (`packages/core/test`):

- `discovery.test.ts`: worktree в корне → `enclosingRepoPath` = главный checkout, `rootIsLinkedWorktree`;
  вложенная папка worktree — то же; не-worktree — без изменений.
- `composite-projects.test.ts`: `adoptWorktree` регистрирует живой worktree, отказывает для чужого
  репозитория, для уже зарегистрированного пути и для исчезнувшего worktree; повторный
  `syncLinkedWorktrees` после ручного добавления возвращает `false`.
- `tasks.test.ts`: создание на существующую ветку (worktree на этой ветке, новая ветка не создаётся);
  отказ `branch_in_use`, когда ветка зачекаучена в другом worktree; откат при ошибке/аборте не удаляет
  существующую ветку.

Renderer:

- `newTask.test.ts` / `NewTaskDialog.test.tsx`: `blockedReason` для `branch_exists` / `branch_in_use`;
  подвал при `busy` (тексты `Run in background`, `Cancel creation`); режим `Existing branch`.
- `useTaskLifecycle` / `sidebar`: состояние `removing` (строка помечена, повторного RPC нет).
- `rpc/mock.ts` + `mock.test.ts`: стабы `tasks.adoptWorktree`, `tasks.syncWorktrees`, `reuseBranch`.

E2E (`apps/desktop/e2e`): `composite-projects.spec.ts` — Add Project на папку worktree;
`worktree-creation.spec.ts` — создание на существующую ветку и фоновое создание;
`workflow.spec.ts` / `left-panel.spec.ts` — удаление в фоне (модалка закрыта, строка исчезает).

Готово, когда: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm check:language` зелёные, и по пунктам:

1. Worktree, созданный из терминала при открытом Nest, появляется в дереве через `Rescan worktrees` и
   через Add Project на его папку; для незарегистрированного репозитория предлагается добавить его
   вместе с worktree.
2. В диалоге можно выбрать существующую локальную ветку и получить worktree на ней; занятая ветка
   отклоняется с понятным сообщением.
3. Во время создания видна кнопка `Run in background`, прогресс — в дереве, отмена доступна и в окне, и
   в строке.
4. После подтверждения удаления модалка закрывается сразу, строка показывает `Deleting…`, остальное
   дерево и терминалы остаются работоспособными; ошибка удаления не теряется.

## 6. Риски

- W1: `gitCommonDir` может указывать на нестандартное расположение (bare-репозиторий, `gitdir`-файл) —
  поэтому main checkout подтверждается повторным `inspectGitDirectory`, а не вычисляется строкой.
- W1: повторная регистрация того же пути через алиасы (junction, 8.3) — закрывается `listLinkedWorktrees`,
  который сравнивает `realpath`.
- W2: занятость ветки определяется и по строкам задач, и по `git worktree list`; нечитаемый список
  считается «занято» (как уже сделано в `branchInUse`).
- W4: молчаливый `--force` в фоне недопустим — dirty-ветка всегда требует явного подтверждения.
- W3/W4: фоновая операция переживает закрытие окна только как состояние renderer; при перезапуске Nest
  строка исчезнет, а core доработает операцию до конца. Для W4 это означает, что после рестарта
  исчезнувшая строка восстановится, если `git worktree remove` не успел завершиться.

## 7. Итог реализации

Ветка `feat/worktree-ux`, задачи T1–T10, по одному коммиту на задачу плюс merge-коммиты.

| Задача | Что сделано |
| --- | --- |
| T1 | `resolveMainCheckout`, `rootIsLinkedWorktree` и `enclosingRepoPath` для linked worktree в `discoverProjects` |
| T2 | Контракт: `tasks.adoptWorktree`, `tasks.syncWorktrees`, `reuseBranch`, четыре поля превью, флаг discovery |
| T3 | Диалог создания при `busy`: `Run in background`, `Cancel creation`, блок прогресса, `aria-busy`, Escape |
| T4 | Фоновое удаление: `state/taskRemovals.ts`, строка `Deleting…`, переоткрытие диалога вместо молчаливого `--force` |
| T5 | `TaskService.adoptWorktree` + `syncWorktrees`, флаг в `projects.discover` |
| T6 | `reuseBranch` в `planBranch`/`createTask`/`preview`, откат без удаления чужой ветки |
| T7 | IPC-хендлеры `tasks.adoptWorktree` и `tasks.syncWorktrees` |
| T8a | `adoptWorktree` идемпотентен: уже зарегистрированный worktree возвращает свою задачу |
| T8 | Add Project на папку worktree, режим диалога `linked-worktree`, `Rescan worktrees` в меню и палитре, мок |
| T9 | Переключатель `New branch` / `Existing branch`, действие `Use existing branch`, проброс `reuseBranch`, мок |
| T10 | Pending-строки в свёрнутых группах, тост с действием `Open`, честный тост повторного adopt |

Отклонения от плана:

- `adoptWorktree` не бросает `worktree_already_registered`, а возвращает существующую задачу (T8a): так
  повторное добавление worktree не выглядит ошибкой.
- В режиме `Existing branch` имя ветки вводится вручную; список локальных веток не делали.
- Тост `Creating <title> in the background` при закрытии окна не делали: вместо него успешный тост получил
  действие `Open` (T10).
- Автоматический рескан при возврате фокуса окна (W1.4, «опционально») не делали.

### 7.1. Сопутствующие задачи (инфраструктура и устойчивость удаления)

| Задача | Что сделано |
| --- | --- |
| T11 | Спеки `left-panel`/`workflow` приведены в соответствие с фоновым удалением; подпись радиокнопки `New branch` больше не содержит «base branch» (иначе `getByLabel('Base branch')` ловил два элемента) |
| T13 | Нативные вызовы `@parcel/watcher` ограничены 5 с: зависший `unsubscribe` больше не блокирует цепочку |
| T14 | «Надгробие» в watcher'е на время удаления + ограниченный `rm` (15 с) |
| T15b | На время удаления никто не запускает git внутри workspace (`task_removing`), рендерер не опрашивает такую задачу |
| T15 | Уборка временных папок в e2e с повторами до 30 с; `Quit` дожидается `watcher.close()` |
| T17 | Устаревшая спека `right-panel` переведена на композер Ask Agent |
| T17b | Все спеки запускаются через `electronArgs()` (12 мест в 8 файлах) |
| — | `test:e2e` сначала упаковывает приложение: packaged-спеки больше не гоняют протухший бинарь |

### 7.2. Проверки

`pnpm typecheck`, `pnpm lint`, `pnpm check:language` и `pnpm test` (shared 132, core 638 + 2 skipped,
desktop 1328) — зелёные.

E2E в чистом окружении: падений на уборке временных папок и на удалении worktree нет. Оставшиеся падения
воспроизводятся только в песочницах агентов и на машине координатора:

- `git-graph-drop.spec.ts:171` — MSYS `sh.exe`, которым git запускает редактор интерактивного rebase,
  падает с `0xC0000022` внутри песочницы; история не меняется, ядро дропа покрыто тестами;
- `composite-projects.spec.ts` — временный корень внутри linked worktree: discovery честно сообщает
  `rootIsLinkedWorktree`, вне репозитория поведение обычное;
- `EPERM` при уборке временных папок и на удалении worktree на машине координатора — внешние процессы
  (`opencode.exe`, `github-mcp-server.exe`) держат хендлы на временных каталогах (проверено Sysinternals
  Handle); на `main` шаг удаления в том же окружении тоже не завершается.
