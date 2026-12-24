# System Monitor

A sandboxed plugin that shows what the machine and the app are doing: CPU load,
memory use, disk throughput and the machine's busiest processes, sampled on a
timer and drawn as meters, history sparklines, collapsible sections and process
tables.

It adds a `Resources` panel in the right column and a status bar item that reads
`CPU 18% · RAM 58%` at a glance.

## What it shows

The panel opens as a row of collapsible sections. The machine load and the
groups are open, so the first paint shows the CPU, memory and disk readings and
the projects at once; every detail (Electron processes, a tab's processes, the
background list, the machine table) is closed until you open it.

- **Machine** (open) — overall CPU load and memory use as
  meters, their 30-sample history sparklines, disk free vs. total, the machine's
  physical disk throughput as `Disk read` and `Disk write` in bytes per second
  and a `Disk read history` sparkline. The throughput comes from the physical
  disk performance counters, so cache hits are excluded and it matches what Task
  Manager graphs; the process table's `Read` / `Write` columns are process I/O
  counters, which include reads served from the file cache and can therefore
  exceed the physical disk throughput.
  The CPU model, logical core count and machine uptime sit in the panel header.
- **Nest total** — a top-level indicator right above `Nest app` that adds up the
  Electron app, every live session and Nest background as
  `RAM · proc · CPU`. It hides together with the Nest sections when
  `showNestTree` is off.
- **Nest app** (open) — the app's total working set, process count and combined
  CPU in the section header; the **Electron processes** child section
  (`nest-app.processes`, on demand) lists the main, renderer, GPU and utility
  processes with `Process`, `PID`, `CPU` and `RAM`, the busiest first.
- **Projects** (open, new in 0.4.0) — one aligned table with columns `Name`,
  `RAM`, `Proc`, `CPU` and `I/O` (numbers right-aligned). It has one row per
  project, then its task rows (`<projectName> / <taskTitle>`) and its live tab
  rows (`<harnessLabel> · <title>`), indented in the `Name` column with
  non-breaking spaces (two per task, four per tab) and ordered by the current
  sort buttons. Each row splits its totals across the numeric columns, as in
  `7.3 GB | 25 | 1.3% | 18.1 KB/s`. The closed `projects.details`
  (`Tab processes`) child section holds the per-tab details: one
  `tab.<sessionId>` section per live tab (titled `<harnessLabel> · <title>`,
  value compact totals or the session status when its process is gone) and,
  inside each, the `tab.<sessionId>.processes` section with the process chain
  (`cmd → node → codex`) and one table of that tab's processes in the six
  columns `Name`, `PID`, `CPU`, `RAM`, `Read`, `Write` (`Read` / `Write` are
  Windows process I/O counters).
- **Nest background** (collapsed by default) — the descendants of Nest that
  belong to no session (git, helpers, conhost), as one table and a totals line;
  its totals count toward `Nest total` too.
- **Machine processes** (collapsed by default) — every process on the machine,
  sorted the way Task Manager sorts them. The `CPU`, `Memory`, `I/O` and `Name`
  buttons switch the sort and apply to the groups and the rows alike: CPU first,
  memory as the secondary key, so a column of zeros still has a stable order;
  `Name` sorts A→Z, case-insensitive, and sorts the project, task and tab groups
  the same way. Columns are `Name`, `Group`, `PID`, `CPU`, `RAM`, `Read` and
  `Write`. `Group` names the process' owner — `Nest app`, the project's display
  name, `Nest background`, or `—` for a process that is not Nest's (long names
  are clipped to 16 characters). `Read` and `Write` are process I/O counters in
  bytes per second, cache hits included. The table keeps the top `maxProcesses`
  rows.

A section header is a button: clicking it runs
`system-monitor.toggle-section` with `args: { section: '<id>' }`. The host is
stateless — the open state lives in the plugin — and the next tree carries the
new `open`. A closed section sends no children at all, so a folded subtree costs
the host one node.

The groups come from the host: `nest.workspace.getSessions()` returns every live
session with its project, task, tab and harness labels plus its root pid, and
the plugin joins that list with the `system:processes` rows by pid. A session
owns its root process and its descendants; `backgroundPids` owns the rest of the
Nest tree.

On a host without `nest.workspace` (an older Nest) the plugin does not crash: it
sends no tree and shows an error text in the panel asking to update Nest.

## Limits

The host refuses a panel tree over 200 nodes, 8 levels deep or 128 KB of JSON,
so the plugin caps its own tree and measures it before sending:

- at most **200 group rows** in the `Projects` table (one per project, task and
  tab); extra rows are counted in a `Showing X of Y groups.` line;
- the `Tab processes` list covers the first **8 tasks** with at most **10 tabs**
  each;
- at most **20 process rows** per tab table and per background table, with a
  `Showing X of Y processes.` line when rows were cut;
- the structure is six levels deep at most (root → projects → tab processes →
  tab → tab processes → table), under the host's limit of 8.

If a tree with open sections still breaks the budget, the plugin rebuilds it
dropping rows first and folding sections after; a tree that still does not fit
falls back to the header and one caption, so the host never rejects the panel.

## Behaviour

- The panel and status bar are painted immediately on activation, then settings
  load and one sample is taken, so the status bar shows a value even before the
  panel is ever opened. Nothing waits on the timer.
- **Only what changed is sent.** The plugin keeps a cheap signature of the last
  tree per panel and of the last status bar item, and skips `nest.panels.set` /
  `nest.statusBar.set` while the payload is identical.
- **One pair of snapshots per tick.** `nest.system.getProcesses()` and
  `nest.workspace.getSessions()` are requested together and the tree is built
  from that one pair; the host answers both from one cached machine query.
- **The window decides whether anything is read at all.** While Nest is
  minimized, `nest.onWindowVisibilityChange` stops the loop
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
- Sorting redraws from the last snapshot and never triggers a new reading; it
  reorders the process rows and the project, task and tab groups alike.
- `Pause` stops the loop and keeps the last snapshot on screen with a `Paused`
  caption and a muted `CPU · paused` status bar. `Resume` continues polling. A
  manual `Refresh` takes one sample of each kind without changing the pause
  state.
- `notifyHighLoad` shows one desktop notification when CPU or RAM enters its
  danger zone, with at least a 60-second cooldown, so it never spams.
- On a platform without a process sampler, the machine table is replaced by one
  caption saying why while the `Projects` table still lists the project, task
  and tab rows. When the host cannot list machine processes at all, the sections
  carry the reason instead of a table.

## Manifest

`nest-plugin.json` declares `manifestVersion: 2`, `execution: "sandbox"`,
`pluginApi: 1`, version `0.5.0` and `engines.nest: ">=0.38.0"` (there is no
fallback to the flat tree of 0.3.0). `0.5.0` keeps the grouped tree of `0.4.0`,
shows the machine's physical disk throughput, adds the `Nest total` indicator,
a `Group` column in the machine table and a `Name` sort. Its capabilities are
the whole permission surface:

- `system:metrics` — read CPU, memory, disk space and the app's process metrics.
- `system:processes` — read every machine process: name, pid, parent pid, CPU,
  memory and disk throughput. Command lines are never read.
- `workspace:read` — read the live sessions: project, task and tab names,
  harness label, status and the pty root pid, plus the pids of the Nest
  descendants outside any session. The consent prompt names this permission
  `live sessions (task and tab names)`.
- `settings:own` — the ten settings below.
- `notifications:show` — one notice when high load is enabled and reached.

It contributes the `resources` panel (icon `gauge`), four commands
(`system-monitor.refresh`, `system-monitor.toggle-pause`, `system-monitor.sort`,
`system-monitor.toggle-section`) and the `system-monitor.summary` status bar
item, which carries `panel: "resources"` so a click focuses the panel.

Settings: `pollIntervalSec` (1–60, default 2), `processPollIntervalSec` (1–60,
default 2), `cpuWarnPercent` (`70`), `cpuDangerPercent` (`90`), `ramWarnPercent`
(`75`), `ramDangerPercent` (`90`), `maxProcesses` (5–50, default 15), `showProcesses` (`true`), `showNestTree` (`true`, the Nest app, Projects and Nest background sections), `notifyHighLoad` (`false`).

## The `main.js` contract

The host runs the file as the body of `(function (module, exports, nest) { … })`,
so the bundle exports an activation function and sees only `nest`:

```js
module.exports = {
  activate(nest) {
    Promise.all([nest.system.getMetrics(), nest.workspace.getSessions()]).then(
      ([metrics, workspace]) => {
        nest.panels.set('resources', [
          { type: 'text', text: 'CPU ' + metrics.cpu.usagePercent + '%' },
          {
            type: 'section',
            id: 'projects',
            title: 'Projects',
            value: workspace.sessions.length + ' live',
            open: true,
            command: 'system-monitor.toggle-section',
            args: { section: 'projects' },
            children: [],
          },
        ]);
        nest.statusBar.set({ id: 'system-monitor.summary', text: 'CPU', panel: 'resources' });
      },
    );
  },
};
```

It uses `nest.system.getMetrics()`, `nest.system.getProcesses()`,
`nest.workspace.getSessions()`, `panels.set`, `panels.onVisibilityChange`,
`statusBar.set`, `commands.register`, `settings.get`, `onSettingsChange`,
`onWindowVisibilityChange` and `notifications.show`. There is no `require`, no
`process`, no `fetch` and no `window`.

## Validate and install

From the repository root:

```sh
pnpm validate:extension examples/plugins/system-monitor
```

The bundle itself is plain ES2018 JavaScript and passes `node --check`.

To install it in Nest: **Settings → Extensions → Install from folder…**, pick this
folder, then **Approve & Enable** on the `system-monitor` row. Approving the new
`workspace:read` capability is required before the grouped tree appears, because
the consent hash of the permission set changed. Disabling the plugin stops its
sandbox and removes the panel, status bar item and commands at once.
