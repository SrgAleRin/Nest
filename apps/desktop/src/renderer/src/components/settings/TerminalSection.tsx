import {
  DEFAULT_TERMINAL_PREFERENCES,
  type TerminalColorOverrides,
  type TerminalColorScheme,
  type TerminalPreferences,
  type ThemeTerminalPalette,
} from '@nest/shared';
import { FontField } from '../FontField';
import { NumberField, SettingsGroup } from './SettingsControls';
import { TerminalColorsControl } from './TerminalColorsControl';

export interface TerminalSectionProps {
  terminal: TerminalPreferences;
  shellCommand: string;
  /** The palette the preview paints, already resolved from theme and settings. */
  previewPalette: ThemeTerminalPalette;
  /** The scheme palette before `terminal.colorOverrides`; the override rows reset to it. */
  basePalette: ThemeTerminalPalette;
  /** Every colour scheme the picker offers, from `listTerminalColorSchemes`. */
  schemes: readonly TerminalColorScheme[];
  onTerminalChange: <K extends keyof TerminalPreferences>(
    key: K,
    value: TerminalPreferences[K],
  ) => void;
  /** `builtin:*` picks a Nest palette, `id:*` a terminal, catalog or extension scheme. */
  onSelectScheme: (value: string) => void;
  onOverridesChange: (next: TerminalColorOverrides | undefined) => void;
  onResetScheme: () => void;
  onShellCommandChange: (value: string) => void;
}

/** Fonts, geometry, colours, cursor, preview and the plain shell command. */
export function TerminalSection({
  terminal,
  shellCommand,
  previewPalette,
  basePalette,
  schemes,
  onTerminalChange,
  onSelectScheme,
  onOverridesChange,
  onResetScheme,
  onShellCommandChange,
}: TerminalSectionProps) {
  return (
    <>
      <SettingsGroup label="Terminal appearance">
        <FontField
          label="Terminal font"
          value={terminal.fontFamily}
          defaultValue={DEFAULT_TERMINAL_PREFERENCES.fontFamily}
          fallback="monospace"
          onChange={(value) => onTerminalChange('fontFamily', value)}
        />
        <div className="settings-grid">
          <NumberField
            label="Font size"
            value={terminal.fontSize}
            min={8}
            max={32}
            onChange={(value) => onTerminalChange('fontSize', value)}
          />
          <NumberField
            label="Line height"
            value={terminal.lineHeight}
            min={1}
            max={2}
            step={0.05}
            onChange={(value) => onTerminalChange('lineHeight', value)}
          />
          <NumberField
            label="Scrollback"
            value={terminal.scrollback}
            min={1000}
            max={200000}
            step={1000}
            onChange={(value) => onTerminalChange('scrollback', value)}
          />
        </div>
      </SettingsGroup>

      <SettingsGroup label="Colours and cursor">
        <TerminalColorsControl
          terminal={terminal}
          basePalette={basePalette}
          previewPalette={previewPalette}
          schemes={schemes}
          onSelectScheme={onSelectScheme}
          onOverridesChange={onOverridesChange}
          onResetScheme={onResetScheme}
        />
        <div className="terminal-cursor-row">
          <label className="settings-check">
            <input
              type="checkbox"
              checked={Boolean(terminal.linkToUiTheme)}
              onChange={(event) =>
                onTerminalChange('linkToUiTheme', event.target.checked ? true : undefined)
              }
            />
            Match app theme colours
          </label>
          <label className="field terminal-cursor-field">
            <span>Cursor</span>
            <select
              className="settings-select"
              value={terminal.cursorStyle}
              onChange={(event) =>
                onTerminalChange(
                  'cursorStyle',
                  event.target.value as TerminalPreferences['cursorStyle'],
                )
              }
            >
              <option value="block">Block</option>
              <option value="underline">Underline</option>
              <option value="bar">Bar</option>
            </select>
          </label>
          <label className="settings-check">
            <input
              type="checkbox"
              checked={terminal.cursorBlink}
              onChange={(event) => onTerminalChange('cursorBlink', event.target.checked)}
            />
            Blinking cursor
          </label>
        </div>
      </SettingsGroup>

      <SettingsGroup label="Shell">
        <label className="field">
          <span>
            Shell command <em>optional</em>
          </span>
          <input
            value={shellCommand}
            onChange={(event) => onShellCommandChange(event.target.value)}
            placeholder="Auto: pwsh, powershell or the login shell"
            maxLength={2000}
            spellCheck={false}
          />
          <small className="field-hint">
            Used by the Terminal profile. Leave empty to auto-detect. Extra terminal arguments
            belong to the Terminal row in Harnesses.
          </small>
        </label>
      </SettingsGroup>
    </>
  );
}
