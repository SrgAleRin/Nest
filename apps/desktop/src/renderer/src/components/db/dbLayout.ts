/** Pure sizing rules for the database panel's editor/results split. */

export const EDITOR_HEIGHT_DEFAULT = 168;
export const EDITOR_HEIGHT_MIN = 96;
export const EDITOR_HEIGHT_MAX = 640;

/** Gap kept between a context menu and the window edge. */
const MENU_MARGIN = 4;

/** A stored or dragged editor height, always inside the allowed range. */
export function clampEditorHeight(value: number): number {
  if (!Number.isFinite(value)) return EDITOR_HEIGHT_DEFAULT;
  const rounded = Math.round(value);
  if (rounded < EDITOR_HEIGHT_MIN) return EDITOR_HEIGHT_MIN;
  if (rounded > EDITOR_HEIGHT_MAX) return EDITOR_HEIGHT_MAX;
  return rounded;
}

/** Parses the value kept in localStorage; anything unusable falls back to the default. */
export function parseEditorHeight(raw: string | null): number {
  if (raw === null) return EDITOR_HEIGHT_DEFAULT;
  const trimmed = raw.trim();
  if (trimmed === '') return EDITOR_HEIGHT_DEFAULT;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return EDITOR_HEIGHT_DEFAULT;
  return clampEditorHeight(parsed);
}

/**
 * Keeps a context menu inside the window: the menu opens at `x`/`y` but never
 * closer than `MENU_MARGIN` to an edge, and a non-finite coordinate falls back
 * to that margin.
 */
export function clampMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewport: { width: number; height: number },
): { x: number; y: number } {
  const clamp = (value: number, menuSize: number, viewportSize: number): number => {
    const start = Number.isFinite(value) ? value : MENU_MARGIN;
    const span = viewportSize - menuSize - MENU_MARGIN;
    const max = Number.isFinite(span) ? Math.max(MENU_MARGIN, span) : MENU_MARGIN;
    return Math.min(Math.max(start, MENU_MARGIN), max);
  };
  return {
    x: clamp(x, menuWidth, viewport.width),
    y: clamp(y, menuHeight, viewport.height),
  };
}
