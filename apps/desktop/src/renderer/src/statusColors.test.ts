import { describe, expect, it } from 'vitest';
import { UI_ACCENT_PRESETS } from '@nest/shared';

/**
 * The running cue must never be the accent. `--blue` *is* the accent token —
 * Settings > Appearance writes it — so a running cue painted with it follows
 * the accent and can end up the same colour as the selection it sits next to.
 * `--status-running` is a status token outside `ALLOWED_THEME_TOKENS`; this
 * reads the stylesheet the app ships so the two cannot drift back together.
 *
 * `node:fs` is not part of the renderer's type surface — the renderer must
 * never touch the file system — so this test loads it through a runtime
 * specifier and keeps the read to itself.
 */
async function readStylesheet(): Promise<string> {
  const specifier = 'node:fs';
  const fs = (await import(/* @vite-ignore */ specifier)) as {
    readFileSync: (path: URL, encoding: 'utf8') => string;
  };
  return fs.readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
}

const withoutComments = (await readStylesheet()).replace(/\/\*[\s\S]*?\*\//g, '');
/** Every `selector { body }` pair; an at-rule keeps its inner rules as their own. */
const rules: string[] = withoutComments.match(/[^{}]+\{[^{}]*\}/g) ?? [];
const statusValues: string[] = [...withoutComments.matchAll(/--status-running:\s*([^;]+);/g)].map(
  (match) => (match[1] ?? '').trim(),
);

function bodyOf(selector: string): string {
  const rule = rules.find((candidate: string) =>
    (candidate.split('{')[0] ?? '')
      .split(',')
      .map((part: string) => part.trim())
      .includes(selector),
  );
  expect(rule, `no rule for ${selector}`).toBeDefined();
  return rule ?? '';
}

describe('running status colour', () => {
  it('is a literal in every base scheme, so no accent or theme can reach it', () => {
    // One value per base scheme: dark, dim and light.
    expect(statusValues).toHaveLength(3);
    for (const value of statusValues) {
      expect(value).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it('cannot coincide with an accent preset', () => {
    const presets = UI_ACCENT_PRESETS.map((preset) => preset.value.toLowerCase());
    for (const value of statusValues) {
      expect(presets).not.toContain(value.toLowerCase());
    }
  });

  it('paints no running or starting cue with the accent', () => {
    const offenders = rules.filter((rule: string) => {
      const [selector = '', body = ''] = rule.split('{');
      // A selected row keeps the accent wash: the selection is the accent, the
      // rail beside it stays the status colour.
      return (
        /running|starting/.test(selector) &&
        body.includes('var(--blue)') &&
        !selector.includes('.selected')
      );
    });
    expect(offenders).toEqual([]);
  });

  it('paints the running cues with the status token', () => {
    for (const selector of [
      '.dot-running',
      '.dot-starting',
      '.status-running',
      '.status-starting',
      '.ws-dot-running',
      '.ws-live-session.is-running',
      ".ws-live-session-status[data-session-status='running']",
      ".ws-agents-state[data-agent-state='running']",
    ]) {
      expect(bodyOf(selector), selector).toContain('var(--status-running)');
    }
  });
});
