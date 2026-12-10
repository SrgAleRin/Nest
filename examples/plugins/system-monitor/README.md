# System Monitor

A sandboxed plugin that shows what the machine and the app are doing: CPU load,
memory use, disk space and the Nest processes themselves, sampled on a timer and
drawn as meters, history sparklines and small tables.

It adds a `Resources` panel in the right column and a status bar item that reads
`CPU 18% · RAM 58%` at a glance.

## What it shows

- **CPU** — overall load as a meter, plus a 30-sample history sparkline, the CPU
  model, its logical core count and the machine uptime.
- **Memory** — used vs. total as a meter, plus a 30-sample history sparkline.
- **Disk** — free vs. total for the volume Nest reports, as a meter.
- **Nest App** — one indicator with the app's total working set, its process
  count and its combined CPU.
- **Per-core table** (`Core`, `Load`) — the load of each logical core, capped at 64
  rows; above four cores two cores share a row (left half `#0…#7`, right half
  `#8…#15`) so it stays compact.
- **Nest processes table** (`PID`, `Type`, `CPU`, `RAM`) — the app's processes,
  sorted by memory and capped at the top 15. `Type` reads `type · name` where a
  name is known (so Utility processes such as Network Service are
  distinguishable), and CPU may exceed `100%` because Electron sums across cores.

The status bar item stays calm (`neutral`) below the warning line, turns amber at
the warning threshold and red at the danger threshold. The panel's meters and
sparklines use the theme accent blue while healthy and switch to amber/red at the
thresholds, so they stay crisp on dark themes. Its tooltip spells out CPU %,
RAM used/total, disk free and Nest RAM, and clicking it opens the `Resources`
panel.

## Behaviour

- The panel and status bar are painted immediately on activation, then settings
  load and the first sample is taken. Nothing waits on the timer.
- Polling is driven by `pollIntervalSec` and uses `setTimeout` scheduling, so a
  slow sample never stacks another request on top of it (an `inFlight` guard also
  prevents overlap). Changing any setting re-reads it and restarts the loop
  cleanly.
- `Pause` stops the loop and keeps the last snapshot on screen with a `Paused`
  caption and a muted `CPU · paused` status bar. `Resume` continues polling. A
  manual `Refresh` takes one sample without changing the pause state.
- `notifyHighLoad` shows one desktop notification when CPU or RAM enters its
  danger zone, with at least a 60-second cooldown, so it never spams.

## Manifest

`nest-plugin.json` declares `manifestVersion: 2`, `execution: "sandbox"` and
`pluginApi: 1`. Its capabilities are the whole permission surface:

- `system:metrics` — read CPU, memory, disk and the app's process metrics.
- `settings:own` — the eight settings below.
- `notifications:show` — one notice when high load is enabled and reached.

It contributes the `resources` panel (icon `gauge`), two commands
(`system-monitor.refresh`, `system-monitor.toggle-pause`) and the
`system-monitor.summary` status bar item, which carries `panel: "resources"` so a
click focuses the panel.

Settings: `pollIntervalSec` (1–60, default 2), `cpuWarnPercent` (`70`),
`cpuDangerPercent` (`90`), `ramWarnPercent` (`75`), `ramDangerPercent` (`90`),
`showPerCore` (`true`), `showProcesses` (`true`), `notifyHighLoad` (`false`).

## The `main.js` contract

The host runs the file as the body of `(function (module, exports, nest) { … })`,
so the bundle exports an activation function and sees only `nest`:

```js
module.exports = {
  activate(nest) {
    nest.system.getMetrics().then((metrics) => {
      nest.panels.set('resources', [
        { type: 'text', text: 'CPU ' + metrics.cpu.usagePercent + '%' },
      ]);
      nest.statusBar.set({ id: 'system-monitor.summary', text: 'CPU', panel: 'resources' });
    });
  },
};
```

It uses `nest.system.getMetrics()`, `panels.set`, `statusBar.set`,
`commands.register`, `settings.get`, `onSettingsChange` and
`notifications.show`. There is no `require`, no `process`, no `fetch` and no
`window`.

## Validate and install

From the repository root:

```sh
pnpm validate:extension examples/plugins/system-monitor
```

> The validator only knows the `system:metrics` capability and the `meter` /
> `sparkline` / status bar `panel` fields once the matching Nest extension to the
> plugin API has shipped; on an older checkout it reports them as unknown, which
> is expected. The bundle itself is plain ES2018 JavaScript and passes
> `node --check`.

To install it in Nest: **Settings → Extensions → Install from folder…**, pick this
folder, then **Approve & Enable** on the `system-monitor` row. Disabling the
plugin stops its sandbox and removes the panel, status bar item and commands at
once.
