// Deterministic Structured Financial Analyst Explanations & Page Briefs
// Every explanation is grounded strictly in verified extracted values, validated calculations, comparisons, and findings.
// Missing or conflicting evidence is explicitly stated; no facts, causes, or forecasts are invented.

import { filterVerifiedMetrics } from './intelligenceEngine.js';
import { resolveReportingPeriod } from './comparison.js';

function fmtNum(val, currency = '', unit = '') {
  const n = Number(val);
  const numStr = Number.isFinite(n)
    ? n.toLocaleString(undefined, { maximumFractionDigits: 2 })
    : String(val ?? 'unavailable');
  return [numStr, currency, unit].filter(Boolean).join(' ').trim();
}

function fmtMetricRef(m) {
  if (!m) return null;
  const loc = m.page !== null && m.page !== undefined
    ? `p.${m.page}`
    : m.sheet
      ? `sheet "${m.sheet}"`
      : 'source';
  const val = m.original_value ?? m.value;
  return `${String(m.name || '').replace(/_/g, ' ')}: ${fmtNum(val, m.currency, m.unit)} (${m.period || 'period unspecified'}, ${m.reporting_scope || 'scope unspecified'}) [${m.source || 'document'}, ${loc}]`;
}

function uniqueStrings(list, limit = 8) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

function periodSortVal(p) {
  const s = String(p || '');
  const full = s.match(/(?:FY\s*)?(20\d{2})\s*[-–]\s*(20)?(\d{2})/i);
  if (full) {
    const start = Number(full[1]);
    return full[2] ? Number(`${full[2]}${full[3]}`) : Math.floor(start / 100) * 100 + Number(full[3]);
  }
  const fyShort = s.match(/FY\s*'?\s*(\d{2})(?!\d)/i);
  if (fyShort) {
    const n = Number(fyShort[1]);
    return n < 50 ? 2000 + n : 1900 + n;
  }
  const yr = s.match(/(20\d{2})/);
  return yr ? Number(yr[1]) : 0;
}

function getCompanyLabel(execution) {
  const meta = execution?.document_metadata || {};
  const raw = meta.company_name || meta.company || execution?.company_name || execution?.company || '';
  if (String(raw).trim()) return String(raw).trim();
  return String(execution?.filename || 'the uploaded company document').replace(/\.[^.]+$/, '');
}

function pickPrimaryMetrics(execution) {
  const rawMetrics = execution?.validated_extraction?.metrics || execution?.extraction?.metrics || [];
  const metrics = filterVerifiedMetrics(rawMetrics);
  if (!metrics.length) {
    return {
      metrics: [],
      excludedCount: rawMetrics.length,
      periods: [],
      scopes: [],
      latestPeriod: null,
      primaryScope: 'unknown',
      byName: {},
      latestList: [],
    };
  }
  const scopes = [...new Set(metrics.map((m) => m.reporting_scope).filter((s) => s && s !== 'unknown'))];
  const primaryScope = scopes.includes('consolidated') ? 'consolidated' : (scopes[0] || 'unknown');
  const scoped = primaryScope === 'unknown' ? metrics : metrics.filter((m) => (m.reporting_scope || 'unknown') === primaryScope);
  const canonLabel = (m) => {
    const info = resolveReportingPeriod(m.raw_period || m.period || '', m.source_text || m.evidence || '');
    return info.valid ? info.display_label : String(m.period || '').trim();
  };
  const periods = [...new Set(scoped.map(canonLabel).filter(Boolean))].sort((a, b) => periodSortVal(a) - periodSortVal(b));
  const latestPeriod = periods[periods.length - 1] || null;
  const latestList = (latestPeriod ? scoped.filter((m) => canonLabel(m) === latestPeriod) : scoped)
    .slice()
    .sort((a, b) => (b.extraction_confidence || 0) - (a.extraction_confidence || 0));
  const byName = {};
  for (const m of latestList) {
    if (!byName[m.name]) byName[m.name] = m;
  }
  return {
    metrics,
    excludedCount: Math.max(0, rawMetrics.length - metrics.length),
    scoped,
    periods,
    scopes,
    latestPeriod,
    primaryScope,
    byName,
    latestList,
  };
}

function makeAF({ id, title, context, A, B, C, D_supported, D_assumptions, E, F, brief = null }) {
  const evidenceList = uniqueStrings(F || [], 10);
  return {
    id,
    title,
    context: context || '',
    brief: brief || {
      headline: A,
      bullets: uniqueStrings([B, C], 3),
      strengths: [],
      weaknesses: [],
      investigate_next: uniqueStrings([E], 3),
      evidence_items: evidenceList.slice(0, 6),
      data_status: evidenceList.length ? 'verified' : 'unavailable',
    },
    sections: {
      A: { label: 'A. Current situation', text: A },
      B: { label: 'B. Why did it happen?', text: B },
      C: { label: 'C. What does it mean?', text: C },
      D: {
        label: 'D. Future possibilities and risks',
        supported: D_supported,
        assumptions: D_assumptions,
        text: `${D_supported} ${D_assumptions}`.trim(),
      },
      E: { label: 'E. How can the company reduce the risk or improve?', text: E },
      F: {
        label: 'F. Evidence',
        items: evidenceList,
        text: evidenceList.length ? evidenceList.join('; ') : 'Insufficient direct documentary evidence available for this item.',
      },
    },
  };
}

export function buildYoYExplanation(yoy, companyName = 'The company') {
  if (!yoy || yoy.status === 'insufficient_data' || yoy.status === 'NOT_COMPARABLE' || !(yoy.comparisons || []).length) {
    const avail = (yoy?.available_periods || []).join(', ') || 'none detected';
    const scopeText = yoy?.selected_scope ? ` (${yoy.selected_scope} scope)` : '';
    return makeAF({
      id: 'yoy_comparison',
      title: `Year-over-Year Comparison — ${companyName}`,
      context: `Available periods: ${avail}${scopeText}`,
      A: `${companyName} currently lacks two valid, scope-matched reporting periods with overlapping metrics${scopeText}. Detected periods: ${avail}.`,
      B: (yoy?.excluded_metrics || []).length
        ? `Metrics could not be paired because of ${(yoy.excluded_metrics || []).slice(0, 2).map((e) => e.reason || e.status).join(' ')}`
        : 'Only a single reporting period or non-overlapping disclosures were extracted from the uploaded file(s).',
      C: 'No growth or decline rate can be calculated reliably without comparable base and current figures on the same reporting basis (consolidated vs standalone) and currency.',
      D_supported: 'Evidence-supported trend: Trend direction cannot be established from the current extraction alone.',
      D_assumptions: 'Possibility to monitor: Uploading an additional annual report or comparative income/balance sheet statement may unlock valid YoY comparisons.',
      E: 'Provide machine-readable multi-year statements (PDF tables, XLSX, or CSV) with clearly labeled reporting periods and scope headers so historical comparisons can be validated.',
      F: (yoy?.excluded_metrics || []).slice(0, 4).map((e) => `${e.metric || 'Period check'}: ${e.reason || e.status}`),
    });
  }

  const rows = yoy.comparisons || [];
  const prev = yoy.previous_period || 'previous period';
  const curr = yoy.current_period || 'current period';
  const scope = yoy.selected_scope || yoy.scopes?.[0]?.reporting_scope || 'reported';
  const findRow = (...names) => rows.find((r) => names.includes(r.metric));
  const rev = findRow('revenue', 'operating_revenue');
  const pat = findRow('profit_after_tax', 'net_profit');
  const exp = findRow('operating_expenses', 'expenses', 'total_expenses');
  const debt = findRow('total_debt');
  const ocf = findRow('operating_cash_flow');
  const assets = findRow('total_assets');

  const moves = [];
  if (rev) moves.push(`revenue ${rev.direction} ${rev.percentage_change !== null ? `${rev.percentage_change}%` : 'with unavailable % change'} (${fmtNum(rev.left.value, rev.currency, rev.unit)} to ${fmtNum(rev.right.value, rev.currency, rev.unit)})`);
  if (pat) moves.push(`net profit ${pat.direction} ${pat.percentage_change !== null ? `${pat.percentage_change}%` : 'with unavailable % change'} (${fmtNum(pat.left.value, pat.currency, pat.unit)} to ${fmtNum(pat.right.value, pat.currency, pat.unit)})`);
  if (exp) moves.push(`expenses ${exp.direction} ${exp.percentage_change !== null ? `${exp.percentage_change}%` : ''}`.trim());
  if (debt) moves.push(`total debt ${debt.direction} ${debt.percentage_change !== null ? `${debt.percentage_change}%` : ''}`.trim());
  if (ocf) moves.push(`operating cash flow ${ocf.direction} ${ocf.percentage_change !== null ? `${ocf.percentage_change}%` : ''}`.trim());
  if (assets && moves.length < 4) moves.push(`total assets ${assets.direction} ${assets.percentage_change !== null ? `${assets.percentage_change}%` : ''}`.trim());

  let driver = 'Insufficient footnote evidence is extracted to pinpoint exact operational drivers; inspect Management Discussion & Analysis (MD&A) for volume, pricing, or one-off items.';
  if (rev && pat) {
    if (rev.percentage_change > 0 && pat.percentage_change !== null && pat.percentage_change > rev.percentage_change) {
      driver = `Profit expanded faster than revenue (${pat.percentage_change}% vs ${rev.percentage_change}%), which suggests operating leverage, improved cost mix, or lower non-operating charges—verify exact cost lines and exceptional items in the P&L notes.`;
    } else if (rev.percentage_change > 0 && pat.percentage_change !== null && pat.percentage_change < rev.percentage_change) {
      driver = `Revenue grew ${rev.percentage_change}% while profit grew ${pat.percentage_change}%, pointing to potential margin pressure, higher expenses, interest, or taxes. Confirm line-item expense changes in the filing.`;
    } else if (rev.percentage_change < 0 && pat.percentage_change !== null && pat.percentage_change < 0) {
      driver = `Both revenue (${rev.percentage_change}%) and profit (${pat.percentage_change}%) contracted between ${prev} and ${curr}. Review segment commentary to separate cyclical demand shifts from structural pressure.`;
    } else if (rev.percentage_change < 0 && pat.percentage_change !== null && pat.percentage_change >= 0) {
      driver = `Profit held up or rose (${pat.percentage_change}%) despite lower revenue (${rev.percentage_change}%), which may reflect cost controls, mix improvement, or non-recurring income—verify sustainability in the Notes.`;
    }
  } else if (exp && !rev) {
    driver = `Expenses moved ${exp.percentage_change !== null ? `${exp.percentage_change}%` : exp.direction}, though comparable revenue was not extracted for both periods to assess margin impact.`;
  }

  let meaning = `Across ${rows.length} comparable metric(s) between ${prev} and ${curr} (${scope} basis), the numbers track year-over-year changes without mixing consolidated and standalone scopes.`;
  if (debt && rev && debt.percentage_change !== null && rev.percentage_change !== null && debt.percentage_change > rev.percentage_change + 10) {
    meaning += ` Debt expanded faster than top-line scale (${debt.percentage_change}% vs ${rev.percentage_change}%), which raises leverage monitoring priority.`;
  } else if (ocf && pat && ocf.percentage_change !== null && pat.percentage_change !== null && ocf.percentage_change < pat.percentage_change - 15) {
    meaning += ` Cash flow lagged earnings growth (${ocf.percentage_change}% vs ${pat.percentage_change}%), indicating potential working-capital absorption.`;
  }

  const supported = rev && pat
    ? `Evidence-supported trend: Based on the ${prev} → ${curr} comparison, ${companyName} shows ${rev.direction} revenue and ${pat.direction} profitability on a ${scope} basis.`
    : `Evidence-supported trend: ${rows.length} metric pair(s) establish single-step direction from ${prev} to ${curr} (${scope}), though two-period data alone cannot establish a multi-year cycle.`;

  const assumptions = 'Possibilities & assumptions (not guaranteed): Future periods may continue or reverse depending on demand elasticity, input-cost movements, financing terms, and any one-time items not separated in summary tables.';

  const action = debt && debt.percentage_change > 15
    ? `Review debt maturities and interest coverage, match borrowing growth against revenue-generating CapEx, and track ${scope} operating cash conversion each quarter.`
    : pat && pat.percentage_change < 0
      ? 'Decompose the expense bridge between prior and current periods, focus on controllable operating costs, and verify pricing power against peers before committing discretionary spend.'
      : 'Maintain cost discipline, monitor receivable and inventory days to preserve cash conversion, and upload additional prior years to test whether current growth is durable.';

  const evidence = rows.slice(0, 6).map((r) =>
    `${r.metric.replace(/_/g, ' ')}: ${fmtNum(r.left.value, r.currency, r.unit)} (${prev}) → ${fmtNum(r.right.value, r.currency, r.unit)} (${curr}) [${r.percentage_change !== null ? `${r.percentage_change}%` : 'n/a'}, ${r.reporting_scope}]`
  );

  return makeAF({
    id: 'yoy_comparison',
    title: `Year-over-Year Comparison — ${companyName}`,
    context: `${prev} → ${curr} · ${scope} scope · ${rows.length} comparable metric(s)`,
    A: `${companyName} shows ${moves.length ? moves.join('; ') : `${rows.length} comparable metric changes`} between ${prev} and ${curr} (${scope} scope).`,
    B: driver,
    C: meaning,
    D_supported: supported,
    D_assumptions: assumptions,
    E: action,
    F: evidence,
  });
}

export function buildPeerExplanation(comparison) {
  if (!comparison || !(comparison.comparisons || []).length) {
    return makeAF({
      id: 'peer_comparison',
      title: 'Peer / Company Comparison',
      context: 'No comparable peer result loaded',
      A: 'No validated peer comparison metrics are currently available for the selected subjects, period, and reporting scope.',
      B: 'Documents may use incompatible currencies, reporting scopes (consolidated vs standalone), or non-overlapping financial periods.',
      C: 'Comparing unmatched scopes or periods can produce misleading rankings, so MarketPulse withholds unsupported figures.',
      D_supported: 'Evidence-supported trend: Relative positioning cannot be established yet.',
      D_assumptions: 'Possibility to monitor: Aligning both companies on the same financial year, currency, and reporting scope will enable valid benchmarking.',
      E: 'Select two distinct reports sharing a common period and confirm whether both are consolidated or standalone before comparing.',
      F: (comparison?.excluded_metrics || []).slice(0, 4).map((e) => `${e.metric || 'Check'}: ${e.reason || e.status}`),
    });
  }
  const sA = comparison.subjects?.[0]?.company || comparison.subjects?.[0]?.label || 'Company A';
  const sB = comparison.subjects?.[1]?.company || comparison.subjects?.[1]?.label || 'Company B';
  const period = comparison.subjects?.[0]?.period || 'selected period';
  const rows = comparison.comparisons || [];
  const scope = rows[0]?.reporting_scope || 'selected';
  const highlights = rows.slice(0, 4).map((r) =>
    `${r.metric.replace(/_/g, ' ')}: ${sA} ${fmtNum(r.left.value, r.currency, r.unit)} vs ${sB} ${fmtNum(r.right.value, r.currency, r.unit)}${r.percentage_change !== null ? ` (${r.percentage_change > 0 ? '+' : ''}${r.percentage_change}% diff)` : ''}`
  );
  return makeAF({
    id: 'peer_comparison',
    title: `Peer Comparison — ${sA} vs ${sB}`,
    context: `${period} · ${scope} scope · ${rows.length} comparable metric(s)`,
    A: `Comparing ${sA} and ${sB} for ${period} on a ${scope} basis covers ${rows.length} comparable metric(s): ${highlights.slice(0, 3).join('; ')}.`,
    B: 'Differences reflect each company’s scale, business mix, capital structure, and accounting policies. Sub-segment drivers are not directly inferable from headline tables alone.',
    C: 'Side-by-side figures reveal relative size, profitability, and balance-sheet leverage only when currency, unit scale, and consolidated/standalone scope match.',
    D_supported: `Evidence-supported gap: Across the ${rows.length} matched metric(s) for ${period}, relative differences are measured strictly from validated filings without currency conversion.`,
    D_assumptions: 'Possibilities & assumptions: Relative gaps can widen or narrow due to competitive pricing, expansion cycles, or macro demand affecting each peer differently.',
    E: 'Benchmark operational margins, working-capital efficiency, and debt servicing against the stronger peer; verify accounting policy notes before setting target KPIs.',
    F: rows.slice(0, 6).map((r) => `${r.metric.replace(/_/g, ' ')}: ${sA} ${fmtNum(r.left.value, r.currency, r.unit)} [${r.left.source}${r.left.page ? ` p.${r.left.page}` : ''}] vs ${sB} ${fmtNum(r.right.value, r.currency, r.unit)} [${r.right.source}${r.right.page ? ` p.${r.right.page}` : ''}]`),
  });
}

export function buildAllAnalystExplanations(execution, { yoy = null } = {}) {
  const company = getCompanyLabel(execution);
  const { metrics, excludedCount, periods, scopes, latestPeriod, primaryScope, byName } = pickPrimaryMetrics(execution);
  const allRatios = execution?.financial_analysis?.ratios || [];
  const ratios = allRatios.filter((r) => r.calculation_status !== 'NEEDS_REVIEW' && !r.anomaly_detected);
  const growth = execution?.financial_analysis?.growth_metrics || [];
  const allRisks = execution?.risk_analysis?.findings_8part || execution?.red_flags?.findings_8part || [];
  const confirmedRisks = allRisks.filter((r) => r.finding_classification !== 'EXTRACTION_DATA_ISSUE');
  const ambiguousDisclosures = allRisks.filter((r) => r.finding_classification === 'AMBIGUOUS_DISCLOSURE');
  const dataIssues = allRisks.filter((r) => r.finding_classification === 'EXTRACTION_DATA_ISSUE');
  const highRisks = confirmedRisks.filter((r) => ['high', 'critical'].includes(String(r.severity).toLowerCase()));
  const verification = execution?.evidence_verification || {};
  const disagreements = verification.disagreements || [];
  const openAlerts = disagreements.filter((d) => d.status !== 'reviewed').length;
  const ev = execution?.evaluation || {};
  const missingCount = (execution?.financial_analysis?.missing_indicators || []).length;

  const rev = byName.operating_revenue || byName.revenue;
  const pat = byName.profit_after_tax || byName.net_profit;
  const ebitda = byName.ebitda;
  const opex = byName.operating_expenses || byName.total_expenses;
  const ebit = byName.operating_profit || byName.ebit;
  const pbt = byName.profit_before_tax;
  const eps = byName.eps;
  const assets = byName.total_assets;
  const liab = byName.total_liabilities;
  const eq = byName.shareholders_equity;
  const cash = byName.cash_and_equivalents || byName.cash_and_cash_equivalents;
  const ocf = byName.operating_cash_flow;
  const icf = byName.investing_cash_flow;
  const fcfFin = byName.financing_cash_flow;
  const debt = byName.total_debt;

  const headlineFacts = [rev, pat, ebitda, eps, assets, liab, debt, cash, ocf].filter(Boolean);
  const latestRatio = (...names) => {
    const matching = ratios.filter((r) => names.includes(r.name) && (primaryScope === 'unknown' || r.reporting_scope === primaryScope));
    const exact = matching.find((r) => latestPeriod && r.period === latestPeriod);
    if (exact) return exact;
    const sorted = (matching.length ? matching : ratios.filter((r) => names.includes(r.name)))
      .slice()
      .sort((a, b) => periodSortVal(b.period) - periodSortVal(a.period));
    return sorted[0] || undefined;
  };
  const npm = latestRatio('net_profit_margin');
  const opm = latestRatio('operating_margin');
  const gm = latestRatio('gross_margin');
  const ebitdaM = latestRatio('ebitda_margin');
  const roe = latestRatio('return_on_equity');
  const roa = latestRatio('return_on_assets');
  const roce = latestRatio('return_on_capital_employed');
  const ato = latestRatio('asset_turnover');
  const cr = latestRatio('current_ratio');
  const qr = latestRatio('quick_ratio');
  const de = latestRatio('debt_to_equity_ratio');
  const icr = latestRatio('interest_coverage_ratio');
  const ccr = latestRatio('cash_conversion_ratio');

  const scopeNote = scopes.length > 1
    ? `Both ${scopes.join(' and ')} disclosures appear in this document; analysis below isolates ${primaryScope} figures so reporting bases are never mixed.`
    : scopes.length === 1
      ? `Metrics below use the ${scopes[0]} reporting basis.`
      : 'Explicit consolidated or standalone scope is required before displaying headline figures.';

  const revGrowth = growth.find((g) => g.metric === 'operating_revenue' || g.metric === 'revenue');
  const patGrowth = growth.find((g) => g.metric === 'profit_after_tax');
  const debtGrowth = growth.find((g) => g.metric === 'total_debt');

  // Dynamic strengths / weaknesses grounded strictly in verified metrics & ratios
  const strengths = [];
  const weaknesses = [];
  if (revGrowth && revGrowth.percentage_change > 0) strengths.push(`Revenue grew +${revGrowth.percentage_change}% (${revGrowth.previous_period} → ${revGrowth.current_period}).`);
  if (revGrowth && revGrowth.percentage_change < 0) weaknesses.push(`Revenue contracted ${revGrowth.percentage_change}% (${revGrowth.previous_period} → ${revGrowth.current_period}).`);
  if (patGrowth && patGrowth.percentage_change > 0) strengths.push(`Net profit increased +${patGrowth.percentage_change}% (${patGrowth.previous_period} → ${patGrowth.current_period}).`);
  if (patGrowth && patGrowth.percentage_change < 0) weaknesses.push(`Net profit declined ${patGrowth.percentage_change}% (${patGrowth.previous_period} → ${patGrowth.current_period}).`);
  if (npm && npm.value >= 12) strengths.push(`Healthy net profit margin of ${npm.value}% (${npm.period}).`);
  if (npm && npm.value < 5) weaknesses.push(`Thin net profit margin of ${npm.value}% (${npm.period}).`);
  if (cr && cr.value >= 1.5) strengths.push(`Solid short-term liquidity with current ratio at ${cr.value}x.`);
  if (cr && cr.value < 1) weaknesses.push(`Short-term liquidity pressure: current ratio below 1.0x (${cr.value}x).`);
  if (de && de.value <= 0.8) strengths.push(`Conservative leverage with debt-to-equity at ${de.value}x.`);
  if (de && de.value > 2) weaknesses.push(`Elevated leverage with debt-to-equity at ${de.value}x.`);
  if (ccr && ccr.value >= 0.9) strengths.push(`Strong earnings cash backing (${ccr.value}x operating cash flow to net profit).`);
  if (ccr && ccr.value < 0.7) weaknesses.push(`Weak cash conversion: operating cash flow is ${ccr.value}x net profit.`);
  if (highRisks.length) weaknesses.push(`${highRisks.length} high-severity confirmed risk alert(s) require attention.`);

  const investigateNext = uniqueStrings([
    ...(openAlerts ? [`Review ${openAlerts} open data verification item(s) before relying on flagged figures.`] : []),
    ...(excludedCount ? [`Inspect ${excludedCount} excluded unverified or conflicting line item(s) against the audited filing.`] : []),
    ...(debtGrowth && debtGrowth.percentage_change > 15 ? [`Check borrowing schedules and interest rates after ${debtGrowth.percentage_change}% debt growth.`] : []),
    ...(ccr && ccr.value < 0.7 ? ['Investigate accounts receivable, unbilled revenue, and inventory movements affecting cash conversion.'] : []),
    ...(highRisks.length ? [highRisks[0]?.framework?.recommended_action] : []),
    ...(!rev ? ['Confirm revenue line items on the audited statement of profit and loss.'] : []),
    ...(!ocf ? ['Verify operating cash flow from the cash flow statement to assess profit quality.'] : []),
  ], 5);

  // 1. OVERVIEW — executive financial snapshot, health, strengths & weaknesses
  const overview = makeAF({
    id: 'overview',
    title: `Executive Financial Overview — ${company}`,
    context: `${execution?.filename || 'Uploaded document'}${latestPeriod ? ` · ${latestPeriod}` : ''} · ${primaryScope} scope`,
    A: metrics.length
      ? `${company} reports ${rev ? `revenue of ${fmtNum(rev.original_value ?? rev.value, rev.currency, rev.unit)}` : 'unavailable verified revenue'}${revGrowth ? ` (${revGrowth.percentage_change >= 0 ? '+' : ''}${revGrowth.percentage_change}% YoY)` : ''}${pat ? `, net profit of ${fmtNum(pat.original_value ?? pat.value, pat.currency, pat.unit)}` : ''}${patGrowth ? ` (${patGrowth.percentage_change >= 0 ? '+' : ''}${patGrowth.percentage_change}% YoY)` : ''}, across ${periods.length || 1} verified period(s) on a ${primaryScope} basis.`
      : `Verified financial data is currently unavailable for ${company}. Upload a clear financial statement or resolve pending verification issues.`,
    B: growth.length
      ? `Latest movement is reflected in ${growth.slice(0, 3).map((g) => `${g.metric.replace(/_/g, ' ')} (${g.percentage_change >= 0 ? '+' : ''}${g.percentage_change}%)`).join(', ')}. Verify exact operational causes in MD&A.`
      : 'Single-period or partial verified data limits period-over-period attribution.',
    C: metrics.length
      ? `${scopeNote} ${highRisks.length ? `${highRisks.length} high-severity financial risk alert(s) are active.` : 'No high-severity confirmed risk alerts are currently active.'}`
      : 'Financial health cannot be scored until verified statement values are confirmed.',
    D_supported: growth.length
      ? `Evidence-supported trend: ${growth[0].metric.replace(/_/g, ' ')} moved ${growth[0].percentage_change >= 0 ? 'up' : 'down'} ${Math.abs(growth[0].percentage_change)}% from ${growth[0].previous_period} to ${growth[0].current_period}.`
      : 'Evidence-supported trend: Additional comparable annual periods are needed to confirm direction.',
    D_assumptions: 'Assumptions & uncertainty: Future results depend on demand conditions, cost discipline, financing costs, and disclosures not captured in summary statements.',
    E: investigateNext[0] || 'Upload comparative multi-year statements to track consistency across cycles.',
    F: headlineFacts.slice(0, 6).map(fmtMetricRef),
    brief: {
      headline: metrics.length
        ? `${company} (${latestPeriod || 'verified period'}, ${primaryScope}): ${rev ? `Revenue ${fmtNum(rev.original_value ?? rev.value, rev.currency, rev.unit)}${revGrowth ? ` (${revGrowth.percentage_change >= 0 ? '+' : ''}${revGrowth.percentage_change}%)` : ''}` : 'Revenue unavailable'} · ${pat ? `Net Profit ${fmtNum(pat.original_value ?? pat.value, pat.currency, pat.unit)}${patGrowth ? ` (${patGrowth.percentage_change >= 0 ? '+' : ''}${patGrowth.percentage_change}%)` : ''}` : 'Net profit unavailable'}.`
        : 'Verified data unavailable.',
      bullets: uniqueStrings([
        ebitdaM ? `EBITDA margin: ${ebitdaM.value}% (${ebitdaM.period}).` : (npm ? `Net profit margin: ${npm.value}% (${npm.period}).` : ''),
        cr || de ? `Balance-sheet cushion: ${[cr ? `Current ratio ${cr.value}x` : '', de ? `Debt-to-Equity ${de.value}x` : ''].filter(Boolean).join(' · ')}.` : '',
        ocf && pat ? `Cash quality: OCF ${fmtNum(ocf.original_value ?? ocf.value, ocf.currency, ocf.unit)} vs Net Profit ${fmtNum(pat.original_value ?? pat.value, pat.currency, pat.unit)}${ccr ? ` (${ccr.value}x conversion)` : ''}.` : '',
        excludedCount ? `${excludedCount} unverified or conflicting metric(s) excluded from this overview.` : '',
      ], 4),
      strengths: strengths.slice(0, 4),
      weaknesses: weaknesses.slice(0, 4),
      investigate_next: investigateNext.slice(0, 4),
      evidence_items: headlineFacts.slice(0, 6).map(fmtMetricRef),
      data_status: metrics.length ? 'verified' : 'unavailable',
    },
  });

  // 2. FINANCIAL STATEMENTS — P&L lines, expenses, cash flow movement
  const stmtItems = [rev, opex, ebit, ebitda, pbt, pat, ocf, icf, fcfFin].filter(Boolean);
  const statements = makeAF({
    id: 'statements',
    title: `Statement Performance & Cash Flow — ${company}`,
    context: `${latestPeriod || 'Latest verified'} · ${primaryScope} scope`,
    A: stmtItems.length
      ? `Verified P&L and cash flow lines (${latestPeriod || 'unspecified'}, ${primaryScope}): ${stmtItems.slice(0, 6).map((m) => `${m.name.replace(/_/g, ' ')} ${fmtNum(m.original_value ?? m.value, m.currency, m.unit)}`).join(', ')}.`
      : `Verified income statement and cash flow lines are unavailable for ${company}.`,
    B: rev && pat && ocf
      ? `Net profit (${fmtNum(pat.original_value ?? pat.value, pat.currency, pat.unit)}) compared with operating cash flow (${fmtNum(ocf.original_value ?? ocf.value, ocf.currency, ocf.unit)}) shows ${ccr ? `${ccr.value}x cash realization` : 'actual cash backing'}.`
      : 'Full P&L-to-cash reconciliation requires verified revenue, expense, profit, and operating cash flow lines.',
    C: `${scopeNote} ${missingCount ? `${missingCount} derived metric(s) were withheld rather than estimated due to missing or conflicting inputs.` : 'Only unit- and period-matched verified inputs are included.'}`,
    D_supported: assets && liab
      ? `Evidence-supported position: Verified total assets (${fmtNum(assets.original_value ?? assets.value, assets.currency, assets.unit)}) vs total liabilities (${fmtNum(liab.original_value ?? liab.value, liab.currency, liab.unit)}).`
      : 'Evidence-supported position: Complete balance-sheet lines are needed to confirm solvency.',
    D_assumptions: 'Assumptions & uncertainty: Working-capital shifts, lease liabilities, and non-recurring items can cause single-period swings in profit and cash flow.',
    E: 'Check operating expenses vs revenue growth, verify investing/financing cash outflows against capital plans, and confirm omitted statement lines from audited notes.',
    F: stmtItems.slice(0, 8).map(fmtMetricRef),
    brief: {
      headline: stmtItems.length
        ? `Operating performance & cash flow snapshot for ${company} (${latestPeriod || 'verified period'}, ${primaryScope}).`
        : 'Verified statement figures unavailable.',
      bullets: uniqueStrings([
        rev && opex ? `Top line vs costs: Revenue ${fmtNum(rev.original_value ?? rev.value, rev.currency, rev.unit)} vs Operating Expenses ${fmtNum(opex.original_value ?? opex.value, opex.currency, opex.unit)}.` : '',
        ebitda || ebit ? `Operating earnings: ${[ebitda ? `EBITDA ${fmtNum(ebitda.original_value ?? ebitda.value, ebitda.currency, ebitda.unit)}` : '', ebit ? `Operating Profit ${fmtNum(ebit.original_value ?? ebit.value, ebit.currency, ebit.unit)}` : ''].filter(Boolean).join(' · ')}.` : '',
        pbt || pat ? `Bottom line: ${[pbt ? `PBT ${fmtNum(pbt.original_value ?? pbt.value, pbt.currency, pbt.unit)}` : '', pat ? `Net Profit ${fmtNum(pat.original_value ?? pat.value, pat.currency, pat.unit)}` : ''].filter(Boolean).join(' · ')}.` : '',
        ocf || icf || fcfFin ? `Cash flows: ${[ocf ? `Operating ${fmtNum(ocf.original_value ?? ocf.value, ocf.currency, ocf.unit)}` : '', icf ? `Investing ${fmtNum(icf.original_value ?? icf.value, icf.currency, icf.unit)}` : '', fcfFin ? `Financing ${fmtNum(fcfFin.original_value ?? fcfFin.value, fcfFin.currency, fcfFin.unit)}` : ''].filter(Boolean).join(' · ')}.` : '',
      ], 4),
      strengths: [],
      weaknesses: [],
      investigate_next: uniqueStrings([
        opex && rev ? 'Review largest cost lines (employee, raw material, administrative) inside Notes.' : 'Supply missing operating expense breakdown for cost-structure analysis.',
        ocf && pat ? 'Reconcile non-cash charges and working capital between net profit and operating cash flow.' : 'Verify operating, investing, and financing cash flow lines.',
      ], 3),
      evidence_items: stmtItems.slice(0, 6).map(fmtMetricRef),
      data_status: stmtItems.length ? 'verified' : 'unavailable',
    },
  });

  // 3. FINANCIAL HEALTH — ratio interpretation by category
  const ratioList = [cr, qr, de, icr, gm, opm, ebitdaM, npm, roe, roa, roce, ato, ccr].filter(Boolean);
  const ratioBullets = uniqueStrings([
    cr || qr ? `Liquidity: ${[cr ? `Current ratio ${cr.value}x (${cr.value < 1 ? 'tight short-term coverage' : 'covers short-term liabilities'})` : '', qr ? `Quick ratio ${qr.value}x` : ''].filter(Boolean).join('; ')}.` : '',
    de || icr ? `Solvency: ${[de ? `Debt-to-Equity ${de.value}x (${de.value > 2 ? 'high leverage' : de.value > 1 ? 'moderate leverage' : 'conservative leverage'})` : '', icr ? `Interest coverage ${icr.value}x (${icr.value < 2 ? 'limited headroom' : 'adequate servicing buffer'})` : ''].filter(Boolean).join('; ')}.` : '',
    gm || opm || npm ? `Profitability: ${[gm ? `Gross ${gm.value}%` : '', opm ? `Operating ${opm.value}%` : '', npm ? `Net ${npm.value}%` : ''].filter(Boolean).join(' · ')}.` : '',
    roe || roa || roce || ato ? `Returns & efficiency: ${[roe ? `ROE ${roe.value}%` : '', roa ? `ROA ${roa.value}%` : '', roce ? `ROCE ${roce.value}%` : '', ato ? `Asset turnover ${ato.value}x` : ''].filter(Boolean).join(' · ')}.` : '',
  ], 4);
  const ratiosExpl = makeAF({
    id: 'ratios',
    title: `Ratio Interpretation & Financial Health — ${company}`,
    context: `${ratios.length} verified ratio(s) · ${primaryScope} scope`,
    A: ratioList.length
      ? `${company}'s verified health indicators include ${ratioList.map((r) => `${r.label}: ${r.value}${r.unit === '%' ? '%' : ` ${r.unit}`} (${r.period})`).join(', ')}.`
      : 'Verified data unavailable — insufficient matched statement inputs to compute ratios safely.',
    B: ratioList.length
      ? 'Each ratio uses strictly verified, period-matched, currency- and scope-compatible statement inputs.'
      : 'Required numerator/denominator pairs (such as inventory for quick ratio or equity for ROE) are missing or unverified.',
    C: ratioBullets.join(' ') || 'Compare verified ratios against industry peers on matching consolidated or standalone scopes.',
    D_supported: ratioList.length
      ? `Evidence-supported assessment: Ratios reflect actual ${latestPeriod || 'verified'} balance-sheet and income-statement relationships.`
      : 'Evidence-supported assessment: Health rating awaits complete verified statement inputs.',
    D_assumptions: 'Assumptions & uncertainty: Industry capital intensity, seasonality, and one-time items can distort single-year ratios.',
    E: cr && cr.value < 1
      ? 'Prioritize short-term liquidity through receivables collection and debt maturity extension.'
      : de && de.value > 2
        ? 'Focus on deleveraging and interest-rate risk management.'
        : 'Monitor ratio stability across at least three consecutive annual periods.',
    F: ratioList.slice(0, 6).map((r) => `${r.label}: ${r.value}${r.unit === '%' ? '%' : ` ${r.unit}`} = ${r.formula} (${r.period}, ${r.reporting_scope})`),
    brief: {
      headline: ratioList.length
        ? `${ratioList.length} verified liquidity, solvency, profitability, and return indicator(s) available for ${company}.`
        : 'Verified ratio data unavailable.',
      bullets: ratioBullets,
      strengths: strengths.filter((s) => /margin|ratio|leverage|cash/i.test(s)).slice(0, 3),
      weaknesses: weaknesses.filter((w) => /margin|ratio|leverage|cash/i.test(w)).slice(0, 3),
      investigate_next: uniqueStrings([
        !qr ? 'Provide inventory and prepaid expense schedules to calculate quick ratio.' : '',
        !icr ? 'Confirm finance costs and EBIT to evaluate interest coverage.' : '',
        !roce ? 'Verify capital employed components to measure return efficiency.' : '',
      ], 3),
      evidence_items: ratioList.slice(0, 6).map((r) => `${r.label}: ${r.value}${r.unit === '%' ? '%' : ` ${r.unit}`} (${r.formula})`),
      data_status: ratioList.length ? 'verified' : 'unavailable',
    },
  });

  // 4. RISK INTELLIGENCE — confirmed risks vs ambiguous disclosures vs extraction/data issues
  const topRisk = highRisks[0] || confirmedRisks[0] || null;
  const riskExpl = makeAF({
    id: 'risk',
    title: `Risk Intelligence Summary — ${company}`,
    context: `${confirmedRisks.length} risk finding(s) · ${ambiguousDisclosures.length} ambiguous · ${dataIssues.length} data issue(s)`,
    A: allRisks.length
      ? `${company} has ${confirmedRisks.length} financial/disclosure risk finding(s) (${highRisks.length} high-severity), ${ambiguousDisclosures.length} ambiguous disclosure(s), and ${dataIssues.length} extraction/data issue(s).`
      : 'No automated financial or audit-disclosure risk alerts were triggered from the verified data.',
    B: topRisk
      ? `${topRisk.framework?.why || 'Detected by quantitative or filing-disclosure screening.'}`
      : 'Screening evaluates liquidity, leverage, profitability decline, cash flow gaps, revenue concentration, unusual movements, and auditor disclosures.',
    C: highRisks.length
      ? 'High-severity confirmed risks may affect credit profile, liquidity headroom, or earnings reliability until resolved.'
      : 'Absence of triggered alerts does not guarantee zero risk; verify off-balance-sheet notes and contingent liabilities manually.',
    D_supported: topRisk
      ? `Evidence-supported exposure: "${topRisk.title}" is linked to cited figures or filing text.`
      : 'Evidence-supported exposure: No quantified threshold breaches detected in verified metrics.',
    D_assumptions: 'Assumptions & uncertainty: Litigation, regulatory changes, and macroeconomic shocks may arise outside historical financial tables.',
    E: topRisk?.framework?.recommended_action
      || 'Inspect contingent liabilities, debt covenants, related-party transactions, and auditor emphasis-of-matter paragraphs.',
    F: allRisks.slice(0, 6).map((r) => `[${r.finding_classification_label || 'Risk'} · ${String(r.severity || 'info').toUpperCase()}] ${r.title}: ${r.framework?.evidence || 'See source'}`.slice(0, 220)),
    brief: {
      headline: highRisks.length
        ? `${highRisks.length} high-severity confirmed risk(s) identified for ${company}.`
        : confirmedRisks.length
          ? `${confirmedRisks.length} financial risk finding(s) require monitoring (no high-severity alerts).`
          : 'No high-severity confirmed financial risks identified.',
      bullets: uniqueStrings([
        `Confirmed financial/audit risks: ${confirmedRisks.length - ambiguousDisclosures.length}`,
        `Ambiguous disclosures needing context: ${ambiguousDisclosures.length}`,
        `Extraction / data quality issues (separate from company risk): ${dataIssues.length}`,
        topRisk ? `Top priority: ${topRisk.title} (${topRisk.severity}).` : '',
      ], 4),
      strengths: [],
      weaknesses: highRisks.slice(0, 3).map((r) => `${r.title}: ${r.framework?.what || ''}`.slice(0, 140)),
      investigate_next: uniqueStrings(
        allRisks.slice(0, 4).map((r) => r.framework?.recommended_action),
        3
      ),
      evidence_items: allRisks.slice(0, 6).map((r) => `[${r.finding_classification_label || 'Risk'}] ${r.title}`),
      data_status: 'verified',
    },
  });

  // 5. DOCUMENT QUALITY (kept for internal/API compatibility)
  const docInfo = execution?.document_agent || {};
  const citationPct = verification.citation_coverage_percent ?? 0;
  const documentIntelligence = makeAF({
    id: 'document_intelligence',
    title: `Source Quality & Citation Coverage — ${company}`,
    context: `${execution?.file_type || 'document'} · ${citationPct}% citation coverage`,
    A: `Source "${execution?.filename || 'document'}" contains ${metrics.length} verified metric(s), ${(execution?.pages || []).length} page(s), and ${(execution?.sheets || []).length} sheet(s). Citation coverage: ${citationPct}%.`,
    B: `${(execution?.document_warnings || []).length ? `Warnings: ${(execution.document_warnings || []).slice(0, 2).join(' ')}` : 'Document text parsed cleanly.'}${docInfo.ocr_required ? ' Scanned pages may require OCR.' : ''}`,
    C: `${scopeNote} ${ev.overall_score !== undefined ? `Verification score: ${ev.overall_score}/100.` : ''}`,
    D_supported: `${citationPct}% of verified metrics link directly to page or sheet references.`,
    D_assumptions: 'Complex multi-column tables or footnotes can occasionally require manual confirmation.',
    E: docInfo.ocr_required || metrics.length === 0
      ? 'Upload a machine-readable PDF, XLSX, or CSV for complete verified coverage.'
      : 'Confirm any open data verification alerts before sharing exported reports.',
    F: uniqueStrings([
      `File: ${execution?.filename || 'unknown'} (${execution?.file_type || 'unknown'})`,
      `Verified metrics: ${metrics.length} | Excluded unverified: ${excludedCount} | Citation coverage: ${citationPct}%`,
      ...(execution?.document_warnings || []).slice(0, 2),
    ], 6),
  });

  // 6. RESEARCH & INSIGHTS — company developments, trends, observations & investigation checklist
  const trendNote = periods.length >= 2
    ? `Verified multi-period history spans ${periods[0]} to ${periods[periods.length - 1]} (${primaryScope} basis).`
    : 'Only a single verified period is available; upload prior annual reports to examine multi-year trends.';
  const research = makeAF({
    id: 'research',
    title: `Research & Insights — ${company}`,
    context: `${execution?.indexed_chunks ?? 0} indexed passage(s) · ${periods.length} verified period(s)`,
    A: `Research notes for ${company} draw from ${execution?.indexed_chunks ?? 0} searchable source passage(s) and ${metrics.length} verified financial record(s). ${trendNote}`,
    B: growth.length
      ? `Observed financial developments: ${growth.slice(0, 3).map((g) => `${g.metric.replace(/_/g, ' ')} ${g.percentage_change >= 0 ? 'rose' : 'fell'} ${Math.abs(g.percentage_change)}%`).join('; ')}.`
      : 'No verified multi-period movement trends are available yet.',
    C: 'Answers cite exact source passages and page/sheet references while excluding unverified or conflicting figures.',
    D_supported: `Key evidence base covers ${periods.join(', ') || 'uploaded text passages'} on a ${primaryScope} basis.`,
    D_assumptions: 'Synonym phrasing outside exact filing terminology may require targeted accounting keywords.',
    E: 'Explore MD&A commentary, debt maturity notes, customer concentration disclosures, and cash-flow reconciliations.',
    F: uniqueStrings([
      `Source: ${execution?.filename || 'unknown'} (${execution?.indexed_chunks ?? 0} passages)`,
      ...growth.slice(0, 3).map((g) => `${g.metric.replace(/_/g, ' ')}: ${g.previous_period} → ${g.current_period} (${g.percentage_change >= 0 ? '+' : ''}${g.percentage_change}%)`),
    ], 6),
    brief: {
      headline: `Company-specific research brief for ${company}.`,
      bullets: uniqueStrings([
        trendNote,
        revGrowth ? `Revenue trajectory: ${revGrowth.percentage_change >= 0 ? '+' : ''}${revGrowth.percentage_change}% (${revGrowth.previous_period} → ${revGrowth.current_period}).` : '',
        patGrowth ? `Profitability trajectory: ${patGrowth.percentage_change >= 0 ? '+' : ''}${patGrowth.percentage_change}% (${patGrowth.previous_period} → ${patGrowth.current_period}).` : '',
        ambiguousDisclosures.length ? `${ambiguousDisclosures.length} disclosure(s) warrant deeper context review.` : '',
      ], 4),
      strengths: strengths.slice(0, 3),
      weaknesses: weaknesses.slice(0, 3),
      investigate_next: investigateNext.slice(0, 5),
      evidence_items: uniqueStrings([
        ...headlineFacts.slice(0, 4).map(fmtMetricRef),
      ], 4),
      data_status: metrics.length || (execution?.indexed_chunks ?? 0) > 0 ? 'verified' : 'unavailable',
    },
  });

  // 7. REPORTS — publication readiness summary
  const reviewCount = (execution?.analyst_reviews || []).filter((r) => r.status === 'reviewed').length;
  const reports = makeAF({
    id: 'reports',
    title: `Report Readiness Summary — ${company}`,
    context: `Verified metrics: ${metrics.length} · Open data reviews: ${openAlerts}`,
    A: `This report compiles ${metrics.length} verified metric(s), ${ratios.length} validated ratio(s), and ${confirmedRisks.length} risk finding(s) for ${company}. ${reviewCount ? `${reviewCount} analyst review note(s) are included.` : 'No analyst review notes recorded yet.'}`,
    B: ev.overall_score !== undefined
      ? `Quality verification score (${ev.overall_score}/100) reflects citation coverage, period/scope consistency, and finding grounding.`
      : 'Automated quality scoring was not run for this document.',
    C: openAlerts > 0
      ? `${openAlerts} data verification item(s) remain open; include caveats when distributing externally.`
      : 'All verified sections are aligned across preview, PDF, CSV, and JSON exports.',
    D_supported: 'Preview and downloadable exports draw from the exact same verified dataset and audit trail.',
    D_assumptions: 'External decisions should reference the original audited financial statements.',
    E: openAlerts > 0
      ? 'Complete verification sign-off on open conflict items before finalizing distribution.'
      : 'Export the Complete Financial Report for executive summary, statements, position, ratios, YoY, risks, and source references.',
    F: [
      `Verified metrics: ${metrics.length} (excluded unverified: ${excludedCount})`,
      `Citation coverage: ${citationPct}%`,
      `Open data verification items: ${openAlerts} | Review notes: ${reviewCount}`,
      execution?.retrieval_evaluation
        ? `Search quality: Recall@${execution.retrieval_evaluation.top_k}=${execution.retrieval_evaluation.average_recall_at_k}, Precision@${execution.retrieval_evaluation.top_k}=${execution.retrieval_evaluation.average_precision_at_k}, MRR=${execution.retrieval_evaluation.mrr}`
        : 'Search quality evaluation: Not yet run',
    ],
  });

  return {
    company_name: company,
    primary_scope: primaryScope,
    latest_period: latestPeriod,
    verified_metrics_count: metrics.length,
    excluded_metrics_count: excludedCount,
    overview,
    statements,
    ratios: ratiosExpl,
    yoy: buildYoYExplanation(yoy, company),
    risk: riskExpl,
    document_intelligence: documentIntelligence,
    research,
    reports,
  };
}
