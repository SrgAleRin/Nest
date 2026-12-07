import { DEFAULT_UI_ACCENT, UI_ACCENT_PRESETS, type ThemeOption, type UiTheme } from '@nest/shared';
import { FontField } from '../FontField';
import { SettingsGroup } from './SettingsControls';

const UI_THEMES: ReadonlyArray<{ value: UiTheme; label: string }> = [
  { value: 'dark', label: 'Dark' },
  { value: 'dim', label: 'Dim' },
  { value: 'light', label: 'Light' },
];

export function themeLabel(theme: UiTheme): string {
  return UI_THEMES.find((option) => option.value === theme)?.label ?? theme;
}

export interface AppearanceSectionProps {
  uiTheme: UiTheme;
  uiThemeId: string | null;
  themeOptions: readonly ThemeOption[];
  uiDensity: number;
  uiFontFamily: string;
  uiAccent: string;
  onSelectBaseTheme: (theme: UiTheme) => void;
  onSelectThemePack: (id: string) => void;
  onDensityChange: (value: number) => void;
  onFontFamilyChange: (value: string) => void;
  onAccentChange: (value: string) => void;
}

/** Theme, theme pack, density, UI font and accent: the whole window look. */
export function AppearanceSection({
  uiTheme,
  uiThemeId,
  themeOptions,
  uiDensity,
  uiFontFamily,
  uiAccent,
  onSelectBaseTheme,
  onSelectThemePack,
  onDensityChange,
  onFontFamilyChange,
  onAccentChange,
}: AppearanceSectionProps) {
  return (
    <SettingsGroup label="Window appearance">
      <div className="field">
        <span>Theme</span>
        <div className="theme-segmented" role="group" aria-label="UI theme">
          {UI_THEMES.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`theme-seg${uiTheme === option.value && !uiThemeId ? ' active' : ''}`}
              aria-pressed={uiTheme === option.value && !uiThemeId}
              onClick={() => onSelectBaseTheme(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <small className="field-hint">
          Paints the whole window. The terminal keeps its own colours, set in Terminal.
        </small>
      </div>

      <label className="field">
        <span>Theme pack</span>
        <select
          className="settings-select"
          aria-label="Theme pack"
          value={uiThemeId ?? ''}
          onChange={(event) => onSelectThemePack(event.target.value)}
        >
          <option value="">Base scheme ({themeLabel(uiTheme)})</option>
          {themeOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {option.title}
              {option.source === 'extension' ? ' (extension)' : ''}
            </option>
          ))}
        </select>
        <small className="field-hint">
          Layers a catalog or installed theme over the base scheme. Disabling or removing the
          extension that ships it falls back to the scheme.
        </small>
      </label>

      <div className="field">
        <span>UI density</span>
        <div className="density-row">
          <span className="density-edge">Compact</span>
          <input
            type="range"
            className="density-slider"
            min={0.85}
            max={1.2}
            step={0.05}
            value={uiDensity}
            aria-label="UI density"
            onChange={(event) => onDensityChange(Number(event.target.value))}
          />
          <span className="density-edge">Comfortable</span>
          <span className="density-value">{Math.round(uiDensity * 100)}%</span>
        </div>
        <small className="field-hint">
          Scales text, rows and both chrome bars together. 100% is the default.
        </small>
      </div>

      <FontField
        label="UI font"
        value={uiFontFamily}
        defaultValue=""
        fallback="sans-serif"
        onChange={onFontFamilyChange}
      />

      <div className="field">
        <span>Accent colour</span>
        <div className="accent-row">
          <div className="accent-swatches" role="group" aria-label="Accent colour">
            {UI_ACCENT_PRESETS.map((preset) => {
              const active = uiAccent.toLowerCase() === preset.value;
              return (
                <button
                  key={preset.value}
                  type="button"
                  className={`accent-swatch${active ? ' active' : ''}`}
                  style={{ background: preset.value }}
                  aria-pressed={active}
                  aria-label={`${preset.label} accent`}
                  title={preset.label}
                  onClick={() => onAccentChange(preset.value)}
                />
              );
            })}
          </div>
          {uiAccent.toLowerCase() !== DEFAULT_UI_ACCENT.toLowerCase() ? (
            <button
              type="button"
              className="link-btn accent-reset"
              onClick={() => onAccentChange(DEFAULT_UI_ACCENT)}
            >
              Use theme accent
            </button>
          ) : null}
        </div>
        <small className="field-hint">
          Used by selections, focus rings and the selected row marker.
        </small>
      </div>
    </SettingsGroup>
  );
}
