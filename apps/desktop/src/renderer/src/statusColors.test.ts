import { describe, expect, it } from 'vitest';
import {
  BASE_SCHEME_PALETTE,
  STATUS_COLOR_SLOTS,
  STATUS_COLOR_TOKENS,
  STATUS_SLOT_BASE_TOKEN,
  type ThemeBase,
} from '@nest/shared';

/**
 * The status palette is one contract with two halves. `styles.css` declares the
 * twelve fallback values on the three base schemes and every session cue and git
 * label reads one of those tokens; Settings > Appearance writes the resolved
 * palette on <html> through the appearance plan. These tests read the shipped
 * stylesheets so the two cannot drift apart again.
 *
 * `node:fs` is not part of the renderer's type surface — the renderer must
 * never touch the file system — so this test loads it through a runtime
 * specifier and keeps the read to itself.
 */
async function readStylesheet(path: string): Promise<string> {
  const specifier = 'node:fs';
  const fs = (await import(/* @vite-ignore */ specifier)) as {
    readFileSync: (path: URL, encoding: 'utf8') => string;
  };
  return fs.readFileSync(new URL(path, import.meta.url), 'utf8');
}

/**
 * Every `selector { body }` pair, comments stripped; an at-rule keeps its inner
 * rules. A `;` ends the selector scan so a leading `@import` statement cannot be
 * glued to the first rule.
 */
function rulesOf(css: string): string[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return withoutComments.match(/[^{};]+\{[^{}]*\}/g) ?? [];
}

function bodyOf(rules: string[], selector: string): string {
  const rule = rules.find((candidate: string) =>
    (candidate.split('{')[0] ?? '')
      .split(',')
      .map((part: string) => part.trim())
      .includes(selector),
  );
  expect(rule, `no rule for ${selector}`).toBeDefined();
  return rule ?? '';
}

/** The custom properties one rule declares, so a value can be compared verbatim. */
function declarationsOf(rule: string): Map<string, string> {
  const body = rule.slice(rule.indexOf('{') + 1, rule.lastIndexOf('}'));
  const declarations = new Map<string, string>();
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    declarations.set(match[1] ?? '', (match[2] ?? '').trim());
  }
  return declarations;
}

const rules: string[] = rulesOf(await readStylesheet('./styles.css'));
const statusBarRules: string[] = rulesOf(await readStylesheet('./components/StatusBar.css'));

/** The base blocks of `styles.css`: dark shares `:root` so the first paint is right. */
const BASE_BLOCK_SELECTORS: Readonly<Record<ThemeBase, string>> = {
  dark: ':root',
  dim: "[data-theme='dim']",
  light: "[data-theme='light']",
};

/** The palette tokens the status tokens must not borrow: only the accent wash may. */
const PALETTE_TOKENS = ['--blue', '--green', '--amber', '--red', '--teal', '--purple'] as const;

/** A selected row keeps the accent wash; the rail beside it stays the status colour. */
const ACCENT_WASH_SELECTORS = new Set(['.ws-live-session.is-waiting.selected']);

/** Every session cue and git label that must read a status token, and which one. */
const CUE_TOKENS: Readonly<Record<string, string>> = {
  '.dot-starting': STATUS_COLOR_TOKENS.running,
  '.dot-running': STATUS_COLOR_TOKENS.running,
  '.dot-waiting': STATUS_COLOR_TOKENS.waiting,
  '.dot-needs_input': STATUS_COLOR_TOKENS.waiting,
  '.dot-ready': STATUS_COLOR_TOKENS.ready,
  '.dot-idle': STATUS_COLOR_TOKENS.idle,
  '.dot-failed': STATUS_COLOR_TOKENS.failed,
  '.status-idle': STATUS_COLOR_TOKENS.idle,
  '.status-failed': STATUS_COLOR_TOKENS.failed,
  '.ws-live-session.is-waiting': STATUS_COLOR_TOKENS.waiting,
  '.ws-live-session.is-waiting:hover': STATUS_COLOR_TOKENS.waiting,
  '.ws-live-session.is-waiting.selected': STATUS_COLOR_TOKENS.waiting,
  ".ws-live-session-status[data-session-status='needs_input']": STATUS_COLOR_TOKENS.waiting,
  ".ws-live-session-status[data-session-status='ready']": STATUS_COLOR_TOKENS.ready,
  '.ws-dot-waiting': STATUS_COLOR_TOKENS.waiting,
  '.ws-dot-live': STATUS_COLOR_TOKENS.ready,
  '.ws-dot-live.ws-dot-waiting': STATUS_COLOR_TOKENS.waiting,
  '.ws-dot-idle': STATUS_COLOR_TOKENS.idle,
  '.ws-dot-ready': STATUS_COLOR_TOKENS.ready,
  '.ws-dot-failed': STATUS_COLOR_TOKENS.failed,
  ".ws-agents-state[data-agent-state='ready']": STATUS_COLOR_TOKENS.ready,
  ".ws-agents-state[data-agent-state='waiting']": STATUS_COLOR_TOKENS.waiting,
  '.sidebar-quick-filter-count-running': STATUS_COLOR_TOKENS.running,
  '.sidebar-quick-filter.active .sidebar-quick-filter-count-running': STATUS_COLOR_TOKENS.running,
  '.sidebar-quick-filter-running-dot': STATUS_COLOR_TOKENS.running,
  '.ws-git-files': STATUS_COLOR_TOKENS.gitModified,
  '.ws-git-ahead': STATUS_COLOR_TOKENS.gitAdded,
  '.ws-git-behind': STATUS_COLOR_TOKENS.gitBehind,
  '.tone-added': STATUS_COLOR_TOKENS.gitAdded,
  '.tone-modified': STATUS_COLOR_TOKENS.gitModified,
  '.tone-deleted': STATUS_COLOR_TOKENS.gitDeleted,
  '.tone-renamed': STATUS_COLOR_TOKENS.gitRenamed,
  '.tone-untracked': STATUS_COLOR_TOKENS.gitUntracked,
  '.tone-conflict': STATUS_COLOR_TOKENS.gitConflict,
  '.files-row.git-mod .files-name': STATUS_COLOR_TOKENS.gitModified,
  '.files-row.git-add .files-name': STATUS_COLOR_TOKENS.gitAdded,
  '.files-row.git-del .files-name': STATUS_COLOR_TOKENS.gitDeleted,
  '.files-row.git-conflict .files-name': STATUS_COLOR_TOKENS.gitConflict,
  '.files-git-badge.git-mod': STATUS_COLOR_TOKENS.gitModified,
  '.files-git-badge.git-add': STATUS_COLOR_TOKENS.gitAdded,
  '.files-git-badge.git-del': STATUS_COLOR_TOKENS.gitDeleted,
  '.files-git-badge.git-conflict': STATUS_COLOR_TOKENS.gitConflict,
  '.git-stat em': STATUS_COLOR_TOKENS.gitAdded,
  '.git-stat del': STATUS_COLOR_TOKENS.gitDeleted,
  '.commit-detail-stat em': STATUS_COLOR_TOKENS.gitAdded,
  '.commit-detail-stat del': STATUS_COLOR_TOKENS.gitDeleted,
  '.branch-inspector-counts em': STATUS_COLOR_TOKENS.gitAdded,
  '.branch-inspector-counts del': STATUS_COLOR_TOKENS.gitBehind,
  '.dirty-files': STATUS_COLOR_TOKENS.gitModified,
  '.dirty-files-head': STATUS_COLOR_TOKENS.gitModified,
  '.dirty-file-status': STATUS_COLOR_TOKENS.gitModified,
  '.tree-git-dot': STATUS_COLOR_TOKENS.gitModified,
};

describe('status palette fallbacks', () => {
  it('declares the twelve tokens in every base scheme, matching the shared table', () => {
    for (const base of ['dark', 'dim', 'light'] as const) {
      const declarations = declarationsOf(bodyOf(rules, BASE_BLOCK_SELECTORS[base]));
      for (const slot of STATUS_COLOR_SLOTS) {
        const token = STATUS_COLOR_TOKENS[slot];
        const expected = BASE_SCHEME_PALETTE[base][STATUS_SLOT_BASE_TOKEN[slot]];
        expect(declarations.get(token), `${base} block declares ${token}`).toBe(expected);
      }
    }
  });
});

describe('session and git cues', () => {
  it('never reaches for a palette token', () => {
    for (const selector of Object.keys(CUE_TOKENS)) {
      const body = bodyOf(rules, selector);
      for (const palette of PALETTE_TOKENS) {
        if (palette === '--blue' && ACCENT_WASH_SELECTORS.has(selector)) continue;
        expect(body.includes(`var(${palette})`), `${selector} uses var(${palette})`).toBe(false);
      }
    }
  });

  it('paints every cue with its own status token', () => {
    for (const [selector, token] of Object.entries(CUE_TOKENS)) {
      expect(bodyOf(rules, selector), `${selector} reads var(${token})`).toContain(`var(${token})`);
    }
  });
});

describe('status bar dots', () => {
  it('paints the session dot with the palette and the usage dot with the theme', () => {
    const sessionDots: Readonly<Record<string, string>> = {
      '.status-session-dot.tone-ok': STATUS_COLOR_TOKENS.running,
      '.status-session-dot.tone-warn': STATUS_COLOR_TOKENS.waiting,
      '.status-session-dot.tone-critical': STATUS_COLOR_TOKENS.failed,
    };
    for (const [selector, token] of Object.entries(sessionDots)) {
      const body = bodyOf(statusBarRules, selector);
      expect(body, `${selector} reads var(${token})`).toContain(`var(${token})`);
      for (const palette of ['--green', '--amber', '--red']) {
        expect(body.includes(`var(${palette})`), `${selector} uses var(${palette})`).toBe(false);
      }
    }

    const usageDots: Readonly<Record<string, string>> = {
      '.status-usage-dot.tone-ok': '--green',
      '.status-usage-dot.tone-warn': '--amber',
      '.status-usage-dot.tone-critical': '--red',
    };
    for (const [selector, palette] of Object.entries(usageDots)) {
      const body = bodyOf(statusBarRules, selector);
      expect(body, `${selector} reads var(${palette})`).toContain(`var(${palette})`);
      for (const token of STATUS_COLOR_SLOTS) {
        const status = STATUS_COLOR_TOKENS[token];
        expect(body.includes(`var(${status})`), `${selector} uses var(${status})`).toBe(false);
      }
    }
  });
});
