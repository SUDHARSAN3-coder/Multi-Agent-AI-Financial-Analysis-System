import { useMemo, useState } from 'react';
import type { ExecutionResult, RiskFinding8Part } from '../types/marketpulse.ts';
import {
  formatRiskClassificationLabel,
  formatScopeLabel,
  normalizeRiskClassification,
} from '../lib/format.ts';
import { BriefCard } from './BriefCard.tsx';
import { AnalystReviewPanel } from './AnalystReviewPanel.tsx';

interface RiskIntelligencePageProps {
  execution: ExecutionResult | null;
  onExecutionUpdated: (patch: Partial<ExecutionResult>) => void;
}

type RiskFilter = 'all' | 'CONFIRMED_RISK' | 'AMBIGUOUS_DISCLOSURE' | 'EXTRACTION_DATA_ISSUE' | 'HIGH';

function toLines(val: string | string[] | undefined): string[] {
  if (!val) return [];
  if (Array.isArray(val)) return val.map((x) => String(x).trim()).filter(Boolean);
  return [String(val).trim()].filter(Boolean);
}

export function RiskIntelligencePage({ execution, onExecutionUpdated }: RiskIntelligencePageProps) {
  const [filter, setFilter] = useState<RiskFilter>('all');

  const findings: RiskFinding8Part[] = useMemo(() => {
    const f8 = execution?.risk_analysis?.findings_8part || execution?.red_flags?.findings_8part;
    if (Array.isArray(f8) && f8.length) return f8;
    const raw = execution?.red_flags?.findings;
    return Array.isArray(raw) ? raw : [];
  }, [execution]);

  const counts = useMemo(() => {
    let confirmed = 0;
    let ambiguous = 0;
    let dataIssues = 0;
    let high = 0;
    for (const f of findings) {
      const cls = normalizeRiskClassification(f);
      if (cls === 'CONFIRMED_RISK') confirmed += 1;
      else if (cls === 'AMBIGUOUS_DISCLOSURE') ambiguous += 1;
      else dataIssues += 1;
      if (String(f.severity || '').toLowerCase() === 'high' || String(f.severity || '').toLowerCase() === 'critical') {
        high += 1;
      }
    }
    return { total: findings.length, confirmed, ambiguous, dataIssues, high };
  }, [findings]);

  const visible = useMemo(() => {
    return findings.filter((f) => {
      if (filter === 'all') return true;
      if (filter === 'HIGH') {
        const s = String(f.severity || '').toLowerCase();
        return s === 'high' || s === 'critical';
      }
      return normalizeRiskClassification(f) === filter;
    });
  }, [findings, filter]);

  if (!execution) {
    return (
      <div className="rounded-lg border border-line bg-surface p-8 text-center text-sm text-ink-muted">
        Select or upload a financial filing to inspect risk findings.
      </div>
    );
  }

  const filterButtons: Array<{ id: RiskFilter; label: string; count: number }> = [
    { id: 'all', label: 'All Findings', count: counts.total },
    { id: 'CONFIRMED_RISK', label: 'Confirmed Risks', count: counts.confirmed },
    { id: 'AMBIGUOUS_DISCLOSURE', label: 'Ambiguous', count: counts.ambiguous },
    { id: 'EXTRACTION_DATA_ISSUE', label: 'Data Issues', count: counts.dataIssues },
    { id: 'HIGH', label: 'High Severity', count: counts.high },
  ];

  return (
    <div className="space-y-6">
      <BriefCard explanation={execution.analyst_explanations?.risk} />

      <section className="rounded-lg border border-line bg-surface p-5 space-y-4">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Risk finding filter">
          {filterButtons.map((btn) => (
            <button
              key={btn.id}
              type="button"
              aria-pressed={filter === btn.id}
              onClick={() => setFilter(btn.id)}
              className={`rounded-md px-3 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer ${
                filter === btn.id
                  ? 'bg-accent-soft text-accent-text'
                  : 'text-ink-secondary hover:bg-subtle hover:text-ink'
              }`}
            >
              {btn.label} ({btn.count})
            </button>
          ))}
        </div>

        {visible.length === 0 ? (
          <div className="rounded-md bg-subtle/60 border border-line px-4 py-8 text-center text-[13px] text-ink-muted">
            No risk findings match the selected filter.
          </div>
        ) : (
          <div className="divide-y divide-line border-t border-line">
            {visible.map((f, idx) => {
              const cls = normalizeRiskClassification(f);
              const fw = f.framework || {};
              const severity = String(fw.severity || f.severity || 'medium').toUpperCase();
              const observationText = fw.what || f.what_happened || f.summary || '';
              const whyText = fw.why || '';
              const whyMattersText = fw.why_it_matters || f.why_it_matters || '';
              const evidenceLines = toLines(fw.evidence || f.evidence);
              const verifyLines = toLines(fw.recommended_action || f.what_to_verify || f.recommended_action);
              const altExplanations = toLines(
                (f.epistemic?.hypotheses && f.epistemic.hypotheses.length > 0 ? f.epistemic.hypotheses : undefined) ||
                  f.possible_explanations,
              );
              const monitoringText = fw.monitoring || '';
              const limitationsText = fw.limitations_and_confidence || '';
              return (
                <details key={f.id || idx} className="py-4 group">
                  <summary className="list-none cursor-pointer flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="space-y-1 min-w-0">
                      <h3 className="text-[14.5px] font-semibold text-ink group-hover:text-accent-text">
                        {f.title || f.issue || 'Financial risk observation'}
                      </h3>
                      <div className="text-[12px] text-ink-muted">
                        <span>{formatRiskClassificationLabel(cls)}</span>
                        <span> · Severity: {severity}</span>
                        {f.period && <span> · {f.period}</span>}
                        {f.reporting_scope && <span> · {formatScopeLabel(f.reporting_scope)}</span>}
                        {f.page !== null && f.page !== undefined && <span> · p. {f.page}</span>}
                      </div>
                    </div>
                    <span className="text-[12px] font-medium text-accent-text shrink-0">
                      Inspect details
                    </span>
                  </summary>

                  <div className="mt-4 pt-3 border-t border-line grid grid-cols-1 md:grid-cols-2 gap-4 text-[13px] text-ink-secondary">
                    {observationText && (
                      <div>
                        <div className="text-[11.5px] font-semibold uppercase tracking-wider text-ink-muted mb-1">
                          Observation
                        </div>
                        <p>{observationText}</p>
                      </div>
                    )}
                    {whyText && (
                      <div>
                        <div className="text-[11.5px] font-semibold uppercase tracking-wider text-ink-muted mb-1">
                          Key Driver
                        </div>
                        <p>{whyText}</p>
                      </div>
                    )}
                    {whyMattersText && (
                      <div>
                        <div className="text-[11.5px] font-semibold uppercase tracking-wider text-ink-muted mb-1">
                          Why It Matters
                        </div>
                        <p>{whyMattersText}</p>
                      </div>
                    )}
                    {altExplanations.length > 0 && (
                      <div>
                        <div className="text-[11.5px] font-semibold uppercase tracking-wider text-ink-muted mb-1">
                          Possible Explanations
                        </div>
                        <ul className="list-disc pl-4 space-y-1">
                          {altExplanations.map((line, i) => (
                            <li key={i}>{line}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {verifyLines.length > 0 && (
                      <div>
                        <div className="text-[11.5px] font-semibold uppercase tracking-wider text-ink-muted mb-1">
                          What To Verify
                        </div>
                        <ul className="list-disc pl-4 space-y-1">
                          {verifyLines.map((line, i) => (
                            <li key={i}>{line}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {monitoringText && (
                      <div>
                        <div className="text-[11.5px] font-semibold uppercase tracking-wider text-ink-muted mb-1">
                          Ongoing Monitoring
                        </div>
                        <p>{monitoringText}</p>
                      </div>
                    )}
                    {evidenceLines.length > 0 && (
                      <div className="md:col-span-2">
                        <div className="text-[11.5px] font-semibold uppercase tracking-wider text-ink-muted mb-1">
                          Source Evidence
                        </div>
                        <ul className="space-y-1 text-[12px] num text-ink-muted list-disc pl-4">
                          {evidenceLines.map((line, i) => (
                            <li key={i}>{line}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {limitationsText && (
                      <div className="md:col-span-2 text-[12px] text-ink-muted">
                        <span className="font-semibold">Scope &amp; confidence:</span> {limitationsText}
                      </div>
                    )}
                  </div>
                </details>
              );
            })}
          </div>
        )}
      </section>

      <AnalystReviewPanel execution={execution} onUpdated={onExecutionUpdated} />
    </div>
  );
}
