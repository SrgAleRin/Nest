> Internal document. Russian is fine here; see [docs/language-policy.md](language-policy.md).

Статус: план, ничего не реализовано. Панель `Resources` — это `examples/plugins/system-monitor/main.js`
(v0.3.0, едет в `resources/plugins/system-monitor`, подключается в `apps/desktop/electron-builder.yml`).

# Resources: группировка по проектам, таскам и вкладкам — план

## Проблема

- Плагин видит только `pid / parentPid / name / CPU / RAM / disk` (`system:processes`). Командные строки
  хост намеренно не читает, поэтому связи «процесс → вкладка → таска → проект» нет вообще.
- «Launched by Nest» — плоский DFS на 58 строк: `cmd.exe → node.exe → codex.exe` подряд, без имён тасок
  и вкладок. В одну кучу свалены терминалы, агенты, git и собственный PowerShell-хелпер панели.
- Две несвязанные таблицы («Nest's own» и «Launched by Nest») с разными колонками; полезного уровня
  (таска, вкладка) нет.
- Нет контейнеров и сворачивания: детали (каждый процесс) показаны сразу, итогов по смыслу нет.

## Целевая структура

```
System Resources
▾ Machine                         CPU · Memory · Disk            (как сейчас, но свёрнуто)
▾ Nest app          1.3 GB · 5 proc · 4.1% CPU
    ▸ Electron processes (Browser, Tab, GPU, Network)   — по запросу
▾ Projects
  ▾ MyProject / fix-login        2.1 GB · 58 proc · 0.0% CPU · 4.8 KB/s
      ▸ codex · Fix login          700 MB · 12 proc
      ▸ powershell · Terminal       90 MB · 3 proc
          ▸ процессы вкладки (cmd → node → codex)       — по запросу
  ▸ Other project / other-task   …
▸ Nest background (git, хелперы, conhost)               — свёрнуто
▸ Machine processes              CPU | Memory | Disk    — как сейчас, свёрнуто
```

## Ключевое: без хоста не обойтись

Чтобы группировать «как в Nest», хост должен отдать корень каждой живой сессии (pid PTY) и подписи.
Сейчас `PtyProcess` в `packages/core/src/services/sessions.ts` даже не хранит `pid` (у `node-pty` он есть).

Новая capability `workspace:read` — отдельная, а не расширение `system:processes`: названия тасок и
вкладок — пользовательские данные, их надо одобрять явно.

```
nest.workspace.getSessions() → {
  sessions: [{ sessionId, taskId, projectId, projectName, taskTitle,
               title, harnessId, harnessLabel, status, rootPid }],
  backgroundPids: number[]        // потомки Nest, не попавшие ни в одну сессию
}
```

## Этапы

| #   | Что                                                                                                                                                                                                                                                 | Файлы                                                                                               |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 1   | Контракт: capability `workspace:read`, схема ответа, сообщение `workspace:sessions`, UI-узел `section` (`id`, `title`, `value?`, `tone?`, `open?`, `command?`, `args?`, `children`)                                                                 | `packages/shared/src/plugins.ts`, `plugins.test.ts`                                                 |
| 2   | Ядро: `PtyProcess.pid`; `SessionService.liveSessions()` (`sessionId, taskId, pid, startedAt`); чистая функция атрибуции `processAttribution.ts` (DFS от корней сессий по `parentPid`, `seen`-множество, остальное → background) + юнит-тесты        | `packages/core/src/services/sessions.ts`, новый `processAttribution.ts` + тест, фейки PTY в тестах  |
| 3   | Main: обработчик `workspace:sessions` с проверкой capability, подписи из `core.projects/tasks/sessions` (с кэшем по id), атрибуция по кэшированному снимку; дедуп `panel:set` / `statusBar:set`, адресный emit вместо полного снапшота (П1–П3, П8)  | `apps/desktop/src/main/pluginHost.ts`, `pluginHost.test.ts`                                         |
| 4   | Renderer: `nest.workspace.getSessions()`; отрисовка `section`; подпись capability в консенте; плагиновое состояние вне top-level state App, мемоизация узлов (П4)                                                                                   | `pluginHostRunner.ts`, `components/PluginPanelView.tsx` + CSS, `settings/ExtensionsSection.tsx`     |
| 5   | Плагин: манифест (capability, `0.4.0`, `engines.nest >=0.38.0`, команда `system-monitor.toggle-section`); заменить `nestTreeNodes()` на контейнеры; состояние `open` в плагине; лимиты; не слать неизменившиеся `panels.set` / `statusBar.set` (П1) | `examples/plugins/system-monitor/main.js`, `nest-plugin.json`, `README.md`                          |
| 6   | Проверка и доки: e2e (консент, секции, раскрытие), wiki EN+RU, release notes к тегу                                                                                                                                                                 | `apps/desktop/e2e/plugins-sandbox.spec.ts`, `docs/wiki/System-Monitor.md`, `docs/releases/<tag>.md` |

## Производительность

Что уже плохо (проверено по коду, без замеров в проде):

- **Каждый тик (2 с) перерисовывает всё приложение.** `panel:set` и `statusBar:set` вызывают
  `emitSnapshot()` → `snapshot()` собирает состояние всех расширений → `broadcast` шлёт его в каждое
  `BrowserWindow` (включая скрытые окна plugin host) → `setPluginSnapshot` в `useAppBootstrap` → App
  ре-рендерится целиком. Дедупа нет ни на одной стороне: тот же текст статус-бара отправляется снова.
  Пока панель скрыта, `statusBar:set` всё равно уходит каждые 2 с.
- **`app.getAppMetrics()` вызывается на каждом отсчёте метрик** (`sampleSystemMetrics`), даже когда
  панель скрыта и статус-бару нужны только CPU и RAM машины.
- **WMI-запрос `Get-CimInstance Win32_Process` идёт каждые `processPollIntervalSec`** (по умолчанию
  2 с, минимум 1 с) всё время, пока панель на экране. Хелпер держит ~131 MB и сам попадает в список
  процессов Nest.
- **Обрезка 500 строк** (`SYSTEM_PROCESS_MAX_ROWS`) идёт в порядке CIM, а контракт плагина допускает 1000. На загруженной машине в обрез могут попасть процессы сессий → неверная атрибуция.
- **Новый `workspace:sessions` на каждый тик** даёт N+1 чтений БД (`tasks.get`, `projects.get` на
  сессию) и, если запросить его в другую секунду, второй WMI-запрос.

Zod-валидация дерева узкой не является: 0.05 мс на таблицу 20 строк (2.3 KB) и 0.42 мс на 20 таких
таблиц (46 KB). Узкое место — IPC, broadcast и ре-рендер, а не схема.

Что сделать:

| #   | Что                                                                                                                                                                                                                                                                    | Где                                                                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| П1  | Не слать `panels.set` / `statusBar.set`, пока payload не изменился (дешёвая подпись последнего дерева и текста)                                                                                                                                                        | плагин                                                                                    |
| П2  | Хост: не эмитить снапшот, если состояние панели или статус-айтема не изменилось; в идеале слать только изменившуюся панель/айтем, а не весь `PluginSlotSnapshot`                                                                                                       | `pluginHost.ts`                                                                           |
| П3  | Не рассылать `plugins:updated` в окна plugin host — только в главное окно                                                                                                                                                                                              | `index.ts` (`broadcast`)                                                                  |
| П4  | Renderer: вынести плагиновый снапшот из top-level state App (стор с селекторами или контекст), мемоизировать `PluginPanelView`, ветку плагинов в `RightPanel` и айтемы в `StatusBar`; `PluginNode` с shallow-compare, чтобы неизменившиеся таблицы не перерисовывались | `useAppBootstrap.ts`, `App.tsx`, `PluginPanelView.tsx`, `RightPanel.tsx`, `StatusBar.tsx` |
| П5  | Ленивые app-метрики: `system:metrics` с флагом `app: false` (или отдельный запрос), чтобы скрытая панель не дёргала `app.getAppMetrics()`; сначала замерить, сколько он стоит                                                                                          | `plugins.ts`, `pluginHost.ts`, плагин                                                     |
| П6  | Каденция процессов: дефолт 3–5 с вместо 2 с, адаптивно (чаще при `running`, реже при idle); оба запроса — в одном тике, атрибуция из того же кэшированного снимка, чтобы WMI не дёргался дважды                                                                        | плагин, `pluginHost.ts`                                                                   |
| П7  | Атрибуция по полному списку процессов, обрезать только то, что уходит плагину; поднять потолок до 1000, как в схеме                                                                                                                                                    | `systemProcesses.ts`, `pluginHost.ts`                                                     |
| П8  | Кэш подписей по `taskId` / `projectId` / `sessionId` с инвалидацией по событиям задач и сессий, без N+1 на тик                                                                                                                                                         | `pluginHost.ts`                                                                           |
| П9  | Исключить pid хелпера самой панели из атрибуции (или помечать его явно), чтобы он не висел в «Nest background»                                                                                                                                                         | `systemProcesses.ts`, `pluginHost.ts`                                                     |

П1–П4 обязательны: с группировкой дерево вырастет в разы (секции × таски × вкладки), а сейчас каждый
тик и так тянет за собой полный ре-рендер App. П5–П9 — по замерам.

## Решения

1. **Где атрибуция** — в хосте (рекомендуется: логика в `packages/core`, покрыта тестами, плагин только
   форматирует) или в плагине (меньше кода в хосте, но JS без тестов).
2. **Состояние раскрытия** — в плагине (рекомендуется: хост stateless, клик по заголовку шлёт команду)
   или в renderer (быстрее, но state в UI).
3. **Лимиты** под бюджет 200 узлов / 128 KB / глубина 8: например 8 тасок сверху + «Show all», 10 вкладок
   на таску, 20 строк на вкладку.
4. **Сортировка групп** — по умолчанию CPU; кнопки `CPU | Memory | Disk` действуют и на группы, и на
   строки процессов. Память — вторичный ключ, чтобы при нулевом CPU порядок был стабильным.
5. **Старые хосты** — бамп `engines.nest` (без фолбэка) или фолбэк на нынешнее плоское дерево.

## Риски

- Добавление capability меняет хеш консента → у установленного плагина потребуется повторное одобрение.
- Pid на Windows переиспользуется → кратковременная ложная атрибуция; лечится только живыми рантаймами,
  сверки по времени старта нет.
- Два снимка (`system:processes` и `workspace:sessions`) coalescятся в разные секунды → джойн по pid,
  расхождение живёт один тик.
- Фоновые процессы Nest (git, watcher, хелпер) к таске не привязаны без cwd/командной строки → честная
  корзина «Nest background».
