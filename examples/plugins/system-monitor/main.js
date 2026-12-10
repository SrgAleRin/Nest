/**
 * System Monitor — a sandboxed plugin that watches the machine and the app.
 *
 * It samples CPU, memory, disk and the Nest processes through the host's
 * `nest.system.getMetrics()` and redraws two surfaces from that one snapshot:
 * a `Resources` panel with meters and history sparklines, and a status bar item
 * that reads `CPU 18% · RAM 58%`. Polling is driven by `pollIntervalSec`.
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
var MAX_PROCESSES = 15;
var MAX_CORES = 64;
var NOTIFY_COOLDOWN_MS = 60000;

var DEFAULTS = {
  pollIntervalSec: 2,
  cpuWarnPercent: 70,
  cpuDangerPercent: 90,
  ramWarnPercent: 75,
  ramDangerPercent: 90,
  showPerCore: true,
  showProcesses: true,
  notifyHighLoad: false,
};

var state = {
  settings: DEFAULTS,
  metrics: null,
  error: null,
  paused: false,
  cpuHistory: [],
  ramHistory: [],
  timer: null,
  inFlight: false,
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

/** Sizes for meters (`18.4 GB`) and status bar (`420 MB`). */
function bytes(value, compact) {
  var raw = typeof value === 'number' && Number.isFinite(value) ? value : 0;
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

/* -------------------------------- settings -------------------------------- */

function readSettings(raw) {
  var values = raw && typeof raw === 'object' ? raw : {};
  var cpuWarn = number(values.cpuWarnPercent, DEFAULTS.cpuWarnPercent, 10, 99);
  var cpuDanger = number(values.cpuDangerPercent, DEFAULTS.cpuDangerPercent, 20, 100);
  var ramWarn = number(values.ramWarnPercent, DEFAULTS.ramWarnPercent, 10, 99);
  var ramDanger = number(values.ramDangerPercent, DEFAULTS.ramDangerPercent, 20, 100);
  return {
    pollIntervalSec: number(values.pollIntervalSec, DEFAULTS.pollIntervalSec, 1, 60),
    cpuWarnPercent: cpuWarn,
    // A danger line below its warn line would never fire; lift it to at least warn.
    cpuDangerPercent: Math.max(cpuWarn, cpuDanger),
    ramWarnPercent: ramWarn,
    ramDangerPercent: Math.max(ramWarn, ramDanger),
    showPerCore: bool(values.showPerCore, DEFAULTS.showPerCore),
    showProcesses: bool(values.showProcesses, DEFAULTS.showProcesses),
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
  list.push(percent(value));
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

function clearTimer() {
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}

/** Schedules the next tick only when polling is on; never overlaps requests. */
function schedule(nest) {
  clearTimer();
  if (state.paused) return;
  var delay = Math.max(1, state.settings.pollIntervalSec) * 1000;
  state.timer = setTimeout(function () {
    state.timer = null;
    tick(nest);
  }, delay);
}

/** One sample, then render, then schedule the next one. */
function tick(nest) {
  if (state.paused) return;
  if (state.inFlight) return;
  var api = metricsApi(nest);
  if (!api) {
    state.error =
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
    .then(
      function (metrics) {
        state.inFlight = false;
        if (metrics && typeof metrics === 'object') {
          state.metrics = metrics;
          state.error = null;
          pushHistory(state.cpuHistory, metrics.cpu && metrics.cpu.usagePercent);
          pushHistory(state.ramHistory, metrics.memory && metrics.memory.usedPercent);
          maybeNotify(nest);
        }
        render(nest);
        schedule(nest);
      },
      function (error) {
        state.inFlight = false;
        state.error = error instanceof Error ? error.message : String(error);
        render(nest);
        schedule(nest);
      },
    );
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

function diskMeter(metrics) {
  var disk = metrics.disk;
  if (!disk || typeof disk !== 'object') return null;
  return {
    type: 'meter',
    label: 'Disk (' + text(disk.mount) + ')',
    value: bytes(disk.freeBytes) + ' free / ' + bytes(disk.totalBytes),
    percent: Math.round(percent(disk.usedPercent)),
    tone: 'accent',
  };
}

function appIndicator(metrics) {
  var app = metrics.app && typeof metrics.app === 'object' ? metrics.app : {};
  var processes = Array.isArray(app.processes) ? app.processes.length : 0;
  var count = typeof app.processCount === 'number' ? app.processCount : processes;
  return {
    type: 'indicator',
    label: 'Nest App',
    value:
      bytes(app.totalWorkingSetBytes, true) +
      ' · ' +
      whole(count) +
      ' proc · ' +
      decimal(app.totalCpuPercent) +
      '% CPU',
    tone: 'accent',
  };
}

function coresTable(metrics) {
  var cores = Array.isArray(metrics.cpu.cores) ? metrics.cpu.cores.slice(0, MAX_CORES) : [];
  // Above four cores, pair two cores per row so the table stays compact.
  if (cores.length > 4) {
    var half = Math.ceil(cores.length / 2);
    var paired = [];
    for (var index = 0; index < half; index += 1) {
      var left = cores[index];
      var right = cores[index + half];
      paired.push({
        c1: '#' + whole(left.core),
        l1: one(left.usagePercent) + '%',
        c2: right ? '#' + whole(right.core) : '',
        l2: right ? one(right.usagePercent) + '%' : '',
      });
    }
    return {
      type: 'table',
      columns: [
        { key: 'c1', label: 'Core' },
        { key: 'l1', label: 'Load', align: 'right' },
        { key: 'c2', label: 'Core' },
        { key: 'l2', label: 'Load', align: 'right' },
      ],
      rows: paired,
      emptyText: 'No per-core data.',
    };
  }
  var rows = cores.map(function (core) {
    return { core: '#' + whole(core.core), load: one(core.usagePercent) + '%' };
  });
  return {
    type: 'table',
    columns: [
      { key: 'core', label: 'Core' },
      { key: 'load', label: 'Load', align: 'right' },
    ],
    rows: rows,
    emptyText: 'No per-core data.',
  };
}

/** `type · name` so Utility processes are distinguishable, capped to 32 chars. */
function processLabel(item) {
  var type = text(item.type) || '—';
  var name = text(item.name);
  var label = name ? type + ' · ' + name : type;
  return label.length > 32 ? label.slice(0, 31) + '…' : label;
}

function processesTable(metrics) {
  var app = metrics.app && typeof metrics.app === 'object' ? metrics.app : {};
  var list = Array.isArray(app.processes) ? app.processes.slice() : [];
  list.sort(function (left, right) {
    var diff = (right.workingSetBytes || 0) - (left.workingSetBytes || 0);
    return diff !== 0 ? diff : (right.cpuPercent || 0) - (left.cpuPercent || 0);
  });
  var rows = list.slice(0, MAX_PROCESSES).map(function (item) {
    return {
      pid: whole(item.pid),
      type: processLabel(item),
      cpu: decimal(item.cpuPercent) + '%',
      ram: bytes(item.workingSetBytes, true),
    };
  });
  return {
    type: 'table',
    columns: [
      { key: 'pid', label: 'PID' },
      { key: 'type', label: 'Type' },
      { key: 'cpu', label: 'CPU', align: 'right' },
      { key: 'ram', label: 'RAM', align: 'right' },
    ],
    rows: rows,
    emptyText: 'No process data.',
  };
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
  var disk = diskMeter(metrics);
  if (disk) nodes.push(disk);
  nodes.push(appIndicator(metrics));
  if (state.settings.showPerCore) {
    nodes.push({ type: 'divider' });
    nodes.push(coresTable(metrics));
  }
  if (state.settings.showProcesses) {
    nodes.push({ type: 'divider' });
    nodes.push(processesTable(metrics));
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
  if (state.metrics) {
    nest.panels.set(PANEL_ID, metricNodes(state.metrics));
  } else if (state.error) {
    nest.panels.set(PANEL_ID, errorNodes(state.error));
  } else {
    nest.panels.set(PANEL_ID, placeholderNodes());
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
  var parts = [
    'CPU ' + one(metrics.cpu && metrics.cpu.usagePercent) + '%',
    'RAM ' + bytes(memory.usedBytes, true) + ' / ' + bytes(memory.totalBytes, true),
  ];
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
    tick(nest);
  } else {
    render(nest);
  }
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

    nest.onSettingsChange(function (raw) {
      state.settings = readSettings(raw);
      render(nest);
      if (!state.paused) tick(nest);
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
        return tick(nest);
      });
  },
};
