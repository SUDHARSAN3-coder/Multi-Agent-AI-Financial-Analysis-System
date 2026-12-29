import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import type { ExecutionResult, FinancialMetric } from '../types/marketpulse.ts';
import {
  dedupeDisplayMetrics,
  filterVerifiedMetrics,
  formatMetricValue,
  formatScopeLabel,
  formatSourceLocation,
  humanizeMetricName,
  periodSortKey,
  UNAVAILABLE_LABEL,
} from '../lib/format.ts';
import { BriefCard } from './BriefCard.tsx';
import { AnalystReviewPanel } from './AnalystReviewPanel.tsx';

interface FinancialAnalysisPageProps {
  execution: ExecutionResult | null;
  onExecutionUpdated: (patch: Partial<ExecutionResult>) => void;
}

const STATEMENT_GROUPS: Array<{ id: string; label: string; keys: Set<string> }> = [
  {
    id: 'all',
    label: 'All Statements',
    keys: new Set(),
  },
  {
    id: 'income',
    label: 'Income Statement',
    keys: new Set([
      'operating_revenue',
      'revenue',
      'total_revenue',
      'other_operating_revenue',
      'unbilled_revenue',
      'cost_of_sales',
      'operating_expenses',
      'total_expenses',
      'operating_profit',
      'ebit',
      'ebitda',
      'interest_expenses',
      'profit_before_exceptional_items',
      'profit_before_tax',
      'profit_after_tax',
      'net_profit',
      'eps',
      'diluted_eps',
      'gross_profit',
    ]),
  },
  {
    id: 'balance',
    label: 'Balance Sheet',
    keys: new Set([
      'total_assets',
      'non_current_assets',
      'current_assets',
      'total_liabilities',
      'non_current_liabilities',
      'current_liabilities',
      'deferred_revenue',
      'shareholders_equity',
      'equity',
      'total_debt',
      'long_term_borrowings',
      'short_term_borrowings',
      'cash_and_equivalents',
      'cash_and_cash_equivalents',
      'cash_and_bank_balances',
    ]),
  },
  {
    id: 'cashflow',
    label: 'Cash Flow',
    keys: new Set([
      'cash_generated_from_operations',
      'operating_cash_flow',
      'investing_cash_flow',
      'financing_cash_flow',
      'free_cash_flow',
      'closing_cash_balance',
      'net_change_in_cash',
      'cash_flow',
      'capex',
    ]),
  },
];

export function FinancialAnalysisPage({ execution, onExecutionUpdated }: FinancialAnalysisPageProps) {
  const [groupId, setGroupId] = useState('all');
  const [scopeFilter, setScopeFilter] = useState('all');
  const [periodFilter, setPeriodFilter] = useState('all');
  const [query, setQuery] = useState('');

  const rawMetrics = execution?.validated_extraction?.metrics || execution?.extraction?.metrics || [];
  const verified = useMemo(() => dedupeDisplayMetrics(filterVerifiedMetrics(rawMetrics)), [rawMetrics]);

  const scopes = useMemo(
    () => [...new Set(verified.map((m) => String(m.reporting_scope || '').toLowerCase()).filter(Boolean))].sort(),
    [verified],
  );
  const periods = useMemo(
    () =>
      [...new Set(verified.map((m) => String(m.period || m.reporting_period || '').trim()).filter(Boolean))].sort(
        (a, b) => periodSortKey(b) - periodSortKey(a),
      ),
    [verified],
  );

  const filtered = useMemo(() => {
    const group = STATEMENT_GROUPS.find((g) => g.id === groupId);
    const q = query.trim().toLowerCase();
    return verified.filter((m: FinancialMetric) => {
      if (group && group.keys.size > 0 && !group.keys.has(String(m.name || '').toLowerCase())) {
        return false;
      }
      if (scopeFilter !== 'all' && String(m.reporting_scope || '').toLowerCase() !== scopeFilter) {
        return false;
      }
      const p = String(m.period || m.reporting_period || '').trim();
      if (periodFilter !== 'all' && p !== periodFilter) {
        return false;
      }
      if (q) {
        const hay = `${humanizeMetricName(m.name)} ${m.display_name || ''} ${m.original_label || ''} ${p} ${m.source || ''} ${m.reporting_scope || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [verified, groupId, scopeFilter, periodFilter, query]);

  if (!execution) {
    return (
      <div className="rounded-lg border border-line bg-surface p-8 text-center text-sm text-ink-muted">
        Select or upload a financial filing to view verified statements.
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <BriefCard explanation={execution.analyst_explanations?.statements} />

      <section className="rounded-lg border border-line bg-surface p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Statement filter">
            {STATEMENT_GROUPS.map((g) => (
              <button
                key={g.id}
                type="button"
                aria-pressed={groupId === g.id}
                onClick={() => setGroupId(g.id)}
                className={`rounded-md px-3 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer ${
                  groupId === g.id
                    ? 'bg-accent-soft text-accent-text'
                    : 'text-ink-secondary hover:bg-subtle hover:text-ink'
                }`}
              >
                {g.label}
              </button>
            ))}
          </div>
          <div className="text-[12.5px] text-ink-muted num">
            {filtered.length} verified row{filtered.length === 1 ? '' : 's'}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              aria-label="Search financial metrics"
              placeholder="Search metric or source…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="w-full rounded-md border border-line bg-canvas pl-8 pr-3 py-1.5 text-[12.5px] text-ink"
            />
          </div>
          <select
            aria-label="Filter by reporting scope"
            value={scopeFilter}
            onChange={(e) => setScopeFilter(e.target.value)}
            className="rounded-md border border-line bg-surface px-3 py-1.5 text-[12.5px] text-ink"
          >
            <option value="all">All scopes</option>
            {scopes.map((s) => (
              <option key={s} value={s}>
                {formatScopeLabel(s)}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by reporting period"
            value={periodFilter}
            onChange={(e) => setPeriodFilter(e.target.value)}
            className="rounded-md border border-line bg-surface px-3 py-1.5 text-[12.5px] text-ink"
          >
            <option value="all">All periods</option>
            {periods.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </div>

        {filtered.length === 0 ? (
          <div className="rounded-md bg-subtle/60 border border-line py-10 px-4 text-center text-[13px] text-ink-muted">
            {UNAVAILABLE_LABEL}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px] border-collapse">
              <thead>
                <tr className="border-b border-line text-[12px] text-ink-muted">
                  <th className="py-2.5 pr-4 font-semibold">Metric</th>
                  <th className="py-2.5 pr-4 font-semibold">Period</th>
                  <th className="py-2.5 pr-4 font-semibold">Scope</th>
                  <th className="py-2.5 pr-4 font-semibold text-right">Verified Value</th>
                  <th className="py-2.5 font-semibold">Citation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filtered.map((m, idx) => (
                  <tr key={m.id || `${m.name}-${m.period}-${m.reporting_scope}-${idx}`} className="hover:bg-subtle/40">
                    <td className="py-2.5 pr-4 font-medium text-ink">
                      <div>{m.display_name || humanizeMetricName(m.name)}</div>
                      {m.original_label &&
                        m.original_label.trim().toLowerCase() !==
                          (m.display_name || humanizeMetricName(m.name)).trim().toLowerCase() && (
                          <div className="text-[11px] font-normal text-ink-muted truncate max-w-[260px]">
                            Source label: {m.original_label}
                          </div>
                        )}
                    </td>
                    <td className="py-2.5 pr-4 text-ink-secondary whitespace-nowrap">
                      {m.period || m.reporting_period}
                    </td>
                    <td className="py-2.5 pr-4 text-ink-secondary whitespace-nowrap">
                      {formatScopeLabel(m.reporting_scope)}
                    </td>
                    <td className="py-2.5 pr-4 text-right num font-medium text-ink whitespace-nowrap">
                      {formatMetricValue(m)}
                    </td>
                    <td className="py-2.5 text-[12px] text-ink-muted whitespace-nowrap">
                      {formatSourceLocation(m)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <AnalystReviewPanel execution={execution} onUpdated={onExecutionUpdated} />
    </div>
  );
}
