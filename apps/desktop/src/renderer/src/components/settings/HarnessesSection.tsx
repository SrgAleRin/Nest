import type { HarnessId, HarnessProfile, NewSessionDefault } from '@nest/shared';
import { SettingRow, SettingsGroup } from './SettingsControls';

export interface HarnessesSectionProps {
  profiles: readonly HarnessProfile[];
  /** Harness ids hidden from the start pickers. */
  disabled: ReadonlySet<string>;
  harnessArgs: Partial<Record<HarnessId, string>>;
  customCommand: string;
  newSessionDefault: NewSessionDefault;
  onToggle: (id: HarnessId, enabled: boolean) => void;
  onArgsChange: (id: HarnessId, value: string) => void;
  onCustomCommandChange: (value: string) => void;
  onNewSessionDefaultChange: (value: NewSessionDefault) => void;
}

/** Every agent and harness setting: new tab default, toggles, args, custom command. */
export function HarnessesSection({
  profiles,
  disabled,
  harnessArgs,
  customCommand,
  newSessionDefault,
  onToggle,
  onArgsChange,
  onCustomCommandChange,
  onNewSessionDefaultChange,
}: HarnessesSectionProps) {
  return (
    <>
      <SettingsGroup
        label="New tab"
        hint="The plus button starts this profile directly. The arrow next to it always opens the full picker. A disabled or missing default opens the picker instead."
      >
        <label className="field">
          <span>Plus button starts</span>
          <select
            className="settings-select"
            value={newSessionDefault}
            onChange={(event) => onNewSessionDefaultChange(event.target.value as NewSessionDefault)}
          >
            <option value="ask">Ask every time</option>
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.label}
                {disabled.has(profile.id) ? ' (disabled)' : profile.available ? '' : ' (not found)'}
              </option>
            ))}
          </select>
          <small className="field-hint">
            Disabling a profile only hides it from the start pickers — sessions that already exist
            keep resuming.
          </small>
        </label>
      </SettingsGroup>

      <SettingsGroup
        label="Built-in harnesses"
        hint="Arguments are added after the profile command and before resume flags. Quotes keep words together."
      >
        <div className="settings-list harness-list">
          {profiles.map((profile) => {
            const enabled = !disabled.has(profile.id);
            return (
              <SettingRow
                key={profile.id}
                control={
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(event) => onToggle(profile.id, event.target.checked)}
                  />
                }
                title={
                  <>
                    {profile.label}
                    <code>{profile.command}</code>
                  </>
                }
                detail={profile.description}
                status={
                  <span className={`settings-avail${profile.available ? ' ok' : ''}`}>
                    {profile.available ? 'found' : 'not found'}
                  </span>
                }
              >
                <input
                  className="harness-args"
                  value={harnessArgs[profile.id] ?? ''}
                  onChange={(event) => onArgsChange(profile.id, event.target.value)}
                  placeholder="Extra launch arguments, e.g. --model opus"
                  maxLength={2000}
                  spellCheck={false}
                  aria-label={`${profile.label} launch arguments`}
                />
              </SettingRow>
            );
          })}
        </div>
      </SettingsGroup>

      <SettingsGroup label="Custom command">
        <label className="field">
          <span>
            Command <em>optional</em>
          </span>
          <input
            value={customCommand}
            onChange={(event) => onCustomCommandChange(event.target.value)}
            placeholder="my-agent or C:\Tools\my-agent.cmd"
            maxLength={2000}
            spellCheck={false}
          />
          <small className="field-hint">
            An executable on PATH or a full path. It starts in the task workspace and has no resume
            support. Clear the field to hide it.
          </small>
        </label>
        <label className="field">
          <span>Launch arguments</span>
          <input
            value={harnessArgs.custom ?? ''}
            onChange={(event) => onArgsChange('custom', event.target.value)}
            placeholder="Extra launch arguments"
            maxLength={2000}
            spellCheck={false}
          />
        </label>
      </SettingsGroup>
    </>
  );
}
