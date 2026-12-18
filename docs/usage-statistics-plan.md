> Internal document. Russian is fine here; see [docs/language-policy.md](language-policy.md).

Статус: сделано, шаги 0–8. Разведка данных сделана 18.12.2026 на машине автора; числа ниже — снимок на этот
день. Решения §10 приняты заказчиком; расхождения плана с реализацией перечислены в §11.

# Статистика расхода токенов: план

## 1. Запрос

Поповер показывает токены за сегодня. Нужна расширенная статистика, открываемая по клику (или иначе): за
месяц–два, с колонками входящие / исходящие / кэш / всего.

## 2. Что есть сейчас

- `packages/shared/src/usage.ts` — `UsageSnapshot` → `ProviderUsage`: квоты (`windows`), `todayTokens`
  (`inputTokens` без кэша, `cachedInputTokens`, `outputTokens`, `reasoningTokens`, `totalTokens`,
  `sessions`), `lastContextWindow`.
- `packages/core/src/services/usage-codex.ts`, `scanRollouts` — только Codex и только сегодня: каталоги за
  два последних дня (локальные и UTC), максимум 25 файлов, читается хвост 256 КБ (фолбэк 4 МБ), из
  последнего события `token_count` берётся `total_token_usage`, а весь итог сессии относится к дню mtime
  файла.
- `packages/core/src/services/usage.ts` — `UsageService` с кэшем на 60 с; RPC `usage.get`
  (`packages/shared/src/rpc.ts:999`, `apps/desktop/src/main/ipc.ts:564`).
- Renderer: `hooks/useUsage.ts` (опрос раз в пять минут), `components/StatusBar.tsx` — поповер со строкой
  `Today: … tok (… in · … out · N sessions)`. Кэш в поповере не показан, хотя `cachedInputTokens` уже есть
  в данных.
- Истории нет: ни таблицы в БД, ни файла. pi, Claude, OpenCode и Copilot локальных токенов не отдают.

## 3. Разведка данных

| Источник    | Где лежит                                                     | Объём                                                    | Что есть                                                                                                          | Статус                 |
| ----------- | ------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------- |
| Codex       | `~/.codex/sessions/ГГГГ/ММ/ДД/rollout-*.jsonl`                | 59 файлов, 23 МБ, 27.10–04.12                            | `event_msg/token_count → info.total_token_usage`, `token_usage_record.usage`, `turn_context.model`, `timestamp`   | проверено              |
| pi          | `~/.pi/agent/sessions/<enc-cwd>/<ISO>_<uuid>.jsonl`           | 457 файлов, 329 МБ, ≈34 тыс. ответов, ≈4.79 млрд токенов | `message.usage {input, output, cacheRead, cacheWrite, reasoning, totalTokens, cost}`, `message.model`, `provider` | проверено              |
| Claude Code | `~/.claude/projects/<enc-cwd>/<id>.jsonl`                     | данных нет (`~/.claude` содержит только `plans`)         | ожидается `message.usage {input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens}`     | не проверено           |
| OpenCode    | `~/.local/share/opencode/opencode.db`, `session_message.data` | 1 522 сообщения, 1 375 с токенами                        | `tokens {input, output, reasoning, cache{read, write}}`, `cost`, `model`, `time.created`                          | прочитано              |
| Copilot     | `~/.copilot/session-store.db`, `assistant_usage_events`       | таблица есть, 0 строк                                    | `input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_nano_aiu, model`     | схема есть, данных нет |
| Qwen        | `~/.qwen/projects/<enc>/chats/*.jsonl`                        | чатов нет                                                | —                                                                                                                 | не проверено           |
| dsh         | `~/.dsh/sessions/<enc>/<id>/session.v4.jsonl.zstd`            | 143 файла                                                | первый кадр zstd — только заголовок `session`; похоже на конкатенацию кадров                                      | не проверено           |
| ZCode       | `~/.zcode/**`                                                 | нашлись только логи                                      | —                                                                                                                 | не проверено           |

Codex:

- `token_count` есть в 50 файлах из 59, `token_usage_record` — в 48; остальные 11 — запуски `codex exec` без
  токенов.
- Сумма `last_token_usage` по событиям не равна итогу (совпало 34 из 48): событие `token_count` повторяется
  с тем же `last`, и сумма завышает (на 4 % и 7 % в двух просмотренных примерах).
- Дельты накопленного `total_token_usage` дают точный итог в 48 файлах из 48; сумма
  `token_usage_record.usage` — тоже 48 из 48. Убываний накопленного итога не было ни разу.
- Две сессии пересекают локальную полночь: день нельзя брать по mtime файла, нужна метка времени события.
- `input_tokens` включает `cached_input_tokens`; `total_tokens = input_tokens + output_tokens`;
  `cache_write_input_tokens` пока всегда 0.

pi:

- `totalTokens = input + output + cacheRead + cacheWrite`; `reasoning` лежит внутри `output`.
- Модель и провайдер — в `message.model` и `message.provider`. Имена не нормализованы
  (`gemini-4-neon` и `google/gemini-4-hydrogen` — разные строки), показывать как есть.
- 27 `responseId` встречаются в двух файлах (≈1.0 млн токенов, 0.021 %) — дедупликация не нужна.
- `cost.total > 0` у половины сообщений, у остальных 0. Свою таблицу цен не заводить.
- Полный разбор всех файлов — ≈0.9 с в один поток.

Вывод: без pi статистика бессмысленна — на этой машине pi даёт ≈98 % токенов (4.79 млрд против 73.8 млн у
Codex).

## 4. Архитектура

- **A. Пересчёт на лету.** Каждое открытие читает 329 МБ + 23 МБ. Отклонён: медленно, а после удаления
  файлов история пропадает.
- **B. Индекс в SQLite.** Таблица разобранных файлов и таблица агрегатов «файл × день × модель × проект»;
  файл разбирается один раз и переразбирается только при изменении `size`/`mtime`. Запрос диапазона — один
  `SELECT … GROUP BY`. Рекомендуется: быстрый поповер, история переживает удаление файлов, один источник
  правды для «сегодня» и статистики.
- **C. Хранить сырые события.** Отклонён: объём (34 тыс. строк за два месяца только по pi) и приватность —
  агрегатов достаточно.

## 5. Шаги

### Шаг 0. Показать кэш в поповере (мелкий, можно сразу)

`StatusBar.tsx`, строка Today: `Today: 1.2M tok (300K in · 40K out · 860K cache · 3 sessions)`. Данные уже
есть, это пять строк.

### Шаг 1. Контракт

`packages/shared/src/usage.ts`:

- `UsageSourceIdSchema` — `codex | pi | claude | opencode | copilot` (расширяется по мере проверки
  источников). Это не `UsageProviderIdSchema`: у pi нет квоты, но есть токены.
- `UsageTokenTotalsSchema` получает `cacheWriteTokens` (обновить `emptyTokenTotals` в
  `packages/core/src/services/usage-types.ts` и фикстуры в `apps/desktop/src/renderer/src/rpc/mock.ts`).
- `UsageHistoryRowSchema` — `day`, `source`, `model`, `project` (каждое `null`, если по нему не
  группировали), `inputTokens`, `cachedInputTokens`, `cacheWriteTokens`, `outputTokens`,
  `reasoningTokens`, `totalTokens`, `sessions`.
- `UsageDimensionSchema` — `day | source | model | project`; `UsageHistorySchema` — `from`, `to`,
  `groupBy`, `totals`, `rows[]`, `indexing`, `scannedAt`.
- `UsageSnapshotSchema` получает `locals` — агенты без квоты с токенами за сегодня.

`packages/shared/src/rpc.ts`:

```ts
'usage.history': {
  params: z.object({
    from: day,
    to: day,
    groupBy: z.array(UsageDimensionSchema).min(1).max(4).optional(),
    refresh: z.boolean().optional(),
  }),
  result: UsageHistorySchema,
},
```

### Шаг 2. Миграция 24

`packages/core/src/db/migrations.ts`:

```sql
CREATE TABLE usage_files (
  path TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  parsed_at TEXT NOT NULL
);

CREATE TABLE usage_daily (
  path TEXT NOT NULL REFERENCES usage_files(path) ON DELETE CASCADE,
  day TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
  PRIMARY KEY (path, day, model, project)
);

CREATE INDEX usage_daily_day ON usage_daily (day);
```

`model` и `project` хранятся как `''`, а не `NULL`: SQLite считает `NULL` разными значениями в
`PRIMARY KEY`. Источник лежит в `usage_files`, потому что один файл принадлежит одному агенту.

### Шаг 3. Индекс

Новые файлы рядом с остальными `usage-*`:

- `packages/core/src/services/usage-history.ts` — `UsageHistoryService(db, options)`:
  `start()`, `refresh({ budgetMs })`, `query({ from, to })`, `today(source)`, `close()`.
- `packages/core/src/services/usage-history-codex.ts`, `usage-history-pi.ts`,
  `usage-history-copilot.ts` — по две чистые функции: `discover(options)` и `parse(file)`. Их тесты не
  трогают сеть и БД.
- `packages/core/src/index.ts` — создать сервис, отдать в `Core`, запустить `start()` после загрузки
  (первый проход через 5 с, дальше раз в пять минут), остановить в `close()`.

Правила:

- Обход только фиксированных корней из `homeDir` и переменных окружения (`CODEX_HOME`,
  `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, позже `CLAUDE_CONFIG_DIR`). Пути из данных не
  используются.
- Потоковое чтение построчно (`readline`), файл больше 128 МБ пропускается.
- Пакеты по 8 файлов, между пакетами отдаётся цикл событий; `refresh` с бюджетом (≈1.5 с) возвращает
  `pending`, и `query` отвечает с `indexing: true`.
- Перед чтением запоминаются `size` и `mtime`; они же записываются в `usage_files`. Файл, выросший во
  время чтения, будет разобран заново на следующем проходе; неполная последняя строка просто пропускается.
- Замена файла — одна транзакция: `DELETE FROM usage_daily WHERE path = ?`, вставка новых строк, upsert
  `usage_files`.
- Исчезнувший файл агрегаты не теряет: строки живут до истечения срока хранения.
- Срок хранения — 100 дней, чистка в конце каждого полного прохода.

### Шаг 4. RPC

`apps/desktop/src/main/ipc.ts`: `usage.history` проверяет `from ≤ to`, обе даты — календарные, диапазон не
длиннее 366 дней, иначе `NestError('invalid_usage_range', …)`; при `refresh: true` сначала вызывает
`core.usageHistory.refresh({ budgetMs: 1500 })`.

### Шаг 5. Окно статистики

- `components/UsageStatsDialog.tsx` + `UsageStatsDialog.css` (классы `modal-overlay` / `modal` уже есть в
  `styles.css`), чистые функции в `usageStats.ts` (диапазоны, сводка, CSV) с тестом.
- `hooks/useUsageHistory.ts` — запрос при открытии и смене диапазона, повтор раз в секунду, пока
  `indexing`.
- Открытие: кнопка **Statistics** в подвале поповера (`StatusBar.tsx`, новый необязательный проп
  `onOpenUsageStats`) и команда палитры `Usage statistics`
  (`hooks/usePaletteCommands.ts`, `kind: 'action'`).
- Содержимое: диапазоны `7d / 30d / 60d / 90d`, «этот месяц», «прошлый месяц»; фильтр по источнику;
  четыре плитки In / Out / Cache / Total с дельтой к предыдущему периоду той же длины; столбчатый график
  по дням (SVG, сегменты In / Out / Cache, подсказка с точными числами); таблицы по дням, по моделям и по
  проектам (топ-10, переключатель «показать все»); **Copy CSV** через `clipboard.write`. Состояния:
  загрузка, «индексация…», «нет данных за период», ошибка.
- `rpc/mock.ts` — фикстура `usage.history` для превью.

### Шаг 6. «Сегодня» из индекса и пилюля pi

- `UsageService` передаёт провайдеру `localTokens(source)`; `usage-codex.ts` берёт сегодняшние токены из
  индекса, а `scanRollouts` оставляет для лимитов, плана и контекста. Пока индекс не построен — старый
  путь. Число «сегодня» может слегка измениться: день теперь по метке события, а не по mtime.
- `UsageSnapshot.locals` — агенты без квоты (pi) получают пилюлю с токенами за сегодня и карточку без
  окон, но только пока `HarnessRegistry.isActive(id)` подтверждает, что профиль найден и включён в
  **Settings → Harnesses**. Первый `usage.get` ждёт первого прохода индекса, иначе пилюля появилась бы
  только через пять минут.

### Шаг 7. Ещё источники

- Copilot — сделано в первой версии: чтение `assistant_usage_events` из `session-store.db` только для
  чтения, отпечаток учитывает `-wal`. На машине сборки таблица пуста, поэтому предположение «`input_tokens`
  включает `cache_read_tokens`» не проверено — это первое, что нужно проверить на машине с данными.
- Claude Code — после проверки формата на машине с Claude Code (`message.usage` на строках помощника,
  подкаталоги `subagents/`).
- OpenCode — чтение `session_message` из чужой SQLite только для чтения, с `busy_timeout`; ошибка
  открытия не роняет индекс, источник просто пуст.
- Qwen, dsh, ZCode — исследование, в первую версию не входят.

### Шаг 8. Документация

- `docs/architecture.md` — строка в таблице сервисов и короткое решение про индекс в SQLite.
- `docs/privacy.md` — одна фраза: дневные агрегаты и пути к файлам сессий хранятся в локальной базе Nest,
  наружу ничего не уходит.
- `docs/wiki/Usage-notifications-and-updates.md` — обе половины, английская и русская.
- `docs/product.md` не трогать: учётных записей и загрузки данных не появляется.

## 6. Правила разбора

Общая форма: `input` (без кэша), `cacheRead`, `cacheWrite`, `output`, `reasoning` (справочно, внутри
`output`). **Всего = Вход + Выход + Кэш** — единое определение для всех источников.

| Источник | Вход             | Кэш (чтение)          | Кэш (запись)               | Выход           | День                  |
| -------- | ---------------- | --------------------- | -------------------------- | --------------- | --------------------- |
| Codex    | `input − cached` | `cached_input_tokens` | `cache_write_input_tokens` | `output_tokens` | метка времени события |
| pi       | `usage.input`    | `usage.cacheRead`     | `usage.cacheWrite`         | `usage.output`  | `timestamp` строки    |
| Copilot  | `input − cache`  | `cache_read_tokens`   | `cache_write_tokens`       | `output_tokens` | `created_at` (UTC)    |

- Срез с нулевым итогом не сохраняется: роллаут, повторивший накопленные итоги под новой моделью, иначе
  дал бы модель, которая ничего не потратила.

- Codex: идти по событиям `token_count` и брать разницу `total_token_usage` с предыдущим событием
  (первое событие — целиком). `last_token_usage` не суммировать. Модель — последняя увиденная в
  `turn_context` / `token_usage_record`; проверить при реализации, что `turn_context` всегда идёт раньше
  своих токенов.
- pi: суммировать `message.usage` у строк `type = message`, `role = assistant`.
- День — локальный календарный день (`YYYY-MM-DD`) на момент разбора. Смена часового пояса старые строки
  не переписывает; полный `refresh` пересчитывает.

## 7. Тесты

- `usage-history-codex.test.ts`: повторяющиеся `token_count` (сумма дельт равна итогу), сессия через
  полночь (два дня), файл `codex exec` без токенов (строк нет), модель из `turn_context`.
- `usage-history-pi.test.ts`: сумма, день по метке времени, модель и провайдер, `reasoning` не прибавляется
  к итогу.
- `usage-history.test.ts`: первый проход; неизменённый файл не разбирается повторно; изменённый файл
  заменяет свои строки; исчезнувший файл оставляет агрегаты; запрос диапазона и `COUNT(DISTINCT path)`;
  чистка по сроку хранения; `model = ''`.
- `apps/desktop/src/main/ipc.test.ts`: неверный диапазон → `invalid_usage_range`.
- `usageStats.test.ts`: диапазоны, дельта к предыдущему периоду, CSV. `StatusBar.test.tsx`: кнопка
  Statistics вызывает обработчик.
- E2E не нужен.

## 8. Проверка

`pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm check:language`. Вручную на этой машине после полной
индексации: Codex ≈73.8 млн токенов за 27.10–04.12, pi ≈4.8 млрд за 27.10–18.12 (числа растут вместе с
текущей сессией). Расхождение с этими цифрами — повод разбираться, а не «приблизительно верно». Прогон
индекса на реальных данных: первый проход ≈1.2 с (329 МБ pi + 23 МБ Codex), второй ≈20 мс.

## 9. Риски

- Файл растёт во время чтения — закрыто правилом «запоминать `size`/`mtime` до чтения».
- Чужая SQLite (OpenCode) может быть занята — открывать только для чтения, ошибки глотать.
- dsh: конкатенация кадров zstd, штатного декодера может не хватить — исследование, не в первой версии.
- Индексация 329 МБ при первом запуске — размазана пакетами и бюджетом; окно показывает «индексация…».
- Переход «сегодня» на индекс слегка меняет число за счёт полуночных сессий — это исправление, а не
  регрессия.

## 10. Решения, принятые до кода

1. Индекс в SQLite (B), а не пересчёт на лету (A). **Решение: B.**
2. Первая версия — Codex + pi + Copilot; Claude после проверки формата; OpenCode отдельным шагом; Qwen,
   dsh, ZCode — исследование. **Решение: так.**
3. День — локальный календарный день по метке времени события, а не mtime файла. **Решение: да.**
4. Разрез по моделям и по проектам (`cwd` сессии). **Решение: оба, проект лежит в каждом срезе, чтобы
   можно было группировать в разных плоскостях.**
5. Срок хранения агрегатов и судьба строк удалённых файлов. **Решение: 100 дней, строки удалённых файлов
   сохранять до истечения срока.**
6. Где живёт статистика: модальное окно + команда палитры; поповер остаётся для квот и «сегодня».
   **Решение: так.**
7. Стоимость. **Решение: не показывать.**
8. Пилюля pi в статус-баре. **Решение: да, но только для профилей, которые найдены и включены в
   Settings → Harnesses.**

## 11. Что изменилось относительно плана

- Контракт: вместо фиксированных `daily[]` и `byModel[]` — один `rows[]` и `groupBy` измерениями
  `day | source | model | project`; проект переехал с файла на срез (в одном хранилище Copilot лежат сессии
  разных рабочих папок).
- Copilot вошёл в первую версию.
- Срок хранения — 100 дней, а не 400.
- Стоимость не хранится и не показывается.
- Фильтр «найден и включён в настройках» применяется к новым локальным пилюлям; квоты провайдеров
  показываются по-прежнему.
- `usage.get` при первом чтении ждёт первого прохода индекса.
