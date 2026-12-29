import type { FinancialMetric, FinancialRatio, RiskFinding8Part } from '../types/marketpulse.ts';

export const UNAVAILABLE_LABEL = 'Verified data unavailable.';

const VALID_VERIFIED_STATUSES = new Set([
  'valid',
  'validated',
  'verified',
  'normalized',
  'calculated_from_validated',
  'passed',
  'reconciled',
  'ok',
]);
const VALID_UPPER_VERIFICATION_STATUSES = new Set([
  'VERIFIED',
  'VALIDATED',
  'DERIVED',
  'CALCULATED_FROM_VALIDATED',
  'RECONCILED',
]);
const VALID_SCOPES = new Set(['consolidated', 'standalone']);

const CURRENCY_PREFIX_RE = /^(?:₹|\$|€|£|rs\.?|inr|usd|eur|gbp|jpy|cny)\s*/i;
const UNIT_SUFFIX_RE = /\s*(?:crores?|cr\.?|lakhs?|lacs?|millions?|mn|billions?|bn|thousands?|rupees?|per\s+share|ratio|%|x|×)$/i;

export function parseNumericValue(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  let cleaned = String(raw).replace(/,/g, '').trim();
  if (!cleaned) return null;

  let isParenNeg = false;
  // Handle wrapped accounting negative with optional surrounding currency/unit tokens
  cleaned = cleaned.replace(CURRENCY_PREFIX_RE, '').trim();
  cleaned = cleaned.replace(UNIT_SUFFIX_RE, '').trim();
  const parenNeg = cleaned.match(/^\(\s*(?:₹|\$|€|£|rs\.?|inr|usd|eur|gbp)?\s*([-+]?\d+(?:\.\d+)?)\s*\)$/i);
  if (parenNeg) {
    cleaned = parenNeg[1];
    isParenNeg = true;
  } else {
    cleaned = cleaned.replace(/^[₹$€£]\s*/, '').trim();
  }
  if (!/^[-+]?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  return isParenNeg ? -Math.abs(n) : n;
}

export function countDecimalPlaces(raw: unknown): number {
  if (raw === null || raw === undefined || raw === '') return 0;
  let cleaned = String(raw).replace(/,/g, '').trim();
  cleaned = cleaned.replace(CURRENCY_PREFIX_RE, '').trim();
  cleaned = cleaned.replace(UNIT_SUFFIX_RE, '').trim();
  const m = cleaned.match(/\.(\d+)/);
  return m ? Math.min(m[1].length, 6) : 0;
}

export function isVerifiedMetric(metric: FinancialMetric | null | undefined): boolean {
  if (!metric || typeof metric !== 'object') return false;
  const name = String(metric.name || '').trim();
  if (!name) return false;

  const num = parseNumericValue(metric.original_value ?? metric.value);
  if (num === null) return false;

  const period = String(metric.period || metric.reporting_period || '').trim();
  if (!period) return false;

  const scope = String(metric.reporting_scope || '').trim().toLowerCase();
  if (!VALID_SCOPES.has(scope)) return false;

  const currency = String(metric.currency || '').trim();
  const unit = String(metric.unit || '').trim();
  if (!currency && !unit) return false;
  if (!unit && name !== 'eps' && !name.includes('ratio') && !name.includes('margin')) return false;

  const hasLocation =
    (metric.page !== null && metric.page !== undefined && Number.isFinite(Number(metric.page))) ||
    Boolean(metric.sheet && String(metric.sheet).trim());
  if (!hasLocation && !metric.source && !metric.source_text && !metric.evidence) return false;

  if (metric.footnote_contaminated === true) return false;
  if (metric.conflict === true || metric.is_conflict === true || metric.has_duplicate_conflict === true) return false;

  const status = String(metric.validation_status || '').trim().toLowerCase();
  if (status && (status === 'superseded' || !VALID_VERIFIED_STATUSES.has(status))) return false;

  const vStatus = String(metric.verification_status || '').trim().toUpperCase();
  if (vStatus && !VALID_UPPER_VERIFICATION_STATUSES.has(vStatus)) return false;

  return true;
}

export function filterVerifiedMetrics(metrics: FinancialMetric[] | undefined | null): FinancialMetric[] {
  if (!Array.isArray(metrics)) return [];
  return metrics.filter(isVerifiedMetric);
}

export function humanizeMetricName(name: string | undefined | null): string {
  const raw = String(name || '').trim();
  if (!raw) return 'Metric';
  const overrides: Record<string, string> = {
    eps: 'EPS',
    diluted_eps: 'Diluted EPS',
    ebit: 'EBIT',
    ebitda: 'EBITDA',
    roe: 'Return on Equity (ROE)',
    roa: 'Return on Assets (ROA)',
    roce: 'Return on Capital Employed (ROCE)',
    operating_revenue: 'Operating Revenue',
    other_operating_revenue: 'Other Operating Revenue',
    unbilled_revenue: 'Unbilled Revenue',
    deferred_revenue: 'Deferred Revenue',
    cost_of_sales: 'Cost of Sales',
    profit_before_exceptional_items: 'Profit Before Exceptional Items',
    non_current_assets: 'Non-Current Assets',
    non_current_liabilities: 'Non-Current Liabilities',
    long_term_borrowings: 'Long-Term Borrowings',
    short_term_borrowings: 'Short-Term Borrowings',
    cash_and_equivalents: 'Cash & Equivalents',
    cash_and_cash_equivalents: 'Cash & Equivalents',
    cash_and_bank_balances: 'Cash & Bank Balances',
    cash_generated_from_operations: 'Cash Generated from Operations',
    closing_cash_balance: 'Closing Cash Balance',
    net_change_in_cash: 'Net Change in Cash',
    shareholders_equity: "Shareholders' Equity",
    operating_cash_flow: 'Operating Cash Flow',
    investing_cash_flow: 'Investing Cash Flow',
    financing_cash_flow: 'Financing Cash Flow',
    profit_after_tax: 'Net Profit (PAT)',
    profit_before_tax: 'Profit Before Tax',
    debt_to_equity: 'Debt to Equity',
  };
  const key = raw.toLowerCase();
  if (overrides[key]) return overrides[key];
  return raw
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function periodSortKey(period: string | undefined | null): number {
  const s = String(period || '').trim();
  if (!s) return 0;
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

export function formatMetricValue(metric: FinancialMetric | null | undefined): string {
  if (!metric || !isVerifiedMetric(metric)) return UNAVAILABLE_LABEL;
  const raw = metric.original_value ?? metric.value;
  const num = parseNumericValue(raw);
  if (num === null) return UNAVAILABLE_LABEL;
  const origDecimals = countDecimalPlaces(raw);
  const maxFrac = Math.max(2, Math.min(origDecimals, 6));
  const minFrac = Math.min(origDecimals, 6);
  const numStr = num.toLocaleString(undefined, {
    minimumFractionDigits: minFrac,
    maximumFractionDigits: maxFrac,
  });
  const parts = [metric.currency, numStr, metric.unit].filter(Boolean);
  return parts.join(' ').trim();
}

export function formatNumber(val: unknown, suffix = '', maxDecimals = 2): string {
  const num = parseNumericValue(val);
  if (num === null) return UNAVAILABLE_LABEL;
  return `${num.toLocaleString(undefined, { maximumFractionDigits: maxDecimals })}${suffix}`;
}

export function formatPercentChange(val: unknown): string {
  const num = parseNumericValue(val);
  if (num === null) return '—';
  const sign = num > 0 ? '+' : '';
  return `${sign}${num.toFixed(2)}%`;
}

export function formatSourceLocation(item: { page?: number | null; sheet?: string | null; source?: string }): string {
  if (item.page !== null && item.page !== undefined && Number.isFinite(Number(item.page))) {
    return `p. ${item.page}`;
  }
  if (item.sheet && String(item.sheet).trim()) {
    return `Sheet "${item.sheet}"`;
  }
  return item.source || 'Source document';
}

export function formatScopeLabel(scope: string | undefined | null): string {
  const s = String(scope || '').trim().toLowerCase();
  if (s === 'consolidated') return 'Consolidated';
  if (s === 'standalone') return 'Standalone';
  return 'Unspecified';
}

export function selectLatestPeriodMetrics(
  metrics: FinancialMetric[],
  preferredScope?: string,
  preferredPeriod?: string,
): {
  scope: string;
  period: string | null;
  availableScopes: string[];
  availablePeriods: string[];
  latestMetrics: FinancialMetric[];
  byName: Record<string, FinancialMetric>;
} {
  const verified = filterVerifiedMetrics(metrics);
  const availableScopes = [...new Set(verified.map((m) => String(m.reporting_scope || '').toLowerCase()).filter((s) => VALID_SCOPES.has(s)))].sort();
  const normalizedPrefScope = String(preferredScope || '').trim().toLowerCase();
  const scope =
    normalizedPrefScope && availableScopes.includes(normalizedPrefScope)
      ? normalizedPrefScope
      : availableScopes.includes('consolidated')
        ? 'consolidated'
        : availableScopes[0] || '';
  const scoped = scope ? verified.filter((m) => String(m.reporting_scope || '').toLowerCase() === scope) : [];
  const availablePeriods = [...new Set(scoped.map((m) => String(m.period || m.reporting_period || '').trim()).filter(Boolean))].sort(
    (a, b) => periodSortKey(a) - periodSortKey(b),
  );
  const normalizedPrefPeriod = String(preferredPeriod || '').trim();
  const period =
    normalizedPrefPeriod && availablePeriods.includes(normalizedPrefPeriod)
      ? normalizedPrefPeriod
      : availablePeriods[availablePeriods.length - 1] || null;
  const latestMetrics = period ? scoped.filter((m) => String(m.period || m.reporting_period || '').trim() === period) : [];
  const byName: Record<string, FinancialMetric> = {};
  const hasLocation = (m: FinancialMetric) =>
    (m.page !== null && m.page !== undefined && Number.isFinite(Number(m.page))) || Boolean(m.sheet && String(m.sheet).trim());
  for (const m of latestMetrics) {
    const key = String(m.name || '').toLowerCase();
    const existing = byName[key];
    if (!existing) {
      byName[key] = m;
      continue;
    }
    const existingLoc = hasLocation(existing);
    const nextLoc = hasLocation(m);
    const existingConf = Number(existing.confidence || 0);
    const nextConf = Number(m.confidence || 0);
    if ((nextLoc && !existingLoc) || (nextLoc === existingLoc && nextConf > existingConf)) {
      byName[key] = m;
    }
  }
  return { scope, period, availableScopes, availablePeriods, latestMetrics, byName };
}

export function isRatioVerified(ratio: FinancialRatio | null | undefined): boolean {
  if (!ratio || typeof ratio !== 'object') return false;
  if (ratio.anomaly_detected === true) return false;
  const status = String(ratio.calculation_status || '').trim().toUpperCase();
  if (status === 'NOT_CALCULATED' || status === 'NEEDS_REVIEW' || status === 'INVALID' || status === 'REJECTED') {
    return false;
  }
  const num = parseNumericValue(ratio.value);
  return num !== null;
}

export type RatioGroupKey = 'liquidity' | 'solvency' | 'profitability' | 'returns';

export function classifyRatioGroup(ratio: FinancialRatio): RatioGroupKey {
  const hint = `${ratio.group || ''} ${ratio.category || ''} ${ratio.name || ''} ${ratio.metric_name || ''} ${ratio.label || ''}`.toLowerCase();
  if (/current|quick|liquidity|working_capital|cash_ratio/.test(hint)) return 'liquidity';
  if (/debt|leverage|solvency|interest_coverage|equity_ratio|gearing/.test(hint)) return 'solvency';
  if (/margin|profitability|ebitda|ebit|gross|operating|net_profit/.test(hint)) return 'profitability';
  return 'returns';
}

export function normalizeRiskClassification(finding: RiskFinding8Part): 'CONFIRMED_RISK' | 'AMBIGUOUS_DISCLOSURE' | 'EXTRACTION_DATA_ISSUE' {
  const raw = String(
    finding.finding_classification || finding.risk_classification || finding.classification || '',
  ).toUpperCase();
  if (raw.includes('DATA') || raw.includes('EXTRACTION')) return 'EXTRACTION_DATA_ISSUE';
  if (raw.includes('AMBIGUOUS')) return 'AMBIGUOUS_DISCLOSURE';
  return 'CONFIRMED_RISK';
}

export function formatRiskClassificationLabel(code: 'CONFIRMED_RISK' | 'AMBIGUOUS_DISCLOSURE' | 'EXTRACTION_DATA_ISSUE'): string {
  if (code === 'EXTRACTION_DATA_ISSUE') return 'Data Issue';
  if (code === 'AMBIGUOUS_DISCLOSURE') return 'Ambiguous Disclosure';
  return 'Confirmed Risk';
}

export const REVENUE_PRIORITY = ['operating_revenue', 'revenue', 'total_revenue'] as const;
export const NET_PROFIT_PRIORITY = ['net_profit', 'profit_after_tax'] as const;

export function selectMetricByPriority(
  metrics: FinancialMetric[],
  priorityKeys: readonly string[],
): FinancialMetric | null {
  for (const key of priorityKeys) {
    const target = key.toLowerCase();
    const match = metrics.find((m) => String(m.name || '').toLowerCase() === target);
    if (match) return match;
  }
  return null;
}

export function selectPreferredRevenueMetric(metrics: FinancialMetric[]): FinancialMetric | null {
  return selectMetricByPriority(metrics, REVENUE_PRIORITY);
}

export interface HeadlineKpiSpec {
  key: string;
  altKeys?: readonly string[];
  label: string;
  unavailableLabel?: string;
}

export function resolveHeadlineKpi(
  spec: HeadlineKpiSpec,
  byName: Record<string, FinancialMetric>,
): { label: string; metric: FinancialMetric | null; unavailableText: string } {
  const keys = spec.key === 'ebitda' ? ['ebitda'] : [spec.key, ...(spec.altKeys || [])];
  for (const k of keys) {
    const found = byName[k.toLowerCase()];
    if (found) {
      return {
        label: spec.label,
        metric: found,
        unavailableText: spec.unavailableLabel || UNAVAILABLE_LABEL,
      };
    }
  }
  return {
    label: spec.label,
    metric: null,
    unavailableText: spec.unavailableLabel || (spec.key === 'ebitda' ? 'EBITDA unavailable' : UNAVAILABLE_LABEL),
  };
}

export type OverviewCardState = 'Verified' | 'Derived' | 'Needs review' | 'Unavailable';
export type UnavailableReason =
  | 'Not extracted'
  | 'Scope mismatch'
  | 'Period mismatch'
  | 'Verification failed'
  | 'Conflicting source values'
  | 'Insufficient evidence';

export interface OverviewCardResolution {
  label: string;
  state: OverviewCardState;
  metric: FinancialMetric | null;
  valueText: string;
  reason: string;
  originalLabel: string | null;
  citation: string;
  conflictingValues: Array<Record<string, unknown>>;
}

function getAllowedMetricKeys(spec: HeadlineKpiSpec): string[] {
  if (spec.key === 'ebitda') return ['ebitda'];
  if (spec.key === 'total_debt') return ['total_debt', 'long_term_borrowings', 'short_term_borrowings'];
  return [spec.key, ...(spec.altKeys || [])].map((k) => k.toLowerCase());
}

function isDerivedMetric(metric: FinancialMetric): boolean {
  const vStatus = String(metric.verification_status || '').trim().toUpperCase();
  const valStatus = String(metric.validation_status || '').trim().toLowerCase();
  return vStatus === 'DERIVED' || vStatus === 'CALCULATED_FROM_VALIDATED' || valStatus === 'calculated_from_validated';
}

function hasSufficientEvidence(metric: FinancialMetric): boolean {
  const num = parseNumericValue(metric.original_value ?? metric.value);
  if (num === null) return false;
  const name = String(metric.name || '').trim().toLowerCase();
  const currency = String(metric.currency || '').trim();
  const unit = String(metric.unit || '').trim();
  if (!currency && !unit) return false;
  if (!unit && name !== 'eps' && !name.includes('ratio') && !name.includes('margin')) return false;
  const hasLoc =
    (metric.page !== null && metric.page !== undefined && Number.isFinite(Number(metric.page))) ||
    Boolean(metric.sheet && String(metric.sheet).trim()) ||
    Boolean(metric.source && String(metric.source).trim());
  return hasLoc;
}

export function resolveOverviewCardState(
  spec: HeadlineKpiSpec,
  ctx: {
    verifiedByName: Record<string, FinancialMetric>;
    allMetrics: FinancialMetric[];
    activeScope: string;
    activePeriod: string | null;
  },
): OverviewCardResolution {
  const allowedKeys = getAllowedMetricKeys(spec);
  const allowedSet = new Set(allowedKeys);
  const activeScope = String(ctx.activeScope || '').trim().toLowerCase();
  const activePeriod = String(ctx.activePeriod || '').trim();

  for (const key of allowedKeys) {
    const found = ctx.verifiedByName[key];
    if (found) {
      const orig = String(found.original_label || '').trim();
      const showOrig = orig && orig.toLowerCase() !== spec.label.toLowerCase() ? orig : null;
      const p = String(found.period || found.reporting_period || '').trim();
      const citeParts = [p, formatSourceLocation(found), found.table_id ? `Table ${found.table_id}` : ''].filter(Boolean);
      return {
        label: spec.label,
        state: isDerivedMetric(found) ? 'Derived' : 'Verified',
        metric: found,
        valueText: formatMetricValue(found),
        reason: '',
        originalLabel: showOrig,
        citation: citeParts.join(' · '),
        conflictingValues: Array.isArray(found.conflicting_values) ? found.conflicting_values : [],
      };
    }
  }

  const matching = (ctx.allMetrics || []).filter((m) =>
    allowedSet.has(String(m?.name || '').trim().toLowerCase()),
  );

  if (matching.length === 0) {
    return {
      label: spec.label,
      state: 'Unavailable',
      metric: null,
      valueText: 'Unavailable',
      reason: 'Not extracted',
      originalLabel: null,
      citation: '',
      conflictingValues: [],
    };
  }

  const sameScopeAndPeriod = matching.filter((m) => {
    const ms = String(m.reporting_scope || '').trim().toLowerCase();
    const mp = String(m.period || m.reporting_period || '').trim();
    const scopeOk = !activeScope || ms === activeScope;
    const periodOk = !activePeriod || mp === activePeriod;
    return scopeOk && periodOk;
  });

  if (sameScopeAndPeriod.length > 0) {
    const conflictCandidate = sameScopeAndPeriod.find(
      (m) =>
        m.has_duplicate_conflict === true ||
        m.conflict === true ||
        m.is_conflict === true ||
        (Array.isArray(m.conflicting_values) && m.conflicting_values.length > 0),
    );
    const reviewCandidate = sameScopeAndPeriod.find(
      (m) =>
        String(m.verification_status || '').trim().toUpperCase() === 'NEEDS_REVIEW' ||
        String(m.validation_status || '').trim().toLowerCase() === 'review_required',
    );
    if (conflictCandidate || reviewCandidate) {
      const target = conflictCandidate || reviewCandidate!;
      const isConflict = Boolean(conflictCandidate);
      const orig = String(target.original_label || '').trim();
      const p = String(target.period || target.reporting_period || '').trim();
      const rawVal = parseNumericValue(target.original_value ?? target.value);
      const valPreview =
        rawVal !== null
          ? [target.currency, rawVal.toLocaleString(undefined, { maximumFractionDigits: 2 }), target.unit].filter(Boolean).join(' ')
          : 'Needs review';
      return {
        label: spec.label,
        state: 'Needs review',
        metric: target,
        valueText: valPreview,
        reason: (isConflict ? 'Conflicting source values' : 'Verification failed') as UnavailableReason,
        originalLabel: orig && orig.toLowerCase() !== spec.label.toLowerCase() ? orig : null,
        citation: [p, formatSourceLocation(target)].filter(Boolean).join(' · '),
        conflictingValues: Array.isArray(target.conflicting_values) ? target.conflicting_values : [],
      };
    }

    const firstCandidate = sameScopeAndPeriod[0];
    const insufficient = !hasSufficientEvidence(firstCandidate);
    const reason: UnavailableReason = insufficient ? 'Insufficient evidence' : 'Verification failed';
    return {
      label: spec.label,
      state: 'Unavailable',
      metric: firstCandidate,
      valueText: 'Unavailable',
      reason,
      originalLabel: null,
      citation: [String(firstCandidate.period || firstCandidate.reporting_period || '').trim(), formatSourceLocation(firstCandidate)]
        .filter(Boolean)
        .join(' · '),
      conflictingValues: [],
    };
  }

  const sameScopeDifferentPeriod = matching.filter(
    (m) => activeScope && String(m.reporting_scope || '').trim().toLowerCase() === activeScope,
  );
  if (sameScopeDifferentPeriod.length > 0) {
    const otherPeriods = [...new Set(sameScopeDifferentPeriod.map((m) => String(m.period || m.reporting_period || '').trim()).filter(Boolean))];
    return {
      label: spec.label,
      state: 'Unavailable',
      metric: null,
      valueText: 'Unavailable',
      reason: 'Period mismatch' as UnavailableReason,
      originalLabel: null,
      citation: otherPeriods.length > 0 ? `Available in ${otherPeriods.slice(0, 2).join(', ')}` : '',
      conflictingValues: [],
    };
  }

  const otherScopes = [...new Set(matching.map((m) => formatScopeLabel(m.reporting_scope)))];
  return {
    label: spec.label,
    state: 'Unavailable',
    metric: null,
    valueText: 'Unavailable',
    reason: 'Scope mismatch' as UnavailableReason,
    originalLabel: null,
    citation: otherScopes.length > 0 ? `Found in ${otherScopes.join(', ')}` : '',
    conflictingValues: [],
  };
}

export interface OverviewTrendPoint {
  period: string;
  Revenue: number | null;
  'Net Profit': number | null;
  unit: string;
  currency: string;
}

export function buildOverviewTrendData(scopedMetrics: FinancialMetric[]): OverviewTrendPoint[] {
  const periods = [...new Set(scopedMetrics.map((m) => String(m.period || m.reporting_period || '').trim()).filter(Boolean))].sort(
    (a, b) => periodSortKey(a) - periodSortKey(b),
  );
  return periods
    .map((period) => {
      const pRows = scopedMetrics.filter((m) => String(m.period || m.reporting_period || '').trim() === period);
      const rev = selectPreferredRevenueMetric(pRows);
      const pat = selectMetricByPriority(pRows, NET_PROFIT_PRIORITY);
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
    .filter(Boolean) as OverviewTrendPoint[];
}

const CANONICAL_ALIAS_GROUP: Record<string, string> = {
  operating_revenue: 'revenue',
  total_revenue: 'revenue',
  profit_after_tax: 'net_profit',
  cash_and_cash_equivalents: 'cash_and_equivalents',
};

const CANONICAL_GROUP_PRIORITY: Record<string, readonly string[]> = {
  revenue: REVENUE_PRIORITY,
  net_profit: NET_PROFIT_PRIORITY,
  cash_and_equivalents: ['cash_and_equivalents', 'cash_and_cash_equivalents'],
};

export function dedupeDisplayMetrics(metrics: FinancialMetric[]): FinancialMetric[] {
  const out: FinancialMetric[] = [];
  const seen = new Map<string, number>();
  for (const m of metrics) {
    const rawName = String(m.name || '').toLowerCase();
    const canonical = CANONICAL_ALIAS_GROUP[rawName] || rawName;
    const val = parseNumericValue(m.original_value ?? m.value);
    const key = `${canonical}|${String(m.period || m.reporting_period || '').trim().toLowerCase()}|${String(m.reporting_scope || '').toLowerCase()}|${String(m.currency || '').toUpperCase()}|${String(m.unit || '').toLowerCase()}|${val}`;
    if (seen.has(key)) {
      const idx = seen.get(key)!;
      const existingName = String(out[idx].name || '').toLowerCase();
      const prio = CANONICAL_GROUP_PRIORITY[canonical];
      if (prio) {
        const curRank = prio.indexOf(existingName);
        const newRank = prio.indexOf(rawName);
        if (newRank !== -1 && (curRank === -1 || newRank < curRank)) {
          out[idx] = m;
        }
      } else if (rawName === canonical) {
        out[idx] = m;
      }
      continue;
    }
    seen.set(key, out.length);
    out.push(m);
  }
  return out;
}

export function formatCompanyHeading(raw: string | undefined | null): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s
    .replace(/\s*\(in\s+[^)]+\)\s*$/i, '')
    .replace(/\s+(consolidated|standalone)\s+(statement of profit and loss|balance sheet|cash flow statement|financial statements).*$/i, '')
    .trim() || s;
}
