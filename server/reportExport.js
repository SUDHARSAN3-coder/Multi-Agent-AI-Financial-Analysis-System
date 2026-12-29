// Read-only PDF, JSON, CSV exports and unified structured report preview builder using pure-JS pdf-lib.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { compareLatestYears } from './comparison.js';
import { enrichEvidenceVerification, filterVerifiedMetrics } from './intelligenceEngine.js';
import { buildAllAnalystExplanations } from './analystExplanations.js';
import { buildEvidenceObject, formatEvidenceRef, resolveVerificationStatus } from './ragContext.js';

export const AGENTS = new Set([
  'document',
  'extraction',
  'validation',
  'red_flag',
  'orchestrator',
  'complete',
]);

const LABELS = {
  document: 'Executive Financial Summary',
  extraction: 'Verified Financial Statements',
  validation: 'Data Verification Summary',
  red_flag: 'Risk & Red Flag Analysis',
  orchestrator: 'Executive Financial Overview',
  complete: 'Complete Financial Report',
};

export function safeFilename(execution, agent, ext) {
  const base = String(execution?.filename || 'marketpulse')
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .slice(0, 48) || 'marketpulse';
  return `MarketPulse_${base}_${agent}.${ext}`;
}

export function buildReportDocument(execution, { agent = 'complete', includeEvaluation = true } = {}) {
  const safeAgent = AGENTS.has(agent) ? agent : 'complete';
  const extraction = execution.validated_extraction || execution.extraction || {};
  const allMetrics = extraction.metrics || [];
  const metrics = filterVerifiedMetrics(allMetrics);
  const excludedMetrics = allMetrics.filter((m) => !metrics.includes(m));
  const calcs = extraction.calculations || [];
  const allRatios = execution.financial_analysis?.ratios || [];
  const ratios = allRatios.filter((r) => r.calculation_status !== 'NEEDS_REVIEW' && !r.anomaly_detected);
  const withheldRatios = allRatios.filter((r) => r.calculation_status === 'NEEDS_REVIEW' || r.anomaly_detected);
  const risks8 = execution.risk_analysis?.findings_8part || execution.red_flags?.findings_8part || [];
  const findings = execution.red_flags?.findings || [];
  const synthesis = execution.synthesis || null;
  const wfStages = Array.isArray(execution.workflow?.stages) ? execution.workflow.stages : [];
  const redFlagStage = wfStages.find((s) => s.stage_key === 'financial_analysis_reporting' || s.stage_number === 6 || s.key === 'stage6');
  const redFlagStatus = String(
    execution.red_flag_status
    || redFlagStage?.status
    || execution.red_flags?.status
    || (execution.risk_analysis ? 'completed' : 'unavailable')
  ).toLowerCase();
  const stageLabel = (s) => s.stage_key || s.key || s.agent_name || s.name;
  const succeededStages = Array.isArray(execution.workflow?.succeeded_stages)
    ? execution.workflow.succeeded_stages
    : wfStages.filter((s) => ['COMPLETED', 'SUCCESS', 'SUCCEEDED'].includes(String(s.status || '').toUpperCase())).map(stageLabel);
  const failedStages = Array.isArray(execution.workflow?.failed_stages)
    ? execution.workflow.failed_stages
    : wfStages.filter((s) => String(s.status || '').toUpperCase() === 'FAILED').map(stageLabel);
  const blockedStages = Array.isArray(execution.workflow?.blocked_stages)
    ? execution.workflow.blocked_stages
    : wfStages.filter((s) => String(s.status || '').toUpperCase() === 'BLOCKED').map(stageLabel);
  const needsReviewStages = Array.isArray(execution.workflow?.needs_review_stages)
    ? execution.workflow.needs_review_stages
    : wfStages.filter((s) => String(s.status || '').toUpperCase() === 'NEEDS_REVIEW').map(stageLabel);
  let workflowStatus = execution.workflow?.workflow_status
    || ((failedStages.length || blockedStages.length)
      ? (succeededStages.length ? 'PARTIAL' : (failedStages.length ? 'FAILED' : 'BLOCKED'))
      : (execution.workflow?.status || (needsReviewStages.length ? 'NEEDS_REVIEW' : (execution.orchestration_status || execution.status || 'unknown'))));
  const orchStatusLower = String(execution.orchestration_status || '').toLowerCase();
  if (String(workflowStatus).toUpperCase() === 'COMPLETED') {
    if (orchStatusLower === 'failed') workflowStatus = 'FAILED';
    else if (orchStatusLower === 'partial' || String(execution.rag_status || '').toLowerCase() === 'failed') workflowStatus = 'PARTIAL';
    else if (orchStatusLower === 'needs_review') workflowStatus = 'NEEDS_REVIEW';
  }
  const partialCompletion = Boolean(execution.workflow?.partial_completion || String(workflowStatus).toUpperCase() === 'PARTIAL');
  const missingSections = [];
  if (!metrics.length) missingSections.push('verified_metrics');
  if (!ratios.length) missingSections.push('ratios');
  if (!execution.financial_analysis) missingSections.push('financial_analysis');
  if (['failed', 'blocked', 'unavailable', 'not_run', 'skipped'].includes(redFlagStatus) || !execution.risk_analysis) missingSections.push('risk_analysis');
  if (includeEvaluation && !execution.evaluation) missingSections.push('evaluation');
  const verification = enrichEvidenceVerification(execution);
  const yoy = compareLatestYears(execution);
  const explanations = buildAllAnalystExplanations({ ...execution, evidence_verification: verification }, { yoy });
  const evaluation = execution.evaluation || null;
  const retrievalEval = execution.retrieval_evaluation || null;
  const companyName = explanations.company_name;
  const periods = [...new Set(metrics.map((m) => m.period).filter(Boolean))];
  const scopes = [...new Set(metrics.map((m) => m.reporting_scope).filter((s) => s && s !== 'unknown'))];

  const PERF_KEYS = new Set(['revenue', 'operating_revenue', 'operating_expenses', 'total_expenses', 'operating_profit', 'ebit', 'ebitda', 'profit_before_tax', 'profit_after_tax', 'net_profit', 'eps', 'operating_cash_flow', 'investing_cash_flow', 'financing_cash_flow']);
  const POS_KEYS = new Set(['total_assets', 'total_liabilities', 'shareholders_equity', 'current_assets', 'current_liabilities', 'total_debt', 'cash_and_equivalents', 'cash_and_cash_equivalents']);
  const financialPerformance = metrics.filter((m) => PERF_KEYS.has(String(m.name || '').toLowerCase())).slice(0, 40);
  const financialPosition = metrics.filter((m) => POS_KEYS.has(String(m.name || '').toLowerCase())).slice(0, 40);
  const keyObservations = [
    ...(explanations.overview?.brief?.strengths || []),
    ...(explanations.overview?.brief?.weaknesses || []),
    ...(explanations.overview?.brief?.investigate_next || []),
  ].slice(0, 10);
  const sourceReferences = [...new Map(
    metrics.map((m) => {
      const ev = buildEvidenceObject(m, execution.filename || 'Uploaded document', execution.execution_id || '');
      const loc = ev.page !== null && ev.page !== undefined ? `p.${ev.page}` : (ev.sheet ? `sheet "${ev.sheet}"` : 'source');
      const key = `${ev.document}|${loc}|${ev.table || ''}|${ev.row || ''}|${ev.column || ''}|${m.name}`;
      return [key, {
        metric: m.name,
        value: m.value,
        original_value: ev.original_value,
        source: ev.document,
        document_id: ev.document_id,
        location: loc,
        page: ev.page,
        sheet: ev.sheet,
        table: ev.table,
        table_id: ev.table_id,
        row: ev.row,
        column: ev.column,
        period: m.period || '',
        scope: m.reporting_scope || '',
        verification_status: resolveVerificationStatus(m),
        evidence: ev,
        citation: formatEvidenceRef(ev),
      }];
    })
  ).values()];

  const missingOrConflicting = [
    ...excludedMetrics.slice(0, 20).map((m) => ({
      type: 'unverified_excluded',
      label: String(m.name || '').replace(/_/g, ' '),
      period: m.period || '',
      scope: m.reporting_scope || '',
      detail: `Excluded from report display (status: ${m.validation_status || 'unverified'}${m.footnote_contaminated ? ', footnote reference' : ''}${m.unit ? '' : ', missing unit'}).`,
    })),
    ...(withheldRatios || []).map((r) => ({
      type: 'ratio_withheld',
      label: String(r.name || r.label || '').replace(/_/g, ' '),
      period: r.period || '',
      scope: r.reporting_scope || '',
      detail: `Withheld from headline ratios (${r.anomaly_detected ? 'anomaly detected' : 'needs review'}${r.anomaly_reason ? `: ${r.anomaly_reason}` : ''}).`,
    })),
    ...(execution.financial_analysis?.missing_indicators || []).map((m) => ({
      type: 'missing_indicator',
      label: String(m.indicator || '').replace(/_/g, ' '),
      period: m.period || '',
      scope: m.reporting_scope || '',
      detail: m.reason || '',
    })),
    ...(verification?.disagreements || [])
      .flatMap((d) => (d.affected_items || []).filter((i) => i.issue_type === 'conflicting_value' || i.issue_type === 'unverified_token').slice(0, 15))
      .map((i) => ({
        type: i.issue_type,
        label: String(i.metric || '').replace(/_/g, ' '),
        period: i.period || '',
        scope: i.reporting_scope || '',
        detail: `${i.issue_label}: ${i.original_value ?? '—'} ${i.currency || ''} ${i.unit || ''} (${i.status})`,
      })),
  ];

  return {
    title: `MarketPulse — ${LABELS[safeAgent] || safeAgent}`,
    agent: safeAgent,
    generated_at: new Date().toISOString(),
    company_name: companyName,
    execution_id: execution.execution_id,
    filename: execution.filename || 'Uploaded document',
    upload_timestamp: execution.upload_timestamp || null,
    reporting_periods: periods,
    reporting_scopes: scopes,
    status: workflowStatus,
    workflow_status: workflowStatus,
    partial_completion: partialCompletion,
    succeeded_stages: succeededStages,
    failed_stages: failedStages,
    blocked_stages: blockedStages,
    needs_review_stages: needsReviewStages,
    missing_sections: missingSections,
    include_evaluation: Boolean(includeEvaluation),
    executive_summary: synthesis || {
      headline: metrics.length
        ? `Financial report generated from ${execution.filename || 'uploaded document'} (${metrics.length} verified metric(s)).`
        : `Verified financial data unavailable for ${execution.filename || 'uploaded document'}.`,
      key_highlights: [],
      risk_summary: risks8.length
        ? `${risks8.length} risk finding(s) detected.`
        : (['failed', 'blocked', 'unavailable', 'not_run', 'skipped'].includes(redFlagStatus) || !execution.risk_analysis)
          ? 'Risk analysis did not complete; risk status unavailable.'
          : ['partial', 'needs_review'].includes(redFlagStatus)
            ? 'Risk analysis completed partially and requires review; no confirmed high-severity alerts.'
            : 'No high-severity risk alerts triggered.',
      recommended_actions: [],
      citation_coverage_percent: verification?.citation_coverage_percent ?? 0,
      limitations: execution.document_warnings || [],
    },
    analyst_explanations: {
      overview: explanations.overview,
      statements: explanations.statements,
      ratios: explanations.ratios,
      yoy: explanations.yoy,
      risk: explanations.risk,
      reports: explanations.reports,
    },
    financial_performance: financialPerformance,
    financial_position: financialPosition,
    key_observations: keyObservations,
    source_references: sourceReferences,
    metrics: metrics.slice(0, 200),
    total_metrics_count: metrics.length,
    excluded_metrics_count: excludedMetrics.length,
    ratios,
    withheld_ratios: withheldRatios,
    calculations: calcs,
    yoy_comparison: {
      status: yoy.status,
      previous_period: yoy.previous_period,
      current_period: yoy.current_period,
      selected_scope: yoy.selected_scope,
      summary_text: yoy.summary_text,
      scope_warnings: yoy.scope_warnings || [],
      comparisons: (yoy.comparisons || []).slice(0, 20),
    },
    risk_analysis: {
      status: redFlagStatus,
      findings_8part: risks8.slice(0, 30),
      raw_findings: findings.slice(0, 30),
      severity_counts: execution.risk_analysis?.severity_counts || {},
    },
    evidence_verification: verification,
    missing_or_conflicting: missingOrConflicting.slice(0, 40),
    analyst_reviews: execution.analyst_reviews || [],
    evaluation: includeEvaluation
      ? {
          status: execution.evaluation_status || 'unknown',
          data: evaluation,
          retrieval_evaluation: retrievalEval,
        }
      : null,
    disclaimer: 'Generated from verified MarketPulse financial analysis. Informational only; not investment advice or an audit opinion.',
  };
}

export function agentPayload(execution, agent, { includeEvaluation = true } = {}) {
  if (!AGENTS.has(agent)) throw new Error('Unknown report section');
  const verification = enrichEvidenceVerification(execution);
  const metadata = {
    execution_id: execution.execution_id,
    filename: execution.filename,
    upload_timestamp: execution.upload_timestamp,
    status: execution.status,
    orchestration_status: execution.orchestration_status,
  };

  if (agent === 'complete') {
    const doc = buildReportDocument(execution, { agent: 'complete', includeEvaluation });
    return {
      document: metadata,
      report_summary: {
        title: doc.title,
        company_name: doc.company_name,
        reporting_periods: doc.reporting_periods,
        reporting_scopes: doc.reporting_scopes,
        analyst_explanations: doc.analyst_explanations,
      },
      document_agent: execution.document_agent,
      extraction: execution.extraction,
      validated_extraction: execution.validated_extraction,
      validation: execution.validation,
      red_flags: execution.red_flags,
      evidence_verification: verification,
      analyst_reviews: execution.analyst_reviews || [],
      yoy_comparison: doc.yoy_comparison,
      orchestrator: {
        analysis: execution.analysis,
        analysis_status: execution.analysis_status,
        analysis_error: execution.analysis_error,
        stage_errors: execution.stage_errors,
      },
      ...(includeEvaluation
        ? {
            evaluation: execution.evaluation,
            retrieval_evaluation: execution.retrieval_evaluation || null,
          }
        : {}),
      statuses: {
        extraction_status: execution.extraction_status,
        validation_status: execution.validation_status,
        red_flag_status: execution.red_flag_status,
        rag_status: execution.rag_status,
        analysis_status: execution.analysis_status,
        evaluation_status: execution.evaluation_status,
        orchestration_status: execution.orchestration_status,
      },
    };
  }
  if (agent === 'document') {
    return {
      metadata,
      document_agent: execution.document_agent,
      document_processing_status: execution.document_processing_status,
      file_type: execution.file_type,
      character_count: execution.character_count,
      source_info: execution.source_info,
      analysis: execution.analysis,
      analysis_status: execution.analysis_status,
    };
  }
  if (agent === 'extraction') {
    return {
      metadata,
      status: execution.extraction_status,
      result: execution.extraction,
      validated_extraction: execution.validated_extraction,
      error: execution.extraction_error,
    };
  }
  if (agent === 'validation') {
    const extraction = execution.validated_extraction || execution.extraction || {};
    return {
      metadata,
      status: execution.validation_status,
      validation: execution.validation,
      evidence_verification: verification,
      analyst_reviews: execution.analyst_reviews || [],
      calculations: extraction.calculations || [],
      extraction_errors: extraction.failed_sections || [],
      error: execution.validation_error,
    };
  }
  if (agent === 'red_flag') {
    return {
      metadata,
      status: execution.red_flag_status,
      findings: execution.red_flags?.findings || [],
      findings_8part: execution.risk_analysis?.findings_8part || [],
      review_required: execution.red_flags?.review_required || [],
      error: execution.red_flag_error,
    };
  }
  return {
    metadata,
    status: execution.orchestration_status,
    analysis: execution.analysis,
    stage_errors: execution.stage_errors,
    evidence_verification: verification,
    ...(includeEvaluation
      ? {
          evaluation: execution.evaluation,
          retrieval_evaluation: execution.retrieval_evaluation || null,
        }
      : {}),
  };
}

function csvCell(val) {
  const s = String(val ?? '');
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function buildCsv(execution) {
  const extraction = execution?.validated_extraction || execution?.extraction || {};
  const metrics = extraction.metrics || [];
  const docName = execution?.filename || '';
  const docId = execution?.execution_id || '';
  const header = [
    'name',
    'value',
    'original_value',
    'currency',
    'unit',
    'period',
    'reporting_scope',
    'verification_status',
    'source',
    'page',
    'sheet',
    'table',
    'row',
    'column',
    'evidence',
  ];
  const rows = [header.join(',')];
  for (const m of metrics) {
    const ev = buildEvidenceObject(m, docName, docId);
    const record = {
      name: m.name ?? '',
      value: m.value ?? '',
      original_value: ev.original_value ?? m.original_value ?? '',
      currency: m.currency ?? '',
      unit: m.unit ?? '',
      period: m.period ?? m.reporting_period ?? '',
      reporting_scope: m.reporting_scope ?? '',
      verification_status: resolveVerificationStatus(m),
      source: m.source || ev.document || '',
      page: m.page ?? ev.page ?? '',
      sheet: m.sheet ?? ev.sheet ?? '',
      table: ev.table || m.table_title || '',
      row: ev.row || m.row_heading || '',
      column: ev.column || m.column_heading || '',
      evidence: formatEvidenceRef(ev),
    };
    rows.push(header.map((k) => csvCell(record[k])).join(','));
  }
  return rows.join('\n');
}

function sanitizePdfText(str) {
  return String(str ?? '')
    .replace(/→/g, ' -> ')
    .replace(/←/g, ' <- ')
    .replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/·/g, '|')
    .replace(/₹/g, 'INR ')
    .replace(/×/g, 'x')
    .replace(/≤/g, '<=')
    .replace(/≥/g, '>=')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function wrapText(text, maxChars = 88) {
  const words = sanitizePdfText(text).split(' ');
  const lines = [];
  let line = '';
  for (const w of words) {
    if (!line) line = w;
    else if (line.length + 1 + w.length <= maxChars) line += ' ' + w;
    else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

export async function renderPdf(execution, agent, { includeEvaluation = true } = {}) {
  const report = buildReportDocument(execution, { agent, includeEvaluation });
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = 612;
  const pageHeight = 792;
  const margin = 48;
  let page = doc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  const ensureSpace = (needed = 16) => {
    if (y - needed < margin) {
      page = doc.addPage([pageWidth, pageHeight]);
      y = pageHeight - margin;
    }
  };

  const drawHeading = (text, size = 13) => {
    ensureSpace(size + 14);
    page.drawText(sanitizePdfText(text), {
      x: margin,
      y,
      size,
      font: bold,
      color: rgb(0.08, 0.13, 0.22),
    });
    y -= size + 7;
  };

  const drawLine = (text, size = 9.5, indent = 0) => {
    const wrapped = wrapText(text, Math.max(40, Math.floor((pageWidth - margin * 2 - indent) / (size * 0.55))));
    for (const part of wrapped) {
      ensureSpace(size + 4);
      page.drawText(part, {
        x: margin + indent,
        y,
        size,
        font,
        color: rgb(0.2, 0.26, 0.34),
      });
      y -= size + 3.8;
    }
  };

  drawHeading(report.title, 16);
  drawLine(`Company: ${report.company_name}  |  Document: ${report.filename}`);
  drawLine(`Reporting Periods: ${report.reporting_periods.join(', ') || 'Unspecified'}  |  Scopes: ${report.reporting_scopes.join(', ') || 'Unspecified'}`);
  y -= 8;

  if (['complete', 'orchestrator', 'document'].includes(report.agent)) {
    drawHeading('Executive Summary', 12);
    drawLine(report.executive_summary.headline || '', 9.5);
    for (const h of report.executive_summary.key_highlights || []) drawLine(`- ${h}`, 9, 6);
    if (report.executive_summary.risk_summary) drawLine(`Risk Summary: ${report.executive_summary.risk_summary}`, 9, 0);
    y -= 6;

    // A-F Structured Financial Analyst Explanation
    const ov = report.analyst_explanations?.overview?.sections;
    if (ov) {
      drawHeading('Structured Analyst Explanation (A-F)', 12);
      drawLine(`A. Current situation: ${ov.A.text}`, 8.8, 4);
      drawLine(`B. Why did it happen: ${ov.B.text}`, 8.8, 4);
      drawLine(`C. What does it mean: ${ov.C.text}`, 8.8, 4);
      drawLine(`D. Future possibilities & risks: ${ov.D.text}`, 8.8, 4);
      drawLine(`E. How to reduce risk or improve: ${ov.E.text}`, 8.8, 4);
      drawLine(`F. Evidence: ${ov.F.text}`, 8.5, 4);
      y -= 6;
    }
  }

  if (['complete', 'extraction', 'validation'].includes(report.agent)) {
    const displayedMetrics = report.metrics.slice(0, 160);
    drawHeading(`Extracted Metrics (${report.total_metrics_count})`, 12);
    if (!displayedMetrics.length) drawLine('No source-supported metrics extracted.');
    for (const m of displayedMetrics) {
      const ev = buildEvidenceObject(m, report.filename, report.execution_id);
      const refStr = formatEvidenceRef(ev);
      const vStatus = resolveVerificationStatus(m);
      const val = m.original_value ?? m.value;
      const conf = m.extraction_confidence ? ` | ${Math.round(m.extraction_confidence * 100)}% conf` : '';
      drawLine(`- ${m.name}: ${val} ${m.currency || ''} ${m.unit || ''} | ${m.period || ''} | ${m.reporting_scope || ''} [${vStatus}${conf}]`, 8.8, 6);
      if (refStr) drawLine(`  Evidence: ${refStr}`, 7.8, 12);
    }
    if (report.total_metrics_count > displayedMetrics.length) {
      drawLine(`Note: showing first ${displayedMetrics.length} of ${report.total_metrics_count} verified metrics. Download JSON/CSV export for the complete list.`, 8.0, 6);
    }
    y -= 6;

    if (report.yoy_comparison?.comparisons?.length && report.agent === 'complete') {
      drawHeading(`Year-over-Year Comparison (${report.yoy_comparison.previous_period} to ${report.yoy_comparison.current_period})`, 12);
      drawLine(`Scope: ${report.yoy_comparison.selected_scope || 'unspecified'}  |  ${report.yoy_comparison.summary_text}`, 9);
      for (const r of report.yoy_comparison.comparisons.slice(0, 15)) {
        drawLine(`- ${r.metric}: ${r.left.value} -> ${r.right.value} ${r.currency || ''} ${r.unit || ''} | Change: ${r.absolute_change} (${r.percentage_change === null ? 'n/a' : `${r.percentage_change}%`})`, 8.8, 6);
      }
      y -= 6;
    }

    if (report.ratios.length) {
      drawHeading(`Ratio Analysis (${report.ratios.length})`, 12);
      for (const r of report.ratios) {
        drawLine(`- ${r.label} (${r.period}, ${r.reporting_scope}): ${r.value}${r.unit === '%' ? '%' : ` ${r.unit}`} | Formula: ${r.formula}`, 8.8, 6);
        drawLine(`  ${r.interpretation}`, 8.3, 10);
      }
      y -= 6;
    } else if (report.calculations.length) {
      drawHeading(`Calculated Ratios (${report.calculations.length})`, 12);
      for (const c of report.calculations) {
        drawLine(`- ${c.name}: ${c.value} ${c.unit || ''} (${c.period}) - ${c.formula}`, 8.8, 6);
      }
      y -= 6;
    }
  }

  if (['complete', 'red_flag'].includes(report.agent)) {
    const risks8 = report.risk_analysis.findings_8part || [];
    const rawFindings = report.risk_analysis.raw_findings || [];
    drawHeading(`Risk Intelligence (${risks8.length || rawFindings.length})`, 12);
    if (risks8.length) {
      for (const f of risks8.slice(0, 30)) {
        drawLine(`- [${String(f.severity || 'unrated').toUpperCase()}] ${f.title} (${f.confidence}% conf)`, 9.2, 4);
        drawLine(`  What: ${f.framework?.what || ''}`, 8.3, 8);
        drawLine(`  Evidence: ${f.framework?.evidence || ''}`, 8.3, 8);
        drawLine(`  Action: ${f.framework?.recommended_action || ''}`, 8.3, 8);
      }
    } else if (rawFindings.length) {
      for (const f of rawFindings.slice(0, 30)) {
        drawLine(`- [${f.severity || 'Unrated'}] ${f.title || f.code}: ${f.explanation || f.reason || ''}`, 8.8, 6);
      }
    } else {
      const rStatus = String(report.risk_analysis?.status || 'completed').toLowerCase();
      if (['failed', 'blocked', 'unavailable', 'not_run', 'skipped'].includes(rStatus)) {
        drawLine(`Risk analysis status: ${rStatus.toUpperCase()} — risk findings unavailable for this run.`);
      } else if (['partial', 'needs_review'].includes(rStatus)) {
        drawLine('Risk analysis completed partially and requires review; no confirmed red flags.');
      } else {
        drawLine('No significant red flags identified.');
      }
    }
    y -= 6;
  }

  const verification = report.evidence_verification;
  if (verification?.disagreements?.length && ['complete', 'orchestrator', 'validation'].includes(report.agent)) {
    drawHeading(`Data Verification & Review (${verification.disagreements.length})`, 12);
    for (const d of verification.disagreements) {
      drawLine(`- [${String(d.severity || '').toUpperCase()} | ${String(d.status || 'open').toUpperCase()}] ${d.title || 'Data Check'}: ${d.summary}`, 8.8, 6);
      drawLine(`  Action: ${d.action_required}`, 8.2, 10);
      if (d.scope_note) drawLine(`  Scope note: ${d.scope_note}`, 8.0, 10);
    }
    if (report.analyst_reviews.length) {
      drawLine(`Recorded analyst review actions: ${report.analyst_reviews.length} (original extracted values preserved).`, 8.5, 6);
    }
    y -= 6;
  }

  if (report.include_evaluation && report.evaluation && ['complete', 'document', 'orchestrator'].includes(report.agent)) {
    const ev = report.evaluation.data || {};
    drawHeading('Evaluation & Evidence Verification', 12);
    if (ev.overall_score !== undefined) {
      drawLine(`Technical Score: ${ev.overall_score}/100 - ${ev.verdict || ''}`);
      if (ev.category_scores) {
        drawLine(`Categories: ${Object.entries(ev.category_scores).map(([k, v]) => `${k}: ${v}/100`).join(' | ')}`, 8.5, 6);
      }
    } else {
      drawLine('Technical evaluation score: Unavailable');
    }
    if (verification) {
      drawLine(`Citation Coverage: ${verification.citation_coverage_percent}% (${verification.verified_facts}/${verification.total_facts_checked} facts verified)`, 8.8, 6);
    }
    const rEval = report.evaluation.retrieval_evaluation;
    if (rEval) {
      drawLine(`Retrieval Evaluation (top-${rEval.top_k}): Recall@K=${rEval.average_recall_at_k} | Precision@K=${rEval.average_precision_at_k} | MRR=${rEval.mrr}`, 8.8, 6);
    } else {
      drawLine('Retrieval Evaluation (Recall@K / Precision@K / MRR): Not yet run for this document.', 8.5, 6);
    }
    for (const w of ev.warnings || []) drawLine(`- Warning: ${w}`, 8.2, 8);
    y -= 6;
  }

  if (report.executive_summary?.recommended_actions?.length && ['complete', 'orchestrator'].includes(report.agent)) {
    drawHeading('Recommended Actions', 12);
    for (const a of report.executive_summary.recommended_actions) drawLine(`- ${a}`, 8.8, 6);
    y -= 6;
  }
  if (report.executive_summary?.limitations?.length && ['complete', 'orchestrator'].includes(report.agent)) {
    drawHeading('Limitations & Data Gaps', 12);
    for (const l of report.executive_summary.limitations) drawLine(`- ${l}`, 8.3, 6);
    y -= 6;
  }

  if (report.source_references?.length) {
    const displayedRefs = report.source_references.slice(0, 250);
    drawHeading(`Source References & Evidence Ledger (${report.source_references.length})`, 12);
    for (const ref of displayedRefs) {
      const line = ref.citation || formatEvidenceRef(ref.evidence || ref);
      drawLine(`- [${ref.verification_status || 'VERIFIED'}] ${ref.metric || 'Metric'}: ${line}`, 8.0, 6);
    }
    if (report.source_references.length > displayedRefs.length) {
      drawLine(`Note: showing first ${displayedRefs.length} of ${report.source_references.length} source references.`, 7.8, 6);
    }
    y -= 6;
  }

  y -= 8;
  drawLine(report.disclaimer, 8);

  const bytes = await doc.save();
  return Buffer.from(bytes);
}
