import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireAuth } from './src/middleware/auth.ts';
import { publicFirebaseConfig, isProduction } from './src/lib/firebase-admin.ts';
import { isDbConfigured } from './src/db/index.ts';
import {
  createSessionRecord,
  listSessionRecords,
  getSessionRecord,
  updateSessionRecord,
  deleteSessionRecord,
  createDocumentRecord,
  listSessionDocumentRecords,
  deleteDocumentRecord,
  saveExecutionRecord,
  getExecutionRecord,
  getLatestExecutionRecord,
  listExecutionRecords,
  getExecutionByHash,
  saveComparisonRecord,
  getComparisonRecord,
  listComparisonRecords,
  getChatHistoryMessages,
  appendChatTurn,
  clearChatHistoryMessages,
  recordGeneratedReport,
  recordDisagreementReview,
  listDisagreementReviews,
  recordCacheEvent,
  recordDurationEvent,
  getUsageStats,
  getProviderUsageStats,
  listQueueStateEvents,
} from './server/store.js';
import { vectorStore } from './server/vectorStore.js';
import { evaluateRetrieval } from './server/retrievalEval.js';
import { complete, hasConfiguredProvider, providerConfiguration, getProviderHealth, AIRoutingError } from './server/aiRouter.js';
import { appCache } from './server/cache.js';
import { createRateLimiter, getRateLimitStatus } from './server/rateLimit.js';
import { runChartBotLangGraphWorkflow } from './server/nlSqlAgent.js';
import { getSchemaSummary, redactSecrets } from './server/sqlSecurity.js';
import {
  getEvaluationConfig,
  updateEvaluationWeights,
  runAutomatedAiEvaluation,
  getLatestEvaluationAsync,
  getEvaluationHistoryAsync,
} from './server/aiEvaluation.js';
import { parseDocumentBuffer, orchestrateDocument } from './server/documentProcessor.js';
import { isWorkflowRunning } from './server/langgraphWorkflow.js';
import { getLangSmithStatus, getRecentTraces } from './server/langsmithTracer.js';
import {
  checkPythonHealth,
  extractWithPython,
  getPythonBridgeStatus,
} from './server/pythonBridge.js';
import { periodKey, resolveReportingPeriod, compareLatestYears, compareFinancialResults } from './server/comparison.js';
import { AGENTS, agentPayload, buildCsv, buildReportDocument, renderPdf, safeFilename } from './server/reportExport.js';
import { enrichEvidenceVerification } from './server/intelligenceEngine.js';
import { buildAllAnalystExplanations, buildYoYExplanation, buildPeerExplanation } from './server/analystExplanations.js';
import {
  reconstructFinancialContext,
  buildEvidenceObject,
  formatEvidenceRef,
  resolveVerificationStatus,
  auditGeneratedClaims,
} from './server/ragContext.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const ALLOWED_EXT = new Set(['.pdf', '.xlsx', '.csv']);

const persistenceMode = () => (isDbConfigured ? 'postgresql' : 'in_memory_fallback');
const vectorDbMode = () => (isDbConfigured ? 'postgresql_pgvector' : 'in_memory_fallback');
const storageLabel = () => (isDbConfigured ? 'PostgreSQL' : 'in-memory fallback storage (temporary; resets on restart)');

const configuredOrigins = new Set(
  String(process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean)
);
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i;

function isAllowedCorsOrigin(origin) {
  if (!origin) return true; // Same-origin, curl, or server-to-server requests
  const normalized = String(origin).trim().replace(/\/+$/, '');
  if (configuredOrigins.has(normalized)) return true;
  if (!isProduction && LOCALHOST_ORIGIN_RE.test(normalized)) return true;
  return false;
}

const app = express();
app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedCorsOrigin(origin)) return callback(null, true);
      return callback(null, false);
    },
    exposedHeaders: ['Content-Disposition', 'X-MarketPulse-Telemetry-Warning'],
    credentials: false,
  })
);
app.use(express.json({ limit: '5mb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

function sendDbError(res, err, fallback = 'Database operation failed. Please try again later.') {
  console.error('API database error:', redactSecrets(err?.message || err));
  const rawStatus = Number(err?.status ?? err?.statusCode);
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  const detail = status >= 500
    ? fallback
    : redactSecrets(err?.message || fallback);
  res.status(status).json({ detail });
}

function compactWorkflowForStorage(workflow) {
  if (!workflow || typeof workflow !== 'object') return null;
  const { saved_outputs, ...meta } = workflow;
  return meta;
}

function hydrateWorkflowForResume(execution) {
  if (!execution) return null;
  const wf = execution.workflow && typeof execution.workflow === 'object' ? execution.workflow : {};
  return {
    ...wf,
    saved_outputs: {
      document_agent: wf.saved_outputs?.document_agent || execution.document_agent || null,
      extraction: wf.saved_outputs?.extraction || execution.extraction || null,
      validation: wf.saved_outputs?.validation || execution.validation || null,
      normalization: wf.saved_outputs?.normalization || execution.normalization || null,
      financial_analysis: wf.saved_outputs?.financial_analysis || execution.financial_analysis || null,
      reporting: wf.saved_outputs?.reporting || null,
    },
  };
}

function decorateExecution(execution) {
  if (!execution) return null;
  const enrichedVerification = enrichEvidenceVerification(execution);
  const yoy = compareLatestYears(execution);
  const withVerification = {
    ...execution,
    workflow: compactWorkflowForStorage(execution.workflow),
    evidence_verification: enrichedVerification,
    analyst_reviews: Array.isArray(execution.analyst_reviews) ? execution.analyst_reviews : [],
    retrieval_evaluation: execution.retrieval_evaluation || null,
  };
  return {
    ...withVerification,
    analyst_explanations: buildAllAnalystExplanations(withVerification, { yoy }),
  };
}

function parseBoolFlag(raw, fallback = true) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).toLowerCase();
  if (s === 'false' || s === '0' || s === 'no') return false;
  if (s === 'true' || s === '1' || s === 'yes') return true;
  return fallback;
}

function buildWebsiteHelpAnswer(question) {
  const q = String(question || '').toLowerCase();
  if (q.includes('upload') || q.includes('file') || q.includes('pdf') || q.includes('csv') || q.includes('xlsx')) {
    return 'Open Research Workspace, create or select a session, and click "Choose files" to upload PDF, XLSX, or CSV financial reports (up to 25 MB each).';
  }
  if (q.includes('compar')) {
    return 'Go to Company Comparison to compare two companies on matching periods and reporting scopes, or run a Financial Year vs Financial Year comparison.';
  }
  if (q.includes('report') || q.includes('export') || q.includes('download')) {
    return 'Open the Reports tab to preview the Complete PDF report and download PDF, JSON, or CSV exports for any analyzed document.';
  }
  if (q.includes('risk') || q.includes('red flag')) {
    return 'After uploading a document, visit Risk Intelligence to view severity-grouped auditor language findings and quantitative liquidity/leverage checks.';
  }
  return (
    'I am MarketPulse ChartBot. Before uploading a document, I can help with site navigation: ' +
    'create a session in Research Workspace, upload PDF/XLSX/CSV reports, inspect metrics in Financial Analysis & Financial Health, ' +
    'review Risk Intelligence, benchmark reports in Company Comparison, and export PDF/JSON/CSV files from Reports. ' +
    'Once a report is uploaded, select it above to ask questions grounded in its extracted evidence.'
  );
}

function buildGroundedFallbackAnswer(execution, question, citedChunks = []) {
  const q = String(question || '').toLowerCase();
  const validated = execution?.validated_extraction || execution?.extraction || {};
  const metrics = validated.metrics || [];
  const calcs = validated.calculations || [];
  const findings = execution?.red_flags?.findings || [];
  const evaluation = execution?.evaluation || {};

  const matchedMetrics = metrics.filter((m) => {
    const label = String(m.name || '').replace(/_/g, ' ').toLowerCase();
    return q.includes(label) || label.split(' ').some((w) => w.length > 3 && q.includes(w));
  });
  const lines = [`Based on saved analysis for ${execution.filename || 'selected document'}:`];

  if (q.includes('risk') || q.includes('flag') || q.includes('audit') || q.includes('warn')) {
    if (findings.length) {
      lines.push(`Red Flag Findings (${findings.length}):`);
      for (const f of findings.slice(0, 8)) {
        lines.push(`- [${f.severity || 'Unrated'}] ${f.title || f.code}: ${f.explanation || f.reason || ''}`);
      }
    } else {
      lines.push('No automated red flags were triggered for this document.');
    }
  } else if (q.includes('score') || q.includes('evaluat') || q.includes('verdict')) {
    lines.push(`Evaluation score: ${evaluation.overall_score ?? '—'}/100 (${evaluation.verdict || 'unavailable'}).`);
  } else {
    const toShow = matchedMetrics.length ? matchedMetrics : metrics.slice(0, 12);
    if (toShow.length) {
      lines.push(matchedMetrics.length ? 'Matching validated metrics:' : 'Key validated metrics:');
      for (const m of toShow.slice(0, 12)) {
        const ev = buildEvidenceObject(m, execution.filename || 'Uploaded document', execution.execution_id || '');
        const refStr = formatEvidenceRef(ev);
        const vStatus = resolveVerificationStatus(m);
        lines.push(`- ${m.name}: ${m.value} ${m.currency || ''} ${m.unit || ''} (${m.period || 'period unknown'}, ${m.reporting_scope || 'scope unknown'}) [${vStatus}] — Source: ${refStr}`.replace(/\s+/g, ' '));
      }
    } else {
      lines.push('No validated metrics were extracted from this document.');
    }
    if (calcs.length && (q.includes('ratio') || q.includes('margin') || q.includes('debt') || !matchedMetrics.length)) {
      lines.push('Calculated indicators:');
      for (const c of calcs.slice(0, 6)) {
        lines.push(`- ${c.name}: ${c.value} ${c.unit || ''} (${c.period}, formula: ${c.formula})`);
      }
    }
  }

  if (citedChunks.length) {
    lines.push('', 'Relevant source excerpts:');
    for (const c of citedChunks.slice(0, 2)) {
      const loc = c.page !== null && c.page !== undefined ? `p.${c.page}` : c.sheet ? `Sheet "${c.sheet}"` : 'source';
      const tblLabel = c.table_title ? `, ${c.table_title}` : '';
      lines.push(`[${c.id}] (${c.source}, ${loc}${tblLabel}): ${String(c.text || '').slice(0, 240).replace(/\s+/g, ' ')}…`);
    }
  }
  lines.push('', 'Note: Generated deterministically from saved evidence (no external AI provider key configured).');
  return lines.join('\n');
}

// Apply baseline API rate limiting across all /api routes
app.use('/api', createRateLimiter('general'));

// ============================================================
// Public Health & Auth Client Config
// ============================================================
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', message: 'MarketPulse API is running' });
});

app.get('/api/auth/config', createRateLimiter('auth'), (_req, res) => {
  res.json(publicFirebaseConfig);
});

app.get('/api/auth/me', createRateLimiter('auth'), requireAuth, (req, res) => {
  res.json({
    uid: req.user.uid,
    email: req.dbUser.email,
    display_name: req.dbUser.displayName,
    photo_url: req.dbUser.photoUrl,
    role: req.dbUser.role,
  });
});

// ============================================================
// Infrastructure Telemetry: Cache, Rate Limiting, Provider Health
// ============================================================
app.get('/api/ai/providers/health', requireAuth, (_req, res) => {
  res.json(getProviderHealth());
});

app.get('/api/python/health', requireAuth, async (req, res) => {
  const force = String(req.query?.force || '').toLowerCase() === 'true';
  res.json(await checkPythonHealth({ force }));
});

app.get('/api/infra/status', requireAuth, (_req, res) => {
  res.json({
    persistence: persistenceMode(),
    vector_backend: vectorDbMode(),
    cache: appCache.getStats(),
    rate_limiting: getRateLimitStatus(),
    providers: getProviderHealth(),
    python_backend: getPythonBridgeStatus(),
    langsmith: getLangSmithStatus(),
  });
});

app.get('/api/observability/traces', requireAuth, (req, res) => {
  const limit = Number.parseInt(String(req.query?.limit ?? '25'), 10);
  const executionId = req.query?.execution_id ? String(req.query.execution_id).trim() : null;
  const traces = getRecentTraces(Number.isFinite(limit) ? limit : 25, {
    userId: req.dbUser?.id ?? null,
    executionId,
  });
  res.json({
    langsmith: getLangSmithStatus(),
    count: traces.length,
    traces,
  });
});

// ============================================================
// Global Floating ChartBot (LangGraph.js NL-to-SQL + Charts)
// ============================================================
app.get('/api/chartbot/schema', requireAuth, (_req, res) => {
  res.json({
    read_only: true,
    backend: persistenceMode(),
    tables: getSchemaSummary(),
  });
});

app.post('/api/chartbot/query', requireAuth, createRateLimiter('chat', { timeoutMs: 60000 }), async (req, res) => {
  const question = String(req.body?.question || '').trim();
  if (question.length < 2) {
    return res.status(422).json({ detail: 'Please enter a question of at least 2 characters.' });
  }
  if (question.length > 1500) {
    return res.status(422).json({ detail: 'Question exceeds maximum length (1,500 characters).' });
  }
  const executionId = req.body?.execution_id ? String(req.body.execution_id).trim() : null;
  const pageContext = req.body?.page_context && typeof req.body.page_context === 'object'
    ? {
        activePage: String(req.body.page_context.activePage || '').slice(0, 40),
        activeCompanyLabel: String(req.body.page_context.activeCompanyLabel || '').slice(0, 120),
        activeFilename: String(req.body.page_context.activeFilename || '').slice(0, 160),
        scope: String(req.body.page_context.scope || '').slice(0, 20),
      }
    : {};
  try {
    const result = await runChartBotLangGraphWorkflow({
      userId: req.dbUser.id,
      question,
      executionId,
      pageContext,
    });
    res.json(result);
  } catch (err) {
    sendDbError(res, err, 'ChartBot could not process this query right now.');
  }
});

// ============================================================
// Automated AI Trustworthiness & Evaluation Endpoints
// ============================================================
app.get('/api/evaluation/config', requireAuth, (_req, res) => {
  res.json(getEvaluationConfig());
});

app.put('/api/evaluation/config', requireAuth, createRateLimiter('mutation'), (req, res) => {
  try {
    const weights = updateEvaluationWeights(req.body?.weights || {});
    res.json({ status: 'updated', weights, formula: getEvaluationConfig().formula });
  } catch (err) {
    res.status(422).json({ detail: err?.message || 'Invalid evaluation weights.' });
  }
});

app.get('/api/evaluation/latest', requireAuth, async (req, res) => {
  try {
    res.json(await getLatestEvaluationAsync(req.dbUser.id));
  } catch (err) {
    sendDbError(res, err, 'Could not load the latest evaluation run.');
  }
});

app.get('/api/evaluation/history', requireAuth, async (req, res) => {
  try {
    res.json({
      runs: await getEvaluationHistoryAsync(req.dbUser.id, req.query.limit),
      config: getEvaluationConfig(),
    });
  } catch (err) {
    sendDbError(res, err, 'Could not load evaluation history.');
  }
});

app.post('/api/evaluation/run', requireAuth, createRateLimiter('evaluation', { timeoutMs: 90000 }), async (req, res) => {
  try {
    const run = await runAutomatedAiEvaluation(req.dbUser.id, {
      trigger: req.body?.trigger === 'scheduled' ? 'scheduled' : 'manual',
    });
    res.json(run);
  } catch (err) {
    const rawStatus = Number(err?.status ?? err?.statusCode);
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
    res.status(status).json({
      detail: status >= 500
        ? 'Automated evaluation run failed.'
        : redactSecrets(err?.message || 'Automated evaluation run failed.'),
    });
  }
});

// ============================================================
// Usage & Queue (Authenticated, PostgreSQL-backed)
// ============================================================
app.get('/api/usage', requireAuth, async (req, res) => {
  try {
    const [usage, providers] = await Promise.all([
      getUsageStats(null, req.dbUser.id),
      getProviderUsageStats(req.dbUser.id),
    ]);
    res.json({
      ...usage,
      providers,
      provider_configuration: providerConfiguration(),
    });
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/ai/queue', requireAuth, async (req, res) => {
  try {
    const requests = await listQueueStateEvents(req.dbUser.id);
    res.json({ requests });
  } catch (err) {
    sendDbError(res, err);
  }
});

// ============================================================
// Research Sessions CRUD (Authenticated, PostgreSQL-backed)
// ============================================================
app.post('/api/sessions', requireAuth, createRateLimiter('mutation'), async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(422).json({ detail: 'Session name is required.' });
  try {
    const item = await createSessionRecord(req.dbUser.id, name, req.body?.description ?? null);
    res.status(201).json(item);
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/sessions', requireAuth, async (req, res) => {
  try {
    const list = await listSessionRecords(req.dbUser.id);
    res.json(list);
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/sessions/:sessionId', requireAuth, async (req, res) => {
  try {
    const item = await getSessionRecord(req.dbUser.id, req.params.sessionId);
    if (!item) return res.status(404).json({ detail: 'Research session not found' });
    res.json(item);
  } catch (err) {
    sendDbError(res, err);
  }
});

app.patch('/api/sessions/:sessionId', requireAuth, createRateLimiter('mutation'), async (req, res) => {
  if (req.body?.name !== undefined) {
    if (typeof req.body.name !== 'string' || !req.body.name.trim()) {
      return res.status(422).json({ detail: 'Session name cannot be empty.' });
    }
  }
  try {
    const item = await updateSessionRecord(req.dbUser.id, req.params.sessionId, {
      name: typeof req.body?.name === 'string' ? req.body.name.trim() : undefined,
      description: req.body?.description !== undefined ? req.body.description : undefined,
      status: typeof req.body?.status === 'string' ? req.body.status : undefined,
    });
    if (!item) return res.status(404).json({ detail: 'Research session not found' });
    res.json(item);
  } catch (err) {
    sendDbError(res, err);
  }
});

app.delete('/api/sessions/:sessionId', requireAuth, createRateLimiter('mutation'), async (req, res) => {
  try {
    const deleted = await deleteSessionRecord(req.dbUser.id, req.params.sessionId);
    if (!deleted) return res.status(404).json({ detail: 'Research session not found' });
    res.status(204).end();
  } catch (err) {
    sendDbError(res, err);
  }
});

// ============================================================
// Documents Metadata & Upload Pipeline
// ============================================================
app.post('/api/sessions/:sessionId/documents', requireAuth, createRateLimiter('mutation'), async (req, res) => {
  const { sessionId } = req.params;
  const body = req.body || {};
  const fileName = String(body.file_name || body.title || '').trim();
  if (!fileName) return res.status(422).json({ detail: 'file_name is required.' });
  try {
    const item = await createDocumentRecord(req.dbUser.id, sessionId, body);
    if (!item) return res.status(404).json({ detail: 'Research session not found' });
    res.status(201).json(item);
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/sessions/:sessionId/documents', requireAuth, async (req, res) => {
  try {
    const list = await listSessionDocumentRecords(req.dbUser.id, req.params.sessionId);
    if (list === null) return res.status(404).json({ detail: 'Research session not found' });
    res.json(list);
  } catch (err) {
    sendDbError(res, err);
  }
});

app.delete('/api/documents/:documentId', requireAuth, createRateLimiter('mutation'), async (req, res) => {
  try {
    const deleted = await deleteDocumentRecord(req.dbUser.id, req.params.documentId);
    if (!deleted) return res.status(404).json({ detail: 'Document metadata not found' });
    appCache.invalidateUser(req.dbUser.id);
    res.status(204).end();
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/documents/latest/results', requireAuth, async (req, res) => {
  try {
    const result = await getLatestExecutionRecord(req.dbUser.id);
    if (!result) return res.status(404).json({ detail: 'No document execution is available' });
    res.json(decorateExecution(result));
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/documents/history', requireAuth, async (req, res) => {
  try {
    const items = await listExecutionRecords(req.dbUser.id);
    const list = items
      .filter((item) => item?.execution_id)
      .map((item) => ({
        execution_id: item.execution_id,
        filename: item.filename || 'Uploaded document',
        upload_timestamp: item.upload_timestamp,
        status: item.status || 'unknown',
        orchestration_status: item.orchestration_status || 'unknown',
        workflow_status: item.workflow?.workflow_status || item.workflow?.status || null,
        evaluation_status: item.evaluation_status || 'unknown',
        evaluation_score: item.evaluation?.overall_score ?? null,
      }));
    res.json({ executions: list, persistence: persistenceMode() });
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/documents/:documentId/results', requireAuth, async (req, res) => {
  try {
    const result = await getExecutionRecord(req.dbUser.id, req.params.documentId);
    if (!result) return res.status(404).json({ detail: 'Document execution not found' });
    res.json(decorateExecution(result));
  } catch (err) {
    sendDbError(res, err);
  }
});

app.post('/api/documents/:executionId/workflow/resume', requireAuth, createRateLimiter('upload', { timeoutMs: 120000 }), async (req, res) => {
  const { executionId } = req.params;
  const rawRetryStage = req.body?.retry_from_stage;
  let retryFromStage = null;
  if (rawRetryStage !== undefined && rawRetryStage !== null && rawRetryStage !== '') {
    const parsed = Number(rawRetryStage);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 6) {
      return res.status(422).json({ detail: 'retry_from_stage must be an integer between 1 and 6.' });
    }
    retryFromStage = parsed;
  }

  try {
    const execution = await getExecutionRecord(req.dbUser.id, executionId);
    if (!execution) return res.status(404).json({ detail: 'Execution was not found.' });

    const pages = Array.isArray(execution.pages) ? execution.pages : [];
    const sheets = Array.isArray(execution.sheets) ? execution.sheets : [];
    const tables = Array.isArray(execution.tables) ? execution.tables : [];
    const reconstructedContent = pages.length
      ? pages.map((p) => String(p.text || '')).join('\n\n')
      : sheets.length
        ? sheets.map((s) => `${s.sheet_name || 'Sheet'}\n${(s.rows || []).map((r) => r.join(' | ')).join('\n')}`).join('\n\n')
        : String(execution.content_preview || '');

    const resumeWorkflow = hydrateWorkflowForResume(execution);
    const firstNonCompleted = (resumeWorkflow?.stages || []).find((s) => s.status !== 'COMPLETED')?.stage_number ?? null;
    const targetStage = retryFromStage ?? firstNonCompleted ?? 4;

    if (targetStage <= 3 && !pages.length && !sheets.length && !reconstructedContent.trim()) {
      return res.status(409).json({
        detail: 'Source document text is not available for Stages 1–3 retry. Please re-upload the original document.',
      });
    }

    const doc = {
      filename: execution.filename || 'Uploaded document',
      file_type: execution.file_type || 'pdf',
      document_type: execution.document_agent?.document_type || execution.file_type || 'pdf',
      content: reconstructedContent,
      semantic_content: String(execution.semantic_content_preview || reconstructedContent),
      pages,
      sheets,
      tables,
      table_count: execution.table_count ?? tables.length,
      document_metadata: execution.document_metadata || {},
      warnings: Array.isArray(execution.document_warnings) ? execution.document_warnings : [],
      table_extraction_meta: execution.document_agent?.table_extraction_meta || null,
    };

    if (isWorkflowRunning(executionId)) {
      return res.status(409).json({
        detail: 'A workflow execution is already running for this document. Please wait for it to finish before resuming.',
      });
    }

    const pipeline = await orchestrateDocument(doc, executionId, {
      userId: req.dbUser.id,
      resumeFromWorkflow: resumeWorkflow,
      retryFromStage: targetStage,
    });
    const pipelineStatus = pipeline.orchestration_status || 'partial';

    const updated = {
      ...execution,
      ...pipeline,
      workflow: compactWorkflowForStorage(pipeline.workflow),
      status: pipelineStatus === 'success' ? 'success' : pipelineStatus === 'partial' ? 'partial' : 'failed',
      analyst_reviews: Array.isArray(execution.analyst_reviews) ? execution.analyst_reviews : [],
      retrieval_evaluation: execution.retrieval_evaluation || null,
      workflow_resumed_at: new Date().toISOString(),
    };

    await saveExecutionRecord(req.dbUser.id, executionId, updated);
    appCache.invalidateDocument(req.dbUser.id, executionId);
    res.json(decorateExecution(updated));
  } catch (err) {
    if (err?.code === 'DUPLICATE_EXECUTION' || err?.status === 409) {
      return res.status(409).json({ detail: err.message || 'Duplicate workflow execution prevented.' });
    }
    sendDbError(res, err, 'Could not resume the six-agent workflow.');
  }
});

app.post('/api/documents/:executionId/disagreements/review', requireAuth, createRateLimiter('mutation'), async (req, res) => {
  const { executionId } = req.params;
  const disagreementId = String(req.body?.disagreement_id || '').trim();
  const itemId = req.body?.item_id ? String(req.body.item_id).trim() : null;
  const nextStatus = req.body?.status === 'open' ? 'open' : 'reviewed';
  const note = String(req.body?.note || '').trim().slice(0, 1000);
  if (!disagreementId) {
    return res.status(422).json({ detail: 'disagreement_id is required.' });
  }
  try {
    const execution = await getExecutionRecord(req.dbUser.id, executionId);
    if (!execution) return res.status(404).json({ detail: 'Execution was not found.' });
    const entry = {
      ...(req.body?.review_id ? { review_id: String(req.body.review_id).trim().slice(0, 128) } : {}),
      disagreement_id: disagreementId,
      item_id: itemId,
      status: nextStatus,
      note,
      reviewed_by: req.dbUser.displayName || req.dbUser.email || 'Analyst',
      reviewer_uid: req.user.uid,
      reviewed_at: new Date().toISOString(),
    };
    const saved = await recordDisagreementReview(req.dbUser.id, executionId, entry);
    const reviews = await listDisagreementReviews(req.dbUser.id, executionId);
    const updated = {
      ...execution,
      analyst_reviews: reviews,
    };
    // Keep original extracted values strictly untouched; only sync audit record & recompute verification overlay.
    updated.evidence_verification = enrichEvidenceVerification(updated);
    await saveExecutionRecord(req.dbUser.id, executionId, updated);
    appCache.invalidateDocument(req.dbUser.id, executionId);
    res.json({
      status: 'success',
      review: saved,
      duplicate_prevented: Boolean(saved?.duplicate_prevented),
      persistence: isDbConfigured ? 'postgresql' : 'in_memory',
      analyst_reviews: reviews,
      evidence_verification: updated.evidence_verification,
      analyst_explanations: decorateExecution(updated).analyst_explanations,
    });
  } catch (err) {
    if (err?.status === 403 || err?.status === 404 || err?.status === 409) {
      return res.status(err.status).json({ detail: err.message || 'Could not save analyst review status.' });
    }
    sendDbError(res, err, 'Could not save analyst review status.');
  }
});

app.post('/api/documents/:executionId/retrieval-evaluation/run', requireAuth, createRateLimiter('evaluation', { timeoutMs: 60000 }), async (req, res) => {
  const { executionId } = req.params;
  const topK = Math.max(1, Math.min(Number(req.body?.top_k) || 5, 20));
  const mode = ['hybrid', 'vector', 'bm25'].includes(req.body?.mode) ? req.body.mode : 'hybrid';
  try {
    const execution = await getExecutionRecord(req.dbUser.id, executionId);
    if (!execution) return res.status(404).json({ detail: 'Execution was not found.' });
    const metrics = (execution.validated_extraction?.metrics || execution.extraction?.metrics || [])
      .filter((m) => m && m.name && (m.page !== null || m.sheet !== null));
    const seen = new Set();
    const testCases = [];
    for (const m of metrics) {
      const label = String(m.name).replace(/_/g, ' ');
      const k = `${label}|${m.page ?? m.sheet}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const tc = {
        query: `${label} ${m.period || ''}`.trim(),
        filters: { document_id: executionId },
      };
      if (m.period) tc.expected_period = String(m.period);
      if (m.reporting_scope && m.reporting_scope !== 'unknown') tc.expected_scope = String(m.reporting_scope);
      if (m.page !== null && m.page !== undefined) tc.expected_pages = [Number(m.page)];
      else if (m.sheet) tc.expected_sheets = [String(m.sheet)];
      if (m.source_text || m.evidence) {
        tc.expected_evidence = [String(m.source_text || m.evidence).slice(0, 80)];
      }
      testCases.push(tc);
      if (testCases.length >= 6) break;
    }
    if (!testCases.length) {
      return res.status(422).json({
        detail: 'No cited metrics with page or sheet references are available to run automatic retrieval evaluation on this document.',
      });
    }
    const report = await evaluateRetrieval(testCases, {
      userId: req.dbUser.id,
      topK,
      mode,
    });
    const savedEval = {
      ...report,
      top_k: topK,
      mode,
      evaluated_at: new Date().toISOString(),
      source: 'document_derived_queries',
    };
    const updated = { ...execution, retrieval_evaluation: savedEval };
    await saveExecutionRecord(req.dbUser.id, executionId, updated);
    res.json(savedEval);
  } catch (err) {
    sendDbError(res, err, 'Retrieval evaluation failed.');
  }
});

app.get('/api/documents/:executionId/reports/preview', requireAuth, async (req, res) => {
  const { executionId } = req.params;
  const agent = req.query.agent && AGENTS.has(String(req.query.agent)) ? String(req.query.agent) : 'complete';
  const includeEvaluation = parseBoolFlag(req.query.include_evaluation, true);
  try {
    const result = await getExecutionRecord(req.dbUser.id, executionId);
    if (!result) return res.status(404).json({ detail: 'Execution was not found.' });
    res.json(buildReportDocument(result, { agent, includeEvaluation }));
  } catch (err) {
    sendDbError(res, err, 'Could not build report preview from the stored execution.');
  }
});

app.get('/api/documents/:executionId/reports/:agent', requireAuth, createRateLimiter('report', { timeoutMs: 60000 }), async (req, res) => {
  const { executionId, agent } = req.params;
  if (!AGENTS.has(agent)) return res.status(404).json({ detail: 'Report section not found' });
  const includeEvaluation = parseBoolFlag(req.query.include_evaluation, true);
  try {
    const result = await getExecutionRecord(req.dbUser.id, executionId);
    if (!result) return res.status(404).json({ detail: 'Execution was not found.' });
    const content = await renderPdf(result, agent, { includeEvaluation });
    const filename = safeFilename(result, agent, 'pdf');
    const telemetry = await recordGeneratedReport(req.dbUser.id, executionId, agent, 'pdf', filename, content.length);
    const inline = req.query.inline === 'true' || req.query.inline === '1';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    if (telemetry && !telemetry.recorded && telemetry.warning) {
      res.setHeader('X-MarketPulse-Telemetry-Warning', telemetry.warning);
    }
    res.send(content);
  } catch (err) {
    sendDbError(res, err, 'Could not generate this report from the stored execution.');
  }
});

app.get('/api/documents/:executionId/exports/:agent.json', requireAuth, createRateLimiter('report', { timeoutMs: 30000 }), async (req, res) => {
  const { executionId, agent } = req.params;
  if (!AGENTS.has(agent)) return res.status(404).json({ detail: 'Report section not found' });
  const includeEvaluation = parseBoolFlag(req.query.include_evaluation, true);
  try {
    const result = await getExecutionRecord(req.dbUser.id, executionId);
    if (!result) return res.status(404).json({ detail: 'Execution was not found.' });
    const filename = safeFilename(result, agent, 'json');
    const body = JSON.stringify(agentPayload(result, agent, { includeEvaluation }), null, 2);
    const telemetry = await recordGeneratedReport(req.dbUser.id, executionId, agent, 'json', filename, Buffer.byteLength(body, 'utf8'));
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    if (telemetry && !telemetry.recorded && telemetry.warning) {
      res.setHeader('X-MarketPulse-Telemetry-Warning', telemetry.warning);
    }
    res.send(body);
  } catch (err) {
    sendDbError(res, err, 'Could not export JSON from the stored execution.');
  }
});

app.get('/api/documents/:executionId/exports/extraction.csv', requireAuth, createRateLimiter('report', { timeoutMs: 30000 }), async (req, res) => {
  try {
    const result = await getExecutionRecord(req.dbUser.id, req.params.executionId);
    if (!result) return res.status(404).json({ detail: 'Execution was not found.' });
    const filename = safeFilename(result, 'extraction', 'csv');
    const csv = buildCsv(result);
    const telemetry = await recordGeneratedReport(req.dbUser.id, req.params.executionId, 'extraction', 'csv', filename, Buffer.byteLength(csv, 'utf8'));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    if (telemetry && !telemetry.recorded && telemetry.warning) {
      res.setHeader('X-MarketPulse-Telemetry-Warning', telemetry.warning);
    }
    res.send(csv);
  } catch (err) {
    sendDbError(res, err, 'Could not export CSV from the stored execution.');
  }
});

app.post('/api/documents/upload', requireAuth, createRateLimiter('upload', { timeoutMs: 120000 }), (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ detail: 'File exceeds the 25 MB limit.' });
    }
    if (err) return res.status(400).json({ detail: err.message });
    next();
  });
}, async (req, res) => {
  const started = Date.now();
  const file = req.file;
  if (!file) return res.status(400).json({ detail: 'No file was uploaded.' });
  if (!file.buffer || file.buffer.length === 0) {
    return res.status(400).json({ detail: 'Uploaded file is empty.' });
  }
  const originalName = path.basename(file.originalname || 'document');
  const ext = path.extname(originalName).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    return res.status(400).json({ detail: 'Only PDF, XLSX and CSV files are supported.' });
  }

  const executionId = `${crypto.randomUUID().replace(/-/g, '')}${ext}`;
  const uploadedAt = new Date().toISOString();
  const contentHash = crypto.createHash('sha256').update(file.buffer).digest('hex');

  const sessionId = typeof req.body?.session_id === 'string' && req.body.session_id.trim()
    ? req.body.session_id.trim()
    : null;

  try {
    const cached = await getExecutionByHash(req.dbUser.id, contentHash);
    if (cached) {
      await recordCacheEvent(true, cached.execution_id, req.dbUser.id);
      const durationSec = (Date.now() - started) / 1000;
      await recordDurationEvent(cached.execution_id, durationSec, req.dbUser.id);
      const usageStats = await getUsageStats(cached.execution_id, req.dbUser.id);
      const result = {
        ...cached,
        duplicate_upload: true,
        duplicate_of: cached.execution_id,
        uploaded_filename: originalName,
        duplicate_detected_at: uploadedAt,
        message: `Identical document content was already processed; saved ${storageLabel()} analysis outputs were reused without overwriting original metadata.`,
        usage_stats: usageStats,
        api_usage: usageStats,
      };
      return res.json(decorateExecution(result));
    }

    await recordCacheEvent(false, executionId, req.dbUser.id);
    const extracted = await parseDocumentBuffer(file.buffer, originalName);
    const pipeline = await orchestrateDocument(extracted, executionId, { userId: req.dbUser.id });

    // Optional FastAPI sidecar enrichment (persist_db=false prevents duplicate/conflicting DB writes).
    // Node.js remains the single authoritative persistence & orchestration owner.
    const pyRes = await extractWithPython(file.buffer, originalName, {
      companyName: extracted?.document_metadata?.company_name || '',
      userId: req.dbUser.id,
      contentHash,
    });
    const pythonExtraction = pyRes.ok
      ? {
          status: 'enriched',
          engine: pyRes.data.engine,
          python_document_id: pyRes.data.python_document_id,
          classification: pyRes.data.classification,
          table_count: pyRes.data.table_count,
          chunk_count: pyRes.data.chunk_count,
          verified_observations: pyRes.data.verified_observations,
          review_queue_count: pyRes.data.review_queue_count,
          observations: pyRes.data.observations,
          warnings: pyRes.data.warnings,
          latency_ms: pyRes.latencyMs,
          attempts: pyRes.attempts,
          persisted_by_python: pyRes.data.persisted_rows,
        }
      : {
          status: pyRes.errorType === 'auth_failed' ? 'auth_failed' : pyRes.skipped ? 'skipped' : 'unavailable',
          error_type: pyRes.errorType,
          error: pyRes.error,
          latency_ms: pyRes.latencyMs || 0,
          attempts: pyRes.attempts || 0,
          persisted_by_python: 0,
        };

    const pipelineStatus = pipeline.orchestration_status || 'partial';
    const durationSec = (Date.now() - started) / 1000;
    await recordDurationEvent(executionId, durationSec, req.dbUser.id);
    const usageStats = await getUsageStats(executionId, req.dbUser.id);

    const result = {
      status: pipelineStatus === 'success' ? 'success' : pipelineStatus === 'partial' ? 'partial' : 'failed',
      message: pipelineStatus === 'success'
        ? `Document uploaded; processing completed and saved to ${storageLabel()}.`
        : `Document uploaded; processing returned partial results and saved to ${storageLabel()}.`,
      execution_id: executionId,
      session_id: sessionId,
      filename: originalName,
      report_status: 'available',
      report: { status: 'available', formats: ['pdf', 'json', 'csv'] },
      upload_timestamp: uploadedAt,
      file_type: extracted.file_type,
      character_count: extracted.character_count,
      document_processing_status: 'success',
      saved_file: executionId,
      content_preview: extracted.content.slice(0, 3000),
      semantic_content_preview: extracted.semantic_content.slice(0, 3000),
      pages: extracted.pages,
      sheets: extracted.sheets,
      tables: extracted.tables,
      table_count: extracted.table_count,
      document_metadata: extracted.document_metadata,
      document_warnings: extracted.warnings,
      python_extraction: pythonExtraction,
      ...pipeline,
      workflow: compactWorkflowForStorage(pipeline.workflow),
      analysis_note: isDbConfigured
        ? 'Analysis is consolidated from source-backed extraction, red-flag findings, and persistent PostgreSQL pgvector hybrid retrieval context.'
        : 'Analysis is consolidated from source-backed extraction, red-flag findings, and in-memory BM25 lexical retrieval (PostgreSQL/pgvector not configured).',
      vector_database: vectorDbMode(),
      persistence: persistenceMode(),
      source_info: [
        {
          filename: originalName,
          pages: extracted.pages.map((p) => p.page),
          sheets: extracted.sheets.map((s) => s.sheet_name),
        },
      ],
      usage_stats: usageStats,
      api_usage: usageStats,
    };

    await saveExecutionRecord(req.dbUser.id, executionId, result, contentHash, sessionId);
    appCache.invalidateUser(req.dbUser.id);
    res.json(decorateExecution(result));
  } catch (err) {
    const isDbErr = Boolean(err.message?.includes('Database'));
    const isClientValidation = /Invalid |Only PDF|empty|exceeds/i.test(String(err.message || ''));
    if (isDbErr || !isClientValidation) {
      console.error('Document upload processing failed:', err.message);
    } else {
      console.warn('Rejected invalid document upload:', err.message);
    }
    res.status(isDbErr ? 500 : 422).json({
      detail: isDbErr
        ? 'Database operation failed while saving this document analysis.'
        : `Could not process this document: ${redactSecrets(err.message)}`,
    });
  }
});

// ============================================================
// Comparison Routes (Authenticated, PostgreSQL-backed)
// ============================================================
function eligibleFromExecution(result) {
  const metrics = result?.validated_extraction?.metrics;
  if (!Array.isArray(metrics) || !metrics.length) return null;
  const meta = result.document_metadata || {};
  const company = meta.company_name || meta.company || result.company_name || result.company || null;
  const periodMap = new Map();
  for (const m of metrics) {
    const resolved = resolveReportingPeriod(m.reporting_period || m.period || '', m.source_text || m.evidence || '');
    if (!resolved.valid || resolved.frequency !== 'annual') continue;
    if (!periodMap.has(resolved.canonical_id)) periodMap.set(resolved.canonical_id, resolved);
  }
  const periods = [...periodMap.values()]
    .sort((a, b) => {
      if (a.end_date && b.end_date && a.end_date !== b.end_date) return a.end_date.localeCompare(b.end_date);
      return (a.fiscal_year || 0) - (b.fiscal_year || 0);
    })
    .map((p) => p.display_label);
  const scopes = [...new Set(metrics.map((m) => m.reporting_scope).filter((s) => s === 'standalone' || s === 'consolidated'))].sort();
  return {
    document_id: result.execution_id,
    filename: result.filename || 'Uploaded document',
    company_name: company ? String(company).trim() : null,
    company_identity_source: company ? 'document_metadata' : null,
    periods,
    scopes,
    has_unknown_scope: metrics.some((m) => !m.reporting_scope || m.reporting_scope === 'unknown'),
    metric_count: metrics.length,
    validation_status: result.validation_status || 'unknown',
    orchestration_status: result.orchestration_status || result.status || 'unknown',
  };
}

app.get('/api/comparison/documents', requireAuth, async (req, res) => {
  try {
    const items = await listExecutionRecords(req.dbUser.id);
    const docs = items.map(eligibleFromExecution).filter((item) => item?.document_id);
    res.json({ documents: docs, persistence: persistenceMode() });
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/comparison/year-over-year/:executionId', requireAuth, createRateLimiter('query', { timeoutMs: 30000 }), async (req, res) => {
  try {
    const execution = await getExecutionRecord(req.dbUser.id, req.params.executionId);
    if (!execution) return res.status(404).json({ detail: 'This analysis execution is not available.' });
    const options = {
      previousPeriod: req.query.previous_period ? String(req.query.previous_period) : undefined,
      currentPeriod: req.query.current_period ? String(req.query.current_period) : undefined,
      scope: req.query.scope ? String(req.query.scope) : undefined,
    };
    const result = compareLatestYears(execution, options);
    result.comparison_kind = 'year_over_year';
    result.execution_id = req.params.executionId;
    result.analyst_explanation = buildYoYExplanation(result, result.company_name);
    const cacheKey = `yoy:${req.dbUser.id}:${req.params.executionId}:${options.previousPeriod || 'auto'}:${options.currentPeriod || 'auto'}:${options.scope || 'auto'}`;
    const stableId = crypto.createHash('sha256').update(cacheKey).digest('hex');
    result.configuration = {
      execution_id: req.params.executionId,
      previous_period: result.previous_period,
      current_period: result.current_period,
      scope: result.selected_scope,
      method: options.previousPeriod && options.currentPeriod ? 'user_selected_periods' : 'deterministic_latest_two_validated_periods',
    };
    result.comparison_id = await saveComparisonRecord(req.dbUser.id, result, stableId);
    res.json(result);
  } catch (err) {
    sendDbError(res, err);
  }
});

app.post('/api/comparison/compare', requireAuth, createRateLimiter('query', { timeoutMs: 30000 }), async (req, res) => {
  const p = req.body || {};
  const rawMode = p.mode === undefined || p.mode === null || p.mode === '' ? 'companies' : String(p.mode).trim();
  if (rawMode !== 'companies' && rawMode !== 'periods') {
    return res.status(422).json({ detail: 'Comparison mode must be "companies" or "periods".' });
  }
  const mode = rawMode;
  if (!p.left_document_id) return res.status(422).json({ detail: 'left_document_id is required.' });
  try {
    const leftResult = await getExecutionRecord(req.dbUser.id, String(p.left_document_id));
    if (!leftResult) return res.status(404).json({ detail: 'The first document result was not found.' });
    let rightResult = null;
    if (p.right_document_id) {
      rightResult = await getExecutionRecord(req.dbUser.id, String(p.right_document_id));
      if (!rightResult) return res.status(404).json({ detail: 'The second document result was not found.' });
    }
    if (mode === 'companies' && (!rightResult || p.left_document_id === p.right_document_id)) {
      return res.status(422).json({ detail: 'Company comparison requires two different documents.' });
    }
    if (mode === 'companies' && !p.period) {
      return res.status(422).json({ detail: 'Company comparison requires a shared reporting period.' });
    }
    if (mode === 'periods' && (!p.previous_period || !p.current_period || p.previous_period === p.current_period)) {
      return res.status(422).json({ detail: 'Period comparison requires two different reporting periods.' });
    }

    const leftEligible = eligibleFromExecution(leftResult);
    const rightEligible = rightResult ? eligibleFromExecution(rightResult) : null;
    const leftName = (p.left_company_name || leftEligible?.company_name || '').trim();
    const rightName = (p.right_company_name || rightEligible?.company_name || leftName).trim();

    const result = compareFinancialResults({
      mode,
      left: {
        execution_id: leftResult.execution_id,
        label: leftResult.filename || 'Uploaded document',
        identity: {
          company_name: leftName,
          human_confirmed: Boolean(p.confirm_company_identity || leftEligible?.company_name),
          source: leftEligible?.company_name ? 'document_metadata' : 'user_attestation',
        },
        result: { validated_extraction: leftResult.validated_extraction || {} },
      },
      right: rightResult
        ? {
            execution_id: rightResult.execution_id,
            label: rightResult.filename || 'Uploaded document',
            identity: {
              company_name: rightName,
              human_confirmed: Boolean(p.confirm_company_identity || rightEligible?.company_name),
              source: rightEligible?.company_name ? 'document_metadata' : 'user_attestation',
            },
            result: { validated_extraction: rightResult.validated_extraction || {} },
          }
        : null,
      period: p.period || null,
      previousPeriod: p.previous_period || null,
      currentPeriod: p.current_period || null,
      scope: p.scope || null,
    });

    result.analyst_explanation = buildPeerExplanation(result);
    const safeConfiguration = {
      mode,
      left_document_id: String(p.left_document_id),
      right_document_id: p.right_document_id ? String(p.right_document_id) : null,
      period: p.period ? String(p.period) : null,
      previous_period: p.previous_period ? String(p.previous_period) : null,
      current_period: p.current_period ? String(p.current_period) : null,
      scope: p.scope ? String(p.scope) : null,
      confirm_company_identity: Boolean(p.confirm_company_identity),
    };
    const comparisonId = await saveComparisonRecord(req.dbUser.id, {
      ...result,
      comparison_kind: 'peer',
      document_ids: [String(p.left_document_id), ...(p.right_document_id ? [String(p.right_document_id)] : [])],
      configuration: safeConfiguration,
    });
    result.comparison_id = comparisonId;
    res.json(result);
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/comparison/results', requireAuth, async (req, res) => {
  const kind = req.query.kind ? String(req.query.kind) : null;
  if (kind && !['peer', 'year_over_year'].includes(kind)) {
    return res.status(400).json({ detail: 'Comparison kind must be peer or year_over_year.' });
  }
  try {
    const comparisons = await listComparisonRecords(req.dbUser.id, { comparisonKind: kind, limit: req.query.limit });
    res.json({ comparisons, persistence: persistenceMode() });
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/comparison/results/:comparisonId', requireAuth, async (req, res) => {
  try {
    const result = await getComparisonRecord(req.dbUser.id, req.params.comparisonId);
    if (!result) return res.status(404).json({ detail: 'Comparison result is not available.' });
    res.json(result);
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/comparison/results/:comparisonId/evidence', requireAuth, async (req, res) => {
  try {
    const result = await getComparisonRecord(req.dbUser.id, req.params.comparisonId);
    if (!result) return res.status(404).json({ detail: 'Comparison result is not available.' });
    res.json({
      comparison_id: req.params.comparisonId,
      evidence: (result.comparisons || []).map((row) => ({
        metric: row.metric,
        status: row.status,
        left: row.left,
        right: row.right,
      })),
    });
  } catch (err) {
    sendDbError(res, err);
  }
});

// ============================================================
// AI Analysis & ChartBot (Authenticated)
// ============================================================
app.post('/api/ai/analyze', requireAuth, createRateLimiter('llm', { timeoutMs: 60000 }), async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (text.length < 10) return res.status(422).json({ detail: 'Please provide at least 10 characters of text.' });
  try {
    const response = await complete(null, 'analysis', {
      messages: [
        { role: 'system', content: 'Analyze the supplied financial text concisely using only stated facts.' },
        { role: 'user', content: text.slice(0, 20000) },
      ],
      temperature: 0.2,
      maxCompletionTokens: 1000,
      userId: req.dbUser.id,
      cacheable: true,
    });
    res.json({
      status: 'success',
      analysis: response.text,
      provider: response.provider,
      model: response.model,
      fallback_occurred: Boolean(response.fallback_occurred),
      cache_hit: Boolean(response.cache_hit),
    });
  } catch (err) {
    if (err instanceof AIRoutingError) {
      return res.status(503).json({ detail: 'AI analysis is unavailable. Configure GROQ_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY.' });
    }
    res.status(502).json({ detail: 'AI analysis failed across the configured provider route.' });
  }
});

app.post('/api/ai/chat', requireAuth, createRateLimiter('chat', { timeoutMs: 60000 }), async (req, res) => {
  const question = String(req.body?.question || '').trim();
  const executionId = req.body?.execution_id ? String(req.body.execution_id) : null;
  if (question.length < 2) return res.status(422).json({ detail: 'Question must be at least 2 characters.' });

  if (executionId) {
    try {
      const execution = await getExecutionRecord(req.dbUser.id, executionId);
      if (!execution) return res.status(404).json({ detail: 'The selected analysis was not found.' });
      if (hasConfiguredProvider()) {
        try {
          const evidence = {
            document: { execution_id: execution.execution_id, filename: execution.filename },
            validated_metrics: (execution.validated_extraction?.metrics || []).slice(0, 120),
            calculations: (execution.validated_extraction?.calculations || []).slice(0, 60),
            red_flags: (execution.red_flags?.findings || []).slice(0, 40),
            evaluation: execution.evaluation || {},
            analysis: String(execution.analysis || '').slice(0, 8000),
          };
          const response = await complete(executionId, 'analysis', {
            messages: [
              {
                role: 'system',
                content: 'You are MarketPulse ChartBot. Answer only from the supplied saved execution JSON. Never invent figures. Include period, scope, and source page/sheet when available. This is financial information, not investment advice.',
              },
              { role: 'user', content: `${JSON.stringify(evidence)}\n\nUser question: ${question}` },
            ],
            temperature: 0.2,
            maxCompletionTokens: 1200,
            userId: req.dbUser.id,
          });
          return res.json({
            status: 'success',
            answer: response.text,
            execution_id: executionId,
            source_mode: 'saved_execution',
            provider: response.provider,
          });
        } catch {
          // Fallback to deterministic evidence answer
        }
      }
      return res.json({
        status: 'success',
        answer: buildGroundedFallbackAnswer(execution, question),
        execution_id: executionId,
        source_mode: 'saved_execution',
        provider: 'deterministic_evidence',
      });
    } catch (err) {
      return sendDbError(res, err);
    }
  }

  if (hasConfiguredProvider()) {
    try {
      const response = await complete(null, 'help', {
        messages: [
          {
            role: 'system',
            content: 'You are MarketPulse ChartBot, the help assistant for the MarketPulse website. Explain navigation, PDF/XLSX/CSV uploads, sessions, analysis, comparison, and report downloads.',
          },
          { role: 'user', content: question },
        ],
        temperature: 0.2,
        maxCompletionTokens: 800,
        userId: req.dbUser.id,
      });
      return res.json({
        status: 'success',
        answer: response.text,
        execution_id: null,
        source_mode: 'website_help',
        provider: response.provider,
      });
    } catch {
      // Fallback to built-in website help
    }
  }
  res.json({
    status: 'success',
    answer: buildWebsiteHelpAnswer(question),
    execution_id: null,
    source_mode: 'website_help',
    provider: 'built_in_help',
  });
});

// ============================================================
// Research Chat (RAG + Persistent PostgreSQL History)
// ============================================================
async function generateResearchAnswer(userId, executionId, question, history) {
  const execution = await getExecutionRecord(userId, executionId);
  if (!execution) {
    const err = new Error('Selected document analysis was not found.');
    err.status = 404;
    throw err;
  }
  const searchOut = await vectorStore.search(question, {
    userId,
    filters: { document_id: executionId },
    topK: 6,
    mode: 'hybrid',
  });
  const chunks = searchOut.results || [];
  const citedChunks = chunks.map((chunk, i) => ({
    id: `S${i + 1}`,
    document_id: chunk.document_id || executionId,
    source: chunk.source || execution.filename || 'Uploaded document',
    section: chunk.section || 'Document',
    section_heading: chunk.section_heading || '',
    section_type: chunk.section_type || 'general',
    table_id: chunk.table_id || null,
    table_title: chunk.table_title || chunk.section_heading || null,
    table_group_id: chunk.table_group_id || null,
    continued_from_page: chunk.continued_from_page ?? null,
    column_headings: Array.isArray(chunk.column_headings) ? chunk.column_headings : [],
    row_headings: Array.isArray(chunk.row_headings) ? chunk.row_headings : [],
    row_label: chunk.row_label || null,
    column_label: chunk.column_label || null,
    original_value: chunk.original_value ?? null,
    source_type: chunk.source_type || chunk.section_type || null,
    extraction_confidence: chunk.extraction_confidence ?? null,
    evidence_authority: chunk.evidence_authority || null,
    value_type: chunk.value_type || null,
    structured_table: chunk.structured_table || null,
    supporting_evidence: chunk.supporting_evidence || null,
    is_table: Boolean(chunk.is_table),
    currency: chunk.currency || '',
    unit: chunk.unit || '',
    periods: Array.isArray(chunk.periods) ? chunk.periods : [],
    page: chunk.page ?? null,
    sheet: chunk.sheet ?? null,
    reporting_scope: chunk.reporting_scope || 'unknown',
    score: chunk.score,
    cosine_similarity: chunk.cosine_similarity,
    bm25_score: chunk.bm25_score,
    exact_numeric_score: chunk.exact_numeric_score ?? 0,
    matched_numbers: Array.isArray(chunk.matched_numbers) ? chunk.matched_numbers : [],
    matched_periods: Array.isArray(chunk.matched_periods) ? chunk.matched_periods : [],
    scope_match: chunk.scope_match || 'neutral',
    table_boost: chunk.table_boost ?? 0,
    text: chunk.text || '',
  }));

  const reconstructed = reconstructFinancialContext({
    retrievedChunks: citedChunks,
    validatedMetrics: execution.validated_extraction?.metrics || [],
    filename: execution.filename || 'Uploaded document',
    documentId: executionId,
    maxMetrics: 120,
  });

  let answer = '';
  let provider = 'deterministic_evidence';

  if (hasConfiguredProvider()) {
    try {
      const messages = [
        {
          role: 'system',
          content: 'You are MarketPulse, an evidence-grounded financial research assistant. Answer using ONLY the supplied verified financial metrics, structured tables, and reconstructed source passages. Cite passages as [S1], etc. For EVERY financial figure, state its exact source reference: document, page/sheet, table, row, column, original value, currency, unit, financial year, reporting scope (consolidated/standalone), and verification status. NEVER invent numbers, extrapolate, or make unsupported financial claims. If evidence is missing, state that verified evidence is unavailable.',
        },
        ...history.slice(-10).map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 4000) })),
        {
          role: 'user',
          content: JSON.stringify({
            saved_financial_analysis: {
              document: { execution_id: execution.execution_id, filename: execution.filename },
              validated_metrics_context: reconstructed.formatted_metrics_block,
              validated_metrics_structured: reconstructed.structured_metrics,
              calculations: (execution.validated_extraction?.calculations || []).slice(0, 60),
              red_flags: (execution.red_flags?.findings || []).slice(0, 40),
            },
            retrieved_source_passages: reconstructed.reconstructed_passages.map((p) => ({
              id: p.id,
              context_header: p.context_header,
              supporting_evidence: p.supporting_evidence,
              structured_table: p.structured_table || null,
              source: p.source,
              section: p.section,
              page: p.page,
              sheet: p.sheet,
              table: p.table_title,
              table_id: p.table_id,
              column_headings: p.column_headings,
              row_headings: p.row_headings,
              reporting_scope: p.reporting_scope,
              is_table: p.is_table,
              reconstructed_text: p.reconstructed_text,
            })),
            question,
          }),
        },
      ];
      const response = await complete(executionId, 'research', {
        messages,
        temperature: 0.1,
        maxCompletionTokens: 1500,
        userId,
      });
      answer = response.text;
      provider = response.provider;
    } catch {
      answer = buildGroundedFallbackAnswer(execution, question, citedChunks);
    }
  } else {
    answer = buildGroundedFallbackAnswer(execution, question, citedChunks);
  }

  const claimVerification = auditGeneratedClaims(answer, {
    validatedMetrics: execution.validated_extraction?.metrics || [],
    calculations: execution.validated_extraction?.calculations || [],
    retrievedPassages: citedChunks,
  });
  if (claimVerification.verification_status === 'NEEDS_REVIEW') {
    const noticeParts = [];
    if (claimVerification.unsupported_claims.length) {
      noticeParts.push(`unsupported figure(s): ${claimVerification.unsupported_claims.join(', ')}`);
    }
    if (claimVerification.invalid_citations?.length) {
      noticeParts.push(`invalid citation reference(s): ${claimVerification.invalid_citations.join(', ')}`);
    }
    if (claimVerification.citation_mismatches?.length) {
      noticeParts.push(`citation-to-claim mismatch(es): ${claimVerification.citation_mismatches.map((m) => m.figure).join(', ')}`);
    }
    if (claimVerification.conflicting_evidence?.length) {
      noticeParts.push(`conflicting evidence on ${claimVerification.conflicting_evidence.map((c) => `${c.metric} (${c.period})`).join(', ')}`);
    }
    if (noticeParts.length) {
      answer = `${answer}\n\n[Verification Status: NEEDS_REVIEW — ${noticeParts.join('; ')}. Verify against cited source pages before relying on these figures.]`;
    }
  }

  return {
    status: claimVerification.verification_status === 'NEEDS_REVIEW' ? 'needs_review' : 'success',
    verification_status: claimVerification.verification_status,
    agent: 'research',
    execution_id: executionId,
    provider,
    answer,
    citations: citedChunks.map((c) => ({
      id: c.id,
      document_id: c.document_id,
      source: c.source,
      section: c.section,
      table: c.table_title,
      table_id: c.table_id,
      row: c.row_label,
      column: c.column_label,
      original_value: c.original_value,
      column_headings: c.column_headings,
      row_headings: c.row_headings,
      continued_from_page: c.continued_from_page,
      page: c.page,
      sheet: c.sheet,
      section_type: c.section_type,
      source_type: c.source_type,
      extraction_confidence: c.extraction_confidence,
      evidence_authority: c.evidence_authority,
      value_type: c.value_type,
      periods: c.periods,
      currency: c.currency,
      unit: c.unit,
      is_table: c.is_table,
      reporting_scope: c.reporting_scope,
      score: c.score,
      cosine_similarity: c.cosine_similarity,
      matched_numbers: c.matched_numbers,
      matched_periods: c.matched_periods,
      scope_match: c.scope_match,
      supporting_evidence: c.supporting_evidence,
      structured_table: c.structured_table,
    })),
    rag: {
      status: citedChunks.length ? 'success' : 'unavailable_or_no_matches',
      retrieval_mode: searchOut.retrieval_mode,
      vector_used: searchOut.vector_used,
      semantic_search_active: Boolean(searchOut.semantic_search_active),
      embedding_status: searchOut.embedding_status || null,
      embedding_error: searchOut.embedding_error || null,
      embedding_model: searchOut.embedding_model,
      retrieved_chunks: citedChunks.length,
      exact_numeric_matches: searchOut.exact_numeric_matches || 0,
      context_reconstructed: true,
      claim_verification: claimVerification,
      retrieval_signals: {
        exact_numeric_matches: searchOut.exact_numeric_matches || 0,
        retrieval_mode: searchOut.retrieval_mode,
        table_chunks_retrieved: citedChunks.filter((c) => c.is_table).length,
      },
      persistence: searchOut.persistence || vectorDbMode(),
    },
    source_execution: { filename: execution.filename, execution_id: executionId },
  };
}

app.get('/api/rag/stats', requireAuth, async (req, res) => {
  try {
    const stats = await vectorStore.stats(req.dbUser.id);
    res.json(stats);
  } catch (err) {
    sendDbError(res, err, 'Failed to read RAG statistics.');
  }
});

app.post('/api/research/search', requireAuth, createRateLimiter('query', { timeoutMs: 30000 }), async (req, res) => {
  const query = String(req.body?.query || '').trim();
  if (query.length < 2) return res.status(422).json({ detail: 'Query must be at least 2 characters.' });
  const rawFilters = req.body?.filters && typeof req.body.filters === 'object' ? req.body.filters : {};
  const filters = {};
  if (rawFilters.document_id) filters.document_id = String(rawFilters.document_id).trim();
  if (rawFilters.execution_id) filters.execution_id = String(rawFilters.execution_id).trim();
  if (rawFilters.company_name) filters.company_name = String(rawFilters.company_name).trim();
  if (rawFilters.period) filters.period = String(rawFilters.period).trim();
  if (rawFilters.reporting_scope && ['consolidated', 'standalone', 'unknown'].includes(String(rawFilters.reporting_scope).trim().toLowerCase())) {
    filters.reporting_scope = String(rawFilters.reporting_scope).trim().toLowerCase();
  }
  if (rawFilters.section_type) filters.section_type = String(rawFilters.section_type).trim().toLowerCase();
  if (rawFilters.table_id) filters.table_id = String(rawFilters.table_id).trim();
  if (rawFilters.is_table === true || rawFilters.is_table === false) filters.is_table = rawFilters.is_table;
  if (rawFilters.page_min !== undefined && Number.isFinite(Number(rawFilters.page_min))) filters.page_min = Number(rawFilters.page_min);
  if (rawFilters.page_max !== undefined && Number.isFinite(Number(rawFilters.page_max))) filters.page_max = Number(rawFilters.page_max);
  const topK = Math.max(1, Math.min(Number(req.body?.top_k) || 6, 30));
  const mode = ['hybrid', 'vector', 'bm25'].includes(req.body?.mode) ? req.body.mode : 'hybrid';
  try {
    const targetDocId = filters.document_id || filters.execution_id;
    if (targetDocId) {
      const owned = await getExecutionRecord(req.dbUser.id, String(targetDocId));
      if (!owned) return res.status(404).json({ detail: 'Selected document analysis was not found.' });
    }
    const out = await vectorStore.search(query, {
      userId: req.dbUser.id,
      filters,
      topK,
      mode,
    });
    res.json({ status: 'success', query, ...out });
  } catch (err) {
    sendDbError(res, err, 'Search failed.');
  }
});

app.post('/api/research/evaluate', requireAuth, createRateLimiter('evaluation', { timeoutMs: 60000 }), async (req, res) => {
  const testCases = req.body?.test_cases;
  if (!Array.isArray(testCases) || !testCases.length) {
    return res.status(422).json({ detail: 'test_cases must be a non-empty array.' });
  }
  const topK = Math.max(1, Math.min(Number(req.body?.top_k) || 5, 20));
  const mode = ['hybrid', 'vector', 'bm25'].includes(req.body?.mode) ? req.body.mode : 'hybrid';
  try {
    const checkedIds = new Set();
    for (const tc of testCases) {
      const targetDocId = tc?.filters?.document_id || tc?.filters?.execution_id;
      if (targetDocId) {
        const idStr = String(targetDocId);
        if (!checkedIds.has(idStr)) {
          const owned = await getExecutionRecord(req.dbUser.id, idStr);
          if (!owned) return res.status(404).json({ detail: 'One or more referenced documents were not found.' });
          checkedIds.add(idStr);
        }
      }
    }
    const report = await evaluateRetrieval(testCases, {
      userId: req.dbUser.id,
      topK,
      mode,
    });
    res.json(report);
  } catch (err) {
    sendDbError(res, err, 'Evaluation failed.');
  }
});

app.post('/api/research/ask', requireAuth, createRateLimiter('chat', { timeoutMs: 60000 }), async (req, res) => {
  const { execution_id, question } = req.body || {};
  if (!execution_id || !question) return res.status(422).json({ detail: 'execution_id and question are required.' });
  try {
    res.json(await generateResearchAnswer(req.dbUser.id, String(execution_id), String(question), []));
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/research/chat/history/:executionId', requireAuth, async (req, res) => {
  const { executionId } = req.params;
  try {
    const execution = await getExecutionRecord(req.dbUser.id, executionId);
    if (!execution) return res.status(404).json({ detail: 'Selected document analysis was not found.' });
    const messages = await getChatHistoryMessages(req.dbUser.id, executionId);
    res.json({ execution_id: executionId, messages, persistence: persistenceMode() });
  } catch (err) {
    sendDbError(res, err);
  }
});

app.delete('/api/research/chat/history/:executionId', requireAuth, createRateLimiter('mutation'), async (req, res) => {
  try {
    await clearChatHistoryMessages(req.dbUser.id, req.params.executionId);
    res.json({ status: 'success', execution_id: req.params.executionId, messages: [] });
  } catch (err) {
    sendDbError(res, err);
  }
});

app.post('/api/research/chat', requireAuth, createRateLimiter('chat', { timeoutMs: 60000 }), async (req, res) => {
  const { execution_id, question } = req.body || {};
  if (!execution_id || !String(question || '').trim()) {
    return res.status(422).json({ detail: 'execution_id and question are required.' });
  }
  const execId = String(execution_id);
  const q = String(question).trim();
  try {
    const history = await getChatHistoryMessages(req.dbUser.id, execId);
    const result = await generateResearchAnswer(req.dbUser.id, execId, q, history);
    const updated = await appendChatTurn(
      req.dbUser.id,
      execId,
      q,
      result.answer,
      result.provider,
      result.citations || [],
    );
    res.json({ ...result, messages: updated, persistence: persistenceMode() });
  } catch (err) {
    sendDbError(res, err);
  }
});

// ============================================================
// Reports & Agent Status (Authenticated, PostgreSQL-backed)
// ============================================================
app.get('/api/reports', requireAuth, async (req, res) => {
  const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 200));
  try {
    const items = await listExecutionRecords(req.dbUser.id, limit);
    const reports = items.map((x) => ({
      execution_id: x.execution_id,
      filename: x.filename,
      upload_timestamp: x.upload_timestamp,
      status: x.orchestration_status || x.status,
    }));
    res.json({ reports, count: reports.length, persistence: persistenceMode() });
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/reports/:executionId', requireAuth, async (req, res) => {
  try {
    const execution = await getExecutionRecord(req.dbUser.id, req.params.executionId);
    if (!execution) return res.status(404).json({ detail: 'Report execution was not found.' });
    const sections = {};
    for (const name of ['extraction', 'validation', 'red_flag', 'evaluation']) {
      try {
        sections[name] = name === 'evaluation' ? execution.evaluation : agentPayload(execution, name);
      } catch {
        sections[name] = null;
      }
    }
    res.json({
      execution_id: req.params.executionId,
      filename: execution.filename,
      orchestration_status: execution.orchestration_status,
      sections,
    });
  } catch (err) {
    sendDbError(res, err);
  }
});

app.post('/api/reports/generate', requireAuth, createRateLimiter('report', { timeoutMs: 60000 }), async (req, res) => {
  const { execution_id, sections: requested = ['extraction', 'validation', 'red_flag', 'evaluation'] } = req.body || {};
  const executionId = String(execution_id || '').trim();
  if (!executionId) {
    return res.status(422).json({ detail: 'execution_id is required.' });
  }
  const sectionList = Array.isArray(requested)
    ? requested.map((s) => String(s)).slice(0, 12)
    : ['extraction', 'validation', 'red_flag', 'evaluation'];
  try {
    const execution = await getExecutionRecord(req.dbUser.id, executionId);
    if (!execution) return res.status(404).json({ detail: 'Report execution was not found.' });
    const out = {};
    for (const name of sectionList) {
      if (name === 'analysis') out[name] = { content: execution.analysis || 'No narrative analysis is stored.' };
      else if (name === 'evaluation') out[name] = execution.evaluation || null;
      else {
        try {
          out[name] = agentPayload(execution, name === 'red_flags' ? 'red_flag' : name);
        } catch {
          out[name] = null;
        }
      }
    }
    const includedSections = Object.entries(out).filter(([, v]) => v !== null && v !== undefined).map(([k]) => k);
    const missingSections = Object.entries(out).filter(([, v]) => v === null || v === undefined).map(([k]) => k);
    const rawWorkflowStatus = String(execution.workflow?.workflow_status || execution.workflow?.status || '').toUpperCase();
    const rawOrchStatus = String(execution.orchestration_status || '').toLowerCase();
    const rawValidationStatus = String(execution.validation_status || '').toLowerCase();
    const rawRagStatus = String(execution.rag_status || '').toLowerCase();
    const statusReasons = [];

    let status = 'success';
    if (missingSections.length === sectionList.length && sectionList.length > 0) {
      status = 'failed';
      statusReasons.push('No requested report sections were available.');
    } else if (rawWorkflowStatus === 'FAILED' || rawWorkflowStatus === 'BLOCKED' || rawOrchStatus === 'failed') {
      status = includedSections.length > 0 ? 'partial' : 'failed';
      statusReasons.push(`Underlying workflow status is ${rawWorkflowStatus || rawOrchStatus}.`);
    } else if (missingSections.length > 0) {
      status = 'partial';
      statusReasons.push(`Missing requested section(s): ${missingSections.join(', ')}.`);
    } else if (rawWorkflowStatus === 'PARTIAL' || rawOrchStatus === 'partial' || rawValidationStatus === 'failed' || rawRagStatus === 'failed') {
      status = 'partial';
      if (rawWorkflowStatus === 'PARTIAL' || rawOrchStatus === 'partial') statusReasons.push('Underlying workflow completed only partially.');
      if (rawValidationStatus === 'failed') statusReasons.push('Financial validation failed.');
      if (rawRagStatus === 'failed') statusReasons.push('RAG indexing failed.');
    } else if (rawWorkflowStatus === 'NEEDS_REVIEW' || rawOrchStatus === 'needs_review' || rawValidationStatus === 'needs_review') {
      status = 'needs_review';
      statusReasons.push('Underlying analysis contains items requiring analyst review.');
    }

    res.json({
      status,
      status_reasons: statusReasons,
      execution_id: executionId,
      filename: execution.filename,
      orchestration_status: execution.orchestration_status || null,
      workflow_status: execution.workflow?.workflow_status || execution.workflow?.status || execution.orchestration_status || null,
      included_sections: includedSections,
      missing_sections: missingSections,
      sections: out,
      note: 'This assembles stored agent results; it does not invent missing sections or mark incomplete runs as fully successful.',
    });
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/reports/:executionId/pdf', requireAuth, createRateLimiter('report', { timeoutMs: 60000 }), async (req, res) => {
  try {
    const execution = await getExecutionRecord(req.dbUser.id, req.params.executionId);
    if (!execution) return res.status(404).json({ detail: 'Report execution was not found.' });
    const content = await renderPdf(execution, 'complete');
    const filename = `marketpulse-${req.params.executionId.slice(0, 12)}-report.pdf`;
    const telemetry = await recordGeneratedReport(req.dbUser.id, req.params.executionId, 'complete', 'pdf', filename, content.length);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (telemetry && !telemetry.recorded && telemetry.warning) {
      res.setHeader('X-MarketPulse-Telemetry-Warning', telemetry.warning);
    }
    res.send(content);
  } catch (err) {
    sendDbError(res, err, 'PDF export failed.');
  }
});

app.get('/api/agents/status', requireAuth, async (req, res) => {
  try {
    const [latest, queue] = await Promise.all([
      getLatestExecutionRecord(req.dbUser.id),
      listQueueStateEvents(req.dbUser.id),
    ]);
    const item = latest || {};
    res.json({
      agents: {
        document_intelligence: item.document_agent?.status || 'idle_or_not_run',
        extraction: item.extraction_status || 'idle_or_not_run',
        validation: item.validation_status || 'idle_or_not_run',
        financial_analysis: item.financial_analysis_status || 'idle_or_not_run',
        risk_analysis: item.red_flag_status || 'idle_or_not_run',
        red_flag: item.red_flag_status || 'idle_or_not_run',
        evidence_verification: item.evidence_verification?.status || 'idle_or_not_run',
        evaluation: item.evaluation_status || 'idle_or_not_run',
        synthesis: item.synthesis ? 'success' : 'idle_or_not_run',
        comparison: item.comparison_status || 'idle_or_not_run',
        research: item.rag_status || 'idle_or_not_run',
        report: item.report_status || 'idle_or_not_run',
      },
      agent_trace: item.agent_trace || [],
      latest_execution_id: item.execution_id || null,
      providers: providerConfiguration(),
      queue,
    });
  } catch (err) {
    sendDbError(res, err);
  }
});

app.get('/api/agents/status/:executionId', requireAuth, async (req, res) => {
  try {
    const execution = await getExecutionRecord(req.dbUser.id, req.params.executionId);
    if (!execution) return res.status(404).json({ detail: 'Execution was not found.' });
    res.json({
      execution_id: req.params.executionId,
      orchestration_status: execution.orchestration_status,
      agent_trace: execution.agent_trace || [],
      agents: {
        document_intelligence: execution.document_agent?.status || 'not_run',
        extraction: execution.extraction_status || 'not_run',
        validation: execution.validation_status || 'not_run',
        financial_analysis: execution.financial_analysis_status || 'not_run',
        risk_analysis: execution.red_flag_status || 'not_run',
        red_flag: execution.red_flag_status || 'not_run',
        evidence_verification: execution.evidence_verification?.status || 'not_run',
        evaluation: execution.evaluation_status || 'not_run',
        synthesis: execution.synthesis ? 'success' : 'not_run',
        comparison: execution.comparison_status || 'not_run',
        research: execution.rag_status || 'not_run',
        report: execution.report_status || 'not_run',
      },
    });
  } catch (err) {
    sendDbError(res, err);
  }
});

// ============================================================
// Serve React Frontend (Vite middleware in dev, dist/ in prod)
// ============================================================
const distDir = path.join(__dirname, 'dist');

async function startServer() {
  if (!isProduction && fs.existsSync(path.join(__dirname, 'vite.config.ts'))) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use((req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      return vite.middlewares(req, res, next);
    });
    app.get('*', async (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        return res.status(404).json({ detail: 'API endpoint not found' });
      }
      try {
        const htmlPath = path.join(__dirname, 'index.html');
        const template = fs.readFileSync(htmlPath, 'utf8');
        const html = await vite.transformIndexHtml(req.originalUrl, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(html);
      } catch (err) {
        next(err);
      }
    });
  } else {
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        return res.status(404).json({ detail: 'API endpoint not found' });
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Guarantee all unknown /api/* routes (GET/POST/PUT/PATCH/DELETE) return JSON, never HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ detail: 'API endpoint not found' });
  });

  // Guarantee Express middleware/body-parser/route errors on /api/* return JSON, never HTML
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (req.originalUrl?.startsWith('/api/') || req.path?.startsWith('/api/')) {
      const status = Number(err?.status || err?.statusCode) || 500;
      return res.status(status).json({
        detail: status >= 500
          ? 'Unexpected server error.'
          : redactSecrets(err?.message || 'Request failed.'),
      });
    }
    return next(err);
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MarketPulse server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start MarketPulse server:', err);
  process.exit(1);
});

