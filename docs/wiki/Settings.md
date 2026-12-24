# Settings

The gear in the window header opens **Settings**. Unsaved edits preview live and revert on **Cancel**; **Save** keeps them. The filter box at the top finds a setting by name.

![Settings](./images/10-settings.png)

## Appearance

- **Theme**: `Dark`, `Dim` or `Light` for the window chrome. The terminal keeps its own colours, set in **Terminal**.
- **Theme pack**: a colour overlay on top of the base theme, from the packs installed in **Extensions**.
- **UI density**: `Compact` … `Comfortable` (100% is the default) scales rows and bars together.
- **UI font size** and **UI font**: `Automatic`, an installed font, or a custom stack.
- **Accent colour**: the highlight used by selection, focus and primary buttons.
- **Status colours**: the palette of the session statuses (`Running`, `Ready`, `Waiting`, `Failed`, `Idle`) and of the git labels (`Added`, `Modified`, `Deleted`, `Conflict`, `Renamed`, `Untracked`, `Behind`). The twelve slots form semantic families (ready/added, waiting/modified, failed/deleted, untracked/behind, plus running, idle, renamed and conflict); inside a family the two slots differ in lightness. Every preset adapts to the current accent and to the theme background: `Follow accent` takes its tones and the informational git labels' hue from the accent, `Theme palette` from the theme pack, and `Traffic light` keeps the built-in semantic hues; whichever preset is active, no slot repeats the accent and every colour keeps at least 4.5:1 contrast against the theme background. Any colour can be overridden; `Reset` puts it back to the preset, and untouched slots keep following the accent.

## Terminal

- **Font**, **size** and **line height** of the terminal, with a live preview above the controls.
- **Colour scheme**: a Windows Terminal–style scheme list with swatch previews, and per-colour overrides for background, foreground, cursor and selection. Only the chrome colours are overridable: the sixteen ANSI slots of program output keep the scheme's meaning.

![The terminal colour scheme picker](./images/19-terminal-schemes.png)

- **Cursor** shape and blink, **scrollback** size.
- **Shell command**: what the **Terminal** profile launches. Empty means auto-detected (`pwsh`, then `powershell.exe`, then `cmd.exe` on Windows). On Windows the shells found on `PATH` also appear as separate terminals (`Command Prompt`, `PowerShell 7`, `Windows PowerShell`).
- **Custom shells**: any number of extra terminals. Each row takes a name (falls back to the command), a command on `PATH` or a full path, and its own arguments; every row with a command joins the start pickers.

## Diff

Font, size, line height and change contrast of the diff editor, with the same live preview.

## Harnesses

- **New tab**: what the `+` button does — ask every time, or launch one selected profile immediately. The caret `▾` always opens the full list.
- **Profiles**: enable or disable the built-in agents. A disabled profile disappears from the pickers but its saved sessions can still be resumed.
- **Extra launch arguments** per profile, appended after the profile's own flags — for example a model or a permission flag.
- **Custom command**: any executable on `PATH` or a full path, with its own arguments, for an agent Nest does not know.

## Workspace

- **Worktree directory**: where new worktrees are created. Empty means next to the repository. Existing worktrees are never moved.
- **Copy .env files**: also copy `.env` and `.env.local` into new worktrees. Off by default, because copies of keys can land in a workspace that does not ignore them. A copy never follows a path outside the project or the worktree.

## Extensions

Install theme packs and sandboxed plugins from a local folder, review the permissions a plugin asks for, then enable, disable or remove it.

- **Included with Nest**: packages that ship with the app, ready to install with one click after you review their permissions. Today that is **System Monitor** — a sandboxed plugin that adds a `Resources` panel and a status bar summary; see [System Monitor](./System-Monitor.md).
- A **theme pack** only sets colours.
- A **plugin** can draw right-panel tabs, status bar items and palette commands through the host API. It never gets the application window. A newly installed plugin asks for permission first and stays paused until you approve its capability list; when an update widens that list, it asks again.

Run `pnpm validate:extension` on a package before installing it to check its manifest.

## Updates & About

Update status, the update feed URL, the automatic check switch, the current version and the paths Nest uses (`userData`, database, worktrees root). See [Usage, notifications and updates](./Usage-notifications-and-updates.md).

Next: [Usage, notifications and updates](./Usage-notifications-and-updates.md).

---

## Русский

Шестерёнка в шапке окна открывает **Settings**. Несохранённые правки показываются сразу и откатываются на **Cancel**; **Save** их сохраняет. Поле фильтра вверху находит настройку по имени.

![Настройки](./images/10-settings.png)

### Appearance

- **Theme**: `Dark`, `Dim` или `Light` для оформления окна. Терминал держит свои цвета, они задаются в **Terminal**.
- **Theme pack**: цветовой слой поверх базовой темы из паков, установленных в **Extensions**.
- **UI density**: `Compact` … `Comfortable` (100% по умолчанию) масштабирует строки и панели вместе.
- **UI font size** и **UI font**: `Automatic`, установленный шрифт или собственный стек.
- **Accent colour**: акцент выделения, фокуса и основных кнопок.
- **Status colours**: палитра статусов сессий (`Running`, `Ready`, `Waiting`, `Failed`, `Idle`) и меток git (`Added`, `Modified`, `Deleted`, `Conflict`, `Renamed`, `Untracked`, `Behind`). Двенадцать слотов собраны в смысловые семейства (ready/added, waiting/modified, failed/deleted, untracked/behind, а также running, idle, renamed и conflict); внутри семейства два слота различаются светлотой. Каждый пресет подстраивается под текущий акцент и фон темы: `Follow accent` берёт тон и оттенок информационных меток git из акцента, `Theme palette` — из темы, `Traffic light` сохраняет встроенные смысловые тона; при любом пресете ни один слот не повторяет акцент, и каждый цвет держит контраст не ниже 4.5:1 к фону темы. Любой цвет можно переопределить, а `Reset` возвращает его к пресету; непереопределённые слоты продолжают следовать за акцентом.

### Terminal

- **Font**, **размер** и **высота строки** терминала с живым превью над контролами.
- **Colour scheme**: список схем в стиле Windows Terminal со свотчами и переопределением отдельных цветов — фона, текста, курсора и выделения. Переопределять можно только цвета оформления: шестнадцать ANSI-слотов вывода программ сохраняют смысл схемы.

![Выбор цветовой схемы терминала](./images/19-terminal-schemes.png)

- **Cursor**: форма и мигание, **scrollback**.
- **Shell command**: что запускает профиль **Terminal**. Пусто — автоопределение (`pwsh`, затем `powershell.exe`, затем `cmd.exe` в Windows). В Windows найденные в `PATH` оболочки также появляются отдельными терминалами (`Command Prompt`, `PowerShell 7`, `Windows PowerShell`).
- **Custom shells**: любое число дополнительных терминалов. В строке задаются имя (пустое заменяется командой), команда из `PATH` или полный путь и её аргументы; каждая строка с командой попадает в списки запуска.

### Diff

Шрифт, размер, высота строки и контраст изменений редактора diff с тем же живым превью.

### Harnesses

- **New tab**: что делает `+` — спрашивать каждый раз или сразу запускать выбранный профиль. Стрелка `▾` всегда открывает полный список.
- **Профили**: включить или выключить встроенных агентов. Выключенный профиль исчезает из списков, но его сохранённые сессии можно продолжить.
- **Дополнительные аргументы запуска** для профиля, после его собственных флагов — например модель или флаг разрешений.
- **Custom command**: любой исполняемый файл из `PATH` или полный путь со своими аргументами, для агента, которого Nest не знает.

### Workspace

- **Worktree directory**: где создаются новые worktree. Пусто — рядом с репозиторием. Существующие worktree не переносятся.
- **Copy .env files**: копировать `.env` и `.env.local` в новые worktree. По умолчанию выключено, потому что копии ключей могут попасть в воркспейс, который их не игнорирует. Копирование не выходит за пределы проекта и worktree.

### Extensions

Установка theme-паков и изолированных плагинов из локальной папки, проверка запрошенных разрешений, включение, выключение и удаление.

- **Included with Nest**: пакеты, которые едут вместе с приложением, — ставятся в один клик после проверки разрешений. Сегодня это **System Monitor**: изолированный плагин, добавляющий панель `Resources` и сводку в статус-бар; см. [System Monitor](./System-Monitor.md).
- **Theme pack** задаёт только цвета.
- **Плагин** рисует вкладки правой панели, элементы статус-бара и команды палитры через API хоста. Доступ к окну приложения он не получает. Свежий плагин сначала спрашивает разрешения и остаётся на паузе, пока вы не одобрите список возможностей; если обновление расширяет список, он спрашивает снова.

Перед установкой пакета запустите `pnpm validate:extension`, чтобы проверить манифест.

### Updates & About

Статус обновления, адрес фида, переключатель автоматических проверок, текущая версия и пути, которые использует Nest (`userData`, база, корень worktree). Подробнее — [Квоты, уведомления и обновления](./Usage-notifications-and-updates.md).

Дальше: [Квоты, уведомления и обновления](./Usage-notifications-and-updates.md).
