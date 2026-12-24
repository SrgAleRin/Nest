import { useCallback, useEffect, useState } from 'react';
import {
  LOG_FILES_MAX,
  LOG_FILES_MIN,
  LOG_FILE_SIZE_MB_MAX,
  LOG_FILE_SIZE_MB_MIN,
  type LoggingSettings,
  type NestClient,
} from '@nest/shared';
import { Button } from '@nest/ui';
import { errorMessage } from '../../utils';
import { NumberField, SettingsGroup } from './SettingsControls';

interface LogInfo {
  enabled: boolean;
  directory: string;
  file: string;
  sizeBytes: number;
  error: string | null;
}

export interface LoggingSectionProps {
  client: NestClient;
  logging: LoggingSettings;
  onChange: (patch: Partial<LoggingSettings>) => void;
  onError?: (message: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Diagnostic file logging: the switch, where the files go and how large they may get. */
export function LoggingSection({ client, logging, onChange, onError }: LoggingSectionProps) {
  const [info, setInfo] = useState<LogInfo | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [opening, setOpening] = useState(false);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setInfo(await client.invoke('logs.info', {}));
    } catch {
      // An older main process does not know the method; the saved settings still work.
      setInfo(null);
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const browse = async (): Promise<void> => {
    setBrowsing(true);
    try {
      const trimmed = logging.directory.trim();
      const picked = await client.invoke(
        'dialog.pickDirectory',
        trimmed ? { defaultPath: trimmed } : {},
      );
      if (picked) onChange({ directory: picked });
    } catch (browseError) {
      onError?.(errorMessage(browseError));
    } finally {
      setBrowsing(false);
    }
  };

  const openFolder = async (): Promise<void> => {
    setOpening(true);
    try {
      const result = await client.invoke('logs.open', {});
      if (!result.opened) onError?.('The log folder could not be opened.');
    } catch (openError) {
      onError?.(errorMessage(openError));
    } finally {
      setOpening(false);
    }
  };

  return (
    <>
      <SettingsGroup label="Diagnostic log">
        <label className="settings-check">
          <input
            type="checkbox"
            checked={logging.enabled}
            onChange={(event) => onChange({ enabled: event.target.checked })}
          />
          Write diagnostic logs to a file
        </label>
        <small className="field-hint">
          Off by default. While on, Nest writes slow calls, a summary every minute, failed calls and
          startup phases to the file below. The file stays on this machine; it is kept until it
          rotates out or you delete it.
        </small>

        <div className="field">
          <label htmlFor="settings-log-directory">
            Log folder <em>optional</em>
          </label>
          <div className="settings-input-row">
            <input
              id="settings-log-directory"
              value={logging.directory}
              onChange={(event) => onChange({ directory: event.target.value })}
              placeholder={info?.directory ?? 'logs inside the Nest data folder'}
              maxLength={2000}
              spellCheck={false}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={browsing}
              onClick={() => void browse()}
            >
              {browsing ? 'Choosing…' : 'Browse…'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={opening}
              onClick={() => void openFolder()}
            >
              {opening ? 'Opening…' : 'Open folder'}
            </Button>
          </div>
          <small className="field-hint">
            Empty uses{' '}
            <code>{info?.directory ?? 'the logs folder inside the Nest data folder'}</code>.
            {info ? ` Current file: ${formatBytes(info.sizeBytes)}.` : ''}
          </small>
          {info?.error ? (
            <small className="field-hint" role="status">
              The last write failed: {info.error}
            </small>
          ) : null}
        </div>
      </SettingsGroup>

      <SettingsGroup label="Log files">
        <NumberField
          label="File size (MB)"
          value={logging.maxFileSizeMb}
          min={LOG_FILE_SIZE_MB_MIN}
          max={LOG_FILE_SIZE_MB_MAX}
          onChange={(value) => onChange({ maxFileSizeMb: Math.round(value) })}
        />
        <NumberField
          label="Files to keep"
          value={logging.maxFiles}
          min={LOG_FILES_MIN}
          max={LOG_FILES_MAX}
          onChange={(value) => onChange({ maxFiles: Math.round(value) })}
        />
        <small className="field-hint">
          A full file is renamed and a new one is started; the oldest beyond the count is deleted.
          The current file is <code>nest.log</code>, the older ones are <code>nest.1.log</code>,{' '}
          <code>nest.2.log</code> and so on.
        </small>
      </SettingsGroup>

      <SettingsGroup label="Details">
        <label className="settings-check">
          <input
            type="checkbox"
            checked={logging.verbose}
            onChange={(event) => onChange({ verbose: event.target.checked })}
          />
          Log every git command
        </label>
        <small className="field-hint">
          Adds one line per git command with its arguments, its duration and the time it waited for
          a free slot. This is the detail needed to tell a slow repository from a busy queue; it
          also makes the file grow much faster. Command lines can contain file paths and commit
          messages.
        </small>
      </SettingsGroup>
    </>
  );
}
