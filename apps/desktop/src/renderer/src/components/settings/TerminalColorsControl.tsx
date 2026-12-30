import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_TERMINAL_PREFERENCES,
  isSafeColor,
  normalizeTerminalFontFamily,
  TERMINAL_ANSI_COLOR_KEYS,
  type TerminalColorOverrides,
  type TerminalColorScheme,
  type TerminalPreferences,
  type ThemeTerminalPalette,
} from '@nest/shared';
import './TerminalColorsControl.css';

/** The four colours a user may override on top of the selected scheme. */
type OverrideKey = keyof TerminalColorOverrides;

const HEX3 = /^[0-9a-f]{3}$/i;
const HEX6 = /^[0-9a-f]{6}$/i;
const HEX8 = /^[0-9a-f]{8}$/i;
const FUNCTIONAL_COLOR = /^rgba?\(([^()]*)\)$/i;

/** Space between the popover and the window edge, so its shadow is never clipped. */
const POPOVER_MARGIN = 8;
/** Space between the trigger and the popover. */
const POPOVER_GAP = 4;
/** The popover narrows to the window, never wider than this. */
const POPOVER_WIDTH = 320;
/** The list scrolls past this height. */
const POPOVER_MAX_HEIGHT = 280;
/** Below this the list is still usable, so the popover stops shrinking. */
const POPOVER_MIN_HEIGHT = 120;

interface PopoverAnchor {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface PopoverPlacement {
  left: number;
  /** Distance from the top of the window; the popover is fixed, not in flow. */
  top: number;
  maxHeight: number;
  /** `above` when it had to flip because the trigger sat near the bottom. */
  side: 'below' | 'above';
}

/**
 * Where the scheme popover goes: under the trigger, flipped above when the
 * dialog has no room left, and always inside the window. The popover is
 * portalled, so the scrolling settings pane can never clip it.
 */
export function placeSchemePopover(
  anchor: PopoverAnchor,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): PopoverPlacement {
  const roomBelow = viewport.height - anchor.bottom - POPOVER_GAP - POPOVER_MARGIN;
  const roomAbove = anchor.top - POPOVER_GAP - POPOVER_MARGIN;
  const preferredHeight = Math.min(size.height, POPOVER_MAX_HEIGHT);
  const side = preferredHeight <= roomBelow || roomBelow >= roomAbove ? 'below' : 'above';
  const room = side === 'below' ? roomBelow : roomAbove;
  const maxHeight = Math.min(POPOVER_MAX_HEIGHT, Math.max(POPOVER_MIN_HEIGHT, room));
  const width = Math.min(size.width, Math.max(120, viewport.width - POPOVER_MARGIN * 2));
  const maxWidth = Math.max(POPOVER_MARGIN, viewport.width - width - POPOVER_MARGIN);
  const height = Math.min(size.height, maxHeight);
  const rawTop = side === 'below' ? anchor.bottom + POPOVER_GAP : anchor.top - POPOVER_GAP - height;
  return {
    left: Math.min(Math.max(POPOVER_MARGIN, anchor.right - width), maxWidth),
    top: Math.min(
      Math.max(POPOVER_MARGIN, rawTop),
      Math.max(POPOVER_MARGIN, viewport.height - height - POPOVER_MARGIN),
    ),
    maxHeight,
    side,
  };
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Splits `rgb(1, 2, 3)` / `rgba(1, 2, 3, 0.5)` into its raw components. */
function parseFunctionalArgs(color: string): string[] | null {
  const match = FUNCTIONAL_COLOR.exec(color);
  const args = match?.[1];
  if (!args) return null;
  const parts = args.split(/[\s,/]+/).filter((part) => part.length > 0);
  if (parts.length < 3 || parts.length > 4) return null;
  return parts;
}

/** A component in absolute units or as a percentage of `max`. */
function parseChannel(raw: string, max: number): number | null {
  const percent = raw.endsWith('%');
  const value = Number.parseFloat(percent ? raw.slice(0, -1) : raw);
  if (!Number.isFinite(value)) return null;
  return percent ? (value / 100) * max : value;
}

function parseRgb(color: string): Rgb | null {
  const parts = parseFunctionalArgs(color);
  if (!parts) return null;
  const [r, g, b] = parts;
  if (r === undefined || g === undefined || b === undefined) return null;
  const red = parseChannel(r, 255);
  const green = parseChannel(g, 255);
  const blue = parseChannel(b, 255);
  if (red === null || green === null || blue === null) return null;
  return {
    r: clamp(Math.round(red), 0, 255),
    g: clamp(Math.round(green), 0, 255),
    b: clamp(Math.round(blue), 0, 255),
  };
}

function toHexChannel(value: number): string {
  return clamp(Math.round(value), 0, 255).toString(16).padStart(2, '0');
}

/**
 * A `#rrggbb` value a native `<input type="color">` accepts, made from the hex
 * or `rgb()`/`rgba()` string the palette carries. Anything else falls back, so
 * the swatch always shows a real colour.
 */
export function toHexForColorInput(color: string | undefined, fallback: string): string {
  const fallbackHex = normalizeHex(fallback) ?? '#000000';
  if (!color) return fallbackHex;
  const value = color.trim();
  if (!value) return fallbackHex;
  if (value.startsWith('#')) return normalizeHex(value) ?? fallbackHex;
  const rgb = parseRgb(value);
  if (!rgb) return fallbackHex;
  return `#${toHexChannel(rgb.r)}${toHexChannel(rgb.g)}${toHexChannel(rgb.b)}`;
}

/** `#rgb`, `#rrggbb` and `#rrggbbaa` as a lowercase six digit hex. */
function normalizeHex(color: string): string | null {
  if (!color.startsWith('#')) return null;
  const hex = color.slice(1);
  if (HEX3.test(hex)) {
    const [r, g, b] = hex;
    if (r === undefined || g === undefined || b === undefined) return null;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  if (HEX6.test(hex)) return `#${hex.toLowerCase()}`;
  if (HEX8.test(hex)) return `#${hex.slice(0, 6).toLowerCase()}`;
  return null;
}

/** The alpha a colour carries: `#rrggbbaa` or the fourth `rgba()` argument. */
export function parseColorAlpha(color: string | undefined): number {
  if (!color) return 1;
  const value = color.trim();
  if (!value) return 1;
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    if (!HEX8.test(hex)) return 1;
    const alpha = Number.parseInt(hex.slice(6, 8), 16);
    return Number.isFinite(alpha) ? clamp(alpha / 255, 0, 1) : 1;
  }
  const parts = parseFunctionalArgs(value);
  const raw = parts?.length === 4 ? parts[3] : undefined;
  if (raw === undefined) return 1;
  const alpha = parseChannel(raw, 1);
  return alpha === null ? 1 : clamp(alpha, 0, 1);
}

/**
 * A translucent version of `hex6`. An opaque alpha stays a plain hex, because
 * `#7aa2f7` reads better in the settings text box than `rgba(122, 162, 247, 1)`.
 */
export function withAlpha(hex6: string, alpha: number): string {
  const hex = normalizeHex(hex6) ?? '#000000';
  const next = clamp(alpha, 0, 1);
  if (next >= 0.99) return hex;
  const rgb = {
    r: Number.parseInt(hex.slice(1, 3), 16),
    g: Number.parseInt(hex.slice(3, 5), 16),
    b: Number.parseInt(hex.slice(5, 7), 16),
  };
  const rounded = Math.round(next * 100) / 100;
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${rounded})`;
}

/** True when at least one of the four overrides carries a colour. */
export function hasAnyColorOverride(overrides: TerminalColorOverrides | undefined): boolean {
  if (!overrides) return false;
  return Object.values(overrides).some(
    (value) => typeof value === 'string' && value.trim().length > 0,
  );
}

/**
 * Sets or clears one override and drops the entries that became empty, so the
 * stored override set disappears as soon as the user resets the last colour.
 */
export function cleanOverridePatch(
  current: TerminalColorOverrides | undefined,
  key: OverrideKey,
  value: string | undefined,
): TerminalColorOverrides | undefined {
  const next: TerminalColorOverrides = { ...(current ?? {}) };
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed) next[key] = trimmed;
  else delete next[key];
  return hasAnyColorOverride(next) ? next : undefined;
}

interface OverrideRowMeta {
  key: OverrideKey;
  label: string;
  description: string;
  valueLabel: string;
  pickerLabel: string;
}

/** The four rows of the expandable panel, in Windows Terminal order. */
const OVERRIDE_ROWS: readonly OverrideRowMeta[] = [
  {
    key: 'foreground',
    label: 'Foreground',
    description: 'Overrides the foreground colour from the colour scheme.',
    valueLabel: 'Foreground colour value',
    pickerLabel: 'Foreground colour picker',
  },
  {
    key: 'background',
    label: 'Background',
    description: 'Overrides the background colour from the colour scheme.',
    valueLabel: 'Background colour value',
    pickerLabel: 'Background colour picker',
  },
  {
    key: 'selectionBackground',
    label: 'Selection background',
    description: 'Overrides the selection background colour from the colour scheme.',
    valueLabel: 'Selection background colour value',
    pickerLabel: 'Selection background colour picker',
  },
  {
    key: 'cursor',
    label: 'Cursor colour',
    description: 'Overrides the cursor colour from the colour scheme.',
    valueLabel: 'Cursor colour value',
    pickerLabel: 'Cursor colour picker',
  },
];

export interface TerminalColorsControlProps {
  terminal: TerminalPreferences;
  /** Base palette BEFORE `terminal.colorOverrides` (used as reset fallback values in override rows). */
  basePalette: ThemeTerminalPalette;
  /** Final resolved palette AFTER `terminal.colorOverrides` (used by the live preview). */
  previewPalette: ThemeTerminalPalette;
  /** Full list from `listTerminalColorSchemes(activeThemes)`. */
  schemes: readonly TerminalColorScheme[];
  onSelectScheme: (value: string) => void;
  onOverridesChange: (next: TerminalColorOverrides | undefined) => void;
  onResetScheme: () => void;
}

/**
 * Windows Terminal style colour control: a live multi-line preview on top, a
 * scheme card with the 2x8 ANSI swatches and a custom dropdown, and an
 * expandable panel with the four colour overrides.
 */
export function TerminalColorsControl({
  terminal,
  basePalette,
  previewPalette,
  schemes,
  onSelectScheme,
  onOverridesChange,
  onResetScheme,
}: TerminalColorsControlProps) {
  const overrides = terminal.colorOverrides;
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(() => hasAnyColorOverride(overrides));
  const [activeIndex, setActiveIndex] = useState(0);
  const [drafts, setDrafts] = useState<Partial<Record<OverrideKey, string>>>({});
  const [placement, setPlacement] = useState<PopoverPlacement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  /** Once the user touches the chevron, arriving overrides stop expanding it. */
  const userToggledRef = useRef(false);

  const selectionValue = terminal.themeId ? `id:${terminal.themeId}` : `builtin:${terminal.theme}`;
  const selectedIndex = schemes.findIndex((scheme) => scheme.value === selectionValue);
  const selectedScheme = selectedIndex >= 0 ? schemes[selectedIndex] : undefined;
  const currentTitle = terminal.linkToUiTheme
    ? 'Matched to app theme'
    : (selectedScheme?.title ?? schemes[0]?.title ?? 'Color scheme');
  const triggerPalette = selectedScheme?.palette ?? previewPalette;
  const resetSchemeVisible =
    !terminal.linkToUiTheme &&
    (terminal.themeId != null || terminal.theme !== DEFAULT_TERMINAL_PREFERENCES.theme);

  const cursorColor = previewPalette.cursor ?? previewPalette.foreground;
  const previewFontSize = Math.min(15, Math.max(11, terminal.fontSize));

  /** The scheme colour a row falls back to when its override is empty. */
  const baseColorFor = useCallback(
    (key: OverrideKey): string => {
      if (key === 'cursor') return basePalette.cursor ?? basePalette.foreground;
      if (key === 'selectionBackground') {
        // Selection has to stay visible: its own colour, then the scheme accent.
        return basePalette.selectionBackground ?? basePalette.blue ?? basePalette.foreground;
      }
      return basePalette[key];
    },
    [basePalette],
  );

  const closePopover = useCallback((): void => setOpen(false), []);

  const openPopover = (): void => {
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
    setOpen(true);
  };

  const selectScheme = (value: string): void => {
    onSelectScheme(value);
    closePopover();
    // The option unmounts with the popover: the trigger keeps the focus.
    triggerRef.current?.focus();
  };

  /** Places the portalled popover under the trigger, or above it near the bottom. */
  const updatePlacement = useCallback((): void => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const anchor = trigger.getBoundingClientRect();
    const node = popoverRef.current;
    const width = node?.getBoundingClientRect().width;
    const height = node?.getBoundingClientRect().height;
    const next = placeSchemePopover(
      { left: anchor.left, right: anchor.right, top: anchor.top, bottom: anchor.bottom },
      {
        width: width ?? Math.min(POPOVER_WIDTH, window.innerWidth - POPOVER_MARGIN * 2),
        height: height ?? POPOVER_MAX_HEIGHT,
      },
      { width: window.innerWidth, height: window.innerHeight },
    );
    // Scrolling the list inside the popover, or the pane while the trigger stays
    // put, must not re-render the whole scheme list: only a moved trigger does.
    setPlacement((current) =>
      current &&
      current.left === next.left &&
      current.top === next.top &&
      current.maxHeight === next.maxHeight &&
      current.side === next.side
        ? current
        : next,
    );
  }, []);

  // Layout effect: the popover is measured before the browser paints, so the
  // flip and the clamping never flicker.
  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null);
      return;
    }
    updatePlacement();
  }, [open, updatePlacement]);

  // A scrolling settings pane moves the trigger: keep the portal attached to it.
  // The follow-up is coalesced into one animation frame: scroll events can fire
  // several times per frame, and each one would otherwise measure the DOM.
  useEffect(() => {
    if (!open) return;
    let frame = 0;
    const onMove = (): void => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        updatePlacement();
      });
    };
    window.addEventListener('resize', onMove);
    document.addEventListener('scroll', onMove, true);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      window.removeEventListener('resize', onMove);
      document.removeEventListener('scroll', onMove, true);
    };
  }, [open, updatePlacement]);

  // Escape belongs to the popover while it is open. Capture phase and
  // `stopPropagation` keep the dialog's window listener from closing the whole
  // window, even when the popover itself never got the focus.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open]);

  // Overrides arrive with the loaded settings, long after the first mount, so
  // the panel opens itself until the user decides otherwise.
  useEffect(() => {
    if (userToggledRef.current) return;
    if (hasAnyColorOverride(overrides)) setExpanded(true);
  }, [overrides]);

  // The selected scheme may sit far down the list: reveal it when the list opens.
  useEffect(() => {
    if (!open) return;
    const selected = popoverRef.current?.querySelector<HTMLElement>(
      '.terminal-scheme-option.is-selected',
    );
    selected?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (rootRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const onSchemeKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        openPopover();
        return;
      }
      if (schemes.length === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((current) => {
        const start = current < 0 ? 0 : current;
        return (start + step + schemes.length) % schemes.length;
      });
      return;
    }
    if (event.key === 'Enter' && open) {
      const scheme = schemes[activeIndex];
      if (!scheme) return;
      event.preventDefault();
      selectScheme(scheme.value);
    }
  };

  const commitOverride = (key: OverrideKey, value: string | undefined): void => {
    onOverridesChange(cleanOverridePatch(overrides, key, value));
  };

  /** A picker, slider or reset replaces the text, so a stale draft must go. */
  const clearDraft = useCallback((key: OverrideKey): void => {
    setDrafts((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);

  const onOverrideTyped = (key: OverrideKey, next: string): void => {
    setDrafts((current) => ({ ...current, [key]: next }));
    const trimmed = next.trim();
    // Commit every valid colour so the preview follows the field as it is typed.
    if (!trimmed) commitOverride(key, undefined);
    else if (isSafeColor(trimmed)) commitOverride(key, trimmed);
  };

  const onOverrideBlur = (key: OverrideKey): void => clearDraft(key);

  const onOverrideReset = (key: OverrideKey): void => {
    clearDraft(key);
    commitOverride(key, undefined);
  };

  const onPickerChange = (key: OverrideKey, hex: string): void => {
    clearDraft(key);
    if (key === 'selectionBackground') {
      commitOverride(key, withAlpha(hex, parseColorAlpha(overrides?.[key] ?? baseColorFor(key))));
      return;
    }
    commitOverride(key, hex);
  };

  const onSelectionAlphaChange = (alpha: number): void => {
    const hex = toHexForColorInput(
      overrides?.selectionBackground ?? baseColorFor('selectionBackground'),
      basePalette.blue ?? basePalette.foreground,
    );
    clearDraft('selectionBackground');
    commitOverride('selectionBackground', withAlpha(hex, alpha));
  };

  const selectionAlpha = parseColorAlpha(
    overrides?.selectionBackground ?? basePalette.selectionBackground,
  );

  const schemePopover = open && typeof document !== 'undefined';

  return (
    <div className="terminal-colors" ref={rootRef}>
      <div
        className="terminal-preview terminal-preview-rich"
        data-testid="terminal-color-preview"
        aria-hidden="true"
        style={{
          background: previewPalette.background,
          color: previewPalette.foreground,
          fontFamily: normalizeTerminalFontFamily(terminal.fontFamily),
          fontSize: `${previewFontSize}px`,
          lineHeight: terminal.lineHeight,
        }}
      >
        <div className="terminal-preview-line">Nest Terminal</div>
        <div className="terminal-preview-line">
          <span
            className="terminal-preview-pill"
            style={{ background: previewPalette.blue, color: previewPalette.background }}
          >
            ~/nest
          </span>
          <span style={{ color: previewPalette.yellow }}>git diff -w</span>
          <span>src/terminal</span>
        </div>
        <div className="terminal-preview-line">
          <span style={{ color: previewPalette.cyan }}>@@ -1 +1 @@</span>
          <span style={{ color: previewPalette.red }}>- old terminal</span>
          <span style={{ color: previewPalette.green }}>+ Nest terminal!</span>
        </div>
        <div className="terminal-preview-line">
          <span
            className="terminal-preview-selection"
            style={{ background: previewPalette.selectionBackground }}
          >
            Selected text
          </span>
          <span>stays readable with its own colour.</span>
        </div>
        <div className="terminal-preview-line">
          <span style={{ color: previewPalette.green }}>$</span>
          <span>nest</span>
          <span
            className={`terminal-preview-cursor is-${terminal.cursorStyle}${
              terminal.cursorBlink ? ' is-blinking' : ''
            }`}
            style={{ background: cursorColor }}
          />
        </div>
      </div>

      <div className="terminal-scheme-card">
        <div className="terminal-scheme-head">
          <div className="terminal-scheme-head-main">
            <span className="terminal-scheme-title">
              Color scheme
              {resetSchemeVisible ? (
                <button type="button" className="terminal-scheme-reset" onClick={onResetScheme}>
                  <span aria-hidden="true">↺</span> Reset
                </button>
              ) : null}
            </span>
            <small className="field-hint">
              Expand to override foreground, background, selection and cursor.
            </small>
          </div>

          <div className="terminal-scheme-actions">
            <button
              type="button"
              ref={triggerRef}
              role="combobox"
              className="terminal-scheme-trigger"
              aria-haspopup="listbox"
              aria-expanded={open}
              aria-label="Color scheme"
              disabled={Boolean(terminal.linkToUiTheme)}
              onClick={() => (open ? closePopover() : openPopover())}
              onKeyDown={onSchemeKeyDown}
            >
              <AnsiSwatchGrid palette={triggerPalette} className="terminal-swatch-strip" />
              <span className="terminal-scheme-current">{currentTitle}</span>
              <span className="terminal-scheme-caret" aria-hidden="true">
                ▾
              </span>
            </button>
            <button
              type="button"
              className={`terminal-scheme-expand${expanded ? ' is-open' : ''}`}
              aria-expanded={expanded}
              aria-label="Toggle colour overrides"
              data-testid="terminal-overrides-toggle"
              onClick={() => {
                // A manual choice wins over the auto-expand for late overrides.
                userToggledRef.current = true;
                setExpanded((current) => !current);
              }}
            >
              <span aria-hidden="true">{expanded ? '▴' : '▾'}</span>
            </button>
          </div>
        </div>

        {schemePopover
          ? createPortal(
              <div
                ref={popoverRef}
                className="terminal-scheme-popover"
                role="listbox"
                aria-label="Terminal colour schemes"
                style={{
                  left: placement?.left ?? POPOVER_MARGIN,
                  top: placement?.top ?? POPOVER_MARGIN,
                  maxHeight: placement?.maxHeight ?? POPOVER_MAX_HEIGHT,
                }}
                onKeyDown={onSchemeKeyDown}
              >
                {schemes.map((scheme, index) => {
                  const selected = scheme.value === selectionValue;
                  return (
                    <button
                      key={scheme.value}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-scheme-value={scheme.value}
                      className={`terminal-scheme-option${selected ? ' is-selected' : ''}${
                        index === activeIndex ? ' is-active' : ''
                      }`}
                      style={{
                        background: scheme.palette.background,
                        color: scheme.palette.foreground,
                      }}
                      onClick={() => selectScheme(scheme.value)}
                      onMouseEnter={() => setActiveIndex(index)}
                    >
                      <AnsiSwatchGrid palette={scheme.palette} className="terminal-swatch-grid" />
                      <span className="terminal-scheme-option-title">{scheme.title}</span>
                      {scheme.source === 'extension' ? (
                        <span className="terminal-scheme-badge">extension</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>,
              document.body,
            )
          : null}

        {expanded ? (
          <div className="terminal-overrides" data-testid="terminal-overrides-panel">
            {terminal.linkToUiTheme ? (
              <small className="field-hint">Overrides apply on top of the matched app theme.</small>
            ) : null}
            {OVERRIDE_ROWS.map((row) => {
              const override = overrides?.[row.key];
              const baseColor = baseColorFor(row.key);
              const draft = drafts[row.key];
              return (
                <div className="terminal-override-row" key={row.key} data-override-key={row.key}>
                  <div className="terminal-override-main">
                    <span className="terminal-override-label">{row.label}</span>
                    <small className="field-hint">{row.description}</small>
                  </div>
                  <div className="terminal-override-controls">
                    {override ? (
                      <button
                        type="button"
                        className="terminal-override-reset"
                        aria-label={`Reset ${row.label}`}
                        onClick={() => onOverrideReset(row.key)}
                      >
                        <span aria-hidden="true">↺</span> Reset
                      </button>
                    ) : null}
                    <input
                      type="color"
                      className="terminal-override-swatch"
                      aria-label={row.pickerLabel}
                      value={toHexForColorInput(override ?? baseColor, basePalette.background)}
                      onChange={(event) => onPickerChange(row.key, event.target.value)}
                    />
                    <input
                      type="text"
                      className="terminal-override-value"
                      aria-label={row.valueLabel}
                      value={draft ?? override ?? ''}
                      placeholder={baseColor}
                      spellCheck={false}
                      onChange={(event) => onOverrideTyped(row.key, event.target.value)}
                      onBlur={() => onOverrideBlur(row.key)}
                    />
                  </div>
                  {row.key === 'selectionBackground' ? (
                    <div className="terminal-override-opacity">
                      <span>Opacity</span>
                      <input
                        type="range"
                        min={0.1}
                        max={1}
                        step={0.05}
                        aria-label="Selection background opacity"
                        value={selectionAlpha}
                        onChange={(event) => onSelectionAlphaChange(Number(event.target.value))}
                      />
                      <span>{Math.round(selectionAlpha * 100)}%</span>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The 2x8 ANSI strip: normal colours on top, bright colours underneath. */
function AnsiSwatchGrid({
  palette,
  className,
}: {
  palette: ThemeTerminalPalette;
  className: string;
}) {
  return (
    <span className={className} aria-hidden="true">
      {TERMINAL_ANSI_COLOR_KEYS.map((slot) => (
        <span
          key={slot}
          className="terminal-swatch-cell"
          data-ansi-slot={slot}
          style={{ background: palette[slot] ?? palette.foreground }}
        />
      ))}
    </span>
  );
}
