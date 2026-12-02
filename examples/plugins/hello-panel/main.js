/**
 * Hello Panel — the reference sandboxed plugin.
 *
 * The host runs this file as the body of `(function (module, exports, nest) { … })`,
 * so there is no wrapper here and no `require`: the only thing a plugin can
 * touch is the `nest` object handed to `activate`. Everything it contributes is
 * declarative — a panel is a tree of known nodes, never markup — and the counter
 * it keeps lives in its own storage namespace.
 *
 * The greeting comes from the plugin's own settings, and `onSettingsChange`
 * re-renders the moment the user saves a new one, without a restart.
 */

/* global module */

var STORAGE_KEY = 'count';
var DEFAULT_GREETING = 'Hello from Nest sandbox';

var state = {
  count: 0,
  greeting: DEFAULT_GREETING,
};

/** A settings value as text; anything else falls back to the default greeting. */
function readGreeting(settings) {
  if (!settings || typeof settings !== 'object') return DEFAULT_GREETING;
  var value = settings.greeting;
  if (typeof value !== 'string') return DEFAULT_GREETING;
  var trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : DEFAULT_GREETING;
}

/** A stored counter as a whole number; anything else is zero. */
function readCount(value) {
  var parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.min(Math.floor(parsed), 1_000_000);
}

/** Draws the panel and the status bar item from the current state. */
function render(nest) {
  nest.panels.set('hello', [
    { type: 'text', text: state.greeting, variant: 'title' },
    {
      type: 'text',
      text: 'This panel is a tree of known nodes. The host draws it; the plugin never sends markup.',
      variant: 'caption',
      tone: 'muted',
    },
    { type: 'indicator', label: 'Clicks', value: String(state.count), tone: 'accent' },
    { type: 'divider' },
    {
      type: 'stack',
      direction: 'horizontal',
      gap: 'sm',
      children: [
        { type: 'button', label: 'Increment', command: 'hello.increment', variant: 'primary' },
        { type: 'button', label: 'Reset', command: 'hello.reset', variant: 'ghost' },
      ],
    },
  ]);

  nest.statusBar.set({
    id: 'hello.counter',
    text: 'Hello: ' + state.count,
    tooltip: 'Click to increment Hello Panel counter',
    command: 'hello.increment',
    tone: 'accent',
  });
}

/** Writes the counter into the plugin's own storage; a failed write is not fatal. */
function persist(nest) {
  Promise.resolve()
    .then(function () {
      return nest.storage.set(STORAGE_KEY, state.count);
    })
    .catch(function (error) {
      // The panel already shows the new value, so the counter stays usable.
      void error;
    });
}

function increment(nest) {
  state.count = readCount(state.count + 1);
  persist(nest);
  render(nest);
}

function reset(nest) {
  state.count = 0;
  persist(nest);
  render(nest);
}

/** Restores the counter and the greeting from the previous session. */
function restore(nest) {
  Promise.all([
    Promise.resolve()
      .then(function () {
        return nest.storage.get(STORAGE_KEY);
      })
      .catch(function () {
        return null;
      }),
    Promise.resolve()
      .then(function () {
        return nest.settings.get();
      })
      .catch(function () {
        return {};
      }),
  ]).then(function (values) {
    state.count = readCount(values[0]);
    state.greeting = readGreeting(values[1]);
    render(nest);
  });
}

module.exports = {
  activate: function (nest) {
    nest.commands.register('hello.increment', function () {
      increment(nest);
    });
    nest.commands.register('hello.reset', function () {
      reset(nest);
    });

    nest.onSettingsChange(function (settings) {
      state.greeting = readGreeting(settings);
      render(nest);
    });

    // The declared text is the first paint; the stored counter replaces it.
    render(nest);
    restore(nest);
  },
};
