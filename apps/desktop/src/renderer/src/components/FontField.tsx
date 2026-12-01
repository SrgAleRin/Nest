import { useState } from 'react';
import { Button } from '@nest/ui';

interface FontFieldProps {
  label: string;
  value: string;
  defaultValue: string;
  fallback: 'monospace' | 'sans-serif';
  onChange: (value: string) => void;
}

type FontAccessWindow = Window & {
  queryLocalFonts?: () => Promise<Array<{ family: string }>>;
};

const CUSTOM = 'custom';

function systemStack(family: string, fallback: FontFieldProps['fallback']): string {
  return `${JSON.stringify(family)}, ${fallback}`;
}

function systemFamily(value: string, fallback: FontFieldProps['fallback']): string | null {
  const suffix = `, ${fallback}`;
  if (!value.startsWith('"') || !value.endsWith(suffix)) return null;
  try {
    const family: unknown = JSON.parse(value.slice(0, -suffix.length));
    return typeof family === 'string' ? family : null;
  } catch {
    return null;
  }
}

export function FontField({ label, value, defaultValue, fallback, onChange }: FontFieldProps) {
  const [families, setFamilies] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const selectedFamily = systemFamily(value, fallback);
  const selected = editing ? CUSTOM : value === defaultValue ? '' : selectedFamily ? value : CUSTOM;
  const options =
    selectedFamily && !families.includes(selectedFamily) ? [selectedFamily, ...families] : families;

  async function loadFonts(): Promise<void> {
    const browser = window as FontAccessWindow;
    if (!browser.queryLocalFonts) {
      setError('Installed fonts are unavailable.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const fonts = await browser.queryLocalFonts();
      const names = [...new Set(fonts.map(({ family }) => family))]
        .filter((family) => family && systemStack(family, fallback).length <= 300)
        .sort((a, b) => a.localeCompare(b));
      setFamilies(names);
      if (!names.length) setError('No installed fonts found.');
    } catch {
      setError('Could not read installed fonts.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <label className="field">
        <span>{label}</span>
        <select
          value={selected}
          onChange={(event) => {
            const next = event.target.value;
            setEditing(next === CUSTOM);
            if (next !== CUSTOM) onChange(next || defaultValue);
            else if (value === defaultValue) onChange('');
          }}
        >
          <option value="">Automatic</option>
          {options.map((family) => (
            <option key={family} value={systemStack(family, fallback)}>
              {family}
            </option>
          ))}
          <option value={CUSTOM}>Custom</option>
        </select>
      </label>
      {families.length === 0 ? (
        <div className="field">
          <div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Load installed fonts for ${label.toLowerCase()}`}
              disabled={loading}
              onClick={() => void loadFonts()}
            >
              {loading ? 'Loading fonts' : 'Load installed fonts'}
            </Button>
          </div>
          {error ? <small role="status">{error}</small> : null}
        </div>
      ) : null}
      {selected === CUSTOM ? (
        <label className="field">
          <span>Custom {label.toLowerCase()} stack</span>
          <input
            value={value}
            onChange={(event) => onChange(event.target.value)}
            maxLength={300}
            spellCheck={false}
          />
        </label>
      ) : null}
    </>
  );
}
