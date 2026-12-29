// Automated tests covering all 15 required MarketPulse dashboard data-flow scenarios.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  filterVerifiedMetrics,
  runFinancialAnalysisAgent,
  runNormalizationAgent,
} from '../server/intelligenceEngine.js';
import {
  resetWorkflowLocksForTests,
  runLangGraphSixAgentWorkflow,
} from '../server/langgraphWorkflow.js';
import { buildReportDocument } from '../server/reportExport.js';
import { compareCandidateAuthority, deriveTotalLiabilities } from '../server/documentProcessor.js';

function mkMetric(overrides = {}) {
  return {
    name: 'revenue',
    original_metric_name: overrides.name || 'revenue',
    original_label: overrides.original_label || 'Revenue from operations',
    value: 162990,
    original_value: overrides.value ?? 162990,
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_period: 'FY2025',
    reporting_scope: 'consolidated',
    statement_type: 'income_statement',
    page: 276,
    table_id: 'PL-1',
    source: 'annual-report.pdf',
    source_text: 'Revenue from operations 1,62,990',
    extraction_confidence: 0.95,
    validation_status: 'validated',
    ...overrides,
  };
}

test('Scenario 1: revenue and total_income remain distinct during normalization', () => {
  const norm = runNormalizationAgent({
    metrics: [
      mkMetric({ name: 'operating_revenue', original_label: 'Revenue from operations', value: 162990 }),
      mkMetric({ name: 'total_income', original_label: 'Total income', value: 166590 }),
    ],
  });
  const rev = norm.normalized_metrics.find((m) => m.name === 'operating_revenue' || m.name === 'revenue');
  const totInc = norm.normalized_metrics.find((m) => m.name === 'total_income');
  assert.ok(rev);
  assert.ok(totInc);
  assert.equal(rev.value, 162990);
  assert.equal(totInc.value, 166590);
});

test('Scenario 2: net_profit (PAT) and profit_before_tax remain distinct', () => {
  const norm = runNormalizationAgent({
    metrics: [
      mkMetric({ name: 'profit_before_tax', original_label: 'Profit before tax', value: 37608 }),
      mkMetric({ name: 'profit_after_tax', original_label: 'Profit for the year', value: 26750 }),
    ],
  });
  const pbt = norm.normalized_metrics.find((m) => m.name === 'profit_before_tax');
  const pat = norm.normalized_metrics.find((m) => m.name === 'net_profit' || m.name === 'profit_after_tax');
  assert.ok(pbt);
  assert.ok(pat);
  assert.equal(pbt.value, 37608);
  assert.equal(pat.value, 26750);
  assert.notEqual(pbt.name, pat.name);
});

test('Scenario 3: EBITDA is never conflated with EBIT or operating_profit', () => {
  const norm = runNormalizationAgent({
    metrics: [
      mkMetric({ name: 'ebit', original_label: 'EBIT', value: 35662 }),
      mkMetric({ name: 'operating_profit', original_label: 'Operating profit', value: 34424 }),
    ],
  });
  assert.equal(norm.normalized_metrics.some((m) => m.name === 'ebitda'), false);
  const analysis = runFinancialAnalysisAgent(
    { metrics: norm.normalized_metrics },
    { period: 'FY2025', reporting_scope: 'consolidated' },
  );
  const ebitdaMargin = (analysis.ratios || []).find((r) => String(r.name || '').toLowerCase() === 'ebitda_margin');
  assert.equal(ebitdaMargin, undefined);
});

test('Scenario 4: total_assets and total_liabilities remain distinct and derived total_liabilities sums NC + C', () => {
  const nc = mkMetric({
    name: 'non_current_liabilities',
    original_label: 'Total non-current liabilities',
    statement_type: 'balance_sheet',
    value: 9850,
    page: 275,
  });
  const cl = mkMetric({
    name: 'current_liabilities',
    original_label: 'Total current liabilities',
    statement_type: 'balance_sheet',
    value: 42850,
    page: 275,
  });
  const assets = mkMetric({
    name: 'total_assets',
    original_label: 'Total assets',
    statement_type: 'balance_sheet',
    value: 148903,
    page: 274,
  });
  const derived = deriveTotalLiabilities([assets, nc, cl], 'doc-1', 'annual-report.pdf');
  const tl = derived.find((m) => m.name === 'total_liabilities');
  assert.ok(tl, 'expected total_liabilities to be derived from non_current + current liabilities');
  assert.equal(tl.value, 52700);
  assert.equal(tl.derived, true);
  assert.equal(tl.validation_status, 'pending');
});

test('Scenario 5: total_debt is never populated from total_liabilities', () => {
  const tl = mkMetric({
    name: 'total_liabilities',
    original_label: 'Total liabilities',
    statement_type: 'balance_sheet',
    value: 52700,
    page: 275,
  });
  const norm = runNormalizationAgent({ metrics: [tl] });
  assert.equal(norm.normalized_metrics.some((m) => m.name === 'total_debt'), false);
  const analysis = runFinancialAnalysisAgent({ metrics: norm.normalized_metrics });
  const deRatio = (analysis.ratios || []).find((r) => String(r.name || '').toLowerCase() === 'debt_to_equity_ratio');
  assert.equal(deRatio, undefined);
});

test('Scenario 6: cash_and_equivalents is never conflated with operating_cash_flow or cash_generated_from_operations', () => {
  const norm = runNormalizationAgent({
    metrics: [
      mkMetric({ name: 'cash_and_cash_equivalents', statement_type: 'balance_sheet', value: 24455, page: 274 }),
      mkMetric({ name: 'cash_generated_from_operations', statement_type: 'cash_flow', value: 41296, page: 283 }),
      mkMetric({ name: 'operating_cash_flow', statement_type: 'cash_flow', value: 35694, page: 283 }),
    ],
  });
  const cash = norm.normalized_metrics.find((m) => m.name === 'cash_and_equivalents' || m.name === 'cash_and_cash_equivalents');
  const cgo = norm.normalized_metrics.find((m) => m.name === 'cash_generated_from_operations');
  const ocf = norm.normalized_metrics.find((m) => m.name === 'operating_cash_flow');
  assert.equal(cash?.value, 24455);
  assert.equal(cgo?.value, 41296);
  assert.equal(ocf?.value, 35694);
});

test('Scenarios 7 & 8: FY2025 period selection and strict consolidated vs standalone vs unknown filtering', () => {
  const metrics = [
    mkMetric({ name: 'revenue', period: 'FY2025', reporting_scope: 'consolidated', value: 162990 }),
    mkMetric({ name: 'revenue', period: 'FY2024', reporting_scope: 'consolidated', value: 153670 }),
    mkMetric({ name: 'revenue', period: 'FY2025', reporting_scope: 'standalone', value: 136592 }),
    mkMetric({ name: 'revenue', period: 'FY2025', reporting_scope: 'unknown', value: 999999 }),
  ];
  const verified = filterVerifiedMetrics(metrics);
  assert.equal(verified.some((m) => m.reporting_scope === 'unknown'), false);
  assert.equal(verified.filter((m) => m.reporting_scope === 'consolidated' && m.period === 'FY2025')[0].value, 162990);
  assert.equal(verified.filter((m) => m.reporting_scope === 'standalone' && m.period === 'FY2025')[0].value, 136592);
});

test('Scenario 9: duplicate aliases merge when values match; lower-authority candidate is superseded', () => {
  const primary = mkMetric({
    name: 'revenue',
    original_label: 'Revenue from operations',
    statement_type: 'income_statement',
    value: 162990,
    page: 276,
  });
  const duplicateSame = mkMetric({
    name: 'operating_revenue',
    original_label: 'Operating revenue',
    statement_type: 'financial_highlights',
    value: 162990,
    page: 15,
  });
  const lowerAuthorityConflict = mkMetric({
    name: 'revenue',
    original_label: 'Total revenue (North America segment)',
    statement_type: 'segment_reporting',
    value: 94111,
    page: 75,
  });

  assert.ok(compareCandidateAuthority(primary, lowerAuthorityConflict) > 0);

  const mergedSame = runNormalizationAgent({ metrics: [primary, duplicateSame] });
  assert.ok(mergedSame.alias_merges.length >= 1);

  const superseded = runNormalizationAgent({ metrics: [primary, lowerAuthorityConflict] });
  const loser = superseded.normalized_metrics.find((m) => m.value === 94111);
  const winner = superseded.normalized_metrics.find((m) => m.value === 162990);
  assert.equal(loser?.disposition, 'superseded_lower_authority');
  assert.equal(loser?.validation_status, 'superseded');
  assert.equal(loser?.verification_status, 'SUPERSEDED');
  assert.equal(winner?.validation_status, 'validated');
});

test('Scenario 10: equal-authority conflicting metrics are both marked NEEDS_REVIEW', () => {
  const a = mkMetric({
    name: 'total_assets',
    original_label: 'Total assets',
    statement_type: 'balance_sheet',
    value: 148903,
    page: 274,
  });
  const b = mkMetric({
    name: 'total_assets',
    original_label: 'Total assets',
    statement_type: 'balance_sheet',
    value: 149500,
    page: 275,
  });
  const norm = runNormalizationAgent({ metrics: [a, b] });
  assert.equal(norm.status, 'needs_review');
  assert.ok(norm.conflicts.length >= 1);
  for (const m of norm.normalized_metrics) {
    assert.equal(m.validation_status, 'needs_review');
    assert.equal(m.verification_status, 'NEEDS_REVIEW');
  }
  const verifiedOnly = filterVerifiedMetrics(norm.normalized_metrics);
  assert.equal(verifiedOnly.length, 0);
});

test('Scenario 11: evidence metadata (page, table_id, original_label) is preserved end-to-end', () => {
  const norm = runNormalizationAgent({
    metrics: [
      mkMetric({
        name: 'net_profit',
        original_label: 'Profit for the year',
        value: 26750,
        page: 276,
        table_id: 'CONSOL-PL-2025',
      }),
    ],
  });
  const m = norm.normalized_metrics[0];
  assert.equal(m.page, 276);
  assert.equal(m.table_id, 'CONSOL-PL-2025');
  assert.equal(m.original_label, 'Profit for the year');
  assert.equal(m.evidence?.page, 276);
  assert.equal(m.evidence?.table_id, 'CONSOL-PL-2025');
});

test('Scenarios 12 & 13: buildReportDocument maps dashboard metrics and explains missing/withheld items', () => {
  const docMetrics = [
    mkMetric({ name: 'operating_revenue', value: 162990, page: 276 }),
    mkMetric({ name: 'total_assets', statement_type: 'balance_sheet', value: 148903, page: 274 }),
    mkMetric({ name: 'total_debt', statement_type: 'balance_sheet', value: 500, unit: '', currency: '', validation_status: 'rejected', page: null }),
  ];
  const report = buildReportDocument({
    execution_id: 'exec-map-1',
    filename: 'annual-report.pdf',
    orchestration_status: 'completed',
    validated_extraction: { metrics: docMetrics },
    financial_analysis: {
      ratios: [
        { name: 'current_ratio', value: 2.27, unit: 'x', calculation_status: 'CALCULATED', period: 'FY2025', reporting_scope: 'consolidated' },
        { name: 'gross_margin', value: 185, unit: '%', calculation_status: 'NEEDS_REVIEW', anomaly_detected: true, anomaly_reason: 'Gross margin outside [-100%, 100%]', period: 'FY2025', reporting_scope: 'consolidated' },
      ],
      missing_indicators: [
        { indicator: 'ebitda', period: 'FY2025', reporting_scope: 'consolidated', reason: 'Not reported in source statement' },
      ],
    },
    risk_analysis: { findings_8part: [] },
    workflow: { status: 'COMPLETED', stages: [] },
  });

  assert.equal(report.total_metrics_count, 2);
  assert.equal(report.excluded_metrics_count, 1);
  assert.equal(report.ratios.length, 1);
  assert.equal(report.withheld_ratios.length, 1);
  assert.ok(report.missing_or_conflicting.some((x) => x.type === 'ratio_withheld'));
  assert.ok(report.missing_or_conflicting.some((x) => x.type === 'missing_indicator' && x.label === 'ebitda'));
  assert.ok(report.missing_or_conflicting.some((x) => x.type === 'unverified_excluded'));
});

test('Scenario 14: runLangGraphSixAgentWorkflow handles partial completion and preserves stage 1-3 outputs', async () => {
  resetWorkflowLocksForTests();
  const result = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'partial.pdf', pages: [{ page: 1, text: 'Sample' }] },
    executionId: 'exec-partial-14',
    options: { maxRetries: 0, timeoutMs: 2000, retryDelayMs: 0 },
    runners: {
      stage1: async () => ({ output: { document_type: 'annual_report' } }),
      stage2: async () => ({ output: { metrics: [mkMetric({ value: 162990 })] } }),
      stage3: async () => ({ output: { validated_metrics: [mkMetric({ value: 162990 })] } }),
      stage4: async () => { throw new Error('Simulated normalization failure'); },
      stage5: async () => ({ output: { ratios: [] } }),
      stage6: async () => ({ output: { summary: 'should not run' } }),
    },
  });

  assert.equal(result.detailedWorkflowStatus, 'PARTIAL');
  assert.equal(result.workflow.workflow_status, 'PARTIAL');
  assert.equal(result.workflow.status, 'FAILED');
  assert.equal(result.partialCompletion, true);
  assert.deepEqual(result.succeededStages, [
    'document_intelligence',
    'financial_extraction',
    'validation_reconciliation',
  ]);
  assert.deepEqual(result.failedStages, ['normalization']);
  assert.deepEqual(result.blockedStages, [
    'financial_calculation',
    'financial_analysis_reporting',
  ]);
  assert.ok(result.savedOutputs.document_agent);
  assert.ok(result.savedOutputs.extraction);
  assert.ok(result.savedOutputs.validation);
});

test('Scenario 15: buildReportDocument handles partial LangGraph workflow stages (stage_key/stage_number fallback) and withheld ratios', () => {
  const report = buildReportDocument({
    execution_id: 'exec-partial-15',
    filename: 'partial-report.pdf',
    validated_extraction: {
      metrics: [mkMetric({ name: 'operating_revenue', value: 162990 })],
    },
    financial_analysis: {
      ratios: [
        { name: 'current_ratio', value: 99, unit: 'x', calculation_status: 'NEEDS_REVIEW', anomaly_detected: true, anomaly_reason: 'Current ratio outside [0x, 50x]' },
      ],
    },
    // Omit succeeded_stages/failed_stages/blocked_stages so buildReportDocument exercises fallback stageLabel mapping!
    workflow: {
      status: 'PARTIAL',
      stages: [
        { stage_number: 1, stage_key: 'document_intelligence', agent_name: 'document_agent', status: 'COMPLETED' },
        { stage_number: 2, stage_key: 'financial_extraction', agent_name: 'extraction', status: 'COMPLETED' },
        { stage_number: 3, stage_key: 'validation_reconciliation', agent_name: 'validation', status: 'COMPLETED' },
        { stage_number: 4, stage_key: 'normalization', agent_name: 'normalization', status: 'FAILED' },
        { stage_number: 5, stage_key: 'financial_calculation', agent_name: 'financial_analysis', status: 'BLOCKED' },
        { stage_number: 6, stage_key: 'financial_analysis_reporting', agent_name: 'reporting', status: 'BLOCKED' },
      ],
    },
  });

  assert.equal(report.workflow_status, 'PARTIAL');
  assert.equal(report.partial_completion, true);
  assert.deepEqual(report.succeeded_stages, [
    'document_intelligence',
    'financial_extraction',
    'validation_reconciliation',
  ]);
  assert.deepEqual(report.failed_stages, ['normalization']);
  assert.deepEqual(report.blocked_stages, [
    'financial_calculation',
    'financial_analysis_reporting',
  ]);
  assert.equal(report.risk_analysis.status, 'blocked');
  assert.ok(report.missing_sections.includes('risk_analysis'));
  assert.equal(report.withheld_ratios.length, 1);
  assert.ok(report.missing_or_conflicting.some((m) => m.type === 'ratio_withheld'));
  assert.equal(report.executive_summary.risk_summary, 'Risk analysis did not complete; risk status unavailable.');
});
