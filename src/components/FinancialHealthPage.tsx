import { useEffect, useMemo, useState } from 'react';
import type { ExecutionResult, FinancialRatio } from '../types/marketpulse.ts';
import {
  classifyRatioGroup,
  formatScopeLabel,
  humanizeMetricName,
  isRatioVerified,
  parseNumericValue,
  periodSortKey,
  UNAVAILABLE_LABEL,
  type RatioGroupKey,
} from '../lib/format.ts';
import { BriefCard } from './BriefCard.tsx';
import { AnalystReviewPanel } from './AnalystReviewPanel.tsx';

interface FinancialHealthPageProps {
  execution: ExecutionResult | null;
  onExecutionUpdated: (patch: Partial<ExecutionResult>) => void;
}

const GROUP_META: Array<{ key: RatioGroupKey; title: string; subtitle: string }> = [
  {
    key: 'liquidity',
    title: 'Liquidity',
    subtitle: 'Short-term obligation coverage and working-capital buffers.',
  },
  {
    key: 'solvency',
    title: 'Solvency & Leverage',
    subtitle: 'Debt load relative to equity, assets, and interest capacity.',
  },
  {
    key: 'profitability',
    title: 'Profitability Margins',
    subtitle: 'Earnings retained per unit of revenue across operating stages.',
  },
  {
    key: 'returns',
    title: 'Returns & Efficiency',
    subtitle: 'Capital deployment efficiency across equity and total assets.',
  },
];

function formatRatioDisplay(ratio: FinancialRatio): string {
  if (!isRatioVerified(ratio)) return 'Needs review';
  if (ratio.formatted_value) return ratio.formatted_value;
  const num = parseNumericValue(ratio.value);
  if (num === null) return UNAVAILABLE_LABEL;
  const unit = ratio.unit || '';
  if (unit === '%' || String(ratio.name || ratio.metric_name || '').toLowerCase().includes('margin')) {
    return `${num.toFixed(2)}%`;
  }
  return `${num.toFixed(2)}${unit ? ` ${unit}` : 'x'}`;
}

export function FinancialHealthPage({ execution, onExecutionUpdated }: FinancialHealthPageProps) {
  const [scopeFilter, setScopeFilter] = useState<string>('');
  const [periodFilter, setPeriodFilter] = useState<string>('');

  useEffect(() => {
    setScopeFilter('');
    setPeriodFilter('');
  }, [execution?.execution_id]);

  const allRatios = execution?.financial_analysis?.ratios || [];

  const availableScopes = useMemo(
    () =>
      [...new Set(allRatios.map((r) => String(r.reporting_scope || '').trim().toLowerCase()).filter(Boolean))].sort(),
    [allRatios],
  );
  const activeScope = scopeFilter === 'all'
    ? 'all'
    : scopeFilter && availableScopes.includes(scopeFilter)
      ? scopeFilter
      : availableScopes.includes('consolidated')
        ? 'consolidated'
        : availableScopes[0] || 'all';

  const availablePeriods = useMemo(
    () =>
      [
        ...new Set(
          allRatios
            .filter((r) => activeScope === 'all' || String(r.reporting_scope || '').trim().toLowerCase() === activeScope)
            .map((r) => String(r.period || '').trim())
            .filter(Boolean),
        ),
      ].sort((a, b) => periodSortKey(a) - periodSortKey(b)),
    [allRatios, activeScope],
  );
  const activePeriod = periodFilter === 'all'
    ? 'all'
    : periodFilter && availablePeriods.includes(periodFilter)
      ? periodFilter
      : availablePeriods[availablePeriods.length - 1] || 'all';

  const scopedRatios = useMemo(
    () =>
      allRatios.filter((r) => {
        if (activeScope !== 'all' && String(r.reporting_scope || '').trim().toLowerCase() !== activeScope) return false;
        if (activePeriod !== 'all' && String(r.period || '').trim() !== activePeriod) return false;
        return true;
      }),
    [allRatios, activeScope, activePeriod],
  );

  if (!execution) {
    return (
      <div className="rounded-lg border border-line bg-surface p-8 text-center text-sm text-ink-muted">
        Select or upload a financial filing to review financial health ratios.
      </div>
    );
  }

  const grouped: Record<RatioGroupKey, FinancialRatio[]> = {
    liquidity: [],
    solvency: [],
    profitability: [],
    returns: [],
  };
  const withheldRatios: FinancialRatio[] = [];

  for (const r of scopedRatios) {
    if (isRatioVerified(r)) {
      grouped[classifyRatioGroup(r)].push(r);
    } else {
      withheldRatios.push(r);
    }
  }

  const missingIndicators = execution.financial_analysis?.missing_indicators || [];

  return (
    <div className="space-y-6">
      <BriefCard explanation={execution.analyst_explanations?.ratios} />

      {(availableScopes.length > 0 || availablePeriods.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-[12.5px] text-ink-muted">
            Showing ratios for{' '}
            <span className="font-semibold text-ink">
              {activeScope === 'all' ? 'All scopes' : formatScopeLabel(activeScope)}
            </span>
            {activePeriod !== 'all' ? ` · ${activePeriod}` : ' · All periods'}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {availableScopes.length > 0 && (
              <select
                aria-label="Filter ratios by reporting scope"
                value={activeScope}
                onChange={(e) => {
                  setScopeFilter(e.target.value);
                  setPeriodFilter('');
                }}
                className="rounded-md border border-line bg-surface px-2.5 py-1 text-[12px] font-medium text-ink"
              >
                <option value="all">All scopes</option>
                {availableScopes.map((s) => (
                  <option key={s} value={s}>
                    {formatScopeLabel(s)}
                  </option>
                ))}
              </select>
            )}
            {availablePeriods.length > 0 && (
              <select
                aria-label="Filter ratios by reporting period"
                value={activePeriod}
                onChange={(e) => setPeriodFilter(e.target.value)}
                className="rounded-md border border-line bg-surface px-2.5 py-1 text-[12px] font-medium text-ink"
              >
                <option value="all">All periods</option>
                {[...availablePeriods].reverse().map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {GROUP_META.map(({ key, title, subtitle }) => {
          const items = grouped[key];
          return (
            <section key={key} className="rounded-lg border border-line bg-surface p-5 space-y-4">
              <div>
                <h2 className="text-[15px] font-semibold text-ink">{title}</h2>
                <p className="text-[12.5px] text-ink-muted">{subtitle}</p>
              </div>

              {items.length === 0 ? (
                <div className="rounded-md bg-subtle/60 border border-line px-4 py-6 text-center text-[13px] text-ink-muted">
                  {UNAVAILABLE_LABEL}
                </div>
              ) : (
                <ul className="divide-y divide-line">
                  {items.map((r, idx) => (
                    <li key={`${r.name || r.metric_name}-${r.period}-${idx}`} className="py-3 space-y-1">
                      <div className="flex items-baseline justify-between gap-4">
                        <span className="text-[13.5px] font-medium text-ink">
                          {r.label || humanizeMetricName(r.name || r.metric_name)}
                        </span>
                        <span className="text-[14px] font-semibold shrink-0 num text-ink">
                          {formatRatioDisplay(r)}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 text-[11.5px] text-ink-muted">
                        {r.period && <span>{r.period}</span>}
                        {r.reporting_scope && <span>· {formatScopeLabel(r.reporting_scope)}</span>}
                        {r.formula && <span className="truncate">· {r.formula}</span>}
                      </div>
                      {r.interpretation && (
                        <p className="text-[12px] text-ink-secondary">{r.interpretation}</p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>

      {withheldRatios.length > 0 && (
        <section className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-5 space-y-3">
          <div>
            <h2 className="text-[14.5px] font-semibold text-ink">
              Withheld / Needs Review ({withheldRatios.length})
            </h2>
            <p className="text-[12px] text-ink-muted">
              These ratios were withheld from verified displays due to anomalies, incomplete inputs, or verification failures.
            </p>
          </div>
          <ul className="divide-y divide-line text-[12.5px]">
            {withheldRatios.map((r, i) => (
              <li key={`${r.name || r.metric_name}-${r.period}-w-${i}`} className="py-2 flex flex-wrap justify-between gap-2">
                <span className="font-medium text-ink">
                  {r.label || humanizeMetricName(r.name || r.metric_name)}
                  {r.period ? ` (${r.period})` : ''}
                  {r.reporting_scope ? ` · ${formatScopeLabel(r.reporting_scope)}` : ''}
                </span>
                <span className="text-amber-700 dark:text-amber-400">
                  {r.reason || (r.anomaly_detected ? 'Anomaly detected' : 'Needs review')}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {missingIndicators.length > 0 && (
        <section className="rounded-lg border border-line bg-surface p-5 space-y-3">
          <h2 className="text-[14.5px] font-semibold text-ink">Unavailable Inputs</h2>
          <ul className="divide-y divide-line text-[12.5px]">
            {missingIndicators.slice(0, 12).map((m, i) => (
              <li key={i} className="py-2 flex flex-wrap justify-between gap-2">
                <span className="font-medium text-ink">
                  {humanizeMetricName(m.indicator)}
                  {m.period ? ` (${m.period})` : ''}
                </span>
                <span className="text-ink-muted">{m.reason || UNAVAILABLE_LABEL}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <AnalystReviewPanel execution={execution} onUpdated={onExecutionUpdated} />
    </div>
  );
}
