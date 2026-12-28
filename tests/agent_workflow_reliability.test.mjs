// Stage 5 Unit & Integration Tests: AI Agent Orchestration and Workflow Reliability
// Uses deterministic mocks and synthetic fixtures only — no live LLMs, embeddings, DB, or real PDFs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  STAGE_DEFINITIONS,
  WorkflowConflictError,
  isWorkflowRunning,
  resetWorkflowLocksForTests,
  isRetryableStageError,
  validateStageResult,
  runLangGraphSixAgentWorkflow,
  classifyResearchIntent,
  detectResearchAgentConflicts,
  runLangGraphResearchWorkflow,
} from '../server/langgraphWorkflow.js';
import { orchestrateDocument } from '../server/documentProcessor.js';

function makeValidRunners(overrides = {}) {
  const calls = [];
  const record = (n, extra) => {
    calls.push(n);
    return extra;
  };
  const runners = {
    stage1: async ({ executionId }) => {
      record(1);
      return {
        status: 'COMPLETED',
        output: { pages_count: 2, sheets_count: 0, table_count: 1, doc_id: executionId },
        records_processed: 2,
        warnings: [],
        conflicts: [],
        output_summary: 'Parsed 2 synthetic pages',
      };
    },
    stage2: async () => {
      record(2);
      return {
        status: 'COMPLETED',
        output: {
          metrics: [
            {
              canonical_metric: 'operating_revenue',
              metric_name: 'Operating Revenue',
              value: 1000,
              unit: 'INR Cr',
              currency: 'INR',
              period: 'FY2025',
              reporting_scope: 'consolidated',
              source: 'synthetic.pdf',
              page: 1,
              table: 'Income Statement',
              evidence: { document: 'synthetic.pdf', page: 1, table: 'Income Statement' },
              verification_status: 'VERIFIED',
            },
          ],
        },
        records_processed: 1,
        warnings: [],
        conflicts: [],
        output_summary: 'Extracted 1 metric',
      };
    },
    stage3: async ({ savedOutputs }) => {
      record(3);
      assert.ok(Array.isArray(savedOutputs.extraction?.metrics), 'stage3 must receive stage2 extraction');
      return {
        status: 'COMPLETED',
        output: {
          validated_metrics: savedOutputs.extraction.metrics,
          validated_extraction: savedOutputs.extraction,
        },
        records_processed: savedOutputs.extraction.metrics.length,
        warnings: [],
        conflicts: [],
        output_summary: 'Validated 1 metric',
      };
    },
    stage4: async ({ savedOutputs }) => {
      record(4);
      assert.ok(Array.isArray(savedOutputs.validation?.validated_metrics), 'stage4 must receive stage3 validation');
      return {
        status: 'COMPLETED',
        output: {
          normalized_metrics: savedOutputs.validation.validated_metrics,
        },
        records_processed: savedOutputs.validation.validated_metrics.length,
        warnings: [],
        conflicts: [],
        output_summary: 'Normalized 1 metric',
      };
    },
    stage5: async ({ savedOutputs }) => {
      record(5);
      assert.ok(Array.isArray(savedOutputs.normalization?.normalized_metrics), 'stage5 must receive stage4 normalization');
      return {
        status: 'COMPLETED',
        output: {
          ratios: [
            {
              name: 'current_ratio',
              value: 2.0,
              source: 'synthetic.pdf',
              page: 2,
              evidence: { document: 'synthetic.pdf', page: 2, table: 'Balance Sheet' },
            },
          ],
        },
        records_processed: 1,
        warnings: [],
        conflicts: [],
        output_summary: 'Calculated 1 ratio',
      };
    },
    stage6: async ({ savedOutputs }) => {
      record(6);
      assert.ok(Array.isArray(savedOutputs.financial_analysis?.ratios), 'stage6 must receive stage5 ratios');
      return {
        status: 'COMPLETED',
        output: {
          source_references: [
            { source: 'synthetic.pdf', page: 1, table: 'Income Statement' },
          ],
          summary: 'Synthetic report ready',
        },
        records_processed: 1,
        warnings: [],
        conflicts: [],
        output_summary: 'Generated reporting summary',
        reportingBundle: { analysisStatus: 'success', ragStatus: 'success' },
      };
    },
    ...overrides,
  };
  return { runners, calls };
}

function makeSyntheticDoc() {
  return {
    filename: 'synthetic_fy2025.csv',
    file_type: 'csv',
    document_type: 'csv',
    content: [
      'Line Item,FY2025,FY2024',
      'Operating Revenue,1000,900',
      'Current Assets,400,350',
      'Current Liabilities,200,175',
      'Cash and Cash Equivalents,120,100',
      'Net Cash from Operating Activities,240,210',
    ].join('\n'),
    sheets: [
      {
        name: 'Financials',
        rows: [
          ['Line Item', 'FY2025', 'FY2024'],
          ['Operating Revenue', '1000', '900'],
          ['Current Assets', '400', '350'],
          ['Current Liabilities', '200', '175'],
          ['Cash and Cash Equivalents', '120', '100'],
          ['Net Cash from Operating Activities', '240', '210'],
        ],
      },
    ],
    pages: [],
    tables: [],
    table_count: 1,
  };
}

test.afterEach(() => {
  resetWorkflowLocksForTests();
});

// 1. Successful multi-agent execution
test('1. Successful multi-agent execution completes six-agent and research workflows with valid metadata', async () => {
  const { runners, calls } = makeValidRunners();
  const res = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'ok.pdf' },
    executionId: 'wf_ok_1',
    runners,
  });

  assert.equal(res.workflowStatus, 'COMPLETED');
  assert.equal(res.workflow.status, 'COMPLETED');
  assert.equal(res.workflow.orchestration_engine, 'langgraph.js');
  assert.deepEqual(res.workflow.execution_order, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(calls, [1, 2, 3, 4, 5, 6]);
  assert.equal(res.stageErrors.length, 0);
  for (const st of res.workflow.stages) {
    assert.equal(st.status, 'COMPLETED');
    assert.equal(st.schema_valid, true);
    assert.equal(st.attempts, 1);
    assert.ok(st.started_at && st.completed_at, `stage ${st.stage_number} should record timestamps`);
  }

  // Also smoke-test full orchestrateDocument with synthetic CSV and skipLlmExtraction
  const docRes = await orchestrateDocument(makeSyntheticDoc(), 'orch_ok_1', {
    skipLlmExtraction: true,
    stageMaxRetries: 1,
  });
  assert.equal(docRes.workflow.orchestration_engine, 'langgraph.js');
  assert.deepEqual(docRes.workflow.execution_order, [1, 2, 3, 4, 5, 6]);
  assert.ok(['COMPLETED', 'NEEDS_REVIEW'].includes(docRes.workflow.status));
  assert.equal(docRes.workflow.retry_config.max_retries, 1);

  // Research workflow COMPLETED path
  const research = await runLangGraphResearchWorkflow({
    query: 'Compare FY2025 revenue versus peer',
    executionId: 'res_ok_1',
    handlers: {
      retrieveStructured: async () => [{ name: 'operating_revenue', value: 1000, period: 'FY2025', reporting_scope: 'consolidated', source: 'synthetic.pdf', page: 1 }],
      retrieveEvidence: async () => [{ source: 'synthetic.pdf', page: 1, snippet: 'Operating Revenue 1000' }],
      runComparison: async () => ({ summary: 'Peer comparison complete', sources: [{ source: 'peer.pdf', page: 2 }] }),
      composeAnswer: async () => 'Operating revenue is 1000 compared to peer benchmark.',
    },
  });
  assert.equal(research.status, 'COMPLETED');
  assert.equal(research.intent, 'comparison');
  assert.equal(research.evidence_verified, true);
  assert.equal(research.has_conflicts, false);
  assert.equal(research.agent_errors.length, 0);
  assert.equal(research.agent_statuses.comparison.status, 'COMPLETED');
  assert.equal(research.agent_statuses.compose_answer.status, 'COMPLETED');
});

// 2. Agent execution ordering & upstream dependency guard
test('2. Agent execution ordering enforces strict 1..6 sequence and guards missing upstream outputs', async () => {
  assert.deepEqual(STAGE_DEFINITIONS.map((d) => d.stage_number), [1, 2, 3, 4, 5, 6]);

  const { runners, calls } = makeValidRunners();
  const res = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'order.pdf' },
    executionId: 'wf_order_1',
    runners,
  });

  assert.deepEqual(calls, [1, 2, 3, 4, 5, 6]);
  for (let i = 1; i < res.workflow.stages.length; i++) {
    assert.equal(
      res.workflow.stages[i].input_reference,
      res.workflow.stages[i - 1].output_reference,
      `stage ${i + 1} input_reference must match stage ${i} output_reference`,
    );
  }

  // Simulate resuming at stage 3 with missing saved_outputs.extraction (stage 2 output)
  const fakePrior = {
    workflow_id: 'wf_missing_dep',
    stages: STAGE_DEFINITIONS.map((d) => ({
      stage_number: d.stage_number,
      stage_key: d.key,
      status: d.stage_number <= 2 ? 'COMPLETED' : 'PENDING',
      output_reference: `stage_${d.stage_number}_output`,
    })),
    saved_outputs: {
      document_agent: { pages_count: 1, sheets_count: 0 },
      extraction: null, // missing required upstream output
    },
  };
  let stage3Called = false;
  const depRes = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'missing_dep.pdf' },
    executionId: 'wf_missing_dep_1',
    options: { resumeFromWorkflow: fakePrior, retryFromStage: 3 },
    runners: makeValidRunners({
      stage3: async () => {
        stage3Called = true;
        return { status: 'COMPLETED', output: { validated_metrics: [] } };
      },
    }).runners,
  });
  assert.equal(stage3Called, true);
  // Stage 2 cannot be reused without its saved output object, so stage 2 re-runs and restores dependency cleanly before stage 3
  assert.equal(depRes.workflow.stages[1].reused_from_previous_run, false);
  assert.equal(depRes.workflow.stages[1].status, 'COMPLETED');
  assert.equal(depRes.workflow.status, 'COMPLETED');

  // Direct upstream missing dependency failure: stage 1 completes, stage 2 fails silently when forced missing?
  // Test via direct resume where stage 1 is COMPLETED in prior but stage 2 explicitly returns non-object
  const brokenUpstream = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'broken_up.pdf' },
    executionId: 'wf_broken_up_1',
    runners: makeValidRunners({
      stage2: async () => ({ status: 'COMPLETED', output: { metrics: 'not-an-array' } }),
    }).runners,
  });
  assert.equal(brokenUpstream.workflow.stages[1].status, 'FAILED');
  assert.equal(brokenUpstream.workflow.stages[1].error_code, 'INVALID_AGENT_OUTPUT');
  assert.equal(brokenUpstream.workflow.stages[2].status, 'BLOCKED');
  assert.equal(brokenUpstream.workflow.stages[5].status, 'BLOCKED');
});

// 3. Agent timeout
test('3. Agent timeout terminates slow six-agent stages and research sub-agents cleanly', async () => {
  const { runners, calls } = makeValidRunners({
    stage3: async () => {
      calls.push(3);
      await new Promise((r) => setTimeout(r, 150));
      return { status: 'COMPLETED', output: { validated_metrics: [] } };
    },
  });

  const res = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'timeout.pdf' },
    executionId: 'wf_timeout_1',
    options: { stageTimeoutMs: 30, stageMaxRetries: 0 },
    runners,
  });

  assert.equal(res.workflowStatus, 'FAILED');
  assert.equal(res.workflow.stages[2].status, 'FAILED');
  assert.equal(res.workflow.stages[2].timed_out, true);
  assert.equal(res.workflow.stages[2].error_code, 'STAGE_TIMEOUT');
  assert.equal(res.workflow.stages[3].status, 'BLOCKED');
  assert.equal(res.workflow.stages[4].status, 'BLOCKED');
  assert.equal(res.workflow.stages[5].status, 'BLOCKED');
  assert.deepEqual(calls, [1, 2, 3]);

  // Research workflow sub-agent timeout preserves sibling evidence & results
  const research = await runLangGraphResearchWorkflow({
    query: 'Analyze debt risk and red flags',
    executionId: 'res_timeout_1',
    options: { agentTimeoutMs: 30, maxRetries: 0 },
    handlers: {
      retrieveStructured: async () => [{ name: 'total_debt', value: 500, period: 'FY2025', source: 'r.pdf', page: 4 }],
      retrieveEvidence: async () => [{ source: 'r.pdf', page: 4, snippet: 'Total debt is 500' }],
      runRedFlag: async () => {
        await new Promise((r) => setTimeout(r, 150));
        return { flags: [] };
      },
      composeAnswer: async () => 'Structured debt data retrieved despite specialist timeout.',
    },
  });
  assert.equal(research.status, 'PARTIAL');
  assert.equal(research.agent_statuses.red_flag.status, 'TIMED_OUT');
  assert.equal(research.agent_statuses.red_flag.error_code, 'STAGE_TIMEOUT');
  assert.equal(research.agent_statuses.retrieve_structured_data.status, 'COMPLETED');
  assert.equal(research.structured_data.length, 1);
  assert.equal(research.evidence_verified, true);
});

// 4. Retry limits
test('4. Retry limits recover from transient failures, stop at max retries, and never retry non-retryable errors', async () => {
  // 4a. Recovers on attempt 2
  let transientAttempts = 0;
  const recovered = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'retry_recover.pdf' },
    executionId: 'wf_retry_recover',
    options: { stageMaxRetries: 2, stageRetryDelayMs: 5 },
    runners: makeValidRunners({
      stage2: async () => {
        transientAttempts++;
        if (transientAttempts === 1) {
          const err = new Error('HTTP 503 temporarily unavailable');
          err.status = 503;
          throw err;
        }
        return { status: 'COMPLETED', output: { metrics: [] }, records_processed: 0 };
      },
    }).runners,
  });
  assert.equal(recovered.workflowStatus, 'COMPLETED');
  assert.equal(transientAttempts, 2);
  assert.equal(recovered.workflow.stages[1].attempts, 2);
  assert.equal(recovered.workflow.stages[1].retry_history.length, 1);

  // 4b. Stops at stageMaxRetries + 1 for persistent transient error
  let persistAttempts = 0;
  const exhausted = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'retry_exhaust.pdf' },
    executionId: 'wf_retry_exhaust',
    options: { stageMaxRetries: 2, stageRetryDelayMs: 5 },
    runners: makeValidRunners({
      stage2: async () => {
        persistAttempts++;
        const err = new Error('Upstream 429 rate limit');
        err.status = 429;
        throw err;
      },
    }).runners,
  });
  assert.equal(exhausted.workflowStatus, 'FAILED');
  assert.equal(persistAttempts, 3);
  assert.equal(exhausted.workflow.stages[1].attempts, 3);
  assert.equal(exhausted.workflow.stages[1].retry_history.length, 3);

  // 4c. Non-retryable error & INVALID_AGENT_OUTPUT stop at attempt 1
  assert.equal(isRetryableStageError({ code: 'INVALID_AGENT_OUTPUT' }), false);
  assert.equal(isRetryableStageError({ code: 'MISSING_UPSTREAM_DEPENDENCY' }), false);
  assert.equal(isRetryableStageError({ code: 'DUPLICATE_EXECUTION' }), false);
  assert.equal(isRetryableStageError({ retryable: false, status: 503 }), false);
  assert.equal(isRetryableStageError({ status: 503 }), true);
  assert.equal(isRetryableStageError({ code: 'STAGE_TIMEOUT' }), true);

  let nonRetryAttempts = 0;
  const noRetry = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'no_retry.pdf' },
    executionId: 'wf_no_retry',
    options: { stageMaxRetries: 3, stageRetryDelayMs: 5 },
    runners: makeValidRunners({
      stage2: async () => {
        nonRetryAttempts++;
        const err = new Error('Bad input schema');
        err.retryable = false;
        throw err;
      },
    }).runners,
  });
  assert.equal(noRetry.workflowStatus, 'FAILED');
  assert.equal(nonRetryAttempts, 1);
  assert.equal(noRetry.workflow.stages[1].attempts, 1);

  // Also verify research runSubAgent reports actual attempts (1) on non-retryable error even with maxRetries: 2
  let researchCalls = 0;
  const resNoRetry = await runLangGraphResearchWorkflow({
    query: 'Extract footnote capex',
    executionId: 'res_no_retry',
    options: { maxRetries: 2, retryDelayMs: 5 },
    handlers: {
      runExtraction: async () => {
        researchCalls++;
        return undefined; // INVALID_AGENT_OUTPUT -> non-retryable
      },
    },
  });
  assert.equal(researchCalls, 1);
  assert.equal(resNoRetry.agent_statuses.extraction.status, 'INVALID_OUTPUT');
  assert.equal(resNoRetry.agent_statuses.extraction.attempts, 1);
});

// 5. Agent failure and recovery
test('5. Agent failure blocks downstream stages, clears stale outputs, and redacts secrets', async () => {
  const fakeKey = 'AIzaSyTestFakeKey1234567890abcdefghijklmnop';
  const prior = {
    workflow_id: 'wf_fail_stale',
    stages: STAGE_DEFINITIONS.map((d) => ({
      stage_number: d.stage_number,
      stage_key: d.key,
      status: 'COMPLETED',
      output_reference: `stage_${d.stage_number}_output`,
    })),
    saved_outputs: {
      document_agent: { pages_count: 2, sheets_count: 0 },
      extraction: { metrics: [{ canonical_metric: 'revenue', value: 100 }] },
      validation: { validated_metrics: [{ canonical_metric: 'revenue', value: 100 }] },
      normalization: { normalized_metrics: [{ canonical_metric: 'revenue', value: 100 }] },
      financial_analysis: { ratios: [{ name: 'current_ratio', value: 99 }] },
      reporting: { summary: 'STALE_REPORT' },
    },
  };

  const res = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'fail.pdf' },
    executionId: 'wf_fail_1',
    options: { resumeFromWorkflow: prior, retryFromStage: 3 },
    runners: makeValidRunners({
      stage3: async () => {
        throw new Error(`Validation failed with api_key=${fakeKey} and Bearer sk-test-secret-token-12345`);
      },
    }).runners,
  });

  assert.equal(res.workflowStatus, 'FAILED');
  assert.equal(res.workflow.stages[2].status, 'FAILED');
  assert.equal(res.workflow.stages[3].status, 'BLOCKED');
  assert.equal(res.workflow.stages[4].status, 'BLOCKED');
  assert.equal(res.workflow.stages[5].status, 'BLOCKED');
  // Stale downstream outputs cleared
  assert.equal(res.savedOutputs.validation, null);
  assert.equal(res.savedOutputs.normalization, null);
  assert.equal(res.savedOutputs.financial_analysis, null);
  assert.equal(res.savedOutputs.reporting, null);
  // Prior completed upstream outputs preserved
  assert.ok(res.savedOutputs.document_agent);
  assert.ok(res.savedOutputs.extraction);
  // Secrets redacted
  assert.ok(!String(res.workflow.stages[2].error_details).includes(fakeKey));
  assert.ok(!String(res.workflow.stages[2].error_details).includes('sk-test-secret-token-12345'));
  assert.ok(!JSON.stringify(res.stageErrors).includes(fakeKey));
});

// 6. Workflow resume
test('6. Workflow resume reuses COMPLETED upstream stages and clears stale downstream stages', async () => {
  const { runners: firstRunners } = makeValidRunners({
    stage4: async () => {
      throw new Error('Transient normalization crash');
    },
  });
  const first = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'resume.pdf' },
    executionId: 'wf_resume_1',
    runners: firstRunners,
  });
  assert.equal(first.workflowStatus, 'FAILED');
  assert.equal(first.workflow.stages[0].status, 'COMPLETED');
  assert.equal(first.workflow.stages[1].status, 'COMPLETED');
  assert.equal(first.workflow.stages[2].status, 'COMPLETED');
  assert.equal(first.workflow.stages[3].status, 'FAILED');
  assert.equal(first.workflow.stages[4].status, 'BLOCKED');

  const rerunCalls = [];
  const { runners: secondRunners } = makeValidRunners({
    stage1: async () => { rerunCalls.push(1); throw new Error('Stage 1 should not rerun'); },
    stage2: async () => { rerunCalls.push(2); throw new Error('Stage 2 should not rerun'); },
    stage3: async () => { rerunCalls.push(3); throw new Error('Stage 3 should not rerun'); },
    stage4: async ({ savedOutputs }) => {
      rerunCalls.push(4);
      return {
        status: 'COMPLETED',
        output: { normalized_metrics: savedOutputs.validation.validated_metrics },
        records_processed: savedOutputs.validation.validated_metrics.length,
        output_summary: 'Normalized on resume',
      };
    },
    stage5: async () => {
      rerunCalls.push(5);
      return { status: 'COMPLETED', output: { ratios: [{ name: 'current_ratio', value: 2.1 }] }, records_processed: 1 };
    },
    stage6: async () => {
      rerunCalls.push(6);
      return { status: 'COMPLETED', output: { source_references: [] }, records_processed: 0 };
    },
  });

  const resumed = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'resume.pdf' },
    executionId: 'wf_resume_1',
    options: { resumeFromWorkflow: first.workflow, retryFromStage: 4 },
    runners: secondRunners,
  });
  assert.equal(resumed.workflowStatus, 'COMPLETED');
  assert.deepEqual(rerunCalls, [4, 5, 6]);
  assert.equal(resumed.workflow.stages[0].reused_from_previous_run, true);
  assert.equal(resumed.workflow.stages[1].reused_from_previous_run, true);
  assert.equal(resumed.workflow.stages[2].reused_from_previous_run, true);
  assert.equal(resumed.workflow.stages[3].reused_from_previous_run, false);
  assert.deepEqual(resumed.workflow.execution_order, [1, 2, 3, 4, 5, 6]);
});

// 7. Duplicate execution prevention
test('7. Duplicate execution prevention blocks concurrent runs for same executionId and releases lock afterward', async () => {
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const { runners } = makeValidRunners({
    stage2: async () => {
      await gate;
      return { status: 'COMPLETED', output: { metrics: [] } };
    },
  });

  const firstPromise = runLangGraphSixAgentWorkflow({
    doc: { filename: 'dup.pdf' },
    executionId: 'wf_dup_lock',
    runners,
  });

  // Give the event loop one microtask to acquire lock
  await Promise.resolve();
  assert.equal(isWorkflowRunning('wf_dup_lock'), true);

  await assert.rejects(
    () => runLangGraphSixAgentWorkflow({
      doc: { filename: 'dup.pdf' },
      executionId: 'wf_dup_lock',
      runners: makeValidRunners().runners,
    }),
    (err) => err instanceof WorkflowConflictError && err.code === 'DUPLICATE_EXECUTION' && err.status === 409,
  );

  releaseFirst();
  const firstRes = await firstPromise;
  assert.equal(firstRes.workflowStatus, 'COMPLETED');
  assert.equal(isWorkflowRunning('wf_dup_lock'), false);

  // Subsequent sequential run succeeds after lock release
  const secondRes = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'dup.pdf' },
    executionId: 'wf_dup_lock',
    runners: makeValidRunners().runners,
  });
  assert.equal(secondRes.workflowStatus, 'COMPLETED');

  // Lock must also be released on failure
  await runLangGraphSixAgentWorkflow({
    doc: { filename: 'dup_fail.pdf' },
    executionId: 'wf_dup_fail',
    runners: makeValidRunners({
      stage1: async () => { throw new Error('Boom'); },
    }).runners,
  });
  assert.equal(isWorkflowRunning('wf_dup_fail'), false);
});

// 8. Invalid agent output
test('8. Invalid agent output fails validation cleanly without silently advancing or retrying', async () => {
  assert.equal(validateStageResult('financial_extraction', null).valid, false);
  assert.equal(validateStageResult('financial_extraction', { status: 'BOGUS', output: { metrics: [] } }).valid, false);
  assert.equal(validateStageResult('financial_extraction', { status: 'COMPLETED', output: { metrics: 'bad' } }).valid, false);
  assert.equal(validateStageResult('validation_reconciliation', { status: 'COMPLETED', output: {} }).valid, false);
  assert.equal(validateStageResult('normalization', { status: 'COMPLETED', output: {} }).valid, false);
  assert.equal(validateStageResult('financial_calculation', { status: 'COMPLETED', output: {} }).valid, false);
  assert.throws(
    () => validateStageResult('financial_extraction', { status: 'FAILED', error: 'stage reported failed' }),
    /stage reported failed/,
  );

  // Live workflow with invalid stage output
  let attempts = 0;
  const badRes = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'bad_output.pdf' },
    executionId: 'wf_bad_out',
    options: { stageMaxRetries: 2, stageRetryDelayMs: 5 },
    runners: makeValidRunners({
      stage2: async () => {
        attempts++;
        return null;
      },
    }).runners,
  });
  assert.equal(attempts, 1);
  assert.equal(badRes.workflowStatus, 'FAILED');
  assert.equal(badRes.workflow.stages[1].schema_valid, false);
  assert.equal(badRes.workflow.stages[1].error_code, 'INVALID_AGENT_OUTPUT');
  assert.equal(badRes.workflow.stages[2].status, 'BLOCKED');

  // Research workflow invalid specialist & retriever types
  const badResearch = await runLangGraphResearchWorkflow({
    query: 'Compare peer ratios',
    executionId: 'res_bad_out',
    handlers: {
      retrieveStructured: async () => ({ not: 'an array' }),
      runComparison: async () => 'not-an-object-or-array',
      composeAnswer: async () => '   ',
    },
  });
  assert.equal(badResearch.agent_statuses.retrieve_structured_data.status, 'INVALID_OUTPUT');
  assert.equal(badResearch.agent_statuses.comparison.status, 'INVALID_OUTPUT');
  assert.equal(badResearch.agent_statuses.compose_answer.status, 'INVALID_OUTPUT');
  assert.equal(badResearch.status, 'FAILED');
  assert.match(badResearch.answer, /Insufficient verified evidence/i);
});

// 9. Partial workflow completion
test('9. Partial workflow completion preserves succeeded specialist outputs and retrieved evidence', async () => {
  const research = await runLangGraphResearchWorkflow({
    query: 'Generate report on solvency risk',
    executionId: 'res_partial_1',
    handlers: {
      retrieveStructured: async () => [{ name: 'operating_revenue', value: 1200, period: 'FY2025', source: 'fy25.pdf', page: 3 }],
      retrieveEvidence: async () => [{ source: 'fy25.pdf', page: 3, snippet: 'Revenue was 1200' }],
      runReport: async () => {
        throw new Error('Report export renderer unavailable');
      },
      composeAnswer: async () => 'Revenue evidence retrieved; report export skipped due to error.',
    },
  });
  assert.equal(research.status, 'PARTIAL');
  assert.equal(research.evidence_verified, true);
  assert.equal(research.structured_data.length, 1);
  assert.equal(research.document_evidence.length, 1);
  assert.equal(research.agent_statuses.report.status, 'FAILED');
  assert.equal(research.agent_statuses.compose_answer.status, 'COMPLETED');
  assert.ok(research.agent_errors.some((e) => e.agent === 'report'));

  // Missing answer composer falls back honestly when evidence is absent (no invented facts)
  const emptyEvidence = await runLangGraphResearchWorkflow({
    query: 'What is the FY2025 EBITDA?',
    executionId: 'res_empty_1',
    handlers: {
      retrieveStructured: async () => [],
      retrieveEvidence: async () => [],
    },
  });
  assert.equal(emptyEvidence.evidence_verified, false);
  assert.match(emptyEvidence.answer, /Insufficient verified evidence/i);
});

// 10. Conflicting agent results
test('10. Conflicting agent results are detected across agents and trigger NEEDS_REVIEW status', async () => {
  const conflicts = detectResearchAgentConflicts(
    [
      {
        canonical_metric: 'operating_revenue',
        canonical_period_id: 'FY2025',
        reporting_scope: 'consolidated',
        value: 1000,
        currency: 'INR',
        unit: 'Cr',
        source: 'stmt.pdf',
        page: 10,
      },
    ],
    {
      extraction: {
        metrics: [
          {
            canonical_metric: 'operating_revenue',
            canonical_period_id: 'FY2025',
            reporting_scope: 'consolidated',
            value: 1125,
            currency: 'INR',
            unit: 'Cr',
            source: 'notes.pdf',
            page: 42,
          },
        ],
      },
    },
  );
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].type, 'agent_metric_conflict');
  assert.equal(conflicts[0].metric, 'operating_revenue');
  assert.equal(conflicts[0].values.length, 2);

  // Different reporting scope should NOT conflict
  const noConflictScope = detectResearchAgentConflicts(
    [{ canonical_metric: 'operating_revenue', canonical_period_id: 'FY2025', reporting_scope: 'consolidated', value: 1000 }],
    { extraction: { metrics: [{ canonical_metric: 'operating_revenue', canonical_period_id: 'FY2025', reporting_scope: 'standalone', value: 850 }] } },
  );
  assert.equal(noConflictScope.length, 0);

  const research = await runLangGraphResearchWorkflow({
    query: 'Extract footnote operating revenue',
    executionId: 'res_conflict_1',
    handlers: {
      retrieveStructured: async () => [
        { canonical_metric: 'operating_revenue', period: 'FY2025', reporting_scope: 'consolidated', value: 1000, source: 'stmt.pdf', page: 10 },
      ],
      runExtraction: async () => ({
        metrics: [
          { canonical_metric: 'operating_revenue', period: 'FY2025', reporting_scope: 'consolidated', value: 1125, source: 'notes.pdf', page: 42 },
        ],
      }),
    },
  });
  assert.equal(research.has_conflicts, true);
  assert.equal(research.status, 'NEEDS_REVIEW');
  assert.equal(research.conflicts.length, 1);
  assert.match(research.answer, /conflicting agent result/i);

  // Sanity check intent routing stays stable
  assert.equal(classifyResearchIntent('Show red flags and auditor risks').intent, 'risk_analysis');
});

// 11. Provenance preservation
test('11. Provenance preservation deduplicates source refs across retrievers, specialists, and six-agent stages', async () => {
  const research = await runLangGraphResearchWorkflow({
    query: 'Extract capex footnote details',
    executionId: 'res_prov_1',
    handlers: {
      retrieveStructured: async () => [
        { name: 'capex', value: 300, source: 'annual.pdf', page: 12, table: 'Cash Flow', row: 'Capex', column: 'FY2025' },
        { name: 'capex', value: 300, source: 'annual.pdf', page: 12, table: 'Cash Flow', row: 'Capex', column: 'FY2025' }, // dup
      ],
      retrieveEvidence: async () => [
        { source: 'annual.pdf', page: 45, sheet: null, table: 'Note 7', snippet: 'Capital expenditure additions' },
      ],
      runExtraction: async () => ({
        citations: [{ source: 'annual.pdf', page: 45, table: 'Note 7' }],
        metrics: [{ name: 'capex', value: 300, source: 'annual.pdf', page: 12, table: 'Cash Flow' }],
      }),
    },
  });
  assert.ok(Array.isArray(research.provenance));
  assert.equal(research.provenance.length, 4); // deduped duplicate structured_data row
  assert.ok(research.provenance.some((p) => p.origin === 'structured_data' && p.page === 12 && p.table === 'Cash Flow' && p.row === 'Capex'));
  assert.ok(research.provenance.some((p) => p.origin === 'document_evidence' && p.page === 45));
  assert.ok(research.provenance.some((p) => p.origin === 'extraction' && p.page === 45));

  // Six-agent workflow tracks evidence_integrity per stage
  const res = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'prov.pdf' },
    executionId: 'wf_prov_1',
    runners: makeValidRunners().runners,
  });
  assert.deepEqual(res.workflow.stages[1].evidence_integrity, {
    records_total: 1,
    records_with_evidence: 1,
    table_linked_count: 1,
    verified_count: 1,
  });
  assert.equal(res.workflow.stages[4].evidence_integrity.records_with_evidence, 1);
});

// 12. Error propagation & HTTP 409 guard wiring
test('12. Error propagation surfaces stage errors, marks failed workflow status, and wires 409 resume guard', async () => {
  const secret = 'AIzaSyFakeSecretPropagation9876543210abcdef';
  const res = await runLangGraphSixAgentWorkflow({
    doc: { filename: 'errprop.pdf' },
    executionId: 'wf_errprop_1',
    runners: makeValidRunners({
      stage5: async () => {
        const err = new Error(`Calculation engine error key=${secret}`);
        err.code = 'CALC_FAILURE';
        err.retryable = false;
        throw err;
      },
    }).runners,
  });

  assert.equal(res.workflowStatus, 'FAILED');
  assert.equal(res.workflow.status, 'FAILED');
  assert.equal(res.stageErrors.length, 1);
  assert.equal(res.stageErrors[0].stage, 'financial_calculation');
  assert.equal(res.stageErrors[0].stage_number, 5);
  assert.equal(res.stageErrors[0].code, 'CALC_FAILURE');
  assert.ok(!res.stageErrors[0].error.includes(secret));
  assert.ok(res.agentTrace.some((t) => t.agent === 'financial_calculation' && t.status === 'failed' && t.error_code === 'CALC_FAILURE'));
  assert.ok(res.agentTrace.some((t) => t.agent === 'financial_analysis_reporting' && t.status === 'blocked'));

  // Verify server.js wires both the import and HTTP 409 duplicate-resume check
  const serverSource = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(serverSource, /import\s*\{\s*isWorkflowRunning\s*\}\s*from\s*'\.\/server\/langgraphWorkflow\.js'/);
  assert.match(serverSource, /if\s*\(\s*isWorkflowRunning\(executionId\)\s*\)/);
  assert.match(serverSource, /err\?\.code\s*===\s*'DUPLICATE_EXECUTION'\s*\|\|\s*err\?\.status\s*===\s*409/);
});
