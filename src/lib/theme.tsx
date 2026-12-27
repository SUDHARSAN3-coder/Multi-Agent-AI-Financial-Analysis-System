import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  getChartPalette,
  readStoredThemePreference,
  resolveTheme,
  THEME_STORAGE_KEY,
  type ChartPalette,
  type ResolvedTheme,
  type ThemePreference,
} from './theme-utils.ts';

export type { ChartPalette, ResolvedTheme, ThemePreference };

interface ThemeContextValue {
  preference: ThemePreference;
  resolvedTheme: ResolvedTheme;
  systemPrefersDark: boolean;
  setPreference: (next: ThemePreference) => void;
  chartColors: ChartPalette;
}

function detectSystemDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function readInitialPreference(): ThemePreference {
  if (typeof window === 'undefined') return 'light';
  try {
    return readStoredThemePreference(window.localStorage);
  } catch {
    return 'light';
  }
}

function applyDocumentTheme(resolved: ResolvedTheme) {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<ThemePreference>(readInitialPreference);
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(detectSystemDark);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (event: MediaQueryListEvent) => {
      setSystemPrefersDark(event.matches);
    };
    setSystemPrefersDark(media.matches);
    media.addEventListener('change', handleChange);
    return () => media.removeEventListener('change', handleChange);
  }, []);

  const resolvedTheme = resolveTheme(preference, systemPrefersDark);

  useEffect(() => {
    applyDocumentTheme(resolvedTheme);
  }, [resolvedTheme]);

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, preference);
    } catch {
      // Ignore storage access errors in restricted iframe contexts.
    }
  }, [preference]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      preference,
      resolvedTheme,
      systemPrefersDark,
      setPreference: (next: ThemePreference) => setPreferenceState(next),
      chartColors: getChartPalette(resolvedTheme),
    }),
    [preference, resolvedTheme, systemPrefersDark],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    return {
      preference: 'light',
      resolvedTheme: 'light',
      systemPrefersDark: false,
      setPreference: () => {},
      chartColors: getChartPalette('light'),
    };
  }
  return ctx;
}
