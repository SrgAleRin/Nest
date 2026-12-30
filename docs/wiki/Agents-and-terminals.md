# Agents and terminals

Nest does not embed a chat. Every session is a real terminal running an installed CLI agent — Claude Code, Codex, DeepSeek Harness, OpenCode, pi, GitHub Copilot CLI, ZCode, Qwen Code, a plain shell, or your own command.

## Start and switch sessions

- Click the `+` in the terminal strip to launch the profile set in **Settings → Harnesses → New tab**; click `▾` to pick from every installed profile.
- `Ctrl+1`…`Ctrl+9` switch centre tabs by number; `Ctrl+Tab` / `Ctrl+Shift+Tab` walk them; `Ctrl+W` closes the active tab (inside a terminal the shell keeps `Ctrl+W`).
- A workspace can host several sessions at once, for example Claude Code and Codex on the same task. They share the worktree but have separate terminals and scrollback.
- The terminal header carries the breadcrumb, the branch and the agent status; the status bar shows the workspace path, the shell and how long the session has been running.

![A terminal session in the workspace](./images/04-terminal.png)

## Tab titles, rename and order

- **A tab names itself.** Most CLIs create a conversation with a title; the tab takes that title instead of showing the wrapper command, and keeps following the conversation when the CLI renames it (for example after another prompt).
- **Rename by hand** with a double click on the tab, or with **Rename session tab** in the command palette. A name you typed is final: later automatic titles never replace it.
- **Drag a tab** to reorder the tabs of a workspace. The order is stored per workspace; a new tab is appended at the end.
- An ended or failed session shows an exit overlay in its own tab with **New session** — a fresh process in the same tab without continuing the old conversation — next to the resume buttons described below.

## Select output and hand it to an agent

Selecting text in a terminal — shell or agent — reveals a small action pill in the terminal strip. The same actions are in the terminal's right-click menu.

![Selecting terminal output reveals the action pill](./images/16-terminal-selection.png)

- **Paste to input** appears when an agent runs in the active tab: it puts the selection into that agent's input without pressing Enter, so you can add your own question and send it yourself.
- **Send to <agent>** appears when the active tab is a shell or another agent and the task has one agent session: it pastes into that session and switches to its tab.
- **Ask Agent…** (`Ctrl+Shift+A`) opens the full dialog with the terminal output as context: pick a session or start a new one, choose a question or a task, add an instruction, and see the exact prompt before **Send**.

![Ask Agent about the terminal selection](./images/16-terminal-ask-agent.png)

- A quick paste never submits on its own; only **Send** in the dialog does.
- The right-click menu also has the usual **Copy** / **Paste**, plus **Paste into this agent**, **Send to <agent>** (or **Send to another agent** with a submenu of sessions) and **Ask Agent…**.
- `Shift+Enter` and `Ctrl+Enter` are sent to the agent as the modified key it expects, not as a plain Enter.

## Statuses

The sidebar and the tab strip use a dot and a label, never colour alone:

| Status        | Meaning                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| `starting`    | The process is being launched.                                                                           |
| `running`     | The agent is writing output or thinking.                                                                 |
| `idle`        | The agent is silent. Nest does not guess that it is waiting for you.                                     |
| `needs_input` | A hook protocol or OSC 7501 reported a question or a permission prompt.                                   |
| `ready`       | The harness reported a completed turn that lasted at least 3 seconds; alive for the next instruction. Settles to `idle` after you view that exact session for 2 seconds in a focused, visible window. |
| `exited`      | The process ended; the exit code is kept.                                                                |
| `failed`      | The process could not start or crashed.                                                                  |

A background session also becomes **unread** when its CLI rings the terminal bell or sends a desktop notification. The unread dot on the card and the **Attention** filter bring you to it; the unread bar in the sidebar jumps to the session.

An unseen `ready` has no timeout and stays `ready`; viewing it with its tab selected, the Terminal surface visible and the window focused and visible for 2 seconds settles it to `idle`. `needs_input` is never acknowledged.

## Resume a conversation

Nest remembers the conversation id of a session when the CLI exposes it. An exited session offers **Resume**:

- **Resume exact** continues that conversation by id;
- **Resume latest** falls back to the CLI's "last conversation" flag when the id is unknown;
- **View log** reopens the stored scrollback.

Closing the window quits Nest and ends the PTYs; on the next start, sessions that were alive resume automatically in the same tabs through harness resume, with their scrollback above. The one exception is the plain **Terminal**: a shell has no conversation to continue, so reopening it starts a fresh shell in the same tab.

Resume support per CLI, flags and limitations are in [docs/harness-compat.md](https://github.com/SrgAleRin/Nest/blob/main/docs/harness-compat.md).

## Saved conversations

The right panel's **Sessions** tab lists the saved conversations of the current workspace, including ones started outside Nest. From a card you can **Open** a conversation in the same harness, or hand its recent messages to a different agent with **Copy context & open** to continue the work in another CLI.

The list is cached, so switching workspaces does not re-read every CLI transcript; the refresh button in its header forces a fresh read.

Per CLI, Nest reads these conversations from the agent's own storage (Claude Code `~/.claude`, Codex `~/.codex`, pi, OpenCode, Qwen, Copilot and the deterministic fake harness used by tests).

## Terminal features

- Terminals are separate profiles too: on Windows the detected `cmd.exe`, `pwsh` and `powershell.exe` are offered next to the default **Terminal**, and **Settings → Terminal → Custom shells** declares any number of your own.
- Full xterm terminal: colours, TUI apps, resizing, mouse selection.
- `Ctrl+F` searches the scrollback and highlights matches; `Esc` closes the search.
- `Ctrl+Shift+C` / `Ctrl+Shift+V` (or `Ctrl+V`) copy and paste. `Ctrl+C` stays the interrupt signal; it copies only when there is a selection.
- `Ctrl`+click on a `path:line` reference printed in the terminal (for example `src/cart.js:12` or
  `src/cart.js#L12`) opens the file in the centre at that line and reveals it in **Files**. While `Ctrl` is held, references under the pointer become links; a reference that matches no file or several files only shows a notice instead of guessing.
- A multi-line paste or a review note is written to the PTY in the way the CLI expects (bracketed paste for agents, line-by-line for the shell), then submitted once — after the CLI echoed the block, so a slow TUI does not swallow the Enter.

## When the agent is not found

Nest looks up each profile's command on `PATH`.

- Check that `where claude` (or your agent) finds it, then reopen **Settings**.
- For a non-standard install, set **Custom command** and its arguments in **Settings → Harnesses**.
- If the agent starts but fails on a certificate, proxy or other inherited variable, clear it for that agent alone in **Settings → Harnesses → Environment** with a line like `SSL_CERT_FILE=`.
- If no profile is available and none is enabled, the start screen says so and links to Settings; a disabled profile is hidden from the pickers but existing sessions still resume.

Next: [Diff and comments](./Diff-and-comments.md).

---

## Русский

Nest не встраивает собственный чат. Каждая сессия — настоящий терминал с установленной CLI-агентской программой: Claude Code, Codex, DeepSeek Harness, OpenCode, pi, GitHub Copilot CLI, ZCode, Qwen Code, обычный shell или ваша команда.

### Запуск и переключение сессий

- `+` в полосе терминала запускает профиль из **Settings → Harnesses → New tab**, `▾` открывает список всех установленных профилей.
- `Ctrl+1`…`Ctrl+9` переключают вкладки центра по номеру, `Ctrl+Tab` / `Ctrl+Shift+Tab` идут по ним по кругу, `Ctrl+W` закрывает активную вкладку (внутри терминала `Ctrl+W` остаётся оболочке).
- В одном воркспейсе может быть несколько сессий, например Claude Code и Codex в одной задаче. Они делят worktree, но терминалы и скроллбек у них свои.
- В шапке терминала — хлебные крошки, ветка и статус агента; в статус-баре — путь воркспейса, оболочка и сколько живёт сессия.

![Сессия в терминале](./images/04-terminal.png)

### Статусы

Боковая панель и вкладки показывают точку и подпись, а не только цвет:

| Статус        | Что значит                                                                                                  |
| ------------- | ----------------------------------------------------------------------------------------------------------- |
| `starting`    | Процесс запускается.                                                                                        |
| `running`     | Агент пишет вывод или работает.                                                                             |
| `idle`        | Агент молчит. Nest не угадывает, что он ждёт вас.                                                           |
| `needs_input` | Протокол хуков или OSC 7501 сообщил о вопросе или запросе разрешения.                                        |
| `ready`       | Харнес сообщил о завершённом ходе длительностью не меньше 3 секунд; процесс ждёт следующую инструкцию. Переходит в `idle`, когда вы смотрите на эту самую сессию 2 секунды в сфокусированном видимом окне. |
| `exited`      | Процесс завершился; код возврата сохранён.                                                                  |
| `failed`      | Процесс не стартовал или упал.                                                                              |

Фоновая сессия становится **непрочитанной**, если её CLI позвонил в терминальный bell или отправил системное уведомление. Точка на карточке и фильтр **Attention** приводят к ней; полоса непрочитанных в боковой панели переходит к сессии.

Неоткрытый `ready` не имеет таймаута и остаётся `ready`; просмотр этой же сессии с выбранной вкладкой, видимой поверхностью Terminal и сфокусированным видимым окном в течение 2 секунд переводит его в `idle`. `needs_input` никогда не подтверждается.

### Продолжить диалог

Nest запоминает id диалога, когда CLI его отдаёт. У завершённой сессии есть **Resume**:

- **Resume exact** продолжает именно этот диалог по id;
- **Resume latest** откатывается к флагу CLI «последний диалог», если id неизвестен;
- **View log** снова показывает сохранённый скроллбек.

Закрытие окна завершает Nest и PTY; при следующем запуске живые сессии поднимаются сами в тех же вкладках через resume, а скроллбек остаётся сверху. Исключение — обычный **Terminal**: у shell нет диалога, поэтому он открывается свежим в той же вкладке.

Поддержка resume по CLI, флаги и ограничения — в [docs/harness-compat.md](https://github.com/SrgAleRin/Nest/blob/main/docs/harness-compat.md).

### Сохранённые диалоги

Вкладка **Sessions** в правой панели перечисляет сохранённые диалоги текущего воркспейса, включая начатые вне Nest. С карточки можно **Open** диалог в том же harness или передать его последние сообщения другому агенту кнопкой **Copy context & open**, чтобы продолжить работу в другой CLI.

Список кэшируется, поэтому переключение воркспейсов не перечитывает транскрипты всех CLI; кнопка обновления в шапке заставляет перечитать заново.

Nest читает эти диалоги из хранилищ самих агентов (Claude Code `~/.claude`, Codex `~/.codex`, pi, OpenCode, Qwen, Copilot и детерминированный fake-harness для тестов).

### Имена вкладок, переименование и порядок

- **Вкладка называет себя сама.** Большинство CLI создают диалог с заголовком; вкладка берёт этот заголовок вместо имени обёртки и продолжает следить за диалогом, когда CLI меняет его (например после нового промпта).
- **Переименовать руками** — двойной клик по вкладке или **Rename session tab** в палитре команд. Введённое вами имя окончательное: автоматические заголовки его больше не заменят.
- **Перетащите вкладку**, чтобы изменить порядок вкладок воркспейса. Порядок хранится для каждого воркспейса; новая вкладка встаёт в конец.
- Завершённая или упавшая сессия показывает в своей вкладке оверлей выхода с **New session** — свежий процесс в той же вкладке без продолжения старого диалога — рядом с кнопками resume, описанными ниже.

### Выделить вывод и отдать агенту

Выделение текста в терминале — shell или агента — показывает в полосе терминала компактную панель действий. Те же действия есть в контекстном меню терминала по правому клику.

![Выделение вывода терминала показывает панель действий](./images/16-terminal-selection.png)

- **Paste to input** появляется, когда в активной вкладке запущен агент: вставляет выделение в его ввод без Enter, чтобы вы дописали свой вопрос и отправили сами.
- **Send to <agent>** появляется, когда активная вкладка — shell или другой агент, а в задаче есть одна сессия агента: вставляет текст в неё и переключается на её вкладку.
- **Ask Agent…** (`Ctrl+Shift+A`) открывает полный диалог с выводом терминала как контекстом: выберите сессию или запустите новую, вопрос или задачу, допишите инструкцию и посмотрите точный промпт до **Send**.

![Ask Agent по выделению терминала](./images/16-terminal-ask-agent.png)

- Быстрая вставка никогда не отправляет сама; отправляет только **Send** в диалоге.
- В контекстном меню справа — обычные **Copy** / **Paste**, а также **Paste into this agent**, **Send to <agent>** (или **Send to another agent** с подменю сессий) и **Ask Agent…**.
- `Shift+Enter` и `Ctrl+Enter` уходят агенту как модифицированная клавиша, которую он ждёт, а не как обычный Enter.

### Возможности терминала

- Терминалы — тоже отдельные профили: в Windows найденные `cmd.exe`, `pwsh` и `powershell.exe` предлагаются рядом с **Terminal** по умолчанию, а **Settings → Terminal → Custom shells** позволяет объявить любое число своих.
- Полноценный xterm: цвета, TUI-приложения, изменение размера, выделение мышью.
- `Ctrl+F` ищет по скроллбеку и подсвечивает совпадения, `Esc` закрывает поиск.
- `Ctrl+Shift+C` / `Ctrl+Shift+V` (или `Ctrl+V`) копируют и вставляют. `Ctrl+C` остаётся сигналом прерывания и копирует только при наличии выделения.
- `Ctrl`+клик по ссылке `path:line` в выводе терминала (например `src/cart.js:12` или
  `src/cart.js#L12`) открывает файл в центре на этой строке и подсвечивает его в **Files**. Пока зажат `Ctrl`, ссылки под курсором становятся кликабельными; ссылка, не совпавшая ни с одним файлом или с несколькими, показывает уведомление вместо догадки.
- Многострочная вставка или заметка ревью пишется в PTY так, как ждёт CLI: bracketed paste для агентов, построчно для shell, а затем отправляется один раз — после эха от CLI, чтобы медленный TUI не проглотил Enter.

### Если агент не найден

Nest ищет команду каждого профиля в `PATH`.

- Проверьте, что `where claude` (или ваш агент) что-то находит, и переоткройте **Settings**.
- Для нестандартной установки задайте **Custom command** и его аргументы в **Settings → Harnesses**.
- Если агент запускается, но падает из-за сертификата, прокси или другой унаследованной переменной, уберите её только для него в **Settings → Harnesses → Environment** строкой вида `SSL_CERT_FILE=`.
- Если доступных профилей нет и ни один не включён, стартовый экран так и скажет и даст ссылку в настройки; выключенный профиль скрыт из списков, но его сохранённые сессии по-прежнему можно продолжить.

Дальше: [Diff и комментарии](./Diff-and-comments.md).
