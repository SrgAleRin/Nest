import { DEFAULT_UPDATE_FEED_URL, type AppInfo, type UpdateStatus } from '@nest/shared';
import { Button } from '@nest/ui';
import { SettingsGroup } from './SettingsControls';

/** The one-line state of the updater, in the words the card shows. */
export function updateTitle(status: UpdateStatus | null): string {
  if (!status) return 'Updates unavailable';
  switch (status.state) {
    case 'idle':
      return 'Ready to check';
    case 'disabled':
      return 'Updates disabled';
    case 'checking':
      return 'Checking for updates…';
    case 'available':
      return `Version ${status.availableVersion ?? 'new'} found`;
    case 'not-available':
      return 'Up to date';
    case 'downloading':
      return status.percent === null ? 'Downloading…' : `Downloading ${status.percent}%`;
    case 'downloaded':
      return `Version ${status.availableVersion ?? 'new'} ready`;
    case 'installing':
      return status.availableVersion
        ? `Installing version ${status.availableVersion}`
        : 'Installing…';
    case 'error':
      return 'Update check failed';
    default:
      return 'Updates unavailable';
  }
}

export interface UpdatesSectionProps {
  updateStatus: UpdateStatus | null;
  updatesEnabled: boolean;
  updateFeedUrl: string;
  /** The resolved app, database and worktree paths; null until `app.info` answers. */
  info: AppInfo | null;
  canCheck: boolean;
  onCheckUpdates: () => void;
  onInstallUpdate: () => void;
  onUpdatesEnabledChange: (value: boolean) => void;
  onFeedUrlChange: (value: string) => void;
}

/** Update status and feed, then the About card with versions and paths. */
export function UpdatesSection({
  updateStatus,
  updatesEnabled,
  updateFeedUrl,
  info,
  canCheck,
  onCheckUpdates,
  onInstallUpdate,
  onUpdatesEnabledChange,
  onFeedUrlChange,
}: UpdatesSectionProps) {
  return (
    <>
      <SettingsGroup label="Updates">
        <div className="update-card">
          <div className="update-head">
            <div className="update-main">
              <span className={`update-state state-${updateStatus?.state ?? 'idle'}`}>
                {updateTitle(updateStatus)}
              </span>
              <span className="update-meta">
                version {updateStatus?.currentVersion ?? '—'}
                {updateStatus?.availableVersion ? ` → ${updateStatus.availableVersion}` : ''}
                {' · '}
                {updateStatus?.feedUrl ? 'feed configured' : 'no feed'}
              </span>
            </div>
            <div className="update-actions">
              {updateStatus?.state === 'downloaded' ? (
                <Button type="button" size="sm" variant="primary" onClick={onInstallUpdate}>
                  Install and restart
                </Button>
              ) : null}
              <Button type="button" size="sm" disabled={!canCheck} onClick={onCheckUpdates}>
                {updateStatus?.state === 'checking' ? 'Checking…' : 'Check now'}
              </Button>
            </div>
          </div>
          {updateStatus?.message ? <p className="update-message">{updateStatus.message}</p> : null}
          {typeof updateStatus?.percent === 'number' ? (
            <div className="update-progress">
              <span style={{ width: `${updateStatus.percent}%` }} />
            </div>
          ) : null}
        </div>
        <label className="settings-check">
          <input
            type="checkbox"
            checked={updatesEnabled}
            onChange={(event) => onUpdatesEnabledChange(event.target.checked)}
          />
          Check for updates automatically
        </label>
        <label className="field">
          <span>
            Update feed <em>optional</em>
          </span>
          <input
            value={updateFeedUrl}
            onChange={(event) => onFeedUrlChange(event.target.value)}
            placeholder={DEFAULT_UPDATE_FEED_URL}
            maxLength={2000}
            spellCheck={false}
          />
          <small className="field-hint">
            A static directory serving electron-updater&apos;s <code>latest.yml</code>. Packaged
            builds use the built-in GitHub Releases feed when this is empty and check on launch and
            every six hours. Turning the switch off stops every check and drops a downloaded
            installer; <code>NEST_UPDATE_URL</code> overrides the address.
          </small>
        </label>
      </SettingsGroup>

      <SettingsGroup label="About">
        <dl className="settings-about">
          <dt>Version</dt>
          <dd>{info?.version ?? '—'}</dd>
          <dt>Electron</dt>
          <dd>{info?.electron ?? '—'}</dd>
          <dt>Platform</dt>
          <dd>{info?.platform ?? '—'}</dd>
          <dt>Profile</dt>
          <dd>{info?.profile ?? 'Default'}</dd>
          <dt>Database</dt>
          <dd>
            <code>{info?.dbPath ?? '—'}</code>
          </dd>
          <dt>Worktrees</dt>
          <dd>
            <code>{info?.worktreesRoot || 'One level above each repository'}</code>
          </dd>
        </dl>
      </SettingsGroup>
    </>
  );
}
