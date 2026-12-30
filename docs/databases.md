# Database integration

Nest includes a built-in **Database** centre tool tab for running free-form SQL queries and
browsing schemas against **PostgreSQL**, **MySQL / MariaDB** and **Microsoft SQL Server**. It is
designed as a lightweight developer workbench alongside agent terminals and Git, not a full database
IDE.

For the original implementation notes and review log, see the internal
[databases-plan.md](databases-plan.md); the P6 follow-up (streaming result cursors, background
sessions and encrypted SQL drafts) is described by [databases-p6-plan.md](databases-p6-plan.md) and
summarised in sections 7–10 below.

## 1. Scope and boundaries

**In scope (shipped in MVP P0–P5 and P6):**

- Multiple configured **server connections** (PostgreSQL, MySQL/MariaDB, MSSQL) and multiple
  databases per server.
- Zero network activity at application startup; the **Database** tab opens from its own lazy chunk
  and paints cached metadata immediately.
- Free-form SQL editor (CodeMirror 6) with dialect highlighting, statement splitting, selection /
  current-statement / full-script execution, SQL formatting (`sql-formatter`), schema-backed
  autocomplete and inline error highlighting with `Jump to position`.
- Virtualised result grid (`@tanstack/react-virtual`) with column types, `NULL` display, JSON
  pretty-print inspector, multi-statement result tabs, row/cell selection, context menu and
  clipboard copy in **TSV**, **CSV** (RFC 4180) and **JSON**.
- Structured error block with `Copy error` (formatted without credentials for pasting into an agent
  terminal or issue).
- Schema sidebar of the active query tab's connection (`databases → tables / views`),
  `Filter databases`, 20-database page cap with narrowing prompt, `Create database` / `Drop database`
  (behind confirmation dialogs), and a `Describe` column (columns, nullability, defaults,
  `PK`/`FK`/`UQ`/`AUTO` badges, indexes, foreign keys and comments).
- **Connections and query tabs:** the right column has a `Database` section (order
  `Files | Source Control | Database | Sessions`, icon-only tabs when the column is narrower than
  the four labels) that lists the global saved connections and the open query tabs. Query tabs are
  global to the window (`state/dbQueryTabs.ts` + `state/dbTabsStore.ts`), several may share one
  `(connection, database)` pair, and each owns its server session; the list lives for the app run
  only.
- `Read-only` connection guard (client- and main-side keyword heuristic plus server-side read-only
  transactions on PostgreSQL and MySQL).
- **Streaming results (P6.1–P6.2):** every driver reads only one page of rows at a time through a
  server-side cursor (`pg` extended-protocol portal, `mysql2` event stream with `pause()`/`resume()`,
  `mssql` `request.stream` + `arrayRowMode` + `pause()`/`resume()`), so an unbounded `SELECT` never
  buffers millions of rows in main. The grid loads further pages on demand (`Load +N`), with a
  50 000-row cap and a page-size selector (500 / 1000 / 2000).
- **Background database sessions (P6.3):** a session, a running query and its result survive
  switching tasks or tool tabs; the Database tab shows a running/unread indicator, and a finished
  background query is picked up when the user returns.
- **Encrypted SQL drafts (P6.4):** drafts live in `nest.db` (`db_drafts`, migration 30) encrypted via
  OS `safeStorage` instead of plain-text `localStorage`.

**Out of scope:**

- Inline row/table editing and visual DDL designers.
- Streaming export to files, SSH tunnels, SQLite as a target server, embedded `psql`/`mysql`/`sqlcmd`
  terminals, and database migrations.
- Sharing one live transaction across two query tabs (each tab opens its own session) or keeping the
  query-tab list and database sessions alive across an app restart.

## 2. Architecture and layers

Database support follows Nest's strict three-layer boundary (ADR-019 in
[architecture.md](architecture.md#0-decisions)):

```
Renderer
  ├── state/dbQueryTabs.ts    Startup entry chunk: order and active id of the global query tabs
  ├── state/dbTabsStore.ts    Startup entry chunk: per-query-tab Database state,
  │                           background query promises, running/unread indicators;
  │                           no database UI, only state and RPC calls
  └── lazy chunk DbPanel-*.js
      ├── components/db/          DbPanel, SqlEditor, ResultGrid, ErrorBlock,
      │                           SchemaSidebar, DbConnectionDialog, DbConfirmDialog
      ├── state/dbMetaCache.ts    Window-scoped metadata cache (5 min TTL)
      └── state/dbDrafts.ts       Encrypted SQL drafts, debounced saves,
                                  legacy localStorage migration
        │  window.nest.invoke('db.*')
        ▼
Main (apps/desktop/src/main/db/)
  ├── ipc.ts                  Zod-validated db.* handlers (via main/ipc.ts)
  ├── manager.ts              ConnectionManager: lazy drivers, per-tab sessions,
  │                           per-session query queue, timeouts, cancel, read-only guard
  ├── cache.ts                MetadataCache: 5 min TTL, single-flight cold + refresh, epochs
  └── secrets.ts              SecretBox backed by Electron safeStorage (DPAPI on Windows)
        │
        ▼
Core (packages/core/src/ — pure Node, no Electron imports)
  ├── services/databases.ts   SQLite CRUD for db_connections & db_databases (migration 29)
  └── db/                     Pure-JS drivers (pg, mysql2, mssql), streaming cursors
                              (pgCursor, mysqlCursor, mssqlCursor), errors,
                              identifiers, values
        │
        ▼
Shared (packages/shared/src/)
  ├── databases.ts            Zod schemas & TypeScript types for all db.* payloads
  ├── sql.ts                  Dialect-aware splitStatements, statementAt, containsMutatingStatement
  └── rpc.ts                  Typed db.* RPC contract
```

### Key architectural decisions

- **Pure-JS drivers, lazy loaded.** `pg`, `mysql2` and `mssql` (with `tedious`) have no native
  addons and require no `asarUnpack` entry. They are listed in both `packages/core/package.json`
  and `apps/desktop/package.json` so electron-builder packages them, and each driver loads its npm
  package via dynamic `import()` on first real call (verified by `lazyDrivers.test.ts`). Failed
  dynamic imports clear the cached promise so retries work.
- **Lazy renderer chunk.** `DbPanel` is loaded via `React.lazy` in `CenterPane.tsx`, and
  `sql-formatter` is dynamically imported on first format. `state/dbMetaCache.ts` and
  `state/dbDrafts.ts` stay inside that lazy chunk; `state/dbTabsStore.ts` is part of the startup
  entry instead, because the app shell (`App.tsx`, `CenterPane.tsx`, `useTaskLifecycle.ts`)
  subscribes to the `db:session` / `db:query:done` events there and keeps the background query
  promises alive while the panel is unmounted. The store carries state and RPC calls only, no
  database UI, so `check:chunks` still passes. CI runs `pnpm check:chunks`
  (`scripts/check-chunks.mjs`) after `pnpm build` to verify that `DbPanel-*.js` is emitted as a
  separate chunk and that no database markers leak into the startup renderer entry.
- **Server-level connections, no shared server pool.** Each saved connection represents a server
  endpoint plus an optional `defaultDatabase`. Metadata and admin operations (`test`, `openAdmin`,
  `listTables`, `describeTable`) open a short-lived connection and close it immediately so schema
  inspection never interferes with a user's open transaction.
- **Dedicated session per `(tabId, connectionId, database)`.** Opened lazily on the first `Run` (not
  when mounting the tab). Each session owns one connection (for MSSQL, a `ConnectionPool` with
  `max: 1`) and serialises queries through a per-session promise queue (`queryTails`), so
  `BEGIN … COMMIT`, `SET`, and temporary tables behave predictably. Switching server or database
  closes the previous session (rolling back any uncommitted transaction) and preserves the editor
  draft per `(connectionId, database)`.
- **Stale-while-revalidate metadata.** `db_databases` in `nest.db` caches the last known database
  names per server so the sidebar renders immediately without network I/O. `MetadataCache` in main
  uses a 5-minute TTL, single-flight deduplication for both cold misses and background refreshes,
  and an epoch counter so an invalidation or targeted `set()` (`createDatabase`, `dropDatabase`,
  `defaultDatabase` update) cannot be overwritten by an older in-flight refresh. The renderer
  caches metadata across tab mounts in `state/dbMetaCache.ts` and polls up to 10 times (600 ms
  apart) while main reports `refreshing: true`. `db.describeTable` returns fresh hits from memory
  cache and awaits a fresh load when stale or missing.

## 3. Data and storage

Migration 29 (`packages/core/src/db/migrations.ts`) adds two global tables (not tied to a project):

- `db_connections`: `id`, `name`, `kind` (`postgres` | `mysql` | `mssql`), `host`, `port`,
  `username`, `default_database`, `ssl`, `allow_self_signed`, `read_only`, `secret` (opaque
  `v1:<base64>` `safeStorage` ciphertext, max 8192 chars), `created_at`, `updated_at`.
- `db_databases`: `(connection_id, name)` with `ON DELETE CASCADE`, `is_default`, `fetched_at`.

Migration 30 adds one more global table:

- `db_drafts`: `(connection_id, database)` primary key with `ON DELETE CASCADE`, `ciphertext`
  (opaque `safeStorage` blob, same format as `db_connections.secret`), `updated_at`.

Renderer `localStorage` stores UI convenience state under the app profile (cleaned up when a
connection is removed):

- `nest.db.lastConnection`, `nest.db.lastDatabase.<connectionId>`, `nest.db.editorHeight`,
  `nest.db.pageSize`;
- `nest.db.recent.<connectionId>` (MRU of up to 5 database names).

SQL drafts are no longer kept in `localStorage`: the old `nest.db.draft.<connectionId>.<database>`
key is migrated once into `db_drafts` through `db.drafts.save` and deleted. When OS encryption is
unavailable the draft stays in memory for the running session only and the panel shows a quiet
warning.

## 4. RPC contract and error codes

All `db.*` methods live in `packages/shared/src/rpc.ts`, backed by schemas in
`packages/shared/src/databases.ts`:

| Method                   | Purpose                                                                                                                                                                                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db.connections.list`    | Read saved connections from SQLite (never exposes `secret`, only `hasSecret`).                                                                                                                                                                      |
| `db.connections.save`    | Create or update a connection (`password: undefined` keeps secret, `null` clears, string replaces).                                                                                                                                                 |
| `db.connections.remove`  | Close sessions and driver, delete connection and cascaded `db_databases`, clear caches.                                                                                                                                                             |
| `db.test`                | Test connectivity against the target database without saving; saved secrets are pinned to saved endpoint.                                                                                                                                           |
| `db.databases`           | Return cached or live database list (`refresh?`, `fromCache`, `refreshing`, `error`).                                                                                                                                                               |
| `db.createDatabase`      | Validate identifier, quote per dialect, run `CREATE DATABASE` via admin connection, patch cache.                                                                                                                                                    |
| `db.dropDatabase`        | Validate identifier, close all sessions on that database, drop via admin connection, patch cache.                                                                                                                                                   |
| `db.tables`              | Return cached or live tables and views for `(connectionId, database)`.                                                                                                                                                                              |
| `db.describeTable`       | Return columns, indexes, foreign keys and comments for `(connectionId, database, schema?, table)`.                                                                                                                                                  |
| `db.sessions.open`       | Lazily open or reuse a session for `(tabId, connectionId, database)`; enables server read-only if set.                                                                                                                                              |
| `db.sessions.close`      | Abort running queries on that session, close its cursor and connection.                                                                                                                                                                             |
| `db.sessions.list`       | Summaries of open sessions (`tabId?` filter): state, active query and its start time, cursor flag, `hasUnreadResult`.                                                                                                                               |
| `db.sessions.lastResult` | Last finished `DbQueryResult` of a session (`null` when none); clears `hasUnreadResult`.                                                                                                                                                            |
| `db.query`               | Split script into statements, run them sequentially and return the first page of each (`maxRows` page size 1..2000, default 500; `timeoutMs` 100..600000 per step, default 30000). Statements carry `hasMore`, `cursorId`, `rowCount`, `truncated`. |
| `db.cancel`              | Cancel an in-flight or queued query or cursor fetch by `queryId`.                                                                                                                                                                                   |
| `db.cursor.fetch`        | Read the next page of an open cursor (`maxRows` 1..2000, `timeoutMs` per step, optional `queryId` for cancel); returns rows, `hasMore` and cumulative `totalLoaded`.                                                                                |
| `db.cursor.close`        | Close an open cursor before EOF; idempotent.                                                                                                                                                                                                        |
| `db.drafts.get`          | Decrypt and return the stored SQL draft of `(connectionId, database)` or `{ sql: null }`.                                                                                                                                                           |
| `db.drafts.save`         | Encrypt and upsert a SQL draft (max 1 000 000 chars).                                                                                                                                                                                               |

Stable `NestError` codes: `db_connection_not_found`, `db_invalid_connection`,
`db_connection_failed`, `db_secret_unavailable`, `db_query_failed`, `db_query_timeout`,
`db_query_cancelled`, `db_session_not_found`, `db_read_only`, `db_invalid_identifier`,
`db_driver_unavailable`, `db_cursor_not_found`, `db_invalid_draft`.

Query timeouts and cancellations resolve `db.query` with a statement entry whose `status === 'error'`
and `error.code` is `db_query_timeout` or `db_query_cancelled`, stopping subsequent statements in
the batch.

## 5. Dialect behaviour and normalisation

- **Values (`packages/core/src/db/values.ts`):** Every cell returned over IPC is JSON-safe
  (`string | number | boolean | null`). `bigint` and high-precision decimals travel as strings;
  binary values (`bytea`, `blob`, `varbinary`) are formatted as hex truncated at 4096 bytes with
  `…(+N bytes)`; `json`/`jsonb` values stay raw text (`kind: 'json'`).
- **PostgreSQL (`postgres.ts`):** Registers identity parsers for date/time/timestamp/json/jsonb
  OIDs so values are not shifted by local JS `Date` parsing. `openAdmin` tries `postgres`,
  `template1`, then the configured `defaultDatabase`. `describeTable` reads `is_identity` and
  `nextval(...)` for `autoIncrement`, matches composite foreign keys by
  `position_in_unique_constraint`, qualifies cross-schema FK targets, and parses expression /
  `INCLUDE` / `WHERE` indexes safely.
- **MySQL / MariaDB (`mysql.ts`):** Uses `dateStrings`, `supportBigNumbers`, `bigNumberStrings` and
  `jsonStrings`. Hides system schemas (`information_schema`, `mysql`, `performance_schema`, `sys`).
  Normalises upper-case `information_schema` keys returned by MySQL 8+. Rewrites `caching_sha2_password`
  and self-signed TLS failures to name the connection dialog switches. Guards `KILL QUERY` with
  `inFlight` and a positive integer `threadId`; session statements stream through the raw connection
  events with `pause()`/`resume()`.
- **MSSQL (`mssql.ts`):** Always encrypts (`encrypt: true`); `Require SSL` toggles certificate
  validation (`trustServerCertificate: !ssl || allowSelfSigned`). Uses `arrayRowMode = true` for
  session queries so duplicate, unnamed and numeric-aliased columns keep exact column order.
  Streaming session requests use `request.stream = true` with `requestTimeout: 0` (per-step timeouts
  are enforced by the manager and the cursor). `dropMssqlDatabase` restores `MULTI_USER` if
  `DROP DATABASE` fails after `SET SINGLE_USER`. `MSSQL_INDEXES_SQL` excludes
  `is_included_column = 1`. Hides system databases (`database_id <= 4`).

## 6. Security, timeouts and guardrails

- **Secrets:** Encrypted exclusively in main via `safeStorage`. When OS encryption is unavailable,
  saving a password fails with `db_secret_unavailable` and the dialog clears the password field so
  the connection can still be saved without a password. Passwords never appear in logs, RPC error
  payloads, `Copy error` output or `NestEvent`. `db.test` with `id` and no new `password` ignores
  request endpoint fields so a stored secret can never be redirected to another host.
- **Identifiers:** `assertIdentifier` rejects empty, over-long (> 128 chars) or control-character
  names before any network call or session teardown; DDL quotes identifiers per dialect.
- **Read-only guard:** `containsMutatingStatement` (`packages/shared/src/sql.ts`) strips comments
  (including nested `/* /* … */ */` in PostgreSQL/MSSQL), string literals, quoted identifiers and
  dollar-quoted bodies, strips leading parentheses, and blocks DML/DDL, session/database/lock/bulk
  commands (`SET`, `RESET`, `DISCARD`, `USE`, `BEGIN/START … READ WRITE`, `SELECT … INTO`, `COPY`,
  `LOCK`, `VACUUM`, `DBCC`, etc.), and write keywords inside `WITH`/`EXPLAIN`/`ANALYZE`. Main
  rejects the whole batch with `db_read_only` and enables server-side read-only transactions on
  PostgreSQL (`SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY`) and MySQL
  (`SET SESSION TRANSACTION READ ONLY`). For MSSQL, read-only is heuristic-only.
- **Timeouts and shutdown:**
  - Socket connect timeout: 5 s; `db.test` and `db.sessions.open` deadline: 10 s (`connectTimeoutMs`).
  - Metadata / admin budget: 5 s (`metadataTimeoutMs`, shared across `openAdmin` + admin query).
  - Step deadline: `timeoutMs` limits opening a statement / its first page and every
    `db.cursor.fetch` separately; `ConnectionManager` enforces it (the driver receives
    `timeoutMs + 2000 ms` as a safety net so timeouts consistently report `db_query_timeout`).
  - Post-cancel/timeout drain: waits up to `cancelDrainTimeoutMs` (500 ms) for the driver to unwind
    before the next query; if still wedged, closes the session and returns `db_session_not_found`
    so the renderer transparently reopens it.
  - Cursor idle timeout: 5 minutes without a fetch closes the cursor (`DEFAULT_CURSOR_IDLE_TIMEOUT_MS`).
  - Session idle timeout: 30 minutes without activity and without a running query or open cursor
    closes the session (`DEFAULT_SESSION_IDLE_TIMEOUT_MS`).
  - App exit: `ConnectionManager.closeAll()` cancels active queries and closes cursors, sessions and
    drivers within `closeTimeoutMs` (1000 ms).
- **Logging:** One structured `log('info', 'db', …)` summary per query (`kind`, `host`, `port`,
  `database`, `totalMs`, `ok`/`error` counts and error codes). SQL text, parameters and passwords
  are never logged.

## 7. Streaming results (P6.1–P6.2)

Each driver exposes `SqlSession.runStatement(sql, { maxRows, timeoutMs })`, which returns the
columns, the first page of rows, `affectedRows`, `durationMs` and an optional `SqlCursor`
(`fetch(maxRows, timeoutMs)` / `close()`). `ConnectionManager` never asks a driver for the whole
result set, so an unbounded `SELECT` cannot exhaust main memory:

- **PostgreSQL (`pgCursor.ts`):** `PgPortalCursor` is a small `pg` Submittable that sends
  `Parse → Bind → Describe('P') → Execute(portal, n) → Flush` and stops on `PortalSuspended`; the next
  `fetch` sends one more `Execute(n) + Flush`. `close()` sends `Close('P') + Sync` and never reads
  the tail. Row-returning statements (`SELECT`, `WITH`, `VALUES`, `TABLE`, `SHOW`, `EXPLAIN`,
  `INSERT/UPDATE/DELETE/MERGE`, `CALL`, `FETCH`, `MOVE`, `EXECUTE`, `DESCRIBE`) use the portal;
  session control, DDL, `VACUUM`, `COPY` and similar stay on Simple Query.
- **MySQL (`mysqlCursor.ts`):** streams the raw `mysql2` connection without an `onResult` callback,
  pauses on the n-th `result` event and resumes on the next `fetch`; rows never accumulate in a JS
  array. `close()` before EOF sends `KILL QUERY <threadId>` on a short admin connection and waits for
  the stream to end within 500 ms; a socket that does not drain is reopened on the next statement,
  which rolls back any open transaction.
- **MSSQL (`mssqlCursor.ts`):** `request.stream = true` + `arrayRowMode = true` with
  `request.pause()`/`resume()`; rows of the TDS packet already in flight after a pause land in a
  small stash and are handed out first on the next page. `close()` cancels the request and waits for
  `done` within 500 ms.

Cursor lifecycle in `ConnectionManager`:

- At most one active cursor per session. A new `db.query`, `db.sessions.close`, connection config
  change, `db.dropDatabase`, connection removal or `closeAll` closes it first.
- Batch rule (`stmt1; stmt2; ...`): earlier statements never keep a cursor — it is closed right
  after the first page and the result carries `hasMore: true, cursorId: null, truncated: true`;
  only the last statement can return a `cursorId`.
- `db.cursor.fetch` runs on the same per-session queue as `db.query`, honours `db.cancel` through
  the optional `queryId`, counts loaded rows in `totalLoaded`, and removes the cursor when
  `hasMore` turns false, on timeout, on cancel, on error, or after 5 minutes without a fetch.
- Semantics: `rowCount` is the exact total only when the result set is exhausted, otherwise `null`;
  `truncated` mirrors `hasMore`. Statement timeouts apply per step (opening a statement and each
  fetch separately).

Renderer (`ResultGrid` / `DbPanel`):

- A result with `hasMore && cursorId !== null` shows `Loaded N rows (more available)` with
  `Load +{pageSize}`, `Load +2000` and `Copy loaded`; `pageSize` (500 / 1000 / 2000) is chosen in the
  toolbar and persisted as `nest.db.pageSize`.
- `Cancel` also interrupts an in-flight `Load more`: the fetch carries its own `queryId`, and a
  cancelled fetch drops the cursor and keeps the rows loaded so far.
- `MAX_GRID_ROWS = 50 000` caps the rows held in the renderer; at the cap the Load buttons are
  disabled with a hint to add `LIMIT`/`WHERE`. Growing the rows keeps the current selection.
- `Copy as TSV` of a whole paged result starts with `-- first N rows loaded, more rows available`;
  CSV and JSON stay valid, and a row selection never gets a comment.

## 8. Background sessions (P6.3)

Main is the source of truth for open sessions:

- `SessionEntry` keeps `tabId`, `connectionId`, `database`, timestamps, `state` (`idle`/`running`),
  `currentQuery`, one `lastResult`, `hasUnreadResult`, `activeCursorId` and an idle timer.
- `NestEvent`s `db:session` (`idle` / `running` / `closed` with a close reason: `user`, `idle`,
  `config_changed`, `connection_removed`, `drop_database`, `shutdown`, `session_wedged`) and
  `db:query:done` (`status`, `totalMs`) carry identity and state only — never SQL, passwords or rows.
- Sessions close after 30 minutes without activity, except while a query is running or a cursor is
  open. `db.sessions.list` and `db.sessions.lastResult` let a fresh renderer recover the state.

Renderer:

- `state/dbTabsStore.ts` holds the state of one query tab (`connectionId`, `database`, `sessionId`,
  `running`, `queryId`, `startedAt`, `queryResult`, `resultIndex`, `loadingMore`, `fetchQueryId`,
  `unread`, `viewed`, `status`, `selectedTable`), keyed by the id `state/dbQueryTabs.ts` hands out.
  `DbPanel` is only a view of it: unmounting on a task switch closes nothing and cancels nothing; the
  `db.query` / `db.cursor.fetch` promises live in the store, so returning to the tab shows the real
  elapsed timer, the finished result or the error; a restored running query starts its timer from
  `activeQueryStartedAt` in `db.sessions.list`.
- `db.sessions.open` receives the query-tab id as `tabId`; `setViewed` clears `unread` when the
  Database surface is on screen. After a renderer reload main still knows the sessions: the shell
  adopts their tab ids with `dbQueryTabs.adopt` and syncs each one from `db.sessions.list`.
- The `Database` tool tab shows a pulsing dot while the active query tab runs and an unread dot when
  its result arrived in the background; the right column `Database` panel shows the same state per
  row. Closing the centre tool tab only hides the surface. `×` on a query row cancels the query,
  rolls back and closes the session; `Disconnect` in the `⋯` menu, switching the pair and removing a
  connection close the session explicitly. Task removal no longer touches the query tabs
  (`forgetTaskViews` has no `db` target).

## 9. SQL drafts (P6.4)

- `db_drafts` (migration 30) stores one row per `(connection_id, database)` with `safeStorage`
  ciphertext; `db.drafts.get` / `db.drafts.save` encrypt and decrypt in main only. The 1 000 000-char
  limit is enforced first by the RPC parameter schema: the `sql` field of `db.drafts.save` in
  `packages/shared/src/rpc.ts` is capped at 1 000 000 characters, so a longer draft is rejected at
  the IPC boundary with `invalid_params` before the handler runs. `ConnectionManager.saveDraft`
  keeps the same limit only as a second guard and throws `db_invalid_draft`. Removing a connection
  cascades its drafts.
- Renderer `state/dbDrafts.ts` caches drafts in memory, debounces saves (300 ms), flushes on pair
  change and unmount, and migrates the legacy `localStorage` draft once through `db.drafts.save`,
  deleting the plaintext key.
- When OS encryption is unavailable, `db.drafts.save` returns `db_secret_unavailable`: the panel
  keeps the draft in memory only, removes any legacy plaintext key, and shows a quiet warning.

## 10. Known limitations

1. **MySQL close before EOF:** `KILL QUERY` usually ends the stream within the drain bound; if the
   socket does not drain in 500 ms the connection is reopened on the next statement and an open
   transaction is rolled back with it. This path needs a live MySQL to exercise and is covered by
   unit tests with a fake stream only.
2. **No automated live-server memory test in CI:** the RSS / 500 000-row smoke test from the P6
   plan is a manual Docker check, not part of `pnpm test`.
3. **Dialect directives:** MySQL `DELIMITER` stored-procedure scripts and MSSQL client-side `GO`
   batch separators are not supported by `splitStatements`; multi-resultset statements return only
   the first recordset.
4. **Streaming export to file** (saving more than `MAX_GRID_ROWS` rows) is still future work.
