import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyRatioGroup,
  dedupeDisplayMetrics,
  filterVerifiedMetrics,
  formatCompanyHeading,
  formatMetricValue,
  formatPercentChange,
  isRatioVerified,
  isVerifiedMetric,
  normalizeRiskClassification,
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
