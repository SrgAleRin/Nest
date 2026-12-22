> Internal document. Russian is fine here; see [docs/language-policy.md](language-policy.md).

Статус: реализовано (Этапы 0–4). Проверено `pnpm typecheck`, `pnpm lint`, `pnpm check:language`, `pnpm test`, `pnpm build` и E2E.

# Оптимизация старта приложения: план

## 1. Проблема

При старте Nest на Windows (особенно с несколькими проектами, активными worktree, сохранёнными сессиями и плагинами) возникает сильный пик нагрузки на CPU и диск в первые 5–15 секунд. Основные причины по анализу кода:

1. **Залп `git.exe` без глобального лимита конкурентности** (`packages/core/src/git/exec.ts`):
   - `tasks.list` (`apps/desktop/src/main/ipc.ts`) блокирует `loadInitial()` ожиданием `core.tasks.syncLinkedWorktrees()` (по 4 `git worktree list` параллельно).
   - `WorkspaceWatcher.sync()` (`apps/desktop/src/main/watcher.ts`) вызывает `gitDir()` (`git rev-parse --absolute-git-dir`) для всех проектов через `Promise.all` и сразу поднимает нативные подписки `@parcel/watcher` на все рабочие деревья и `.git`.
   - `useProjectBaseChecks` (`apps/desktop/src/renderer/src/hooks/useProjectBaseChecks.ts`) на первом рендере запускает `Promise.all` по всем проектам (`symbolic-ref`, `remote`, `for-each-ref`, `resolveBranchOrigin`).
   - `Sidebar.tsx` через 250 мс запускает 8 одновременных `gitStore.requestStatus(taskId)` в обход `BACKGROUND_CONCURRENCY = 2`, причём каждый `git.status` на worktree дополнительно запускает `mergedIntoBase()` (2–4 `git`-процесса).
   - `App.tsx` + `SourceControlPanel.tsx` на первом рендере выбранной задачи в один тик запускают и `git.status` (`retain`), и поверх него `git.statusWithCounts` (`retainCounts`), плюс `git.branches` и `git.operationStatus`.
2. **Одновременный авто-резюм всех живых сессий до создания окна**:
   - `packages/core/src/index.ts` вызывает `sessions.resumePending()` внутри `createCore()` до `createWindow()`, запуская все `resume_on_start = 1` PTY + агентские CLI + их `HarnessDiscovery` одновременно.
3. **Фоновые подсистемы стартуют в разгар загрузки**:
   - `useUsage.ts` сразу после `!loading` вызывает `usage.get` (чтение до 25 хвостов `.jsonl` Codex, `codex app-server` fallback, `gh auth token` / `gh api`).
   - `UsageHistoryService` (`initialDelayMs = 5_000`) обходит все каталоги Codex/pi/Copilot и парсит по 8 файлов параллельно без `budgetMs`.
   - `StartScreen` (`TerminalPane.tsx`) немедленно вызывает `sessions.history(taskId)`, параллельно сканируя все каталоги харнесов (включая полный обход `~/.claude/projects` и `~/.codex/sessions` + спавн `opencode session list`).
   - `PluginRuntimeManager.sync()` создаёт скрытые `BrowserWindow` для плагинов сразу при старте `main/index.ts`.
4. **Синхронный I/O на старте и монолитный бандл renderer (4.1 МБ)**:
   - В `renderer` нет `React.lazy`: CodeMirror 6, Shiki, `GitGraphPanel`, `DiffPanel`, `SettingsDialog`, `UsageStatsDialog` грузятся и парсятся на старте.
   - `HarnessRegistry.commandExistsInEnv` делает сотни/тысячи синхронных `statSync` (`хаpнесы × PATH × PATHEXT`) на первом `harness.list`.

## 2. Принятые решения

- **Ленивое возобновление сессий (lazy resume)**: при старте приложения Nest **не** поднимает все `resume_on_start = 1` сессии залпом. Сохранённые живые сессии остаются с флагом `resumeOnStart: true` и возобновляются автоматически по требованию — в момент, когда пользователь открывает (или при старте видит активной) эту вкладку. Если пользователь закрыл приложение, так и не открыв неактивную вкладку, флаг `resume_on_start = 1` сохраняется в SQLite до следующего запуска.
- **Глобальный лимит конкурентности `git` с приоритетами**: фоновые read-only операции ограничены по числу одновременных процессов и никогда не блокируют пользовательские действия/мутации.
- **Разнесение фоновых задач по таймлайну старта**: приоритет №1 — показать окно и рабочую активную задачу; всё фоновое стартует после `ready-to-show` и разнесено по времени.

## 3. Этапы реализации

### Этап 0 — Инструментирование старта
- Легковесный профилировщик старта, включаемый флагом `NEST_PROFILE_STARTUP=1`: замеры фаз main/renderer и подсчёт спавнов (`git`, `pty`, `watcher`, `plugins`) за первые 15 с.

### Этап 1 — Устранение `git`-шторма и разблокировка первого рендера
1. **Приоритетный лимитер `git` в `packages/core/src/git/exec.ts`**:
   - Двухуровневый семафор: фоновые read-only команды (`priority: 'background'` или `noOptionalLocks: true` при фоновых вызовах) ограничены (например, до 3 одновременно), foreground/мутации идут вне фоновой очереди с более высоким потолком (до 6).
2. **Неблокирующий `tasks.list`** (`apps/desktop/src/main/ipc.ts`):
   - `tasks.list` сразу возвращает строки из SQLite; `syncLinkedWorktrees()` запускается в фоне после старта (с лимитом конкурентности 2) и при нахождении новых worktree уведомляет renderer и `watcher`.
3. **Убрать дубль `git.status` + `git.statusWithCounts` на старте** (`gitSnapshot.ts`, `GitSnapshotProvider.tsx`, `SourceControlPanel.tsx`):
   - Поддержка `retain(taskId, { counts: true })` / `useGitSnapshot(taskId, { counts: true })` (или единого первого чтения с учётом `counts`), чтобы при монтировании `SourceControlPanel` выполнялся ровно один `git.statusWithCounts`.
4. **Троттлинг первичной загрузки статусов в `Sidebar.tsx`**:
   - Убрать залп из 8 `gitStore.requestStatus(taskId)` через 250 мс; использовать `gitStore.scheduleBackgroundRefresh` (`BACKGROUND_CONCURRENCY = 2`) со стартовой паузой (~800 мс).
5. **Отложенный и ограниченный `useProjectBaseChecks`** (`useProjectBaseChecks.ts`):
   - Отложить первичный проход (~1.5 с после загрузки), ограничить конкурентность (2 проекта одновременно), проверять выбранный проект первым.
6. **Оптимизация `WorkspaceWatcher`** (`apps/desktop/src/main/watcher.ts`, `main/index.ts`):
   - Fast-path в `gitDirFor(repoPath)`: проверка `<repo>/.git` через `lstat` без спавна `git rev-parse`, fallback на `gitDir()` только для файлов-указателей/симлинков.
   - Явный `backend: 'windows'` на `win32` в `subscribe()`, чтобы `@parcel/watcher` не запускал синхронную `popen`-пробу `watchman` на каждую подписку.
   - Запуск первичного `watcher.sync()` после `ready-to-show` с приоритетом активного таска и уступкой event loop между подписками.

### Этап 2 — Lazy resume сессий и оптимизация `HarnessDiscovery`
1. **Lazy resume** (`packages/shared/src/rpc.ts`, `packages/core/src/services/rows.ts`, `packages/core/src/services/sessions.ts`, `packages/core/src/index.ts`, `apps/desktop/src/main/index.ts`, `apps/desktop/src/main/ipc.ts`, `apps/desktop/src/renderer/src/hooks/useSessionLifecycle.ts`):
   - Экспортировать `resumeOnStart: boolean` в `Session`.
   - Добавить опциональный `auto?: boolean` в `sessions.resume` RPC.
   - В `createCore()` сделать опцию `autoResumeSessions` (в desktop main — `false`, в core-тестах сохранена совместимость).
   - В `useSessionLifecycle` автоматически вызывать `sessions.resume({ sessionId, auto: true })` при выборе вкладки с `resumeOnStart && status === 'exited'`.
   - Для auto-resume не запускать `HarnessDiscovery` на `t = 0` (`runNow = false`), первая попытка — по первому таймеру.
2. **Оптимизация `HarnessDiscovery` и `StartScreen`** (`packages/core/src/harness/discovery.ts`, `packages/core/src/services/sessions.ts`, `apps/desktop/src/renderer/src/components/TerminalPane.tsx`):
   - `findClaude`: сначала проверять `path.join(root, encodeCwd(cwd))`, избегая полного обхода `~/.claude/projects`, если лимит уже достигнут или нужный id найден.
   - `findCodex`: обходить подкаталоги `YYYY/MM/DD` от новых к старым и прерывать обход по достижении `HISTORY_SCAN_LIMIT` / `targetId`.
   - `StartScreen`: отложить `loadHarnessHistory` (~600 мс) после монтирования; в `SessionService.history()` ограничить параллелизм сканирования харнесов (например, 2).

### Этап 3 — Разнесение фоновых подсистем по времени
1. **`useUsage`** (`apps/desktop/src/renderer/src/hooks/useUsage.ts`): отложить первый `usage.get` на 8 с после загрузки оболочки (ручной `refresh()` по-прежнему мгновенный).
2. **`UsageHistoryService`** (`packages/core/src/services/usage-history.ts`, `usage-history-codex.ts`):
   - Увеличить `initialDelayMs` с `5_000` до `25_000`.
   - В фоновых проходах передавать `budgetMs` (например, `400 ms`) и уменьшить фоновый `batchSize` (2–4), продолжая недоиндексированные файлы на следующем тике с паузой, а в `usage-history-codex.ts` пропускать каталоги `YYYY/MM/DD` старше `retentionDays`.
3. **`PluginRuntimeManager`** (`apps/desktop/src/main/index.ts`, `apps/desktop/src/main/pluginHost.ts`):
   - Запускать `pluginRuntime.sync()` после `ready-to-show` (с небольшой задержкой ~1 с и последовательным стартом окон плагинов).

### Этап 4 — Облегчение стартового бандла и синхронных проверок
1. **Code-splitting renderer (`React.lazy`)**:
   - Вынести в lazy-чанки `DiffPanel`, `BranchDiffPanel`, `ConflictResolvePanel`, `GitGraphPanel`, `FilePreviewPanel`, `ComparePanel`, `BranchesPanel`, `SettingsDialog`, `UsageStatsDialog`, `CommandPalette`, `NewTaskDialog`.
2. **Кэш-индекс `PATH` в `HarnessRegistry`** (`packages/core/src/harness/registry.ts`):
   - Один `readdirSync` по уникальным директориям `PATH` (вместо `N_harnesses × N_dirs × N_pathext` вызовов `statSync`), сбрасывается в `invalidate()`.

## 4. Критерии приёмки

- `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm check:language` зелёные.
- `pnpm build` собирается; размер главного стартового чанка renderer заметно уменьшен (отделены CodeMirror / Shiki / тяжёлые панели и диалоги).
- При старте с несколькими проектами и несколькими ранее живыми сессиями:
  - Окно появляется и рендерит список проектов/задач без ожидания `git worktree list`.
  - Возобновляется только активная видимая вкладка; остальные сессии остаются в ожидании до клика по ним.
  - Пиковое число параллельных `git.exe` на старте ограничено и не вызывает всплеск 100% CPU.
  - E2E (`pnpm test:e2e:dev`) и визуальная проверка приложения проходят без регрессий.
