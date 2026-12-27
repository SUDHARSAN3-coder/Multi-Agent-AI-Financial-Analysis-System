import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { useTheme, type ThemePreference } from '../lib/theme.tsx';

interface ThemeOptionMeta {
  id: ThemePreference;
  label: string;
  badge: string;
  description: string;
  swatches: {
    canvas: string;
    sidebar: string;
    card: string;
    primary: string;
    accent: string;
    border: string;
  };
}

const THEME_OPTIONS: ThemeOptionMeta[] = [
  {
    id: 'light',
    label: 'Light Mode',
    badge: 'Default',
    description: 'Original MarketPulse appearance with crisp light surfaces and classic blue highlights.',
    swatches: {
      canvas: '#F8FAFC',
      sidebar: '#FFFFFF',
      card: '#FFFFFF',
      primary: '#1D4ED8',
      accent: '#047857',
      border: '#E2E8F0',
    },
  },
  {
    id: 'dark',
    label: 'Dark Mode',
    badge: 'Optional',
    description: 'Midnight Black canvas with blue interactive elements and restrained lime green highlights.',
    swatches: {
      canvas: '#080C12',
      sidebar: '#101722',
      card: '#151F2D',
      primary: '#287BFF',
      accent: '#B7F34A',
      border: '#263449',
    },
  },
  {
    id: 'system',
    label: 'System Default',
    badge: 'Automatic',
    description: 'Automatically matches your operating system appearance setting and updates live.',
    swatches: {
      canvas: '#F8FAFC',
      sidebar: '#080C12',
      card: '#151F2D',
      primary: '#287BFF',
      accent: '#B7F34A',
      border: '#263449',
    },
  },
];

const ACTIVE_PALETTE_TOKENS = [
  { label: 'Background', varName: '--mp-canvas' },
  { label: 'Secondary', varName: '--mp-surface-alt' },
  { label: 'Cards', varName: '--mp-surface' },
  { label: 'Primary Blue', varName: '--mp-accent' },
  { label: 'Accent', varName: '--mp-highlight' },
  { label: 'Borders', varName: '--mp-line' },
  { label: 'Success', varName: '--mp-positive' },
  { label: 'Warning', varName: '--mp-warning' },
  { label: 'Danger', varName: '--mp-danger' },
];

function ThemeIcon({ id, className }: { id: ThemePreference; className?: string }) {
  if (id === 'light') return <Sun className={className} />;
  if (id === 'dark') return <Moon className={className} />;
  return <Monitor className={className} />;
}

export function SettingsPage() {
  const { preference, resolvedTheme, systemPrefersDark, setPreference } = useTheme();

  return (
    <div className="space-y-6 max-w-4xl">
      <section className="rounded-lg border border-line bg-surface p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-[16px] font-semibold text-ink">Appearance / Theme</h2>
            <p className="text-[13px] text-ink-secondary">
              Choose how MarketPulse renders across dashboards, statements, charts, forms, and reports. Changes apply immediately and are saved in your browser.
            </p>
          </div>
          <div className="text-[12px] font-medium text-ink-muted">
            Active:{' '}
            <span className="font-semibold text-ink capitalize">{resolvedTheme} Mode</span>
          </div>
        </div>

        <div
          role="radiogroup"
          aria-label="Theme preference"
          className="grid grid-cols-1 md:grid-cols-3 gap-4"
        >
          {THEME_OPTIONS.map((option) => {
            const selected = preference === option.id;
            const isSystem = option.id === 'system';
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setPreference(option.id)}
                className={`group text-left rounded-lg border p-4 flex flex-col gap-3 transition-colors cursor-pointer ${
                  selected
                    ? resolvedTheme === 'dark'
                      ? 'border-highlight bg-accent-soft'
                      : 'border-accent bg-accent-soft'
                    : 'border-line bg-surface hover:border-line-strong hover:bg-subtle/50'
                }`}
              >
                {/* Mini layout thumbnail preview */}
                <div
                  aria-hidden="true"
                  className="h-20 w-full rounded-md border overflow-hidden flex"
                  style={{
                    backgroundColor: option.swatches.canvas,
                    borderColor: option.swatches.border,
                  }}
                >
                  {isSystem ? (
                    <>
                      <div className="w-1/2 h-full bg-[#F8FAFC] p-2 flex flex-col gap-1.5 border-r border-[#CBD5E1]">
                        <div className="h-2 w-8 rounded-sm bg-[#1D4ED8]" />
                        <div className="flex-1 rounded-sm bg-white border border-[#E2E8F0]" />
                      </div>
                      <div className="w-1/2 h-full bg-[#080C12] p-2 flex flex-col gap-1.5">
                        <div className="h-2 w-8 rounded-sm bg-[#287BFF]" />
                        <div className="flex-1 rounded-sm bg-[#151F2D] border border-[#263449] flex items-end p-1">
                          <div className="h-1 w-5 rounded-sm bg-[#B7F34A]" />
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div
                        className="w-1/4 h-full border-r p-1.5 flex flex-col gap-1"
                        style={{
                          backgroundColor: option.swatches.sidebar,
                          borderColor: option.swatches.border,
                        }}
                      >
                        <div
                          className="h-1.5 w-full rounded-sm"
                          style={{ backgroundColor: option.swatches.primary }}
                        />
                        <div
                          className="h-1 w-3/4 rounded-sm opacity-40"
                          style={{ backgroundColor: option.swatches.border }}
                        />
                        <div
                          className="h-1 w-3/4 rounded-sm opacity-40"
                          style={{ backgroundColor: option.swatches.border }}
                        />
                      </div>
                      <div className="flex-1 p-2 flex flex-col gap-1.5">
                        <div className="flex gap-1.5">
                          <div
                            className="h-2 w-10 rounded-sm"
                            style={{ backgroundColor: option.swatches.primary }}
                          />
                          <div
                            className="h-2 w-4 rounded-sm"
                            style={{ backgroundColor: option.swatches.accent }}
                          />
                        </div>
                        <div
                          className="flex-1 rounded-sm border p-1.5 flex items-end gap-1"
                          style={{
                            backgroundColor: option.swatches.card,
                            borderColor: option.swatches.border,
                          }}
                        >
                          <div
                            className="w-3 h-4 rounded-t-sm"
                            style={{ backgroundColor: option.swatches.primary }}
                          />
                          <div
                            className="w-3 h-6 rounded-t-sm"
                            style={{ backgroundColor: option.swatches.accent }}
                          />
                          <div
                            className="w-3 h-3 rounded-t-sm opacity-60"
                            style={{ backgroundColor: option.swatches.primary }}
                          />
                        </div>
                      </div>
                    </>
                  )}
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-[14px] font-semibold text-ink">
                      <ThemeIcon
                        id={option.id}
                        className={`h-4 w-4 ${
                          selected
                            ? resolvedTheme === 'dark'
                              ? 'text-highlight'
                              : 'text-accent-text'
                            : 'text-ink-muted'
                        }`}
                      />
                      {option.label}
                    </span>
                    {selected ? (
                      <span
                        className={`inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0 ${
                          resolvedTheme === 'dark'
                            ? 'bg-highlight text-[#080C12]'
                            : 'bg-accent text-white'
                        }`}
                      >
                        <Check className="h-3 w-3" strokeWidth={2.75} />
                      </span>
                    ) : (
                      <span className="text-[11px] font-medium text-ink-muted shrink-0">
                        {option.badge}
                      </span>
                    )}
                  </div>
                  <p className="text-[12.5px] leading-relaxed text-ink-secondary">
                    {option.description}
                  </p>
                  {isSystem && (
                    <p className="pt-0.5 text-[11.5px] text-ink-muted">
                      OS preference detected: <span className="font-semibold text-ink">{systemPrefersDark ? 'Dark' : 'Light'}</span>
                    </p>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        <p className="text-[12px] text-ink-muted pt-1 border-t border-line">
          Light Mode preserves the original MarketPulse branding as the default. Dark Mode is an optional reversible palette and can be switched back at any time.
        </p>
      </section>

      <section className="rounded-lg border border-line bg-surface p-6 space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-[14.5px] font-semibold text-ink">Active Color Tokens</h3>
          <span className="text-[12px] text-ink-muted">
            Previewing {resolvedTheme === 'dark' ? 'Dark Mode' : 'Light Mode (Original)'}
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-3">
          {ACTIVE_PALETTE_TOKENS.map((token) => (
            <div
              key={token.varName}
              className="rounded-md border border-line bg-surface-alt p-2.5 flex items-center gap-2.5"
            >
              <span
                aria-hidden="true"
                className="h-7 w-7 rounded border border-line-strong shrink-0"
                style={{ backgroundColor: `var(${token.varName})` }}
              />
              <span className="text-[12px] font-medium text-ink truncate">{token.label}</span>
            </div>
          ))}
        </div>

        <div className="pt-3 border-t border-line flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-4 text-[12.5px]">
            <span className="font-semibold text-positive num">+12.40% Verified</span>
            <span className="font-semibold text-warning">Pending Review</span>
            <span className="font-semibold text-danger">High Risk Flag</span>
          </div>
          <button
            type="button"
            onClick={() => setPreference('light')}
            disabled={preference === 'light'}
            className="rounded-md border border-line-strong bg-surface px-3 py-1.5 text-[12.5px] font-semibold text-ink hover:bg-subtle disabled:opacity-50 disabled:cursor-default cursor-pointer"
          >
            Reset to Original Light Mode
          </button>
        </div>
      </section>
    </div>
  );
}
