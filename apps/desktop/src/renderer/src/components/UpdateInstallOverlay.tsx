import type { UpdateStatus } from '@nest/shared';

export interface UpdateInstallOverlayProps {
  status: UpdateStatus | null;
}

/** Full-window indicator shown while a downloaded update is being installed. */
export function UpdateInstallOverlay({ status }: UpdateInstallOverlayProps) {
  if (status?.state !== 'installing') return null;
  return (
    <div
      className="update-install-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Installing update"
    >
      <div className="update-install-card">
        <div className="update-install-title">
          {status.availableVersion
            ? `Installing Nest ${status.availableVersion}`
            : 'Installing Nest'}
        </div>
        <div className="update-install-progress" role="progressbar" aria-label="Installing update">
          <span />
        </div>
        <p className="update-install-message">
          {status.message ?? 'Nest will restart automatically.'}
        </p>
        <p className="update-install-note">
          The installer runs in the background; this window closes in a moment.
        </p>
      </div>
    </div>
  );
}
