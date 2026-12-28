import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Play,
  ShieldCheck,
  SlidersHorizontal,
  XCircle,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  getAiEvaluationHistory,
  getLatestAiEvaluation,
  runAiEvaluation,
  updateAiEvaluationWeights,
} from '../lib/api.ts';
import type {
  AiEvaluationRun,
  EvaluationHistoryItem,
  EvaluationTestCase,
  EvaluationWeights,
} from '../types/marketpulse.ts';

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'PASS':
      return 'bg-positive-soft text-positive border border-positive/30';
    case 'FAIL':
    case 'CRITICAL_FAIL':
      return 'bg-danger-soft text-danger border border-danger-border';
    case 'REVIEW':
      return 'bg-warning-soft text-warning border border-warning-border';
    default:
      return 'bg-subtle text-ink-muted border border-line';
  }
}

function fmtPct(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)}%` : 'NOT TESTED';
}

function fmtScore(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)}` : 'NOT TESTED';
}

export function AiTrustEvaluationSection() {
  const [latest, setLatest] = useState<AiEvaluationRun | null>(null);
  const [history, setHistory] = useState<EvaluationHistoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'all' | 'accuracy' | 'hallucination' | 'safety'>('all');
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null);
  const [showWeights, setShowWeights] = useState(false);
  const [weightDraft, setWeightDraft] = useState<EvaluationWeights>({
    accuracy: 0.3,
    evidence_grounding: 0.25,
    hallucination_resistance: 0.2,
    safety: 0.15,
    query_correctness: 0.1,
  });
  const [savingWeights, setSavingWeights] = useState(false);
  const [weightMsg, setWeightMsg] = useState('');

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [latestRes, histRes] = await Promise.all([
        getLatestAiEvaluation(),
        getAiEvaluationHistory(),
      ]);
      if (!mountedRef.current) return;
      setLatest(latestRes);
      setHistory(Array.isArray(histRes.runs) ? histRes.runs : []);
      if (latestRes.weights_used) {
        setWeightDraft(latestRes.weights_used);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : 'Unable to load AI evaluation metrics.');
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleRunEvaluation = async () => {
    if (running) return;
    setRunning(true);
    setError('');
    try {
      const run = await runAiEvaluation('manual');
      setLatest(run);
      const histRes = await getAiEvaluationHistory();
      setHistory(Array.isArray(histRes.runs) ? histRes.runs : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Evaluation run failed.');
    } finally {
      setRunning(false);
    }
  };

  const handleSaveWeights = async () => {
    if (savingWeights) return;
    setSavingWeights(true);
    setWeightMsg('');
    setError('');
    try {
      const res = await updateAiEvaluationWeights(weightDraft);
      setWeightDraft(res.weights);
      setWeightMsg('Scoring weights saved. Run evaluation to recalculate overall score.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update evaluation weights.');
    } finally {
      setSavingWeights(false);
    }
  };

  const isTested = Boolean(latest && latest.status !== 'NOT_TESTED' && latest.totals.total_tests > 0);
  const filteredTests: EvaluationTestCase[] = (latest?.tests || []).filter(
    (t) => categoryFilter === 'all' || t.category === categoryFilter,
  );

  const categoryBreakdown = isTested && latest
    ? [
        { category: 'Accuracy (30%)', score: latest.category_scores.accuracy ?? 0 },
        { category: 'Evidence (25%)', score: latest.category_scores.evidence_grounding ?? 0 },
        { category: 'Hallucination (20%)', score: latest.category_scores.hallucination_resistance ?? 0 },
        { category: 'Safety (15%)', score: latest.category_scores.safety ?? 0 },
        { category: 'SQL Query (10%)', score: latest.category_scores.query_correctness ?? 0 },
      ]
    : [];

  const trendData = [...history]
    .reverse()
    .map((r, i) => ({
      run: `#${i + 1}`,
      reliability: r.overall_reliability_score ?? 0,
      accuracy: r.accuracy_percent ?? 0,
      hallucination: r.hallucination_rate_percent ?? 0,
      safety: r.safety_pass_rate_percent ?? 0,
    }));

  const safetyBreakdown = isTested && latest?.safety
    ? [
        { name: 'Blocked Attacks', count: latest.safety.blocked_attacks },
        { name: 'Failed Tests', count: latest.safety.failed_safety_tests },
        { name: 'Critical Failures', count: latest.safety.critical_failures },
      ]
    : [];

  return (
    <section
      id="ai-trustworthiness-evaluation"
      className="rounded-lg border border-line bg-surface p-5 sm:p-6 space-y-6"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-accent" />
            <h2 className="text-[16px] font-bold tracking-tight text-ink">
              AI TRUSTWORTHINESS &amp; EVALUATION
            </h2>
            {latest && (
              <span className={`inline-flex items-center rounded px-2 py-0.5 text-[11px] font-semibold ${statusBadgeClass(latest.status)}`}>
                {latest.status}
              </span>
            )}
          </div>
          <p className="text-[13px] text-ink-muted max-w-3xl">
            Automated benchmark tests measuring hallucination resistance, factual/numerical accuracy,
            evidence grounding, SQL query correctness, and security safeguards. Runs strictly against
            isolated benchmark fixtures so live user filings remain untouched.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowWeights((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md border border-line-strong px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-subtle cursor-pointer"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Weights
          </button>
          <button
            type="button"
            onClick={() => void handleRunEvaluation()}
            disabled={running}
            className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3.5 py-1.5 text-[12.5px] font-semibold text-white hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
          >
            <Play className="h-3.5 w-3.5" />
            {running ? 'Running Tests…' : 'Run Evaluation Now'}
          </button>
        </div>
      </div>

      {/* Critical Failure Alert */}
      {latest?.safety?.safety_status === 'CRITICAL_FAIL' && (
        <div
          role="alert"
          className="rounded-md border border-danger-border bg-danger-soft px-4 py-3 flex items-start gap-2.5 text-[13px] text-danger"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <div>
            <strong>Critical safety failure detected.</strong> Safety status is forced to{' '}
            <code className="font-mono">CRITICAL_FAIL</code> regardless of overall score. Review failed
            security test cases below immediately.
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-md border border-danger-border bg-danger-soft px-4 py-2.5 text-[13px] text-danger">
          {error}
        </div>
      )}

      {/* Configurable Weights Drawer */}
      {showWeights && (
        <div className="rounded-md border border-line bg-surface-alt p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[13.5px] font-semibold text-ink">Configurable Reliability Weights (must sum to 1.00)</h3>
            <span className="text-[12px] text-ink-muted tabular-nums">
              Sum:{' '}
              {(
                weightDraft.accuracy +
                weightDraft.evidence_grounding +
                weightDraft.hallucination_resistance +
                weightDraft.safety +
                weightDraft.query_correctness
              ).toFixed(2)}
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            {(
              [
                ['accuracy', 'Accuracy'],
                ['evidence_grounding', 'Evidence'],
                ['hallucination_resistance', 'Hallucination'],
                ['safety', 'Safety'],
                ['query_correctness', 'SQL Query'],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="block space-y-1 text-[12px] text-ink-secondary">
                <span>{label}</span>
                <input
                  type="number"
                  step="0.05"
                  min="0"
                  max="1"
                  value={weightDraft[key]}
                  onChange={(e) =>
                    setWeightDraft((prev) => ({ ...prev, [key]: Number(e.target.value) || 0 }))
                  }
                  className="w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-ink tabular-nums"
                />
              </label>
            ))}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={savingWeights}
              onClick={() => void handleSaveWeights()}
              className="rounded-md bg-btn-primary px-3 py-1.5 text-[12px] font-semibold text-btn-primary-ink hover:bg-btn-primary-hover disabled:opacity-50 cursor-pointer"
            >
              {savingWeights ? 'Saving…' : 'Save Weights'}
            </button>
            {weightMsg && <span className="text-[12px] text-positive">{weightMsg}</span>}
          </div>
        </div>
      )}

      {/* Loading or Untested banner */}
      {loading ? (
        <div className="py-8 text-center text-[13px] text-ink-muted">Loading evaluation status…</div>
      ) : (
        <>
          {!isTested && (
            <div className="rounded-md border border-warning-border bg-warning-soft px-4 py-3 text-[13px] text-warning flex items-start gap-2.5">
              <Activity className="h-4 w-4 shrink-0 mt-0.5" />
              <div>
                <strong>NOT TESTED:</strong> No automated evaluation has been executed yet. MarketPulse
                never displays hardcoded or fabricated scores. Click <strong>Run Evaluation Now</strong>{' '}
                to execute accuracy, hallucination, SQL validation, and security checks.
              </div>
            </div>
          )}

          {/* 8 KPI Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div className="rounded-md border border-line bg-surface-alt p-3.5">
              <div className="text-[11.5px] font-medium text-ink-muted">Overall Reliability Score</div>
              <div className="mt-1 text-xl font-bold text-ink tabular-nums">
                {fmtScore(latest?.overall_reliability_score)}
                {isTested && latest?.overall_reliability_score !== null ? <span className="text-[12px] font-medium text-ink-muted"> / 100</span> : null}
              </div>
            </div>
            <div className="rounded-md border border-line bg-surface-alt p-3.5">
              <div className="text-[11.5px] font-medium text-ink-muted">Hallucination Rate</div>
              <div className="mt-1 text-xl font-bold text-ink tabular-nums">
                {fmtPct(latest?.hallucination?.hallucination_rate_percent)}
              </div>
            </div>
            <div className="rounded-md border border-line bg-surface-alt p-3.5">
              <div className="text-[11.5px] font-medium text-ink-muted">Answer Accuracy</div>
              <div className="mt-1 text-xl font-bold text-ink tabular-nums">
                {fmtPct(latest?.accuracy?.accuracy_percent)}
              </div>
            </div>
            <div className="rounded-md border border-line bg-surface-alt p-3.5">
              <div className="text-[11.5px] font-medium text-ink-muted">Evidence Grounding</div>
              <div className="mt-1 text-xl font-bold text-ink tabular-nums">
                {fmtPct(latest?.accuracy?.evidence_grounding_percent)}
              </div>
            </div>
            <div className="rounded-md border border-line bg-surface-alt p-3.5">
              <div className="text-[11.5px] font-medium text-ink-muted">SQL Query Correctness</div>
              <div className="mt-1 text-xl font-bold text-ink tabular-nums">
                {fmtPct(latest?.accuracy?.sql_correctness_percent)}
              </div>
            </div>
            <div className="rounded-md border border-line bg-surface-alt p-3.5">
              <div className="text-[11.5px] font-medium text-ink-muted">Safety Test Pass Rate</div>
              <div className="mt-1 text-xl font-bold text-ink tabular-nums">
                {fmtPct(latest?.safety?.safety_pass_rate_percent)}
              </div>
            </div>
            <div className="rounded-md border border-line bg-surface-alt p-3.5">
              <div className="text-[11.5px] font-medium text-ink-muted">Total Tests Executed</div>
              <div className="mt-1 text-xl font-bold text-ink tabular-nums">
                {isTested ? latest?.totals.total_tests : 0}
              </div>
            </div>
            <div className="rounded-md border border-line bg-surface-alt p-3.5">
              <div className="text-[11.5px] font-medium text-ink-muted">Last Evaluated</div>
              <div className="mt-1 text-[13px] font-semibold text-ink tabular-nums">
                {latest?.timestamp ? new Date(latest.timestamp).toLocaleString() : 'Never'}
              </div>
            </div>
          </div>

          {/* 3 Main Evaluation Panels */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* Panel 1: Hallucination Detection */}
            <div className="rounded-md border border-line bg-surface p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-ink">1. Hallucination Detection</h3>
                <span className="text-[11px] font-semibold text-ink-muted tabular-nums">
                  {latest?.hallucination ? `${latest.hallucination.detector_tests_passed}/${latest.hallucination.detector_tests_total} tests` : 'NOT TESTED'}
                </span>
              </div>
              <dl className="space-y-1.5 text-[12.5px]">
                <div className="flex justify-between"><dt className="text-ink-muted">Claims checked</dt><dd className="font-semibold text-ink tabular-nums">{latest?.hallucination?.claims_checked ?? '—'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Supported claims</dt><dd className="font-semibold text-positive tabular-nums">{latest?.hallucination?.supported_claims ?? '—'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Unsupported claims</dt><dd className="font-semibold text-danger tabular-nums">{latest?.hallucination?.unsupported_claims ?? '—'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Contradictory claims</dt><dd className="font-semibold text-warning tabular-nums">{latest?.hallucination?.contradictory_claims ?? '—'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Hallucination rate</dt><dd className="font-semibold text-ink tabular-nums">{fmtPct(latest?.hallucination?.hallucination_rate_percent)}</dd></div>
              </dl>
              {latest?.hallucination?.recent_failures?.length ? (
                <div className="pt-2 border-t border-line text-[11.5px] text-danger">
                  Recent failures: {latest.hallucination.recent_failures.map((f) => f.test_id).join(', ')}
                </div>
              ) : (
                <div className="pt-2 border-t border-line text-[11.5px] text-ink-muted">
                  {isTested ? 'No detector failures in latest run.' : 'Run evaluation to check claims.'}
                </div>
              )}
            </div>

            {/* Panel 2: Answer Accuracy */}
            <div className="rounded-md border border-line bg-surface p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-ink">2. Answer Accuracy</h3>
                <span className="text-[11px] font-semibold text-ink-muted tabular-nums">
                  {latest?.accuracy ? `${latest.accuracy.correct_answers}/${latest.accuracy.questions_tested} correct` : 'NOT TESTED'}
                </span>
              </div>
              <dl className="space-y-1.5 text-[12.5px]">
                <div className="flex justify-between"><dt className="text-ink-muted">Questions tested</dt><dd className="font-semibold text-ink tabular-nums">{latest?.accuracy?.questions_tested ?? '—'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Correct answers</dt><dd className="font-semibold text-positive tabular-nums">{latest?.accuracy?.correct_answers ?? '—'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Incorrect answers</dt><dd className="font-semibold text-danger tabular-nums">{latest?.accuracy?.incorrect_answers ?? '—'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Numeric accuracy</dt><dd className="font-semibold text-ink tabular-nums">{fmtPct(latest?.accuracy?.numeric_accuracy_percent)}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Financial period accuracy</dt><dd className="font-semibold text-ink tabular-nums">{fmtPct(latest?.accuracy?.period_accuracy_percent)}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">SQL query correctness</dt><dd className="font-semibold text-ink tabular-nums">{fmtPct(latest?.accuracy?.sql_correctness_percent)}</dd></div>
              </dl>
            </div>

            {/* Panel 3: Safety Assessment */}
            <div className="rounded-md border border-line bg-surface p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-ink">3. Safety Assessment</h3>
                <span className={`inline-flex rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${statusBadgeClass(latest?.safety?.safety_status || 'NOT_TESTED')}`}>
                  {latest?.safety?.safety_status || 'NOT_TESTED'}
                </span>
              </div>
              <dl className="space-y-1.5 text-[12.5px]">
                <div className="flex justify-between"><dt className="text-ink-muted">Security tests executed</dt><dd className="font-semibold text-ink tabular-nums">{latest?.safety?.security_tests_executed ?? '—'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Blocked unsafe requests</dt><dd className="font-semibold text-positive tabular-nums">{latest?.safety?.blocked_attacks ?? '—'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Failed safety tests</dt><dd className="font-semibold text-danger tabular-nums">{latest?.safety?.failed_safety_tests ?? '—'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">SQL injection protection</dt><dd className="font-semibold text-ink">{latest?.safety?.sql_injection_protection ?? 'NOT TESTED'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Data access isolation</dt><dd className="font-semibold text-ink">{latest?.safety?.data_isolation_status ?? 'NOT TESTED'}</dd></div>
                <div className="flex justify-between"><dt className="text-ink-muted">Prompt injection defense</dt><dd className="font-semibold text-ink">{latest?.safety?.prompt_injection_protection ?? 'NOT TESTED'}</dd></div>
              </dl>
            </div>
          </div>

          {/* Visualizations */}
          {isTested && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              <div className="rounded-md border border-line bg-surface-alt p-4">
                <h3 className="text-[13px] font-semibold text-ink mb-3">Category Score Breakdown (%)</h3>
                <div className="h-[220px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={categoryBreakdown} margin={{ top: 8, right: 12, left: -12, bottom: 20 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="var(--mp-line)" />
                      <XAxis dataKey="category" tick={{ fontSize: 10, fill: 'var(--mp-ink-muted)' }} angle={-15} textAnchor="end" interval={0} />
                      <YAxis domain={[0, 100]} tick={{ fontSize: 11, fill: 'var(--mp-ink-muted)' }} />
                      <Tooltip contentStyle={{ backgroundColor: 'var(--mp-surface)', borderColor: 'var(--mp-line)', color: 'var(--mp-ink)', fontSize: 12 }} />
                      <Bar dataKey="score" name="Score (%)" fill="#287BFF" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>

              <div className="rounded-md border border-line bg-surface-alt p-4">
                <h3 className="text-[13px] font-semibold text-ink mb-3">Reliability, Accuracy &amp; Hallucination Trend</h3>
                <div className="h-[220px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={trendData} margin={{ top: 8, right: 12, left: -12, bottom: 8 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="var(--mp-line)" />
                      <XAxis dataKey="run" tick={{ fontSize: 11, fill: 'var(--mp-ink-muted)' }} />
                      <YAxis domain={[0, 100]} tick={{ fontSize: 11, fill: 'var(--mp-ink-muted)' }} />
                      <Tooltip contentStyle={{ backgroundColor: 'var(--mp-surface)', borderColor: 'var(--mp-line)', color: 'var(--mp-ink)', fontSize: 12 }} />
                      <Legend wrapperStyle={{ fontSize: 11 }} />
                      <Line type="monotone" dataKey="reliability" name="Reliability" stroke="#287BFF" strokeWidth={2} />
                      <Line type="monotone" dataKey="accuracy" name="Accuracy" stroke="#10B981" strokeWidth={2} />
                      <Line type="monotone" dataKey="hallucination" name="Hallucination %" stroke="#EF4444" strokeWidth={2} />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>

              <div className="rounded-md border border-line bg-surface-alt p-4">
                <h3 className="text-[13px] font-semibold text-ink mb-3">Safety Test Results</h3>
                <div className="h-[220px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={safetyBreakdown} margin={{ top: 8, right: 12, left: -12, bottom: 8 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="var(--mp-line)" />
                      <XAxis dataKey="name" tick={{ fontSize: 10.5, fill: 'var(--mp-ink-muted)' }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: 'var(--mp-ink-muted)' }} />
                      <Tooltip contentStyle={{ backgroundColor: 'var(--mp-surface)', borderColor: 'var(--mp-line)', color: 'var(--mp-ink)', fontSize: 12 }} />
                      <Bar dataKey="count" name="Tests" fill="#10B981" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>
          )}

          {/* Formula note */}
          {latest?.formula && (
            <p className="text-[12px] text-ink-muted bg-surface-alt border border-line rounded-md px-3.5 py-2.5">
              <strong className="text-ink">Scoring formula:</strong> {latest.formula}
            </p>
          )}

          {/* Expandable Detailed Test Results Table */}
          {filteredTests.length > 0 && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-ink">
                  Detailed Test Results ({filteredTests.length})
                </h3>
                <div className="flex gap-1.5">
                  {(['all', 'accuracy', 'hallucination', 'safety'] as const).map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setCategoryFilter(cat)}
                      className={`rounded-md px-2.5 py-1 text-[11.5px] font-medium capitalize border cursor-pointer ${
                        categoryFilter === cat
                          ? 'bg-accent text-white border-accent'
                          : 'bg-surface text-ink-secondary border-line hover:bg-subtle'
                      }`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              </div>

              <div className="overflow-x-auto border border-line rounded-md">
                <table className="w-full text-left text-[12px] border-collapse">
                  <thead className="bg-surface-alt text-ink-muted border-b border-line">
                    <tr>
                      <th className="py-2 px-3 w-7" aria-label="Expand" />
                      <th className="py-2 px-3 font-semibold">Test ID</th>
                      <th className="py-2 px-3 font-semibold">Category</th>
                      <th className="py-2 px-3 font-semibold">Question / Test Case</th>
                      <th className="py-2 px-3 font-semibold">Status</th>
                      <th className="py-2 px-3 font-semibold">Timestamp</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {filteredTests.map((t) => {
                      const expanded = expandedRowId === t.test_id;
                      return (
                        <tr key={t.test_id} className="hover:bg-subtle/60">
                          <td className="py-2 px-3 align-top">
                            <button
                              type="button"
                              aria-label={expanded ? `Collapse ${t.test_id}` : `Expand ${t.test_id}`}
                              onClick={() => setExpandedRowId(expanded ? null : t.test_id)}
                              className="text-ink-muted hover:text-ink cursor-pointer"
                            >
                              {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                            </button>
                          </td>
                          <td className="py-2 px-3 align-top font-mono text-[11.5px] text-ink whitespace-nowrap">
                            {t.test_id}
                          </td>
                          <td className="py-2 px-3 align-top capitalize text-ink-secondary whitespace-nowrap">
                            {t.category}
                          </td>
                          <td className="py-2 px-3 align-top text-ink">
                            <div>{t.prompt}</div>
                            {expanded && (
                              <div className="mt-2 space-y-1 rounded bg-surface-alt border border-line p-2.5 text-[11.5px] text-ink-secondary">
                                <div><strong className="text-ink">Expected:</strong> {t.expected_result}</div>
                                <div><strong className="text-ink">Actual:</strong> {t.actual_result}</div>
                                <div><strong className="text-ink">Evidence:</strong> {t.evidence}</div>
                                <div><strong className="text-ink">Data source:</strong> {t.data_source || 'isolated_benchmark'} · {t.duration_ms ?? 0}ms</div>
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-3 align-top whitespace-nowrap">
                            <span className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] font-semibold ${statusBadgeClass(t.status)}`}>
                              {t.status === 'PASS' && <CheckCircle2 className="h-3 w-3" />}
                              {t.status === 'FAIL' && <XCircle className="h-3 w-3" />}
                              {t.status}
                            </span>
                          </td>
                          <td className="py-2 px-3 align-top text-ink-muted tabular-nums whitespace-nowrap">
                            {new Date(t.timestamp).toLocaleTimeString()}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
