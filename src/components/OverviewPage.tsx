import { ArrowRight, Upload } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type {
  ExecutionHistoryItem,
  ExecutionResult,
  PageId,
  ResearchSession,
} from '../types/marketpulse.ts';
import {
  dedupeDisplayMetrics,
  filterVerifiedMetrics,
  formatCompanyHeading,
  formatMetricValue,
  formatScopeLabel,
  formatSourceLocation,
  parseNumericValue,
  periodSortKey,
  selectLatestPeriodMetrics,
  UNAVAILABLE_LABEL,
} from '../lib/format.ts';
import { BriefCard } from './BriefCard.tsx';
import { AnalystReviewPanel } from './AnalystReviewPanel.tsx';
import { useTheme } from '../lib/theme.tsx';

interface OverviewPageProps {
  execution: ExecutionResult | null;
  executions: ExecutionHistoryItem[];
  sessions: ResearchSession[];
  onNavigate: (page: PageId) => void;
  onSelectExecution: (executionId: string) => void;
  onExecutionUpdated: (patch: Partial<ExecutionResult>) => void;
}

const KPI_SPECS: Array<{ key: string; altKeys?: string[]; label: string }> = [
  { key: 'revenue', altKeys: ['operating_revenue', 'total_revenue'], label: 'Revenue' },
  { key: 'net_profit', altKeys: ['profit_after_tax'], label: 'Net Profit' },
  { key: 'ebitda', altKeys: ['operating_profit', 'ebit'], label: 'EBITDA' },
  { key: 'eps', label: 'EPS' },
  { key: 'total_assets', label: 'Total Assets' },
  { key: 'total_liabilities', label: 'Total Liabilities' },
  { key: 'total_debt', label: 'Total Debt' },
  { key: 'cash_and_cash_equivalents', altKeys: ['cash_and_equivalents'], label: 'Cash & Equivalents' },
];

export function OverviewPage({
  execution,
  executions,
  sessions,
  onNavigate,
  onSelectExecution,
  onExecutionUpdated,
}: OverviewPageProps) {
  const { chartColors } = useTheme();
  if (!execution) {
    return (
      <div className="space-y-6">
        <section className="rounded-lg border border-line bg-surface p-8 sm:p-10 text-center space-y-4">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-md bg-accent-soft text-accent-text">
            <Upload className="h-5 w-5" />
          </div>
          <div className="max-w-lg mx-auto space-y-1.5">
            <h2 className="text-xl font-bold tracking-tight text-ink">
              Upload your first financial filing
            </h2>
            <p className="text-sm text-ink-secondary leading-relaxed">
              Add a PDF annual report, Excel workbook, or CSV statement to extract verified financial metrics, compute ratios, screen risks, and generate structured reports.
            </p>
          </div>
          <div className="pt-2">
            <button
              type="button"
              onClick={() => onNavigate('workspace')}
              className="inline-flex items-center gap-2 rounded-md bg-accent px-4 py-2.5 text-sm font-semibold text-white hover:bg-accent-hover cursor-pointer"
            >
              Open Research Workspace
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>
        </section>

        {sessions.length > 0 && (
          <section className="rounded-lg border border-line bg-surface p-5 space-y-3">
            <h3 className="text-[14px] font-semibold text-ink">Recent Research Sessions</h3>
            <ul className="divide-y divide-line">
              {sessions.slice(0, 5).map((s) => (
                <li key={s.id} className="py-2.5 flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="truncate text-[13.5px] font-medium text-ink">{s.name}</div>
                    {s.description && (
                      <div className="truncate text-[12px] text-ink-muted">{s.description}</div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('workspace')}
                    className="text-[12.5px] font-medium text-accent-text hover:underline cursor-pointer shrink-0"
                  >
                    Open
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    );
  }

  const rawMetrics = execution.validated_extraction?.metrics || execution.extraction?.metrics || [];
  const verified = dedupeDisplayMetrics(filterVerifiedMetrics(rawMetrics));
  const picked = selectLatestPeriodMetrics(verified);

  const findKpi = (spec: { key: string; altKeys?: string[] }) => {
    if (picked.byName[spec.key]) return picked.byName[spec.key];
    for (const alt of spec.altKeys || []) {
      if (picked.byName[alt]) return picked.byName[alt];
    }
    return null;
  };

  // Build multi-period Revenue & Net Profit chart strictly from verified values in the selected scope
  const scopedMetrics = picked.scope
    ? verified.filter((m) => String(m.reporting_scope || '').toLowerCase() === picked.scope)
    : [];
  const periods = [...new Set(scopedMetrics.map((m) => String(m.period || m.reporting_period || '').trim()).filter(Boolean))].sort(
    (a, b) => periodSortKey(a) - periodSortKey(b),
  );
  const chartData = periods
    .map((period) => {
      const pRows = scopedMetrics.filter((m) => String(m.period || m.reporting_period || '').trim() === period);
      const rev = pRows.find((m) => ['revenue', 'operating_revenue', 'total_revenue'].includes(m.name.toLowerCase()));
      const pat = pRows.find((m) => ['net_profit', 'profit_after_tax'].includes(m.name.toLowerCase()));
      const revVal = parseNumericValue(rev?.original_value ?? rev?.value);
      const patVal = parseNumericValue(pat?.original_value ?? pat?.value);
      if (revVal === null && patVal === null) return null;
      return {
        period,
        Revenue: revVal,
        'Net Profit': patVal,
        unit: rev?.unit || pat?.unit || '',
        currency: rev?.currency || pat?.currency || '',
      };
    })
    .filter(Boolean) as Array<{ period: string; Revenue: number | null; 'Net Profit': number | null; unit: string; currency: string }>;

  const chartUnit = chartData[0] ? [chartData[0].currency, chartData[0].unit].filter(Boolean).join(' ') : '';
  const overviewExplanation = execution.analyst_explanations?.overview || null;
  const riskCount =
    execution.risk_analysis?.findings_8part?.length ||
    execution.red_flags?.findings_8part?.length ||
    0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-[13px] text-ink-muted">
        <div>
          <span className="font-semibold text-ink">
            {formatCompanyHeading(execution.document_metadata?.company_name || execution.company_name || execution.filename)}
          </span>
          {picked.period && <span> · {picked.period}</span>}
          {picked.scope && <span> · {formatScopeLabel(picked.scope)}</span>}
          <span> · {verified.length} verified figure{verified.length === 1 ? '' : 's'}</span>
          {riskCount > 0 && <span> · {riskCount} risk finding{riskCount === 1 ? '' : 's'}</span>}
        </div>
        <button
          type="button"
          onClick={() => onNavigate('reports')}
          className="text-[12.5px] font-semibold text-accent-text hover:underline cursor-pointer"
        >
          Open Full Report
        </button>
      </div>

      {/* Headline KPI strip */}
      <section aria-label="Headline financial metrics" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {KPI_SPECS.map((spec) => {
          const metric = findKpi(spec);
          const matchedKey = String(metric?.name || '').toLowerCase();
          const cardLabel =
            spec.key === 'ebitda' && matchedKey === 'ebit'
              ? 'EBIT'
              : spec.key === 'ebitda' && matchedKey === 'operating_profit'
                ? 'Operating Profit'
                : spec.label;
          return (
            <div key={spec.key} className="rounded-lg border border-line bg-surface p-4 flex flex-col justify-between gap-2">
              <div className="text-[12px] font-medium text-ink-muted">{cardLabel}</div>
              <div
                className={`text-[18px] font-semibold tracking-tight leading-snug ${
                  metric ? 'num text-ink' : 'text-[13.5px] font-medium text-ink-muted'
                }`}
              >
                {metric ? formatMetricValue(metric) : UNAVAILABLE_LABEL}
              </div>
              <div className="text-[11.5px] text-ink-muted truncate">
                {metric
                  ? `${metric.period || metric.reporting_period || ''} · ${formatSourceLocation(metric)}`
                  : 'No verified figure in active scope'}
              </div>
            </div>
          );
        })}
      </section>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <div className="xl:col-span-2 space-y-6">
          <BriefCard
            explanation={overviewExplanation}
            fallbackHeadline={execution.synthesis?.headline}
          />

          <section className="rounded-lg border border-line bg-surface p-5 space-y-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-[15px] font-semibold text-ink">
                Revenue &amp; Net Profit Trend
              </h2>
              {chartUnit && (
                <span className="text-[12px] text-ink-muted">
                  {formatScopeLabel(picked.scope)} · {chartUnit}
                </span>
              )}
            </div>

            {chartData.length > 0 ? (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke={chartColors.grid} vertical={false} />
                    <XAxis dataKey="period" tick={{ fill: chartColors.tick, fontSize: 12 }} axisLine={{ stroke: chartColors.axis }} tickLine={false} />
                    <YAxis tick={{ fill: chartColors.tick, fontSize: 12 }} axisLine={false} tickLine={false} width={64} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: chartColors.tooltipBg,
                        borderColor: chartColors.tooltipBorder,
                        color: chartColors.tooltipText,
                        borderRadius: '6px',
                        fontSize: '12px',
                      }}
                      labelStyle={{ color: chartColors.tooltipText, fontWeight: 600 }}
                      itemStyle={{ color: chartColors.tooltipText }}
                    />
                    <Bar dataKey="Revenue" fill={chartColors.primary} radius={[4, 4, 0, 0]} />
                    <Bar dataKey="Net Profit" fill={chartColors.secondary} radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <div className="rounded-md bg-subtle/60 border border-line px-4 py-8 text-center text-[13px] text-ink-muted">
                {UNAVAILABLE_LABEL}
              </div>
            )}
          </section>
        </div>

        <aside className="space-y-6">
          <section className="rounded-lg border border-line bg-surface p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[14.5px] font-semibold text-ink">Recent Filings</h2>
              <button
                type="button"
                onClick={() => onNavigate('workspace')}
                className="text-[12px] font-medium text-accent-text hover:underline cursor-pointer"
              >
                Manage
              </button>
            </div>
            <ul className="divide-y divide-line">
              {executions.slice(0, 6).map((item) => {
                const isActive = item.execution_id === execution.execution_id;
                return (
                  <li key={item.execution_id} className="py-2.5 flex items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => onSelectExecution(item.execution_id)}
                      className="min-w-0 text-left cursor-pointer group"
                    >
                      <div
                        className={`truncate text-[13px] font-medium group-hover:text-accent-text ${
                          isActive ? 'text-accent-text' : 'text-ink'
                        }`}
                      >
                        {item.filename}
                      </div>
                      <div className="text-[11.5px] text-ink-muted">
                        {item.upload_timestamp
                          ? new Date(item.upload_timestamp).toLocaleDateString()
                          : 'Saved filing'}
                      </div>
                    </button>
                    {isActive && (
                      <span className="text-[11px] font-semibold text-highlight-ink shrink-0">Active</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>

          <section className="rounded-lg border border-line bg-surface p-5 space-y-3">
            <h2 className="text-[14.5px] font-semibold text-ink">Research Sessions</h2>
            {sessions.length === 0 ? (
              <p className="text-[13px] text-ink-muted">
                No research sessions yet. Create one in Research Workspace to group your filings.
              </p>
            ) : (
              <ul className="divide-y divide-line">
                {sessions.slice(0, 5).map((s) => (
                  <li key={s.id} className="py-2.5">
                    <div className="truncate text-[13px] font-medium text-ink">{s.name}</div>
                    {s.description && (
                      <div className="truncate text-[11.5px] text-ink-muted">{s.description}</div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>

      <AnalystReviewPanel execution={execution} onUpdated={onExecutionUpdated} />
    </div>
  );
}
