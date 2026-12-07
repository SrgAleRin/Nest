import { DEFAULT_DIFF_APPEARANCE, type DiffAppearance } from '@nest/shared';
import { Button } from '@nest/ui';
import { FontField } from '../FontField';
import { NumberField, SettingsGroup } from './SettingsControls';

export interface DiffSectionProps {
  diffAppearance: DiffAppearance;
  onChange: (patch: Partial<DiffAppearance>) => void;
  onReset: () => void;
}

/** The diff font, its metrics, the change contrast and a live sample. */
export function DiffSection({ diffAppearance, onChange, onReset }: DiffSectionProps) {
  return (
    <>
      <SettingsGroup label="Diff appearance">
        <FontField
          label="Diff font"
          value={diffAppearance.fontFamily}
          defaultValue={DEFAULT_DIFF_APPEARANCE.fontFamily}
          fallback="monospace"
          onChange={(fontFamily) => onChange({ fontFamily })}
        />
        <div className="settings-grid">
          <NumberField
            label="Diff font size"
            value={diffAppearance.fontSize}
            min={9}
            max={28}
            onChange={(fontSize) => onChange({ fontSize })}
          />
          <NumberField
            label="Diff line height"
            value={diffAppearance.lineHeight}
            min={1.2}
            max={2}
            step={0.05}
            onChange={(lineHeight) => onChange({ lineHeight })}
          />
          <label className="field">
            <span>Change contrast</span>
            <select
              value={diffAppearance.contrast}
              onChange={(event) => {
                const contrast = event.target.value === 'subtle' ? 'subtle' : 'strong';
                onChange({ contrast });
              }}
            >
              <option value="strong">Strong</option>
              <option value="subtle">Subtle</option>
            </select>
          </label>
        </div>
      </SettingsGroup>

      <SettingsGroup label="Preview">
        <div className="diff-appearance-preview" role="group" aria-label="Diff preview">
          <div className="diff-line diff-del">
            <span className="diff-num">1</span>
            <span className="diff-sign">-</span>
            <span className="diff-text">const retries = 1;</span>
          </div>
          <div className="diff-line diff-add">
            <span className="diff-num">1</span>
            <span className="diff-sign">+</span>
            <span className="diff-text">const retries = 3;</span>
          </div>
        </div>
        <div>
          <Button type="button" variant="ghost" size="sm" onClick={onReset}>
            Reset diff appearance
          </Button>
        </div>
      </SettingsGroup>
    </>
  );
}
