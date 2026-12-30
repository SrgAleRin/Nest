import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NestEvent } from '@nest/shared';
import { migrate, openDatabase, type Db } from './db/database.js';
import { HarnessDiscovery } from './harness/discovery.js';
import { HarnessRegistry } from './harness/registry.js';
import { CommentsService } from './services/comments.js';
import { DatabaseService } from './services/databases.js';
import { ExtensionService } from './services/extensions.js';
import { FilesService } from './services/files.js';
import { GitService } from './services/git.js';
import { PluginStoreService } from './services/pluginStore.js';
import { ProjectService } from './services/projects.js';
import { SessionService, type SessionServiceOptions } from './services/sessions.js';
import { SettingsService } from './services/settings.js';
import { TaskService } from './services/tasks.js';
import { UsageService, type UsageServiceOptions } from './services/usage.js';
import { UsageHistoryService } from './services/usage-history.js';
import { UsageQuotaHistoryService } from './services/usage-quota-history.js';
import { codexUsageSource } from './services/usage-history-codex.js';
import { copilotUsageSource } from './services/usage-history-copilot.js';
import { piUsageSource } from './services/usage-history-pi.js';

export interface CoreOptions {
  dbPath: string;
  /**
   * Root for new worktrees. Empty or omitted means each repository gets its
   * worktrees one level above itself, next to the checkout.
   */
  worktreesRoot?: string;
  fakeHarnessScript: string;
  /** Folder holding installed extension packages; defaults next to the database. */
  extensionsRoot?: string;
  /** Folder holding the extension packages that ship with the app. */
  bundledExtensionsRoot?: string;
  /** Version an extension's `engines.nest` range is checked against. */
  appVersion?: string;
  customCommand?: string;
  /** Test seams: PTY factory and crash-snapshot tuning. */
  sessions?: SessionServiceOptions;
  /**
   * `true` (default) eagerly resumes `resume_on_start` rows inside
   * `createCore()`. `false` defers resume until the user or UI opens a tab
   * (lazy resume), so startup does not spawn every previous session at once.
   */
  autoResumeSessions?: boolean;
  /** Test seams for the usage monitor: cache TTL, clock, fetch and exec. */
  usage?: UsageServiceOptions;
  /**
   * Poll provider quotas in the background and record them into the local
   * quota history. Defaults to `false` so library consumers and tests never
   * start provider network reads implicitly.
   */
  usageQuotaPolling?: boolean;
  onEvent?: (event: NestEvent) => void;
}

export interface CoreShutdownOptions {
  graceMs?: number;
  onPhase?: (phase: string) => void;
}

export interface Core {
  db: Db;
  projects: ProjectService;
  tasks: TaskService;
  git: GitService;
  files: FilesService;
  sessions: SessionService;
  comments: CommentsService;
  settings: SettingsService;
  extensions: ExtensionService;
  pluginStore: PluginStoreService;
  usage: UsageService;
  usageHistory: UsageHistoryService;
  usageQuotaHistory: UsageQuotaHistoryService;
  databases: DatabaseService;
  harnesses: HarnessRegistry;
  close(): void;
  /** Stops every session gracefully, then closes the database. */
  shutdown(options?: CoreShutdownOptions): Promise<void>;
}

export function createCore(options: CoreOptions): Core {
  const worktreesRoot = options.worktreesRoot ?? '';
  // An empty root means the sibling default, which exists already: never create
  // a directory for it here.
  if (worktreesRoot) mkdirSync(worktreesRoot, { recursive: true });

  const db = openDatabase(options.dbPath);
  migrate(db);

  const emit = (event: NestEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // renderer may be gone during shutdown
    }
  };

  const settings = new SettingsService(db);
  const harnesses = new HarnessRegistry({
    fakeHarnessScript: options.fakeHarnessScript,
    customCommand: options.customCommand,
    getSettings: () => settings.get(),
  });
  const projects = new ProjectService(db, emit);
  const tasks = new TaskService(db, projects, worktreesRoot, emit, () => {
    const current = settings.get();
    return { worktreeRoot: current.worktreeRoot, copyEnvFiles: current.copyEnvFiles };
  });
  projects.onAfterAdd(async (project) => {
    await tasks.registerLinkedWorktrees(project);
  });
  const git = new GitService(db, tasks, emit);
  const files = new FilesService(tasks);
  const discovery = new HarnessDiscovery();
  const sessions = new SessionService(db, tasks, harnesses, discovery, emit, {
    getHarnessEnv: (harnessId) => settings.get().harnessEnv[harnessId] ?? '',
    ...options.sessions,
  });
  sessions.recoverStale();
  if (options.autoResumeSessions !== false) sessions.resumePending();
  const comments = new CommentsService(db, tasks, sessions, git);
  const extensions = new ExtensionService({
    db,
    extensionsRoot: options.extensionsRoot ?? path.join(path.dirname(options.dbPath), 'extensions'),
    bundledRoot: options.bundledExtensionsRoot,
    currentVersion: options.appVersion ?? '0.6.0',
    onEvent: emit,
  });
  const pluginStore = new PluginStoreService(db);
  const databases = new DatabaseService(db);
  const usageHistory = new UsageHistoryService(db, {
    ...options.usage,
    homeDir: options.usage?.homeDir ?? os.homedir(),
    env: options.usage?.env ?? process.env,
    now: options.usage?.now ?? (() => new Date()),
    sources: [codexUsageSource, piUsageSource, copilotUsageSource],
  });
  usageHistory.start();
  const usageQuotaHistory = new UsageQuotaHistoryService(db, {
    now: options.usage?.now,
  });
  const usage = new UsageService({
    ...options.usage,
    localTokens: (source) => usageHistory.today(source),
    isHarnessActive: (id) => harnesses.isActive(id),
    onSnapshot: (snapshot) => usageQuotaHistory.record(snapshot),
  });
  if (options.usageQuotaPolling === true) {
    usageQuotaHistory.start(() => usage.getSnapshot());
  }

  tasks.onBeforeRemove((task) => sessions.stopTasksAndWait([task.id], { subject: 'task' }));

  tasks.onBeforeArchive((task) => sessions.stopTasksAndWait([task.id], { subject: 'task' }));

  // A project deletion owns every PTY of every task, including the main
  // checkout. Unconfirmed stops throw and keep the project and its rows.
  projects.onBeforeRemove(async (project) => {
    const taskIds = tasks.list(project.id).map((task) => task.id);
    await sessions.stopTasksAndWait(taskIds, { subject: 'project' });
  });

  return {
    db,
    projects,
    tasks,
    git,
    files,
    sessions,
    comments,
    settings,
    extensions,
    pluginStore,
    usage,
    usageHistory,
    usageQuotaHistory,
    databases,
    harnesses,
    close: () => {
      usage.close();
      usageQuotaHistory.close();
      usageHistory.close();
      sessions.shutdownAll();
      db.close();
    },
    shutdown: async (options: CoreShutdownOptions = {}) => {
      usage.close();
      usageQuotaHistory.close();
      usageHistory.close();
      // The database stays open until the last session has exited: an onExit
      // during the grace period still writes its status and scrollback.
      await sessions.shutdownGracefully(options);
      db.close();
    },
  };
}

export { NestError } from './errors.js';
export { DatabaseService } from './services/databases.js';
export type {
  CachedDatabase,
  DbConnectionInput,
  DbConnectionRecord,
} from './services/databases.js';
export { createDriver } from './db/drivers.js';
export { DbDriverError } from './db/errors.js';
export { splitStatements, statementAt } from './db/sql.js';
export { assertIdentifier, quoteIdentifier } from './db/identifier.js';
export { toDbCell, kindFromType } from './db/values.js';
export type {
  DbColumnInfo,
  DbForeignKeyInfo,
  DbIndexInfo,
  DbTableDescription,
  DbTableInfo,
  SqlAdmin,
  SqlColumnMeta,
  SqlConnectionConfig,
  SqlCursor,
  SqlCursorPage,
  SqlDriver,
  SqlRunOptions,
  SqlSession,
  SqlStatementHandle,
} from './db/types.js';
export type { SqlStatementRange } from './db/sql.js';
export type { SqlDialect } from './db/dialect.js';
export type { DbCell, DbCellKind } from './db/values.js';
export type { Db } from './db/database.js';
export { migrate, openDatabase } from './db/database.js';
export { migrations } from './db/migrations.js';
export {
  normalizeCopilotHookEvent,
  startHookServer,
  type HarnessHookDispatch,
  type HarnessHookEventKind,
  type HookServer,
  type HookServerOptions,
} from './harness/hookServer.js';
export {
  copilotHookSpawnConfig,
  ensureCopilotHookPlugin,
  type CopilotHookPluginConfig,
} from './harness/copilotHooks.js';
export type { CopilotHookContext, LiveSession } from './services/sessions.js';
export {
  DEFAULT_SETTINGS,
  SettingsService,
  resolveWorktreeParent,
  resolveWorktreesRoot,
} from './services/settings.js';
export type { ResolvedWorktreeParent, WorktreeParentSource } from './services/settings.js';
export {
  ExtensionService,
  capabilitiesHash,
  validatePackageDirectory,
} from './services/extensions.js';
export type { ExtensionServiceOptions, ValidatedPackage } from './services/extensions.js';
export { PluginStoreService } from './services/pluginStore.js';
export { UsageService, type UsageServiceOptions } from './services/usage.js';
export { UsageHistoryService } from './services/usage-history.js';
export type { UsageHistoryOptions } from './services/usage-history.js';
export { UsageQuotaHistoryService } from './services/usage-quota-history.js';
export type { UsageQuotaHistoryOptions } from './services/usage-quota-history.js';
export { codexUsageSource } from './services/usage-history-codex.js';
export { piUsageSource } from './services/usage-history-pi.js';
export { copilotUsageSource } from './services/usage-history-copilot.js';
export { SystemMetricsSampler } from './services/systemMetrics.js';
export type {
  SystemCpuCoreSample,
  SystemDiskSample,
  SystemMetricsBaseSample,
  SystemMetricsCpuInfo,
  SystemMetricsCpuTimes,
  SystemMetricsFsStats,
  SystemMetricsSamplerOptions,
} from './services/systemMetrics.js';
export { SystemProcessSampler, SYSTEM_PROCESS_MAX_ROWS } from './services/systemProcesses.js';
export type {
  SystemProcessQuery,
  SystemProcessRawRow,
  SystemProcessSample,
  SystemProcessSamplerOptions,
  SystemProcessesSample,
} from './services/systemProcesses.js';
export { attributeProcesses } from './services/processAttribution.js';
export type {
  AttributableProcess,
  AttributionRoot,
  ProcessAttribution,
} from './services/processAttribution.js';
export { parseUnifiedDiff, buildUntrackedDiff } from './git/diff.js';
export {
  DEFAULT_BACKGROUND_GIT_CONCURRENCY,
  DEFAULT_TOTAL_GIT_CONCURRENCY,
  createGitConcurrencyLimiter,
  gitDir,
  setGitConcurrencyLimits,
} from './git/exec.js';
export type { GitConcurrencyLimiter, GitPriority } from './git/exec.js';
export {
  LOG_FILE_NAME,
  LogFile,
  closeLogging,
  configureLogging,
  flushLogging,
  log,
  logFileInfo,
  logFileSize,
  loggingEnabled,
  loggingVerbose,
} from './logging.js';
export type { LogFileInfo, LogFileOptions, LoggingConfig, LogLevel } from './logging.js';
export {
  getStartupProfileSummary,
  isStartupProfileEnabled,
  markStartupPhase,
  recordStartupSpawn,
  resetStartupProfile,
  setSpawnCounting,
  setStartupProfileSink,
} from './startup-profile.js';
export type {
  StartupPhaseMark,
  StartupProfileSink,
  StartupProfileSummary,
  StartupSpawnKind,
  StartupSpawnStats,
} from './startup-profile.js';
export {
  getRuntimeProfileSummary,
  isRuntimeProfileEnabled,
  recordGitQueueWait,
  recordRpcCall,
  resetRuntimeProfile,
  setRuntimeProfileEnabled,
  setRuntimeProfileSink,
} from './runtime-profile.js';
export type {
  GitQueueStat,
  RpcStat,
  RuntimeProfileSink,
  RuntimeProfileSummary,
} from './runtime-profile.js';
export { detectOperation } from './git/conflicts.js';
export type { ConflictOperationInfo } from './git/conflicts.js';
