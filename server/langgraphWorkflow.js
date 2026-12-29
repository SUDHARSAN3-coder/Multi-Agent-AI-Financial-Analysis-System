// LangGraph.js Sequential Six-Agent Financial Analysis Orchestrator
// Coordinates the six financial agents strictly in sequence:
//   START -> document_intelligence (1)
//         -> financial_extraction (2)
//         -> validation_reconciliation (3)
//         -> normalization (4)
//         -> financial_calculation (5)
//         -> financial_analysis_reporting (6)
//         -> END
// Conditional edges strictly route to `block_downstream` -> END whenever an upstream stage fails,
// guaranteeing that failed stages never allow unvalidated downstream computation.
import { Annotation, StateGraph, START, END, MemorySaver } from '@langchain/langgraph';
import { redactSecrets } from './aiRouter.js';
import { recordWorkflowTrace } from './langsmithTracer.js';

export const STAGE_DEFINITIONS = [
  { stage_number: 1, key: 'document_intelligence', agent_name: 'Document Intelligence Agent', output_slot: 'document_agent' },
  { stage_number: 2, key: 'financial_extraction', agent_name: 'Financial Extraction Agent', output_slot: 'extraction' },
  { stage_number: 3, key: 'validation_reconciliation', agent_name: 'Validation & Reconciliation Agent', output_slot: 'validation' },
  { stage_number: 4, key: 'normalization', agent_name: 'Normalization Agent', output_slot: 'normalization' },
  { stage_number: 5, key: 'financial_calculation', agent_name: 'Financial Calculation Agent', output_slot: 'financial_analysis' },
  { stage_number: 6, key: 'financial_analysis_reporting', agent_name: 'Financial Analysis & Reporting Agent', output_slot: 'reporting' },
];

const VALID_STAGE_STATUSES = new Set(['COMPLETED', 'NEEDS_REVIEW', 'FAILED', 'BLOCKED']);
const DEFAULT_STAGE_TIMEOUT_MS = 60_000;
const DEFAULT_RESEARCH_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 50;

// In-flight duplicate-execution guard keyed by executionId (always released in finally)
const activeWorkflowRuns = new Set();

export class WorkflowConflictError extends Error {
  constructor(message, { code = 'DUPLICATE_EXECUTION', status = 409, executionId = null } = {}) {
    super(message);
    this.name = 'WorkflowConflictError';
    this.code = code;
    this.status = status;
    this.executionId = executionId;
    this.retryable = false;
  }
}

export function isWorkflowRunning(executionId) {
  return activeWorkflowRuns.has(String(executionId || ''));
}

export function resetWorkflowLocksForTests() {
  activeWorkflowRuns.clear();
}

function clampInt(val, min, max, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(Math.trunc(n), max));
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function sanitizeErrorMessage(err, fallback = 'Agent execution failed.') {
  const raw = String(err?.message || fallback).trim();
  const redacted = redactSecrets(raw || fallback);
  return redacted.slice(0, 400);
}

function delayMs(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithTimeout(fn, timeoutMs, label) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(() => fn()),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error(`${label} timed out after ${timeoutMs}ms.`);
          timeoutErr.code = 'STAGE_TIMEOUT';
          timeoutErr.timedOut = true;
          timeoutErr.retryable = true;
          reject(timeoutErr);
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function isRetryableStageError(err) {
  if (!err) return false;
  if (err.retryable === false) return false;
  if (err.code === 'INVALID_AGENT_OUTPUT' || err.code === 'MISSING_UPSTREAM_DEPENDENCY' || err.code === 'DUPLICATE_EXECUTION') {
    return false;
  }
  if (err.retryable === true || err.timedOut === true || err.code === 'STAGE_TIMEOUT' || err.name === 'AbortError') {
    return true;
  }
  const status = Number(err.status ?? err.statusCode);
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return true;
  }
  const msg = String(err.message || '');
  return /\b(timeout|timed out|temporarily unavailable|transient|econnreset|etimedout|network error|502|503|504)\b/i.test(msg);
}

export function validateStageResult(stageKey, result) {
  const errors = [];
  if (!isPlainObject(result)) {
    return { valid: false, errors: [`Stage "${stageKey}" returned a non-object result.`] };
  }
  if (result.status !== undefined && !VALID_STAGE_STATUSES.has(result.status)) {
    errors.push(`Stage "${stageKey}" returned invalid status "${String(result.status)}".`);
  }
  if (result.status === 'FAILED') {
    const failedErr = new Error(sanitizeErrorMessage(
      { message: result.error || result.output_summary || `Stage "${stageKey}" reported FAILED status.` },
    ));
    failedErr.code = result.error_code || 'STAGE_REPORTED_FAILED';
    failedErr.retryable = result.retryable === true;
    throw failedErr;
  }
  if (!isPlainObject(result.output)) {
    errors.push(`Stage "${stageKey}" returned missing or non-object output.`);
    return { valid: false, errors };
  }

  const out = result.output;
  if (stageKey === 'document_intelligence') {
    if (out.pages_count !== undefined && !Number.isFinite(Number(out.pages_count))) {
      errors.push('document_intelligence.pages_count must be numeric.');
    }
    if (out.sheets_count !== undefined && !Number.isFinite(Number(out.sheets_count))) {
      errors.push('document_intelligence.sheets_count must be numeric.');
    }
  } else if (stageKey === 'financial_extraction') {
    if (!Array.isArray(out.metrics)) {
      errors.push('financial_extraction.metrics must be an array.');
    }
  } else if (stageKey === 'validation_reconciliation') {
    if (!Array.isArray(out.validated_metrics)) {
      errors.push('validation_reconciliation.validated_metrics must be an array.');
    }
    if (out.validated_extraction !== undefined && !isPlainObject(out.validated_extraction)) {
      errors.push('validation_reconciliation.validated_extraction must be an object.');
    }
  } else if (stageKey === 'normalization') {
    if (!Array.isArray(out.normalized_metrics)) {
      errors.push('normalization.normalized_metrics must be an array.');
    }
  } else if (stageKey === 'financial_calculation') {
    if (!Array.isArray(out.ratios)) {
      errors.push('financial_calculation.ratios must be an array.');
    }
  } else if (stageKey === 'financial_analysis_reporting') {
    if (out.source_references !== undefined && !Array.isArray(out.source_references)) {
      errors.push('financial_analysis_reporting.source_references must be an array.');
    }
  }

  if (result.warnings !== undefined && !Array.isArray(result.warnings)) {
    errors.push(`Stage "${stageKey}" warnings must be an array.`);
  }
  if (result.conflicts !== undefined && !Array.isArray(result.conflicts)) {
    errors.push(`Stage "${stageKey}" conflicts must be an array.`);
  }

  return { valid: errors.length === 0, errors };
}

const FinancialWorkflowState = Annotation.Root({
  workflowId: Annotation(),
  executionId: Annotation(),
  doc: Annotation(),
  stages: Annotation(),
  executionOrder: Annotation(),
  savedOutputs: Annotation(),
  stageErrors: Annotation(),
  agentTrace: Annotation(),
  blockedByStage: Annotation(),
  resumeFromWorkflow: Annotation(),
  retryFromStage: Annotation(),
  stageOverrides: Annotation(),
  options: Annotation(),
  reportingBundle: Annotation(),
});

const workflowCheckpointer = new MemorySaver();

function legacyStatus(status) {
  if (status === 'COMPLETED') return 'success';
  if (status === 'NEEDS_REVIEW') return 'partial';
  if (status === 'FAILED') return 'failed';
  return 'blocked';
}

function summarizeEvidenceIntegrity(stageKey, output) {
  if (!output || typeof output !== 'object') return null;
  let records = [];
  if (stageKey === 'financial_extraction') records = output.metrics || [];
  else if (stageKey === 'validation_reconciliation') records = output.validated_metrics || [];
  else if (stageKey === 'normalization') records = output.normalized_metrics || [];
  else if (stageKey === 'financial_calculation') records = output.ratios || [];
  else if (stageKey === 'financial_analysis_reporting') records = output.source_references || [];
  else if (stageKey === 'document_intelligence') {
    return {
      records_total: Number(output.pages_count || 0) + Number(output.sheets_count || 0),
      table_count: Number(output.table_count || 0),
      records_with_evidence: Number(output.pages_count || 0) + Number(output.sheets_count || 0),
    };
  } else {
    return null;
  }
  const hasEvidence = (r) => Boolean(
    (r?.evidence && (r.evidence.document || r.evidence.page !== null || r.evidence.sheet)) ||
    (Array.isArray(r?.evidence_refs) && r.evidence_refs.length > 0) ||
    (r?.source && (r.page !== null && r.page !== undefined || r.sheet))
  );
  const hasTable = (r) => Boolean(
    r?.table || r?.table_id || r?.evidence?.table || r?.evidence?.table_id ||
    (Array.isArray(r?.evidence_refs) && r.evidence_refs.some((e) => e?.table || e?.table_id))
  );
  const isVerified = (r) => String(r?.verification_status || '').toUpperCase() === 'VERIFIED' || r?.validation_status === 'validated';
  return {
    records_total: records.length,
    records_with_evidence: records.filter(hasEvidence).length,
    table_linked_count: records.filter(hasTable).length,
    verified_count: records.filter(isVerified).length,
  };
}

function makeInitialStages(workflowId, executionId) {
  return STAGE_DEFINITIONS.map((def) => ({
    workflow_id: workflowId,
    document_id: executionId,
    agent_name: def.agent_name,
    stage_key: def.key,
    stage_number: def.stage_number,
    status: 'PENDING',
    input_reference: def.stage_number === 1 ? `document:${executionId}` : `stage_${def.stage_number - 1}_output`,
    output_reference: `stage_${def.stage_number}_output`,
    records_processed: 0,
    warnings: [],
    conflicts: [],
    execution_duration: 0,
    attempts: 0,
    timed_out: false,
    error_code: null,
    error_details: null,
    retry_history: [],
    schema_valid: null,
    started_at: null,
    completed_at: null,
    output_summary: null,
    evidence_integrity: null,
    reused_from_previous_run: false,
  }));
}

function resolveEffectiveRetryStage(resumeFromWorkflow, retryFromStage) {
  if (!resumeFromWorkflow) return 1;
  if (retryFromStage !== null && retryFromStage !== undefined && Number.isInteger(Number(retryFromStage))) {
    return Math.max(1, Math.min(Number(retryFromStage), 6));
  }
  const firstNonCompleted = (resumeFromWorkflow.stages || []).find((s) => s.status !== 'COMPLETED')?.stage_number;
  return Number.isInteger(Number(firstNonCompleted)) ? Number(firstNonCompleted) : 6;
}

function canReuseStage(state, stageNumber) {
  if (!state.resumeFromWorkflow) return false;
  if (state.retryFromStage !== null && state.retryFromStage !== undefined && stageNumber >= Number(state.retryFromStage)) {
    return false;
  }
  const prev = (state.resumeFromWorkflow.stages || []).find((s) => Number(s.stage_number) === stageNumber);
  return Boolean(prev && prev.status === 'COMPLETED');
}

function nextOrBlock(nextNode) {
  return (state) => (state.blockedByStage ? 'block_downstream' : nextNode);
}

/**
 * Compiles and executes the LangGraph.js sequential six-agent workflow.
 * Receives concrete stage runners from documentProcessor.js so pure stage logic stays decoupled.
 */
export async function runLangGraphSixAgentWorkflow({
  doc,
  executionId,
  options = {},
  runners,
}) {
  const {
    userId = null,
    resumeFromWorkflow = null,
    retryFromStage = null,
    stageOverrides = {},
    skipLlmExtraction = false,
    stageTimeoutMs = DEFAULT_STAGE_TIMEOUT_MS,
    stageMaxRetries = 0,
    stageRetryDelayMs = DEFAULT_RETRY_DELAY_MS,
    allowConcurrentExecution = false,
  } = options || {};

  const lockKey = String(executionId || '');
  if (lockKey && !allowConcurrentExecution) {
    if (activeWorkflowRuns.has(lockKey)) {
      throw new WorkflowConflictError(
        `A workflow execution is already running for document "${lockKey}". Duplicate execution prevented.`,
        { executionId: lockKey },
      );
    }
    activeWorkflowRuns.add(lockKey);
  }

  try {
    const resolvedTimeoutMs = clampInt(stageTimeoutMs, 10, 300_000, DEFAULT_STAGE_TIMEOUT_MS);
    const resolvedMaxRetries = clampInt(stageMaxRetries, 0, 3, 0);
    const resolvedRetryDelayMs = clampInt(stageRetryDelayMs, 0, 5_000, DEFAULT_RETRY_DELAY_MS);
    const effectiveRetryStage = resolveEffectiveRetryStage(resumeFromWorkflow, retryFromStage);

    const workflowId = resumeFromWorkflow?.workflow_id || `wf_${executionId}_${Date.now()}`;
    const initialStages = makeInitialStages(workflowId, executionId);

    // Clear stale downstream saved outputs at and after effectiveRetryStage so failed resumes never expose old artifacts
    const initialSavedOutputs = {};
    for (const def of STAGE_DEFINITIONS) {
      const slot = def.output_slot;
      if (resumeFromWorkflow && def.stage_number < effectiveRetryStage && def.key !== 'financial_analysis_reporting') {
        initialSavedOutputs[slot] = resumeFromWorkflow?.saved_outputs?.[slot] || null;
      } else {
        initialSavedOutputs[slot] = null;
      }
    }

    const makeStageNode = (stageNumber, stageKey, outputSlot, execFn) => async (state) => {
      const stages = state.stages.map((s) => ({ ...s }));
      const st = stages[stageNumber - 1];
      const executionOrder = [...state.executionOrder];
      const stageErrors = [...state.stageErrors];
      const agentTrace = [...state.agentTrace];
      const savedOutputs = { ...state.savedOutputs };

      // Reuse only COMPLETED prior stage outputs that still satisfy upstream dependency order
      if (stageKey !== 'financial_analysis_reporting' && canReuseStage(state, stageNumber) && isPlainObject(savedOutputs[outputSlot])) {
        const prev = (state.resumeFromWorkflow.stages || []).find((s) => Number(s.stage_number) === stageNumber);
        Object.assign(st, prev, {
          reused_from_previous_run: true,
          schema_valid: prev?.schema_valid ?? true,
        });
        if (!executionOrder.includes(stageNumber)) executionOrder.push(stageNumber);
        agentTrace.push({
          agent: stageKey,
          status: legacyStatus(st.status),
          duration_ms: 0,
          reused: true,
          detail: `Reused completed Stage ${stageNumber} output`,
        });
        return { stages, executionOrder, agentTrace, savedOutputs };
      }

      // Guard upstream dependency presence before invoking stages 2–6
      if (stageNumber > 1) {
        const prevDef = STAGE_DEFINITIONS[stageNumber - 2];
        const prevStage = stages[stageNumber - 2];
        if (prevStage.status === 'FAILED' || prevStage.status === 'BLOCKED') {
          const depErr = `Upstream stage ${stageNumber - 1} (${prevDef.agent_name}) is ${prevStage.status}.`;
          st.status = 'BLOCKED';
          st.error_code = 'MISSING_UPSTREAM_DEPENDENCY';
          st.error_details = depErr;
          stageErrors.push({ stage: stageKey, stage_number: stageNumber, code: st.error_code, error: depErr });
          agentTrace.push({ agent: stageKey, status: 'blocked', duration_ms: 0, detail: depErr });
          return {
            stages,
            executionOrder,
            savedOutputs,
            stageErrors,
            agentTrace,
            blockedByStage: { stage_number: stageNumber - 1, agent_name: prevDef.agent_name },
          };
        }
        if (!isPlainObject(savedOutputs[prevDef.output_slot])) {
          const depErr = `Missing required output from upstream stage ${stageNumber - 1} (${prevDef.agent_name}).`;
          st.status = 'FAILED';
          st.error_code = 'MISSING_UPSTREAM_DEPENDENCY';
          st.error_details = depErr;
          stageErrors.push({ stage: stageKey, stage_number: stageNumber, code: st.error_code, error: depErr });
          agentTrace.push({ agent: stageKey, status: 'failed', duration_ms: 0, detail: depErr });
          return {
            stages,
            executionOrder,
            savedOutputs,
            stageErrors,
            agentTrace,
            blockedByStage: { stage_number: stageNumber, agent_name: st.agent_name },
          };
        }
        st.input_reference = prevStage.output_reference;
      }

      st.status = 'RUNNING';
      st.started_at = new Date().toISOString();
      st.retry_history = [];
      const t0 = Date.now();
      let lastErr = null;

      for (let attempt = 1; attempt <= resolvedMaxRetries + 1; attempt++) {
        st.attempts = attempt;
        try {
          const result = await runWithTimeout(
            () => execFn({
              doc: state.doc,
              executionId: state.executionId,
              savedOutputs,
              override: state.stageOverrides?.[stageKey] || null,
              options: state.options,
              stageErrors,
              attempt,
            }),
            resolvedTimeoutMs,
            st.agent_name,
          );

          const validation = validateStageResult(stageKey, result);
          if (!validation.valid) {
            const schemaErr = new Error(`Invalid output schema for ${st.agent_name}: ${validation.errors.join(' ')}`);
            schemaErr.code = 'INVALID_AGENT_OUTPUT';
            schemaErr.retryable = false;
            schemaErr.validationErrors = validation.errors;
            throw schemaErr;
          }

          st.execution_duration = Math.max(0, Date.now() - t0);
          st.completed_at = new Date().toISOString();
          st.status = result.status || 'COMPLETED';
          st.schema_valid = true;
          st.timed_out = false;
          st.error_code = null;
          st.error_details = null;
          st.records_processed = Number(result.records_processed) || 0;
          st.warnings = Array.isArray(result.warnings) ? result.warnings.map((w) => redactSecrets(String(w))) : [];
          st.conflicts = Array.isArray(result.conflicts) ? result.conflicts.map((c) => redactSecrets(String(c))) : [];
          st.output_summary = result.output_summary ? redactSecrets(String(result.output_summary)) : '';
          st.evidence_integrity = summarizeEvidenceIntegrity(stageKey, result.output);
          savedOutputs[outputSlot] = result.output;
          if (!executionOrder.includes(stageNumber)) executionOrder.push(stageNumber);
          agentTrace.push({
            agent: stageKey,
            status: legacyStatus(st.status),
            duration_ms: st.execution_duration,
            attempts: st.attempts,
            detail: st.output_summary,
            evidence_integrity: st.evidence_integrity,
          });

          const patch = { stages, executionOrder, savedOutputs, agentTrace, stageErrors };
          if (result.extraStageErrors?.length) {
            patch.stageErrors = [
              ...stageErrors,
              ...result.extraStageErrors.map((e) => ({
                ...e,
                error: sanitizeErrorMessage({ message: e?.error || 'Sub-task error' }),
              })),
            ];
          }
          if (result.reportingBundle) {
            patch.reportingBundle = result.reportingBundle;
          }
          return patch;
        } catch (err) {
          lastErr = err;
          const retryable = isRetryableStageError(err);
          const safeMsg = sanitizeErrorMessage(err, `${st.agent_name} failed.`);
          st.retry_history.push({
            attempt,
            code: err?.code || (err?.timedOut ? 'STAGE_TIMEOUT' : 'STAGE_ERROR'),
            retryable,
            error: safeMsg,
          });
          if (retryable && attempt <= resolvedMaxRetries) {
            await delayMs(resolvedRetryDelayMs * attempt);
            continue;
          }
          break;
        }
      }

      st.execution_duration = Math.max(0, Date.now() - t0);
      st.completed_at = new Date().toISOString();
      st.status = 'FAILED';
      st.timed_out = Boolean(lastErr?.timedOut || lastErr?.code === 'STAGE_TIMEOUT');
      st.schema_valid = lastErr?.code === 'INVALID_AGENT_OUTPUT' ? false : st.schema_valid;
      st.error_code = lastErr?.code || (st.timed_out ? 'STAGE_TIMEOUT' : 'STAGE_ERROR');
      st.error_details = sanitizeErrorMessage(lastErr, `${st.agent_name} failed.`);
      stageErrors.push({
        stage: stageKey,
        stage_number: stageNumber,
        code: st.error_code,
        attempts: st.attempts,
        timed_out: st.timed_out,
        error: st.error_details,
      });
      agentTrace.push({
        agent: stageKey,
        status: 'failed',
        duration_ms: st.execution_duration,
        attempts: st.attempts,
        timed_out: st.timed_out,
        error_code: st.error_code,
        detail: st.error_details,
      });
      return {
        stages,
        executionOrder,
        savedOutputs,
        stageErrors,
        agentTrace,
        blockedByStage: { stage_number: stageNumber, agent_name: st.agent_name, error_code: st.error_code },
      };
    };

    const blockDownstreamNode = async (state) => {
      if (!state.blockedByStage) return {};
      const blocker = state.blockedByStage;
      const stages = state.stages.map((s) => ({ ...s }));
      const agentTrace = [...state.agentTrace];
      for (let i = blocker.stage_number; i < stages.length; i++) {
        stages[i].status = 'BLOCKED';
        stages[i].error_code = 'BLOCKED_BY_UPSTREAM';
        stages[i].error_details = `Blocked because upstream stage ${blocker.stage_number} (${blocker.agent_name}) failed.`;
        stages[i].warnings = [`Skipped execution due to upstream failure at stage ${blocker.stage_number}.`];
        agentTrace.push({
          agent: stages[i].stage_key,
          status: 'blocked',
          duration_ms: 0,
          detail: stages[i].error_details,
        });
      }
      return { stages, agentTrace };
    };

    const graph = new StateGraph(FinancialWorkflowState)
      .addNode('document_intelligence', makeStageNode(1, 'document_intelligence', 'document_agent', runners.stage1))
      .addNode('financial_extraction', makeStageNode(2, 'financial_extraction', 'extraction', runners.stage2))
      .addNode('validation_reconciliation', makeStageNode(3, 'validation_reconciliation', 'validation', runners.stage3))
      .addNode('normalization', makeStageNode(4, 'normalization', 'normalization', runners.stage4))
      .addNode('financial_calculation', makeStageNode(5, 'financial_calculation', 'financial_analysis', runners.stage5))
      .addNode('financial_analysis_reporting', makeStageNode(6, 'financial_analysis_reporting', 'reporting', runners.stage6))
      .addNode('block_downstream', blockDownstreamNode)
      .addEdge(START, 'document_intelligence')
      .addConditionalEdges('document_intelligence', nextOrBlock('financial_extraction'), {
        financial_extraction: 'financial_extraction',
        block_downstream: 'block_downstream',
      })
      .addConditionalEdges('financial_extraction', nextOrBlock('validation_reconciliation'), {
        validation_reconciliation: 'validation_reconciliation',
        block_downstream: 'block_downstream',
      })
      .addConditionalEdges('validation_reconciliation', nextOrBlock('normalization'), {
        normalization: 'normalization',
        block_downstream: 'block_downstream',
      })
      .addConditionalEdges('normalization', nextOrBlock('financial_calculation'), {
        financial_calculation: 'financial_calculation',
        block_downstream: 'block_downstream',
      })
      .addConditionalEdges('financial_calculation', nextOrBlock('financial_analysis_reporting'), {
        financial_analysis_reporting: 'financial_analysis_reporting',
        block_downstream: 'block_downstream',
      })
      .addEdge('financial_analysis_reporting', END)
      .addEdge('block_downstream', END);

    const compiled = graph.compile({ checkpointer: workflowCheckpointer });
    const threadId = `${workflowId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;

    const finalState = await compiled.invoke(
      {
        workflowId,
        executionId,
        doc,
        stages: initialStages,
        executionOrder: [],
        savedOutputs: initialSavedOutputs,
        stageErrors: [],
        agentTrace: [],
        blockedByStage: null,
        resumeFromWorkflow,
        retryFromStage: resumeFromWorkflow ? effectiveRetryStage : null,
        stageOverrides,
        options: { userId, skipLlmExtraction },
        reportingBundle: null,
      },
      { configurable: { thread_id: threadId } },
    );

    const succeededStages = finalState.stages
      .filter((s) => ['COMPLETED', 'SUCCESS', 'SUCCEEDED'].includes(String(s.status || '').toUpperCase()))
      .map((s) => s.stage_key || s.key || s.agent_name || s.name);
    const failedStages = finalState.stages
      .filter((s) => String(s.status || '').toUpperCase() === 'FAILED')
      .map((s) => s.stage_key || s.key || s.agent_name || s.name);
    const blockedStages = finalState.stages
      .filter((s) => String(s.status || '').toUpperCase() === 'BLOCKED')
      .map((s) => s.stage_key || s.key || s.agent_name || s.name);
    const needsReviewStages = finalState.stages
      .filter((s) => String(s.status || '').toUpperCase() === 'NEEDS_REVIEW')
      .map((s) => s.stage_key || s.key || s.agent_name || s.name);

    let workflowStatus = 'COMPLETED';
    if (failedStages.length > 0 || blockedStages.length > 0) {
      workflowStatus = succeededStages.length > 0 ? 'PARTIAL' : (failedStages.length > 0 ? 'FAILED' : 'BLOCKED');
    } else if (needsReviewStages.length > 0) {
      workflowStatus = 'NEEDS_REVIEW';
    }
    const partialCompletion = workflowStatus === 'PARTIAL';

    const compatWorkflowStatus = failedStages.length > 0 ? 'FAILED' : workflowStatus;

    const totalDurationMs = finalState.stages.reduce((acc, s) => acc + (Number(s.execution_duration) || 0), 0);
    await recordWorkflowTrace({
      workflow_id: workflowId,
      execution_id: executionId,
      user_id: userId,
      run_name: 'six_agent_financial_workflow',
      run_type: 'chain',
      status: workflowStatus,
      duration_ms: totalDurationMs,
      inputs: {
        execution_id: executionId,
        filename: doc?.filename || null,
        resumed: Boolean(resumeFromWorkflow),
        retry_from_stage: resumeFromWorkflow ? effectiveRetryStage : null,
      },
      outputs: {
        workflow_status: workflowStatus,
        partial_completion: partialCompletion,
        succeeded_stages: succeededStages,
        failed_stages: failedStages,
        blocked_stages: blockedStages,
        needs_review_stages: needsReviewStages,
      },
      stages: finalState.stages,
      error: finalState.stageErrors.length ? finalState.stageErrors[0].error : null,
    });

    return {
      workflow: {
        workflow_id: workflowId,
        document_id: executionId,
        orchestration_engine: 'langgraph.js',
        graph_nodes: STAGE_DEFINITIONS.map((d) => d.key),
        checkpoint_thread_id: threadId,
        status: compatWorkflowStatus,
        workflow_status: workflowStatus,
        partial_completion: partialCompletion,
        succeeded_stages: succeededStages,
        failed_stages: failedStages,
        blocked_stages: blockedStages,
        needs_review_stages: needsReviewStages,
        execution_mode: 'strict_sequential',
        execution_order: finalState.executionOrder,
        retry_config: {
          max_retries: resolvedMaxRetries,
          timeout_ms: resolvedTimeoutMs,
          retry_delay_ms: resolvedRetryDelayMs,
        },
        stages: finalState.stages,
        saved_outputs: finalState.savedOutputs,
        updated_at: new Date().toISOString(),
      },
      savedOutputs: finalState.savedOutputs,
      stageErrors: finalState.stageErrors,
      agentTrace: finalState.agentTrace,
      reportingBundle: finalState.reportingBundle,
      workflowStatus: compatWorkflowStatus,
      detailedWorkflowStatus: workflowStatus,
      succeededStages,
      failedStages,
      blockedStages,
      needsReviewStages,
      partialCompletion,
    };
  } finally {
    if (lockKey && !allowConcurrentExecution) {
      activeWorkflowRuns.delete(lockKey);
    }
  }
}

// ============================================================
// Separate LangGraph.js Research Query Workflow (Intent-Routed)
// Only invokes Extraction / Red Flag / Comparison / Report when needed.
// Preserves partial results, validates agent outputs, detects conflicts,
// tracks source provenance, and enforces timeouts/bounded retries.
// ============================================================
const ResearchWorkflowState = Annotation.Root({
  query: Annotation(),
  executionId: Annotation(),
  intent: Annotation(),
  requiredAgents: Annotation(),
  structuredData: Annotation(),
  documentEvidence: Annotation(),
  agentOutputs: Annotation(),
  agentStatuses: Annotation(),
  agentErrors: Annotation(),
  conflicts: Annotation(),
  provenance: Annotation(),
  evidenceVerified: Annotation(),
  answer: Annotation(),
  routeLog: Annotation(),
});

export function classifyResearchIntent(query) {
  const q = String(query || '').toLowerCase();
  const required = new Set(['research']);
  let intent = 'metric_lookup';

  if (/\b(pdf|export|generate report|download report|research report)\b/.test(q)) {
    intent = 'report_request';
    required.add('report');
  } else if (/\b(compare|versus|\bvs\.?\b|benchmark|peer|higher than|lower than)\b/.test(q)) {
    intent = 'comparison';
    required.add('comparison');
  } else if (/\b(risk|red flag|auditor|material weakness|going concern|solvency|debt|distress|warning|anomaly)\b/.test(q)) {
    intent = 'risk_analysis';
    required.add('red_flag');
  } else if (/\b(extract|missing|find value|not listed|footnote|capex|capital expenditure|quick ratio)\b/.test(q)) {
    intent = 'targeted_extraction';
    required.add('extraction');
  } else if (/\b(summarize|summary|overview|performance|outlook|explain)\b/.test(q)) {
    intent = 'comprehensive_summary';
  }

  return { intent, requiredAgents: [...required] };
}

function collectMetricFactsForConflictCheck(sourceLabel, payload) {
  const facts = [];
  const items = Array.isArray(payload)
    ? payload
    : (isPlainObject(payload) && Array.isArray(payload.metrics) ? payload.metrics : []);
  for (const item of items) {
    if (!isPlainObject(item)) continue;
    const name = String(item.canonical_metric || item.metric_name || item.name || '').toLowerCase().trim();
    const period = String(item.canonical_period_id || item.period || '').toUpperCase().replace(/\s+/g, '').trim();
    const scope = String(item.reporting_scope || 'unknown').toLowerCase().trim();
    const rawVal = item.value ?? item.metric_value_numeric;
    const val = Number(rawVal);
    if (!name || !Number.isFinite(val)) continue;
    facts.push({
      agent: sourceLabel,
      metric: name,
      period: period || 'UNSPECIFIED',
      reporting_scope: scope,
      value: val,
      unit: String(item.unit || ''),
      currency: String(item.currency || ''),
      page: item.page ?? null,
      source: item.source || null,
    });
  }
  return facts;
}

export function detectResearchAgentConflicts(structuredData, agentOutputs = {}) {
  const allFacts = [
    ...collectMetricFactsForConflictCheck('structured_data', structuredData),
    ...Object.entries(agentOutputs || {}).flatMap(([agent, output]) =>
      collectMetricFactsForConflictCheck(agent, output),
    ),
  ];
  const buckets = new Map();
  for (const f of allFacts) {
    const key = `${f.metric}|${f.period}|${f.reporting_scope}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(f);
  }
  const conflicts = [];
  for (const [key, list] of buckets.entries()) {
    const distinctAgents = new Set(list.map((x) => x.agent));
    const distinctValues = new Set(list.map((x) => Number(x.value.toFixed(4))));
    if (distinctAgents.size > 1 && distinctValues.size > 1) {
      const [metric, period, reporting_scope] = key.split('|');
      conflicts.push({
        type: 'agent_metric_conflict',
        metric,
        period,
        reporting_scope,
        values: list.map((x) => ({
          agent: x.agent,
          value: x.value,
          currency: x.currency,
          unit: x.unit,
          source: x.source,
          page: x.page,
        })),
      });
    }
  }
  return conflicts;
}

function collectResearchProvenance(structuredData, documentEvidence, agentOutputs = {}) {
  const refs = [];
  const seen = new Set();
  const pushRef = (origin, item) => {
    if (!isPlainObject(item)) return;
    const source = item.source || item.document || null;
    const page = item.page ?? null;
    const sheet = item.sheet ?? null;
    if (!source && page === null && !sheet) return;
    const key = `${origin}|${source}|${page}|${sheet}|${item.table || ''}|${item.name || item.metric_name || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({
      origin,
      document_id: item.document_id || null,
      source,
      page,
      sheet,
      table: item.table || item.table_title || null,
      table_id: item.table_id || null,
      row: item.row || item.row_label || null,
      column: item.column || item.column_label || null,
      metric: item.name || item.metric_name || null,
      period: item.period || null,
      reporting_scope: item.reporting_scope || null,
      source_type: item.source_type || null,
      extraction_confidence: item.extraction_confidence ?? null,
      evidence_authority: item.evidence_authority || null,
      value_type: item.value_type || null,
    });
  };
  for (const item of Array.isArray(structuredData) ? structuredData : []) pushRef('structured_data', item);
  for (const item of Array.isArray(documentEvidence) ? documentEvidence : []) pushRef('document_evidence', item);
  for (const [agent, out] of Object.entries(agentOutputs || {})) {
    if (Array.isArray(out?.sources)) {
      for (const s of out.sources) pushRef(agent, s);
    }
    if (Array.isArray(out?.citations)) {
      for (const c of out.citations) pushRef(agent, c);
    }
    if (Array.isArray(out?.metrics)) {
      for (const m of out.metrics) pushRef(agent, m);
    }
  }
  return refs;
}

export async function runLangGraphResearchWorkflow({
  query,
  executionId,
  handlers = {},
  options = {},
}) {
  const timeoutMs = clampInt(options.agentTimeoutMs, 10, 120_000, DEFAULT_RESEARCH_TIMEOUT_MS);
  const maxRetries = clampInt(options.maxRetries, 0, 3, 0);
  const retryDelayMs = clampInt(options.retryDelayMs, 0, 2_000, 25);

  const runSubAgent = async (name, fn) => {
    const t0 = Date.now();
    let lastErr = null;
    let attempts = 0;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      attempts = attempt;
      try {
        const value = await runWithTimeout(fn, timeoutMs, `Research agent "${name}"`);
        if (value === undefined) {
          const invalidErr = new Error(`Research agent "${name}" returned undefined output.`);
          invalidErr.code = 'INVALID_AGENT_OUTPUT';
          invalidErr.retryable = false;
          throw invalidErr;
        }
        return {
          ok: true,
          value,
          meta: {
            status: 'COMPLETED',
            duration_ms: Math.max(0, Date.now() - t0),
            attempts,
            error: null,
            error_code: null,
          },
        };
      } catch (err) {
        lastErr = err;
        if (isRetryableStageError(err) && attempt <= maxRetries) {
          await delayMs(retryDelayMs * attempt);
          continue;
        }
        break;
      }
    }
    const timedOut = Boolean(lastErr?.timedOut || lastErr?.code === 'STAGE_TIMEOUT');
    const code = lastErr?.code || (timedOut ? 'STAGE_TIMEOUT' : 'AGENT_ERROR');
    return {
      ok: false,
      value: null,
      meta: {
        status: timedOut ? 'TIMED_OUT' : (code === 'INVALID_AGENT_OUTPUT' ? 'INVALID_OUTPUT' : 'FAILED'),
        duration_ms: Math.max(0, Date.now() - t0),
        attempts,
        error: sanitizeErrorMessage(lastErr, `Agent "${name}" failed.`),
        error_code: code,
      },
    };
  };

  const graph = new StateGraph(ResearchWorkflowState)
    .addNode('understand_query', async (state) => {
      const { intent, requiredAgents } = classifyResearchIntent(state.query);
      return {
        intent,
        requiredAgents,
        routeLog: [...(state.routeLog || []), { node: 'understand_query', intent, requiredAgents }],
      };
    })
    .addNode('retrieve_structured_data', async (state) => {
      if (!handlers.retrieveStructured) {
        return {
          structuredData: [],
          routeLog: [...(state.routeLog || []), { node: 'retrieve_structured_data', count: 0, skipped: true }],
        };
      }
      const res = await runSubAgent('retrieve_structured_data', () => handlers.retrieveStructured(state.query, state.executionId));
      const statuses = { ...(state.agentStatuses || {}), retrieve_structured_data: res.meta };
      const errors = [...(state.agentErrors || [])];
      if (!res.ok) errors.push({ agent: 'retrieve_structured_data', code: res.meta.error_code, error: res.meta.error });
      const data = res.ok && Array.isArray(res.value) ? res.value : [];
      if (res.ok && res.value !== null && !Array.isArray(res.value)) {
        statuses.retrieve_structured_data = {
          ...res.meta,
          status: 'INVALID_OUTPUT',
          error: 'Structured data retriever must return an array.',
          error_code: 'INVALID_AGENT_OUTPUT',
        };
        errors.push({ agent: 'retrieve_structured_data', code: 'INVALID_AGENT_OUTPUT', error: 'Structured data retriever must return an array.' });
      }
      return {
        structuredData: data,
        agentStatuses: statuses,
        agentErrors: errors,
        routeLog: [...(state.routeLog || []), { node: 'retrieve_structured_data', count: data.length, status: statuses.retrieve_structured_data.status }],
      };
    })
    .addNode('retrieve_document_evidence', async (state) => {
      if (!handlers.retrieveEvidence) {
        return {
          documentEvidence: [],
          routeLog: [...(state.routeLog || []), { node: 'retrieve_document_evidence', count: 0, skipped: true }],
        };
      }
      const res = await runSubAgent('retrieve_document_evidence', () => handlers.retrieveEvidence(state.query, state.executionId));
      const statuses = { ...(state.agentStatuses || {}), retrieve_document_evidence: res.meta };
      const errors = [...(state.agentErrors || [])];
      if (!res.ok) errors.push({ agent: 'retrieve_document_evidence', code: res.meta.error_code, error: res.meta.error });
      const ev = res.ok && Array.isArray(res.value) ? res.value : [];
      if (res.ok && res.value !== null && !Array.isArray(res.value)) {
        statuses.retrieve_document_evidence = {
          ...res.meta,
          status: 'INVALID_OUTPUT',
          error: 'Document evidence retriever must return an array.',
          error_code: 'INVALID_AGENT_OUTPUT',
        };
        errors.push({ agent: 'retrieve_document_evidence', code: 'INVALID_AGENT_OUTPUT', error: 'Document evidence retriever must return an array.' });
      }
      return {
        documentEvidence: ev,
        agentStatuses: statuses,
        agentErrors: errors,
        routeLog: [...(state.routeLog || []), { node: 'retrieve_document_evidence', count: ev.length, status: statuses.retrieve_document_evidence.status }],
      };
    })
    .addNode('route_specialist_agents', async (state) => {
      const outputs = { ...(state.agentOutputs || {}) };
      const statuses = { ...(state.agentStatuses || {}) };
      const errors = [...(state.agentErrors || [])];
      const log = [...(state.routeLog || [])];
      const handlerMap = {
        extraction: handlers.runExtraction,
        red_flag: handlers.runRedFlag,
        comparison: handlers.runComparison,
        report: handlers.runReport,
      };
      for (const agent of state.requiredAgents || []) {
        const fn = handlerMap[agent];
        if (!fn) continue;
        const res = await runSubAgent(agent, () => fn(state.query, state.executionId));
        if (!res.ok) {
          statuses[agent] = res.meta;
          errors.push({ agent, code: res.meta.error_code, error: res.meta.error });
          log.push({ node: `specialist_${agent}`, invoked: true, status: res.meta.status, error: res.meta.error });
          continue;
        }
        if (!isPlainObject(res.value) && !Array.isArray(res.value)) {
          const invalidMeta = {
            ...res.meta,
            status: 'INVALID_OUTPUT',
            error: `Specialist agent "${agent}" returned invalid output type.`,
            error_code: 'INVALID_AGENT_OUTPUT',
          };
          statuses[agent] = invalidMeta;
          errors.push({ agent, code: invalidMeta.error_code, error: invalidMeta.error });
          log.push({ node: `specialist_${agent}`, invoked: true, status: 'INVALID_OUTPUT' });
          continue;
        }
        outputs[agent] = res.value;
        statuses[agent] = res.meta;
        log.push({ node: `specialist_${agent}`, invoked: true, status: 'COMPLETED' });
      }
      return { agentOutputs: outputs, agentStatuses: statuses, agentErrors: errors, routeLog: log };
    })
    .addNode('verify_evidence', async (state) => {
      const hasData = (Array.isArray(state.structuredData) && state.structuredData.length > 0) ||
        (Array.isArray(state.documentEvidence) && state.documentEvidence.length > 0);
      const conflicts = detectResearchAgentConflicts(state.structuredData, state.agentOutputs);
      const provenance = collectResearchProvenance(state.structuredData, state.documentEvidence, state.agentOutputs);
      return {
        evidenceVerified: hasData,
        conflicts,
        provenance,
        routeLog: [
          ...(state.routeLog || []),
          { node: 'verify_evidence', verified: hasData, conflicts_count: conflicts.length, provenance_count: provenance.length },
        ],
      };
    })
    .addNode('compose_answer', async (state) => {
      const errors = [...(state.agentErrors || [])];
      const statuses = { ...(state.agentStatuses || {}) };
      let answer = '';
      if (handlers.composeAnswer) {
        const res = await runSubAgent('compose_answer', () => handlers.composeAnswer(state));
        statuses.compose_answer = res.meta;
        if (res.ok && typeof res.value === 'string' && res.value.trim()) {
          answer = res.value;
        } else {
          const msg = res.ok ? 'Answer composer returned empty or non-string output.' : res.meta.error;
          if (res.ok) {
            statuses.compose_answer = { ...res.meta, status: 'INVALID_OUTPUT', error: msg, error_code: 'INVALID_AGENT_OUTPUT' };
          }
          errors.push({ agent: 'compose_answer', code: statuses.compose_answer.error_code, error: msg });
          answer = state.evidenceVerified
            ? 'Partial results retrieved, but answer synthesis failed. Inspect structured evidence and citations directly.'
            : 'Insufficient verified evidence in the uploaded document to answer this question.';
        }
      } else {
        answer = state.evidenceVerified
          ? (state.conflicts?.length
            ? `Grounded evidence found with ${state.conflicts.length} conflicting agent result(s) requiring review.`
            : 'Grounded answer generated from retrieved evidence.')
          : 'Insufficient verified evidence in the uploaded document to answer this question.';
      }
      return {
        answer,
        agentStatuses: statuses,
        agentErrors: errors,
        routeLog: [...(state.routeLog || []), { node: 'compose_answer' }],
      };
    })
    .addEdge(START, 'understand_query')
    .addEdge('understand_query', 'retrieve_structured_data')
    .addEdge('retrieve_structured_data', 'retrieve_document_evidence')
    .addConditionalEdges(
      'retrieve_document_evidence',
      (state) => ((state.requiredAgents || []).some((a) => a !== 'research') ? 'route_specialist_agents' : 'verify_evidence'),
      {
        route_specialist_agents: 'route_specialist_agents',
        verify_evidence: 'verify_evidence',
      },
    )
    .addEdge('route_specialist_agents', 'verify_evidence')
    .addEdge('verify_evidence', 'compose_answer')
    .addEdge('compose_answer', END);

  const compiled = graph.compile({ checkpointer: workflowCheckpointer });
  const threadId = `research_${executionId}_${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  const finalState = await compiled.invoke(
    {
      query,
      executionId,
      intent: 'metric_lookup',
      requiredAgents: ['research'],
      structuredData: [],
      documentEvidence: [],
      agentOutputs: {},
      agentStatuses: {},
      agentErrors: [],
      conflicts: [],
      provenance: [],
      evidenceVerified: false,
      answer: '',
      routeLog: [],
    },
    { configurable: { thread_id: threadId } },
  );

  const statusEntries = Object.values(finalState.agentStatuses || {});
  const failedCount = statusEntries.filter((s) => s.status !== 'COMPLETED').length;
  const completedCount = statusEntries.filter((s) => s.status === 'COMPLETED').length;
  const workflowStatus = failedCount === 0
    ? (finalState.conflicts.length > 0 ? 'NEEDS_REVIEW' : 'COMPLETED')
    : (completedCount > 0 || Object.keys(finalState.agentOutputs || {}).length > 0 || finalState.evidenceVerified)
      ? 'PARTIAL'
      : 'FAILED';

  const researchTotalDurationMs = statusEntries.reduce((acc, s) => acc + (Number(s.duration_ms) || 0), 0);
  await recordWorkflowTrace({
    workflow_id: threadId,
    execution_id: executionId,
    user_id: options?.userId ?? null,
    run_name: 'research_query_workflow',
    run_type: 'chain',
    status: workflowStatus,
    duration_ms: researchTotalDurationMs,
    inputs: {
      execution_id: executionId,
      intent: finalState.intent,
      required_agents: finalState.requiredAgents,
    },
    outputs: {
      status: workflowStatus,
      evidence_verified: finalState.evidenceVerified,
      conflicts_count: finalState.conflicts.length,
      provenance_count: finalState.provenance.length,
    },
    error: finalState.agentErrors.length ? finalState.agentErrors[0].error : null,
  });

  return {
    orchestration_engine: 'langgraph.js',
    thread_id: threadId,
    status: workflowStatus,
    intent: finalState.intent,
    required_agents: finalState.requiredAgents,
    evidence_verified: finalState.evidenceVerified,
    has_conflicts: finalState.conflicts.length > 0,
    conflicts: finalState.conflicts,
    provenance: finalState.provenance,
    agent_statuses: finalState.agentStatuses,
    agent_errors: finalState.agentErrors,
    route_log: finalState.routeLog,
    agent_outputs: finalState.agentOutputs,
    structured_data: finalState.structuredData,
    document_evidence: finalState.documentEvidence,
    answer: finalState.answer,
  };
}


