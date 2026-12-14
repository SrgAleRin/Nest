/**
 * System Monitor — a sandboxed plugin that watches the machine and the app.
 *
 * It samples CPU, memory, disk and the machine's processes through the host's
 * `nest.system.getMetrics()` and `nest.system.getProcesses()`, and redraws two
 * surfaces from those snapshots: a `Resources` panel with meters, history
 * sparklines, a Nest section (the app's own processes plus the tree of
 * processes Nest launched, walked from parent pids) and a sortable machine
 * process table, and a status bar item that reads `CPU 18% · RAM 58%`.
 *
 * Machine-wide processes are polled on their own cadence
 * (`processPollIntervalSec`): the host answers from one long-lived query helper,
 * so a reading costs a few tens of milliseconds, not a process start.
 *
 * Nothing expensive is polled while the panel is hidden: `nest.panels.onVisibilityChange`
 * keeps the process query for the visible tab and restarts it, with a fresh
 * reading, as soon as the tab is back. The cheap metrics reading keeps running
 * either way, because the status bar shows it. No loop reads faster than once a
 * second.
 *
 * `nest.onWindowVisibilityChange` stops everything while Nest is minimized or in
 * the tray: nothing drawn can be seen there, and the host releases its query
 * helper. The first reading after the window comes back is fresh.
 *
 * The host runs this file as the body of `(function (module, exports, nest) { … })`,
 * so there is no wrapper here and no `require`: the only thing a plugin can touch
 * is the `nest` object handed to `activate`. Everything it draws is declarative —
 * a panel is a tree of known nodes, never markup.
 */

/* global module, setTimeout, clearTimeout */

var PANEL_ID = 'resources';
var STATUS_ID = 'system-monitor.summary';
var HISTORY_LEN = 30;
var NOTIFY_COOLDOWN_MS = 60000;
var NAME_MAX = 28;

var DEFAULTS = {
  pollIntervalSec: 2,
  processPollIntervalSec: 2,
  cpuWarnPercent: 70,
  cpuDangerPercent: 90,
  ramWarnPercent: 75,
  ramDangerPercent: 90,
  maxProcesses: 15,
  showProcesses: true,
  showNestTree: true,
  notifyHighLoad: false,
};

var SORTS = {
  cpu: { label: 'CPU', column: 'cpu' },
  memory: { label: 'Memory', column: 'ram' },
  disk: { label: 'Disk', column: 'read' },
};

var state = {
  settings: DEFAULTS,
  metrics: null,
  processes: null,
  /** Why the process table is empty, or null when it has data. */
  processesNote: null,
  processSamples: 0,
  metricsError: null,
  paused: false,
  /** False while the panel is off screen; the process query waits for it. */
  visible: false,
  /** False while Nest is minimized or in the tray; nothing is read at all. */
  windowVisible: true,
  sortBy: 'cpu',
  cpuHistory: [],
  ramHistory: [],
  diskReadHistory: [],
  timer: null,
  inFlight: false,
  lastProcessAt: 0,
  lastNotifyAt: 0,
  alerted: false,
};

/* ------------------------------ small helpers ----------------------------- */

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** A number in `[min, max]`, or the fallback when it is not a finite number. */
function number(value, fallback, min, max) {
  var raw = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(raw)) return fallback;
  return clamp(Math.round(raw), min, max);
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/** A 0..100 percentage; anything else becomes 0. */
function percent(value) {
  var raw = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(raw)) return 0;
  return clamp(raw, 0, 100);
}

function one(value, digits) {
  return percent(value).toFixed(typeof digits === 'number' ? digits : 1);
}

/** A non-negative decimal without the 0..100 clamp, for CPU that can exceed 100%. */
function decimal(value, digits) {
  var raw = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(raw) || raw < 0) raw = 0;
  return raw.toFixed(typeof digits === 'number' ? digits : 1);
}

function whole(value) {
  return String(Math.round(typeof value === 'number' ? value : 0));
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Sizes for meters (`18.4 GB`) and status bar (`420 MB`). */
function bytes(value, compact) {
  var raw = count(value);
  if (raw <= 0) return compact ? '0 MB' : '0 GB';
  var kb = 1024;
  var mb = kb * 1024;
  var gb = mb * 1024;
  var tb = gb * 1024;
  if (compact) {
    if (raw < mb) return Math.max(1, Math.round(raw / kb)) + ' KB';
    if (raw < gb) return Math.round(raw / mb) + ' MB';
    return (raw / gb).toFixed(1) + ' GB';
  }
  if (raw < gb) return (raw / mb).toFixed(0) + ' MB';
  if (raw < tb) return (raw / gb).toFixed(1) + ' GB';
  return (raw / tb).toFixed(2) + ' TB';
}

/** A throughput (`12.4 MB/s`); disk rates are the point of the panel. */
function rate(value) {
  var raw = count(value);
  var kb = 1024;
  var mb = kb * 1024;
  var gb = mb * 1024;
  if (raw < kb) return Math.round(raw) + ' B/s';
  if (raw < mb) return (raw / kb).toFixed(1) + ' KB/s';
  if (raw < gb) return (raw / mb).toFixed(1) + ' MB/s';
  return (raw / gb).toFixed(2) + ' GB/s';
}

/** `up 3h 12m` from a number of seconds. */
function uptime(seconds) {
  var total = typeof seconds === 'number' && Number.isFinite(seconds) ? Math.floor(seconds) : 0;
  if (total < 0) total = 0;
  var hours = Math.floor(total / 3600);
  var minutes = Math.floor((total % 3600) / 60);
  if (hours <= 0) return 'up ' + minutes + 'm';
  return 'up ' + hours + 'h ' + minutes + 'm';
}

/** `HH:MM:SS` of a sample, or an em dash when there is none. */
function clock(sampledAt) {
  var date =
    typeof sampledAt === 'string' || typeof sampledAt === 'number' ? new Date(sampledAt) : null;
  if (!date || !Number.isFinite(date.getTime())) return '—';
  return (
    String(date.getHours()).padStart(2, '0') +
    ':' +
    String(date.getMinutes()).padStart(2, '0') +
    ':' +
    String(date.getSeconds()).padStart(2, '0')
  );
}

/** A process name that fits a table cell. */
function shortName(value) {
  var name = text(value) || 'Unknown';
  return name.length > NAME_MAX ? name.slice(0, NAME_MAX - 1) + '…' : name;
}

/* -------------------------------- settings -------------------------------- */

function readSettings(raw) {
  var values = raw && typeof raw === 'object' ? raw : {};
  var cpuWarn = number(values.cpuWarnPercent, DEFAULTS.cpuWarnPercent, 10, 99);
  var cpuDanger = number(values.cpuDangerPercent, DEFAULTS.cpuDangerPercent, 20, 100);
  var ramWarn = number(values.ramWarnPercent, DEFAULTS.ramWarnPercent, 10, 99);
  var ramDanger = number(values.ramDangerPercent, DEFAULTS.ramDangerPercent, 20, 100);
  var poll = number(values.pollIntervalSec, DEFAULTS.pollIntervalSec, 1, 60);
  var processPoll = number(values.processPollIntervalSec, DEFAULTS.processPollIntervalSec, 1, 60);
  return {
    pollIntervalSec: poll,
    // A process reading costs the host a system query; never let it run faster
    // than the metrics loop it rides on, and never faster than once a second.
    processPollIntervalSec: Math.max(poll, processPoll),
    cpuWarnPercent: cpuWarn,
    // A danger line below its warn line would never fire; lift it to at least warn.
    cpuDangerPercent: Math.max(cpuWarn, cpuDanger),
    ramWarnPercent: ramWarn,
    ramDangerPercent: Math.max(ramWarn, ramDanger),
    maxProcesses: number(values.maxProcesses, DEFAULTS.maxProcesses, 5, 50),
    showProcesses: bool(values.showProcesses, DEFAULTS.showProcesses),
    showNestTree: bool(values.showNestTree, DEFAULTS.showNestTree),
    notifyHighLoad: bool(values.notifyHighLoad, DEFAULTS.notifyHighLoad),
  };
}

/* --------------------------------- tones ---------------------------------- */

/** The status bar stays `neutral` when calm; the colour only appears near thresholds. */
function toneFor(value, warn, danger) {
  if (value >= danger) return 'danger';
  if (value >= warn) return 'warn';
  return 'neutral';
}

/** Panel meters and sparklines stay crisp in `accent` when healthy. */
function panelToneFor(value, warn, danger) {
  if (value >= danger) return 'danger';
  if (value >= warn) return 'warn';
  return 'accent';
}

var TONE_RANK = { neutral: 0, success: 0, accent: 1, warn: 2, danger: 3 };

function worstTone(a, b) {
  return (TONE_RANK[b] || 0) > (TONE_RANK[a] || 0) ? b : a;
}

function overallTone(settings) {
  var metrics = state.metrics;
  if (!metrics) return 'neutral';
  var cpu = percent(metrics.cpu && metrics.cpu.usagePercent);
  var ram = percent(metrics.memory && metrics.memory.usedPercent);
  return worstTone(
    toneFor(cpu, settings.cpuWarnPercent, settings.cpuDangerPercent),
    toneFor(ram, settings.ramWarnPercent, settings.ramDangerPercent),
  );
}

/* --------------------------------- history -------------------------------- */

function pushHistory(list, value) {
  list.push(count(value));
  while (list.length > HISTORY_LEN) list.shift();
  return list;
}

function peak(list) {
  var top = 0;
  for (var index = 0; index < list.length; index += 1) {
    if (list[index] > top) top = list[index];
  }
  return top;
}

function average(list) {
  if (list.length === 0) return 0;
  var sum = 0;
  for (var index = 0; index < list.length; index += 1) sum += list[index];
  return sum / list.length;
}

/* --------------------------------- polling -------------------------------- */

/** The metrics API, or null when the host does not provide it (older Nest). */
function metricsApi(nest) {
  return nest && nest.system && typeof nest.system.getMetrics === 'function' ? nest.system : null;
}

/** The process API, or null when the host does not provide it (older Nest). */
function processesApi(nest) {
  return nest && nest.system && typeof nest.system.getProcesses === 'function' ? nest.system : null;
}

function clearTimer() {
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}

/** Schedules the next tick only when polling is on; never overlaps requests. */
function schedule(nest) {
  clearTimer();
  if (state.paused || !state.windowVisible) return;
  var delay = Math.max(1, state.settings.pollIntervalSec) * 1000;
  state.timer = setTimeout(function () {
    state.timer = null;
    tick(nest);
  }, delay);
}

/** True when the process reading is due. Processes cost a system query, so a
 * hidden panel reads metrics only and leaves the table to the next show. */
function processesDue() {
  if (!state.visible || !state.windowVisible) return false;
  return Date.now() - state.lastProcessAt >= state.settings.processPollIntervalSec * 1000;
}

function applyMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object') return;
  state.metrics = metrics;
  state.metricsError = null;
  pushHistory(state.cpuHistory, metrics.cpu && metrics.cpu.usagePercent);
  pushHistory(state.ramHistory, metrics.memory && metrics.memory.usedPercent);
}

/** One process reading; a failure only empties the table, never the panel. */
function sampleProcesses(nest) {
  var api = processesApi(nest);
  state.lastProcessAt = Date.now();
  if (!api) {
    state.processes = null;
    state.processesNote = 'This Nest version cannot list machine processes. Update Nest.';
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(function () {
      return api.getProcesses();
    })
    .then(
      function (snapshot) {
        if (!snapshot || typeof snapshot !== 'object' || snapshot.supported !== true) {
          state.processes = null;
          state.processesNote = 'Machine processes are only reported on Windows.';
          return;
        }
        state.processes = snapshot;
        state.processesNote = null;
        state.processSamples += 1;
        var disk = snapshot.disk && typeof snapshot.disk === 'object' ? snapshot.disk : {};
        pushHistory(state.diskReadHistory, count(disk.readBytesPerSec) / (1024 * 1024));
      },
      function (error) {
        state.processes = null;
        state.processesNote = error instanceof Error ? error.message : String(error);
      },
    );
}

/**
 * One sample, then render, then ask `schedule` for the next one. `schedule`
 * decides whether there is a next one, so a reading taken while the panel is
 * hidden or paused never restarts the loop.
 */
function tick(nest) {
  if (state.paused) return;
  if (state.inFlight) return;
  var api = metricsApi(nest);
  if (!api) {
    state.metricsError =
      'This Nest version has no system metrics API. Update Nest to use the System Monitor.';
    render(nest);
    schedule(nest);
    return;
  }
  state.inFlight = true;
  Promise.resolve()
    .then(function () {
      return api.getMetrics();
    })
    .then(function (metrics) {
      applyMetrics(metrics);
      maybeNotify(nest);
      return processesDue() ? sampleProcesses(nest) : undefined;
    })
    .then(
      function () {
        state.inFlight = false;
        render(nest);
        schedule(nest);
      },
      function (error) {
        state.inFlight = false;
        state.metricsError = error instanceof Error ? error.message : String(error);
        render(nest);
        schedule(nest);
      },
    );
}

/**
 * The window decides whether anything is read at all: minimized or in the tray
 * means nothing on screen, so the loop stops and the host lets its helper go.
 */
function setWindowVisible(nest, visible) {
  if (state.windowVisible === visible) return;
  state.windowVisible = visible;
  clearTimer();
  if (!visible) return;
  // Everything on screen is stale after a pause, so both readings restart.
  state.lastProcessAt = 0;
  if (!state.paused) tick(nest);
}

/**
 * Polling follows the panel only for the expensive half: the status bar keeps
 * its CPU and RAM readings while the panel is hidden, and the process table
 * restarts, with a fresh reading, as soon as the tab is back.
 */
function setVisible(nest, visible) {
  if (state.visible === visible) return;
  state.visible = visible;
  if (!visible) return;
  // Everything on screen is stale after a pause, so both readings restart.
  state.lastProcessAt = 0;
  render(nest);
  if (!state.paused && state.windowVisible) tick(nest);
}

/** For one high-load notice per entry into danger, with a cooldown. */
function maybeNotify(nest) {
  if (!state.settings.notifyHighLoad) return;
  var tone = overallTone(state.settings);
  if (tone !== 'danger') {
    state.alerted = false;
    return;
  }
  var now = Date.now();
  if (state.alerted && now - state.lastNotifyAt < NOTIFY_COOLDOWN_MS) return;
  state.alerted = true;
  state.lastNotifyAt = now;
  var metrics = state.metrics;
  var cpu = percent(metrics.cpu && metrics.cpu.usagePercent);
  var ram = percent(metrics.memory && metrics.memory.usedPercent);
  var detail = [];
  if (cpu >= state.settings.cpuDangerPercent) detail.push('CPU ' + one(cpu) + '%');
  if (ram >= state.settings.ramDangerPercent) detail.push('RAM ' + one(ram) + '%');
  nest.notifications.show('System Monitor: high load', detail.join(' · ') || 'High resource use');
}

/* --------------------------------- rendering ------------------------------- */

function cpuTone() {
  return panelToneFor(
    percent(state.metrics && state.metrics.cpu && state.metrics.cpu.usagePercent),
    state.settings.cpuWarnPercent,
    state.settings.cpuDangerPercent,
  );
}

function ramTone() {
  return panelToneFor(
    percent(state.metrics && state.metrics.memory && state.metrics.memory.usedPercent),
    state.settings.ramWarnPercent,
    state.settings.ramDangerPercent,
  );
}

function cpuMeter(metrics) {
  return {
    type: 'meter',
    label: 'CPU',
    value: one(metrics.cpu.usagePercent) + '%',
    percent: Math.round(percent(metrics.cpu.usagePercent)),
    tone: cpuTone(),
  };
}

function cpuSparkline() {
  return {
    type: 'sparkline',
    label: 'CPU history',
    value:
      Math.round(average(state.cpuHistory)) +
      '% avg / ' +
      Math.round(peak(state.cpuHistory)) +
      '% peak',
    values: state.cpuHistory,
    min: 0,
    max: 100,
    tone: cpuTone(),
  };
}

function memoryMeter(metrics) {
  var memory = metrics.memory;
  return {
    type: 'meter',
    label: 'Memory',
    value:
      bytes(memory.usedBytes) +
      ' / ' +
      bytes(memory.totalBytes) +
      ' (' +
      Math.round(percent(memory.usedPercent)) +
      '%)',
    percent: Math.round(percent(memory.usedPercent)),
    tone: ramTone(),
  };
}

function memorySparkline() {
  return {
    type: 'sparkline',
    label: 'Memory history',
    value:
      Math.round(average(state.ramHistory)) +
      '% avg / ' +
      Math.round(peak(state.ramHistory)) +
      '% peak',
    values: state.ramHistory,
    min: 0,
    max: 100,
    tone: ramTone(),
  };
}

function diskSpaceIndicator(metrics) {
  var disk = metrics.disk;
  if (!disk || typeof disk !== 'object') return null;
  return {
    type: 'indicator',
    label: 'Disk ' + text(disk.mount),
    value: bytes(disk.freeBytes) + ' free / ' + bytes(disk.totalBytes),
    tone: 'accent',
  };
}

/** Disk throughput: the reading and the writing, plus a read history line. */
function diskIoNodes() {
  var snapshot = state.processes;
  var disk = snapshot && snapshot.disk && typeof snapshot.disk === 'object' ? snapshot.disk : null;
  if (!disk) return [];
  var nodes = [
    {
      type: 'indicator',
      label: 'Disk read',
      value: rate(disk.readBytesPerSec),
      tone: 'accent',
    },
    {
      type: 'indicator',
      label: 'Disk write',
      value: rate(disk.writeBytesPerSec),
      tone: 'accent',
    },
  ];
  if (state.diskReadHistory.length > 1) {
    nodes.push({
      type: 'sparkline',
      label: 'Disk read history',
      value: rate(peak(state.diskReadHistory) * 1024 * 1024) + ' peak',
      values: state.diskReadHistory,
      min: 0,
      tone: 'accent',
    });
  }
  return nodes;
}

function appIndicator(metrics) {
  var app = metrics.app && typeof metrics.app === 'object' ? metrics.app : {};
  var listed = Array.isArray(app.processes) ? app.processes.length : 0;
  var processCount = typeof app.processCount === 'number' ? app.processCount : listed;
  return {
    type: 'indicator',
    label: 'Nest App',
    value:
      bytes(app.totalWorkingSetBytes, true) +
      ' · ' +
      whole(processCount) +
      ' proc · ' +
      decimal(app.totalCpuPercent) +
      '% CPU',
    tone: 'accent',
  };
}

/** --------------------------- Nest and its children ----------------------- */

/** Rows the Nest tree table keeps; the rest is cut and counted. */
var NEST_TREE_MAX = 20;
/**
 * Non-breaking space indent per tree level so browsers keep leading whitespace
 * inside table cells instead of collapsing ASCII spaces.
 */
var TREE_INDENT = '\u00A0\u00A0';

/** Pre-order DFS of Nest's child processes, keeping totals across the whole subtree. */
function nestTreeData() {
  var app =
    state.metrics && state.metrics.app && typeof state.metrics.app === 'object'
      ? state.metrics.app
      : null;
  var snapshot = state.processes;
  if (!app || !Array.isArray(app.processes)) {
    return null;
  }
  if (!snapshot || !Array.isArray(snapshot.processes)) {
    return { status: state.processesNote ? 'note' : 'waiting' };
  }

  function byLoadDesc(left, right) {
    return (
      count(right.cpuPercent) - count(left.cpuPercent) ||
      count(right.workingSetBytes) - count(left.workingSetBytes)
    );
  }

  // Nest's own Electron processes seed the walk and are marked seen so they
  // stay in "Nest's own processes" instead of being counted twice as children.
  // Sorting roots by load keeps top-level branches ordered when multiple
  // Electron processes spawned external children.
  var roots = [];
  var seen = Object.create(null);
  var sortedOwn = app.processes.slice().sort(byLoadDesc);
  for (var i = 0; i < sortedOwn.length; i += 1) {
    var own = sortedOwn[i];
    if (own && typeof own.pid === 'number' && own.pid > 0 && !seen[own.pid]) {
      seen[own.pid] = true;
      roots.push(own.pid);
    }
  }

  var childrenOf = Object.create(null);
  var knowsParents = false;
  var list = snapshot.processes;
  for (var j = 0; j < list.length; j += 1) {
    var proc = list[j];
    if (!proc || typeof proc.pid !== 'number') continue;
    var parent = typeof proc.parentPid === 'number' ? proc.parentPid : 0;
    if (parent <= 0) continue;
    knowsParents = true;
    if (!childrenOf[parent]) childrenOf[parent] = [];
    childrenOf[parent].push(proc);
  }
  // A host without parent pids (older Nest, or truncated rows) cannot say
  // which processes belong to Nest, so the section says so instead of guessing.
  if (!knowsParents) return { status: 'no-parents' };

  // Iterative pre-order DFS from the roots: children always follow their
  // parent directly, sorted by CPU descending. Totals cover the full subtree
  // even when the rendered table stops at `NEST_TREE_MAX`.
  var tree = [];
  var totalCount = 0;
  var totalCpu = 0;
  var totalRam = 0;
  var totalRead = 0;
  var totalWrite = 0;
  var stack = [];
  for (var r = roots.length - 1; r >= 0; r -= 1) {
    var rootKids = childrenOf[roots[r]];
    if (!rootKids) continue;
    var sortedRootKids = rootKids.slice().sort(byLoadDesc);
    for (var rk = sortedRootKids.length - 1; rk >= 0; rk -= 1) {
      stack.push({ process: sortedRootKids[rk], depth: 0 });
    }
  }

  while (stack.length > 0) {
    var entry = stack.pop();
    var child = entry.process;
    if (seen[child.pid]) continue;
    seen[child.pid] = true;

    totalCount += 1;
    totalCpu += count(child.cpuPercent);
    totalRam += count(child.workingSetBytes);
    totalRead += count(child.diskReadBytesPerSec);
    totalWrite += count(child.diskWriteBytesPerSec);

    if (tree.length < NEST_TREE_MAX) {
      tree.push(entry);
    }

    var kids = childrenOf[child.pid];
    if (kids && kids.length > 0) {
      var sortedKids = kids.length > 1 ? kids.slice().sort(byLoadDesc) : kids;
      for (var k = sortedKids.length - 1; k >= 0; k -= 1) {
        if (!seen[sortedKids[k].pid]) {
          stack.push({ process: sortedKids[k], depth: entry.depth + 1 });
        }
      }
    }
  }

  return {
    status: 'ok',
    rows: tree,
    totalCount: totalCount,
    truncated: totalCount > tree.length,
    totals: { cpu: totalCpu, ram: totalRam, read: totalRead, write: totalWrite },
  };
}

function nestOwnRows() {
  var app =
    state.metrics && state.metrics.app && Array.isArray(state.metrics.app.processes)
      ? state.metrics.app.processes
      : [];
  return app
    .slice()
    .sort(function (left, right) {
      return (
        count(right.cpuPercent) - count(left.cpuPercent) ||
        count(right.workingSetBytes) - count(left.workingSetBytes)
      );
    })
    .slice(0, 10)
    .map(function (process) {
      return {
        name: shortName(process.name || process.type || 'Process'),
        pid: whole(process.pid),
        cpu: decimal(process.cpuPercent) + '%',
        ram: bytes(process.workingSetBytes, true),
      };
    });
}

function nestTreeNodes() {
  var nodes = [];
  if (!state.settings.showNestTree) return nodes;

  nodes.push({ type: 'text', text: 'Nest', variant: 'caption', tone: 'muted' });
  var metrics = state.metrics;
  if (metrics) nodes.push(appIndicator(metrics));

  var own = nestOwnRows();
  if (own.length > 0) {
    nodes.push({
      type: 'table',
      columns: [
        { key: 'name', label: 'Process' },
        { key: 'pid', label: 'PID', align: 'right' },
        { key: 'cpu', label: 'CPU', align: 'right' },
        { key: 'ram', label: 'RAM', align: 'right' },
      ],
      rows: own,
      emptyText: 'No Nest process data.',
    });
  }

  nodes.push({ type: 'text', text: 'Launched by Nest', variant: 'caption', tone: 'muted' });
  var tree = nestTreeData();
  if (!tree) return nodes;
  if (tree.status === 'waiting') {
    nodes.push({ type: 'text', text: 'Sampling processes…', variant: 'caption', tone: 'muted' });
    return nodes;
  }
  if (tree.status === 'note') {
    nodes.push({ type: 'text', text: state.processesNote, variant: 'caption', tone: 'muted' });
    return nodes;
  }
  if (tree.status === 'no-parents') {
    nodes.push({
      type: 'text',
      text: 'Parent pids are unavailable, so processes Nest launched cannot be listed.',
      variant: 'caption',
      tone: 'muted',
    });
    return nodes;
  }
  var totals = tree.totals;
  nodes.push({
    type: 'indicator',
    label: 'Nest children',
    value:
      bytes(totals.ram, true) +
      ' · ' +
      whole(tree.totalCount) +
      ' proc · ' +
      decimal(totals.cpu) +
      '% CPU · ' +
      rate(totals.read + totals.write),
    tone: 'accent',
  });
  if (tree.rows.length === 0) {
    nodes.push({
      type: 'text',
      text: 'Nothing right now — terminals, git and agents appear here while they run.',
      variant: 'caption',
      tone: 'muted',
    });
    return nodes;
  }
  if (tree.truncated) {
    nodes.push({
      type: 'text',
      text:
        'Showing the first ' +
        NEST_TREE_MAX +
        ' of ' +
        tree.totalCount +
        ' processes Nest launched.',
      variant: 'caption',
      tone: 'muted',
    });
  }
  nodes.push({
    type: 'table',
    columns: [
      { key: 'name', label: 'Name' },
      { key: 'pid', label: 'PID', align: 'right' },
      { key: 'cpu', label: 'CPU', align: 'right' },
      { key: 'ram', label: 'RAM', align: 'right' },
      { key: 'read', label: 'Read', align: 'right' },
      { key: 'write', label: 'Write', align: 'right' },
    ],
    rows: tree.rows.map(function (entry) {
      var item = entry.process;
      var indent = '';
      for (var i = 0; i < entry.depth; i += 1) indent += TREE_INDENT;
      return {
        name: indent + shortName(item.name),
        pid: whole(item.pid),
        cpu: one(item.cpuPercent) + '%',
        ram: bytes(item.workingSetBytes, true),
        read: rate(item.diskReadBytesPerSec),
        write: rate(item.diskWriteBytesPerSec),
      };
    }),
    emptyText: 'No process data.',
  });
  return nodes;
}

/** The value a sort key reads; disk means read plus write throughput. */
function sortValue(item, key) {
  if (key === 'memory') return count(item.workingSetBytes);
  if (key === 'disk') return count(item.diskReadBytesPerSec) + count(item.diskWriteBytesPerSec);
  return count(item.cpuPercent);
}

function sortedProcesses() {
  var snapshot = state.processes;
  var list = snapshot && Array.isArray(snapshot.processes) ? snapshot.processes.slice() : [];
  var key = state.sortBy;
  list.sort(function (left, right) {
    var diff = sortValue(right, key) - sortValue(left, key);
    // Memory breaks ties, so a column of zeros still has a stable, useful order.
    return diff !== 0 ? diff : count(right.workingSetBytes) - count(left.workingSetBytes);
  });
  return list;
}

function processRows() {
  return sortedProcesses()
    .slice(0, state.settings.maxProcesses)
    .map(function (item) {
      return {
        name: shortName(item.name),
        pid: whole(item.pid),
        cpu: one(item.cpuPercent) + '%',
        ram: bytes(item.workingSetBytes, true),
        read: rate(item.diskReadBytesPerSec),
        write: rate(item.diskWriteBytesPerSec),
      };
    });
}

function sortButtons() {
  var buttons = [];
  Object.keys(SORTS).forEach(function (key) {
    var active = state.sortBy === key;
    buttons.push({
      type: 'button',
      label: SORTS[key].label,
      command: 'system-monitor.sort',
      args: { by: key },
      variant: active ? 'primary' : 'ghost',
    });
  });
  return buttons;
}

/** The sortable process table, or the reason there is none. */
function processNodes() {
  var nodes = [];
  var rows = processRows();
  nodes.push({
    type: 'text',
    text: 'Processes by ' + SORTS[state.sortBy].label,
    variant: 'caption',
    tone: 'muted',
  });
  nodes.push({ type: 'stack', direction: 'horizontal', gap: 'sm', children: sortButtons() });
  if (state.processesNote) {
    nodes.push({ type: 'text', text: state.processesNote, variant: 'caption', tone: 'muted' });
    return nodes;
  }
  if (rows.length === 0) {
    nodes.push({ type: 'text', text: 'Sampling processes…', variant: 'caption', tone: 'muted' });
    return nodes;
  }
  if (state.processSamples < 2) {
    nodes.push({
      type: 'text',
      text: 'Rates appear after the second sample.',
      variant: 'caption',
      tone: 'muted',
    });
  }
  nodes.push({
    type: 'table',
    columns: [
      { key: 'name', label: 'Name' },
      { key: 'pid', label: 'PID', align: 'right' },
      { key: 'cpu', label: 'CPU', align: 'right' },
      { key: 'ram', label: 'RAM', align: 'right' },
      { key: 'read', label: 'Read', align: 'right' },
      { key: 'write', label: 'Write', align: 'right' },
    ],
    rows: rows,
    emptyText: 'No process data.',
  });
  return nodes;
}

function headerNodes(metrics) {
  var cpu = metrics.cpu || {};
  var subtitle =
    (text(cpu.model) || 'CPU') +
    ' · ' +
    whole(cpu.logicalCores) +
    ' cores · ' +
    uptime(metrics.uptimeSeconds);
  return [
    { type: 'text', text: 'System Resources', variant: 'title' },
    { type: 'text', text: subtitle, variant: 'caption', tone: 'muted' },
  ];
}

function actionNodes() {
  return [
    {
      type: 'stack',
      direction: 'horizontal',
      gap: 'sm',
      children: [
        { type: 'button', label: 'Refresh', command: 'system-monitor.refresh', variant: 'primary' },
        {
          type: 'button',
          label: state.paused ? 'Resume' : 'Pause',
          command: 'system-monitor.toggle-pause',
          variant: 'ghost',
        },
      ],
    },
  ];
}

/** The full panel for a live sample. */
function metricNodes(metrics) {
  var nodes = headerNodes(metrics).concat(actionNodes());
  nodes.push({ type: 'divider' });
  nodes.push(cpuMeter(metrics));
  nodes.push(cpuSparkline());
  nodes.push(memoryMeter(metrics));
  nodes.push(memorySparkline());
  var disk = diskSpaceIndicator(metrics);
  if (disk) nodes.push(disk);
  nodes = nodes.concat(diskIoNodes());
  // The Nest section: the app's own processes plus the tree of everything
  // Nest launched. It renders even before the first machine sample.
  nodes = nodes.concat(nestTreeNodes());
  if (state.settings.showProcesses) {
    nodes.push({ type: 'divider' });
    nodes = nodes.concat(processNodes());
  }
  nodes.push({ type: 'divider' });
  nodes.push({
    type: 'text',
    text: (state.paused ? 'Paused · ' : '') + 'Last sampled ' + clock(metrics.sampledAt),
    variant: 'caption',
    tone: 'muted',
  });
  return nodes;
}

/** The panel before the first sample, on error, or while paused with no data. */
function placeholderNodes() {
  var nodes = [
    { type: 'text', text: 'System Resources', variant: 'title' },
    { type: 'text', text: 'Waiting for the first sample…', variant: 'caption', tone: 'muted' },
  ];
  nodes = nodes.concat(actionNodes());
  return nodes;
}

function errorNodes(message) {
  var nodes = [
    { type: 'text', text: 'System Resources', variant: 'title' },
    { type: 'text', text: message, tone: 'danger' },
  ];
  return nodes.concat(actionNodes());
}

function render(nest) {
  // A hidden panel keeps its last tree: the status bar still gets the numbers,
  // but nothing is sent for a tab nobody looks at.
  if (state.visible && state.windowVisible) {
    if (state.metrics) {
      nest.panels.set(PANEL_ID, metricNodes(state.metrics));
    } else if (state.metricsError) {
      nest.panels.set(PANEL_ID, errorNodes(state.metricsError));
    } else {
      nest.panels.set(PANEL_ID, placeholderNodes());
    }
  }
  renderStatusBar(nest);
}

function statusText(metrics) {
  return (
    'CPU ' +
    Math.round(percent(metrics.cpu && metrics.cpu.usagePercent)) +
    '% · RAM ' +
    Math.round(percent(metrics.memory && metrics.memory.usedPercent)) +
    '%'
  );
}

function statusHint() {
  return {
    text: state.paused ? 'CPU · paused' : statusText(state.metrics),
    tone: state.paused ? 'neutral' : overallTone(state.settings),
  };
}

function tooltip(metrics) {
  var memory = metrics.memory || {};
  var disk = metrics.disk;
  var app = metrics.app || {};
  var io = state.processes && state.processes.disk ? state.processes.disk : null;
  var parts = [
    'CPU ' + one(metrics.cpu && metrics.cpu.usagePercent) + '%',
    'RAM ' + bytes(memory.usedBytes, true) + ' / ' + bytes(memory.totalBytes, true),
  ];
  if (io) parts.push('Disk read ' + rate(io.readBytesPerSec));
  if (disk) parts.push('Disk ' + bytes(disk.freeBytes, true) + ' free');
  parts.push('Nest ' + bytes(app.totalWorkingSetBytes, true));
  parts.push('Click to open Resources panel');
  return parts.join(' · ');
}

function renderStatusBar(nest) {
  if (!state.metrics) {
    nest.statusBar.set({
      id: STATUS_ID,
      text: state.paused ? 'Monitor paused' : 'CPU — · RAM —',
      tooltip: 'Click to open Resources panel',
      panel: PANEL_ID,
      tone: 'neutral',
    });
    return;
  }
  var summary = statusHint();
  nest.statusBar.set({
    id: STATUS_ID,
    text: summary.text,
    tooltip: tooltip(state.metrics),
    panel: PANEL_ID,
    tone: summary.tone,
  });
}

/* --------------------------------- commands -------------------------------- */

function refresh(nest) {
  // A manual refresh while paused takes one fresh sample without resuming the loop.
  var wasPaused = state.paused;
  state.paused = false;
  state.lastProcessAt = 0;
  tick(nest);
  if (wasPaused) {
    state.paused = true;
    clearTimer();
    renderStatusBar(nest);
  }
}

function togglePause(nest) {
  state.paused = !state.paused;
  clearTimer();
  if (!state.paused) {
    state.lastProcessAt = 0;
    tick(nest);
  } else {
    render(nest);
  }
}

/** Sorting redraws from the last snapshot; it never costs a new reading. */
function sortBy(nest, args) {
  var key = args && typeof args.by === 'string' ? args.by : '';
  if (!Object.prototype.hasOwnProperty.call(SORTS, key)) return;
  state.sortBy = key;
  render(nest);
}

/* --------------------------------- activate -------------------------------- */

module.exports = {
  activate: function (nest) {
    nest.commands.register('system-monitor.refresh', function () {
      refresh(nest);
    });
    nest.commands.register('system-monitor.toggle-pause', function () {
      togglePause(nest);
    });
    nest.commands.register('system-monitor.sort', function (args) {
      sortBy(nest, args);
    });

    // Polling follows the panel. A host without the visibility API is an older
    // Nest: it never reports a hidden panel, so the loop runs as it always did.
    if (nest.panels && typeof nest.panels.onVisibilityChange === 'function') {
      nest.panels.onVisibilityChange(function (panelId, visible) {
        if (panelId === PANEL_ID) setVisible(nest, visible === true);
      });
    } else {
      state.visible = true;
    }

    // The same for the window: an older Nest never reports a hidden one, so the
    // loop keeps running as it always did.
    if (typeof nest.onWindowVisibilityChange === 'function') {
      nest.onWindowVisibilityChange(function (visible) {
        setWindowVisible(nest, visible === true);
      });
    }

    nest.onSettingsChange(function (raw) {
      state.settings = readSettings(raw);
      render(nest);
      if (!state.paused && state.windowVisible) tick(nest);
    });

    // Draw something sensible immediately so the panel and status bar never wait.
    render(nest);

    Promise.resolve()
      .then(function () {
        return nest.settings.get();
      })
      .catch(function () {
        return {};
      })
      .then(function (raw) {
        state.settings = readSettings(raw);
        render(nest);
        // The loop starts here: the status bar keeps updating even while the
        // panel is hidden, and `processesDue` keeps the table off until it is
        // on screen.
        return tick(nest);
      });
  },
};
