import {
  DEFAULT_TERMINAL_PREFERENCES,
  normalizeTerminalFontFamily,
  type TerminalPreferences,
  type ThemeTerminalPalette,
} from '@nest/shared';
import { FontField } from '../FontField';
import { NumberField, SettingsGroup } from './SettingsControls';

export interface TerminalSectionProps {
  terminal: TerminalPreferences;
  shellCommand: string;
  /** The palette the preview paints, already resolved from theme and settings. */
  previewPalette: ThemeTerminalPalette;
  /** Catalog and extension themes that carry a terminal palette. */
  themeChoices: readonly { id: string; title: string }[];
  onTerminalChange: <K extends keyof TerminalPreferences>(
    key: K,
    value: TerminalPreferences[K],
  ) => void;
  /** `builtin:*` picks a Nest palette, `id:*` a catalog or extension theme. */
  onSelectTerminalTheme: (value: string) => void;
  onShellCommandChange: (value: string) => void;
}

/** Fonts, geometry, colours, cursor, preview and the plain shell command. */
export function TerminalSection({
  terminal,
  shellCommand,
  previewPalette,
  themeChoices,
  onTerminalChange,
  onSelectTerminalTheme,
  onShellCommandChange,
}: TerminalSectionProps) {
  const terminalThemeValue = terminal.themeId
    ? `id:${terminal.themeId}`
    : `builtin:${terminal.theme}`;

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
        <div className="settings-grid">
          <label className="field">
            <span>Colours</span>
            <select
              className="settings-select"
              value={terminalThemeValue}
              disabled={Boolean(terminal.linkToUiTheme)}
              onChange={(event) => onSelectTerminalTheme(event.target.value)}
            >
              <option value="builtin:nest">Nest dark</option>
              <option value="builtin:solarized">Solarized dark</option>
              <option value="builtin:paper">Paper light</option>
              <optgroup label="Themes">
                {themeChoices.map((choice) => (
                  <option key={choice.id} value={`id:${choice.id}`}>
                    {choice.title}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
          <label className="field">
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
          <div className="field">
            <span>Preview</span>
            <div
              className="terminal-preview"
              style={{
                background: previewPalette.background,
                color: previewPalette.foreground,
                fontFamily: normalizeTerminalFontFamily(terminal.fontFamily),
              }}
              aria-hidden="true"
            >
              <span className="terminal-preview-text">$ nest</span>
              <span
                className="terminal-preview-cursor"
                style={{ background: previewPalette.cursor }}
              />
            </div>
          </div>
        </div>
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
        <label className="settings-check">
          <input
            type="checkbox"
            checked={terminal.cursorBlink}
            onChange={(event) => onTerminalChange('cursorBlink', event.target.checked)}
          />
          Blinking cursor
        </label>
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
