import type { ReactNode } from 'react';
import { EmptyState } from '@nest/ui';

export interface SessionsPanelProps {
  hasTask: boolean;
  history: ReactNode;
}

/**
 * The `Sessions` section: the saved conversations of the selected workspace,
 * in a scrolling body. The section no longer switches between history and
 * terminal tabs, so there is nothing above the scroll region.
 */
export function SessionsPanel({ hasTask, history }: SessionsPanelProps) {
  if (!hasTask) {
    return (
      <EmptyState title="No workspace selected">
        Select a task to see its saved conversations.
      </EmptyState>
    );
  }

  return (
    <div className="sessions-shell">
      <div className="sessions-scroll">{history}</div>
    </div>
  );
}
