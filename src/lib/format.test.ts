import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOverviewTrendData,
  classifyRatioGroup,
  countDecimalPlaces,
  dedupeDisplayMetrics,
  filterVerifiedMetrics,
  formatCompanyHeading,
  formatMetricValue,
  formatPercentChange,
  humanizeMetricName,
  isRatioVerified,
  isVerifiedMetric,
  normalizeRiskClassification,
  parseNumericValue,
  periodSortKey,
  resolveHeadlineKpi,
  REVENUE_PRIORITY,
  selectLatestPeriodMetrics,
  selectPreferredRevenueMetric,
  UNAVAILABLE_LABEL,
} from './format.ts';

test('isVerifiedMetric accepts valid grounded metric including legitimate zero debt', () => {
  const ok = isVerifiedMetric({
    name: 'total_debt',
    value: 0,
    original_value: 0,
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    page: 42,
    validation_status: 'valid',
  });
  assert.equal(ok, true);
});

test('isVerifiedMetric rejects unknown scope, missing unit, footnote, conflict, and unverified status', () => {
  const base = {
    name: 'revenue',
    value: 1200,
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    page: 12,
    validation_status: 'valid',
  };
  assert.equal(isVerifiedMetric({ ...base, reporting_scope: 'unknown' }), false);
  assert.equal(isVerifiedMetric({ ...base, unit: '' }), false);
  assert.equal(isVerifiedMetric({ ...base, footnote_contaminated: true }), false);
  assert.equal(isVerifiedMetric({ ...base, conflict: true }), false);
  assert.equal(isVerifiedMetric({ ...base, validation_status: 'review_required' }), false);
  assert.equal(formatMetricValue({ ...base, validation_status: 'review_required' }), UNAVAILABLE_LABEL);
});

test('periodSortKey orders FY labels chronologically across formats', () => {
  assert.ok(periodSortKey('FY2024') < periodSortKey('FY2025'));
  assert.ok(periodSortKey('2023-24') < periodSortKey('2024-25'));
  assert.equal(periodSortKey("FY'25"), 2025);
});

test('selectLatestPeriodMetrics prioritizes consolidated scope and latest period', () => {
  const metrics = [
    { name: 'revenue', value: 100, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', page: 10, validation_status: 'valid' },
    { name: 'revenue', value: 120, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', page: 10, validation_status: 'valid' },
    { name: 'revenue', value: 95, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'standalone', page: 20, validation_status: 'valid' },
    { name: 'revenue', value: 999, currency: 'INR', unit: 'crore', period: 'FY2026', reporting_scope: 'unknown', page: 25, validation_status: 'valid' },
  ];
  assert.equal(filterVerifiedMetrics(metrics).length, 3);
  const picked = selectLatestPeriodMetrics(metrics);
  assert.equal(picked.scope, 'consolidated');
  assert.equal(picked.period, 'FY2025');
  assert.equal(picked.byName.revenue.value, 120);
});

test('isRatioVerified blocks NOT_CALCULATED and anomaly ratios', () => {
  assert.equal(isRatioVerified({ name: 'debt_to_equity', value: 0.4, calculation_status: 'CALCULATED' }), true);
  assert.equal(isRatioVerified({ name: 'debt_to_equity', value: 0, calculation_status: 'NOT_CALCULATED' }), false);
  assert.equal(isRatioVerified({ name: 'roe', value: -99.79, anomaly_detected: true }), false);
  assert.equal(classifyRatioGroup({ name: 'current_ratio' }), 'liquidity');
  assert.equal(classifyRatioGroup({ name: 'debt_to_equity' }), 'solvency');
  assert.equal(classifyRatioGroup({ name: 'net_profit_margin' }), 'profitability');
  assert.equal(classifyRatioGroup({ name: 'roe' }), 'returns');
});

test('formatPercentChange and normalizeRiskClassification behave deterministically', () => {
  assert.equal(formatPercentChange(12.345), '+12.35%');
  assert.equal(formatPercentChange(-4.2), '-4.20%');
  assert.equal(formatPercentChange(null), '—');
  assert.equal(normalizeRiskClassification({ finding_classification: 'EXTRACTION_DATA_ISSUE' }), 'EXTRACTION_DATA_ISSUE');
  assert.equal(normalizeRiskClassification({ finding_classification: 'AMBIGUOUS_DISCLOSURE' }), 'AMBIGUOUS_DISCLOSURE');
  assert.equal(normalizeRiskClassification({ risk_classification: 'EXTRACTION_DATA_ISSUE' }), 'EXTRACTION_DATA_ISSUE');
  assert.equal(normalizeRiskClassification({ classification: 'AMBIGUOUS_DISCLOSURE' }), 'AMBIGUOUS_DISCLOSURE');
  assert.equal(normalizeRiskClassification({}), 'CONFIRMED_RISK');
});

test('dedupeDisplayMetrics collapses identical canonical aliases and prefers short canonical name', () => {
  const deduped = dedupeDisplayMetrics([
    { name: 'profit_after_tax', value: 8400, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', page: 1, validation_status: 'valid' },
    { name: 'net_profit', value: 8400, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', page: 1, validation_status: 'valid' },
  ]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].name, 'net_profit');
});

test('formatCompanyHeading trims trailing statement boilerplate', () => {
  assert.equal(
    formatCompanyHeading('Horizon Tech Ltd Consolidated Statement of Profit and Loss (in INR crore)'),
    'Horizon Tech Ltd',
  );
  assert.equal(formatCompanyHeading('Infosys Limited'), 'Infosys Limited');
});

test('parseNumericValue parses currency prefixes, unit suffixes, Indian commas, and accounting parentheses', () => {
  assert.equal(parseNumericValue('1,250.756 crore'), 1250.756);
  assert.equal(parseNumericValue('Rs. 450'), 450);
  assert.equal(parseNumericValue('INR 1,62,990.75'), 162990.75);
  assert.equal(parseNumericValue('(Rs. 1,943.25)'), -1943.25);
  assert.equal(parseNumericValue('INR (1,943) crore'), -1943);
  assert.equal(parseNumericValue('16.41%'), 16.41);
  assert.equal(parseNumericValue('2.5x'), 2.5);
  assert.equal(parseNumericValue('Page 12 of 300'), null);
  assert.equal(parseNumericValue('FY2025'), null);
});

test('formatMetricValue preserves 3+ decimal precision and accepts normalized verification status', () => {
  assert.equal(countDecimalPlaces('1,250.756 crore'), 3);
  assert.equal(countDecimalPlaces('64.125'), 3);
  assert.equal(countDecimalPlaces('162,990'), 0);
  const epsFormatted = formatMetricValue({
    name: 'eps',
    value: 64.125,
    original_value: '64.125',
    currency: 'INR',
    unit: 'per share',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    page: 1,
    validation_status: 'normalized',
  });
  assert.equal(epsFormatted.includes('64.125'), true);
  assert.equal(
    isVerifiedMetric({
      name: 'revenue',
      value: 162990.756,
      original_value: 'INR 1,62,990.756 crore',
      currency: 'INR',
      unit: 'crore',
      period: 'FY2025',
      reporting_scope: 'consolidated',
      page: 1,
      validation_status: 'normalized',
    }),
    true,
  );
  const revFormatted = formatMetricValue({
    name: 'revenue',
    value: 125.756,
    original_value: '125.756 crore',
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    page: 1,
    validation_status: 'validated',
  });
  assert.equal(revFormatted.includes('125.756'), true);
});

test('Stage 1: revenue priority operating_revenue > revenue > total_revenue is independent of array order', () => {
  const base = {
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    page: 10,
    validation_status: 'valid',
  };
  const revGeneric = { ...base, name: 'revenue', value: 166590 };
  const revOperating = { ...base, name: 'operating_revenue', value: 162990 };
  const revTotal = { ...base, name: 'total_revenue', value: 170000 };

  assert.equal(selectPreferredRevenueMetric([revTotal, revGeneric, revOperating])?.name, 'operating_revenue');
  assert.equal(selectPreferredRevenueMetric([revGeneric, revTotal, revOperating])?.name, 'operating_revenue');
  assert.equal(selectPreferredRevenueMetric([revTotal, revGeneric])?.name, 'revenue');
  assert.equal(selectPreferredRevenueMetric([revTotal])?.name, 'total_revenue');
  assert.equal(selectPreferredRevenueMetric([]), null);

  // Trend chart data also follows strict priority regardless of array order
  const trend = buildOverviewTrendData([revTotal, revGeneric, revOperating]);
  assert.equal(trend.length, 1);
  assert.equal(trend[0].Revenue, 162990);

  // dedupeDisplayMetrics keeps operating_revenue when equal values appear
  const deduped = dedupeDisplayMetrics([
    { ...base, name: 'revenue', value: 162990 },
    { ...base, name: 'operating_revenue', value: 162990 },
  ]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].name, 'operating_revenue');

  // resolveHeadlineKpi uses strict revenue priority
  const kpi = resolveHeadlineKpi(
    { key: REVENUE_PRIORITY[0], altKeys: REVENUE_PRIORITY.slice(1), label: 'Revenue' },
    { revenue: revGeneric, operating_revenue: revOperating, total_revenue: revTotal },
  );
  assert.equal(kpi.metric?.name, 'operating_revenue');
});

test('Stage 1: EBITDA never substitutes operating_profit or EBIT and shows EBITDA unavailable when missing', () => {
  const base = {
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    page: 12,
    validation_status: 'valid',
  };
  const ebitMetric = { ...base, name: 'ebit', value: 35662 };
  const opProfitMetric = { ...base, name: 'operating_profit', value: 34424 };
  const ebitdaMetric = { ...base, name: 'ebitda', value: 40474 };

  const missing = resolveHeadlineKpi(
    { key: 'ebitda', label: 'EBITDA', unavailableLabel: 'EBITDA unavailable' },
    { ebit: ebitMetric, operating_profit: opProfitMetric },
  );
  assert.equal(missing.label, 'EBITDA');
  assert.equal(missing.metric, null);
  assert.equal(missing.unavailableText, 'EBITDA unavailable');

  const present = resolveHeadlineKpi(
    { key: 'ebitda', label: 'EBITDA', unavailableLabel: 'EBITDA unavailable' },
    { ebit: ebitMetric, operating_profit: opProfitMetric, ebitda: ebitdaMetric },
  );
  assert.equal(present.label, 'EBITDA');
  assert.equal(present.metric?.name, 'ebitda');
  assert.equal(present.metric?.value, 40474);
});

test('Stage 1: humanizeMetricName returns clean labels for all separated Phase A metrics', () => {
  const expected: Record<string, string> = {
    diluted_eps: 'Diluted EPS',
    cash_generated_from_operations: 'Cash Generated from Operations',
    operating_revenue: 'Operating Revenue',
    profit_before_exceptional_items: 'Profit Before Exceptional Items',
    non_current_assets: 'Non-Current Assets',
    non_current_liabilities: 'Non-Current Liabilities',
    cost_of_sales: 'Cost of Sales',
    other_operating_revenue: 'Other Operating Revenue',
    unbilled_revenue: 'Unbilled Revenue',
    deferred_revenue: 'Deferred Revenue',
    long_term_borrowings: 'Long-Term Borrowings',
    short_term_borrowings: 'Short-Term Borrowings',
    cash_and_bank_balances: 'Cash & Bank Balances',
    closing_cash_balance: 'Closing Cash Balance',
    net_change_in_cash: 'Net Change in Cash',
  };
  for (const [key, label] of Object.entries(expected)) {
    assert.equal(humanizeMetricName(key), label);
  }
});


