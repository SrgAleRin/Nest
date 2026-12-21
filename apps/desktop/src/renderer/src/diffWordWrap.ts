/**
 * Word-wrap preference of the Diff panel.
 *
 * The toggle lives in `localStorage` so it persists across tabs and sessions
 * without touching SQLite settings. Wrapping is the default, so only the
 * disabled state is stored.
 */
export const DIFF_WORD_WRAP_STORAGE_KEY = 'nest.diff.wordWrap';

export function readDiffWordWrap(
  getStorage: () => Pick<Storage, 'getItem'> = () => window.localStorage,
): boolean {
  try {
    return getStorage().getItem(DIFF_WORD_WRAP_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function writeDiffWordWrap(
  enabled: boolean,
  getStorage: () => Pick<Storage, 'setItem' | 'removeItem'> = () => window.localStorage,
): void {
  try {
    const storage = getStorage();
    if (enabled) storage.removeItem(DIFF_WORD_WRAP_STORAGE_KEY);
    else storage.setItem(DIFF_WORD_WRAP_STORAGE_KEY, '0');
  } catch {
    // Unavailable storage must not block the toggle.
  }
}
