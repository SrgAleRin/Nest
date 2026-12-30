# Database

The **Database** centre tool tab runs free-form SQL against PostgreSQL, MySQL/MariaDB and Microsoft SQL Server, shows the result page by page and browses the schema of a server.

![The Database tab with a paged result and the Database panel of the right column](./images/20-database.png)

## Connections and query tabs

Connections and open queries live in the `Database` section of the right column (`Files | Source Control | Database | Sessions`; when the column is narrow the four tabs show their icons only, with the name in the tooltip). The lists are the same in every workspace: connections are global to the app, not tied to a project or a task.

- `Add connection` opens the dialog: the engine (PostgreSQL, MySQL or SQL Server) and the endpoint. `Name`, `Database`, `Host`, `Port`, `User` and `Password`, then `Require SSL` and `Allow self-signed` (the second needs SSL on), and `Read-only session` for a connection that must never write. A `Connection URL` field fills the rest of the form for you.
- `Test connection` checks the endpoint without saving anything; `Save connection` stores it, `Save changes` updates it. Leaving the password empty on an existing connection keeps the stored one. Passwords are encrypted by the operating system (DPAPI on Windows) and never leave the machine or reach the renderer; saving a password fails when OS encryption is unavailable, and the dialog clears the field so the connection can still be saved without one.
- The `⋯` menu of a connection row has `Edit…`, `Duplicate…` and `Remove`; removing asks for confirmation and deletes the saved password too.
- `New query` opens a query tab and shows it in the centre `Database` tab; pick the server and the database in the toolbar pickers of the query (the first pick is the server you used last). The same command is in the command palette (`Ctrl+Shift+P`, then `New query`), and the `⌄` menu next to the `+` button of the terminal tab strip (`Tools` → `Database`) opens the right column section itself.
- Query tabs are global, and several of them may point at the same server and database: each one has its own server session, so two consoles can hold two transactions. A row reads `server · database` (a second tab on the same pair gets ` 2`, a third ` 3`), carries a dot — pulsing while a query runs, red on an error, blue when a result arrived in the background — and `×`.
- The centre `Database` tool tab belongs to the task you are on and shows the active query tab, with the running and unread dot on its own label. `×` on that tab only hides it: the query tab and its session live on in the right column, click its row to bring it back. `×` on a query row is the real close: a running query is cancelled, an open transaction may be rolled back and the server session is closed.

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

The sidebar is the schema tree of the active query tab's server: `databases → tables and views`, with `Filter databases` at the top. Past 20 databases it shows `N more · filter to narrow`.

- Database menu: `Create database…`, `Drop database…`, `Refresh`, `Copy name`, `Open in query`. Creating and dropping ask for confirmation and are disabled on a read-only connection.
- Table menu: `Describe`, `Insert name`, `Refresh tables`.

`Describe` opens the Describe column in place of the right panel: columns with their type, nullability, default and `PK` / `FK` / `UQ` / `AUTO` badges, indexes, foreign keys and comments. Closing it gives the right panel back.

![The Describe column with columns, indexes and foreign keys](./images/21-database-describe.png)

## Background sessions and drafts

A session and a running query survive leaving the tab. Switching to another task or to `Terminal`, `Diff` or `Graph` keeps the server session, the transaction and the query alive, and the Database tab shows a pulsing dot while a query runs and an unread dot when a result arrived in the background. Coming back shows the real elapsed timer, the finished result or the error.

- `×` on a query row in the right column closes the query and its session; `×` on the centre `Database` tab or `Esc` only hides the surface, the query keeps running.
- `Disconnect` in the `⋯` menu cancels the running query and closes the session while keeping the editor and the rows on screen; `Reconnect` does the same and refreshes the metadata.
- Switching the server or the database in the toolbar pickers closes the previous session, and an open transaction may be rolled back; the status line says so.
- An idle session closes after 30 minutes, and an open cursor after 5 minutes without a `Load more`. There is no daemon: quitting Nest closes every session.
- The SQL draft of every connection and database pair is saved as you type and encrypted by the OS in `nest.db`. A plain-text draft left by an older version is migrated once and the plain-text key is deleted. Without OS encryption drafts stay in memory for the run, and the panel shows a quiet warning.

## Read-only connections

The `Read-only` chip in the toolbar belongs to the selected server. A statement that would change data is refused before it reaches the server, and on PostgreSQL and MySQL the session itself is switched to a read-only transaction. On SQL Server the guard is the statement check only.

## Limits

There is no inline row editor or DDL designer, no SSH tunnel or proxy, and SQLite is not a server you can connect to. Each session serves one result set at a time and holds at most one open cursor, a statement returns its first recordset only, client-side `DELIMITER` and `GO` batches are not supported, and saving more rows than the 50 000-row grid cap to a file is not available yet. The list of query tabs lives for the run of the app: nothing is restored after a restart, the SQL text of each connection and database pair stays in the encrypted drafts.

Next: [Command palette and keyboard](./Command-palette-and-keyboard.md).

---

## Русский

Вкладка **Database** в центре выполняет произвольный SQL к PostgreSQL, MySQL/MariaDB и Microsoft SQL Server, показывает результат постранично и просматривает схему сервера.

![Вкладка Database с постраничным результатом и панелью Database в правой колонке](./images/20-database.png)

### Соединения и вкладки запросов

Соединения и открытые запросы живут в секции `Database` правой колонки (`Files | Source Control | Database | Sessions`; в узкой колонке четыре вкладки показывают только иконки, а название — в подсказке). Списки одинаковы в любом воркспейсе: соединения общие для приложения, а не привязаны к проекту или задаче.

- `Add connection` открывает диалог: движок (PostgreSQL, MySQL или SQL Server) и адрес. `Name`, `Database`, `Host`, `Port`, `User` и `Password`, затем `Require SSL` и `Allow self-signed` (второй переключатель требует SSL), а также `Read-only session` для соединения, которому запись запрещена. Поле `Connection URL` заполнит остальные поля за вас.
- `Test connection` проверяет адрес, ничего не сохраняя; `Save connection` сохраняет соединение, `Save changes` изменяет его. Пустое поле пароля у существующего соединения оставляет сохранённый пароль. Пароли шифрует операционная система (DPAPI в Windows), они не покидают машину и не попадают в рендерер; если шифрование ОС недоступно, сохранение пароля завершается ошибкой, а диалог очищает поле, чтобы соединение можно было сохранить без пароля.
- В меню `⋯` строки соединения — `Edit…`, `Duplicate…` и `Remove`; удаление спрашивает подтверждение и удаляет сохранённый пароль.
- `New query` открывает вкладку запроса и показывает её в центральной вкладке `Database`; сервер и базу выберите в пикерах тулбара запроса (первым подставляется сервер, которым пользовались последним). Та же команда есть в палитре (`Ctrl+Shift+P`, затем `New query`), а меню `⌄` рядом с кнопкой `+` в полосе вкладок терминала (`Tools` → `Database`) открывает саму секцию правой колонки.
- Вкладки запросов общие для приложения, и несколько из них могут смотреть на один сервер и одну базу: у каждой своя серверная сессия, так что две консоли могут держать две транзакции. Строка показывает `сервер · база` (вторая вкладка на ту же пару получает ` 2`, третья — ` 3`), точку — пульсирует, пока запрос идёт, красная при ошибке, синяя, если результат пришёл в фоне, — и `×`.
- Центральная вкладка `Database` принадлежит задаче, в которой вы находитесь, и показывает активную вкладку запроса, а на её подписи появляются точка выполнения и точка непрочитанного. `×` на ней только прячет поверхность: вкладка запроса и её сессия остаются в правой колонке, клик по строке возвращает её в центр. `×` на строке запроса — настоящее закрытие: идущий запрос отменяется, открытая транзакция может откатиться, серверная сессия закрывается.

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

Панель — это дерево схемы сервера активной вкладки запроса: `базы → таблицы и представления`, сверху фильтр `Filter databases`. Если баз больше 20, появляется строка `N more · filter to narrow`.

- Меню базы: `Create database…`, `Drop database…`, `Refresh`, `Copy name`, `Open in query`. Создание и удаление спрашивают подтверждение и недоступны на read-only соединении.
- Меню таблицы: `Describe`, `Insert name`, `Refresh tables`.

`Describe` открывает колонку Describe вместо правой панели: колонки с типом, допустимостью `NULL`, значением по умолчанию и бейджами `PK` / `FK` / `UQ` / `AUTO`, индексы, внешние ключи и комментарии. Закрытие возвращает правую панель.

![Колонка Describe с колонками, индексами и внешними ключами](./images/21-database-describe.png)

### Фоновые сессии и черновики

Сессия и выполняющийся запрос переживают уход с вкладки. Переключение на другую задачу или на `Terminal`, `Diff`, `Graph` сохраняет сессию, транзакцию и запрос, а вкладка Database показывает пульсирующую точку, пока запрос идёт, и точку непрочитанного, когда результат пришёл в фоне. При возврате видны реальный таймер, готовый результат или ошибка.

- `×` на строке запроса в правой колонке закрывает запрос и его сессию; `×` на центральной вкладке `Database` или `Esc` только прячет поверхность, запрос продолжает идти.
- `Disconnect` в меню `⋯` отменяет идущий запрос и закрывает сессию, оставляя редактор и строки на экране; `Reconnect` делает то же и обновляет метаданные.
- Переключение сервера или базы в пикерах тулбара закрывает предыдущую сессию, и открытая транзакция может откатиться — строка состояния об этом сообщает.
- Простаивающая сессия закрывается через 30 минут, открытый курсор — через 5 минут без `Load more`. Демона нет: выход из Nest закрывает все сессии.
- SQL-черновик каждой пары соединение-база сохраняется по мере ввода и шифруется ОС в `nest.db`. Черновик в открытом виде от старой версии переносится один раз, а ключ в открытом виде удаляется. Без шифрования ОС черновики живут в памяти до конца запуска, и панель показывает тихое предупреждение.

### Соединения только для чтения

Чип `Read-only` в панели относится к выбранному серверу. Оператор, который изменил бы данные, отклоняется до отправки на сервер, а в PostgreSQL и MySQL сама сессия переводится в транзакцию только для чтения. В SQL Server защита — только проверка оператора.

### Ограничения

Нет встроенного редактора строк и конструктора DDL, нет SSH-туннелей и прокси, SQLite нельзя подключить как сервер. Сессия обслуживает один набор результатов и держит не больше одного открытого курсора, оператор возвращает только первый recordset, клиентские `DELIMITER` и `GO` не поддерживаются, а сохранение в файл больше 50 000 строк таблицы пока недоступно. Список вкладок запросов живёт до конца запуска приложения: после рестарта ничего не восстанавливается, а SQL-текст каждой пары соединение-база остаётся в зашифрованных черновиках.

Дальше: [Command palette и клавиатура](./Command-palette-and-keyboard.md).
