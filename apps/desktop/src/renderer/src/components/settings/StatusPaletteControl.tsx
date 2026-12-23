import type { JSX } from 'react';
import type { StatusColorSlot, StatusPalette, StatusPalettePreset } from '@nest/shared';
import { SettingsGroup } from './SettingsControls';
import './StatusPaletteControl.css';

/** A copy of `palette` with another preset; the overrides stay. */
export function withStatusPreset(
  palette: StatusPalette,
  preset: StatusPalettePreset,
): StatusPalette {
  return { ...palette, preset };
}

/** A copy of `palette` with one slot overridden (lowercase hex) or, for `undefined`, back to the preset. */
export function withStatusColor(
  palette: StatusPalette,
  slot: StatusColorSlot,
  color: string | undefined,
): StatusPalette {
  const colors = { ...palette.colors };
  if (color === undefined) {
    delete colors[slot];
  } else {
    colors[slot] = color.trim().toLowerCase();
  }
  return { ...palette, colors };
}

export interface StatusPaletteControlProps {
  palette: StatusPalette;
  /** What the current preset resolves to, so an untouched slot shows its real colour. */
  resolved: Record<StatusColorSlot, string>;
  onPresetChange: (preset: StatusPalettePreset) => void;
  onColorChange: (slot: StatusColorSlot, color: string | undefined) => void;
}

export const SESSION_STATUS_SLOTS: ReadonlyArray<{ slot: StatusColorSlot; label: string }> = [
  { slot: 'running', label: 'Running' },
  { slot: 'ready', label: 'Ready' },
  { slot: 'waiting', label: 'Waiting' },
  { slot: 'failed', label: 'Failed' },
  { slot: 'idle', label: 'Idle' },
];

export const GIT_LABEL_SLOTS: ReadonlyArray<{ slot: StatusColorSlot; label: string }> = [
  { slot: 'gitAdded', label: 'Added' },
  { slot: 'gitModified', label: 'Modified' },
  { slot: 'gitDeleted', label: 'Deleted' },
  { slot: 'gitConflict', label: 'Conflict' },
  { slot: 'gitRenamed', label: 'Renamed' },
  { slot: 'gitUntracked', label: 'Untracked' },
  { slot: 'gitBehind', label: 'Behind' },
];

export function StatusPaletteControl({
  palette,
  resolved,
  onPresetChange,
  onColorChange,
}: StatusPaletteControlProps): JSX.Element {
  return (
    <SettingsGroup label="Status colours">
      <label className="field">
        <span>Preset</span>
        <select
          className="settings-select"
          aria-label="Status palette"
          value={palette.preset}
          onChange={(event) => onPresetChange(event.target.value as StatusPalettePreset)}
        >
          <option value="accent">Follow accent</option>
          <option value="theme">Theme palette</option>
          <option value="classic">Traffic light</option>
        </select>
        <small className="field-hint">
          Every colour below follows the preset until you override it.
        </small>
      </label>

      <div className="field">
        <span>Sessions</span>
        <div className="status-palette-row" role="group" aria-label="Session status colours">
          {SESSION_STATUS_SLOTS.map(({ slot, label }) => (
            <SlotColor
              key={slot}
              slot={slot}
              label={label}
              palette={palette}
              resolved={resolved}
              onColorChange={onColorChange}
            />
          ))}
        </div>
      </div>

      <div className="field">
        <span>Git labels</span>
        <div className="status-palette-row" role="group" aria-label="Git label colours">
          {GIT_LABEL_SLOTS.map(({ slot, label }) => (
            <SlotColor
              key={slot}
              slot={slot}
              label={label}
              palette={palette}
              resolved={resolved}
              onColorChange={onColorChange}
            />
          ))}
        </div>
      </div>
    </SettingsGroup>
  );
}

function SlotColor({
  slot,
  label,
  palette,
  resolved,
  onColorChange,
}: {
  slot: StatusColorSlot;
  label: string;
  palette: StatusPalette;
  resolved: Record<StatusColorSlot, string>;
  onColorChange: (slot: StatusColorSlot, color: string | undefined) => void;
}): JSX.Element {
  return (
    <span className="status-color">
      <input
        type="color"
        className="status-color-input"
        aria-label={`${label} colour`}
        value={palette.colors[slot] ?? resolved[slot]}
        onChange={(event) => onColorChange(slot, event.target.value)}
      />
      <span className="status-color-label">{label}</span>
      {palette.colors[slot] ? (
        <button
          type="button"
          className="link-btn status-color-reset"
          aria-label={`Reset ${label} colour`}
          onClick={() => onColorChange(slot, undefined)}
        >
          Reset
        </button>
      ) : null}
    </span>
  );
}
