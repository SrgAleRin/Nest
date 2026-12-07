import { useEffect, useState, type ReactNode } from 'react';

/**
 * A labelled group of related settings: the card every category paints. The
 * `settings-section` class is kept so existing selectors (and the Custom
 * command block) keep working.
 */
export function SettingsGroup({
  label,
  hint,
  children,
}: {
  label?: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="settings-section">
      {label ? <span className="section-label">{label}</span> : null}
      {children}
      {hint ? <small className="field-hint">{hint}</small> : null}
    </section>
  );
}

/**
 * One row of a settings list: an optional control, a title with a detail line,
 * optional trailing status, and content under the row (launch arguments, for
 * example). The checkbox form of the row is a `<label>`, so the whole row
 * toggles it.
 */
export function SettingRow({
  control,
  title,
  detail,
  status,
  children,
}: {
  control?: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  status?: ReactNode;
  children?: ReactNode;
}) {
  const row = (
    <>
      {control}
      <span className="settings-row-main">
        <span className="settings-row-title">{title}</span>
        {detail ? <span className="settings-row-sub">{detail}</span> : null}
      </span>
      {status}
    </>
  );

  return (
    <div className="settings-harness">
      {control !== undefined ? (
        <label className="settings-row">{row}</label>
      ) : (
        <div className="settings-row">{row}</div>
      )}
      {children}
    </div>
  );
}

/**
 * A number box that keeps its own text while the user types: a finite in-range
 * value applies immediately (so previews follow the field), and blur or Enter
 * commits a clamped value.
 */
export function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));

  useEffect(() => {
    setText(String(value));
  }, [value]);

  const commit = (): void => {
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    const clamped = Math.min(max, Math.max(min, parsed));
    onChange(clamped);
    setText(String(clamped));
  };

  return (
    <label className="field">
      <span>{label}</span>
      <input
        type="number"
        value={text}
        min={min}
        max={max}
        step={step}
        onChange={(event) => {
          // A valid in-range value applies immediately so the terminal preview
          // follows the field; clamping still happens on blur and Enter.
          const next = event.target.value;
          setText(next);
          if (next.trim() === '') return;
          const parsed = Number(next);
          if (Number.isFinite(parsed) && parsed >= min && parsed <= max) onChange(parsed);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
        }}
      />
    </label>
  );
}
