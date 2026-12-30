# Nest Wiki

Nest is the desktop workspace for CLI agents: a real terminal, an isolated git worktree for every task, and the diff, comments and branch tools around them. This wiki shows what the app does and how to use it, screen by screen, with screenshots of the shipped build (v0.27.0).

![The Nest workspace](./images/01-workspace.png)

## Start here

| Page                                                                     | What is in it                                                                                |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| [Installation and first run](./Installation-and-first-run.md)            | Install on Windows, add a repository and start the first agent.                              |
| [Workspaces and tasks](./Workspaces-and-tasks.md)                        | Projects, main checkout, worktree tasks, cards, stages and archiving.                        |
| [Agents and terminals](./Agents-and-terminals.md)                        | Sessions, tabs, the start screen, resume and saved conversations.                            |
| [Diff and comments](./Diff-and-comments.md)                              | The centre diff, line and file notes, sending notes to an agent and Ask Agent.               |
| [Source Control](./Source-Control.md)                                    | Stage, commit, push, discard and undo, and the branch operations.                            |
| [Branches, graph and files](./Branches-graph-and-files.md)               | The Branches subview, Branch Diff and Compare, the Git graph, and file previews with blame.  |
| [Conflicts](./Conflicts.md)                                              | Resolving a conflict in the centre or delegating it to an agent.                             |
| [Database](./Database.md)                                                | SQL against PostgreSQL, MySQL and SQL Server: paged results, schema browse, background runs. |
| [Command palette and keyboard](./Command-palette-and-keyboard.md)        | Every shortcut and the palette commands.                                                     |
| [Settings](./Settings.md)                                                | Appearance, terminal, diff, harnesses, workspace and extensions.                             |
| [System Monitor](./System-Monitor.md)                                    | The built-in plugin: Resources panel, CPU, memory, disk, processes, Nest footprint.          |
| [Usage, notifications and updates](./Usage-notifications-and-updates.md) | Status bar pills, unread badges, toasts and auto-updates.                                    |
| [Privacy and data](./Privacy-and-data.md)                                | What is stored locally, and what leaves the machine.                                         |

## How to read this wiki

- Each page starts with the feature in one sentence, then walks through the interface with a screenshot and the exact steps to try it.
- UI labels are written exactly as the app prints them: **New task**, `Ctrl+Shift+P`, `Branch Diff`, `nest/<name>`.
- Screenshots come from a demo repository (`acme-shop`) with the same dark theme, density and fonts a fresh install uses.
- Commands and keyboard names are for Windows, where Nest ships first.

## The model in one picture

```text
Project (a git repository)
├── Main checkout          the repository itself, shared, marked "main"
│   └── Session            a running CLI agent in a PTY
└── Task (worktree + nest/<slug> branch)
    ├── Session            one agent
    └── Session            another agent on the same task
```

A **project** is a registered git repository. A **task** is a separate worktree and branch, so an agent working on it cannot touch your main checkout. A **session** is a CLI process (`claude`, `codex`, `dsh`, `opencode`, `pi`, `copilot`, `zcode`, `qwen` or a plain shell) running in a real terminal tab. A **comment** is a local note on a line, a range or a whole file in the diff.

## Regenerating the screenshots

The screenshots are not mockups: `apps/desktop/e2e/wiki-shots.spec.ts` builds a demo repository and drives the real Electron app through every scenario on these pages. To refresh them after a UI change:

```powershell
pnpm build
$env:NEST_WIKI_SHOT_DIR = "docs/wiki/images"
$env:NEST_WIKI_SHOT_ROOT = "D:/nest-demo"   # short path: it ends up in the images
pnpm --filter @nest/desktop exec playwright test e2e/wiki-shots.spec.ts
```

The spec skips itself unless both variables are set, so a normal `pnpm test:e2e` run never touches the wiki images.

---

## Русский

Nest — настольное приложение для параллельной работы с CLI-агентами: настоящий терминал, изолированный git worktree для каждой задачи и diff, комментарии и ветки вокруг них. Эта wiki показывает, что умеет приложение и как им пользоваться, экран за экраном, со скриншотами текущей сборки (v0.27.0).

![Рабочее окно Nest](./images/01-workspace.png)

### С чего начать

| Страница                                                                | Что внутри                                                                         |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [Установка и первый запуск](./Installation-and-first-run.md)            | Установка на Windows, добавление репозитория и запуск первого агента.              |
| [Воркспейсы и задачи](./Workspaces-and-tasks.md)                        | Проекты, main checkout, задачи в worktree, карточки, стадии и архивирование.       |
| [Агенты и терминалы](./Agents-and-terminals.md)                         | Сессии, вкладки, стартовый экран, resume и сохранённые диалоги.                    |
| [Diff и комментарии](./Diff-and-comments.md)                            | Diff в центре, заметки к строкам и файлам, отправка агенту и Ask Agent.            |
| [Source Control](./Source-Control.md)                                   | Stage, commit, push, discard и undo, операции с ветками.                           |
| [Ветки, граф и файлы](./Branches-graph-and-files.md)                    | Вкладка Branches, Branch Diff и Compare, Git graph и просмотр файлов с blame.      |
| [Конфликты](./Conflicts.md)                                             | Разрешение конфликтов в центре или через агента.                                   |
| [База данных](./Database.md)                                            | SQL к PostgreSQL, MySQL и SQL Server: страницы результата, схема, фоновые запросы. |
| [Command palette и клавиатура](./Command-palette-and-keyboard.md)       | Все сочетания клавиш и команды палитры.                                            |
| [Настройки](./Settings.md)                                              | Внешний вид, терминал, diff, агенты, workspace и расширения.                       |
| [System Monitor](./System-Monitor.md)                                   | Встроенный плагин: панель Resources, CPU, память, диск, процессы и расход Nest.    |
| [Квоты, уведомления и обновления](./Usage-notifications-and-updates.md) | Квоты в статус-баре, непрочитанные бейджи, тосты и автообновление.                 |
| [Приватность и данные](./Privacy-and-data.md)                           | Что хранится локально и что уходит в сеть.                                         |

### Как читать эту wiki

- Каждая страница начинается с одной фразы о возможностях, затем — интерфейс со скриншотом и точные шаги.
- Подписи интерфейса написаны ровно так, как их печатает приложение: **New task**, `Ctrl+Shift+P`, `Branch Diff`, `nest/<name>`.
- Скриншоты сделаны с демо-репозитория `acme-shop` в той же тёмной теме, плотности и шрифтах, что и после чистой установки.
- Команды и клавиши — для Windows, где Nest выходит в первую очередь.

### Модель в одной картинке

```text
Проект (git-репозиторий)
├── Main checkout          сам репозиторий, общий, помечен "main"
│   └── Сессия             запущенный CLI-агент в PTY
└── Задача (worktree + ветка nest/<slug>)
    ├── Сессия             один агент
    └── Сессия             другой агент в той же задаче
```

**Проект** — зарегистрированный git-репозиторий. **Задача** — отдельный worktree и ветка, поэтому агент в ней не трогает ваш main checkout. **Сессия** — процесс CLI (`claude`, `codex`, `dsh`, `opencode`, `pi`, `copilot`, `zcode`, `qwen` или обычный shell) в настоящей вкладке терминала. **Комментарий** — локальная заметка к строке, диапазону или файлу в diff.

### Как перегенерировать скриншоты

Скриншоты — не макеты: `apps/desktop/e2e/wiki-shots.spec.ts` собирает демо-репозиторий и проводит настоящее приложение Electron через все сценарии этой wiki. Обновить их после изменения интерфейса:

```powershell
pnpm build
$env:NEST_WIKI_SHOT_DIR = "docs/wiki/images"
$env:NEST_WIKI_SHOT_ROOT = "D:/nest-demo"   # короткий путь: он попадает в картинки
pnpm --filter @nest/desktop exec playwright test e2e/wiki-shots.spec.ts
```

Без этих переменных спецификация пропускает себя, поэтому обычный `pnpm test:e2e` картинки не трогает.
