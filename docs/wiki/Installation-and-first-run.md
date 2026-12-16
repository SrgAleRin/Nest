# Installation and first run

Nest is an Electron app for Windows 10 and 11 x64. It installs per user, needs no administrator rights, and looks for your CLI agents on `PATH`.

## Install

1. Open the [Releases](https://github.com/SrgAleRin/Nest/releases) page and download `Nest-Setup-<version>.exe`.
2. Run the installer. It installs into the user profile and creates Start menu and desktop shortcuts.
3. If Windows shows a SmartScreen warning, check that the file came from the Releases page and choose **More info → Run anyway**.

Nest requires **Git for Windows** on `PATH`. Node.js is not required: each agent is its own CLI that you install separately. Without any agent, the built-in **Terminal** profile still gives you a plain shell in the task workspace.

## Add your first repository

1. Click **Add project** in the footer of the left panel (or choose **Add project** in the command palette, `Ctrl+Shift+P`).
2. Pick the root of a git repository. Nest registers the checkout where it is; nothing is copied and no worktree is created yet.
3. The project appears in the sidebar with its **main checkout** card, marked `checkout` on the right.

![Empty workspace with two projects](./images/12-start-screen.png)

If you pick a folder that holds several repositories, Nest finds them, asks which ones to import and keeps the folder as a collapsible group. Removing the group later leaves every project, task and file alone.

## Start a session

A workspace with no sessions shows the **start screen**: every installed agent profile as a card, the plain **Terminal**, and quick buttons **Open Diff** and **Git Graph**.

![Start screen of a workspace without sessions](./images/12-start-screen.png)

- Click an agent card, or the `+` in the terminal tab strip. The `+` launches the profile picked in **Settings → Harnesses → New tab**; the caret `▾` next to it always opens the full list.
- The list offers **Terminal** (a plain shell) and every agent command that Nest found on `PATH`.

![The new-tab picker with installed profiles](./images/14-new-tab.png)

The picker only lists commands that exist on this machine. For a non-standard location, set **Custom command** in **Settings → Harnesses**.

## Open the rest of the window

The window has three columns:

- **Left** — workspace cards: projects, the main checkout and tasks.
- **Centre** — terminal tabs and read-only tool tabs: `File`, `Diff`, `Branch Diff`, `Graph`, `Resolve Conflict`.
- **Right** — `Files`, `Source Control` (with its `Branches` and `Compare` subviews) and `Sessions`.

The terminal stays alive underneath: switching the centre to **Diff** or the graph never kills a running agent. In a narrow window the side columns become drawers over the centre; the terminal is never hidden.

## What to try first

1. Add a repository, click **New task** (`Ctrl+N`), type a title and press **Create & start**. Nest creates a worktree and a `nest/<name>` branch, then starts the chosen agent in it.
2. Type into the terminal. The agent runs as it would in any terminal; Nest adds the workspace, the git status and the diff around it.
3. Click a changed file in **Source Control** to open its patch in the centre while the list stays on the right.
4. Press `Ctrl+Shift+P` and type `settings` to open **Settings**; `F6` cycles focus between the three columns.

Next: [Workspaces and tasks](./Workspaces-and-tasks.md).

---

## Русский

Nest — приложение Electron для Windows 10 и 11 x64. Ставится в профиль пользователя, права администратора не нужны, а CLI-агентов ищет в `PATH`.

### Установка

1. Откройте [Releases](https://github.com/SrgAleRin/Nest/releases) и скачайте `Nest-Setup-<version>.exe`.
2. Запустите установщик. Он ставит Nest в профиль пользователя и создаёт ярлыки в меню «Пуск» и на рабочем столе.
3. Если Windows показывает предупреждение SmartScreen, проверьте, что файл взят со страницы Releases, и выберите **More info → Run anyway**.

Nest нужен **Git for Windows** в `PATH`. Node.js не нужен: каждый агент — отдельная CLI, которую ставят сами. Без агента встроенный профиль **Terminal** всё равно даёт обычный shell в рабочей папке задачи.

### Добавить первый репозиторий

1. Нажмите **Add project** внизу левой панели (или выполните **Add project** в палитре команд, `Ctrl+Shift+P`).
2. Выберите корень git-репозитория. Nest регистрирует его на месте: ничего не копируется и worktree пока не создаётся.
3. Проект появился в боковой панели вместе с карточкой **main checkout**, помеченной `checkout` справа.

![Пустой воркспейс с двумя проектами](./images/12-start-screen.png)

Если выбрать папку с несколькими репозиториями, Nest найдёт их, спросит, какие импортировать, и оставит папку сворачиваемой группой. Удаление группы потом не трогает проекты, задачи и файлы.

### Запустить сессию

В воркспейсе без сессий показывается **стартовый экран**: карточка каждого установленного агента, обычный **Terminal** и быстрые кнопки **Open Diff** и **Git Graph**.

![Стартовый экран воркспейса без сессий](./images/12-start-screen.png)

- Нажмите карточку агента или `+` в полосе вкладок терминала. `+` запускает профиль из **Settings → Harnesses → New tab**, а стрелка `▾` рядом всегда открывает полный список.
- В списке **Terminal** (обычный shell) и все команды агентов, найденные в `PATH`.

![Выбор профиля для новой вкладки](./images/14-new-tab.png)

В списке только то, что реально есть на этой машине. Для нестандартного расположения задайте **Custom command** в **Settings → Harnesses**.

### Осмотреться в окне

В окне три колонки:

- **Слева** — карточки воркспейсов: проекты, main checkout и задачи.
- **В центре** — вкладки терминалов и read-only инструменты: `File`, `Diff`, `Branch Diff`, `Graph`, `Resolve Conflict`.
- **Справа** — `Files`, `Source Control` (с подвкладками `Branches` и `Compare`) и `Sessions`.

Терминал продолжает жить под ними: переключение центра на **Diff** или граф не убивает запущенного агента. В узком окне боковые колонки становятся шторками поверх центра, сам терминал не скрывается.

### Что попробовать первым

1. Добавьте репозиторий, нажмите **New task** (`Ctrl+N`), введите название и нажмите **Create & start**. Nest создаст worktree и ветку `nest/<name>` и запустит в них выбранного агента.
2. Печатайте в терминале. Агент работает как в обычном терминале, а Nest добавляет вокруг воркспейс, git-статус и diff.
3. Нажмите на изменённый файл в **Source Control** — патч откроется в центре, а список останется справа.
4. Нажмите `Ctrl+Shift+P` и наберите `settings`, чтобы открыть **Settings**; `F6` переключает фокус между тремя колонками.

Дальше: [Воркспейсы и задачи](./Workspaces-and-tasks.md).
