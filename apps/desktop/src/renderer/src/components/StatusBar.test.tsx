import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AppInfo,
  PluginStatusBarItemState,
  ProviderUsage,
  Session,
  Task,
  UpdateStatus,
  UsageLocal,
  UsageSnapshot,
  UsageWindow,
} from '@nest/shared';
import {
  StatusBarView,
  formatAge,
  formatCompactNumber,
  formatAccount,
  formatResetTime,
  formatWindowValue,
  summarizeSessions,
  usageStatsOpener,
  windowTone,
  type StatusBarViewProps,
} from './StatusBar';

/**
 * The renderer tests run in a node environment (no `document`), so the markup is
 * checked with `renderToStaticMarkup` and the handlers of the pure view are
 * clicked through the element tree. `StatusBar` itself is one `useState` plus a
 * document listener; `StatusBarView` is where every decision lives.
 */

interface ElementLike {
  props: Record<string, unknown>;
  type: unknown;
}

function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf((node as ElementLike).props.children);
}

/** Depth-first search of the element tree the pure view returns. */
function findElement(
  node: unknown,
  match: (props: Record<string, unknown>, element: ElementLike) => boolean,
): ElementLike | null {
  if (node === null || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, match);
      if (found) return found;
    }
    return null;
  }
  const element = node as ElementLike;
  const props = element.props ?? {};
  if (match(props, element)) return element;
  return findElement(props.children, match);
}

/** The first element (or function component result) carrying `className`. */
function byClass(node: unknown, className: string): ElementLike | null {
  return findElement(node, (props) =>
    typeof props.className === 'string' ? props.className.split(' ').includes(className) : false,
  );
}

/** Every element carrying `className`, in tree order. */
function allByClass(node: unknown, className: string, out: ElementLike[] = []): ElementLike[] {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) allByClass(child, className, out);
    return out;
  }
  const element = node as ElementLike;
  const props = element.props ?? {};
  if (typeof props.className === 'string' && props.className.split(' ').includes(className)) {
    out.push(element);
  }
  allByClass(props.children, className, out);
  return out;
}

function click(props: Record<string, unknown>): (() => void) | null {
  return typeof props.onClick === 'function' ? (props.onClick as () => void) : null;
}

/**
 * Runs the function components of a tree so their markup can be searched too:
 * the popover card is a component, not an element, and its buttons only exist
 * after it is called. A `React.memo` component wraps its render function in an
 * object, so that object is unwrapped the same way.
 */
function expand(node: unknown): unknown {
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(expand);
  const element = node as ElementLike;
  const props: Record<string, unknown> = { ...(element.props ?? {}) };
  if (typeof element.type === 'function') {
    return expand((element.type as (input: Record<string, unknown>) => unknown)(props));
  }
  const memo = element.type as { $$typeof?: unknown; type?: unknown } | null;
  if (typeof memo?.$$typeof === 'symbol' && typeof memo.type === 'function') {
    return expand((memo.type as (input: Record<string, unknown>) => unknown)(props));
  }
  if ('children' in props) props.children = expand(props.children);
  return { ...element, props };
}

/* ------------------------------------------------------------------ fixtures */

function task(patch: Partial<Task> = {}): Task {
  return {
    id: 'task-a',
    projectId: 'project-a',
    kind: 'worktree',
    slug: 'task-a',
    title: 'task a',
    branch: 'nest/task-a',
    baseRef: 'main',
    workspacePath: 'D:/nest/worktrees/task-a',
    status: 'active',
    setupError: null,
    workflowStatus: 'in_progress',
    pinned: false,
    sortOrder: 0,
    notes: null,
    archivedAt: null,
    unread: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function session(id: string, status: Session['status']): Session {
  return {
    id,
    taskId: 'task-a',
    harnessId: 'claude',
    title: id,
    status,
    cwd: 'D:/nest/worktrees/task-a',
    exitCode: null,
    harnessSessionId: null,
    resumeMode: 'latest',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function info(patch: Partial<AppInfo> = {}): AppInfo {
  return {
    version: '0.14.0',
    electron: '45.5.0',
    platform: 'win32',
    profile: null,
    userData: 'D:/nest/user-data',
    dbPath: 'D:/nest/nest.db',
    worktreesRoot: 'D:/nest/worktrees',
    defaultWorktreesRoot: 'D:/nest/worktrees',
    ...patch,
  };
}

function windowOf(patch: Partial<UsageWindow> & { id: string }): UsageWindow {
  return {
    label: patch.id,
    model: null,
    percentRemaining: null,
    used: null,
    remaining: null,
    limit: null,
    unit: 'percent',
    resetsAt: null,
    unlimited: false,
    ...patch,
  };
}

function provider(patch: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    provider: 'codex',
    label: 'Codex',
    status: 'ok',
    tone: 'ok',
    mode: 'official',
    plan: 'Plus',
    account: null,
    summaryText: '74%',
    primaryPercent: 74,
    windows: [],
    todayTokens: null,
    lastContextWindow: null,
    resetsAt: null,
    fetchedAt: '2026-01-01T11:00:00.000Z',
    error: null,
    ...patch,
  };
}

function usageSnapshot(providers: ProviderUsage[], locals: UsageLocal[] = []): UsageSnapshot {
  return { providers, locals, fetchedAt: '2026-01-01T11:00:00.000Z' };
}

function viewProps(patch: Partial<StatusBarViewProps> = {}): StatusBarViewProps {
  return {
    currentBranch: 'nest/task-a',
    task: task(),
    sessions: [],
    info: info(),
    updateStatus: null,
    pluginItems: [],
    usage: null,
    usageLoading: false,
    onRefreshUsage: () => undefined,
    onOpenGraph: () => undefined,
    onOpenSessions: () => undefined,
    onRevealWorkspace: () => undefined,
    onOpenSettings: () => undefined,
    onRunPluginCommand: () => undefined,
    now: Date.parse('2026-01-01T12:00:00.000Z'),
    usageOpen: false,
    onToggleUsage: () => undefined,
    onCloseUsage: () => undefined,
    ...patch,
  };
}
const markup = (patch: Partial<StatusBarViewProps> = {}) =>
  renderToStaticMarkup(<StatusBarView {...viewProps(patch)} />);

const downloaded: UpdateStatus = {
  state: 'downloaded',
  currentVersion: '0.14.0',
  enabled: true,
  feedUrl: 'https://updates.example.com/nest/',
  availableVersion: '0.15.0',
  percent: 100,
  message: 'Update ready',
  checkedAt: '2026-01-01T11:00:00.000Z',
};

const tree = (patch: Partial<StatusBarViewProps> = {}) => expand(StatusBarView(viewProps(patch)));

/* -------------------------------------------------------------- pure helpers */

describe('summarizeSessions', () => {
  it('counts nothing for an empty workspace', () => {
    expect(summarizeSessions([])).toEqual({
      total: 0,
      running: 0,
      ready: 0,
      idle: 0,
      waiting: 0,
      failed: 0,
    });
  });

  it('treats a starting session as running and keeps exited in the total only', () => {
    const counts = summarizeSessions([
      session('a', 'starting'),
      session('b', 'running'),
      session('c', 'idle'),
      session('d', 'failed'),
      session('e', 'exited'),
    ]);
    expect(counts).toEqual({ total: 5, running: 2, ready: 0, idle: 1, waiting: 0, failed: 1 });
  });

  it('counts a session that waits for input as waiting', () => {
    const counts = summarizeSessions([
      session('a', 'needs_input'),
      session('b', 'running'),
      session('c', 'failed'),
    ]);
    expect(counts).toEqual({ total: 3, running: 1, ready: 0, idle: 0, waiting: 1, failed: 1 });
  });

  it('counts a finished turn as ready, separate from idle', () => {
    const counts = summarizeSessions([
      session('a', 'ready'),
      session('b', 'idle'),
      session('c', 'ready'),
    ]);
    expect(counts).toEqual({ total: 3, running: 0, ready: 2, idle: 1, waiting: 0, failed: 0 });
  });
});

describe('formatCompactNumber', () => {
  it('keeps small numbers readable and shortens large ones', () => {
    expect(formatCompactNumber(0)).toBe('0');
    expect(formatCompactNumber(742)).toBe('742');
    expect(formatCompactNumber(1200)).toBe('1.2K');
    expect(formatCompactNumber(12_400)).toBe('12K');
    expect(formatCompactNumber(1_250_000)).toBe('1.3M');
    expect(formatCompactNumber(2_000_000_000)).toBe('2B');
  });

  it('keeps one decimal for fractions and a sign for negatives', () => {
    expect(formatCompactNumber(1.25)).toBe('1.3');
    expect(formatCompactNumber(-1500)).toBe('-1.5K');
  });

  it('shows a dash instead of NaN or Infinity', () => {
    expect(formatCompactNumber(Number.NaN)).toBe('—');
    expect(formatCompactNumber(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('formatWindowValue', () => {
  it('prefers percent left on a percent window', () => {
    expect(
      formatWindowValue(windowOf({ id: 'weekly', unit: 'percent', percentRemaining: 74 })),
    ).toBe('74% left');
  });

  it('reports what is left, not what was used, on a counted window', () => {
    expect(
      formatWindowValue(
        windowOf({
          id: 'daily',
          unit: 'requests',
          used: 13,
          remaining: 187,
          limit: 200,
          percentRemaining: 94,
        }),
      ),
    ).toBe('187 / 200 left');
  });

  it('falls back to used over limit when only those two numbers exist', () => {
    expect(
      formatWindowValue(
        windowOf({ id: 'daily', unit: 'requests', used: 200, limit: 200, percentRemaining: 0 }),
      ),
    ).toBe('200 / 200');
  });

  it('reads a money window as spend, never as the remaining side of the bar', () => {
    expect(
      formatWindowValue(
        windowOf({ id: 'credits', unit: 'currency', used: 12, remaining: 8, limit: 20 }),
      ),
    ).toBe('12 / 20');
  });

  it('says Unlimited for an unlimited window whatever the numbers say', () => {
    expect(
      formatWindowValue(windowOf({ id: 'credits', unlimited: true, used: 10, limit: 100 })),
    ).toBe('Unlimited');
  });

  it('reports the remaining amount and a dash when nothing is known', () => {
    expect(formatWindowValue(windowOf({ id: 'tokens', unit: 'tokens', remaining: 9400 }))).toBe(
      '9.4K left',
    );
    expect(formatWindowValue(windowOf({ id: 'empty' }))).toBe('—');
  });
});

describe('windowTone', () => {
  it('matches the shared thresholds: 10 critical, 25 warn, above that ok', () => {
    expect(windowTone(0)).toBe('critical');
    expect(windowTone(10)).toBe('critical');
    expect(windowTone(11)).toBe('warn');
    expect(windowTone(25)).toBe('warn');
    expect(windowTone(26)).toBe('ok');
    expect(windowTone(74)).toBe('ok');
  });

  it('is neutral when there is no percentage at all', () => {
    expect(windowTone(null)).toBe('neutral');
  });
});

describe('formatAccount', () => {
  it('prepends a handle marker to a plain username', () => {
    expect(formatAccount('SrgAleRin')).toBe('@SrgAleRin');
    expect(formatAccount('@SrgAleRin')).toBe('@SrgAleRin');
  });

  it('leaves a host, a port or a path alone', () => {
    expect(formatAccount('api.tokenator.top')).toBe('api.tokenator.top');
    expect(formatAccount('localhost:8443')).toBe('localhost:8443');
    expect(formatAccount('api.tokenator.top/v1')).toBe('api.tokenator.top/v1');
  });

  it('drops an empty account', () => {
    expect(formatAccount(null)).toBeNull();
    expect(formatAccount('   ')).toBeNull();
  });
});

describe('formatResetTime', () => {
  const noon = Date.parse('2026-01-01T12:00:00.000Z');

  it('returns null when there is no usable instant', () => {
    expect(formatResetTime(null, noon)).toBeNull();
    expect(formatResetTime('not a date', noon)).toBeNull();
  });

  it('reads the near future in minutes and hours', () => {
    expect(formatResetTime('2026-01-01T12:00:30.000Z', noon)).toBe('resets in <1m');
    expect(formatResetTime('2026-01-01T12:45:00.000Z', noon)).toBe('resets in 45m');
    expect(formatResetTime('2026-01-01T14:15:00.000Z', noon)).toBe('resets in 2h 15m');
    expect(formatResetTime('2026-01-01T15:00:00.000Z', noon)).toBe('resets in 3h');
  });

  it('uses an absolute date a day or more out', () => {
    expect(formatResetTime('2026-01-08T12:00:00.000Z', noon)).toBe('resets Jan 8');
  });

  it('says the window is rolling when the instant has passed', () => {
    expect(formatResetTime('2026-01-01T11:00:00.000Z', noon)).toBe('resets now');
  });
});

describe('formatAge', () => {
  const noon = Date.parse('2026-01-01T12:00:00.000Z');

  it('shrinks a snapshot age to one token', () => {
    expect(formatAge('2026-01-01T11:59:40.000Z', noon)).toBe('just now');
    expect(formatAge('2026-01-01T11:48:00.000Z', noon)).toBe('12m ago');
    expect(formatAge('2026-01-01T09:00:00.000Z', noon)).toBe('3h ago');
    expect(formatAge('2025-12-30T12:00:00.000Z', noon)).toBe('2d ago');
  });

  it('returns null for an unparseable instant', () => {
    expect(formatAge('nope', noon)).toBeNull();
  });
});

describe('usageStatsOpener', () => {
  it('returns nothing when there is no dialog to open', () => {
    const close = vi.fn();
    expect(usageStatsOpener(close, undefined)).toBeUndefined();
    expect(close).not.toHaveBeenCalled();
  });

  it('closes the popover before it opens the dialog', () => {
    const order: string[] = [];
    const close = vi.fn(() => order.push('close'));
    const open = vi.fn(() => order.push('open'));
    const opener = usageStatsOpener(close, open)!;
    opener();
    expect(order).toEqual(['close', 'open']);
    expect(close).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------- markup */

describe('StatusBarView workspace side', () => {
  it('keeps the branch in the first status item and drops the old key labels', () => {
    const html = markup({ currentBranch: 'external-branch' });
    expect(html.startsWith('<footer class="statusbar"><span class="status-item">')).toBe(true);
    expect(html).toContain('external-branch');
    // The old `<span class="status-key">branch</span>` label is gone.
    expect(html).not.toContain('status-key');
  });

  it('opens the git graph from the branch button', () => {
    const onOpenGraph = vi.fn();
    const element = tree({ onOpenGraph });
    const branch = allByClass(element, 'status-item')[0]!;
    const button = findElement(branch, (props) => props.title === 'Open git graph')!;
    click(button.props)!();
    expect(onOpenGraph).toHaveBeenCalledTimes(1);
  });

  it('asks for the branch menu on a right click, and only when there is one', () => {
    const onBranchMenu = vi.fn();
    const element = tree({ onBranchMenu });
    const branch = allByClass(element, 'status-item')[0]!;
    const button = findElement(branch, (props) => props.title === 'Open git graph')!;
    const open = button.props.onContextMenu as (event: {
      preventDefault: () => void;
      clientX: number;
      clientY: number;
    }) => void;
    const preventDefault = vi.fn();
    open({ preventDefault, clientX: 40, clientY: 12 });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onBranchMenu).toHaveBeenCalledWith({ x: 40, y: 12 });

    // Without the menu the button keeps its single left-click behaviour.
    const plain = tree({});
    const plainBranch = allByClass(plain, 'status-item')[0]!;
    const plainButton = findElement(plainBranch, (props) => props.title === 'Open git graph')!;
    expect(plainButton.props.onContextMenu).toBeUndefined();
  });

  it('renders the branch as a plain label when no workspace is selected', () => {
    const element = tree({ task: null, currentBranch: null });
    const first = allByClass(element, 'status-item')[0]!;
    expect(textOf(first.props.children).trim()).toBe('—');
    expect(findElement(first, (props) => props.title === 'Open git graph')).toBeNull();
    expect(findElement(first, (props) => typeof props.onClick === 'function')).toBeNull();
  });

  it('reveals the worktree folder from the path button', () => {
    const onRevealWorkspace = vi.fn();
    const element = tree({ onRevealWorkspace });
    const button = findElement(
      element,
      (props) => props.title === 'Open D:/nest/worktrees/task-a in file manager',
    )!;
    click(button.props)!();
    expect(onRevealWorkspace).toHaveBeenCalledWith('D:/nest/worktrees/task-a');
  });

  it('shows zero sessions as words and the live breakdown when there are some', () => {
    expect(markup({ sessions: [] })).toContain('0 sessions');

    const html = markup({
      sessions: [session('a', 'running'), session('b', 'idle')],
    });
    expect(html).toContain('2 sessions');
    expect(html).toContain('1 running');
    expect(html).toContain('1 idle');
    expect(html).toContain('status-session-dot tone-ok');
  });

  it('turns the session dot critical when one failed and opens the sessions panel', () => {
    const onOpenSessions = vi.fn();
    const element = tree({
      sessions: [session('a', 'failed')],
      onOpenSessions,
    });
    const button = findElement(
      element,
      (props) => typeof props.title === 'string' && props.title.includes('Open sessions'),
    )!;
    expect(String(button.props.title)).toContain('1 failed');
    expect(markup({ sessions: [session('a', 'failed')] })).toContain(
      'status-session-dot tone-critical',
    );
    click(button.props)!();
    expect(onOpenSessions).toHaveBeenCalledTimes(1);
  });

  it('shows a session that waits for input with the warn tone', () => {
    const html = markup({ sessions: [session('a', 'needs_input')] });
    expect(html).toContain('1 session');
    expect(html).toContain('1 waiting');
    expect(html).toContain('status-session-dot tone-warn');
  });

  it('keeps a finished turn neutral, because nothing is working', () => {
    const html = markup({ sessions: [session('a', 'ready')] });
    expect(html).toContain('1 ready');
    expect(html).toContain('status-session-dot tone-neutral');
  });
});

describe('StatusBarView usage side', () => {
  const codex = provider({
    windows: [
      windowOf({
        id: 'weekly',
        label: 'Weekly',
        unit: 'percent',
        percentRemaining: 74,
        resetsAt: '2026-01-01T14:15:00.000Z',
      }),
      windowOf({
        id: 'daily',
        label: 'Daily',
        unit: 'requests',
        used: 13,
        remaining: 187,
        limit: 200,
        percentRemaining: 94,
        resetsAt: '2026-01-05T12:00:00.000Z',
      }),
    ],
    todayTokens: {
      inputTokens: 1200,
      cachedInputTokens: 400,
      cacheWriteTokens: 0,
      outputTokens: 3400,
      reasoningTokens: 0,
      totalTokens: 4600,
      sessions: 2,
    },
    lastContextWindow: { usedTokens: 96_000, maxTokens: 128_000 },
  });
  const copilot = provider({
    provider: 'copilot',
    label: 'Copilot',
    tone: 'warn',
    mode: 'custom',
    plan: 'individual',
    summaryText: '1.2M tok',
    primaryPercent: null,
  });

  it('renders one pill per provider and nothing when there is no snapshot', () => {
    const html = markup({ usage: usageSnapshot([codex, copilot]) });
    expect(html).toContain('data-testid="status-usage-codex"');
    expect(html).toContain('data-testid="status-usage-copilot"');
    expect(html).toContain('1.2M tok');
    expect(html).toContain('74%');
    expect(html).not.toContain('status-usage-popover');

    expect(markup({ usage: null })).not.toContain('status-usage-pill');
  });

  it('opens the popover from a pill', () => {
    const onToggleUsage = vi.fn();
    const element = tree({ usage: usageSnapshot([codex]), onToggleUsage });
    const pill = findElement(element, (props) => props['data-testid'] === 'status-usage-codex')!;
    click(pill.props)!();
    expect(onToggleUsage).toHaveBeenCalledTimes(1);
  });

  it('draws the dialog with windows, resets, token totals and context', () => {
    const html = markup({ usage: usageSnapshot([codex, copilot]), usageOpen: true });
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-label="Usage and quotas"');
    expect(html).toContain('Agent usage &amp; quotas');
    expect(html).toContain('Weekly');
    expect(html).toContain('74% left');
    expect(html).toContain('resets in 2h 15m');
    expect(html).toContain('187 / 200 left');
    expect(html).toContain('resets Jan 5');
    expect(html).toContain('Today: 4.6K tok (1.2K in · 3.4K out · 400 cache · 2 sessions)');
    expect(html).toContain('Last context: 96K / 128K (75%)');
    expect(html).toContain('Plus');
    expect(html).toContain('individual');
    expect(html).toContain('Updated 1h ago');
  });

  it('shows the account as a handle and the quiet diagnostic when there is nothing else', () => {
    const failing = provider({
      provider: 'copilot',
      label: 'Copilot',
      status: 'error',
      tone: 'critical',
      mode: 'none',
      plan: null,
      account: 'SrgAleRin',
      summaryText: '—',
      primaryPercent: null,
      error: 'Token missing',
    });
    const html = markup({ usage: usageSnapshot([failing]), usageOpen: true });
    expect(html).toContain('@SrgAleRin');
    expect(html).toContain('Token missing');
    expect(html).not.toContain('status-usage-window');

    const unconfigured = markup({
      usage: usageSnapshot([provider({ status: 'unavailable', tone: 'neutral', mode: 'none' })]),
      usageOpen: true,
    });
    expect(unconfigured).toContain('Not configured');
  });

  it('leaves a custom provider hostname unmarked and marks a handle', () => {
    const host = provider({ account: 'api.tokenator.top', mode: 'custom' });
    expect(markup({ usage: usageSnapshot([host]), usageOpen: true })).toContain(
      '>api.tokenator.top</span>',
    );
    const handle = provider({ account: 'SrgAleRin' });
    expect(markup({ usage: usageSnapshot([handle]), usageOpen: true })).toContain(
      '>@SrgAleRin</span>',
    );
  });

  it('paints the window meter with the same thresholds as the shared tone', () => {
    const atWarn = provider({
      windows: [windowOf({ id: 'weekly', label: 'Weekly', percentRemaining: 25 })],
    });
    expect(markup({ usage: usageSnapshot([atWarn]), usageOpen: true })).toContain(
      'status-usage-meter-fill tone-warn',
    );

    const atOk = provider({
      windows: [windowOf({ id: 'weekly', label: 'Weekly', percentRemaining: 26 })],
    });
    const html = markup({ usage: usageSnapshot([atOk]), usageOpen: true });
    expect(html).toContain('status-usage-meter-fill tone-ok');
    expect(html).not.toContain('status-usage-meter-fill tone-warn');
  });

  it('disables refresh while loading and says so in the footer', () => {
    const html = markup({ usage: usageSnapshot([codex]), usageOpen: true, usageLoading: true });
    expect(html).toContain('Refreshing…');
    expect(html).toContain('disabled');
  });

  it('refreshes and closes from the header buttons', () => {
    const onRefreshUsage = vi.fn();
    const onCloseUsage = vi.fn();
    const element = tree({
      usage: usageSnapshot([codex]),
      usageOpen: true,
      onRefreshUsage,
      onCloseUsage,
    });
    const refresh = findElement(element, (props) => props['aria-label'] === 'Refresh usage')!;
    click(refresh.props)!();
    const close = findElement(element, (props) => props['aria-label'] === 'Close usage')!;
    click(close.props)!();
    expect(onRefreshUsage).toHaveBeenCalledTimes(1);
    expect(onCloseUsage).toHaveBeenCalledTimes(1);
  });

  const pi: UsageLocal = {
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
    fetchedAt: '2026-01-01T11:00:00.000Z',
  };

  it('renders one pill per local without a meter and opens the local card', () => {
    const html = markup({ usage: usageSnapshot([], [pi]) });
    expect(html).toContain('data-testid="status-usage-local-pi"');
    expect(html).toContain(`${formatCompactNumber(pi.todayTokens.totalTokens)} tok`);
    expect(html).not.toContain('status-usage-track');

    const onToggleUsage = vi.fn();
    const element = tree({ usage: usageSnapshot([], [pi]), onToggleUsage });
    const pill = findElement(
      element,
      (props) => props['data-testid'] === 'status-usage-local-pi',
    )!;
    click(pill.props)!();
    expect(onToggleUsage).toHaveBeenCalledTimes(1);

    const open = markup({ usage: usageSnapshot([], [pi]), usageOpen: true });
    expect(open).toContain('status-usage-card tone-neutral');
    expect(open).toContain('>pi</span>');
    expect(open).toContain(
      `Today: ${formatCompactNumber(pi.todayTokens.totalTokens)} tok (4.2M in · 310K out · 31M cache · 6 sessions)`,
    );
  });

  it('opens the usage statistics dialog from the footer button', () => {
    const onOpenUsageStats = vi.fn();
    const element = tree({
      usage: usageSnapshot([codex]),
      usageOpen: true,
      onOpenUsageStats,
    });
    const button = findElement(element, (props) => props['data-testid'] === 'status-usage-stats')!;
    expect(textOf(button.props.children)).toBe('Statistics');
    click(button.props)!();
    expect(onOpenUsageStats).toHaveBeenCalledTimes(1);

    const without = markup({ usage: usageSnapshot([codex]), usageOpen: true });
    expect(without).not.toContain('status-usage-stats');
  });

  it('lists the cache tokens in the provider Today line', () => {
    const html = markup({ usage: usageSnapshot([codex]), usageOpen: true });
    expect(html).toContain('cache');
    expect(html).toContain(
      `${formatCompactNumber(codex.todayTokens!.cachedInputTokens + codex.todayTokens!.cacheWriteTokens)} cache`,
    );
  });
});

describe('StatusBarView right edge', () => {
  const pluginItem: PluginStatusBarItemState = {
    extensionId: 'acme.board',
    itemId: 'sync',
    fullId: 'acme.board.sync',
    text: 'Board synced',
    tooltip: 'Last board sync',
    command: 'board.sync',
    tone: 'accent',
  };

  it('keeps the plugin item markup and runs its command', () => {
    const onRunPluginCommand = vi.fn();
    const element = tree({ pluginItems: [pluginItem], onRunPluginCommand });
    const item = byClass(element, 'status-plugin-item')!;
    expect(textOf(item.props.children)).toBe('Board synced');
    expect(String(item.props.title)).toBe('Last board sync');
    click(item.props)!();
    expect(onRunPluginCommand).toHaveBeenCalledWith('acme.board', 'board.sync');
    expect(markup({ pluginItems: [pluginItem] })).toContain('status-plugin-dot tone-accent');
  });

  it('opens the panel a plugin item names, without a command', () => {
    const onOpenPluginPanel = vi.fn();
    const element = tree({
      pluginItems: [{ ...pluginItem, command: undefined, panel: 'board' }],
      onOpenPluginPanel,
    });
    const item = byClass(element, 'status-plugin-item')!;

    expect(item.type).toBe('button');
    click(item.props)!();
    expect(onOpenPluginPanel).toHaveBeenCalledWith('acme.board', 'board');
  });

  it('opens the panel and runs the command when an item names both', () => {
    const onOpenPluginPanel = vi.fn();
    const onRunPluginCommand = vi.fn();
    const element = tree({
      pluginItems: [{ ...pluginItem, panel: 'board' }],
      onOpenPluginPanel,
      onRunPluginCommand,
    });
    const item = byClass(element, 'status-plugin-item')!;

    click(item.props)!();
    expect(onOpenPluginPanel).toHaveBeenCalledWith('acme.board', 'board');
    expect(onRunPluginCommand).toHaveBeenCalledWith('acme.board', 'board.sync');
  });

  it('keeps an item with neither a command nor a panel as plain text', () => {
    const element = tree({ pluginItems: [{ ...pluginItem, command: undefined }] });
    const item = byClass(element, 'status-plugin-item')!;

    expect(item.type).toBe('span');
    expect(click(item.props)).toBeNull();
  });

  it('keeps the update button text the e2e suite asserts on', () => {
    expect(markup({ updateStatus: downloaded })).toContain('Update 0.15.0 ready');

    const failed: UpdateStatus = {
      ...downloaded,
      state: 'error',
      availableVersion: null,
      percent: null,
      message: 'feed must use HTTPS',
    };
    const element = tree({ updateStatus: failed, onOpenSettings: vi.fn() });
    const button = byClass(element, 'status-update')!;
    expect(String(button.props.className)).toBe('status-update error');
    expect(textOf(button.props.children)).toBe('Update check failed');

    expect(markup({ updateStatus: failed })).toContain('class="status-update error"');
  });

  it('shows an installing indicator while an update is applied', () => {
    const html = markup({ updateStatus: { ...downloaded, state: 'installing' } });
    expect(html).toContain('Installing update…');
    expect(html).toContain('status-update installing');
  });

  it('drops the Electron version and the default profile, keeps a quiet version', () => {
    const html = markup();
    expect(html).not.toContain('Electron');
    expect(html).not.toContain('45.5.0');
    expect(html).not.toContain('default profile');
    expect(html).toContain('>v0.14.0</button>');
    expect(html).toContain('status-version-btn');
    expect(html).not.toContain('status-profile');
  });

  it('shows a profile badge only for a real non-default profile', () => {
    expect(markup({ info: info({ profile: 'work' }) })).toContain('profile work');
    expect(markup({ info: info({ profile: '' }) })).not.toContain('status-profile');
    expect(markup({ info: info({ profile: 'default' }) })).not.toContain('status-profile');
  });

  it('opens Settings from the version label', () => {
    const onOpenSettings = vi.fn();
    const element = tree({ onOpenSettings });
    const button = byClass(element, 'status-version-btn')!;
    expect(String(button.props.title)).toBe('Nest v0.14.0 — Settings & updates');
    expect(String(button.props['aria-label'])).toBe('Nest v0.14.0 — Settings & updates');
    click(button.props)!();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});
