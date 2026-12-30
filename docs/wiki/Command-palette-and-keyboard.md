# Command palette and keyboard

Every task, session and command is reachable from the keyboard. The palette is `Ctrl+Shift+P`; the terminal keeps the `Ctrl` keys a shell needs.

![The command palette](./images/11-palette.png)

## The command palette

`Ctrl+Shift+P` opens a searchable list of:

- **tasks** and their **sessions** by name — jumping to one opens the workspace and focuses that terminal;
- **agents** — `Start Claude Code`, `Start Codex` and the other installed profiles, plus stop and resume of the current session;
- **panels and tools** — `Show Files panel`, `Show Source Control panel`, `Show Sessions panel`, `Show diff in the center`, `Show branch diff`, `Show Git graph (all branches)`, `Show Branches panel`, `Show Compare panel`, `Inspect branch…`, `Show Database panel`, `New query`;
- **workspace commands** — `New task`, `Add project`, `Rescan worktrees`, `Refresh git status`, `Reveal workspace in Explorer`, `Pin workspace`, `Set workspace status: …`, `Rename workspace`, `Re-run task setup`, `Archive workspace`, `Send all open review comments`;
- **app commands** — `Settings`, `Toggle left sidebar`, `Collapse/Expand right panel`, `Show archived workspaces`, `Install Nest <version> and restart` when an update is ready;
- **plugin commands** — whatever an installed plugin registers through the host API, for example `System Monitor: Refresh now`.

Type a few letters: a prefix match ranks first, then a substring, then a fuzzy subsequence (`stp` finds `Start palette`). `↑` `↓` move, `Enter` runs, `Esc` closes.

## Global shortcuts

| Keys                          | Action                                         | Inside a terminal |
| ----------------------------- | ---------------------------------------------- | ----------------- |
| `Ctrl+Shift+P`                | Command palette                                | works             |
| `Ctrl+N`                      | New task in the selected project               | goes to the shell |
| `Ctrl+W`                      | Close the active session tab                   | goes to the shell |
| `Ctrl+B`                      | Show or hide the left panel                    | goes to the shell |
| `Ctrl+Shift+B`                | Show or hide the left panel                    | works             |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous session tab                    | works             |
| `Ctrl+1`…`Ctrl+9`             | Session tab by number                          | works             |
| ``Ctrl+` ``                   | Put the caret back into the active terminal    | works             |
| `F6` / `Shift+F6`             | Next / previous column (left → centre → right) | works             |

`Ctrl`+letter shortcuts match the physical key, so they keep working on a non-Latin layout.

## Columns and tab strips

- `F6` moves the focus between the left panel, the centre and the right panel — the only way out of a surface that owns its `Ctrl` keys. A collapsed panel takes the focus on its rail button; `Enter` opens it.
- Every tab strip is one tab stop: `←` `→` `Home` `End` move inside it, and the tab you land on is selected. That covers the right panel sections, the centre session tabs and the centre tool tabs.

## Left panel

| Keys                 | Action                                              |
| -------------------- | --------------------------------------------------- |
| `↑` `↓` `Home` `End` | Move between cards and group headers                |
| `→`                  | Expand a folded group, or step into its first child |
| `←`                  | Fold a group, or walk up to its parent              |
| `Enter`              | Open the workspace, or fold/unfold a group          |
| `F2`                 | Rename the focused task                             |
| `Delete`             | Delete the focused worktree (with confirmation)     |
| `Alt+↑` / `Alt+↓`    | Move the card; switches sorting to `Manual`         |
| `Esc`                | Drop a multi-selection, or clear the search box     |

## Terminal and editors

| Keys                            | Action                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------- |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | Copy / paste in the terminal                                                 |
| `Ctrl+F`                        | Search the terminal output, or the file in the diff editor                   |
| `Ctrl+Shift+A`                  | Ask an agent about the selection                                             |
| `Ctrl`+click                    | Open a `path:line` reference in the file preview                             |
| `Shift+Enter` / `Ctrl+Enter`    | Send the line encoding the harness expects                                   |
| `Ctrl+S`                        | Save the edited patch in the diff editor                                     |
| `Ctrl+Enter`                    | Add a comment, commit from the message box, save a note, send from Ask Agent |
| `Ctrl+Enter`                    | Run the selected SQL, or the statement under the cursor in the Database tab  |
| `Ctrl+Shift+Enter`              | Run the whole SQL script in the Database tab                                 |
| `Shift+Alt+F`                   | Format the SQL script in the Database tab                                    |
| `Esc`                           | Close a drawer, a search, a tool tab or a dialog                             |

The complete list, including resize handles, menus and every dialog, is in [docs/keyboard.md](https://github.com/SrgAleRin/Nest/blob/main/docs/keyboard.md).

Next: [Settings](./Settings.md).

---

## Русский

Любая задача, сессия и команда доступны с клавиатуры. Палитра — `Ctrl+Shift+P`; `Ctrl`-клавиши, нужные оболочке, терминал забирает себе.

![Палитра команд](./images/11-palette.png)

### Палитра команд

`Ctrl+Shift+P` открывает список с поиском по:

- **задачам** и их **сессиям** по имени — переход открывает воркспейс и ставит фокус в терминал;
- **агентам** — `Start Claude Code`, `Start Codex` и другие установленные профили, а также остановка и resume текущей сессии;
- **панелям и инструментам** — `Show Files panel`, `Show Source Control panel`, `Show Sessions panel`, `Show diff in the center`, `Show branch diff`, `Show Git graph (all branches)`, `Show Branches panel`, `Show Compare panel`, `Inspect branch…`, `Show Database panel`, `New query`;
- **командам воркспейса** — `New task`, `Add project`, `Rescan worktrees`, `Refresh git status`, `Reveal workspace in Explorer`, `Pin workspace`, `Set workspace status: …`, `Rename workspace`, `Re-run task setup`, `Archive workspace`, `Send all open review comments`;
- **командам приложения** — `Settings`, `Toggle left sidebar`, `Collapse/Expand right panel`, `Show archived workspaces`, `Install Nest <version> and restart`, когда обновление готово;
- **командам плагинов** — всё, что зарегистрировал установленный плагин через API хоста, например `System Monitor: Refresh now`.

Наберите несколько букв: сначала идёт совпадение с начала, затем подстрока, затем нечёткая подпоследовательность (`stp` находит `Start palette`). `↑` `↓` двигают, `Enter` выполняет, `Esc` закрывает.

### Глобальные сочетания

| Клавиши                       | Действие                                                | Внутри терминала |
| ----------------------------- | ------------------------------------------------------- | ---------------- |
| `Ctrl+Shift+P`                | Палитра команд                                          | работает         |
| `Ctrl+N`                      | Новая задача в выбранном проекте                        | уходит оболочке  |
| `Ctrl+W`                      | Закрыть активную вкладку сессии                         | уходит оболочке  |
| `Ctrl+B`                      | Показать/скрыть левую панель                            | уходит оболочке  |
| `Ctrl+Shift+B`                | Показать/скрыть левую панель                            | работает         |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Следующая / предыдущая вкладка                          | работает         |
| `Ctrl+1`…`Ctrl+9`             | Вкладка сессии по номеру                                | работает         |
| ``Ctrl+` ``                   | Вернуть каретку в активный терминал                     | работает         |
| `F6` / `Shift+F6`             | Следующая / предыдущая колонка (левая → центр → правая) | работает         |

`Ctrl`+буква сравниваются по физической клавише, поэтому сочетания работают и на нелатинской раскладке.

### Колонки и полосы вкладок

- `F6` переносит фокус между левой панелью, центром и правой панелью — единственный выход из поверхности, владеющей своими `Ctrl`-клавишами. Свёрнутая панель принимает фокус на кнопке рейла, `Enter` открывает её.
- Каждая полоса вкладок — одна точка табуляции: `←` `→` `Home` `End` двигаются внутри неё, и вкладка, на которую вы попали, сразу выбирается. Это полосы правой панели, вкладки сессий центра и вкладки инструментов центра.

### Левая панель

| Клавиши              | Действие                                         |
| -------------------- | ------------------------------------------------ |
| `↑` `↓` `Home` `End` | Карточки и заголовки групп                       |
| `→`                  | Раскрыть группу или войти в первого ребёнка      |
| `←`                  | Свернуть группу или подняться к родителю         |
| `Enter`              | Открыть воркспейс или свернуть/развернуть группу |
| `F2`                 | Переименовать задачу в фокусе                    |
| `Delete`             | Удалить worktree в фокусе (с подтверждением)     |
| `Alt+↑` / `Alt+↓`    | Сдвинуть карточку; включает сортировку `Manual`  |
| `Esc`                | Снять мультивыделение или очистить поиск         |

### Терминал и редакторы

| Клавиши                         | Действие                                                                     |
| ------------------------------- | ---------------------------------------------------------------------------- |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | Копировать / вставить в терминале                                            |
| `Ctrl+F`                        | Поиск по выводу терминала или по файлу в diff                                |
| `Ctrl+Shift+A`                  | Спросить агента о выделении                                                  |
| `Ctrl`+клик                     | Открыть ссылку `path:line` в превью файла                                    |
| `Shift+Enter` / `Ctrl+Enter`    | Отправить кодировку строки, которую ждёт harness                             |
| `Ctrl+S`                        | Сохранить отредактированный патч в diff                                      |
| `Ctrl+Enter`                    | Добавить комментарий, закоммитить, сохранить заметку, отправить из Ask Agent |
| `Ctrl+Enter`                    | Выполнить выделенный SQL или оператор под курсором во вкладке Database       |
| `Ctrl+Shift+Enter`              | Выполнить весь SQL-скрипт во вкладке Database                                |
| `Shift+Alt+F`                   | Отформатировать SQL-скрипт во вкладке Database                               |
| `Esc`                           | Закрыть шторку, поиск, инструмент или диалог                                 |

Полный список вместе с ручками изменения размера, меню и всеми диалогами — в [docs/keyboard.md](https://github.com/SrgAleRin/Nest/blob/main/docs/keyboard.md).

Дальше: [Настройки](./Settings.md).
