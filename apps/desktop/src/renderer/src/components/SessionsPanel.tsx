import { useState, type ReactNode } from 'react';
import type { Session } from '@nest/shared';
import { EmptyState } from '@nest/ui';
import { StopIcon, TerminalIcon } from './Icons';
import { sessionDotClass } from './TerminalTabs';
import { relativeTime, resumeActionLabel, resumeShortLabel, resumeTone } from '../utils';

export type SessionsView = 'history' | 'tabs';

export interface SessionsPanelProps {
  sessions: Session[];
  hasTask: boolean;
  history: ReactNode;
  selectedSessionId: string | null;
  unread: Record<string, number>;
  resumableHarnesses: ReadonlySet<string>;
  onSelect: (sessionId: string) => void;
  onStop: (sessionId: string) => void;
  onResume: (session: Session) => void;
  onNewSession: (session: Session) => void;
}

export interface SessionsPanelViewProps extends SessionsPanelProps {
  view: SessionsView;
  onViewChange: (view: SessionsView) => void;
}

/**
 * The `Sessions` section: one compact toolbar (the `History | Tabs` segmented
 * control) over a scrolling body, so the switcher stays put while the cards
 * move. The view is a controlled prop here, so the markup of both sides can be
 * checked without a DOM.
 */
export function SessionsPanel(props: SessionsPanelProps) {
  const [view, setView] = useState<SessionsView>('history');
  return <SessionsPanelView {...props} view={view} onViewChange={setView} />;
}

export function SessionsPanelView({
  sessions,
  hasTask,
  history,
  view,
  onViewChange,
  selectedSessionId,
  unread,
  resumableHarnesses,
  onSelect,
  onStop,
  onResume,
  onNewSession,
}: SessionsPanelViewProps) {
  if (!hasTask) {
    return (
      <EmptyState title="No workspace selected">
        Select a task to see its saved conversations and terminal tabs.
      </EmptyState>
    );
  }

  return (
    <div className="sessions-shell">
      <div className="sessions-toolbar">
        <div className="segmented-control" role="group" aria-label="Session view">
          <button
            type="button"
            className={`seg-btn ${view === 'history' ? 'active' : ''}`.trim()}
            aria-pressed={view === 'history'}
            onClick={() => onViewChange('history')}
          >
            Harness history
          </button>
          <button
            type="button"
            className={`seg-btn ${view === 'tabs' ? 'active' : ''}`.trim()}
            aria-pressed={view === 'tabs'}
            onClick={() => onViewChange('tabs')}
          >
            Terminal tabs ({sessions.length})
          </button>
        </div>
      </div>
      <div className="sessions-scroll">
        {view === 'history' ? history : null}
        {view === 'tabs' && sessions.length === 0 ? (
          <div className="panel-empty-state">
            <TerminalIcon size={18} />
            <strong>No terminal tabs</strong>
            <span className="panel-empty-hint">
              Start a session with the plus button above the terminal.
            </span>
          </div>
        ) : null}
        {view === 'tabs'
          ? sessions.map((session) => {
              const live = ['starting', 'running', 'idle'].includes(session.status);
              return (
                <div
                  className={`session-card ${session.id === selectedSessionId ? 'selected' : ''}`}
                  key={session.id}
                >
                  <div className="session-card-head">
                    <span className={sessionDotClass(session.status, unread[session.id] ?? 0)} />
                    <TerminalIcon size={14} />
                    <span className="session-card-title">{session.title}</span>
                    {unread[session.id] ? (
                      <span className="unread-badge" title="Unread session activity">
                        {unread[session.id]}
                      </span>
                    ) : null}
                    <span className={`session-status status-${session.status}`}>
                      {session.status}
                    </span>
                  </div>
                  <div className="session-card-meta">
                    <span>{session.harnessId}</span>
                    <span>{session.cwd}</span>
                    <span>updated {relativeTime(session.updatedAt)}</span>
                    {session.exitCode !== null ? <span>exit {session.exitCode}</span> : null}
                    {!live ? (
                      <span
                        className={`resume-mode ${resumeTone(session)}`}
                        title={
                          session.harnessSessionId
                            ? `continues ${session.harnessSessionId}${
                                resumeTone(session) === 'heuristic'
                                  ? ' (unverified: not resumed automatically)'
                                  : ''
                              }`
                            : 'continues the latest conversation in this workspace'
                        }
                      >
                        resume {resumeShortLabel(session)}
                      </span>
                    ) : null}
                    {!live && session.harnessSessionId ? (
                      <span className="session-harness-id">
                        {session.harnessSessionId.slice(0, 8)}
                      </span>
                    ) : null}
                  </div>
                  <div className="session-card-actions">
                    <button className="mini-btn" onClick={() => onSelect(session.id)}>
                      Open
                    </button>
                    {live ? (
                      <button className="mini-btn danger" onClick={() => onStop(session.id)}>
                        <StopIcon size={13} />
                        Stop
                      </button>
                    ) : (
                      <>
                        {resumableHarnesses.has(session.harnessId) ? (
                          <button className="mini-btn primary" onClick={() => onResume(session)}>
                            {resumeActionLabel(session)}
                          </button>
                        ) : null}
                        <button
                          className="mini-btn"
                          title="Start a fresh session in this tab (clears history)"
                          onClick={() => onNewSession(session)}
                        >
                          New session
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })
          : null}
      </div>
    </div>
  );
}
