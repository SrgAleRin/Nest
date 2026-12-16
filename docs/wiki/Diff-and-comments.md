# Diff and comments

The diff reviews the whole working patch of a task in the centre column, while the file list and the commit block stay on the right. You can leave notes on a line, a range or a whole file, and send them to the agent in the terminal.

![A line note in the diff](./images/05-diff-comment.png)

## Open the diff

- Click a file in **Source Control** to open its patch in the centre; the list stays on the right, so the next file is one more click.
- Click **Open diff** in the **Source Control** `⋯` menu, or run **Show diff in the center** from the command palette, to see the whole patch of the task.
- `Branch Diff` is a separate tab for the whole branch against its base — see [Branches, graph and files](./Branches-graph-and-files.md).

The toolbar above the patch switches the comparison:

| Mode         | Shows                                                                      |
| ------------ | -------------------------------------------------------------------------- |
| **Both**     | Staged and unstaged changes together — the default view of the whole task. |
| **Unstaged** | Only what is still in the working tree.                                    |
| **Staged**   | Only what is in the index.                                                 |
| **vs base**  | The task branch against its base ref.                                      |

**Show whitespace** makes trailing and indentation changes visible. **Previous change** / **Next change** (`Alt+↑`/`Alt+↓` when the editor has focus, or the toolbar arrows) jump between hunks.

The file header carries **Copy file name** and **Copy file path**; the text in the patch can be selected and copied, without line numbers and `+`/`-` signs.

## Edit in place

The diff is an editor, not just a picture: a line can be changed right in the patch. `Ctrl+S` saves the edited patch to disk, `Ctrl+F` searches inside the file, and `Esc` closes the search or keeps an unsaved draft. A read-only view (a commit or a branch snapshot) does not accept edits.

## Comments for the agent

### Line and range notes

1. Hover the gutter next to a line and click the `+` button (`Comment on new line N`).
2. To cover several lines, click the `+` on the first line and `Shift`+click the `+` on the last.
3. Write the note in the composer and press `Ctrl+Enter` or **Add comment**.

The note is stored locally and drawn inline under its lines. It moves with the code when the lines shift. Edit, resolve or delete it from its own buttons.

### File notes

Click **Note** in the file header to write a note about the whole file. It is labelled `path (file)` and shown under the file header.

### Notes drawer and sending

- **Notes** opens the drawer with every open note of the current view; from there you can jump to a note, send one, or **Send all notes** at once.
- Sending writes `file:line` + the note text into the active agent session's terminal. The batch send reports how many notes went out.
- With no live session, Nest does not fail silently: it says why, copies the note to the clipboard and offers to start a session.
- A note whose hunk left the current comparison (it was staged, committed or the mode changed) stays in a separate **Outside this patch** area with the reason, instead of disappearing.
- Comments never block a commit. Sending to an agent is always an explicit action.

## Undo

- **Undo** in a file header drops every change of that file.
- **Undo all** drops every change of the current comparison.
- Both ask first and name what is dropped. An unmerged path is refused with `Resolve the conflict before undoing this file`.

## Ask Agent

Ask Agent sends a question or a task about the selected code to an agent session, without typing the prompt by hand.

![Ask Agent on a file of the branch diff](./images/15-ask-agent.png)

- **Intent**: _Ask question (no edits)_ or _Assign task (edit working tree)_.
- **Session**: pick a running agent session of the task, or start a new one from the dialog.
- **Question (optional)**: extra context for the agent.
- **What will be sent** shows the exact prompt: the comparison, the file and the instruction. Nothing is sent until you press **Send**.
- **Copy Prompt** copies the prepared text so you can paste it into any agent yourself.

In the diff, **Ask Agent** in the file header asks about the whole file; selecting lines offers the same dialog for just the range.

Next: [Source Control](./Source-Control.md).

---

## Русский

Diff показывает весь рабочий патч задачи в центре, пока список файлов и блок коммита остаются справа. Можно оставить заметку к строке, диапазону или целому файлу и отправить её агенту в терминал.

![Заметка к строке в diff](./images/05-diff-comment.png)

### Открыть diff

- Клик по файлу в **Source Control** открывает его патч в центре, а список остаётся справа — следующий файл в одном клике.
- **Open diff** в меню `⋯` панели **Source Control** или **Show diff in the center** в палитре команд открывают весь патч задачи.
- `Branch Diff` — отдельная вкладка для всей ветки против базы, см. [Ветки, граф и файлы](./Branches-graph-and-files.md).

Панель над патчем переключает сравнение:

| Режим        | Что показывает                                               |
| ------------ | ------------------------------------------------------------ |
| **Both**     | Staged и unstaged вместе — вид по умолчанию для всей задачи. |
| **Unstaged** | Только то, что ещё в рабочем дереве.                         |
| **Staged**   | Только то, что в индексе.                                    |
| **vs base**  | Ветка задачи против базовой ссылки.                          |

**Show whitespace** показывает изменения пробелов. **Previous change** / **Next change** (`Alt+↑`/`Alt+↓` при фокусе в редакторе или стрелки на панели) переходят между хунками.

В заголовке файла есть **Copy file name** и **Copy file path**; текст патча выделяется и копируется без номеров строк и знаков `+`/`-`.

### Правка прямо в diff

Diff — это редактор, а не картинка: строку можно править прямо в патче. `Ctrl+S` сохраняет отредактированный патч на диск, `Ctrl+F` ищет внутри файла, `Esc` закрывает поиск или оставляет несохранённый черновик. Read-only вид (коммит или снимок ветки) правок не принимает.

### Комментарии для агента

#### Заметки к строкам и диапазонам

1. Наведите мышь на желоб (gutter) рядом со строкой и нажмите `+` (`Comment on new line N`).
2. Для нескольких строк нажмите `+` у первой строки и кликните `+` с `Shift` у последней.
3. Напишите заметку в композере и нажмите `Ctrl+Enter` или **Add comment**.

Заметка хранится локально и рисуется прямо под своими строками. При сдвиге кода она переезжает вместе с ними. Редактировать, закрыть или удалить её можно её же кнопками.

#### Заметки к файлу

**Note** в заголовке файла — заметка ко всему файлу. Она подписана `path (file)` и показывается под заголовком файла.

#### Ящик заметок и отправка

- **Notes** открывает ящик со всеми открытыми заметками текущего вида: отсюда можно перейти к заметке, отправить одну или **Send all notes** разом.
- Отправка пишет в терминал активной сессии `file:line` и текст заметки. Пакетная отправка сообщает, сколько заметок ушло.
- Если живой сессии нет, Nest не молчит: он объясняет причину, копирует заметку в буфер обмена и предлагает запустить сессию.
- Заметка, чей хунк ушёл из текущего сравнения (застейджен, закоммичен или сменился режим), остаётся в отдельной области **Outside this patch** с причиной, а не пропадает.
- Комментарии не мешают коммиту. Отправка агенту — всегда явное действие.

### Undo

- **Undo** в заголовке файла откатывает все изменения этого файла.
- **Undo all** откатывает все изменения текущего сравнения.
- Оба спрашивают подтверждение и называют, что именно откатывается. Для неразрешённого конфликта отказ: `Resolve the conflict before undoing this file`.

### Ask Agent

Ask Agent отправляет вопрос или задачу по выделенному коду сессии агента, без ручного набора промпта.

![Ask Agent по файлу из Branch Diff](./images/15-ask-agent.png)

- **Intent**: _Ask question (no edits)_ или _Assign task (edit working tree)_.
- **Session**: выберите запущенную сессию задачи или запустите новую прямо из диалога.
- **Question (optional)**: дополнительный контекст для агента.
- **What will be sent** показывает точный промпт: сравнение, файл и инструкцию. Ничего не уходит до нажатия **Send**.
- **Copy Prompt** копирует подготовленный текст, чтобы вставить его в любого агента вручную.

В diff **Ask Agent** в заголовке файла спрашивает про весь файл; выделение строк предлагает тот же диалог для диапазона.

Дальше: [Source Control](./Source-Control.md).
