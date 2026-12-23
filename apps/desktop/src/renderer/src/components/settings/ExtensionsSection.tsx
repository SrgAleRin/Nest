import { useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  BundledExtension,
  ExtensionRecord,
  NestClient,
  PluginCapability,
  PluginSettingDefinition,
  PluginSettingValues,
} from '@nest/shared';
import { Button } from '@nest/ui';
import { errorMessage } from '../../utils';
import { SettingsGroup } from './SettingsControls';

const CAPABILITY_LABELS: Record<Exclude<PluginCapability['kind'], 'net:https'>, string> = {
  'storage:own': 'own storage',
  'settings:own': 'own settings',
  'notifications:show': 'notifications',
  'system:metrics': 'system metrics',
  'system:processes': 'system processes',
  'workspace:read': 'live sessions (task and tab names)',
};

/**
 * The permissions a sandbox plugin asked for, in the words the consent box
 * uses. The list comes from the manifest, so the user approves exactly what the
 * plugin may do and nothing else.
 */
export function describeCapabilities(capabilities: readonly PluginCapability[]): string {
  if (capabilities.length === 0) return 'Permissions: none';
  const parts = capabilities.map((capability) =>
    capability.kind === 'net:https'
      ? `HTTPS: ${capability.hosts.join(', ')}`
      : CAPABILITY_LABELS[capability.kind],
  );
  return `Permissions: ${parts.join(', ')}`;
}

export interface ExtensionsSectionProps {
  client: NestClient;
  extensionList: readonly ExtensionRecord[];
  /** The packages that ship with the app; absent when the host ships none. */
  bundledExtensions?: readonly BundledExtension[];
  /** The bundled package whose install is in flight, if any. */
  bundledBusyId?: string | null;
  /** True after a plugin fault: sandbox plugins stay paused until a restart. */
  safeMode: boolean;
  installBusy: boolean;
  installStatus: string | null;
  /** The extension whose consent request is in flight, if any. */
  consentBusyId: string | null;
  /** The extension whose plugin settings form is open, if any. */
  pluginSettingsId: string | null;
  /** Main save in flight: extensions may not be toggled then. */
  busy: boolean;
  onInstall: () => void;
  /** Installs one package that ships with the app, by its manifest. */
  onInstallBundled?: (extension: BundledExtension) => void;
  onToggleEnabled: (extension: ExtensionRecord, enabled: boolean) => void;
  onRemove: (extension: ExtensionRecord) => void;
  onGrantConsent: (extension: ExtensionRecord) => void;
  onTogglePluginSettings: (id: string) => void;
  /** Surfaces a plugin settings load or save failure in the dialog banner. */
  onError: (message: string) => void;
}

/** Theme packs and sandboxed plugins: install, consent, settings, remove. */
export function ExtensionsSection({
  client,
  extensionList,
  bundledExtensions,
  bundledBusyId = null,
  safeMode,
  installBusy,
  installStatus,
  consentBusyId,
  pluginSettingsId,
  busy,
  onInstall,
  onInstallBundled,
  onToggleEnabled,
  onRemove,
  onGrantConsent,
  onTogglePluginSettings,
  onError,
}: ExtensionsSectionProps) {
  // A bundled package is on offer until it is installed up to date: an older
  // copy in the profile leaves the update on the list.
  const availableBundled = (bundledExtensions ?? []).filter(
    (item) => item.installedVersion === null || item.updateAvailable,
  );

  return (
    <SettingsGroup>
      <div className="extensions-head">
        <span className="section-label">Extensions</span>
        <Button type="button" size="sm" disabled={installBusy || busy} onClick={onInstall}>
          {installBusy ? 'Installing…' : 'Install from folder…'}
        </Button>
      </div>
      <small className="field-hint">
        Install theme packs and sandboxed plugins from a local folder. A theme pack only sets colour
        values; a plugin runs in its own sandbox process and only draws the declarative panels it
        contributes, never markup of its own.
      </small>
      {safeMode ? (
        <p className="extensions-safe-mode" role="status">
          Plugins are paused (Safe Mode). Only data themes are active.
        </p>
      ) : null}
      {installStatus ? <p className="extensions-status">{installStatus}</p> : null}
      {extensionList.length === 0 ? (
        <p className="extensions-empty">
          No extensions installed. The built-in themes are always available in Appearance.
        </p>
      ) : (
        <div className="settings-list extensions-list">
          {extensionList.map((extension) => (
            <div className="extensions-item" key={extension.id}>
              <div className="extensions-item-head">
                <span className="extensions-item-title">
                  {extension.name}
                  <code>v{extension.version}</code>
                </span>
                <span className={`extensions-badge status-${extension.status}`}>
                  {extension.status}
                </span>
              </div>
              <div className="extensions-item-meta">
                <code>{extension.id}</code>
                {extension.publisher ? <span>{extension.publisher}</span> : null}
              </div>
              {extension.description ? (
                <p className="extensions-item-desc">{extension.description}</p>
              ) : null}
              {extension.themes.length > 0 ? (
                <p className="extensions-item-themes">
                  Themes: {extension.themes.map((theme) => theme.title).join(', ')}
                </p>
              ) : null}
              {extension.execution === 'sandbox' ? (
                <>
                  <div className="extensions-item-meta">
                    <span className="extensions-tag">Sandbox API v{extension.pluginApi ?? 1}</span>
                    <span className="extensions-capabilities">
                      {describeCapabilities(extension.capabilities)}
                    </span>
                  </div>
                  {extension.status === 'awaiting_consent' ? (
                    <div className="extensions-consent-box">
                      <p>This plugin stays paused until you approve the permissions above.</p>
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        disabled={busy || consentBusyId === extension.id}
                        onClick={() => onGrantConsent(extension)}
                      >
                        {consentBusyId === extension.id ? 'Approving…' : 'Approve & Enable'}
                      </Button>
                    </div>
                  ) : null}
                  {extension.runtimeError ? (
                    <p className="extensions-item-error">{extension.runtimeError}</p>
                  ) : null}
                  {extension.settingsSchema.length > 0 && extension.consentGranted ? (
                    <div className="extensions-settings-block">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => onTogglePluginSettings(extension.id)}
                      >
                        {pluginSettingsId === extension.id
                          ? 'Hide plugin settings'
                          : 'Plugin settings'}
                      </Button>
                      {pluginSettingsId === extension.id ? (
                        <PluginSettingsForm
                          client={client}
                          extension={extension}
                          onError={onError}
                        />
                      ) : null}
                    </div>
                  ) : null}
                </>
              ) : null}
              {extension.error ? <p className="extensions-item-error">{extension.error}</p> : null}
              <div className="extensions-item-actions">
                <label className="settings-check">
                  <input
                    type="checkbox"
                    checked={extension.enabled}
                    disabled={busy || !extension.consentGranted}
                    onChange={(event) => onToggleEnabled(extension, event.target.checked)}
                  />
                  Enabled
                </label>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => onRemove(extension)}
                >
                  Remove
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
      {availableBundled.length > 0 ? (
        <div className="extensions-bundled">
          <div className="extensions-bundled-head">
            <span className="section-label">Included with Nest</span>
            <small className="field-hint">
              Shipped alongside Nest. Install one to review its permissions before enabling.
            </small>
          </div>
          {availableBundled.map((item) => (
            <div className="extensions-bundled-item" key={item.id}>
              <div className="extensions-item-head">
                <span className="extensions-item-title">
                  {item.name}
                  <code>v{item.version}</code>
                </span>
                <span className="extensions-badge">
                  {item.updateAvailable ? `Update from v${item.installedVersion}` : 'Bundled'}
                </span>
              </div>
              {item.description ? <p className="extensions-item-desc">{item.description}</p> : null}
              {item.execution === 'sandbox' ? (
                <div className="extensions-item-meta">
                  <span className="extensions-capabilities">
                    {describeCapabilities(item.capabilities)}
                  </span>
                </div>
              ) : null}
              <div className="extensions-item-actions">
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={busy || bundledBusyId === item.id || installBusy}
                  onClick={() => onInstallBundled?.(item)}
                >
                  {bundledBusyId === item.id
                    ? 'Installing…'
                    : item.updateAvailable
                      ? 'Update'
                      : 'Install'}
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </SettingsGroup>
  );
}

/** Error reporting the plugin settings form needs; the dialog owns the banner. */
export interface PluginSettingsFormProps {
  client: NestClient;
  extension: ExtensionRecord;
  onError: (message: string) => void;
}

/**
 * The typed form of one plugin's settings. The host draws the inputs, so a
 * plugin declares keys, types and defaults but never renders a field itself.
 */
export function PluginSettingsForm({ client, extension, onError }: PluginSettingsFormProps) {
  const [values, setValues] = useState<PluginSettingValues | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void client
      .invoke('extensions.getPluginSettings', { id: extension.id })
      .then((loaded) => {
        if (cancelled) return;
        // Declared defaults fill the keys the plugin has not written yet.
        const next: PluginSettingValues = {};
        for (const definition of extension.settingsSchema) {
          next[definition.key] = definition.default;
        }
        setValues({ ...next, ...loaded });
      })
      .catch((loadError: unknown) => {
        if (!cancelled) onError(errorMessage(loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [client, extension.id, extension.settingsSchema, onError]);

  const setValue = (key: string, value: string | number | boolean): void => {
    setValues((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const save = async (): Promise<void> => {
    if (!values) return;
    setBusy(true);
    setStatus(null);
    try {
      const saved = await client.invoke('extensions.updatePluginSettings', {
        id: extension.id,
        values,
      });
      if (!aliveRef.current) return;
      setValues(saved);
      setStatus('Plugin settings saved');
    } catch (saveError) {
      if (aliveRef.current) onError(errorMessage(saveError));
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  if (!values) return <p className="extensions-settings-loading">Loading plugin settings…</p>;

  return (
    <div className="extensions-settings">
      {extension.settingsSchema.map((definition) => (
        <PluginSettingField
          key={definition.key}
          definition={definition}
          value={values[definition.key] ?? definition.default}
          onChange={(value) => setValue(definition.key, value)}
        />
      ))}
      <div className="extensions-settings-actions">
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={busy}
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : 'Save plugin settings'}
        </Button>
        {status ? <span className="extensions-settings-status">{status}</span> : null}
      </div>
    </div>
  );
}

/** One declared setting, drawn as the input its type asks for. */
function PluginSettingField({
  definition,
  value,
  onChange,
}: {
  definition: PluginSettingDefinition;
  value: string | number | boolean;
  onChange: (value: string | number | boolean) => void;
}) {
  const hint = definition.description ? (
    <small className="field-hint">{definition.description}</small>
  ) : null;

  if (definition.type === 'boolean') {
    return (
      <div className="extensions-settings-row">
        <label className="settings-check">
          <input
            type="checkbox"
            checked={Boolean(value)}
            onChange={(event) => onChange(event.target.checked)}
          />
          {definition.title}
        </label>
        {hint}
      </div>
    );
  }

  if (definition.type === 'string') {
    return (
      <label className="field">
        <span>{definition.title}</span>
        <input
          value={String(value)}
          maxLength={definition.maxLength}
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
        />
        {hint}
      </label>
    );
  }

  return (
    <PluginNumberField
      title={definition.title}
      value={Number(value)}
      integer={definition.type === 'integer'}
      min={definition.minimum}
      max={definition.maximum}
      hint={hint}
      onChange={onChange}
    />
  );
}

/**
 * A declared numeric setting. The box keeps its own text so the user can clear
 * it and retype freely: a finite number inside the declared range reaches the
 * plugin on every valid keystroke, and blur or Enter commits a clamped value.
 */
function PluginNumberField({
  title,
  value,
  integer,
  min,
  max,
  hint,
  onChange,
}: {
  title: string;
  value: number;
  integer: boolean;
  min?: number | undefined;
  max?: number | undefined;
  hint: ReactNode;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));

  // A saved value, or one reloaded from the plugin, is the new baseline.
  useEffect(() => {
    setText(String(value));
  }, [value]);

  const inRange = (parsed: number): boolean =>
    (min === undefined || parsed >= min) && (max === undefined || parsed <= max);

  const commit = (): void => {
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    let clamped = parsed;
    if (min !== undefined) clamped = Math.max(min, clamped);
    if (max !== undefined) clamped = Math.min(max, clamped);
    if (integer) clamped = Math.round(clamped);
    onChange(clamped);
    setText(String(clamped));
  };

  return (
    <label className="field">
      <span>{title}</span>
      <input
        type="number"
        value={text}
        min={min}
        max={max}
        step={integer ? 1 : 'any'}
        onChange={(event) => {
          // The box keeps what was typed, including an empty one, so digits can
          // be deleted; only a finite in-range number is passed on.
          const next = event.target.value;
          setText(next);
          if (next.trim() === '') return;
          const parsed = Number(next);
          if (!Number.isFinite(parsed) || !inRange(parsed)) return;
          onChange(parsed);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
        }}
      />
      {hint}
    </label>
  );
}
