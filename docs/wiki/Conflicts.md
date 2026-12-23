# Conflicts

When a merge, rebase or cherry-pick stops with conflicts, Nest collects the conflicted files in the **Source Control** panel and offers two ways to resolve them: edit the conflict blocks in the centre, or hand the file to an agent.

## Find the conflicts

Conflicted paths appear in a **Conflicts** group at the top of the change list. Clicking a conflicted path opens it in the **Resolve Conflict** tool tab in the centre. If the conflict came from a sequence started in Nest, a banner above the list names the operation and what is still blocking it:

- The banner lists the conflicted paths; clicking one opens it in the conflict editor. **Stage resolved** appears when some paths have no markers left, and **Resolve all with Agent** delegates every conflicted file to an agent session.
- **Continue** finishes a merge or rebase once no conflicted path remains and every conflict has been staged; **Abort** cancels the sequence.
- A conflict in a file opened from the panel replaces the normal diff with the **Resolve Conflict** tool tab.

## Resolve in the centre

The conflict editor shows the result in a code editor with syntax highlighting, line numbers, active-line highlighting and search:

- conflict markers sit on a muted background, while the Current side is green, Base amber and Incoming blue; the selected block's sides are also previewed as a Current-to-Incoming diff;
- each block shows a widget above its opening marker with `Accept Current`, `Accept Incoming`, `Accept Both (Current then Incoming)`, `Accept Both (Incoming then Current)` and a checkbox that selects the block for `Ask Agent to Resolve Selection`; a block with ambiguous markers is disabled in the widget and has to be edited by hand;
- the rail lists the blocks with their line ranges and a few lines of context; clicking a rail item, **Previous** / **Next**, or `F7` / `Shift+F7` moves the cursor to that block and wraps around the list; the strip beside the editor marks where the blocks are in the file and jumps to a block when clicked;
- the counter in the header (`Conflict n of N`) follows the cursor, and the **Changes in result** comparison shows the draft against Current, Incoming or Base;
- `Save Result` writes the file and keeps the path in Conflicts, `Mark Resolved` stages it, and `Save & Mark Resolved` saves and stages a resolved dirty draft in one action; `Ctrl+S` saves and `Ctrl+Z` undoes one step inside the editor;
- a file whose conflict markers are gone but which is still unmerged shows `resolved · not staged` with a `Stage` action in Source Control; the Conflicts group offers `Stage resolved (N)` and the banner offers `Stage resolved`, while `Continue` still refuses until the path is staged. Stray marker lines are reported under `Stray conflict markers remain` with their line numbers;
- the header, next to the operation badge, shows the encoding of the working file (exact for UTF-8, a guess marked `(likely)` for legacy single-byte text, `Unknown (not UTF-8)` when nothing fits), and a file that is not UTF-8 cannot be edited here.

Saving a file that was changed on disk since it was opened is refused with a message instead of overwriting the newer text; the editor offers to reload.

## Delegate to an agent

The **Ask Agent to Resolve Selection** button in the conflict panel sends the blocks ticked in the widgets, **Ask Agent to Resolve File** sends the whole file's path, and **Resolve all with Agent** in the banner or the Conflicts group header sends every conflicted file. Each opens a dialog that shows exactly which conflict blocks will be sent, to which session, and the instruction text.

- Choose a running session of the task or start a new one right from the dialog.
- The agent receives the file path, the conflicted blocks and the instruction to edit the files on disk.
- After sending, the dialog closes and a toast offers **Open** to jump to the session; the panel keeps listing the file until the conflict markers are gone and the file is staged.

A delegated file is still yours to review: nothing is committed or staged for you.

Next: [Command palette and keyboard](./Command-palette-and-keyboard.md).

---

## Русский

Когда merge, rebase или cherry-pick останавливается на конфликтах, Nest собирает конфликтные файлы в панели **Source Control** и даёт два способа их разрешить: править блоки конфликта в центре или отдать файл агенту.

### Найти конфликты

Конфликтные файлы появляются группой **Conflicts** вверху списка изменений. Щелчок по конфликтному файлу открывает его во вкладке **Resolve Conflict** в центре. Если конфликт пришёл от последовательности, начатой в Nest, баннер над списком называет операцию и то, что её блокирует:

- Баннер перечисляет конфликтные пути; щелчок по пути открывает его в редакторе конфликта. Когда у части файлов маркеров не осталось, появляется **Stage resolved**, а **Resolve all with Agent** отдаёт агенту все конфликтные файлы.
- **Continue** завершает merge или rebase, когда конфликтных путей не осталось и все конфликты застейджены; **Abort** отменяет последовательность.
- Конфликт в файле, открытом из панели, заменяет обычный diff инструментом **Resolve Conflict**.

### Разрешение в центре

Редактор конфликта показывает результат в редакторе кода с подсветкой синтаксиса, номерами строк, подсветкой активной строки и поиском:

- маркеры конфликта на приглушённом фоне, сторона Current зелёная, Base янтарная, Incoming синяя; стороны выбранного блока дополнительно показаны как diff Current → Incoming;
- у каждого блока над открывающим маркером есть виджет с кнопками `Accept Current`, `Accept Incoming`, `Accept Both (Current then Incoming)`, `Accept Both (Incoming then Current)` и флажком, который выбирает блок для `Ask Agent to Resolve Selection`; блок с неоднозначными маркерами недоступен в виджете и правится вручную;
- рейка перечисляет блоки с диапазонами строк и несколькими строками контекста; щелчок по элементу рейки, **Previous** / **Next** или `F7` / `Shift+F7` переводит курсор к блоку и зацикливает список; полоса рядом с редактором отмечает, где блоки находятся в файле, и переходит к блоку по щелчку;
- счётчик в заголовке (`Conflict n of N`) следует за курсором, а сравнение **Changes in result** показывает черновик относительно Current, Incoming или Base;
- `Save Result` записывает файл и оставляет путь в Conflicts, `Mark Resolved` стейджит его, а `Save & Mark Resolved` сохраняет и стейджит грязный разрешённый черновик одним действием; `Ctrl+S` сохраняет, а `Ctrl+Z` отменяет один шаг внутри редактора;
- файл, в котором маркеров конфликта не осталось, но который ещё не застейджен, показывает `resolved · not staged` с действием `Stage` в Source Control; группа Conflicts предлагает `Stage resolved (N)`, а баннер — `Stage resolved`, при этом `Continue` всё ещё отказывает, пока путь не застейджен. Одиночные строки маркеров показаны под заголовком `Stray conflict markers remain` с номерами строк;
- заголовок рядом с бейджем операции показывает кодировку рабочего файла (точную для UTF-8, предположение с пометкой `(likely)` для устаревшего однобайтового текста, `Unknown (not UTF-8)`, когда ничего не подходит), а файл не в UTF-8 здесь править нельзя.

Сохранение файла, изменённого на диске после открытия, отклоняется с сообщением вместо перезаписи более свежего текста; редактор предложит перезагрузить.

### Отдать агенту

Кнопка **Ask Agent to Resolve Selection** в панели конфликта отправляет отмеченные в виджетах блоки, **Ask Agent to Resolve File** отправляет путь всего файла, а **Resolve all with Agent** в баннере или в заголовке группы Conflicts — все конфликтные файлы. Каждая открывает диалог, который показывает, какие именно блоки уйдут, в какую сессию и с какой инструкцией.

- Выберите запущенную сессию задачи или запустите новую прямо из диалога.
- Агент получает путь файла, конфликтные блоки и инструкцию править файлы на диске.
- После отправки диалог закрывается, а тост предлагает **Open**, чтобы перейти к сессии; панель держит файл в списке, пока маркеры конфликта не исчезнут и файл не будет застейджен.

Отданный файл — всё равно ваш на проверку: никто не коммитит и не стейджит его за вас.

Дальше: [Command palette и клавиатура](./Command-palette-and-keyboard.md).
