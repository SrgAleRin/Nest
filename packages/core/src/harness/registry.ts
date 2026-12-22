import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isShellHarnessId,
  SHELL_HARNESS_PREFIX,
  type AppSettings,
  type HarnessId,
  type HarnessProfile,
} from '@nest/shared';
import { NestError } from '../errors.js';
import { splitArgs } from './args.js';
import type { PasteInputMode } from './paste.js';

export interface HarnessRegistryOptions {
  fakeHarnessScript: string;
  /** Dev fallback used when the persisted custom command is empty. */
  customCommand?: string;
  /** Read at call time so a settings change applies without a restart. */
  getSettings?: () => Pick<
    AppSettings,
    'disabledHarnesses' | 'customCommand' | 'harnessArgs' | 'shellCommand' | 'customShells'
  >;
  /** `$DSH_HOME/profiles`; defaults to `DSH_HOME` or `~/.dsh`. Tests point it at a fixture. */
  dshHome?: string;
  /** Platform the registry describes; defaults to the host so tests can simulate Windows. */
  platform?: NodeJS.Platform;
  /** Environment for PATH lookups and shell defaults; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/** Profiles without confirmed bracketed-paste handling, also for stored sessions. */
const PLAIN_LINE_IDS: ReadonlySet<string> = new Set(['custom']);

/** Windows shells offered next to the default `shell` profile. */
const WINDOWS_SHELL_PROFILES = [
  {
    id: 'shell:cmd',
    label: 'Command Prompt',
    command: 'cmd.exe',
    description: 'cmd.exe in the task workspace',
  },
  {
    id: 'shell:pwsh',
    label: 'PowerShell 7',
    command: 'pwsh',
    description: 'pwsh in the task workspace',
  },
  {
    id: 'shell:powershell',
    label: 'Windows PowerShell',
    command: 'powershell.exe',
    description: 'powershell.exe in the task workspace',
  },
] as const;

interface Definition {
  id: HarnessId;
  label: string;
  description: string;
  command: string;
  args: string[];
  resumeArgs: string[];
  source: 'builtin' | 'custom';
  /**
   * How multi-line text (a review note, a pasted block) goes into this CLI.
   *
   * `bracketed-paste` is the default for agent TUIs: they enable `CSI 200~`
   * mode, so the whole note arrives as one input and a single Enter submits
   * it. Profiles without confirmed bracketed-paste handling get `line`, which
   * writes no escape sequences and submits each line with `\r`.
   */
  inputMode: PasteInputMode;
}

export class HarnessRegistry {
  private readonly cache = new Map<string, boolean>();
  /**
   * Filenames of every `PATH` directory, read once with one `readdirSync`
   * each. A lookup then costs no syscalls per candidate command instead of
   * `PATH` directories × `PATHEXT` suffixes `statSync` calls.
   */
  private pathIndex: Map<string, Set<string> | null> | null = null;
  private readonly builtins: Definition[];
  private readonly fallbackCustomCommand: string;
  /**
   * Profile the `dsh` launcher boots. Deepseek's CLI refuses to start without
   * `--profile <name>`, and the shipped name is not stable (`tui` in the docs,
   * `dsh-tui` in some releases), so it is read from the profiles directory.
   */
  private readonly dshProfile: string | null;

  constructor(private readonly options: HarnessRegistryOptions) {
    const fakeCommand = process.env.NEST_NODE ?? 'node';
    this.dshProfile = resolveDshProfile(options.dshHome ?? defaultDshHome());
    this.fallbackCustomCommand = (
      options.customCommand ??
      process.env.NEST_CUSTOM_COMMAND ??
      ''
    ).trim();

    const dshArgs = this.dshProfile ? ['--profile', this.dshProfile] : [];

    this.builtins = [
      {
        id: 'claude',
        label: 'Claude Code',
        description: 'Anthropic Claude Code CLI',
        command: 'claude',
        args: [],
        resumeArgs: ['--continue'],
        inputMode: 'bracketed-paste',
        source: 'builtin',
      },
      {
        id: 'codex',
        label: 'Codex',
        description: 'OpenAI Codex CLI',
        command: 'codex',
        args: [],
        resumeArgs: ['resume', '--last'],
        inputMode: 'bracketed-paste',
        source: 'builtin',
      },
      {
        id: 'dsh',
        label: 'DeepSeek Harness',
        description: 'DeepSeek harness CLI',
        command: 'dsh',
        // `dsh <name>` is an abbreviation of `dsh --profile <name>`; without a
        // profile the launcher exits with "--profile <name> is required".
        args: dshArgs,
        resumeArgs: this.dshProfile ? [...dshArgs, '--continue'] : [],
        inputMode: 'bracketed-paste',
        source: 'builtin',
      },
      {
        id: 'opencode',
        label: 'OpenCode',
        description: 'OpenCode CLI',
        command: 'opencode',
        args: [],
        resumeArgs: ['--continue'],
        inputMode: 'bracketed-paste',
        source: 'builtin',
      },
      {
        id: 'pi',
        label: 'pi',
        description: 'pi coding agent CLI',
        command: 'pi',
        args: [],
        resumeArgs: ['--continue'],
        inputMode: 'bracketed-paste',
        source: 'builtin',
      },
      {
        id: 'copilot',
        label: 'GitHub Copilot CLI',
        description: 'GitHub Copilot CLI',
        command: 'copilot',
        args: [],
        resumeArgs: ['--continue'],
        inputMode: 'bracketed-paste',
        source: 'builtin',
      },
      {
        id: 'zcode',
        label: 'ZCode',
        description: 'Z.ai ZCode CLI',
        command: 'zcode',
        args: [],
        resumeArgs: ['--continue'],
        inputMode: 'bracketed-paste',
        source: 'builtin',
      },
      {
        id: 'qwen',
        label: 'Qwen Code',
        description: 'Qwen Code CLI',
        command: 'qwen',
        args: [],
        resumeArgs: ['--continue'],
        inputMode: 'bracketed-paste',
        source: 'builtin',
      },
      {
        id: 'fake',
        label: 'Fake harness',
        description: 'Built-in deterministic harness for development and e2e',
        command: fakeCommand,
        args: [options.fakeHarnessScript],
        resumeArgs: ['--continue'],
        inputMode: 'bracketed-paste',
        source: 'builtin',
      },
    ];
  }

  private env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  private platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  /**
   * Profiles offered by the start pickers. Disabled profiles are hidden, and
   * the custom profile only exists while a command is configured.
   */
  list(options: { includeDisabled?: boolean } = {}): HarnessProfile[] {
    const disabled = this.disabledIds();
    return this.definitions()
      .filter((definition) => definition.id !== 'fake' || this.fakeEnabled())
      .filter((definition) => options.includeDisabled || !disabled.has(definition.id))
      .map((definition) => this.toProfile(definition));
  }

  /** True when Settings shows this profile as found and enabled. */
  isActive(id: string): boolean {
    const definition = this.definitions().find((candidate) => candidate.id === id);
    if (!definition) return false;
    if (this.disabledIds().has(id)) return false;
    return this.isAvailable(definition);
  }

  get(id: string, options: { allowDisabled?: boolean } = {}): HarnessProfile {
    const definition = this.definitions().find((candidate) => candidate.id === id);
    if (!definition) throw new NestError('harness_not_found', `Unknown harness ${id}`);

    if (!options.allowDisabled && this.disabledIds().has(definition.id)) {
      throw new NestError(
        'harness_disabled',
        `${definition.label} is disabled in Settings. Enable it there to start a session.`,
      );
    }

    if (!this.isAvailable(definition)) {
      throw new NestError(
        'harness_unavailable',
        `${definition.label} is not installed or its command was not found on PATH`,
      );
    }
    return this.toProfile(definition);
  }

  /** Drops cached PATH lookups, e.g. after the custom command changed. */
  invalidate(): void {
    this.cache.clear();
    this.pathIndex = null;
  }

  /**
   * Whether a command resolves on this registry's `PATH`, using the cached
   * directory index for bare names and the plain lookup for explicit paths.
   */
  private commandExists(command: string): boolean {
    const target = command.trim();
    if (!target) return false;
    const env = this.env();
    const platform = this.platform();
    if (/[\\/]/.test(target)) return commandExistsInEnv(target, env, platform);

    const index = this.pathIndexMap();
    if (platform !== 'win32') {
      for (const [directory, names] of index) {
        if (names === null || !names.has(target)) continue;
        if (isExecutableFile(path.join(directory, target))) return true;
      }
      return false;
    }

    const extensions = pathExtensions(env);
    const lower = target.toLowerCase();
    const listed = extensions.some((extension) => lower.endsWith(extension.toLowerCase()));
    const candidates = listed
      ? [lower]
      : [...extensions.map((extension) => lower + extension.toLowerCase())].concat(
          /\.[^\\/]+$/.test(target) ? [lower] : [],
        );
    for (const names of index.values()) {
      if (names === null) continue;
      if (candidates.some((candidate) => names.has(candidate))) return true;
    }
    return false;
  }

  private pathIndexMap(): Map<string, Set<string> | null> {
    if (this.pathIndex) return this.pathIndex;
    const env = this.env();
    const platform = this.platform();
    const index = new Map<string, Set<string> | null>();
    for (const directory of pathDirectories(env, platform)) {
      if (!index.has(directory)) {
        index.set(directory, readDirectoryNames(directory, platform === 'win32'));
      }
    }
    this.pathIndex = index;
    return index;
  }

  /**
   * Paste mode of a registered profile. Capability only: it stays answerable
   * for disabled profiles and for stored sessions whose command is gone, since
   * the write path must not fail just because the picker was cleaned up.
   */
  inputMode(harnessId: string): PasteInputMode {
    const definition = this.definitions().find((candidate) => candidate.id === harnessId);
    if (definition) return definition.inputMode;
    // A stored session whose profile is gone: keep the plain-line fallback for
    // the generic ids, the common case (an agent TUI) otherwise.
    return isShellHarnessId(harnessId) || PLAIN_LINE_IDS.has(harnessId)
      ? 'line'
      : 'bracketed-paste';
  }

  /**
   * Args that continue one specific conversation, when the CLI supports it.
   * Returns null when only the "latest conversation" fallback is available.
   */
  exactResumeArgs(harnessId: string, sessionId: string): string[] | null {
    switch (harnessId) {
      case 'dsh':
        // Launcher flags come first, then the app's own `--resume <session>`.
        return this.dshProfile ? ['--profile', this.dshProfile, '--resume', sessionId] : null;
      case 'claude':
        return ['--resume', sessionId];
      case 'codex':
        return ['resume', sessionId];
      case 'opencode':
        return ['--session', sessionId];
      case 'pi':
        return ['--session', sessionId];
      case 'copilot':
        return ['--resume', sessionId];
      case 'zcode':
        return ['--resume', sessionId];
      case 'qwen':
        return ['--resume', sessionId];
      case 'fake':
        return ['--session-id', sessionId];
      default:
        return null;
    }
  }

  supportsDiscovery(harnessId: string): boolean {
    switch (harnessId) {
      case 'claude':
      case 'codex':
      case 'opencode':
      case 'pi':
      case 'copilot':
      case 'qwen':
      case 'fake':
        return true;
      default:
        return false;
    }
  }

  /**
   * Plain terminals: the default `shell`, the Windows shells exposed next to it
   * and every user-declared `shell:<id>` entry. Built fresh on each call so a
   * settings change applies without recreating the registry.
   */
  private shellDefinitions(
    settings: Pick<AppSettings, 'shellCommand' | 'customShells'>,
  ): Definition[] {
    const env = this.env();
    const platform = this.platform();
    const definitions: Definition[] = [
      {
        id: 'shell',
        label: 'Terminal',
        description: 'Plain shell in the task workspace',
        command: resolveShellCommand(settings.shellCommand, env, platform),
        args: [],
        resumeArgs: [],
        inputMode: 'line',
        source: 'builtin',
      },
    ];

    if (platform === 'win32') {
      for (const shell of WINDOWS_SHELL_PROFILES) {
        definitions.push({
          id: shell.id,
          label: shell.label,
          description: shell.description,
          command: shell.command,
          args: [],
          resumeArgs: [],
          inputMode: 'line',
          source: 'builtin',
        });
      }
    }

    for (const shell of settings.customShells) {
      const id = shell.id.trim();
      const command = shell.command.trim();
      if (!id || !command) continue;
      const args = shell.args.trim();
      definitions.push({
        id: `${SHELL_HARNESS_PREFIX}${id}`,
        label: shell.label.trim() || command,
        description: args ? `${command} ${args}` : command,
        command,
        args: splitArgs(args),
        resumeArgs: [],
        inputMode: 'line',
        source: 'custom',
      });
    }
    return definitions;
  }

  private definitions(): Definition[] {
    const settings = this.currentSettings();
    const custom = (settings.customCommand || this.fallbackCustomCommand).trim();
    const shells = this.shellDefinitions(settings);
    const withArgs = (definition: Definition): Definition => {
      // Custom shells keep their own arguments in the settings entry.
      if (definition.source === 'custom' && isShellHarnessId(definition.id)) return definition;
      const extra = splitArgs(settings.harnessArgs?.[definition.id] ?? '');
      return extra.length > 0
        ? { ...definition, args: [...definition.args, ...extra] }
        : definition;
    };

    const result: Definition[] = [];
    for (const definition of this.builtins) {
      // Plain terminals sit where the single `shell` profile used to be.
      if (definition.id === 'fake') result.push(...shells.map(withArgs));
      result.push(withArgs(definition));
    }

    if (!custom) return result;
    return [
      ...result,
      withArgs({
        id: 'custom',
        label: 'Custom command',
        description: custom,
        command: custom,
        args: [],
        resumeArgs: [],
        source: 'custom',
        // Unknown CLI: no escape sequences, plain submitted lines.
        inputMode: 'line',
      }),
    ];
  }

  private currentSettings(): Pick<
    AppSettings,
    'disabledHarnesses' | 'customCommand' | 'harnessArgs' | 'shellCommand' | 'customShells'
  > {
    return (
      this.options.getSettings?.() ?? {
        disabledHarnesses: [],
        customCommand: '',
        harnessArgs: {},
        shellCommand: '',
        customShells: [],
      }
    );
  }

  private disabledIds(): Set<string> {
    return new Set(this.currentSettings().disabledHarnesses);
  }

  private fakeEnabled(): boolean {
    return (
      Boolean(process.env.NEST_FAKE_SESSION_DIR) || process.env.NEST_ENABLE_FAKE_HARNESS === '1'
    );
  }

  private toProfile(definition: Definition): HarnessProfile {
    return {
      id: definition.id,
      label: definition.label,
      description: definition.description,
      command: definition.command,
      args: definition.args,
      resumeArgs: definition.resumeArgs,
      available: this.isAvailable(definition),
      source: definition.source,
    };
  }

  private isAvailable(definition: Definition): boolean {
    if (!definition.command) return false;
    if (definition.id === 'fake') {
      return existsSync(this.options.fakeHarnessScript) && this.commandExists(definition.command);
    }
    const cached = this.cache.get(definition.command);
    if (cached !== undefined) return cached;
    const available = this.commandExists(definition.command);
    this.cache.set(definition.command, available);
    return available;
  }
}

/** `$DSH_HOME`, where the launcher keeps `profiles/<name>` directories. */
function defaultDshHome(): string {
  const override = process.env.DSH_HOME?.trim();
  return override || path.join(os.homedir(), '.dsh');
}

const DSH_PREFERRED_PROFILES = ['tui', 'dsh-tui'];
const DSH_IGNORED_ENTRIES = new Set(['node_modules']);

/**
 * Name of the profile `dsh` should boot, or null when none is installed (the
 * launcher then fails with its own message, as before). A profile is a
 * directory under `<dsh home>/profiles`; the TUI one ships as `tui` in the
 * docs but as `dsh-tui` (bundle `@deepseek-harness-tui/dsh-tui`) in some
 * releases, so the bundles are checked when the known names are absent.
 */
export function resolveDshProfile(dshHome: string): string | null {
  const root = path.join(dshHome, 'profiles');
  const names = listDirectories(root);
  if (names.length === 0) return null;

  for (const preferred of DSH_PREFERRED_PROFILES) {
    if (names.includes(preferred)) return preferred;
  }

  for (const name of names) {
    if (bundlesTui(path.join(root, name))) return name;
  }
  return null;
}

function bundlesTui(profileDir: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(path.join(profileDir, 'package.json'), 'utf8')) as {
      dsh?: { profile?: { bundles?: unknown } };
    };
    const bundles = manifest.dsh?.profile?.bundles;
    if (!Array.isArray(bundles)) return false;
    return bundles.some(
      (bundle) => typeof bundle === 'string' && /(^|[/@-])tui\b/.test(bundle.toLowerCase()),
    );
  } catch {
    return false;
  }
}

function listDirectories(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .filter((name) => !DSH_IGNORED_ENTRIES.has(name));
  } catch {
    return [];
  }
}

/** Default terminal command: setting, then `NEST_SHELL`, then the platform heuristic. */
function resolveShellCommand(
  settingValue: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  const override = settingValue.trim() || env.NEST_SHELL?.trim();
  if (override) return override;

  if (platform === 'win32') {
    if (commandExistsInEnv('pwsh', env, platform)) return 'pwsh';
    if (commandExistsInEnv('powershell.exe', env, platform)) return 'powershell.exe';
    return env.ComSpec || 'cmd.exe';
  }

  return env.SHELL || 'bash';
}

/** What Windows appends to a bare name when `PATHEXT` is not set. */
const DEFAULT_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD'];

/**
 * Whether `command` resolves to a file, without spawning `where.exe`/`which`.
 *
 * `list()` asks this for every harness on first use, so the old child process
 * blocked the main thread for hundreds of milliseconds at startup. The lookup
 * here is the same one those tools do: `PATH` plus, on Windows, `PATHEXT`, with
 * `X_OK` on POSIX. `platform` and `env` are arguments so tests can describe a
 * Windows or POSIX machine on any host.
 */
export function commandExistsInEnv(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const target = command.trim();
  if (!target) return false;
  const windows = platform === 'win32';

  // An explicit path is taken as written; a missing suffix is still filled in
  // on Windows, where `C:\tools\agent` means `agent.exe`.
  if (/[\\/]/.test(target)) {
    if (existsSync(target)) return true;
    if (!windows) return false;
    return pathExtensions(env).some((extension) => isFile(target + extension));
  }

  const directories = pathDirectories(env, platform);
  if (!windows) {
    return directories.some((directory) => isExecutableFile(path.join(directory, target)));
  }

  const extensions = pathExtensions(env);
  const lower = target.toLowerCase();
  const listed = extensions.some((extension) => lower.endsWith(extension.toLowerCase()));

  return directories.some((directory) => {
    // `claude.exe` is looked up verbatim, `claude` gets every `PATHEXT` suffix.
    if (listed) return isFile(path.join(directory, target));
    if (extensions.some((extension) => isFile(path.join(directory, target + extension)))) {
      return true;
    }
    // A name with a dot of its own may sit on disk exactly as written.
    return /\.[^\\/]+$/.test(target) && isFile(path.join(directory, target));
  });
}

/** The `PATH` entries to search: quoted Windows entries unwrapped, blanks dropped. */
function pathDirectories(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = environmentValue(env, 'PATH');
  if (!raw) return [];
  // Spelled out rather than `path.delimiter`, which describes the host, not
  // the machine the caller asked about.
  const separator = platform === 'win32' ? ';' : ':';
  return raw
    .split(separator)
    .map((entry) => entry.replace(/^"+|"+$/g, '').trim())
    .filter((entry) => entry.length > 0);
}

/** Windows executable suffixes, falling back to the shell default. */
function pathExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = environmentValue(env, 'PATHEXT') ?? '';
  const parsed = raw
    .split(';')
    .map((extension) => extension.trim())
    .filter((extension) => extension.length > 0);
  return parsed.length > 0 ? parsed : DEFAULT_PATHEXT;
}

/** `process.env` is case-insensitive on Windows; a plain object is not. */
function environmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * Names of the non-directory entries in one `PATH` folder, lowercased on
 * Windows where the filesystem is case-insensitive. Links are followed once
 * here so a lookup never touches the disk. `null` means the folder is missing
 * or unreadable.
 */
function readDirectoryNames(directory: string, lowercase: boolean): Set<string> | null {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  const names = new Set<string>();
  for (const entry of entries) {
    const isCandidate =
      entry.isFile() || (entry.isSymbolicLink() && isFile(path.join(directory, entry.name)));
    if (!isCandidate) continue;
    names.add(lowercase ? entry.name.toLowerCase() : entry.name);
  }
  return names;
}

function isExecutableFile(target: string): boolean {
  if (!isFile(target)) return false;
  try {
    accessSync(target, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}
