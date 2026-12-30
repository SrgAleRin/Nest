import {
  DEFAULT_DIFF_APPEARANCE,
  DEFAULT_LOGGING_SETTINGS,
  DEFAULT_STATUS_PALETTE,
  DEFAULT_TERMINAL_PREFERENCES,
  DiffAppearanceSchema,
  StatusPaletteSchema,
  DEFAULT_UI_ACCENT,
  DEFAULT_UI_FONT_SIZE,
  DEFAULT_UPDATE_FEED_URL,
  DROP_LIMITATION_NOTICE,
  isProtectedBranch,
  isLiveSessionStatus,
  isShellHarnessId,
  formatConflictDelegationPrompt,
  hasConflictMarkers,
  parseConflictBlocks,
  replaceConflictBlocks,
} from '@nest/shared';
import type {
  AppInfo,
  AppSettings,
  ConflictBlock,
  ConflictDelegateBlock,
  ConflictDelegateFailureReason,
  ConflictIndexEntry,
  ConflictOperation,
  ConflictReadResult,
  ConflictSnapshot,
  ConflictSnapshotRef,
  CommentAnchorMode,
  DbConnection,
  DbQueryResult,
  DbSessionSummary,
  DbTable,
  DiffDescriptor,
  DiffMode,
  ExtensionRecord,
  FileEncoding,
  GitBranches,
  GitCommit,
  GitDiff,
  GitDropPreview,
  GitOperation,
  GitStatus,
  HarnessProfile,
  NestClient,
  NestEvent,
  PluginSettingValues,
  PluginSlotSnapshot,
  Project,
  ProjectDiscoveryResult,
  ProjectImportResult,
  ProjectRoot,
  CommentView,
  ReviewComment,
  RpcMethod,
  RpcParams,
  RpcResult,
  Session,
  Task,
  TaskPreview,
  TerminalPreferences,
  UpdateStatus,
  UsageHistory,
  UsageHistoryRow,
  UsageQuotaHistory,
  UsageQuotaHistoryRow,
  UsageSnapshot,
} from '@nest/shared';

const now = '2026-11-20T10:00:00.000Z';

/** Path key of the mock: separators unified, case dropped, no trailing slash. */
function mockPathKey(value: string): string {
  return value
    .replace(/[\\/]+/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** Path of `candidate` below `root`, `.` for the root itself, or null. */
function mockRelativePath(root: string, candidate: string): string | null {
  const rootKey = mockPathKey(root);
  const candidateKey = mockPathKey(candidate);
  if (rootKey === candidateKey) return '.';
  if (!candidateKey.startsWith(`${rootKey}/`)) return null;
  return candidateKey.slice(rootKey.length + 1);
}

/** True for `D:\dev\x`, `D:/dev/x` and `/home/me/x`. */
function mockIsAbsolute(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\');
}

/** Parent of a mock path, keeping the separator the path already uses. */
function mockParentDir(value: string): string {
  const normalized = value.replace(/[\\/]+$/, '');
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (index < 0) return normalized;
  const parent = normalized.slice(0, index);
  if (!parent) return normalized.slice(0, 1);
  // `D:` is not a directory: a drive root keeps its separator.
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}${normalized.slice(index, index + 1)}`;
  return parent;
}

/** `parent/folder` in the separator style of `parent`. */
function mockJoin(parent: string, folder: string): string {
  const separator = parent.includes('\\') && !parent.includes('/') ? '\\' : '/';
  return `${parent.replace(/[\\/]+$/, '')}${separator}${folder}`;
}

const GREETING =
  '\u001b[36mFakeHarness\u001b[0m ready.\r\nCommands: help, echo <text>, exit\r\n\u001b[32m>\u001b[0m ';

export function createMockClient(): NestClient {
  const projects: Project[] = [
    {
      id: 'project-nest',
      name: 'nest-demo',
      path: 'D:\\dev\\nest-demo',
      setupScript: 'pnpm install',
      defaultBaseRef: 'origin/main',
      sortOrder: 0,
      hidden: false,
      createdAt: now,
    },
  ];
  // Saved composite roots: sidebar folders, not projects of their own.
  const roots: ProjectRoot[] = [];
  let tasks: Task[] = [
    {
      id: 'task-checkout',
      projectId: 'project-nest',
      kind: 'checkout',
      slug: '@main',
      title: 'main checkout',
      branch: 'main',
      baseRef: null,
      workspacePath: 'D:\\dev\\nest-demo',
      status: 'active',
      setupError: null,
      workflowStatus: 'in_progress',
      pinned: false,
      sortOrder: 0,
      notes: null,
      archivedAt: null,
      unread: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'task-term',
      projectId: 'project-nest',
      kind: 'worktree',
      slug: 'terminal-reconnect',
      title: 'terminal reconnect',
      branch: 'nest/terminal-reconnect',
      baseRef: 'origin/main',
      workspacePath: 'D:\\dev\\nest-worktrees\\nest-demo\\terminal-reconnect',
      status: 'active',
      setupError: null,
      workflowStatus: 'in_progress',
      pinned: false,
      sortOrder: 0,
      notes: null,
      archivedAt: null,
      unread: false,
      createdAt: now,
      updatedAt: now,
    },
  ];
  let sessions: Session[] = [
    {
      id: 'session-fake',
      taskId: 'task-checkout',
      harnessId: 'claude',
      title: 'Claude Code',
      status: 'idle',
      cwd: 'D:\\dev\\nest-demo',
      exitCode: null,
      harnessSessionId: 'ses_demo_fake_1',
      resumeMode: 'exact',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'session-old',
      taskId: 'task-term',
      harnessId: 'claude',
      title: 'Claude Code',
      status: 'exited',
      cwd: 'D:\\dev\\nest-worktrees\\nest-demo\\terminal-reconnect',
      exitCode: 0,
      harnessSessionId: null,
      resumeMode: 'latest',
      createdAt: now,
      updatedAt: now,
    },
  ];
  let comments: CommentView[] = [
    {
      id: 'comment-1',
      taskId: 'task-checkout',
      filePath: 'src/App.tsx',
      line: 12,
      endLine: 13,
      side: 'new',
      scope: 'line',
      body: 'This effect subscribes twice in StrictMode. Unsubscribe on cleanup.',
      status: 'open',
      stale: false,
      excerpt: 'useEffect(() => { subscribe();',
      anchorMode: 'unstaged',
      sentAt: null,
      sentSessionId: null,
      sentSessionTitle: null,
      createdAt: now,
      updatedAt: now,
      placement: { kind: 'inline' },
    },
    {
      // Kept reachable after its hunk was committed: real, just off-patch.
      id: 'comment-2',
      taskId: 'task-checkout',
      filePath: 'src/terminal/bus.ts',
      line: 4,
      endLine: 4,
      side: 'new',
      scope: 'line',
      body: 'This buffer is flushed on unmount only; do we need a timer?',
      status: 'open',
      stale: false,
      excerpt: 'const pending = new Map<string, string>();',
      anchorMode: 'both',
      sentAt: null,
      sentSessionId: null,
      sentSessionTitle: null,
      createdAt: now,
      updatedAt: now,
      placement: { kind: 'outside', reason: 'committed' },
    },
  ];

  const mockFiles = [
    { path: '.gitignore' },
    { path: 'README.md' },
    { path: 'docs/notes.md' },
    { path: 'package.json' },
    { path: 'src/App.tsx' },
    { path: 'src/terminal/bus.ts' },
  ];

  const mockFileContent: Record<string, string> = {
    '.gitignore': 'node_modules\ndist\n.env\n',
    'README.md': '# nest-demo\n\nA mock project for the browser preview.\n',
    'docs/notes.md': '# Notes\n\n- the mock client has no filesystem\n',
    'package.json': '{\n  "name": "nest-demo",\n  "private": true\n}\n',
    'src/App.tsx':
      "export function App() {\n  const client = useMemo(createClient, []);\n  return <main>{client ? 'ready' : 'loading'}</main>;\n}\n",
    'src/terminal/bus.ts':
      'const listeners = new Map<string, Set<Listener>>();\n\nexport function onSessionData(sessionId: string, listener: Listener) {\n  const set = listeners.get(sessionId) ?? new Set();\n  set.add(listener);\n  listeners.set(sessionId, set);\n}\n',
  };

  /**
   * Baseline side of the fixture diff. The preview has no index, so the one
   * modified fixture file reuses its own content and a new file starts empty.
   */
  const mockBaselineText: Record<string, string> = {
    'src/App.tsx': mockFileContent['src/App.tsx'] ?? '',
  };

  const harnesses: HarnessProfile[] = [
    {
      id: 'claude',
      label: 'Claude Code',
      description: 'Anthropic Claude Code CLI',
      command: 'claude',
      args: [],
      resumeArgs: ['--continue'],
      available: false,
      source: 'builtin',
    },
    {
      id: 'codex',
      label: 'Codex',
      description: 'OpenAI Codex CLI',
      command: 'codex',
      args: [],
      resumeArgs: ['resume', '--last'],
      available: false,
      source: 'builtin',
    },
    {
      id: 'shell',
      label: 'Terminal',
      description: 'Plain shell in the task workspace',
      command: 'bash',
      args: [],
      resumeArgs: [],
      available: true,
      source: 'builtin',
    },
    {
      id: 'zcode',
      label: 'ZCode',
      description: 'Z.ai ZCode CLI',
      command: 'zcode',
      args: [],
      resumeArgs: ['--continue'],
      available: false,
      source: 'builtin',
    },
    {
      id: 'qwen',
      label: 'Qwen Code',
      description: 'Qwen Code CLI',
      command: 'qwen',
      args: [],
      resumeArgs: ['--continue'],
      available: false,
      source: 'builtin',
    },
  ];

  let settings: AppSettings = {
    disabledHarnesses: [],
    customCommand: '',
    harnessArgs: {},
    harnessEnv: {},
    shellCommand: '',
    customShells: [],
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    diffAppearance: { ...DEFAULT_DIFF_APPEARANCE },
    worktreeRoot: '',
    copyEnvFiles: false,
    updateFeedUrl: '',
    updatesEnabled: true,
    newSessionDefault: 'ask',
    uiDensity: 1,
    uiFontSize: DEFAULT_UI_FONT_SIZE,
    uiTheme: 'dark',
    uiThemeId: null,
    uiFontFamily: '',
    uiAccent: DEFAULT_UI_ACCENT,
    statusPalette: DEFAULT_STATUS_PALETTE,
    logging: { ...DEFAULT_LOGGING_SETTINGS },
  };

  // Extensions are data-only packages installed by the main process. A browser
  // tab cannot read a folder, so the list starts empty and only shrinks when
  // the user removes or disables something.
  let extensions: ExtensionRecord[] = [];

  // The sandbox host lives in the main process, so the preview keeps its own
  // plugin slots: one demo panel, one status item and one command. Every node
  // is declarative, exactly like the real host's snapshot.
  const DEMO_EXTENSION_ID = 'hello-panel';
  const DEMO_COMMAND = 'refresh';
  let demoRuns = 0;

  const demoSnapshot = (runs: number): PluginSlotSnapshot => ({
    safeMode: false,
    panels: [
      {
        extensionId: DEMO_EXTENSION_ID,
        panelId: 'hello',
        fullId: `${DEMO_EXTENSION_ID}/hello`,
        title: 'Hello',
        icon: 'sparkles',
        nodes: [
          {
            type: 'stack',
            gap: 'sm',
            children: [
              {
                type: 'text',
                text: 'This panel is drawn from declarative nodes, never from HTML.',
                variant: 'body',
                tone: 'muted',
              },
              { type: 'indicator', label: 'Commands run', value: String(runs), tone: 'accent' },
              { type: 'meter', label: 'Demo progress', percent: 62, tone: 'accent' },
              {
                type: 'sparkline',
                label: 'Last runs',
                value: String(runs),
                values: [0, 1, 1, 2, 3, runs],
                min: 0,
                tone: 'success',
              },
              { type: 'button', label: 'Run command', command: DEMO_COMMAND },
              { type: 'divider' },
              {
                type: 'table',
                columns: [
                  { key: 'name', label: 'Name' },
                  { key: 'value', label: 'Value', align: 'right' },
                ],
                rows: [
                  { name: 'plugin API', value: 'v1' },
                  { name: 'slot', value: 'right panel' },
                ],
                emptyText: 'No rows',
              },
            ],
          },
        ],
      },
    ],
    statusBarItems: [
      {
        extensionId: DEMO_EXTENSION_ID,
        itemId: 'status',
        fullId: `${DEMO_EXTENSION_ID}/status`,
        text: 'Hello',
        tooltip: 'Demo plugin status item; click it to open its panel and run its command',
        command: DEMO_COMMAND,
        panel: 'hello',
        tone: 'success',
      },
    ],
    commands: [
      { extensionId: DEMO_EXTENSION_ID, commandId: DEMO_COMMAND, title: 'Run the hello panel' },
    ],
  });

  let pluginSnapshot: PluginSlotSnapshot = demoSnapshot(demoRuns);
  const pluginSettings = new Map<string, PluginSettingValues>();

  const copyExtensions = (): ExtensionRecord[] =>
    extensions.map((extension) => ({
      ...extension,
      themes: extension.themes.map((theme) => ({ ...theme })),
    }));

  /** The terminal preferences a patch carries, with empty ids cleared. */
  const mergeTerminal = (value: unknown, previous: TerminalPreferences): TerminalPreferences => {
    if (!value || typeof value !== 'object') return previous;
    const input = value as TerminalPreferences;
    const themeId = typeof input.themeId === 'string' ? input.themeId.trim() : '';
    return {
      ...previous,
      ...input,
      themeId: themeId ? themeId : null,
      linkToUiTheme: input.linkToUiTheme ? true : undefined,
    };
  };

  /** A theme id from a patch: `null`/empty clears it, a string is trimmed. */
  const mergeUiThemeId = (value: unknown, previous: string | null | undefined) => {
    if (value === null) return null;
    if (typeof value === 'string') return value.trim() || null;
    return previous;
  };

  const updateStatus = (): UpdateStatus => ({
    state: 'disabled',
    currentVersion: '0.1.2',
    enabled: false,
    feedUrl: settings.updateFeedUrl || DEFAULT_UPDATE_FEED_URL,
    availableVersion: null,
    percent: null,
    message: settings.updatesEnabled
      ? 'Updates are available in packaged builds only.'
      : 'Update checks are turned off in Settings.',
    checkedAt: null,
  });

  /**
   * A fixed reading: the browser preview has no credentials, so the numbers are
   * invented but shaped exactly like a real one, one provider per source.
   */
  const usageSnapshot = (): UsageSnapshot => {
    const fetchedAt = now;
    return {
      fetchedAt,
      providers: [
        {
          provider: 'codex',
          label: 'Codex',
          status: 'ok',
          tone: 'ok',
          mode: 'official',
          plan: 'Plus',
          account: null,
          summaryText: '74%',
          primaryPercent: 74,
          windows: [
            {
              id: 'primary',
              label: '5h window',
              model: null,
              percentRemaining: 74,
              used: null,
              remaining: null,
              limit: null,
              unit: 'percent',
              resetsAt: '2026-11-20T13:20:00.000Z',
              unlimited: false,
            },
            {
              id: 'secondary',
              label: 'Weekly',
              model: null,
              percentRemaining: 41,
              used: null,
              remaining: null,
              limit: null,
              unit: 'percent',
              resetsAt: '2026-11-24T00:00:00.000Z',
              unlimited: false,
            },
          ],
          todayTokens: {
            inputTokens: 182_400,
            cachedInputTokens: 96_000,
            cacheWriteTokens: 0,
            outputTokens: 41_200,
            reasoningTokens: 12_800,
            totalTokens: 223_600,
            sessions: 3,
          },
          lastContextWindow: { usedTokens: 96_400, maxTokens: 200_000 },
          resetsAt: '2026-11-20T13:20:00.000Z',
          fetchedAt,
          error: null,
        },
        {
          provider: 'copilot',
          label: 'Copilot',
          status: 'ok',
          tone: 'warn',
          mode: 'official',
          plan: 'individual',
          account: 'octocat',
          summaryText: '142 / 300',
          primaryPercent: 47,
          windows: [
            {
              id: 'premium',
              label: 'Premium',
              model: null,
              percentRemaining: 47,
              used: 158,
              remaining: 142,
              limit: 300,
              unit: 'requests',
              resetsAt: '2026-12-01T00:00:00.000Z',
              unlimited: false,
            },
            {
              id: 'chat',
              label: 'Chat',
              model: null,
              percentRemaining: 80,
              used: 20,
              remaining: 80,
              limit: 100,
              unit: 'requests',
              resetsAt: '2026-12-01T00:00:00.000Z',
              unlimited: false,
            },
          ],
          todayTokens: null,
          lastContextWindow: null,
          resetsAt: '2026-12-01T00:00:00.000Z',
          fetchedAt,
          error: null,
        },
      ],
      locals: [
        {
          source: 'pi',
          label: 'pi',
          todayTokens: {
            inputTokens: 4_200_000,
            cachedInputTokens: 31_000_000,
            cacheWriteTokens: 120_000,
            outputTokens: 310_000,
            reasoningTokens: 90_000,
            totalTokens: 35_630_000,
            sessions: 6,
          },
          fetchedAt,
        },
      ],
    };
  };

  /** A fixed three-day history for two sources; a dimension is null unless it is grouped by. */
  const usageHistory = (params: RpcParams<'usage.history'>): UsageHistory => {
    const groupBy = params.groupBy ?? ['day'];
    const rows: UsageHistoryRow[] = [];
    for (const [index, day] of ['2026-11-18', '2026-11-19', '2026-11-20'].entries()) {
      for (const source of ['codex', 'pi'] as const) {
        const inputTokens = (index + 1) * 1_000 * (source === 'pi' ? 10 : 1);
        const cachedInputTokens = inputTokens * 4;
        const outputTokens = inputTokens / 10;
        rows.push({
          day: groupBy.includes('day') ? day : null,
          source: groupBy.includes('source') ? source : null,
          model: groupBy.includes('model')
            ? source === 'pi'
              ? 'deepseek-v4.1-flash'
              : 'gpt-6.2-sol'
            : null,
          project: groupBy.includes('project') ? 'D:\\GIT\\Nest' : null,
          inputTokens,
          cachedInputTokens,
          cacheWriteTokens: 0,
          outputTokens,
          reasoningTokens: 0,
          totalTokens: inputTokens + cachedInputTokens + outputTokens,
          sessions: 1,
        });
      }
    }
    const sum = (pick: (row: UsageHistoryRow) => number): number =>
      rows.reduce((total, row) => total + pick(row), 0);
    return {
      from: params.from,
      to: params.to,
      groupBy,
      totals: {
        inputTokens: sum((row) => row.inputTokens),
        cachedInputTokens: sum((row) => row.cachedInputTokens),
        cacheWriteTokens: 0,
        outputTokens: sum((row) => row.outputTokens),
        reasoningTokens: 0,
        totalTokens: sum((row) => row.totalTokens),
        sessions: 2,
      },
      rows,
      indexing: false,
      scannedAt: now,
    };
  };

  /** Fixed quota history rows across three days, limited to the requested range. */
  const usageQuotaHistory = (params: RpcParams<'usage.quotaHistory'>): UsageQuotaHistory => {
    const rows: UsageQuotaHistoryRow[] = [];
    for (const [index, day] of ['2026-11-18', '2026-11-19', '2026-11-20'].entries()) {
      if (day < params.from || day > params.to) continue;
      rows.push(
        {
          day,
          provider: 'codex',
          windowId: 'primary',
          label: '5h window',
          model: null,
          unit: 'percent',
          spent: 8 + index * 3,
          samples: 12,
          partial: index === 0,
        },
        {
          day,
          provider: 'codex',
          windowId: 'secondary',
          label: 'Weekly',
          model: null,
          unit: 'percent',
          spent: 2 + index,
          samples: 12,
          partial: false,
        },
        {
          day,
          provider: 'copilot',
          windowId: 'premium',
          label: 'Premium',
          model: null,
          unit: 'requests',
          spent: 15 + index * 5,
          samples: 12,
          partial: false,
        },
        {
          day,
          provider: 'copilot',
          windowId: 'chat',
          label: 'Chat',
          model: null,
          unit: 'requests',
          spent: 1 + index,
          samples: 12,
          partial: index === 0,
        },
      );
    }
    return {
      from: params.from,
      to: params.to,
      rows,
      recordingStartedAt: '2026-11-17T08:00:00.000Z',
      lastSampleAt: now,
    };
  };

  const profiles = (includeDisabled: boolean): HarnessProfile[] => {
    const customShells: HarnessProfile[] = settings.customShells.map((shell) => ({
      id: `shell:${shell.id}`,
      label: shell.label.trim() || shell.command,
      description: shell.args.trim() ? `${shell.command} ${shell.args.trim()}` : shell.command,
      command: shell.command,
      args: shell.args.trim() ? shell.args.trim().split(/\s+/) : [],
      resumeArgs: [],
      available: true,
      source: 'custom',
    }));
    const withShells: HarnessProfile[] = [...harnesses, ...customShells];
    const all: HarnessProfile[] = settings.customCommand
      ? [
          ...withShells,
          {
            id: 'custom',
            label: 'Custom command',
            description: settings.customCommand,
            command: settings.customCommand,
            args: [],
            resumeArgs: [],
            available: true,
            source: 'custom',
          },
        ]
      : withShells;
    return includeDisabled
      ? all
      : all.filter((harness) => !settings.disabledHarnesses.includes(harness.id));
  };

  const status: GitStatus = {
    branch: 'main',
    upstream: 'origin/main',
    ahead: 1,
    behind: 0,
    unborn: false,
    files: [
      {
        path: 'src/App.tsx',
        oldPath: null,
        copied: false,
        indexStatus: ' ',
        worktreeStatus: 'M',
        conflict: false,
        staged: false,
        unstaged: true,
        untracked: false,
        additions: 12,
        deletions: 4,
        stagedAdditions: null,
        stagedDeletions: null,
        unstagedAdditions: 12,
        unstagedDeletions: 4,
      },
      {
        path: 'src/terminal/bus.ts',
        oldPath: 'src/terminal/legacy.ts',
        copied: false,
        indexStatus: 'R',
        worktreeStatus: ' ',
        conflict: false,
        staged: true,
        unstaged: false,
        untracked: false,
        additions: 48,
        deletions: 0,
        stagedAdditions: 48,
        stagedDeletions: 0,
        unstagedAdditions: null,
        unstagedDeletions: null,
      },
      {
        path: 'docs/notes.md',
        oldPath: null,
        copied: false,
        indexStatus: '?',
        worktreeStatus: '?',
        conflict: false,
        staged: false,
        unstaged: true,
        untracked: true,
        additions: 9,
        deletions: 0,
        stagedAdditions: null,
        stagedDeletions: null,
        unstagedAdditions: 9,
        unstagedDeletions: 0,
      },
      // Two unmerged paths, so the preview can open a real conflict editor and
      // still show what a binary conflict looks like.
      {
        path: 'src/server.ts',
        oldPath: null,
        copied: false,
        indexStatus: 'UU',
        worktreeStatus: 'UU',
        conflict: true,
        staged: false,
        unstaged: false,
        untracked: false,
        additions: 8,
        deletions: 3,
        stagedAdditions: null,
        stagedDeletions: null,
        unstagedAdditions: null,
        unstagedDeletions: null,
      },
      {
        path: 'assets/logo.png',
        oldPath: null,
        copied: false,
        indexStatus: 'AA',
        worktreeStatus: 'AA',
        conflict: true,
        staged: false,
        unstaged: false,
        untracked: false,
        additions: null,
        deletions: null,
        stagedAdditions: null,
        stagedDeletions: null,
        unstagedAdditions: null,
        unstagedDeletions: null,
      },
    ],
  };

  interface MockConflictFile {
    /** Working text, or null for a path the preview treats as binary. */
    text: string | null;
    hasBom: boolean;
    eol: 'lf' | 'crlf';
  }

  // In-memory stand-in for the unmerged index entries and the working files.
  const conflictFiles = new Map<string, MockConflictFile>([
    [
      'src/server.ts',
      {
        text: [
          "import express from 'express';",
          '',
          '<<<<<<< HEAD',
          'const port = Number(process.env.PORT ?? 3000);',
          '=======',
          'const port = Number(process.env.PORT ?? 8080);',
          '>>>>>>> origin/main',
          '',
          'export function createServer() {',
          '  const app = express();',
          "  app.get('/health', (_request, response) => {",
          '<<<<<<< HEAD',
          "    response.json({ status: 'ok' });",
          '||||||| merged common ancestors',
          '    response.json({ ok: true });',
          '=======',
          "    response.json({ status: 'ok', version: 2 });",
          '>>>>>>> origin/main',
          '  });',
          '  return app;',
          '}',
          '',
          'export function start() {',
          '  createServer().listen(port, () => {',
          '    console.log(`listening on ${port}`);',
          '  });',
          '}',
          '',
        ].join('\n'),
        hasBom: false,
        eol: 'lf',
      },
    ],
    ['assets/logo.png', { text: null, hasBom: false, eol: 'lf' }],
  ]);

  // The fixture opens mid-merge: the two unmerged paths above are the state a
  // merge left behind, so the preview shows the sequencer banner as it is.
  let operation: GitOperation | null = 'merge';

  /** Stable stand-in for the byte hash core hands to the renderer. */
  const mockHash = (value: string): string => {
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return `mock-${hash.toString(16).padStart(8, '0')}`;
  };

  /** Deterministic 64-hex stand-in for the sha256 of a diff edit snapshot. */
  const mockDigest = (value: string): string =>
    Array.from({ length: 8 }, (_, index) => mockHash(`${index}:${value}`).slice(5)).join('');

  /**
   * Base of the branch-diff answers: an explicit null means an unborn branch,
   * which has no base side at all, while a missing value falls back to the
   * fixture default.
   */
  const mockBranchDiffBase = (value: unknown): string | null => {
    if (value === null) return null;
    return value === undefined ? 'origin/main' : String(value);
  };

  const conflictSnapshot = (taskId: string, path: string): ConflictSnapshot => {
    const file = conflictFiles.get(path);
    const indexEntries: ConflictIndexEntry[] =
      file === undefined
        ? []
        : ([1, 2, 3] as const).map((stage) => ({
            stage,
            mode: '100644',
            oid: `${mockHash(path)}-stage-${stage}`,
          }));
    return {
      taskId,
      path,
      exists: file !== undefined,
      fileHash: file === undefined ? null : mockHash(file.text ?? 'binary'),
      eol: file?.eol ?? 'lf',
      hasBom: file?.hasBom ?? false,
      encoding: 'utf-8',
      indexEntries,
      unmerged: indexEntries.length > 0,
      operation: 'merge',
      currentRoleLabel: 'HEAD (current branch)',
      incomingRoleLabel: 'origin/main (incoming)',
    };
  };

  const snapshotMoved = (expected: ConflictSnapshotRef | undefined, snapshot: ConflictSnapshot) => {
    if (expected === undefined) return true;
    if (expected.fileHash !== snapshot.fileHash) return true;
    return JSON.stringify(expected.indexEntries) !== JSON.stringify(snapshot.indexEntries);
  };

  const diff: GitDiff = {
    descriptor: {
      mode: 'both',
      baseRef: null,
      workspaceIncludesIndex: false,
      anchorSide: 'mixed',
    },
    files: [
      {
        path: 'src/App.tsx',
        oldPath: 'src/App.tsx',
        status: 'modified',
        staged: false,
        additions: 3,
        deletions: 1,
        raw: '',
        hunks: [
          {
            header: '@@ -9,7 +9,9 @@ export function App() {',
            section: 'export function App() {',
            lines: [
              {
                type: 'context',
                oldLine: 9,
                newLine: 9,
                text: '  const client = useMemo(createClient, []);',
              },
              { type: 'context', oldLine: 10, newLine: 10, text: '' },
              { type: 'context', oldLine: 11, newLine: 11, text: '  useEffect(() => {' },
              {
                type: 'del',
                oldLine: 12,
                newLine: null,
                text: '    return client.on(handleEvent);',
              },
              {
                type: 'add',
                oldLine: null,
                newLine: 12,
                text: '    const unsubscribe = client.on(handleEvent);',
              },
              { type: 'add', oldLine: null, newLine: 13, text: '    return () => unsubscribe();' },
              { type: 'context', oldLine: 13, newLine: 14, text: '  }, [client]);' },
            ],
          },
        ],
      },
      {
        path: 'src/terminal/bus.ts',
        oldPath: null,
        status: 'added',
        staged: true,
        additions: 2,
        deletions: 0,
        raw: '',
        hunks: [
          {
            header: '@@ -0,0 +1,2 @@',
            section: '',
            lines: [
              {
                type: 'add',
                oldLine: null,
                newLine: 1,
                text: 'const listeners = new Map<string, Set<Listener>>();',
              },
              {
                type: 'add',
                oldLine: null,
                newLine: 2,
                text: 'export function onSessionData(...)',
              },
            ],
          },
        ],
      },
    ],
  };

  const commits: GitCommit[] = [
    {
      hash: 'f1e2d3c4b5a6978877665544332211ffeeddccbb',
      parents: ['a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'],
      authorName: 'Nest Dev',
      authorEmail: 'dev@example.com',
      authoredAt: '2026-11-20T09:40:00.000Z',
      committedAt: '2026-11-20T09:40:00.000Z',
      subject: 'feat: git history and branch compare',
      body: 'Adds the commit log, commit detail view and a three-dot comparison\nagainst the base branch.',
      refs: ['HEAD -> main', 'origin/main'],
    },
    {
      hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      parents: ['b2c3d4e5f60718293a4b5c6d7e8f901234567890'],
      authorName: 'Nest Dev',
      authorEmail: 'dev@example.com',
      authoredAt: '2026-11-19T15:10:00.000Z',
      committedAt: '2026-11-19T15:10:00.000Z',
      subject: 'fix: keep terminal scrollback on resume',
      body: '',
      refs: [],
    },
    {
      hash: 'b2c3d4e5f60718293a4b5c6d7e8f901234567890',
      parents: ['c3d4e5f60718293a4b5c6d7e8f9012345678a1'],
      authorName: 'Nest Dev',
      authorEmail: 'dev@example.com',
      authoredAt: '2026-11-18T11:02:00.000Z',
      committedAt: '2026-11-18T11:02:00.000Z',
      subject: 'feat: workspace tabs',
      body: '',
      refs: ['tag: v0.2.0'],
    },
    {
      hash: 'c3d4e5f60718293a4b5c6d7e8f9012345678a1b2',
      parents: [],
      authorName: 'Nest Dev',
      authorEmail: 'dev@example.com',
      authoredAt: '2026-11-16T08:30:00.000Z',
      committedAt: '2026-11-16T08:30:00.000Z',
      subject: 'init: project skeleton',
      body: '',
      refs: [],
    },
    // Only the `nest/worktree-pool` branch reaches this one, so `scope: 'head'`
    // hides it while `branches` and `all` show it.
    {
      hash: 'e5f6a7b8c9d00112233445566778899aabbccddee',
      parents: ['a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'],
      authorName: 'Riley Chen',
      authorEmail: 'riley@example.com',
      authoredAt: '2026-11-21T10:15:00.000Z',
      committedAt: '2026-11-21T10:15:00.000Z',
      subject: 'feat: worktree pool',
      body: 'Keeps a spare checkout ready for the next task.',
      refs: ['nest/worktree-pool'],
    },
    // Reachable from `origin/release` only: `branches` skips it, `all` shows it.
    {
      hash: 'd4c3b2a1908f7e6d5c4b3a29180f7e6d5c4b3a29',
      parents: ['f1e2d3c4b5a6978877665544332211ffeeddccbb'],
      authorName: 'Riley Chen',
      authorEmail: 'riley@example.com',
      authoredAt: '2026-11-22T08:05:00.000Z',
      committedAt: '2026-11-22T08:05:00.000Z',
      subject: 'chore: release notes',
      body: '',
      refs: ['origin/release'],
    },
  ];

  const commitByHash = new Map(commits.map((commit) => [commit.hash, commit]));

  /** Everything the given roots reach, the way `git log <roots>` walks it. */
  const reachableFrom = (roots: readonly GitCommit[]): Set<string> => {
    const seen = new Set<string>();
    const queue = [...roots];
    for (let commit = queue.pop(); commit; commit = queue.pop()) {
      if (seen.has(commit.hash)) continue;
      seen.add(commit.hash);
      for (const parent of commit.parents) {
        const next = commitByHash.get(parent);
        if (next) queue.push(next);
      }
    }
    return seen;
  };

  const branches: GitBranches = {
    current: status.branch,
    detached: false,
    unborn: false,
    baseRef: 'origin/main',
    // Same fixture data as `baseRef`: the mock checkout is cut from the default base.
    branchOrigin: { base: 'origin/main', source: 'topology' },
    remotes: [
      {
        name: 'origin',
        fetchUrl: 'https://github.com/acme/nest-demo.git',
        pushUrl: 'https://github.com/acme/nest-demo.git',
      },
    ],
    local: [
      {
        name: 'main',
        remote: false,
        current: true,
        upstream: 'origin/main',
        ahead: status.ahead,
        behind: status.behind,
        gone: false,
        tip: commits[0]!.hash,
        subject: commits[0]!.subject,
        committedAt: commits[0]!.committedAt,
        worktreePath: null,
      },
      {
        name: 'nest/terminal-reconnect',
        remote: false,
        current: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        gone: false,
        tip: commits[1]!.hash,
        subject: commits[1]!.subject,
        committedAt: commits[1]!.committedAt,
        worktreePath: null,
      },
    ],
    remote: [
      {
        name: 'origin/main',
        remote: true,
        current: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        gone: false,
        tip: commits[0]!.hash,
        subject: commits[0]!.subject,
        committedAt: commits[0]!.committedAt,
        worktreePath: null,
      },
    ],
  };

  const handlers = new Set<(event: NestEvent) => void>();
  const emit = (event: NestEvent): void => {
    for (const handler of handlers) handler(event);
  };

  // Mock output stream positions, so the renderer's snapshot/live join behaves
  // like the real main process.
  const streamPositions = new Map<string, number>();
  const emitData = (sessionId: string, data: string): void => {
    const start = streamPositions.get(sessionId) ?? 0;
    const end = start + data.length;
    streamPositions.set(sessionId, end);
    emit({ type: 'session:data', sessionId, data, start, end });
  };

  let clipboardText = '';

  const info: AppInfo = {
    version: '0.1.2-mock',
    electron: 'mock',
    platform: 'browser',
    profile: 'mock',
    userData: 'C:\\Users\\mock\\AppData\\Roaming\\Nest',
    dbPath: 'C:\\Users\\mock\\AppData\\Roaming\\Nest\\nest.db',
    worktreesRoot: 'C:\\Users\\mock\\AppData\\Roaming\\Nest\\worktrees',
    defaultWorktreesRoot: 'C:\\Users\\mock\\AppData\\Roaming\\Nest\\worktrees',
  };

  /**
   * The branch a rebase or a merge moves the checkout onto. The preview has no
   * patch to apply, so both operations only need the tip the branch ends up
   * holding; the refusals are the same ones core throws, in the same order.
   */
  function sequenceTarget(
    params: Record<string, unknown>,
    key: 'onto' | 'branch',
    verb: 'rebase' | 'merge',
  ): { name: string; tip: string } {
    const name = String(params[key]);
    const tip = branches.local.find((branch) => branch.current)?.tip ?? null;
    if (params.expectedHead !== undefined && params.expectedHead !== tip) {
      throw new Error('HEAD moved since the history was read; refresh and try again');
    }
    if (operation !== null) {
      throw new Error(`A ${operation} is in progress; finish or abort it first`);
    }
    if (status.files.length > 0) {
      throw new Error('The working tree has uncommitted changes');
    }
    if (branches.detached || branches.current === null) {
      throw new Error(`Cannot ${verb} in detached HEAD; switch to a branch first`);
    }
    if (branches.current === name) {
      throw new Error(`Branch ${name} is already checked out`);
    }
    const target = [...branches.local, ...branches.remote].find((branch) => branch.name === name);
    if (!target) throw new Error(`Unknown branch: ${name}`);
    return { name, tip: target.tip };
  }

  /**
   * The mock's stand-in for `analyzeDrop`: the same refusals in the same order,
   * read from the fixture instead of git. The fixture sits on `main` with
   * uncommitted changes, so it demonstrates the refusal path honestly.
   */
  function dropPreview(params: Record<string, unknown>): GitDropPreview {
    const hashes = ((params.hashes as string[] | undefined) ?? []).map((hash) =>
      hash.toLowerCase(),
    );
    const head = branches.local.find((branch) => branch.current)?.tip ?? null;
    const branch = branches.detached ? null : branches.current;
    const ancestorsOf = (hash: string): Set<string> => {
      const seen = new Set<string>();
      const stack = [hash];
      while (stack.length > 0) {
        const next = stack.pop() as string;
        if (seen.has(next)) continue;
        seen.add(next);
        for (const parent of commitByHash.get(next)?.parents ?? []) stack.push(parent);
      }
      return seen;
    };
    const short = (hash: string): string => hash.slice(0, 10);
    const refuse = (reason: string): GitDropPreview => ({
      allowed: false,
      reason,
      branch,
      head,
      baseParent: null,
      rewrittenCommits: [],
      dropHashes: [],
      limitationNotice: DROP_LIMITATION_NOTICE,
    });

    if (hashes.length === 0) return refuse('Select at least one commit to drop');
    if (operation !== null) {
      return refuse(`A ${operation} is in progress; finish or abort it first`);
    }
    if (status.files.length > 0) {
      return refuse(
        'The working tree has uncommitted changes; commit or discard them before dropping',
      );
    }
    if (branch === null) return refuse('Drop needs a local branch; HEAD is detached');
    if (isProtectedBranch(branch, branches.baseRef)) {
      return refuse(
        `Drop is not allowed on ${branch}: it is a protected branch, so commits are never rewritten there`,
      );
    }

    const selected = hashes.flatMap((hash) => {
      const commit = commitByHash.get(hash);
      return commit ? [commit] : [];
    });
    if (selected.length !== hashes.length) {
      return refuse('A selected commit is not in this repository anymore');
    }
    for (const commit of selected) {
      if (commit.parents.length === 0) {
        return refuse(`${short(commit.hash)} is the root commit: it has no parent to rebase onto`);
      }
      if (commit.parents.length > 1) {
        return refuse(`${short(commit.hash)} is a merge commit; a linear rewrite cannot remove it`);
      }
    }

    let oldest = selected[0]!;
    for (const commit of selected.slice(1)) {
      if (ancestorsOf(oldest.hash).has(commit.hash)) {
        oldest = commit;
        continue;
      }
      if (!ancestorsOf(commit.hash).has(oldest.hash)) {
        return refuse(
          `${short(oldest.hash)} and ${short(commit.hash)} are not on one line, so no single range can be rewritten`,
        );
      }
    }
    const baseParent = oldest.parents[0] ?? null;
    if (baseParent === null) {
      return refuse(`${short(oldest.hash)} has no parent to rebase onto`);
    }
    const headCommit = head === null ? undefined : commitByHash.get(head);
    if (!headCommit) return refuse('Nothing is committed yet, so there is nothing to drop');

    const rewritten = ancestorsOf(headCommit.hash);
    for (const hash of ancestorsOf(baseParent)) rewritten.delete(hash);
    const range = commits.filter((commit) => rewritten.has(commit.hash));
    const merge = range.find((commit) => commit.parents.length !== 1);
    if (merge) {
      return refuse(
        `The range from ${short(baseParent)} to HEAD contains a merge or a root commit (${short(merge.hash)}); drop needs a strictly linear range`,
      );
    }
    return {
      allowed: true,
      reason: null,
      branch,
      head,
      baseParent,
      rewrittenCommits: range,
      dropHashes: range
        .filter((commit) => hashes.includes(commit.hash))
        .map((commit) => commit.hash),
      limitationNotice: DROP_LIMITATION_NOTICE,
    };
  }

  /**
   * Where a task would land, without a filesystem: the parent directory comes
   * from the request, then the saved setting, then one level above the
   * repository, exactly like the core planner.
   */
  function planMockWorkspace(
    project: Project,
    input: {
      title?: string;
      parentDir?: string;
      folderName?: string;
      branch?: string;
      reuseBranch?: boolean;
    },
  ): Pick<
    TaskPreview,
    | 'slug'
    | 'folderName'
    | 'parentDir'
    | 'parentDirSource'
    | 'workspacePath'
    | 'workspacePathAvailable'
    | 'workspacePathError'
    | 'branch'
    | 'branchAvailable'
    | 'branchError'
    | 'branchExists'
    | 'branchInUse'
    | 'branchWorktreePath'
    | 'branchReusable'
  > {
    const title = input.title?.trim() ?? '';
    const slug = title ? title.toLowerCase().replace(/[^a-z0-9]+/g, '-') : null;
    const explicitParent = input.parentDir?.trim() ?? '';
    const settingRoot = settings.worktreeRoot.trim();
    const parentDirSource = explicitParent ? 'explicit' : settingRoot ? 'settings' : 'sibling';
    const centralized = parentDirSource === 'settings';
    const parentDir = explicitParent || settingRoot || mockParentDir(project.path);
    const requestedFolder = input.folderName?.trim() ?? '';
    const folderName =
      requestedFolder || (slug ? (centralized ? slug : `${project.name}-${slug}`) : null);
    const explicitBranch = input.branch?.trim() ?? '';
    const branch = explicitBranch || (slug ? `nest/${slug}` : null);
    const workspacePath = folderName ? mockJoin(parentDir, folderName) : null;
    const pathTaken = tasks.some(
      (task) =>
        task.kind !== 'checkout' &&
        workspacePath !== null &&
        mockPathKey(task.workspacePath) === mockPathKey(workspacePath),
    );
    const reuseBranch = input.reuseBranch === true;
    // The mock has no git: a branch exists when a task holds it, or when the
    // user typed one of the explicit `existing/...` fixtures of the preview.
    const holder = tasks.find(
      (task) =>
        task.kind !== 'checkout' &&
        branch !== null &&
        task.branch.toLowerCase() === branch.toLowerCase(),
    );
    const branchTaken = holder !== undefined;
    const branchExists =
      branchTaken ||
      (explicitBranch.length > 0 && explicitBranch.toLowerCase().startsWith('existing/'));
    const branchInUse = branchTaken;
    const branchReusable = branchExists && !branchInUse;
    const branchPlan = reuseBranch
      ? branch === null
        ? {
            available: false,
            error: 'Branch name is required to reuse an existing branch',
          }
        : !branchExists
          ? { available: false, error: `Branch "${branch}" does not exist` }
          : branchInUse
            ? {
                available: false,
                error: `Branch "${branch}" is already checked out in another worktree or task`,
              }
            : { available: true, error: null }
      : {
          available: !branchTaken,
          error: branchTaken ? 'Branch is already used by another task' : null,
        };
    return {
      slug,
      folderName,
      parentDir,
      parentDirSource,
      workspacePath,
      workspacePathAvailable: !pathTaken,
      workspacePathError: pathTaken ? 'Directory is already used by another task' : null,
      branch,
      branchAvailable: branchPlan.available,
      branchError: branchPlan.error,
      branchExists,
      branchInUse,
      branchWorktreePath: holder?.workspacePath ?? null,
      branchReusable,
    };
  }

  // Reduced fidelity: db sessions live in memory only. `db.query` and
  // `db.sessions.lastResult` never validate `sessionId`, cursors always answer
  // an empty final page, and SQL drafts are never stored.
  let dbConnections: DbConnection[] = [
    {
      id: 'db-demo-postgres',
      name: 'demo-web-dev',
      kind: 'postgres',
      host: 'localhost',
      port: 5432,
      username: 'nest_ro',
      defaultDatabase: 'shop',
      ssl: false,
      allowSelfSigned: false,
      readOnly: false,
      hasSecret: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ];
  const dbSessions = new Map<string, DbSessionSummary>();
  const dbLastResults = new Map<string, DbQueryResult>();
  let dbSessionSeq = 0;
  let dbMockDatabases = ['shop', 'shop_staging', 'analytics'];
  const dbMockTables: DbTable[] = [
    { schema: 'public', name: 'orders', kind: 'table' },
    { schema: 'public', name: 'customers', kind: 'table' },
    { schema: 'public', name: 'v_active_orders', kind: 'view' },
  ];

  // The mock never validates `sessionId`: an unknown session still gets a result,
  // it just is not tracked anywhere.
  function rememberDbResult(sessionId: string, result: DbQueryResult): DbQueryResult {
    const summary = dbSessions.get(sessionId);
    if (summary) {
      dbSessions.set(sessionId, {
        ...summary,
        state: 'idle',
        activeQueryId: null,
        activeQueryStartedAt: null,
        lastActivityAt: new Date().toISOString(),
        hasUnreadResult: true,
      });
      dbLastResults.set(sessionId, result);
    }
    return result;
  }

  async function handle(method: RpcMethod, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'app.info':
        return info;
      case 'app.openExternal':
        return undefined;
      case 'clipboard.read':
        return { text: clipboardText };
      case 'clipboard.write':
        clipboardText = String(params.text ?? '');
        return undefined;
      case 'harness.list':
        return profiles(Boolean(params.includeDisabled));
      case 'settings.get':
        return settings;
      case 'logs.info':
        return {
          enabled: settings.logging.enabled,
          directory: settings.logging.directory.trim() || 'logs',
          file: 'nest.log',
          sizeBytes: 0,
          error: null,
        };
      case 'logs.open':
        return { opened: false };
      case 'settings.update': {
        const disabled = params.disabledHarnesses;
        settings = {
          disabledHarnesses: Array.isArray(disabled)
            ? (disabled.map(String) as AppSettings['disabledHarnesses'])
            : settings.disabledHarnesses,
          customCommand:
            typeof params.customCommand === 'string'
              ? params.customCommand.trim()
              : settings.customCommand,
          harnessArgs:
            params.harnessArgs === undefined
              ? settings.harnessArgs
              : (params.harnessArgs as AppSettings['harnessArgs']),
          harnessEnv:
            params.harnessEnv === undefined
              ? settings.harnessEnv
              : (params.harnessEnv as AppSettings['harnessEnv']),
          shellCommand:
            typeof params.shellCommand === 'string'
              ? params.shellCommand.trim()
              : settings.shellCommand,
          customShells:
            params.customShells === undefined
              ? settings.customShells
              : (params.customShells as AppSettings['customShells']),
          terminal:
            params.terminal === undefined
              ? settings.terminal
              : mergeTerminal(params.terminal, settings.terminal),
          diffAppearance:
            params.diffAppearance === undefined
              ? settings.diffAppearance
              : DiffAppearanceSchema.parse(params.diffAppearance),
          worktreeRoot:
            typeof params.worktreeRoot === 'string'
              ? params.worktreeRoot.trim()
              : settings.worktreeRoot,
          copyEnvFiles:
            params.copyEnvFiles === undefined
              ? settings.copyEnvFiles
              : Boolean(params.copyEnvFiles),
          updateFeedUrl:
            typeof params.updateFeedUrl === 'string'
              ? params.updateFeedUrl.trim()
              : settings.updateFeedUrl,
          updatesEnabled:
            params.updatesEnabled === undefined
              ? settings.updatesEnabled
              : Boolean(params.updatesEnabled),
          newSessionDefault:
            params.newSessionDefault === undefined
              ? settings.newSessionDefault
              : (params.newSessionDefault as AppSettings['newSessionDefault']),
          uiDensity:
            typeof params.uiDensity === 'number'
              ? Math.min(1.35, Math.max(0.85, params.uiDensity))
              : settings.uiDensity,
          uiFontSize:
            typeof params.uiFontSize === 'number'
              ? Math.min(18, Math.max(11, Math.round(params.uiFontSize)))
              : settings.uiFontSize,
          uiTheme:
            typeof params.uiTheme === 'string'
              ? (params.uiTheme as AppSettings['uiTheme'])
              : settings.uiTheme,
          uiThemeId: mergeUiThemeId(params.uiThemeId, settings.uiThemeId),
          uiFontFamily:
            typeof params.uiFontFamily === 'string'
              ? params.uiFontFamily.trim()
              : settings.uiFontFamily,
          uiAccent:
            typeof params.uiAccent === 'string' ? params.uiAccent.toLowerCase() : settings.uiAccent,
          statusPalette:
            params.statusPalette === undefined
              ? settings.statusPalette
              : StatusPaletteSchema.parse(params.statusPalette),
          logging:
            params.logging === undefined
              ? settings.logging
              : {
                  ...settings.logging,
                  ...(params.logging as Partial<AppSettings['logging']>),
                },
        };
        return settings;
      }
      case 'extensions.list':
        return copyExtensions();
      case 'extensions.listBundled':
        // The browser preview ships no bundled packages.
        return [];
      case 'extensions.installBundled':
        throw new Error(`Bundled extension ${String(params.id)} is not available`);
      case 'extensions.install':
        // A browser tab has no folder picker and no profile directory.
        return null;
      case 'extensions.setEnabled': {
        const id = String(params.id);
        const enabled = Boolean(params.enabled);
        const extension = extensions.find((candidate) => candidate.id === id);
        if (!extension) throw new Error(`Extension ${id} is not installed`);
        const updated: ExtensionRecord = {
          ...extension,
          enabled,
          status: enabled ? 'active' : 'disabled',
          error: enabled ? extension.error : null,
          updatedAt: new Date().toISOString(),
        };
        extensions = extensions.map((candidate) => (candidate.id === id ? updated : candidate));
        emit({ type: 'extensions:changed' });
        return { ...updated, themes: updated.themes.map((theme) => ({ ...theme })) };
      }
      case 'extensions.remove':
        extensions = extensions.filter((candidate) => candidate.id !== String(params.id));
        emit({ type: 'extensions:changed' });
        return undefined;
      case 'extensions.grantConsent': {
        const id = String(params.id);
        const extension = extensions.find((candidate) => candidate.id === id);
        if (!extension) throw new Error(`Extension ${id} is not installed`);
        const approved: ExtensionRecord = {
          ...extension,
          consentGranted: true,
          status: extension.enabled ? 'active' : 'disabled',
          error: null,
          updatedAt: new Date().toISOString(),
        };
        extensions = extensions.map((candidate) => (candidate.id === id ? approved : candidate));
        emit({ type: 'extensions:changed' });
        return { ...approved, themes: approved.themes.map((theme) => ({ ...theme })) };
      }
      case 'extensions.getPluginSettings':
        return { ...(pluginSettings.get(String(params.id)) ?? {}) };
      case 'extensions.updatePluginSettings': {
        const values = (params.values ?? {}) as PluginSettingValues;
        pluginSettings.set(String(params.id), { ...values });
        return { ...values };
      }
      case 'plugins.snapshot':
        return structuredClone(pluginSnapshot);
      case 'plugins.runCommand': {
        const command = String(params.command);
        if (String(params.extensionId) === DEMO_EXTENSION_ID && command === DEMO_COMMAND) {
          demoRuns += 1;
          pluginSnapshot = demoSnapshot(demoRuns);
          emit({ type: 'plugins:updated', snapshot: structuredClone(pluginSnapshot) });
        }
        return undefined;
      }
      case 'plugins.setPanelVisibility':
        // The mock host has no sandbox to notify; the panel simply stays live.
        return undefined;
      case 'updates.status':
      case 'updates.check':
        return updateStatus();
      case 'updates.install':
        throw new Error('No downloaded update is ready to install');
      case 'usage.get':
        return usageSnapshot();
      case 'usage.history':
        return usageHistory(params as RpcParams<'usage.history'>);
      case 'usage.quotaHistory':
        return usageQuotaHistory(params as RpcParams<'usage.quotaHistory'>);
      case 'usage.refresh':
        return { pending: 0 };
      case 'notifications.show':
        return { shown: false };
      case 'notifications.badge':
        return undefined;
      case 'dialog.pickDirectory':
        return null;
      case 'projects.list':
        return projects;
      case 'projects.listRoots':
        return roots.map((root) => ({ ...root }));
      case 'projects.discover': {
        const rootPath = String(params.path ?? 'D:\\dev');
        const candidates = projects
          .map((project) => ({ project, relativePath: mockRelativePath(rootPath, project.path) }))
          .filter(
            (entry): entry is { project: Project; relativePath: string } =>
              entry.relativePath !== null,
          )
          .sort((left, right) => {
            if (left.relativePath === right.relativePath) return 0;
            if (left.relativePath === '.') return -1;
            if (right.relativePath === '.') return 1;
            return left.relativePath < right.relativePath ? -1 : 1;
          })
          .map((entry) => ({
            path: entry.project.path,
            relativePath: entry.relativePath,
            name: entry.project.name,
            alreadyAdded: true,
            existingProjectId: entry.project.id,
            eligible: true,
            reason: null,
            isSubmodule: false,
          }));
        const discovery: ProjectDiscoveryResult = {
          rootPath,
          rootName: rootPath.split(/[\\/]/).filter(Boolean).pop() ?? rootPath,
          rootAlreadySaved: roots.some((root) => mockPathKey(root.path) === mockPathKey(rootPath)),
          candidates,
          enclosingRepoPath: null,
          enclosingProjectId: null,
          warnings: [],
          truncated: false,
          complete: true,
        };
        // A folder named `*-worktree` stands in for a linked worktree, so the
        // preview can show the adopt flow without a filesystem.
        if (/-worktree$/i.test(mockPathKey(rootPath))) {
          const owner = projects[0];
          discovery.rootIsLinkedWorktree = true;
          discovery.enclosingRepoPath = owner?.path ?? null;
          discovery.enclosingProjectId = owner?.id ?? null;
        } else {
          discovery.rootIsLinkedWorktree = false;
        }
        return discovery;
      }
      case 'projects.import': {
        const rootPath = String(params.rootPath);
        const requested = (params.paths as string[] | undefined) ?? [];
        const saveRoot = params.saveRoot !== false;
        let root: ProjectRoot | null = null;
        if (saveRoot) {
          const existingRoot = roots.find(
            (candidate) => mockPathKey(candidate.path) === mockPathKey(rootPath),
          );
          root = existingRoot ?? {
            id: `root-${roots.length + 1}`,
            path: rootPath,
            createdAt: new Date().toISOString(),
          };
          if (!existingRoot) roots.push(root);
        }

        const added: ProjectImportResult['added'] = [];
        const existing: ProjectImportResult['existing'] = [];
        const skipped: ProjectImportResult['skipped'] = [];
        for (const entry of requested) {
          const projectPath = mockIsAbsolute(entry) ? entry : `${rootPath}\\${entry}`;
          const relativePath = mockRelativePath(rootPath, projectPath);
          if (relativePath === null) {
            skipped.push({
              path: projectPath,
              relativePath: entry,
              reason: 'outside_root',
              message: `${projectPath} is not inside ${rootPath}`,
            });
            continue;
          }
          const registered = projects.find(
            (project) => mockPathKey(project.path) === mockPathKey(projectPath),
          );
          if (registered) {
            existing.push({
              path: registered.path,
              relativePath,
              project: registered,
              checkout:
                tasks.find(
                  (task) => task.projectId === registered.id && task.kind === 'checkout',
                ) ?? null,
            });
            continue;
          }
          const project: Project = {
            id: `project-${projects.length + 1}`,
            name: projectPath.split(/[\\/]/).filter(Boolean).pop() ?? 'project',
            path: projectPath,
            setupScript: null,
            defaultBaseRef: 'origin/main',
            sortOrder: projects.length,
            hidden: false,
            createdAt: new Date().toISOString(),
          };
          projects.push(project);
          const checkout: Task = {
            id: `task-${tasks.length + 1}`,
            projectId: project.id,
            kind: 'checkout',
            slug: '@main',
            title: 'main checkout',
            branch: 'main',
            baseRef: null,
            workspacePath: projectPath,
            status: 'active',
            setupError: null,
            workflowStatus: 'in_progress',
            pinned: false,
            sortOrder: 0,
            notes: null,
            archivedAt: null,
            unread: false,
            createdAt: now,
            updatedAt: now,
          };
          tasks.push(checkout);
          added.push({ path: projectPath, relativePath, project, checkout });
        }

        const result: ProjectImportResult = { root, added, existing, skipped };
        return result;
      }
      case 'projects.removeRoot': {
        const rootId = String(params.rootId);
        const index = roots.findIndex((root) => root.id === rootId);
        if (index >= 0) roots.splice(index, 1);
        return undefined;
      }
      case 'projects.add': {
        const path = String(params.path ?? 'D:\\dev\\new-project');
        const project: Project = {
          id: `project-${projects.length + 1}`,
          name: path.split(/[\\/]/).pop() ?? 'project',
          path,
          setupScript: null,
          defaultBaseRef: 'origin/main',
          sortOrder: projects.length,
          hidden: false,
          createdAt: new Date().toISOString(),
        };
        projects.push(project);
        const checkout: Task = {
          id: `task-${tasks.length + 1}`,
          projectId: project.id,
          kind: 'checkout',
          slug: '@main',
          title: 'main checkout',
          branch: 'main',
          baseRef: null,
          workspacePath: path,
          status: 'active',
          setupError: null,
          workflowStatus: 'in_progress',
          pinned: false,
          sortOrder: 0,
          notes: null,
          archivedAt: null,
          unread: false,
          createdAt: now,
          updatedAt: now,
        };
        tasks.push(checkout);
        return { project, checkout };
      }
      case 'projects.remove': {
        const projectId = String(params.projectId);
        const removed = new Set(
          tasks.filter((task) => task.projectId === projectId).map((task) => task.id),
        );
        const index = projects.findIndex((project) => project.id === projectId);
        if (index >= 0) projects.splice(index, 1);
        tasks = tasks.filter((task) => task.projectId !== projectId);
        sessions = sessions.filter((session) => !removed.has(session.taskId));
        return undefined;
      }
      case 'projects.reveal':
      case 'tasks.reveal':
        return undefined;
      case 'projects.update': {
        const project = projects.find((candidate) => candidate.id === params.projectId);
        if (!project) throw new Error('project not found');
        if (params.name !== undefined) project.name = String(params.name).trim();
        if (params.setupScript !== undefined) {
          project.setupScript = params.setupScript ? String(params.setupScript) : null;
        }
        if (params.defaultBaseRef !== undefined) {
          const ref = params.defaultBaseRef ? String(params.defaultBaseRef).trim() : '';
          project.defaultBaseRef = ref || null;
        }
        if (params.hidden !== undefined) project.hidden = Boolean(params.hidden);
        emit({ type: 'project:updated', project: { ...project } });
        return { ...project };
      }
      case 'projects.baseCheck': {
        const project = projects.find((candidate) => candidate.id === params.projectId);
        if (!project)
          return { defaultBaseRef: null, mainBranch: null, mismatchedBranches: [], matches: true };
        const mainBranch = 'main';
        const matches =
          project.defaultBaseRef === null ||
          project.defaultBaseRef === mainBranch ||
          project.defaultBaseRef === `origin/${mainBranch}`;
        return {
          defaultBaseRef: project.defaultBaseRef,
          mainBranch,
          mismatchedBranches: matches ? [] : [mainBranch],
          matches,
        };
      }
      case 'projects.reorder': {
        (params.projectIds as string[]).forEach((projectId, index) => {
          const project = projects.find((candidate) => candidate.id === projectId);
          if (project) project.sortOrder = index;
        });
        projects.sort((a, b) => a.sortOrder - b.sortOrder);
        return undefined;
      }
      case 'tasks.list': {
        const includeArchived = params.includeArchived !== false;
        return tasks.filter(
          (task) =>
            (params.projectId === undefined || task.projectId === params.projectId) &&
            (includeArchived || task.status === 'active'),
        );
      }
      case 'tasks.openCheckout': {
        const checkout = tasks.find(
          (candidate) => candidate.projectId === params.projectId && candidate.kind === 'checkout',
        );
        if (!checkout) throw new Error('checkout not found');
        return { ...checkout };
      }
      case 'tasks.adoptWorktree': {
        const path = String(params.path ?? '');
        const existing = tasks.find(
          (task) => mockPathKey(task.workspacePath) === mockPathKey(path),
        );
        if (existing) return { ...existing };
        const project = projects[0];
        if (!project) throw new Error('no project to adopt a worktree into');
        const folder = path.split(/[\\/]/).filter(Boolean).pop() ?? 'worktree';
        const slug = folder.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const adopted: Task = {
          id: `task-${tasks.length + 1}`,
          projectId: project.id,
          kind: 'worktree',
          slug,
          title: folder,
          branch: `nest/${slug}`,
          baseRef: null,
          workspacePath: path,
          status: 'active',
          setupError: null,
          workflowStatus: 'in_progress',
          pinned: false,
          sortOrder: 0,
          notes: null,
          archivedAt: null,
          unread: false,
          createdAt: now,
          updatedAt: now,
        };
        tasks.push(adopted);
        return { ...adopted };
      }
      case 'tasks.syncWorktrees':
        return { changed: false };
      case 'tasks.preview': {
        const project = projects.find((candidate) => candidate.id === params.projectId);
        if (!project) throw new Error('project not found');
        const explicit = params.baseRef ? String(params.baseRef) : null;
        const plan = planMockWorkspace(project, {
          title: params.title === undefined ? undefined : String(params.title),
          parentDir: params.parentDir === undefined ? undefined : String(params.parentDir),
          folderName: params.folderName === undefined ? undefined : String(params.folderName),
          branch: params.branch === undefined ? undefined : String(params.branch),
          reuseBranch: params.reuseBranch === true,
        });
        return {
          ...plan,
          baseRef: explicit ?? project.defaultBaseRef,
          baseSource: explicit ? ('explicit' as const) : ('project' as const),
          baseAvailable: true,
        };
      }
      case 'tasks.create': {
        const id = `task-${tasks.length + 1}`;
        const project = projects.find((candidate) => candidate.id === params.projectId);
        const title = String(params.title ?? 'new task');
        const plan = project
          ? planMockWorkspace(project, {
              title,
              parentDir: params.parentDir === undefined ? undefined : String(params.parentDir),
              folderName: params.folderName === undefined ? undefined : String(params.folderName),
              branch: params.branch === undefined ? undefined : String(params.branch),
              reuseBranch: params.reuseBranch === true,
            })
          : null;
        const slug = plan?.slug ?? title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        // Reusing a branch is only possible when git knows it and nobody holds
        // it, exactly like the core planner.
        const reuseBranch = params.reuseBranch === true;
        if (reuseBranch && plan) {
          if (plan.branchExists !== true) {
            const error = new Error(`Branch "${plan.branch}" does not exist`);
            error.name = 'branch_missing';
            throw error;
          }
          if (plan.branchReusable !== true) {
            const error = new Error(
              `Branch "${plan.branch}" is already checked out in another worktree or task`,
            );
            error.name = 'branch_in_use';
            throw error;
          }
        }
        const operationId = String(params.operationId);
        if (project && params.setupScript !== undefined) {
          project.setupScript = params.setupScript ? String(params.setupScript) : null;
        }
        const progressProjectId = String(params.projectId);
        emit({ type: 'task:progress', operationId, projectId: progressProjectId, step: 'fetch' });
        await new Promise((resolve) => setTimeout(resolve, 120));
        emit({
          type: 'task:progress',
          operationId,
          projectId: progressProjectId,
          step: 'worktree',
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        emit({ type: 'task:progress', operationId, projectId: progressProjectId, step: 'setup' });
        await new Promise((resolve) => setTimeout(resolve, 120));
        const task: Task = {
          id,
          projectId: String(params.projectId),
          kind: 'worktree',
          slug,
          title,
          branch: plan?.branch ?? `nest/${slug}`,
          baseRef: reuseBranch ? null : params.baseRef ? String(params.baseRef) : 'origin/main',
          workspacePath: plan?.workspacePath ?? `D:\\dev\\nest-worktrees\\nest-demo\\${slug}`,
          status: 'active',
          setupError: null,
          workflowStatus: 'in_progress',
          pinned: false,
          sortOrder: 0,
          notes: null,
          archivedAt: null,
          unread: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        tasks.push(task);
        emit({
          type: 'task:operation',
          operationId,
          projectId: progressProjectId,
          state: 'done',
          taskId: id,
        });
        return task;
      }
      case 'tasks.abort':
        return { aborted: false };
      case 'tasks.remove': {
        const index = tasks.findIndex((task) => task.id === params.taskId);
        if (index >= 0) tasks.splice(index, 1);
        return undefined;
      }
      case 'tasks.update': {
        const task = tasks.find((candidate) => candidate.id === params.taskId);
        if (!task) throw new Error('task not found');
        if (params.title !== undefined) {
          if (task.kind === 'checkout') throw new Error('Main checkout cannot be renamed');
          const title = String(params.title).trim();
          if (!title) throw new Error('Task title cannot be empty');
          task.title = title;
        }
        if (params.workflowStatus !== undefined) {
          task.workflowStatus = params.workflowStatus as Task['workflowStatus'];
        }
        if (params.pinned !== undefined) task.pinned = Boolean(params.pinned);
        if (params.notes !== undefined) {
          const notes = params.notes === null ? '' : String(params.notes).trim();
          task.notes = notes ? String(params.notes) : null;
        }
        if (params.unread !== undefined) task.unread = Boolean(params.unread);
        if (params.sortOrder !== undefined) task.sortOrder = Number(params.sortOrder);
        task.updatedAt = new Date().toISOString();
        emit({ type: 'task:updated', task: { ...task } });
        return { ...task };
      }
      case 'tasks.setup': {
        const task = tasks.find((candidate) => candidate.id === params.taskId);
        if (!task) throw new Error('task not found');
        if (task.kind === 'checkout') throw new Error('Main checkout does not run worktree setup');
        task.setupError = null;
        task.updatedAt = new Date().toISOString();
        emit({ type: 'task:updated', task: { ...task } });
        return { ...task };
      }
      case 'tasks.archive': {
        const task = tasks.find((candidate) => candidate.id === params.taskId);
        if (!task) throw new Error('task not found');
        if (task.kind === 'checkout') throw new Error('Main checkout cannot be archived');
        task.status = 'archived';
        task.archivedAt = new Date().toISOString();
        task.pinned = false;
        task.updatedAt = new Date().toISOString();
        emit({ type: 'task:updated', task: { ...task } });
        return { ...task };
      }
      case 'tasks.restore': {
        const task = tasks.find((candidate) => candidate.id === params.taskId);
        if (!task) throw new Error('task not found');
        task.status = 'active';
        task.archivedAt = null;
        task.updatedAt = new Date().toISOString();
        emit({ type: 'task:updated', task: { ...task } });
        return { ...task };
      }
      case 'tasks.reorder': {
        (params.taskIds as string[]).forEach((taskId, index) => {
          const task = tasks.find((candidate) => candidate.id === taskId);
          if (task) task.sortOrder = index;
        });
        return undefined;
      }
      case 'sessions.list':
        return sessions;
      case 'sessions.reorder': {
        const taskId = String(params.taskId);
        const own = sessions.filter((session) => session.taskId === taskId);
        const ordered: Session[] = [];
        for (const id of (params.sessionIds as string[]).map(String)) {
          const index = own.findIndex((session) => session.id === id);
          if (index >= 0) ordered.push(...own.splice(index, 1));
        }
        // Sessions the caller did not list keep their order and land last,
        // exactly like the core service.
        ordered.push(...own);
        let cursor = 0;
        sessions = sessions.map((session) =>
          session.taskId === taskId ? (ordered[cursor++] ?? session) : session,
        );
        return undefined;
      }
      case 'sessions.history':
        return [];
      case 'sessions.openConversation':
      case 'sessions.conversationContext':
        throw new Error('Conversation not found');
      case 'sessions.start': {
        const task = tasks.find((candidate) => candidate.id === params.taskId);
        const harness = harnesses.find((candidate) => candidate.id === params.harnessId);
        const session: Session = {
          id: `session-${sessions.length + 1}`,
          taskId: String(params.taskId),
          harnessId: harness?.id ?? 'shell',
          title: `${harness?.label ?? 'Harness'} ${sessions.length + 1}`,
          status: 'running',
          cwd: task?.workspacePath ?? '',
          exitCode: null,
          harnessSessionId: `ses_mock_${sessions.length + 1}`,
          resumeMode: 'exact',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        sessions = [...sessions, session];
        setTimeout(() => emitData(session.id, GREETING), 80);
        return session;
      }
      case 'sessions.write': {
        const data = String(params.data ?? '');
        const sessionId = String(params.sessionId);
        const reply =
          data.includes('\r') || data.includes('\n')
            ? 'you said: hello\r\n\u001b[32m>\u001b[0m '
            : '';
        if (reply) {
          setTimeout(() => emitData(sessionId, reply), 60);
        }
        return undefined;
      }
      case 'sessions.stop': {
        const session = sessions.find((candidate) => candidate.id === params.sessionId);
        if (session) {
          session.status = 'exited';
          session.updatedAt = new Date().toISOString();
          emit({ type: 'session:status', session: { ...session } });
        }
        return undefined;
      }
      case 'sessions.close': {
        sessions = sessions.filter((candidate) => candidate.id !== params.sessionId);
        return undefined;
      }
      case 'sessions.rename': {
        const session = sessions.find((candidate) => candidate.id === params.sessionId);
        if (!session) throw new Error('session not found');
        // Same policy as the core service: one line, no doubled spaces, a
        // title that is not empty, and `updatedAt` untouched so the tab keeps
        // its place in the recent sort.
        const title = String(params.title ?? '')
          .replace(/\s+/g, ' ')
          .trim();
        if (title.length === 0) throw new Error('Session title cannot be empty');
        session.title = title.slice(0, 160);
        const updated = { ...session };
        emit({ type: 'session:status', session: updated });
        return updated;
      }
      case 'sessions.resume': {
        const session = sessions.find((candidate) => candidate.id === params.sessionId);
        if (!session) throw new Error('session not found');
        const harness = harnesses.find((candidate) => candidate.id === session.harnessId);
        session.status = 'running';
        session.exitCode = null;
        session.updatedAt = new Date().toISOString();
        const updated = { ...session };
        emit({ type: 'session:status', session: updated });
        setTimeout(() => {
          emitData(
            session.id,
            `\r\n── resume ${harness?.label ?? session.harnessId} ──\r\n${GREETING}`,
          );
        }, 80);
        return updated;
      }
      case 'sessions.restart': {
        const session = sessions.find((candidate) => candidate.id === params.sessionId);
        if (!session) throw new Error('session not found');
        const harness = harnesses.find((candidate) => candidate.id === session.harnessId);
        const clear = params.clearScrollback !== false;
        session.status = 'running';
        session.exitCode = null;
        session.harnessSessionId = null;
        session.resumeMode = 'latest';
        session.title = harness?.label ?? session.title;
        session.updatedAt = new Date().toISOString();
        if (clear) streamPositions.set(session.id, 0);
        const updated = { ...session };
        if (clear) emit({ type: 'session:reset', sessionId: session.id });
        emit({ type: 'session:status', session: updated });
        setTimeout(() => emitData(session.id, GREETING), 80);
        return updated;
      }
      case 'sessions.resize':
        return undefined;
      case 'sessions.askAgent': {
        // The Git Graph prompt only ever reaches a PTY; the mock shows it in
        // the session tab exactly like a real write would.
        const taskId = String(params.taskId);
        const sessionId = String(params.sessionId);
        const prompt = String(params.prompt ?? '');
        const session = sessions.find((candidate) => candidate.id === sessionId);
        if (session === undefined) throw new Error(`Session ${sessionId} was not found`);
        if (session.taskId !== taskId) {
          throw new Error('The session belongs to another task, so the prompt did not leave');
        }
        if (isShellHarnessId(session.harnessId)) {
          throw new Error('A plain shell cannot answer the prompt: pick an agent session');
        }
        if (!isLiveSessionStatus(session.status)) {
          throw new Error(`The session is ${session.status}, so there is no agent to ask`);
        }
        emitData(sessionId, params.submit === false ? prompt : `${prompt}\r\n`);
        return { delivered: true as const };
      }
      case 'sessions.scrollback': {
        const sessionId = String(params.sessionId);
        const position = streamPositions.get(sessionId) ?? 0;
        return {
          data: sessionId === 'session-fake' ? GREETING : '',
          position: sessionId === 'session-fake' ? position : 0,
        };
      }
      case 'git.status':
      case 'git.statusWithCounts':
        return status;
      case 'git.diff': {
        const mode = (params.mode as DiffMode | undefined) ?? 'both';
        const descriptor: DiffDescriptor = {
          mode,
          baseRef: mode === 'base' ? 'origin/main' : null,
          workspaceIncludesIndex: mode === 'base',
          anchorSide: mode === 'staged' ? 'index' : mode === 'both' ? 'mixed' : 'worktree',
        };
        if (mode === 'both' || mode === 'base') return { descriptor, files: diff.files };
        const staged = mode === 'staged';
        return { descriptor, files: diff.files.filter((file) => file.staged === staged) };
      }
      case 'git.stage':
      case 'git.unstage': {
        // The mock keeps one side per path: staging folds the counts into the
        // index, unstaging puts them back into the worktree.
        const paths = new Set((params.paths as string[] | undefined) ?? []);
        const staging = method === 'git.stage';
        status.files = status.files.map((file) => {
          if (!paths.has(file.path)) return file;
          const additions = file.additions ?? 0;
          const deletions = file.deletions ?? 0;
          return staging
            ? {
                ...file,
                indexStatus: file.untracked ? 'A' : 'M',
                worktreeStatus: ' ',
                staged: true,
                unstaged: false,
                untracked: false,
                stagedAdditions: additions,
                stagedDeletions: deletions,
                unstagedAdditions: null,
                unstagedDeletions: null,
              }
            : {
                ...file,
                indexStatus: ' ',
                worktreeStatus: 'M',
                staged: false,
                unstaged: true,
                untracked: false,
                stagedAdditions: null,
                stagedDeletions: null,
                unstagedAdditions: additions,
                unstagedDeletions: deletions,
              };
        });
        return status;
      }
      case 'git.commit': {
        status.files = status.files.filter((file) => !file.staged);
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return { hash: 'abc1234', summary: String(params.message ?? '') };
      }
      case 'git.push':
        return { output: 'Everything up-to-date (mock)' };
      case 'git.log': {
        const limit = Number(params.limit ?? 50);
        const skip = Number(params.skip ?? 0);
        const ref = params.ref ? String(params.ref) : null;
        const scope: 'head' | 'branches' | 'all' =
          params.scope === 'all' || params.scope === 'branches' ? params.scope : 'head';
        const search = params.search ? String(params.search).toLowerCase().trim() : '';

        // The fixture refs mirror a real repository, so each scope reaches a
        // different slice of the same list; an explicit ref wins over the scope.
        const rootsForRef = (value: string): GitCommit[] => {
          const decorated = commits.filter((commit) =>
            commit.refs.some(
              (entry) =>
                entry === value ||
                entry.replace(/^HEAD -> /, '') === value ||
                entry.replace(/^tag: /, '') === value,
            ),
          );
          if (decorated.length > 0) return decorated;
          return value === 'HEAD' || value === 'main' ? [commits[0]!] : commits.slice(1);
        };
        const rootsForScope = (value: 'head' | 'branches' | 'all'): GitCommit[] => {
          if (value === 'all') return commits.filter((commit) => commit.refs.length > 0);
          if (value === 'branches') {
            return commits.filter((commit) =>
              commit.refs.some((entry) => !entry.startsWith('origin/')),
            );
          }
          return [commits[0]!];
        };

        const walked = reachableFrom(ref ? rootsForRef(ref) : rootsForScope(scope));
        const list = commits.filter((commit) => walked.has(commit.hash));
        const matched = search
          ? list.filter(
              (commit) =>
                commit.hash.toLowerCase().startsWith(search) ||
                commit.subject.toLowerCase().includes(search) ||
                commit.body.toLowerCase().includes(search) ||
                commit.authorName.toLowerCase().includes(search) ||
                commit.authorEmail.toLowerCase().includes(search),
            )
          : list;
        return {
          commits: matched.slice(skip, skip + limit),
          hasMore: matched.length > skip + limit,
        };
      }
      case 'git.commitDetail': {
        const hash = String(params.hash);
        const commit = commits.find((candidate) => candidate.hash === hash) ?? commits[0]!;
        return { commit, files: diff.files };
      }
      case 'git.commitSummary': {
        const hash = String(params.hash);
        const commit = commits.find((candidate) => candidate.hash === hash) ?? commits[0]!;
        return {
          commit,
          files: diff.files.map((file) => ({
            path: file.path,
            oldPath: file.oldPath,
            status: file.status,
            additions: file.binary ? null : file.additions,
            deletions: file.binary ? null : file.deletions,
            binary: file.binary === true,
            modeChanged: file.modeChanged === true,
          })),
        };
      }
      case 'git.commitFiles':
        return diff.files.map(({ path, oldPath, status, modeChanged }) => ({
          path,
          oldPath,
          status,
          modeChanged: modeChanged === true,
        }));
      case 'git.commitStats':
        return diff.files.map(({ path, binary, additions, deletions }) => ({
          path,
          additions: binary ? null : additions,
          deletions: binary ? null : deletions,
        }));
      case 'git.commitDiff': {
        const hash = String(params.hash);
        const commit = commits.find((candidate) => candidate.hash === hash) ?? commits[0]!;
        const path = params.path ? String(params.path) : null;
        const oldPath = params.oldPath ? String(params.oldPath) : null;
        const files = path
          ? diff.files.filter(
              (file) => file.path === path || (oldPath !== null && file.oldPath === oldPath),
            )
          : diff.files;
        return { commit, files };
      }
      case 'git.branches':
        return branches;
      case 'git.compare': {
        const base = String(params.base);
        const head = params.head ? String(params.head) : 'HEAD';
        return {
          base,
          head,
          mergeBase: commits[1]!.hash,
          ahead: 2,
          behind: 0,
          commits: commits.slice(0, 2),
          commitsTruncated: false,
          files: diff.files.map((file) => ({
            path: file.path,
            oldPath: file.oldPath,
            status: file.status,
            additions: file.additions,
            deletions: file.deletions,
          })),
        };
      }
      case 'git.compareDiff': {
        const base = String(params.base);
        const head = params.head ? String(params.head) : 'HEAD';
        const path = params.path ? String(params.path) : null;
        return {
          base,
          head,
          mergeBase: commits[1]!.hash,
          files: path ? diff.files.filter((file) => file.path === path) : diff.files,
        };
      }
      case 'git.branchDiffSummary': {
        const base = mockBranchDiffBase(params.base);
        const commitHash = params.commitHash ? String(params.commitHash) : null;
        const commit = commitHash
          ? (commits.find((candidate) => candidate.hash === commitHash) ?? commits[0]!)
          : null;
        const allFiles = diff.files.map((file) => ({
          path: file.path,
          oldPath: file.oldPath,
          status: file.status,
          additions: file.binary ? null : file.additions,
          deletions: file.binary ? null : file.deletions,
          binary: file.binary === true,
          // The fixture opens with work that is not committed yet.
          uncommitted: true,
        }));
        // A selected commit narrows the file list only; the branch metadata
        // (commit picker, ahead/behind) stays the same as the whole-branch view.
        const files = commit ? allFiles.slice(0, 1) : allFiles;
        return {
          base,
          resolvedBaseName: 'origin/main',
          baseSource: params.base ? ('explicit' as const) : ('topology' as const),
          baseRemoteStatus: null,
          headLabel: branches.current ?? 'HEAD',
          mergeBase: commits[1]!.hash,
          ahead: 2,
          behind: 0,
          commits: commits.slice(0, 2),
          commitsTruncated: false,
          uncommittedCount: commit ? 0 : files.filter((file) => file.uncommitted).length,
          files,
          totalFiles: files.length,
          truncated: false,
        };
      }
      case 'git.branchDiffFile': {
        const path = String(params.path);
        const commitHash = params.commitHash ? String(params.commitHash) : null;
        const base = mockBranchDiffBase(params.base);
        const fixture = diff.files.find((file) => file.path === path);
        const newText = mockFileContent[path] ?? `// ${path}\n`;
        const oldText = commitHash || base === null ? '' : (mockBaselineText[path] ?? '');
        return {
          path,
          oldPath: params.oldPath ? String(params.oldPath) : (fixture?.oldPath ?? null),
          status: base === null && !commitHash ? 'added' : (fixture?.status ?? 'added'),
          oldText: fixture?.binary ? '' : oldText,
          newText: fixture?.binary ? '' : newText,
          binary: fixture?.binary === true,
          tooLarge: false,
          fromRef: commitHash ?? (base === null ? null : commits[1]!.hash),
          toRef: commitHash,
        };
      }
      case 'git.branchDiffSearch': {
        const query = String(params.query).toLowerCase();
        const matches: Array<{ path: string; line: number; text: string }> = [];
        for (const file of diff.files) {
          for (const hunk of file.hunks) {
            for (const line of hunk.lines) {
              if (line.type !== 'add' && line.type !== 'del') continue;
              const text = line.text;
              if (!text.toLowerCase().includes(query)) continue;
              matches.push({ path: file.path, line: line.newLine ?? line.oldLine ?? 0, text });
            }
          }
        }
        return { matches: matches.slice(0, 200), truncated: matches.length > 200 };
      }
      case 'git.fetch':
        return { output: 'Fetched origin (mock)' };
      case 'git.pull':
        return { output: 'Already up to date (mock)' };
      case 'git.checkout': {
        const branch = String(params.branch);
        if (params.create && !branches.local.some((item) => item.name === branch)) {
          branches.local.push({
            name: branch,
            remote: false,
            current: true,
            upstream: null,
            ahead: 0,
            behind: 0,
            gone: false,
            tip: commits[0]!.hash,
            subject: 'Created in the mock client',
            committedAt: new Date().toISOString(),
            worktreePath: null,
          });
        }
        status.branch = branch;
        branches.current = branch;
        branches.detached = false;
        for (const item of branches.local) item.current = item.name === branch;
        return status;
      }
      case 'git.checkoutCommit': {
        const hash = String(params.hash);
        if (!commits.some((commit) => commit.hash === hash)) {
          throw new Error(`Unknown commit: ${hash}`);
        }
        const currentTip = branches.local.find((branch) => branch.current)?.tip ?? null;
        if (params.expectedHead !== undefined && params.expectedHead !== currentTip) {
          throw new Error('HEAD moved since the history was read');
        }
        if (status.files.length > 0) {
          throw new Error('The working tree has uncommitted changes');
        }
        status.branch = 'HEAD';
        branches.current = null;
        branches.detached = true;
        for (const item of branches.local) item.current = false;
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return status;
      }
      case 'git.createBranch': {
        const name = String(params.name);
        const from = String(params.from);
        const start = commits.find((commit) => commit.hash === from);
        if (!start) throw new Error(`Unknown start point: ${from}`);
        if (branches.local.some((branch) => branch.name === name)) {
          throw new Error(`Branch ${name} already exists`);
        }
        const checkout = params.checkout === true;
        if (checkout && status.files.length > 0) {
          throw new Error('The working tree has uncommitted changes');
        }
        branches.local.push({
          name,
          remote: false,
          current: checkout,
          upstream: null,
          ahead: 0,
          behind: 0,
          gone: false,
          tip: start.hash,
          subject: start.subject,
          committedAt: start.committedAt,
          worktreePath: null,
        });
        if (checkout) {
          status.branch = name;
          branches.current = name;
          branches.detached = false;
          for (const item of branches.local) item.current = item.name === name;
        }
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return branches;
      }
      case 'git.deleteBranch': {
        const name = String(params.branch);
        const force = params.force === true;
        if (branches.current === name) {
          throw new Error(`Cannot delete the currently checked out branch ${name}`);
        }
        if (isProtectedBranch(name, branches.baseRef)) {
          throw new Error(`Cannot delete protected branch ${name}`);
        }
        const index = branches.local.findIndex((branch) => branch.name === name);
        const branch = index < 0 ? undefined : branches.local[index];
        if (!branch) throw new Error(`Branch ${name} was not found`);
        if (branch.worktreePath !== null) {
          throw new Error(`Branch ${name} is checked out in ${branch.worktreePath}`);
        }
        if (!force) {
          // `-d` only accepts a branch whose tip the current branch already
          // reaches; anything else needs the explicit `force` confirmation.
          const tip = branches.local.find((item) => item.current)?.tip ?? null;
          const head = tip === null ? undefined : commitByHash.get(tip);
          if (head && !reachableFrom([head]).has(branch.tip)) {
            throw new Error(`Branch ${name} is not fully merged`);
          }
        }
        branches.local.splice(index, 1);
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return branches;
      }
      case 'git.discard': {
        const paths = new Set((params.paths as string[] | undefined) ?? []);
        const side = (params.side as 'staged' | 'unstaged' | 'both' | undefined) ?? 'both';
        status.files = status.files.flatMap((file) => {
          if (!paths.has(file.path)) return [file];
          // `unstaged` restores the worktree from the index, so a staged part of
          // the same file stays in the list with its worktree counters cleared.
          if (side === 'unstaged' && file.staged) {
            return [
              {
                ...file,
                worktreeStatus: ' ',
                unstaged: false,
                additions: file.stagedAdditions,
                deletions: file.stagedDeletions,
                unstagedAdditions: null,
                unstagedDeletions: null,
              },
            ];
          }
          return [];
        });
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return status;
      }
      case 'git.discardAll': {
        const side = (params.side as 'staged' | 'unstaged' | 'both' | undefined) ?? 'both';
        let discarded = 0;
        let skippedConflicts = 0;
        status.files = status.files.flatMap((file) => {
          // A conflict is its own state: it stays in the list and is reported
          // instead of being dropped.
          if (file.conflict) {
            skippedConflicts += 1;
            return [file];
          }
          const selected =
            side === 'unstaged'
              ? file.unstaged
              : side === 'staged'
                ? file.staged
                : file.staged || file.unstaged;
          if (!selected) return [file];
          discarded += 1;
          // `unstaged` restores the worktree from the index, so a staged part of
          // the same file stays in the list with its worktree counters cleared.
          if (side === 'unstaged' && file.staged) {
            return [
              {
                ...file,
                worktreeStatus: ' ',
                unstaged: false,
                additions: file.stagedAdditions,
                deletions: file.stagedDeletions,
                unstagedAdditions: null,
                unstagedDeletions: null,
              },
            ];
          }
          return [];
        });
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return { status, discarded, skippedConflicts };
      }
      case 'git.readDiffEdit': {
        const path = String(params.path ?? '');
        const text = mockFileContent[path] ?? `// ${path}\n`;
        // The mock has no index, so the baseline is the fixture file the diff
        // hunk was taken from.
        return {
          text,
          originalText: mockBaselineText[path] ?? '',
          fileHash: mockDigest(text),
        };
      }
      case 'git.saveDiffEdit':
        // Nothing is written in the preview; the hash only has to be stable and
        // match the sha256 shape the real client returns.
        return { fileHash: mockDigest(String(params.text ?? '')) };
      case 'git.operationStatus':
        return {
          operation,
          conflicts: status.files.filter((file) => file.conflict).map((file) => file.path),
        };
      case 'git.cherryPick':
      case 'git.revert': {
        const tip = branches.local.find((branch) => branch.current)?.tip ?? null;
        if (params.expectedHead !== undefined && params.expectedHead !== tip) {
          throw new Error('HEAD moved since the history was read');
        }
        if (status.files.length > 0) {
          throw new Error('The working tree has uncommitted changes');
        }
        const hashes = (params.hashes as string[] | undefined) ?? [];
        if (hashes.some((hash) => !commits.some((commit) => commit.hash === hash))) {
          throw new Error('The series names a commit this repository does not have');
        }
        // The preview has no commit graph to replay, so a series finishes at
        // once; the conflict state the fixture opens with is where the banner
        // and the conflict editor are demonstrated.
        operation = null;
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return { status, completed: true, conflicted: false, operation: null };
      }
      case 'git.rebase': {
        const target = sequenceTarget(params, 'onto', 'rebase');
        // No patches are replayed in the preview: the branch simply lands on the
        // target tip, which is what a clean rebase leaves behind.
        for (const branch of branches.local) if (branch.current) branch.tip = target.tip;
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return { status, completed: true, conflicted: false, operation: null };
      }
      case 'git.merge': {
        const target = sequenceTarget(params, 'branch', 'merge');
        const tip = branches.local.find((branch) => branch.current)?.tip ?? null;
        const current = tip === null ? undefined : commitByHash.get(tip);
        if (current && reachableFrom([current]).has(target.tip)) {
          // The branch is already an ancestor, so git reports `Already up to
          // date` and nothing moves.
          emit({ type: 'git:changed', taskId: String(params.taskId) });
          return { status, completed: true, conflicted: false, operation: null };
        }
        if (tip !== null) {
          // A clean merge joins the two tips; the preview does not replay the
          // patches in between, so the merge commit is the whole result.
          const merge: GitCommit = {
            hash: mockHash(`merge:${tip}:${target.tip}`),
            parents: [tip, target.tip],
            authorName: 'Nest Dev',
            authorEmail: 'dev@example.com',
            authoredAt: now,
            committedAt: now,
            subject: `Merge branch '${target.name}'`,
            body: '',
            refs: [],
          };
          commits.unshift(merge);
          commitByHash.set(merge.hash, merge);
          for (const branch of branches.local) if (branch.current) branch.tip = merge.hash;
        }
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return { status, completed: true, conflicted: false, operation: null };
      }
      case 'git.dropPreview': {
        return dropPreview(params);
      }
      case 'git.drop': {
        const tip = branches.local.find((branch) => branch.current)?.tip ?? null;
        if (params.expectedHead !== undefined && params.expectedHead !== tip) {
          throw new Error('HEAD moved since the history was read');
        }
        const preview = dropPreview(params);
        if (!preview.allowed) throw new Error(preview.reason ?? 'Drop is not allowed');
        const dropped = new Set(preview.dropHashes);
        // The preview has no rebase to run, so the dropped commits leave the
        // fixture at once and every kept commit points past them.
        const parents = new Map(commits.map((commit) => [commit.hash, commit.parents]));
        const kept = commits.filter((commit) => !dropped.has(commit.hash));
        for (const commit of kept) {
          const resolved: string[] = [];
          for (const parent of parents.get(commit.hash) ?? []) {
            let next: string | null = parent;
            while (next !== null && dropped.has(next)) next = parents.get(next)?.[0] ?? null;
            if (next !== null && !resolved.includes(next)) resolved.push(next);
          }
          commit.parents = resolved;
        }
        commits.splice(0, commits.length, ...kept);
        const head = kept[0]?.hash ?? null;
        for (const branch of branches.local) if (branch.current && head !== null) branch.tip = head;
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return {
          status,
          completed: true,
          conflicted: false,
          operation: null,
          recoveryRef:
            preview.branch === null
              ? 'refs/nest-recovery/head'
              : `refs/nest-recovery/${preview.branch}`,
          restoreCommand: `git reset --hard refs/nest-recovery/${preview.branch ?? 'head'}`,
        };
      }
      case 'git.operationContinue': {
        if (operation === null) throw new Error('No operation is in progress');
        const conflicts = status.files.filter((file) => file.conflict);
        if (conflicts.length > 0) {
          throw new Error(`${conflicts.length} file(s) still have conflicts`);
        }
        operation = null;
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return { status, completed: true, conflicted: false, operation: null };
      }
      case 'git.operationAbort': {
        if (operation === null) throw new Error('No operation is in progress');
        operation = null;
        emit({ type: 'git:changed', taskId: String(params.taskId) });
        return status;
      }
      case 'git.conflict.read': {
        const taskId = String(params.taskId);
        const path = String(params.path);
        const snapshot = conflictSnapshot(taskId, path);
        const file = conflictFiles.get(path);
        const unsupported = (
          reason: 'binary' | 'not_unmerged',
          message: string,
        ): ConflictReadResult => ({ supported: false, snapshot, reason, message });
        if (file === undefined) {
          return unsupported('not_unmerged', `${path} has no unmerged index entries.`);
        }
        if (file.text === null) {
          return unsupported('binary', 'A binary file has no conflict markers to resolve.');
        }

        const text = file.text;
        const blocks = parseConflictBlocks(text).blocks;
        const markerLength = blocks.reduce((size, block) => Math.max(size, block.markerLength), 7);
        // The mock has no index blobs, so a side is the file with every block
        // folded to that side. Ambiguous blocks fold to null, like real core.
        const fold = (pick: (block: ConflictBlock) => string): string | null => {
          const folded = replaceConflictBlocks(
            text,
            blocks.map((block) => ({ blockId: block.id, replacement: pick(block) })),
            markerLength,
          );
          return folded.ok ? folded.text : null;
        };
        return {
          supported: true,
          unchanged: false,
          snapshot,
          text,
          currentFileText: fold((block) => block.currentText),
          incomingFileText: fold((block) => block.incomingText),
          baseFileText: fold((block) => block.baseText ?? ''),
          markerLength,
        };
      }
      case 'git.conflict.save': {
        const taskId = String(params.taskId);
        const path = String(params.path);
        const snapshot = conflictSnapshot(taskId, path);
        const file = conflictFiles.get(path);
        if (file === undefined) throw new Error(`${path} is not a conflict`);
        if (file.text === null) throw new Error(`${path} is binary and cannot be saved here`);
        if (snapshotMoved(params.expectedSnapshot as ConflictSnapshotRef | undefined, snapshot)) {
          throw new Error('the conflict changed since it was read; read it again');
        }
        conflictFiles.set(path, { ...file, text: String(params.content ?? '') });
        emit({ type: 'git:changed', taskId });
        return { snapshot: conflictSnapshot(taskId, path) };
      }
      case 'git.conflict.stage': {
        const taskId = String(params.taskId);
        const path = String(params.path);
        const snapshot = conflictSnapshot(taskId, path);
        const file = conflictFiles.get(path);
        if (file === undefined) throw new Error(`${path} is not a conflict`);
        if (snapshotMoved(params.expectedSnapshot as ConflictSnapshotRef | undefined, snapshot)) {
          throw new Error('the conflict changed since it was read; read it again');
        }
        // Staging checks the saved file, never the editor draft.
        if (file.text !== null && hasConflictMarkers(file.text)) {
          throw new Error('the saved file still has conflict markers');
        }
        conflictFiles.delete(path);
        status.files = status.files.map((entry) =>
          entry.path === path
            ? {
                ...entry,
                indexStatus: 'M',
                worktreeStatus: ' ',
                conflict: false,
                staged: true,
                unstaged: false,
                stagedAdditions: entry.additions,
                stagedDeletions: entry.deletions,
                unstagedAdditions: null,
                unstagedDeletions: null,
              }
            : entry,
        );
        emit({ type: 'git:changed', taskId });
        return status;
      }
      case 'git.conflict.stageResolved': {
        const taskId = String(params.taskId);
        const paths = Array.isArray(params.paths) ? params.paths.map((entry) => String(entry)) : [];
        const staged: string[] = [];
        for (const path of paths) {
          const entry = status.files.find((file) => file.path === path && file.conflict);
          if (entry === undefined) continue;
          conflictFiles.delete(path);
          status.files = status.files.map((file) =>
            file.path === path
              ? {
                  ...file,
                  indexStatus: 'M',
                  worktreeStatus: ' ',
                  conflict: false,
                  staged: true,
                  unstaged: false,
                  stagedAdditions: file.additions,
                  stagedDeletions: file.deletions,
                  unstagedAdditions: null,
                  unstagedDeletions: null,
                }
              : file,
          );
          staged.push(path);
        }
        if (staged.length > 0) emit({ type: 'git:changed', taskId });
        return { status, staged, skipped: [] };
      }
      case 'git.conflict.delegate': {
        const taskId = String(params.taskId);
        const sessionId = String(params.sessionId);
        const mode =
          params.mode === 'all' || params.mode === 'file' || params.mode === 'blocks'
            ? params.mode
            : 'blocks';
        const paths = Array.isArray(params.paths) ? params.paths.map((entry) => String(entry)) : [];
        const refuse = (reason: ConflictDelegateFailureReason, text: string) => ({
          sent: false,
          reason,
          text,
        });

        const session = sessions.find((candidate) => candidate.id === sessionId);
        if (session === undefined) {
          return refuse('no_active_session', `No session ${sessionId} is open.`);
        }
        if (session.taskId !== taskId) {
          return refuse('session_belongs_to_another_task', 'The session belongs to another task.');
        }
        if (!isLiveSessionStatus(session.status)) {
          return refuse(
            'session_not_running',
            'The session is not running; resume it and try again.',
          );
        }
        if (isShellHarnessId(session.harnessId)) {
          return refuse('unsupported_harness', 'A plain shell cannot resolve conflicts.');
        }

        // The preview has no agent, so a block request without blocks falls back
        // to every block of the stored file. No file body enters the prompt.
        const derived: ConflictDelegateBlock[] = (() => {
          const path = paths[0];
          const file = path === undefined ? undefined : conflictFiles.get(path);
          const text = file?.text ?? null;
          if (text === null) return [];
          const lines = text.split('\n');
          return parseConflictBlocks(text).blocks.map((block) => ({
            blockId: block.id,
            startLine: block.startLine,
            endLine: block.endLine,
            currentText: block.currentText,
            incomingText: block.incomingText,
            baseText: block.baseText,
            contextBefore: lines
              .slice(Math.max(0, block.startLine - 4), block.startLine - 1)
              .join('\n'),
            contextAfter: lines.slice(block.endLine, block.endLine + 3).join('\n'),
          }));
        })();

        const text = formatConflictDelegationPrompt({
          mode,
          operation: params.operation as ConflictOperation | undefined,
          paths,
          instruction: params.instruction === undefined ? undefined : String(params.instruction),
          blocks: (params.blocks as ConflictDelegateBlock[] | undefined) ?? derived,
        });
        // The mock terminal shows exactly what was handed to the session.
        emitData(sessionId, `${text}\r\n`);
        return { sent: true, text };
      }
      case 'files.list':
        // The preview has one tree, so a `ref` reads the same fixture files.
        return { files: mockFiles, truncated: false };
      case 'files.reveal':
        return undefined;
      case 'files.read': {
        const path = String(params.path ?? '');
        const text = mockFileContent[path] ?? `// ${path}\n`;
        return {
          path,
          size: text.length,
          text,
          binary: false,
          truncated: false,
          encoding: 'utf-8',
        };
      }
      case 'files.encodings': {
        const paths = Array.isArray(params.paths) ? params.paths : [];
        const encodings: Record<string, FileEncoding> = {};
        for (const path of paths) encodings[String(path)] = 'utf-8';
        return { encodings };
      }
      case 'files.blame': {
        const text = mockFileContent[String(params.path ?? '')];
        return text
          ? [
              {
                startLine: 1,
                lineCount: text.replace(/\n$/, '').split('\n').length,
                commit: {
                  hash: 'a1b2c3d400000000000000000000000000000000',
                  author: 'Nest',
                  summary: 'Add preview files',
                },
              },
            ]
          : [];
      }
      case 'comments.list': {
        const mode = params.mode as CommentAnchorMode | undefined;
        if (mode !== 'branch') return comments;
        // The Branch Diff view places notes from the rows alone: no git call.
        const path = typeof params.path === 'string' ? params.path : undefined;
        return comments.map((comment): CommentView => {
          if (comment.anchorMode !== 'branch') {
            return { ...comment, placement: { kind: 'outside', reason: 'other_mode' } };
          }
          const sameFile = path === undefined || comment.filePath === path;
          if (comment.scope === 'file') {
            return {
              ...comment,
              placement: sameFile
                ? { kind: 'file' }
                : { kind: 'outside', reason: 'file_not_in_diff' },
            };
          }
          if (comment.stale) return { ...comment, placement: { kind: 'stale' } };
          return {
            ...comment,
            placement: sameFile
              ? { kind: 'inline' }
              : { kind: 'outside', reason: 'file_not_in_diff' },
          };
        });
      }
      case 'comments.create': {
        // A file note carries no anchor: the sentinel row below is what core
        // stores, and its `scope` is the truth about the note.
        const fileScope = params.scope === 'file';
        const line = fileScope ? 1 : Number(params.line);
        const comment: ReviewComment = {
          id: `comment-${comments.length + 1}`,
          taskId: String(params.taskId),
          filePath: String(params.filePath),
          line,
          endLine: fileScope ? 1 : Math.max(line, Number(params.endLine ?? line)),
          side: fileScope ? 'new' : params.side === 'old' ? 'old' : 'new',
          scope: fileScope ? 'file' : 'line',
          body: String(params.body),
          status: 'open',
          stale: false,
          excerpt: null,
          anchorMode: fileScope
            ? null
            : ((params.anchor as { mode?: CommentAnchorMode } | undefined)?.mode ?? null),
          sentAt: null,
          sentSessionId: null,
          sentSessionTitle: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        // A note is created from a row of the current view: a line note starts
        // inline, a file note under the header of its file.
        comments = [
          ...comments,
          { ...comment, placement: fileScope ? { kind: 'file' } : { kind: 'inline' } },
        ];
        return comment;
      }
      case 'comments.update': {
        const comment = comments.find((candidate) => candidate.id === params.commentId);
        if (!comment) return undefined;
        if (typeof params.body === 'string' && params.body !== comment.body) {
          comment.body = params.body;
          // An edited note is a different request, so it counts as unsent again.
          comment.sentAt = null;
          comment.sentSessionId = null;
          comment.sentSessionTitle = null;
        }
        if (params.status === 'open' || params.status === 'resolved')
          comment.status = params.status;
        comment.updatedAt = new Date().toISOString();
        return { ...comment };
      }
      case 'comments.remove': {
        comments = comments.filter((comment) => comment.id !== params.commentId);
        return undefined;
      }
      case 'comments.send': {
        const comment = comments.find((candidate) => candidate.id === params.commentId);
        const range =
          comment && comment.endLine > comment.line
            ? `${comment.line}-${comment.endLine}`
            : String(comment?.line ?? 0);
        const text = `Review comment — ${comment?.filePath ?? ''}:${range} (${comment?.side ?? 'new'})

${comment?.body ?? ''}
`;
        const session = sessions.find(
          (candidate) =>
            (params.sessionId === undefined || candidate.id === params.sessionId) &&
            !isShellHarnessId(candidate.harnessId) &&
            isLiveSessionStatus(candidate.status),
        );
        if (!session) return { sent: false, reason: 'no_active_session' as const, text };
        if (comment) {
          comment.sentAt = new Date().toISOString();
          comment.sentSessionId = session.id;
          comment.sentSessionTitle = session.title;
        }
        return { sent: true, text };
      }
      case 'comments.markSent': {
        const ids = new Set(params.commentIds as string[]);
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
        const sessionTitle =
          typeof params.sessionTitle === 'string' ? params.sessionTitle : undefined;
        const session = sessions.find((candidate) => candidate.id === sessionId);
        const timestamp = new Date().toISOString();
        let updated = 0;
        for (const comment of comments) {
          if (!ids.has(comment.id)) continue;
          comment.sentAt = timestamp;
          comment.sentSessionId = session?.id ?? sessionId ?? null;
          comment.sentSessionTitle = sessionTitle ?? session?.title ?? null;
          comment.updatedAt = timestamp;
          updated += 1;
        }
        return { updated };
      }
      case 'comments.bulkAction': {
        const stray = comments.filter(
          (comment) =>
            comment.taskId === params.taskId &&
            (comment.stale ||
              comment.placement.kind === 'stale' ||
              (comment.placement.kind === 'outside' && comment.placement.reason === 'committed')),
        );
        const strayIds = new Set(stray.map((comment) => comment.id));
        if (params.action === 'resolve_stale') {
          const open = stray.filter((comment) => comment.status === 'open');
          for (const comment of open) {
            comment.status = 'resolved';
            comment.updatedAt = new Date().toISOString();
          }
          return { affected: open.length };
        }
        if (params.action === 'clear_all') {
          const affected = comments.filter((comment) => comment.taskId === params.taskId).length;
          comments = comments.filter((comment) => comment.taskId !== params.taskId);
          return { affected };
        }
        if (params.action === 'clear_resolved') {
          const resolved = comments.filter(
            (comment) => comment.taskId === params.taskId && comment.status === 'resolved',
          );
          const ids = new Set(resolved.map((comment) => comment.id));
          comments = comments.filter((comment) => !ids.has(comment.id));
          return { affected: resolved.length };
        }
        comments = comments.filter((comment) => !strayIds.has(comment.id));
        return { affected: strayIds.size };
      }
      case 'comments.sendAll': {
        const open = comments.filter(
          (comment) => comment.taskId === params.taskId && comment.status === 'open',
        );
        if (open.length === 0) return { count: 0, sent: false, text: '' };
        const text = open
          .map(({ filePath, line, endLine, side, body }) => {
            const range = endLine > line ? `${line}-${endLine}` : String(line);
            return `Review comment — ${filePath}:${range} (${side})\n\n${body}\n`;
          })
          .join('\n');
        const session = sessions.find(
          (candidate) =>
            (params.sessionId === undefined || candidate.id === params.sessionId) &&
            candidate.taskId === params.taskId &&
            !isShellHarnessId(candidate.harnessId) &&
            isLiveSessionStatus(candidate.status),
        );
        if (!session)
          return { count: open.length, sent: false, reason: 'no_active_session' as const, text };
        const timestamp = new Date().toISOString();
        for (const comment of open) {
          comment.sentAt = timestamp;
          comment.sentSessionId = session.id;
          comment.sentSessionTitle = session.title;
        }
        return { count: open.length, sent: true, text };
      }
      case 'db.connections.list':
        return dbConnections;
      case 'db.connections.save': {
        const id = typeof params.id === 'string' ? params.id : `db-${dbConnections.length + 1}`;
        const existing = dbConnections.find((item) => item.id === id);
        const now = new Date().toISOString();
        const saved: DbConnection = {
          id,
          name: String(params.name ?? 'Server'),
          kind: (params.kind as DbConnection['kind']) ?? 'postgres',
          host: String(params.host ?? 'localhost'),
          port: Number(params.port ?? 5432),
          username: String(params.username ?? 'postgres'),
          defaultDatabase: (params.defaultDatabase as string | null | undefined) ?? null,
          ssl: params.ssl === true,
          allowSelfSigned: params.allowSelfSigned === true,
          readOnly: params.readOnly === true,
          hasSecret:
            params.password !== null &&
            (params.password !== undefined || (existing?.hasSecret ?? false)),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        dbConnections = existing
          ? dbConnections.map((item) => (item.id === id ? saved : item))
          : [...dbConnections, saved];
        return saved;
      }
      case 'db.connections.remove':
        dbConnections = dbConnections.filter((item) => item.id !== params.id);
        return undefined;
      case 'db.test':
        return { serverVersion: '16.2 (mock)' };
      case 'db.databases': {
        const fetchedAt = new Date().toISOString();
        return {
          databases: dbMockDatabases.map((name) => ({ name, isDefault: name === 'shop' })),
          serverVersion: '16.2 (mock)',
          fetchedAt,
          fromCache: false,
          refreshing: false,
          error: null,
        };
      }
      case 'db.createDatabase':
        dbMockDatabases = [...dbMockDatabases, String(params.name)];
        return { name: String(params.name), isDefault: false };
      case 'db.dropDatabase':
        dbMockDatabases = dbMockDatabases.filter((name) => name !== params.name);
        return undefined;
      case 'db.tables': {
        const fetchedAt = new Date().toISOString();
        return {
          tables: dbMockTables,
          fetchedAt,
          fromCache: false,
          refreshing: false,
          error: null,
        };
      }
      case 'db.describeTable':
        return {
          schema: 'public',
          name: String(params.table),
          kind: 'table' as const,
          comment: 'Mock table description.',
          columns: [
            {
              name: 'id',
              dataType: 'bigint',
              nullable: false,
              defaultValue: "nextval('orders_id_seq')",
              primaryKey: true,
              unique: true,
              autoIncrement: true,
              comment: null,
            },
            {
              name: 'email',
              dataType: 'text',
              nullable: false,
              defaultValue: null,
              primaryKey: false,
              unique: false,
              autoIncrement: false,
              comment: null,
            },
          ],
          indexes: [{ name: 'orders_pkey', columns: ['id'], unique: true }],
          foreignKeys: [],
        };
      case 'db.sessions.open': {
        const tabId = String(params.tabId);
        const connectionId = String(params.connectionId);
        const database = String(params.database);
        const existing = [...dbSessions.values()].find(
          (session) =>
            session.tabId === tabId &&
            session.connectionId === connectionId &&
            session.database === database,
        );
        if (existing) return { sessionId: existing.sessionId };
        const now = new Date().toISOString();
        const sessionId = `mock-session-${++dbSessionSeq}`;
        dbSessions.set(sessionId, {
          sessionId,
          tabId,
          connectionId,
          database,
          state: 'idle',
          activeQueryId: null,
          activeQueryStartedAt: null,
          startedAt: now,
          lastActivityAt: now,
          hasUnreadResult: false,
          hasOpenCursor: false,
        });
        return { sessionId };
      }
      case 'db.sessions.close':
        dbSessions.delete(String(params.sessionId));
        dbLastResults.delete(String(params.sessionId));
        return undefined;
      case 'db.sessions.list': {
        const tabId = params.tabId;
        const sessions = [...dbSessions.values()];
        if (typeof tabId !== 'string' || tabId.length === 0) return sessions;
        return sessions.filter((session) => session.tabId === tabId);
      }
      case 'db.sessions.lastResult': {
        const sessionId = String(params.sessionId);
        const result = dbLastResults.get(sessionId);
        if (!result) return null;
        const summary = dbSessions.get(sessionId);
        if (summary) summary.hasUnreadResult = false;
        return result;
      }
      case 'db.drafts.get':
        return { sql: null };
      case 'db.drafts.save':
        return undefined;
      case 'db.cursor.fetch':
        return {
          cursorId: String(params.cursorId),
          rows: [],
          hasMore: false,
          totalLoaded: 0,
          durationMs: 1,
        };
      case 'db.cursor.close':
        return undefined;
      case 'db.query': {
        const sql = String(params.sql ?? '');
        const sessionId = String(params.sessionId);
        const durationMs = 4;
        if (/^\s*(?:select|with|explain|show)\b/i.test(sql)) {
          const result: DbQueryResult = {
            queryId: String(params.queryId),
            totalMs: durationMs,
            results: [
              {
                index: 0,
                sql,
                status: 'ok' as const,
                columns: [
                  { name: 'id', dataType: 'int8', kind: 'number' as const },
                  { name: 'email', dataType: 'text', kind: 'text' as const },
                ],
                rows: [
                  [10482, 'anna.berg@example.com'],
                  [10481, 'marc.dubois@example.com'],
                ],
                rowCount: 2,
                affectedRows: null,
                durationMs,
                truncated: false,
                hasMore: false,
                cursorId: null,
                error: null,
              },
            ],
          };
          return rememberDbResult(sessionId, result);
        }
        const result: DbQueryResult = {
          queryId: String(params.queryId),
          totalMs: durationMs,
          results: [
            {
              index: 0,
              sql,
              status: 'error' as const,
              columns: null,
              rows: null,
              rowCount: null,
              affectedRows: null,
              durationMs,
              truncated: false,
              hasMore: false,
              cursorId: null,
              error: {
                message: 'Mock only answers SELECT statements.',
                code: '42601',
                position: 1,
                line: 1,
                column: 1,
                detail: null,
                hint: null,
              },
            },
          ],
        };
        return rememberDbResult(sessionId, result);
      }
      case 'db.cancel':
        return undefined;
      default:
        throw new Error(`Mock does not implement ${method}`);
    }
  }

  return {
    async invoke<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
      const result = await handle(method, params as Record<string, unknown>);
      return result as RpcResult<M>;
    },
    on(handler: (event: NestEvent) => void) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
  };
}
