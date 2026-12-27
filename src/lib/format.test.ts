import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyRatioGroup,
  countDecimalPlaces,
  dedupeDisplayMetrics,
  filterVerifiedMetrics,
  formatCompanyHeading,
  formatMetricValue,
  formatPercentChange,
  isRatioVerified,
  isVerifiedMetric,
  normalizeRiskClassification,
  parseNumericValue,
  periodSortKey,
  selectLatestPeriodMetrics,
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

