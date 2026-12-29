import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ExcelJS from 'exceljs';
import {
  validateUploadedBuffer,
  parseCsvRows,
  normalizeExcelCellValue,
  parseDocumentBuffer,
  orchestrateDocument,
} from '../server/documentProcessor.js';
import {
  getLangSmithStatus,
  getRecentTraces,
  recordWorkflowTrace,
  resetLocalTracesForTests,
  sanitizeTracePayload,
  estimateTokenCostUsd,
} from '../server/langsmithTracer.js';
import { checkPgvectorCompatibility } from '../server/vectorStore.js';
import { runLangGraphResearchWorkflow } from '../server/langgraphWorkflow.js';

test('parseCsvRows preserves quoted Indian numbers, accounting negatives, and BOM stripping', () => {
  const csv = [
    '\uFEFFParticulars,FY2024,FY2025',
    '"Revenue from operations","1,53,670.50","1,62,990.75"',
    '"Net ""adjusted"" profit","(250.00)","26,750.00"',
    ',,',
    'Total assets,400000,450000',
  ].join('\r\n');
  const rows = parseCsvRows(csv);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], ['Particulars', 'FY2024', 'FY2025']);
  assert.equal(rows[1][1], '1,53,670.50');
  assert.equal(rows[1][2], '1,62,990.75');
  assert.equal(rows[2][0], 'Net "adjusted" profit');
  assert.equal(rows[2][1], '(250.00)');
});

test('normalizeExcelCellValue safely handles richText, formula results, dates, and hyperlinks', () => {
  assert.equal(normalizeExcelCellValue(null), '');
  assert.equal(normalizeExcelCellValue(1234.56), 1234.56);
  assert.equal(normalizeExcelCellValue({ richText: [{ text: 'Total ' }, { text: 'Equity' }] }), 'Total Equity');
  assert.equal(normalizeExcelCellValue({ formula: 'SUM(B2:B3)', result: 1960 }), 1960);
  assert.equal(normalizeExcelCellValue({ formula: 'SUM(B2:B3)' }), '');
  assert.equal(normalizeExcelCellValue({ text: 'FY2025', hyperlink: 'https://example.com' }), 'FY2025');
  assert.equal(normalizeExcelCellValue(new Date('2025-03-31T00:00:00.000Z')), '2025-03-31');
});

test('validateUploadedBuffer explicitly rejects legacy OLE2 .xls signatures', () => {
  const oleHeader = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  assert.throws(
    () => validateUploadedBuffer(oleHeader, 'legacy_report.xlsx'),
    /Legacy binary \.xls format is not supported/i,
  );
});

test('ExcelJS XLSX parsing preserves dense column alignment, rich text, and formula results', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Consolidated P&L');
  ws.addRow(['Zenith Labs Consolidated Financial Results (INR crore)']);
  ws.addRow(['Particulars', 'FY2023', 'FY2024']);
  ws.addRow([{ richText: [{ text: 'Revenue from ' }, { text: 'operations' }] }, 1000, 1250]);
  ws.addRow(['Other income', '', 50]); // intentionally empty middle cell
  ws.addRow(['Total income', { formula: 'B3+B4', result: 1000 }, { formula: 'C3+C4', result: 1300 }]);
  ws.addRow(['Net profit', 120, 180]);
  ws.addRow(['Total assets', 3000, 3400]);
  ws.addRow(['Shareholders equity', 1800, 2100]);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());

  const parsed = await parseDocumentBuffer(buf, 'zenith_labs.xlsx');
  assert.equal(parsed.sheets.length, 1);
  assert.equal(parsed.sheets[0].sheet_name, 'Consolidated P&L');
  // Verify empty middle cell kept column alignment intact
  const otherIncomeRow = parsed.sheets[0].rows.find((r) => String(r[0]).includes('Other income'));
  assert.ok(otherIncomeRow, 'Other income row missing');
  assert.equal(otherIncomeRow[1], '');
  assert.equal(otherIncomeRow[2], 50);
  // Verify richText and formula result extracted
  const revRow = parsed.sheets[0].rows.find((r) => String(r[0]).includes('Revenue from operations'));
  assert.ok(revRow);
  assert.equal(revRow[2], 1250);
  const totalIncRow = parsed.sheets[0].rows.find((r) => String(r[0]).includes('Total income'));
  assert.ok(totalIncRow);
  assert.equal(totalIncRow[2], 1300);
});

test('End-to-end synthetic workflow invokes all 6 LangGraph agents and records sanitized LangSmith trace', async () => {
  resetLocalTracesForTests();
  const csv = [
    'Synthetic Corp Consolidated Financial Results (in INR crore)',
    'Particulars,FY2023,FY2024',
    'Revenue from operations,"1,000","1,200"',
    'Net profit,"100","150"',
    'Current assets,"600","750"',
    'Current liabilities,"300","350"',
    'Total assets,"2,500","2,900"',
    'Total liabilities,"1,000","1,100"',
    'Shareholders equity,"1,500","1,800"',
    'Operating cash flow,"180","240"',
  ].join('\n');
  const parsed = await parseDocumentBuffer(Buffer.from(csv, 'utf8'), 'synthetic_corp.csv');
  const out = await orchestrateDocument(parsed, 'exec-master-synth-1', { userId: 7777, skipLlmExtraction: true });

  assert.equal(out.workflow.orchestration_engine, 'langgraph.js');
  assert.equal(out.workflow.stages.length, 6);
  assert.equal(out.workflow.execution_order.length, 6);

  const traces = getRecentTraces(10, { userId: 7777, executionId: 'exec-master-synth-1' });
  assert.ok(traces.length >= 1, 'Expected LangSmith local trace to be recorded for six-agent workflow');
  assert.equal(traces[0].run_name, 'six_agent_financial_workflow');
  assert.equal(traces[0].stages.length, 6);
  assert.equal(traces[0].delivery, 'local_only');

  const lsStatus = getLangSmithStatus();
  assert.equal(lsStatus.sdk_installed, true);
  assert.ok(lsStatus.local_trace_count >= 1);
  assert.equal(lsStatus.redaction_enabled, true);
});

test('LangSmith tracer redacts secrets/sensitive keys and supports cloud client submission cleanly', async () => {
  resetLocalTracesForTests();
  const sanitized = sanitizeTracePayload({
    apiKey: 'AIzaSyFakeSecretValue123456789012345',
    raw_text: 'CONFIDENTIAL_FULL_DOCUMENT',
    note: 'Used Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig and gsk_abcdefghijklmnop',
  });
  assert.equal(sanitized.apiKey, '[REDACTED]');
  assert.equal(sanitized.raw_text, '[REDACTED]');
  assert.ok(!sanitized.note.includes('eyJhbGci'));
  assert.ok(!sanitized.note.includes('gsk_abcdefghij'));

  assert.equal(estimateTokenCostUsd('gemini-helium', 1000, 1000), 0.0005);
  assert.equal(estimateTokenCostUsd('unknown-model-xyz', 1000, 1000), null);

  let capturedRun = null;
  const mockClient = {
    async createRun(run) {
      capturedRun = run;
    },
  };
  const entry = await recordWorkflowTrace(
    {
      workflow_id: 'wf_cloud_test',
      execution_id: 'exec_cloud_1',
      run_name: 'six_agent_financial_workflow',
      status: 'COMPLETED',
      duration_ms: 120,
      model: 'gemini-helium',
      prompt_tokens: 500,
      completion_tokens: 200,
      inputs: { token: 'sk-should-be-redacted-1234567890' },
    },
    { clientOverride: mockClient },
  );
  assert.equal(entry.delivery, 'langsmith_cloud');
  assert.ok(capturedRun);
  assert.equal(capturedRun.inputs.token, '[REDACTED]');
});

test('LangGraph research workflow records trace and handles partial specialist failure truthfully', async () => {
  resetLocalTracesForTests();
  const res = await runLangGraphResearchWorkflow({
    query: 'Compare revenue and debt risks',
    executionId: 'exec-res-trace-1',
    handlers: {
      retrieveStructured: async () => [{ name: 'revenue', value: 1200, period: 'FY2024', reporting_scope: 'consolidated', source: 'synth.csv', page: 1 }],
      retrieveEvidence: async () => [{ source: 'synth.csv', page: 1, text: 'Revenue was 1200 crore.' }],
      runComparison: async () => { throw new Error('Simulated peer lookup outage'); },
    },
    options: { userId: 7777 },
  });
  assert.equal(res.status, 'PARTIAL');
  assert.ok(res.agent_errors.some((e) => e.agent === 'comparison'));
  const traces = getRecentTraces(5, { executionId: 'exec-res-trace-1' });
  assert.equal(traces.length, 1);
  assert.equal(traces[0].run_name, 'research_query_workflow');
  assert.equal(traces[0].status, 'PARTIAL');
});

test('checkPgvectorCompatibility exposes explicit compatibility status', () => {
  const compat = checkPgvectorCompatibility();
  assert.equal(typeof compat.embedding_compatibility_status, 'string');
  assert.ok(['db_unconfigured', 'dim_unconfigured', 'configured_verify_python_match'].includes(compat.embedding_compatibility_status));
});

test('server.js enforces report status integrity and exposes LangSmith observability endpoint', () => {
  const src = fs.readFileSync('server.js', 'utf8');
  assert.match(src, /app\.get\('\/api\/observability\/traces',\s*requireAuth/);
  assert.match(src, /langsmith:\s*getLangSmithStatus\(\)/);
  assert.match(src, /status_reasons:\s*statusReasons/);
  assert.match(src, /rawWorkflowStatus === 'PARTIAL'/);
  assert.match(src, /rawWorkflowStatus === 'FAILED'/);
  assert.match(src, /rawWorkflowStatus === 'NEEDS_REVIEW'/);
});
