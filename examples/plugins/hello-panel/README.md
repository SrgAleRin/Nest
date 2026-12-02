# Hello Panel

The reference sandboxed plugin for Nest. It is deliberately small: one panel, one
status bar item, two commands and one setting, and every piece of UI it draws
goes through the `pluginApi: 1` contract.

## What it does

- Draws a `Hello` panel in the right column: a greeting, a `Clicks` indicator and
  two buttons (`Increment`, `Reset`).
- Shows `Hello: <n>` in the status bar. Clicking it runs `hello.increment`.
- Contributes two commands to the command palette:
  `Hello Panel: Increment counter` and `Hello Panel: Reset counter`.
- Keeps the counter in its own storage (`count`) and the greeting in its own
  settings (`greeting`). Both survive a restart, and a saved greeting re-renders
  the panel at once through `nest.onSettingsChange`.

## Manifest

`nest-plugin.json` declares everything the host needs before any code runs:

| Field             | Value     | Meaning                                                  |
| ----------------- | --------- | -------------------------------------------------------- |
| `manifestVersion` | `2`       | Current manifest shape.                                  |
| `execution`       | `sandbox` | Code runs in its own sandbox process, not in the window. |
| `pluginApi`       | `1`       | The `nest` surface described in the contract below.      |
| `main`            | `main.js` | The bundle the sandbox runs. Read as text, size-capped.  |
| `engines.nest`    | `>=0.6.0` | Refused on an older Nest instead of failing at runtime.  |

Capabilities are the whole permission surface, and the user approves exactly
this set:

- `storage:own` — the plugin's own key/value storage, nothing else.
- `settings:own` — the settings it declares, nothing else.

No `net:https`, no `notifications:show`: this plugin talks to nobody.

Contributions are declarative. A panel holds a tree of known nodes (`text`,
`indicator`, `button`, `divider`, `stack`, `table`), a status bar item is text
plus an optional command, and settings are rendered by the host's own form.

## The `main.js` contract

The host runs the file as the body of `(function (module, exports, nest) { … })`,
so the bundle exports an activation function:

```js
module.exports = {
  activate(nest) {
    nest.panels.set('hello', [{ type: 'text', text: 'hi' }]);
    nest.statusBar.set({ id: 'hello.counter', text: 'Hello: 0', command: 'hello.increment' });
    nest.commands.register('hello.increment', () => {});
  },
};
```

`nest` is the only way out of the sandbox: `panels.set`, `statusBar.set` /
`statusBar.clear`, `commands.register`, `storage.get` / `set` / `delete`,
`settings.get`, `onSettingsChange`, `notifications.show` and `net.httpsRequest`.
There is no `require`, no `process`, no `fetch` and no `window`.

## Validate and install

From the repository root:

```sh
pnpm validate:extension examples/plugins/hello-panel
```

The validator runs the same checks the app runs on install — manifest schema,
engine range, path safety, size limits, contribution ids — and never executes the
bundle. It exits non-zero when the package would be refused.

To install it in Nest: **Settings → Extensions → Install from folder…**, pick this
folder, then press **Approve & Enable** on the `hello-panel` row. A fresh sandbox
plugin always arrives paused: its capabilities are shown first, and it stays off
until you approve exactly that set. Unchecking **Enabled** stops the sandbox and
removes its panel, status bar item and commands at once.
