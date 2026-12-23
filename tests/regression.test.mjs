import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  extractPeriods,
  parseDocumentBuffer,
  orchestrateDocument,
  validateUploadedBuffer,
} from '../server/documentProcessor.js';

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

  for (const required of ['operating_revenue', 'net_profit', 'total_assets', 'total_liabilities', 'shareholders_equity', 'operating_cash_flow']) {
    assert.ok(names.has(required), `Missing expected metric: ${required} (got: ${[...names].join(', ')})`);
  }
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

console.log(`\nALL ${passed} REGRESSION TESTS PASSED`);
