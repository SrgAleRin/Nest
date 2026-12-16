# Source Control

The **Source Control** tab on the right is the git panel of the current workspace: branch and upstream, changes, the commit block, and the entry points to Branches, Compare, Branch Diff and the graph.

![Source Control for a task](./images/06-source-control.png)

## The header

- The **branch chip** shows the current branch; the copy button next to it copies the name. For the main checkout the panel says so explicitly.
- **Upstream** and ahead/behind counts appear next to it, or `no upstream` when there is none yet.
- The main action depends on the branch state: **Publish branch** for a local branch with no upstream, **Push** / **Pull** otherwise (pull is fast-forward only; a diverged branch offers a fetch and a rebase instead of a silent merge).
- **Refresh** re-reads the status. Opening the panel never runs network commands by itself.
- The `⋯` menu opens the other views: **Open diff**, **Git graph (all branches)**, **History**, **Compare branches**, **Branches**, **Fetch from remote**, **Push**, **Publish branch**.
- The branch button in the status bar does the same: a click opens the Git graph, a right click offers **Copy branch name**, **Open Branches** and **Open Git Graph**.

The right column belongs to each workspace: the section you left open (`Files`, `Source Control`, `Sessions`, a plugin tab) and the subview inside it come back when you return to that task, instead of following the previous task.

## Changes

Changes are grouped into **Conflicts**, **Unstaged**, **Staged** and **Untracked**, each with a count and per-side `+/-` numbers. A partially staged file appears twice — once in `Staged`, once in `Unstaged` — each row with its own numbers.

- Click a row (or press `Enter`) to open its patch in the centre while the list stays on the right.
- The `+` on a row stages it; `-` on a staged row unstages it. **Stage all** and **Stage group** do the same for a whole group.
- **Filter changes** narrows the list by file name or path; the toggle next to it switches between a directory tree and a flat list.
- **Discard** on a row names its scope before it reverts. On an `Unstaged` row of a partially staged file it reverts only the working-tree changes and keeps the staged part.
- **Undo** in a file header and **Undo all** in the diff toolbar drop changes for a file or the whole comparison, behind a confirmation that names what is dropped.

## Commit and push

The commit block is pinned at the bottom and available without scrolling the list.

1. Stage what the commit should contain — **Commit** records only the staged changes.
2. Write the **commit message** and press `Ctrl+Enter` or **Commit**. The first commit works in a repository without `HEAD`; **Amend last commit** reuses the previous message and rewrites that commit instead.
3. Push with the header button. If the push fails, the commit stays local: the panel shows the reason and offers to retry the push, not the commit.

The draft message and **Amend** belong to the task: switching tasks does not mix them.

## Branches subview

**Branches** in the Source Control shortcuts opens the branch manager in the right panel. It replaces the change list until you click **← Source Control**.

![The Branches subview](./images/07-branches.png)

- **Tree or flat**: the toggle switches between a folder tree of branch names and a flat list with full names.
- **Filter branches** searches by name, upstream or last commit subject; **Recent** / **Name** sorts.
- **New branch** (`+`) creates a branch and switches to it.
- The `⋯` menu of a row runs the branch operations: **Checkout**, **Compare**, **Browse files**, **New task from branch**, **Rebase**, **Merge**, **Cherry-pick**, **Delete**. Actions that are not safe for that branch state are disabled with the reason.
- The copy buttons copy the branch name, a commit hash or a commit message.
- Selecting a branch shows its last commits; one commit can be cherry-picked onto the current branch from there.

You can compare branches from the **Compare** subview: both pickers are searchable — type to filter refs, `Enter` or a click picks one, `Esc` closes the list. The difference opens as a read-only patch in the centre. **Switch here** is always a separate, explicit action; a branch checked out in another worktree cannot be switched to.

### When a sequence stops on a conflict

A rebase, merge or cherry-pick that stopped on conflicts shows a banner in the panel with what blocks it. From the banner you can **Continue**, **Abort** (or **Skip** for a rebase) once the conflicts are resolved, or **Resolve conflict** to open the conflicted file in the centre.

Next: [Branches, graph and files](./Branches-graph-and-files.md).

---

## Русский

Вкладка **Source Control** справа — git-панель текущего воркспейса: ветка и upstream, изменения, блок коммита и входы в Branches, Compare, Branch Diff и граф.

![Source Control для задачи](./images/06-source-control.png)

### Шапка

- **Ветка** — чип с текущей веткой; кнопка копирования рядом копирует имя. Для main checkout панель явно это говорит.
- **Upstream** и счётчики ahead/behind рядом, или `no upstream`, пока её нет.
- Главное действие зависит от состояния ветки: **Publish branch** для локальной ветки без upstream, иначе **Push** / **Pull** (pull только fast-forward; разошедшаяся ветка предлагает fetch и rebase, а не молчаливый merge).
- **Refresh** перечитывает статус. Открытие панели само по себе не запускает сетевых команд.
- Меню `⋯` открывает остальные виды: **Open diff**, **Git graph (all branches)**, **History**, **Compare branches**, **Branches**, **Fetch from remote**, **Push**, **Publish branch**.
- Кнопка ветки в статус-баре делает то же: клик открывает граф, правый клик предлагает **Copy branch name**, **Open Branches** и **Open Git Graph**.

Правая колонка принадлежит каждому воркспейсу: раздел, который вы оставили открытым (`Files`, `Source Control`, `Sessions`, вкладка плагина), и подвкладка внутри него возвращаются, когда вы возвращаетесь к задаче, а не тянутся за предыдущей.

### Изменения

Изменения сгруппированы в **Conflicts**, **Unstaged**, **Staged** и **Untracked** — с количеством и `+/-` по сторонам. Частично застейдженный файл виден дважды — в `Staged` и в `Unstaged`, у каждой строки свои числа.

- Клик по строке (или `Enter`) открывает её патч в центре, список остаётся справа.
- `+` на строке стейджит её, `-` на застейдженной — убирает из индекса. **Stage all** и **Stage group** делают то же для группы.
- **Filter changes** сужает список по имени или пути; переключатель рядом меняет дерево папок на плоский список.
- **Discard** на строке называет свою область перед откатом. На строке `Unstaged` частично застейдженного файла откатывает только рабочее дерево, сохраняя staged-часть.
- **Undo** в заголовке файла и **Undo all** на панели diff откатывают изменения файла или всего сравнения, за подтверждением с указанием, что удаляется.

### Commit и push

Блок коммита закреплён внизу и доступен без прокрутки списка.

1. Застейджьте то, что должно войти в коммит — **Commit** записывает только индекс.
2. Напишите **commit message** и нажмите `Ctrl+Enter` или **Commit**. Первый коммит работает и без `HEAD`; **Amend last commit** переиспользует прошлое сообщение и переписывает тот коммит.
3. Отправьте кнопкой в шапке. Если push не удался, коммит остаётся локально: панель показывает причину и предлагает повторить push, а не коммит.

Черновик сообщения и **Amend** принадлежат задаче: при переключении задач они не смешиваются.

### Подвкладка Branches

**Branches** в кнопках Source Control открывает менеджер веток в правой панели и заменяет список изменений, пока вы не нажмёте **← Source Control**.

![Подвкладка Branches](./images/07-branches.png)

- **Tree или flat**: переключатель между деревом папок веток и плоским списком полных имён.
- **Filter branches** ищет по имени, upstream или теме последнего коммита; **Recent** / **Name** сортируют.
- **New branch** (`+`) создаёт ветку и переключается на неё.
- Меню `⋯` строки запускает операции ветки: **Checkout**, **Compare**, **Browse files**, **New task from branch**, **Rebase**, **Merge**, **Cherry-pick**, **Delete**. Небезопасные для состояния ветки действия отключены с причиной.
- Кнопки копирования копируют имя ветки, хэш или сообщение коммита.
- Для выбранной ветки видны её последние коммиты; из них можно сделать cherry-pick в текущую ветку.

Сравнить ветки можно в подвкладке **Compare**: оба пикера ищут по вводу — наберите имя, чтобы отфильтровать ссылки, `Enter` или клик выбирает, `Esc` закрывает список. Разница откроется read-only патчем в центре. **Switch here** — всегда отдельное явное действие; на ветку, занятую другим worktree, переключиться нельзя.

### Если последовательность встала на конфликте

Rebase, merge или cherry-pick, остановившийся на конфликтах, показывает баннер панели с тем, что мешает. Из баннера можно **Continue**, **Abort** (или **Skip** для rebase), когда конфликты разрешены, либо **Resolve conflict**, чтобы открыть конфликтный файл в центре.

Дальше: [Ветки, граф и файлы](./Branches-graph-and-files.md).
