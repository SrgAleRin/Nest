# Conflicts

When a merge, rebase or cherry-pick stops with conflicts, Nest collects the conflicted files in the **Source Control** panel and offers two ways to resolve them: edit the conflict blocks in the centre, or hand the file to an agent.

## Find the conflicts

Conflicted paths appear in a **Conflicts** group at the top of the change list. If the conflict came from a sequence started in Nest, a banner above the list names the operation and what is still blocking it:

- **Resolve conflict** opens the first conflicted file in the centre.
- **Continue** finishes a merge or rebase once no conflicted path remains; **Abort** cancels the sequence; **Skip** skips the commit of a rebase.
- **Resolve all with agent** delegates every conflicted file that still has conflict blocks to an agent session.

A conflict in a file opened from the panel replaces the normal diff with the **Resolve Conflict** tool tab.

## Resolve in the centre

The conflict editor walks the blocks one by one:

- each conflict block has a `Take current`, `Take incoming` (or `Take both`) button, and the block can be edited by hand;
- **Previous block** / **Next block** move between conflicts; the counter shows how many conflicts remain;
- the file is saved with `Ctrl+S`; once no markers are left the block is gone and the banner's **Continue** becomes available;
- the header, next to the operation badge, shows the encoding of the working file (exact for UTF-8, a guess marked `(likely)` for legacy single-byte text, `Unknown (not UTF-8)` when nothing fits), and a file that is not UTF-8 cannot be edited here.

Saving a file that was changed on disk since it was opened is refused with a message instead of overwriting the newer text; the editor offers to reload.

## Delegate to an agent

The **Delegate to agent** button in the conflict panel (and **Resolve all with agent** in the banner) opens a dialog that shows exactly which conflict blocks will be sent, to which session, and the instruction text.

- Choose a running session of the task or start a new one right from the dialog.
- The agent receives the file path, the conflicted blocks and the instruction to edit the files on disk.
- After sending, the dialog closes and a toast offers **Open** to jump to the session; the panel keeps listing the file until the conflict markers are gone and the file is staged.

A delegated file is still yours to review: nothing is committed or staged for you.

Next: [Command palette and keyboard](./Command-palette-and-keyboard.md).

---

## Русский

Когда merge, rebase или cherry-pick останавливается на конфликтах, Nest собирает конфликтные файлы в панели **Source Control** и даёт два способа их разрешить: править блоки конфликта в центре или отдать файл агенту.

### Найти конфликты

Конфликтные файлы появляются группой **Conflicts** вверху списка изменений. Если конфликт пришёл от последовательности, начатой в Nest, баннер над списком называет операцию и то, что её блокирует:

- **Resolve conflict** открывает первый конфликтный файл в центре.
- **Continue** завершает merge или rebase, когда конфликтных файлов не осталось; **Abort** отменяет последовательность; **Skip** пропускает коммит rebase.
- **Resolve all with agent** отдаёт агенту все конфликтные файлы, где ещё остались блоки конфликта.

Конфликт в файле, открытом из панели, заменяет обычный diff инструментом **Resolve Conflict**.

### Разрешение в центре

Редактор конфликта ведёт по блокам:

- у каждого блока есть **Take current**, **Take incoming** (или **Take both**), а сам блок можно править руками;
- **Previous block** / **Next block** переходят между конфликтами, счётчик показывает, сколько осталось;
- файл сохраняется по `Ctrl+S`; когда маркеров не остаётся, блок исчезает, и **Continue** в баннере становится доступна;
- заголовок рядом с бейджем операции показывает кодировку рабочего файла (точную для UTF-8, предположение с пометкой `(likely)` для устаревшего однобайтового текста, `Unknown (not UTF-8)`, когда ничего не подходит), а файл не в UTF-8 здесь править нельзя.

Сохранение файла, изменённого на диске после открытия, отклоняется с сообщением вместо перезаписи более свежего текста; редактор предложит перезагрузить.

### Отдать агенту

Кнопка **Delegate to agent** в панели конфликта (и **Resolve all with agent** в баннере) открывает диалог, который показывает, какие именно блоки уйдут, в какую сессию и с какой инструкцией.

- Выберите запущенную сессию задачи или запустите новую прямо из диалога.
- Агент получает путь файла, конфликтные блоки и инструкцию править файлы на диске.
- После отправки диалог закрывается, а тост предлагает **Open**, чтобы перейти к сессии; панель держит файл в списке, пока маркеры конфликта не исчезнут и файл не будет застейджен.

Отданный файл — всё равно ваш на проверку: никто не коммитит и не стейджит его за вас.

Дальше: [Command palette и клавиатура](./Command-palette-and-keyboard.md).
