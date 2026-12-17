import {
  DEFAULT_TERMINAL_PREFERENCES,
  type CustomShell,
  type TerminalColorOverrides,
  type TerminalColorScheme,
  type TerminalPreferences,
  type ThemeTerminalPalette,
} from '@nest/shared';
import { Button } from '@nest/ui';
import { FontField } from '../FontField';
import { NumberField, SettingsGroup } from './SettingsControls';
import { TerminalColorsControl } from './TerminalColorsControl';

export interface TerminalSectionProps {
  terminal: TerminalPreferences;
  shellCommand: string;
  /** User-declared terminals, each one becomes a `shell:<id>` profile. */
  customShells: readonly CustomShell[];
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
  onCustomShellsChange: (next: CustomShell[]) => void;
}

/** The id of a new custom shell: short, stable and never one of the auto profiles. */
function newShellId(shells: readonly CustomShell[]): string {
  const used = new Set(shells.map((shell) => shell.id));
  for (let index = 1; ; index += 1) {
    const id = `custom-${index}`;
    if (!used.has(id)) return id;
  }
}

/** Fonts, geometry, colours, cursor, preview, the shell command and custom shells. */
export function TerminalSection({
  terminal,
  shellCommand,
  customShells,
  previewPalette,
  basePalette,
  schemes,
  onTerminalChange,
  onSelectScheme,
  onOverridesChange,
  onResetScheme,
  onShellCommandChange,
  onCustomShellsChange,
}: TerminalSectionProps) {
  const patchShell = (id: string, patch: Partial<CustomShell>): void => {
    onCustomShellsChange(
      customShells.map((shell) => (shell.id === id ? { ...shell, ...patch } : shell)),
    );
  };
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
            Used by the Terminal profile. Leave empty to auto-detect; on Windows the cmd.exe,
            pwsh and powershell.exe found on PATH also appear as their own terminals. Extra
            arguments for a built-in terminal belong to its row in Harnesses.
          </small>
        </label>
      </SettingsGroup>

      <SettingsGroup label="Custom shells">
        <small className="field-hint">
          Declare as many terminals as you like: every row with a command appears in the start
          pickers next to Terminal, with its own name and arguments.
        </small>
        {customShells.length > 0 ? (
          <div className="settings-list custom-shell-list">
            {customShells.map((shell, index) => (
              <div key={shell.id} className="custom-shell-row">
                <label className="field">
                  <span>Name</span>
                  <input
                    value={shell.label}
                    onChange={(event) => patchShell(shell.id, { label: event.target.value })}
                    placeholder={shell.command || 'My shell'}
                    maxLength={80}
                    spellCheck={false}
                    aria-label={`Custom shell ${index + 1} name`}
                  />
                </label>
                <label className="field">
                  <span>Command</span>
                  <input
                    value={shell.command}
                    onChange={(event) => patchShell(shell.id, { command: event.target.value })}
                    placeholder="cmd.exe, pwsh or a full path"
                    maxLength={2000}
                    spellCheck={false}
                    aria-label={`Custom shell ${index + 1} command`}
                  />
                </label>
                <label className="field">
                  <span>Arguments</span>
                  <input
                    value={shell.args}
                    onChange={(event) => patchShell(shell.id, { args: event.target.value })}
                    placeholder="e.g. -NoLogo"
                    maxLength={2000}
                    spellCheck={false}
                    aria-label={`Custom shell ${index + 1} arguments`}
                  />
                </label>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    onCustomShellsChange(customShells.filter((item) => item.id !== shell.id))
                  }
                >
                  Remove
                </Button>
              </div>
            ))}
          </div>
        ) : null}
        <div className="custom-shell-add">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() =>
              onCustomShellsChange([
                ...customShells,
                { id: newShellId(customShells), label: '', command: '', args: '' },
              ])
            }
          >
            Add shell
          </Button>
        </div>
      </SettingsGroup>
    </>
  );
}
