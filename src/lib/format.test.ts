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
  resolveOverviewCardState,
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

test('Overview card states: Verified and Derived include originalLabel and citation', () => {
  const verifiedRev = {
    name: 'operating_revenue',
    original_label: 'Revenue from operations',
    value: 162990,
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    page: 276,
    table_id: 'PL-1',
    validation_status: 'validated',
    verification_status: 'VERIFIED',
  };
  const derivedLiab = {
    name: 'total_liabilities',
    original_label: 'Total Liabilities (NC + C)',
    value: 52700,
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    page: 275,
    validation_status: 'calculated_from_validated',
    verification_status: 'DERIVED',
  };

  const revCard = resolveOverviewCardState(
    { key: 'revenue', altKeys: ['operating_revenue', 'total_revenue'], label: 'Revenue' },
    {
      verifiedByName: { operating_revenue: verifiedRev },
      allMetrics: [verifiedRev],
      activeScope: 'consolidated',
      activePeriod: 'FY2025',
    },
  );
  assert.equal(revCard.state, 'Verified');
  assert.equal(revCard.originalLabel, 'Revenue from operations');
  assert.match(revCard.citation, /FY2025/);
  assert.match(revCard.citation, /p\.\s*276/);
  assert.match(revCard.citation, /Table PL-1/);

  const liabCard = resolveOverviewCardState(
    { key: 'total_liabilities', label: 'Total Liabilities' },
    {
      verifiedByName: { total_liabilities: derivedLiab },
      allMetrics: [derivedLiab],
      activeScope: 'consolidated',
      activePeriod: 'FY2025',
    },
  );
  assert.equal(liabCard.state, 'Derived');
  assert.equal(liabCard.originalLabel, 'Total Liabilities (NC + C)');
});

test('Overview card states: all 6 unavailable/review reasons resolve accurately', () => {
  const base = {
    name: 'total_assets',
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    page: 274,
  };

  // 1. Not extracted
  const notExtracted = resolveOverviewCardState(
    { key: 'total_assets', label: 'Total Assets' },
    { verifiedByName: {}, allMetrics: [], activeScope: 'consolidated', activePeriod: 'FY2025' },
  );
  assert.equal(notExtracted.state, 'Unavailable');
  assert.equal(notExtracted.reason, 'Not extracted');

  // 2. Conflicting source values -> Needs review
  const conflictMetric = {
    ...base,
    value: 148903,
    validation_status: 'needs_review',
    verification_status: 'NEEDS_REVIEW',
    has_duplicate_conflict: true,
    conflicting_values: [{ value: 148903, page: 274 }, { value: 124936, page: 194 }],
  };
  const conflictCard = resolveOverviewCardState(
    { key: 'total_assets', label: 'Total Assets' },
    { verifiedByName: {}, allMetrics: [conflictMetric], activeScope: 'consolidated', activePeriod: 'FY2025' },
  );
  assert.equal(conflictCard.state, 'Needs review');
  assert.equal(conflictCard.reason, 'Conflicting source values');
  assert.equal(conflictCard.conflictingValues.length, 2);

  // 3. Review required without conflict -> Needs review (Verification failed)
  const reviewMetric = {
    ...base,
    value: 148903,
    validation_status: 'review_required',
    verification_status: 'NEEDS_REVIEW',
  };
  const reviewCard = resolveOverviewCardState(
    { key: 'total_assets', label: 'Total Assets' },
    { verifiedByName: {}, allMetrics: [reviewMetric], activeScope: 'consolidated', activePeriod: 'FY2025' },
  );
  assert.equal(reviewCard.state, 'Needs review');
  assert.equal(reviewCard.reason, 'Verification failed');

  // 4. Insufficient evidence (missing unit and location)
  const noEvidenceMetric = {
    name: 'total_assets',
    value: 148903,
    currency: '',
    unit: '',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    validation_status: 'rejected',
  };
  const noEvidenceCard = resolveOverviewCardState(
    { key: 'total_assets', label: 'Total Assets' },
    { verifiedByName: {}, allMetrics: [noEvidenceMetric], activeScope: 'consolidated', activePeriod: 'FY2025' },
  );
  assert.equal(noEvidenceCard.state, 'Unavailable');
  assert.equal(noEvidenceCard.reason, 'Insufficient evidence');

  // 5. Verification failed (has evidence, rejected)
  const failedVerifMetric = {
    ...base,
    value: 148903,
    validation_status: 'rejected',
    verification_status: 'REJECTED',
  };
  const failedVerifCard = resolveOverviewCardState(
    { key: 'total_assets', label: 'Total Assets' },
    { verifiedByName: {}, allMetrics: [failedVerifMetric], activeScope: 'consolidated', activePeriod: 'FY2025' },
  );
  assert.equal(failedVerifCard.state, 'Unavailable');
  assert.equal(failedVerifCard.reason, 'Verification failed');

  // 6. Period mismatch
  const priorPeriodMetric = {
    ...base,
    period: 'FY2024',
    value: 137814,
    validation_status: 'validated',
  };
  const periodMismatch = resolveOverviewCardState(
    { key: 'total_assets', label: 'Total Assets' },
    { verifiedByName: {}, allMetrics: [priorPeriodMetric], activeScope: 'consolidated', activePeriod: 'FY2025' },
  );
  assert.equal(periodMismatch.state, 'Unavailable');
  assert.match(periodMismatch.reason, /Period mismatch/);
  assert.match(periodMismatch.citation, /FY2024/);

  // 7. Scope mismatch
  const standaloneMetric = {
    ...base,
    reporting_scope: 'standalone',
    value: 124936,
    validation_status: 'validated',
  };
  const scopeMismatch = resolveOverviewCardState(
    { key: 'total_assets', label: 'Total Assets' },
    { verifiedByName: {}, allMetrics: [standaloneMetric], activeScope: 'consolidated', activePeriod: 'FY2025' },
  );
  assert.equal(scopeMismatch.state, 'Unavailable');
  assert.match(scopeMismatch.reason, /Scope mismatch/);
  assert.match(scopeMismatch.citation, /standalone/i);
});

test('Canonical separation: total_debt never uses total_liabilities; cash_and_equivalents never uses operating_cash_flow', () => {
  const base = {
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    page: 275,
    validation_status: 'validated',
  };
  const totalLiabilities = { ...base, name: 'total_liabilities', value: 52700 };
  const ocf = { ...base, name: 'operating_cash_flow', value: 35694 };
  const cgo = { ...base, name: 'cash_generated_from_operations', value: 41296 };
  const pbt = { ...base, name: 'profit_before_tax', value: 37608 };
  const totalIncome = { ...base, name: 'total_income', value: 166590 };

  const debtCard = resolveOverviewCardState(
    { key: 'total_debt', label: 'Total Debt' },
    { verifiedByName: { total_liabilities: totalLiabilities }, allMetrics: [totalLiabilities], activeScope: 'consolidated', activePeriod: 'FY2025' },
  );
  assert.equal(debtCard.state, 'Unavailable');
  assert.equal(debtCard.metric, null);

  const cashCard = resolveOverviewCardState(
    { key: 'cash_and_equivalents', altKeys: ['cash_and_cash_equivalents'], label: 'Cash & Equivalents' },
    { verifiedByName: { operating_cash_flow: ocf, cash_generated_from_operations: cgo }, allMetrics: [ocf, cgo], activeScope: 'consolidated', activePeriod: 'FY2025' },
  );
  assert.equal(cashCard.state, 'Unavailable');
  assert.equal(cashCard.metric, null);

  const patCard = resolveOverviewCardState(
    { key: 'net_profit', altKeys: ['profit_after_tax'], label: 'Net Profit' },
    { verifiedByName: { profit_before_tax: pbt }, allMetrics: [pbt], activeScope: 'consolidated', activePeriod: 'FY2025' },
  );
  assert.equal(patCard.state, 'Unavailable');
  assert.equal(patCard.metric, null);

  const revCard = resolveOverviewCardState(
    { key: 'revenue', altKeys: ['operating_revenue', 'total_revenue'], label: 'Revenue' },
    { verifiedByName: { total_income: totalIncome }, allMetrics: [totalIncome], activeScope: 'consolidated', activePeriod: 'FY2025' },
  );
  assert.equal(revCard.state, 'Unavailable');
  assert.equal(revCard.metric, null);
});

test('selectLatestPeriodMetrics respects preferredScope/preferredPeriod and rejects unknown scope', () => {
  const mk = (name: string, value: number, scope: string, period: string) => ({
    name,
    value,
    currency: 'INR',
    unit: 'crore',
    reporting_scope: scope,
    period,
    page: 10,
    validation_status: 'validated',
  });
  const list = [
    mk('revenue', 162990, 'consolidated', 'FY2025'),
    mk('revenue', 153670, 'consolidated', 'FY2024'),
    mk('revenue', 136592, 'standalone', 'FY2025'),
    mk('revenue', 999999, 'unknown', 'FY2025'),
  ];

  const defaultSel = selectLatestPeriodMetrics(list);
  assert.equal(defaultSel.scope, 'consolidated');
  assert.equal(defaultSel.period, 'FY2025');
  assert.equal(defaultSel.byName.revenue?.value, 162990);
  assert.ok(!defaultSel.availableScopes.includes('unknown'));

  const standaloneSel = selectLatestPeriodMetrics(list, 'standalone', 'FY2025');
  assert.equal(standaloneSel.scope, 'standalone');
  assert.equal(standaloneSel.byName.revenue?.value, 136592);

  const priorSel = selectLatestPeriodMetrics(list, 'consolidated', 'FY2024');
  assert.equal(priorSel.period, 'FY2024');
  assert.equal(priorSel.byName.revenue?.value, 153670);
});

test('isVerifiedMetric rejects conflicts, superseded, and invalid verification_status', () => {
  const valid = {
    name: 'revenue',
    value: 162990,
    currency: 'INR',
    unit: 'crore',
    reporting_scope: 'consolidated',
    period: 'FY2025',
    page: 276,
    validation_status: 'validated',
    verification_status: 'VERIFIED',
  };
  assert.equal(isVerifiedMetric(valid), true);
  assert.equal(isVerifiedMetric({ ...valid, has_duplicate_conflict: true }), false);
  assert.equal(isVerifiedMetric({ ...valid, is_conflict: true }), false);
  assert.equal(isVerifiedMetric({ ...valid, validation_status: 'superseded' }), false);
  assert.equal(isVerifiedMetric({ ...valid, verification_status: 'NEEDS_REVIEW' }), false);
  assert.equal(isVerifiedMetric({ ...valid, verification_status: 'REJECTED' }), false);
});

test('dedupeDisplayMetrics collapses cash_and_cash_equivalents, profit_after_tax, and revenue aliases', () => {
  const base = {
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    page: 274,
    validation_status: 'validated',
  };
  const deduped = dedupeDisplayMetrics([
    { ...base, name: 'cash_and_cash_equivalents', value: 24455 },
    { ...base, name: 'cash_and_equivalents', value: 24455 },
    { ...base, name: 'profit_after_tax', value: 26750 },
    { ...base, name: 'net_profit', value: 26750 },
    { ...base, name: 'revenue', value: 162990 },
    { ...base, name: 'operating_revenue', value: 162990 },
  ]);
  const names = deduped.map((m) => m.name);
  assert.equal(deduped.length, 3);
  assert.ok(names.includes('cash_and_equivalents'));
  assert.ok(names.includes('net_profit'));
  assert.ok(names.includes('operating_revenue'));
});



