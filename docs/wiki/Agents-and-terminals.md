# Agents and terminals

Nest does not embed a chat. Every session is a real terminal running an installed CLI agent — Claude Code, Codex, DeepSeek Harness, OpenCode, pi, GitHub Copilot CLI, ZCode, Qwen Code, a plain shell, or your own command.

## Start and switch sessions

- Click the `+` in the terminal strip to launch the profile set in **Settings → Harnesses → New tab**; click `▾` to pick from every installed profile.
- `Ctrl+1`…`Ctrl+9` switch centre tabs by number; `Ctrl+Tab` / `Ctrl+Shift+Tab` walk them; `Ctrl+W` closes the active tab (inside a terminal the shell keeps `Ctrl+W`).
- A workspace can host several sessions at once, for example Claude Code and Codex on the same task. They share the worktree but have separate terminals and scrollback.
- The terminal header carries the breadcrumb, the branch and the agent status; the status bar shows the workspace path, the shell and how long the session has been running.

![A terminal session in the workspace](./images/04-terminal.png)

## Statuses

The sidebar and the tab strip use a dot and a label, never colour alone:

| Status        | Meaning                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| `starting`    | The process is being launched.                                                                           |
| `running`     | The agent is writing output or thinking.                                                                 |
| `idle`        | The agent is silent. Nest does not guess that it is waiting for you.                                     |
| `needs_input` | Only with a hook protocol (today GitHub Copilot CLI): the agent asked a question or a permission prompt. |
| `exited`      | The process ended; the exit code is kept.                                                                |
| `failed`      | The process could not start or crashed.                                                                  |

A background session also becomes **unread** when its CLI rings the terminal bell or sends a desktop notification. The unread dot on the card and the **Attention** filter bring you to it; the unread bar in the sidebar jumps to the session.

## Resume a conversation

Nest remembers the conversation id of a session when the CLI exposes it. An exited session offers **Resume**:

- **Resume exact** continues that conversation by id;
- **Resume latest** falls back to the CLI's "last conversation" flag when the id is unknown;
- **View log** reopens the stored scrollback.

Closing the window hides Nest in the tray and the PTYs keep running. A full exit (**Quit Nest** in the tray menu) ends the PTYs; on the next start, sessions that were alive resume automatically in the same tabs through harness resume, with their scrollback above. The one exception is the plain **Terminal**: a shell has no conversation to continue, so reopening it starts a fresh shell in the same tab.

Resume support per CLI, flags and limitations are in [docs/harness-compat.md](https://github.com/SrgAleRin/Nest/blob/main/docs/harness-compat.md).

## Saved conversations

The right panel's **Sessions** tab lists the saved conversations of the current workspace, including ones started outside Nest. From a card you can **Open** a conversation in the same harness, or hand its recent messages to a different agent with **Copy context & open** to continue the work in another CLI.

Per CLI, Nest reads these conversations from the agent's own storage (Claude Code `~/.claude`, Codex `~/.codex`, pi, OpenCode, Qwen, Copilot and the deterministic fake harness used by tests).

## Terminal features

- Full xterm terminal: colours, TUI apps, resizing, mouse selection.
- `Ctrl+F` searches the scrollback and highlights matches; `Esc` closes the search.
- `Ctrl+Shift+C` / `Ctrl+Shift+V` (or `Ctrl+V`) copy and paste. `Ctrl+C` stays the interrupt signal; it copies only when there is a selection.
- `Ctrl`+click on a `path:line` reference printed in the terminal (for example `src/cart.js:12`) opens the file in the centre at that line and reveals it in **Files**.
- Selecting text in a terminal offers **Ask Agent** (`Ctrl+Shift+A`) and **Paste into another session**.
- A multi-line paste or a review note is written to the PTY in the way the CLI expects (bracketed paste for agents, line-by-line for the shell), then submitted once.

## When the agent is not found

Nest looks up each profile's command on `PATH`.

- Check that `where claude` (or your agent) finds it, then reopen **Settings**.
- For a non-standard install, set **Custom command** and its arguments in **Settings → Harnesses**.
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
| `needs_input` | Только с протоколом хуков (сегодня — GitHub Copilot CLI): агент задал вопрос или показал запрос разрешения. |
| `exited`      | Процесс завершился; код возврата сохранён.                                                                  |
| `failed`      | Процесс не стартовал или упал.                                                                              |

Фоновая сессия становится **непрочитанной**, если её CLI позвонил в терминальный bell или отправил системное уведомление. Точка на карточке и фильтр **Attention** приводят к ней; полоса непрочитанных в боковой панели переходит к сессии.

### Продолжить диалог

Nest запоминает id диалога, когда CLI его отдаёт. У завершённой сессии есть **Resume**:

- **Resume exact** продолжает именно этот диалог по id;
- **Resume latest** откатывается к флагу CLI «последний диалог», если id неизвестен;
- **View log** снова показывает сохранённый скроллбек.

Закрытие окна прячет Nest в трей, PTY продолжают работать. Полный выход (**Quit Nest** в меню трея) завершает PTY; при следующем запуске живые сессии поднимаются сами в тех же вкладках через resume, а скроллбек остаётся сверху. Исключение — обычный **Terminal**: у shell нет диалога, поэтому он открывается свежим в той же вкладке.

Поддержка resume по CLI, флаги и ограничения — в [docs/harness-compat.md](https://github.com/SrgAleRin/Nest/blob/main/docs/harness-compat.md).

### Сохранённые диалоги

Вкладка **Sessions** в правой панели перечисляет сохранённые диалоги текущего воркспейса, включая начатые вне Nest. С карточки можно **Open** диалог в том же harness или передать его последние сообщения другому агенту кнопкой **Copy context & open**, чтобы продолжить работу в другой CLI.

Nest читает эти диалоги из хранилищ самих агентов (Claude Code `~/.claude`, Codex `~/.codex`, pi, OpenCode, Qwen, Copilot и детерминированный fake-harness для тестов).

### Возможности терминала

- Полноценный xterm: цвета, TUI-приложения, изменение размера, выделение мышью.
- `Ctrl+F` ищет по скроллбеку и подсвечивает совпадения, `Esc` закрывает поиск.
- `Ctrl+Shift+C` / `Ctrl+Shift+V` (или `Ctrl+V`) копируют и вставляют. `Ctrl+C` остаётся сигналом прерывания и копирует только при наличии выделения.
- `Ctrl`+клик по ссылке `path:line` в выводе терминала (например `src/cart.js:12`) открывает файл в центре на этой строке и подсвечивает его в **Files**.
- Выделенный текст предлагает **Ask Agent** (`Ctrl+Shift+A`) и вставку в другую сессию.
- Многострочная вставка или заметка ревью пишется в PTY так, как ждёт CLI: bracketed paste для агентов, построчно для shell, а затем отправляется один раз.

### Если агент не найден

Nest ищет команду каждого профиля в `PATH`.

- Проверьте, что `where claude` (или ваш агент) что-то находит, и переоткройте **Settings**.
- Для нестандартной установки задайте **Custom command** и его аргументы в **Settings → Harnesses**.
- Если доступных профилей нет и ни один не включён, стартовый экран так и скажет и даст ссылку в настройки; выключенный профиль скрыт из списков, но его сохранённые сессии по-прежнему можно продолжить.

Дальше: [Diff и комментарии](./Diff-and-comments.md).
