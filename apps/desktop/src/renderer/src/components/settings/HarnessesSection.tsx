import { harnessEnvIssues } from '@nest/shared';
import type { HarnessId, HarnessProfile, NewSessionDefault } from '@nest/shared';
import { SettingRow, SettingsGroup } from './SettingsControls';

/** Warns about environment lines the save would silently drop. */
function EnvWarning({ id, issues }: { id: string; issues: string[] }) {
  if (issues.length === 0) return null;
  return (
    <small id={id} className="field-hint harness-env-warning" role="status">
      Dropped on save: {issues.join(', ')} — expected KEY=value
    </small>
  );
}

export interface HarnessesSectionProps {
  profiles: readonly HarnessProfile[];
  /** Harness ids hidden from the start pickers. */
  disabled: ReadonlySet<string>;
  harnessArgs: Partial<Record<HarnessId, string>>;
  harnessEnv: Partial<Record<HarnessId, string>>;
  customCommand: string;
  newSessionDefault: NewSessionDefault;
  onToggle: (id: HarnessId, enabled: boolean) => void;
  onArgsChange: (id: HarnessId, value: string) => void;
  onEnvChange: (id: HarnessId, value: string) => void;
  onCustomCommandChange: (value: string) => void;
  onNewSessionDefaultChange: (value: NewSessionDefault) => void;
}

/** Every agent and harness setting: new tab default, toggles, args, custom command. */
export function HarnessesSection({
  profiles,
  disabled,
  harnessArgs,
  harnessEnv,
  customCommand,
  newSessionDefault,
  onToggle,
  onArgsChange,
  onEnvChange,
  onCustomCommandChange,
  onNewSessionDefaultChange,
}: HarnessesSectionProps) {
  const customEnv = harnessEnv.custom ?? '';
  const customIssues = harnessEnvIssues(customEnv);
  const customWarningId = 'harness-env-warning-custom';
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
        hint={`Arguments are added after the profile command and before resume flags. Quotes keep words together. Environment lines are KEY=value, one per line, quotes kept as written; KEY= removes the variable for that harness only, and KEY="" (or KEY='') sets it to an empty string. COLORTERM, PYTHONUTF8 and PYTHONIOENCODING are defaults filled before these lines, so a line can override or remove them. TERM, NEST, NEST_TASK_ID, NEST_SESSION_ID, NEST_HARNESS and, on Windows, NEST_LAUNCH are written after these lines and still win. ELECTRON_RUN_AS_NODE is always removed; for pi, PI_PROGRAM_STATUS is written after the lines only as a default, so a line can set it but KEY= cannot remove it.`}
      >
        <div className="settings-list harness-list">
          {profiles.map((profile) => {
            const enabled = !disabled.has(profile.id);
            const env = harnessEnv[profile.id] ?? '';
            const issues = harnessEnvIssues(env);
            const warningId = `harness-env-warning-${profile.id}`;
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
                <textarea
                  className="harness-env"
                  value={env}
                  onChange={(event) => onEnvChange(profile.id, event.target.value)}
                  placeholder={'KEY=value per line; KEY= removes it, KEY="" sets it empty'}
                  rows={2}
                  maxLength={4000}
                  spellCheck={false}
                  aria-label={`${profile.label} environment`}
                  aria-describedby={issues.length > 0 ? warningId : undefined}
                  aria-invalid={issues.length > 0 ? true : undefined}
                />
                <EnvWarning id={warningId} issues={issues} />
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
        <label className="field">
          <span>Environment</span>
          <textarea
            value={customEnv}
            onChange={(event) => onEnvChange('custom', event.target.value)}
            placeholder={'KEY=value per line; KEY= removes it, KEY="" sets it empty'}
            rows={2}
            maxLength={4000}
            spellCheck={false}
            aria-describedby={customIssues.length > 0 ? customWarningId : undefined}
            aria-invalid={customIssues.length > 0 ? true : undefined}
          />
        </label>
        <EnvWarning id={customWarningId} issues={customIssues} />
      </SettingsGroup>
    </>
  );
}
