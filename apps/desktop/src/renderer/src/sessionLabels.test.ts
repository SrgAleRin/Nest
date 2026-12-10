import { describe, expect, it } from 'vitest';
import type { HarnessProfile, Session } from '@nest/shared';
import {
  ACTIVE_SESSION_SUFFIX,
  SESSION_STATUS_LABEL,
  fallbackSessionOptionLabel,
  formatSessionOptionLabel,
  sessionDisplayName,
  sessionLabels,
} from './sessionLabels';
import { sessionTabLabels } from './components/TerminalTabs';

/**
 * The names a session selector prints. Every case here is about telling two
 * agent sessions apart without lying about the numbering of the tab strip.
 */

function session(patch: Partial<Session> & { id: string }): Session {
  return {
    taskId: 'task-a',
    harnessId: 'codex',
    title: patch.id,
    status: 'running',
    cwd: 'D:/nest/task-a',
    exitCode: null,
    harnessSessionId: null,
    resumeMode: 'latest',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function harness(id: HarnessProfile['id'], label: string): HarnessProfile {
  return {
    id,
    label,
    description: '',
    command: id,
    args: [],
    resumeArgs: [],
    available: true,
    source: 'builtin',
  };
}

const HARNESSES = [
  harness('codex', 'Codex'),
  harness('claude', 'Claude Code'),
  harness('shell', 'Terminal'),
];

describe('session labels', () => {
  const sessions = [
    session({ id: 'codex-1', title: 'Codex', status: 'running' }),
    session({ id: 'shell-1', harnessId: 'shell', title: 'Terminal', status: 'idle' }),
    session({ id: 'codex-2', title: 'Codex', status: 'idle' }),
    session({ id: 'claude-1', harnessId: 'claude', title: 'Fix retry loop' }),
    session({ id: 'exited-1', title: 'Codex', status: 'exited' }),
  ];

  it('numbers sessions exactly like the tab strip of the full task list', () => {
    // The strip sees the shell and the exited session too, so the second live
    // `Codex` tab is `#3`, not `#2`.
    expect(sessionTabLabels(sessions)).toEqual([
      'Codex',
      'Terminal',
      'Codex #2',
      'Fix retry loop',
      'Codex #3',
    ]);
    const labels = sessionLabels(sessions, HARNESSES, null);
    expect(labels.options['codex-1']).toBe('Codex · running');
    expect(labels.options['codex-2']).toBe('Codex #2 · idle');
    expect(labels.options['exited-1']).toBe('Codex #3 · exited');
  });

  it('prefixes a custom or auto-discovered title with the agent CLI', () => {
    const labels = sessionLabels(sessions, HARNESSES, null);
    // The title names the topic, the harness names the CLI: the user sees both.
    expect(labels.displayNames['claude-1']).toBe('Claude Code — Fix retry loop');
    expect(labels.options['claude-1']).toBe('Claude Code — Fix retry loop · running');
    // A duplicate custom title keeps its tab numbering.
    const duplicated = sessionLabels(
      [
        session({ id: 'a', harnessId: 'claude', title: 'Fix retry loop' }),
        session({ id: 'b', harnessId: 'claude', title: 'Fix retry loop' }),
      ],
      HARNESSES,
      null,
    );
    expect(duplicated.displayNames['b']).toBe('Claude Code — Fix retry loop #2');
  });

  it('does not mistake a title that happens to start with the harness letters', () => {
    // `pi` must not swallow `pipeline fix`: the topic is not the harness label.
    const labels = sessionLabels(
      [
        session({ id: 'a', harnessId: 'pi', title: 'pipeline fix' }),
        session({ id: 'b', harnessId: 'pi', title: 'pick color' }),
        session({ id: 'c', harnessId: 'pi', title: 'pi · auth' }),
        session({ id: 'd', harnessId: 'pi', title: 'pi' }),
      ],
      [harness('pi', 'pi')],
      null,
    );
    expect(labels.displayNames['a']).toBe('pi — pipeline fix');
    expect(labels.displayNames['b']).toBe('pi — pick color');
    // A separator after the label means the title is the harness plus a topic.
    expect(labels.displayNames['c']).toBe('pi · auth');
    // The bare harness label stays as it is.
    expect(labels.displayNames['d']).toBe('pi');
  });

  it('keeps the tab label when the title is only the harness label', () => {
    const labels = sessionLabels([session({ id: 'a', title: 'Codex' })], HARNESSES, null);
    expect(labels.displayNames['a']).toBe('Codex');
    // Case does not matter: an auto title of `codex` is still a default one.
    const lower = sessionDisplayName({
      session: session({ id: 'b', title: 'codex' }),
      tabLabel: 'codex',
      harnessLabel: 'Codex',
    });
    expect(lower).toBe('codex');
  });

  it('marks the tab the workspace currently shows', () => {
    const labels = sessionLabels(sessions, HARNESSES, 'codex-2');
    expect(labels.options['codex-2']).toBe('Codex #2 · idle · active');
    for (const id of ['codex-1', 'shell-1', 'claude-1', 'exited-1']) {
      expect(labels.options[id]).not.toContain(ACTIVE_SESSION_SUFFIX);
    }
    // The short name never carries the status or the marker.
    expect(labels.displayNames['codex-2']).toBe('Codex #2');
  });

  it('falls back to the harness id when the registry has no label', () => {
    const labels = sessionLabels([session({ id: 'a', title: 'codex' })], [], null);
    expect(labels.options['a']).toBe('codex · running');
  });

  it('formats one label without a prepared map', () => {
    expect(fallbackSessionOptionLabel(session({ id: 'a', title: 'Terminal' }), 'a')).toBe(
      `Terminal · running · ${ACTIVE_SESSION_SUFFIX}`,
    );
    expect(fallbackSessionOptionLabel(session({ id: 'a', title: 'Terminal' }), null)).toBe(
      'Terminal · running',
    );
    expect(
      formatSessionOptionLabel({
        session: session({ id: 'a', title: 'Codex', status: 'starting' }),
        tabLabel: 'Codex #2',
        harnessLabel: 'Codex',
        active: false,
      }),
    ).toBe(`Codex #2 · ${SESSION_STATUS_LABEL.starting}`);
  });

  it('names a session that waits for input instead of printing its raw status', () => {
    expect(SESSION_STATUS_LABEL.needs_input).toBe('needs input');
    expect(fallbackSessionOptionLabel(session({ id: 'a', status: 'needs_input' }), null)).toBe(
      'a · needs input',
    );
  });
});
