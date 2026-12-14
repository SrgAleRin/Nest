import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UpdateStatus } from '@nest/shared';
import { UpdateInstallOverlay } from './UpdateInstallOverlay';

const base: UpdateStatus = {
  state: 'installing',
  currentVersion: '0.1.0',
  enabled: true,
  feedUrl: 'https://updates.example.com/nest/',
  availableVersion: '0.2.0',
  percent: 100,
  message: 'Restarting to install…',
  checkedAt: '2026-01-01T00:00:00.000Z',
};

describe('UpdateInstallOverlay', () => {
  it('renders nothing for every state except installing', () => {
    expect(renderToStaticMarkup(<UpdateInstallOverlay status={null} />)).toBe('');
    expect(renderToStaticMarkup(<UpdateInstallOverlay status={{ ...base, state: 'idle' }} />)).toBe(
      '',
    );
    expect(
      renderToStaticMarkup(<UpdateInstallOverlay status={{ ...base, state: 'downloaded' }} />),
    ).toBe('');
    expect(
      renderToStaticMarkup(<UpdateInstallOverlay status={{ ...base, state: 'error' }} />),
    ).toBe('');
  });

  it('renders the title, indeterminate bar, message and note while installing', () => {
    const markup = renderToStaticMarkup(<UpdateInstallOverlay status={base} />);
    expect(markup).toContain('Installing Nest 0.2.0');
    expect(markup).toContain('update-install-overlay');
    expect(markup).toContain('role="progressbar"');
    expect(markup).toContain('Restarting to install…');
    expect(markup).toContain(
      'The installer runs in the background; this window closes in a moment.',
    );
    expect(markup).not.toContain('aria-valuenow');
  });

  it('falls back to a versionless title and the default message', () => {
    const markup = renderToStaticMarkup(
      <UpdateInstallOverlay status={{ ...base, availableVersion: null, message: null }} />,
    );
    expect(markup).toContain('Installing Nest');
    expect(markup).toContain('Nest will restart automatically.');
  });

  it('has no buttons', () => {
    expect(renderToStaticMarkup(<UpdateInstallOverlay status={base} />)).not.toContain('<button');
  });
});
