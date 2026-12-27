import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHART_PALETTES,
  getChartPalette,
  parseThemePreference,
  readStoredThemePreference,
  resolveTheme,
  THEME_STORAGE_KEY,
} from './theme-utils.ts';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => (data.has(key) ? data.get(key)! : null),
    setItem: (key: string, val: string) => {
      data.set(key, val);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

test('parseThemePreference accepts light, dark, system and defaults invalid values to light', () => {
  assert.equal(parseThemePreference('light'), 'light');
  assert.equal(parseThemePreference('dark'), 'dark');
  assert.equal(parseThemePreference('system'), 'system');
  assert.equal(parseThemePreference('editorial'), 'light');
  assert.equal(parseThemePreference(null), 'light');
  assert.equal(parseThemePreference(undefined), 'light');
  assert.equal(parseThemePreference(''), 'light');
});

test('resolveTheme resolves light, dark, and system preferences accurately', () => {
  assert.equal(resolveTheme('light', false), 'light');
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(resolveTheme('dark', false), 'dark');
  assert.equal(resolveTheme('dark', true), 'dark');
  assert.equal(resolveTheme('system', false), 'light');
  assert.equal(resolveTheme('system', true), 'dark');
});

test('readStoredThemePreference restores saved preference and clears legacy experimental preview key', () => {
  const fresh = createMemoryStorage();
  assert.equal(readStoredThemePreference(fresh), 'light');

  const legacyOnly = createMemoryStorage({ marketpulse_theme_preview: 'editorial' });
  assert.equal(readStoredThemePreference(legacyOnly), 'light');
  assert.equal(legacyOnly.getItem('marketpulse_theme_preview'), null);

  const darkSaved = createMemoryStorage({
    marketpulse_theme_preview: 'editorial',
    [THEME_STORAGE_KEY]: 'dark',
  });
  assert.equal(readStoredThemePreference(darkSaved), 'dark');
  assert.equal(darkSaved.getItem('marketpulse_theme_preview'), null);

  const systemSaved = createMemoryStorage({ [THEME_STORAGE_KEY]: 'system' });
  assert.equal(readStoredThemePreference(systemSaved), 'system');
});

test('chart palettes match original Light Mode and Midnight Black + Blue + Lime Green Dark Mode', () => {
  const light = getChartPalette('light');
  const dark = getChartPalette('dark');

  assert.equal(light.primary, '#1D4ED8');
  assert.equal(light.secondary, '#047857');
  assert.equal(light.tooltipBg, '#FFFFFF');

  assert.equal(dark.primary, '#287BFF');
  assert.equal(dark.secondary, '#B7F34A');
  assert.equal(dark.tooltipBg, '#151F2D');
  assert.equal(dark.grid, '#263449');
  assert.equal(dark.tooltipText, '#F4F7FB');
  assert.deepEqual(CHART_PALETTES.light, light);
  assert.deepEqual(CHART_PALETTES.dark, dark);
});
