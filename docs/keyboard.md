# Keyboard

Every keyboard control of Nest in one place: what exists today, where it lives in the code, and what
it deliberately does not do. The shortcut tables of [README.md](../README.md) are the short version
of this document.

Two rules shape everything below.

- **The shell keeps its own keys.** While the focus is inside a terminal, `Ctrl+N`, `Ctrl+W` and
  `Ctrl+B` go to the PTY. Nest only takes a key a shell does not bind, or a function key.
- **A dialog owns the keyboard.** While a modal is open (the palette, Settings, a new task, a
  confirmation, the update overlay) every global shortcut except `Ctrl+Shift+P` is ignored.

## Global shortcuts

One pure function resolves them: `resolveShortcut(event, { terminalFocused })` in
[`renderer/src/shortcuts.ts`](../apps/desktop/src/renderer/src/shortcuts.ts), covered by
`shortcuts.test.ts`. The window `keydown` listener in `App.tsx` runs the action. Letters match on the
physical `code` first, so the shortcuts keep working on a Cyrillic layout.

| Keys                          | Action                                      | Inside a terminal                            |
| ----------------------------- | ------------------------------------------- | -------------------------------------------- |
| `Ctrl+Shift+P`                | command palette                             | works                                        |
| `Ctrl+N`                      | new task in the selected project            | goes to the PTY (history-next)               |
| `Ctrl+W`                      | close the active session tab                | goes to the PTY (kill-word)                  |
| `Ctrl+B`                      | show or hide the left panel                 | goes to the PTY (backward-char, tmux prefix) |
| `Ctrl+Shift+B`                | show or hide the left panel                 | works                                        |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | next / previous session tab                 | works                                        |
| `Ctrl+1`…`Ctrl+9`             | session tab by number                       | works                                        |
| `` Ctrl+` ``                  | put the caret back into the active terminal | works                                        |
| `F6` / `Shift+F6`             | next / previous column                      | works                                        |

## Regions: `F6`

`F6` moves the focus to the next column, `Shift+F6` to the previous one, cycling **left panel →
center → right panel → left panel**. It works from anywhere, including a terminal and an editor:
a bare function key is the only way out of a surface that keeps its own `Ctrl` bindings. The xterm
handler answers `pass-to-app` for it, so the key never reaches the PTY.

The cycle reads the DOM: each column root carries `data-region` (`left`, `center`, `right`) and the
focus lands on the first element of [`REGION_TARGETS`](../apps/desktop/src/renderer/src/regions.ts)
that exists inside it.

| Region | Focus lands on                                                                                                               |
| ------ | ---------------------------------------------------------------------------------------------------------------------------- |
| left   | the selected workspace card, else the workspace list, else the collapsed rail button                                         |
| center | the active layer: the selected terminal, else the diff editor, else the first control of the layer, else the active tool tab |
| right  | the selected section tab, else the collapsed rail button                                                                     |

Notes:

- A collapsed panel is still a region: its rail button takes the focus, and `Enter` opens the column.
- A narrow window renders a panel as a drawer over the center; both the drawer and the rail behind it
  carry the attribute, and the selectors of an open panel win.
- A focus outside every column (the document body, a dialog) starts at the edge the step points to:
  `F6` lands on the left panel, `Shift+F6` on the right one.
- Returning to the window (`Alt+Tab`, a taskbar click) is a separate rule, not `F6`:
  the caret goes back into the active terminal unless a dialog or an editable control outside the
  terminal has it (`terminalFocus.ts`).

## Tab strips

Every strip is a `role="tablist"` with a roving tabindex: it is **one** tab stop, and the arrows move
inside it ([`tablist.ts`](../apps/desktop/src/renderer/src/tablist.ts)). A move wraps around, and it
activates the tab it lands on — the strip shows what the arrow selected, so no second keystroke is
needed. `Enter` and `Space` still select the focused tab.

| Strip                                                                                     | Keys                                                        |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| right panel sections (`Files`, `Source Control`, `Sessions`, plugin tabs)                 | `←` `→` `Home` `End`                                        |
| center session tabs                                                                       | `←` `→` `Home` `End`, plus `Ctrl+Tab` and `Ctrl+1`…`Ctrl+9` |
| center tool tabs (`Diff`, `Branch Diff`, `Graph`, `File`, `Resolve Conflict`, `Database`) | `←` `→` `Home` `End`                                        |

An inline rename field inside a tab keeps its own arrows.

## Left panel

The workspace list is a `role="listbox"` with a roving focus (`onListKeyDown` in
[`Sidebar.tsx`](../apps/desktop/src/renderer/src/components/Sidebar.tsx)).

| Keys                    | Action                                                       |
| ----------------------- | ------------------------------------------------------------ |
| `↑` `↓` `Home` `End`    | move between cards and group headers                         |
| `→`                     | expand a folded group, or step into its first child          |
| `←`                     | fold a group, or walk up to its parent header                |
| `Enter`                 | open the workspace, or fold and unfold a group               |
| `Space`                 | fold and unfold the `Show more inactive` row                 |
| `F2`                    | rename the focused worktree card                             |
| `Delete`                | delete the focused worktree card (with its confirmation)     |
| `Alt+↑` / `Alt+↓`       | move the focused card one step; switches sorting to `Manual` |
| `Esc`                   | drop a multi-selection                                       |
| `Esc` in the search box | clear the search                                             |

## Right panel and center

| Keys                                         | Action                                                                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `←` `→` `Home` `End` on a resizer            | resize the left or the right panel                                                                                                                |
| `Esc`                                        | close a right-panel drawer; close the active tool tab of the center                                                                               |
| `Ctrl+F`                                     | search in the terminal output                                                                                                                     |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` / `Ctrl+V`   | copy / paste in the terminal                                                                                                                      |
| `Ctrl+Shift+A`                               | ask an agent about the terminal selection (with a selection)                                                                                      |
| `Ctrl`+click                                 | open a `path:line` reference printed in the terminal                                                                                              |
| `Shift+Enter` / `Ctrl+Enter` in a terminal   | send the encoding the harness expects (`terminalInputMode.ts`)                                                                                    |
| `Ctrl+F` in the diff editor                  | search in the file                                                                                                                                |
| `Ctrl+S` in the diff editor                  | save the edited patch                                                                                                                             |
| `Esc` in the diff editor                     | close the search, else keep an unsaved draft; a read-only snapshot passes the key on, which closes the tab                                        |
| `F7` / `Shift+F7` in the conflict editor     | next / previous conflict block                                                                                                                    |
| `Ctrl+F` in the conflict editor              | search in the result                                                                                                                              |
| `Ctrl+Enter` in the `Database` editor        | run the selection or the statement under the cursor                                                                                               |
| `Ctrl+Shift+Enter` in the `Database` editor  | run the whole editor                                                                                                                              |
| `Shift+Alt+F` in the `Database` editor       | format the SQL                                                                                                                                    |
| `Ctrl+C` on the `Database` result grid       | copy the selected cell, else the selected rows as TSV                                                                                             |
| `Ctrl+F` in the `Database` sidebar           | focus the sidebar filter                                                                                                                          |
| `Ctrl+C` on the `Database` error banner      | copy the error block                                                                                                                              |
| `Ctrl+S` in the conflict editor              | save the result                                                                                                                                   |
| `Ctrl+Z` in the conflict editor              | undo one step of the result                                                                                                                       |
| `Ctrl+Enter`                                 | add a comment in the diff composer, commit from the message box, save a workspace note, send from the `Ask Agent` and conflict delegation dialogs |
| `↑` `↓` `Home` `End` in `Source Control`     | walk the change list (`Tree` mode walks directories too)                                                                                          |
| `Shift+F10` on a `Files` row                 | open the row menu (`Reveal in Explorer`)                                                                                                          |
| `↑` `↓` `Shift` `Space` `Esc` in `Git Graph` | move, extend, toggle and clear the commit selection                                                                                               |

## Dialogs and menus

| Keys                    | Action                                          |
| ----------------------- | ----------------------------------------------- |
| `Esc`                   | close the dialog, the menu or the inline editor |
| `↑` `↓` `Home` `End`    | move in the palette, a panel menu, a ref picker |
| `Enter`                 | run the highlighted entry                       |
| `Tab` in a confirmation | switch between `Cancel` and the accept button   |

## Not on the keyboard yet

Nothing here is a decision against the feature; it is simply not implemented.

- Switching the workspace or the project with a key: the palette lists every task and session
  (`Ctrl+Shift+P`, then a few letters).
- Opening a specific section of the right panel or a tool tab of the center by a direct shortcut: the
  palette has `Show … panel`, `Show diff in the center`, `Show branch diff`, `Show Git graph`.
- Jumping straight into the sidebar search box.

## Tests

- `shortcuts.test.ts` — what a key means, inside and outside a terminal.
- `regions.test.ts` — the `F6` cycle: order, wrap-around, skipped and missing regions.
- `tablist.test.ts` — the arrow keys of a tab strip.
- `components/TerminalPane.test.ts` — the keys xterm hands to the app instead of the PTY.
- [`e2e/keyboard-navigation.spec.ts`](../apps/desktop/e2e/keyboard-navigation.spec.ts) — the focus
  really lands in the column `F6` names, and the arrows really switch the tab.
