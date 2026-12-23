# Usage, notifications and updates

Three things keep you informed while agents work in the background: the status bar quota pills, unread badges and system notifications, and the built-in updater.

## Usage pills

The right side of the status bar shows a pill for each provider present on this machine — Codex, GitHub Copilot and Claude. A pill carries the remaining quota of the main window (for example `100%`) and a colour tone; clicking it opens a popover with the windows and reset times.

- The quota is read from the credentials your CLIs already store locally, over HTTPS and only for the provider being asked. Nest never asks for a separate login.
- For Codex with a reseller provider (Tokenator, KodikRouter), the pill asks that provider's billing endpoint with the key already in your environment; Enterprise and Business accounts get a `Monthly` window instead of the rolling ones, and an account whose quota the HTTP endpoint does not expose is asked through the installed Codex CLI itself.
- The Copilot pill is host-aware: a GitHub Enterprise host asks its own endpoint with `GH_ENTERPRISE_TOKEN`, or falls back to `gh api`, and a cached reading that belongs to another account is ignored instead of shown under the wrong name.
- The Claude pill reads Anthropic's OAuth usage endpoint with the credentials the Claude CLI already stored; an expired token says so instead of showing a stale percentage.
- Quotas refresh at launch, every five minutes while Nest runs (also while the window is hidden, where a background sampler records quota history), and on demand from the popover.
- A provider that is not installed has no pill. Nothing is uploaded; see [Privacy and data](./Privacy-and-data.md).
- Separate from the quota pills, **System Monitor** adds a `CPU … · RAM …` pill once you install it from **Settings → Extensions → Included with Nest**; see [System Monitor](./System-Monitor.md).
- An agent without a quota provider still gets a pill with today's local token total (for example `pi 35.6M tok`) while **Settings → Harnesses** shows it as found and enabled; its card has no quota windows.
- The Today line of a card shows the split: `in`, `out`, `cache` (cached reads plus writes) and the session count.
- **Statistics** in the popover footer, or the `Usage statistics` command in the command palette, opens a dialog for Today, the last 7, 30, 60 or 90 days, this month or last month: In / Out / Cache / Total against the previous period, a per-day chart and a source filter. **By day** expands each day into its day + source + model rows under a model selector; **By model** follows, and the collapsed **Advanced → By project** block is loaded only when opened. **Copy CSV**, **Copy model CSV** and **Copy quota CSV** export the views.
- **Quota spent** shows observed quota consumption per provider window from the local samples, never mixing units: current remaining values, per-series coverage (`samples`, `partial`), a **Quota by day** table, a warning that history starts with this feature and covers only while Nest runs, and approximate (`≈`) spend when an interval was skipped, changed basis or crossed a reset. Nest samples successful metered quota windows every five minutes while it runs, even with the window hidden, keeps them for 100 days without account or credential data, and cannot backfill earlier history; rolling windows may undercount.
- Nest keeps a local index of token usage for 100 days, built from the session files your CLIs already write (Codex rollouts, pi sessions, the Copilot CLI store); nothing is uploaded, see [Privacy and data](./Privacy-and-data.md).

## Unread badges and notifications

- An agent session that finishes writing while its tab is not focused becomes **unread**: the card gets an unread dot, the tab a badge, and the attention bar at the bottom of the sidebar lists every unread session with **Next →**.
- The **Attention** quick filter narrows the sidebar to sessions that need a look (unread or failed).
- A system toast appears when a background session exits or fails; clicking it brings Nest to the front. A session that moves to `needs_input` or to `ready` (the harness reported a completed turn that lasted at least 3 seconds) raises a toast only when you are not looking at Nest, so a visible window is not interrupted. A `ready` session settles to `idle` after you view that exact session for 2 seconds in a focused, visible window; an unseen `ready` has no timeout and `needs_input` is never acknowledged.
- Closing the window quits Nest and ends the terminals; live sessions then resume through harness resume on the next start.

## Updates

Nest checks for updates in packaged builds only, 20 seconds after launch and then every six hours, while the switch in **Settings → Updates & About** is on.

- The built-in feed is `https://github.com/SrgAleRin/Nest/releases/latest/download/`. **Update feed URL** replaces it with your own static directory that holds `latest.yml`; a public feed must be HTTPS.
- A downloaded update shows an **Update ready** badge in the status bar and `Install Nest <version> and restart` in the command palette.
- **Install and restart** runs the silent installer. The installer shows no progress of its own, so Nest covers the window with an installing indicator; the window closes by itself and Nest starts again, resuming live sessions.
- Turning automatic checks off cancels a check or download in flight and drops the downloaded installer. **Check now** triggers a manual check while the switch is on.
- **About** lists the current version and the paths Nest uses: user data, the database and the worktrees root.

Development builds (`pnpm dev`) never check for updates.

Next: [Privacy and data](./Privacy-and-data.md).

---

## Русский

Три вещи держат вас в курсе, пока агенты работают в фоне: квоты в статус-баре, непрочитанные бейджи и системные уведомления, и встроенный апдейтер.

### Квоты в статус-баре

Справа в статус-баре — пилюля для каждого провайдера, который есть на этой машине: Codex, GitHub Copilot и Claude. Пилюля показывает остаток квоты основного окна (например `100%`) и цветовой тон; клик открывает поповер с окнами и временем сброса.

- Квота читается из учётных данных, которые CLI уже хранят локально, по HTTPS и только для того провайдера, о котором спрашивают. Отдельный логин Nest не просит.
- Для Codex с провайдером-реселлером (Tokenator, KodikRouter) пилюля обращается к биллинг-эндпоинту провайдера с ключом из вашего окружения; Enterprise- и Business-аккаунты получают окно `Monthly` вместо скользящих, а аккаунт, чью квоту HTTP-эндпоинт не отдаёт, опрашивается через установленный Codex CLI.
- Пилюля Copilot учитывает хост: GitHub Enterprise спрашивает свой эндпоинт с `GH_ENTERPRISE_TOKEN` или откатывается к `gh api`, а закэшированный ответ другого аккаунта игнорируется вместо показа под чужим именем.
- Пилюля Claude читает OAuth-эндпоинт Anthropic с учётными данными, которые уже сохранил Claude CLI; просроченный токен так и говорит вместо показа старого процента.
- Квоты обновляются при запуске, каждые пять минут, пока запущен Nest (в том числе при скрытом окне — там фоновая выборка пишет историю квот), и по требованию из поповера.
- У неустановленного провайдера пилюли нет. Ничего не загружается; см. [Приватность и данные](./Privacy-and-data.md).
- Отдельно от квот **System Monitor** добавляет пилюлю `CPU … · RAM …`, как только вы установите его из **Settings → Extensions → Included with Nest**; см. [System Monitor](./System-Monitor.md).
- Агент без квоты провайдера всё равно получает пилюлю с локальным расходом токенов за сегодня (например `pi 35.6M tok`), пока в **Settings → Harnesses** он найден и включён; в его карточке нет окон квоты.
- Строка Today в карточке показывает разбивку: `in`, `out`, `cache` (чтение и запись кэша) и число сессий.
- **Statistics** в подвале поповера или команда `Usage statistics` в палитре открывает окно за сегодня (Today), последние 7, 30, 60 или 90 дней, этот или прошлый месяц: In / Out / Cache / Total в сравнении с предыдущим периодом, график по дням и фильтр по источнику. **By day** раскрывает каждый день в строки day + source + model с выбором модели; ниже идёт **By model**, а свёрнутый блок **Advanced → By project** загружается только при открытии. **Copy CSV**, **Copy model CSV** и **Copy quota CSV** экспортируют представления.
- **Quota spent** показывает наблюдаемый расход квоты по окнам провайдеров из локальных сэмплов, не смешивая единицы: текущие остатки, покрытие по серии (`samples`, `partial`), таблицу **Quota by day**, предупреждение, что история начинается с этой версии и пишется только пока запущен Nest, и приблизительный расход (`≈`), когда интервал был пропущен, сменилась база расчёта или прошёл сброс. Nest снимает успешные измеримые окна квот каждые пять минут, пока запущен, даже при скрытом окне, хранит их 100 дней без данных аккаунта и учётных данных и не умеет восстановить историю задним числом; скользящие окна могут быть занижены.
- Nest хранит локальный индекс расхода токенов 100 дней; он строится из файлов сессий, которые уже пишут ваши CLI (роллауты Codex, сессии pi, хранилище Copilot CLI); ничего не загружается, см. [Приватность и данные](./Privacy-and-data.md).

### Непрочитанное и уведомления

- Сессия агента, которая писала, пока её вкладка была не в фокусе, становится **непрочитанной**: точка на карточке, бейдж на вкладке и полоса внимания внизу боковой панели перечисляет все непрочитанные сессии с кнопкой **Next →**.
- Быстрый фильтр **Attention** сужает боковую панель до сессий, которым нужен взгляд (непрочитанные или упавшие).
- Системный тост появляется, когда фоновая сессия завершилась или упала; клик выводит Nest вперёд. Сессия, перешедшая в `needs_input` или в `ready` (харнес сообщил о завершённом ходе длительностью не меньше 3 секунд), поднимает тост только когда вы не смотрите на Nest, чтобы не прерывать видимое окно. Сессия в `ready` переходит в `idle`, когда вы смотрите на эту самую сессию 2 секунды в сфокусированном видимом окне; неоткрытый `ready` не имеет таймаута, а `needs_input` никогда не подтверждается.
- Закрытие окна завершает Nest и терминалы; живые сессии затем поднимаются через resume при следующем запуске.

### Обновления

Nest проверяет обновления только в packaged-сборках: через 20 секунд после запуска и затем каждые шесть часов, пока включён переключатель в **Settings → Updates & About**.

- Встроенный фид — `https://github.com/SrgAleRin/Nest/releases/latest/download/`. **Update feed URL** заменяет его вашим статическим каталогом с `latest.yml`; публичный фид должен быть HTTPS.
- Скачанное обновление показывает бейдж **Update ready** в статус-баре и команду `Install Nest <version> and restart` в палитре.
- **Install and restart** запускает тихий установщик. Своего прогресса у него нет, поэтому Nest накрывает окно индикатором установки; окно закрывается само, и Nest стартует снова вместе с resume живых сессий.
- Выключение автоматических проверок отменяет текущую проверку или загрузку и выбрасывает скачанный установщик. **Check now** запускает ручную проверку, пока переключатель включён.
- **About** показывает текущую версию и пути Nest: userData, база, корень worktree.

Сборки для разработки (`pnpm dev`) обновления не проверяют.

Дальше: [Приватность и данные](./Privacy-and-data.md).
