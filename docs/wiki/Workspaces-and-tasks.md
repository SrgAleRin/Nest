# Workspaces and tasks

The left panel is where the work is organised: one card per workspace. A workspace is either the project's **main checkout** or a **task** — an isolated worktree with its own branch.

![The workspace panel](./images/03-workspace-panel.png)

## Cards

Every card shows:

- the project it belongs to;
- the **title** (rename in place with `F2` or a double click; the folder on disk is not renamed);
- the **aggregated session status**: a dot, live agents and their state, and an unread dot when an agent wrote while you were away;
- optional **workflow stage** — `Todo`, `In progress`, `In review`, `Done`, picked from the card menu or the `⋯` menu;
- a note icon when the task has **notes** (a short text kept with the task);
- a `merged` chip when the task branch is already merged into its base, so a finished worktree is easy to spot.

The `checkout` tag marks the **main checkout**: the repository itself. It is one per project, always first, and cannot be archived or deleted.

## Main checkout vs worktree

|                     | Main checkout                           | Task (worktree)                                    |
| ------------------- | --------------------------------------- | -------------------------------------------------- |
| What it is          | Your repository, untouched              | A separate `git worktree` and branch `nest/<slug>` |
| Isolation           | None — sessions see your working tree   | Full: agent changes stay in the worktree           |
| Created             | Automatically when the project is added | By **New task**                                    |
| Stage, commit, push | Yes                                     | Yes                                                |
| Can be deleted      | No; remove the whole project instead    | Yes, with a confirmation listing uncommitted work  |

Use the main checkout for quick edits and inspection. Use a worktree when an agent might break something or when you run several tasks at once.

## Create a task

Press `Ctrl+N` or click **New task** on a project, or the `+▾` button in the toolbar.

![The New task dialog](./images/02-new-task.png)

1. Pick the **location**: **New worktree** for an isolated branch, or **Main checkout** to open the shared one (no worktree, no branch).
2. Type a **title**. Nest derives the branch and folder names from it; both can be edited separately.
3. Pick a **base branch**. The default is the project's base ref (`origin/HEAD` if it resolves, else the current branch).
4. The preview under the fields shows the branch, the worktree path and the effective base before anything is created.
5. Pick an **Agent** for **Create & start**, and optionally a **setup script** (for example `pnpm install`). It runs in the new worktree and is remembered for the project.
6. **Create & start** creates the task and launches the agent; **Create task** only creates it.

The dialog is non-blocking: the tree shows an operation row with the current step, and you can switch to another task while the worktree is being prepared. **Cancel creation** rolls the worktree back if no session has started; **Close** lets the operation finish. If the agent fails to launch after the worktree exists, Nest offers a retry without a second copy of the repository.

### Creating from an existing branch

In the worktree mode switch to **Worktree on a branch you already have** and type or pick the branch. If a branch name you typed already exists, the dialog says so and offers **Use existing branch**; if another worktree holds it, it names that worktree instead.

### Worktree location

New worktrees go next to the repository by default. To place them elsewhere, set **Settings → Workspace → Worktree directory** or type the parent folder in the dialog. Existing worktrees are never moved.

## Find, group and sort

- The **search box** at the top filters cards by title, branch and project; `Esc` clears it.
- **Workspace options** (the sliders button) sets grouping — `Project`, `Status`, `None` — sorting — `Agent Activity`, `Recent`, `Name`, `Manual` — density `Detailed`/`Compact` and which fields a card shows: branch, git changes, agent activity, notes, last activity, workflow status.
- **Pinned** cards stay at the top in their own section. Pin from the card's `⋯` menu.
- The quick filters above the list narrow it to `All`, `Active` or `Attention` (unread or failed sessions).
- `Alt+↑` / `Alt+↓` move the focused card and switch sorting to `Manual`. The order is kept, a new worktree task always lands at the end, and the main checkout never moves from the top of its project.
- **Multi-select** with `Ctrl`+click or a `Shift`+click range: the bulk bar shows `N selected` with **Archive** and **Clear**, so several finished workspaces can go at once. `Esc` drops the selection.
- A project with more than five inactive worktrees folds them behind one `Show N more inactive…` row.
- Merged worktrees are recognised: the project menu offers **Clean up N merged worktrees…** to archive all of them at once.
- Drag a repository folder onto the sidebar to add it as a project.

`F6` puts the keyboard focus on the selected card; there `↑` `↓` walk cards and groups, `→` expands a group, `Enter` opens a workspace and `F2` renames a task.

## Rename, note, pin

- **Rename**: `F2`, a double click on the title, or `⋯ → Rename workspace`.
- **Notes**: `⋯ → Edit notes` (or the note icon on the card). Notes save with `Ctrl+Enter` and are shown by the card's note chip.
- **Pin**: `⋯ → Pin workspace`.
- **Workflow status**: `⋯ → Set workspace status`.

## Archive and delete

- `⋯ → Archive workspace` stops the task's live PTYs and moves the card into **Archived** at the bottom of the sidebar. The worktree, branch, scrollback and diff notes stay; **Restore** brings the card back.
- `⋯ → Delete worktree…` deletes for good. The dialog lists uncommitted changes and unpushed commits before you confirm, and asks whether **Also delete local branch**. If Windows holds a file lock, Nest offers **Force delete**.
- The **main checkout** can neither be archived nor deleted. You can hide a project from the sidebar or remove it from Nest; nothing on disk is deleted.

Next: [Agents and terminals](./Agents-and-terminals.md).

---

## Русский

Левая панель — место, где организована работа: одна карточка на воркспейс. Воркспейс — либо **main checkout** проекта, либо **задача**: изолированный worktree со своей веткой.

![Панель воркспейсов](./images/03-workspace-panel.png)

### Карточки

На каждой карточке:

- проект, к которому она относится;
- **название** (переименование на месте по `F2` или двойному клику; папка на диске не переименовывается);
- **суммарный статус сессий**: точка, живые агенты и их состояние, а также точка непрочитанного, если агент писал, пока вас не было;
- при желании — **стадия**: `Todo`, `In progress`, `In review`, `Done` из меню карточки или `⋯`;
- значок заметки, если у задачи есть **notes** (короткий текст, живущий вместе с задачей);
- чип `merged`, если ветка задачи уже влита в базу — так завершённый worktree легко заметить.

Метка `checkout` означает **main checkout**: сам репозиторий. Он один на проект, всегда первый и не архивируется и не удаляется.

### Main checkout и worktree

|                     | Main checkout                          | Задача (worktree)                               |
| ------------------- | -------------------------------------- | ----------------------------------------------- |
| Что это             | Ваш репозиторий как есть               | Отдельный `git worktree` и ветка `nest/<slug>`  |
| Изоляция            | Нет — сессии видят ваше рабочее дерево | Полная: изменения агента остаются в worktree    |
| Создаётся           | Автоматически при добавлении проекта   | Через **New task**                              |
| Stage, commit, push | Да                                     | Да                                              |
| Можно удалить       | Нет; удаляется только проект           | Да, с подтверждением и списком незакоммиченного |

Main checkout — для быстрых правок и осмотра. Worktree — когда агент может что-то сломать или когда задач несколько.

### Создать задачу

Нажмите `Ctrl+N`, **New task** на проекте или `+▾` на панели инструментов.

![Диалог New task](./images/02-new-task.png)

1. Выберите **location**: **New worktree** для изолированной ветки или **Main checkout**, чтобы открыть общий (без worktree и без ветки).
2. Введите **Title**. Nest выводит из него имя ветки и папки; оба поля можно править отдельно.
3. Выберите **base branch**. По умолчанию — базовая ссылка проекта (`origin/HEAD`, если она резолвится, иначе текущая ветка).
4. Превью под полями показывает ветку, путь worktree и фактическую базу ещё до создания.
5. Выберите **Agent** для **Create & start** и при необходимости **setup script** (например `pnpm install`). Он выполняется в новом worktree и запоминается для проекта.
6. **Create & start** создаёт задачу и запускает агента, **Create task** только создаёт.

Диалог не блокирует окно: в дереве появляется строка операции с текущим шагом, и можно переключиться на другую задачу, пока worktree готовится. **Cancel creation** откатывает worktree, если сессия ещё не стартовала; **Close** даёт операции завершиться. Если агент не запустился после создания worktree, Nest предложит повтор без второй копии репозитория.

#### Задача на существующей ветке

В режиме worktree переключитесь на **Worktree on a branch you already have** и укажите ветку. Если введённое имя ветки уже существует, диалог скажет об этом и предложит **Use existing branch**; если ветку занимает другой worktree, он назовёт этот worktree вместо неё.

#### Где создаётся worktree

По умолчанию — рядом с репозиторием. Чтобы положить иначе, задайте **Settings → Workspace → Worktree directory** или укажите родительскую папку в диалоге. Существующие worktree не переносятся.

### Найти, сгруппировать, отсортировать

- **Поиск** вверху фильтрует карточки по названию, ветке и проекту; `Esc` очищает.
- **Workspace options** (кнопка с ползунками) задаёт группировку — `Project`, `Status`, `None` — сортировку — `Agent Activity`, `Recent`, `Name`, `Manual` — плотность `Detailed`/`Compact` и набор полей карточки: ветка, изменения, активность агентов, заметки, последняя активность, стадия.
- **Pinned** держит карточки наверху отдельной секцией. Закрепление — в меню `⋯`.
- Быстрые фильтры над списком: `All`, `Active`, `Attention` (непрочитанные или упавшие сессии).
- `Alt+↑` / `Alt+↓` двигают карточку с фокусом и переключают сортировку на `Manual`; порядок сохраняется, новая задача в worktree всегда встаёт в конец, а main checkout никогда не уходит с первого места своего проекта.
- **Мультивыделение** `Ctrl`+клик или диапазон `Shift`+клик: на панели массовых действий видно `N selected`, кнопки **Archive** и **Clear**, так что несколько завершённых воркспейсов можно убрать разом. `Esc` снимает выделение.
- Проект с более чем пятью неактивными worktree сворачивает их в одну строку `Show N more inactive…`.
- Влитые worktree распознаются: в меню проекта есть **Clean up N merged worktrees…**, чтобы архивировать их все сразу.
- Папку с репозиториями можно перетащить в боковую панель, чтобы добавить её как проект.

`F6` ставит клавиатурный фокус на выбранную карточку; дальше `↑` `↓` ходят по карточкам и группам, `→` раскрывает группу, `Enter` открывает воркспейс, `F2` переименовывает задачу.

### Переименовать, заметка, закрепить

- **Переименовать**: `F2`, двойной клик по названию или `⋯ → Rename workspace`.
- **Заметки**: `⋯ → Edit notes` (или значок заметки на карточке). Сохраняются по `Ctrl+Enter` и показываются значком на карточке.
- **Закрепить**: `⋯ → Pin workspace`.
- **Стадия**: `⋯ → Set workspace status`.

### Архив и удаление

- `⋯ → Archive workspace` останавливает живые PTY задачи и уносит карточку в **Archived** внизу панели. Worktree, ветка, скроллбек и заметки diff остаются; **Restore** возвращает карточку.
- `⋯ → Delete worktree…` удаляет насовсем. Диалог перечисляет незакоммиченные изменения и непушнутые коммиты и спрашивает, **Also delete local branch**. Если Windows держит файл, Nest предложит **Force delete**.
- **Main checkout** нельзя ни архивировать, ни удалить. Можно скрыть проект из боковой панели или убрать его из Nest; на диске ничего не удаляется.

Дальше: [Агенты и терминалы](./Agents-and-terminals.md).
