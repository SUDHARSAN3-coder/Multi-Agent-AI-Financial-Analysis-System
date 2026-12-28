import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  BarChart3,
  ChevronDown,
  Maximize2,
  Minimize2,
  Minus,
  Send,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { queryChartBot } from '../lib/api.ts';
import type { ChartBotChartConfig, ChartBotQueryResponse, PageId } from '../types/marketpulse.ts';

interface FloatingChartBotProps {
  activePage: PageId;
  activeExecutionId: string | null;
  activeCompanyLabel: string;
  activeFilename?: string;
}

interface BotTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  response?: ChartBotQueryResponse;
  timestamp: string;
}

const STARTER_PROMPTS = [
  'Compare revenue and net profit over the available years.',
  'Plot the operating cash flow trend.',
  'Which risk findings have the highest severity?',
];

function ChartRenderer({ chart }: { chart: ChartBotChartConfig }) {
  if (!chart?.data?.length) return null;

  return (
    <div className="mt-2.5 rounded-md border border-line bg-surface p-3 space-y-2">
      <div className="flex items-baseline justify-between gap-2">
        <h4 className="text-[12.5px] font-semibold text-ink">{chart.title}</h4>
        <span className="text-[10.5px] text-ink-muted">{chart.unit_label}</span>
      </div>
      <div className="h-[190px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          {chart.type === 'line' ? (
            <LineChart data={chart.data} margin={{ top: 6, right: 10, left: -12, bottom: 4 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--mp-line)" />
              <XAxis dataKey="x" tick={{ fontSize: 10, fill: 'var(--mp-ink-muted)' }} />
              <YAxis tick={{ fontSize: 10, fill: 'var(--mp-ink-muted)' }} />
              <Tooltip contentStyle={{ backgroundColor: 'var(--mp-surface)', borderColor: 'var(--mp-line)', color: 'var(--mp-ink)', fontSize: 11 }} />
              <Legend wrapperStyle={{ fontSize: 10.5 }} />
              {chart.series.map((s) => (
                <Line key={s.key} type="monotone" dataKey={s.key} name={s.label} stroke={s.color} strokeWidth={2} dot={{ r: 3 }} />
              ))}
            </LineChart>
          ) : chart.type === 'pie' ? (
            <PieChart>
              <Tooltip contentStyle={{ backgroundColor: 'var(--mp-surface)', borderColor: 'var(--mp-line)', color: 'var(--mp-ink)', fontSize: 11 }} />
              <Legend wrapperStyle={{ fontSize: 10.5 }} />
              <Pie data={chart.data} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={64} label={false}>
                {chart.data.map((entry, idx) => (
                  <Cell key={idx} fill={String(entry.color || chart.series[0]?.color || '#287BFF')} />
                ))}
              </Pie>
            </PieChart>
          ) : chart.type === 'scatter' ? (
            <ScatterChart margin={{ top: 6, right: 10, left: -12, bottom: 4 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--mp-line)" />
              <XAxis type="number" dataKey="x" name={chart.x_label} tick={{ fontSize: 10, fill: 'var(--mp-ink-muted)' }} />
              <YAxis type="number" dataKey="y" name={chart.y_label} tick={{ fontSize: 10, fill: 'var(--mp-ink-muted)' }} />
              <Tooltip contentStyle={{ backgroundColor: 'var(--mp-surface)', borderColor: 'var(--mp-line)', color: 'var(--mp-ink)', fontSize: 11 }} />
              <Scatter name={chart.title} data={chart.data} fill={chart.series[0]?.color || '#287BFF'} />
            </ScatterChart>
          ) : (
            <BarChart data={chart.data} margin={{ top: 6, right: 10, left: -12, bottom: 16 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--mp-line)" />
              <XAxis dataKey="x" tick={{ fontSize: 9.5, fill: 'var(--mp-ink-muted)' }} interval={0} angle={-12} textAnchor="end" />
              <YAxis tick={{ fontSize: 10, fill: 'var(--mp-ink-muted)' }} />
              <Tooltip contentStyle={{ backgroundColor: 'var(--mp-surface)', borderColor: 'var(--mp-line)', color: 'var(--mp-ink)', fontSize: 11 }} />
              <Legend wrapperStyle={{ fontSize: 10.5 }} />
              {chart.series.map((s) => (
                <Bar key={s.key} dataKey={s.key} name={s.label} fill={s.color} radius={[3, 3, 0, 0]} />
              ))}
            </BarChart>
          )}
        </ResponsiveContainer>
      </div>
    </div>
  );
}

export function FloatingChartBot({
  activePage,
  activeExecutionId,
  activeCompanyLabel,
  activeFilename,
}: FloatingChartBotProps) {
  const [open, setOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [turns, setTurns] = useState<BotTurn[]>([]);
  const [showMetaId, setShowMetaId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open && !minimized) {
      setTimeout(() => inputRef.current?.focus(), 60);
    }
  }, [open, minimized]);

  useEffect(() => {
    if (open && !minimized) {
      listEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [turns, open, minimized, sending]);

  // Keyboard accessibility: Escape minimizes/closes drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && open) {
        if (minimized) setOpen(false);
        else setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, minimized]);

  const sendQuestion = async (raw: string) => {
    const q = raw.trim();
    if (!q || sending) return;
    setSending(true);
    setError('');
    const userTurn: BotTurn = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: q,
      timestamp: new Date().toISOString(),
    };
    setTurns((prev) => [...prev, userTurn]);
    setInput('');
    try {
      const res = await queryChartBot({
        question: q,
        execution_id: activeExecutionId,
        page_context: {
          activePage,
          activeCompanyLabel,
          activeFilename,
        },
      });
      setTurns((prev) => [
        ...prev,
        {
          id: `a_${Date.now()}`,
          role: 'assistant',
          content: res.answer,
          response: res,
          timestamp: new Date().toISOString(),
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reach ChartBot right now.');
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void sendQuestion(input);
  };

  // Closed state: persistent bottom-right floating ChartBot trigger button
  if (!open) {
    return (
      <button
        type="button"
        id="floating-chartbot-trigger"
        onClick={() => {
          setOpen(true);
          setMinimized(false);
        }}
        aria-label="Open ChartBot financial assistant"
        className="fixed bottom-5 right-5 z-40 inline-flex items-center gap-2 rounded-full bg-btn-primary px-4 py-2.5 text-[13px] font-semibold text-btn-primary-ink shadow-lg border border-line/40 hover:bg-btn-primary-hover transition-all cursor-pointer focus:outline-none focus:ring-2 focus:ring-focus"
      >
        <BarChart3 className="h-4 w-4 shrink-0" />
        <span>ChartBot</span>
        {turns.length > 0 && (
          <span className="ml-0.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-accent px-1 text-[10px] font-bold text-white tabular-nums">
            {turns.length}
          </span>
        )}
      </button>
    );
  }

  // Minimized pill header
  if (minimized) {
    return (
      <div
        id="floating-chartbot-minimized"
        className="fixed bottom-5 right-5 z-40 flex items-center gap-2 rounded-full bg-surface border border-line-strong px-3.5 py-2 shadow-lg"
      >
        <button
          type="button"
          onClick={() => setMinimized(false)}
          className="inline-flex items-center gap-2 text-[13px] font-semibold text-ink hover:text-accent cursor-pointer"
          aria-label="Restore ChartBot"
        >
          <BarChart3 className="h-4 w-4 text-accent" />
          <span>ChartBot</span>
          <span className="text-[11px] font-normal text-ink-muted">({turns.length})</span>
        </button>
        <button
          type="button"
          aria-label="Close ChartBot"
          onClick={() => setOpen(false)}
          className="rounded p-0.5 text-ink-muted hover:text-ink cursor-pointer"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  const panelSize = expanded
    ? 'fixed inset-3 sm:inset-auto sm:bottom-5 sm:right-5 sm:w-[min(780px,92vw)] sm:h-[min(82vh,760px)]'
    : 'fixed inset-x-3 bottom-3 h-[min(72vh,540px)] sm:inset-x-auto sm:bottom-5 sm:right-5 sm:w-[410px] sm:h-[min(76vh,580px)]';

  return (
    <section
      id="floating-chartbot-panel"
      role="dialog"
      aria-label="ChartBot Financial Assistant"
      aria-modal="false"
      className={`${panelSize} z-50 flex flex-col rounded-xl border border-line-strong bg-surface shadow-2xl overflow-hidden`}
    >
      {/* Header */}
      <header className="flex items-center justify-between gap-2 px-4 py-3 bg-surface-alt border-b border-line shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="flex h-7 w-7 items-center justify-center rounded-md bg-accent-soft text-accent-text shrink-0">
            <BarChart3 className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <div className="text-[13.5px] font-bold text-ink leading-tight">ChartBot</div>
            <div className="text-[10.5px] text-ink-muted truncate">
              {activeCompanyLabel
                ? `Context: ${activeCompanyLabel} · ${activePage}`
                : `Safe NL-to-SQL · ${activePage}`}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {turns.length > 0 && (
            <button
              type="button"
              title="Clear conversation"
              aria-label="Clear conversation"
              onClick={() => {
                setTurns([]);
                setError('');
              }}
              className="rounded p-1.5 text-ink-muted hover:bg-subtle hover:text-ink cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            title={expanded ? 'Restore size' : 'Expand ChartBot'}
            aria-label={expanded ? 'Restore size' : 'Expand ChartBot'}
            onClick={() => setExpanded((v) => !v)}
            className="rounded p-1.5 text-ink-muted hover:bg-subtle hover:text-ink cursor-pointer"
          >
            {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            title="Minimize ChartBot"
            aria-label="Minimize ChartBot"
            onClick={() => setMinimized(true)}
            className="rounded p-1.5 text-ink-muted hover:bg-subtle hover:text-ink cursor-pointer"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Close ChartBot"
            aria-label="Close ChartBot"
            onClick={() => setOpen(false)}
            className="rounded p-1.5 text-ink-muted hover:bg-subtle hover:text-ink cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* Message list */}
      <div className="flex-1 overflow-y-auto px-4 py-3.5 space-y-3.5 bg-canvas/50">
        {turns.length === 0 ? (
          <div className="py-4 space-y-3">
            <p className="text-[12.5px] text-ink-secondary leading-relaxed">
              Ask business and financial questions in plain English. ChartBot runs a validated
              read-only query workflow and plots charts strictly from verified records.
            </p>
            <div className="space-y-1.5">
              <div className="text-[10.5px] font-semibold uppercase tracking-wider text-ink-muted">
                Suggested Questions
              </div>
              {STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => void sendQuestion(prompt)}
                  className="block w-full text-left rounded-md border border-line bg-surface px-3 py-2 text-[12px] text-ink hover:border-accent hover:bg-accent-soft/40 transition-colors cursor-pointer"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          turns.map((turn) => (
            <div
              key={turn.id}
              className={`flex ${turn.role === 'user' ? 'justify-end' : 'justify-start'}`}
            >
              <div
                className={`max-w-[94%] rounded-lg px-3.5 py-2.5 text-[12.5px] leading-relaxed ${
                  turn.role === 'user'
                    ? 'bg-accent text-white'
                    : 'bg-surface border border-line text-ink w-full'
                }`}
              >
                <div className="whitespace-pre-wrap break-words">{turn.content}</div>

                {/* Chart from actual validated results */}
                {turn.response?.chart && <ChartRenderer chart={turn.response.chart} />}

                {/* Compact supporting table */}
                {turn.response?.data && turn.response.data.length > 0 && (
                  <div className="mt-2.5 overflow-x-auto rounded border border-line">
                    <table className="w-full text-left text-[11px] border-collapse">
                      <thead className="bg-surface-alt text-ink-muted border-b border-line">
                        <tr>
                          <th className="py-1.5 px-2 font-semibold">Metric / Finding</th>
                          <th className="py-1.5 px-2 font-semibold">Period</th>
                          <th className="py-1.5 px-2 font-semibold text-right">Value</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {turn.response.data.slice(0, 6).map((row, i) => (
                          <tr key={i}>
                            <td className="py-1 px-2 text-ink truncate max-w-[160px]">
                              {String(row.metric_name || row.title || '—').replace(/_/g, ' ')}
                            </td>
                            <td className="py-1 px-2 text-ink-muted whitespace-nowrap">
                              {String(row.period || '—')}
                            </td>
                            <td className="py-1 px-2 text-right font-medium text-ink tabular-nums whitespace-nowrap">
                              {row.metric_value_numeric !== undefined
                                ? `${Number(row.metric_value_numeric).toLocaleString()} ${String(row.unit || '')}`
                                : String(row.severity || '—')}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Citations */}
                {turn.response?.citations && turn.response.citations.length > 0 && (
                  <div className="mt-2 pt-1.5 border-t border-line text-[10.5px] text-ink-muted space-y-0.5">
                    {turn.response.citations.slice(0, 4).map((c) => (
                      <div key={c.id} className="truncate">
                        [{c.id}] {c.source}
                        {c.page != null ? ` · p.${c.page}` : ''}
                        {c.sheet ? ` · Sheet "${c.sheet}"` : ''}
                      </div>
                    ))}
                  </div>
                )}

                {/* Query execution status & SQL metadata toggle */}
                {turn.response?.query_meta && (
                  <div className="mt-2 pt-1.5 border-t border-line/70 flex flex-wrap items-center justify-between gap-2 text-[10px] text-ink-muted">
                    <span className="inline-flex items-center gap-1">
                      <ShieldCheck className="h-3 w-3 text-positive" />
                      {turn.response.status === 'blocked'
                        ? 'Blocked by security validator'
                        : `${turn.response.query_meta.row_count ?? 0} row(s) · ${turn.response.query_meta.execution_backend || 'none'}${turn.response.cache_hit ? ' · cached' : ''}`}
                    </span>
                    {turn.response.query_meta.validated_sql && (
                      <button
                        type="button"
                        onClick={() => setShowMetaId(showMetaId === turn.id ? null : turn.id)}
                        className="inline-flex items-center gap-0.5 text-accent-text hover:underline cursor-pointer"
                      >
                        SQL
                        <ChevronDown className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                )}

                {showMetaId === turn.id && turn.response?.query_meta?.validated_sql && (
                  <pre className="mt-1.5 rounded bg-surface-alt border border-line p-2 text-[10px] font-mono text-ink-secondary whitespace-pre-wrap break-all">
                    {turn.response.query_meta.validated_sql}
                  </pre>
                )}
              </div>
            </div>
          ))
        )}

        {sending && (
          <div className="flex justify-start">
            <div className="rounded-lg border border-line bg-surface px-3.5 py-2.5 text-[12px] text-ink-muted">
              Running validated query &amp; grounding check…
            </div>
          </div>
        )}

        <div ref={listEndRef} />
      </div>

      {/* Composer */}
      <form onSubmit={handleSubmit} className="border-t border-line bg-surface p-3 space-y-2 shrink-0">
        {error && (
          <p role="alert" className="text-[11.5px] font-medium text-danger">
            {error}
          </p>
        )}
        <div className="flex items-center gap-2">
          <input
            ref={inputRef}
            type="text"
            aria-label="Ask ChartBot a financial question"
            placeholder="Ask about revenue, trends, debt, margins…"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={sending}
            className="flex-1 min-w-0 rounded-md border border-line bg-canvas px-3 py-2 text-[12.5px] text-ink focus:border-accent focus:outline-none"
          />
          <button
            type="submit"
            disabled={sending || !input.trim()}
            aria-label="Send question to ChartBot"
            className="inline-flex items-center justify-center rounded-md bg-accent px-3 py-2 text-white hover:bg-accent-hover disabled:opacity-50 cursor-pointer shrink-0"
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        </div>
      </form>
    </section>
  );
}
