import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  parseDocumentBuffer,
  orchestrateDocument,
  buildSemanticChunks,
  computeCandidateAuthority,
} from '../server/documentProcessor.js';
import {
  runNormalizationAgent,
  runFinancialAnalysisAgent,
  detectRatioAnomaly,
  PLAUSIBILITY_RULE_RATIONALE,
} from '../server/intelligenceEngine.js';
import {
  canonicalizeMetricName,
  compareLatestYears,
  compareFinancialResults,
} from '../server/comparison.js';

async function buildPdf(pages) {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  for (const pageLines of pages) {
    const page = pdfDoc.addPage([842, 1190]);
    let y = 1130;
    for (const line of pageLines) {
      page.drawText(String(line), { x: 40, y, size: 10, font });
      y -= 16;
    }
  }
  return Buffer.from(await pdfDoc.save());
}

async function runOfflinePipeline(pages, filename, execId) {
  const buf = await buildPdf(pages);
  const parsed = await parseDocumentBuffer(buf, filename);
  const out = await orchestrateDocument(parsed, execId, { userId: 9902, skipLlmExtraction: true });
  return { parsed, out };
}

function makeMetric(overrides = {}) {
  const name = overrides.name || 'operating_revenue';
  const period = overrides.period || 'FY2025';
  return {
    name,
    original_metric_name: overrides.original_metric_name || name,
    original_label: overrides.original_label || name.replace(/_/g, ' '),
    value: overrides.value ?? 1000,
    original_value: String(overrides.original_value ?? overrides.value ?? 1000),
    currency: overrides.currency ?? 'INR',
    unit: overrides.unit ?? 'crore',
    period,
    raw_period: overrides.raw_period || period,
    reporting_scope: overrides.reporting_scope || 'consolidated',
    scope_source: overrides.scope_source || 'statement_header',
    statement_type: overrides.statement_type || 'profit_and_loss',
    validation_status: overrides.validation_status || 'validated',
    verification_status: overrides.verification_status || 'VERIFIED',
    extraction_confidence: overrides.extraction_confidence ?? 0.95,
    source: overrides.source || 'synthetic_fy25.pdf',
    page: overrides.page ?? 10,
    sheet: overrides.sheet ?? null,
    table: overrides.table ?? 'Consolidated Statement',
    row: overrides.row ?? (overrides.original_label || name.replace(/_/g, ' ')),
    column: overrides.column ?? period,
    source_text: overrides.source_text || `${name} ${overrides.value ?? 1000} ${period}`,
    ...overrides,
  };
}

function makeExec(companyName, metrics, calculations = [], filename = 'synthetic.pdf') {
  return {
    filename,
    validated_extraction: {
      company_name: companyName,
      metrics,
      calculations,
    },
  };
}

// -------------------------------------------------------------------------
// 1. Consolidated vs standalone isolation
// -------------------------------------------------------------------------
test('P1-1: Consolidated vs standalone isolation across extraction, ratios, and comparison', async () => {
  const pages = [
    [
      'Helios Tech Ltd.',
      'Consolidated Statement of Profit and Loss',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Revenue from operations | 40,000 | 35,000',
      'Profit after tax | 8,000 | 7,000',
    ],
    [
      'Helios Tech Ltd.',
      'Standalone Statement of Profit and Loss',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Revenue from operations | 25,000 | 22,000',
      'Profit after tax | 7,500 | 6,600',
    ],
  ];

  const { out } = await runOfflinePipeline(pages, 'helios_scopes.pdf', 'p1-1-scopes');
  const consCmp = compareLatestYears(
    { filename: 'helios_scopes.pdf', validated_extraction: out.validation.validated_extraction },
    { scope: 'consolidated', previousPeriod: 'FY2024', currentPeriod: 'FY2025' }
  );
  const stdCmp = compareLatestYears(
    { filename: 'helios_scopes.pdf', validated_extraction: out.validation.validated_extraction },
    { scope: 'standalone', previousPeriod: 'FY2024', currentPeriod: 'FY2025' }
  );

  assert.equal(consCmp.status, 'success');
  assert.equal(consCmp.selected_scope, 'consolidated');
  const consRev = consCmp.comparisons.find((c) => c.canonical_metric === 'operating_revenue');
  assert.equal(consRev?.left.value, 35000);
  assert.equal(consRev?.right.value, 40000);

  assert.equal(stdCmp.status, 'success');
  assert.equal(stdCmp.selected_scope, 'standalone');
  const stdRev = stdCmp.comparisons.find((c) => c.canonical_metric === 'operating_revenue');
  assert.equal(stdRev?.left.value, 22000);
  assert.equal(stdRev?.right.value, 25000);

  // Peer comparison must refuse to compare consolidated vs standalone
  const left = { identity: { company_name: 'Alpha', human_confirmed: true }, label: 'Alpha', result: makeExec('Alpha', [makeMetric({ reporting_scope: 'consolidated', value: 40000 })]) };
  const right = { identity: { company_name: 'Beta', human_confirmed: true }, label: 'Beta', result: makeExec('Beta', [makeMetric({ reporting_scope: 'standalone', value: 25000 })]) };
  const peerMismatch = compareFinancialResults({ mode: 'companies', left, right, period: 'FY2025' });
  assert.equal(peerMismatch.status, 'NOT_COMPARABLE');
  assert.equal(peerMismatch.excluded_metrics[0]?.reason_code, 'scope_mismatch');
});

// -------------------------------------------------------------------------
// 2. FY2025 vs FY2024 column alignment
// -------------------------------------------------------------------------
test('P1-2: FY2025 vs FY2024 column alignment stays exact including dash placeholders', async () => {
  const pages = [[
    'Vertex Corp.',
    'Consolidated Balance Sheet',
    'All amounts in INR crore',
    'Particulars | Note | FY2025 | FY2024',
    'Total assets | 2.1 | 92,400 | 84,100',
    'Total current assets | 2.4 | 31,200 | 28,900',
    'Total current liabilities | 2.9 | - | 14,500',
    'Total equity | 2.12 | 60,000 | 55,000',
  ]];

  const { out } = await runOfflinePipeline(pages, 'vertex_align.pdf', 'p1-2-align');
  const metrics = out.extraction.metrics;
  const pick = (name, yr) => metrics.find((m) => m.name === name && String(m.canonical_period_id || m.period).includes(yr));

  assert.equal(pick('total_assets', 'FY2025')?.value, 92400);
  assert.equal(pick('total_assets', 'FY2024')?.value, 84100);
  assert.equal(pick('current_assets', 'FY2025')?.value, 31200);
  assert.equal(pick('current_assets', 'FY2024')?.value, 28900);
  // Dash in FY2025 must NOT shift FY2024's 14,500 into FY2025
  assert.equal(pick('current_liabilities', 'FY2025'), undefined);
  assert.equal(pick('current_liabilities', 'FY2024')?.value, 14500);
});

// -------------------------------------------------------------------------
// 3. Current-ratio anomaly detection
// -------------------------------------------------------------------------
test('P1-3: Current-ratio anomaly detection flags impossible, extreme (>50x), and risk-corroborated (>10x) ratios with NEEDS_REVIEW', () => {
  // Rationale metadata is explicitly documented
  assert.ok(PLAUSIBILITY_RULE_RATIONALE.current_ratio.rationale.length > 50);
  assert.equal(PLAUSIBILITY_RULE_RATIONALE.current_ratio.extreme_review_threshold, 50);
  assert.equal(PLAUSIBILITY_RULE_RATIONALE.current_ratio.elevated_watch_threshold, 10);

  // Case A: Negative ratio
  const negReasons = detectRatioAnomaly('current_ratio', -2.5, [
    makeMetric({ name: 'current_assets', value: 100 }),
    makeMetric({ name: 'current_liabilities', value: -40 }),
  ]);
  assert.ok(negReasons.length > 0);
  assert.match(negReasons[0], /cannot be negative/i);

  // Case B: Extreme outlier (> 50x) via runFinancialAnalysisAgent — preserved, NOT discarded
  const extremeNorm = runNormalizationAgent({
    metrics: [
      makeMetric({ name: 'current_assets', value: 50000, statement_type: 'balance_sheet', page: 31 }),
      makeMetric({ name: 'current_liabilities', value: 800, statement_type: 'balance_sheet', page: 31 }),
    ],
  });
  const extremeFa = runFinancialAnalysisAgent(extremeNorm);
  const extremeCr = extremeFa.ratios.find((r) => r.name === 'current_ratio');
  assert.ok(extremeCr, 'Extreme current_ratio must be preserved, never silently discarded');
  assert.equal(extremeCr.value, 62.5);
  assert.equal(extremeCr.calculation_status, 'NEEDS_REVIEW');
  assert.equal(extremeCr.validation_status, 'NEEDS_REVIEW');
  assert.equal(extremeCr.anomaly_detected, true);
  assert.match(extremeCr.anomaly_reasons[0], /50x|extreme/i);
  assert.equal(extremeCr.inputs.length, 2);
  assert.equal(extremeCr.inputs[0].page, 31);

  // Case C: Elevated ratio (~14.42x) corroborated by tiny denominator (<3% of total_assets) -> NEEDS_REVIEW
  const suspectNorm = runNormalizationAgent({
    metrics: [
      makeMetric({ name: 'current_assets', value: 45406, statement_type: 'balance_sheet', page: 31 }),
      makeMetric({ name: 'current_liabilities', value: 3148, statement_type: 'balance_sheet', page: 31 }),
      makeMetric({ name: 'total_assets', value: 124936, statement_type: 'balance_sheet', page: 31 }),
    ],
  });
  const suspectFa = runFinancialAnalysisAgent(suspectNorm);
  const suspectCr = suspectFa.ratios.find((r) => r.name === 'current_ratio');
  assert.ok(suspectCr, 'Elevated suspect current_ratio must be preserved for analyst review');
  assert.equal(suspectCr.value, 14.42);
  assert.equal(suspectCr.calculation_status, 'NEEDS_REVIEW');
  assert.equal(suspectCr.anomaly_detected, true);
  assert.match(suspectCr.anomaly_reasons[0], /total_assets|denominator/i);
  assert.equal(suspectFa.anomalies.some((a) => a.name === 'current_ratio'), true);

  // Case D: Elevated ratio (>10x) with low extraction confidence -> NEEDS_REVIEW
  const lowConfReasons = detectRatioAnomaly(
    'current_ratio',
    12.5,
    [
      makeMetric({ name: 'current_assets', value: 1000, extraction_confidence: 0.95 }),
      makeMetric({ name: 'current_liabilities', value: 80, extraction_confidence: 0.72 }),
    ],
    { totalAssets: makeMetric({ name: 'total_assets', value: 1200 }) }
  );
  assert.ok(lowConfReasons.length > 0);
  assert.match(lowConfReasons[0], /confidence/i);
});

// -------------------------------------------------------------------------
// 4. Legitimately high current ratios
// -------------------------------------------------------------------------
test('P1-4: Legitimately high current ratio (~12.5x) on clean, high-confidence balance sheet is NOT rejected', () => {
  const cleanNorm = runNormalizationAgent({
    metrics: [
      makeMetric({ name: 'current_assets', value: 1000, statement_type: 'balance_sheet', page: 18, extraction_confidence: 0.96 }),
      makeMetric({ name: 'current_liabilities', value: 80, statement_type: 'balance_sheet', page: 18, extraction_confidence: 0.96 }),
      makeMetric({ name: 'total_assets', value: 1200, statement_type: 'balance_sheet', page: 18, extraction_confidence: 0.96 }),
      makeMetric({ name: 'operating_revenue', value: 1500, statement_type: 'profit_and_loss', page: 16, extraction_confidence: 0.96 }),
    ],
  });
  const fa = runFinancialAnalysisAgent(cleanNorm);
  const cr = fa.ratios.find((r) => r.name === 'current_ratio');
  assert.ok(cr);
  assert.equal(cr.value, 12.5);
  assert.equal(cr.calculation_status, 'CALCULATED');
  assert.equal(cr.validation_status, 'calculated_from_validated');
  assert.equal(cr.verification_status, 'VERIFIED');
  assert.equal(cr.anomaly_detected, false);
  assert.equal(cr.high_liquidity_flagged, true);
  assert.match(cr.liquidity_note || '', /Elevated liquidity/i);
});

// -------------------------------------------------------------------------
// 5. Deferred revenue classification
// -------------------------------------------------------------------------
test('P1-5: Deferred revenue stays balance_sheet, separate from revenue/operating_revenue, excluding deferred tax', async () => {
  const pages = [[
    'Nimbus Cloud Ltd.',
    'Consolidated Balance Sheet',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Deferred revenue | 4,250 | 3,900',
    'Deferred tax liabilities (deferred revenue timing) | 310 | 280',
  ]];
  const { out } = await runOfflinePipeline(pages, 'nimbus_deferred.pdf', 'p1-5-deferred');
  const metrics = out.extraction.metrics;
  const def25 = metrics.filter((m) => m.name === 'deferred_revenue' && String(m.canonical_period_id || m.period).includes('FY2025'));
  assert.equal(def25.length, 1);
  assert.equal(def25[0].value, 4250);
  assert.equal(def25[0].statement_type, 'balance_sheet');
  assert.equal(metrics.some((m) => (m.name === 'revenue' || m.name === 'operating_revenue') && m.value === 4250), false);
  assert.equal(canonicalizeMetricName('deferred_revenue'), 'deferred_revenue');
  assert.notEqual(canonicalizeMetricName('deferred_revenue'), canonicalizeMetricName('operating_revenue'));
});

// -------------------------------------------------------------------------
// 6. Basic EPS vs diluted EPS separation
// -------------------------------------------------------------------------
test('P1-6: Basic EPS and Diluted EPS remain separate in extraction and comparison', async () => {
  const pages = [[
    'Orion Retail Ltd.',
    'Consolidated Statement of Profit and Loss',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Basic earnings per equity share | 41.25 | 36.80',
    'Diluted earnings per equity share | 40.90 | 36.50',
  ]];
  const { out } = await runOfflinePipeline(pages, 'orion_eps.pdf', 'p1-6-eps');
  const cmp = compareLatestYears(
    { filename: 'orion_eps.pdf', validated_extraction: out.validation.validated_extraction },
    { scope: 'consolidated', previousPeriod: 'FY2024', currentPeriod: 'FY2025' }
  );
  const basic = cmp.comparisons.find((c) => c.canonical_metric === 'eps');
  const diluted = cmp.comparisons.find((c) => c.canonical_metric === 'diluted_eps');
  assert.equal(basic?.left.value, 36.8);
  assert.equal(basic?.right.value, 41.25);
  assert.equal(diluted?.left.value, 36.5);
  assert.equal(diluted?.right.value, 40.9);
  assert.notEqual(canonicalizeMetricName('eps'), canonicalizeMetricName('diluted_eps'));
});

// -------------------------------------------------------------------------
// 7. Cash generated from operations vs operating cash flow
// -------------------------------------------------------------------------
test('P1-7: Cash generated from operations and operating cash flow remain strictly separate', async () => {
  const pages = [[
    'Cedar Energy Ltd.',
    'Consolidated Statement of Cash Flows',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Cash generated from operations | 9,100 | 8,400',
    'Net cash generated by operating activities | 7,600 | 7,050',
  ]];
  const { out } = await runOfflinePipeline(pages, 'cedar_cf.pdf', 'p1-7-cf');
  const cmp = compareLatestYears(
    { filename: 'cedar_cf.pdf', validated_extraction: out.validation.validated_extraction },
    { scope: 'consolidated', previousPeriod: 'FY2024', currentPeriod: 'FY2025' }
  );
  const cgo = cmp.comparisons.find((c) => c.canonical_metric === 'cash_generated_from_operations');
  const ocf = cmp.comparisons.find((c) => c.canonical_metric === 'operating_cash_flow');
  assert.equal(cgo?.right.value, 9100);
  assert.equal(ocf?.right.value, 7600);
  assert.notEqual(cgo?.right.value, ocf?.right.value);
});

// -------------------------------------------------------------------------
// 8. Missing financial metrics
// -------------------------------------------------------------------------
test('P1-8: Missing financial metrics report NOT_CALCULATED / NOT_COMPARABLE without fabrication', () => {
  const norm = runNormalizationAgent({
    metrics: [
      makeMetric({ name: 'operating_revenue', value: 12000, period: 'FY2025' }),
      makeMetric({ name: 'profit_after_tax', value: 2100, period: 'FY2024' }),
    ],
  });
  const fa = runFinancialAnalysisAgent(norm);
  const npm25 = fa.not_calculated.find((n) => n.metric_name === 'net_profit_margin' && n.period === 'FY2025');
  assert.ok(npm25, 'Missing FY2025 profit_after_tax must produce NOT_CALCULATED entry');
  assert.equal(npm25.calculation_status, 'NOT_CALCULATED');
  assert.equal(fa.ratios.some((r) => r.name === 'net_profit_margin'), false);

  const cmp = compareLatestYears(makeExec('Sparse Co', [
    makeMetric({ name: 'operating_revenue', value: 12000, period: 'FY2025' }),
    makeMetric({ name: 'operating_revenue', value: 10500, period: 'FY2024' }),
    makeMetric({ name: 'profit_after_tax', value: 2100, period: 'FY2024' }),
  ]));
  const excludedPat = cmp.excluded_metrics.find((e) => e.canonical_metric === 'profit_after_tax');
  assert.equal(excludedPat?.status, 'NOT_COMPARABLE');
  assert.equal(excludedPat?.reason_code, 'missing_value');
});

// -------------------------------------------------------------------------
// 9. Non-comparable financial values
// -------------------------------------------------------------------------
test('P1-9: Non-comparable currency, frequency, same period, unknown scope, statement mismatch, and NEEDS_REVIEW ratios are rejected', () => {
  // Currency mismatch
  const curLeft = { identity: { company_name: 'A', human_confirmed: true }, label: 'A', result: makeExec('A', [makeMetric({ currency: 'INR', value: 5000 })]) };
  const curRight = { identity: { company_name: 'B', human_confirmed: true }, label: 'B', result: makeExec('B', [makeMetric({ currency: 'USD', unit: 'million', value: 500 })]) };
  const curRes = compareFinancialResults({ mode: 'companies', left: curLeft, right: curRight, period: 'FY2025', scope: 'consolidated' });
  assert.equal(curRes.status, 'NOT_COMPARABLE');
  assert.equal(curRes.excluded_metrics[0]?.reason_code, 'unit_mismatch');

  // Statement mismatch in peer comparison
  const stLeft = { identity: { company_name: 'A', human_confirmed: true }, label: 'A', result: makeExec('A', [makeMetric({ name: 'deferred_revenue', statement_type: 'balance_sheet', value: 400 })]) };
  const stRight = { identity: { company_name: 'B', human_confirmed: true }, label: 'B', result: makeExec('B', [makeMetric({ name: 'deferred_revenue', statement_type: 'profit_and_loss', value: 450 })]) };
  const stRes = compareFinancialResults({ mode: 'companies', left: stLeft, right: stRight, period: 'FY2025', scope: 'consolidated' });
  assert.equal(stRes.status, 'NOT_COMPARABLE');
  assert.equal(stRes.excluded_metrics[0]?.reason_code, 'statement_mismatch');

  // NEEDS_REVIEW calculated ratio must NOT be treated as comparable in peer comparison
  const nrLeft = {
    identity: { company_name: 'A', human_confirmed: true },
    label: 'A',
    result: makeExec('A', [], [{ name: 'current_ratio', value: 62.5, unit: 'x', period: 'FY2025', reporting_scope: 'consolidated', formula: 'current_assets / current_liabilities', validation_status: 'NEEDS_REVIEW' }]),
  };
  const nrRight = {
    identity: { company_name: 'B', human_confirmed: true },
    label: 'B',
    result: makeExec('B', [], [{ name: 'current_ratio', value: 2.1, unit: 'x', period: 'FY2025', reporting_scope: 'consolidated', formula: 'current_assets / current_liabilities', validation_status: 'calculated_from_validated' }]),
  };
  const nrRes = compareFinancialResults({ mode: 'companies', left: nrLeft, right: nrRight, period: 'FY2025', scope: 'consolidated' });
  assert.equal(nrRes.status, 'NOT_COMPARABLE');
  assert.equal(nrRes.excluded_metrics[0]?.reason_code, 'unverified_record');

  // Same canonical period
  const sameRes = compareFinancialResults({
    mode: 'periods',
    left: curLeft,
    previousPeriod: 'FY 2025',
    currentPeriod: 'March 31, 2025',
    scope: 'consolidated',
  });
  assert.equal(sameRes.status, 'NOT_COMPARABLE');
  assert.equal(sameRes.excluded_metrics[0]?.reason_code, 'same_reporting_period');

  // Unknown scope excluded by default
  const unkRes = compareLatestYears(makeExec('UnknownCo', [
    makeMetric({ reporting_scope: 'unknown', period: 'FY2024', value: 100 }),
    makeMetric({ reporting_scope: 'unknown', period: 'FY2025', value: 110 }),
  ]));
  assert.equal(unkRes.status, 'NOT_COMPARABLE');

  // Frequency mismatch
  const freqLeft = { identity: { company_name: 'A', human_confirmed: true }, label: 'A', result: makeExec('A', [makeMetric({ period: 'FY2025', value: 1000 })]) };
  const freqRight = { identity: { company_name: 'B', human_confirmed: true }, label: 'B', result: makeExec('B', [makeMetric({ period: 'Q4 FY2025', value: 260 })]) };
  const freqRes = compareFinancialResults({ mode: 'companies', left: freqLeft, right: freqRight, period: 'FY2025', scope: 'consolidated' });
  assert.equal(freqRes.status, 'NOT_COMPARABLE');
});

// -------------------------------------------------------------------------
// 10. Authority ranking and conflicting candidates
// -------------------------------------------------------------------------
test('P1-10: Authority ranking prefers primary directly-extracted statement over notes/derived, and excludes conflicting duplicates', () => {
  const bsAuth = computeCandidateAuthority({ name: 'total_liabilities', statement_type: 'balance_sheet', reporting_scope: 'consolidated', scope_source: 'statement_header', validation_status: 'validated', extraction_confidence: 0.9 });
  const noteAuth = computeCandidateAuthority({ name: 'total_liabilities', statement_type: 'notes_to_accounts', reporting_scope: 'consolidated', scope_source: 'statement_header', validation_status: 'validated', extraction_confidence: 0.95 });
  assert.ok(bsAuth.totalScore > noteAuth.totalScore);

  // When identical values come from primary statement vs notes/derived, comparison selects primary extracted
  const cmpSame = compareLatestYears(makeExec('AuthCo', [
    makeMetric({ name: 'total_liabilities', period: 'FY2024', value: 5000, statement_type: 'notes_to_accounts', page: 95, extraction_confidence: 0.98 }),
    makeMetric({ name: 'total_liabilities', period: 'FY2024', value: 5000, statement_type: 'balance_sheet', page: 31, extraction_confidence: 0.92, derived: false }),
    makeMetric({ name: 'total_liabilities', period: 'FY2025', value: 5400, statement_type: 'balance_sheet', page: 31, derived: true, derivation_formula: 'non_current_liabilities + current_liabilities' }),
    makeMetric({ name: 'total_liabilities', period: 'FY2025', value: 5400, statement_type: 'balance_sheet', page: 31, derived: false }),
  ]));
  const liabRow = cmpSame.comparisons.find((c) => c.canonical_metric === 'total_liabilities');
  assert.ok(liabRow);
  assert.equal(liabRow.left.statement_type, 'balance_sheet');
  assert.equal(liabRow.left.page, 31);
  assert.equal(liabRow.right.derived, false);
  assert.equal(liabRow.derived_comparison, false);
  assert.ok(Array.isArray(liabRow.left.superseded_candidates) && liabRow.left.superseded_candidates.length === 1);
  assert.equal(liabRow.left.superseded_candidates[0].statement_type, 'notes_to_accounts');

  // Differing values in the same canonical bucket remain flagged and excluded in BOTH YoY and peer comparison
  const conflictExec = makeExec('ConflictCo', [
    makeMetric({ name: 'operating_revenue', period: 'FY2024', value: 10000, page: 10 }),
    makeMetric({ name: 'operating_revenue', period: 'FY2025', value: 12000, page: 10 }),
    makeMetric({ name: 'operating_revenue', period: 'FY2025', value: 12900, page: 44 }),
  ]);
  const yoyConflict = compareLatestYears(conflictExec);
  assert.equal(yoyConflict.excluded_metrics.find((e) => e.canonical_metric === 'operating_revenue')?.reason_code, 'conflicting_values');

  const peerConflict = compareFinancialResults({
    mode: 'companies',
    left: { identity: { company_name: 'ConflictCo', human_confirmed: true }, label: 'ConflictCo', result: conflictExec },
    right: { identity: { company_name: 'CleanCo', human_confirmed: true }, label: 'CleanCo', result: makeExec('CleanCo', [makeMetric({ name: 'operating_revenue', period: 'FY2025', value: 11000 })]) },
    period: 'FY2025',
    scope: 'consolidated',
  });
  assert.equal(peerConflict.status, 'NOT_COMPARABLE');
  assert.equal(peerConflict.excluded_metrics[0]?.reason_code, 'conflicting_values');
});

// -------------------------------------------------------------------------
// 11. Provenance and source-page preservation
// -------------------------------------------------------------------------
test('P1-11: Provenance, original labels, page/table/row/column refs, and derived flags survive comparison', () => {
  const exec = makeExec(
    'ProvCo',
    [
      makeMetric({
        name: 'total_liabilities',
        original_label: 'Total liabilities (derived)',
        period: 'FY2024',
        value: 8000,
        statement_type: 'balance_sheet',
        page: 28,
        table: 'Consolidated Balance Sheet',
        row: 'Non-current + Current liabilities',
        column: 'FY2024',
        source: 'provco_fy25.pdf',
        derived: true,
        derivation_formula: 'non_current_liabilities + current_liabilities',
        source_components: ['non_current_liabilities', 'current_liabilities'],
      }),
      makeMetric({
        name: 'total_liabilities',
        original_label: 'Total liabilities',
        period: 'FY2025',
        value: 8500,
        statement_type: 'balance_sheet',
        page: 28,
        table: 'Consolidated Balance Sheet',
        row: 'Total liabilities',
        column: 'FY2025',
        source: 'provco_fy25.pdf',
        derived: false,
      }),
    ],
    [
      {
        name: 'net_profit_margin',
        value: 18.5,
        unit: '%',
        period: 'FY2024',
        reporting_scope: 'consolidated',
        formula: 'profit_after_tax / revenue * 100',
        sources: [{ source: 'provco_fy25.pdf', page: 26, name: 'profit_after_tax' }],
      },
      {
        name: 'net_profit_margin',
        value: 19.2,
        unit: '%',
        period: 'FY2025',
        reporting_scope: 'consolidated',
        formula: 'profit_after_tax / revenue * 100',
        sources: [{ source: 'provco_fy25.pdf', page: 26, name: 'profit_after_tax' }],
      },
    ],
    'provco_fy25.pdf'
  );

  const cmp = compareLatestYears(exec, { scope: 'consolidated', previousPeriod: 'FY2024', currentPeriod: 'FY2025' });
  const liab = cmp.comparisons.find((c) => c.canonical_metric === 'total_liabilities');
  assert.ok(liab);
  assert.equal(liab.derived_comparison, true);
  assert.equal(liab.left.source_kind, 'derived');
  assert.equal(liab.left.derivation_formula, 'non_current_liabilities + current_liabilities');
  assert.equal(liab.left.page, 28);
  assert.equal(liab.left.table, 'Consolidated Balance Sheet');
  assert.equal(liab.left.column, 'FY2024');
  assert.equal(liab.left.source, 'provco_fy25.pdf');
  assert.equal(liab.right.source_kind, 'extracted');

  const npm = cmp.comparisons.find((c) => c.canonical_metric === 'net_profit_margin');
  assert.ok(npm);
  assert.equal(npm.derived_comparison, true);
  assert.equal(npm.left.source_kind, 'derived');
  assert.equal(npm.left.page, 26);
  assert.equal(npm.left.derivation_formula, 'profit_after_tax / revenue * 100');
});

// -------------------------------------------------------------------------
// 12. Table chunk-limit and truncation diagnostics
// -------------------------------------------------------------------------
test('P1-12: Table chunk-limit diagnostics accurately report excluded tables, excluded rows, partial truncation, and retain page text chunks', () => {
  const makeRows = (count, prefix) =>
    Array.from({ length: count }, (_, i) => [`${prefix} row ${i + 1}`, String(1000 + i), String(900 + i)]);

  const doc = {
    filename: 'multi_table_synthetic.pdf',
    document_type: 'pdf',
    document_metadata: {
      company_name: 'ChunkTest Corp.',
      reporting_scope: 'consolidated',
      currency: 'INR',
      unit: 'crore',
      detected_periods: ['FY2025', 'FY2024'],
    },
    pages: [
      {
        page: 1,
        text: 'Consolidated Statement of Profit and Loss\nRevenue from operations 12,000 10,800\nProfit after tax 2,400 2,100',
        section_heading: 'Consolidated Statement of Profit and Loss',
        section_type: 'profit_and_loss',
        reporting_scope: 'consolidated',
        detected_periods: ['FY2025', 'FY2024'],
      },
      {
        page: 2,
        text: 'Appendix schedule disclosures and supporting notes retained in full page chunks.',
        section_heading: 'Appendix Notes',
        section_type: 'notes_to_accounts',
        reporting_scope: 'consolidated',
        detected_periods: ['FY2025', 'FY2024'],
      },
    ],
    tables: [
      {
        table_id: 'tbl_primary_pnl',
        title: 'Consolidated Statement of Profit and Loss',
        page: 1,
        scope: 'consolidated',
        headers: ['Particulars', 'FY2025', 'FY2024'],
        row_headings: ['Revenue from operations', 'Profit after tax'],
        detected_periods: ['FY2025', 'FY2024'],
        rows: makeRows(80, 'Revenue item'), // requires 3 chunks at default 35 rows/chunk
      },
      {
        table_id: 'tbl_appendix_a',
        title: 'Appendix Table A',
        page: 2,
        scope: 'consolidated',
        headers: ['Label', 'FY2025', 'FY2024'],
        row_headings: ['Schedule A'],
        rows: makeRows(12, 'Appendix A'),
      },
      {
        table_id: 'tbl_appendix_b',
        title: 'Appendix Table B',
        page: 2,
        scope: 'consolidated',
        headers: ['Label', 'FY2025', 'FY2024'],
        row_headings: ['Schedule B'],
        rows: makeRows(7, 'Appendix B'),
      },
    ],
    warnings: [],
  };

  // Cap at 2 table chunks -> primary table partially truncated mid-table AND both appendix tables fully excluded
  const chunks = buildSemanticChunks(doc, 'exec-trunc-1', { maxTableChunks: 2 });
  const meta = doc.table_extraction_meta;

  assert.equal(meta.truncated, true);
  assert.equal(meta.max_table_chunks, 2);
  assert.equal(meta.total_tables, 3);
  assert.equal(meta.indexed_table_chunks, 2);
  assert.equal(meta.excluded_tables, 2);
  assert.ok(meta.excluded_rows >= 19, `Expected excluded_rows to include skipped appendix rows (12+7=19) plus mid-table remainder, got ${meta.excluded_rows}`);
  assert.equal(meta.excluded_table_details.length, 2);
  assert.deepEqual(
    meta.excluded_table_details.map((d) => ({ id: d.table_id, rows: d.row_count })),
    [
      { id: 'tbl_appendix_a', rows: 12 },
      { id: 'tbl_appendix_b', rows: 7 },
    ]
  );
  assert.equal(meta.partially_truncated_tables.length, 1);
  assert.equal(meta.partially_truncated_tables[0].table_id, 'tbl_primary_pnl');
  assert.ok(meta.partially_truncated_tables[0].excluded_rows > 0);
  assert.ok(doc.warnings.some((w) => /MAX_TABLE_CHUNKS=2/.test(w) && /partially truncated/i.test(w)));

  // Full page text chunks MUST remain indexed even when table chunks hit the cap
  const pageTextChunks = chunks.filter((c) => !c.is_table);
  assert.ok(pageTextChunks.some((c) => c.page === 1));
  assert.ok(pageTextChunks.some((c) => c.page === 2));
});
