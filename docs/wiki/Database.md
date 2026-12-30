# Database

The **Database** centre tool tab runs free-form SQL against PostgreSQL, MySQL/MariaDB and Microsoft SQL Server, shows the result page by page and browses the schema of a server.

![The Database tab with a paged result and the schema sidebar](./images/20-database.png)

## Connect a server

The tab belongs to the task you are on. Open it from the `⌄` menu next to the `+` button of the terminal tab strip (`Tools` → `Database`) or from the command palette: `Ctrl+Shift+P`, then `Open database`. Once open it stays in the centre tab strip next to `Diff` and `Graph`, with the running and unread dot on its label. Press `Add connection` at the bottom of the sidebar. The dialog asks for the engine (PostgreSQL, MySQL or SQL Server) and the endpoint; a `Connection URL` field fills the rest of the form for you.

- `Name`, `Database`, `Host`, `Port`, `User` and `Password`, then `Require SSL` and `Allow self-signed` (the second needs SSL on), and `Read-only session` for a connection that must never write.
- `Test connection` checks the endpoint without saving anything; `Save connection` stores it, `Save changes` updates it. Leaving the password empty on an existing connection keeps the stored one.
- Passwords are encrypted by the operating system (DPAPI on Windows) and never leave the machine or reach the renderer; saving a password fails when OS encryption is unavailable, and the dialog clears the field so the connection can still be saved without one.
- Connections are global to the app, not tied to a project or a task. The Database tab itself is a centre tool tab, so each task has its own tab and its own session.

Nothing is fetched at startup: the tab paints the last known database names from the local cache and refreshes them in the background.

## The editor

The editor is CodeMirror 6 with highlighting for the dialect of the selected server and schema-backed autocomplete.

- `Run` (`Ctrl+Enter`) runs the selection, or the statement under the cursor when nothing is selected; `Ctrl+Shift+Enter` or `Run all` in the `⋯` menu runs the whole script; `Format` (`Shift+Alt+F`) formats it.
- A script is split into statements for the dialect of the connection; every statement gets its own result tab (`Result 1`, `Result 2`, …) and the batch stops at the first failure.
- A failed statement shows the structured error block with `Copy error` (formatted without credentials) and `Jump to position`, and the failed token is underlined in the editor.

## Results and paging

The grid is virtualised and shows column types, `NULL`, the row number, a JSON pretty-printer for `json` cells and a context menu for copying a row, a cell or a selection.

- The first page arrives as soon as the server has sent that many rows: Nest reads one page at a time through a server-side cursor, so an unbounded `SELECT` never buffers millions of rows in the app.
- While rows remain, the banner under the grid reads `Loaded N rows (more available)` with `Load +500`, `Load +2000` and `Copy loaded`. The page size chosen in the toolbar (`500 rows`, `1000 rows`, `2000 rows`) is remembered between runs.
- The grid holds at most 50 000 rows; at the cap the Load buttons stop with `Row cap reached (50000 rows). Add LIMIT or WHERE to narrow the query.`
- `Copy as TSV`, `Copy as CSV` and `Copy as JSON` in the `⋯` menu copy what is loaded; a TSV copy of a paged result starts with `-- first N rows loaded, more rows available`, while CSV stays RFC 4180 and JSON stays valid JSON.
- `Cancel` stops a running query or an in-flight `Load more`; the rows already loaded stay on screen.

## The schema sidebar and Describe

The sidebar lists `server → databases → tables and views`, with `Filter servers and databases` at the top. Past 20 databases on one server it shows `N more · filter to narrow`.

- Server menu: `Connect`, `Reconnect`, `Refresh databases`, `Edit…`, `Duplicate…`, `Remove`.
- Database menu: `Create database…`, `Drop database…`, `Refresh`, `Copy name`, `Open in query`. Creating and dropping ask for confirmation and are disabled on a read-only connection.
- Table menu: `Describe`, `Insert name`, `Refresh tables`.

`Describe` opens the Describe column in place of the right panel: columns with their type, nullability, default and `PK` / `FK` / `UQ` / `AUTO` badges, indexes, foreign keys and comments. Closing it gives the right panel back.

![The Describe column with columns, indexes and foreign keys](./images/21-database-describe.png)

## Background sessions and drafts

A session and a running query survive leaving the tab. Switching to another task or to `Terminal`, `Diff` or `Graph` keeps the server session, the transaction and the query alive, and the Database tab shows a pulsing dot while a query runs and an unread dot when a result arrived in the background. Coming back shows the real elapsed timer, the finished result or the error.

- `×` on the tab or `Esc` while a query is running asks `Close and cancel`; closing an idle tab disconnects its session.
- `Disconnect` in the `⋯` menu cancels the running query and closes the session while keeping the editor and the rows on screen; `Reconnect` does the same and refreshes the metadata.
- Switching `server → database` closes the previous session, and an open transaction may be rolled back; the status line says so.
- An idle session closes after 30 minutes, and an open cursor after 5 minutes without a `Load more`. There is no daemon: quitting Nest closes every session.
- The SQL draft of every connection and database pair is saved as you type and encrypted by the OS in `nest.db`. A plain-text draft left by an older version is migrated once and the plain-text key is deleted. Without OS encryption drafts stay in memory for the run, and the panel shows a quiet warning.

## Read-only connections

The `Read-only` chip in the toolbar belongs to the selected server. A statement that would change data is refused before it reaches the server, and on PostgreSQL and MySQL the session itself is switched to a read-only transaction. On SQL Server the guard is the statement check only.

## Limits

There is no inline row editor or DDL designer, no SSH tunnel or proxy, and SQLite is not a server you can connect to. Each session serves one result set at a time and holds at most one open cursor, a statement returns its first recordset only, client-side `DELIMITER` and `GO` batches are not supported, and saving more rows than the 50 000-row grid cap to a file is not available yet.

Next: [Command palette and keyboard](./Command-palette-and-keyboard.md).

---

## Русский

Вкладка **Database** в центре выполняет произвольный SQL к PostgreSQL, MySQL/MariaDB и Microsoft SQL Server, показывает результат постранично и просматривает схему сервера.

![Вкладка Database с постраничным результатом и боковой панелью схемы](./images/20-database.png)

### Подключить сервер

Вкладка принадлежит задаче, в которой вы находитесь. Открыть её можно из меню `⌄` рядом с кнопкой `+` в полосе вкладок терминала (`Tools` → `Database`) или из палитры команд: `Ctrl+Shift+P`, затем `Open database`. Открытая вкладка остаётся в полосе инструментов центра рядом с `Diff` и `Graph`, а на её подписи появляются точка выполнения и точка непрочитанного. Кнопка `Add connection` внизу боковой панели открывает диалог: выберите движок (PostgreSQL, MySQL или SQL Server), а поле `Connection URL` заполнит остальные поля за вас.

- `Name`, `Database`, `Host`, `Port`, `User` и `Password`, затем `Require SSL` и `Allow self-signed` (второй переключатель требует SSL), а также `Read-only session` для соединения, которому запись запрещена.
- `Test connection` проверяет адрес, ничего не сохраняя; `Save connection` сохраняет соединение, `Save changes` изменяет его. Пустое поле пароля у существующего соединения оставляет сохранённый пароль.
- Пароли шифрует операционная система (DPAPI в Windows), они не покидают машину и не попадают в рендерер; если шифрование ОС недоступно, сохранение пароля завершается ошибкой, а диалог очищает поле, чтобы соединение можно было сохранить без пароля.
- Соединения общие для приложения, а не привязаны к проекту или задаче. Сама вкладка Database — инструмент центра, поэтому у каждой задачи своя вкладка и своя сессия.

При старте ничего не запрашивается: вкладка рисует последние известные имена баз из локального кэша и обновляет их в фоне.

### Редактор

Редактор — CodeMirror 6 с подсветкой диалекта выбранного сервера и автодополнением по схеме.

- `Run` (`Ctrl+Enter`) выполняет выделение, а без выделения — оператор под курсором; `Ctrl+Shift+Enter` или `Run all` в меню `⋯` выполняет весь скрипт; `Format` (`Shift+Alt+F`) форматирует его.
- Скрипт разбивается на операторы по диалекту соединения; у каждого оператора своя вкладка результата (`Result 1`, `Result 2`, …), и пакет останавливается на первой ошибке.
- Для упавшего оператора показывается структурный блок ошибки с `Copy error` (без учётных данных) и `Jump to position`, а упавший токен подчёркивается в редакторе.

### Результаты и постраничная загрузка

Таблица виртуализирована и показывает типы колонок, `NULL`, номер строки, JSON-просмотр для ячеек `json` и контекстное меню для копирования строки, ячейки или выделения.

- Первая страница приходит, как только сервер отдал столько строк: Nest читает по одной странице через серверный курсор, поэтому неограниченный `SELECT` не буферизует миллионы строк в приложении.
- Пока строки остались, под таблицей виден баннер `Loaded N rows (more available)` с кнопками `Load +500`, `Load +2000` и `Copy loaded`. Размер страницы из панели (`500 rows`, `1000 rows`, `2000 rows`) запоминается между запусками.
- В таблице не больше 50 000 строк; на этом пределе кнопки загрузки останавливаются с сообщением `Row cap reached (50000 rows). Add LIMIT or WHERE to narrow the query.`
- `Copy as TSV`, `Copy as CSV` и `Copy as JSON` в меню `⋯` копируют загруженное; TSV-копия постраничного результата начинается с `-- first N rows loaded, more rows available`, а CSV остаётся RFC 4180, JSON — валидным JSON.
- `Cancel` останавливает выполняющийся запрос или идущую загрузку `Load more`; уже загруженные строки остаются на экране.

### Боковая панель схемы и Describe

Панель показывает `сервер → базы → таблицы и представления`, сверху — фильтр `Filter servers and databases`. Если у сервера больше 20 баз, появляется строка `N more · filter to narrow`.

- Меню сервера: `Connect`, `Reconnect`, `Refresh databases`, `Edit…`, `Duplicate…`, `Remove`.
- Меню базы: `Create database…`, `Drop database…`, `Refresh`, `Copy name`, `Open in query`. Создание и удаление спрашивают подтверждение и недоступны на read-only соединении.
- Меню таблицы: `Describe`, `Insert name`, `Refresh tables`.

`Describe` открывает колонку Describe вместо правой панели: колонки с типом, допустимостью `NULL`, значением по умолчанию и бейджами `PK` / `FK` / `UQ` / `AUTO`, индексы, внешние ключи и комментарии. Закрытие возвращает правую панель.

![Колонка Describe с колонками, индексами и внешними ключами](./images/21-database-describe.png)

### Фоновые сессии и черновики

Сессия и выполняющийся запрос переживают уход с вкладки. Переключение на другую задачу или на `Terminal`, `Diff`, `Graph` сохраняет сессию, транзакцию и запрос, а вкладка Database показывает пульсирующую точку, пока запрос идёт, и точку непрочитанного, когда результат пришёл в фоне. При возврате видны реальный таймер, готовый результат или ошибка.

- `×` на вкладке или `Esc` во время запроса спрашивает `Close and cancel`; закрытие простаивающей вкладки закрывает её сессию.
- `Disconnect` в меню `⋯` отменяет идущий запрос и закрывает сессию, оставляя редактор и строки на экране; `Reconnect` делает то же и обновляет метаданные.
- Переключение `сервер → база` закрывает предыдущую сессию, и открытая транзакция может откатиться — строка состояния об этом сообщает.
- Простаивающая сессия закрывается через 30 минут, открытый курсор — через 5 минут без `Load more`. Демона нет: выход из Nest закрывает все сессии.
- SQL-черновик каждой пары соединение-база сохраняется по мере ввода и шифруется ОС в `nest.db`. Черновик в открытом виде от старой версии переносится один раз, а ключ в открытом виде удаляется. Без шифрования ОС черновики живут в памяти до конца запуска, и панель показывает тихое предупреждение.

### Соединения только для чтения

Чип `Read-only` в панели относится к выбранному серверу. Оператор, который изменил бы данные, отклоняется до отправки на сервер, а в PostgreSQL и MySQL сама сессия переводится в транзакцию только для чтения. В SQL Server защита — только проверка оператора.

### Ограничения

Нет встроенного редактора строк и конструктора DDL, нет SSH-туннелей и прокси, SQLite нельзя подключить как сервер. Сессия обслуживает один набор результатов и держит не больше одного открытого курсора, оператор возвращает только первый recordset, клиентские `DELIMITER` и `GO` не поддерживаются, а сохранение в файл больше 50 000 строк таблицы пока недоступно.

Дальше: [Command palette и клавиатура](./Command-palette-and-keyboard.md).
