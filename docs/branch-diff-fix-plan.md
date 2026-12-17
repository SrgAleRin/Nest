> Internal document. Russian is fine here; see [docs/language-policy.md](language-policy.md).

Статус: этапы 1–3 реализованы, проверки пройдены (`typecheck`, `lint`, `test`, `check:language`, e2e
`branch-diff`). Числа ниже сняты профилирующим прогоном на клоне этого репозитория (Windows, тёплый
кэш, ~20–25 мс на один процесс `git`).

# Branch Diff: неверная база и медленная работа — план починки

## 1. Симптомы

1. В репозитории `nest` при зачекаутенном `main` вкладка **Branch Diff** считает базой `feat/branch-diff`
   (`source: topology`), хотя `main` — ствол и сравнивать его надо с `origin/main`.
2. Вкладка открывается около половины секунды и на каждом тике watcher'а поднимает ~24 процесса `git`
   (~410 мс), даже когда она скрыта другой вкладкой.

## 2. Диагностика

### 2.1. Почему базой становится фичебранч

Факты репозитория на момент проверки:

| ref                                  | tip       | отношение к `main`                         |
| ------------------------------------ | --------- | ------------------------------------------ |
| `main`, `origin/main`, `origin/HEAD` | `5b9a226` | HEAD                                       |
| `feat/branch-diff`                   | `241dfdd` | предок `main`, **на цепочке first-parent** |
| `feat/diff-file-notes-undo`          | `bb6b510` | предок `main`, влит через merge-коммит     |
| `SrgAleRin/w2-paste-submit`          | `5ea4a59` | разошёлся, общий предок `4cd57c9`          |

`resolveBranchOrigin` (`packages/core/src/git/branch-origin.ts`) идёт по шагам:

1. `task.baseRef` — у задачи `checkout` он `NULL`, шаг пропускается.
2. Reflog ветки: у `main` самая старая запись — `commit (initial): Initial commit`, шаблон
   `branch: Created from (.+)` не подходит.
3. Upstream: `origin/main` отбрасывается как собственное зеркало (`selfMirror`, строка 56).
4. Топология. Кандидаты — все локальные и remote-ветки, кроме `main` (сама ветка),
   `origin/main` (`selfMirror`) и веток с тем же tip, что HEAD. Остаются три. Для каждой
   считается `merge-base` и `rev-list --count <mb>..HEAD`:

   | кандидат                    | merge-base | distance | судьба                                        |
   | --------------------------- | ---------- | -------- | --------------------------------------------- |
   | `feat/branch-diff`          | `241dfdd`  | 28       | tip на first-parent → не side-merged → победа |
   | `feat/diff-file-notes-undo` | `bb6b510`  | 83       | tip не на first-parent → отброшен             |
   | `SrgAleRin/w2-paste-submit` | `4cd57c9`  | 211      | разошёлся, далеко                             |

   Побеждает ближайший — `feat/branch-diff`. Это подтверждено запуском функции:
   `{ base: 'feat/branch-diff', source: 'topology' }`.

Корень проблемы — правило «tip кандидата лежит на цепочке first-parent ⇒ это база» (строки 262–270).
Оно отличает влитый сбоку фичебранч от базы только для merge-коммитов. Ветка, влитая линейно
(fast-forward, rebase, squash-merge с сохранением линейности), на first-parent лежит и выглядит базой.
У ствола нет ветки, от которой он ответвился, поэтому для него шаг топологии вообще не имеет смысла.

Тот же дефект виден и на других ветках репозитория:

| ветка                       | база сейчас                   | база по смыслу |
| --------------------------- | ----------------------------- | -------------- |
| `main`                      | `feat/branch-diff` (topology) | `origin/main`  |
| `feat/branch-diff`          | `SrgAleRin/w2-paste-submit`   | `origin/main`  |
| `feat/diff-file-notes-undo` | `SrgAleRin/w2-paste-submit`   | `origin/main`  |

`project.defaultBaseRef` (`origin/main`) и `origin/HEAD` в выборе участвуют только как подсказка для
тай-брейка (`preferenceIndex`, строка 62) и для ветки `main` в кандидаты не попадают.

Побочный дефект: `branch-origin.ts` и `readBranchesContext` (`packages/core/src/git/base.ts`, строка 89)
читают `%(refname:short)`. Для `refs/remotes/origin/HEAD` git 2.55 печатает короткое имя `origin`, а фильтр
`name.endsWith('/HEAD')` его не ловит. В `base.ts` это имя попадает в список remote-веток и может стать
кандидатом базы в `branchesNotMatchingBase`.

### 2.2. Почему медленно

Замеры (число процессов `git` / время):

| вызов                                                | процессов | время  |
| ---------------------------------------------------- | --------- | ------ |
| `git.branches` (холодный)                            | 21        | 231 мс |
| `git.branchDiffSummary`                              | 16        | 320 мс |
| `git.branchDiffSummary` с явной базой `origin/main`  | 15        | 265 мс |
| тик панели: `git.branches` + `git.branchDiffSummary` | 24        | 410 мс |
| `git.branchDiffFile` (один файл)                     | 5         | 97 мс  |

Источники лишней работы:

1. **Дублирование контекста.** `branchDiffSummary` (`packages/core/src/services/git.ts`, строка 1033)
   вызывает `this.branches(taskId)` — 8 процессов и ~120 мс последовательно, хотя панель только что
   вызвала `git.branches` сама. Внутри `branches()` контекст читается пятью процессами
   (`for-each-ref`, `remote -v`, `symbolic-ref`, `rev-parse`, `origin/HEAD` ×2), затем
   `resolveBranchOrigin` читает его ещё раз (`rev-parse` + `for-each-ref`).
2. **Разрешение базы.** На промахе кэша — до 24 `merge-base`, `rev-list --first-parent --max-count=1000`
   и `rev-list --count` на каждую вилку; на попадании всё равно два процесса до проверки кэша.
3. **Неверная база раздувает дифф.** С `feat/branch-diff` — 28 коммитов и 177 файлов; с `origin/main` — 0.
4. **Тяжёлая тройка.** `status`, `diff --numstat`, `diff --name-status` идут параллельно, но каждая
   занимает 100–145 мс даже при пустом диффе и повторяется на каждом тике.
5. **Скрытая панель продолжает работать.** Слой `branch-diff` остаётся смонтированным
   (`CenterPane.tsx`, строки 587–612, класс `is-hidden`) и перезапрашивает `git.branches`,
   `git.branchDiffSummary` и `git.branchDiffFile` на каждый `git:changed` (debounce 350 мс,
   `apps/desktop/src/main/watcher.ts`).
6. **`readBaseRemoteStatus`** (строка 2428) для локальной базы с зеркалом тратит ещё два процесса
   (`rev-parse` + `rev-list --left-right --count`).
7. **`branchDiffFile`** — пять последовательных процессов, из которых `merge-base`, `diff --name-status`
   и `git show` независимы.

## 3. План

### Что сделано

- **База.** Правило ствола и правило «ветка уже в стволе» в `resolveBranchOrigin`; чтение ref'ов одним
  `for-each-ref` с полными именами (`readBranchOriginRefs`); `base.ts` переведён на этот читатель.
  На `nest`: `main`, `feat/branch-diff`, `feat/diff-file-notes-undo` → `origin/main`.
- **Скорость в core.** `branchDiffSummary` и `resolveDiffBase` читают контекст один раз и передают его
  в `resolveBranchOrigin`; `readBaseRemoteStatus` не переспрашивает ref, который есть в свежем списке;
  `branchDiffFile` читает независимые стороны параллельно. Сводка: 16 → 7 процессов (320 → ~170 мс),
  `git.branches`: 21 → 7 (231 → 83 мс).
- **Renderer.** Панель не запрашивает git, пока слой скрыт; список веток читается только при открытии
  пикера базы. Тик панели: 24 → 7 процессов.
- **Отклонения от плана.** Пункт 2 заменён правилом «ветка уже в стволе» (вариант с дистанцией был
  бы пустым: ствол и так выигрывает у более далёких кандидатов, а для влитой ветки он в кандидаты не
  попадает вовсе). Пункт 8 (один `diff --raw --numstat` вместо двух) не делался.

### Этап 1. База (только `packages/core`, без новых RPC)

1. **Правило ствола** в `resolveBranchOrigin` — сразу после `task.baseRef`, до reflog и upstream.
   Ветка считается стволом, если её имя совпадает с именем ветки `origin/HEAD`; при отсутствии
   `origin/HEAD` — с `projectBaseRef` (с удалённым префиксом известного remote); при отсутствии обоих —
   с `main`/`master`. База ствола: его upstream, если он есть среди известных веток; иначе
   `<remote>/<branch>`; иначе сама ветка. `source: 'default'`.
   Правило снимает `selfMirror` для ствола: `origin/main` для `main` — не «собственное зеркало
   запушенной ветки», а единственный осмысленный собеседник.
2. **Ствол в топологии.** Если ствол (`origin/HEAD` → `projectBaseRef` → `main`/`master`) сам является
   кандидатом, отбрасываются все кандидаты с `distance` строго больше, чем у ствола. Новых процессов
   не нужно: `distance` уже посчитан. Правило не ломает существующие кейсы
   (`picks the closest fork point`, `side-merge`, `side-rule`, `tie-break`, `not-checked-out`),
   потому что там более близкий кандидат ответвился позже ствола.
3. **Полные имена ref'ов.** В `branch-origin.ts` и `base.ts` читать `%(refname)` вместо
   `%(refname:short)`, чтобы `origin/HEAD` не попадал в списки веток под именем `origin`.
4. **Тесты** (`packages/core/src/git/branch-origin.test.ts`): ствол с `origin/HEAD` → `origin/main`
   (`default`); ствол без remote → сама ветка; ствол с нестандартным upstream; влитый линейно
   фичебранч не выигрывает у ствола; `origin/HEAD` не попадает в кандидаты.
5. **`docs/architecture.md`**, строка 979: дописать правило ствола и правило п. 2.

### Этап 2. Скорость в core

6. **Один лёгкий контекст вместо `this.branches()` в `branchDiffSummary`.** Общий
   `readBranchContext(cwd)`: один `for-each-ref` с полными именами, `%(objectname)`, `%(upstream:short)`,
   `%(HEAD)`, `%(symref)`, `%(committerdate:unix)`. Из него берутся текущая ветка, её tip (заодно
   признак unborn), списки веток, upstream и `origin/HEAD` — без `remote -v`, `symbolic-ref`,
   `rev-parse` и отдельного чтения `origin/HEAD`. Ожидаемо: 16 → ~7 процессов на сводку.
   `resolveBranchOrigin` получает готовую таблицу ref'ов на вход и не читает её повторно.
7. **Кэш разрешения базы.** `headSha` брать из таблицы ref'ов (для локальной ветки), reflog читать
   только на промахе, для ствола и `task.baseRef` граф не трогать вовсе.
8. **Один дифф вместо двух** — `git diff --raw -z --numstat -z -M --no-color <mergeBase>` (проверено:
   git печатает raw-записи, затем numstat). Нужен парсер raw-вывода; выигрыш — один процесс из трёх
   тяжёлых, делать после п. 6.
9. **`branchDiffFile`**: `merge-base`, `diff --name-status` и `git show` запускать параллельно;
   `hasHead` и `assertRevision` для базы не нужны, если сводка уже её проверила.

### Этап 3. Renderer

10. **Не работать, пока вкладка скрыта.** Передать в `BranchDiffPanel` признак активного слоя и
    пропускать эффекты `git.branches`, `git.branchDiffSummary`, `git.branchDiffFile`, пока он не
    активен; при активации эффекты перезапускаются сами.
11. **Список веток — по требованию.** `git.branches` нужен только пикеру базы: грузить при открытии
    пикера и при ручном обновлении, а не на каждый тик.

### Этап 4. Проверка

- `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm check:language`.
- e2e: `apps/desktop/e2e/right-panel.spec.ts`, `branches-and-copy.spec.ts`.
- Ручной прогон на `nest`: `main` → база `origin/main`; `feat/branch-diff` → `origin/main`;
  число процессов на тик по логу профилировщика.

## 4. Открытые вопросы

1. **База ствола.** Решено: remote-зеркало (`origin/main`); без зеркала — сама ветка.
2. **Base-режим `DiffPanel`.** Решено: `resolveDiffBase` на стволе с зеркалом сравнивает с зеркалом
   (не запушенные коммиты видны наравне с незакоммиченными); `HEAD` остаётся только когда база совпала
   с текущей веткой.
3. **Пропуск тиков без изменений.** Идея «сначала дешёвый fingerprint (`status` + HEAD + tip базы),
   потом тяжёлые диффы» требует надёжного хеша рабочей копии; с `--no-optional-locks` поле `mW`
   в porcelain v2 может быть нулевым. Не делалось, вынесено в отдельное исследование.

## 5. Что не входит

- Сетевые операции (`fetch`) и изменение RPC-контракта.
- Переписывание `resolveBranchOrigin` целиком: правила топологии для не-стволовых веток остаются.
