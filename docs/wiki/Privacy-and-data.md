# Privacy and data

Nest is a local desktop application. It has no accounts, no cloud sync, no telemetry and no analytics.

## What Nest stores

Everything lives in the Electron user data directory:

```text
%APPDATA%\Nest\nest.db
```

The SQLite database keeps:

- the paths and names of the projects you add;
- tasks, branches, worktree paths and workflow stages;
- session metadata and terminal scrollback;
- review comments and application settings;
- database connections — host, port, user, read-only flag and the password encrypted by the OS —
  and the SQL draft of every connection and database pair, encrypted by the OS as well;
- observed quota history samples — provider, window id and label, model scope when exposed, unit, used, remaining, limit, percent remaining, reset time and sampling time — kept for 100 days with no account name or credential.

Panel preferences — collapsed folders in Files, panel widths, sidebar layout — live in local storage inside the same directory. Uninstalling Nest **does not** delete `%APPDATA%\Nest`: delete that folder by hand for a clean start.

## What leaves the machine

Nest itself makes these network requests:

- **Update checks** — to the built-in GitHub Releases feed or the URL you set in Settings, while checks are on. The request carries nothing beyond ordinary HTTP metadata. Turning checks off stops it completely.
- **Git** — `fetch`, `push`, `pull` and other networked git commands contact the remotes configured in your repository. Creating a worktree attempts a fetch before choosing its base.
- **Usage and quota pills** — to the provider endpoints, over HTTPS, with the credentials your installed CLIs already store: the Codex usage endpoint with `~/.codex/auth.json`, GitHub's Copilot endpoint with your `gh` token, Anthropic's OAuth usage endpoint with the Claude CLI token. A request is made only for a provider present on this machine, and only the credential of that provider is sent. The status bar reads them after launch and every five minutes while the window is visible, and on demand; while Nest runs, a background sampler also reads them every five minutes, even with the window hidden, and records successful metered windows locally for the observed quota history.

Nothing else leaves the machine: no telemetry, crash reporting or advertising.

## Agents are separate programs

CLI agents are launched as ordinary processes in a terminal. Nest passes your input to them and shows their output, but it does not proxy or inspect their network traffic. What you send to an agent is handled by that agent and its provider under their own terms.

## Removing your data

1. Quit Nest.
2. Delete `%APPDATA%\Nest`.
3. Optionally delete the worktrees under your worktrees directory; the main checkouts are your own repositories and stay where they are.

The full policy is in [docs/privacy.md](https://github.com/SrgAleRin/Nest/blob/main/docs/privacy.md).

---

## Русский

Nest — локальное настольное приложение. Аккаунтов, облачной синхронизации, телеметрии и аналитики нет.

### Что хранит Nest

Всё лежит в каталоге данных Electron:

```text
%APPDATA%\Nest\nest.db
```

В базе SQLite хранятся:

- пути и имена добавленных проектов;
- задачи, ветки, пути worktree и стадии;
- метаданные сессий и скроллбек терминалов;
- комментарии ревью и настройки приложения;
- подключения к базам — хост, порт, пользователь, флаг read-only и пароль, зашифрованный ОС, —
  а также SQL-черновик каждой пары соединение-база, тоже зашифрованный ОС;
- сэмплы наблюдаемой истории квот — провайдер, id и подпись окна, модель, если провайдер её указал, единица, used, remaining, limit, percent remaining, время сброса и время сэмпла — хранятся 100 дней без имени аккаунта и учётных данных.

Настройки панелей — свёрнутые папки в Files, ширины панелей, раскладка сайдбара — лежат в local storage того же каталога. Удаление Nest **не** удаляет `%APPDATA%\Nest`: для чистого старта удалите каталог руками.

### Что уходит в сеть

Сам Nest делает такие сетевые запросы:

- **Проверки обновлений** — во встроенный фид GitHub Releases или в адрес из настроек, пока проверки включены. Запрос несёт только обычные HTTP-метаданные. Выключение проверок останавливает его полностью.
- **Git** — `fetch`, `push`, `pull` и другие сетевые команды git обращаются к remote, настроенным в вашем репозитории. Создание worktree тоже пытается сделать fetch перед выбором базы.
- **Квоты** — к эндпоинтам провайдеров, по HTTPS, с учётными данными, которые уже хранят установленные CLI: эндпоинт Codex с `~/.codex/auth.json`, эндпоинт Copilot с токеном `gh`, OAuth-эндпоинт Anthropic с токеном Claude CLI. Запрос уходит только для провайдера, который есть на машине, и несёт только его учётные данные. Статус-бар читает квоты после запуска и каждые пять минут, пока окно видимо, а также по требованию; пока запущен Nest, фоновая выборка тоже читает их каждые пять минут, даже при скрытом окне, и записывает успешные измеримые окна локально в наблюдаемую историю квот.

Больше ничего с машины не уходит: ни телеметрии, ни отчётов о падениях, ни рекламы.

### Агенты — отдельные программы

CLI-агенты запускаются обычными процессами в терминале. Nest передаёт им ввод и показывает вывод, но не проксирует и не инспектирует их сетевой трафик. Всё, что вы отправили агенту, обрабатывают он и его провайдер на своих условиях.

### Как удалить данные

1. Выйдите из Nest.
2. Удалите `%APPDATA%\Nest`.
3. При желании удалите worktree в вашем каталоге worktree; main checkout — это ваши репозитории, они остаются на месте.

Полная политика — в [docs/privacy.md](https://github.com/SrgAleRin/Nest/blob/main/docs/privacy.md).
