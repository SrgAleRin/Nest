# System Monitor

**System Monitor** is the plugin that ships inside Nest: a sandboxed package that shows what the machine and the app are doing — CPU, memory, disk throughput, the busiest processes, and Nest's own footprint — as live meters, history sparklines and sortable tables.

## Install it

The package is bundled with the app and is not enabled until you install it and approve its permissions.

![System Monitor in Settings → Extensions](./images/18-system-monitor-settings.png)

1. Open **Settings → Extensions**.
2. In **Included with Nest** find **System Monitor** (`Bundled`) and click **Install**.
3. Review the permissions it asks for — `system metrics` and `system processes` — and click **Approve & Enable**.
4. The package leaves the bundled list, its row becomes `active`, and a new `Resources` tab appears in the right panel, next to a status bar pill.

## What it adds

- **A status bar pill** that reads `CPU 18% · RAM 58%`. Its tooltip spells out CPU %, RAM used/total, disk read, disk free and Nest RAM; a click opens the `Resources` panel. The pill stays neutral while healthy, turns amber at the warning threshold and red at the danger threshold.
- **The `Resources` panel** in the right column: a plugin tab that lives next to `Files`, `Source Control` and `Sessions`.
- **Palette commands**: `System Monitor: Refresh now`, `System Monitor: Pause or resume polling`, `System Monitor: Sort processes by CPU, memory or disk`.

![The Resources panel](./images/18-system-monitor.png)

## The Resources panel

- **CPU** — overall load as a meter with a 30-sample history sparkline, the CPU model, logical core count and machine uptime.
- **Memory** — used vs. total as a meter with its own history sparkline.
- **Disk** — free vs. total for the volume Nest reports, plus **read** and **write** throughput in bytes per second with a read history sparkline.
- **Nest App** — one indicator with the app's total working set, its process count and combined CPU.
- **Nest** — Nest's own processes (main, renderers, GPU, utilities) with `PID`, `CPU` and `RAM`, busiest first; and **Launched by Nest**, a tree of every process Nest started at any depth — terminals, git, node CLIs, agent workers — grouped under its parent and indented, with a `Nest children` total of RAM, processes, CPU and disk throughput.
- **Processes** — every process on the machine, sortable with the `CPU`, `Memory` and `Disk` buttons, columns `Name`, `PID`, `CPU`, `RAM`, `Read`, `Write`. CPU is a share of the whole machine, so it never reads above `100%`; `Disk` sorts by read plus write.

CPU and RAM meters use the theme accent while healthy and switch to amber/red at the thresholds, so they stay readable on dark themes.

## Behaviour and settings

- **Pause** / **Resume** stop and restart the polling loop and keep the last snapshot on screen with a `Paused` caption; **Refresh** takes one sample without changing the pause state.
- **Sampling follows the screen.** While the window is minimised or sits in the tray, polling stops completely; the expensive machine-wide process query runs only while the `Resources` panel is on screen, while the cheap CPU/memory/disk reading keeps the status bar pill live.
- No reading is faster than once per second; the poll intervals are in seconds and the first process table shows `0` rates until a second sample exists.
- **Plugin settings** (**Settings → Extensions → System Monitor → Plugin settings**): poll interval and process poll interval, CPU and RAM warning/danger thresholds, how many process rows to show, toggles for the process table and the Nest section, and **Notify on high load** — one desktop notification when CPU or RAM first crosses its danger threshold, with a 60-second cooldown.
- Everything is read locally and nothing is sent anywhere.

Next: [Privacy and data](./Privacy-and-data.md).

---

## Русский

**System Monitor** — плагин, который едет внутри Nest: изолированный пакет, показывающий, что происходит с машиной и приложением, — CPU, память, дисковый ввод-вывод, самые занятые процессы и собственный расход Nest — в виде живых шкал, спарклайнов истории и сортируемых таблиц.

### Установка

Пакет поставляется с приложением и не включается, пока вы его не установите и не одобрите его разрешения.

![System Monitor в Settings → Extensions](./images/18-system-monitor-settings.png)

1. Откройте **Settings → Extensions**.
2. В **Included with Nest** найдите **System Monitor** (`Bundled`) и нажмите **Install**.
3. Проверьте разрешения — `system metrics` и `system processes` — и нажмите **Approve & Enable**.
4. Пакет уходит из списка встроенных, его строка становится `active`, а в правой панели появляется вкладка `Resources` и пилюля в статус-баре.

### Что он добавляет

- **Пилюля в статус-баре** вида `CPU 18% · RAM 58%`. В подсказке — CPU %, RAM использовано/всего, чтение диска, свободно на диске и RAM самого Nest; клик открывает панель `Resources`. Пилюля нейтральна, пока всё спокойно, становится янтарной на пороге предупреждения и красной на пороге опасности.
- **Панель `Resources`** в правой колонке — вкладка плагина рядом с `Files`, `Source Control` и `Sessions`.
- **Команды палитры**: `System Monitor: Refresh now`, `System Monitor: Pause or resume polling`, `System Monitor: Sort processes by CPU, memory or disk`.

![Панель Resources](./images/18-system-monitor.png)

### Панель Resources

- **CPU** — общая загрузка шкалой и спарклайн истории на 30 отсчётов, модель процессора, число логических ядер и аптайм машины.
- **Memory** — использовано против всего шкалой и свой спарклайн истории.
- **Disk** — свободно против всего для тома, который сообщает Nest, плюс **read** и **write** в байтах в секунду и спарклайн истории чтения.
- **Nest App** — один индикатор с общим рабочим набором приложения, числом его процессов и суммарным CPU.
- **Nest** — собственные процессы Nest (main, рендереры, GPU, утилиты) с `PID`, `CPU` и `RAM`, самые занятые сверху; и **Launched by Nest** — дерево всех процессов, запущенных Nest на любой глубине (терминалы, git, node-CLI, воркеры агентов), сгруппированных под родителем с отступом, с итогом `Nest children` по RAM, числу процессов, CPU и диску.
- **Processes** — все процессы машины, сортируются кнопками `CPU`, `Memory`, `Disk`, колонки `Name`, `PID`, `CPU`, `RAM`, `Read`, `Write`. CPU — доля всей машины, поэтому больше `100%` не бывает; `Disk` сортирует по чтению плюс записи.

Шкалы CPU и RAM используют акцент темы, пока всё в норме, и переключаются на янтарный/красный на порогах, поэтому остаются читаемыми на тёмных темах.

### Поведение и настройки

- **Pause** / **Resume** останавливают и возобновляют опрос, оставляя последний снимок на экране с подписью `Paused`; **Refresh** делает один отсчёт, не меняя состояние паузы.
- **Опрос следует за экраном.** Пока окно свёрнуто или лежит в трее, опрос останавливается совсем; дорогой запрос процессов всей машины идёт только пока панель `Resources` на экране, а дешёвое чтение CPU/памяти/диска держит пилюлю в статус-баре живой.
- Ни один отсчёт не чаще раза в секунду; интервалы опроса задаются в секундах, и первая таблица процессов показывает `0` в скоростях, пока не появится второй отсчёт.
- **Настройки плагина** (**Settings → Extensions → System Monitor → Plugin settings**): интервал опроса и интервал опроса процессов, пороги предупреждения/опасности для CPU и RAM, сколько строк процессов показывать, переключатели таблицы процессов и секции Nest, и **Notify on high load** — одно системное уведомление, когда CPU или RAM впервые пересекает порог опасности, с паузой 60 секунд.
- Всё читается локально и никуда не отправляется.

Дальше: [Приватность и данные](./Privacy-and-data.md).
