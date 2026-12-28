// Universal, company-independent P0 verification tests for MarketPulse extraction accuracy,
// accounting distinctions, scope isolation, continuation boundaries, authority-ranked dedupe,
// and full candidate preservation. Uses ONLY synthetic generic fixtures.
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { parseDocumentBuffer, orchestrateDocument } from '../server/documentProcessor.js';
import { runNormalizationAgent, runFinancialAnalysisAgent, isVerifiedFinancialMetric } from '../server/intelligenceEngine.js';

let passed = 0;

async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

async function buildPdf(pagesLines) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pagesLines) {
    const page = doc.addPage([612, 792]);
    lines.forEach((line, i) => {
      page.drawText(line, { x: 40, y: 740 - i * 20, size: 10, font });
    });
  }
  return Buffer.from(await doc.save());
}

await test('P0-1: Cash generated from operations stays separate from Net cash generated from operating activities', async () => {
  const buf = await buildPdf([
    [
      'Example Holdings Limited - Annual Report FY2025',
      'Consolidated Statement of Cash Flows (in INR crore)',
      'Particulars | FY2025 | FY2024',
      'Cash generated from operations | 42,500 | 38,100',
      'Net cash generated from operating activities | 35,694 | 31,420',
      'Net cash used in investing activities | (5,200) | (4,100)',
      'Net cash used in financing activities | (21,000) | (19,500)',
      'Cash and cash equivalents at the end of the year | 24,455 | 14,786',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_cf.pdf');
  const out = await orchestrateDocument(parsed, 'p0-cf-sep', { userId: 8801, skipLlmExtraction: true });
  const metrics = out.validated_extraction?.metrics || [];

  const cgo = metrics.find((m) => m.name === 'cash_generated_from_operations' && m.period === 'FY2025');
  const ocf = metrics.find((m) => m.name === 'operating_cash_flow' && m.period === 'FY2025');
  const closeCash = metrics.find((m) => m.name === 'closing_cash_balance' && m.period === 'FY2025');

  assert.equal(cgo?.value, 42500, 'Expected cash_generated_from_operations = 42500');
  assert.equal(ocf?.value, 35694, 'Expected operating_cash_flow = 35694 (NOT overwritten by 42500)');
  assert.equal(closeCash?.value, 24455, 'Expected closing_cash_balance kept separate from cash_and_cash_equivalents');
  assert.equal(metrics.some((m) => m.name === 'cash_and_cash_equivalents'), false, 'Closing cash line must not map into cash_and_cash_equivalents');
  assert.equal(ocf?.has_duplicate_conflict, undefined, 'Distinct cash flow stages must NOT trigger false conflict');
});

await test('P0-2: Cash and bank balances stay separate from cash and cash equivalents', async () => {
  const buf = await buildPdf([
    [
      'Consolidated Balance Sheet (in INR crore)',
      'Particulars | FY2025 | FY2024',
      'Cash and bank balances | 14,265 | 12,100',
      'Cash and cash equivalents | 24,455 | 19,800',
      'Total assets | 1,48,903 | 1,37,814',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_cash.pdf');
  const out = await orchestrateDocument(parsed, 'p0-cash-sep', { userId: 8802, skipLlmExtraction: true });
  const metrics = out.validated_extraction?.metrics || [];

  const bank = metrics.find((m) => m.name === 'cash_and_bank_balances' && m.period === 'FY2025');
  const cce = metrics.find((m) => m.name === 'cash_and_cash_equivalents' && m.period === 'FY2025');

  assert.equal(bank?.value, 14265, 'Expected cash_and_bank_balances = 14265');
  assert.equal(cce?.value, 24455, 'Expected cash_and_cash_equivalents = 24455');
  assert.equal(cce?.has_duplicate_conflict, undefined, 'Cash & bank balances must NOT conflict with cash & equivalents');
});

await test('P0-3: Non-current and Other current lines never pollute current_assets, current_liabilities, or current_ratio', async () => {
  const buf = await buildPdf([
    [
      'Consolidated Balance Sheet (in INR crore)',
      'Particulars | FY2025 | FY2024',
      'Total non-current assets | 80,000 | 75,000',
      'Other current assets | 1,200 | 950',
      'Current assets held for sale | 300 | 250',
      'Total current assets | 68,903 | 62,814',
      'Total assets | 1,48,903 | 1,37,814',
      'Total non-current liabilities | 20,000 | 18,000',
      'Other current liabilities | 4,778 | 4,100',
      'Total current liabilities | 30,354 | 27,890',
      'Total liabilities | 50,354 | 45,890',
      'Total equity | 98,549 | 91,924',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_bs.pdf');
  const out = await orchestrateDocument(parsed, 'p0-bs-cur', { userId: 8803, skipLlmExtraction: true });
  const metrics = out.validated_extraction?.metrics || [];

  const nca = metrics.find((m) => m.name === 'non_current_assets' && m.period === 'FY2025');
  const oca = metrics.find((m) => m.name === 'other_current_assets' && m.period === 'FY2025');
  const ca = metrics.find((m) => m.name === 'current_assets' && m.period === 'FY2025');
  const ncl = metrics.find((m) => m.name === 'non_current_liabilities' && m.period === 'FY2025');
  const ocl = metrics.find((m) => m.name === 'other_current_liabilities' && m.period === 'FY2025');
  const cl = metrics.find((m) => m.name === 'current_liabilities' && m.period === 'FY2025');
  const cr = (out.financial_analysis?.ratios || []).find((r) => r.name === 'current_ratio' && r.period === 'FY2025');

  assert.equal(nca?.value, 80000);
  assert.equal(oca?.value, 1200);
  assert.equal(ca?.value, 68903, 'current_assets must be Total current assets (68903), NOT non-current or other current');
  assert.equal(ncl?.value, 20000);
  assert.equal(ocl?.value, 4778);
  assert.equal(cl?.value, 30354, 'current_liabilities must be Total current liabilities (30354), NOT non-current or other current');
  assert.equal(cr?.value, 2.27, `Expected current_ratio = 2.27x, got ${cr?.value}`);
});

await test('P0-4: Revenue sub-lines, Cost of sales, Operating profit, and Profit before exceptional items stay separate', async () => {
  const buf = await buildPdf([
    [
      'Consolidated Statement of Profit and Loss (in INR crore)',
      'Particulars | FY2025 | FY2024',
      'Cost of sales | 94,111 | 88,500',
      'Deferred revenue | 6,800 | 6,100',
      'Unbilled revenue | 5,400 | 4,900',
      'Other operating revenue | 1,200 | 1,050',
      'Segment revenue | 45,000 | 41,000',
      'Revenue from operations | 1,62,990 | 1,53,670',
      'Operating profit | 34,200 | 31,100',
      'EBIT | 36,900 | 33,800',
      'Profit before exceptional items and tax | 37,500 | 34,200',
      'Profit before tax | 36,800 | 34,200',
      'Profit after tax | 26,750 | 26,248',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_pl.pdf');
  const out = await orchestrateDocument(parsed, 'p0-pl-sep', { userId: 8804, skipLlmExtraction: true });
  const metrics = out.validated_extraction?.metrics || [];

  assert.equal(metrics.find((m) => m.name === 'cost_of_sales' && m.period === 'FY2025')?.value, 94111);
  assert.equal(metrics.find((m) => m.name === 'deferred_revenue' && m.period === 'FY2025')?.value, 6800);
  assert.equal(metrics.find((m) => m.name === 'unbilled_revenue' && m.period === 'FY2025')?.value, 5400);
  assert.equal(metrics.find((m) => m.name === 'other_operating_revenue' && m.period === 'FY2025')?.value, 1200);
  assert.equal(metrics.find((m) => m.name === 'operating_revenue' && m.period === 'FY2025')?.value, 162990);
  assert.equal(metrics.find((m) => m.name === 'revenue' && m.period === 'FY2025'), undefined, 'Sub-lines must NOT pollute generic revenue');
  assert.equal(metrics.find((m) => m.name === 'operating_profit' && m.period === 'FY2025')?.value, 34200);
  assert.equal(metrics.find((m) => m.name === 'ebit' && m.period === 'FY2025')?.value, 36900);
  assert.equal(metrics.find((m) => m.name === 'profit_before_exceptional_items' && m.period === 'FY2025')?.value, 37500);
  assert.equal(metrics.find((m) => m.name === 'profit_before_tax' && m.period === 'FY2025')?.value, 36800);
});

await test('P0-5: Dual-scope PDF (Standalone before Consolidated) + footnote opposition keeps zero scope bleed and blocks false table continuation', async () => {
  const buf = await buildPdf([
    [
      'Standalone Statement of Profit and Loss (in INR crore)',
      'Particulars | FY2025 | FY2024',
      'Revenue from operations | 1,36,592 | 1,28,933',
      'Profit after tax | 25,568 | 27,234',
      'Note: Refer to consolidated financial statements for subsidiary figures.',
    ],
    [
      'Consolidated Statement of Profit and Loss (in INR crore)',
      'Particulars | FY2025 | FY2024',
      'Revenue from operations | 1,62,990 | 1,53,670',
      'Profit after tax | 26,750 | 26,248',
      'Note: Standalone parent figures appear in the preceding section.',
    ],
    [
      'Consolidated Balance Sheet (in INR crore)',
      'Particulars | FY2025 | FY2024',
      'Total assets | 1,48,903 | 1,37,814',
      'Total liabilities | 50,354 | 45,890',
      'Total equity | 98,549 | 91,924',
    ],
    [
      'Notes to the Standalone Financial Statements (in INR crore)',
      'Particulars | FY2025 | FY2024',
      'Total assets | 1,24,936 | 1,18,000',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_dual_scope.pdf');
  assert.equal(parsed.pages[0].reporting_scope, 'standalone');
  assert.equal(parsed.pages[1].reporting_scope, 'consolidated');
  assert.equal(parsed.pages[2].reporting_scope, 'consolidated');
  assert.equal(parsed.pages[3].reporting_scope, 'standalone');

  const t2 = parsed.tables.find((t) => t.page === 2);
  const t3 = parsed.tables.find((t) => t.page === 3);
  const t4 = parsed.tables.find((t) => t.page === 4);
  assert.equal(t2?.continued_from_table_id, null, 'Consolidated P&L must NOT continue from Standalone P&L');
  assert.equal(t3?.continued_from_table_id, null, 'Balance Sheet must NOT continue from P&L');
  assert.equal(t4?.continued_from_table_id, null, 'Standalone Notes must NOT continue from Consolidated Balance Sheet');

  const out = await orchestrateDocument(parsed, 'p0-dual-scope', { userId: 8805, skipLlmExtraction: true });
  const metrics = out.validated_extraction?.metrics || [];
  assert.equal(metrics.find((m) => m.name === 'operating_revenue' && m.reporting_scope === 'standalone' && m.period === 'FY2025')?.value, 136592);
  assert.equal(metrics.find((m) => m.name === 'operating_revenue' && m.reporting_scope === 'consolidated' && m.period === 'FY2025')?.value, 162990);
  assert.equal(metrics.find((m) => m.name === 'total_assets' && m.reporting_scope === 'consolidated' && m.period === 'FY2025')?.value, 148903);
  assert.equal(metrics.find((m) => m.name === 'total_assets' && m.reporting_scope === 'standalone' && m.period === 'FY2025')?.value, 124936);
});

await test('P0-6: Authority-ranked dedupe lets explicit primary statement beat earlier note/highlights AND preserves all rejected candidates', async () => {
  const doc = {
    filename: 'synthetic_authority.pdf',
    file_type: 'PDF',
    document_type: 'annual_report',
    content: 'Annual Report',
    pages: [
      {
        page: 1,
        section_type: 'notes_to_accounts',
        reporting_scope: 'consolidated',
        detected_periods: ['FY2025'],
        text: 'Notes to Consolidated Financial Statements (in INR crore)\nTotal assets | 1,24,936',
      },
      {
        page: 2,
        section_type: 'balance_sheet',
        reporting_scope: 'consolidated',
        detected_periods: ['FY2025'],
        text: 'Consolidated Balance Sheet (in INR crore)\nTable 2: Consolidated Balance Sheet\nParticulars | FY2025\nTotal assets | 1,48,903',
      },
    ],
    sheets: [],
    tables: [
      {
        table_id: 'tbl_p1_1',
        title: 'Note 4 Summary',
        page: 1,
        section_type: 'notes_to_accounts',
        scope: 'consolidated',
        scope_source: 'page_header',
        headers: ['Particulars', 'FY2025'],
        row_headings: ['Total assets'],
        rows: [['Total assets', '1,24,936']],
        currency: 'INR',
        unit: 'crore',
      },
      {
        table_id: 'tbl_p2_1',
        title: 'Consolidated Balance Sheet',
        page: 2,
        section_type: 'balance_sheet',
        scope: 'consolidated',
        scope_source: 'table_title',
        headers: ['Particulars', 'FY2025'],
        row_headings: ['Total assets'],
        rows: [['Total assets', '1,48,903']],
        currency: 'INR',
        unit: 'crore',
      },
    ],
    document_metadata: { reporting_scope: 'consolidated', currency: 'INR' },
  };
  const out = await orchestrateDocument(doc, 'p0-authority', { userId: 8806, skipLlmExtraction: true });
  const winner = out.validated_extraction.metrics.find((m) => m.name === 'total_assets' && m.period === 'FY2025');
  assert.equal(winner?.value, 148903, 'Primary Consolidated Balance Sheet must beat earlier notes_to_accounts candidate');
  assert.equal(winner?.table_id, 'tbl_p2_1');
  assert.equal(winner?.page, 2);

  // Requirement #1: rejected/superseded candidate MUST be preserved with full provenance
  const allCands = out.extraction?.all_candidates || [];
  const rejected = out.extraction?.rejected_candidates || [];
  assert.ok(allCands.some((c) => c.value === 124936 && c.page === 1 && c.table_id === 'tbl_p1_1'), 'all_candidates must preserve note candidate');
  assert.ok(allCands.some((c) => c.value === 148903 && c.page === 2 && c.table_id === 'tbl_p2_1'), 'all_candidates must preserve winning candidate');
  const rejNote = rejected.find((c) => c.value === 124936);
  assert.ok(rejNote, 'rejected_candidates must preserve displaced note candidate');
  assert.equal(rejNote.conflict_tier, 'lower_authority_superseded');
  assert.ok(rejNote.rejection_reason && rejNote.original_label === 'Total assets' && rejNote.table_id === 'tbl_p1_1');
});

await test('P0-7: Equal-authority conflicting values mark BOTH records conflicted and block silent ratio calculation', async () => {
  const doc = {
    filename: 'synthetic_conflict.pdf',
    file_type: 'PDF',
    document_type: 'annual_report',
    content: 'Annual Report',
    pages: [
      {
        page: 1,
        section_type: 'balance_sheet',
        reporting_scope: 'consolidated',
        detected_periods: ['FY2025'],
        text: 'Consolidated Balance Sheet (in INR crore)\nParticulars | FY2025\nTotal current assets | 60,000\nTotal current liabilities | 30,000',
      },
      {
        page: 2,
        section_type: 'balance_sheet',
        reporting_scope: 'consolidated',
        detected_periods: ['FY2025'],
        text: 'Consolidated Balance Sheet (in INR crore)\nParticulars | FY2025\nTotal current assets | 72,000\nTotal current liabilities | 30,000',
      },
    ],
    sheets: [],
    tables: [],
    document_metadata: { reporting_scope: 'consolidated', currency: 'INR' },
  };
  const out = await orchestrateDocument(doc, 'p0-conflict', { userId: 8807, skipLlmExtraction: true });
  const ca = out.validated_extraction.metrics.find((m) => m.name === 'current_assets' && m.period === 'FY2025');
  assert.equal(ca?.has_duplicate_conflict, true, 'Equal-authority conflict must set has_duplicate_conflict=true on winner');
  assert.equal(ca?.validation_status, 'review_required', 'Conflicting winner must NOT be marked validated');
  assert.equal(isVerifiedFinancialMetric(ca), false, 'Conflicting winner must be excluded from verified displays');
  assert.equal(out.financial_analysis.ratios.some((r) => r.name === 'current_ratio'), false, 'Current ratio must NOT silently compute from conflicted current_assets');
  assert.ok(Array.isArray(ca?.conflicting_values) && ca.conflicting_values.length === 2, 'Both conflicting candidates must be preserved');

  // Direct unit check on runNormalizationAgent conflict propagation
  const norm = runNormalizationAgent({
    metrics: [
      { name: 'total_assets', value: 1000, original_value: '1,000', currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', page: 1, validation_status: 'validated', source: 'x.pdf', source_text: 'Total assets | 1,000' },
      { name: 'total_assets', value: 1500, original_value: '1,500', currency: 'INR', unit: 'crore', period: 'FY2025', reporting_scope: 'consolidated', page: 2, validation_status: 'validated', source: 'x.pdf', source_text: 'Total assets | 1,500' },
    ],
  });
  assert.equal(norm.status, 'needs_review');
  assert.ok(norm.normalized_metrics.every((m) => m.has_duplicate_conflict === true && m.verification_status === 'NEEDS_REVIEW'));
  const fa = runFinancialAnalysisAgent(norm);
  assert.equal(fa.ratios.length, 0);
});

await test('P0-8: Explicit table_title scope overrides stale running page scope (Requirement #2)', async () => {
  const buf = await buildPdf([
    [
      'Consolidated Financial Statements',
      'Standalone Balance Sheet (in INR crore)',
      'Particulars | FY2025 | FY2024',
      'Total assets | 1,24,936 | 1,18,000',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_tbl_override.pdf');
  const out = await orchestrateDocument(parsed, 'p0-tbl-override', { userId: 8808, skipLlmExtraction: true });
  const ta = out.validated_extraction.metrics.find((m) => m.name === 'total_assets' && m.period === 'FY2025');
  assert.equal(ta?.reporting_scope, 'standalone', 'Explicit "Standalone Balance Sheet" header must override generic "Consolidated Financial Statements" line');
  assert.equal(ta?.value, 124936);
});

await test('P0-9: Scope inheritance across multi-page standalone statement with continuation footer', async () => {
  const buf = await buildPdf([
    [
      'Standalone Financial Statements',
      'Index',
      'Balance Sheet ... 2',
      'Statement of Profit and Loss ... 4',
      'Statement of Cash Flows ... 5',
    ],
    [
      'Balance Sheet',
      '(in INR crore)',
      'Particulars | Note | 2025 | 2024',
      'Total current assets | 2.1 | 4,200 | 3,800',
      'Total assets | | 9,500 | 8,900',
    ],
    [
      'Balance Sheet (contd.)',
      '(in INR crore)',
      'Particulars | Note | 2025 | 2024',
      'Total equity | 2.5 | 6,100 | 5,700',
      'Total non-current liabilities | | 1,400 | 1,300',
      'Total current liabilities | | 2,000 | 1,900',
      'The accompanying notes form an integral part of the Standalone financial statements.',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_alpha_ar.pdf');
  assert.equal(parsed.pages[1].reporting_scope, 'standalone');
  assert.ok(['inherited_continuation', 'inherited_section'].includes(parsed.pages[1].scope_source));
  assert.equal(parsed.pages[2].reporting_scope, 'standalone');
  const out = await orchestrateDocument(parsed, 'p0-scope-inherit', { userId: 8809, skipLlmExtraction: true });
  const ta = out.validated_extraction.metrics.find((m) => m.name === 'total_assets' && m.period === 'FY2025');
  assert.equal(ta?.reporting_scope, 'standalone');
  assert.equal(ta?.value, 9500);
});

await test('P0-10: Side-by-side Standalone and Consolidated table columns do not contaminate each other', async () => {
  const buf = await buildPdf([
    [
      'Board Report — Financial Summary',
      '(in INR crore)',
      'Particulars | Standalone | | | Consolidated | |',
      'Year ended March 31, | 2025 | 2024 | YoY growth (%) | 2025 | 2024 | YoY growth (%)',
      'Revenue from operations | 12,000 | 10,000 | 20.0 | 18,500 | 15,000 | 23.3',
      'Profit before finance cost and tax expenses | 2,400 | 2,100 | 14.3 | 4,070 | 3,450 | 18.0',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_beta_dual.pdf');
  assert.equal(parsed.tables[0]?.is_multi_scope, true);
  assert.equal(parsed.tables[0]?.scope, 'mixed');
  const out = await orchestrateDocument(parsed, 'p0-dual-scope', { userId: 8810, skipLlmExtraction: true });
  const sRev = out.validated_extraction.metrics.find((m) => m.name === 'operating_revenue' && m.reporting_scope === 'standalone' && m.period === 'FY2025');
  const cRev = out.validated_extraction.metrics.find((m) => m.name === 'operating_revenue' && m.reporting_scope === 'consolidated' && m.period === 'FY2025');
  const sEbit = out.validated_extraction.metrics.find((m) => m.name === 'ebit' && m.reporting_scope === 'standalone' && m.period === 'FY2025');
  const cEbit = out.validated_extraction.metrics.find((m) => m.name === 'ebit' && m.reporting_scope === 'consolidated' && m.period === 'FY2025');
  assert.equal(sRev?.value, 12000);
  assert.equal(cRev?.value, 18500);
  assert.equal(sEbit?.value, 2400);
  assert.equal(cEbit?.value, 4070);
  const cMargin = out.validated_extraction.calculations.find((c) => c.name === 'operating_margin' && c.reporting_scope === 'consolidated' && c.period === 'FY2025');
  assert.equal(cMargin?.value, 22);
});

await test('P0-11: "Net cash generated by operating activities" is operating_cash_flow distinct from cash_generated_from_operations', async () => {
  const buf = await buildPdf([
    [
      'Consolidated Statement of Cash Flows',
      '(in INR crore)',
      'Particulars | Note | 2025 | 2024',
      'Cash generated from operations | | 5,200 | 4,600',
      'Income taxes paid | | (900) | (800)',
      'Net cash generated by operating activities | | 4,300 | 3,800',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_gamma_cf.pdf');
  const out = await orchestrateDocument(parsed, 'p0-ncg-by', { userId: 8811, skipLlmExtraction: true });
  const cgo = out.validated_extraction.metrics.find((m) => m.name === 'cash_generated_from_operations' && m.period === 'FY2025');
  const ocf = out.validated_extraction.metrics.find((m) => m.name === 'operating_cash_flow' && m.period === 'FY2025');
  assert.equal(cgo?.value, 5200);
  assert.equal(ocf?.value, 4300);
  assert.notEqual(cgo?.value, ocf?.value);
});

await test('P0-12: statement_type classifies Cash Flow Statement and continuation pages accurately', async () => {
  const buf = await buildPdf([
    [
      'Consolidated Statement of Cash Flows',
      'Changes in assets and liabilities',
      'Cash generated from operations | 3,100 | 2,800',
      'The accompanying notes form an integral part of the Consolidated financial statements.',
    ],
    [
      'Consolidated Statement of Cash Flows (contd.)',
      'Net cash generated by operating activities | 2,500 | 2,200',
      'The accompanying notes form an integral part of the Consolidated financial statements.',
    ],
    [
      'Balance Sheet (contd.)',
      'Total equity | 8,000 | 7,500',
      'The accompanying notes form an integral part of the Standalone financial statements.',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_delta_stmt.pdf');
  assert.equal(parsed.pages[0].section_type, 'cash_flow_statement');
  assert.equal(parsed.pages[1].section_type, 'cash_flow_statement');
  assert.equal(parsed.pages[2].section_type, 'balance_sheet');
});

await test('P0-13: Multi-level and list note references are never extracted as financial values', async () => {
  const buf = await buildPdf([
    [
      'Standalone Statement of Profit and Loss',
      '(in INR crore)',
      'Particulars | Note | 2025 | 2024',
      'Depreciation and amortization expenses | 2.1, 2.2.2, and 2.3 | 1,450 | 1,320',
      'Restricted cash | 2.9 | 45 | 44',
      'Revenue from operations | 2.18 | 14,500 | 13,200',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_eps_notes.pdf');
  const out = await orchestrateDocument(parsed, 'p0-note-refs', { userId: 8813, skipLlmExtraction: true });
  const dep = out.validated_extraction.metrics.find((m) => m.name === 'depreciation' && m.period === 'FY2025');
  const rc = out.validated_extraction.metrics.find((m) => m.name === 'cash_and_bank_balances' && m.period === 'FY2025');
  const rev = out.validated_extraction.metrics.find((m) => m.name === 'operating_revenue' && m.period === 'FY2025');
  assert.equal(dep?.value, 1450);
  assert.equal(rc?.value, 45);
  assert.equal(rev?.value, 14500);
});

await test('P0-14: Table of contents / dotted-leader index pages are excluded from extraction', async () => {
  const buf = await buildPdf([
    [
      'Standalone Financial Statements',
      'Index',
      'A Independent Auditor Report ........................ 210',
      'B Balance Sheet ................................... 222',
      'C Statement of Profit and Loss .................... 224',
      '2.9 Cash and cash equivalents ..................... 248',
      '2.18 Revenue from operations ...................... 268',
    ],
    [
      'Standalone Statement of Profit and Loss',
      '(in INR crore)',
      'Particulars | 2025 | 2024',
      'Revenue from operations | 21,000 | 19,500',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_zeta_toc.pdf');
  assert.equal(parsed.pages[0].is_toc_page, true);
  assert.equal(parsed.pages[0].section_type, 'index');
  const out = await orchestrateDocument(parsed, 'p0-toc-skip', { userId: 8814, skipLlmExtraction: true });
  const revs = out.validated_extraction.metrics.filter((m) => m.name === 'operating_revenue');
  assert.ok(revs.every((m) => m.value !== 268));
  assert.equal(revs.find((m) => m.period === 'FY2025')?.value, 21000);
});

await test('P0-15: Hyphenated post-sales labels and customer concentration percentages do not collide with revenue', async () => {
  const buf = await buildPdf([
    [
      'Consolidated Notes to Financial Statements',
      'Provision for post-sales client support | 2025 | 2024',
      'Post-sales client support | (120) | 150',
      '(In %)',
      'Particulars | 2025 | 2024',
      'Revenue from top five customers | 14.2 | 13.8',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_eta_pct.pdf');
  const out = await orchestrateDocument(parsed, 'p0-rev-collision', { userId: 8815, skipLlmExtraction: true });
  const revMetrics = out.validated_extraction.metrics.filter((m) => m.name === 'revenue');
  assert.equal(revMetrics.length, 0);
});

await test('P0-16: Other non-current items and net-change cash rows do not overwrite headline totals', async () => {
  const buf = await buildPdf([
    [
      'Consolidated Balance Sheet',
      '(in INR crore)',
      'Particulars | 2025 | 2024',
      'Other non-current assets | 800 | 700',
      'Total non-current assets | 15,000 | 14,000',
      'Other non-current liabilities | 150 | 140',
      'Total non-current liabilities | 3,500 | 3,200',
    ],
    [
      'Consolidated Statement of Cash Flows',
      '(in INR crore)',
      'Particulars | 2025 | 2024',
      'Net increase / (decrease) in cash and cash equivalents | 1,200 | 450',
      'Effect of exchange differences on translation of foreign currency cash and cash equivalents | 25 | (10)',
      'Cash and cash equivalents | 6,400 | 5,200',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_theta_totals.pdf');
  const out = await orchestrateDocument(parsed, 'p0-headline-totals', { userId: 8816, skipLlmExtraction: true });
  const nca = out.validated_extraction.metrics.find((m) => m.name === 'non_current_assets' && m.period === 'FY2025');
  const ncl = out.validated_extraction.metrics.find((m) => m.name === 'non_current_liabilities' && m.period === 'FY2025');
  const cash = out.validated_extraction.metrics.find((m) => m.name === 'cash_and_cash_equivalents' && m.period === 'FY2025');
  assert.equal(nca?.value, 15000);
  assert.equal(ncl?.value, 3500);
  assert.equal(cash?.value, 6400);
});

await test('P0-17: Derived total_liabilities sums compatible non_current + current liabilities with accounting cross-check', async () => {
  const buf = await buildPdf([
    [
      'Consolidated Balance Sheet',
      '(in INR crore)',
      'Particulars | 2025 | 2024',
      'Total assets | 20,000 | 18,000',
      'Total equity | 12,000 | 11,000',
      'Total non-current liabilities | 3,000 | 2,800',
      'Total current liabilities | 5,000 | 4,200',
    ],
  ]);
  const parsed = await parseDocumentBuffer(buf, 'synthetic_iota_liab.pdf');
  const out = await orchestrateDocument(parsed, 'p0-derive-tl', { userId: 8817, skipLlmExtraction: true });
  const tl = out.validated_extraction.calculations.find((c) => c.name === 'total_liabilities' && c.period === 'FY2025' && c.reporting_scope === 'consolidated');
  assert.ok(tl, 'Expected derived total_liabilities calculation');
  assert.equal(tl.value, 8000);
  assert.equal(tl.is_derived, true);
  assert.equal(tl.formula, 'non_current_liabilities + current_liabilities');
  assert.equal(tl.accounting_check_passed, true);
  assert.equal(tl.accounting_check_diff, 0);
  assert.equal(tl.source_components.length, 2);
});

console.log(`ALL ${passed} P0 VERIFICATION TESTS PASSED`);
