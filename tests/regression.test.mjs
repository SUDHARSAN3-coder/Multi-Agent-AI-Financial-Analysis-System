import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  extractPeriods,
  parseDocumentBuffer,
  orchestrateDocument,
  validateUploadedBuffer,
  classifyMaterialWeaknessContext,
  buildSemanticChunks,
  runEvaluation,
} from '../server/documentProcessor.js';
import {
  extractNumericTokens,
  computeFinancialRetrievalSignals,
  reconstructFinancialContext,
  toStructuredFinancialRecord,
  auditGeneratedClaims,
  parseDecimalSafe,
  buildTypedChunks,
} from '../server/ragContext.js';
import { classifyResearchIntent, runLangGraphResearchWorkflow } from '../server/langgraphWorkflow.js';
import { vectorStore, tokenizeForSearch } from '../server/vectorStore.js';
import { parseRobustJson } from '../server/aiRouter.js';
import {
  compareLatestYears,
  compareFinancialResults,
  resolveReportingPeriod,
  isSameReportingPeriod,
} from '../server/comparison.js';
import {
  runEvidenceVerificationAgent,
  enrichEvidenceVerification,
  runNormalizationAgent,
  runFinancialAnalysisAgent,
  runRiskAnalysisAgent,
  isVerifiedFinancialMetric,
} from '../server/intelligenceEngine.js';
import {
  buildAllAnalystExplanations,
  buildYoYExplanation,
  buildPeerExplanation,
} from '../server/analystExplanations.js';
import {
  buildCsv,
  buildReportDocument,
  agentPayload,
  renderPdf,
} from '../server/reportExport.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

await test('extractPeriods excludes monetary values and table figures like 2000', () => {
  const csvSample = [
    'Metric | FY2023 | FY2024',
    'Total assets | 2000 | 2300',
    'Revenue from operations | 2024 | 2050',
    'Operating cash flow | 2015 | 2030',
  ].join('\n');
  assert.deepEqual(extractPeriods(csvSample), ['FY2023', 'FY2024']);

  const proseMonetary = 'Revenue stood at 2000 crore, total assets were INR 2024 lakh, and capex was $2025 million.';
  assert.deepEqual(extractPeriods(proseMonetary), []);
});

await test('extractPeriods preserves FY2023, FY2024, 2023, 2024 and explicit dates', () => {
  const header = 'Particulars | 2023 | 2024';
  assert.deepEqual(extractPeriods(header), ['2023', '2024']);

  const prose = 'Results for the year ended 31 March 2024 (FY2024) compared with FY2023 and Q4 FY2024.';
  const periods = extractPeriods(prose);
  assert.ok(periods.includes('FY2024'));
  assert.ok(periods.includes('FY2023'));
  assert.ok(periods.includes('31 March 2024'));
  assert.ok(periods.includes('Q4 FY2024'));
});

await test('validateUploadedBuffer preserves PDF preamble fix and rejects invalid files', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([500, 500]).drawText('Test FY2024', { x: 40, y: 400, size: 12, font });
  const raw = Buffer.from(await doc.save());
  const withPreamble = Buffer.concat([Buffer.from('\uFEFF  \r\n'), raw]);
  assert.equal(validateUploadedBuffer(withPreamble, 'ok.pdf').ext, '.pdf');
  assert.throws(() => validateUploadedBuffer(Buffer.from('not a pdf'), 'bad.pdf'), /Invalid PDF file signature/);
});

await test('deterministic PDF extraction extracts core metrics, periods, and units from inline prose', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const lines = [
    'Beta Industries Limited',
    'Consolidated Annual Financial Statements (Amounts in INR crore)',
    'For the year ended 31 March 2024 (FY2024) and 31 March 2023 (FY2023)',
    'Revenue from operations: FY2024 2500 crore, FY2023 2100 crore',
    'Net profit: FY2024 310 crore, FY2023 250 crore',
    'Total assets: FY2024 4200 crore, FY2023 3800 crore',
    'Total liabilities: FY2024 2000 crore, FY2023 1900 crore',
    'Shareholders equity: FY2024 2200 crore, FY2023 1900 crore',
    'Operating cash flow: FY2024 380 crore, FY2023 310 crore',
  ];
  let y = 740;
  for (const line of lines) {
    page.drawText(line, { x: 50, y, size: 11, font });
    y -= 24;
  }
  const pdfBuf = Buffer.from(await doc.save());
  const parsed = await parseDocumentBuffer(pdfBuf, 'beta_fy24.pdf');
  const out = await orchestrateDocument(parsed, 'test-beta.pdf', { userId: 9999 });
  const metrics = out.validated_extraction?.metrics || [];
  const names = new Set(metrics.map((m) => m.name));

  for (const required of ['operating_revenue', 'profit_after_tax', 'total_assets', 'total_liabilities', 'shareholders_equity', 'operating_cash_flow']) {
    assert.ok(names.has(required), `Missing expected metric: ${required} (got: ${[...names].join(', ')})`);
  }
  assert.ok(!names.has('net_profit'), 'Must NOT emit duplicate net_profit clone row alongside profit_after_tax');
  const patRec = metrics.find((m) => m.name === 'profit_after_tax');
  assert.ok(Array.isArray(patRec?.aliases) && patRec.aliases.includes('net_profit'), 'profit_after_tax should retain net_profit alias metadata');
  const rev24 = metrics.find((m) => m.name === 'operating_revenue' && m.period === 'FY2024');
  assert.equal(rev24?.value, 2500);
  assert.equal(rev24?.unit, 'crore');
  assert.equal(rev24?.currency, 'INR');
  assert.ok(!parsed.document_metadata.detected_periods.includes('2000'), 'Total liabilities value 2000 must not be treated as a period');
});

await test('CSV extraction does not leak monetary value 2000 as a reporting period', async () => {
  const csv = [
    'Metric,FY2023 (INR crore),FY2024 (INR crore)',
    'Revenue from operations,1000,1250',
    'Total assets,2000,2300',
    'Total liabilities,900,1000',
    'Shareholders equity,1100,1300',
    'Net profit,120,160',
    'Operating cash flow,180,220',
  ].join('\n');
  const parsed = await parseDocumentBuffer(Buffer.from(csv, 'utf8'), 'alpha.csv');
  assert.ok(!parsed.document_metadata.detected_periods.includes('2000'), `Unexpected period 2000 in ${JSON.stringify(parsed.document_metadata.detected_periods)}`);
  const out = await orchestrateDocument(parsed, 'test-alpha.csv', { userId: 9999 });
  const metrics = out.validated_extraction?.metrics || [];
  const bad = metrics.filter((m) => m.period === '2000');
  assert.equal(bad.length, 0, `Unexpected metric with period 2000: ${JSON.stringify(bad)}`);
});

await test('XLSX extraction handles monetary values and preserves FY2023/FY2024 periods', async () => {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Acme Corp Standalone Financial Results (in INR crore)'],
    ['Particulars', 'FY2023', 'FY2024'],
    ['Revenue from operations', 800, 960],
    ['Net profit', 80, 110],
    ['Total assets', 2000, 2250],
    ['Total liabilities', 1100, 1200],
    ['Shareholders equity', 900, 1050],
    ['Operating cash flow', 120, 150],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Financials');
  const xlsxBuf = Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  const parsed = await parseDocumentBuffer(xlsxBuf, 'acme.xlsx');
  assert.ok(!parsed.document_metadata.detected_periods.includes('2000'));
  assert.ok(parsed.document_metadata.detected_periods.includes('FY2023'));
  assert.ok(parsed.document_metadata.detected_periods.includes('FY2024'));
});

await test('compareLatestYears auto-selects latest valid scope-consistent pair and supports custom period/scope', () => {
  const exec = {
    execution_id: 'exec-yoy',
    filename: 'multi_scope.pdf',
    validated_extraction: {
      metrics: [
        { name: 'revenue', value: 1000, currency: 'INR', unit: 'crore', period: 'FY2022', reporting_scope: 'consolidated', source: 'multi_scope.pdf', page: 2, evidence: 'Revenue FY2022 1000' },
        { name: 'revenue', value: 1200, currency: 'INR', unit: 'crore', period: 'FY2023', reporting_scope: 'consolidated', source: 'multi_scope.pdf', page: 2, evidence: 'Revenue FY2023 1200' },
        { name: 'revenue', value: 1500, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'multi_scope.pdf', page: 2, evidence: 'Revenue FY2024 1500' },
        { name: 'net_profit', value: 100, currency: 'INR', unit: 'crore', period: 'FY2023', reporting_scope: 'consolidated', source: 'multi_scope.pdf', page: 2, evidence: 'Net profit FY2023 100' },
        { name: 'net_profit', value: 150, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'multi_scope.pdf', page: 2, evidence: 'Net profit FY2024 150' },
        { name: 'operating_cash_flow', value: 210, currency: 'INR', unit: 'crore', period: 'FY2023', reporting_scope: 'consolidated', source: 'multi_scope.pdf', page: 3, evidence: 'OCF FY2023 210' },
        { name: 'operating_cash_flow', value: 260, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'multi_scope.pdf', page: 3, evidence: 'OCF FY2024 260' },
        { name: 'revenue', value: 800, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'standalone', source: 'multi_scope.pdf', page: 8, evidence: 'Standalone Revenue FY2024 800' },
        { name: 'revenue', value: 700, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'standalone', source: 'multi_scope.pdf', page: 8, evidence: 'Standalone Revenue FY2025 700' },
      ],
    },
  };

  const auto = compareLatestYears(exec);
  assert.ok(['success', 'partial'].includes(auto.status));
  assert.equal(auto.selected_scope, 'consolidated');
  assert.equal(auto.previous_period, 'FY2023');
  assert.equal(auto.current_period, 'FY2024');
  const revRow = auto.comparisons.find((r) => r.metric === 'revenue');
  assert.equal(revRow?.absolute_change, 300);
  assert.equal(revRow?.percentage_change, 25);
  assert.ok(Array.isArray(auto.core_metric_coverage) && auto.core_metric_coverage.length >= 6);
  assert.ok(auto.scope_warnings?.length >= 1, 'Expected scope separation warning when both consolidated and standalone exist');

  const custom = compareLatestYears(exec, { previousPeriod: 'FY2022', currentPeriod: 'FY2024', scope: 'consolidated' });
  assert.equal(custom.previous_period, 'FY2022');
  assert.equal(custom.current_period, 'FY2024');
  assert.equal(custom.comparisons.find((r) => r.metric === 'revenue')?.absolute_change, 500);

  const standalone = compareLatestYears(exec, { scope: 'standalone' });
  assert.equal(standalone.selected_scope, 'standalone');
  assert.equal(standalone.previous_period, 'FY2024');
  assert.equal(standalone.current_period, 'FY2025');
});

await test('compareLatestYears reports NOT_COMPARABLE without fabricating values on single-period doc', () => {
  const exec = {
    execution_id: 'exec-single',
    filename: 'single.csv',
    validated_extraction: {
      metrics: [
        { name: 'revenue', value: 500, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'single.csv', evidence: 'Revenue 500' },
      ],
    },
  };
  const out = compareLatestYears(exec);
  assert.equal(out.status, 'NOT_COMPARABLE');
  assert.equal(out.comparisons.length, 0);
  assert.ok(out.summary_text.toLowerCase().includes('at least two') || out.summary_text.toLowerCase().includes('distinct'));
});

await test('compareFinancialResults keeps scope separation and adds scope explanation', () => {
  const left = {
    label: 'Alpha Ltd',
    identity: { company_name: 'Alpha Ltd', human_confirmed: true },
    result: {
      document_id: 'doc-l',
      validated_extraction: {
        metrics: [{ name: 'revenue', value: 1000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'a.pdf', page: 1, evidence: 'Rev 1000' }],
      },
    },
  };
  const right = {
    label: 'Beta Ltd',
    identity: { company_name: 'Beta Ltd', human_confirmed: true },
    result: {
      document_id: 'doc-r',
      validated_extraction: {
        metrics: [{ name: 'revenue', value: 900, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'standalone', source: 'b.pdf', page: 1, evidence: 'Rev 900' }],
      },
    },
  };
  const mismatch = compareFinancialResults({ mode: 'companies', left, right, period: 'FY2024', scope: 'consolidated' });
  assert.equal(mismatch.comparisons.length, 0);
  assert.ok(mismatch.scope_explanation, 'Expected plain-language scope explanation');
});

await test('evidence verification distinguishes conflicting_value vs unverified_token and preserves original values on analyst review', () => {
  const validatedMetrics = [
    { name: 'revenue', value: 1000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'r.pdf', page: 2, evidence: 'Revenue was 1000 crore', validation_status: 'validated', source_text: 'Revenue was 1000 crore' },
  ];
  const reviewRequired = [
    { name: 'revenue', value: 1050, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'r.pdf', page: 9, evidence: 'Revenue was 1050 crore', validation_reason: 'Differs from page 2 figure' },
    { name: 'net_profit', value: 999, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'r.pdf', page: 3, evidence: 'Text without matching token', validation_reason: 'Token not matched in source text' },
  ];
  const extraction = { metrics: [...validatedMetrics, ...reviewRequired] };
  const validation = { validated_metrics: validatedMetrics, rejected_metrics: [], review_required_metrics: reviewRequired };
  const verification = runEvidenceVerificationAgent({
    extraction,
    validation,
    financialAnalysis: { ratios: [], statements: {} },
    riskAnalysis: { findings: [] },
    docFilename: 'r.pdf',
  });
  const disagreements = verification.disagreements || [];
  const allItems = disagreements.flatMap((d) => d.affected_items || []);
  assert.ok(allItems.some((item) => item.issue_type === 'conflicting_value'), 'Expected conflicting_value item');
  assert.ok(allItems.some((item) => item.issue_type === 'unverified_token'), 'Expected unverified_token item');

  const conflictGroup = disagreements.find((d) => (d.affected_items || []).some((i) => i.issue_type === 'conflicting_value'));
  const exec = {
    execution_id: 'exec-rev',
    validated_extraction: extraction,
    validation,
    evidence_verification: verification,
    analyst_reviews: [
      {
        review_id: 'rev-1',
        disagreement_id: conflictGroup.id,
        item_id: null,
        status: 'reviewed',
        note: 'Verified footnote adjustment',
        reviewed_by: 'analyst@test',
        reviewed_at: '2026-12-23T00:00:00.000Z',
      },
    ],
  };
  const enriched = enrichEvidenceVerification(exec);
  const updatedGroup = enriched.disagreements.find((d) => d.id === conflictGroup.id);
  assert.equal(updatedGroup.status, 'reviewed');
  assert.equal(exec.validated_extraction.metrics[0].value, 1000);
  assert.equal(exec.validated_extraction.metrics[1].value, 1050);
});

await test('analyst explanations generate structured A-F sections with explicit evidence gaps', () => {
  const emptyExplanations = buildAllAnalystExplanations({ execution_id: 'empty', filename: 'blank.pdf' });
  for (const key of ['overview', 'statements', 'ratios', 'yoy', 'risk', 'document_intelligence', 'research', 'reports']) {
    const exp = emptyExplanations[key];
    assert.ok(exp, `Missing explanation for ${key}`);
    assert.deepEqual(Object.keys(exp.sections || {}), ['A', 'B', 'C', 'D', 'E', 'F']);
    assert.ok(typeof exp.sections.D.supported === 'string' && typeof exp.sections.D.assumptions === 'string', `Expected supported/assumptions split in D on ${key}`);
    assert.ok(typeof exp.sections.F.text === 'string' && exp.sections.F.text.length > 0, `Expected non-empty evidence section F on ${key}`);
    if (['overview', 'statements', 'ratios', 'yoy', 'risk'].includes(key)) {
      assert.ok(exp.sections.F.text.toLowerCase().includes('insufficient'), `Expected insufficient-evidence gap text in F on ${key}`);
    }
  }
  const yoyExp = buildYoYExplanation({ status: 'insufficient_data', comparisons: [], summary_text: 'Not enough periods' }, 'Demo Co');
  assert.deepEqual(Object.keys(yoyExp.sections), ['A', 'B', 'C', 'D', 'E', 'F']);
  const peerExp = buildPeerExplanation({ mode: 'companies', status: 'partial', comparisons: [], subjects: [{ company: 'A' }, { company: 'B' }] });
  assert.deepEqual(Object.keys(peerExp.sections), ['A', 'B', 'C', 'D', 'E', 'F']);
});

await test('unified report document, JSON payload, and PDF export respect includeEvaluation consistently', async () => {
  const exec = {
    execution_id: 'exec-rpt',
    filename: 'sample_fy24.pdf',
    upload_timestamp: '2026-12-23T00:00:00.000Z',
    orchestration_status: 'success',
    validated_extraction: {
      metrics: [
        { name: 'revenue', value: 1200, currency: 'INR', unit: 'crore', period: 'FY2023', reporting_scope: 'consolidated', source: 'sample_fy24.pdf', page: 1, evidence: 'Rev FY2023 1200' },
        { name: 'revenue', value: 1500, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'sample_fy24.pdf', page: 1, evidence: 'Rev FY2024 1500' },
      ],
    },
    evaluation: {
      overall_score: 88,
      verdict: 'Good',
      faithfulness_score: 90,
      completeness_score: 85,
      citation_score: 89,
    },
    red_flags: { findings: [] },
    evidence_verification: { disagreements: [] },
    retrieval_evaluation: null,
  };

  const withEval = buildReportDocument(exec, { agent: 'complete', includeEvaluation: true });
  assert.equal(withEval.include_evaluation, true);
  assert.equal(withEval.evaluation?.data?.overall_score, 88);
  assert.equal(withEval.evaluation?.retrieval_evaluation, null);

  const withoutEval = buildReportDocument(exec, { agent: 'complete', includeEvaluation: false });
  assert.equal(withoutEval.include_evaluation, false);
  assert.equal(withoutEval.evaluation, null);

  const jsonWithout = agentPayload(exec, 'complete', { includeEvaluation: false });
  assert.equal(jsonWithout.evaluation, undefined);

  const pdfBytes = Buffer.from(await renderPdf(exec, 'complete', { includeEvaluation: true }));
  assert.equal(pdfBytes.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(pdfBytes.length > 500, 'Expected non-trivial PDF output');
});

await test('YoY regression 1 & 2: selects FY2024 vs FY2025 by default and never compares FY 2025 vs March 31, 2025', () => {
  for (const [a, b] of [
    ['FY 2025', 'March 31, 2025'],
    ['FY 2025', '2025'],
    ['FY 2025', '2024-25'],
    ['2024-25', '31st March 2025'],
    ['FY24-25', 'FY2025'],
  ]) {
    assert.equal(isSameReportingPeriod(a, b), true, `Expected ${a} and ${b} to map to the same canonical period`);
  }
  assert.equal(resolveReportingPeriod('FY 2025').canonical_id, 'annual:FY2025');
  assert.equal(resolveReportingPeriod('FY 2025').start_date, '2024-04-01');
  assert.equal(resolveReportingPeriod('FY 2025').end_date, '2025-03-31');
  assert.equal(resolveReportingPeriod('FY2024').canonical_id, 'annual:FY2024');
  assert.equal(resolveReportingPeriod('March 31, 2025', 'Three months ended March 31, 2025').frequency, 'quarterly');

  // Generic Indian annual-report-style document containing FY 2025, March 31, 2025, 2024-25, FY2024, and March 31, 2024
  const exec = {
    execution_id: 'exec-annual-report-fixture',
    filename: 'annual_report_fy25_fixture.pdf',
    validated_extraction: {
      metrics: [
        { name: 'operating_revenue', value: 100000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'annual_report_fy25_fixture.pdf', page: 42, source_text: 'Consolidated revenue FY2024 100000 crore' },
        { name: 'operating_revenue', value: 100000, currency: 'INR', unit: 'crore', period: 'March 31, 2024', reporting_scope: 'consolidated', source: 'annual_report_fy25_fixture.pdf', page: 112, source_text: 'Year ended March 31, 2024' },
        { name: 'operating_revenue', value: 108000, currency: 'INR', unit: 'crore', period: 'FY 2025', reporting_scope: 'consolidated', source: 'annual_report_fy25_fixture.pdf', page: 42, source_text: 'Consolidated revenue FY 2025 108000 crore' },
        { name: 'operating_revenue', value: 108000, currency: 'INR', unit: 'crore', period: 'March 31, 2025', reporting_scope: 'consolidated', source: 'annual_report_fy25_fixture.pdf', page: 112, source_text: 'Year ended March 31, 2025' },
        { name: 'operating_revenue', value: 108000, currency: 'INR', unit: 'crore', period: '2024-25', reporting_scope: 'consolidated', source: 'annual_report_fy25_fixture.pdf', page: 14, source_text: 'Revenue for 2024-25' },
      ],
    },
  };

  const auto = compareLatestYears(exec);
  assert.equal(auto.status, 'success');
  assert.equal(auto.previous_period, 'FY2024');
  assert.equal(auto.current_period, 'FY2025');
  assert.deepEqual(auto.available_periods, ['FY2024', 'FY2025']);
  const rev = auto.comparisons.find((c) => c.canonical_metric === 'operating_revenue');
  assert.equal(rev.absolute_change, 8000);
  assert.equal(rev.percentage_change, 8);
  assert.equal(rev.left.page, 42);
  assert.equal(rev.right.page, 42);
  assert.ok(rev.calculation_formula.includes('8%'));
  assert.equal(rev.validation_status, 'validated');

  // Explicitly attempting FY 2025 vs March 31, 2025 must return NOT_COMPARABLE (never 0%!)
  const samePeriod = compareLatestYears(exec, { previousPeriod: 'FY 2025', currentPeriod: 'March 31, 2025', scope: 'consolidated' });
  assert.equal(samePeriod.status, 'NOT_COMPARABLE');
  assert.equal(samePeriod.comparisons.length, 0);
  assert.equal(samePeriod.excluded_metrics[0].reason_code, 'same_reporting_period');
});

await test('YoY regression 3: duplicate aliases (profit_after_tax & net_profit, identical revenue) are not double-counted', () => {
  const exec = {
    execution_id: 'exec-aliases',
    filename: 'aliases.pdf',
    validated_extraction: {
      metrics: [
        { name: 'profit_after_tax', value: 200, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'aliases.pdf', page: 10 },
        { name: 'net_profit', value: 200, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'aliases.pdf', page: 11 },
        { name: 'profit_after_tax', value: 250, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', source: 'aliases.pdf', page: 10 },
        { name: 'net_profit', value: 250, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', source: 'aliases.pdf', page: 11 },
        { name: 'operating_revenue', value: 1000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'aliases.pdf', page: 10 },
        { name: 'revenue', value: 1000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'aliases.pdf', page: 12 },
        { name: 'operating_revenue', value: 1200, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', source: 'aliases.pdf', page: 10 },
        { name: 'revenue', value: 1200, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', source: 'aliases.pdf', page: 12 },
      ],
    },
  };
  const out = compareLatestYears(exec);
  assert.equal(out.comparisons.length, 2, `Expected 2 deduplicated metrics, got ${out.comparisons.map((c) => c.canonical_metric).join(', ')}`);
  const pat = out.comparisons.find((c) => c.canonical_metric === 'profit_after_tax');
  assert.ok(pat.original_metric_names.includes('profit_after_tax') && pat.original_metric_names.includes('net_profit'));
  assert.ok(pat.left.source_references.length >= 2);
});

await test('YoY regression 4 & 5: consolidated/standalone never mix and unknown scope is excluded unless explicitly reviewed', () => {
  const mixedScope = {
    execution_id: 'exec-scopes',
    filename: 'scopes.pdf',
    validated_extraction: {
      metrics: [
        { name: 'operating_revenue', value: 1000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'scopes.pdf', page: 1 },
        { name: 'operating_revenue', value: 700, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'standalone', source: 'scopes.pdf', page: 2 },
      ],
    },
  };
  const outMixed = compareLatestYears(mixedScope);
  assert.equal(outMixed.status, 'NOT_COMPARABLE');
  assert.equal(outMixed.comparisons.length, 0);

  const onlyUnknown = {
    execution_id: 'exec-unknown',
    filename: 'unknown.pdf',
    validated_extraction: {
      metrics: [
        { name: 'operating_revenue', value: 1000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'unknown', source: 'unknown.pdf', page: 1 },
        { name: 'operating_revenue', value: 1100, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'unknown', source: 'unknown.pdf', page: 1 },
      ],
    },
  };
  const outUnknownDefault = compareLatestYears(onlyUnknown);
  assert.equal(outUnknownDefault.status, 'NOT_COMPARABLE');
  assert.equal(outUnknownDefault.comparisons.length, 0);
  assert.equal(outUnknownDefault.excluded_metrics[0].reason_code, 'unknown_scope');

  const outUnknownExplicit = compareLatestYears(onlyUnknown, { scope: 'unknown' });
  assert.equal(outUnknownExplicit.status, 'success');
  assert.equal(outUnknownExplicit.selected_scope, 'unknown');
  assert.equal(outUnknownExplicit.comparisons[0].percentage_change, 10);
});

await test('YoY regression 6: incompatible currencies/units are rejected; compatible money units normalize accurately', () => {
  const exec = {
    execution_id: 'exec-units',
    filename: 'units.pdf',
    validated_extraction: {
      metrics: [
        // Incompatible currency
        { name: 'operating_revenue', value: 1000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'units.pdf', page: 1 },
        { name: 'operating_revenue', value: 120, currency: 'USD', unit: 'million', period: 'FY2025', reporting_scope: 'consolidated', source: 'units.pdf', page: 2 },
        // Compatible scale normalization (1000 crore vs 110000 lakh = 1100 crore -> +10%)
        { name: 'total_assets', value: 1000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'units.pdf', page: 3 },
        { name: 'total_assets', value: 110000, currency: 'INR', unit: 'lakh', period: 'FY2025', reporting_scope: 'consolidated', source: 'units.pdf', page: 3 },
      ],
    },
  };
  const out = compareLatestYears(exec);
  assert.equal(out.comparisons.length, 1);
  assert.equal(out.comparisons[0].canonical_metric, 'total_assets');
  assert.equal(out.comparisons[0].unit_normalized, true);
  assert.equal(out.comparisons[0].percentage_change, 10);
  const revExcl = out.excluded_metrics.find((e) => e.canonical_metric === 'operating_revenue');
  assert.equal(revExcl?.status, 'NOT_COMPARABLE');
  assert.equal(revExcl?.reason_code, 'unit_mismatch');
});

await test('YoY regression 7: invalid periods, footnotes, page numbers, arbitrary dates, and quarterly records are excluded from annual selectors', () => {
  const exec = {
    execution_id: 'exec-bad-periods',
    filename: 'noisy.pdf',
    validated_extraction: {
      metrics: [
        { name: 'operating_revenue', value: 1000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'noisy.pdf', page: 1 },
        { name: 'operating_revenue', value: 1200, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', source: 'noisy.pdf', page: 1 },
        { name: 'operating_revenue', value: 300, currency: 'INR', unit: 'crore', period: 'Q4 FY2025', reporting_scope: 'consolidated', source: 'noisy.pdf', page: 5 },
        { name: 'operating_revenue', value: 12, currency: 'INR', unit: 'crore', period: 'Note 14', reporting_scope: 'consolidated', source: 'noisy.pdf', page: 6 },
        { name: 'operating_revenue', value: 99, currency: 'INR', unit: 'crore', period: 'Page 2025', reporting_scope: 'consolidated', source: 'noisy.pdf', page: 7 },
        { name: 'operating_revenue', value: 50, currency: 'INR', unit: 'crore', period: 'May 12, 2025', reporting_scope: 'consolidated', source: 'noisy.pdf', page: 8 },
        { name: 'operating_revenue', value: 40, currency: 'INR', unit: 'crore', period: '42', reporting_scope: 'consolidated', source: 'noisy.pdf', page: 9 },
        { name: 'operating_revenue', value: 80, currency: 'INR', unit: 'crore', period: '2020-2025', reporting_scope: 'consolidated', source: 'noisy.pdf', page: 10 },
      ],
    },
  };
  const out = compareLatestYears(exec);
  assert.deepEqual(out.available_periods, ['FY2024', 'FY2025']);
  assert.ok(out.rejected_periods.length >= 4);
  // Attempting annual vs quarterly must fail cleanly
  const freqMismatch = compareLatestYears(exec, { previousPeriod: 'FY2024', currentPeriod: 'Q4 FY2025', scope: 'consolidated' });
  assert.equal(freqMismatch.status, 'NOT_COMPARABLE');
  assert.equal(freqMismatch.excluded_metrics[0].reason_code, 'frequency_mismatch');
});

await test('YoY regression 8 & 9: real 0% change allowed for distinct equal-value periods; missing data returns NOT_COMPARABLE; zero base handled safely', () => {
  const exec = {
    execution_id: 'exec-zero-and-missing',
    filename: 'zero_missing.pdf',
    validated_extraction: {
      metrics: [
        // Equal values across distinct years -> legitimate 0% change
        { name: 'shareholders_equity', value: 5000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'zero_missing.pdf', page: 1 },
        { name: 'shareholders_equity', value: 5000, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', source: 'zero_missing.pdf', page: 1 },
        // Zero denominator -> percentage_change must be null
        { name: 'total_debt', value: 0, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', source: 'zero_missing.pdf', page: 2 },
        { name: 'total_debt', value: 200, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', source: 'zero_missing.pdf', page: 2 },
        // Missing previous period -> NOT_COMPARABLE exclusion
        { name: 'free_cash_flow', value: 450, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', source: 'zero_missing.pdf', page: 3 },
      ],
    },
  };
  const out = compareLatestYears(exec);
  assert.equal(out.status, 'success');
  const eq = out.comparisons.find((c) => c.canonical_metric === 'shareholders_equity');
  assert.equal(eq.percentage_change, 0);
  assert.equal(eq.absolute_change, 0);
  assert.equal(eq.direction, 'unchanged');
  assert.equal(eq.validation_status, 'validated');

  const debt = out.comparisons.find((c) => c.canonical_metric === 'total_debt');
  assert.equal(debt.percentage_change, null);
  assert.equal(debt.absolute_change, 200);
  assert.equal(debt.validation_status, 'zero_base_denominator');

  const fcfExcl = out.excluded_metrics.find((e) => e.canonical_metric === 'free_cash_flow');
  assert.equal(fcfExcl?.status, 'NOT_COMPARABLE');
  assert.equal(fcfExcl?.reason_code, 'missing_value');
});

await test('Financial safety: rejects unknown scope, missing units, currency mismatch, period mismatch, scope mismatch, zero/negative denominators, and footnote contamination', () => {
  const mk = (overrides) => ({
    name: 'operating_revenue',
    value: 1000,
    original_value: '1000',
    currency: 'INR',
    unit: 'crore',
    period: 'FY2024',
    reporting_scope: 'consolidated',
    validation_status: 'validated',
    source: 'test.pdf',
    page: 10,
    source_text: 'Consolidated statement FY2024',
    ...overrides,
  });

  // 1. Unknown scope rejected by default
  const unk = runFinancialAnalysisAgent({
    metrics: [
      mk({ name: 'operating_revenue', value: 1000, reporting_scope: 'unknown' }),
      mk({ name: 'net_profit', value: 120, reporting_scope: 'unknown' }),
    ],
  });
  assert.equal(unk.ratios.length, 0);
  assert.ok(unk.not_calculated.some((n) => n.calculation_status === 'NOT_CALCULATED' && n.reporting_scope === 'unknown'));

  // 2. Missing units rejected
  const noUnit = runFinancialAnalysisAgent({
    metrics: [
      mk({ name: 'operating_revenue', value: 1000, unit: '' }),
      mk({ name: 'net_profit', value: 120, unit: '' }),
    ],
  });
  assert.equal(noUnit.ratios.length, 0);
  assert.ok(noUnit.not_calculated.some((n) => n.metric_name === 'net_profit_margin' && n.validation_errors.some((e) => /unit/i.test(e))));

  // 3. Currency mismatch rejected
  const currMis = runFinancialAnalysisAgent({
    metrics: [
      mk({ name: 'operating_revenue', value: 1000, currency: 'INR', unit: 'crore' }),
      mk({ name: 'net_profit', value: 120, currency: 'USD', unit: 'million' }),
    ],
  });
  assert.equal(currMis.ratios.length, 0);
  assert.ok(currMis.not_calculated.some((n) => n.metric_name === 'net_profit_margin' && n.validation_errors.some((e) => /currenc|unit/i.test(e))));

  // 4. Period mismatch (no pair in same period)
  const periodMis = runFinancialAnalysisAgent({
    metrics: [
      mk({ name: 'operating_revenue', value: 1000, period: 'FY2023' }),
      mk({ name: 'net_profit', value: 120, period: 'FY2024' }),
    ],
  });
  assert.equal(periodMis.ratios.length, 0);
  assert.ok(periodMis.not_calculated.some((n) => n.calculation_status === 'NOT_CALCULATED'));

  // 5. Scope mismatch (consolidated vs standalone never mixed)
  const scopeMis = runFinancialAnalysisAgent({
    metrics: [
      mk({ name: 'operating_revenue', value: 1000, reporting_scope: 'consolidated' }),
      mk({ name: 'net_profit', value: 120, reporting_scope: 'standalone' }),
    ],
  });
  assert.equal(scopeMis.ratios.length, 0);
  assert.ok(scopeMis.not_calculated.some((n) => n.calculation_status === 'NOT_CALCULATED'));

  // 6. Zero denominator and inappropriate negative denominator rejected
  const badDenom = runFinancialAnalysisAgent({
    metrics: [
      mk({ name: 'operating_revenue', value: 0 }),
      mk({ name: 'net_profit', value: 50 }),
      mk({ name: 'current_assets', value: 500 }),
      mk({ name: 'current_liabilities', value: -100 }),
      mk({ name: 'total_debt', value: 200 }),
      mk({ name: 'shareholders_equity', value: 0 }),
    ],
  });
  assert.equal(badDenom.ratios.length, 0);
  assert.ok(badDenom.not_calculated.some((n) => n.metric_name === 'net_profit_margin' && /denominator/i.test(n.reason)));
  assert.ok(badDenom.not_calculated.some((n) => n.metric_name === 'current_ratio' && /denominator/i.test(n.reason)));
  assert.ok(badDenom.not_calculated.some((n) => n.metric_name === 'debt_to_equity_ratio' && /denominator/i.test(n.reason)));

  // 7. Footnote contamination rejected from calculations and flagged in Normalization
  const normFootnote = runNormalizationAgent({
    metrics: [
      mk({ name: 'operating_revenue', value: 1000, source_text: 'Consolidated revenue FY2024 1000 crore' }),
      mk({ name: 'net_profit', value: 25, source_text: 'Note 14: Refer to page 142 for contingent liability disclosure of 25 crore' }),
    ],
  });
  assert.ok(normFootnote.normalized_metrics.some((m) => m.footnote_contaminated === true));
  const afterFootnote = runFinancialAnalysisAgent(normFootnote);
  assert.equal(afterFootnote.ratios.length, 0);
  assert.ok(afterFootnote.not_calculated.some((n) => n.metric_name === 'net_profit_margin' && n.rejected_input_ids.length >= 1));

  // 8. Scale mismatch normalizes safely when compatible (1000 crore vs 10000 lakh = 100 crore -> 10%)
  const normScale = runNormalizationAgent({
    metrics: [
      mk({ name: 'operating_revenue', value: 1000, currency: 'INR', unit: 'crore' }),
      mk({ name: 'net_profit', value: 10000, currency: 'INR', unit: 'lakh' }),
    ],
  });
  const scaledOut = runFinancialAnalysisAgent(normScale);
  const npm = scaledOut.ratios.find((r) => r.name === 'net_profit_margin');
  assert.equal(npm?.calculation_status, 'CALCULATED');
  assert.equal(npm?.value, 10);
  // Original unnormalized records must remain untouched
  assert.equal(normScale.original_metrics[1].value, 10000);
  assert.equal(normScale.original_metrics[1].unit, 'lakh');
});

await test('Plausibility check: extreme impossible ratios are flagged NEEDS_REVIEW (not silently accepted or clamped)', () => {
  const mk = (overrides) => ({
    name: 'operating_revenue',
    value: 10,
    original_value: '10',
    currency: 'INR',
    unit: 'crore',
    period: 'FY2024',
    reporting_scope: 'consolidated',
    validation_status: 'validated',
    source: 'extreme.pdf',
    page: 12,
    source_text: 'FY2024 figure',
    ...overrides,
  });

  // Reproduce extreme ratio magnitudes (e.g. 7,676.15%, >2,000,000%) from mismatched/tiny denominators
  const out = runFinancialAnalysisAgent({
    metrics: [
      mk({ name: 'operating_revenue', value: 10.9 }),
      mk({ name: 'net_profit', value: 836.7 }), // ~7,676.15%
      mk({ name: 'ebit', value: 248215 }), // ~2,277,201.83%
      mk({ name: 'ebitda', value: 172120 }), // ~1,579,082.57%
      mk({ name: 'total_assets', value: 644910 }),
      mk({ name: 'operating_cash_flow', value: 644910 }), // ~5,916,605.5% of revenue (if used as cash conversion vs PAT)
    ],
  });
  const npm = out.ratios.find((r) => r.name === 'net_profit_margin');
  const opm = out.ratios.find((r) => r.name === 'operating_margin');
  const ebitdam = out.ratios.find((r) => r.name === 'ebitda_margin');
  assert.equal(npm?.calculation_status, 'NEEDS_REVIEW');
  assert.equal(npm?.anomaly_detected, true);
  assert.ok(npm.value > 7000, 'Must preserve computed diagnostic value without silent clamping');
  assert.equal(opm?.calculation_status, 'NEEDS_REVIEW');
  assert.equal(ebitdam?.calculation_status, 'NEEDS_REVIEW');
  assert.ok(out.anomalies.length >= 3);
  assert.ok(out.anomalies.every((a) => Array.isArray(a.anomaly_reasons) && a.anomaly_reasons.length > 0));
});

await test('Material weakness classifier suppresses boilerplate/negations and flags real/ambiguous references accurately', () => {
  const def = classifyMaterialWeaknessContext(
    'A material weakness is a deficiency, or a combination of deficiencies, in internal financial controls over financial reporting, such that there is a reasonable possibility that a material misstatement will not be prevented.',
    'material weakness',
    'Internal Financial Controls'
  );
  assert.equal(def.context_classification, 'CONTROL_DEFINITION');
  assert.equal(def.is_alert, false);

  const proc = classifyMaterialWeaknessContext(
    'Our audit included obtaining an understanding of internal control framework and assessing the risk that a material weakness might exist.',
    'material weakness',
    'Auditors Responsibility'
  );
  assert.equal(proc.context_classification, 'AUDIT_PROCEDURE_EXPLANATION');
  assert.equal(proc.is_alert, false);

  // >5-word negation clause must NOT trigger an alert
  const neg = classifyMaterialWeaknessContext(
    'Based on our testing, we have not identified during the course of our audit any material weakness in internal controls as of March 31, 2025.',
    'material weakness',
    'Opinion on Internal Controls'
  );
  assert.equal(neg.context_classification, 'NEGATED_STATEMENT');
  assert.equal(neg.is_alert, false);

  const risk = classifyMaterialWeaknessContext(
    'If we fail to maintain effective controls, we could experience a material weakness in our financial reporting.',
    'material weakness',
    'Risk Factors'
  );
  assert.equal(risk.context_classification, 'RISK_DISCUSSION');
  assert.equal(risk.review_status, 'NEEDS_REVIEW');
  assert.notEqual(risk.severity, 'High');

  const actual = classifyMaterialWeaknessContext(
    'Management has identified a material weakness in internal controls over revenue recognition as of March 31, 2025.',
    'material weakness',
    'Controls and Procedures'
  );
  assert.equal(actual.context_classification, 'ACTUAL_MATERIAL_WEAKNESS');
  assert.equal(actual.is_alert, true);
  assert.equal(actual.severity, 'High');
  assert.equal(actual.review_status, 'OPEN');

  const ambig = classifyMaterialWeaknessContext(
    'See Note 19 for additional discussion regarding material weakness considerations.',
    'material weakness',
    'Notes'
  );
  assert.equal(ambig.context_classification, 'AMBIGUOUS_REFERENCE');
  assert.equal(ambig.review_status, 'NEEDS_REVIEW');
  assert.notEqual(ambig.severity, 'High');
});

await test('Six-agent strict sequential orchestration: execution order, handoff, upstream failure blocking, and safe resume/retry', async () => {
  const doc = {
    filename: 'seq_test.pdf',
    file_type: 'pdf',
    document_type: 'pdf',
    content: [
      'Gamma Systems Ltd Consolidated Financial Statements (in INR crore)',
      'Revenue from operations: FY2024 1000 crore, FY2025 1200 crore',
      'Net profit: FY2024 100 crore, FY2025 144 crore',
      'Total assets: FY2024 2000 crore, FY2025 2200 crore',
      'Shareholders equity: FY2024 1200 crore, FY2025 1350 crore',
    ].join('\n'),
    semantic_content: 'Gamma Systems Ltd Consolidated FY2024 FY2025',
    pages: [
      {
        page: 1,
        section_heading: 'Consolidated Financial Statements',
        reporting_scope: 'consolidated',
        text: [
          'Gamma Systems Ltd Consolidated Financial Statements (in INR crore)',
          'Revenue from operations: FY2024 1000 crore, FY2025 1200 crore',
          'Net profit: FY2024 100 crore, FY2025 144 crore',
          'Total assets: FY2024 2000 crore, FY2025 2200 crore',
          'Shareholders equity: FY2024 1200 crore, FY2025 1350 crore',
        ].join('\n'),
      },
    ],
    sheets: [],
    tables: [],
    table_count: 0,
    document_metadata: { company_name: 'Gamma Systems Ltd', reporting_scope: 'consolidated' },
    warnings: [],
  };

  // 1. Full sequential run 1 -> 2 -> 3 -> 4 -> 5 -> 6
  const full = await orchestrateDocument(doc, 'exec-seq-full', { userId: 9998 });
  assert.deepEqual(full.workflow.execution_order, [1, 2, 3, 4, 5, 6]);
  assert.equal(full.workflow.execution_mode, 'strict_sequential');
  assert.equal(full.workflow.stages.length, 6);
  for (let i = 0; i < 6; i++) {
    const st = full.workflow.stages[i];
    assert.equal(st.stage_number, i + 1);
    assert.ok(st.workflow_id && st.document_id === 'exec-seq-full');
    assert.ok(st.agent_name);
    assert.ok(typeof st.execution_duration === 'number');
    assert.ok(Array.isArray(st.warnings) && Array.isArray(st.conflicts));
    if (i > 0) {
      assert.equal(st.input_reference, full.workflow.stages[i - 1].output_reference);
    }
  }
  assert.ok(full.normalization.original_metrics.length > 0, 'Original extracted metrics must be preserved in audit trail');

  // 2. Upstream failure at Stage 3 blocks Stages 4, 5, and 6
  const failed = await orchestrateDocument(doc, 'exec-seq-fail', {
    userId: 9998,
    stageOverrides: {
      validation_reconciliation: async () => {
        throw new Error('Simulated Stage 3 validation failure');
      },
    },
  });
  assert.deepEqual(failed.workflow.execution_order, [1, 2]);
  assert.equal(failed.workflow.status, 'FAILED');
  assert.equal(failed.workflow.stages[2].status, 'FAILED');
  assert.equal(failed.workflow.stages[3].status, 'BLOCKED');
  assert.equal(failed.workflow.stages[4].status, 'BLOCKED');
  assert.equal(failed.workflow.stages[5].status, 'BLOCKED');
  assert.ok(failed.workflow.stages[2].error_details.includes('Simulated Stage 3'));

  // 3. Resume from Stage 3 reuses completed Stages 1 and 2 without rerunning them
  let stage1Calls = 0;
  let stage2Calls = 0;
  const resumed = await orchestrateDocument(doc, 'exec-seq-fail', {
    userId: 9998,
    resumeFromWorkflow: failed.workflow,
    retryFromStage: 3,
    stageOverrides: {
      document_intelligence: async () => { stage1Calls += 1; throw new Error('Should not rerun stage 1'); },
      financial_extraction: async () => { stage2Calls += 1; throw new Error('Should not rerun stage 2'); },
    },
  });
  assert.equal(stage1Calls, 0);
  assert.equal(stage2Calls, 0);
  assert.equal(resumed.workflow.stages[0].reused_from_previous_run, true);
  assert.equal(resumed.workflow.stages[1].reused_from_previous_run, true);
  assert.deepEqual(resumed.workflow.execution_order, [1, 2, 3, 4, 5, 6]);
  assert.ok(['COMPLETED', 'NEEDS_REVIEW'].includes(resumed.workflow.status));
  assert.ok(resumed.financial_analysis.ratios.some((r) => r.name === 'net_profit_margin' && r.value === 12));
});

await test('YoY comparison blocks implausible single-year major-line swings (e.g. 162,990 crore -> 348 crore)', () => {
  const exec = {
    execution_id: 'exec-implausible-swing',
    filename: 'swing_test.pdf',
    validated_extraction: {
      metrics: [
        { name: 'operating_revenue', value: 162990, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', validation_status: 'validated', source: 'swing_test.pdf', page: 40 },
        { name: 'operating_revenue', value: 348, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', validation_status: 'validated', source: 'swing_test.pdf', page: 185 },
      ],
    },
  };
  const out = compareLatestYears(exec);
  assert.equal(out.comparisons.length, 0);
  const excl = out.excluded_metrics.find((e) => e.canonical_metric === 'operating_revenue');
  assert.equal(excl?.status, 'NOT_COMPARABLE');
  assert.equal(excl?.reason_code, 'implausible_magnitude_swing');
  assert.match(excl?.reason || '', /99\.79%|99\.8%|implausible/i);
});

await test('YoY comparison excludes conflicting duplicate records rather than averaging or picking one silently', () => {
  const exec = {
    execution_id: 'exec-conflict-dup',
    filename: 'conflict_dup.pdf',
    validated_extraction: {
      metrics: [
        { name: 'operating_revenue', value: 150000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', validation_status: 'validated', source: 'conflict_dup.pdf', page: 10 },
        { name: 'operating_revenue', value: 162990, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', validation_status: 'validated', source: 'conflict_dup.pdf', page: 12 },
        { name: 'operating_revenue', value: 348, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', validation_status: 'validated', source: 'conflict_dup.pdf', page: 199 },
      ],
    },
  };
  const out = compareLatestYears(exec);
  assert.equal(out.comparisons.length, 0);
  const excl = out.excluded_metrics.find((e) => e.canonical_metric === 'operating_revenue');
  assert.equal(excl?.status, 'NOT_COMPARABLE');
  assert.equal(excl?.reason_code, 'conflicting_values');
});

await test('isVerifiedFinancialMetric strictly enforces scope, unit, currency, status, footnote, conflict, and source', () => {
  const valid = {
    name: 'operating_revenue',
    value: 1250,
    currency: 'INR',
    unit: 'crore',
    period: 'FY2025',
    reporting_scope: 'consolidated',
    validation_status: 'validated',
    source: 'annual.pdf',
    page: 12,
  };
  assert.equal(isVerifiedFinancialMetric(valid), true);
  assert.equal(isVerifiedFinancialMetric({ ...valid, reporting_scope: 'unknown' }), false);
  assert.equal(isVerifiedFinancialMetric({ ...valid, unit: '' }), false);
  assert.equal(isVerifiedFinancialMetric({ ...valid, currency: '' }), false);
  assert.equal(isVerifiedFinancialMetric({ ...valid, validation_status: 'needs_review' }), false);
  assert.equal(isVerifiedFinancialMetric({ ...valid, validation_status: 'rejected' }), false);
  assert.equal(isVerifiedFinancialMetric({ ...valid, footnote_contaminated: true }), false);
  assert.equal(isVerifiedFinancialMetric({ ...valid, has_duplicate_conflict: true }), false);
  assert.equal(isVerifiedFinancialMetric({ ...valid, source: '' }), false);
});

await test('buildAllAnalystExplanations produces tailored page briefs without six-agent or cross-agent wording', () => {
  const exec = {
    execution_id: 'exec-briefs',
    filename: 'acme_fy25.pdf',
    company_name: 'Acme Industries',
    validated_extraction: {
      metrics: [
        { name: 'operating_revenue', value: 2000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', validation_status: 'validated', source: 'acme_fy25.pdf', page: 10 },
        { name: 'operating_revenue', value: 2400, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', validation_status: 'validated', source: 'acme_fy25.pdf', page: 10 },
        { name: 'net_profit', value: 300, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', validation_status: 'validated', source: 'acme_fy25.pdf', page: 11 },
      ],
    },
    financial_analysis: { ratios: [], not_calculated: [], anomalies: [] },
    risk_analysis: { findings: [] },
    evidence_verification: { disagreements: [] },
  };
  const all = buildAllAnalystExplanations(exec);
  for (const key of ['overview', 'statements', 'ratios', 'risk', 'research', 'reports']) {
    const exp = all[key];
    assert.ok(exp?.brief, `Expected brief on ${key}`);
    assert.ok(typeof exp.brief.headline === 'string' && exp.brief.headline.length > 0);
    assert.deepEqual(Object.keys(exp.sections || {}), ['A', 'B', 'C', 'D', 'E', 'F']);
    const serialized = JSON.stringify(exp.brief).toLowerCase();
    assert.equal(/six-agent|six agent|cross-agent/.test(serialized), false, `Forbidden agent text found in ${key}.brief`);
  }
  const uniqueHeadlines = new Set(['overview', 'statements', 'ratios', 'risk', 'research'].map((k) => all[k].brief.headline));
  assert.ok(uniqueHeadlines.size >= 4, 'Expected distinct page-specific brief headlines');
});

await test('buildReportDocument excludes unverified/conflicting metrics and populates all 8 report sections', () => {
  const exec = {
    execution_id: 'exec-8sec',
    filename: 'acme_fy25.pdf',
    upload_timestamp: '2026-12-23T00:00:00.000Z',
    validated_extraction: {
      metrics: [
        { name: 'operating_revenue', value: 2400, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', validation_status: 'validated', source: 'acme_fy25.pdf', page: 10 },
        { name: 'total_assets', value: 5000, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', validation_status: 'validated', source: 'acme_fy25.pdf', page: 14 },
        { name: 'operating_revenue', value: 99, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'unknown', validation_status: 'needs_review', source: 'acme_fy25.pdf', page: 99 },
        { name: 'net_profit', value: 12, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', validation_status: 'validated', has_duplicate_conflict: true, source: 'acme_fy25.pdf', page: 55 },
      ],
    },
    financial_analysis: { ratios: [], not_calculated: [], anomalies: [] },
    red_flags: { findings: [] },
    evidence_verification: { disagreements: [] },
  };
  const doc = buildReportDocument(exec, { agent: 'complete', includeEvaluation: false });
  assert.equal(doc.metrics.length, 2, 'Only verified records should remain in report metrics');
  assert.equal(doc.excluded_metrics_count, 2, 'Unverified/conflicting records should be counted as excluded');
  for (const key of ['executive_summary', 'financial_performance', 'financial_position', 'ratios', 'yoy_comparison', 'risk_analysis', 'key_observations', 'source_references']) {
    assert.ok(key in doc, `Expected report section ${key}`);
  }
});

await test('runRiskAnalysisAgent classifies findings into CONFIRMED_RISK, AMBIGUOUS_DISCLOSURE, and EXTRACTION_DATA_ISSUE', () => {
  const out = runRiskAnalysisAgent(
    { content: 'Customer concentration noted in Note 18.' },
    {
      metrics: [
        { name: 'operating_revenue', value: 1000, currency: 'INR', unit: 'crore', period: 'FY2024', reporting_scope: 'consolidated', validation_status: 'validated', source: 'r.pdf', page: 1 },
        { name: 'operating_revenue', value: 600, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', validation_status: 'validated', source: 'r.pdf', page: 1 },
        { name: 'net_profit', value: -50, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', validation_status: 'validated', source: 'r.pdf', page: 2 },
      ],
      review_metrics: [
        { name: 'total_debt', value: 200, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', reason: 'Conflicting debt value found on page 3 and page 9' },
      ],
    },
    { ratios: [], growth_metrics: [], not_calculated: [], anomalies: [{ name: 'operating_margin', value: 5000, period: 'FY2025', reporting_scope: 'consolidated', anomaly_reasons: ['Margin exceeds plausible bounds'] }] },
    {
      findings: [
        { code: 'net_loss', title: 'Net loss', severity: 'High', explanation: 'Reported net loss.', category: 'profitability', sources: [{ source: 'r.pdf', page: 2 }] },
        { code: 'material_weakness', title: 'Ambiguous control mention', severity: 'Low', review_status: 'NEEDS_REVIEW', context_classification: 'AMBIGUOUS_REFERENCE', explanation: 'See note 19.', sources: [{ source: 'r.pdf', page: 40 }] },
      ],
    }
  );
  assert.ok(out.classification_counts, 'Expected classification_counts');
  assert.ok(out.classification_counts.CONFIRMED_RISK >= 1, 'Expected at least 1 CONFIRMED_RISK');
  assert.ok(out.classification_counts.AMBIGUOUS_DISCLOSURE >= 1, 'Expected at least 1 AMBIGUOUS_DISCLOSURE');
  assert.ok(out.classification_counts.EXTRACTION_DATA_ISSUE >= 1, 'Expected at least 1 EXTRACTION_DATA_ISSUE');
  assert.ok(out.findings_8part.every((f) => ['CONFIRMED_RISK', 'AMBIGUOUS_DISCLOSURE', 'EXTRACTION_DATA_ISSUE'].includes(f.finding_classification)));
});

await test('parseRobustJson handles markdown fences, prose wrappers, and truncated JSON arrays', () => {
  const pureFenced = '```json\n{"metrics":[{"name":"revenue","value":1200}]}\n```';
  const out0 = parseRobustJson(pureFenced);
  assert.equal(out0.parsed?.metrics?.[0]?.value, 1200);
  assert.equal(out0.repaired, false);

  const proseWrapped = 'Here is the result:\n```json\n{"metrics":[{"name":"revenue","value":1200}]}\n```\nDone.';
  const out1 = parseRobustJson(proseWrapped);
  assert.equal(out1.parsed?.metrics?.[0]?.value, 1200);
  assert.equal(out1.repaired, true);

  const truncated = '{"metrics":[{"name":"revenue","value":1200,"period":"FY2025"},{"name":"net_pro';
  const out2 = parseRobustJson(truncated);
  assert.ok(out2.parsed?.metrics?.length >= 1, 'Expected at least first complete metric from truncated JSON');
  assert.equal(out2.parsed.metrics[0].value, 1200);
  assert.equal(out2.repaired, true);
});

await test('LangGraph.js workflow sets orchestration_engine, graph_nodes, checkpoint_thread_id, and completeness_diagnostics', async () => {
  const doc = {
    filename: 'langgraph_check.pdf',
    file_type: 'pdf',
    document_type: 'pdf',
    content: [
      'Delta Corp Consolidated Statement of Profit and Loss (in INR crore)',
      'Particulars | Note | FY2025 | FY2024',
      'Revenue from',
      'operations | 2.18 | 1,62,990 | 1,53,670',
      'Net profit | 2.24 | 26,713 | 26,233',
      'Total debt | 2.15 | 0 | 0',
    ].join('\n'),
    semantic_content: 'Delta Corp Consolidated FY2025 FY2024',
    pages: [
      {
        page: 1,
        section_heading: 'Consolidated Statement of Profit and Loss',
        reporting_scope: 'consolidated',
        text: [
          'Delta Corp Consolidated Statement of Profit and Loss (in INR crore)',
          'Particulars | Note | FY2025 | FY2024',
          'Revenue from',
          'operations | 2.18 | 1,62,990 | 1,53,670',
          'Net profit | 2.24 | 26,713 | 26,233',
          'Total debt | 2.15 | 0 | 0',
        ].join('\n'),
      },
    ],
    sheets: [],
    tables: [
      {
        page: 1,
        rows: [
          ['Particulars', 'Note', 'FY2025', 'FY2024'],
          ['Revenue from operations', '2.18', '1,62,990', '1,53,670'],
          ['Net profit', '2.24', '26,713', '26,233'],
          ['Total debt', '2.15', '0', '0'],
        ],
      },
    ],
    table_count: 1,
    document_metadata: { company_name: 'Delta Corp', reporting_scope: 'consolidated' },
    warnings: [],
  };

  const out = await orchestrateDocument(doc, 'exec-lg-diag', { userId: 9997 });
  assert.equal(out.workflow.orchestration_engine, 'langgraph.js');
  assert.equal(out.workflow.graph_nodes.length, 6);
  assert.ok(out.workflow.checkpoint_thread_id, 'Expected LangGraph checkpoint thread ID');

  // Note column (2.18) must be skipped and NOT stored as revenue value
  const revMetrics = (out.extraction?.metrics || []).filter((m) => m.name === 'revenue' || m.name === 'operating_revenue');
  assert.ok(revMetrics.some((m) => Number(m.value) === 162990), 'Expected FY2025 revenue 162990');
  assert.ok(revMetrics.some((m) => Number(m.value) === 153670), 'Expected FY2024 revenue 153670');
  assert.equal(revMetrics.some((m) => Math.abs(Number(m.value) - 2.18) < 0.01), false, 'Note ref 2.18 must never be extracted as revenue');

  // Legitimate zero total_debt must be preserved
  const debtMetrics = (out.extraction?.metrics || []).filter((m) => m.name === 'total_debt');
  assert.ok(debtMetrics.some((m) => Number(m.value) === 0), 'Expected legitimate zero total_debt to be preserved');

  // Completeness diagnostics funnel must be populated
  const diag = out.completeness_diagnostics;
  assert.ok(diag, 'Expected completeness_diagnostics on execution output');
  assert.equal(diag.pages_parsed, 1);
  assert.ok(diag.deterministic_candidates >= 4);
  assert.ok(typeof diag.llm_extraction_status === 'string');
  assert.ok(diag.dropped_by_reason && typeof diag.dropped_by_reason === 'object');
});

await test('runExtraction stitches wrapped two-line financial row labels without losing period values', async () => {
  const doc = {
    filename: 'wrapped_label.pdf',
    file_type: 'pdf',
    document_type: 'pdf',
    content: '',
    pages: [
      {
        page: 2,
        reporting_scope: 'consolidated',
        text: [
          'Consolidated Statement of Profit and Loss (in INR crore)',
          'Revenue from',
          'operations FY2025 84,500 FY2024 79,200',
        ].join('\n'),
      },
    ],
    sheets: [],
    tables: [],
  };
  const out = await orchestrateDocument(doc, 'exec-wrapped', { userId: 9996 });
  const rev = (out.extraction?.metrics || []).filter((m) => m.name === 'revenue' || m.name === 'operating_revenue');
  assert.ok(rev.some((m) => Number(m.value) === 84500), 'Expected stitched FY2025 revenue 84500');
  assert.ok(rev.some((m) => Number(m.value) === 79200), 'Expected stitched FY2024 revenue 79200');
});

await test('ragContext exact numeric tokenization handles Indian grouping, decimals, and negative parens', () => {
  const nums = extractNumericTokens('Revenue ₹1,62,990 crore vs 48,200.50 million; loss (180) and footnote 3');
  assert.ok(nums.includes('162990'), 'Expected Indian-grouped 1,62,990 -> 162990');
  assert.ok(nums.includes('48200.5'), 'Expected decimal 48,200.50 -> 48200.5');
  assert.ok(nums.includes('-180'), 'Expected parenthetical negative (180) -> -180');
  assert.equal(nums.includes('3'), false, 'Trivial single-digit footnote index should be skipped');

  const toks = tokenizeForSearch('Consolidated revenue 1,62,990 in FY2025');
  assert.ok(toks.includes('162990'), 'tokenizeForSearch must preserve canonical numeric tokens');

  const signals = computeFinancialRetrievalSignals('revenue 1,62,990 FY2025 crore', {
    text: 'Consolidated revenue from operations 1,62,990 crore for FY2025',
    periods: ['FY2025'],
    currency: 'INR',
    unit: 'crore',
    is_table: true,
    section_type: 'financial_table',
  });
  assert.deepEqual(signals.matched_numbers, ['162990']);
  assert.deepEqual(signals.matched_periods, ['FY2025']);
  assert.equal(signals.exact_numeric_score, 1);
  assert.ok(signals.table_boost > 0, 'Expected financial table boost for financial query');
  assert.ok(signals.total_boost > 2.5, 'Expected strong total relevance boost for exact numeric match');
});

await test('reconstructFinancialContext attaches full metric/unit/currency/year/scope/document/page context', () => {
  const ctx = reconstructFinancialContext({
    filename: 'annual_fy25.pdf',
    validatedMetrics: [
      {
        name: 'operating_revenue',
        value: 48200,
        currency: 'INR',
        unit: 'crore',
        period: 'FY2025',
        reporting_scope: 'consolidated',
        source: 'annual_fy25.pdf',
        page: 14,
        validation_status: 'validated',
      },
    ],
    retrievedChunks: [
      {
        id: 'c1',
        source: 'annual_fy25.pdf',
        section_heading: 'Consolidated Statement of Profit and Loss',
        is_table: true,
        reporting_scope: 'consolidated',
        currency: 'INR',
        unit: 'crore',
        periods: ['FY2025', 'FY2024'],
        page: 14,
        text: 'Revenue from operations | 48,200 | 44,100',
      },
    ],
  });
  for (const label of ['Metric:', 'Value: 48200', 'Currency: INR', 'Unit: INR Crore', 'Financial Year: FY2025', 'Scope: consolidated', 'Document: annual_fy25.pdf', 'Page: 14']) {
    assert.ok(ctx.formatted_metrics_block.includes(label), `Expected "${label}" in formatted_metrics_block`);
  }
  const passage = ctx.reconstructed_passages[0];
  assert.equal(passage.id, 'S1');
  for (const label of ['[S1] Document: annual_fy25.pdf', 'Type: Financial Table', 'Scope: consolidated', 'Currency: INR', 'Unit: crore', 'Financial Years: FY2025, FY2024', 'Page: 14']) {
    assert.ok(passage.reconstructed_text.includes(label), `Expected "${label}" in reconstructed_text`);
  }
  const rec = toStructuredFinancialRecord({ name: 'net_profit', value: 6500, currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', page: 15, table: 'Table 3', row: 'Net Profit', column: 'FY2025', original_value: '6,500 crore', validation_status: 'validated' }, 'annual_fy25.pdf', 'doc-1');
  assert.equal(rec.metric, 'Net Profit');
  assert.equal(rec.unit, 'INR Crore');
  assert.equal(rec.raw_unit, 'crore');
  assert.equal(rec.financial_year, 'FY2025');
  assert.equal(rec.document, 'annual_fy25.pdf');
  assert.equal(rec.page, 15);
  assert.equal(rec.verification_status, 'VERIFIED');
  assert.equal(rec.evidence.table, 'Table 3');
  assert.equal(rec.evidence.row, 'Net Profit');
  assert.equal(rec.evidence.column, 'FY2025');
  assert.equal(rec.evidence.original_value, '6,500 crore');
});

await test('buildSemanticChunks preserves line boundaries and repeats table headers/units across split table blocks', () => {
  const largeRows = [['Particulars', 'FY2025', 'FY2024']];
  for (let i = 1; i <= 85; i += 1) {
    largeRows.push([`Line item ${i}`, String(1000 + i * 10), String(900 + i * 10)]);
  }
  const proseLines = [];
  for (let i = 1; i <= 60; i += 1) {
    proseLines.push(`Statement note line ${i}: Consolidated revenue reached INR 48,200 crore in FY2025.`);
  }
  const doc = {
    filename: 'multi_block.pdf',
    file_type: 'pdf',
    pages: [
      {
        page: 7,
        section_heading: 'Consolidated Statement of Profit and Loss',
        reporting_scope: 'consolidated',
        text: proseLines.join('\n'),
      },
    ],
    sheets: [],
    tables: [
      {
        title: 'Consolidated Financial Summary',
        section_heading: 'Consolidated Financial Summary',
        reporting_scope: 'consolidated',
        currency: 'INR',
        unit: 'crore',
        periods: ['FY2025', 'FY2024'],
        page: 8,
        rows: largeRows,
      },
    ],
    document_metadata: { reporting_scope: 'consolidated', currency: 'INR', unit: 'crore' },
  };
  const chunks = buildSemanticChunks(doc);
  const proseChunks = chunks.filter((c) => !c.is_table);
  const tableChunks = chunks.filter((c) => c.is_table);

  assert.ok(proseChunks.length >= 2, 'Expected prose split into multiple chunks');
  for (const c of proseChunks) {
    assert.ok(c.text.includes('Document: multi_block.pdf'), 'Every prose chunk must carry document header');
    assert.ok(c.text.includes('Page: 7'), 'Every prose chunk must carry page header');
    // No line sliced mid-sentence
    const bodyLines = c.text.split('\n').filter((l) => l.startsWith('Statement note line'));
    assert.ok(bodyLines.every((l) => l.endsWith('FY2025.')), 'Prose chunking must preserve full line boundaries');
  }

  assert.ok(tableChunks.length >= 3, 'Expected 85-row table split into >= 3 overlapping blocks');
  for (const tc of tableChunks) {
    assert.ok(tc.text.includes('Particulars | FY2025 | FY2024'), 'Every split table block must repeat column headers');
    assert.ok(tc.text.includes('Currency: INR'), 'Every split table block must carry currency');
    assert.ok(tc.text.includes('Unit: crore'), 'Every split table block must carry unit');
    assert.ok(tc.text.includes('Periods: FY2025, FY2024'), 'Every split table block must carry periods');
    assert.ok(tc.text.includes('Page: 8'), 'Every split table block must carry page number');
  }
});

await test('vectorStore exact numeric retrieval and is_table metadata filter work in fallback mode', async () => {
  const docId = 'exec-rag-num-test';
  const userId = 9995;
  await vectorStore.indexChunks(userId, docId, [
    {
      chunk_index: 0,
      source: 'rag_test.pdf',
      section: 'Management Commentary',
      section_heading: 'Management Commentary',
      section_type: 'narrative',
      is_table: false,
      page: 2,
      reporting_scope: 'consolidated',
      currency: 'INR',
      unit: 'crore',
      periods: ['FY2025'],
      text: 'The company continued investing in cloud delivery and digital platforms.',
    },
    {
      chunk_index: 1,
      source: 'rag_test.pdf',
      section: 'Consolidated Profit & Loss',
      section_heading: 'Consolidated Profit & Loss',
      section_type: 'financial_table',
      is_table: true,
      page: 12,
      reporting_scope: 'consolidated',
      currency: 'INR',
      unit: 'crore',
      periods: ['FY2025', 'FY2024'],
      text: 'Particulars | FY2025 | FY2024\nRevenue from operations | 48,200 | 44,100',
    },
  ], { filename: 'rag_test.pdf' });

  const exact = await vectorStore.search('48,200 FY2025 revenue', {
    userId,
    filters: { document_id: docId },
    topK: 3,
    mode: 'hybrid',
  });
  assert.ok(exact.results.length >= 1);
  assert.equal(exact.results[0].page, 12, 'Table chunk with exact number 48,200 must rank first');
  assert.ok(exact.exact_numeric_matches >= 1, 'Expected exact_numeric_matches >= 1');
  assert.ok(exact.results[0].matched_numbers.includes('48200'));
  assert.match(exact.retrieval_mode, /numeric/);

  const tableOnly = await vectorStore.search('revenue', {
    userId,
    filters: { document_id: docId, is_table: true },
    topK: 5,
    mode: 'hybrid',
  });
  assert.equal(tableOnly.results.length, 1);
  assert.equal(tableOnly.results[0].is_table, true);
});

await test('orchestrateDocument attaches canonical schema_record and reports ocr_status & targeted_reextraction_status', async () => {
  const doc = {
    filename: 'schema_diag.pdf',
    file_type: 'pdf',
    document_type: 'pdf',
    content: '',
    pages: [
      {
        page: 1,
        section_heading: 'Consolidated Financial Statements',
        reporting_scope: 'consolidated',
        text: [
          'Epsilon Ltd Consolidated Financial Statements (in INR crore)',
          'Revenue from operations: FY2025 9,500 crore, FY2024 8,400 crore',
          'Net profit: FY2025 1,140 crore, FY2024 980 crore',
        ].join('\n'),
      },
    ],
    sheets: [],
    tables: [],
    document_metadata: {
      company_name: 'Epsilon Ltd',
      reporting_scope: 'consolidated',
      ocr_status: 'not_needed',
      ocr_pages_recovered: 0,
    },
  };
  const out = await orchestrateDocument(doc, 'exec-schema-diag', { userId: 9994, skipLlmExtraction: true });
  const metrics = out.validated_extraction?.metrics || [];
  assert.ok(metrics.length >= 2, 'Expected extracted & validated metrics');
  for (const m of metrics) {
    assert.ok(m.schema_record, 'Every validated metric must carry schema_record');
    assert.ok(m.schema_record.metric && m.schema_record.document);
    assert.ok('value' in m.schema_record && 'currency' in m.schema_record && 'unit' in m.schema_record && 'financial_year' in m.schema_record && 'reporting_scope' in m.schema_record && 'page' in m.schema_record);
  }
  const diag = out.completeness_diagnostics;
  assert.equal(diag.ocr_status, 'not_needed');
  assert.equal(diag.ocr_pages_recovered, 0);
  assert.equal(typeof diag.targeted_reextraction_status, 'string');
  assert.equal(typeof diag.targeted_reextraction_runs, 'number');
  assert.equal(typeof diag.targeted_reextraction_recovered, 'number');
});

await test('Multi-page PDF tables link continuation pages, inherit headers, and preserve full evidence across all 6 stages, vectorStore, and PDF export', async () => {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const p1 = pdfDoc.addPage([612, 792]);
  const p1Lines = [
    'Delta Corp Limited - Annual Report FY2025',
    'Consolidated Financial Statements (in INR crore)',
    'Table 3: Consolidated Statement of Profit and Loss',
    'Particulars | FY2025 | FY2024',
    'Revenue from operations | 500 | 420',
    'Operating profit | 150 | 120',
  ];
  p1Lines.forEach((line, i) => {
    p1.drawText(line, { x: 40, y: 740 - i * 24, size: 11, font });
  });

  const p2 = pdfDoc.addPage([612, 792]);
  const p2Lines = [
    'Net profit | 100 | 80',
    'Total assets | 900 | 780',
    'Total equity | 600 | 510',
  ];
  p2Lines.forEach((line, i) => {
    p2.drawText(line, { x: 40, y: 740 - i * 24, size: 11, font });
  });

  const pdfBytes = Buffer.from(await pdfDoc.save());
  const parsed = await parseDocumentBuffer(pdfBytes, 'annual_multipage.pdf', 'application/pdf');
  assert.equal(parsed.pages.length, 2, 'Expected 2 parsed PDF pages');
  assert.ok(Array.isArray(parsed.tables) && parsed.tables.length >= 2, `Expected >=2 structured tables across 2 pages, got ${parsed.tables?.length}`);

  const t1 = parsed.tables.find((t) => t.page === 1);
  const t2 = parsed.tables.find((t) => t.page === 2);
  assert.ok(t1 && t2, 'Expected tables detected on both page 1 and page 2');
  assert.ok(String(t1.title || '').includes('Table 3'), `Expected Table 3 title on page 1, got "${t1.title}"`);
  assert.ok(t1.table_id, 'Expected deterministic table_id on page 1 table');
  assert.equal(t2.continued_from_page, 1, 'Expected page 2 table to link continued_from_page=1');
  assert.equal(t2.continued_from_table_id, t1.table_id, 'Expected page 2 table to link continued_from_table_id');
  assert.equal(t2.table_group_id, t1.table_group_id, 'Expected matching table_group_id across continuation');
  assert.ok(Array.isArray(t2.column_headings) && t2.column_headings.some((h) => /FY2025/i.test(h)), 'Expected page 2 continuation to inherit FY2025 column heading');
  assert.ok(Array.isArray(t1.row_headings) && t1.row_headings.some((r) => /Revenue/i.test(r)), 'Expected row_headings preserved on page 1');

  const execId = 'exec-multipage-evidence';
  const userId = 9993;
  const out = await orchestrateDocument(parsed, execId, { userId, skipLlmExtraction: true });
  const metrics = out.validated_extraction?.metrics || [];
  assert.ok(metrics.length >= 4, `Expected >=4 validated metrics from multi-page table, got ${metrics.length}`);

  const rev25 = metrics.find((m) => m.name === 'operating_revenue' && m.period === 'FY2025');
  assert.ok(rev25, 'Expected FY2025 revenue extracted from page 1 table');
  assert.equal(rev25.value, 500);
  assert.equal(rev25.verification_status, 'VERIFIED');
  assert.equal(rev25.evidence.document, 'annual_multipage.pdf');
  assert.equal(rev25.evidence.document_id, execId);
  assert.equal(rev25.evidence.page, 1);
  assert.ok(String(rev25.evidence.table || '').includes('Table 3'));
  assert.ok(rev25.evidence.table_id);
  assert.ok(String(rev25.evidence.row || '').toLowerCase().includes('revenue'));
  assert.ok(String(rev25.evidence.column || '').includes('FY2025'));
  assert.ok(rev25.schema_record && rev25.schema_record.evidence && rev25.schema_record.verification_status === 'VERIFIED');

  const net25 = metrics.find((m) => m.name === 'profit_after_tax' && m.period === 'FY2025');
  assert.ok(net25, 'Expected FY2025 profit_after_tax extracted from page 2 continuation table');
  assert.equal(net25.value, 100);
  assert.equal(net25.evidence.page, 2);
  assert.equal(net25.evidence.table_id, t2.table_id);
  assert.equal(metrics.some((m) => m.name === 'net_profit'), false, 'No duplicate net_profit clone should be emitted');

  // Verify evidence preserved through normalization, financial analysis ratios, synthesis & workflow trace
  const norm = out.normalization?.normalized_metrics || [];
  assert.ok(norm.length > 0 && norm.every((m) => m.evidence && m.evidence.document && m.verification_status), 'Normalization must preserve evidence & verification_status');
  const auditTrail = out.normalization?.audit_trail || [];
  assert.ok(auditTrail.length > 0 && auditTrail.every((a) => a.evidence && a.verification_status), 'Normalization audit_trail must preserve evidence');

  const ratios = out.financial_analysis?.ratios || [];
  const calcRatios = ratios.filter((r) => r.validation_status === 'calculated_from_validated');
  assert.ok(calcRatios.length >= 1, 'Expected at least 1 calculated financial ratio');
  for (const r of calcRatios) {
    assert.ok(Array.isArray(r.evidence_refs) && r.evidence_refs.length >= 1, `Ratio ${r.name} must carry evidence_refs`);
    assert.equal(r.verification_status, 'VERIFIED');
  }

  const synthRefs = out.synthesis?.source_references || [];
  assert.ok(synthRefs.length >= 4 && synthRefs.every((ref) => ref.evidence && ref.citation), 'Synthesis must preserve source_references with evidence & citation');

  const stages = out.workflow?.stages || [];
  assert.ok(stages.length === 6, 'Expected 6 workflow stages');
  for (const st of stages) {
    assert.ok(st.evidence_integrity && typeof st.evidence_integrity.records_total === 'number', `Stage ${st.stage || st.key} missing evidence_integrity`);
  }

  // Verify structured tables stored alongside vector embeddings & filterable by table_id
  const storedTables = await vectorStore.getStructuredTables(userId, execId);
  assert.ok(storedTables.length >= 2, 'vectorStore.getStructuredTables must store structured tables alongside embeddings');

  const searchHit = await vectorStore.search('500 revenue FY2025', {
    userId,
    filters: { document_id: execId, table_id: t1.table_id },
    topK: 3,
    mode: 'hybrid',
  });
  assert.ok(searchHit.results.length >= 1, 'Expected search hit filtered by table_id');
  const topHit = searchHit.results[0];
  assert.equal(topHit.table_id, t1.table_id);
  assert.ok(topHit.supporting_evidence && topHit.supporting_evidence.table_id === t1.table_id, 'Search hit must include supporting_evidence');
  assert.ok(topHit.structured_table && Array.isArray(topHit.structured_table.rows), 'Search hit must include structured_table');

  // Verify report generation & PDF export include evidence ledger without leaking execution_id
  const report = buildReportDocument({
    execution_id: execId,
    filename: 'annual_multipage.pdf',
    company_name: 'Delta Corp Limited',
    validated_extraction: out.validated_extraction,
    normalization: out.normalization,
    financial_analysis: out.financial_analysis,
    risk_analysis: out.risk_analysis,
    synthesis: out.synthesis,
  }, { agent: 'complete', includeEvaluation: false });
  assert.ok(Array.isArray(report.source_references) && report.source_references.length >= 4, 'Report must include enriched source_references');
  assert.ok(report.source_references.some((r) => String(r.table || '').includes('Table 3') && r.row && r.column && r.original_value), 'Report source_references must include table/row/column/original_value');

  const pdfBuffer = await renderPdf(report);
  assert.ok(Buffer.isBuffer(pdfBuffer) && pdfBuffer.byteLength > 1000, 'Expected valid non-empty PDF buffer');
  assert.equal(pdfBuffer.subarray(0, 5).toString('utf8'), '%PDF-', 'Expected PDF magic header');
  assert.equal(pdfBuffer.toString('latin1').includes(execId), false, 'PDF must not expose internal executionId');
});

await test('auditGeneratedClaims detects invented numeric figures while accepting verified evidence figures and citation refs', () => {
  const validatedMetrics = [
    { value: 500, original_value: '500 crore', normalized_value: 500 },
    { value: 100, original_value: '100 crore', normalized_value: 100 },
  ];
  const retrievedPassages = [
    { text: 'Table 3: Revenue from operations FY2025 500 crore, FY2024 420 crore.' },
  ];
  const grounded = auditGeneratedClaims(
    'According to [S1] (Table 3, p.42), FY2025 revenue was INR 500 crore vs 420 crore in FY2024, with net profit of 100 crore.',
    { validatedMetrics, calculations: [{ value: 20 }], retrievedPassages }
  );
  assert.equal(grounded.all_supported, true, `Expected grounded answer to pass, got unsupported=${JSON.stringify(grounded.unsupported_claims)}`);

  const hallucinated = auditGeneratedClaims(
    'Revenue in FY2025 was 999,999 crore according to [S1] (Table 3, p.42).',
    { validatedMetrics, calculations: [], retrievedPassages }
  );
  assert.equal(hallucinated.all_supported, false, 'Expected fabricated figure 999,999 to fail claim audit');
  assert.ok(hallucinated.unsupported_claims.includes('999999'), `Expected 999999 flagged, got ${JSON.stringify(hallucinated.unsupported_claims)}`);
});

await test('Risk Intelligence suppresses tagline company names, clipped ICFR/PCAOB boilerplate, and negated revenue concentration disclosures', async () => {
  // 1. Cover tagline with lowercase "enterprises" must not become company_name
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const p1 = pdfDoc.addPage([612, 792]);
  ['Building enterprises in the age of AI', 'Integrated Annual Report 2024-25', 'Infosys Limited'].forEach((l, i) => {
    p1.drawText(l, { x: 40, y: 740 - i * 24, size: 12, font });
  });
  const parsed = await parseDocumentBuffer(Buffer.from(await pdfDoc.save()), 'infosys-ar-25.pdf', 'application/pdf');
  assert.equal(parsed.document_metadata.company_name, 'Infosys Limited', 'Expected legal entity name instead of cover tagline');

  // 2. Tagline-only cover falls back to clean filename stem ("Infosys")
  const pdfDoc2 = await PDFDocument.create();
  const font2 = await pdfDoc2.embedFont(StandardFonts.Helvetica);
  const p2 = pdfDoc2.addPage([612, 792]);
  p2.drawText('Building enterprises in the age of AI', { x: 40, y: 740, size: 12, font: font2 });
  const parsed2 = await parseDocumentBuffer(Buffer.from(await pdfDoc2.save()), 'infosys-ar-25.pdf', 'application/pdf');
  assert.equal(parsed2.document_metadata.company_name, 'Infosys', 'Expected clean filename stem fallback rather than marketing tagline');

  // 3. Clipped PCAOB/ICFR boilerplate sentence must classify as AUDIT_PROCEDURE_EXPLANATION (88%), not AMBIGUOUS_REFERENCE (55%)
  const clipped = 'Financial Statements, assessing the risk that a material weakness exists, and testing and evaluating the design and operating';
  const wider = `Our audit of internal financial controls included obtaining an understanding of internal controls. ${clipped} effectiveness of internal control based on the assessed risk.`;
  const cls = classifyMaterialWeaknessContext(clipped, 'material weakness', 'Independent Auditor Report', wider);
  assert.equal(cls.is_alert, false, 'PCAOB/ICFR boilerplate must be suppressed');
  assert.equal(cls.context_classification, 'AUDIT_PROCEDURE_EXPLANATION');
  assert.equal(cls.confidence, 88);

  // 4. Negated/diversified customer disclosure must NOT emit Revenue Concentration risk
  const negRisk = runRiskAnalysisAgent(
    {
      filename: 'infosys-ar-25.pdf',
      pages: [
        {
          page: 145,
          reporting_scope: 'consolidated',
          text: 'Exposure to customers is diversified and there is no single customer contributing more than 10% of outstanding trade receivables and unbilled revenues.',
        },
      ],
      sheets: [],
      document_metadata: { reporting_scope: 'consolidated' },
    },
    { metrics: [], review_metrics: [] },
    { ratios: [], growth_metrics: [] },
    { findings: [] },
  );
  assert.equal(
    (negRisk.findings_8part || []).some((f) => f.category === 'revenue_concentration'),
    false,
    'Diversified/negated customer disclosure must not be flagged as concentration risk',
  );

  // 5. Affirmative quantified concentration disclosure MUST be flagged with exact page, scope, and high confidence
  const posRisk = runRiskAnalysisAgent(
    {
      filename: 'concentrated.pdf',
      pages: [
        {
          page: 64,
          reporting_scope: 'consolidated',
          text: 'During FY2025, one single customer accounted for 38% of total revenue of the Company.',
        },
      ],
      sheets: [],
      document_metadata: { reporting_scope: 'consolidated' },
    },
    { metrics: [], review_metrics: [] },
    { ratios: [], growth_metrics: [] },
    { findings: [] },
  );
  const conc = (posRisk.findings_8part || []).find((f) => f.category === 'revenue_concentration');
  assert.ok(conc, 'Affirmative concentration disclosure must be flagged');
  assert.equal(conc.page, 64);
  assert.equal(conc.confidence, 88);
  assert.equal(conc.validation_status, 'VERIFIED');

  // 6. "Profit / loss before finance cost and tax expenses" must extract as ebit, NEVER interest_expenses
  const icrOut = await orchestrateDocument(
    {
      filename: 'infosys_icr_guard.pdf',
      file_type: 'pdf',
      document_type: 'pdf',
      content: '',
      pages: [
        {
          page: 30,
          section_heading: 'Consolidated Financial Highlights',
          reporting_scope: 'consolidated',
          text: [
            'Infosys Limited Consolidated Financial Highlights (in INR crore)',
            'Particulars | FY2025 | FY2024',
            'Profit / loss before finance cost and tax expenses | 35,662 | 36,230',
            'Finance cost | 221 | 277',
          ].join('\n'),
        },
      ],
      sheets: [],
      tables: [],
      document_metadata: { company_name: 'Infosys Limited', reporting_scope: 'consolidated' },
    },
    'exec-icr-guard',
    { userId: 9992, skipLlmExtraction: true },
  );
  const icrMetrics = icrOut.validated_extraction?.metrics || [];
  const badInterest = icrMetrics.find((m) => m.name === 'interest_expenses' && m.value > 10000);
  assert.equal(badInterest, undefined, 'EBIT line containing "before finance cost" must never be extracted as interest_expenses');
  assert.ok(icrMetrics.some((m) => m.name === 'interest_expenses' && m.value === 221 && m.period === 'FY2025'), 'Expected real Finance cost 221 extracted for FY2025');
  assert.ok(icrMetrics.some((m) => m.name === 'ebit' && m.value === 35662 && m.period === 'FY2025'), 'Expected Profit before finance cost 35662 extracted as ebit');
});

await test('parseDecimalSafe preserves exact decimals, locale formats, negatives, missing indicators, and flags ambiguity', () => {
  assert.equal(parseDecimalSafe('125.75').normalized_value, '125.75');
  assert.equal(parseDecimalSafe('(125.75)').normalized_value, '-125.75');
  const ind = parseDecimalSafe('₹ 1,62,990.50 crore');
  assert.equal(ind.normalized_value, '162990.50');
  assert.equal(ind.currency, 'INR');
  assert.equal(ind.unit, 'crore');
  assert.equal(parseDecimalSafe('1.250,75').normalized_value, '1250.75');
  assert.equal(parseDecimalSafe('—').status, 'MISSING');
  assert.equal(parseDecimalSafe('—').normalized_value, null);
  assert.equal(parseDecimalSafe('125,75').status, 'NEEDS_REVIEW');
  assert.equal(parseDecimalSafe('125,75').normalized_value, null);
});

await test('buildTypedChunks produces all four chunk strategies and LangGraph research workflow routes selectively', async () => {
  const chunks = buildTypedChunks({
    documentId: 'doc-4type',
    filename: 'ar.pdf',
    companyName: 'Infosys Limited',
    baseChunks: [
      { id: 'n1', is_table: false, page: 1, text: 'Executive overview text.' },
      { id: 't1', is_table: true, page: 2, table_id: 'tbl_p2_1', text: 'Particulars | FY2025\nRevenue | 150.50' },
    ],
    validatedMetrics: [
      { name: 'revenue', value: 150.5, original_value: '150.50', currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', page: 2, table: 'Table 3', table_id: 'tbl_p2_1', row: 'Revenue', column: 'FY2025', source_text: 'Revenue | 150.50', validation_status: 'validated' },
    ],
  });
  const types = new Set(chunks.map((c) => c.chunk_type));
  assert.deepEqual([...types].sort(), ['evidence', 'narrative', 'observation', 'table']);

  assert.deepEqual(classifyResearchIntent('What was revenue in FY2025?').requiredAgents, ['research']);
  assert.ok(classifyResearchIntent('Compare Apple vs Microsoft').requiredAgents.includes('comparison'));
  assert.ok(classifyResearchIntent('Identify going concern risks').requiredAgents.includes('red_flag'));

  let riskInvoked = false;
  let cmpInvoked = false;
  const wf = await runLangGraphResearchWorkflow({
    query: 'Any auditor material weakness risks?',
    executionId: 'doc-4type',
    handlers: {
      retrieveStructured: async () => [{ metric: 'revenue', value: 150.5 }],
      retrieveEvidence: async () => [{ page: 2, text: 'Revenue 150.50' }],
      runRedFlag: async () => { riskInvoked = true; return { count: 0 }; },
      runComparison: async () => { cmpInvoked = true; return {}; },
    },
  });
  assert.equal(wf.orchestration_engine, 'langgraph.js');
  assert.equal(wf.intent, 'risk_analysis');
  assert.equal(riskInvoked, true);
  assert.equal(cmpInvoked, false);
  assert.equal(wf.evidence_verified, true);
});

await test('audit regression: total_income and total_expenses stay separate from revenue and operating_expenses', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const lines = [
    'Standalone Statement of Profit and Loss (in INR crore)',
    'Particulars | FY2025 | FY2024',
    'Revenue from operations | 1,36,592 | 1,28,933',
    'Total income | 1,41,374 | 1,36,350',
    'Total expenses | 1,05,712 | 1,00,120',
    'Profit after tax | 25,568 | 27,234',
  ];
  lines.forEach((line, i) => page.drawText(line, { x: 40, y: 740 - i * 24, size: 11, font }));
  const parsed = await parseDocumentBuffer(Buffer.from(await doc.save()), 'statement_sep.pdf');
  const out = await orchestrateDocument(parsed, 'audit-sep', { userId: 9991, skipLlmExtraction: true });
  const metrics = out.validated_extraction?.metrics || [];

  const opRev = metrics.find((m) => m.name === 'operating_revenue' && m.period === 'FY2025');
  const totInc = metrics.find((m) => m.name === 'total_income' && m.period === 'FY2025');
  const totExp = metrics.find((m) => m.name === 'total_expenses' && m.period === 'FY2025');
  const revWrong = metrics.find((m) => m.name === 'revenue' && m.value === 141374);
  const opexWrong = metrics.find((m) => m.name === 'operating_expenses' && m.value === 105712);

  assert.equal(opRev?.value, 136592);
  assert.equal(totInc?.value, 141374);
  assert.equal(totExp?.value, 105712);
  assert.equal(revWrong, undefined, 'Total income must NOT be mapped to revenue');
  assert.equal(opexWrong, undefined, 'Total expenses must NOT be mapped to operating_expenses');
  assert.equal(metrics.filter((m) => m.name === 'net_profit').length, 0, 'Duplicate net_profit clones must not be emitted');
});

await test('audit regression: parenthetical footnote markers, zero-padded indices, and negative revenue are blocked', () => {
  const base = { currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', source: 'ar.pdf', page: 15, validation_status: 'validated', source_text: 'table row' };
  assert.equal(isVerifiedFinancialMetric({ ...base, name: 'free_cash_flow', value: -3, original_value: '(3)' }), false);
  assert.equal(isVerifiedFinancialMetric({ ...base, name: 'eps', value: -1, original_value: '(1)', unit: 'per share', currency: 'INR' }), false);
  assert.equal(isVerifiedFinancialMetric({ ...base, name: 'debt_to_equity_ratio', value: -3, original_value: '(3)', unit: 'ratio', currency: '' }), false);
  assert.equal(isVerifiedFinancialMetric({ ...base, name: 'shareholders_equity', value: -1, original_value: '(1)' }), false);
  assert.equal(isVerifiedFinancialMetric({ ...base, name: 'revenue', value: 7, original_value: '07' }), false);
  assert.equal(isVerifiedFinancialMetric({ ...base, name: 'revenue', value: 8, original_value: '08' }), false);
  assert.equal(isVerifiedFinancialMetric({ ...base, name: 'revenue', value: -2994, original_value: '(2,994)' }), false);
  // Legitimate negative cash flow and decimal revenue must still pass
  assert.equal(isVerifiedFinancialMetric({ ...base, name: 'investing_cash_flow', value: -1943, original_value: '(1,943)' }), true);
  assert.equal(isVerifiedFinancialMetric({ ...base, name: 'revenue', value: 1250.75, original_value: '1,250.75' }), true);

  // Negative revenue must NOT compute Asset Turnover = 0x
  const analysis = runFinancialAnalysisAgent({
    metrics: [
      { name: 'revenue', value: -2994, original_value: '(2,994)', currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'standalone', validation_status: 'validated', source: 'ar.pdf', page: 203 },
      { name: 'total_assets', value: 124936, original_value: '1,24,936', currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'standalone', validation_status: 'validated', source: 'ar.pdf', page: 195 },
    ],
  });
  assert.equal(analysis.ratios.some((r) => r.name === 'asset_turnover'), false, 'Negative revenue must not produce asset_turnover');
  assert.ok(analysis.not_calculated.some((n) => n.metric_name === 'asset_turnover' && /negative revenue/i.test(n.reason)));
});

await test('audit regression: page-heading scope overrides footnote mention of opposing scope', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([612, 792]);
  [
    'Standalone Financial Statements',
    'Statement of Profit and Loss (in INR crore)',
    'Particulars | FY2025 | FY2024',
    'Revenue from operations | 1,36,592 | 1,28,933',
    'Profit after tax | 25,568 | 27,234',
    'Note: See also consolidated financial statements for subsidiary disclosures.',
  ].forEach((line, i) => p1.drawText(line, { x: 40, y: 740 - i * 24, size: 11, font }));

  const parsed = await parseDocumentBuffer(Buffer.from(await doc.save()), 'scope_heading.pdf');
  assert.equal(parsed.pages[0].reporting_scope, 'standalone', 'Heading "Standalone" must override footnote mention of "consolidated"');
  const out = await orchestrateDocument(parsed, 'audit-scope', { userId: 9992, skipLlmExtraction: true });
  const rev = out.validated_extraction.metrics.find((m) => m.name === 'operating_revenue' && m.period === 'FY2025');
  assert.equal(rev?.reporting_scope, 'standalone');
});

await test('audit regression: canonical periods collapse, latest-period ROE wins, severe conflicts cap score, and PDF export keeps full references & arrows', async () => {
  const doc = {
    filename: 'audit_export.pdf',
    file_type: 'PDF',
    pages: [
      { page: 1, text: 'Consolidated Statement (INR crore)\nRevenue from operations: FY 2025 1,62,990 crore, March 31, 2024 1,53,670 crore', reporting_scope: 'consolidated', section_type: 'profit_and_loss', detected_periods: ['FY 2025', 'March 31, 2024'] },
    ],
    sheets: [],
    tables: [],
    document_metadata: { company_name: 'Test Corp', reporting_scope: 'consolidated', currency: 'INR' },
  };
  const out = await orchestrateDocument(doc, 'audit-canon', { userId: 9994, skipLlmExtraction: true });
  const revs = out.validated_extraction.metrics.filter((m) => m.name === 'operating_revenue');
  assert.ok(revs.some((m) => m.period === 'FY2025'), 'FY 2025 must canonicalize to FY2025');

  // Latest-period ROE selected in analyst explanations & synthesis
  const exec = {
    execution_id: 'exec-export',
    filename: 'audit_export.pdf',
    document_metadata: { company_name: 'Test Corp' },
    validated_extraction: {
      metrics: Array.from({ length: 85 }, (_, i) => ({
        name: i === 0 ? 'operating_revenue' : i === 1 ? 'profit_after_tax' : `metric_${i}`,
        value: 1000 + i,
        original_value: String(1000 + i),
        currency: 'INR',
        unit: 'crore',
        period: 'FY2025',
        reporting_scope: 'consolidated',
        page: i + 1,
        source: 'audit_export.pdf',
        source_text: `row ${i}`,
        validation_status: 'validated',
        extraction_confidence: 0.95,
      })),
    },
    financial_analysis: {
      ratios: [
        { name: 'return_on_equity', label: 'Return On Equity', value: 32.32, unit: '%', period: 'FY2024', reporting_scope: 'consolidated', formula: 'pat / eq * 100', calculation_status: 'CALCULATED' },
        { name: 'return_on_equity', label: 'Return On Equity', value: 30.59, unit: '%', period: 'FY2025', reporting_scope: 'consolidated', formula: 'pat / eq * 100', calculation_status: 'CALCULATED' },
      ],
      growth_metrics: [
        { metric: 'operating_revenue', previous_period: 'FY2024', current_period: 'FY2025', percentage_change: 5.94, reporting_scope: 'consolidated' },
      ],
    },
    evaluation: { overall_score: 55, verdict: 'Material conflicts detected — analyst review required', category_scores: { validation_quality: 0 } },
  };
  const report = buildReportDocument(exec, { agent: 'complete' });
  assert.equal(report.source_references.length, 85, 'Source References must NOT silently truncate at 60');
  const expl = buildAllAnalystExplanations(exec);
  assert.ok(expl.ratios.sections.A.text.includes('30.59%'), 'Must pick FY2025 ROE (30.59%) instead of FY2024 (32.32%)');
  const pdfBuf = await renderPdf(exec, 'complete');
  assert.ok(pdfBuf.length > 1000, 'PDF must render cleanly');

  // Verify material weakness boilerplate fix for clipped ICFR sentence
  const mw = classifyMaterialWeaknessContext(
    "deficiency or material weakness in the Company s internal",
    'material weakness',
    'Internal Financial Controls',
    "assessing whether there is a deficiency or material weakness in the Company s internal financial controls over financial reporting and evaluating the design and operating effectiveness",
  );
  assert.equal(mw.is_alert, false, 'Clipped ICFR boilerplate must be suppressed');
});

await test('audit regression: evaluation score caps honestly when severe unresolved conflicts exist', async () => {
  const manyReviewItems = Array.from({ length: 30 }, (_, i) => ({
    name: 'revenue',
    value: i + 1,
    original_value: String(i + 1),
    period: 'FY2025',
    reporting_scope: 'consolidated',
    reason: `Conflicting value #${i}`,
  }));
  const mockAccepted = Array.from({ length: 17 }, (_, i) => ({
    name: ['revenue', 'operating_revenue', 'operating_expenses', 'ebitda', 'ebit', 'profit_before_tax', 'profit_after_tax', 'total_assets', 'total_liabilities', 'shareholders_equity', 'current_assets', 'current_liabilities', 'operating_cash_flow', 'investing_cash_flow', 'financing_cash_flow', 'total_debt', 'cash_and_cash_equivalents'][i],
    value: 1000,
    reporting_scope: 'consolidated',
    source_text: 'row',
    page: 1,
  }));
  const capped = runEvaluation(
    { failed_sections: [] },
    { validated_metrics: mockAccepted, rejected_metrics: [], review_required_metrics: manyReviewItems },
    { findings: [] },
  );
  assert.ok(capped.overall_score <= 59, `Expected capped score <= 59 with 30 conflicts, got ${capped.overall_score}`);
  assert.equal(capped.verdict, 'Material conflicts detected — analyst review required');
  assert.ok(capped.deductions.some((d) => d.category === 'validation_quality'));

  // Verify primary financial statement tables are prioritized before non-financial tables
  const chunks = buildSemanticChunks({
    filename: 'big.pdf',
    pages: [],
    sheets: [],
    tables: [
      { table_id: 't_hr', title: 'Employee Headcount', page: 10, rows: [['Role', 'Count'], ['Dev', '100']], headers: ['Role', 'Count'], row_headings: ['Role'] },
      { table_id: 't_bs', title: 'Consolidated Balance Sheet', page: 274, rows: [['Particulars', 'FY2025'], ['Total assets', '1,48,903']], headers: ['Particulars', 'FY2025'], row_headings: ['Total assets'], detected_periods: ['FY2025', 'FY2024'] },
    ],
    document_metadata: {},
  }, 'doc-prio');
  const firstTblChunk = chunks.find((c) => c.is_table);
  assert.equal(firstTblChunk?.table_id, 't_bs', 'Primary financial statement table must be indexed ahead of non-financial table');
});

await test('audit regression: buildCsv formats evidence cleanly without [object Object] and preserves audit columns', async () => {
  const csv = buildCsv({
    execution_id: 'exec-csv-1',
    filename: 'audit_sample.pdf',
    validated_extraction: {
      metrics: [
        {
          name: 'eps',
          value: 64.125,
          original_value: '64.125',
          currency: 'INR',
          unit: 'per share',
          period: 'FY2025',
          reporting_scope: 'consolidated',
          page: 1,
          table_title: 'Consolidated Statement of Profit and Loss',
          row_heading: 'Basic EPS',
          column_heading: 'FY2025',
          validation_status: 'validated',
          evidence: {
            document: 'audit_sample.pdf',
            document_id: 'exec-csv-1',
            page: 1,
            table: 'Consolidated Statement of Profit and Loss',
            row: 'Basic EPS',
            column: 'FY2025',
            original_value: '64.125',
          },
        },
        {
          name: 'investing_cash_flow',
          value: -1943,
          original_value: '(1,943)',
          currency: 'INR',
          unit: 'crore',
          period: 'FY2025',
          reporting_scope: 'consolidated',
          page: 2,
          table_title: 'Cash Flow Statement',
          row_heading: 'Net cash used in investing activities',
          column_heading: 'FY2025',
          validation_status: 'normalized',
          evidence: {
            document: 'audit_sample.pdf',
            document_id: 'exec-csv-1',
            page: 2,
            table: 'Cash Flow Statement',
            row: 'Net cash used in investing activities',
            column: 'FY2025',
            original_value: '(1,943)',
          },
        },
      ],
    },
  });
  assert.ok(!csv.includes('[object Object]'), 'CSV must never serialize evidence object as [object Object]');
  assert.ok(csv.includes('original_value'), 'CSV must include original_value column');
  assert.ok(csv.includes('verification_status'), 'CSV must include verification_status column');
  assert.ok(csv.includes('table,row,column,evidence'), 'CSV must include table, row, column, evidence columns');
  assert.ok(csv.includes('64.125'), 'CSV must preserve 3 decimal places for EPS');
  assert.ok(csv.includes('"(1,943)"'), 'CSV must preserve original negative parentheses token');
  assert.ok(csv.includes('Consolidated Statement of Profit and Loss'), 'CSV must preserve table title');
  assert.ok(csv.includes('Basic EPS'), 'CSV must preserve row heading');
});

await test('audit regression: 2-decimal EPS is kept and skipped footnote marker preserves FY2024 column slot', async () => {
  const sampleText = [
    'Apex Industrial Systems Limited',
    'Consolidated Statement of Profit and Loss (in INR crore)',
    'For the year ended March 31, 2025',
    'Particulars | FY2025 | FY2024',
    'Revenue from operations | 1,62,990.75 | 1,53,670.25',
    'Basic EPS (INR per share) | 64.125 | 62.75',
    'Free cash flow | (3) | 34,549',
  ].join('\n');
  const out = await orchestrateDocument({
    filename: 'slot_test.pdf',
    file_type: 'pdf',
    document_type: 'pdf',
    content: sampleText,
    pages: [{ page: 1, text: sampleText, reporting_scope: 'consolidated', section_heading: 'Consolidated Statement of Profit and Loss' }],
    sheets: [],
    tables: [],
    table_count: 0,
    document_metadata: { company_name: 'Apex Industrial Systems Limited', reporting_scope: 'consolidated' },
    warnings: [],
  }, 'doc-slot-1', { userId: 9996 });
  const metrics = out.extraction?.metrics || [];
  const eps25 = metrics.find((m) => m.name === 'eps' && m.period === 'FY2025');
  const eps24 = metrics.find((m) => m.name === 'eps' && m.period === 'FY2024');
  const fcf25 = metrics.find((m) => m.name === 'free_cash_flow' && m.period === 'FY2025');
  const fcf24 = metrics.find((m) => m.name === 'free_cash_flow' && m.period === 'FY2024');
  assert.equal(eps25?.value, 64.125, 'FY2025 EPS must preserve 3 decimals');
  assert.equal(eps24?.value, 62.75, 'FY2024 2-decimal EPS (62.75) must NOT be dropped as Ind-AS note number');
  assert.notEqual(eps25?.column, '31,', 'Column header must NOT be a date fragment like "31,"');
  assert.equal(fcf25, undefined, 'Footnote marker (3) in FY2025 must NOT be extracted or filled with FY2024 value');
  assert.equal(fcf24?.value, 34549, 'FY2024 Free cash flow (34,549) must stay in FY2024 column slot');
});

console.log(`\nALL ${passed} REGRESSION TESTS PASSED`);


