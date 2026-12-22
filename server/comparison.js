// Deterministic peer and period comparison engine matching backend/agents/comparison_agent.py.

const MONEY_FACTORS = {
  rupee: 1,
  rupees: 1,
  inr: 1,
  thousand: 1000,
  thousands: 1000,
  lakh: 100000,
  lakhs: 100000,
  lac: 100000,
  crore: 10000000,
  crores: 10000000,
  million: 1000000,
  millions: 1000000,
  billion: 1000000000,
  billions: 1000000000,
};

const PERCENTAGE_METRICS = new Set([
  'profit_margin',
  'operating_margin',
  'return_on_assets',
  'return_on_equity',
]);

export function periodKey(value) {
  const text = String(value || '').trim();
  const full = text.match(/(?:FY\s*)?(20\d{2})\s*[-–]\s*(20)?(\d{2})/i);
  if (full) {
    const start = Number(full[1]);
    const end = full[2] ? Number(`${full[2]}${full[3]}`) : Math.floor(start / 100) * 100 + Number(full[3]);
    return [end, 0];
  }
  const fyShort = text.match(/FY\s*'?\s*(\d{2})(?!\d)/i);
  if (fyShort) {
    const n = Number(fyShort[1]);
    return [n < 50 ? 2000 + n : 1900 + n, 0];
  }
  const year = text.match(/(20\d{2})/);
  if (year) {
    const q = text.match(/\bQ([1-4])\b/i);
    return [Number(year[1]), q ? Number(q[1]) : 0];
  }
  return null;
}

function comparePeriodKeys(a, b) {
  const ka = periodKey(a) || [-1, -1];
  const kb = periodKey(b) || [-1, -1];
  if (ka[0] !== kb[0]) return ka[0] - kb[0];
  if (ka[1] !== kb[1]) return ka[1] - kb[1];
  return String(a || '').localeCompare(String(b || ''));
}

function unitInfo(name, unit, currency) {
  const normalized = String(unit || '').toLowerCase().trim();
  if (['%', 'percent', 'percentage'].includes(normalized)) {
    return { canonical: 'percentage', factor: 1 };
  }
  if (['ratio', 'times', 'x'].includes(normalized)) {
    return PERCENTAGE_METRICS.has(name)
      ? { canonical: 'percentage', factor: 100 }
      : { canonical: 'ratio', factor: 1 };
  }
  if (['per share', 'share', 'shares'].includes(normalized)) {
    return { canonical: 'per share', factor: 1 };
  }
  if (normalized in MONEY_FACTORS) {
    return { canonical: `money:${currency || 'UNKNOWN'}`, factor: MONEY_FACTORS[normalized] };
  }
  if (currency) {
    return { canonical: `money:${currency}`, factor: 1 };
  }
  return { canonical: normalized || 'unit', factor: 1 };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function gatherMetrics(execution) {
  const validated = execution?.validated_extraction || {};
  const list = Array.isArray(validated.metrics) ? [...validated.metrics] : [];
  for (const calc of validated.calculations || []) {
    if (!calc || !calc.name) continue;
    const mappedName = calc.name === 'debt_to_equity' ? 'debt_to_equity_ratio' : calc.name;
    const firstSource = (calc.sources || [])[0] || {};
    list.push({
      name: mappedName,
      value: calc.value,
      period: calc.period,
      currency: '',
      unit: calc.unit || (PERCENTAGE_METRICS.has(mappedName) ? '%' : 'ratio'),
      reporting_scope: calc.reporting_scope,
      source: firstSource.source || execution.filename || 'Calculated',
      page: firstSource.page ?? null,
      sheet: firstSource.sheet ?? null,
      evidence: calc.formula || 'Calculated indicator',
    });
  }
  return list;
}

function normalizePeriodToken(p) {
  return String(p || '').replace(/[–—]/g, '-').replace(/\s+/g, '').toLowerCase();
}

export function compareLatestYears(execution) {
  const allMetrics = gatherMetrics(execution);
  const periods = [...new Set(allMetrics.map((m) => String(m.period || '')).filter(Boolean))]
    .sort(comparePeriodKeys);

  if (periods.length < 2) {
    return {
      status: 'insufficient_data',
      filename: execution?.filename || 'Uploaded document',
      previous_period: periods[0] || null,
      current_period: null,
      comparisons: [],
      excluded_metrics: [
        {
          metric: null,
          status: 'insufficient_periods',
          reason: 'At least two distinct validated reporting periods are required for year-over-year comparison.',
        },
      ],
      scopes: [],
      insights: [],
      summary_text: 'Insufficient validated reporting periods to generate a year-over-year comparison.',
    };
  }

  const currentPeriod = periods[periods.length - 1];
  const previousPeriod = periods[periods.length - 2];
  const scopesSet = new Set(allMetrics.map((m) => m.reporting_scope).filter(Boolean));
  const comparisons = [];
  const excluded = [];
  const scopeCounts = new Map();

  const keys = new Set(allMetrics.map((m) => `${m.name}|${m.reporting_scope || 'unknown'}`));
  for (const key of keys) {
    const [metric, scope] = key.split('|');
    const left = allMetrics.find((m) => m.name === metric && (m.reporting_scope || 'unknown') === scope && m.period === previousPeriod);
    const right = allMetrics.find((m) => m.name === metric && (m.reporting_scope || 'unknown') === scope && m.period === currentPeriod);
    if (!left || !right) {
      excluded.push({
        metric,
        reporting_scope: scope,
        status: 'missing_period',
        reason: `Value not available for both ${previousPeriod} and ${currentPeriod}.`,
      });
      continue;
    }
    const leftVal = Number(left.value);
    const rightVal = Number(right.value);
    if (!Number.isFinite(leftVal) || !Number.isFinite(rightVal)) continue;

    const lUnit = unitInfo(metric, left.unit, left.currency);
    const rUnit = unitInfo(metric, right.unit, right.currency);
    if (lUnit.canonical !== rUnit.canonical) {
      excluded.push({
        metric,
        reporting_scope: scope,
        status: 'unit_mismatch',
        reason: `Unit or currency mismatch (${left.currency} ${left.unit} vs ${right.currency} ${right.unit}).`,
      });
      continue;
    }
    const lNorm = leftVal * lUnit.factor;
    const rNorm = rightVal * rUnit.factor;
    const absChange = round2(rNorm - lNorm);
    const pctChange = lNorm !== 0 ? round2(((rNorm - lNorm) / Math.abs(lNorm)) * 100) : null;
    const direction = absChange > 0 ? 'increased' : absChange < 0 ? 'decreased' : 'unchanged';

    comparisons.push({
      metric,
      reporting_scope: scope,
      currency: left.currency || right.currency || '',
      unit: left.unit || right.unit || '',
      canonical_unit: lUnit.canonical,
      calculation_unit: lUnit.canonical.startsWith('money:') ? (left.currency || '') : (left.unit || ''),
      left: { ...left, label: previousPeriod, normalized_value: lNorm },
      right: { ...right, label: currentPeriod, normalized_value: rNorm },
      absolute_change: absChange,
      percentage_change: pctChange,
      direction,
      status: 'comparable',
    });
    scopeCounts.set(scope, (scopeCounts.get(scope) || 0) + 1);
  }

  return {
    status: comparisons.length ? 'success' : 'insufficient_data',
    filename: execution?.filename || 'Uploaded document',
    previous_period: previousPeriod,
    current_period: currentPeriod,
    comparisons,
    excluded_metrics: excluded,
    scopes: [...scopeCounts.entries()].map(([reporting_scope, comparison_count]) => ({
      reporting_scope,
      comparison_count,
    })),
    insights: comparisons.slice(0, 5).map((row) => ({
      finding: `${row.metric.replace(/_/g, ' ')} ${row.direction} from ${row.left.value} to ${row.right.value} ${row.unit || ''} (${row.percentage_change === null ? 'n/a' : `${row.percentage_change}%`}).`,
    })),
    summary_text: `Compared ${comparisons.length} validated metric(s) between ${previousPeriod} and ${currentPeriod}.`,
  };
}

export function compareFinancialResults({ mode, left, right, period, previousPeriod, currentPeriod, scope }) {
  const leftMetrics = gatherMetrics(left.result).filter((m) => !scope || m.reporting_scope === scope);
  const rightMetrics = gatherMetrics((right || left).result).filter((m) => !scope || m.reporting_scope === scope);
  const comparisons = [];
  const excluded = [];
  const warnings = [];

  if (!left.identity.human_confirmed || (right && !right.identity.human_confirmed)) {
    warnings.push('Company identity was not confirmed from document metadata; review names carefully.');
  }

  const leftTargetPeriod = mode === 'companies' ? period : previousPeriod;
  const rightTargetPeriod = mode === 'companies' ? period : currentPeriod;

  const metricNames = new Set([...leftMetrics, ...rightMetrics].map((m) => m.name));
  for (const metric of metricNames) {
    const l = leftMetrics.find((m) => m.name === metric && normalizePeriodToken(m.period) === normalizePeriodToken(leftTargetPeriod));
    const r = rightMetrics.find((m) => m.name === metric && normalizePeriodToken(m.period) === normalizePeriodToken(rightTargetPeriod));
    if (!l || !r) {
      excluded.push({
        metric,
        status: 'missing_value',
        reason: `Metric not available for both selected subjects/periods (${leftTargetPeriod} vs ${rightTargetPeriod}).`,
      });
      continue;
    }
    const lv = Number(l.value);
    const rv = Number(r.value);
    if (!Number.isFinite(lv) || !Number.isFinite(rv)) continue;

    const lUnit = unitInfo(metric, l.unit, l.currency);
    const rUnit = unitInfo(metric, r.unit, r.currency);
    if (lUnit.canonical !== rUnit.canonical) {
      excluded.push({
        metric,
        status: 'unit_mismatch',
        reason: `Incompatible currencies or units (${l.currency} ${l.unit} vs ${r.currency} ${r.unit}).`,
      });
      continue;
    }

    const lNorm = lv * lUnit.factor;
    const rNorm = rv * rUnit.factor;
    const absChange = round2(rNorm - lNorm);
    const pctChange = lNorm !== 0 ? round2(((rNorm - lNorm) / Math.abs(lNorm)) * 100) : null;
    const unitNormalized = l.unit !== r.unit;

    comparisons.push({
      metric,
      reporting_scope: scope || l.reporting_scope || 'unknown',
      currency: l.currency || r.currency || '',
      unit: l.unit || r.unit || '',
      canonical_unit: lUnit.canonical,
      unit_normalized: unitNormalized,
      conversion_note: unitNormalized ? `Normalized ${l.unit} & ${r.unit} to base units` : null,
      calculation_unit: lUnit.canonical.startsWith('money:') ? (l.currency || '') : (l.unit || ''),
      left: {
        ...l,
        label: left.identity.company_name || left.label,
        normalized_value: lNorm,
      },
      right: {
        ...r,
        label: (right || left).identity.company_name || (right || left).label,
        normalized_value: rNorm,
      },
      absolute_change: absChange,
      percentage_change: pctChange,
      direction: absChange > 0 ? 'higher' : absChange < 0 ? 'lower' : 'equal',
      status: unitNormalized ? 'normalized' : 'comparable',
    });
  }

  // Multi-year trends when 3+ distinct periods exist for a metric
  const trends = [];
  const combined = mode === 'periods' ? leftMetrics : [];
  const byMetric = new Map();
  for (const m of combined) {
    if (!byMetric.has(m.name)) byMetric.set(m.name, []);
    byMetric.get(m.name).push(m);
  }
  for (const [metric, list] of byMetric.entries()) {
    const distinct = new Map();
    for (const m of list) {
      if (!distinct.has(m.period)) distinct.set(m.period, m);
    }
    if (distinct.size >= 3) {
      const points = [...distinct.values()]
        .sort((a, b) => comparePeriodKeys(a.period, b.period))
        .map((m) => {
          const info = unitInfo(metric, m.unit, m.currency);
          return {
            period: m.period,
            value: m.value,
            normalized_value: Number(m.value) * info.factor,
            unit: m.unit,
            source: m.source,
            page: m.page,
            evidence: m.evidence,
          };
        });
      trends.push({
        metric,
        currency: points[0]?.currency || '',
        unit: points[0]?.unit || '',
        reporting_scope: scope || 'consolidated',
        points,
      });
    }
  }

  const total = comparisons.length + excluded.length;
  const coverage = total ? Math.round((comparisons.length / total) * 100) : 0;

  return {
    status: comparisons.length ? 'success' : 'partial',
    mode,
    subjects: [
      { company: left.identity.company_name || left.label, label: left.label, period: leftTargetPeriod },
      { company: (right || left).identity.company_name || (right || left).label, label: (right || left).label, period: rightTargetPeriod },
    ],
    summary: {
      comparable_metrics: comparisons.length,
      excluded_metrics: excluded.length,
      human_review_metrics: warnings.length,
      coverage_percent: coverage,
    },
    comparisons,
    excluded_metrics: excluded,
    trends,
    warnings,
    insights: comparisons.slice(0, 6).map((row) => ({
      finding: `${row.metric.replace(/_/g, ' ')}: ${row.left.label} reported ${row.left.value} ${row.unit || ''} vs ${row.right.label} ${row.right.value} ${row.unit || ''}.`,
      why_it_matters: 'Review reporting scope, accounting policies, and exact footnote disclosures before drawing conclusions.',
      sources: [
        { source: row.left.source, page: row.left.page },
        { source: row.right.source, page: row.right.page },
      ],
      review_status: row.status === 'normalized' ? 'unit_normalized' : 'source_verified',
    })),
    disclaimer: 'Deterministic comparison of validated facts only. Currencies are never converted. Not investment advice.',
  };
}
