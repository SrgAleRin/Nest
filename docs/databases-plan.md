> Internal implementation plan.

# Интеграция с базами данных (MSSQL, MySQL, PostgreSQL)

Не полноценный DB-клиент: свободный SQL-запрос с подсветкой и форматированием, просмотр результата,
плюс минимальное управление базами и схемой. Reference-реализация, из которой берём модель адаптеров
и запросы к `information_schema`: `github.com/martimmpr/vscode-db-manager`.

## 1. Границы

Входит (и обязательно к соблюдению): старт приложения и открытие вкладки `Database` не ждут
сеть — метаданные баз и таблиц показываются из кэша и обновляются в фоне.

- подключения к **нескольким серверам** PostgreSQL, MySQL/MariaDB и MSSQL одновременно (хост,
  порт, пользователь, пароль, SSL, read-only, база по умолчанию) и **много баз на одном сервере**;
- единый SQL-редактор в центре (вкладка `Database`): подсветка синтаксиса по диалекту, запуск
  выделения / текущего стейтмента / всего текста, `Pretty print` (форматирование SQL);
- таблица результата: колонки с типами, NULL, виртуализация, pretty-print JSON-ячеек,
  `affected rows` и время; структурированная ошибка с позицией;
- копирование результата запроса (TSV/CSV/JSON) и текста ошибки выполнения;
- список баз сервера с поиском и быстрым переключением (в том числе недавние), создание и
  удаление базы с подтверждением, обновление списка;
- обозреватель схемы: таблицы и представления, описание таблицы (колонки, типы, nullability,
  default, PK/unique/auto-increment, индексы, внешние ключи, комментарии) — nice to have;
- кэш схемы для автодополнения в редакторе — последний этап.

Не входит (сознательно): редактирование строк и таблиц, экспорт CSV/SQL, SSH-туннели, SQLite,
встроенный CLI-терминал, миграции, история запросов в `nest.db` (в MVP — черновики в
renderer-storage), общий шлюз к БД и шаринг одного соединения между вкладками.

## 2. Решения

- **Драйверы — чистый JS**, без native-модулей, поэтому `asarUnpack` не нужен:
  `pg` (PostgreSQL, MIT), `mysql2` (MySQL/MariaDB, MIT), `mssql` (MSSQL, MIT, тянет `tedious`).
  Импортируются только в `packages/core`, не в рендерере.
- **Код по слоям**: адаптеры и SQL-утилиты — `packages/core/src/db/`; хранение подключений —
  `packages/core/src/services/databases.ts`; кэш метаданных, сессии и шифрование пароля —
  `apps/desktop/src/main/db/`; UI — `apps/desktop/src/renderer/src/components/db/`. `packages/core`
  остаётся без `electron`.
- **Пароль не хранится в открытом виде**: `nest.db` держит только непрозрачную строку `secret`,
  которую main шифрует/расшифровывает через `safeStorage` (DPAPI на Windows). Если шифрование
  недоступно, сохранение пароля отклоняется с `db_secret_unavailable`, а диалог остаётся открытым,
  чтобы подключение можно было сохранить без пароля. Смена хоста/порта/пользователя/диалекта
  сохранённый секрет не трогает: `password: undefined` в `db.connections.save` означает «оставить
  как есть», `null` — очистить, строка — заменить. Пароль никогда не пишется в лог и не уходит в
  `NestEvent`.
- **Подключение — это сервер, а не база**: `db_connections` хранит endpoint и `default_database`
  (подставляется при открытии вкладки). Список баз — это кэш, а не источник истины: он читается
  `db.databases` и складывается в `nest.db` (`db_databases`), поэтому дерево рисуется сразу после
  старта и без сети. `db_databases` хранит только кэш имён баз с признаком `is_default` и
  `fetched_at`; группы Recent в main нет — она собирается рендерером из localStorage
  (`nest.db.recent.<connectionId>`, MRU 5 на сервер).
- **Никакой работы при старте приложения**: `ConnectionManager` создаётся с пустыми картами, ни
  одно TCP-соединение не открывается и пакеты драйверов не загружаются до явного запроса данных:
  раскрытие сервера в сайдбаре, фоновое обновление после открытия вкладки, `Refresh`, `Run` или
  `Test connection`. Порядок загрузки окна и профилировщик старта (`startup-profile.ts`) не меняются.
- **Каждый сетевой вызов ограничен по времени**: метаданные — 5 с (`metadataTimeoutMs`),
  подключение (`db.test`, `db.sessions.open`) — 10 с (`connectTimeoutMs`, ошибка
  `db_connection_failed`), сокет драйвера — 5 с (`connectionTimeoutMillis` у `pg`, `connectTimeout`
  у `mysql2`, `connectTimeout` у `mssql`). Сессия или admin-соединение, открывшиеся после
  таймаута, закрываются, а не остаются висеть.
- **TLS и `db.test`.** Один чекбокс `ssl` на все диалекты. Для MSSQL шифрование включено
  всегда (как в `tedious` по умолчанию), а `ssl`/`allowSelfSigned` управляют проверкой
  сертификата: `ssl: false` — шифрование без проверки, `ssl: true` — проверка, плюс
  `allowSelfSigned` разрешает самоподписанный сертификат. `db.test` проверяет именно выбранную
  базу (`defaultDatabase` или поле `Database` диалога), а не только доступность сервера: pg при
  заданной базе не перебирает `postgres`/`template1`, MySQL подключается к ней, MSSQL — к
  `master` только когда база не задана.
- **Stale-while-revalidate**: любые метаданные (`databases`, `tables`, `describe`) сначала
  отдаются из кэша с `fetchedAt`, даже устаревшие; обновление идёт фоном и заменяет данные без
  спиннера поверх них. TTL — 5 минут; `Refresh` и мутации (create/drop базы) инвалидируют
  точечно. Single-flight в main действует на оба случая: и на фоновое обновление, и на холодный
  промах — параллельные запросы одного ключа ждут одну загрузку, поэтому сеть не дёргается из
  каждой вкладки.
- **Сессия открывается лениво**: `db.sessions.open` вызывается при первом `Run` на этой базе, а
  не при монтировании вкладки. Открытие вкладки и переключение базы не ждут сеть: редактор
  показывает черновик пары, дерево — из кэша, соединение поднимается к первому запросу;
  результата до первого `Run` нет, а результат прежней пары при переключении сбрасывается.
- **Код вкладки — отдельный чанк**: `DbPanel` грузится через `React.lazy`/динамический `import()`
  вместе с `@codemirror/lang-sql` и `sql-formatter` (как уже сделано в `highlight.ts` и
  `diffEditor/languages.ts`), поэтому старт приложения и открытие обычной сессии не платят за
  базу данных.
- **Без пула на сервер**: пула соединений на сервер нет. Каждый вызов драйвера (`test`,
  `openAdmin`, `listTables`, `describeTable`) открывает короткое соединение или admin-соединение и
  сразу закрывает его. Сессия `(tabId, connectionId, database)` держит одно соединение на время
  жизни (MSSQL — `ConnectionPool` с `max: 1`); запросы в ней идут последовательно, поэтому
  `BEGIN … COMMIT`, `SET`, temp-таблицы ведут себя ожидаемо. Несколько вкладок могут одновременно
  работать с разными (или одинаковыми) базами одного сервера. Смена базы в тулбаре закрывает
  старую сессию (незакоммиченная транзакция откатывается), а новая откроется при следующем `Run`
  на той же вкладке; текст запроса прошлой пары остаётся в её черновике. Закрытие вкладки
  закрывает её сессию. Интроспекция схемы идёт отдельным коротким admin-соединением и не мешает
  открытой транзакции.
- **Список баз — страница и фильтр**: на одном сервере (MySQL) базы могут исчисляться сотнями,
  поэтому список в сайдбаре не виртуализирован: показываются первые 20 баз сервера и строка
  `N more · filter to narrow`, список фильтруется строкой поиска и кэшируется по `connectionId`;
  дерево таблиц грузится только для раскрытой базы и кэшируется по `(connectionId, database)`.
- **Редактор — CodeMirror 6** (уже в зависимостях) с `@codemirror/lang-sql` и диалектами
  `PostgreSQL` / `MySQL` / `MSSQL`; тема переиспользует `diffEditor/theme.ts`. Автодополнение
  работает от кэша схемы: `SQLNamespace` собирается из закэшированных таблиц и колонок уже
  описанных таблиц (`schemaNamespace.ts`), а сами описания лежат в renderer-кэше метаданных.
  Форматирование — `sql-formatter` (MIT), динамический `import()` в renderer, диалекты
  `postgresql` / `mysql` / `tsql`.
- **Разбиение на стейтменты делаем сами** (`splitStatements`), а не `multipleStatements`: нужно для
  «выполнить текущий стейтмент под курсором» и для честного номера упавшей инструкции.
- **Отмена и таймаут**: у каждого запуска `queryId` от renderer (как `operationId` у `tasks.create`);
  `db.cancel` прерывает активный стейтмент. `timeoutMs` (по умолчанию 30 с, диапазон 100 мс –
  600 с) действует на **каждый стейтмент** `db.query`, поэтому скрипт из N стейтментов может идти
  до N × `timeoutMs`; истёкший стейтмент отдаётся как `db_query_timeout`. Дедлайн ставит
  `ConnectionManager` (ровно `timeoutMs`), драйвер получает `timeoutMs + 2 с` только как страховку,
  поэтому истёкший запрос всегда приходит как `db_query_timeout`, а не как ошибка драйвера (`57014`,
  `PROTOCOL_SEQUENCE_TIMEOUT`, `ETIMEOUT`). `db.cancel` работает и для запроса,
  который ещё стоит в очереди сессии или ждёт открытия сессии: `queryId` регистрируется до
  постановки в очередь.
- **Лимит строк**: по умолчанию 500, максимум 2000. Адаптеры читают результат целиком и отдают
  первые `maxRows` строк с флагом `truncated`; `rowCount` — полное число строк до обрезки.
  Потоковое чтение с курсором — возможное продолжение, если упрёмся в большие выборки. Флаг
  показывается в статусной строке.
- **Сплиттер стейтментов живёт в `@nest/shared`** (`packages/shared/src/sql.ts`): `splitStatements`,
  `statementAt` и `containsMutatingStatement`, поэтому ими пользуются и `core`, и рендерер (запуск
  стейтмента под курсором, блокировка read-only); `packages/core/src/db/sql.ts` остался реэкспортом.
- **Драйверы в сборке**: `pg`, `mysql2`, `mssql` продублированы в `apps/desktop/package.json`
  рядом с `node-pty`, чтобы попадать в упакованное приложение, и загружаются динамическим
  `import()` при первом реальном обращении; сборка драйвера и его закрытие пакет не тянут,
  поэтому старт приложения за них не платит.
- **Значения ячеек — только JSON-safe** (`string | number | boolean | null`): `bigint`/`numeric`
  строкой, `Date`/timestamp — ISO-строкой, `bytea`/`varbinary` — hex-строкой, обрезанной до 4096
  байт с пометкой `…(+N bytes)` (полный hex не хранится), `json`/`jsonb` — исходным текстом с
  признаком `kind: 'json'`. MySQL читает DATE/DATETIME/TIMESTAMP/TIME и BIGINT/DECIMAL строками
  (`dateStrings`, `supportBigNumbers`, `bigNumberStrings`), PostgreSQL регистрирует identity-парсеры
  для date/timestamp/time OID, чтобы не получать `Date`, сдвинутый локальным поясом.

## 3. Данные

Миграция `29` в `packages/core/src/db/migrations.ts`:

```sql
CREATE TABLE db_connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('postgres', 'mysql', 'mssql')),
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  username TEXT NOT NULL,
  default_database TEXT,
  ssl INTEGER NOT NULL DEFAULT 0,
  allow_self_signed INTEGER NOT NULL DEFAULT 0,
  read_only INTEGER NOT NULL DEFAULT 0,
  secret TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Кэш списка баз сервера: рисуется до ответа сети, обновляется в фоне.
CREATE TABLE db_databases (
  connection_id TEXT NOT NULL REFERENCES db_connections(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (connection_id, name)
);
```

Подключения глобальные (не привязаны к проекту), одно подключение = один сервер; баз может быть
сколько угодно, источник истины — сервер, в `nest.db` лежит только кэш имён. `read_only`
блокирует create/drop базы (в UI пункты отключены с подсказкой) и мутирующие стейтменты: кнопка
`Run` отключена, когда мутируют все стейтменты скрипта, а `Ctrl+Enter` на мутирующем стейтменте
блокируется сообщением статуса `Read-only connection: statement changes data`; проверка идёт через
`containsMutatingStatement` по каждому стейтменту (эвристика по ключевым словам, а не семантический
анализ цели), main отклоняет мутирующие стейтменты по той же эвристике и выставляет серверную
read-only транзакцию для PostgreSQL и MySQL. Группа `Recent` в комбобоксе базы берётся только из
localStorage рендерера (`nest.db.recent.<connectionId>`, MRU 5 на сервер): таблицы недавних в main
нет, а `db_databases` хранит только кэш имён баз с `is_default` и `fetched_at`. Дерево таблиц и
описания в `nest.db` не кэшируются: они перечитываются за миллисекунды при раскрытии и остаются в
памяти до конца сессии приложения (в рендерере — до конца сессии окна); запись старше 5 минут
всё равно показывается и обновляется в фоне.

## 4. RPC

Схемы — в новом `packages/shared/src/databases.ts` (экспорт из `index.ts`), методы — в `rpc.ts`,
хендлеры — в `apps/desktop/src/main/ipc.ts`, мок-клиент — в `renderer/src/rpc/mock.ts`.

```ts
DbConnectionSchema       // id, name, kind, host, port, username, defaultDatabase, ssl,
                         // allowSelfSigned, readOnly, hasSecret, createdAt, updatedAt
DbDatabaseSchema         // name, isDefault
DbColumnSchema           // name, dataType, nullable, defaultValue, primaryKey, unique,
                         // autoIncrement, comment
DbTableDescriptionSchema // schema?, name, kind: 'table' | 'view', comment?,
                         // columns[], indexes[], foreignKeys[]

'db.connections.list'   → DbConnection[]
'db.connections.save'   // DbConnectionSaveSchema из databases.ts: { id?, name, kind, host, port,
                        //   username, password?, defaultDatabase?, ssl?, allowSelfSigned?,
                        //   readOnly? } → DbConnection; неизвестный id → db_connection_not_found;
                        //   password: undefined — оставить сохранённый секрет, null — очистить,
                        //   строка — заменить
'db.connections.remove' // { id } → void          (закрывает все сессии и драйвер сервера)
'db.test'               // без записи; схема rpc одна: объект, где kind, host, port,
                        //   username обязательны всегда, а id, password, database, ssl,
                        //   allowSelfSigned необязательны. Без id проверяется endpoint из
                        //   запроса с паролем `password ?? ''`. С id и без password —
                        //   сохранённый endpoint и сохранённый секрет, поля endpoint в запросе
                        //   игнорируются, а database переопределяет сохранённую базу по
                        //   умолчанию. С id и с password проверяется endpoint из запроса с этим
                        //   паролем (так диалог проверяет отредактированный хост с новым
                        //   паролем). Сохранённый секрет никогда не уходит на другой адрес →
                        //   { serverVersion: string | null }
'db.databases'          // { connectionId, refresh? } → { databases: DbDatabase[], serverVersion,
                        //   fetchedAt, fromCache, refreshing, error: string | null }
'db.createDatabase'     // { connectionId, name } → DbDatabase  (валидация идентификатора + quoting)
'db.dropDatabase'       // { connectionId, name } → void   (после подтверждения в UI;
                        //   закрывает сессии этой базы на всех вкладках)
'db.tables'             // { connectionId, database, refresh? } → { tables: { schema: string | null, name, kind }[],
                        //   fetchedAt, fromCache, refreshing, error: string | null }
'db.describeTable'      // { connectionId, database, schema?, table } → DbTableDescription
                        //   (кэш в памяти на 5 минут, ключ — JSON.stringify([schema, table]))
'db.sessions.open'      // { tabId, connectionId, database } → { sessionId }
'db.sessions.close'     // { sessionId } → void   (rollback, если открыта транзакция)
'db.query'              // { sessionId, sql, queryId, maxRows?, timeoutMs? }
                        //   → { queryId, results: DbStatementResult[], totalMs }
'db.cancel'             // { queryId } → void

DbStatementResult = {
  index, sql,
  status: 'ok' | 'error',
  columns, rows,           // null, когда стейтмент не вернул выборку
  rowCount, affectedRows,  // null, когда не применимо
  durationMs, truncated,
  error: { message, code?, position?, line?, column?, detail?, hint? } | null,
}
```

`db.query` не принимает `connectionId`/`database`: сессия уже привязана к серверу и базе, поэтому
переключение базы в UI не может рассинхронизироваться с соединением. Запросы на одну сессию не
перекрываются: main выстраивает их очередью на сессию. Renderer открывает сессию
(`db.sessions.open`) лениво — при первом `Run`, — и переиспользует её, пока открыта вкладка.

`refresh: false` (или отсутствует) у `db.databases`/`db.tables` означает «отдай кэш как есть»:
ответ приходит сразу, даже если `fetchedAt` старый, а main параллельно запускает фоновое
обновление и возвращает `refreshing: true`. `refresh: true` — явное обновление (кнопка
`Refresh`); при уже идущем обновлении того же ключа второй запрос не стартует, а получает тот же
ответ. Холодный промах (в кэше main нет записи) тоже single-flight: параллельные запросы одного
ключа ждут одну загрузку. Параметра `filter` у `db.databases`/`db.tables` нет: фильтрация списка
баз и таблиц — только в рендерере. Метаданные всегда несут `error: string | null`: если выборка не
удалась, отдаётся прежний кэш (или пустой список) и текст ошибки в `error`. Пока `refreshing`
истинно, renderer опрашивает метод повторно — до 10 попыток с интервалом 600 мс.

Холодный промах и фон различаются: если в кэше main записи нет, ошибка загрузки возвращается
отказом RPC (`db_connection_failed` или `db_query_timeout`), а если запись уже есть — прежнее
значение возвращается с текстом ошибки в `error`. Рендерер обрабатывает оба пути одинаково: в дереве
остаётся прежний список, рядом показывается ошибка.

Ошибки: `db_connection_not_found`, `db_invalid_connection`, `db_connection_failed`,
`db_secret_unavailable`, `db_query_failed`, `db_query_timeout`, `db_query_cancelled`,
`db_session_not_found`, `db_read_only`, `db_invalid_identifier`, `db_driver_unavailable`. Сбои `db.createDatabase`/`db.dropDatabase`
приходят как `db_query_failed`. Невалидное имя базы проверяется раньше вызова сервера и отдаётся как
`db_invalid_identifier`.

Отказы RPC и коды ошибок стейтментов разделены. Отказы RPC по методам:

- `db.connections.save` → `invalid_params` (IPC-роутер валидирует payload общей схемой и
  отклоняет невалидные поля), `db_invalid_connection` (код сервисного уровня: менеджер сообщает
  его же, когда поля проверяются до шифрования пароля), `db_connection_not_found`,
  `db_secret_unavailable`;
- `db.connections.remove` → своих кодов нет;
- `db.test` → `db_connection_failed`, `db_secret_unavailable`, `db_connection_not_found`;
- `db.databases`/`db.tables` → на холодном промахе отказ RPC `db_connection_failed` /
  `db_query_timeout`, тёплые сбои — в `error: string | null`;
- `db.describeTable` → поля `error` нет: свежие записи (`< 5 мин`) отдаются из кэша, а при холодном
  промахе или устаревшей записи менеджер инвалидирует ключ и ждёт свежую загрузку (ошибка приходит
  отказом RPC);
- `db.createDatabase`/`db.dropDatabase` → `db_invalid_identifier`, `db_read_only`,
  `db_query_failed`, `db_connection_not_found`;
- `db.sessions.open` → `db_connection_failed`, `db_connection_not_found`, `db_secret_unavailable`,
  `db_read_only` (сбой установки read-only; сам стейтмент установки ограничен таймаутом
  метаданных);
- `db.sessions.close`/`db.cancel` → своих кодов нет;
- `db.query` → отклоняет вызов `db_session_not_found`, `db_query_failed` (пустой редактор),
  `db_read_only` (отклоняется весь батч целиком); таймаут или отмена стейтмента — не отказ:
  вызов разрешается результатом со стейтментом, у которого `error.code` равен `db_query_timeout`
  или `db_query_cancelled`, а оставшиеся стейтменты не выполняются;
- любой `db.*` без менеджера → `db_driver_unavailable`.

Событие `NestEvent` не добавляется: результат приходит ответом на `db.query`, обновлённые
метаданные — либо повторным ответом `db.databases`/`db.tables` (renderer сам опрашивает, пока
`refreshing`, до 10 раз по 600 мс), либо после `db.connections.*`.

## 5. Core

`packages/core/src/db/`:

- `dialect.ts` — `SqlDialect = 'postgres' | 'mysql' | 'mssql'`; `errors.ts` — `DbDriverError` с
  полями, которые показывает UI (`code`, `position`, `line`, `column`, `detail`, `hint`), и хелперы
  разбора чужих ошибок.
- `types.ts` — интерфейс `SqlDriver`: `test()` → `{ serverVersion }`, `openAdmin()` → `SqlAdmin`
  (maintenance-соединение к `postgres` / без базы / `master`: `listDatabases()`,
  `createDatabase(name)`, `dropDatabase(name)`, `close()`), `listTables(database)`,
  `describeTable(database, { schema, name })`, `openSession(database)` → `SqlSession` с
  `run(sql, { maxRows, timeoutMs })`, `cancel()`, `close()`.
- `postgres.ts`, `mysql.ts`, `mssql.ts` — по одному адаптеру: каждый вызов открывает короткое
  соединение (PG — одноразовый пул на вызов, MSSQL — `ConnectionPool` с `max: 1` для сессии) и
  закрывает его; строки читаются целиком и обрезаются до `maxRows` (`rowCount` — полное число
  строк), отмена, маппинг ошибок, интроспекция через `information_schema` (pg — плюс
  `pg_description`, mysql — `column_comment`, mssql — `sys.extended_properties`), версия сервера.
  Значения: MySQL читает DATE/DATETIME/TIMESTAMP/TIME и BIGINT/DECIMAL строками, PostgreSQL
  регистрирует identity-парсеры для date/timestamp/time OID.
- `sql.ts` — реэкспорт `splitStatements`/`statementAt` из `@nest/shared`. Сам сплиттер и
  `containsMutatingStatement` живут в `packages/shared/src/sql.ts` и учитывают `'…'`, `"…"`,
  `` `…` ``, `[ … ]`, `--`, `#`, `/* … */`, `$$ … $$`/`$tag$ … $tag$`, `E'…'`, удвоения кавычек;
  возвращает диапазоны, `statementAt(sql, offset, dialect)` — стейтмент под курсором.
- `identifier.ts` — валидация имени базы/таблицы/схемы и квотирование по диалекту (`"x"`, `` `x` ``,
  `[x]`); имена в create/drop не склеиваются из пользовательского текста; `assertIdentifier`
  вызывается в менеджере до `withAdmin` (create) и до закрытия сессий (drop).
- `values.ts` — нормализация значений драйвера в `DbCell`, признак `kind` (`json`, `bytes`, `time`,
  …), обрезка бинарных, отсутствие `undefined`/`BigInt`/`Buffer` в ответе.
- `drivers.ts` — реестр адаптеров по `kind` и `sliceRows`; `SqlDriver` собирается из конфига с уже
  расшифрованным паролем. Адаптеры не кэшируют ничего: кэш — забота main
  (`apps/desktop/src/main/db/cache.ts`), поэтому адаптеры остаются тонкими и тестируются без
  таймеров.

`packages/core/src/services/databases.ts` — CRUD `db_connections` и кэша `db_databases`:
валидация входа `DbConnectionSaveSchema` из shared (отказ — `db_invalid_connection`), `updated_at`,
`password: undefined` сохраняет прежний `secret`, `null` очищает, строка заменяет; смена
хоста/порта/пользователя/диалекта сохранённый секрет не трогает; `remove` каскадом чистит кэш;
`setCachedDefaultDatabase` обновляет `db_databases.is_default`, когда меняется только
`defaultDatabase`.

## 6. Main

`apps/desktop/src/main/db/`:

- `secrets.ts` — `encrypt`/`decrypt` через `safeStorage`, отказ с `db_secret_unavailable` при
  недоступном шифровании.
- Порядок старта: `db.connections.list` читает только строки `db_connections` из SQLite
  (локально, без сети); пакеты драйверов не загружаются и сокеты не открываются, пока не придёт
  запрос данных.
- `cache.ts` — `MetadataCache`: TTL 5 минут, карта `ключ → { value, fetchedAt, error }`,
  single-flight на ключ `databases:<connectionId>` / `tables:<connectionId>:<database>` /
  `describe:<connectionId>:<database>:${JSON.stringify([schema, table])}` — и на холодный промах, и
  на фоновое обновление (параллельные запросы одного ключа ждут одну загрузку); точечная
  инвалидация при `createDatabase`/`dropDatabase` (запись/удаление строки в `db_databases` без
  перечитывания всего списка); один бюджет метаданных 5 с на admin-операцию (открытие
  admin-соединения и запрос вместе, ошибка `db_query_timeout`). Статус сервера
  для сайдбара вычисляется рендерером из ответа: `idle` без ответа, `error` при непустом `error`,
  иначе `connected`.
- `manager.ts` — `ConnectionManager`: пула на сервер нет — на подключение держится только конфиг
  драйвера, создаваемый ЛЕНИВО (первым обращением), а каждый вызов драйвера (`test`, `openAdmin`,
  `listTables`, `describeTable`) открывает короткое соединение и закрывает его; сессии
  `Map<sessionId, SqlSession>` с ключом `tabId|connectionId|database` (повторный `open` для той же
  тройки возвращает ту же сессию); у сессии одно соединение (MSSQL — `ConnectionPool` с
  `max: 1`); очередь запросов на сессию (`queryTails`) — `db.query` на одну сессию никогда не
  перекрывается; карта активных `queryId` для `db.cancel`; таймеры. `saveConnection` с неизвестным
  `id` падает с `db_connection_not_found`. `connectionTimeoutMs` по умолчанию 10 000 и ограничивает
  `test` и `openSession`; `runStatement` ставит свой таймер на `timeoutMs`, а драйверу передаёт
  `timeoutMs + 2000` как страховку; эвристика read-only берётся из `containsMutatingStatement` в
  `@nest/shared`, своей копии в main нет. `connections.save` со сменой `readOnly` закрывает сессии
  подключения, чтобы следующий `openSession` заново выставил серверную read-only транзакцию; смена
  host/port/username/kind/ssl/allowSelfSigned/секрета закрывает сессии, драйвер и кэш метаданных;
  смена только `defaultDatabase` обновляет флаг `isDefault` в памяти и в `db_databases` без сброса
  списка; `connections.remove` закрывает сессии и кэш; ошибки
  `createDatabase`/`dropDatabase` оборачиваются в `db_query_failed`; `dropDatabase` закрывает
  сессии этой базы. `closeAll` отменяет активные запросы и закрывает сессии и драйверы, но ждёт не
  дольше `closeTimeoutMs` (по умолчанию 1000 мс), чтобы выход не зависал на «зависшем» запросе;
  вызывается из `releaseResources` в `apps/desktop/src/main/index.ts`.
- `ipc.ts` — хендлеры `db.*`, подключённые в `apps/desktop/src/main/ipc.ts`: валидация входа
  схемами RPC, вызов `manager`, `db_driver_unavailable` без менеджера; расшифровка пароля,
  запрет мутирующих стейтментов и серверная read-only транзакция (PostgreSQL, MySQL) — в
  `manager.ts`. Ошибки драйверов превращаются в `NestError` со стабильными кодами.
- Логирование: одна строка `log('info', 'db', …)` на запрос — `kind`, `host`, `port`, `database`,
  `totalMs`, счётчики `ok`/`error` и коды ошибок упавших стейтментов; SQL, параметры и пароль не
  пишутся никогда.

### 6.1 Что именно не блокирует UI

| Событие                         | Что происходит                                                                                                                                                                                         | Чего НЕ происходит                                                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Старт приложения                | читается `db_connections` из локальной SQLite                                                                                                                                                          | нет TCP, соединений и загрузки драйверов                                                                                                        |
| Открытие вкладки `Database`     | `React.lazy` грузит чанк панели, редактор и прошлый текст черновика рисуются сразу; для начального сервера уходит `db.databases` — при непустом SQLite-кэше main отвечает из кэша и обновляется в фоне | `db.sessions.open` и ожидание сети при отрисовке; скелетон в сайдбаре — только если кэш main пуст, тогда запрос ждёт до 5 с таймаута метаданных |
| Вкладка уже открывалась         | дерево и база рисуются синхронно из renderer-кэша (`state/dbMetaCache.ts`) и localStorage                                                                                                              | ожидания IPC при отрисовке (фоновое обновление — только если запись старше TTL)                                                                 |
| Кэш старше 5 минут              | показ из кэша, фоном `db.databases`/`db.tables`; renderer опрашивает, пока `refreshing` (до 10 раз по 600 мс), и показывает тонкую метку `refreshing` в строке сервера                                 | спиннер поверх данных, блокировка тулбара                                                                                                       |
| Раскрытие сервера               | показ из `db_databases`, фоном обновление при устаревании                                                                                                                                              | ожидание ответа сервера                                                                                                                         |
| Раскрытие базы                  | показ из памяти, фоном `db.tables` при устаревании                                                                                                                                                     | повторное чтение таблиц при каждом раскрытии                                                                                                    |
| Переключение базы               | редактор и текст остаются, сессия открывается к первому `Run`                                                                                                                                          | ожидание соединения и метаданных                                                                                                                |
| `createDatabase`/`dropDatabase` | локальная правка кэша и `db_databases`                                                                                                                                                                 | полное перечитывание списка баз                                                                                                                 |
| Ошибка сети/сервера             | в сайдбаре статус `error` и текст в строке сервера, вкладка остаётся рабочей                                                                                                                           | модалки, блокировка редактора, потеря кэша                                                                                                      |

Правила инвалидации: `Refresh` у сервера/базы, `connections.save` со сменой
host/port/username/kind/ssl/allowSelfSigned/секрета, `connections.remove` (чистит `db_databases`
каскадом) — полный сброс соответствующего ключа; смена `readOnly` закрывает только сессии; смена
только `defaultDatabase` переставляет флаг `isDefault` в кэше без сброса списка;
`createDatabase`/`dropDatabase` — точечная правка; `Reconnect` в меню — сброс сессий и
принудительное обновление метаданных.

## 7. Renderer

Центральная вкладка `database` (`CenterTabId` + `state/centerTabs.ts`, по образцу `graph`/`file`;
терминалы остаются смонтированными). Открытие: палитра команд и кнопка в `NewTabControl`.

Панель грузится отдельным чанком (`React.lazy`), а метаданные идут через общий модульный
`state/dbMetaCache.ts` (подписки, как у `GitSnapshotProvider`, но живёт дольше вкладки): ключи
`databases:<connectionId>`, `tables:<connectionId>:<database>` и
`describe:<connectionId>:<database>:<JSON [schema, table]>`, TTL 5 минут. Кэш переживает закрытие
вкладки, поэтому повторное открытие рисует дерево из памяти без ожидания IPC (фоновое обновление —
только если запись старше TTL); устаревшие записи обновляются фоном, а при `refreshing` показывается
тонкая метка `refreshing` в строке сервера (рядом со счётчиком баз и статусом), не перекрывая
список. Пока в кэше нет ни одной записи для раскрытого сервера, дерево показывает скелетон строк.

Состав панели:

- тулбар вкладки: комбобокс подключения (поиск по серверам, диалект и версия), комбобокс базы с
  фильтром, группой `Recent`, списком баз текущего сервера и `Create database…` внизу (плюс
  серверы с одноимённой базой в группе `Other servers`), `Run` с `Ctrl↵`, `Format`, меню `⋯`
  (`Run all`, `Cancel`, `Copy as TSV`, `Copy as CSV`, `Copy as JSON`, `Reconnect`), чип `Read-only`;
  кнопка `Cancel` занимает место `Run`, пока запрос выполняется;
- редактор (`components/db/SqlEditor.tsx`): CodeMirror 6, `sql({ dialect, schema })`, тема из
  `diffEditor/theme.ts`, `Ctrl/Cmd+Enter` — запустить выделение или стейтмент под курсором,
  `Ctrl/Cmd+Shift+Enter` — весь текст, `Shift+Alt+F` — форматирование (выделения, иначе всего);
  автодополнение по кэшу схемы: `SQLNamespace` собирается `schemaNamespace.ts` из закэшированных
  таблиц и колонок уже описанных таблиц (describe-записи в `dbMetaCache` прогреваются до лимита
  последовательными `db.describeTable`); после запуска с упавшим стейтментом упавший токен
  подчёркивается волнистой линией автоматически, без забирания фокуса, а `Jump to position`
  переносит туда каретку и фокусирует редактор; черновик текста на пару
  `(connectionId, database)` лежит в localStorage и дописывается при смене пары и unmount вкладки;
- результаты (`components/db/ResultGrid.tsx`): виртуализация `@tanstack/react-virtual`, шапка
  с именем и типом колонки, `NULL` приглушённым курсивом, номер строки, моно-шрифт, горизонтальный
  скролл, выбор строк (клик, `Ctrl/Cmd`-клик, `Shift`-клик) и ячеек (включая правый клик перед
  контекстным меню), контекстное меню грида
  (`Copy cell`, `Copy rows as TSV/CSV/JSON`); для `kind === 'json'` — pretty-print панель
  значения; вкладки стейтментов мультизапроса (`Result i`, при ошибке автоматически открывается
  вкладка упавшего стейтмента, а `statement i of n` — в статусной строке панели); статусная строка
  `3 rows · 12 ms` / `5 affected · 8 ms` / кнопка `first 500 of N rows · Copy` (или
  `first 500 rows · Copy`, когда полное число не больше загруженного) при обрезке;
- копирование результата и ошибки — `components/db/copy.ts` (чистые функции форматирования +
  буфер обмена через существующий RPC `clipboard.write`, как в остальных панелях):
  - результат целиком (шапка + все загруженные строки), выделенные строки или одна ячейка;
  - форматы: **TSV** по умолчанию (вставляется в Excel/Sheets), CSV по RFC 4180, JSON-массив
    объектов по именам колонок; выбор формата — в меню `Copy ▾` и контекстном меню таблицы,
    `Ctrl/Cmd+C` копирует выбранную ячейку, иначе выделенные строки как TSV; ячейка копируется и
    пунктом `Copy cell` контекстного меню; `NULL` — пустое поле в TSV/CSV и `null` в JSON,
    `json`-ячейка — исходным текстом, `binary` — та же hex-строка, что в ячейке (обрезана до 4096
    байт, полного hex в ответе нет);
  - при `truncated` последняя строка-комментарий (`-- first 500 rows, result truncated`)
    добавляется только в TSV, где число — количество загруженных строк результата, а не выделения;
    CSV остаётся строгим RFC 4180, JSON — валидным JSON, без пометки;
  - подтверждение содержит объём (`Copied 42 rows × 5 columns`); ошибка записи в буфер не теряется
    молча, а показывается сообщением панели;
  - ошибка копируется кнопкой `Copy error` (и `Ctrl/Cmd+C` при фокусе на баннере): сообщение, код,
    позиция `line:column`, `detail`/`hint`, текст упавшего стейтмента, подключение и база без
    пароля — готовый блок для вставки в чат агенту или в issue;
  - копирование идёт из уже загруженных строк, без повторного запроса;
- ошибка стейтмента: сообщение, код, позиция (`line:column` → каретка в редакторе), `detail`/`hint`
  отдельными строками; при нескольких стейтментах таблица показывает результаты до первой ошибки;
- сайдбар схемы (`components/db/SchemaSidebar.tsx`): строка фильтра серверов и баз (`Ctrl+F`),
  дерево `сервер → базы → таблицы/представления`; серверы показывают число баз (`N db`) и статус
  соединения (`idle` / `connected` / `error`), базы раскрываются лениво; список баз не
  виртуализирован — первые 20 баз и строка `N more · filter to narrow`; `Add connection` внизу
  панели; контекстное меню сервера: `Connect`, `Reconnect`, `Refresh databases`, `Edit…`,
  `Duplicate…`, `Remove`; контекстное меню базы: `Create database…`, `Drop database…` (диалог с
  вводом имени), `Refresh`, `Copy name`, `Open in query`; у таблиц — `Describe` (панель с
  колонками/индексами/ключами/комментариями), `Insert name`, `Refresh tables`;
- диалог подключения (`DbConnectionDialog.tsx`): поля + `Test` (без сохранения) + `Save`;
  поддержка вставки URL (`postgres://…`, `mysql://…`, `mssql://…`) с разбором на поля — по образцу
  reference-репозитория; пароль маскируется, при сохранённом секрете поле пустое с подсказкой
  «unchanged», а пустое поле при сохранении значит «оставить секрет»; если шифрование ОС
  недоступно, сохранение пароля отклоняется с `db_secret_unavailable` и диалог остаётся открытым,
  чтобы подключение можно было сохранить без пароля; диалог объясняет поведение TLS для MSSQL:
  SQL Server шифрует соединение всегда, `Require SSL` включает проверку сертификата, выключенный
  `Require SSL` шифрует без проверки, `Allow self-signed certificate` принимает непроверенный
  сертификат; при удалении подключения его записи localStorage (черновики, recent, last database)
  удаляются.

### 7.1 Интерфейс и макеты

Статические макеты — `docs/mockups/databases.html` (открывается в браузере, переключатель экранов
сверху); скриншоты `docs/mockups/db-1.png` … `db-6.png`. Цвета и типографика взяты из токенов
`apps/desktop/src/renderer/src/styles.css`, размеры под 1440 × 900.

| Экран | Макет      | Что показывает                                                                                                                      |
| ----- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 1     | `db-1.png` | Вкладка `Database` в центре рядом с `Diff`/`Graph`; тулбар, редактор, таблица результата и тост `Copied 25 rows × 7 columns as TSV` |
| 2     | `db-2.png` | Ошибка стейтмента: подчёркнутый токен и каретка в редакторе, блок ошибки с `Copy error` и `Jump to position`                        |
| 3     | `db-3.png` | Сайдбар схемы: четыре сервера, много баз (фильтр, `19 more`), панель `Describe` для `public.orders`                                 |
| 4     | `db-4.png` | Диалог `New connection` с сегментом диалекта, полем URL, `Test connection` и ошибкой подключения                                    |
| 5     | `db-5.png` | Подтверждение `Drop database` с вводом имени                                                                                        |
| 6     | `db-6.png` | Комбобокс выбора базы: фильтр `sh`, `24 databases`, недавние, база с другого сервера, `Create database…`                            |

Как это встраивается в текущий UI:

- **Место.** Центр остаётся трёхслойным: слева workspace-панель, справа Git/Diff, в центре —
  сессионные табы и tool-табы `Diff`, `Graph`, `Database`. Вкладка `database` — такой же tool-таб
  (`CenterTabId`), поэтому терминалы продолжают жить под ней. Открытие: палитра команд
  (`Open database`) и секция `Tools` в меню `+` таб-стрипа; при первом открытии таб появляется
  справа от `Graph`.
- **Серверы и базы.** Тулбар всегда показывает пару «сервер → база»: переключение сервера
  подставляет его `default_database` или последнюю использованную базу; переключение базы
  закрывает старую сессию, а новая открывается при следующем `Run` на той же вкладке; текст
  запроса прошлой пары сохраняется в её черновике, а редактор показывает черновик новой пары
  (см. черновики на пару в §7), в статусной
  строке видно предупреждение, что предыдущая транзакция могла быть откачена (клиент не может
  знать, была ли она открыта). Одинаковые имена баз на разных
  серверах различаются группой `Other servers` в комбобоксе: без запроса она показывает базы,
  совпадающие по имени с активной, а с запросом — совпадающие с запросом. Сайдбар и комбобокс — два входа в
  один и тот же список: сайдбар для обзора, комбобокс для быстрого перехода с клавиатуры.
- **Открытие без ожидания.** Вкладка монтируется с последним выбранным сервером и базой из
  localStorage/`default_database`; при первом открытии за запуск приложения для начального сервера
  уходит `db.databases`, который при непустом SQLite-кэше main отвечает из кэша и обновляется в
  фоне. Только когда кэш main пуст, этот запрос ждёт до 5 с таймаута метаданных, и всё это время в
  сайдбаре скелетон, а редактор уже активен. Повторное открытие вкладки и переключение баз рисуют
  дерево из renderer-кэша. До первого `Run` не вызывается `db.sessions.open`; сеть трогает только
  фоновое обновление метаданных.
- **Тулбар — одна строка** высотой 40px: селекты подключения и базы слева, справа — `Run`
  (`Ctrl↵`, на время выполнения его место занимает `Cancel`), `Format`, меню `⋯` (`Run all`,
  `Cancel`, `Copy as TSV/CSV/JSON`, `Reconnect`) и чип `Read-only`; при включённом `read-only` чип
  становится янтарным, `Run` отключается, когда мутируют все стейтменты скрипта, а пункты
  create/drop блокируются с подсказкой.
- **Редактор и результат — вертикальный split**: редактор 168px по умолчанию (перетаскиваемая
  граница, минимум 96px), таблица занимает остаток; в шапке результата — название `Result` и
  меню `Copy ▾`, в футере грида — `N rows · X ms`, а `statement i of n` — в статусной строке
  панели. Горизонтальный скролл таблицы живёт внутри грида, статусная строка панели (24px) — под
  ним: подключение, база, счётчик стейтментов, таймер выполнения
  запроса (обновляется каждые 100 мс) и сообщения панели; состояние соединения показано в
  сайдбаре, справа — контекст `Describe · public.orders`.
- **Ошибка — не тост, а блок в области результата**: заголовок `Query failed` + код, сообщение
  моноширинным, строки `Position` / `Detail` / `Hint`, текст упавшего стейтмента и кнопки
  `Copy error` / `Jump to position`; в статусной строке — `last query failed`, справа подсказка
  `Ctrl+C copies the error`. В редакторе ошибка дублируется подчёркиванием токена: оно
  появляется само после запуска с упавшим стейтментом и фокус не забирает, а `Jump to position`
  переносит каретку к позиции ошибки и фокусирует редактор.
- **Схема и `Describe`** делят центр на три колонки: сайдбар 216px, основная область и панель
  описания 360px; при открытом `Describe` правая панель Git/Diff сворачивается (как в макете 3),
  чтобы не сжимать таблицу: `DbPanel` сообщает об этом оболочке через `onDescribeChange`,
  оболочка сворачивает широкую колонку и восстанавливает её, когда `Describe` закрыт. Дерево в
  сайдбаре не виртуализировано: показываются только раскрытые серверы, у сервера — счётчик баз и
  статус, у списка баз — первые 20 и строка `N more · filter to narrow`, фильтр сверху сужает и
  серверы, и базы.
- **Диалоги** строятся на существующих классах `.modal-overlay`/`.modal`, а не на
  `ConfirmAction`/`.scrim`: футер с действиями слева/справа, `Esc` закрывает. Диалог
  подключения — 560px, подтверждения create/drop базы и удаления подключения — `DbConfirmDialog`,
  452px (ошибки операций показываются внутри диалога, закрытие блокируется на время `busy`);
  подтверждение drop требует ввести точное имя базы.
- **Состояния, не показанные на макетах** (реализованы): нет подключений — пустое состояние в
  центре с кнопкой `Add connection`; когда подключения уже есть, та же кнопка `Add connection`
  есть внизу сайдбара; загрузка схемы — скелетон строк; выполнение запроса — кнопка `Cancel` и
  таймер; обрезанный результат —
  `first 500 rows · Copy`; таб без запуска — только редактор и подсказка `Ctrl+Enter to run`;
  переключение сервера/базы, закрывшее сессию с открытой транзакцией, пишет в статусную строку
  `Previous session closed; an open transaction may have been rolled back`.
- **Копирование без тулбара**: результат копируется из шапки результата, контекстного меню грида и
  `Ctrl+C`; ошибка — кнопкой в баннере; тулбар не тратит на это ширину.

## 8. Предохранители

- Значения `database`/`table`/`schema` в служебных запросах проходят валидацию и квотирование;
  `assertIdentifier` вызывается в менеджере до `withAdmin` (create) и до закрытия сессий (drop),
  то есть невалидное имя отклоняется до любого сетевого вызова.
- `db.dropDatabase` и `db.createDatabase` — только через подтверждение в UI (`DbConfirmDialog`),
  drop требует ввести точное имя базы (сколько вкладок/сессий закроется, не подсчитывается) и
  закрывает все сессии этой базы на всех вкладках; при `readOnly` оба запрещены в main, а в UI
  пункты create/drop отключены с подсказкой.
- Операции сервера (create/drop базы) идут через отдельное maintenance-соединение и никогда не
  используют соединение пользовательской сессии, чтобы не оборвать открытую транзакцию.
- Свободный SQL не переписывается и не блокируется (кроме `readOnly`): это инструмент разработчика,
  а `readOnly`-подключение по умолчанию выключено и явно показывается бейджем. Кнопка `Run`
  отключена, когда мутируют все стейтменты скрипта, а `Ctrl+Enter` на мутирующем стейтменте
  блокируется сообщением `Read-only connection: statement changes data`; проверка —
  `containsMutatingStatement` по каждому стейтменту, то есть эвристика по ключевым словам, а не
  семантический анализ цели. main отклоняет мутирующие стейтменты по эвристике на ключевые слова и
  выставляет серверную read-only транзакцию для PostgreSQL и MySQL; для MSSQL это только эвристика.
  На read-only подключении main отклоняет весь батч целиком (`db_read_only`), а не отдельный
  стейтмент, поэтому `SELECT 1; DELETE FROM t` не вернёт результата `SELECT`.
- Пароль сохраняется только при доступном шифровании ОС: при недоступном `safeStorage` сохранение
  пароля отклоняется с `db_secret_unavailable`, диалог остаётся открытым, и подключение можно
  сохранить без пароля. Сохранённый secret не очищается при смене
  хоста/порта/пользователя/диалекта.
- Никаких сетевых запросов, кроме явно настроенных подключений; таймаут на каждый стейтмент и
  отмена на каждый запуск.
- Сохранённый секрет не уходит на другой адрес: `db.test` с `id` без нового пароля проверяет только
  сохранённый endpoint. При смене хоста/порта/пользователя/диалекта пароль по-прежнему не стирается,
  но использовать его с новым адресом можно только явным сохранением (смена endpoint'а закрывает
  сессии и кэш).
- `privacy.md` дополняется: Nest хранит параметры подключений в `nest.db`, пароль — в зашифрованном
  виде через DPAPI, и по запросу пользователя открывает TCP-соединение к указанной БД.

## 9. Тесты и проверка

- `packages/shared`: `sql.test.ts` (`splitStatements` — все виды кавычек/комментариев, `$$`,
  `E'…'`, `#` только в mysql, `--` в mysql только с пробелом; `statementAt`;
  `containsMutatingStatement`), `rpc.test.ts` (схемы `db.connections.save` с trim
  `defaultDatabase` и нормализацией `defaultDatabase: ''` в `null`, `db.test`, `db.query` с пустым
  `sql`, `db.databases`).
- `packages/core`: `db/drivers.test.ts` (маппинг ошибок диалектов, типы MySQL и
  `mysqlDisplayTypeName`, `timestamptz` в identity-парсере PostgreSQL, опции подключения — даты и
  большие числа строками, база для `db.test` в каждом диалекте, `encrypt: true` и
  `trustServerCertificate` у MSSQL, JSON/jsonb исходным текстом (identity-парсеры 114/3802 у pg,
  `jsonStrings` у mysql2), тексты отказов TLS у MySQL — `caching_sha2_password` и самоподписанный
  сертификат называют галочки диалога), `db/adapters.test.ts` (маппинг интроспекции по диалектам,
  affected rows, `dropMssqlDatabase` возвращает `MULTI_USER` при ошибке DROP, составной внешний
  ключ в PostgreSQL сопоставляется по позиции колонки, ключи `information_schema` в верхнем
  регистре у MySQL 8 нормализуются),
  `db/lazyDrivers.test.ts` (`pg`/`mysql2`/`mssql` не загружаются до первого обращения),
  `db/identifier.test.ts`, `db/values.test.ts` (bigint, Date, Buffer, numeric, json, undefined, виды
  `mediumint`/`year`/`set`), `services/databases.test.ts` на `:memory:` SQLite (миграция 29, CRUD,
  `db_invalid_connection`, сохранение/очистка секрета и длина сохранённого секрета, персистентный
  `is_default`, каскад кэша).
- `apps/desktop` main: `src/main/db/cache.test.ts` (холодный промах и фоновое обновление
  single-flight, устаревший кэш отдаётся сразу, ошибка фонового обновления сохраняет значение,
  `invalidate`/`invalidatePrefix` не воскрешаются завершившейся загрузкой, `refresh: true`),
  `manager.test.ts` (секреты и
  `db_secret_unavailable`, неизвестный `id` → `db_connection_not_found`, кэш и `db_databases`,
  точечная правка при create/drop, `db_query_failed` для DDL, read-only, повторный `open` той же
  тройки, две вкладки на разные базы, `dropDatabase` закрывает сессии, смена хоста закрывает
  сессии, `closeAll` ограничен таймаутом, таймаут как `db_query_timeout` при поздней ошибке
  драйвера, отмена запроса в очереди, таймаут `test`/`openSession`, один бюджет метаданных на
  admin-операцию, база из запроса в `db.test` с сохранённым секретом, `db_secret_unavailable`
  сохраняется в `db.test`, single-flight `openSession`, переключение `readOnly` закрывает сессии,
  проверка идентификатора до сетевого вызова, смена endpoint очищает кэш `db_databases`, таймаут
  admin-операции create/drop отдаётся как `db_query_failed`, таймаут установки read-only берётся
  из `metadataTimeoutMs`), `ipc.test.ts` (хендлер
  на каждый `db.*`, проброс параметров, `db_driver_unavailable` без менеджера).
- `renderer`: `components/db/copy.test.ts` (TSV/CSV/JSON, кавычки, `NULL`, `json`, `binary`,
  пометка `truncated`, текст ошибки), `dbUi.test.ts` (`resultSummary`, `statementLabel`, `cellText`,
  `errorPosition`), `format.test.ts`, `runTarget.test.ts` (`resolveRunTarget`, `qualifyTableName`,
  `statementOffset` и `resolveErrorTarget` с явным началом стейтмента), `metaPolling.test.ts`
  (опрос до `maxAttempts`, `refresh` только на первом вызове, снятие `refreshing` на последней
  записи, проброс ошибки загрузки),
  `DbMarkup.test.tsx` (`ErrorBlock`, `ResultGridHeader`, `DbConfirmDialog`, скелетон сайдбара),
  `schemaSidebar.test.ts` (`connectionStatus`, `otherServerDatabases`), `dbLayout.test.ts`
  (`clampMenuPosition`), `schemaNamespace.test.ts` (ключ describe и `buildSqlNamespace`),
  `state/dbMetaCache.test.ts` (TTL, подписки, уведомления `delete`/`deletePrefix`, `fetchedAtMs`);
  мок-клиент `rpc/mock.ts` — новые методы.
- Производительность: `DbPanel` и `sql-formatter` не попадают в стартовый чанк renderer:
  `pnpm check:chunks` (`scripts/check-chunks.mjs`, запускается в CI после `pnpm build`) падает,
  если в индексном чанке renderer есть `linesBetweenQueries`, `db-panel` или `sql-formatter` или
  нет ни одного чанка `DbPanel-*.js`; открытие вкладки на недоступном сервере не ждёт сетевых
  таймаутов.
- E2E (`apps/desktop/e2e/database.spec.ts`, без сервера): вкладка открывается быстро и без сети
  (порог первого открытия — 2.5 с, ниже 5-секундного таймаута метаданных); подключение на закрытый
  порт даёт структурированную ошибку — тест проверяет текст `ECONNREFUSED` в боксе проверки
  подключения; ошибка списка баз показывается в сайдбаре;
  `Copy error` кладёт блок в буфер; повторное открытие вкладки рисует редактор меньше чем за 3 с,
  не дожидаясь сервера (у этого теста своё имя подключения, поэтому тесты не зависят от состояния
  друг друга); удаление подключения чистит его и возвращает пустое состояние. Реальные БД — ручной smoke по инструкции из плана (docker-контейнеры
  postgres/mysql/mssql), результат в PR-описании.
- Проверка перед сдачей этапа: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm check:language`.

## 10. Этапы

| Этап                            | Объём   | Результат                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0. Спайк зависимостей          | 0.5 дня | `pg`, `mysql2`, `mssql` ставятся, не native; проверено, что они попадают в `release/win-unpacked` и импортируются в main упакованного приложения (при необходимости — дублирование в `apps/desktop/package.json`)                                                                                                                                                                         |
| P1. Core                        | 2–3 дня | `db/` (dialect, types, errors, адаптеры postgres/mysql/mssql, drivers, identifier, values; сплиттер — в `packages/shared/src/sql.ts` и реэкспорт `db/sql.ts`) + `services/databases.ts`, миграция 29, юнит-тесты                                                                                                                                                                          |
| P2. Main и контракт             | 2-3 дня | RPC-схемы, `ConnectionManager` (короткие соединения на вызов, сессии на вкладку и базу, очередь на сессию), `MetadataCache` (TTL, single-flight, `db_databases`), секреты, отмена/таймаут/readOnly, IPC-хендлеры, тесты, мок-клиент                                                                                                                                                       |
| P3. Редактор и результат        | 2-3 дня | вкладка `database` отдельным чанком, `SqlEditor` (подсветка, запуск, форматирование, автодополнение по кэшу схемы), `ResultGrid` (JSON-панель, выбор ячеек, контекстное меню), копирование результата и ошибки (TSV/CSV/JSON), ошибки с позицией, черновики в localStorage, `state/dbMetaCache` со stale-while-revalidate                                                                 |
| P4. Подключения, серверы и базы | 2–3 дня | диалог подключения с `Test` и разбором URL, дерево серверов и баз с фильтром и страницей по 20 баз, меню сервера, комбобокс базы с недавними, create/drop базы, `Describe`                                                                                                                                                                                                                |
| P5. Полировка                   | 1 день  | автодополнение по кэшу схемы и недостающие элементы UI (JSON-панель, копирование ячейки/строк, контекстное меню грида, меню сервера, статусы и таймер) — сделаны; горячие клавиши, пустые состояния и загрузка, `privacy.md`, ADR в `architecture.md`, `THIRD_PARTY_NOTICES.md` (MIT-тексты `pg`/`mysql2`/`mssql`/`sql-formatter`), строка в `docs/README.md`, `README.md`/`README.ru.md` |

## 11. Риски

- Упаковка драйверов в pnpm-workspace + electron-builder (P0 закрывает вопрос до основной работы).
- Различия типов и ошибок между диалектами: лечится нормализацией в `values.ts` и общим
  `DbStatementError`, диалектные поля — опциональные.
- Долгие запросы и выход из приложения: жёсткий таймаут, отмена, ожидание раскрутки драйвера
  (`cancelDrainTimeoutMs`, по умолчанию 500 мс, иначе закрытие зависшей сессии) и ограниченное
  ожидание при завершении.
- Память на больших выборках без `LIMIT`: без потокового курсора драйвер вычитывает весь
  результат в память main-процесса до обрезки до `maxRows` — потоковое чтение зафиксировано как
  следующий шаг для больших выборок.
- Сертификаты MSSQL: шифрование включено всегда (`encrypt: true`), явный чекбокс
  `allowSelfSigned` снимает проверку сертификата, а `Require SSL` её включает; понятная ошибка
  TLS вместо тихого отключения проверки.
- Расползание в полноценный клиент: таблица «не входит» из раздела 1 — граница, которую этап P4
  не расширяет.

## 12. Статус реализации

Сделано (этапы P0–P5, включая ручной smoke на живых серверах):

- контракт: `packages/shared/src/databases.ts`, `packages/shared/src/sql.ts`, методы `db.*` в `rpc.ts`;
- ядро: `packages/core/src/db/{dialect,types,errors,sql,identifier,values,postgres,mysql,mssql,drivers}.ts`,
  `packages/core/src/services/databases.ts`, миграция 29 (`db_connections`, `db_databases`); экспорт
  драйверов и утилит из `@nest/core`;
- main: `apps/desktop/src/main/db/{secrets,cache,manager,ipc}.ts`, проводка в `main/ipc.ts` и
  `main/index.ts` (`createSecretBox`, `closeAll` в `releaseResources`);
- renderer: `components/db/{DbPanel,SqlEditor,ResultGrid,ErrorBlock,SchemaSidebar,DbConnectionDialog,DbConfirmDialog,copy,format,runTarget,schemaNamespace,db.css}`,
  `state/dbMetaCache.ts`; вкладка `database` в `centerTabs`/`CenterPane`/`TerminalTabs`, команда
  палитры `Open database`, секция `Tools` → `Database` в меню `+` (`NewTabControl`), мок-клиент
  для браузерного превью;
- сборка: `DbPanel` и `sql-formatter` в отдельном чанке (`DbPanel-*.js`), в индексный чанк не
  попадают (проверяется `pnpm check:chunks` в CI);
- тесты: unit по всем слоям (§9) и e2e `apps/desktop/e2e/database.spec.ts` (открытие вкладки
  без сети, ошибка подключения на закрытом порту `ECONNREFUSED`, ошибка списка баз
  в сайдбаре, копирование ошибки в буфер, повторное открытие вкладки меньше чем за 3 с,
  удаление подключения);
- таймауты и отмена: дедлайн запроса ставит менеджер (`db_query_timeout`), `db.cancel` работает и
  для запроса в очереди, `test`/`openSession` ограничены 10 с, у сокетов драйверов таймаут 5 с,
  на admin-операцию один 5-секундный бюджет;
- ядро и кэш: адаптеры используют общий `sliceRows`, эвристика read-only переиспользует
  `containsMutatingStatement`, инвалидация кэша метаданных защищена epoch-счётчиком (фоновое
  обновление не воскрешает снятую запись), `db.test` проверяет выбранную базу во всех диалектах,
  MSSQL всегда шифрует соединение, `dropMssqlDatabase` возвращает `MULTI_USER` при ошибке DROP,
  `splitStatements` не считает `--` комментарием в MySQL без пробела, `createDatabase`/`dropDatabase`
  валидируют идентификатор до любого сетевого вызова и до закрытия сессий, `defaultDatabase: ''`
  нормализуется в `null`, сохранённый секрет может быть длинным (до 8192 символов шифротекста);
- сессии и подключения: `openSession` single-flight на тройку `(tabId, connectionId, database)`,
  переключение `readOnly` у сохранённого подключения закрывает его сессии, новое добавленное
  подключение закрывает сессию предыдущей пары;
- рендерер: ставит в кэш серверный `fetchedAt`, `delete`/`deletePrefix` у `dbMetaCache` уведомляют
  подписчиков, группа `Other servers` фильтруется, контекстные меню не выходят за края окна, диалог
  подключения показывает код ошибки и объясняет поведение TLS для MSSQL, другая вкладка `Database`
  обновляет свой список подключений при сохранении/удалении, черновики SQL никогда не обрезаются
  (ошибки квоты localStorage проглатываются);
- PostgreSQL: драйверный страховочный `query_timeout`, а `parseIndexColumns` останавливается на
  сбалансированном конце списка колонок (expression-индексы, `INCLUDE`, `WHERE`);
- стейтмент установки read-only ограничен таймаутом метаданных и отдаёт `db_read_only`;
- сессия, открывшаяся после удаления или перенастройки своего подключения либо после `closeAll`,
  закрывается, а не остаётся;
- `dropDatabase` инвалидирует кэш таблиц только удалённой базы (`app` больше не чистит `app_staging`);
- загрузчик списка баз использует базу по умолчанию, сохранённую за время загрузки списка;
- `connections.save` проверяет поля до шифрования пароля;
- эвристика read-only вырезает комментарии, квотированные идентификаторы и dollar-quoted тела;
- рендерер: автоматически подчёркивает упавший токен, никогда не теряет явный `Refresh` во время
  опроса, отбрасывает результат, пришедший после смены пары, показывает индикатор `refreshing`,
  сворачивает правую колонку для `Describe`, добавляет пометку об обрезке только в TSV;
- диалог очищает поле пароля после `db_secret_unavailable`, чтобы следующее сохранение прошло без
  пароля;
- `createDatabase`/`dropDatabase` при таймауте admin-операции отдают `db_query_failed`, а не
  `db_query_timeout`;
- смена host/port/username/kind/ssl/allowSelfSigned/секрета очищает и `db_databases`, чтобы
  список баз прежнего сервера не всплывал из кэша;
- рендерер после create/drop базы не перечитывает список баз целиком, а правит кэш точечно;
  смена только `defaultDatabase` двигает флаг `isDefault` в кэше рендерера;
- внешние ключи PostgreSQL из нескольких колонок сопоставляются с referenced-колонками по позиции;
  JSON/jsonb приходят исходным текстом (pg identity-парсеры 114/3802, mysql2 `jsonStrings`);
- автоматическое подчёркивание упавшего токена не двигает каретку, её переносит только
  `Jump to position`;
- установка read-only стейтмента при `db.sessions.open` ограничена `metadataTimeoutMs`;
- MSSQL: страховочный таймаут уходит в `mssql` как per-request `requestTimeout`
  (`pool.request({ requestTimeout })`), а не полем `request.timeout`, которое `mssql` не читает:
  иначе каждый стейтмент упирался бы в 30-секундный `requestTimeout` пула и приходил как
  `db_query_failed` вместо `db_query_timeout`;
- рендерер: опрос метаданных вынесен в `metaPolling.ts`; после 10 попыток `refreshing` снимается,
  чтобы метка в сайдбаре не висела вечно;
- рендерер: `dropDatabase` чистит и `describe`-кэш удалённой базы, а не только список таблиц;
- рендерер: `Recent` пополняется на всех путях смены пары (сайдбар, выбор таблицы, `Insert name`,
  `Open in query`, `Run`), а не только в комбобоксе базы и на `Run`;
- рендерер: ошибка в одном из двух одинаковых стейтментов подчёркивается и открывается в своём
  вхождении (`statementOffset` по индексу стейтмента);
- рендерер: `Describe` не показывает колонки предыдущей таблицы под новым именем — при холодном
  промахе панель очищается до ответа, а выбранная таблица помнит своё подключение и сбрасывается
  при смене пары (два сервера с одноимённой базой больше не путаются);
- MySQL 8+: ключи строк `information_schema` нормализуются в нижний регистр (`lowerCaseRowKeys`),
  иначе на MySQL 8/9 списки таблиц, колонки, индексы и комментарии приходили пустыми;
- MySQL: отказы TLS переписаны в терминах диалога — `caching_sha2_password` без TLS говорит про
  `Require SSL` и `Allow self-signed certificate`, а не про `allowPublicKeyRetrieval`/`serverPublicKey`,
  которых в UI нет; самоподписанный сертификат подсказывает соответствующую галочку;
- усиление по итогам ревью: вложенные блочные комментарии в PostgreSQL/MSSQL, защита read-only от
  ведущих скобок и команд обхода (`SET`/`RESET`/`DISCARD`/`BEGIN READ WRITE`/`SELECT ... INTO`/и др.),
  `arrayRowMode` и фильтрация `is_included_column = 0` в MSSQL, `is_identity` / `position_in_unique_constraint`
  / cross-schema FK / fallback `adminDatabases` / сброс упавшего `loadPg()` в PostgreSQL, проверка
  `inFlight` и `threadId` при `KILL QUERY` в MySQL, epoch-защита `cache.set()`, защита SQLite-кэша
  от устаревшего `listDatabases` после смены endpoint, синхронная перезагрузка устаревшего
  `describeTable`, drain/переоткрытие зависшей сессии после cancel/timeout, а также фиксы UI
  (меню `⋯`, гонки `ensureSession`/`Cancel`/форматирования/черновика, автовыбор вкладки упавшего
  стейтмента, инвалидация кэша при смене пароля, кросс-вкладочное удаление подключения, `UQ`/`AUTO`
  в `Describe`, inline-ошибки и блокировка `busy` в `DbConfirmDialog`, скоупинг `selectedTable` по
  `connectionId`, правый клик по ячейке грида и `first M of N rows`).

Ручной smoke и дальнейшее развитие:

- smoke против живых PostgreSQL 18, SQL Server 2022 и MySQL 26 пройден вручную: `Test connection`,
  сохранение подключения, `SELECT` с типами и `NULL`, мультизапрос DDL + INSERT + SELECT, панель
  JSON, копирование TSV и текста ошибки, позиция ошибки с подчёркиванием и `Jump to position`,
  `Describe` (колонки, PK, default, индексы, комментарии), `Insert name`, отмена долгого запроса с
  переиспользованием сессии, read-only гвард (у MySQL ещё и `transaction_read_only = 1` на
  сервере), create/drop базы, скрытие системных баз/схем;
  отдельно проверен `db.query` с `timeoutMs` 60 000 и стейтментом на 33 с у MSSQL — прошёл за 33 с,
  то есть per-request таймаут работает;
- на живом MySQL подтвердилось, что свежий сервер с `caching_sha2_password` без TLS не пускает:
  подключение к нему — `Require SSL` плюс `Allow self-signed certificate`, если сертификат свой;
- по итогам smoke уточнять SQL интроспекции не понадобилось; остаётся потоковое чтение строк с
  курсором для больших выборок и `DELIMITER` для процедур MySQL.

## Ограничения

- **MySQL: `DELIMITER` и тела хранимых процедур.** Скрипт делится на стейтменты по внутренним
  точкам с запятой, поэтому `DELIMITER` не поддерживается и процедуры нельзя запустить из
  редактора.
- **Чтение без потока.** Результат читается целиком и только потом обрезается до `maxRows`
  (`rowCount` — полное число строк до обрезки); курсор/стриминг — возможное продолжение для
  больших выборок.
- **MySQL: даты и большие числа строками.** DATE/DATETIME/TIMESTAMP/TIME и BIGINT/DECIMAL
  возвращаются строками: даты и метки времени показываются как есть, без локализации и без
  разбора в `Date`.
- **`Read-only` — предупреждающий предохранитель, а не гарантия.** Кнопка `Run` отключена,
  когда мутируют все стейтменты скрипта (`containsMutatingStatement` по каждому стейтменту,
  эвристика по ключевым словам, а не семантический анализ цели), а `Ctrl+Enter` на мутирующем
  стейтменте блокируется сообщением `Read-only connection: statement changes data`, и отключены
  пункты create/drop; main проверяет первое ключевое слово (плюс сканирование
  `WITH`/`EXPLAIN`/`ANALYZE` на write-ключевые слова) и выставляет серверную read-only транзакцию
  для PostgreSQL и MySQL. Для MSSQL это только эвристика: серверной read-only транзакции на
  уровне сессии нет.
- **Подтверждение drop не считает сессии.** Диалог требует ввести точное имя базы и не
  подсчитывает, сколько вкладок или сессий будет закрыто.
- **Таймауты и кэш.** Обновление метаданных ограничено 5 секундами, кэш метаданных обновляется
  по TTL 5 минут, закрытие всех сессий при выходе — не больше 1000 мс (`closeTimeoutMs`).
- **Таймаут на стейтмент, а не на скрипт**: `timeoutMs` ограничивает каждый стейтмент `db.query`,
  поэтому длинный скрипт может идти N × timeoutMs.
- **Страховочный таймаут драйвера**: драйверу передаётся `query_timeout = timeoutMs + 2 с` у
  PostgreSQL, `timeout` у mysql2 и per-request `requestTimeout` у MSSQL
  (`pool.request({ requestTimeout })`: поля `request.timeout` у `mssql` нет). Свой дедлайн
  менеджера всё равно первым завершает стейтмент как `db_query_timeout`.
- **Системные базы скрыты**: MySQL/MariaDB не показывает `information_schema`, `mysql`,
  `performance_schema`, `sys`; MSSQL — базы с `database_id <= 4`; PostgreSQL показывает все доступные
  базы, кроме шаблонов.
- **Полное число строк**: футер грида показывает число загруженных строк, а строка обрезки
  показывает `first M of N rows · Copy`, когда `rowCount` больше числа загруженных строк.
- **Таймаут метаданных не обрывает уже отправленный запрос**: `listTables`/`describeTable` отвечают
  `db_query_timeout` через 5 с, а брошенный вызов драйвера держит сокет, пока сервер не ответит или
  не сработает сокетный таймаут драйвера, и только потом закрывается.
- **Read-only — эвристика по ключевым словам**: перед сканированием эвристика вырезает комментарии
  (включая вложенные `/* /* … */ */` в PostgreSQL/MSSQL), строковые литералы в одинарных кавычках,
  квотированные идентификаторы (`"…"`, `` `…` ``, `[…]`) и тела PostgreSQL dollar-quoted
  (`$$…$$`/`$tag$…$tag$`); `#` считается комментарием только в MySQL. Ведущие скобки снимаются;
  блокируются DML/DDL, команды смены состояния сессии (`SET`, `RESET`, `DISCARD`, `USE`,
  `BEGIN/START … READ WRITE`, `SELECT … INTO`, `COPY`, `LOCK`, `VACUUM`, `DBCC` и др.) и
  write-ключевые слова внутри `WITH`/`EXPLAIN`/`ANALYZE`. Это всё равно эвристика по ключевым
  словам, а не полный SQL-парсер.
- **Одинаковые имена колонок**: все три драйвера сохраняют дублирующиеся и безымянные колонки в
  таблице результата (в MSSQL через `arrayRowMode: true`), а копирование в JSON (объект по имени
  колонки) оставляет последнюю колонку с этим именем.
- **MSSQL: `GO` не разделяет батчи.** `GO` — клиентская директива, а не SQL: сплиттер её не
  знает, поэтому скрипт с `GO` уйдёт на сервер одним стейтментом и завершится ошибкой синтаксиса.
- **Несколько наборов результатов в одном стейтменте** (MSSQL-батч, `CALL` в MySQL) — берётся
  только первый recordset.
- **Черновики SQL** хранятся локально в открытом виде (renderer localStorage) и никогда не
  покидают машину.
