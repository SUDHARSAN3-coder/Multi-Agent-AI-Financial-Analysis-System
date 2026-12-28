import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  parseDocumentBuffer,
  orchestrateDocument,
  deriveTotalLiabilities,
  computeCandidateAuthority,
  compareCandidateAuthority,
  extractPeriods,
} from '../server/documentProcessor.js';
import {
  runNormalizationAgent,
  runFinancialAnalysisAgent,
} from '../server/intelligenceEngine.js';
import { canonicalizeMetricName } from '../server/comparison.js';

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

async function runPipeline(pages, filename, execId) {
  const buf = await buildPdf(pages);
  const parsed = await parseDocumentBuffer(buf, filename);
  const out = await orchestrateDocument(parsed, execId, { userId: 9901, skipLlmExtraction: true });
  return { parsed, out };
}

function findMetrics(metrics, name, predicate = () => true) {
  return (metrics || []).filter((m) => m.name === name && predicate(m));
}

function isPeriod(m, target) {
  return String(m.period || '').replace(/\s+/g, '') === target.replace(/\s+/g, '')
    || String(m.canonical_period_id || '') === target;
}

// =========================================================================
// P0 FOUNDATION TESTS
// =========================================================================

test('P0-1: METRIC_PATTERNS keeps distinct financial concepts separated', async () => {
  const pages = [[
    'Apex Holdings Ltd.',
    'Consolidated Statement of Profit and Loss',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Revenue from operations | 12,500 | 11,200',
    'Operating profit | 3,100 | 2,750',
    'Profit before exceptional items and tax | 3,050 | 2,700',
    'Profit before tax | 2,950 | 2,680',
    'Profit after tax | 2,200 | 1,980',
    'Long-term borrowings | 1,400 | 1,500',
    'Short-term borrowings | 350 | 400',
    'Total debt | 1,750 | 1,900',
    'Cash and cash equivalents | 920 | 780',
    'Cash and bank balances | 1,240 | 1,050',
    'Cash generated from operations | 3,300 | 2,900',
    'Net cash generated from operating activities | 2,850 | 2,480',
    'Cash and cash equivalents at the end of the year | 920 | 780',
  ]];

  const { out } = await runPipeline(pages, 'apex_splits.pdf', 'p0-splits');
  const metrics = out.extraction.metrics;

  const getVal = (name) => findMetrics(metrics, name, (m) => isPeriod(m, 'FY2025'))[0]?.value;

  assert.equal(getVal('operating_revenue'), 12500);
  assert.equal(getVal('operating_profit'), 3100);
  assert.equal(getVal('profit_before_exceptional_items'), 3050);
  assert.equal(getVal('profit_before_tax'), 2950);
  assert.equal(getVal('long_term_borrowings'), 1400);
  assert.equal(getVal('short_term_borrowings'), 350);
  assert.equal(getVal('total_debt'), 1750);
  assert.equal(getVal('cash_and_cash_equivalents'), 920);
  assert.equal(getVal('cash_and_bank_balances'), 1240);
  assert.equal(getVal('cash_generated_from_operations'), 3300);
  assert.equal(getVal('operating_cash_flow'), 2850);
  assert.equal(getVal('closing_cash_balance'), 920);

  // Confirm operating_profit did not silently overwrite ebit and cash_generated_from_operations did not overwrite operating_cash_flow
  assert.equal(findMetrics(metrics, 'ebit', (m) => isPeriod(m, 'FY2025')).length, 0);
  assert.notEqual(getVal('cash_generated_from_operations'), getVal('operating_cash_flow'));
});

test('P0-2: Non-current and Other current lines never collide with current_assets / current_liabilities', async () => {
  const pages = [[
    'Meridian Industrial Corp.',
    'Consolidated Balance Sheet',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Non-current assets | 8,400 | 7,900',
    'Other current assets | 620 | 540',
    'Total current assets | 4,500 | 4,100',
    'Total assets | 12,900 | 12,000',
    'Non-current liabilities | 1,900 | 2,100',
    'Other current liabilities | 410 | 380',
    'Total current liabilities | 2,200 | 1,950',
  ]];

  const { out } = await runPipeline(pages, 'meridian_bs.pdf', 'p0-bs-sep');
  const metrics = out.extraction.metrics;

  assert.equal(findMetrics(metrics, 'non_current_assets', (m) => isPeriod(m, 'FY2025'))[0]?.value, 8400);
  assert.equal(findMetrics(metrics, 'current_assets', (m) => isPeriod(m, 'FY2025'))[0]?.value, 4500);
  assert.equal(findMetrics(metrics, 'non_current_liabilities', (m) => isPeriod(m, 'FY2025'))[0]?.value, 1900);
  assert.equal(findMetrics(metrics, 'current_liabilities', (m) => isPeriod(m, 'FY2025'))[0]?.value, 2200);
  // Ensure Other current / Non-current never polluted current_assets / current_liabilities
  assert.equal(findMetrics(metrics, 'current_assets', (m) => isPeriod(m, 'FY2025')).every((m) => m.value === 4500), true);
  assert.equal(findMetrics(metrics, 'current_liabilities', (m) => isPeriod(m, 'FY2025')).every((m) => m.value === 2200), true);
});

test('P0-3: cost_of_sales, deferred_revenue, unbilled_revenue, other_operating_revenue stay separate from revenue', async () => {
  const pages = [[
    'Northwind Systems Ltd.',
    'Consolidated Statement of Profit and Loss',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Revenue from operations | 9,800 | 8,900',
    'Other operating revenue | 180 | 150',
    'Cost of sales | 5,400 | 4,950',
    'Deferred revenue | 640 | 590',
    'Unbilled revenue | 720 | 680',
  ]];

  const { out } = await runPipeline(pages, 'northwind_rev.pdf', 'p0-rev-sep');
  const metrics = out.extraction.metrics;

  assert.equal(findMetrics(metrics, 'operating_revenue', (m) => isPeriod(m, 'FY2025'))[0]?.value, 9800);
  assert.equal(findMetrics(metrics, 'other_operating_revenue', (m) => isPeriod(m, 'FY2025'))[0]?.value, 180);
  assert.equal(findMetrics(metrics, 'cost_of_sales', (m) => isPeriod(m, 'FY2025'))[0]?.value, 5400);
  assert.equal(findMetrics(metrics, 'deferred_revenue', (m) => isPeriod(m, 'FY2025'))[0]?.value, 640);
  assert.equal(findMetrics(metrics, 'unbilled_revenue', (m) => isPeriod(m, 'FY2025'))[0]?.value, 720);
  // None of those sub-lines leaked into revenue
  const revVals = findMetrics(metrics, 'revenue', (m) => isPeriod(m, 'FY2025')).map((m) => m.value);
  assert.equal(revVals.every((v) => v !== 180 && v !== 5400 && v !== 640 && v !== 720), true);
});

test('P0-4: scope resets across boundary sections and footnote cross-refs never mutate activeScope', async () => {
  const pages = [
    [
      'Consolidated Statement of Profit and Loss',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Revenue from operations | 10,000 | 9,200',
      'See Note 12 for standalone financial statements reconciliation details.',
      'Profit after tax | 2,100 | 1,900',
    ],
    [
      'Notes to the Financial Statements',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Total equity | 4,500 | 4,100',
    ],
  ];

  const { out } = await runPipeline(pages, 'scope_boundary.pdf', 'p0-scope-boundary');
  const metrics = out.extraction.metrics;

  const pat = findMetrics(metrics, 'profit_after_tax', (m) => isPeriod(m, 'FY2025'))[0];
  assert.equal(pat?.reporting_scope, 'consolidated', 'Footnote cross-ref must not flip activeScope from consolidated to standalone');

  const noteEq = findMetrics(metrics, 'shareholders_equity', (m) => m.page === 2 && isPeriod(m, 'FY2025'))[0];
  assert.equal(noteEq?.reporting_scope, 'unknown', 'Notes section must not inherit sticky consolidated scope from preceding P&L');
});

test('P0-5: authority-ranked dedup prefers primary audited statement even when lower-authority page appears first', async () => {
  const pages = [
    [
      'Notes to the Financial Statements',
      'Consolidated financial information (supplementary note)',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Revenue from operations | 15,000 | 14,000',
    ],
    [
      'Consolidated Statement of Profit and Loss',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Revenue from operations | 15,420 | 14,110',
    ],
  ];

  const { out } = await runPipeline(pages, 'authority_rank.pdf', 'p0-authority');
  const ext = out.extraction;
  const winners = findMetrics(ext.metrics, 'operating_revenue', (m) => isPeriod(m, 'FY2025'));

  assert.equal(winners.length, 1);
  assert.equal(winners[0].value, 15420, 'Primary statement value should beat earlier Notes value');
  assert.equal(winners[0].page, 2);
  assert.ok(Array.isArray(ext.superseded_candidates) && ext.superseded_candidates.length >= 1, 'Superseded candidate should be recorded');
  assert.ok(
    ext.superseded_candidates.some((c) => c.value === 15000 && c.page === 1),
    'Lower-authority candidate should be retained in superseded_candidates'
  );

  // Also confirm helper comparison ordering
  const lowAuth = { name: 'operating_revenue', statement_type: 'notes_to_accounts', reporting_scope: 'consolidated', scope_source: 'statement_header', extraction_confidence: 0.9, validation_status: 'validated' };
  const highAuth = { name: 'operating_revenue', statement_type: 'profit_and_loss', reporting_scope: 'consolidated', scope_source: 'statement_header', extraction_confidence: 0.9, validation_status: 'validated' };
  assert.ok(computeCandidateAuthority(highAuth).totalScore > computeCandidateAuthority(lowAuth).totalScore);
  assert.ok(compareCandidateAuthority(highAuth, lowAuth) < 0, 'Higher-authority candidate should sort first');
});

test('P0-6: equal-authority conflicts flag BOTH records in extraction, normalization, and block silent calculations', async () => {
  const pages = [
    [
      'Consolidated Statement of Profit and Loss',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Revenue from operations | 20,000 | 18,000',
      'Profit after tax | 3,200 | 2,900',
    ],
    [
      'Consolidated Statement of Profit and Loss',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Revenue from operations | 20,900 | 18,000',
    ],
  ];

  const { out } = await runPipeline(pages, 'equal_conflict.pdf', 'p0-conflict');
  const rev25 = findMetrics(out.extraction.metrics, 'operating_revenue', (m) => isPeriod(m, 'FY2025'));
  assert.equal(rev25.length, 1);
  assert.equal(rev25[0].has_duplicate_conflict, true);
  assert.equal(rev25[0].validation_status, 'review_required');
  assert.ok(Array.isArray(rev25[0].conflicting_values) && rev25[0].conflicting_values.length >= 2);

  // Conflicted revenue must NOT be used to compute net profit margin silently
  const calcs = out.validation.validated_extraction.calculations || [];
  const npm25 = calcs.find((c) => (c.name || c.ratio_name) === 'net_profit_margin' && isPeriod(c, 'FY2025'));
  assert.equal(npm25, undefined, 'Conflicted metric must not feed computeCalculations ratios');

  // runNormalizationAgent must flag BOTH colliding records in the same bucket
  const synthetic = {
    metrics: [
      {
        name: 'operating_revenue',
        original_label: 'Revenue from operations',
        original_value: '20,000',
        value: 20000,
        normalized_value: 20000,
        currency: 'INR',
        unit: 'crore',
        period: 'FY2025',
        canonical_period_id: 'FY2025',
        reporting_scope: 'consolidated',
        scope_source: 'statement_header',
        statement_type: 'profit_and_loss',
        page: 1,
        validation_status: 'validated',
        verification_status: 'VERIFIED',
        extraction_confidence: 0.95,
        source: 'equal_conflict.pdf',
        source_text: 'Revenue from operations 20,000',
      },
      {
        name: 'operating_revenue',
        original_label: 'Revenue from operations',
        original_value: '20,900',
        value: 20900,
        normalized_value: 20900,
        currency: 'INR',
        unit: 'crore',
        period: 'FY2025',
        canonical_period_id: 'FY2025',
        reporting_scope: 'consolidated',
        scope_source: 'statement_header',
        statement_type: 'profit_and_loss',
        page: 2,
        validation_status: 'validated',
        verification_status: 'VERIFIED',
        extraction_confidence: 0.95,
        source: 'equal_conflict.pdf',
        source_text: 'Revenue from operations 20,900',
      },
      {
        name: 'profit_after_tax',
        original_label: 'Profit after tax',
        original_value: '3,200',
        value: 3200,
        normalized_value: 3200,
        currency: 'INR',
        unit: 'crore',
        period: 'FY2025',
        canonical_period_id: 'FY2025',
        reporting_scope: 'consolidated',
        scope_source: 'statement_header',
        statement_type: 'profit_and_loss',
        page: 1,
        validation_status: 'validated',
        verification_status: 'VERIFIED',
        extraction_confidence: 0.95,
        source: 'equal_conflict.pdf',
        source_text: 'Profit after tax 3,200',
      },
    ],
  };

  const norm = runNormalizationAgent(synthetic);
  const normRev = norm.normalized_metrics.filter((m) => m.name === 'operating_revenue');
  assert.equal(normRev.length, 2);
  assert.equal(normRev.every((m) => m.has_duplicate_conflict === true), true, 'Both colliding records must be flagged');
  assert.equal(normRev.every((m) => m.verification_status === 'NEEDS_REVIEW'), true);
  assert.equal(normRev.every((m) => m.validation_status === 'needs_review'), true);

  // runFinancialAnalysisAgent must not compute net profit margin from conflicted revenue
  const fa = runFinancialAnalysisAgent(norm);
  const faNpm = (fa.ratios || []).find((r) => (r.name || r.ratio_name || r.metric) === 'net_profit_margin' && isPeriod(r, 'FY2025'));
  assert.equal(faNpm, undefined, 'Financial analysis agent must skip conflicted numerator/denominator');
});

test('P0-7: standalone and consolidated figures remain strictly isolated across ratios', async () => {
  const pages = [
    [
      'Consolidated Statement of Profit and Loss',
      'All amounts in INR crore',
      'Particulars | FY2025',
      'Revenue from operations | 50,000',
      'Profit after tax | 10,000',
    ],
    [
      'Standalone Statement of Profit and Loss',
      'All amounts in INR crore',
      'Particulars | FY2025',
      'Revenue from operations | 30,000',
      'Profit after tax | 9,000',
    ],
  ];

  const { out } = await runPipeline(pages, 'dual_scope.pdf', 'p0-isolation');
  const metrics = out.extraction.metrics;
  const consRev = findMetrics(metrics, 'operating_revenue', (m) => m.reporting_scope === 'consolidated' && isPeriod(m, 'FY2025'));
  const stdRev = findMetrics(metrics, 'operating_revenue', (m) => m.reporting_scope === 'standalone' && isPeriod(m, 'FY2025'));
  assert.equal(consRev[0]?.value, 50000);
  assert.equal(stdRev[0]?.value, 30000);

  const ratios = out.financial_analysis?.ratios || [];
  const consNpm = ratios.find((r) => (r.id || r.name || r.ratio_name || '').toLowerCase().includes('net_profit_margin') && r.reporting_scope === 'consolidated');
  const stdNpm = ratios.find((r) => (r.id || r.name || r.ratio_name || '').toLowerCase().includes('net_profit_margin') && r.reporting_scope === 'standalone');
  if (consNpm && stdNpm) {
    assert.equal(consNpm.value, 20);
    assert.equal(stdNpm.value, 30);
  }
  const calcs = out.validation.validated_extraction.calculations || [];
  const calcCons = calcs.find((c) => (c.name || c.ratio_name) === 'profit_margin' && c.reporting_scope === 'consolidated');
  const calcStd = calcs.find((c) => (c.name || c.ratio_name) === 'profit_margin' && c.reporting_scope === 'standalone');
  if (calcCons && calcStd) {
    assert.equal(calcCons.value, 20);
    assert.equal(calcStd.value, 30);
  }
});

test('P0-8: comparison.js canonicalization keeps separated financial concepts distinct', () => {
  assert.equal(canonicalizeMetricName('net_cash_generated_by_operating_activities'), 'operating_cash_flow');
  assert.equal(canonicalizeMetricName('net_cash_generated_from_operating_activities'), 'operating_cash_flow');
  assert.equal(canonicalizeMetricName('cash_generated_from_operations'), 'cash_generated_from_operations');
  assert.notEqual(
    canonicalizeMetricName('cash_generated_from_operations'),
    canonicalizeMetricName('operating_cash_flow')
  );
  for (const key of [
    'other_operating_revenue',
    'deferred_revenue',
    'unbilled_revenue',
    'cost_of_sales',
    'profit_before_exceptional_items',
    'non_current_assets',
    'non_current_liabilities',
    'long_term_borrowings',
    'short_term_borrowings',
    'cash_and_bank_balances',
    'closing_cash_balance',
    'net_change_in_cash',
  ]) {
    assert.equal(canonicalizeMetricName(key), key, `${key} should stay distinct`);
  }
});

// =========================================================================
// ALL 9 UNIVERSAL REAL-PDF DEFECT FIXES
// =========================================================================

test('Defect-1: multi-page scope backfill from continuation/sign-off footer without bleeding across boundaries', async () => {
  const pages = [
    [
      'Balance Sheet',
      'As at March 31, 2025',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Total assets | 40,000 | 36,000',
    ],
    [
      'Balance Sheet (contd.)',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Total equity | 28,000 | 25,000',
      'Standalone financial statements',
    ],
    [
      'Notes to the Financial Statements',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Total current assets | 12,000 | 10,500',
    ],
  ];

  const { parsed, out } = await runPipeline(pages, 'backfill_scope.pdf', 'defect-1');
  const t1 = parsed.tables.find((t) => t.page === 1);
  const t2 = parsed.tables.find((t) => t.page === 2);
  const t3 = parsed.tables.find((t) => t.page === 3);

  assert.equal(t1?.scope, 'standalone', 'Page 1 table should be backfilled with standalone scope from continuation footer');
  assert.equal(t2?.scope, 'standalone');
  assert.equal(t3?.scope, 'unknown', 'Notes boundary must stop scope propagation');

  const assets = findMetrics(out.extraction.metrics, 'total_assets', (m) => isPeriod(m, 'FY2025'))[0];
  assert.equal(assets?.reporting_scope, 'standalone');
});

test('Defect-2: side-by-side multi-scope table and stacked scope banner bind each column independently', async () => {
  const pages = [[
    'Summary Financial Highlights',
    'All amounts in INR crore',
    'Particulars | Standalone | Standalone | Consolidated | Consolidated',
    'Line item | FY2025 | FY2024 | FY2025 | FY2024',
    'Revenue from operations | 11,000 | 10,000 | 18,500 | 16,900',
    'Profit after tax | 2,400 | 2,100 | 3,800 | 3,400',
  ]];

  const { parsed, out } = await runPipeline(pages, 'side_by_side.pdf', 'defect-2');
  assert.equal(parsed.tables[0]?.scope, 'mixed');
  const metrics = out.extraction.metrics;

  assert.equal(findMetrics(metrics, 'operating_revenue', (m) => m.reporting_scope === 'standalone' && isPeriod(m, 'FY2025'))[0]?.value, 11000);
  assert.equal(findMetrics(metrics, 'operating_revenue', (m) => m.reporting_scope === 'standalone' && isPeriod(m, 'FY2024'))[0]?.value, 10000);
  assert.equal(findMetrics(metrics, 'operating_revenue', (m) => m.reporting_scope === 'consolidated' && isPeriod(m, 'FY2025'))[0]?.value, 18500);
  assert.equal(findMetrics(metrics, 'operating_revenue', (m) => m.reporting_scope === 'consolidated' && isPeriod(m, 'FY2024'))[0]?.value, 16900);

  assert.equal(findMetrics(metrics, 'profit_after_tax', (m) => m.reporting_scope === 'standalone' && isPeriod(m, 'FY2025'))[0]?.value, 2400);
  assert.equal(findMetrics(metrics, 'profit_after_tax', (m) => m.reporting_scope === 'consolidated' && isPeriod(m, 'FY2025'))[0]?.value, 3800);
});

test('Defect-3: Net cash generated by operating activities maps to operating_cash_flow separate from cash_generated_from_operations', async () => {
  const pages = [[
    'Consolidated Statement of Cash Flows',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Cash generated from operations | 4,600 | 4,100',
    'Net cash generated by operating activities | 3,950 | 3,520',
  ]];

  const { out } = await runPipeline(pages, 'cf_by_phrase.pdf', 'defect-3');
  const metrics = out.extraction.metrics;

  assert.equal(findMetrics(metrics, 'cash_generated_from_operations', (m) => isPeriod(m, 'FY2025'))[0]?.value, 4600);
  assert.equal(findMetrics(metrics, 'operating_cash_flow', (m) => isPeriod(m, 'FY2025'))[0]?.value, 3950);
  assert.equal(findMetrics(metrics, 'operating_cash_flow', (m) => isPeriod(m, 'FY2024'))[0]?.value, 3520);
});

test('Defect-4: section_type distinguishes table_of_contents, balance_sheet contd, and cash_flow_statement contd', async () => {
  const pages = [
    [
      'Contents',
      'Independent Auditor Report .......... 12',
      'Balance Sheet .......... 25',
      'Statement of Profit and Loss .......... 28',
      'Statement of Cash Flows .......... 30',
    ],
    [
      'Consolidated Balance Sheet',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Total assets | 55,000 | 50,000',
    ],
    [
      'Consolidated Balance Sheet (contd.)',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Current liabilities | 8,000 | 7,400',
    ],
    [
      'Consolidated Statement of Cash Flows',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Cash generated from operations | 9,500 | 8,800',
    ],
    [
      'Cash Flow Statement (contd.)',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Net cash generated by operating activities | 8,100 | 7,500',
    ],
  ];

  const { parsed } = await runPipeline(pages, 'section_types.pdf', 'defect-4');
  assert.equal(parsed.pages[0]?.section_type, 'table_of_contents');
  assert.equal(parsed.pages[1]?.section_type, 'balance_sheet');
  assert.equal(parsed.pages[2]?.section_type, 'balance_sheet');
  assert.equal(parsed.pages[3]?.section_type, 'cash_flow_statement');
  assert.equal(parsed.pages[4]?.section_type, 'cash_flow_statement');
});

test('Defect-5: dotted Ind-AS/IFRS note refs stripped even when trailing values are < 100 while preserving 2-decimal EPS', async () => {
  const pages = [[
    'Consolidated Statement of Profit and Loss',
    'All amounts in INR crore',
    'Particulars | Note | FY2025 | FY2024',
    'Cash and cash equivalents | 2.9 | 45 | 44',
    'Revenue from operations | 2.18 | 12,300 | 11,400',
    'Basic EPS (INR per share) | 2.2.2 | 62.75 | 58.10',
  ]];

  const { out } = await runPipeline(pages, 'dotted_notes.pdf', 'defect-5');
  const metrics = out.extraction.metrics;

  const cash25 = findMetrics(metrics, 'cash_and_cash_equivalents', (m) => isPeriod(m, 'FY2025'))[0];
  const cash24 = findMetrics(metrics, 'cash_and_cash_equivalents', (m) => isPeriod(m, 'FY2024'))[0];
  assert.equal(cash25?.value, 45, 'Must not pick dotted note ref 2.9');
  assert.equal(cash24?.value, 44);

  const rev25 = findMetrics(metrics, 'operating_revenue', (m) => isPeriod(m, 'FY2025'))[0];
  assert.equal(rev25?.value, 12300, 'Must not pick dotted note ref 2.18');

  const eps25 = findMetrics(metrics, 'eps', (m) => isPeriod(m, 'FY2025'))[0];
  const eps24 = findMetrics(metrics, 'eps', (m) => isPeriod(m, 'FY2024'))[0];
  assert.equal(eps25?.value, 62.75, '2-decimal EPS must be preserved');
  assert.equal(eps24?.value, 58.10);
});

test('Defect-6: table-of-contents page numbers and dot-leader rows are excluded and logged in rejected_candidates', async () => {
  const pages = [
    [
      'Table of Contents',
      '2.18 Revenue from operations .......... 268',
      '2.19 Total assets .......... 274',
      'Balance Sheet .......... 194',
      'Statement of Profit and Loss .......... 196',
    ],
    [
      'Consolidated Statement of Profit and Loss',
      'All amounts in INR crore',
      'Particulars | FY2025',
      'Revenue from operations | 14,500',
    ],
  ];

  const { out } = await runPipeline(pages, 'toc_exclusion.pdf', 'defect-6');
  const ext = out.extraction;
  const revVals = findMetrics(ext.metrics, 'operating_revenue').map((m) => m.value);

  assert.deepEqual(revVals, [14500]);
  assert.equal(revVals.includes(268), false);
  assert.ok(Array.isArray(ext.rejected_candidates) && ext.rejected_candidates.length >= 1, 'TOC page row should be logged in rejected_candidates');
});

test('Defect-7: generic revenue exclusions block post-sales client support, top-N customer %, and % of revenue rows', async () => {
  const pages = [[
    'Consolidated Statement of Profit and Loss',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Revenue from operations | 25,000 | 22,500',
    'Post-sales client support | 1,200 | 1,100',
    'Revenue from top five customers | 13.2% | 12.8%',
    '% of revenue | 4.8% | 4.5%',
  ]];

  const { out } = await runPipeline(pages, 'rev_exclusions.pdf', 'defect-7');
  const metrics = out.extraction.metrics;

  const allRev = [...findMetrics(metrics, 'revenue'), ...findMetrics(metrics, 'operating_revenue')];
  assert.equal(allRev.every((m) => m.value !== 1200 && m.value !== 13.2 && m.value !== 4.8), true);
  assert.equal(findMetrics(metrics, 'operating_revenue', (m) => isPeriod(m, 'FY2025'))[0]?.value, 25000);
});

test('Defect-8: Other non-current lines excluded and net increase/decrease & FX cash lines separated from cash_and_cash_equivalents', async () => {
  const pages = [[
    'Consolidated Balance Sheet',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Non-current assets | 18,000 | 16,500',
    'Other non-current assets | 950 | 820',
    'Non-current liabilities | 4,200 | 4,000',
    'Other non-current liabilities | 510 | 460',
    'Cash and cash equivalents | 3,400 | 2,900',
    'Net increase / (decrease) in cash and cash equivalents | 520 | (180)',
    'Effect of exchange rate changes on cash and cash equivalents | (20) | 15',
  ]];

  const { out } = await runPipeline(pages, 'noncurrent_cash.pdf', 'defect-8');
  const metrics = out.extraction.metrics;

  assert.equal(findMetrics(metrics, 'non_current_assets', (m) => isPeriod(m, 'FY2025'))[0]?.value, 18000);
  assert.equal(findMetrics(metrics, 'non_current_liabilities', (m) => isPeriod(m, 'FY2025'))[0]?.value, 4200);
  assert.equal(findMetrics(metrics, 'cash_and_cash_equivalents', (m) => isPeriod(m, 'FY2025'))[0]?.value, 3400);
  assert.equal(findMetrics(metrics, 'net_change_in_cash', (m) => isPeriod(m, 'FY2025'))[0]?.value, 520);
  assert.equal(findMetrics(metrics, 'net_change_in_cash', (m) => isPeriod(m, 'FY2024'))[0]?.value, -180);

  // Confirm FX and net change lines never polluted cash_and_cash_equivalents
  const cashVals = findMetrics(metrics, 'cash_and_cash_equivalents').map((m) => m.value);
  assert.equal(cashVals.every((v) => v !== 520 && v !== -180 && v !== -20 && v !== 15), true);
});

test('Defect-9: deriveTotalLiabilities emits derived total_liabilities only on matching non-conflicting components and passes validation', async () => {
  const pages = [[
    'Consolidated Balance Sheet',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Non-current liabilities | 6,400 | 5,900',
    'Total current liabilities | 3,600 | 3,100',
    'Total assets | 30,000 | 27,000',
    'Total equity | 20,000 | 18,000',
  ]];

  const { out } = await runPipeline(pages, 'derived_liab.pdf', 'defect-9');
  const liab25 = findMetrics(out.extraction.metrics, 'total_liabilities', (m) => isPeriod(m, 'FY2025'))[0];

  assert.ok(liab25, 'total_liabilities should be derived when both non-current and current liabilities exist');
  assert.equal(liab25.derived, true);
  assert.equal(liab25.value, 10000);
  assert.ok(String(liab25.derivation_formula || '').includes('non_current_liabilities'));
  assert.ok(Array.isArray(liab25.source_components) && liab25.source_components.length === 2);

  // Validation must mark derived balance sheet metric as validated/VERIFIED without requiring verbatim page token
  const validatedLiab = findMetrics(out.validation.validated_metrics, 'total_liabilities', (m) => isPeriod(m, 'FY2025'))[0];
  assert.equal(validatedLiab?.validation_status, 'validated');
  assert.equal(validatedLiab?.verification_status, 'VERIFIED');

  // Guard: mismatched scope / period / unit or conflict must block derivation
  const mismatched = deriveTotalLiabilities([
    { name: 'non_current_liabilities', value: 500, period: 'FY2025', reporting_scope: 'consolidated', currency: 'INR', unit: 'crore' },
    { name: 'current_liabilities', value: 300, period: 'FY2025', reporting_scope: 'standalone', currency: 'INR', unit: 'crore' },
  ], 'doc-x', 'x.pdf');
  assert.equal(mismatched.length, 0, 'Mismatched scopes must block derivation');

  const conflicted = deriveTotalLiabilities([
    { name: 'non_current_liabilities', value: 500, period: 'FY2025', reporting_scope: 'consolidated', currency: 'INR', unit: 'crore', has_duplicate_conflict: true },
    { name: 'current_liabilities', value: 300, period: 'FY2025', reporting_scope: 'consolidated', currency: 'INR', unit: 'crore' },
  ], 'doc-x', 'x.pdf');
  assert.equal(conflicted.length, 0, 'Conflicted component must block derivation');
});

// =========================================================================
// PHASE A TARGETED REGRESSION TESTS
// =========================================================================

test('PhaseA-1: Basic EPS and Diluted EPS stay separate and exclude par value / share counts', async () => {
  const pages = [[
    'Consolidated Statement of Profit and Loss',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Basic earnings per equity share | 62.75 | 58.10',
    'Diluted earnings per equity share | 62.40 | 57.85',
    'Weighted average number of equity shares for basic EPS | 4,150 | 4,140',
    'Par value per equity share for EPS | 5 | 5',
  ]];

  const { out } = await runPipeline(pages, 'eps_basic_diluted.pdf', 'phasea-eps');
  const metrics = out.extraction.metrics;

  const basic25 = findMetrics(metrics, 'eps', (m) => isPeriod(m, 'FY2025'));
  const diluted25 = findMetrics(metrics, 'diluted_eps', (m) => isPeriod(m, 'FY2025'));

  assert.equal(basic25.length, 1);
  assert.equal(basic25[0].value, 62.75);
  assert.equal(basic25[0].unit, 'per share');
  assert.equal(basic25[0].has_duplicate_conflict, undefined);

  assert.equal(diluted25.length, 1);
  assert.equal(diluted25[0].value, 62.4);
  assert.equal(diluted25[0].unit, 'per share');
  assert.equal(canonicalizeMetricName('diluted_eps'), 'diluted_eps');
  assert.notEqual(canonicalizeMetricName('diluted_eps'), canonicalizeMetricName('eps'));
});

test('PhaseA-2: depreciation and interest_expenses exclude accumulated depreciation, interest income, and coverage lines', async () => {
  const pages = [[
    'Consolidated Statement of Profit and Loss',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Depreciation and amortisation expense | 4,812 | 4,678',
    'Accumulated depreciation | 18,900 | 16,400',
    'Rate of depreciation | 12.5 | 12.5',
    'Finance costs | 416 | 470',
    'Interest income | 2,850 | 2,410',
    'Interest received | 2,710 | 2,290',
    'Interest coverage ratio | 94.2 | 82.1',
  ]];

  const { out } = await runPipeline(pages, 'dep_int_exclusions.pdf', 'phasea-dep-int');
  const metrics = out.extraction.metrics;

  const dep25 = findMetrics(metrics, 'depreciation', (m) => isPeriod(m, 'FY2025'));
  assert.equal(dep25.length, 1);
  assert.equal(dep25[0].value, 4812);

  const int25 = findMetrics(metrics, 'interest_expenses', (m) => isPeriod(m, 'FY2025'));
  assert.equal(int25.length, 1);
  assert.equal(int25[0].value, 416);
});

test('PhaseA-3: deferred_revenue uses balance_sheet statement family and excludes deferred tax lines', async () => {
  const bsCandidate = { name: 'deferred_revenue', statement_type: 'balance_sheet', reporting_scope: 'consolidated', scope_source: 'statement_header', extraction_confidence: 0.91, validation_status: 'validated' };
  const pnlCandidate = { name: 'deferred_revenue', statement_type: 'profit_and_loss', reporting_scope: 'consolidated', scope_source: 'statement_header', extraction_confidence: 0.91, validation_status: 'validated' };
  assert.ok(computeCandidateAuthority(bsCandidate).statementRank > computeCandidateAuthority(pnlCandidate).statementRank);

  const pages = [[
    'Consolidated Balance Sheet',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Deferred revenue | 8,450 | 7,310',
    'Deferred tax assets (deferred revenue timing) | 1,240 | 1,100',
  ]];

  const { out } = await runPipeline(pages, 'deferred_rev_bs.pdf', 'phasea-deferred-rev');
  const def25 = findMetrics(out.extraction.metrics, 'deferred_revenue', (m) => isPeriod(m, 'FY2025'));
  assert.equal(def25.length, 1);
  assert.equal(def25[0].value, 8450);
  assert.equal(def25[0].statement_type, 'balance_sheet');
});

test('PhaseA-4: investing_cash_flow and financing_cash_flow parse parenthetical (used in) negative outflows accurately', async () => {
  const pages = [[
    'Consolidated Statement of Cash Flows',
    'All amounts in INR crore',
    'Particulars | FY2025 | FY2024',
    'Net cash (used in) / generated from investing activities | (3,240) | (5,110)',
    'Net cash (used in) financing activities | (24,160) | (17,504)',
  ]];

  const { out } = await runPipeline(pages, 'cf_used_in.pdf', 'phasea-icf-fcf');
  const metrics = out.extraction.metrics;

  assert.equal(findMetrics(metrics, 'investing_cash_flow', (m) => isPeriod(m, 'FY2025'))[0]?.value, -3240);
  assert.equal(findMetrics(metrics, 'investing_cash_flow', (m) => isPeriod(m, 'FY2024'))[0]?.value, -5110);
  assert.equal(findMetrics(metrics, 'financing_cash_flow', (m) => isPeriod(m, 'FY2025'))[0]?.value, -24160);
  assert.equal(findMetrics(metrics, 'financing_cash_flow', (m) => isPeriod(m, 'FY2024'))[0]?.value, -17504);
});

test('PhaseA-5: BRSR sustainability section is isolated and turnover intensity rows never collide with revenue', async () => {
  const pages = [
    [
      'Business Responsibility and Sustainability Report',
      'Section A: General Disclosures',
      'Principle 6: Energy intensity per rupee of turnover | 0.0000119 | 0.0000130',
      'Revenue from operations | 1,234 | 1,100',
      'Water withdrawal intensity per crore of turnover adjusted for PPP | 4.2 | 3.9',
    ],
    [
      'Consolidated Statement of Profit and Loss',
      'All amounts in INR crore',
      'Particulars | FY2025 | FY2024',
      'Revenue from operations | 1,62,990 | 1,53,670',
      'Energy intensity per rupee of turnover | 0.0000119 | 0.0000130',
    ],
  ];

  const { parsed, out } = await runPipeline(pages, 'brsr_isolation.pdf', 'phasea-brsr');
  assert.equal(parsed.pages[0]?.section_type, 'brsr_report');
  const revVals = findMetrics(out.extraction.metrics, 'operating_revenue').map((m) => m.value);
  assert.equal(revVals.includes(1234), false, 'BRSR page row must never enter operating_revenue');
  assert.equal(revVals.includes(0.0000119), false, 'Intensity row must never enter operating_revenue');
  assert.equal(findMetrics(out.extraction.metrics, 'operating_revenue', (m) => isPeriod(m, 'FY2025'))[0]?.value, 162990);
  assert.ok(
    out.extraction.rejected_candidates.some((c) => /BRSR/i.test(String(c.reason || ''))),
    'BRSR skipped rows should be logged in rejected_candidates'
  );
});

test('PhaseA-6: fiscal-year parsing extracts FY formats and explicit dates while ignoring monetary values', () => {
  const periods = extractPeriods('FY2024-25 comparative FY2025 and March 31, 2025 (31st March 2024) | Revenue | 2025 crore | 2024 |');
  assert.equal(periods.some((p) => /FY\s*2024-25/i.test(p)), true);
  assert.equal(periods.some((p) => /FY\s*2025/i.test(p)), true);
  assert.equal(periods.some((p) => /March 31, 2025/i.test(p)), true);
  assert.equal(periods.some((p) => /31st March 2024/i.test(p)), true);
  const monetaryOnly = extractPeriods('Total assets | 2025 | 2024 | 2025 crore');
  assert.deepEqual(monetaryOnly, [], 'Bare 4-digit monetary figures inside metric rows must not become periods');
});

