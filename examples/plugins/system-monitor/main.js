/**
 * System Monitor — a sandboxed plugin that watches the machine and the app.
 *
 * It samples CPU, memory, disk and the machine's processes through the host's
 * `nest.system.getMetrics()` and `nest.system.getProcesses()`, joins them with
 * the live Nest tabs from `nest.workspace.getSessions()`, and redraws two
 * surfaces from those snapshots: a `Resources` panel of collapsible sections
 * (Machine, Nest app, Projects by project → task → tab, Nest background and the
 * sortable machine process table) and a status bar item that reads
 * `CPU 18% · RAM 58%`.
 *
 * Every section is stateless on the host: its header click runs
 * `system-monitor.toggle-section` with the section id, the open state lives in
 * this file, and the next tree carries the new `open`. A closed section sends
 * no children at all, so a folded subtree costs the host one node.
 *
 * Machine-wide processes and the session list are polled together on their own
 * cadence (`processPollIntervalSec`): the host answers both from one long-lived
 * query helper and one cached snapshot, so a reading costs a few tens of
 * milliseconds, not a process start, and the tree is always built from one
 * pair of snapshots.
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
/** Projects lists at most this many task groups before the `N more tasks` section. */
var MAX_TASK_GROUPS = 8;
/** A task section holds at most this many tab sections. */
var MAX_TABS_PER_TASK = 10;
/** A tab's process table keeps at most this many rows. */
var MAX_TAB_ROWS = 20;
/** The Nest background table keeps at most this many rows. */
var MAX_BACKGROUND_ROWS = 20;
/** Names in the `cmd → node → codex` chain of a tab's processes. */
var MAX_CHAIN_NAMES = 6;
/**
 * The host refuses a panel tree over its budget, so the plugin measures its own
 * tree against the same limits before sending it: 200 nodes and 128 KB of UTF-8
 * JSON. The depth is fixed by the structure — root, projects, project, task,
 * tab, tab processes, table: seven levels, under the host's limit of 8.
 */
var MAX_UI_NODES = 200;
var MAX_UI_BYTES = 128 * 1024;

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

var PROCESS_COLUMNS = [
  { key: 'name', label: 'Name' },
  { key: 'pid', label: 'PID', align: 'right' },
  { key: 'cpu', label: 'CPU', align: 'right' },
  { key: 'ram', label: 'RAM', align: 'right' },
  { key: 'read', label: 'Read', align: 'right' },
  { key: 'write', label: 'Write', align: 'right' },
];

var MACHINE_COLUMNS = [
  { key: 'name', label: 'Name' },
  { key: 'group', label: 'Group' },
  { key: 'pid', label: 'PID', align: 'right' },
  { key: 'cpu', label: 'CPU', align: 'right' },
  { key: 'ram', label: 'RAM', align: 'right' },
  { key: 'read', label: 'Read', align: 'right' },
  { key: 'write', label: 'Write', align: 'right' },
];

var PROJECT_COLUMNS = [
  { key: 'name', label: 'Name' },
  { key: 'ram', label: 'RAM', align: 'right' },
  { key: 'proc', label: 'Proc', align: 'right' },
  { key: 'cpu', label: 'CPU', align: 'right' },
  { key: 'io', label: 'I/O', align: 'right' },
];

/** Most group rows the Projects table keeps; the host schema caps rows at 200. */
var MAX_PROJECT_ROWS = 200;

var SORTS = {
  cpu: { label: 'CPU', column: 'cpu' },
  memory: { label: 'Memory', column: 'ram' },
  disk: { label: 'I/O', column: 'read' },
  name: { label: 'Name', column: 'name' },
};

var state = {
  settings: DEFAULTS,
  metrics: null,
  processes: null,
  /** Why the process table is empty, or null when it has data. */
  processesNote: null,
  /** The last `workspace:sessions` snapshot, or null before the first one. */
  sessions: null,
  /** Why the session list is empty, or null when it has data. */
  sessionsNote: null,
  processSamples: 0,
  metricsError: null,
  paused: false,
  /** False while the panel is off screen; the process query waits for it. */
  visible: false,
  /** False while Nest is minimized or in the tray; nothing is read at all. */
  windowVisible: true,
  sortBy: 'cpu',
  /** Section id -> open state the user toggled; untouched ids use the defaults. */
  sections: new Map(),
  /** Panel id -> signature of the last tree sent, so an unchanged tree is skipped. */
  panelSignatures: Object.create(null),
  /** Signature of the last status bar item sent. */
  statusSignature: null,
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

/** Cuts text to `max` characters, marking the cut with an ellipsis. */
function clip(value, max) {
  var raw = typeof value === 'string' ? value : '';
  return raw.length > max ? raw.slice(0, max - 1) + '…' : raw;
}

/** An id safe inside a scoped section id: `[a-z0-9.-]`, no `..`, short enough to fit. */
function scopedId(value) {
  var raw = text(value)
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '');
  return raw.length > 0 ? raw.slice(0, 60) : 'unknown';
}

/** UTF-8 bytes of a string: the host counts the tree in bytes, not UTF-16 units. */
function utf8Bytes(value) {
  var bytes = 0;
  for (var i = 0; i < value.length; i += 1) {
    var code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** Every node of a tree, children included; the host counts them the same way. */
function countNodes(nodes) {
  var total = 0;
  for (var i = 0; i < nodes.length; i += 1) {
    total += 1;
    var node = nodes[i];
    if (node && Array.isArray(node.children)) total += countNodes(node.children);
  }
  return total;
}

/** The JSON the host would receive, or null when the value cannot be serialized. */
function serialize(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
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

/** The workspace API, or null when the host does not provide it (older Nest). */
function workspaceApi(nest) {
  return nest && nest.workspace && typeof nest.workspace.getSessions === 'function'
    ? nest.workspace
    : null;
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

/**
 * One session reading: the live tabs with their project, task, tab and harness
 * labels, plus the Nest descendants that belong to no session.
 */
function sampleSessions(nest) {
  var api = workspaceApi(nest);
  if (!api) return Promise.resolve();
  return Promise.resolve()
    .then(function () {
      return api.getSessions();
    })
    .then(
      function (snapshot) {
        if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.sessions)) {
          state.sessions = null;
          state.sessionsNote = 'The host returned no session list.';
          return;
        }
        state.sessions = snapshot;
        state.sessionsNote = null;
      },
      function (error) {
        state.sessions = null;
        state.sessionsNote = error instanceof Error ? error.message : String(error);
      },
    );
}

/**
 * One process reading, paired with the session list in the same tick: the tree
 * is built from that one pair of snapshots, and the host answers both from one
 * cached machine query.
 */
function sampleProcesses(nest) {
  var api = processesApi(nest);
  state.lastProcessAt = Date.now();
  if (!api) {
    state.processes = null;
    state.processesNote = 'This Nest version cannot list machine processes. Update Nest.';
    return sampleSessions(nest);
  }
  return Promise.all([
    Promise.resolve()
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
      ),
    sampleSessions(nest),
  ]).then(function () {
    return undefined;
  });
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

/** ------------------------ sections and their contents -------------------- */

/**
 * The open state of a section the user has not touched. The machine load is the
 * first thing the panel is for, so `Machine` opens with its CPU and memory
 * meters, their history sparklines and the disk readings; the groups are open
 * too, so the projects and their tasks show at once. Every detail (Electron
 * processes, tab processes, background, machine table) is on demand.
 */
function sectionDefaultOpen(sectionId) {
  if (sectionId === 'machine' || sectionId === 'nest-app' || sectionId === 'projects') return true;
  return false;
}

function sectionOpen(sectionId) {
  var known = state.sections.get(sectionId);
  return typeof known === 'boolean' ? known : sectionDefaultOpen(sectionId);
}

/** The section ids the tree can carry; a stray command argument is ignored. */
function knownSection(sectionId) {
  if (sectionId === 'machine' || sectionId === 'nest-app' || sectionId === 'nest-app.processes') {
    return true;
  }
  if (sectionId === 'projects' || sectionId === 'projects.details') return true;
  if (sectionId === 'nest-background' || sectionId === 'machine-processes') return true;
  return sectionId.indexOf('tab.') === 0;
}

/**
 * One collapsible group. A closed section carries no children at all: the host
 * counts every node of the tree it receives, so a folded subtree is not sent.
 * The header click only sends `system-monitor.toggle-section`; the host is
 * stateless and the next tree answers with the new `open`.
 */
function sectionNode(id, title, value, children, tone) {
  var open = sectionOpen(id);
  var node = {
    type: 'section',
    id: id,
    title: clip(title || 'Section', 120),
    open: open,
    command: 'system-monitor.toggle-section',
    args: { section: id },
    children: open ? children : [],
  };
  if (value) node.value = clip(value, 160);
  if (tone) node.tone = tone;
  return node;
}

function emptyTotals() {
  return { count: 0, cpu: 0, ram: 0, read: 0, write: 0 };
}

function addRowTotals(totals, row) {
  totals.count += 1;
  totals.cpu += count(row.cpuPercent);
  totals.ram += count(row.workingSetBytes);
  totals.read += count(row.diskReadBytesPerSec);
  totals.write += count(row.diskWriteBytesPerSec);
  return totals;
}

function addTotals(totals, other) {
  totals.count += other.count;
  totals.cpu += other.cpu;
  totals.ram += other.ram;
  totals.read += other.read;
  totals.write += other.write;
  return totals;
}

function totalsOf(rows) {
  var totals = emptyTotals();
  for (var i = 0; i < rows.length; i += 1) addRowTotals(totals, rows[i]);
  return totals;
}

/** `1.3 GB · 5 proc · 4.1% CPU`, plus the I/O rate for the bigger groups. */
function totalsText(totals, withDisk) {
  var value =
    bytes(totals.ram, true) +
    ' · ' +
    whole(totals.count) +
    ' proc · ' +
    decimal(totals.cpu) +
    '% CPU';
  if (withDisk) value += ' · ' + rate(totals.read + totals.write);
  return clip(value, 160);
}

/** One Projects table row: a project, task or tab with its compact totals. */
function projectTableRow(name, totals) {
  return {
    name: name,
    ram: bytes(totals.ram, true),
    proc: whole(totals.count),
    cpu: decimal(totals.cpu) + '%',
    io: rate(totals.read + totals.write),
  };
}

/** The value a sort key reads from a totals summary. */
function totalsSortValue(totals, key) {
  if (key === 'memory') return count(totals.ram);
  if (key === 'disk') return count(totals.read) + count(totals.write);
  return count(totals.cpu);
}

/**
 * Groups follow the same `CPU | Memory | Disk` choice as the rows, memory as
 * the secondary key so a column of zero CPU still has a stable order.
 */
function compareTotals(left, right) {
  var key = state.sortBy;
  var diff = totalsSortValue(right, key) - totalsSortValue(left, key);
  return diff !== 0 ? diff : count(right.ram) - count(left.ram);
}

/** Case-insensitive ascending label compare for the Name sort. */
function compareText(left, right) {
  var a = String(left || '').toLowerCase();
  var b = String(right || '').toLowerCase();
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Orders two group items: name ascending for `name`, else by their totals. */
function compareGroupItems(left, right, leftName, rightName) {
  if (state.sortBy === 'name') {
    return compareText(leftName, rightName) || compareTotals(left.totals, right.totals);
  }
  return compareTotals(left.totals, right.totals);
}

/** Process rows in the current sort order; memory breaks ties. */
function compareRows(left, right) {
  var key = state.sortBy;
  if (key === 'name') {
    return (
      compareText(shortName(left.name), shortName(right.name)) || count(left.pid) - count(right.pid)
    );
  }
  var diff = sortValue(right, key) - sortValue(left, key);
  return diff !== 0 ? diff : count(right.workingSetBytes) - count(left.workingSetBytes);
}

/** `cmd → node → codex`: the names of a tab's processes, root first. */
function chainText(rows) {
  if (rows.length === 0) return '';
  var names = [];
  for (var i = 0; i < rows.length && names.length < MAX_CHAIN_NAMES; i += 1) {
    names.push(shortName(rows[i].name));
  }
  var value = names.join(' → ');
  if (rows.length > names.length) value += ' → …';
  return clip(value, 160);
}

/**
 * Joins `workspace:sessions` with the process rows by pid. Every live session
 * owns its root process and everything below it (parent pids, one shared seen
 * set, the same first-come attribution the host does), and the host's
 * `backgroundPids` own the rest of the Nest tree.
 */
function workspaceModel() {
  var workspace = state.sessions;
  if (!workspace || !Array.isArray(workspace.sessions)) return null;
  var rows =
    state.processes && Array.isArray(state.processes.processes) ? state.processes.processes : [];
  var byPid = Object.create(null);
  var childrenOf = Object.create(null);
  for (var i = 0; i < rows.length; i += 1) {
    var row = rows[i];
    if (!row || typeof row.pid !== 'number') continue;
    if (!byPid[row.pid]) byPid[row.pid] = row;
    var parent = typeof row.parentPid === 'number' ? row.parentPid : 0;
    if (parent <= 0) continue;
    if (!childrenOf[parent]) childrenOf[parent] = [];
    childrenOf[parent].push(row);
  }

  var seen = Object.create(null);

  /** The root row and its descendants, root first, children in input order. */
  function walk(rootPid) {
    var root = byPid[rootPid];
    if (!root) return [];
    var owned = [];
    var stack = [root];
    while (stack.length > 0) {
      var current = stack.pop();
      if (!current || seen[current.pid]) continue;
      seen[current.pid] = true;
      owned.push(current);
      var kids = childrenOf[current.pid];
      if (!kids) continue;
      for (var k = kids.length - 1; k >= 0; k -= 1) {
        if (!seen[kids[k].pid]) stack.push(kids[k]);
      }
    }
    return owned;
  }

  var projects = [];
  var projectsById = Object.create(null);
  var tasks = [];
  var owners = Object.create(null);
  for (var s = 0; s < workspace.sessions.length; s += 1) {
    var session = workspace.sessions[s];
    if (!session || typeof session.rootPid !== 'number') continue;
    var owned = walk(session.rootPid);
    var projectId = text(session.projectId) || 'unknown';
    var taskId = text(session.taskId) || 'unknown';
    var project = projectsById[projectId];
    if (!project) {
      project = {
        id: projectId,
        name: text(session.projectName) || projectId,
        tasks: [],
        tasksById: Object.create(null),
        totals: emptyTotals(),
      };
      projectsById[projectId] = project;
      projects.push(project);
    }
    for (var ownedIndex = 0; ownedIndex < owned.length; ownedIndex += 1) {
      var ownedRow = owned[ownedIndex];
      if (ownedRow && typeof ownedRow.pid === 'number') owners[ownedRow.pid] = project.name;
    }
    var task = project.tasksById[taskId];
    if (!task) {
      task = {
        id: taskId,
        projectId: projectId,
        projectName: project.name,
        title: text(session.taskTitle) || taskId,
        tabs: [],
        totals: emptyTotals(),
      };
      project.tasksById[taskId] = task;
      project.tasks.push(task);
      tasks.push(task);
    }
    var tabTotals = totalsOf(owned);
    var tab = {
      id: text(session.sessionId) || 'session',
      title:
        (text(session.harnessLabel) || text(session.harnessId) || 'Session') +
        ' · ' +
        (text(session.title) || 'Session'),
      status: text(session.status) || 'unknown',
      rows: owned,
      totals: tabTotals,
      chain: chainText(owned),
    };
    task.tabs.push(tab);
    addTotals(task.totals, tabTotals);
    addTotals(project.totals, tabTotals);
  }

  for (var t = 0; t < tasks.length; t += 1) {
    tasks[t].tabs.sort(function (left, right) {
      return compareGroupItems(left, right, left.title, right.title);
    });
  }

  var totals = emptyTotals();
  for (var p = 0; p < projects.length; p += 1) addTotals(totals, projects[p].totals);

  var background = [];
  var seenBackground = Object.create(null);
  var backgroundPids = Array.isArray(workspace.backgroundPids) ? workspace.backgroundPids : [];
  for (var b = 0; b < backgroundPids.length; b += 1) {
    var pid = backgroundPids[b];
    if (typeof pid !== 'number' || seenBackground[pid]) continue;
    var backgroundRow = byPid[pid];
    if (!backgroundRow) continue;
    seenBackground[pid] = true;
    background.push(backgroundRow);
  }
  background.sort(compareRows);
  for (var backgroundIndex = 0; backgroundIndex < background.length; backgroundIndex += 1) {
    owners[background[backgroundIndex].pid] = 'Nest background';
  }

  return {
    projects: projects,
    projectsById: projectsById,
    tasks: tasks,
    owners: owners,
    totals: totals,
    background: background,
    backgroundTotals: totalsOf(background),
  };
}

/** One table row for a process; the same columns for every process table. */
function processTableRow(item) {
  return {
    name: shortName(item.name),
    pid: whole(item.pid),
    cpu: one(item.cpuPercent) + '%',
    ram: bytes(item.workingSetBytes, true),
    read: rate(item.diskReadBytesPerSec),
    write: rate(item.diskWriteBytesPerSec),
  };
}

/** Pid -> group label for the machine table; no entry means "not Nest". */
function processOwnerMap(model) {
  var owners = Object.create(null);
  var app =
    state.metrics && state.metrics.app && Array.isArray(state.metrics.app.processes)
      ? state.metrics.app.processes
      : [];
  for (var i = 0; i < app.length; i += 1) {
    var own = app[i];
    if (own && typeof own.pid === 'number' && own.pid > 0) owners[own.pid] = 'Nest app';
  }
  if (model && model.owners) {
    Object.keys(model.owners).forEach(function (pid) {
      owners[pid] = model.owners[pid];
    });
  }
  return owners;
}

/** A table row plus the machine table's Group cell: the group or an em dash. */
function machineTableRow(item, owners) {
  var row = processTableRow(item);
  var owner = owners ? owners[item.pid] : '';
  row.group = owner ? clip(owner, 16) : '—';
  return row;
}

/** A table of at most `maxRows` process rows in the current sort order. */
function processTable(rows, maxRows, emptyText) {
  var sorted = rows.slice().sort(compareRows);
  var shown = sorted.slice(0, Math.max(0, maxRows));
  return {
    type: 'table',
    columns: PROCESS_COLUMNS,
    rows: shown.map(processTableRow),
    emptyText: emptyText || 'No process data.',
  };
}

function machineSection(metrics) {
  var cpu = percent(metrics.cpu && metrics.cpu.usagePercent);
  var ram = percent(metrics.memory && metrics.memory.usedPercent);
  var children = [cpuMeter(metrics), cpuSparkline(), memoryMeter(metrics), memorySparkline()];
  var disk = diskSpaceIndicator(metrics);
  if (disk) children.push(disk);
  children = children.concat(diskIoNodes());
  return sectionNode(
    'machine',
    'Machine',
    'CPU ' + one(cpu) + '% · RAM ' + Math.round(ram) + '%',
    children,
  );
}

/** The app's own Electron processes, busiest first, as table rows. */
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

/** The Electron processes of the app, for the `Electron processes` section. */
function nestOwnNodes() {
  var own = nestOwnRows();
  if (own.length === 0) {
    return [{ type: 'text', text: 'No Nest process data.', variant: 'caption', tone: 'muted' }];
  }
  return [
    {
      type: 'table',
      columns: [
        { key: 'name', label: 'Process' },
        { key: 'pid', label: 'PID', align: 'right' },
        { key: 'cpu', label: 'CPU', align: 'right' },
        { key: 'ram', label: 'RAM', align: 'right' },
      ],
      rows: own,
      emptyText: 'No Nest process data.',
    },
  ];
}

function nestAppSection(metrics) {
  var app = metrics.app && typeof metrics.app === 'object' ? metrics.app : {};
  var own = Array.isArray(app.processes) ? app.processes.length : 0;
  var processCount = typeof app.processCount === 'number' ? app.processCount : own;
  var value =
    bytes(app.totalWorkingSetBytes, true) +
    ' · ' +
    whole(processCount) +
    ' proc · ' +
    decimal(app.totalCpuPercent) +
    '% CPU';
  return sectionNode('nest-app', 'Nest app', value, [
    sectionNode(
      'nest-app.processes',
      'Electron processes',
      whole(processCount) + ' proc',
      nestOwnNodes(),
    ),
  ]);
}

var INDENT_TASK = '\u00A0\u00A0';
var INDENT_TAB = '\u00A0\u00A0\u00A0\u00A0';

function tabSection(tab, limits) {
  var rows = tab.rows;
  var children = [];
  if (rows.length === 0) {
    children.push({
      type: 'text',
      text: 'No processes right now.',
      variant: 'caption',
      tone: 'muted',
    });
  } else {
    children.push(processTable(rows, limits.tabRows, 'No process data.'));
    if (rows.length > limits.tabRows) {
      children.push({
        type: 'text',
        text: 'Showing ' + whole(limits.tabRows) + ' of ' + whole(rows.length) + ' processes.',
        variant: 'caption',
        tone: 'muted',
      });
    }
  }
  var id = 'tab.' + scopedId(tab.id);
  var value =
    rows.length > 0 ? totalsText(tab.totals, true) : tab.status || totalsText(tab.totals, true);
  return sectionNode(id, tab.title, value, [
    sectionNode(id + '.processes', 'Processes of the tab', tab.chain, children),
  ]);
}

function projectsSection(model, limits) {
  if (!model) {
    return sectionNode('projects', 'Projects', '', [
      {
        type: 'text',
        text: state.sessionsNote || 'Sampling sessions…',
        variant: 'caption',
        tone: 'muted',
      },
    ]);
  }

  var sorted = model.tasks.slice().sort(function (left, right) {
    return compareGroupItems(left, right, left.title, right.title);
  });
  if (sorted.length === 0) {
    return sectionNode('projects', 'Projects', '', [
      {
        type: 'text',
        text: 'No live sessions right now.',
        variant: 'caption',
        tone: 'muted',
      },
    ]);
  }

  // Projects appear in the order of their busiest task; their totals cover
  // every task of the project.
  var projectOrder = [];
  var projectTasks = Object.create(null);
  for (var i = 0; i < sorted.length; i += 1) {
    var task = sorted[i];
    var project = model.projectsById[task.projectId];
    if (!project) continue;
    if (!projectTasks[project.id]) {
      projectTasks[project.id] = [];
      projectOrder.push(project);
    }
    projectTasks[project.id].push(task);
  }
  projectOrder.sort(function (left, right) {
    return compareGroupItems(left, right, left.name, right.name);
  });

  var rows = [];
  for (var p = 0; p < projectOrder.length; p += 1) {
    var entry = projectOrder[p];
    rows.push(projectTableRow(entry.name, entry.totals));
    var list = projectTasks[entry.id];
    for (var t = 0; t < list.length; t += 1) {
      var taskItem = list[t];
      rows.push(
        projectTableRow(
          INDENT_TASK + taskItem.projectName + ' / ' + taskItem.title,
          taskItem.totals,
        ),
      );
      for (var b = 0; b < taskItem.tabs.length; b += 1) {
        rows.push(projectTableRow(INDENT_TAB + taskItem.tabs[b].title, taskItem.tabs[b].totals));
      }
    }
  }

  var children = [];
  var shown = rows.slice(0, MAX_PROJECT_ROWS);
  children.push({
    type: 'table',
    columns: PROJECT_COLUMNS,
    rows: shown,
    emptyText: 'No session data.',
  });
  if (rows.length > shown.length) {
    children.push({
      type: 'text',
      text: 'Showing ' + whole(shown.length) + ' of ' + whole(rows.length) + ' groups.',
      variant: 'caption',
      tone: 'muted',
    });
  }

  var detailsChildren = [];
  var taskCount = Math.min(sorted.length, limits.tasks);
  for (var d = 0; d < taskCount; d += 1) {
    var detailsTabs = sorted[d].tabs.slice(0, limits.tabs);
    for (var k = 0; k < detailsTabs.length; k += 1) {
      detailsChildren.push(tabSection(detailsTabs[k], limits));
    }
  }
  children.push(sectionNode('projects.details', 'Tab processes', '', detailsChildren));

  return sectionNode('projects', 'Projects', totalsText(model.totals, true), children);
}

function backgroundSection(model, limits) {
  if (!model) {
    return sectionNode('nest-background', 'Nest background', '', [
      {
        type: 'text',
        text: state.sessionsNote || 'Sampling sessions…',
        variant: 'caption',
        tone: 'muted',
      },
    ]);
  }
  var rows = model.background;
  var shown = Math.max(0, limits.backgroundRows);
  var children = [];
  if (rows.length === 0) {
    children.push({
      type: 'text',
      text: 'Nothing right now — git, helpers and conhost appear here while they run.',
      variant: 'caption',
      tone: 'muted',
    });
  } else {
    children.push(processTable(rows, shown, 'No process data.'));
    if (rows.length > shown) {
      children.push({
        type: 'text',
        text: 'Showing ' + whole(shown) + ' of ' + whole(rows.length) + ' processes.',
        variant: 'caption',
        tone: 'muted',
      });
    }
  }
  return sectionNode(
    'nest-background',
    'Nest background',
    rows.length > 0 ? totalsText(model.backgroundTotals, true) : 'Nothing right now',
    children,
  );
}

/** `1.2 GB · 62 proc · 3.8% CPU`: the combined Nest line, compact enough not to wrap. */
function nestTotalsText(totals) {
  return clip(
    bytes(totals.ram, true) +
      ' · ' +
      whole(totals.count) +
      ' proc · ' +
      decimal(totals.cpu) +
      '% CPU',
    160,
  );
}

/** Electron totals plus every session and background row. */
function nestTotals(metrics, model) {
  var app = metrics && metrics.app && typeof metrics.app === 'object' ? metrics.app : {};
  var totals = emptyTotals();
  totals.count =
    typeof app.processCount === 'number' && app.processCount > 0 ? app.processCount : 0;
  totals.cpu = count(app.totalCpuPercent);
  totals.ram = count(app.totalWorkingSetBytes);
  if (model) {
    addTotals(totals, model.totals);
    addTotals(totals, model.backgroundTotals);
  }
  return totals;
}

function machineProcessesSection(limits, model) {
  var total =
    state.processes && Array.isArray(state.processes.processes)
      ? state.processes.processes.length
      : 0;
  return sectionNode(
    'machine-processes',
    'Machine processes',
    'By ' + SORTS[state.sortBy].label + ' · ' + whole(total) + ' proc',
    processNodes(limits.machineRows, processOwnerMap(model)),
  );
}

/** The full panel for a live sample, before the budget pass measures it. */
function buildPanelTree(metrics, model, limits) {
  var nodes = headerNodes(metrics).concat(actionNodes());
  nodes.push({ type: 'divider' });
  nodes.push(machineSection(metrics));
  if (state.settings.showNestTree) {
    nodes.push({
      type: 'indicator',
      label: 'Nest total',
      value: nestTotalsText(nestTotals(metrics, model)),
      tone: 'accent',
    });
    nodes.push(nestAppSection(metrics));
    nodes.push(projectsSection(model, limits));
    nodes.push(backgroundSection(model, limits));
  }
  if (state.settings.showProcesses) nodes.push(machineProcessesSection(limits, model));
  nodes.push({ type: 'divider' });
  nodes.push({
    type: 'text',
    text: (state.paused ? 'Paused · ' : '') + 'Last sampled ' + clock(metrics.sampledAt),
    variant: 'caption',
    tone: 'muted',
  });
  return nodes;
}

/** Folds sections: fewer tabs per task, then fewer task groups. */
function foldSections(limits) {
  if (limits.tabs > 0) {
    limits.tabs = Math.floor(limits.tabs / 2);
    return true;
  }
  if (limits.tasks > 1) {
    limits.tasks = Math.max(1, Math.floor(limits.tasks / 2));
    return true;
  }
  return false;
}

/** Drops rows before sections: tab tables, the background table, then the machine table. */
function trimRows(limits) {
  if (limits.tabRows > 0) {
    limits.tabRows = Math.floor(limits.tabRows / 2);
    return true;
  }
  if (limits.backgroundRows > 0) {
    limits.backgroundRows = Math.floor(limits.backgroundRows / 2);
    return true;
  }
  if (limits.machineRows > 0) {
    limits.machineRows = Math.floor(limits.machineRows / 2);
    return true;
  }
  return false;
}

/** A one-line panel for the unlikely tree that still cannot fit the budget. */
function minimalNodes(metrics) {
  var nodes = headerNodes(metrics);
  nodes.push({
    type: 'text',
    text: 'The resource tree is too large to show. Collapse some sections and try again.',
    variant: 'caption',
    tone: 'muted',
  });
  return nodes;
}

/**
 * The panel tree for a live sample, measured against the host budget. Rows go
 * first, then tabs and task groups; a tree that still does not fit falls back
 * to the header, so the host never refuses the whole panel.
 */
function metricNodes(metrics) {
  var model = workspaceModel();
  var limits = {
    tasks: MAX_TASK_GROUPS,
    tabs: MAX_TABS_PER_TASK,
    tabRows: MAX_TAB_ROWS,
    backgroundRows: MAX_BACKGROUND_ROWS,
    machineRows: state.settings.maxProcesses,
  };
  var tree = buildPanelTree(metrics, model, limits);
  for (var guard = 0; guard < 40; guard += 1) {
    var nodes = countNodes(tree);
    var serialized = serialize(tree);
    var size = serialized === null ? Infinity : utf8Bytes(serialized);
    if (nodes <= MAX_UI_NODES && size <= MAX_UI_BYTES) return tree;
    // Too many nodes: fold sections. Too many bytes: drop rows, then sections.
    var changed;
    if (nodes > MAX_UI_NODES) changed = foldSections(limits) || trimRows(limits);
    else changed = trimRows(limits) || foldSections(limits);
    if (!changed) break;
    tree = buildPanelTree(metrics, model, limits);
  }
  return minimalNodes(metrics);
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
  list.sort(compareRows);
  return list;
}

function processRows(maxRows, owners) {
  return sortedProcesses()
    .slice(0, Math.max(0, maxRows))
    .map(function (item) {
      return machineTableRow(item, owners);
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
function processNodes(maxRows, owners) {
  var groups = owners || Object.create(null);
  var nodes = [];
  var rows = processRows(maxRows, groups);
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
    columns: MACHINE_COLUMNS,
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

/** Sends a panel tree only when its signature differs from the last one sent. */
function setPanel(nest, nodes) {
  var key = serialize(nodes);
  if (key !== null && state.panelSignatures[PANEL_ID] === key) return;
  if (key !== null) state.panelSignatures[PANEL_ID] = key;
  nest.panels.set(PANEL_ID, nodes);
}

function render(nest) {
  // A hidden panel keeps its last tree: the status bar still gets the numbers,
  // but nothing is sent for a tab nobody looks at.
  if (state.visible && state.windowVisible) {
    if (!workspaceApi(nest)) {
      // An older host has no sessions to group: say so instead of sending a tree
      // that would only repeat the machine numbers.
      setPanel(
        nest,
        errorNodes(
          'This Nest version cannot group sessions. Update Nest to see resources by project, task and tab.',
        ),
      );
    } else if (state.metrics) {
      setPanel(nest, metricNodes(state.metrics));
    } else if (state.metricsError) {
      setPanel(nest, errorNodes(state.metricsError));
    } else {
      setPanel(nest, placeholderNodes());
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

/** Sends the status bar item only when its text, tooltip or tone changed. */
function setStatusBar(nest, item) {
  var key = serialize(item);
  if (key !== null && state.statusSignature === key) return;
  if (key !== null) state.statusSignature = key;
  nest.statusBar.set(item);
}

function renderStatusBar(nest) {
  if (!state.metrics) {
    setStatusBar(nest, {
      id: STATUS_ID,
      text: state.paused ? 'Monitor paused' : 'CPU — · RAM —',
      tooltip: 'Click to open Resources panel',
      panel: PANEL_ID,
      tone: 'neutral',
    });
    return;
  }
  var summary = statusHint();
  setStatusBar(nest, {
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

/** Flips one section; the host is stateless and the next tree carries `open`. */
function toggleSection(nest, args) {
  var sectionId = args && typeof args.section === 'string' ? args.section : '';
  if (!sectionId || sectionId.length > 80 || !knownSection(sectionId)) return;
  state.sections.set(sectionId, !sectionOpen(sectionId));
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
    nest.commands.register('system-monitor.toggle-section', function (args) {
      toggleSection(nest, args);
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
