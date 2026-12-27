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

export const STAGE_DEFINITIONS = [
  { stage_number: 1, key: 'document_intelligence', agent_name: 'Document Intelligence Agent' },
  { stage_number: 2, key: 'financial_extraction', agent_name: 'Financial Extraction Agent' },
  { stage_number: 3, key: 'validation_reconciliation', agent_name: 'Validation & Reconciliation Agent' },
  { stage_number: 4, key: 'normalization', agent_name: 'Normalization Agent' },
  { stage_number: 5, key: 'financial_calculation', agent_name: 'Financial Calculation Agent' },
  { stage_number: 6, key: 'financial_analysis_reporting', agent_name: 'Financial Analysis & Reporting Agent' },
];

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
    error_details: null,
    output_summary: null,
    evidence_integrity: null,
    reused_from_previous_run: false,
  }));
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
  } = options || {};

  const workflowId = resumeFromWorkflow?.workflow_id || `wf_${executionId}_${Date.now()}`;
  const initialStages = makeInitialStages(workflowId, executionId);
  const initialSavedOutputs = {
    document_agent: resumeFromWorkflow?.saved_outputs?.document_agent || null,
    extraction: resumeFromWorkflow?.saved_outputs?.extraction || null,
    validation: resumeFromWorkflow?.saved_outputs?.validation || null,
    normalization: resumeFromWorkflow?.saved_outputs?.normalization || null,
    financial_analysis: resumeFromWorkflow?.saved_outputs?.financial_analysis || null,
    reporting: resumeFromWorkflow?.saved_outputs?.reporting || null,
  };

  const makeStageNode = (stageNumber, stageKey, outputSlot, execFn) => async (state) => {
    const stages = state.stages.map((s) => ({ ...s }));
    const st = stages[stageNumber - 1];
    const executionOrder = [...state.executionOrder];
    const stageErrors = [...state.stageErrors];
    const agentTrace = [...state.agentTrace];
    const savedOutputs = { ...state.savedOutputs };

    if (stageKey !== 'financial_analysis_reporting' && canReuseStage(state, stageNumber) && savedOutputs[outputSlot]) {
      const prev = (state.resumeFromWorkflow.stages || []).find((s) => Number(s.stage_number) === stageNumber);
      Object.assign(st, prev, { reused_from_previous_run: true });
      executionOrder.push(stageNumber);
      agentTrace.push({
        agent: stageKey,
        status: legacyStatus(st.status),
        duration_ms: 0,
        detail: `Reused completed Stage ${stageNumber} output`,
      });
      return { stages, executionOrder, agentTrace, savedOutputs };
    }

    st.status = 'RUNNING';
    if (stageNumber > 1) st.input_reference = stages[stageNumber - 2].output_reference;
    const t0 = Date.now();
    try {
      const result = await execFn({
        doc: state.doc,
        executionId: state.executionId,
        savedOutputs,
        override: state.stageOverrides?.[stageKey] || null,
        options: state.options,
        stageErrors,
      });
      st.execution_duration = Math.max(0, Date.now() - t0);
      st.status = result.status || 'COMPLETED';
      st.records_processed = Number(result.records_processed) || 0;
      st.warnings = Array.isArray(result.warnings) ? result.warnings : [];
      st.conflicts = Array.isArray(result.conflicts) ? result.conflicts : [];
      st.output_summary = result.output_summary || '';
      st.evidence_integrity = summarizeEvidenceIntegrity(stageKey, result.output);
      savedOutputs[outputSlot] = result.output;
      executionOrder.push(stageNumber);
      agentTrace.push({
        agent: stageKey,
        status: legacyStatus(st.status),
        duration_ms: st.execution_duration,
        detail: st.output_summary,
        evidence_integrity: st.evidence_integrity,
      });

      const patch = { stages, executionOrder, savedOutputs, agentTrace, stageErrors };
      if (result.extraStageErrors?.length) {
        patch.stageErrors = [...stageErrors, ...result.extraStageErrors];
      }
      if (result.reportingBundle) {
        patch.reportingBundle = result.reportingBundle;
      }
      return patch;
    } catch (err) {
      st.execution_duration = Math.max(0, Date.now() - t0);
      st.status = 'FAILED';
      st.error_details = err?.message || `${st.agent_name} failed.`;
      stageErrors.push({ stage: stageKey, stage_number: stageNumber, error: st.error_details });
      agentTrace.push({
        agent: stageKey,
        status: 'failed',
        duration_ms: st.execution_duration,
        detail: st.error_details,
      });
      return {
        stages,
        executionOrder,
        savedOutputs,
        stageErrors,
        agentTrace,
        blockedByStage: { stage_number: stageNumber, agent_name: st.agent_name },
      };
    }
  };

  const blockDownstreamNode = async (state) => {
    if (!state.blockedByStage) return {};
    const blocker = state.blockedByStage;
    const stages = state.stages.map((s) => ({ ...s }));
    const agentTrace = [...state.agentTrace];
    for (let i = blocker.stage_number; i < stages.length; i++) {
      stages[i].status = 'BLOCKED';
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
  const threadId = `${workflowId}:${Date.now()}`;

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
      retryFromStage,
      stageOverrides,
      options: { userId, skipLlmExtraction },
      reportingBundle: null,
    },
    { configurable: { thread_id: threadId } },
  );

  const workflowStatus = finalState.stages.some((s) => s.status === 'FAILED')
    ? 'FAILED'
    : finalState.stages.some((s) => s.status === 'BLOCKED')
      ? 'BLOCKED'
      : finalState.stages.some((s) => s.status === 'NEEDS_REVIEW')
        ? 'NEEDS_REVIEW'
        : 'COMPLETED';

  return {
    workflow: {
      workflow_id: workflowId,
      document_id: executionId,
      orchestration_engine: 'langgraph.js',
      graph_nodes: STAGE_DEFINITIONS.map((d) => d.key),
      checkpoint_thread_id: threadId,
      status: workflowStatus,
      execution_mode: 'strict_sequential',
      execution_order: finalState.executionOrder,
      stages: finalState.stages,
      saved_outputs: finalState.savedOutputs,
      updated_at: new Date().toISOString(),
    },
    savedOutputs: finalState.savedOutputs,
    stageErrors: finalState.stageErrors,
    agentTrace: finalState.agentTrace,
    reportingBundle: finalState.reportingBundle,
    workflowStatus,
  };
}

// ============================================================
// Separate LangGraph.js Research Query Workflow (Intent-Routed)
// Only invokes Extraction / Red Flag / Comparison / Report when needed.
// ============================================================
const ResearchWorkflowState = Annotation.Root({
  query: Annotation(),
  executionId: Annotation(),
  intent: Annotation(),
  requiredAgents: Annotation(),
  structuredData: Annotation(),
  documentEvidence: Annotation(),
  agentOutputs: Annotation(),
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

export async function runLangGraphResearchWorkflow({
  query,
  executionId,
  handlers = {},
}) {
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
      const data = handlers.retrieveStructured ? await handlers.retrieveStructured(state.query, state.executionId) : null;
      return {
        structuredData: data,
        routeLog: [...(state.routeLog || []), { node: 'retrieve_structured_data', count: Array.isArray(data) ? data.length : 0 }],
      };
    })
    .addNode('retrieve_document_evidence', async (state) => {
      const ev = handlers.retrieveEvidence ? await handlers.retrieveEvidence(state.query, state.executionId) : [];
      return {
        documentEvidence: ev,
        routeLog: [...(state.routeLog || []), { node: 'retrieve_document_evidence', count: Array.isArray(ev) ? ev.length : 0 }],
      };
    })
    .addNode('route_specialist_agents', async (state) => {
      const outputs = { ...(state.agentOutputs || {}) };
      const log = [...(state.routeLog || [])];
      for (const agent of state.requiredAgents || []) {
        if (agent === 'extraction' && handlers.runExtraction) {
          outputs.extraction = await handlers.runExtraction(state.query, state.executionId);
          log.push({ node: 'specialist_extraction', invoked: true });
        } else if (agent === 'red_flag' && handlers.runRedFlag) {
          outputs.red_flag = await handlers.runRedFlag(state.query, state.executionId);
          log.push({ node: 'specialist_red_flag', invoked: true });
        } else if (agent === 'comparison' && handlers.runComparison) {
          outputs.comparison = await handlers.runComparison(state.query, state.executionId);
          log.push({ node: 'specialist_comparison', invoked: true });
        } else if (agent === 'report' && handlers.runReport) {
          outputs.report = await handlers.runReport(state.query, state.executionId);
          log.push({ node: 'specialist_report', invoked: true });
        }
      }
      return { agentOutputs: outputs, routeLog: log };
    })
    .addNode('verify_evidence', async (state) => {
      const hasData = (Array.isArray(state.structuredData) && state.structuredData.length > 0) ||
        (Array.isArray(state.documentEvidence) && state.documentEvidence.length > 0);
      return {
        evidenceVerified: hasData,
        routeLog: [...(state.routeLog || []), { node: 'verify_evidence', verified: hasData }],
      };
    })
    .addNode('compose_answer', async (state) => {
      const answer = handlers.composeAnswer
        ? await handlers.composeAnswer(state)
        : (state.evidenceVerified ? 'Grounded answer generated from retrieved evidence.' : 'Insufficient verified evidence in the uploaded document to answer this question.');
      return {
        answer,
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
  const threadId = `research_${executionId}_${Date.now()}`;
  const finalState = await compiled.invoke(
    {
      query,
      executionId,
      intent: 'metric_lookup',
      requiredAgents: ['research'],
      structuredData: [],
      documentEvidence: [],
      agentOutputs: {},
      evidenceVerified: false,
      answer: '',
      routeLog: [],
    },
    { configurable: { thread_id: threadId } },
  );

  return {
    orchestration_engine: 'langgraph.js',
    thread_id: threadId,
    intent: finalState.intent,
    required_agents: finalState.requiredAgents,
    evidence_verified: finalState.evidenceVerified,
    route_log: finalState.routeLog,
    agent_outputs: finalState.agentOutputs,
    answer: finalState.answer,
  };
}

