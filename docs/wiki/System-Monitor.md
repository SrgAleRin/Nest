# System Monitor

**System Monitor** is the plugin that ships inside Nest: a sandboxed package that shows what the machine and the app are doing — CPU, memory, disk throughput, the busiest processes, and Nest's own footprint — as live meters, history sparklines and collapsible sections grouped by project, task and tab.

## Install it

The package is bundled with the app and is not enabled until you install it and approve its permissions.

![System Monitor in Settings → Extensions](./images/18-system-monitor-settings.png)

1. Open **Settings → Extensions**.
2. In **Included with Nest** find **System Monitor** (`Bundled`) and click **Install**.
3. Review the permissions it asks for — `system metrics`, `system processes`, `live sessions (task and tab names)`, `own settings` and `notifications` — and click **Approve & Enable**.
4. The package leaves the bundled list, its row becomes `active`, and a new `Resources` tab appears in the right panel, next to a status bar pill.

A copy installed from an earlier version asks again: grouping by project, task and tab needs the `live sessions (task and tab names)` permission, which is a new consent, so the plugin stays paused until you approve it.

## What it adds

- **A status bar pill** that reads `CPU 18% · RAM 58%`. Its tooltip spells out CPU %, RAM used/total, disk read, disk free and Nest RAM; a click opens the `Resources` panel. The pill stays neutral while healthy, turns amber at the warning threshold and red at the danger threshold.
- **The `Resources` panel** in the right column: a plugin tab that lives next to `Files`, `Source Control` and `Sessions`.
- **Palette commands**: `System Monitor: Refresh now`, `System Monitor: Pause or resume polling`, `System Monitor: Sort processes and groups by CPU, memory, disk or name`, `System Monitor: Expand or collapse a section`.

![The Resources panel](./images/18-system-monitor.png)

## The Resources panel

The panel is a row of collapsible sections. The machine load and the groups are open, so the CPU, memory and disk readings and the projects show at once, while every detail — the Electron processes, the `Tab processes` list, the background list, the machine table — starts collapsed. A section header is a button: clicking it expands or collapses the section on demand (the open state lives in the plugin, so it survives the next refresh).

- **Machine** (open by default) — overall CPU and memory use as meters with 30-sample history sparklines, disk free vs. total for the volume Nest reports, and the machine's physical disk throughput as `Disk read` and `Disk write` in bytes per second with a `Disk read history` sparkline. The throughput comes from the physical disk performance counters, so reads served from the file cache are excluded; the process table's `Read` / `Write` columns are process I/O counters, which do include cache hits and can exceed the physical disk throughput. The CPU model, logical core count and machine uptime sit in the panel header.
- **Nest total** — a top-level indicator right above `Nest app` that adds up the Electron app, every live session and Nest background as `RAM · proc · CPU`.
- **Nest app** — the app's total working set, process count and combined CPU in the section header. Its `Electron processes` child section lists the main, renderer, GPU and utility processes with `PID`, `CPU` and `RAM`, the busiest first.
- **Projects** — one aligned table with columns `Name`, `RAM`, `Proc`, `CPU` and `I/O` (numbers right-aligned): one row per project, then its task rows (`<project> / <task>`) and its live tab rows (`<harness> · <tab>`), indented in the `Name` column with non-breaking spaces and ordered by the current sort. The closed `Tab processes` child section (`projects.details`) holds one `tab.<sessionId>` section per live tab with its compact totals or session status, and inside each the chain (`cmd → node → codex`) and one table of that tab's processes in six columns (`Name`, `PID`, `CPU`, `RAM`, `Read`, `Write`).
- **Nest background** (collapsed by default) — the descendants of Nest that belong to no session: git, helpers, conhost, as one table with a totals line; its totals count toward `Nest total` too.
- **Machine processes** (collapsed by default) — every process on the machine with columns `Name`, `Group`, `PID`, `CPU`, `RAM`, `Read`, `Write`. `Group` names the process' owner — `Nest app`, the project's display name, `Nest background`, or `—` for anything else. CPU is a share of the whole machine, so it never reads above `100%`; `Read` and `Write` are process I/O counters in bytes per second, cache hits included.

The `CPU`, `Memory`, `I/O` and `Name` buttons in the Machine processes section order the process rows **and** the project, task and tab groups; CPU comes first and memory is the secondary key, so a column of zero CPU still has a stable order. `Name` sorts A→Z, case-insensitive, and sorts the groups the same way.

The grouping comes from the host (`nest.workspace.getSessions()`), which is what the `live sessions (task and tab names)` permission approves. The `Projects` table has one row per project, task and tab in the current sort order, capped at 200 rows with a `Showing X of Y groups.` line when rows were cut; the closed `Tab processes` list covers the first eight tasks with at most ten tabs each, and a tab's table at most twenty processes, with a line saying how many were left out when the limits bite.

CPU and RAM meters use the theme accent while healthy and switch to amber/red at the thresholds, so they stay readable on dark themes.

## Behaviour and settings

- **Pause** / **Resume** stop and restart the polling loop and keep the last snapshot on screen with a `Paused` caption; **Refresh** takes one sample without changing the pause state.
- **Sampling follows the screen.** While the window is minimised, polling stops completely; the expensive machine-wide process query runs only while the `Resources` panel is on screen, while the cheap CPU/memory/disk reading keeps the status bar pill live.
- No reading is faster than once per second; the poll intervals are in seconds and the first process table shows `0` rates until a second sample exists.
- **Only what changed is sent.** The plugin keeps a cheap signature of the last panel tree and status bar text and skips a payload that is identical to the previous one.
- **Plugin settings** (**Settings → Extensions → System Monitor → Plugin settings**): poll interval and process poll interval, CPU and RAM warning/danger thresholds, how many process rows to show, `Show process table` (the Machine processes section) and `Show Nest usage section` (the Nest app, Projects and Nest background sections), and **Notify on high load** — one desktop notification when CPU or RAM first crosses its danger threshold, with a 60-second cooldown.
- Everything is read locally and nothing is sent anywhere.

Next: [Privacy and data](./Privacy-and-data.md).

---

## Русский

**System Monitor** — плагин, который едет внутри Nest: изолированный пакет, показывающий, что происходит с машиной и приложением, — CPU, память, дисковый ввод-вывод, самые занятые процессы и собственный расход Nest — в виде живых шкал, спарклайнов истории и сворачиваемых секций, сгруппированных по проекту, таске и вкладке.

### Установка

Пакет поставляется с приложением и не включается, пока вы его не установите и не одобрите его разрешения.

![System Monitor в Settings → Extensions](./images/18-system-monitor-settings.png)

1. Откройте **Settings → Extensions**.
2. В **Included with Nest** найдите **System Monitor** (`Bundled`) и нажмите **Install**.
3. Проверьте разрешения — `system metrics`, `system processes`, `live sessions (task and tab names)`, `own settings` и `notifications` — и нажмите **Approve & Enable**.
4. Пакет уходит из списка встроенных, его строка становится `active`, а в правой панели появляется вкладка `Resources` и пилюля в статус-баре.

Копия, установленная из прежней версии, спросит разрешение заново: группировке по проекту, таске и вкладке нужно разрешение `live sessions (task and tab names)`, а это новое согласие, поэтому плагин остаётся на паузе, пока вы его не одобрите.

### Что он добавляет

- **Пилюля в статус-баре** вида `CPU 18% · RAM 58%`. В подсказке — CPU %, RAM использовано/всего, чтение диска, свободно на диске и RAM самого Nest; клик открывает панель `Resources`. Пилюля нейтральна, пока всё спокойно, становится янтарной на пороге предупреждения и красной на пороге опасности.
- **Панель `Resources`** в правой колонке — вкладка плагина рядом с `Files`, `Source Control` и `Sessions`.
- **Команды палитры**: `System Monitor: Refresh now`, `System Monitor: Pause or resume polling`, `System Monitor: Sort processes and groups by CPU, memory, disk or name`, `System Monitor: Expand or collapse a section`.

![Панель Resources](./images/18-system-monitor.png)

### Панель Resources

Панель — ряд сворачиваемых секций. Нагрузка машины и группы раскрыты, поэтому шкалы CPU, памяти и диска и проекты видны сразу, а каждая деталь — процессы Electron, список `Tab processes`, фоновый список, таблица машины — по умолчанию свёрнута. Заголовок секции — кнопка: клик раскрывает или сворачивает секцию по требованию (состояние раскрытия хранит плагин, поэтому оно переживает следующий отсчёт).

- **Machine** (по умолчанию раскрыта) — общая загрузка CPU и памяти шкалами со спарклайнами истории на 30 отсчётов, свободно против всего для тома, который сообщает Nest, и физическая пропускная способность диска машины как `Disk read` и `Disk write` в байтах в секунду со спарклайном `Disk read history`. Показатели берутся из счётчиков производительности физического диска, поэтому чтения, обслуженные из файлового кэша, исключены; колонки `Read` / `Write` в таблице процессов — это счётчики ввода-вывода процессов, они включают попадания в кэш и могут превышать физическую пропускную способность диска. Модель процессора, число логических ядер и аптайм машины — в заголовке панели.
- **Nest total** — верхний индикатор прямо над `Nest app`, суммирующий Electron-приложение, все живые сессии и фон Nest: `RAM · proc · CPU`.
- **Nest app** — общий рабочий набор приложения, число его процессов и суммарный CPU в заголовке секции. Дочерняя секция `Electron processes` перечисляет процессы main, рендереров, GPU и утилит с `PID`, `CPU` и `RAM`, самые занятые сверху.
- **Projects** — одна выровненная таблица с колонками `Name`, `RAM`, `Proc`, `CPU` и `I/O` (числа выровнены по правому краю): по строке на проект, затем его таски (`<project> / <task>`) и его живые вкладки (`<harness> · <tab>`), с отступом в колонке `Name` из неразрывных пробелов и в порядке текущей сортировки. Свёрнутая дочерняя секция `Tab processes` (`projects.details`) содержит по секции `tab.<sessionId>` на каждую живую вкладку с её компактными итогами или статусом сессии, а внутри каждой — цепочку (`cmd → node → codex`) и одну таблицу процессов этой вкладки из шести колонок (`Name`, `PID`, `CPU`, `RAM`, `Read`, `Write`).
- **Nest background** (по умолчанию свёрнута) — потомки Nest, не попавшие ни в одну сессию: git, хелперы, conhost, — одной таблицей с итоговой строкой; её итоги тоже входят в `Nest total`.
- **Machine processes** (по умолчанию свёрнута) — все процессы машины с колонками `Name`, `Group`, `PID`, `CPU`, `RAM`, `Read`, `Write`. `Group` указывает владельца процесса — `Nest app`, отображаемое имя проекта, `Nest background` или `—` для всего остального. CPU — доля всей машины, поэтому больше `100%` не бывает; `Read` и `Write` — счётчики ввода-вывода процессов в байтах в секунду, включая попадания в кэш.

Кнопки `CPU`, `Memory`, `I/O` и `Name` в секции Machine processes сортируют и строки процессов, **и** группы проектов, тасок и вкладок; первичный ключ — CPU, вторичный — память, поэтому столбец нулевого CPU тоже имеет устойчивый порядок. `Name` сортирует по алфавиту A→Z без учёта регистра и так же сортирует группы.

Группировку даёт хост (`nest.workspace.getSessions()`) — именно её одобряет разрешение `live sessions (task and tab names)`. В таблице `Projects` по строке на проект, таску и вкладку в порядке текущей сортировки, не больше 200 строк, а лишние считает строка `Showing X of Y groups.`; закрытый список `Tab processes` охватывает первые восемь тасок, в каждой не больше десяти вкладок, а в таблице вкладки — не больше двадцати процессов, и строка под таблицей говорит, сколько не поместилось, если лимит сработал.

Шкалы CPU и RAM используют акцент темы, пока всё в норме, и переключаются на янтарный/красный на порогах, поэтому остаются читаемыми на тёмных темах.

### Поведение и настройки

- **Pause** / **Resume** останавливают и возобновляют опрос, оставляя последний снимок на экране с подписью `Paused`; **Refresh** делает один отсчёт, не меняя состояние паузы.
- **Опрос следует за экраном.** Пока окно свёрнуто, опрос останавливается совсем; дорогой запрос процессов всей машины идёт только пока панель `Resources` на экране, а дешёвое чтение CPU/памяти/диска держит пилюлю в статус-баре живой.
- Ни один отсчёт не чаще раза в секунду; интервалы опроса задаются в секундах, и первая таблица процессов показывает `0` в скоростях, пока не появится второй отсчёт.
- **Отправляется только изменившееся.** Плагин хранит дешёвую подпись последнего дерева панели и текста статус-бара и пропускает payload, совпадающий с предыдущим.
- **Настройки плагина** (**Settings → Extensions → System Monitor → Plugin settings**): интервал опроса и интервал опроса процессов, пороги предупреждения/опасности для CPU и RAM, сколько строк процессов показывать, `Show process table` (секция Machine processes) и `Show Nest usage section` (секции Nest app, Projects и Nest background), и **Notify on high load** — одно системное уведомление, когда CPU или RAM впервые пересекает порог опасности, с паузой 60 секунд.
- Всё читается локально и никуда не отправляется.

Дальше: [Приватность и данные](./Privacy-and-data.md).
