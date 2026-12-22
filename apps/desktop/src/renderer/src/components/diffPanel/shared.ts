import type { HarnessProfile } from '@nest/shared';
import type { CenterSurface } from '../../state/centerTabs';

/**
 * Highlighting a whole diff is wasted work for generated files with tens of
 * thousands of lines, so large diffs stay plain text.
 */
export const MAX_HIGHLIGHT_FILE_LINES = 4000;
export const MAX_HIGHLIGHT_TOTAL_LINES = 20_000;

/** What the historical diff needs to open and send an `Ask Agent` request. */
export interface AskAgentHost {
  harnesses: HarnessProfile[];
  /** The configured default profile, as the settings store it. */
  newSessionDefault: string;
  onSelectSession: (sessionId: string) => void;
  onStartSession: (harnessId: string) => void;
  onActivateSurface: (surface: CenterSurface) => void;
}
