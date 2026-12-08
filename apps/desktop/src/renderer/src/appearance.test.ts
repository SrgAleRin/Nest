import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionRecord, ResolvedExtensionTheme } from '@nest/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@nest/shared';
import { applyAppearance } from './hooks/useAppBootstrap';
import { createMockClient } from './rpc/mock';

/**
 * The renderer tests run in a node environment, so `document.documentElement`
 * is stubbed with the two surfaces `applyAppearance` touches: `dataset.theme`
 * and the custom-property API of `style`.
 */
interface FakeRoot {
  dataset: Record<string, string>;
  style: {
    setProperty: (property: string, value: string) => void;
    removeProperty: (property: string) => void;
    getPropertyValue: (property: string) => string;
  };
}

function createRoot(): FakeRoot {
  const properties = new Map<string, string>();
  return {
    dataset: {},
    style: {
      setProperty: (property, value) => {
        properties.set(property, value);
      },
      removeProperty: (property) => {
        properties.delete(property);
      },
      getPropertyValue: (property) => properties.get(property) ?? '',
    },
  };
}

const tokyoNight: ResolvedExtensionTheme = {
  id: 'demo-themes',
  fullId: 'demo-themes/tokyo-night',
  title: 'Demo Tokyo Night',
  base: 'dark',
  tokens: { '--bg': '#1a1b26', '--text': '#c0caf5', '--blue': '#7aa2f7' },
  terminal: {
    background: '#16161e',
    foreground: '#a9b1d6',
    cursor: '#c0caf5',
  },
};

describe('applyAppearance', () => {
  let root: FakeRoot;

  beforeEach(() => {
    root = createRoot();
    vi.stubGlobal('document', { documentElement: root });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('writes the base scheme and clears the tokens of a removed theme', () => {
    applyAppearance(
      {
        uiTheme: 'dark',
        uiThemeId: tokyoNight.fullId,
        uiDensity: 1.1,
        uiFontSize: 13,
        uiFontFamily: '',
        uiAccent: '#7aa2f7',
      },
      [tokyoNight],
    );

    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--density')).toBe('1.1');
    expect(root.style.getPropertyValue('--ui-font-size')).toBe('13px');
    expect(root.style.getPropertyValue('--font-scale')).toBe('1');
    expect(root.style.getPropertyValue('--bg')).toBe('#1a1b26');
    expect(root.style.getPropertyValue('--text')).toBe('#c0caf5');
    // The default accent leaves `--blue` to the theme's own token.
    expect(root.style.getPropertyValue('--blue')).toBe('#7aa2f7');
    expect(root.style.getPropertyValue('--sans')).toBe('');

    // Switching back to a plain scheme must not keep a single theme token.
    applyAppearance({
      uiTheme: 'dark',
      uiThemeId: null,
      uiDensity: 1.1,
      uiFontSize: 13,
      uiFontFamily: '',
      uiAccent: '#7aa2f7',
    });

    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--bg')).toBe('');
    expect(root.style.getPropertyValue('--text')).toBe('');
    expect(root.style.getPropertyValue('--blue')).toBe('');
    expect(root.style.getPropertyValue('--density')).toBe('1.1');
  });

  it('uses the theme base scheme, the chosen accent and the selected font', () => {
    applyAppearance(
      {
        uiTheme: 'light',
        uiThemeId: tokyoNight.fullId,
        uiDensity: 0.9,
        uiFontSize: 15,
        uiFontFamily: 'Inter, sans-serif',
        uiAccent: '#2ac3de',
      },
      [tokyoNight],
    );

    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--sans')).toBe('Inter, sans-serif');
    // The font size is a separate axis from the density scale.
    expect(root.style.getPropertyValue('--ui-font-size')).toBe('15px');
    expect(root.style.getPropertyValue('--font-scale')).toBe('1.1538');
    // An explicit swatch always wins over the theme's own blue.
    expect(root.style.getPropertyValue('--blue')).toBe('#2ac3de');

    applyAppearance({
      uiTheme: 'light',
      uiThemeId: null,
      uiDensity: 1,
      uiFontSize: 13,
      uiFontFamily: '',
      uiAccent: '#7aa2f7',
    });

    expect(root.dataset.theme).toBe('light');
    expect(root.style.getPropertyValue('--sans')).toBe('');
    expect(root.style.getPropertyValue('--ui-font-size')).toBe('13px');
    expect(root.style.getPropertyValue('--blue')).toBe('');
  });

  it('falls back to the base scheme when the theme is no longer active', () => {
    applyAppearance({
      uiTheme: 'dim',
      uiThemeId: 'missing-theme/theme',
      uiDensity: 1,
      uiFontSize: 13,
      uiFontFamily: '',
      uiAccent: '#7aa2f7',
    });

    expect(root.dataset.theme).toBe('dim');
    expect(root.style.getPropertyValue('--bg')).toBe('');
  });
});

describe('createMockClient extensions', () => {
  it('starts empty and reports installation as unavailable', async () => {
    const client = createMockClient();
    const list = await client.invoke('extensions.list', {});

    expect(list).toEqual([]);
    // A copy: mutating the answer must not change what the next call returns.
    list.push({} as ExtensionRecord);
    expect(await client.invoke('extensions.list', {})).toEqual([]);
    expect(await client.invoke('extensions.install', {})).toBeNull();
  });

  it('rejects enabling an extension it does not have', async () => {
    const client = createMockClient();

    await expect(
      client.invoke('extensions.setEnabled', { id: 'missing-themes', enabled: true }),
    ).rejects.toThrow(/not installed/);
  });

  it('removes an extension and tells the window', async () => {
    const client = createMockClient();
    const events: string[] = [];
    const unsubscribe = client.on((event) => events.push(event.type));

    await client.invoke('extensions.remove', { id: 'missing-themes' });

    expect(events).toEqual(['extensions:changed']);
    expect(await client.invoke('extensions.list', {})).toEqual([]);
    unsubscribe();
  });

  it('stores a theme pack and the terminal palette settings', async () => {
    const client = createMockClient();

    const withPack = await client.invoke('settings.update', { uiThemeId: 'tokyo-night' });
    expect(withPack.uiThemeId).toBe('tokyo-night');

    const cleared = await client.invoke('settings.update', { uiThemeId: '' });
    expect(cleared.uiThemeId).toBeNull();

    const linked = await client.invoke('settings.update', {
      terminal: {
        ...DEFAULT_TERMINAL_PREFERENCES,
        themeId: 'catppuccin-mocha',
        linkToUiTheme: true,
      },
    });
    expect(linked.terminal.themeId).toBe('catppuccin-mocha');
    expect(linked.terminal.linkToUiTheme).toBe(true);
    expect(linked.terminal.theme).toBe(DEFAULT_TERMINAL_PREFERENCES.theme);

    const unlinked = await client.invoke('settings.update', {
      terminal: { ...DEFAULT_TERMINAL_PREFERENCES, theme: 'paper', themeId: null },
    });
    expect(unlinked.terminal.theme).toBe('paper');
    expect(unlinked.terminal.themeId).toBeNull();
    expect(unlinked.terminal.linkToUiTheme).toBeUndefined();
  });

  it('defaults and clamps the UI font size and density', async () => {
    const client = createMockClient();

    expect((await client.invoke('settings.get', {})).uiFontSize).toBe(13);

    const larger = await client.invoke('settings.update', { uiFontSize: 16, uiDensity: 1.3 });
    expect(larger.uiFontSize).toBe(16);
    expect(larger.uiDensity).toBe(1.3);

    // The preview clamps the same way the core store does.
    const clamped = await client.invoke('settings.update', { uiFontSize: 40, uiDensity: 9 });
    expect(clamped.uiFontSize).toBe(18);
    expect(clamped.uiDensity).toBe(1.35);
  });
});
