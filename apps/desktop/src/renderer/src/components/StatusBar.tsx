import { memo, useEffect, useState } from 'react';
import type {
  AppInfo,
  PluginStatusBarItemState,
  ProviderUsage,
  Session,
  Task,
  UpdateStatus,
  UsageLocal,
  UsageSnapshot,
  UsageTokenTotals,
  UsageTone,
  UsageWindow,
} from '@nest/shared';
import { toneForPercentRemaining } from '@nest/shared';
import { BranchIcon, CloseIcon, FolderIcon, RefreshIcon } from './Icons';
import { ContextMenu, type ContextMenuItem } from './sidebar/ContextMenu';
import { shortPath } from '../utils';
import './StatusBar.css';

/**
 * The bottom bar: where you are on the left, what it costs on the right.
 *
 * The left half is the workspace context (branch, worktree path, live session
 * counts) and every item is a shortcut into the panel that owns that fact. The
 * right half carries the provider usage pills, plugin items, the update banner
 * and one quiet version label. `Electron x.y.z` is deliberately gone: it is
 * build trivia, not information about the work in front of you.
 */

export interface StatusBarProps {
  currentBranch: string | null;
  task: Task | null;
  sessions: readonly Session[];
  info: AppInfo | null;
  updateStatus: UpdateStatus | null;
  pluginItems: readonly PluginStatusBarItemState[];
  usage?: UsageSnapshot | null;
  usageLoading?: boolean;
  onRefreshUsage?: () => void;
  /** Opens the local usage statistics dialog; omitted when there is no dialog to open. */
  onOpenUsageStats?: () => void;
  onOpenGraph: () => void;
  onOpenSessions: () => void;
  /** Copies the current branch name; omitted when the bar has no clipboard. */
  onCopyBranch?: (branch: string) => void;
  /** Opens the Branches panel; omitted when there is no panel to open. */
  onOpenBranches?: () => void;
  onRevealWorkspace: (workspacePath: string) => void;
  onOpenSettings: () => void;
  onRunPluginCommand: (extensionId: string, command: string) => void;
  /** Opens a plugin's own panel in the right split; omitted when there is none. */
  onOpenPluginPanel?: (extensionId: string, panelId: string) => void;
  /** Fixes "now" for reset times and "updated" ages; defaults to the clock. */
  now?: number;
}

export interface StatusBarViewProps extends StatusBarProps {
  usageOpen: boolean;
  onToggleUsage: () => void;
  onCloseUsage: () => void;
  /** Right click on the branch button; the stateful bar draws the menu. */
  onBranchMenu?: (anchor: { x: number; y: number }) => void;
}

/* ------------------------------------------------------------------ helpers */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const PROVIDER_SHORT_NAMES: Record<string, string> = {
  codex: 'Codex',
  copilot: 'Copilot',
  claude: 'Claude',
};

/**
 * Live counts for the sessions of the selected workspace. `starting` counts as
 * running: the process is already up, it just cannot answer yet. `exited` is in
 * `total` only, because nothing on the bar distinguishes it from idle.
 */
export function summarizeSessions(sessions: readonly Session[]): {
  total: number;
  running: number;
  ready: number;
  idle: number;
  waiting: number;
  failed: number;
} {
  let running = 0;
  let ready = 0;
  let idle = 0;
  let waiting = 0;
  let failed = 0;
  for (const session of sessions) {
    if (session.status === 'running' || session.status === 'starting') running += 1;
    else if (session.status === 'ready') ready += 1;
    else if (session.status === 'idle') idle += 1;
    else if (session.status === 'needs_input') waiting += 1;
    else if (session.status === 'failed') failed += 1;
  }
  return { total: sessions.length, running, ready, idle, waiting, failed };
}

/** `1234` → `1.2K`, `1250000` → `1.3M`: a status bar has no room for digits. */
export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  const magnitude = Math.abs(value);
  const scales: Array<[number, string]> = [
    [1_000_000_000, 'B'],
    [1_000_000, 'M'],
    [1_000, 'K'],
  ];
  for (const [scale, suffix] of scales) {
    if (magnitude < scale) continue;
    const scaled = magnitude / scale;
    const text = scaled >= 10 ? String(Math.round(scaled)) : scaled.toFixed(1).replace(/\.0$/, '');
    return `${sign}${text}${suffix}`;
  }
  const text = Number.isInteger(magnitude) ? String(magnitude) : magnitude.toFixed(1);
  return `${sign}${text.replace(/\.0$/, '')}`;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/**
 * One window as a short value: `74% left`, `187 / 200 left`, `Unlimited`. A
 * percent window wins over a count because "how much is left" is the question
 * the bar exists to answer.
 */
export function formatWindowValue(window: UsageWindow): string {
  if (window.unlimited) return 'Unlimited';
  const percent =
    window.percentRemaining === null ? null : Math.round(clampPercent(window.percentRemaining));
  if (window.unit === 'percent' && percent !== null) return `${percent}% left`;
  // The meter next to this value fills with what is LEFT, so the count has to
  // be the remaining amount too: `0 / 200` beside a full bar reads as a
  // contradiction. Money is the exception — a spend pile reads as used/limit.
  if (window.remaining !== null && window.limit !== null && window.unit !== 'currency') {
    return `${formatCompactNumber(window.remaining)} / ${formatCompactNumber(window.limit)} left`;
  }
  if (window.used !== null && window.limit !== null) {
    return `${formatCompactNumber(window.used)} / ${formatCompactNumber(window.limit)}`;
  }
  if (percent !== null) return `${percent}% left`;
  if (window.remaining !== null) return `${formatCompactNumber(window.remaining)} left`;
  return '—';
}

/**
 * `resets in 2h 15m`, `resets Jan 1`, or null when the source gave no instant.
 * Past a day the label is an absolute date, read in UTC so the same instant
 * names the same day on every machine that renders the bar.
 */
export function formatResetTime(
  resetsAt: string | null,
  nowMs: number = Date.now(),
): string | null {
  if (!resetsAt) return null;
  const target = new Date(resetsAt).getTime();
  if (Number.isNaN(target)) return null;
  const delta = target - nowMs;
  if (delta <= 0) return 'resets now';
  const minutes = Math.floor(delta / 60_000);
  if (minutes < 1) return 'resets in <1m';
  if (minutes < 60) return `resets in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest === 0 ? `resets in ${hours}h` : `resets in ${hours}h ${rest}m`;
  }
  const date = new Date(target);
  return `resets ${MONTHS[date.getUTCMonth()] ?? ''} ${date.getUTCDate()}`.trim();
}

/** `just now`, `12m ago`, `3h ago`: the age of a snapshot, for the popover foot. */
export function formatAge(fetchedAt: string, nowMs: number = Date.now()): string | null {
  const then = new Date(fetchedAt).getTime();
  if (Number.isNaN(then)) return null;
  const seconds = Math.max(0, Math.round((nowMs - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * `SrgAleRin` is a handle and reads better with an `@`; `api.tokenator.top` is a
 * host, and a leading `@` would turn a hostname into a nonsense address. A
 * dot, a port or a path is what tells the two apart.
 */
export function formatAccount(account: string | null): string | null {
  const value = account?.trim();
  if (!value) return null;
  if (value.startsWith('@')) return value;
  if (value.includes('.') || value.includes(':') || value.includes('/')) return value;
  return `@${value}`;
}

/**
 * A window's own colour: a nearly empty bucket outranks the provider tone. It is
 * the shared `toneForPercentRemaining` (10 critical, 25 warn) verbatim, so a
 * percentage never paints green here and amber there.
 */
export const windowTone = toneForPercentRemaining;

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The Statistics button lives inside the usage layer, so the outside press
 * handler never sees it: the popover has to close before the dialog opens.
 * Returns undefined when there is no dialog to open.
 */
export function usageStatsOpener(
  close: () => void,
  open: (() => void) | undefined,
): (() => void) | undefined {
  if (!open) return undefined;
  return () => {
    close();
    open();
  };
}

/* -------------------------------------------------------------------- view */

/**
 * The stateful bar. It owns exactly one thing — whether the usage popover is
 * open — and closes it on `Escape` or a press outside the usage layer, so the
 * pure markup below stays a function of props.
 */
export function StatusBar(props: StatusBarProps) {
  const [usageOpen, setUsageOpen] = useState(false);
  /** Where the branch menu opens; `null` while it is closed. */
  const [branchMenu, setBranchMenu] = useState<{ x: number; y: number } | null>(null);
  const hasUsage =
    (props.usage?.providers.length ?? 0) > 0 || (props.usage?.locals.length ?? 0) > 0;
  const branch = props.task ? props.currentBranch : null;
  const copyBranch = props.onCopyBranch;
  const openBranches = props.onOpenBranches;

  const branchItems: ContextMenuItem[] = [];
  if (branch !== null && copyBranch) {
    branchItems.push({
      label: 'Copy branch name',
      detail: branch,
      onSelect: () => copyBranch(branch),
    });
  }
  if (openBranches) {
    branchItems.push({ label: 'Open Branches', onSelect: openBranches });
  }
  branchItems.push({ label: 'Open Git Graph', onSelect: props.onOpenGraph });
  // A menu that only repeats the left click is noise: the right click is wired
  // only when the bar has something the left click cannot do.
  const openBranchMenu =
    branch !== null && (copyBranch !== undefined || openBranches !== undefined)
      ? (anchor: { x: number; y: number }) => setBranchMenu(anchor)
      : undefined;

  useEffect(() => {
    if (!usageOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setUsageOpen(false);
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      // The pills and the popover share one layer: a press on a pill must not
      // count as "outside", or the toggle would close and reopen in one click.
      if (target instanceof Element && target.closest('[data-status-usage-layer]')) return;
      setUsageOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [usageOpen]);

  return (
    <>
      <StatusBarView
        {...props}
        usageOpen={usageOpen && hasUsage}
        onToggleUsage={() => setUsageOpen((open) => !open)}
        onCloseUsage={() => setUsageOpen(false)}
        onOpenUsageStats={usageStatsOpener(() => setUsageOpen(false), props.onOpenUsageStats)}
        {...(openBranchMenu ? { onBranchMenu: openBranchMenu } : {})}
      />
      {branchMenu !== null ? (
        <ContextMenu
          anchor={branchMenu}
          items={branchItems}
          label="Branch actions"
          onClose={() => setBranchMenu(null)}
        />
      ) : null}
    </>
  );
}

export function StatusBarView({
  currentBranch,
  task,
  sessions,
  info,
  updateStatus,
  pluginItems,
  usage = null,
  usageLoading = false,
  onRefreshUsage,
  onOpenUsageStats,
  onOpenGraph,
  onOpenSessions,
  onRevealWorkspace,
  onOpenSettings,
  onRunPluginCommand,
  onOpenPluginPanel,
  now,
  usageOpen,
  onToggleUsage,
  onCloseUsage,
  onBranchMenu,
}: StatusBarViewProps) {
  const nowMs = now ?? Date.now();
  const counts = summarizeSessions(sessions);
  const sessionHint = sessionBreakdown(counts);
  const providers = usage?.providers ?? [];
  const locals = usage?.locals ?? [];
  const hasUsage = providers.length > 0 || locals.length > 0;
  const profile = info?.profile?.trim();

  return (
    <footer className="statusbar">
      {/* First item: the branch is the one thing a wide status bar must show. */}
      <span className="status-item">
        {task ? (
          <button
            type="button"
            className="status-btn"
            title="Open git graph"
            onClick={onOpenGraph}
            // The left click opens the graph; the right click asks what to do
            // with the branch without leaving the bar.
            onContextMenu={
              onBranchMenu === undefined
                ? undefined
                : (event) => {
                    event.preventDefault();
                    onBranchMenu({ x: event.clientX, y: event.clientY });
                  }
            }
          >
            <BranchIcon size={11} />
            <span className="status-btn-text">{currentBranch ?? '—'}</span>
          </button>
        ) : (
          <span className="status-btn is-static" title="No workspace selected">
            <BranchIcon size={11} />
            <span className="status-btn-text">{currentBranch ?? '—'}</span>
          </span>
        )}
      </span>

      <span className="status-item">
        {task ? (
          <button
            type="button"
            className="status-btn status-path"
            title={`Open ${task.workspacePath} in file manager`}
            onClick={() => onRevealWorkspace(task.workspacePath)}
          >
            <FolderIcon size={11} />
            <span className="status-btn-text">{shortPath(task.workspacePath, 48)}</span>
          </button>
        ) : (
          <span className="status-btn is-static">
            <FolderIcon size={11} />
            <span className="status-btn-text">—</span>
          </span>
        )}
      </span>

      <span className="status-item">
        <button
          type="button"
          className="status-btn"
          title={sessionTitle(counts, sessionHint)}
          onClick={onOpenSessions}
        >
          {counts.total > 0 ? (
            <span className={`status-session-dot tone-${sessionTone(counts)}`} aria-hidden="true" />
          ) : null}
          <span className="status-btn-text">{plural(counts.total, 'session')}</span>
          {sessionHint ? <span className="status-hint">{sessionHint}</span> : null}
        </button>
      </span>

      <span className="status-spacer" />

      {hasUsage ? (
        <div className="status-usage-group" data-status-usage-layer="true">
          {providers.map((provider) => (
            <button
              key={provider.provider}
              type="button"
              className={`status-usage-pill tone-${provider.tone}`}
              data-testid={`status-usage-${provider.provider}`}
              aria-expanded={usageOpen}
              title={`${provider.label}: ${provider.summaryText || 'no reading'}`}
              onClick={onToggleUsage}
            >
              <span className="status-usage-name">
                {PROVIDER_SHORT_NAMES[provider.provider] ?? provider.label}
              </span>
              {provider.primaryPercent !== null ? (
                <span className="status-usage-track" aria-hidden="true">
                  <span
                    className="status-usage-fill"
                    style={{ width: `${clampPercent(provider.primaryPercent)}%` }}
                  />
                </span>
              ) : null}
              <span className="status-usage-value">{provider.summaryText || '—'}</span>
            </button>
          ))}
          {locals.map((local) => (
            <button
              key={local.source}
              type="button"
              className="status-usage-pill tone-neutral"
              data-testid={`status-usage-local-${local.source}`}
              aria-expanded={usageOpen}
              title={`${local.label}: ${formatCompactNumber(local.todayTokens.totalTokens)} tokens today`}
              onClick={onToggleUsage}
            >
              <span className="status-usage-name">{local.label}</span>
              <span className="status-usage-value">
                {formatCompactNumber(local.todayTokens.totalTokens)} tok
              </span>
            </button>
          ))}
          {usageOpen && usage ? (
            <UsagePopover
              usage={usage}
              loading={usageLoading}
              now={nowMs}
              onRefresh={onRefreshUsage}
              onOpenStats={onOpenUsageStats}
              onClose={onCloseUsage}
            />
          ) : null}
        </div>
      ) : null}

      {pluginItems.length > 0 ? (
        <div className="status-plugins">
          {pluginItems.map((item) => (
            <PluginStatusItem
              key={item.fullId}
              item={item}
              onRunPluginCommand={onRunPluginCommand}
              onOpenPluginPanel={onOpenPluginPanel}
            />
          ))}
        </div>
      ) : null}

      {updateStatus?.state === 'downloaded' ? (
        <span className="status-item">
          <button
            className="status-update"
            onClick={onOpenSettings}
            title={updateStatus.message ?? 'Update ready'}
          >
            Update {updateStatus.availableVersion ?? ''} ready
          </button>
        </span>
      ) : null}

      {updateStatus?.state === 'error' ? (
        <span className="status-item">
          <button
            className="status-update error"
            onClick={onOpenSettings}
            title={updateStatus.message ?? 'Update check failed'}
          >
            Update check failed
          </button>
        </span>
      ) : null}

      {updateStatus?.state === 'installing' ? (
        <span className="status-item">
          <span
            className="status-update installing"
            title={updateStatus.message ?? 'Installing update'}
          >
            Installing update…
          </span>
        </span>
      ) : null}

      {info ? (
        <span className="status-item status-version">
          {profile && profile !== 'default' ? (
            <span className="status-profile" title={`Profile ${profile}`}>
              profile {profile}
            </span>
          ) : null}
          <button
            type="button"
            className="status-version-btn"
            title={`Nest v${info.version} — Settings & updates`}
            aria-label={`Nest v${info.version} — Settings & updates`}
            onClick={onOpenSettings}
          >
            v{info.version}
          </button>
        </span>
      ) : null}
    </footer>
  );
}

interface PluginStatusItemProps {
  item: PluginStatusBarItemState;
  onRunPluginCommand: (extensionId: string, command: string) => void;
  onOpenPluginPanel?: (extensionId: string, panelId: string) => void;
}

/**
 * One plugin item on the bar. Memoized on the item and the two stable callbacks
 * of the shell, so a snapshot that leaves this reading alone does not redraw it.
 */
const PluginStatusItem = memo(function PluginStatusItem({
  item,
  onRunPluginCommand,
  onOpenPluginPanel,
}: PluginStatusItemProps) {
  const dot = (
    <span className={`status-plugin-dot tone-${item.tone ?? 'neutral'}`} aria-hidden="true" />
  );
  // A clickable item is one that names a command, a panel, or both; an item
  // with neither is a reading, so it stays plain text.
  const panel = item.panel;
  const command = item.command;
  if (panel === undefined && command === undefined) {
    return (
      <span className="status-plugin-item" title={item.tooltip ?? item.text}>
        {dot}
        {item.text}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="status-plugin-item"
      title={item.tooltip ?? item.text}
      onClick={() => {
        if (panel !== undefined) onOpenPluginPanel?.(item.extensionId, panel);
        if (command !== undefined) onRunPluginCommand(item.extensionId, command);
      }}
    >
      {dot}
      {item.text}
    </button>
  );
});

function sessionBreakdown(counts: ReturnType<typeof summarizeSessions>): string {
  const parts: string[] = [];
  if (counts.running > 0) parts.push(`${counts.running} running`);
  if (counts.ready > 0) parts.push(`${counts.ready} ready`);
  if (counts.idle > 0) parts.push(`${counts.idle} idle`);
  if (counts.waiting > 0) parts.push(`${counts.waiting} waiting`);
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  return parts.join(' · ');
}

function sessionTone(counts: ReturnType<typeof summarizeSessions>): UsageTone {
  if (counts.failed > 0) return 'critical';
  if (counts.waiting > 0) return 'warn';
  // Only work in progress reads as healthy: a finished turn awaits the user, so
  // it stays neutral instead of painting the bar green.
  if (counts.running > 0) return 'ok';
  return 'neutral';
}

function sessionTitle(counts: ReturnType<typeof summarizeSessions>, hint: string): string {
  if (counts.total === 0) return 'Open sessions';
  const parts = [`${plural(counts.total, 'session')} in this workspace`];
  if (hint) parts.push(hint);
  parts.push('Open sessions');
  return parts.join(' · ');
}

/* ---------------------------------------------------------------- popover */

function UsagePopover({
  usage,
  loading,
  now,
  onRefresh,
  onOpenStats,
  onClose,
}: {
  usage: UsageSnapshot;
  loading: boolean;
  now: number;
  onRefresh?: () => void;
  onOpenStats?: () => void;
  onClose: () => void;
}) {
  const age = formatAge(usage.fetchedAt, now);
  return (
    <div
      className="status-usage-popover"
      role="dialog"
      aria-label="Usage and quotas"
      data-status-usage-layer="true"
    >
      <header className="status-usage-head">
        <span className="status-usage-title">Agent usage &amp; quotas</span>
        {/* Nothing to refresh with no handler: the button stays disabled
            rather than looking live and doing nothing. */}
        <button
          type="button"
          className="status-usage-icon-btn"
          title="Refresh usage"
          aria-label="Refresh usage"
          disabled={loading || !onRefresh}
          onClick={() => onRefresh?.()}
        >
          <RefreshIcon size={12} />
        </button>
        <button
          type="button"
          className="status-usage-icon-btn"
          title="Close"
          aria-label="Close usage"
          onClick={onClose}
        >
          <CloseIcon size={12} />
        </button>
      </header>
      <div className="status-usage-body">
        {usage.providers.map((provider) => (
          <ProviderCard key={provider.provider} provider={provider} now={now} />
        ))}
        {usage.locals.map((local) => (
          <LocalCard key={local.source} local={local} />
        ))}
      </div>
      <footer className="status-usage-foot">
        <span className="status-usage-foot-text">
          {loading ? 'Refreshing…' : age ? `Updated ${age}` : 'Never refreshed'}
        </span>
        {onOpenStats ? (
          <button
            type="button"
            className="status-usage-stats-btn"
            data-testid="status-usage-stats"
            onClick={onOpenStats}
          >
            Statistics
          </button>
        ) : null}
      </footer>
    </div>
  );
}

function ProviderCard({ provider, now }: { provider: ProviderUsage; now: number }) {
  const badge = provider.plan ?? (provider.mode === 'none' ? null : provider.mode);
  const account = formatAccount(provider.account);
  // Nothing to draw: say why, quietly, instead of an empty card.
  const quiet =
    (provider.status === 'error' || provider.status === 'unavailable') &&
    provider.windows.length === 0 &&
    !provider.todayTokens;

  return (
    <section className={`status-usage-card tone-${provider.tone}`}>
      <header className="status-usage-card-head">
        <span className={`status-usage-dot tone-${provider.tone}`} aria-hidden="true" />
        <span className="status-usage-card-name">{provider.label}</span>
        {badge ? <span className="status-usage-badge">{badge}</span> : null}
        {account ? <span className="status-usage-account">{account}</span> : null}
      </header>

      {quiet ? (
        <p className="status-usage-note">{provider.error ?? 'Not configured'}</p>
      ) : (
        <>
          {provider.windows.map((window) => {
            const reset = formatResetTime(window.resetsAt, now);
            const percent =
              window.percentRemaining === null
                ? null
                : Math.round(clampPercent(window.percentRemaining));
            return (
              <div className="status-usage-window" key={window.id}>
                <span className="status-usage-window-label">{window.label}</span>
                {percent !== null && !window.unlimited ? (
                  <span
                    className={`status-usage-meter${reset ? '' : ' is-full'}`}
                    aria-hidden="true"
                  >
                    <span
                      className={`status-usage-meter-fill tone-${windowTone(percent)}`}
                      style={{ width: `${percent}%` }}
                    />
                  </span>
                ) : null}
                <span className="status-usage-window-value">{formatWindowValue(window)}</span>
                {reset ? <span className="status-usage-window-reset">{reset}</span> : null}
              </div>
            );
          })}

          {provider.todayTokens ? <TodayLine totals={provider.todayTokens} /> : null}

          {provider.lastContextWindow ? (
            <p className="status-usage-meta">
              Last context: {formatCompactNumber(provider.lastContextWindow.usedTokens)} /{' '}
              {formatCompactNumber(provider.lastContextWindow.maxTokens)} (
              {contextPercent(provider.lastContextWindow)}%)
            </p>
          ) : null}

          {provider.error && provider.windows.length > 0 ? (
            <p className="status-usage-note">{provider.error}</p>
          ) : null}
        </>
      )}
    </section>
  );
}

/**
 * The Today line shared by a provider card and a local card: total, the input /
 * output split, cached tokens (reads plus writes) and the session count.
 */
function TodayLine({ totals }: { totals: UsageTokenTotals }) {
  const cache = totals.cachedInputTokens + totals.cacheWriteTokens;
  return (
    <p className="status-usage-meta">
      Today: {formatCompactNumber(totals.totalTokens)} tok (
      {formatCompactNumber(totals.inputTokens)} in ·{' '}
      {formatCompactNumber(totals.outputTokens)} out · {formatCompactNumber(cache)} cache ·{' '}
      {plural(totals.sessions, 'session')})
    </p>
  );
}

/** A local agent with token totals but no quota provider: name, dot and Today. */
function LocalCard({ local }: { local: UsageLocal }) {
  return (
    <section className="status-usage-card tone-neutral">
      <header className="status-usage-card-head">
        <span className="status-usage-dot tone-neutral" aria-hidden="true" />
        <span className="status-usage-card-name">{local.label}</span>
      </header>
      <TodayLine totals={local.todayTokens} />
    </section>
  );
}

function contextPercent(window: { usedTokens: number; maxTokens: number }): number {
  if (!Number.isFinite(window.maxTokens) || window.maxTokens <= 0) return 0;
  return Math.round((window.usedTokens / window.maxTokens) * 100);
}
