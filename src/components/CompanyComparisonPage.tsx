import { useEffect, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { compareCompanies, getYoYComparison, listComparisonDocuments } from '../lib/api.ts';
import type {
  ComparisonResponse,
  ComparisonRow,
  EligibleComparisonDocument,
  ExecutionResult,
} from '../types/marketpulse.ts';
import {
  countDecimalPlaces,
  formatPercentChange,
  formatScopeLabel,
  humanizeMetricName,
  parseNumericValue,
  UNAVAILABLE_LABEL,
} from '../lib/format.ts';
import { BriefCard } from './BriefCard.tsx';
import { useTheme } from '../lib/theme.tsx';

interface CompanyComparisonPageProps {
  execution: ExecutionResult | null;
}

function getRowValues(row: ComparisonRow) {
  const prev = parseNumericValue(row.previous_value ?? row.left?.original_value ?? row.left?.value);
  const curr = parseNumericValue(row.current_value ?? row.right?.original_value ?? row.right?.value);
  const abs = row.absolute_change ?? (prev !== null && curr !== null ? curr - prev : null);
  const pct = row.percentage_change ?? row.percent_change ?? (prev !== null && prev !== 0 && curr !== null ? ((curr - prev) / Math.abs(prev)) * 100 : null);
  const unit = row.unit || row.left?.unit || row.right?.unit || '';
  const currency = row.currency || row.left?.currency || row.right?.currency || '';
  return { prev, curr, abs, pct, unit, currency };
}

export function CompanyComparisonPage({ execution }: CompanyComparisonPageProps) {
  const { resolvedTheme, chartColors } = useTheme();
  const [mode, setMode] = useState<'yoy' | 'peer'>('yoy');
  const [docs, setDocs] = useState<EligibleComparisonDocument[]>([]);

  const [yoy, setYoy] = useState<ComparisonResponse | null>(null);
  const [prevPeriod, setPrevPeriod] = useState('');
  const [currPeriod, setCurrPeriod] = useState('');
  const [scope, setScope] = useState('');

  const [leftDocId, setLeftDocId] = useState('');
  const [rightDocId, setRightDocId] = useState('');
  const [peerPeriod, setPeerPeriod] = useState('');
  const [peerScope, setPeerScope] = useState('consolidated');
  const [peerResult, setPeerResult] = useState<ComparisonResponse | null>(null);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    void listComparisonDocuments()
      .then((list) => {
        if (cancelled) return;
        setDocs(list);
        if (list.length >= 1) setLeftDocId((prev) => prev || list[0].document_id);
        if (list.length >= 2) setRightDocId((prev) => prev || list[1].document_id);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to load comparable filings.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [execution?.execution_id]);

  useEffect(() => {
    if (!execution) {
      setYoy(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    void getYoYComparison(execution.execution_id, {
      previousPeriod: prevPeriod || undefined,
      currentPeriod: currPeriod || undefined,
      scope: scope || undefined,
    })
      .then((res) => {
        if (!cancelled) setYoy(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to load year-over-year comparison.');
          setYoy(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [execution?.execution_id, prevPeriod, currPeriod, scope]);

  // Reset manual period picks when switching documents
  useEffect(() => {
    setPrevPeriod('');
    setCurrPeriod('');
    setScope('');
  }, [execution?.execution_id]);

  const leftDoc = docs.find((d) => d.document_id === leftDocId);
  const rightDoc = docs.find((d) => d.document_id === rightDocId);
  const sharedPeriods = leftDoc && rightDoc
    ? leftDoc.periods.filter((p) => rightDoc.periods.includes(p))
    : [];

  useEffect(() => {
    if (sharedPeriods.length && !sharedPeriods.includes(peerPeriod)) {
      setPeerPeriod(sharedPeriods[sharedPeriods.length - 1]);
    }
  }, [leftDocId, rightDocId, docs]);

  const runPeerCompare = async () => {
    if (loading) return;
    if (!leftDocId || !rightDocId || leftDocId === rightDocId || !peerPeriod) {
      setError('Select two different filings with a shared reporting period.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await compareCompanies({
        mode: 'companies',
        left_document_id: leftDocId,
        right_document_id: rightDocId,
        period: peerPeriod,
        scope: peerScope || undefined,
      });
      setPeerResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Comparison failed.');
    } finally {
      setLoading(false);
    }
  };

  if (!execution) {
    return (
      <div className="rounded-lg border border-line bg-surface p-8 text-center text-sm text-ink-muted">
        Select or upload a financial filing to compare financial periods or peer companies.
      </div>
    );
  }

  const activeResult = mode === 'yoy' ? yoy : peerResult;
  const rows = (activeResult?.comparisons || []).filter((r) => r.status !== 'incomparable' && r.status !== 'excluded');
  const excluded = [
    ...(activeResult?.incomparable_metrics || []),
    ...(activeResult?.excluded_metrics || []),
    ...(activeResult?.comparisons || [])
      .filter((r) => r.status === 'incomparable' || r.status === 'excluded')
      .map((r) => ({ metric: r.metric, reason: r.reason || 'Incompatible period, unit, or scope' })),
  ];

  const leftColLabel =
    mode === 'yoy'
      ? activeResult?.previous_period || 'Previous Period'
      : leftDoc?.company_name || leftDoc?.filename || 'Company A';
  const rightColLabel =
    mode === 'yoy'
      ? activeResult?.current_period || 'Current Period'
      : rightDoc?.company_name || rightDoc?.filename || 'Company B';

  const RATIO_CHART_EXCLUDE = /ratio|margin|roe|roa|roce|eps|yield|turnover|coverage|debt_to_equity/i;
  const chartData = rows
    .map((row) => {
      if (RATIO_CHART_EXCLUDE.test(String(row.metric || ''))) return null;
      const { prev, curr } = getRowValues(row);
      if (prev === null || curr === null) return null;
      const label = humanizeMetricName(row.metric)
        .replace("Shareholders' Equity", 'Equity')
        .replace('Operating Revenue', 'Revenue')
        .replace('Net Profit (PAT)', 'Net Profit');
      return {
        metric: label,
        [leftColLabel]: prev,
        [rightColLabel]: curr,
      };
    })
    .filter(Boolean)
    .slice(0, 6) as Array<Record<string, string | number>>;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5" role="group" aria-label="Comparison mode">
          <button
            type="button"
            aria-pressed={mode === 'yoy'}
            onClick={() => {
              setMode('yoy');
              setError('');
            }}
            className={`rounded-md px-3.5 py-1.5 text-[13px] font-semibold cursor-pointer ${
              mode === 'yoy' ? 'bg-accent-soft text-accent-text' : 'text-ink-secondary hover:bg-subtle'
            }`}
          >
            Year-over-Year
          </button>
          <button
            type="button"
            aria-pressed={mode === 'peer'}
            onClick={() => {
              setMode('peer');
              setError('');
            }}
            className={`rounded-md px-3.5 py-1.5 text-[13px] font-semibold cursor-pointer ${
              mode === 'peer' ? 'bg-accent-soft text-accent-text' : 'text-ink-secondary hover:bg-subtle'
            }`}
          >
            Company vs. Company
          </button>
        </div>

        {mode === 'yoy' && (yoy?.available_periods?.length || yoy?.available_scopes?.length) ? (
          <div className="flex flex-wrap items-center gap-2">
            {(yoy?.available_periods?.length || 0) > 0 && (
              <>
                <select
                  aria-label="Previous period"
                  value={prevPeriod || yoy?.previous_period || ''}
                  onChange={(e) => setPrevPeriod(e.target.value)}
                  className="rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-ink"
                >
                  {yoy?.available_periods?.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
                <span className="text-[12px] text-ink-muted">to</span>
                <select
                  aria-label="Current period"
                  value={currPeriod || yoy?.current_period || ''}
                  onChange={(e) => setCurrPeriod(e.target.value)}
                  className="rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-ink"
                >
                  {yoy?.available_periods?.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </>
            )}
            {(yoy?.available_scopes?.length || 0) > 0 && (
              <select
                aria-label="Reporting scope"
                value={scope || yoy?.selected_scope || ''}
                onChange={(e) => setScope(e.target.value)}
                className="rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-ink"
              >
                {yoy?.available_scopes?.map((s) => (
                  <option key={s} value={s}>
                    {formatScopeLabel(s)}
                  </option>
                ))}
              </select>
            )}
          </div>
        ) : null}
      </div>

      {mode === 'peer' && (
        <section className="rounded-lg border border-line bg-surface p-5 space-y-4">
          <h2 className="text-[15px] font-semibold text-ink">Compare Two Filings</h2>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <select
              aria-label="First filing"
              value={leftDocId}
              onChange={(e) => setLeftDocId(e.target.value)}
              className="rounded-md border border-line bg-surface px-3 py-2 text-[12.5px] text-ink"
            >
              <option value="">Select filing A</option>
              {docs.map((d) => (
                <option key={d.document_id} value={d.document_id}>
                  {d.company_name || d.filename}
                </option>
              ))}
            </select>
            <select
              aria-label="Second filing"
              value={rightDocId}
              onChange={(e) => setRightDocId(e.target.value)}
              className="rounded-md border border-line bg-surface px-3 py-2 text-[12.5px] text-ink"
            >
              <option value="">Select filing B</option>
              {docs.map((d) => (
                <option key={d.document_id} value={d.document_id}>
                  {d.company_name || d.filename}
                </option>
              ))}
            </select>
            <select
              aria-label="Shared reporting period"
              value={peerPeriod}
              onChange={(e) => setPeerPeriod(e.target.value)}
              className="rounded-md border border-line bg-surface px-3 py-2 text-[12.5px] text-ink"
            >
              {sharedPeriods.length === 0 ? (
                <option value="">No shared period</option>
              ) : (
                sharedPeriods.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))
              )}
            </select>
            <div className="flex gap-2">
              <select
                aria-label="Peer reporting scope"
                value={peerScope}
                onChange={(e) => setPeerScope(e.target.value)}
                className="flex-1 rounded-md border border-line bg-surface px-2.5 py-2 text-[12.5px] text-ink"
              >
                <option value="consolidated">Consolidated</option>
                <option value="standalone">Standalone</option>
              </select>
              <button
                type="button"
                disabled={loading || sharedPeriods.length === 0}
                onClick={() => void runPeerCompare()}
                className="rounded-md bg-accent px-3.5 py-2 text-[12.5px] font-semibold text-white hover:bg-accent-hover disabled:opacity-50 cursor-pointer shrink-0"
              >
                Compare
              </button>
            </div>
          </div>
          {docs.length < 2 && (
            <p className="text-[12.5px] text-ink-muted">
              Upload at least two company filings with a shared annual period to run peer comparison.
            </p>
          )}
        </section>
      )}

      {error && (
        <p role="alert" className="rounded-md bg-danger-soft border border-danger-border px-4 py-2.5 text-[13px] text-danger">
          {error}
        </p>
      )}

      {activeResult?.analyst_explanation && (
        <BriefCard explanation={activeResult.analyst_explanation} />
      )}

      {loading ? (
        <div className="rounded-lg border border-line bg-surface p-8 text-center text-[13px] text-ink-muted">
          Loading comparison…
        </div>
      ) : rows.length > 0 ? (
        <>
          {chartData.length > 0 && (
            <section className="rounded-lg border border-line bg-surface p-5 space-y-4">
              <h2 className="text-[15px] font-semibold text-ink">
                Side-by-Side Comparison ({leftColLabel} vs. {rightColLabel})
              </h2>
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke={chartColors.grid} vertical={false} />
                    <XAxis dataKey="metric" tick={{ fill: chartColors.tick, fontSize: 11 }} axisLine={{ stroke: chartColors.axis }} tickLine={false} />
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
                    <Legend wrapperStyle={{ fontSize: '12px', color: chartColors.tick }} />
                    <Bar
                      dataKey={leftColLabel}
                      fill={resolvedTheme === 'dark' ? chartColors.primary : chartColors.neutral}
                      radius={[4, 4, 0, 0]}
                    />
                    <Bar
                      dataKey={rightColLabel}
                      fill={resolvedTheme === 'dark' ? chartColors.secondary : chartColors.primary}
                      radius={[4, 4, 0, 0]}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </section>
          )}

          <section className="rounded-lg border border-line bg-surface p-5 space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-[15px] font-semibold text-ink">Verified Comparison Table</h2>
              {activeResult?.selected_scope && (
                <span className="text-[12px] text-ink-muted">
                  Scope: {formatScopeLabel(activeResult.selected_scope)}
                </span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[13px] border-collapse">
                <thead>
                  <tr className="border-b border-line text-[12px] text-ink-muted">
                    <th className="py-2.5 pr-4 font-semibold">Metric</th>
                    <th className="py-2.5 pr-4 font-semibold text-right">{leftColLabel}</th>
                    <th className="py-2.5 pr-4 font-semibold text-right">{rightColLabel}</th>
                    <th className="py-2.5 pr-4 font-semibold text-right">Change</th>
                    <th className="py-2.5 font-semibold text-right">% Change</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {rows.map((row, idx) => {
                    const { prev, curr, abs, pct, currency, unit } = getRowValues(row);
                    const suffix = [currency, unit].filter(Boolean).join(' ');
                    const prevDec = countDecimalPlaces(row.previous_value ?? row.left?.original_value ?? row.left?.value);
                    const currDec = countDecimalPlaces(row.current_value ?? row.right?.original_value ?? row.right?.value);
                    const absDec = Math.max(2, Math.min(6, Math.max(prevDec, currDec)));
                    return (
                      <tr key={`${row.metric}-${idx}`} className="hover:bg-subtle/40">
                        <td className="py-2.5 pr-4 font-medium text-ink">
                          {row.label || humanizeMetricName(row.metric)}
                        </td>
                        <td className="py-2.5 pr-4 text-right num text-ink-secondary whitespace-nowrap">
                          {prev !== null
                            ? `${prev.toLocaleString(undefined, { minimumFractionDigits: prevDec, maximumFractionDigits: Math.max(2, prevDec) })} ${suffix}`.trim()
                            : '—'}
                        </td>
                        <td className="py-2.5 pr-4 text-right num font-medium text-ink whitespace-nowrap">
                          {curr !== null
                            ? `${curr.toLocaleString(undefined, { minimumFractionDigits: currDec, maximumFractionDigits: Math.max(2, currDec) })} ${suffix}`.trim()
                            : '—'}
                        </td>
                        <td className="py-2.5 pr-4 text-right num text-ink-secondary whitespace-nowrap">
                          {abs !== null
                            ? `${abs > 0 ? '+' : ''}${abs.toLocaleString(undefined, { maximumFractionDigits: absDec })}`
                            : '—'}
                        </td>
                        <td
                          className={`py-2.5 text-right num font-semibold whitespace-nowrap ${
                            pct === null
                              ? 'text-ink-muted'
                              : pct > 0
                                ? 'text-positive'
                                : pct < 0
                                  ? 'text-danger'
                                  : 'text-ink-secondary'
                          }`}
                        >
                          {formatPercentChange(pct)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </>
      ) : (
        <section className="rounded-lg border border-line bg-surface p-8 text-center space-y-1.5">
          <div className="text-[14px] font-medium text-ink">{UNAVAILABLE_LABEL}</div>
          {activeResult?.summary_text && (
            <p className="text-[13px] text-ink-muted max-w-xl mx-auto">
              {activeResult.summary_text}
            </p>
          )}
        </section>
      )}

      {excluded.length > 0 && (
        <section className="rounded-lg border border-line bg-surface p-5 space-y-2.5">
          <h3 className="text-[13.5px] font-semibold text-ink">
            Excluded or Incomparable Metrics ({excluded.length})
          </h3>
          <ul className="divide-y divide-line text-[12.5px]">
            {excluded.slice(0, 12).map((item, i) => (
              <li key={i} className="py-2 flex flex-wrap justify-between gap-2">
                <span className="font-medium text-ink">{humanizeMetricName(item.metric)}</span>
                <span className="text-ink-muted">{item.reason || 'Incompatible inputs'}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
