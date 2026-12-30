import { BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { mkdirSync } from 'node:fs';
import {
  formatConflictDelegationPrompt,
  isLiveSessionStatus,
  rpcMethods,
  type AppInfo,
  type AppSettings,
  type ConflictDelegateFailureReason,
  type ExtensionRecord,
  type NestEvent,
  type RpcErrorShape,
  type RpcHandlers,
  type RpcMethod,
  type RpcResponse,
} from '@nest/shared';
import { NestError, log, logFileInfo, logFileSize, recordRpcCall, type Core } from '@nest/core';
import { currentAppUrl } from './appUrl';
import { decideExternalLink, isTrustedSenderFrame } from './boundaries';
import { createDbHandlers } from './db/ipc';
import type { ConnectionManager } from './db/manager';
import type { NotificationInput } from './notifications';
import type { PluginRuntimeManager } from './pluginHost';
import type { UpdateService } from './updates';

export interface IpcContext {
  core: Core;
  info: () => AppInfo;
  updates: UpdateService;
  getWindow: () => BrowserWindow | null;
  /** Called after a project/task mutation so filesystem watches can be reconciled. */
  onTasksChanged?: () => void;
  /** Called with the stored settings after every successful `settings.update`. */
  onSettingsChanged?: (settings: AppSettings) => void;
  /** Called before a task worktree is removed so Windows directory watch handles are released. */
  beforeRemoveTask?: (taskId: string) => Promise<void>;
  /**
   * Called once a task removal attempt is over, successful or not, so the
   * watcher can reconcile the task again instead of keeping it out of the
   * watched set forever.
   */
  afterRemoveTask?: (taskId: string) => void | Promise<void>;
  showNotification?: (input: NotificationInput) => boolean;
  setBadge?: (count: number) => void;
  /** Sandboxed plugin runtime; absent in tests and when plugins are off. */
  plugins?: PluginRuntimeManager;
  /** Database servers, sessions and metadata; absent in tests and unit contexts. */
  db?: ConnectionManager | null;
}

/** The installed sandbox plugin `id`, or a refusal. */
function sandboxExtension(core: Core, id: string): ExtensionRecord {
  const record = core.extensions.list().find((candidate) => candidate.id === id);
  if (!record) throw new NestError('extension_not_found', `Extension ${id} is not installed`);
  if (record.execution !== 'sandbox') {
    throw new NestError('invalid_extension', `Extension ${id} is not a sandbox plugin`);
  }
  return record;
}

export function registerIpc(context: IpcContext): void {
  const { core } = context;
  const tasksChanged = (): void => context.onTasksChanged?.();
  const dbHandlers = createDbHandlers({ manager: context.db ?? null });

  const handlers: RpcHandlers = {
    ...dbHandlers,
    'app.info': () => context.info(),

    'app.openExternal': async ({ url }) => {
      // Same policy the window open handler uses: one allowlist for links that
      // leave the app, whether the main process or the renderer asked.
      const decision = decideExternalLink(url);
      if (!decision.allowed) throw new NestError(decision.code, decision.message);
      await shell.openExternal(decision.url);
    },
    'clipboard.read': async () => ({ text: await clipboard.readText() }),

    'clipboard.write': async ({ text }) => {
      await clipboard.writeText(text);
    },

    'dialog.pickDirectory': async ({ defaultPath }) => {
      const window = context.getWindow();
      const options = {
        properties: ['openDirectory'] as 'openDirectory'[],
        ...(defaultPath ? { defaultPath } : {}),
      };
      const result = window
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },

    'projects.list': () => core.projects.list(),

    'projects.add': async ({ path }) => {
      const result = await core.projects.add(path);
      tasksChanged();
      return result;
    },

    'projects.remove': async ({ projectId }) => {
      // Live PTYs are stopped and confirmed before rows disappear; a failure
      // throws and the renderer keeps the project visible.
      await core.projects.remove(projectId);
      tasksChanged();
    },

    'projects.reveal': async ({ projectId }) => {
      const project = core.projects.get(projectId);
      await shell.openPath(project.path);
    },

    'projects.update': ({ projectId, name, setupScript, defaultBaseRef, hidden }) =>
      core.projects.update(projectId, { name, setupScript, defaultBaseRef, hidden }),

    'projects.baseCheck': ({ projectId }) => core.projects.baseCheck(projectId),

    'projects.reorder': ({ projectIds }) => core.projects.reorder(projectIds),

    'projects.discover': ({ path }) => core.projects.discover(path),

    // Every repository is registered by the service before the watchers are
    // reconciled once for the whole batch: a five-repository import must not
    // trigger five rescans.
    'projects.import': async ({ rootPath, paths, saveRoot }) => {
      const result = await core.projects.import({ rootPath, paths, saveRoot });
      if (result.added.length > 0) tasksChanged();
      return result;
    },

    'projects.listRoots': () => core.projects.listRoots(),

    'projects.removeRoot': ({ rootId }) => {
      core.projects.removeRoot(rootId);
    },

    'tasks.list': ({ projectId, includeArchived }) =>
      core.tasks.list(projectId, { includeArchived }),

    'tasks.preview': ({ projectId, title, baseRef, parentDir, folderName, branch }) =>
      core.tasks.preview({ projectId, title, baseRef, parentDir, folderName, branch }),

    'tasks.create': async (input) => {
      const task = await core.tasks.create(input);
      tasksChanged();
      return task;
    },

    'tasks.abort': async ({ operationId }) => core.tasks.abort(operationId),

    'tasks.remove': async ({ taskId, force, deleteBranch }) => {
      await context.beforeRemoveTask?.(taskId);
      try {
        await core.tasks.remove(taskId, { force, deleteBranch });
      } finally {
        // Lifted before the reconciliation: a removal that failed must get its
        // watch back on that sync, and one that succeeded has no row left to
        // reconcile.
        await context.afterRemoveTask?.(taskId);
        tasksChanged();
      }
    },

    'tasks.update': ({ taskId, title, workflowStatus, pinned, notes, unread, sortOrder }) =>
      core.tasks.update(taskId, { title, workflowStatus, pinned, notes, unread, sortOrder }),

    'tasks.setup': ({ taskId }) => core.tasks.setup(taskId),

    'tasks.archive': async ({ taskId }) => {
      const task = await core.tasks.archive(taskId);
      tasksChanged();
      return task;
    },

    'tasks.restore': ({ taskId }) => {
      const task = core.tasks.restore(taskId);
      tasksChanged();
      return task;
    },

    'tasks.reorder': ({ taskIds }) => core.tasks.reorder(taskIds),

    'tasks.openCheckout': ({ projectId }) => core.tasks.ensureCheckout(projectId),

    'tasks.adoptWorktree': async ({ path }) => {
      const task = await core.tasks.adoptWorktree(path);
      tasksChanged();
      return task;
    },

    'tasks.syncWorktrees': async ({ projectId }) => {
      const changed = await core.tasks.syncWorktrees(projectId);
      if (changed) tasksChanged();
      return { changed };
    },

    'tasks.reveal': async ({ taskId }) => {
      const task = core.tasks.get(taskId);
      await shell.openPath(task.workspacePath);
    },

    'git.status': async ({ taskId }) => core.git.status(taskId),

    'git.statusWithCounts': async ({ taskId }) => core.git.statusWithCounts(taskId),

    'git.diff': async ({ taskId, path, mode }) => core.git.diff(taskId, { path, mode }),

    'git.stage': async ({ taskId, paths }) => core.git.stage(taskId, paths),

    'git.unstage': async ({ taskId, paths }) => core.git.unstage(taskId, paths),

    'git.commit': async ({ taskId, message, stageAll, amend }) =>
      core.git.commit(taskId, message, stageAll, amend),

    'git.push': async ({ taskId, force, publish }) => core.git.push(taskId, { force, publish }),

    'git.log': async ({ taskId, ref, scope, search, limit, skip }) =>
      core.git.log(taskId, { ref, scope, search, limit, skip }),

    'git.commitDetail': async ({ taskId, hash }) => core.git.commitDetail(taskId, hash),

    'git.commitSummary': async ({ taskId, hash }) => core.git.commitSummary(taskId, hash),
    'git.commitFiles': ({ taskId, hash }) => core.git.commitFiles(taskId, hash),
    'git.commitStats': ({ taskId, hash }) => core.git.commitStats(taskId, hash),

    'git.commitDiff': ({ taskId, hash, path, oldPath }) =>
      core.git.commitDiff(taskId, hash, { path, oldPath }),

    'git.branches': async ({ taskId }) => core.git.branches(taskId),

    'git.compare': async ({ taskId, base, head }) => core.git.compare(taskId, base, head),

    'git.compareDiff': ({ taskId, base, head, path }) =>
      core.git.compareDiff(taskId, { base, head, path }),

    'git.branchDiffSummary': ({ taskId, base, commitHash, forceBase }) =>
      core.git.branchDiffSummary(taskId, { base, commitHash, forceBase }),

    'git.branchDiffFile': ({ taskId, base, path, oldPath, commitHash }) =>
      core.git.branchDiffFile(taskId, { base, path, oldPath, commitHash }),

    'git.branchDiffSearch': ({ taskId, base, query, commitHash }) =>
      core.git.branchDiffSearch(taskId, { base, query, commitHash }),

    'git.fetch': async ({ taskId }) => core.git.fetch(taskId),

    'git.pull': async ({ taskId }) => core.git.pull(taskId),

    'git.checkout': async ({ taskId, branch, create, from }) =>
      core.git.checkout(taskId, branch, { create, from }),

    'git.checkoutCommit': async ({ taskId, hash, expectedHead }) =>
      core.git.checkoutCommit(taskId, hash, { expectedHead }),

    'git.createBranch': async ({ taskId, name, from, checkout }) =>
      core.git.createBranch(taskId, name, from, { checkout }),

    'git.deleteBranch': async ({ taskId, branch, force }) =>
      core.git.deleteBranch(taskId, branch, { force }),

    'git.discard': async ({ taskId, paths, side }) => core.git.discard(taskId, paths, side),
    'git.discardAll': ({ taskId, side }) => core.git.discardAll(taskId, side),
    'git.discardChange': ({ taskId, ...change }) => core.git.discardChange(taskId, change),
    'git.readDiffEdit': ({ taskId, path, mode, oldPath }) =>
      core.git.readDiffEdit(taskId, path, mode, oldPath),
    'git.saveDiffEdit': ({ taskId, ...edit }) => core.git.saveDiffEdit(taskId, edit),

    'git.operationStatus': async ({ taskId }) => core.git.operationStatus(taskId),

    'git.cherryPick': async ({ taskId, hashes, expectedHead, expectedBranch }) =>
      core.git.cherryPick(taskId, hashes, { expectedHead, expectedBranch }),

    'git.revert': async ({ taskId, hashes, expectedHead, expectedBranch }) =>
      core.git.revert(taskId, hashes, { expectedHead, expectedBranch }),

    'git.rebase': async ({ taskId, onto, expectedHead, expectedBranch }) =>
      core.git.rebase(taskId, onto, { expectedHead, expectedBranch }),

    'git.merge': async ({ taskId, branch, expectedHead, expectedBranch }) =>
      core.git.merge(taskId, branch, { expectedHead, expectedBranch }),

    'git.dropPreview': async ({ taskId, hashes }) => core.git.dropPreview(taskId, hashes),

    'git.drop': async ({ taskId, hashes, expectedHead, expectedBranch }) =>
      core.git.drop(taskId, hashes, { expectedHead, expectedBranch }),

    'git.operationContinue': async ({ taskId }) => core.git.operationContinue(taskId),

    'git.operationAbort': async ({ taskId }) => core.git.operationAbort(taskId),

    'git.conflict.read': ({ taskId, path, known }) =>
      core.git.readConflict(taskId, path, known),

    'git.conflict.save': ({ taskId, path, expectedSnapshot, content }) =>
      core.git.saveConflict(taskId, path, expectedSnapshot, content),

    'git.conflict.stage': ({ taskId, path, expectedSnapshot }) =>
      core.git.stageConflict(taskId, path, expectedSnapshot),

    'git.conflict.stageResolved': ({ taskId, paths }) =>
      core.git.stageResolvedConflicts(taskId, paths),

    'git.conflict.delegate': async ({
      taskId,
      sessionId,
      mode,
      operation,
      paths,
      instruction,
      blocks,
    }) => {
      const task = core.tasks.get(taskId);
      // The prompt is built before the session is checked, so a refusal can
      // still show the user exactly what would have been sent.
      const text = formatConflictDelegationPrompt({ mode, operation, paths, instruction, blocks });
      const refuse = (reason: ConflictDelegateFailureReason) => ({ sent: false, reason, text });

      // A session that is gone is reported, not thrown: the editor stays usable
      // and the user can start another session instead.
      const target = (() => {
        try {
          return core.sessions.get(sessionId);
        } catch {
          return null;
        }
      })();
      if (target === null) return refuse('no_active_session');
      if (target.taskId !== task.id) return refuse('session_belongs_to_another_task');
      // A session that is still starting already has its PTY, and `askAgent`
      // writes to it the same way: only a stopped or failed one has nothing left.
      if (!isLiveSessionStatus(target.status)) {
        return refuse('session_not_running');
      }
      // A plain shell cannot act on the prompt the way an agent does.
      if (target.harnessId === 'shell') return refuse('unsupported_harness');

      // Await the delivery the same way `Ask Agent` does, so a prompt that
      // never left (the session stopped mid-settle) is reported instead of
      // silently dropped.
      try {
        await core.sessions.askAgent({ taskId: task.id, sessionId: target.id, prompt: text });
      } catch (error) {
        if (
          error instanceof NestError &&
          (error.code === 'session_not_alive' || error.code === 'session_not_running')
        ) {
          return refuse('session_not_running');
        }
        throw error;
      }
      return { sent: true, text };
    },

    'files.list': ({ taskId, ref }) => core.files.list(taskId, ref),

    'files.read': ({ taskId, path, ref }) => core.files.read(taskId, path, ref),
    'files.encodings': async ({ taskId, paths }) => ({
      encodings: await core.files.encodings(taskId, paths),
    }),
    'files.blame': ({ taskId, path, ref }) => core.files.blame(taskId, path, ref),

    'files.reveal': async ({ taskId, path }) => {
      // The renderer names a workspace-relative path; the core checks it against
      // the workspace and answers with the physical path to show, so nothing
      // the renderer sends reaches the shell unchecked.
      const target = await core.files.reveal(taskId, path);
      try {
        if (target.kind === 'file') {
          shell.showItemInFolder(target.path);
          return;
        }
        const failure = await shell.openPath(target.path);
        if (failure) throw new Error(failure);
      } catch (error) {
        throw new NestError(
          'reveal_failed',
          `Cannot open ${path} in the file manager`,
          error instanceof Error ? error.message : String(error),
        );
      }
    },

    'comments.list': ({ taskId, mode, path }) => core.comments.list(taskId, { mode, path }),

    'comments.create': (input) => {
      if (input.scope === 'file') {
        return core.comments.create({
          taskId: input.taskId,
          filePath: input.filePath,
          scope: 'file',
          body: input.body,
        });
      }
      // A line note carries the row it sits on; the params refinement already
      // refused a request without a line and a side.
      if (input.line === undefined || input.side === undefined) {
        throw new NestError('invalid_params', 'A line note needs a line and a side');
      }
      return core.comments.create({
        taskId: input.taskId,
        filePath: input.filePath,
        line: input.line,
        endLine: input.endLine,
        side: input.side,
        body: input.body,
        anchor: input.anchor,
      });
    },

    'comments.update': ({ commentId, body, status }) =>
      core.comments.update(commentId, { body, status }),

    'comments.remove': ({ commentId }) => {
      core.comments.remove(commentId);
    },

    'comments.send': ({ commentId, sessionId }) => core.comments.send(commentId, sessionId),
    'comments.sendAll': ({ taskId, sessionId }) => core.comments.sendAll(taskId, sessionId),
    'comments.markSent': ({ commentIds, sessionId, sessionTitle }) =>
      core.comments.markSent({ commentIds, sessionId, sessionTitle }),
    'comments.bulkAction': ({ taskId, action, mode }) =>
      core.comments.bulkAction({ taskId, action, mode }),

    'sessions.list': ({ taskId }) => core.sessions.list(taskId),
    'sessions.history': ({ taskId }) => core.sessions.history(taskId),
    'sessions.openConversation': ({ taskId, harnessId, conversationId }) =>
      core.sessions.openConversation(taskId, harnessId, conversationId),
    'sessions.conversationContext': ({ taskId, harnessId, conversationId }) =>
      core.sessions.conversationContext(taskId, harnessId, conversationId),

    'sessions.start': async ({ taskId, harnessId, cols, rows }) =>
      core.sessions.start({ taskId, harnessId, cols, rows }),

    'sessions.write': ({ sessionId, data }) => {
      core.sessions.write(sessionId, data);
    },

    'sessions.stop': ({ sessionId }) => {
      core.sessions.stop(sessionId);
    },

    'sessions.close': ({ sessionId }) => {
      core.sessions.close(sessionId);
    },

    'sessions.acknowledgeReady': ({ sessionId }) => {
      core.sessions.acknowledgeReady(sessionId);
    },

    'sessions.resume': async ({ sessionId, auto }) =>
      core.sessions.resume(sessionId, auto ? { auto: true } : undefined),

    'sessions.rename': ({ sessionId, title }) => core.sessions.rename(sessionId, title),

    'sessions.reorder': ({ taskId, sessionIds }) => core.sessions.reorder(taskId, sessionIds),

    'sessions.restart': async ({ sessionId, clearScrollback }) =>
      core.sessions.restart(sessionId, { clearScrollback }),

    'sessions.resize': ({ sessionId, cols, rows }) => {
      core.sessions.resize(sessionId, cols, rows);
    },

    'sessions.scrollback': ({ sessionId }) => core.sessions.snapshot(sessionId),

    // The Git Graph asks about history, never about the workspace: the prompt
    // goes to one agent session's PTY and nothing on disk moves. A quick paste
    // passes `submit: false` and only fills the agent's input.
    'sessions.askAgent': ({ taskId, sessionId, prompt, submit }) =>
      core.sessions.askAgent({ taskId, sessionId, prompt, submit }),

    'harness.list': ({ includeDisabled }) =>
      core.harnesses.list({ includeDisabled: includeDisabled ?? false }),

    'settings.get': () => core.settings.get(),

    'settings.update': (patch) => {
      const settings = core.settings.update(patch);
      // Re-opening the log file on every save would add a header line each time;
      // only a changed logging section needs the main process to act.
      if (patch.logging !== undefined) context.onSettingsChanged?.(settings);
      // The custom command may have changed, so cached PATH lookups are stale.
      core.harnesses.invalidate();
      if (patch.updateFeedUrl !== undefined || patch.updatesEnabled !== undefined) {
        // Applying supersedes a run bound to the previous feed or switch and
        // drops its installer; a newly saved feed checks immediately.
        const status = context.updates.applySettings();
        const enabling = patch.updatesEnabled === true;
        if (status.enabled && (patch.updateFeedUrl !== undefined || enabling)) {
          void context.updates.check();
        }
      }
      return settings;
    },

    'logs.info': async () => ({ ...logFileInfo(), sizeBytes: await logFileSize() }),

    'logs.open': async () => {
      const { directory } = logFileInfo();
      if (!directory) return { opened: false };
      mkdirSync(directory, { recursive: true });
      // `shell.openPath` answers with an empty string on success and with the reason otherwise.
      return { opened: (await shell.openPath(directory)) === '' };
    },

    // Data-only extension packages: the folder picker hands the chosen
    // directory to the service, which validates and copies it. A dismissed
    // picker is not an error and installs nothing.
    'extensions.list': () => core.extensions.list(),

    // Packages that ship with the app: the Settings list offers them, and a
    // click installs the folder the same way the picker would.
    'extensions.listBundled': () => core.extensions.listBundled(),

    'extensions.installBundled': async ({ id }) => {
      const installed = await core.extensions.installBundled(id);
      void context.plugins?.sync();
      return installed;
    },

    'extensions.install': async () => {
      const window = context.getWindow();
      const options = {
        properties: ['openDirectory'] as 'openDirectory'[],
        title: 'Install Extension Folder',
      };
      const result = window
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options);
      const [selected] = result.filePaths;
      if (result.canceled || !selected) return null;
      const installed = await core.extensions.install(selected);
      void context.plugins?.sync();
      return installed;
    },

    'extensions.setEnabled': ({ id, enabled }) => {
      const record = core.extensions.setEnabled(id, enabled);
      void context.plugins?.sync();
      return record;
    },

    'extensions.remove': async ({ id }) => {
      await core.extensions.remove(id);
      void context.plugins?.sync();
    },

    // Approving a plugin's capability set is what makes it runnable, so the
    // runtime is resynchronized before the renderer sees the record.
    'extensions.grantConsent': ({ id }) => {
      const record = core.extensions.grantConsent(id);
      void context.plugins?.sync();
      return record;
    },

    'extensions.getPluginSettings': ({ id }) => {
      const extension = sandboxExtension(core, id);
      return core.pluginStore.getSettings(id, extension.settingsSchema);
    },

    'extensions.updatePluginSettings': ({ id, values }) => {
      const extension = sandboxExtension(core, id);
      const saved = core.pluginStore.updateSettings(id, extension.settingsSchema, values);
      context.plugins?.notifySettingsChanged(id, saved);
      return saved;
    },

    'plugins.snapshot': () =>
      context.plugins?.snapshot() ?? {
        safeMode: true,
        panels: [],
        statusBarItems: [],
        commands: [],
      },

    'plugins.runCommand': async ({ extensionId, command, args }) => {
      if (!context.plugins) {
        throw new NestError('plugin_unsupported', 'Sandboxed plugins are not available');
      }
      await context.plugins.runCommand(extensionId, command, args);
    },

    'plugins.setPanelVisibility': ({ extensionId, panelId, visible }) => {
      context.plugins?.setPanelVisible(extensionId, panelId, visible);
    },

    'updates.status': () => context.updates.getStatus(),
    'updates.check': () => context.updates.check(),
    'updates.install': () => context.updates.install(),

    'usage.get': async ({ force }) => {
      if (force || !core.usageHistory.hasScanned()) {
        await core.usageHistory.refresh({ budgetMs: 1_500 });
      }
      return core.usage.getSnapshot({ force });
    },
    'usage.history': async ({ from, to, groupBy, refresh }) => {
      assertUsageRange(from, to);
      if (refresh) await core.usageHistory.refresh({ budgetMs: 1_500, rediscover: true });
      return core.usageHistory.query({ from, to, groupBy: groupBy ?? ['day'] });
    },
    'usage.quotaHistory': ({ from, to }) => {
      assertUsageRange(from, to);
      return core.usageQuotaHistory.query({ from, to });
    },
    'usage.refresh': async () => {
      const [{ pending }] = await Promise.all([
        core.usageHistory.refresh({ budgetMs: 1_500, rediscover: true }),
        // A quota failure must not cost the local token refresh; the snapshot
        // is still recorded into quota history when it succeeds.
        (async () => {
          try {
            await core.usage.getSnapshot({ force: true });
          } catch {
            // Best effort: the local token index result is what the caller needs.
          }
        })(),
      ]);
      return { pending };
    },

    'notifications.show': (input) => ({ shown: context.showNotification?.(input) ?? false }),

    'notifications.badge': ({ count }) => {
      context.setBadge?.(count);
    },
  };

  ipcMain.handle(
    'nest:rpc',
    async (event, method: unknown, params: unknown): Promise<RpcResponse<unknown>> => {
      // Only Nest's own window, and only its top frame, may call the router:
      // `senderFrame` is null for a frame that has already gone, and a frame
      // loaded from another origin never gets to the handlers below.
      const frame = event.senderFrame;
      const window = context.getWindow();
      const trusted =
        frame !== null &&
        window !== null &&
        !window.isDestroyed() &&
        event.sender === window.webContents &&
        isTrustedSenderFrame(
          { url: frame.url, origin: frame.origin, isTopFrame: frame.parent === null },
          currentAppUrl(),
        );
      if (!trusted) {
        return {
          ok: false,
          error: {
            code: 'untrusted_sender',
            message: 'Refusing an RPC call from a window or frame Nest does not own',
            details: frame ? `frame ${frame.url || '(empty)'}` : 'no sender frame',
          },
        };
      }

      if (typeof method !== 'string' || !(method in rpcMethods)) {
        return {
          ok: false,
          error: { code: 'method_not_found', message: `Unknown RPC method: ${String(method)}` },
        };
      }

      const key = method as RpcMethod;
      const definition = rpcMethods[key];
      const parsed = definition.params.safeParse(params ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          error: {
            code: 'invalid_params',
            message: `Invalid parameters for ${key}`,
            details: parsed.error.message,
          },
        };
      }

      const startedAt = performance.now();
      try {
        const handler = handlers[key] as (value: unknown) => unknown;
        const data = await handler(parsed.data);
        const result = definition.result.safeParse(data);
        if (!result.success) {
          return {
            ok: false,
            error: {
              code: 'invalid_result',
              message: `Handler for ${key} returned an invalid result`,
              details: result.error.message,
            },
          };
        }
        return { ok: true, data: result.data };
      } catch (error) {
        log(
          'error',
          'rpc',
          `failed method=${key} ${error instanceof Error ? error.message : String(error)}`,
        );
        return { ok: false, error: toRpcError(key, error) };
      } finally {
        recordRpcCall(key, performance.now() - startedAt);
      }
    },
  );
}

export function broadcastEvent(event: NestEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('nest:event', event);
  }
}

/** Days since 2000-01-01 of a real `YYYY-MM-DD` calendar date, or null. */
function usageDayNumber(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return Math.round(Date.UTC(year, month - 1, day) / 86_400_000);
}

function assertUsageRange(from: string, to: string): void {
  const start = usageDayNumber(from);
  const end = usageDayNumber(to);
  if (start === null || end === null || start > end || end - start > 365) {
    throw new NestError(
      'invalid_usage_range',
      'Usage history needs real calendar dates, from <= to, and at most 366 days',
    );
  }
}

function toRpcError(method: string, error: unknown): RpcErrorShape {
  if (error instanceof NestError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { code: 'internal_error', message: `${method}: ${message}` };
}
