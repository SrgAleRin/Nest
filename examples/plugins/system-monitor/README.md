# System Monitor

A sandboxed plugin that shows what the machine and the app are doing: CPU load,
memory use, disk throughput and the machine's busiest processes, sampled on a
timer and drawn as meters, history sparklines and one sortable table.

It adds a `Resources` panel in the right column and a status bar item that reads
`CPU 18% · RAM 58%` at a glance.

## What it shows

- **CPU** — overall load as a meter, plus a 30-sample history sparkline, the CPU
  model, its logical core count and the machine uptime.
- **Memory** — used vs. total as a meter, plus a 30-sample history sparkline.
- **Disk** — free vs. total for the volume Nest reports, plus **read** and
  **write** throughput in bytes per second and a read history sparkline.
- **Nest App** — one indicator with the app's total working set, its process
  count and its combined CPU.
- **Nest** (new in 0.3.0) — a section about Nest itself and what it launches:
  - **Nest's own processes** — a table of the Electron processes (main, renderers,
    GPU, utilities) with `PID`, `CPU` and `RAM`, the busiest first.
  - **Launched by Nest** — every process Nest started, at any depth: terminals,
    git, node CLIs, agent workers. The walk starts from Nest's own pids (excluding
    the Electron processes already listed above) and follows parent pids
    depth-first, so a shell spawned by a terminal and the git it runs stay grouped
    under their parent, indented and sorted by CPU. A `Nest children` indicator
    totals their RAM, process count, CPU and disk throughput across the full
    subtree; the table keeps the first 20 rows and says when it truncates.
    A host that does not report parent pids shows one caption instead of a tree.
- **Processes** — every process on the machine, sorted the way Task Manager
  sorts them. The `CPU`, `Memory` and `Disk` buttons above the table switch the
  sort; the active one is highlighted. Columns are `Name`, `PID`, `CPU`, `RAM`,
  `Read` and `Write`; the table keeps the top `maxProcesses` rows. CPU is a share
  of the whole machine, so it never exceeds `100%`, and `Disk` sorts by read
  plus write throughput.

The status bar item stays calm (`neutral`) below the warning line, turns amber at
the warning threshold and red at the danger threshold. The panel's meters and
sparklines use the theme accent blue while healthy and switch to amber/red at the
thresholds, so they stay crisp on dark themes. Its tooltip spells out CPU %,
RAM used/total, disk read, disk free and Nest RAM, and clicking it opens the
`Resources` panel.

## Behaviour

- The panel and status bar are painted immediately on activation, then settings
  load and one sample is taken, so the status bar shows a value even before the
  panel is ever opened. Nothing waits on the timer.
- **The window decides whether anything is read at all.** While Nest is
  minimized or sits in the tray, `nest.onWindowVisibilityChange` stops the loop
  completely — nothing drawn can be seen, and the host releases its query helper
  process. The first reading after the window comes back is fresh.
- **The expensive reading follows the panel.** While the `Resources` tab is off
  screen `nest.panels.onVisibilityChange` stops the machine-wide process query
  and the panel keeps its last tree; the tab coming back restarts it with a fresh
  reading. The cheap CPU, memory and disk-space reading keeps running in both
  states, so the status bar stays live while the panel is hidden.
- No reading is ever faster than one second: the settings stop at `1`, and the
  host answers at most one machine reading per second however many plugins ask.
- Polling is driven by `pollIntervalSec` and uses `setTimeout` scheduling, so a
  slow sample never stacks another request on top of it (an `inFlight` guard also
  prevents overlap). Changing any setting re-reads it and restarts the loop
  cleanly.
- Machine processes are read on their own cadence (`processPollIntervalSec`,
  never faster than `pollIntervalSec`). The host answers them from one long-lived
  query helper, so a reading costs a few tens of milliseconds instead of a process
  start; the helper stops by itself once nothing asks for a while. Rates need two
  readings, so the first table shows `0` and the caption says so.
- Sorting redraws from the last snapshot and never triggers a new reading.
- `Pause` stops the loop and keeps the last snapshot on screen with a `Paused`
  caption and a muted `CPU · paused` status bar. `Resume` continues polling. A
  manual `Refresh` takes one sample of each kind without changing the pause
  state.
- `notifyHighLoad` shows one desktop notification when CPU or RAM enters its
  danger zone, with at least a 60-second cooldown, so it never spams.
- On a platform without a process sampler, or on a Nest older than
  `system:processes`, the table is replaced by one caption saying why.

## Manifest

`nest-plugin.json` declares `manifestVersion: 2`, `execution: "sandbox"` and
`pluginApi: 1`. Its capabilities are the whole permission surface:

- `system:metrics` — read CPU, memory, disk space and the app's process metrics.
- `system:processes` — read every machine process: name, pid, parent pid, CPU,
  memory and disk throughput. Command lines are never read.
- `settings:own` — the ten settings below.
- `notifications:show` — one notice when high load is enabled and reached.

It contributes the `resources` panel (icon `gauge`), three commands
(`system-monitor.refresh`, `system-monitor.toggle-pause`, `system-monitor.sort`)
and the `system-monitor.summary` status bar item, which carries
`panel: "resources"` so a click focuses the panel.

Settings: `pollIntervalSec` (1–60, default 2), `processPollIntervalSec` (1–60,
default 2), `cpuWarnPercent` (`70`), `cpuDangerPercent` (`90`), `ramWarnPercent`
(`75`), `ramDangerPercent` (`90`), `maxProcesses` (5–50, default 15), `showProcesses` (`true`), `showNestTree` (`true`), `notifyHighLoad` (`false`).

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

It uses `nest.system.getMetrics()`, `nest.system.getProcesses()`,
`panels.set`, `panels.onVisibilityChange`, `statusBar.set`, `commands.register`,
`settings.get`, `onSettingsChange`, `onWindowVisibilityChange` and
`notifications.show`. There is no `require`, no `process`, no `fetch` and no
`window`.

## Validate and install

From the repository root:

```sh
pnpm validate:extension examples/plugins/system-monitor
```

The bundle itself is plain ES2018 JavaScript and passes `node --check`.

To install it in Nest: **Settings → Extensions → Install from folder…**, pick this
folder, then **Approve & Enable** on the `system-monitor` row. Disabling the
plugin stops its sandbox and removes the panel, status bar item and commands at
once.
