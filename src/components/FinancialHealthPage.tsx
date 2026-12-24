import type { ExecutionResult, FinancialRatio } from '../types/marketpulse.ts';
import {
  classifyRatioGroup,
  formatScopeLabel,
  humanizeMetricName,
  isRatioVerified,
  parseNumericValue,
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
  if (!isRatioVerified(ratio)) return UNAVAILABLE_LABEL;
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
  if (!execution) {
    return (
      <div className="rounded-lg border border-line bg-surface p-8 text-center text-sm text-ink-muted">
        Select or upload a financial filing to review financial health ratios.
      </div>
    );
  }

  const allRatios = execution.financial_analysis?.ratios || [];
  const grouped: Record<RatioGroupKey, FinancialRatio[]> = {
    liquidity: [],
    solvency: [],
    profitability: [],
    returns: [],
  };

  for (const r of allRatios) {
    grouped[classifyRatioGroup(r)].push(r);
  }

  const missingIndicators = execution.financial_analysis?.missing_indicators || [];

  return (
    <div className="space-y-6">
      <BriefCard explanation={execution.analyst_explanations?.ratios} />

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
                  {items.map((r, idx) => {
                    const verified = isRatioVerified(r);
                    return (
                      <li key={`${r.name || r.metric_name}-${r.period}-${idx}`} className="py-3 space-y-1">
                        <div className="flex items-baseline justify-between gap-4">
                          <span className="text-[13.5px] font-medium text-ink">
                            {r.label || humanizeMetricName(r.name || r.metric_name)}
                          </span>
                          <span
                            className={`text-[14px] font-semibold shrink-0 ${
                              verified ? 'num text-ink' : 'text-[12.5px] font-medium text-ink-muted'
                            }`}
                          >
                            {formatRatioDisplay(r)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2 text-[11.5px] text-ink-muted">
                          {r.period && <span>{r.period}</span>}
                          {r.reporting_scope && <span>· {formatScopeLabel(r.reporting_scope)}</span>}
                          {r.formula && <span className="truncate">· {r.formula}</span>}
                        </div>
                        {!verified && r.reason && (
                          <p className="text-[12px] text-ink-muted">{r.reason}</p>
                        )}
                        {verified && r.interpretation && (
                          <p className="text-[12px] text-ink-secondary">{r.interpretation}</p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })}
      </div>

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
