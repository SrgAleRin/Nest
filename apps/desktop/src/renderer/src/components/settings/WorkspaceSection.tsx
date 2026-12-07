import { useState } from 'react';
import type { NestClient } from '@nest/shared';
import { Button } from '@nest/ui';
import { errorMessage } from '../../utils';
import { SettingsGroup } from './SettingsControls';

export interface WorkspaceSectionProps {
  client: NestClient;
  worktreeRoot: string;
  copyEnvFiles: boolean;
  /** What an empty worktree root means, straight from `app.info`. */
  defaultWorktreesRoot?: string | undefined;
  onWorktreeRootChange: (value: string) => void;
  onCopyEnvFilesChange: (value: boolean) => void;
  onError?: (message: string) => void;
}

/** Where new worktrees land, and whether a project's `.env` files follow them. */
export function WorkspaceSection({
  client,
  worktreeRoot,
  copyEnvFiles,
  defaultWorktreesRoot,
  onWorktreeRootChange,
  onCopyEnvFilesChange,
  onError,
}: WorkspaceSectionProps) {
  const [browsing, setBrowsing] = useState(false);
  // Empty or absent means the sibling default is in force, so the placeholder
  // and the hint name it instead of showing an empty path.
  const hasEnvDefault = Boolean(defaultWorktreesRoot?.trim());

  /** The native folder picker; a dismissed dialog leaves the field alone. */
  const browse = async (): Promise<void> => {
    setBrowsing(true);
    try {
      const trimmed = worktreeRoot.trim();
      const picked = await client.invoke(
        'dialog.pickDirectory',
        trimmed ? { defaultPath: trimmed } : {},
      );
      if (picked) onWorktreeRootChange(picked);
    } catch (browseError) {
      onError?.(errorMessage(browseError));
    } finally {
      setBrowsing(false);
    }
  };

  return (
    <>
      <SettingsGroup label="Worktrees">
        <div className="field">
          <label htmlFor="settings-worktree-root">
            Worktree root <em>optional</em>
          </label>
          <div className="settings-input-row">
            <input
              id="settings-worktree-root"
              value={worktreeRoot}
              onChange={(event) => onWorktreeRootChange(event.target.value)}
              placeholder={hasEnvDefault ? defaultWorktreesRoot : 'One level above each repository'}
              maxLength={2000}
              spellCheck={false}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={browsing}
              onClick={() => void browse()}
            >
              {browsing ? 'Choosing…' : 'Browse…'}
            </Button>
          </div>
          <small className="field-hint">
            {hasEnvDefault ? (
              <>
                New worktrees are created here. Empty uses <code>{defaultWorktreesRoot}</code>.
                Existing worktrees keep their paths; nothing is moved. An unusable folder is
                reported when a task is created.
              </>
            ) : (
              <>
                New worktrees are created here. Empty creates each worktree one level above its
                repository (you can still choose a custom folder when creating a task). Existing
                worktrees keep their paths; nothing is moved. An unusable folder is reported when a
                task is created.
              </>
            )}
          </small>
        </div>
      </SettingsGroup>

      <SettingsGroup label="Project files">
        <label className="settings-check">
          <input
            type="checkbox"
            checked={copyEnvFiles}
            onChange={(event) => onCopyEnvFilesChange(event.target.checked)}
          />
          Copy <code>.env</code> files into new worktrees
        </label>
        <small className="field-hint">
          Off by default: copied keys can end up in a workspace that does not ignore them. Copies
          are always refused when either file resolves outside the project or the worktree.
        </small>
      </SettingsGroup>
    </>
  );
}
