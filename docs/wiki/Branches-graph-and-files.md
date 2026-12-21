# Branches, graph and files

Besides the working diff, Nest shows three read-only views of the repository: **Branch Diff** for one branch against its base, **Graph** for history, and **Files** for the working tree or any revision.

## Branch Diff

`Branch Diff` compares the current branch with its base — every committed change of the branch plus the uncommitted work on top, which is what a pull request would show. Open it from the **Source Control** shortcut buttons or **Show branch diff** in the command palette.

![Branch Diff](./images/13-branch-diff.png)

- The header names the comparison, for example `main → nest/checkout-redesign + uncommitted`, and the count of commits and files.
- The **scope selector** above the tree starts on `All branch changes (N commits, M files)` and can narrow the review to one commit of the branch.
- The left tree inside the tab lists the changed files; **Filter file tree** and **Search changes** find a file or an occurrence — search runs over the whole change set, not only the open file. The tree column is resizable (drag or arrow keys, 180 px minimum).
- **Open file** opens the file preview of that revision; **Ask Agent** opens the Ask Agent dialog for that file or the whole diff — see [Diff and comments](./Diff-and-comments.md#ask-agent).
- **Prev file** / **Next file** walk the tree list; **Prev change** / **Next change** walk the hunks; **Whitespace** shows trailing-space changes; **Wrap** wraps long lines.
- **Fetch** refreshes the base and checks whether the remote moved since it was read; a banner says so if it is stale.
- A binary side or a file above the size limit is reported as such instead of showing broken text; a rename reads the old path from the base side.

## Git graph

The **Graph** tab in the centre draws the whole commit graph: local branches, remote-tracking ones and tags, with merge lines and badges.

![The Git graph](./images/08-graph.png)

- The scope selector limits the graph to **All branches**, **Local branches**, **Current (HEAD)**, or one specific branch or tag. The graph opens on `Current (HEAD)` by default and remembers the last scope you used instead of resetting every time.
- The search box matches a commit message, an author or a hash prefix.
- Click a commit to open its inspector on the right of the graph: hash, author, date and the changed files with their patches, paths first. The inspector opens immediately.
- Every column header (`Refs`, `Graph`, `Message`, `Author`, `Date`) and the split to the inspector have a divider: drag it or use the arrow keys to resize, so a long branch name or message fits.
- Select several commits with `Ctrl`+click or a `Shift`+click range; `Esc` clears the selection. The context menu and the inspector menu run the actions allowed for the selection — copy hash or message, create a branch, checkout, cherry-pick, or ask an agent about the commit. An action that needs a single commit says so instead of running on the wrong one.
- Right-click a single commit to open its patch, create a branch at it, or switch the checkout to it (detached). A badge and a **Return to branch** button appear while `HEAD` is detached.
- The **History** menu entry opens the same graph limited to the current branch's history.

## Files

**Files** browses the working tree of the workspace. The revision picker in its header can show the file tree of any other branch or tag instead.

![Files with a file preview](./images/09-files.png)

- The tree marks files with uncommitted changes as dirty dots and shows the file count. Every tracked and untracked file is listed — there is no path cap, so a repository with tens of thousands of files (or 100k) still shows its whole tree, virtualized so only the rows on screen are drawn.
- **Filter files** narrows the tree; **Collapse all** folds every folder; **Refresh** re-reads the workspace.
- Click a file to open it in the centre as a read-only preview with syntax highlighting.
- Right-click a file and choose **Reveal in Explorer** to select it in the OS file manager. The action is available for the working tree only; a file that is no longer on disk opens its folder instead.
- Picking another revision shows a `Viewing <ref> (read-only)` banner; **× Working tree** returns to the current workspace. A read-only tree does not mark working-tree status.
- Left panel remembers collapsed folders separately for each task and inspected revision.

### File preview and blame

The preview shows the file with its path, size, encoding and language, and a **Blame** toggle. The encoding label sits next to the size: exact for UTF-8, a guess marked `(likely)` otherwise. With blame on, every line is prefixed with the author and date of the commit that last touched it; hovering a line lists the commit and its message. Text in the preview can be selected and copied; **Ask Agent** in the preview header asks an agent about the whole file.

A `path:line` reference in the terminal opens the file at that line directly (`Ctrl`+click), which is the fastest way from an agent's message to the code it talks about.

Next: [Conflicts](./Conflicts.md).

---

## Русский

Помимо рабочего diff, Nest показывает три read-only вида репозитория: **Branch Diff** — ветка против базы, **Graph** — история, и **Files** — рабочее дерево или любая ревизия.

### Branch Diff

`Branch Diff` сравнивает текущую ветку с базой: все закоммиченные изменения ветки плюс незакоммиченная работа сверху — то, что показал бы pull request. Открывается из кнопок **Source Control** или командой **Show branch diff** в палитре.

![Branch Diff](./images/13-branch-diff.png)

- Заголовок называет сравнение, например `main → nest/checkout-redesign + uncommitted`, и число коммитов и файлов.
- **Селектор области** над деревом начинает с `All branch changes (N commits, M files)` и может сузить ревью до одного коммита ветки.
- Дерево слева внутри вкладки перечисляет изменённые файлы; **Filter file tree** и **Search changes** находят файл или вхождение — поиск идёт по всему набору изменений, а не только по открытому файлу. Колонку дерева можно менять по ширине (мышью или стрелками, минимум 180 px).
- **Open file** открывает превью файла этой ревизии; **Ask Agent** открывает диалог Ask Agent для файла или всего diff — см. [Diff и комментарии](./Diff-and-comments.md#ask-agent).
- **Prev file** / **Next file** ходят по списку дерева; **Prev change** / **Next change** — по хункам; **Whitespace** показывает изменения пробелов; **Wrap** переносит длинные строки.
- **Fetch** обновляет базу и проверяет, сдвинулся ли remote с момента чтения; если да, баннер скажет об этом.
- Бинарная сторона или файл выше лимита размера честно помечаются вместо битого текста; переименование читает старый путь со стороны базы.

### Git graph

Вкладка **Graph** в центре рисует весь граф коммитов: локальные ветки, remote-tracking и теги, с линиями merge и бейджами.

![Граф коммитов](./images/08-graph.png)

- Селектор области ограничивает граф до **All branches**, **Local branches**, **Current (HEAD)** или одной ветки/тега. По умолчанию граф открывается на `Current (HEAD)` и запоминает последнюю выбранную область, а не сбрасывается каждый раз.
- Поиск совпадает по сообщению коммита, автору или префиксу хэша.
- Клик по коммиту открывает инспектор справа от графа: хэш, автор, дата и изменённые файлы с патчами, сначала пути. Инспектор открывается сразу.
- У каждого столбца (`Refs`, `Graph`, `Message`, `Author`, `Date`) и у границы с инспектором есть разделитель: тяните мышью или стрелками, чтобы длинное имя ветки или сообщение поместилось.
- Несколько коммитов выделяются `Ctrl`+клик или диапазоном `Shift`+клик, `Esc` снимает выделение. Контекстное меню и меню инспектора запускают действия, разрешённые выделению: копировать хэш или сообщение, создать ветку, checkout, cherry-pick или спросить агента о коммите. Действие, которому нужен один коммит, так и говорит вместо того, чтобы сработать не на том.
- Правый клик по одному коммиту открывает его патч, создаёт ветку от него или переключает checkout на него (detached). Пока `HEAD` detached, видны бейдж и кнопка **Return to branch**.
- Пункт меню **History** открывает тот же граф, ограниченный историей текущей ветки.

### Files

**Files** показывает рабочее дерево воркспейса. Выбор ревизии в шапке панели позволяет смотреть дерево файлов любой другой ветки или тега.

![Files с превью файла](./images/09-files.png)

- Дерево помечает файлы с незакоммиченными изменениями точкой и показывает число файлов. Показываются все отслеживаемые и неотслеживаемые файлы — ограничения по числу путей нет, поэтому репозиторий с десятками тысяч файлов (и 100k) всё равно видит своё дерево целиком, виртуализированно: рисуются только строки на экране.
- **Filter files** сужает дерево; **Collapse all** сворачивает папки; **Refresh** перечитывает воркспейс.
- Клик по файлу открывает его в центре как read-only превью с подсветкой синтаксиса.
- Правый клик по файлу и **Reveal in Explorer** выделяет файл в файловом менеджере. Действие доступно только для рабочего дерева; если файла больше нет на диске, откроется его папка.
- У другой ревизии появляется баннер `Viewing <ref> (read-only)`; **× Working tree** возвращает текущий воркспейс. У read-only дерева нет статуса рабочего дерева.
- Левая панель запоминает свёрнутые папки отдельно для каждой задачи и просматриваемой ревизии.

### Превью файла и blame

Превью показывает путь, размер, кодировку и язык файла и переключатель **Blame**. Метка кодировки стоит рядом с размером: точная для UTF-8, иначе предположение с пометкой `(likely)`. С включённым blame перед каждой строкой стоят автор и дата коммита, последним трогавшего её; наведение на строку показывает коммит и его сообщение. Текст превью выделяется и копируется; **Ask Agent** в шапке превью спрашивает агента о файле целиком.

Ссылка `path:line` в терминале (`Ctrl`+клик) открывает файл сразу на этой строке — самый короткий путь от сообщения агента к коду, о котором оно говорит.

Дальше: [Конфликты](./Conflicts.md).
