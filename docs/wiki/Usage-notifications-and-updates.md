# Usage, notifications and updates

Three things keep you informed while agents work in the background: the status bar quota pills, unread badges and system notifications, and the built-in updater.

## Usage pills

The right side of the status bar shows a pill for each provider present on this machine — Codex, GitHub Copilot and Claude. A pill carries the remaining quota of the main window (for example `100%`) and a colour tone; clicking it opens a popover with the windows and reset times.

- The quota is read from the credentials your CLIs already store locally, over HTTPS and only for the provider being asked. Nest never asks for a separate login.
- For Codex with a reseller provider (Tokenator, KodikRouter), the pill asks that provider's billing endpoint with the key already in your environment.
- Quotas refresh at launch, every five minutes while the window is visible, and on demand from the popover.
- A provider that is not installed has no pill. Nothing is uploaded; see [Privacy and data](./Privacy-and-data.md).

## Unread badges and notifications

- An agent session that finishes writing while its tab is not focused becomes **unread**: the card gets an unread dot, the tab a badge, and the attention bar at the bottom of the sidebar lists every unread session with **Next →**.
- The **Attention** quick filter narrows the sidebar to sessions that need a look (unread or failed).
- A system toast appears when a background session exits or fails; clicking it brings Nest to the front.
- Closing the window does not stop the work: Nest hides in the tray and the terminals keep running. **Quit Nest** in the tray menu exits for real; live sessions then resume through harness resume on the next start.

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
- Для Codex с провайдером-реселлером (Tokenator, KodikRouter) пилюля обращается к биллинг-эндпоинту провайдера с ключом из вашего окружения.
- Квоты обновляются при запуске, каждые пять минут, пока окно видимо, и по требованию из поповера.
- У неустановленного провайдера пилюли нет. Ничего не загружается; см. [Приватность и данные](./Privacy-and-data.md).

### Непрочитанное и уведомления

- Сессия агента, которая писала, пока её вкладка была не в фокусе, становится **непрочитанной**: точка на карточке, бейдж на вкладке и полоса внимания внизу бо
