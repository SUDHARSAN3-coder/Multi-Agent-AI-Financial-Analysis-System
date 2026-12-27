export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export interface ChartPalette {
  grid: string;
  axis: string;
  tick: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipText: string;
  primary: string;
  secondary: string;
  neutral: string;
}

export const THEME_STORAGE_KEY = 'marketpulse_theme_preference';
const LEGACY_STORAGE_KEY = 'marketpulse_theme_preview';

export const CHART_PALETTES: Record<ResolvedTheme, ChartPalette> = {
  light: {
    grid: '#E2E8F0',
    axis: '#E2E8F0',
    tick: '#64748B',
    tooltipBg: '#FFFFFF',
    tooltipBorder: '#E2E8F0',
    tooltipText: '#0F172A',
    primary: '#1D4ED8',
    secondary: '#047857',
    neutral: '#94A3B8',
  },
  dark: {
    grid: '#263449',
    axis: '#263449',
    tick: '#9AA9BC',
    tooltipBg: '#151F2D',
    tooltipBorder: '#263449',
    tooltipText: '#F4F7FB',
    primary: '#287BFF',
    secondary: '#B7F34A',
    neutral: '#5A708D',
  },
};

export function parseThemePreference(raw: unknown): ThemePreference {
  if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  return 'light';
}

export function resolveTheme(
  preference: ThemePreference,
  systemPrefersDark: boolean,
): ResolvedTheme {
  if (preference === 'dark') return 'dark';
  if (preference === 'system') return systemPrefersDark ? 'dark' : 'light';
  return 'light';
}

export function readStoredThemePreference(storage?: Pick<Storage, 'getItem' | 'removeItem'>): ThemePreference {
  if (!storage) return 'light';
  try {
    // Discard any legacy experimental preview value so original Light Mode is restored as default.
    if (storage.getItem(LEGACY_STORAGE_KEY) !== null) {
      storage.removeItem(LEGACY_STORAGE_KEY);
    }
    return parseThemePreference(storage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'light';
  }
}

export function getChartPalette(resolved: ResolvedTheme): ChartPalette {
  return CHART_PALETTES[resolved];
}
