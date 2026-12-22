// Read-only PDF, JSON and CSV exports using pure-JS pdf-lib.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export const AGENTS = new Set([
  'document',
  'extraction',
  'validation',
  'red_flag',
  'orchestrator',
  'complete',
]);

const LABELS = {
  document: 'Document Agent',
  extraction: 'Extraction Agent',
  validation: 'Validation Agent',
  red_flag: 'Red Flag Agent',
  orchestrator: 'Sequential Orchestrator',
  complete: 'Complete Analysis',
};

export function safeFilename(execution, agent, ext) {
  const base = String(execution?.filename || 'marketpulse')
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .slice(0, 48) || 'marketpulse';
  return `MarketPulse_${base}_${agent}.${ext}`;
}

export function agentPayload(execution, agent) {
  if (!AGENTS.has(agent)) throw new Error('Unknown report section');
  const metadata = {
    execution_id: execution.execution_id,
    filename: execution.filename,
    upload_timestamp: execution.upload_timestamp,
    status: execution.status,
    orchestration_status: execution.orchestration_status,
  };

  if (agent === 'complete') {
    return {
      document: metadata,
      document_agent: execution.document_agent,
      extraction: execution.extraction,
      validated_extraction: execution.validated_extraction,
      validation: execution.validation,
      red_flags: execution.red_flags,
      orchestrator: {
        analysis: execution.analysis,
        analysis_status: execution.analysis_status,
        analysis_error: execution.analysis_error,
        stage_errors: execution.stage_errors,
      },
      evaluation: execution.evaluation,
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
      review_required: execution.red_flags?.review_required || [],
      error: execution.red_flag_error,
    };
  }
  return {
    metadata,
    status: execution.orchestration_status,
    analysis: execution.analysis,
    stage_errors: execution.stage_errors,
    evaluation: execution.evaluation,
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
  const header = ['name', 'value', 'currency', 'unit', 'period', 'reporting_scope', 'source', 'page', 'sheet', 'evidence'];
  const rows = [header.join(',')];
  for (const m of metrics) {
    rows.push(header.map((k) => csvCell(m[k])).join(','));
  }
  return rows.join('\n');
}

function sanitizePdfText(str) {
  return String(str ?? '')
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

export async function renderPdf(execution, agent) {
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

  const drawHeading = (text, size = 14) => {
    ensureSpace(size + 14);
    page.drawText(sanitizePdfText(text), {
      x: margin,
      y,
      size,
      font: bold,
      color: rgb(0.08, 0.13, 0.22),
    });
    y -= size + 8;
  };

  const drawLine = (text, size = 9.5, indent = 0) => {
    const wrapped = wrapText(text, Math.max(40, Math.floor((pageWidth - margin * 2 - indent) / (size * 0.55))));
    for (const part of wrapped) {
      ensureSpace(size + 5);
      page.drawText(part, {
        x: margin + indent,
        y,
        size,
        font,
        color: rgb(0.2, 0.26, 0.34),
      });
      y -= size + 4;
    }
  };

  drawHeading(`MarketPulse — ${LABELS[agent] || agent} Report`, 16);
  drawLine(`Document: ${execution.filename || 'Uploaded document'}`);
  drawLine(`Execution ID: ${execution.execution_id || '—'}  |  Status: ${execution.orchestration_status || execution.status || 'unknown'}`);
  drawLine(`Uploaded: ${execution.upload_timestamp || '—'}`);
  y -= 8;

  const extraction = execution.validated_extraction || execution.extraction || {};
  const metrics = extraction.metrics || [];
  const calcs = extraction.calculations || [];
  const ratios = execution.financial_analysis?.ratios || [];
  const risks8 = execution.risk_analysis?.findings_8part || execution.red_flags?.findings_8part || [];
  const findings = execution.red_flags?.findings || [];
  const synthesis = execution.synthesis || null;
  const verification = execution.evidence_verification || null;
  const evaluation = execution.evaluation || {};

  if (synthesis && ['complete', 'orchestrator', 'document'].includes(agent)) {
    drawHeading('Executive Summary', 12);
    drawLine(synthesis.headline || '', 9.5);
    for (const h of synthesis.key_highlights || []) drawLine(`- ${h}`, 9, 6);
    if (synthesis.risk_summary) drawLine(`Risk Summary: ${synthesis.risk_summary}`, 9, 0);
    y -= 6;
  }

  if (['complete', 'extraction', 'validation'].includes(agent)) {
    drawHeading(`Extracted Metrics (${metrics.length})`, 12);
    if (!metrics.length) drawLine('No source-supported metrics extracted.');
    for (const m of metrics.slice(0, 80)) {
      const loc = m.page ? `p.${m.page}` : m.sheet ? m.sheet : 'source';
      const val = m.original_value ?? m.value;
      const conf = m.extraction_confidence ? ` · ${Math.round(m.extraction_confidence * 100)}% conf` : '';
      drawLine(`- ${m.name}: ${val} ${m.currency || ''} ${m.unit || ''} | ${m.period || ''} | ${m.reporting_scope || ''} [${loc}${conf}]`, 9, 6);
    }
    y -= 6;
    if (ratios.length) {
      drawHeading(`Comprehensive Ratio Analysis (${ratios.length})`, 12);
      for (const r of ratios) {
        drawLine(`- ${r.label} (${r.period}, ${r.reporting_scope}): ${r.value}${r.unit === '%' ? '%' : ` ${r.unit}`} | Formula: ${r.formula}`, 9, 6);
        drawLine(`  Interpretation: ${r.interpretation}`, 8.5, 10);
      }
      y -= 6;
    } else if (calcs.length) {
      drawHeading(`Calculated Ratios (${calcs.length})`, 12);
      for (const c of calcs) {
        drawLine(`- ${c.name}: ${c.value} ${c.unit || ''} (${c.period}) — ${c.formula}`, 9, 6);
      }
      y -= 6;
    }
  }

  if (['complete', 'red_flag'].includes(agent)) {
    drawHeading(`Risk Intelligence — 8-Part Evidence Findings (${risks8.length || findings.length})`, 12);
    if (risks8.length) {
      for (const f of risks8.slice(0, 30)) {
        drawLine(`- [${String(f.severity || 'unrated').toUpperCase()}] ${f.title} (${f.confidence}% conf)`, 9.5, 4);
        drawLine(`  What: ${f.framework?.what || ''}`, 8.5, 8);
        drawLine(`  Evidence: ${f.framework?.evidence || ''}`, 8.5, 8);
        drawLine(`  Action: ${f.framework?.recommended_action || ''}`, 8.5, 8);
        drawLine(`  Monitor: ${f.framework?.monitoring || ''}`, 8.5, 8);
      }
    } else if (findings.length) {
      for (const f of findings.slice(0, 30)) {
        drawLine(`- [${f.severity || 'Unrated'}] ${f.title || f.code}: ${f.explanation || f.reason || ''}`, 9, 6);
      }
    } else {
      drawLine('No significant red flags identified.');
    }
    y -= 6;
  }

  if (verification?.disagreements?.length && ['complete', 'orchestrator'].includes(agent)) {
    drawHeading(`Cross-Agent Disagreements (${verification.disagreements.length})`, 12);
    for (const d of verification.disagreements) {
      drawLine(`- [${d.severity.toUpperCase()}] ${d.agents.join(' vs ')}: ${d.summary}`, 9, 6);
      drawLine(`  Action: ${d.action_required}`, 8.5, 10);
    }
    y -= 6;
  }

  if (['complete', 'document', 'orchestrator'].includes(agent)) {
    if (evaluation.overall_score !== undefined) {
      drawHeading('Evaluation & Evidence Coverage', 12);
      drawLine(`Technical Score: ${evaluation.overall_score}/100 — ${evaluation.verdict || ''}`);
      if (verification) drawLine(`Citation Coverage: ${verification.citation_coverage_percent}% (${verification.verified_facts}/${verification.total_facts_checked} facts verified)`);
      y -= 6;
    }
    if (synthesis?.recommended_actions?.length) {
      drawHeading('Recommended Actions', 12);
      for (const a of synthesis.recommended_actions) drawLine(`- ${a}`, 9, 6);
      y -= 6;
    }
    if (synthesis?.limitations?.length) {
      drawHeading('Limitations & Data Gaps', 12);
      for (const l of synthesis.limitations) drawLine(`- ${l}`, 8.5, 6);
      y -= 6;
    }
  }

  y -= 10;
  drawLine('Disclaimer: Generated from stored MarketPulse analysis. Technical information only; not investment advice.', 8);

  const bytes = await doc.save();
  return Buffer.from(bytes);
}
