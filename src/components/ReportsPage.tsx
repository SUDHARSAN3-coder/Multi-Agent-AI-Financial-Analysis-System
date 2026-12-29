import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { downloadAuthenticatedFile, getReportPreview } from '../lib/api.ts';
import type { ExecutionResult, ReportPreviewDocument } from '../types/marketpulse.ts';
import {
  dedupeDisplayMetrics,
  formatCompanyHeading,
  formatMetricValue,
  formatPercentChange,
  formatRiskClassificationLabel,
  formatScopeLabel,
  humanizeMetricName,
  isRatioVerified,
  normalizeRiskClassification,
  UNAVAILABLE_LABEL,
} from '../lib/format.ts';
import { AiTrustEvaluationSection } from './AiTrustEvaluationSection.tsx';

interface ReportsPageProps {
  execution: ExecutionResult | null;
}

export function ReportsPage({ execution }: ReportsPageProps) {
  const [includeEvaluation, setIncludeEvaluation] = useState(true);
  const [report, setReport] = useState<ReportPreviewDocument | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [downloading, setDownloading] = useState<string | null>(null);

  useEffect(() => {
    if (!execution) {
      setReport(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    void getReportPreview(execution.execution_id, includeEvaluation, 'complete')
      .then((doc) => {
        if (!cancelled) setReport(doc);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to generate report preview.');
          setReport(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [execution?.execution_id, includeEvaluation]);

  const handleDownload = async (label: string, url: string, fallbackName: string) => {
    setDownloading(label);
    setError('');
    try {
      await downloadAuthenticatedFile(url, fallbackName);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setDownloading(null);
    }
  };

  if (!execution) {
    return (
      <div className="space-y-6">
        <div className="rounded-lg border border-line bg-surface p-8 text-center text-sm text-ink-muted">
          Select or upload a financial filing to preview and export reports.
        </div>
        <AiTrustEvaluationSection />
      </div>
    );
  }

  const baseId = encodeURIComponent(execution.execution_id);
  const evalQs = `include_evaluation=${includeEvaluation ? 'true' : 'false'}`;

  return (
    <div className="space-y-6">
      {/* Export Actions */}
      <section className="rounded-lg border border-line bg-surface p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-[15.5px] font-semibold text-ink">Export Financial Reports</h2>
            <p className="text-[13px] text-ink-muted">
              Download structured PDF, JSON, or CSV packages containing verified figures and citations.
            </p>
          </div>
          <label className="inline-flex items-center gap-2 text-[12.5px] font-medium text-ink-secondary cursor-pointer">
            <input
              type="checkbox"
              checked={includeEvaluation}
              onChange={(e) => setIncludeEvaluation(e.target.checked)}
              className="rounded border-line-strong"
            />
            Include Quality Evaluation
          </label>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="rounded-md border border-line p-4 space-y-3">
            <div>
              <div className="text-[13.5px] font-semibold text-ink">Complete Report</div>
              <div className="text-[12px] text-ink-muted">Full eight-section executive summary</div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={downloading !== null}
                onClick={() =>
                  void handleDownload(
                    'complete-pdf',
                    `/api/documents/${baseId}/reports/complete?${evalQs}`,
                    'MarketPulse_complete.pdf',
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" /> PDF
              </button>
              <button
                type="button"
                disabled={downloading !== null}
                onClick={() =>
                  void handleDownload(
                    'complete-json',
                    `/api/documents/${baseId}/exports/complete.json?${evalQs}`,
                    'MarketPulse_complete.json',
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-md border border-line-strong px-3 py-1.5 text-[12px] font-semibold text-ink hover:bg-subtle disabled:opacity-50 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" /> JSON
              </button>
            </div>
          </div>

          <div className="rounded-md border border-line p-4 space-y-3">
            <div>
              <div className="text-[13.5px] font-semibold text-ink">Financial Statements</div>
              <div className="text-[12px] text-ink-muted">Verified extracted figures &amp; units</div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={downloading !== null}
                onClick={() =>
                  void handleDownload(
                    'extract-pdf',
                    `/api/documents/${baseId}/reports/extraction?${evalQs}`,
                    'MarketPulse_statements.pdf',
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-md border border-line-strong px-3 py-1.5 text-[12px] font-semibold text-ink hover:bg-subtle disabled:opacity-50 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" /> PDF
              </button>
              <button
                type="button"
                disabled={downloading !== null}
                onClick={() =>
                  void handleDownload(
                    'extract-csv',
                    `/api/documents/${baseId}/exports/extraction.csv`,
                    'MarketPulse_statements.csv',
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-md border border-line-strong px-3 py-1.5 text-[12px] font-semibold text-ink hover:bg-subtle disabled:opacity-50 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" /> CSV
              </button>
            </div>
          </div>

          <div className="rounded-md border border-line p-4 space-y-3">
            <div>
              <div className="text-[13.5px] font-semibold text-ink">Risk Analysis</div>
              <div className="text-[12px] text-ink-muted">Confirmed findings &amp; citations</div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={downloading !== null}
                onClick={() =>
                  void handleDownload(
                    'risk-pdf',
                    `/api/documents/${baseId}/reports/red_flag?${evalQs}`,
                    'MarketPulse_risks.pdf',
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-md border border-line-strong px-3 py-1.5 text-[12px] font-semibold text-ink hover:bg-subtle disabled:opacity-50 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" /> PDF
              </button>
              <button
                type="button"
                disabled={downloading !== null}
                onClick={() =>
                  void handleDownload(
                    'risk-json',
                    `/api/documents/${baseId}/exports/red_flag.json?${evalQs}`,
                    'MarketPulse_risks.json',
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-md border border-line-strong px-3 py-1.5 text-[12px] font-semibold text-ink hover:bg-subtle disabled:opacity-50 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" /> JSON
              </button>
            </div>
          </div>
        </div>

        {error && (
          <p role="alert" className="text-[13px] font-medium text-danger">
            {error}
          </p>
        )}
      </section>

      {loading ? (
        <div className="rounded-lg border border-line bg-surface p-8 text-center text-[13px] text-ink-muted">
          Building report preview…
        </div>
      ) : report ? (
        <article className="rounded-lg border border-line bg-surface p-6 sm:p-8 space-y-8">
          <header className="pb-5 border-b border-line space-y-1.5">
            <div className="text-[11.5px] font-semibold uppercase tracking-wider text-ink-muted">
              {formatCompanyHeading(report.company_name || report.filename)}
              {report.reporting_periods.length > 0 ? ` · ${report.reporting_periods.join(', ')}` : ''}
              {report.reporting_scopes.length > 0
                ? ` · ${report.reporting_scopes.map(formatScopeLabel).join(' / ')}`
                : ''}
            </div>
            <h2 className="text-xl font-bold tracking-tight text-ink">{report.title}</h2>
            <p className="text-[12.5px] text-ink-muted">
              Generated {new Date(report.generated_at).toLocaleString()} · {dedupeDisplayMetrics(report.metrics || []).length} verified metrics
              {report.workflow_status ? ` · Workflow: ${report.workflow_status}` : ''}
              {report.partial_completion ? ' (incomplete)' : ''}
            </p>
            {(report.partial_completion || (report.missing_sections && report.missing_sections.length > 0) || (report.failed_stages && report.failed_stages.length > 0)) && (
              <div className="mt-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[12px] text-ink-secondary space-y-0.5">
                <div className="font-semibold text-ink">Partial report — some stages or sections are incomplete</div>
                {report.succeeded_stages && report.succeeded_stages.length > 0 && (
                  <div>Completed stages: {report.succeeded_stages.join(', ')}</div>
                )}
                {report.failed_stages && report.failed_stages.length > 0 && (
                  <div>Failed stages: {report.failed_stages.join(', ')}</div>
                )}
                {report.blocked_stages && report.blocked_stages.length > 0 && (
                  <div>Blocked stages: {report.blocked_stages.join(', ')}</div>
                )}
                {report.missing_sections && report.missing_sections.length > 0 && (
                  <div>Missing sections: {report.missing_sections.join(', ')}</div>
                )}
              </div>
            )}
          </header>

          {/* 1. Executive Summary */}
          <section className="space-y-2">
            <h3 className="text-[15px] font-semibold text-ink">1. Executive Summary</h3>
            <p className="text-[13.5px] text-ink-secondary leading-relaxed">
              {report.executive_summary.headline || UNAVAILABLE_LABEL}
            </p>
            {report.executive_summary.risk_summary && (
              <p className="text-[13px] text-ink-muted">{report.executive_summary.risk_summary}</p>
            )}
          </section>

          {/* 2. Financial Performance */}
          <section className="space-y-3">
            <h3 className="text-[15px] font-semibold text-ink">2. Financial Performance</h3>
            {report.financial_performance.length === 0 ? (
              <p className="text-[13px] text-ink-muted">{UNAVAILABLE_LABEL}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[13px] border-collapse">
                  <thead>
                    <tr className="border-b border-line text-[12px] text-ink-muted">
                      <th className="py-2 pr-4 font-semibold">Metric</th>
                      <th className="py-2 pr-4 font-semibold">Period</th>
                      <th className="py-2 pr-4 font-semibold">Scope</th>
                      <th className="py-2 text-right font-semibold">Value</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {dedupeDisplayMetrics(report.financial_performance).slice(0, 16).map((m, idx) => (
                      <tr key={idx}>
                        <td className="py-2 pr-4 font-medium text-ink">{humanizeMetricName(m.name)}</td>
                        <td className="py-2 pr-4 text-ink-secondary">{m.period}</td>
                        <td className="py-2 pr-4 text-ink-secondary">{formatScopeLabel(m.reporting_scope)}</td>
                        <td className="py-2 text-right num text-ink">{formatMetricValue(m)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* 3. Financial Position */}
          <section className="space-y-3">
            <h3 className="text-[15px] font-semibold text-ink">3. Financial Position</h3>
            {report.financial_position.length === 0 ? (
              <p className="text-[13px] text-ink-muted">{UNAVAILABLE_LABEL}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[13px] border-collapse">
                  <thead>
                    <tr className="border-b border-line text-[12px] text-ink-muted">
                      <th className="py-2 pr-4 font-semibold">Metric</th>
                      <th className="py-2 pr-4 font-semibold">Period</th>
                      <th className="py-2 pr-4 font-semibold">Scope</th>
                      <th className="py-2 text-right font-semibold">Value</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {dedupeDisplayMetrics(report.financial_position).slice(0, 16).map((m, idx) => (
                      <tr key={idx}>
                        <td className="py-2 pr-4 font-medium text-ink">{humanizeMetricName(m.name)}</td>
                        <td className="py-2 pr-4 text-ink-secondary">{m.period}</td>
                        <td className="py-2 pr-4 text-ink-secondary">{formatScopeLabel(m.reporting_scope)}</td>
                        <td className="py-2 text-right num text-ink">{formatMetricValue(m)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* 4. Ratio Analysis */}
          <section className="space-y-3">
            <h3 className="text-[15px] font-semibold text-ink">4. Ratio Analysis</h3>
            {report.ratios.filter(isRatioVerified).length === 0 ? (
              <p className="text-[13px] text-ink-muted">{UNAVAILABLE_LABEL}</p>
            ) : (
              <ul className="divide-y divide-line text-[13px]">
                {report.ratios.filter(isRatioVerified).slice(0, 12).map((r, i) => (
                  <li key={i} className="py-2 flex items-baseline justify-between gap-4">
                    <span className="font-medium text-ink">
                      {r.label || humanizeMetricName(r.name || r.metric_name)}
                      {r.period ? ` (${r.period})` : ''}
                    </span>
                    <span className="num font-semibold text-ink">
                      {r.formatted_value || `${Number(r.value).toFixed(2)}${r.unit ? ` ${r.unit}` : ''}`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {report.withheld_ratios && report.withheld_ratios.length > 0 && (
              <div className="pt-2 space-y-1.5">
                <h4 className="text-[12.5px] font-semibold text-amber-700 dark:text-amber-400">
                  Withheld / Needs Review ({report.withheld_ratios.length})
                </h4>
                <ul className="divide-y divide-line text-[12px] text-ink-muted">
                  {report.withheld_ratios.slice(0, 8).map((r, i) => (
                    <li key={i} className="py-1.5 flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-medium text-ink-secondary">
                        {r.label || humanizeMetricName(r.name || r.metric_name)}
                        {r.period ? ` (${r.period})` : ''}
                      </span>
                      <span>{r.reason || 'Anomaly or verification issue detected'}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          {/* 5. Year-over-Year Comparison */}
          <section className="space-y-3">
            <h3 className="text-[15px] font-semibold text-ink">5. Year-over-Year Comparison</h3>
            {!report.yoy_comparison?.comparisons?.length ? (
              <p className="text-[13px] text-ink-muted">
                {report.yoy_comparison?.summary_text || UNAVAILABLE_LABEL}
              </p>
            ) : (
              <ul className="divide-y divide-line text-[13px]">
                {report.yoy_comparison.comparisons.slice(0, 10).map((row, idx) => (
                  <li key={idx} className="py-2 flex items-baseline justify-between gap-4">
                    <span className="font-medium text-ink">{humanizeMetricName(row.metric)}</span>
                    <span className="num text-ink-secondary">
                      {row.previous_period || report.yoy_comparison.previous_period} →{' '}
                      {row.current_period || report.yoy_comparison.current_period} ·{' '}
                      <strong className="text-ink">{formatPercentChange(row.percentage_change ?? row.percent_change)}</strong>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 6. Risk Findings */}
          <section className="space-y-3">
            <h3 className="text-[15px] font-semibold text-ink">6. Risk Findings</h3>
            {!report.risk_analysis.findings_8part.length ? (
              <p className="text-[13px] text-ink-muted">
                {['failed', 'blocked', 'unavailable', 'not_run', 'skipped', 'error'].includes(
                  String(report.risk_analysis.status || '').trim().toLowerCase(),
                )
                  ? 'Risk analysis did not complete; risk status is unavailable.'
                  : 'No confirmed risk findings recorded.'}
              </p>
            ) : (
              <ul className="divide-y divide-line text-[13px]">
                {report.risk_analysis.findings_8part.slice(0, 10).map((f, idx) => (
                  <li key={idx} className="py-2.5 space-y-1">
                    <div className="font-medium text-ink">{f.title || f.issue}</div>
                    <div className="text-[12px] text-ink-muted">
                      {formatRiskClassificationLabel(normalizeRiskClassification(f))}
                      {f.severity ? ` · Severity: ${String(f.severity).toUpperCase()}` : ''}
                      {f.page !== null && f.page !== undefined ? ` · p. ${f.page}` : ''}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 7. Key Observations */}
          <section className="space-y-2">
            <h3 className="text-[15px] font-semibold text-ink">7. Key Observations</h3>
            {report.key_observations.length === 0 ? (
              <p className="text-[13px] text-ink-muted">{UNAVAILABLE_LABEL}</p>
            ) : (
              <ul className="list-disc pl-5 space-y-1.5 text-[13px] text-ink-secondary">
                {report.key_observations.map((obs, idx) => (
                  <li key={idx}>{obs}</li>
                ))}
              </ul>
            )}
          </section>

          {/* 8. Source References */}
          <section className="space-y-2">
            <h3 className="text-[15px] font-semibold text-ink">8. Source References</h3>
            {report.source_references.length === 0 ? (
              <p className="text-[13px] text-ink-muted">{UNAVAILABLE_LABEL}</p>
            ) : (
              <ul className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[12px] num text-ink-muted">
                {report.source_references.slice(0, 20).map((ref, idx) => (
                  <li key={idx} className="truncate">
                    {ref.source} · {ref.location}
                    {ref.period ? ` · ${ref.period}` : ''}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <footer className="pt-4 border-t border-line text-[12px] text-ink-muted">
            {report.disclaimer}
          </footer>
        </article>
      ) : null}

      <AiTrustEvaluationSection />
    </div>
  );
}
