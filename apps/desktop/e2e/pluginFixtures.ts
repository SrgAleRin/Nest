import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Plugin packages the sandbox specs write into their temporary folder.
 *
 * The two pilots in `examples/plugins` are the happy path; everything here is
 * deliberately badly behaved — probing what a sandbox can reach, hanging a
 * command, or asking for one permission more than the version before it — so a
 * spec can prove the host contains it instead of the window.
 */

interface PackageInput {
  /** Folder to write the package into. */
  dir: string;
  manifest: Record<string, unknown>;
  main: string;
}

function writePackage({ dir, manifest, main }: PackageInput): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'nest-plugin.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(path.join(dir, 'main.js'), main, 'utf8');
  return dir;
}

/**
 * A plugin that reports what its sandbox can actually reach: `require`,
 * `process`, `window.nest`, a direct `fetch`, `window.open`, and two HTTPS
 * requests the manifest never granted. Every line is the probe's own
 * observation, so the assertions describe the sandbox, not the wording of it.
 */
export function writeEscapeProbe(dir: string): string {
  return writePackage({
    dir,
    manifest: {
      manifestVersion: 2,
      id: 'escape-probe',
      name: 'Escape Probe',
      version: '0.1.0',
      description: 'Reports what a sandboxed plugin can reach.',
      execution: 'sandbox',
      pluginApi: 1,
      main: 'main.js',
      engines: { nest: '*' },
      capabilities: [{ kind: 'storage:own' }, { kind: 'net:https', hosts: ['example.com'] }],
      contributes: {
        panels: [{ id: 'probe', title: 'Probe', icon: 'info' }],
        commands: [{ id: 'probe.run', title: 'Escape Probe: Run checks' }],
      },
    },
    main: `/**
 * Escape probe: every line below is what this sandbox observed.
 */

var results = [];

function line(label, value) {
  results.push({ type: 'text', text: label + ': ' + value, variant: 'mono' });
}

function errorText(error) {
  if (!error) return 'no error';
  return typeof error.message === 'string' ? error.message : String(error);
}

function hasWindow() {
  return typeof window !== 'undefined' && window !== null;
}

function hasWindowNest() {
  return hasWindow() && typeof window.nest !== 'undefined' && window.nest !== null;
}

async function probeFetch() {
  if (typeof fetch !== 'function') return 'absent';
  try {
    var response = await fetch('https://example.com/');
    return 'allowed (' + response.status + ')';
  } catch (error) {
    return 'blocked';
  }
}

function probeWindowOpen() {
  if (!hasWindow()) return 'no-window';
  try {
    var opened = window.open('https://example.com/', '_blank');
    return opened === null || opened === undefined ? 'null' : 'opened';
  } catch (error) {
    return 'blocked';
  }
}

async function probeRequest(nest, url) {
  try {
    var response = await nest.net.httpsRequest({ url: url });
    return 'allowed (' + response.status + ')';
  } catch (error) {
    return 'rejected (' + errorText(error) + ')';
  }
}

async function run(nest) {
  results = [];
  line('require', typeof require);
  line('process', typeof process);
  line('window.nest', hasWindowNest() ? 'present' : 'absent');
  line('direct fetch', await probeFetch());
  line('window.open', probeWindowOpen());
  line('httpsRequest evil.example.com', await probeRequest(nest, 'https://evil.example.com/collect'));
  line('httpsRequest 127.0.0.1', await probeRequest(nest, 'http://127.0.0.1:9/'));
  nest.panels.set('probe', [{ type: 'text', text: 'Sandbox escape probe', variant: 'title' }].concat(results));
}

module.exports = {
  activate: function (nest) {
    nest.commands.register('probe.run', function () {
      return run(nest);
    });
    nest.panels.set('probe', [
      { type: 'text', text: 'Sandbox escape probe', variant: 'title' },
      { type: 'text', text: 'Running the checks…', variant: 'caption', tone: 'muted' },
    ]);
    run(nest);
  },
};
`,
  });
}

/**
 * A plugin whose commands misbehave on purpose: one never settles, one throws.
 * A host that faults it must keep the rest of the window — including a live
 * terminal — untouched.
 */
export function writeHangProbe(dir: string): string {
  return writePackage({
    dir,
    manifest: {
      manifestVersion: 2,
      id: 'crash-hang',
      name: 'Crash Hang',
      version: '0.1.0',
      description: 'Hangs and throws on command.',
      execution: 'sandbox',
      pluginApi: 1,
      main: 'main.js',
      engines: { nest: '*' },
      capabilities: [],
      contributes: {
        panels: [{ id: 'hang', title: 'Hang', icon: 'gauge' }],
        commands: [
          { id: 'hang.forever', title: 'Crash Hang: Hang forever' },
          { id: 'hang.throw', title: 'Crash Hang: Throw now' },
        ],
      },
    },
    main: `/**
 * Crash hang: a command that never settles and a command that throws.
 */

function never() {
  return new Promise(function () {});
}

module.exports = {
  activate: function (nest) {
    nest.panels.set('hang', [
      { type: 'text', text: 'Crash and hang probe', variant: 'title' },
      {
        type: 'text',
        text: 'Both commands misbehave on purpose.',
        variant: 'caption',
        tone: 'muted',
      },
      {
        type: 'stack',
        direction: 'horizontal',
        gap: 'sm',
        children: [
          { type: 'button', label: 'Hang forever', command: 'hang.forever', variant: 'primary' },
          { type: 'button', label: 'Throw now', command: 'hang.throw' },
        ],
      },
    ]);

    nest.commands.register('hang.forever', function () {
      return never();
    });
    nest.commands.register('hang.throw', function () {
      throw new Error('probe failure');
    });
  },
};
`,
  });
}

/**
 * A plugin that keeps an HTTPS request and a command in flight forever, so a
 * spec can disable it mid-request and watch the slots come down at once.
 */
export function writeSlowProbe(dir: string): string {
  return writePackage({
    dir,
    manifest: {
      manifestVersion: 2,
      id: 'slow-probe',
      name: 'Slow Probe',
      version: '0.1.0',
      description: 'Keeps a request and a command in flight.',
      execution: 'sandbox',
      pluginApi: 1,
      main: 'main.js',
      engines: { nest: '*' },
      capabilities: [{ kind: 'net:https', hosts: ['example.com'] }],
      contributes: {
        panels: [{ id: 'slow', title: 'Slow', icon: 'gauge' }],
        commands: [{ id: 'slow.refresh', title: 'Slow Probe: Refresh slowly' }],
        statusBarItems: [
          {
            id: 'slow.status',
            text: 'Slow: idle',
            command: 'slow.refresh',
            tone: 'neutral',
          },
        ],
      },
    },
    main: `/**
 * Slow probe: a request plus a command that never settle.
 */

function never() {
  return new Promise(function () {});
}

module.exports = {
  activate: function (nest) {
    nest.panels.set('slow', [
      { type: 'text', text: 'Slow probe', variant: 'title' },
      {
        type: 'text',
        text: 'Refreshing keeps a request and a command in flight.',
        variant: 'caption',
        tone: 'muted',
      },
      {
        type: 'stack',
        direction: 'horizontal',
        gap: 'sm',
        children: [{ type: 'button', label: 'Refresh slowly', command: 'slow.refresh' }],
      },
    ]);
    nest.statusBar.set({ id: 'slow.status', text: 'Slow: idle', command: 'slow.refresh' });

    nest.commands.register('slow.refresh', function () {
      nest.statusBar.set({ id: 'slow.status', text: 'Slow: refreshing', tone: 'accent' });
      var request = Promise.resolve()
        .then(function () {
          return nest.net.httpsRequest({ url: 'https://example.com/slow' });
        })
        .catch(function () {
          return null;
        });
      return request.then(function () {
        return never();
      });
    });
  },
};
`,
  });
}

/**
 * The Hello Panel of `examples/plugins` as a `0.2.0` update that asks for one
 * more permission: the same code, a wider capability set. The host must treat it
 * as a new consent question instead of keeping the old approval.
 */
export function writeHelloPanelUpdate(destDir: string, sourceDir: string): string {
  const manifest = JSON.parse(readFileSync(path.join(sourceDir, 'nest-plugin.json'), 'utf8')) as {
    version: string;
    capabilities: unknown[];
    [key: string]: unknown;
  };
  manifest.version = '0.2.0';
  manifest.capabilities = [
    ...manifest.capabilities,
    { kind: 'net:https', hosts: ['api.example.com'] },
  ];
  mkdirSync(destDir, { recursive: true });
  writeFileSync(
    path.join(destDir, 'nest-plugin.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  cpSync(path.join(sourceDir, 'main.js'), path.join(destDir, 'main.js'));
  return destDir;
}
