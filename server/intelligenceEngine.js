// Multi-Agent Financial Intelligence Engine:
// - Comprehensive ratio & growth calculations (formulas, inputs, period, scope, interpretation)
// - 10-category risk intelligence using the Universal 8-Part Explanation Framework
// - Cross-agent Evidence Verification & Disagreement Detection
// - Executive Explanation Synthesis (zero invented numbers or citations)
// - Clear epistemic separation: verified_facts, calculated_results, analyst_interpretation, hypotheses, recommendations

import { resolveReportingPeriod, canonicalizeMetricName } from './comparison.js';
import { buildEvidenceObject, resolveVerificationStatus, formatEvidenceRef } from './ragContext.js';

function round2(n) {
  return Math.round(n * 100) / 100;
}

const SCALE_FACTORS = {
  crore: 1e7,
  crores: 1e7,
  cr: 1e7,
  lakh: 1e5,
  lakhs: 1e5,
  lac: 1e5,
  billion: 1e9,
  billions: 1e9,
  bn: 1e9,
  million: 1e6,
  millions: 1e6,
  mn: 1e6,
  thousand: 1e3,
  thousands: 1e3,
  rupee: 1,
  rupees: 1,
  inr: 1,
  usd: 1,
  dollar: 1,
  dollars: 1,
  eur: 1,
  euro: 1,
  euros: 1,
  gbp: 1,
  pound: 1,
  pounds: 1,
  unit: 1,
};

function normUnitKey(unit) {
  return String(unit || '').trim().toLowerCase();
}

function normCurrencyKey(currency) {
  return String(currency || '').trim().toUpperCase();
}

function metricInputId(m, idx = 0) {
  if (!m) return `missing_${idx}`;
  return [
    m.name || 'metric',
    m.period || 'no_period',
    m.reporting_scope || 'unknown',
    m.page !== null && m.page !== undefined ? `p${m.page}` : (m.sheet || 'src'),
    String(m.original_value ?? m.value ?? idx),
  ].join(':').replace(/\s+/g, '_');
}

const FOOTNOTE_SENSITIVE_METRICS = new Set([
  'revenue',
  'operating_revenue',
  'total_income',
  'total_assets',
  'current_assets',
  'current_liabilities',
  'shareholders_equity',
  'free_cash_flow',
  'eps',
  'debt_to_equity_ratio',
]);

const NON_NEGATIVE_STATEMENT_METRICS = new Set([
  'revenue',
  'operating_revenue',
  'total_income',
  'total_assets',
  'current_assets',
  'current_liabilities',
]);

function looksLikeFootnoteContamination(m) {
  if (!m) return false;
  const srcText = String(m.source_text || m.evidence || '').trim();
  const rawPeriod = String(m.reporting_period || m.period || '').trim();
  const metricName = String(m.canonical_metric || m.name || '').toLowerCase();
  const rawOrig = String(m.original_value ?? '').trim();
  if (/^(?:note|fn\.?|footnote|page|pg\.?|p\.|schedule|table)\s*\d*/i.test(rawPeriod)) return true;
  if (m.footnote_reference === true || m.is_footnote === true) return true;
  // Parenthetical 1-2 digit bare marker like "(1)", "(3)", "(5)" without currency/decimal/comma/unit
  if (/^\(\s*[1-9]\d?\s*\)$/.test(rawOrig) && FOOTNOTE_SENSITIVE_METRICS.has(metricName)) {
    return true;
  }
  // Zero-padded 2-digit index/table refs like "07", "08" without decimal/currency/unit
  if (/^0\d$/.test(rawOrig) && ['revenue', 'operating_revenue', 'total_income', 'total_assets', 'shareholders_equity'].includes(metricName)) {
    return true;
  }
  // Detect narrative footnote disclosures & page cross-references mistakenly mapped as primary statement metrics
  if (/^(?:note|footnote|fn\.?)\s*\d+\s*[:.)\-]/i.test(srcText)) return true;
  if (/\b(?:refer\s+to\s+(?:note|page|pg\.?)|see\s+note\s+\d+|as\s+disclosed\s+in\s+note\s+\d+)\b/i.test(srcText)) return true;
  // Detect lines where the exact extracted numeric token appears right after "note" / "page" / "fn" / "schedule"
  const rawVal = String(m.original_value ?? m.value ?? '').replace(/[()$,]/g, '').trim();
  if (rawVal && /^\d{1,3}$/.test(rawVal) && srcText) {
    const escaped = rawVal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const refRe = new RegExp(`\\b(?:note|notes|fn\\.?|footnote|page|pg\\.?|schedule|annexure|para|clause)\\s*${escaped}\\b`, 'i');
    if (refRe.test(srcText) && !/\b(?:crore|lakh|million|billion|thousand|rupees?|inr|usd|eur|gbp)\b/i.test(srcText)) {
      return true;
    }
  }
  return false;
}

export function comparableNumeric(m) {
  if (!m) return null;
  const v = Number(m.value);
  if (m.unit_normalized && Number.isFinite(Number(m.normalized_value))) {
    return Number(m.normalized_value);
  }
  if (!Number.isFinite(v)) return null;
  const u = normUnitKey(m.unit);
  if (u && SCALE_FACTORS[u]) return v * SCALE_FACTORS[u];
  return null;
}

export function unitsAreCompatible(a, b) {
  if (!a || !b) return false;
  const ua = normUnitKey(a.unit);
  const ub = normUnitKey(b.unit);
  // Never treat missing/empty units as compatible
  if (!ua || !ub) return false;
  const ca = normCurrencyKey(a.currency);
  const cb = normCurrencyKey(b.currency);
  const aIsMoney = Boolean(SCALE_FACTORS[ua]);
  const bIsMoney = Boolean(SCALE_FACTORS[ub]);
  if (aIsMoney && bIsMoney) {
    // Monetary ratios require explicit matching currencies when comparing values
    if (!ca || !cb || ca !== cb) return false;
    return true;
  }
  if (aIsMoney !== bIsMoney) return false;
  return ua === ub;
}

function periodSortKey(value) {
  const text = String(value || '').trim();
  const full = text.match(/(?:FY\s*)?(20\d{2})\s*[-–]\s*(20)?(\d{2})/i);
  if (full) {
    const start = Number(full[1]);
    const end = full[2] ? Number(`${full[2]}${full[3]}`) : Math.floor(start / 100) * 100 + Number(full[3]);
    return end * 10;
  }
  const fyShort = text.match(/FY\s*'?\s*(\d{2})(?!\d)/i);
  if (fyShort) {
    const n = Number(fyShort[1]);
    return (n < 50 ? 2000 + n : 1900 + n) * 10;
  }
  const year = text.match(/(20\d{2})/);
  if (year) {
    const q = text.match(/\bQ([1-4])\b/i);
    return Number(year[1]) * 10 + (q ? Number(q[1]) : 0);
  }
  return 0;
}

function metricRefLabel(m) {
  if (!m) return 'missing';
  const loc = m.page !== null && m.page !== undefined ? `p.${m.page}` : m.sheet ? `sheet "${m.sheet}"` : 'source';
  const val = m.original_value !== undefined ? m.original_value : m.value;
  return `${m.name}: ${val}${m.currency ? ` ${m.currency}` : ''}${m.unit ? ` ${m.unit}` : ''} (${m.period}, ${m.reporting_scope || 'unknown'}) [${loc}]`;
}

function citeObj(m) {
  if (!m) return null;
  const ev = buildEvidenceObject(m, m.source || '', m.document_id || '');
  const verificationStatus = resolveVerificationStatus(m);
  return {
    name: m.name,
    value: m.value,
    original_value: ev.original_value ?? String(m.value),
    currency: m.currency || '',
    unit: m.unit || '',
    period: m.period || '',
    reporting_scope: m.reporting_scope || 'unknown',
    document_id: ev.document_id,
    source: ev.document,
    page: ev.page,
    sheet: ev.sheet,
    table: ev.table,
    table_id: ev.table_id,
    row: ev.row,
    column: ev.column,
    section_heading: m.section_heading || ev.table || null,
    source_text: ev.snippet,
    evidence: ev,
    evidence_ref: formatEvidenceRef(ev),
    confidence: m.extraction_confidence ?? 0.85,
    validation_status: m.validation_status || 'validated',
    verification_status: verificationStatus,
  };
}

function makeExplanation({
  id,
  title,
  category,
  severity = 'informational',
  what,
  evidenceMetrics = [],
  evidenceSummary = '',
  why,
  whyItMatters,
  recommendedAction,
  monitoring,
  limitations,
  confidence = 0.85,
  validationStatus = 'validated',
  formula = null,
  calculatedValue = null,
  period = null,
  scope = 'unknown',
  hypotheses = [],
}) {
  const verifiedFacts = evidenceMetrics.filter(Boolean).map(citeObj);
  const pctConfidence = Math.round(Math.max(0.1, Math.min(0.99, confidence)) * 100);
  return {
    id,
    title,
    category,
    severity: String(severity).toLowerCase(),
    period,
    reporting_scope: scope,
    formula,
    calculated_value: calculatedValue,
    confidence: pctConfidence,
    validation_status: validationStatus,
    // Universal 8-Part Explanation Framework
    framework: {
      what,
      evidence: evidenceSummary || verifiedFacts.map(metricRefLabel).join(' ; ') || 'No direct metric citation available.',
      why,
      why_it_matters: whyItMatters,
      severity: String(severity).toUpperCase(),
      recommended_action: recommendedAction,
      monitoring,
      limitations_and_confidence: `${limitations} (Confidence: ${pctConfidence}%, status: ${validationStatus}).`,
    },
    // Epistemic separation
    epistemic: {
      verified_facts: verifiedFacts,
      calculated_results: formula ? [{ formula, value: calculatedValue, period, reporting_scope: scope }] : [],
      analyst_interpretation: `${what} ${whyItMatters}`,
      hypotheses,
      recommendations: [recommendedAction],
    },
    supporting_metrics: verifiedFacts,
    sources: verifiedFacts.map((f) => ({
      source: f.source,
      page: f.page,
      sheet: f.sheet,
      evidence: f.source_text,
    })),
  };
}

// ============================================================
// Agent 4: Normalization Agent (Non-Destructive Canonicalization)
// Preserves all original validated records intact for auditability.
// ============================================================
const NORM_FAMILY_MAP = {
  revenue: 'profit_and_loss',
  operating_revenue: 'profit_and_loss',
  total_income: 'profit_and_loss',
  other_income: 'profit_and_loss',
  operating_expenses: 'profit_and_loss',
  total_expenses: 'profit_and_loss',
  depreciation: 'profit_and_loss',
  ebit: 'profit_and_loss',
  ebitda: 'profit_and_loss',
  operating_profit: 'profit_and_loss',
  interest_expenses: 'profit_and_loss',
  profit_before_tax: 'profit_and_loss',
  tax_expense: 'profit_and_loss',
  profit_after_tax: 'profit_and_loss',
  net_profit: 'profit_and_loss',
  eps: 'profit_and_loss',
  diluted_eps: 'profit_and_loss',
  total_assets: 'balance_sheet',
  current_assets: 'balance_sheet',
  non_current_assets: 'balance_sheet',
  total_liabilities: 'balance_sheet',
  current_liabilities: 'balance_sheet',
  non_current_liabilities: 'balance_sheet',
  total_debt: 'balance_sheet',
  shareholders_equity: 'balance_sheet',
  cash_and_equivalents: 'balance_sheet',
  cash_and_cash_equivalents: 'balance_sheet',
  operating_cash_flow: 'cash_flow_statement',
  cash_generated_from_operations: 'cash_flow_statement',
  investing_cash_flow: 'cash_flow_statement',
  financing_cash_flow: 'cash_flow_statement',
  free_cash_flow: 'cash_flow_statement',
};

const NORM_EXACT_LABEL_RES = {
  revenue: /^(?:total\s+)?revenue(?:s)?\s+from\s+operations$|^(?:total\s+)?revenues?$/i,
  operating_revenue: /^revenue(?:s)?\s+from\s+operations$/i,
  profit_after_tax: /^(?:profit|loss)\s+for\s+the\s+(?:year|period)$|^profit\s+after\s+tax$|^net\s+profit$/i,
  net_profit: /^(?:profit|loss)\s+for\s+the\s+(?:year|period)$|^profit\s+after\s+tax$|^net\s+profit$/i,
  total_assets: /^total\s+assets$/i,
  total_liabilities: /^total\s+liabilities$/i,
  current_assets: /^total\s+current\s+assets$/i,
  current_liabilities: /^total\s+current\s+liabilities$/i,
  shareholders_equity: /^total\s+equity$|^total\s+shareholders['’]?\s+equity$/i,
  cash_and_cash_equivalents: /^(?:total\s+)?cash\s+and\s+cash\s+equivalents(?:\s+at\s+the\s+end\s+of\s+the\s+(?:year|period))?$/i,
  cash_and_equivalents: /^(?:total\s+)?cash\s+and\s+cash\s+equivalents(?:\s+at\s+the\s+end\s+of\s+the\s+(?:year|period))?$/i,
  operating_cash_flow: /^net\s+cash\s+(?:generated\s+(?:from|by)|from)\s+operating\s+activities$/i,
};

function normCandidateAuthority(rec) {
  const name = String(rec?.canonical_metric || rec?.name || '').toLowerCase();
  const stType = String(rec?.statement_type || '').toLowerCase();
  const expectedFamily = NORM_FAMILY_MAP[name] || null;
  let statementRank = 10;
  if (stType === 'table_of_contents') statementRank = 0;
  else if (stType === 'brsr_report') statementRank = 1;
  else if (stType === 'auditor_report') statementRank = 3;
  else if (stType === 'notes_to_accounts' || stType === 'financial_ratios') statementRank = 6;
  else if (stType === 'equity_changes') statementRank = 8;
  else if (expectedFamily && stType === expectedFamily) statementRank = 40;
  else if (['profit_and_loss', 'balance_sheet', 'cash_flow_statement'].includes(stType)) statementRank = 25;
  else if (stType === 'quarterly_statement' || stType === 'financial_highlights') statementRank = 18;

  let scopeRank = 0;
  const scope = String(rec?.reporting_scope || 'unknown').toLowerCase();
  const scopeSrc = String(rec?.scope_source || '').toLowerCase();
  if (scope === 'standalone' || scope === 'consolidated') {
    if (scopeSrc === 'column_header') scopeRank = 30;
    else if (scopeSrc === 'statement_header') scopeRank = 26;
    else if (scopeSrc === 'group_continuation_backfill' || scopeSrc === 'group_continuation_forward' || scopeSrc === 'statement_footer') scopeRank = 22;
    else scopeRank = 18;
  }

  let labelExactRank = 6;
  const rawLbl = String(rec?.original_label || rec?.row || '').trim();
  const exactRe = NORM_EXACT_LABEL_RES[name];
  if (/\battributable\s+to\s+(?:owners|equity\s+holders|non[-\s]?controlling)\b/i.test(rawLbl)) labelExactRank = 10;
  else if (exactRe && exactRe.test(rawLbl)) labelExactRank = 20;
  else if (/^total\s+/i.test(rawLbl)) labelExactRank = 15;
  else if (rawLbl) labelExactRank = 12;

  return { statementRank, scopeRank, labelExactRank };
}

function compareNormAuthority(a, b) {
  const aa = normCandidateAuthority(a);
  const ab = normCandidateAuthority(b);
  if (aa.statementRank !== ab.statementRank) return aa.statementRank - ab.statementRank;
  if (aa.scopeRank !== ab.scopeRank) return aa.scopeRank - ab.scopeRank;
  return aa.labelExactRank - ab.labelExactRank;
}

export function runNormalizationAgent(validatedExtraction) {
  const originalMetrics = Array.isArray(validatedExtraction?.metrics) ? validatedExtraction.metrics : [];
  const normalizedRecords = [];
  const warnings = [];
  const conflicts = [];
  const aliasMerges = [];
  const auditTrail = [];
  const seenBuckets = new Map();

  for (let i = 0; i < originalMetrics.length; i++) {
    const orig = originalMetrics[i];
    const inputId = metricInputId(orig, i);
    const canonicalMetric = canonicalizeMetricName(orig.original_metric_name || orig.name);
    const rawPeriod = orig.reporting_period || orig.period || '';
    const periodInfo = resolveReportingPeriod(rawPeriod, orig.source_text || orig.evidence || '');
    const scopeRaw = String(orig.reporting_scope || 'unknown').trim().toLowerCase();
    const reportingScope = ['consolidated', 'standalone'].includes(scopeRaw) ? scopeRaw : 'unknown';
    const currency = normCurrencyKey(orig.currency);
    const unitKey = normUnitKey(orig.unit);
    const scaleFactor = unitKey && SCALE_FACTORS[unitKey] ? SCALE_FACTORS[unitKey] : null;
    const rawVal = Number(orig.value);
    const footnoteFlag = looksLikeFootnoteContamination(orig);

    const recordWarnings = [];
    if (!periodInfo.valid) recordWarnings.push(`Invalid or non-standard period "${rawPeriod}": ${periodInfo.reason}`);
    if (reportingScope === 'unknown') recordWarnings.push('Reporting scope is unknown (not assumed consolidated).');
    if (!unitKey) recordWarnings.push('Missing unit; cannot verify scale compatibility.');
    if (scaleFactor && !currency) recordWarnings.push(`Monetary unit "${unitKey}" missing explicit currency.`);
    if (footnoteFlag) recordWarnings.push('Potential footnote/page-number contamination detected; marked NEEDS_REVIEW.');

    let normStatus = orig.validation_status || 'pending';
    if (footnoteFlag) normStatus = 'needs_review';
    else if (normStatus === 'pending' && orig.extraction_confidence >= 0.65) normStatus = 'validated';

    const normalizedVal = Number.isFinite(rawVal) && scaleFactor !== null ? rawVal * scaleFactor : null;
    const origEv = buildEvidenceObject(orig, orig.source || '', orig.document_id || '');
    let normVerificationStatus = footnoteFlag ? 'NEEDS_REVIEW' : resolveVerificationStatus({ validation_status: normStatus });
    const normalized = {
      ...orig,
      input_id: inputId,
      original_metric_name: orig.original_metric_name || orig.name,
      name: canonicalMetric,
      canonical_metric: canonicalMetric,
      raw_period: String(rawPeriod || '').trim(),
      period: periodInfo.valid ? periodInfo.display_label : String(rawPeriod || '').trim(),
      canonical_period_id: periodInfo.valid ? periodInfo.canonical_id : null,
      period_frequency: periodInfo.valid ? periodInfo.frequency : 'invalid',
      period_start_date: periodInfo.start_date || null,
      period_end_date: periodInfo.end_date || null,
      period_valid: Boolean(periodInfo.valid),
      reporting_scope: reportingScope,
      currency,
      unit: String(orig.unit || '').trim(),
      normalization_factor: scaleFactor,
      normalized_value: normalizedVal,
      unit_normalized: scaleFactor !== null && Number.isFinite(normalizedVal),
      footnote_contaminated: footnoteFlag,
      validation_status: normStatus,
      verification_status: normVerificationStatus,
      document_id: origEv.document_id,
      table: origEv.table,
      table_id: origEv.table_id,
      row: origEv.row,
      column: origEv.column,
      evidence: origEv,
      normalization_warnings: recordWarnings,
    };

    for (const w of recordWarnings) {
      warnings.push({ input_id: inputId, metric: canonicalMetric, period: normalized.period, reporting_scope: reportingScope, warning: w });
    }

    const bucketKey = `${canonicalMetric}|${normalized.canonical_period_id || rawPeriod}|${reportingScope}`;
    if (seenBuckets.has(bucketKey)) {
      const existing = seenBuckets.get(bucketKey);
      const exVal = comparableNumeric(existing);
      const curVal = comparableNumeric(normalized);
      if (exVal !== null && curVal !== null && Math.abs(exVal - curVal) > 1e-6) {
        const authDiff = compareNormAuthority(normalized, existing);
        if (authDiff !== 0) {
          const winner = authDiff > 0 ? normalized : existing;
          const loser = authDiff > 0 ? existing : normalized;
          const winAuth = normCandidateAuthority(winner);
          const loseAuth = normCandidateAuthority(loser);
          loser.disposition = 'superseded_lower_authority';
          loser.validation_status = 'superseded';
          loser.verification_status = 'SUPERSEDED';
          loser.has_duplicate_conflict = false;
          loser.superseded_by = {
            input_id: winner.input_id,
            value: winner.original_value ?? winner.value,
            page: winner.page ?? null,
            statement_type: winner.statement_type || 'general',
            reason: `Lower-authority candidate (stmt=${loseAuth.statementRank}, scope=${loseAuth.scopeRank}, lbl=${loseAuth.labelExactRank}) superseded by higher-authority source (stmt=${winAuth.statementRank}, scope=${winAuth.scopeRank}, lbl=${winAuth.labelExactRank}).`,
          };
          winner.superseded_candidates = [
            ...(Array.isArray(winner.superseded_candidates) ? winner.superseded_candidates : []),
            {
              value: loser.original_value ?? loser.value,
              currency: loser.currency || '',
              unit: loser.unit || '',
              page: loser.page ?? null,
              statement_type: loser.statement_type || 'general',
              disposition: 'superseded_lower_authority',
            },
          ];
          if (authDiff > 0) {
            seenBuckets.set(bucketKey, normalized);
          } else {
            normStatus = 'superseded';
            normVerificationStatus = 'SUPERSEDED';
          }
        } else {
          const conflictEntry = {
            bucket_key: bucketKey,
            canonical_metric: canonicalMetric,
            period: normalized.period,
            reporting_scope: reportingScope,
            existing_input_id: existing.input_id,
            conflicting_input_id: inputId,
            existing_value: `${existing.original_value ?? existing.value} ${existing.currency} ${existing.unit}`.trim(),
            conflicting_value: `${normalized.original_value ?? normalized.value} ${normalized.currency} ${normalized.unit}`.trim(),
            reason: `Conflicting equal-authority normalized values detected for ${canonicalMetric} (${normalized.period}, ${reportingScope}).`,
          };
          conflicts.push(conflictEntry);
          const existingSnap = {
            value: existing.original_value ?? existing.value,
            currency: existing.currency || '',
            unit: existing.unit || '',
            page: existing.page ?? null,
            sheet: existing.sheet ?? null,
            source: existing.source || '',
          };
          const currentSnap = {
            value: normalized.original_value ?? normalized.value,
            currency: normalized.currency || '',
            unit: normalized.unit || '',
            page: normalized.page ?? null,
            sheet: normalized.sheet ?? null,
            source: normalized.source || '',
          };
          existing.has_duplicate_conflict = true;
          existing.conflicting_values = [
            ...(Array.isArray(existing.conflicting_values) && existing.conflicting_values.length ? existing.conflicting_values : [existingSnap]),
            currentSnap,
          ];
          existing.validation_status = 'needs_review';
          existing.verification_status = 'NEEDS_REVIEW';
          normalized.has_duplicate_conflict = true;
          normalized.conflicting_values = [...existing.conflicting_values];
          normalized.validation_status = 'needs_review';
          normalized.verification_status = 'NEEDS_REVIEW';
          normStatus = 'needs_review';
          normVerificationStatus = 'NEEDS_REVIEW';
        }
      } else {
        aliasMerges.push({
          canonical_metric: canonicalMetric,
          period: normalized.period,
          reporting_scope: reportingScope,
          kept_input_id: existing.input_id,
          merged_input_id: inputId,
          original_names: [...new Set([existing.original_metric_name, normalized.original_metric_name])],
        });
      }
    } else {
      const CONDITIONAL_ALIAS_SIBLINGS = {
        revenue: ['operating_revenue'],
        operating_revenue: ['revenue'],
        cash_and_equivalents: ['cash_and_cash_equivalents'],
        cash_and_cash_equivalents: ['cash_and_equivalents'],
      };
      const periodKeyPart = normalized.canonical_period_id || rawPeriod;
      const siblings = CONDITIONAL_ALIAS_SIBLINGS[canonicalMetric] || [];
      let matchedSibling = null;
      for (const sib of siblings) {
        const sibKey = `${sib}|${periodKeyPart}|${reportingScope}`;
        if (seenBuckets.has(sibKey)) {
          const candidate = seenBuckets.get(sibKey);
          const exVal = comparableNumeric(candidate);
          const curVal = comparableNumeric(normalized);
          if (exVal !== null && curVal !== null && Math.abs(exVal - curVal) <= 1e-6) {
            matchedSibling = candidate;
            break;
          }
        }
      }
      if (matchedSibling) {
        aliasMerges.push({
          canonical_metric: canonicalMetric,
          period: normalized.period,
          reporting_scope: reportingScope,
          kept_input_id: matchedSibling.input_id,
          merged_input_id: inputId,
          original_names: [...new Set([matchedSibling.original_metric_name, normalized.original_metric_name])],
          conditional_pair: true,
        });
      }
      seenBuckets.set(bucketKey, normalized);
    }

    auditTrail.push({
      input_id: inputId,
      original_name: orig.name,
      canonical_name: canonicalMetric,
      raw_period: String(rawPeriod || ''),
      canonical_period: normalized.period,
      raw_value: orig.original_value ?? orig.value,
      normalized_value: normalizedVal,
      scale_factor: scaleFactor,
      reporting_scope: reportingScope,
      status: normStatus,
      verification_status: normVerificationStatus,
      evidence: origEv,
    });
    normalizedRecords.push(normalized);
  }

  return {
    status: conflicts.length || warnings.some((w) => w.warning.includes('footnote')) ? 'needs_review' : 'success',
    original_records_count: originalMetrics.length,
    normalized_records_count: normalizedRecords.length,
    original_metrics: originalMetrics,
    normalized_metrics: normalizedRecords,
    alias_merges: aliasMerges,
    warnings,
    conflicts,
    audit_trail: auditTrail,
  };
}

// ============================================================
// Agent 5: Financial Calculation Agent (Strict Safety & Anomaly Detection)
// ============================================================
const PLAUSIBILITY_RULES = {
  gross_margin: { min: -100, max: 100, label: 'Gross margin outside [-100%, 100%]' },
  operating_margin: { min: -100, max: 100, label: 'Operating margin outside [-100%, 100%]' },
  ebitda_margin: { min: -100, max: 100, label: 'EBITDA margin outside [-100%, 100%]' },
  net_profit_margin: { min: -100, max: 100, label: 'Net profit margin outside [-100%, 100%]' },
  operating_expense_ratio: { min: 0, max: 500, label: 'Operating expense ratio outside [0%, 500%]' },
  current_ratio: { min: 0, max: 50, label: 'Current ratio outside [0x, 50x]' },
  return_on_equity: { min: -300, max: 300, label: 'ROE outside [-300%, 300%]' },
  return_on_assets: { min: -300, max: 300, label: 'ROA outside [-300%, 300%]' },
  return_on_capital_employed: { min: -300, max: 300, label: 'ROCE outside [-300%, 300%]' },
  asset_turnover: { min: 0, max: 20, label: 'Asset turnover outside [0x, 20x]' },
  interest_coverage_ratio: { min: -100, max: 500, label: 'Interest coverage outside [-100x, 500x]' },
  debt_to_equity_ratio: { min: 0, max: 20, label: 'Debt-to-equity outside [0x, 20x]' },
  cash_conversion_ratio: { min: -20, max: 20, label: 'Cash conversion outside [-20x, 20x]' },
};

// Documented rationale behind current-ratio anomaly tiers (avoiding arbitrary silent cutoffs).
// Typical operating businesses operate around ~1.0x–3.0x. Cash-rich, debt-free, IP/software, or
// pre-revenue biotech companies can legitimately hold 10x–20x+ liquidity, so high values are NEVER
// discarded or rejected. Only impossible signs, extreme outliers (>50x), or elevated ratios (>10x)
// accompanied by corroborating extraction-risk signals are flagged NEEDS_REVIEW.
export const PLAUSIBILITY_RULE_RATIONALE = {
  current_ratio: {
    typical_operating_range: '1.0x–3.0x',
    min_valid: 0,
    elevated_watch_threshold: 10,
    extreme_review_threshold: 50,
    min_cl_share_of_total_assets: 0.03,
    min_cl_share_of_revenue: 0.02,
    min_input_confidence: 0.85,
    rationale:
      'Current assets and current liabilities are non-negative balance-sheet totals, so <0x is impossible. Ratios >50x are rare outside shell or minimal-payable holding entities and strongly correlate with partial-row, footnote, or scale-mismatched denominators. Ratios in (10x, 50x] are retained as valid for clean, high-confidence liquidity-rich companies, and flagged NEEDS_REVIEW only when corroborated by a disproportionately small current_liabilities denominator (<3% of total_assets or <2% of revenue), unit ambiguity, or extraction confidence below 0.85.',
  },
};

export function detectRatioAnomaly(name, value, inputs = [], context = {}) {
  const rule = PLAUSIBILITY_RULES[name];
  const reasons = [];

  if (name === 'current_ratio') {
    const crRule = PLAUSIBILITY_RULE_RATIONALE.current_ratio;
    const ca = inputs[0];
    const cl = inputs[1];
    if (value < crRule.min_valid) {
      reasons.push(
        `Current ratio cannot be negative (computed ${value}x). Balance-sheet current assets and current liabilities are normally non-negative; original values and source provenance are preserved for manual verification.`
      );
      return reasons;
    }
    if (value > crRule.extreme_review_threshold) {
      reasons.push(
        `Current ratio (${value}x) exceeds the ${crRule.extreme_review_threshold}x extreme-review threshold (typical operating range ${crRule.typical_operating_range}). Values this high are uncommon outside minimal-payable holding entities and frequently indicate a mis-mapped footnote, truncated row, or unit-scale mismatch in current_liabilities. The computed value and original extracted inputs are preserved and NOT rejected — verify numerator and denominator against source pages.`
      );
      return reasons;
    }
    if (value > crRule.elevated_watch_threshold) {
      const caVal = ca ? comparableNumeric(ca) : null;
      const clVal = cl ? comparableNumeric(cl) : null;
      const riskSignals = [];
      const totalAssets = context.totalAssets || null;
      if (totalAssets && Number.isFinite(clVal) && clVal > 0 && unitsAreCompatible(cl, totalAssets)) {
        const taVal = comparableNumeric(totalAssets);
        if (Number.isFinite(taVal) && taVal > 0) {
          const share = clVal / taVal;
          if (share < crRule.min_cl_share_of_total_assets) {
            riskSignals.push(
              `current_liabilities is only ${round2(share * 100)}% of total_assets (${cl.original_value ?? cl.value} ${cl.unit || ''} vs ${totalAssets.original_value ?? totalAssets.value} ${totalAssets.unit || ''}), below the ${round2(crRule.min_cl_share_of_total_assets * 100)}% denominator sanity threshold`
            );
          }
        }
      }
      const revenue = context.revenue || null;
      if (revenue && Number.isFinite(clVal) && clVal > 0 && unitsAreCompatible(cl, revenue)) {
        const revVal = comparableNumeric(revenue);
        if (Number.isFinite(revVal) && revVal > 0) {
          const share = clVal / revVal;
          if (share < crRule.min_cl_share_of_revenue) {
            riskSignals.push(
              `current_liabilities is only ${round2(share * 100)}% of revenue (${cl.original_value ?? cl.value} ${cl.unit || ''} vs ${revenue.original_value ?? revenue.value} ${revenue.unit || ''}), below the ${round2(crRule.min_cl_share_of_revenue * 100)}% denominator sanity threshold`
            );
          }
        }
      }
      for (const inp of [ca, cl].filter(Boolean)) {
        if (inp.unit_ambiguous) {
          riskSignals.push(`${inp.name} has an ambiguous or unverified unit scale`);
        }
        const conf = Number(inp.extraction_confidence);
        if (Number.isFinite(conf) && conf > 0 && conf < crRule.min_input_confidence) {
          riskSignals.push(`${inp.name} has low extraction confidence (${Math.round(conf * 100)}% < ${Math.round(crRule.min_input_confidence * 100)}%)`);
        }
      }
      if (Number.isFinite(caVal) && Number.isFinite(clVal) && ca && cl && !unitsAreCompatible(ca, cl)) {
        riskSignals.push(`unit or currency mismatch between ${ca.name} and ${cl.name}`);
      }
      if (riskSignals.length > 0) {
        reasons.push(
          `Elevated current ratio (${value}x, typical range ${crRule.typical_operating_range}) flagged NEEDS_REVIEW due to corroborating extraction risk: ${riskSignals.join('; ')}. Original values and source provenance are preserved — confirm current_liabilities is the full balance-sheet total rather than a sub-line or footnote.`
        );
      }
    }
    return reasons;
  }

  if (rule && (value < rule.min || value > rule.max)) {
    reasons.push(`${rule.label} (computed ${value}). Verify numerator, denominator, unit scale, reporting scope, period, and source page evidence.`);
  }
  // Check for extreme numerator/denominator magnitude divergence indicative of scale error or mis-mapped denominator
  if (inputs.length >= 2 && inputs[0] && inputs[1]) {
    const nv = comparableNumeric(inputs[0]);
    const dv = comparableNumeric(inputs[1]);
    if (Number.isFinite(nv) && Number.isFinite(dv) && dv !== 0) {
      const mag = Math.abs(nv / dv);
      if (['gross_margin', 'operating_margin', 'ebitda_margin', 'net_profit_margin', 'operating_expense_ratio'].includes(name) && mag > 10) {
        reasons.push(`Numerator (${inputs[0].name}=${inputs[0].original_value ?? inputs[0].value} ${inputs[0].unit || ''}) is ${round2(mag)}x denominator (${inputs[1].name}=${inputs[1].original_value ?? inputs[1].value} ${inputs[1].unit || ''}) — strong indicator of scale mismatch or footnote/mis-mapped denominator.`);
      }
    }
  }
  return reasons;
}

// Shared strict predicate: returns true ONLY when a financial metric is safe for normal user-facing displays
const VERIFIED_STATUSES = new Set(['validated', 'verified', 'normalized', 'calculated_from_validated']);
const REJECTED_STATUSES = new Set(['rejected', 'unverified', 'needs_review', 'review_required', 'failed', 'error']);
const MAJOR_SCALE_METRICS = new Set([
  'operating_revenue',
  'revenue',
  'total_assets',
  'total_liabilities',
  'shareholders_equity',
]);

export function isImplausibleMajorSwing(metricName, prevNorm, currNorm) {
  const name = String(metricName || '').toLowerCase();
  if (!MAJOR_SCALE_METRICS.has(name)) return { implausible: false };
  if (!Number.isFinite(prevNorm) || !Number.isFinite(currNorm) || prevNorm <= 0 || currNorm < 0) {
    return { implausible: false };
  }
  const pctChange = ((currNorm - prevNorm) / Math.abs(prevNorm)) * 100;
  // Require meaningful base (>= 1 crore / 1e7) so tiny startup lines aren't falsely flagged
  if (prevNorm >= 1e7 && pctChange < -85) {
    return {
      implausible: true,
      pct_change: round2(pctChange),
      reason: `Implausible single-year drop of ${round2(pctChange)}% on ${name.replace(/_/g, ' ')} — likely conflicting extraction, unit/scale mismatch, footnote capture, or restated/wrong row.`,
    };
  }
  if (prevNorm >= 1e7 && currNorm / prevNorm > 10) {
    return {
      implausible: true,
      pct_change: round2(pctChange),
      reason: `Implausible single-year jump of ${round2(currNorm / prevNorm)}x (${round2(pctChange)}%) on ${name.replace(/_/g, ' ')} — likely conflicting extraction, unit/scale mismatch, or wrong column.`,
    };
  }
  return { implausible: false };
}

export function isVerifiedFinancialMetric(m, { requireExplicitScope = true, requireSource = true } = {}) {
  if (!m || typeof m !== 'object') return false;
  const val = Number(m.value);
  if (!Number.isFinite(val)) return false;
  const status = String(m.validation_status || '').toLowerCase().trim();
  if (!VERIFIED_STATUSES.has(status) || REJECTED_STATUSES.has(status)) return false;
  if (m.footnote_contaminated || looksLikeFootnoteContamination(m)) return false;
  const metricName = String(m.canonical_metric || m.name || '').toLowerCase();
  if (NON_NEGATIVE_STATEMENT_METRICS.has(metricName) && val < 0) return false;
  if (m.unit_ambiguous || m.has_duplicate_conflict) return false;
  const pInfo = resolveReportingPeriod(m.raw_period || m.period || '', m.source_text || m.evidence || '');
  if (!pInfo.valid) return false;
  const scope = String(m.reporting_scope || 'unknown').toLowerCase().trim();
  if (requireExplicitScope && !['consolidated', 'standalone'].includes(scope)) return false;
  const unitKey = normUnitKey(m.unit);
  if (!unitKey) return false;
  if (SCALE_FACTORS[unitKey] && !normCurrencyKey(m.currency)) return false;
  if (requireSource && !String(m.source || '').trim()) return false;
  return true;
}

export function filterVerifiedMetrics(metrics, opts = {}) {
  return (Array.isArray(metrics) ? metrics : []).filter((m) => isVerifiedFinancialMetric(m, opts));
}

function validateCalculationInputs(metricName, inputs, { allowUnknownScope = false, requirePositiveDenominator = false, denominator = null } = {}) {
  const errors = [];
  const rejectedIds = [];
  const missingInputs = [];

  for (const inp of inputs) {
    if (!inp || !inp.metric) {
      missingInputs.push(inp?.expected || 'required_input');
      continue;
    }
    const m = inp.metric;
    const id = m.input_id || metricInputId(m);
    const valStatus = String(m.validation_status || '').toLowerCase();
    if (REJECTED_STATUSES.has(valStatus)) {
      errors.push(`${m.name} (${id}) has non-verified status "${m.validation_status}".`);
      rejectedIds.push(id);
    }
    if (m.has_duplicate_conflict) {
      errors.push(`${m.name} (${id}) has conflicting duplicate values in the same period and scope.`);
      rejectedIds.push(id);
    }
    if (m.footnote_contaminated || looksLikeFootnoteContamination(m)) {
      errors.push(`${m.name} (${id}) appears contaminated by a footnote or page reference.`);
      rejectedIds.push(id);
    }
    if (m.unit_ambiguous) {
      errors.push(`${m.name} (${id}) has ambiguous or unverified unit scale.`);
      rejectedIds.push(id);
    }
    if (!normUnitKey(m.unit)) {
      errors.push(`${m.name} (${id}) is missing an explicit unit.`);
      rejectedIds.push(id);
    }
    const unitKey = normUnitKey(m.unit);
    if (SCALE_FACTORS[unitKey] && !normCurrencyKey(m.currency)) {
      errors.push(`${m.name} (${id}) is missing an explicit currency for monetary unit "${m.unit}".`);
      rejectedIds.push(id);
    }
    const scope = String(m.reporting_scope || 'unknown').toLowerCase();
    if (scope === 'unknown' && !allowUnknownScope) {
      errors.push(`${m.name} (${id}) has unknown reporting scope (excluded by default).`);
      rejectedIds.push(id);
    }
    if (!Number.isFinite(Number(m.value))) {
      errors.push(`${m.name} (${id}) is not a valid finite numeric value.`);
      rejectedIds.push(id);
    }
  }

  const present = inputs.map((i) => i?.metric).filter(Boolean);
  if (present.length >= 2) {
    const first = present[0];
    const pFirst = resolveReportingPeriod(first.raw_period || first.period || '', first.source_text || first.evidence || '');
    for (let i = 1; i < present.length; i++) {
      const other = present[i];
      const oId = other.input_id || metricInputId(other);
      const pOther = resolveReportingPeriod(other.raw_period || other.period || '', other.source_text || other.evidence || '');
      if (first.reporting_scope !== other.reporting_scope) {
        errors.push(`Scope mismatch between ${first.name} (${first.reporting_scope}) and ${other.name} (${other.reporting_scope}).`);
        rejectedIds.push(oId);
      }
      if (!pFirst.valid || !pOther.valid || pFirst.canonical_id !== pOther.canonical_id) {
        errors.push(`Period mismatch between ${first.name} (${first.period}) and ${other.name} (${other.period}).`);
        rejectedIds.push(oId);
      }
      if (!unitsAreCompatible(first, other)) {
        errors.push(`Incompatible currency or unit between ${first.name} (${first.currency || 'N/A'} ${first.unit || 'missing'}) and ${other.name} (${other.currency || 'N/A'} ${other.unit || 'missing'}).`);
        rejectedIds.push(oId);
      }
    }
  }

  if (denominator) {
    const dv = comparableNumeric(denominator);
    if (dv === null || !Number.isFinite(dv)) {
      errors.push(`Denominator ${denominator.name} cannot be converted to a finite normalized value.`);
      rejectedIds.push(denominator.input_id || metricInputId(denominator));
    } else if (dv === 0) {
      errors.push(`Zero denominator: ${denominator.name} is 0.`);
      rejectedIds.push(denominator.input_id || metricInputId(denominator));
    } else if (requirePositiveDenominator && dv < 0) {
      errors.push(`Inappropriate negative denominator: ${denominator.name} is ${denominator.original_value ?? denominator.value}.`);
      rejectedIds.push(denominator.input_id || metricInputId(denominator));
    }
  }

  return {
    ok: errors.length === 0 && missingInputs.length === 0,
    errors: [...new Set(errors)],
    rejectedIds: [...new Set(rejectedIds)],
    missingInputs,
  };
}

export function runFinancialAnalysisAgent(input, options = {}) {
  const allowUnknownScope = Boolean(options.allowUnknownScope);
  // Accept either runNormalizationAgent output OR validatedExtraction (backward compatible)
  const rawMetrics = Array.isArray(input?.normalized_metrics)
    ? input.normalized_metrics
    : Array.isArray(input?.metrics)
      ? input.metrics
      : [];

  // Preserve original records intact; build working view indexed by (scope, canonical period)
  const byScope = new Map();
  const invalidPeriodSkipped = [];
  const allMetrics = [];
  for (let i = 0; i < rawMetrics.length; i++) {
    const orig = rawMetrics[i];
    const m = {
      ...orig,
      input_id: orig.input_id || metricInputId(orig, i),
      canonical_metric: orig.canonical_metric || canonicalizeMetricName(orig.original_metric_name || orig.name),
      reporting_scope: String(orig.reporting_scope || 'unknown').toLowerCase(),
    };
    allMetrics.push(m);
    const pInfo = resolveReportingPeriod(m.raw_period || m.period || '', m.source_text || m.evidence || '');
    if (!pInfo.valid) {
      invalidPeriodSkipped.push(m);
      continue;
    }
    const periodLabel = pInfo.display_label;
    if (!byScope.has(m.reporting_scope)) byScope.set(m.reporting_scope, new Map());
    const periodMap = byScope.get(m.reporting_scope);
    if (!periodMap.has(periodLabel)) periodMap.set(periodLabel, { _periodInfo: pInfo });
    const bucket = periodMap.get(periodLabel);
    const rankCandidate = (mItem) => {
      if (!mItem) return -1e9;
      let score = 0;
      const st = String(mItem.validation_status || '').toLowerCase();
      if (VERIFIED_STATUSES.has(st)) score += 100;
      else if (REJECTED_STATUSES.has(st)) score -= 80;
      if (mItem.has_duplicate_conflict) score -= 120;
      if (mItem.footnote_contaminated) score -= 120;
      if (mItem.unit_ambiguous) score -= 40;
      if (Number.isFinite(Number(mItem.authority_score))) score += Number(mItem.authority_score);
      const src = String(mItem.scope_source || '').toLowerCase();
      if (src === 'column_header') score += 30;
      else if (src === 'statement_header') score += 24;
      else if (src === 'group_continuation_backfill' || src === 'statement_footer') score += 18;
      const stType = String(mItem.statement_type || '').toLowerCase();
      if (['profit_and_loss', 'balance_sheet', 'cash_flow_statement'].includes(stType)) score += 20;
      else if (stType === 'notes_to_accounts' || stType === 'auditor_report' || stType === 'table_of_contents') score -= 30;
      if (mItem.extraction_method === 'deterministic_table_parser') score += 5;
      score += (Number(mItem.extraction_confidence) || 0) * 10;
      return score;
    };
    const shouldReplace = (existing, candidate) => {
      if (!existing) return true;
      return rankCandidate(candidate) > rankCandidate(existing);
    };
    if (shouldReplace(bucket[m.canonical_metric], m)) bucket[m.canonical_metric] = m;
    // Also retain original name lookup when distinct
    if (shouldReplace(bucket[m.name], m)) bucket[m.name] = m;
  }

  const ratios = [];
  const notCalculated = [];
  const anomalies = [];
  const growthMetrics = [];
  const missingIndicators = [];
  const explainedFindings = [];

  for (const m of invalidPeriodSkipped) {
    notCalculated.push({
      calculation_status: 'NOT_CALCULATED',
      metric_name: m.canonical_metric,
      period: m.period || 'invalid',
      reporting_scope: m.reporting_scope,
      reason: 'Invalid or non-standard reporting period; record excluded from financial calculations.',
      rejected_input_ids: [m.input_id],
      validation_errors: [`Unrecognized or malformed period "${m.period || ''}".`],
      required_missing_inputs: [],
    });
  }

  const recordNotCalculated = ({ metricName, period, scope, reason, rejectedIds = [], errors = [], missing = [] }) => {
    const entry = {
      calculation_status: 'NOT_CALCULATED',
      metric_name: metricName,
      period,
      reporting_scope: scope,
      reason,
      rejected_input_ids: rejectedIds,
      validation_errors: errors,
      required_missing_inputs: missing,
    };
    notCalculated.push(entry);
    missingIndicators.push({
      indicator: metricName,
      period,
      reporting_scope: scope,
      calculation_status: 'NOT_CALCULATED',
      reason,
    });
  };

  for (const [scope, periodMap] of byScope.entries()) {
    const periods = [...periodMap.keys()].sort((a, b) => periodSortKey(a) - periodSortKey(b));

    for (const period of periods) {
      const b = periodMap.get(period);
      const rev = b.operating_revenue || b.revenue;
      const pat = b.profit_after_tax || b.net_profit;
      const ebit = b.ebit;
      const ebitda = b.ebitda;
      const gross = b.gross_profit;
      const ca = b.current_assets;
      const cl = b.current_liabilities;
      const ta = b.total_assets;
      const eq = b.shareholders_equity;
      const debt = b.total_debt;
      const interest = b.interest_expenses;
      const ocf = b.operating_cash_flow;
      const fcf = b.free_cash_flow;
      const opex = b.operating_expenses || b.total_expenses;

      if (scope === 'unknown' && !allowUnknownScope) {
        const ids = Object.entries(b).filter(([k]) => k !== '_periodInfo').map(([, v]) => v.input_id).filter(Boolean);
        recordNotCalculated({
          metricName: 'all_ratios_for_period',
          period,
          scope,
          reason: 'Unknown reporting scope is excluded from ratio calculations by default. Verify whether figures are consolidated or standalone first.',
          rejectedIds: [...new Set(ids)],
          errors: ['Reporting scope is "unknown".'],
          missing: ['explicit_reporting_scope (consolidated or standalone)'],
        });
        continue;
      }

      const avgConf = (arr) => {
        const vals = arr.filter(Boolean).map((x) => Number(x.extraction_confidence) || 0.8);
        return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : 0.75;
      };

      const pushRatio = ({ name, value, unit, formula, inputs, interpretation, industryNote, severity = 'informational', action, monitoring, anomalyContext = {} }) => {
        const anomalyReasons = detectRatioAnomaly(name, value, inputs, anomalyContext);
        const isAnomaly = anomalyReasons.length > 0;
        const isHighLiquidity =
          name === 'current_ratio' &&
          !isAnomaly &&
          value > PLAUSIBILITY_RULE_RATIONALE.current_ratio.elevated_watch_threshold;
        const liquidityNote = isHighLiquidity
          ? `Elevated liquidity (${value}x) above typical operating range (${PLAUSIBILITY_RULE_RATIONALE.current_ratio.typical_operating_range}) with no corroborating extraction-risk signals; retained as valid (common for cash-rich, debt-free, IP, or pre-revenue companies).`
          : null;
        const calcStatus = isAnomaly ? 'NEEDS_REVIEW' : 'CALCULATED';
        const valStatus = isAnomaly ? 'NEEDS_REVIEW' : 'calculated_from_validated';
        const conf = isAnomaly ? Math.min(avgConf(inputs), 0.45) : avgConf(inputs);

        const citedInputs = inputs.filter(Boolean).map(citeObj);
        const ratioObj = {
          name,
          label: name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
          value,
          unit,
          period,
          reporting_scope: scope,
          formula,
          inputs: citedInputs,
          evidence_refs: citedInputs.map((i) => i.evidence).filter(Boolean),
          interpretation: isAnomaly
            ? `ANOMALY DETECTED — ${anomalyReasons[0]}`
            : (liquidityNote ? `${interpretation} ${liquidityNote}` : interpretation),
          industry_note: industryNote,
          confidence: Math.round(conf * 100),
          calculation_status: calcStatus,
          validation_status: valStatus,
          verification_status: isAnomaly ? 'NEEDS_REVIEW' : 'VERIFIED',
          anomaly_detected: isAnomaly,
          anomaly_reasons: anomalyReasons,
          ...(isHighLiquidity ? { high_liquidity_flagged: true, liquidity_note: liquidityNote } : {}),
        };
        ratios.push(ratioObj);
        if (isAnomaly) {
          anomalies.push(ratioObj);
        }

        explainedFindings.push(
          makeExplanation({
            id: `ratio_${name}_${period}_${scope}`.replace(/[^a-z0-9_]/gi, '_'),
            title: `${name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())} (${period})${isAnomaly ? ' — NEEDS REVIEW' : ''}`,
            category: isAnomaly ? 'ratio_anomaly' : 'financial_ratio',
            severity: isAnomaly ? 'medium' : severity,
            what: isAnomaly
              ? `${name.replace(/_/g, ' ')} computed as ${value}${unit === '%' ? '%' : ` ${unit}`}, which triggered an anomaly warning and is marked NEEDS_REVIEW.`
              : `${name.replace(/_/g, ' ')} is ${value}${unit === '%' ? '%' : ` ${unit}`} for ${period} (${scope}).`,
            evidenceMetrics: inputs,
            why: isAnomaly ? anomalyReasons.join(' ') : `Computed deterministically as ${formula}.`,
            whyItMatters: isAnomaly ? 'Extreme ratios commonly result from scale mismatches, footnote contamination, or wrong denominators. Do not rely on this figure before source verification.' : interpretation,
            recommendedAction: isAnomaly ? 'Verify numerator, denominator, unit scale, and reporting scope on the cited source pages before accepting this ratio.' : action,
            monitoring,
            limitations: `${industryNote} Confirm accounting policy consistency across periods.`,
            confidence: conf,
            validationStatus: valStatus,
            formula,
            calculatedValue: `${value}${unit === '%' ? '%' : ` ${unit}`}`,
            period,
            scope,
            hypotheses: isAnomaly ? ['Possible unit/scale mismatch', 'Possible footnote or non-financial token mapped as denominator'] : ['Compare against industry peers and multi-year trend before assigning a rating.'],
          })
        );
      };

      const computeSafeRatio = ({ name, num, numLabel, den, denLabel, multiplier = 1, absDen = false, requirePositiveDen = false }) => {
        if (!num && !den) return null;
        const check = validateCalculationInputs(
          name,
          [{ metric: num, expected: numLabel }, { metric: den, expected: denLabel }],
          { allowUnknownScope, requirePositiveDenominator: requirePositiveDen, denominator: den }
        );
        if (!check.ok) {
          recordNotCalculated({
            metricName: name,
            period,
            scope,
            reason: check.errors[0] || `Missing required input(s): ${check.missingInputs.join(', ')}.`,
            rejectedIds: check.rejectedIds,
            errors: check.errors,
            missing: check.missingInputs,
          });
          return null;
        }
        const nv = comparableNumeric(num);
        const dv = comparableNumeric(den);
        if (!Number.isFinite(nv) || !Number.isFinite(dv) || dv === 0) return null;
        return round2((nv / (absDen ? Math.abs(dv) : dv)) * multiplier);
      };

      // Margins
      if (gross || rev) {
        if (gross && rev) {
          const val = computeSafeRatio({ name: 'gross_margin', num: gross, numLabel: 'gross_profit', den: rev, denLabel: 'revenue', multiplier: 100, requirePositiveDen: true });
          if (val !== null) pushRatio({
            name: 'gross_margin', value: val, unit: '%', formula: 'gross_profit / revenue * 100', inputs: [gross, rev],
            interpretation: `Retains ${val}% of revenue after direct costs.`,
            industryNote: 'Gross margins vary widely between asset-heavy manufacturing, retail, and software.',
            action: 'Track input-cost trends and pricing power against peers.',
            monitoring: 'Monitor quarterly gross margin bps change.',
          });
        }
      }
      if (ebit && rev) {
        const val = computeSafeRatio({ name: 'operating_margin', num: ebit, numLabel: 'ebit', den: rev, denLabel: 'revenue', multiplier: 100, requirePositiveDen: true });
        if (val !== null) pushRatio({
          name: 'operating_margin', value: val, unit: '%', formula: 'ebit / revenue * 100', inputs: [ebit, rev],
          interpretation: val >= 0 ? `Core operations earn ${val}% before interest and taxes.` : `Operating loss of ${Math.abs(val)}% of revenue.`,
          industryNote: 'Interpret relative to sector operating leverage and depreciation policies.',
          severity: val < 0 ? 'high' : 'informational',
          action: val < 0 ? 'Review cost structure and revenue mix immediately.' : 'Benchmark operating margin versus direct peers.',
          monitoring: 'Track operating margin and operating expense % of revenue quarterly.',
        });
      }
      if (ebitda && rev) {
        const val = computeSafeRatio({ name: 'ebitda_margin', num: ebitda, numLabel: 'ebitda', den: rev, denLabel: 'revenue', multiplier: 100, requirePositiveDen: true });
        if (val !== null) pushRatio({
          name: 'ebitda_margin', value: val, unit: '%', formula: 'ebitda / revenue * 100', inputs: [ebitda, rev],
          interpretation: `Operating cash earnings proxy stands at ${val}% of revenue.`,
          industryNote: 'Capital-intensive industries require comparing EBITDA alongside CapEx.',
          severity: val < 0 ? 'high' : 'informational',
          action: 'Pair EBITDA margin with free cash flow conversion.',
          monitoring: 'Track EBITDA margin and D&A % of revenue annually.',
        });
      }
      if (pat && rev) {
        const val = computeSafeRatio({ name: 'net_profit_margin', num: pat, numLabel: 'profit_after_tax', den: rev, denLabel: 'revenue', multiplier: 100, requirePositiveDen: true });
        if (val !== null) pushRatio({
          name: 'net_profit_margin', value: val, unit: '%', formula: 'profit_after_tax / revenue * 100', inputs: [pat, rev],
          interpretation: val >= 0 ? `Bottom-line profit converts ${val}% of revenue.` : `Net loss margin of ${Math.abs(val)}%.`,
          industryNote: 'Check exceptional items and effective tax rates before extrapolating.',
          severity: val < 0 ? 'medium' : 'informational',
          action: val < 0 ? 'Isolate one-time charges versus recurring operating losses.' : 'Verify cash-flow backing of reported net profit.',
          monitoring: 'Track net margin and effective tax rate every reporting period.',
        });
      } else if (pat || rev) {
        const presentMetric = pat || rev;
        const missingName = pat ? 'revenue' : 'profit_after_tax';
        const matchNames = pat ? new Set(['operating_revenue', 'revenue']) : new Set(['profit_after_tax', 'net_profit']);
        const sameScopeOtherPeriod = allMetrics.find(
          (m) => matchNames.has(m.canonical_metric) && m.reporting_scope === scope && m.period !== period
        );
        const otherScopeSamePeriod = allMetrics.find(
          (m) => matchNames.has(m.canonical_metric) && m.reporting_scope !== scope && m.period === period
        );
        const errMsg = otherScopeSamePeriod
          ? `Scope mismatch: ${presentMetric.name} is "${scope}" while ${otherScopeSamePeriod.name} is "${otherScopeSamePeriod.reporting_scope}" in ${period}.`
          : sameScopeOtherPeriod
            ? `Period mismatch: ${presentMetric.name} is in ${period} while ${sameScopeOtherPeriod.name} is in ${sameScopeOtherPeriod.period}.`
            : `Missing required input "${missingName}" for ${period} (${scope}).`;
        recordNotCalculated({
          metricName: 'net_profit_margin',
          period,
          scope,
          reason: errMsg,
          rejectedIds: [presentMetric.input_id, otherScopeSamePeriod?.input_id, sameScopeOtherPeriod?.input_id].filter(Boolean),
          errors: [errMsg],
          missing: sameScopeOtherPeriod || otherScopeSamePeriod ? [] : [missingName],
        });
      }

      // Return ratios
      if (pat && eq) {
        const val = computeSafeRatio({ name: 'return_on_equity', num: pat, numLabel: 'profit_after_tax', den: eq, denLabel: 'shareholders_equity', multiplier: 100, requirePositiveDen: true });
        if (val !== null) pushRatio({
          name: 'return_on_equity', value: val, unit: '%', formula: 'profit_after_tax / shareholders_equity * 100', inputs: [pat, eq],
          interpretation: `Generates ${val}% return on ending shareholders' equity.`,
          industryNote: 'High leverage can inflate ROE; always review alongside Debt-to-Equity. Ending equity used when opening balance is absent.',
          severity: val < 0 ? 'medium' : 'informational',
          action: 'Decompose ROE into margin, asset turnover, and leverage (DuPont).',
          monitoring: 'Track ROE vs estimated cost of equity over 3–5 years.',
        });
      }
      if (pat && ta) {
        const val = computeSafeRatio({ name: 'return_on_assets', num: pat, numLabel: 'profit_after_tax', den: ta, denLabel: 'total_assets', multiplier: 100, requirePositiveDen: true });
        if (val !== null) pushRatio({
          name: 'return_on_assets', value: val, unit: '%', formula: 'profit_after_tax / total_assets * 100', inputs: [pat, ta],
          interpretation: `Earns ${val}% return on total asset base.`,
          industryNote: 'Asset-light service firms naturally exhibit higher ROA than utilities or banks.',
          action: 'Review whether idle or low-yield assets weigh on ROA.',
          monitoring: 'Monitor ROA alongside asset turnover annually.',
        });
      }
      if (ebit && ta && cl) {
        const check = validateCalculationInputs(
          'return_on_capital_employed',
          [
            { metric: ebit, expected: 'ebit' },
            { metric: ta, expected: 'total_assets' },
            { metric: cl, expected: 'current_liabilities' },
          ],
          { allowUnknownScope }
        );
        if (!check.ok) {
          recordNotCalculated({
            metricName: 'return_on_capital_employed',
            period,
            scope,
            reason: check.errors[0] || 'Incompatible inputs for ROCE.',
            rejectedIds: check.rejectedIds,
            errors: check.errors,
            missing: check.missingInputs,
          });
        } else {
          const taN = comparableNumeric(ta);
          const clN = comparableNumeric(cl);
          const ebitN = comparableNumeric(ebit);
          const capEmpN = taN - clN;
          if (!Number.isFinite(capEmpN) || capEmpN <= 0 || !Number.isFinite(ebitN)) {
            recordNotCalculated({
              metricName: 'return_on_capital_employed',
              period,
              scope,
              reason: 'Capital employed (total_assets - current_liabilities) is zero or negative.',
              rejectedIds: [ta.input_id, cl.input_id].filter(Boolean),
              errors: ['Non-positive capital employed denominator.'],
              missing: [],
            });
          } else {
            const val = round2((ebitN / capEmpN) * 100);
            const taScale = SCALE_FACTORS[normUnitKey(ta.unit)] || 1;
            const capEmpDisplay = round2(capEmpN / taScale);
            pushRatio({
              name: 'return_on_capital_employed', value: val, unit: '%', formula: 'ebit / (total_assets - current_liabilities) * 100', inputs: [ebit, ta, cl],
              interpretation: `Capital efficiency (ROCE) is ${val}% on capital employed of ${capEmpDisplay} ${ta.unit || ''}.`,
              industryNote: 'Compare ROCE against the company’s weighted average cost of capital (WACC).',
              action: 'Evaluate incremental return on new capital investments.',
              monitoring: 'Track ROCE across business cycles annually.',
            });
          }
        }
      }

      // Liquidity & Working Capital
      if (ca && cl) {
        const val = computeSafeRatio({ name: 'current_ratio', num: ca, numLabel: 'current_assets', den: cl, denLabel: 'current_liabilities', multiplier: 1, requirePositiveDen: true });
        if (val !== null) {
          pushRatio({
            name: 'current_ratio', value: val, unit: 'x', formula: 'current_assets / current_liabilities', inputs: [ca, cl],
            anomalyContext: { totalAssets: ta, revenue: rev },
            interpretation: val < 1
              ? `Short-term obligations exceed current assets (${val}x coverage).`
              : `Current assets cover short-term liabilities ${val}x.`,
            industryNote: 'Grocery/negative-WC retail can operate below 1.0x safely, while cash-rich or debt-free companies can legitimately exceed 10x.',
            severity: val < 1 ? 'medium' : 'informational',
            action: val < 1 ? 'Inspect credit facilities, cash reserves, and receivable aging.' : 'Monitor inventory & receivable quality within current assets.',
            monitoring: 'Track current ratio and cash conversion cycle quarterly.',
          });

          const caScale = SCALE_FACTORS[normUnitKey(ca.unit)] || 1;
          const wc = round2((comparableNumeric(ca) - comparableNumeric(cl)) / caScale);
          pushRatio({
            name: 'working_capital', value: wc, unit: ca.unit || 'units', formula: 'current_assets - current_liabilities', inputs: [ca, cl],
            interpretation: wc < 0
              ? `Negative working capital of ${wc} ${ca.unit || ''} indicates short-term liabilities exceed current assets.`
              : `Net working capital buffer of ${wc} ${ca.unit || ''}.`,
            industryNote: 'Assess whether negative WC reflects strong supplier terms or liquidity strain.',
            severity: wc < 0 ? 'medium' : 'informational',
            action: 'Review trade payables, receivables, and short-term maturities in Notes.',
            monitoring: 'Track working capital as % of revenue each period.',
          });
        }
      }

      // Solvency
      if (debt && eq) {
        const val = computeSafeRatio({ name: 'debt_to_equity_ratio', num: debt, numLabel: 'total_debt', den: eq, denLabel: 'shareholders_equity', multiplier: 1, requirePositiveDen: true });
        if (val !== null) pushRatio({
          name: 'debt_to_equity_ratio', value: val, unit: 'x', formula: 'total_debt / shareholders_equity', inputs: [debt, eq],
          interpretation: `Debt represents ${val}x shareholders' equity.`,
          industryNote: 'Acceptable leverage differs sharply across utilities, infra, banks, and technology.',
          severity: val > 2 ? 'high' : val > 1.2 ? 'medium' : 'informational',
          action: val > 2 ? 'Review debt maturity schedule, covenants, and refinancing plan.' : 'Maintain balanced capital structure aligned to cash-flow stability.',
          monitoring: 'Track net debt/EBITDA and Debt-to-Equity quarterly.',
        });
      }
      if (ebit && interest) {
        const val = computeSafeRatio({ name: 'interest_coverage_ratio', num: ebit, numLabel: 'ebit', den: interest, denLabel: 'interest_expenses', multiplier: 1, absDen: true });
        if (val !== null) pushRatio({
          name: 'interest_coverage_ratio', value: val, unit: 'x', formula: 'ebit / abs(interest_expenses)', inputs: [ebit, interest],
          interpretation: val < 1.5
            ? `Operating profit covers interest costs only ${val}x — elevated servicing strain.`
            : `Operating profit covers interest expense ${val}x.`,
          industryNote: 'Cyclical firms need higher interest coverage buffers than regulated utilities.',
          severity: val < 1.5 ? 'high' : val < 2.5 ? 'medium' : 'informational',
          action: val < 1.5 ? 'Assess interest-rate exposure, debt reduction, and liquidity headroom.' : 'Monitor borrowing cost trends against floating-rate exposure.',
          monitoring: 'Review interest coverage every quarter.',
        });
      }

      // Asset Utilization & Expense Ratio
      if (rev && ta) {
        const revNum = comparableNumeric(rev);
        if (Number.isFinite(revNum) && revNum < 0) {
          recordNotCalculated({
            metricName: 'asset_turnover',
            period,
            scope,
            reason: `Negative revenue (${rev.original_value ?? rev.value}) cannot be used to calculate asset turnover; verify source row.`,
            rejectedIds: [rev.input_id].filter(Boolean),
            errors: ['Negative revenue numerator is invalid for asset turnover.'],
          });
        } else {
          const val = computeSafeRatio({ name: 'asset_turnover', num: rev, numLabel: 'revenue', den: ta, denLabel: 'total_assets', multiplier: 1, requirePositiveDen: true });
          if (val !== null) pushRatio({
            name: 'asset_turnover', value: val, unit: 'x', formula: 'revenue / total_assets', inputs: [rev, ta],
            interpretation: `Each unit of total assets generates ${val}x in revenue.`,
            industryNote: 'Asset turnover is structurally lower in capital-intensive industries.',
            action: 'Check underperforming fixed assets or rising CWIP.',
            monitoring: 'Compare asset turnover trend over multiple years.',
          });
        }
      }
      if (opex && rev) {
        const val = computeSafeRatio({ name: 'operating_expense_ratio', num: opex, numLabel: 'operating_expenses', den: rev, denLabel: 'revenue', multiplier: 100, requirePositiveDen: true });
        if (val !== null) pushRatio({
          name: 'operating_expense_ratio', value: val, unit: '%', formula: 'operating_expenses / revenue * 100', inputs: [opex, rev],
          interpretation: `Operating expenses consume ${val}% of revenue.`,
          industryNote: 'Benchmark strictly against peers with similar vertical integration.',
          action: 'Analyze largest expense lines (employee, raw material, other).',
          monitoring: 'Track opex % of revenue quarterly.',
        });
      }
      if (ocf && pat) {
        const val = computeSafeRatio({ name: 'cash_conversion_ratio', num: ocf, numLabel: 'operating_cash_flow', den: pat, denLabel: 'profit_after_tax', multiplier: 1, requirePositiveDen: true });
        if (val !== null) pushRatio({
          name: 'cash_conversion_ratio', value: val, unit: 'x', formula: 'operating_cash_flow / profit_after_tax', inputs: [ocf, pat],
          interpretation: val < 0.7
            ? `Operating cash flow is only ${val}x net profit — weak cash realization.`
            : `Operating cash flow represents ${val}x net profit.`,
          industryNote: 'Temporary working-capital builds during rapid growth can lower cash conversion in a single year.',
          severity: val < 0.5 ? 'medium' : 'informational',
          action: 'Reconcile non-cash items, receivables, and inventory changes in the cash flow statement.',
          monitoring: 'Monitor rolling 3-year OCF / PAT conversion.',
        });
      }

      // Explicitly report metrics requiring sub-line items not present in source
      if (!b.quick_ratio && ca && cl) {
        recordNotCalculated({
          metricName: 'quick_ratio',
          period,
          scope,
          reason: 'Requires inventory and prepaid-expense line items to subtract from current assets; not invented.',
          missing: ['inventory', 'prepaid_expenses'],
        });
      }
      if (!fcf && ocf) {
        recordNotCalculated({
          metricName: 'free_cash_flow',
          period,
          scope,
          reason: 'Requires reported free cash flow or capital expenditures (CapEx) line item; not fabricated from OCF alone.',
          missing: ['capital_expenditures'],
        });
      }
    }

    // Period-over-period growth metrics (skip unknown scope unless explicitly allowed)
    if (periods.length >= 2 && (scope !== 'unknown' || allowUnknownScope)) {
      const prevP = periods[periods.length - 2];
      const currP = periods[periods.length - 1];
      const prevB = periodMap.get(prevP);
      const currB = periodMap.get(currP);
      for (const metricName of ['operating_revenue', 'revenue', 'ebitda', 'ebit', 'profit_after_tax', 'total_debt', 'operating_cash_flow']) {
        const pM = prevB[metricName];
        const cM = currB[metricName];
        if (!pM || !cM) continue;
        if (!unitsAreCompatible(pM, cM)) {
          recordNotCalculated({
            metricName: `${metricName}_growth`,
            period: `${prevP} → ${currP}`,
            scope,
            reason: pM.currency && cM.currency && pM.currency !== cM.currency
              ? `Incompatible currencies (${pM.currency} vs ${cM.currency}) across periods.`
              : `Incompatible or missing units (${pM.unit || 'missing'} vs ${cM.unit || 'missing'}) across periods.`,
            rejectedIds: [pM.input_id, cM.input_id].filter(Boolean),
            errors: ['Currency or unit incompatibility across periods.'],
          });
          continue;
        }
        const pv = comparableNumeric(pM);
        const cv = comparableNumeric(cM);
        if (!Number.isFinite(pv) || !Number.isFinite(cv) || pv === 0) continue;
        if (pM.has_duplicate_conflict || cM.has_duplicate_conflict) {
          recordNotCalculated({
            metricName: `${metricName}_growth`,
            period: `${prevP} → ${currP}`,
            scope,
            reason: 'Conflicting duplicate figures exist for this metric in one or both periods; excluded from growth calculations.',
            rejectedIds: [pM.input_id, cM.input_id].filter(Boolean),
            errors: ['Conflicting duplicate figures detected.'],
          });
          continue;
        }
        const swingCheck = isImplausibleMajorSwing(metricName, pv, cv);
        if (swingCheck.implausible) {
          recordNotCalculated({
            metricName: `${metricName}_growth`,
            period: `${prevP} → ${currP}`,
            scope,
            reason: swingCheck.reason,
            rejectedIds: [pM.input_id, cM.input_id].filter(Boolean),
            errors: [swingCheck.reason],
          });
          continue;
        }
        const currScale = SCALE_FACTORS[normUnitKey(cM.unit)] || 1;
        const pvScaled = round2(pv / currScale);
        const cvScaled = round2(cv / currScale);
        const pct = round2(((cv - pv) / Math.abs(pv)) * 100);
        growthMetrics.push({
          metric: metricName,
          previous_period: prevP,
          current_period: currP,
          previous_value: pvScaled,
          current_value: cvScaled,
          absolute_change: round2(cvScaled - pvScaled),
          percentage_change: pct,
          currency: cM.currency || '',
          unit: cM.unit || '',
          reporting_scope: scope,
          formula: '(current - previous) / abs(previous) * 100',
          sources: [citeObj(pM), citeObj(cM)],
        });
      }
    }
  }

  return {
    status: anomalies.length ? 'needs_review' : (ratios.length || growthMetrics.length ? 'success' : 'partial'),
    ratios,
    anomalies,
    not_calculated: notCalculated,
    growth_metrics: growthMetrics,
    missing_indicators: missingIndicators,
    explained_findings: explainedFindings,
  };
}

// ============================================================
// Risk Analysis Agent (10 categories, Universal 8-Part Explanations)
// ============================================================
export function runRiskAnalysisAgent(doc, validatedExtraction, financialAnalysis, existingRedFlags) {
  const structuredFindings = [];
  const metrics = validatedExtraction?.metrics || [];
  const ratios = financialAnalysis?.ratios || [];
  const growth = financialAnalysis?.growth_metrics || [];

  // Map existing auditor & basic quantitative findings into 8-part explanations
  for (const f of existingRedFlags?.findings || []) {
    const srcText = f.source_quotation || f.evidence || f.sources?.[0]?.evidence || '';
    const supp = f.supporting_metrics || [];
    const exp = makeExplanation({
      id: `rf_${f.code}_${structuredFindings.length}`,
      title: f.title || f.code,
      category: f.flag_type || 'filing_disclosure',
      severity: f.severity || 'medium',
      what: f.explanation || f.title,
      evidenceMetrics: supp,
      evidenceSummary: srcText ? `Source text: "${srcText.slice(0, 320)}"` : undefined,
      why: f.reason || 'Detected by deterministic auditor/quantitative screening rule.',
      whyItMatters: f.severity === 'High'
        ? 'High-severity audit or solvency signals can materially affect creditworthiness, valuation, and regulatory standing.'
        : 'Requires analyst review to assess whether the issue is recurring, boilerplate, or one-off.',
      recommendedAction: 'Review the cited source page and Notes to Financial Statements before relying on headline figures.',
      monitoring: 'Re-check on every subsequent quarterly and annual filing.',
      limitations: 'Automated text/rule screen cannot substitute for full audit or legal review.',
      confidence: typeof f.confidence === 'number' ? (f.confidence > 1 ? f.confidence / 100 : f.confidence) : (supp.length ? 0.9 : 0.75),
      validationStatus: f.review_status || (f.severity === 'High' ? 'validated' : 'NEEDS_REVIEW'),
      period: supp[0]?.period || null,
      scope: f.reporting_scope || supp[0]?.reporting_scope || 'unknown',
      hypotheses: ['Underlying issue may be temporary, contextual, or structural; verify management commentary in MD&A.'],
    });
    if (f.context_classification) exp.context_classification = f.context_classification;
    if (f.source_quotation) exp.source_quotation = f.source_quotation;
    if (f.reporting_entity) exp.reporting_entity = f.reporting_entity;
    if (f.page !== undefined) exp.page = f.page;
    if (f.review_status) exp.review_status = f.review_status;
    structuredFindings.push(exp);
  }

  // Growth & cross-metric risks
  const revGrowth = growth.find((g) => g.metric === 'revenue' || g.metric === 'operating_revenue');
  const debtGrowth = growth.find((g) => g.metric === 'total_debt');
  const patGrowth = growth.find((g) => g.metric === 'profit_after_tax');

  if (debtGrowth && debtGrowth.percentage_change > 15 && (!revGrowth || debtGrowth.percentage_change > revGrowth.percentage_change + 10)) {
    structuredFindings.push(
      makeExplanation({
        id: `rf_debt_growth_${debtGrowth.current_period}`,
        title: 'Debt Growing Faster Than Revenue',
        category: 'increasing_debt',
        severity: debtGrowth.percentage_change > 35 ? 'high' : 'medium',
        what: `Total debt rose ${debtGrowth.percentage_change}% (${debtGrowth.previous_period} → ${debtGrowth.current_period}), outpacing revenue growth (${revGrowth ? `${revGrowth.percentage_change}%` : 'not available'}).`,
        evidenceMetrics: [...(debtGrowth.sources || []), ...(revGrowth?.sources || [])],
        why: 'Borrowings expanded materially faster than top-line business scale.',
        whyItMatters: 'Rising leverage elevates fixed interest burdens and refinancing sensitivity if earnings soften.',
        recommendedAction: 'Review Notes on borrowings to determine whether new debt funded productive CapEx or working-capital shortfalls.',
        monitoring: 'Monitor Debt-to-Equity, Net Debt/EBITDA, and maturity ladder quarterly.',
        limitations: 'Project debt drawn ahead of revenue ramp-up may temporarily elevate leverage.',
        confidence: 0.9,
        period: debtGrowth.current_period,
        scope: debtGrowth.reporting_scope,
        hypotheses: ['Debt-funded capacity expansion', 'Refinancing or acquisition financing', 'Working capital deficit financing'],
      })
    );
  }

  if (patGrowth && patGrowth.percentage_change < -15) {
    structuredFindings.push(
      makeExplanation({
        id: `rf_profit_deterioration_${patGrowth.current_period}`,
        title: 'Profitability Deterioration',
        category: 'profitability_deterioration',
        severity: patGrowth.percentage_change < -35 ? 'high' : 'medium',
        what: `Profit after tax fell ${Math.abs(patGrowth.percentage_change)}% from ${patGrowth.previous_value} to ${patGrowth.current_value} ${patGrowth.unit} (${patGrowth.previous_period} → ${patGrowth.current_period}).`,
        evidenceMetrics: patGrowth.sources || [],
        why: 'Check gross margin, operating expenses, finance costs, and exceptional items to isolate the exact driver.',
        whyItMatters: 'Sustained profit decline reduces internal cash generation and return on equity.',
        recommendedAction: 'Decompose the P&L bridge between prior and current period.',
        monitoring: 'Track quarterly EBIT margin and net profit recovery.',
        limitations: 'One-time tax or restructuring items can distort single-year PAT changes.',
        confidence: 0.92,
        period: patGrowth.current_period,
        scope: patGrowth.reporting_scope,
        hypotheses: ['Input cost inflation', 'Higher finance costs or depreciation', 'One-off exceptional charges'],
      })
    );
  }

  // Margin compression check across periods (skip anomalous/NEEDS_REVIEW ratios!)
  const opMargins = ratios.filter((r) => r.name === 'operating_margin' && r.calculation_status !== 'NEEDS_REVIEW').sort((a, b) => periodSortKey(a.period) - periodSortKey(b.period));
  if (opMargins.length >= 2) {
    const prev = opMargins[opMargins.length - 2];
    const curr = opMargins[opMargins.length - 1];
    if (prev.reporting_scope === curr.reporting_scope && curr.value - prev.value < -1.5) {
      structuredFindings.push(
        makeExplanation({
          id: `rf_margin_compression_${curr.period}`,
          title: 'Operating Margin Compression',
          category: 'margin_compression',
          severity: curr.value - prev.value < -5 ? 'high' : 'medium',
          what: `Operating margin compressed by ${round2(prev.value - curr.value)} percentage points (${prev.value}% → ${curr.value}%).`,
          evidenceMetrics: [],
          evidenceSummary: `${prev.period}: ${prev.value}% (${prev.formula}) vs ${curr.period}: ${curr.value}% (${curr.formula})`,
          why: 'Operating costs grew faster than revenue, or pricing power weakened.',
          whyItMatters: 'Margin compression reduces operating leverage and buffer against interest/tax expenses.',
          recommendedAction: 'Compare cost-of-goods, employee expenses, and other operating expenses as % of revenue.',
          monitoring: 'Track operating margin bps variance every quarter.',
          limitations: 'Mix shifts toward lower-margin growth segments may explain part of the change.',
          confidence: 0.88,
          formula: 'current_operating_margin - previous_operating_margin',
          calculatedValue: `${round2(curr.value - prev.value)} pp`,
          period: curr.period,
          scope: curr.reporting_scope,
          hypotheses: ['Higher raw material or wage inflation', 'Competitive pricing pressure'],
        })
      );
    }
  }

  // Working capital deficit & cash conversion check (skip NEEDS_REVIEW anomalous ratios)
  for (const r of ratios) {
    if (r.name === 'cash_conversion_ratio' && r.calculation_status !== 'NEEDS_REVIEW' && r.value < 0.7) {
      structuredFindings.push(
        makeExplanation({
          id: `rf_cash_conv_${r.period}_${r.reporting_scope}`,
          title: 'Weak Earnings-to-Cash Conversion',
          category: 'cash_flow_weakness',
          severity: r.value < 0.4 ? 'high' : 'medium',
          what: `Operating cash flow covered only ${r.value}x reported profit after tax in ${r.period} (${r.reporting_scope}).`,
          evidenceMetrics: [],
          evidenceSummary: `${r.formula} = ${r.value}x (${r.period})`,
          why: 'Accounting profit is not converting proportionally into cash inflows.',
          whyItMatters: 'Persistent divergence between profit and cash flow can signal aggressive revenue recognition or working-capital buildup.',
          recommendedAction: 'Inspect accounts receivable days (DSO), inventory days, and unbilled revenue in Notes.',
          monitoring: 'Track OCF / PAT ratio and receivable aging every quarter.',
          limitations: 'Rapid year-end sales expansion can temporarily defer cash collection.',
          confidence: 0.87,
          formula: r.formula,
          calculatedValue: `${r.value}x`,
          period: r.period,
          scope: r.reporting_scope,
          hypotheses: ['Working capital absorption in receivables/inventory', 'Large non-cash income items'],
        })
      );
    }
  }

  // Unusual YoY swings > 40%
  for (const g of growth) {
    if (Math.abs(g.percentage_change) > 40) {
      structuredFindings.push(
        makeExplanation({
          id: `rf_swing_${g.metric}_${g.current_period}`,
          title: `Unusual Movement in ${g.metric.replace(/_/g, ' ')}`,
          category: 'unusual_movement',
          severity: 'medium',
          what: `${g.metric.replace(/_/g, ' ')} moved ${g.percentage_change > 0 ? '+' : ''}${g.percentage_change}% (${g.previous_period} → ${g.current_period}).`,
          evidenceMetrics: g.sources || [],
          why: 'Change exceeds the 40% YoY review threshold.',
          whyItMatters: 'Large single-period swings may reflect M&A, exceptional items, accounting changes, or extraction errors.',
          recommendedAction: 'Verify both figures directly against the cited source pages and footnote disclosures.',
          monitoring: 'Normalize figures excluding non-recurring items in future comparisons.',
          limitations: 'Low prior-year base values amplify percentage swings.',
          confidence: 0.86,
          period: g.current_period,
          scope: g.reporting_scope,
          hypotheses: ['One-time gain/loss or acquisition', 'Base effect from unusually low prior period'],
        })
      );
    }
  }

  // Revenue concentration textual check (per-page/sheet with negation & diversification awareness)
  const concSections = [];
  for (const p of doc.pages || []) {
    concSections.push({ page: p.page, sheet: null, scope: p.reporting_scope || doc.document_metadata?.reporting_scope || 'unknown', text: String(p.text || '') });
  }
  for (const sh of doc.sheets || []) {
    concSections.push({ page: null, sheet: sh.sheet_name, scope: sh.reporting_scope || doc.document_metadata?.reporting_scope || 'unknown', text: (sh.rows || []).map((r) => r.join(' | ')).join('\n') });
  }
  if (!concSections.length && doc.content) {
    concSections.push({ page: null, sheet: null, scope: doc.document_metadata?.reporting_scope || 'unknown', text: String(doc.content || '') });
  }

  const concPattern = /\b(?:single customer|top \d+ customers?|customer concentration|revenue concentration|more than \d+% of (?:total )?revenue)\b/gi;
  const concNegationRe = /\b(?:no\s+(?:single|one)\s+customer|none\s+of\s+(?:the\s+|our\s+)?customers?|no\s+(?:significant|material)\s+(?:customer|revenue)\s+concentration|(?:is|are|remains?)\s+(?:well[- ]?)?diversified|not\s+concentrated|does\s+not\s+(?:exceed|represent|account\s+for|contribute)|do\s+not\s+(?:exceed|represent|account\s+for|contribute)|less\s+than\s+\d+%)\b/i;

  let concFindingAdded = false;
  for (const sec of concSections) {
    if (concFindingAdded) break;
    const flatText = sec.text.replace(/\s+/g, ' ');
    concPattern.lastIndex = 0;
    let m;
    while ((m = concPattern.exec(flatText)) !== null) {
      const start = Math.max(0, flatText.lastIndexOf('.', m.index) + 1);
      const nextDot = flatText.indexOf('.', m.index + m[0].length);
      const end = nextDot === -1 ? Math.min(flatText.length, m.index + m[0].length + 180) : nextDot + 1;
      const sentence = flatText.slice(Math.max(0, start), Math.min(flatText.length, end)).trim();
      if (concNegationRe.test(sentence)) continue;

      const hasPct = /\b\d+(?:\.\d+)?%/.test(sentence);
      const hasLoc = sec.page !== null || Boolean(sec.sheet);
      const exp = makeExplanation({
        id: 'rf_revenue_concentration',
        title: 'Revenue Concentration Disclosure Detected',
        category: 'revenue_concentration',
        severity: hasPct ? 'medium' : 'low',
        what: 'Filing contains an affirmative reference to customer or revenue concentration.',
        evidenceSummary: `Matched disclosure: "${sentence.slice(0, 320)}"`,
        why: 'Textual scan detected affirmative concentration language (diversification/negated statements excluded).',
        whyItMatters: 'Heavy reliance on a few customers increases earnings volatility upon contract loss or renegotiation.',
        recommendedAction: 'Review segment/customer concentration footnotes for exact % exposure and contract durations.',
        monitoring: 'Track top-customer revenue share annually.',
        limitations: hasLoc
          ? 'Verify full footnote table for contract terms and multi-year trend.'
          : 'Exact page confirmation should be checked in the Notes to Accounts.',
        confidence: hasPct && hasLoc ? 0.88 : hasLoc ? 0.78 : 0.68,
        validationStatus: hasPct && hasLoc ? 'VERIFIED' : 'NEEDS_REVIEW',
        scope: sec.scope,
        hypotheses: ['Customer diversification efforts may be underway; verify MD&A.'],
      });
      if (sec.page !== null) exp.page = sec.page;
      if (sec.sheet) exp.sheet = sec.sheet;
      exp.source_quotation = sentence.slice(0, 320);
      structuredFindings.push(exp);
      concFindingAdded = true;
      break;
    }
  }

  // Conflicting disclosures from validation review items
  const conflicts = (validatedExtraction?.review_metrics || []).filter((r) => String(r.reason || '').toLowerCase().includes('conflict'));
  for (const c of conflicts.slice(0, 5)) {
    structuredFindings.push(
      makeExplanation({
        id: `rf_conflict_${c.name}_${structuredFindings.length}`,
        title: `Conflicting Disclosure: ${c.name.replace(/_/g, ' ')}`,
        category: 'conflicting_disclosure',
        severity: 'high',
        what: c.reason || `Multiple distinct values reported for ${c.name} in ${c.period}.`,
        evidenceMetrics: [c],
        why: 'Extraction detected different figures under the same metric, period, and scope.',
        whyItMatters: 'Restatements, reclassifications, or standalone/consolidated mixing invalidate ratio comparisons.',
        recommendedAction: 'Confirm the authoritative figure on the audited statement page before finalizing analysis.',
        monitoring: 'Flag metric for manual analyst sign-off.',
        limitations: 'Automated parser cannot always distinguish restated vs originally reported columns.',
        confidence: 0.78,
        validationStatus: 'review_required',
        period: c.period,
        scope: c.reporting_scope,
      })
    );
  }

  // Plausibility anomalies from ratio/calculation screening belong to Extraction / Data Issues
  for (const a of (financialAnalysis?.anomalies || []).slice(0, 5)) {
    structuredFindings.push(
      makeExplanation({
        id: `rf_anomaly_${a.name}_${structuredFindings.length}`,
        title: `Data Quality Anomaly: ${String(a.name || 'metric').replace(/_/g, ' ')}`,
        category: 'data_conflict',
        severity: 'medium',
        what: `Computed ${String(a.name || 'ratio').replace(/_/g, ' ')} (${a.value ?? 'N/A'}) fell outside plausible bounds and requires source verification.`,
        evidenceSummary: Array.isArray(a.anomaly_reasons) && a.anomaly_reasons.length ? a.anomaly_reasons.join('; ') : 'Extreme magnitude anomaly detected.',
        why: 'Automated plausibility guard flagged an extreme value consistent with unit mismatch, footnote contamination, or wrong line-item mapping.',
        whyItMatters: 'Unverified anomalies must not be interpreted as real financial risk or used in headline KPIs.',
        recommendedAction: 'Check the numerator and denominator source pages, units, and reporting scope before using this figure.',
        monitoring: 'Excluded from normal financial displays until resolved.',
        limitations: 'Requires manual source confirmation against audited statements.',
        confidence: 0.7,
        validationStatus: 'unverified',
        period: a.period || null,
        scope: a.reporting_scope || 'unknown',
      })
    );
  }

  // Distinguish confirmed financial risks vs ambiguous disclosures vs extraction/data issues
  const classifyFinding = (f) => {
    const cat = String(f.category || '').toLowerCase();
    const valSt = String(f.validation_status || '').toLowerCase();
    const ctx = String(f.context_classification || '').toUpperCase();
    const revSt = String(f.review_status || '').toUpperCase();
    if (cat === 'conflicting_disclosure' || cat === 'data_conflict' || valSt === 'unverified') {
      return { classification: 'EXTRACTION_DATA_ISSUE', label: 'Extraction / Data Issue' };
    }
    if (
      cat === 'revenue_concentration' ||
      valSt === 'review_required' ||
      valSt === 'needs_review' ||
      revSt === 'NEEDS_REVIEW' ||
      ctx === 'AMBIGUOUS_DISCLOSURE' ||
      ctx === 'AMBIGUOUS_REFERENCE' ||
      ctx === 'RISK_DISCUSSION'
    ) {
      return { classification: 'AMBIGUOUS_DISCLOSURE', label: 'Ambiguous Disclosure' };
    }
    return { classification: 'CONFIRMED_RISK', label: 'Confirmed Financial Risk' };
  };
  const enrichedFindings = structuredFindings.map((f) => {
    const cls = classifyFinding(f);
    return {
      ...f,
      finding_classification: cls.classification,
      finding_classification_label: cls.label,
    };
  });

  return {
    status: 'success',
    findings_8part: enrichedFindings,
    classification_counts: enrichedFindings.reduce((acc, f) => {
      acc[f.finding_classification] = (acc[f.finding_classification] || 0) + 1;
      return acc;
    }, {}),
    category_counts: enrichedFindings.reduce((acc, f) => {
      acc[f.category] = (acc[f.category] || 0) + 1;
      return acc;
    }, {}),
    severity_counts: enrichedFindings.reduce((acc, f) => {
      acc[f.severity] = (acc[f.severity] || 0) + 1;
      return acc;
    }, {}),
  };
}

// ============================================================
// Evidence Verification & Cross-Agent Disagreement Detection
// ============================================================
function stableItemId(prefix, item, idx) {
  const parts = [
    prefix,
    item?.name || item?.metric || 'item',
    item?.period || '',
    item?.reporting_scope || '',
    item?.page ?? item?.sheet ?? '',
    idx,
  ];
  return parts.join('_').replace(/[^a-z0-9_]/gi, '_').toLowerCase();
}

function classifyReviewIssue(item) {
  const reason = String(item?.reason || item?.error || item?.issue || '').toLowerCase();
  if (reason.includes('conflict') || reason.includes('mismatch') || reason.includes('multiple distinct') || reason.includes('differ')) {
    return 'conflicting_value';
  }
  return 'unverified_token';
}

function formatAffectedFromReviewItem(item, idx, fallbackSource = '') {
  const issueType = classifyReviewIssue(item);
  const originalVal = item?.original_value ?? item?.value ?? item?.raw_value ?? null;
  return {
    item_id: stableItemId(issueType === 'conflicting_value' ? 'conf' : 'unv', item, idx),
    metric: item?.name || item?.metric || 'unlabeled_item',
    original_value: originalVal,
    currency: item?.currency || '',
    unit: item?.unit || '',
    period: item?.period || 'Unspecified',
    reporting_scope: item?.reporting_scope || 'unknown',
    source: item?.source || fallbackSource || 'Uploaded document',
    page: item?.page ?? null,
    sheet: item?.sheet ?? null,
    evidence: item?.source_text || item?.evidence || item?.raw_token || item?.reason || '',
    issue_type: issueType,
    issue_label: issueType === 'conflicting_value' ? 'Conflicting value' : 'Unverified token',
    reason: item?.reason || (issueType === 'conflicting_value'
      ? 'Multiple distinct values detected for the same metric, period, and scope.'
      : 'Raw value token could not be automatically verified against source formatting.'),
    competing_values: Array.isArray(item?.competing_values) ? item.competing_values : null,
    status: 'open',
  };
}

function findCompetingValues(reviewItem, validatedMetrics) {
  if (!reviewItem?.name) return null;
  const matches = (validatedMetrics || []).filter(
    (m) =>
      m.name === reviewItem.name &&
      String(m.period || '') === String(reviewItem.period || '') &&
      String(m.reporting_scope || 'unknown') === String(reviewItem.reporting_scope || 'unknown')
  );
  const distinct = new Map();
  for (const m of matches) {
    const k = String(m.original_value ?? m.value);
    if (!distinct.has(k)) {
      distinct.set(k, {
        value: m.original_value ?? m.value,
        currency: m.currency || '',
        unit: m.unit || '',
        page: m.page ?? null,
        sheet: m.sheet ?? null,
      });
    }
  }
  const revVal = String(reviewItem.original_value ?? reviewItem.value ?? '');
  if (revVal && !distinct.has(revVal)) {
    distinct.set(revVal, {
      value: reviewItem.original_value ?? reviewItem.value,
      currency: reviewItem.currency || '',
      unit: reviewItem.unit || '',
      page: reviewItem.page ?? null,
      sheet: reviewItem.sheet ?? null,
    });
  }
  return distinct.size > 1 ? [...distinct.values()] : null;
}

export function applyAnalystReviewsToDisagreements(disagreements, analystReviews = []) {
  const reviews = Array.isArray(analystReviews) ? analystReviews : [];
  // Latest review per (disagreement_id, item_id || '__GROUP__')
  const latestMap = new Map();
  for (const r of reviews) {
    const key = `${r.disagreement_id}|${r.item_id || '__GROUP__'}`;
    latestMap.set(key, r);
  }
  return (disagreements || []).map((d) => {
    const groupReview = latestMap.get(`${d.id}|__GROUP__`) || null;
    const affectedItems = (d.affected_items || []).map((item) => {
      const itemRev = latestMap.get(`${d.id}|${item.item_id}`) || null;
      const effRev = itemRev || groupReview;
      return {
        ...item,
        status: effRev?.status === 'reviewed' ? 'reviewed' : 'open',
        review_note: effRev?.note || '',
        reviewed_by: effRev?.reviewed_by || null,
        reviewed_at: effRev?.reviewed_at || null,
        review_history: reviews.filter(
          (r) => r.disagreement_id === d.id && (r.item_id === item.item_id || (!r.item_id && itemRev === null))
        ),
      };
    });
    const reviewedCount = affectedItems.filter((i) => i.status === 'reviewed').length;
    let groupStatus = 'open';
    if (groupReview?.status === 'reviewed' && (!affectedItems.length || reviewedCount === affectedItems.length)) {
      groupStatus = 'reviewed';
    } else if (affectedItems.length && reviewedCount === affectedItems.length) {
      groupStatus = 'reviewed';
    } else if (reviewedCount > 0) {
      groupStatus = 'partially_reviewed';
    }
    return {
      ...d,
      status: groupStatus,
      reviewed_count: reviewedCount,
      open_count: affectedItems.length - reviewedCount,
      group_review: groupReview,
      affected_items: affectedItems,
      audit_history: reviews.filter((r) => r.disagreement_id === d.id),
    };
  });
}

export function runEvidenceVerificationAgent({ extraction, validation, financialAnalysis, riskAnalysis, docFilename = '' }) {
  const disagreements = [];
  const metrics = validation?.validated_metrics || [];
  const reviewItems = validation?.review_required_metrics || extraction?.review_metrics || [];

  // 1. Validation conflicts vs unverified raw tokens (explicitly separated)
  if (reviewItems.length > 0) {
    const affected = reviewItems.slice(0, 120).map((item, idx) => {
      const formatted = formatAffectedFromReviewItem(item, idx, docFilename);
      const competing = findCompetingValues(item, metrics);
      if (competing) {
        formatted.issue_type = 'conflicting_value';
        formatted.issue_label = 'Conflicting value';
        formatted.competing_values = competing;
      }
      return formatted;
    });
    const conflictCount = affected.filter((a) => a.issue_type === 'conflicting_value').length;
    const unverifiedCount = affected.filter((a) => a.issue_type === 'unverified_token').length;
    const causeParts = [];
    if (conflictCount) causeParts.push(`${conflictCount} actual conflicting value(s) where the same metric/period/scope carried multiple figures`);
    if (unverifiedCount) causeParts.push(`${unverifiedCount} unverified raw token(s) where source formatting prevented automatic confirmation`);

    disagreements.push({
      id: 'disagree_validation_conflict',
      title: 'Conflicting or Unverified Extracted Values',
      agents: ['extraction_agent', 'validation_agent'],
      severity: conflictCount > 0 ? 'high' : 'medium',
      status: 'open',
      cause: causeParts.join(' and ') + (reviewItems.length > affected.length ? ` (showing first ${affected.length} of ${reviewItems.length}).` : '.'),
      summary: `${reviewItems.length} extracted item(s) flagged: ${conflictCount} conflicting value(s) and ${unverifiedCount} unverified token(s).`,
      action_required: conflictCount > 0
        ? 'Compare each conflicting value against the audited source page/sheet and mark reviewed after confirmation.'
        : 'Confirm unverified raw tokens against their cited evidence snippet; original extracted values remain preserved.',
      scope_note: 'Check whether flagged items belong to consolidated (parent + subsidiaries) vs standalone (parent only) tables before resolving.',
      breakdown: {
        total: reviewItems.length,
        conflicting_values: conflictCount,
        unverified_tokens: unverifiedCount,
        truncated: reviewItems.length > affected.length,
      },
      affected_items: affected,
    });
  }

  // 2. Profitability vs Cash Flow disagreement
  const weakCash = (riskAnalysis?.findings_8part || []).find((f) => f.category === 'cash_flow_weakness');
  const posProfit = (financialAnalysis?.growth_metrics || []).find((g) => g.metric === 'profit_after_tax' && g.percentage_change > 5);
  if (weakCash && posProfit) {
    const affected = (posProfit.sources || []).slice(0, 4).map((s, idx) => ({
      item_id: stableItemId('div_pat_ocf', s, idx),
      metric: s.name || 'profit_after_tax',
      original_value: s.original_value ?? s.value,
      currency: s.currency || '',
      unit: s.unit || '',
      period: s.period || posProfit.current_period,
      reporting_scope: s.reporting_scope || posProfit.reporting_scope,
      source: s.source || docFilename || 'Uploaded document',
      page: s.page ?? null,
      sheet: s.sheet ?? null,
      evidence: s.source_text || weakCash.framework?.evidence || '',
      issue_type: 'metric_divergence',
      issue_label: 'Metric divergence',
      reason: `Headline PAT grew +${posProfit.percentage_change}%, while cash conversion weakened (${weakCash.framework?.what || ''}).`,
      competing_values: null,
      status: 'open',
    }));
    disagreements.push({
      id: 'disagree_profit_vs_cash',
      title: 'Net Profit vs Operating Cash Flow Divergence',
      agents: ['financial_analysis_agent', 'risk_analysis_agent'],
      severity: 'medium',
      status: 'open',
      cause: 'Reported net profit increased while operating cash flow covered a lower share of earnings.',
      summary: `Headline PAT grew +${posProfit.percentage_change}%, but cash conversion weakened (${weakCash.framework?.what || ''}).`,
      action_required: 'Reconcile profit growth against receivables, inventory, and non-cash items in the cash flow statement.',
      scope_note: 'Ensure PAT and operating cash flow come from the same reporting scope and period.',
      breakdown: { total: affected.length, conflicting_values: 0, unverified_tokens: 0, metric_divergence: affected.length },
      affected_items: affected,
    });
  }

  // 3. Mixed scopes present in same document
  const scopes = [...new Set(metrics.map((m) => m.reporting_scope).filter((s) => s && s !== 'unknown'))];
  if (scopes.length > 1) {
    const scopeSamples = scopes.map((sc, idx) => {
      const sample = metrics.find((m) => m.reporting_scope === sc);
      return {
        item_id: stableItemId('scope', { name: sample?.name || 'scope', period: sample?.period, reporting_scope: sc, page: sample?.page }, idx),
        metric: sample ? `${sample.name} (${sc} basis)` : `${sc} statements`,
        original_value: sample ? (sample.original_value ?? sample.value) : `${metrics.filter((m) => m.reporting_scope === sc).length} metrics`,
        currency: sample?.currency || '',
        unit: sample?.unit || '',
        period: sample?.period || 'Multiple periods',
        reporting_scope: sc,
        source: sample?.source || docFilename || 'Uploaded document',
        page: sample?.page ?? null,
        sheet: sample?.sheet ?? null,
        evidence: `${metrics.filter((m) => m.reporting_scope === sc).length} extracted metric(s) labeled as ${sc}.`,
        issue_type: 'scope_coexistence',
        issue_label: sc === 'consolidated' ? 'Consolidated scope' : 'Standalone scope',
        reason: sc === 'consolidated'
          ? 'Consolidated statements aggregate the parent company and all subsidiaries.'
          : 'Standalone statements cover only the parent entity without subsidiaries.',
        competing_values: null,
        status: 'open',
      };
    });
    disagreements.push({
      id: 'disagree_mixed_scopes',
      title: 'Consolidated and Standalone Basis Separation',
      agents: ['document_intelligence', 'comparison_agent'],
      severity: 'informational',
      status: 'open',
      cause: `Both ${scopes.join(' and ')} financial statements were detected inside the same uploaded filing.`,
      summary: `Both ${scopes.join(' and ')} figures are present. Ratios and comparisons are strictly partitioned by scope to prevent cross-basis distortion.`,
      action_required: 'Always select a single scope (consolidated or standalone) when reviewing YoY or peer comparisons.',
      scope_note: 'Consolidated statements include the parent entity plus all subsidiaries; standalone statements report the parent entity only. Mixing both in one comparison produces invalid growth rates or peer rankings.',
      breakdown: { total: scopeSamples.length, conflicting_values: 0, unverified_tokens: 0, scope_coexistence: scopeSamples.length },
      affected_items: scopeSamples,
    });
  }

  const totalFacts = metrics.length;
  const verifiedFacts = metrics.filter((m) => m.validation_status === 'validated').length;
  const citationCoverage = totalFacts
    ? Math.round((metrics.filter((m) => m.source_text && (m.page !== null || m.sheet !== null)).length / totalFacts) * 100)
    : 0;

  return {
    status: disagreements.some((d) => d.severity === 'high' && d.status !== 'reviewed') ? 'review_required' : 'verified',
    total_facts_checked: totalFacts,
    verified_facts: verifiedFacts,
    citation_coverage_percent: citationCoverage,
    disagreements,
  };
}

// Re-hydrates detailed affected_items and overlays analyst reviews for both new and previously stored executions
export function enrichEvidenceVerification(execution) {
  if (!execution) return null;
  const existing = execution.evidence_verification || null;
  const hasRichItems = existing?.disagreements?.every((d) => Array.isArray(d.affected_items));
  let base = existing;
  if (!existing || !hasRichItems) {
    base = runEvidenceVerificationAgent({
      extraction: execution.extraction || {},
      validation: {
        validated_metrics: execution.validated_extraction?.metrics || execution.validation?.validated_metrics || [],
        review_required_metrics: execution.validation?.review_required_metrics || execution.extraction?.review_metrics || [],
      },
      financialAnalysis: execution.financial_analysis || {},
      riskAnalysis: execution.risk_analysis || execution.red_flags || {},
      docFilename: execution.filename || '',
    });
  }
  const overlaid = applyAnalystReviewsToDisagreements(base.disagreements || [], execution.analyst_reviews || []);
  const openHigh = overlaid.some((d) => d.severity === 'high' && d.status !== 'reviewed');
  return {
    ...base,
    status: openHigh ? 'review_required' : (overlaid.some((d) => d.status === 'reviewed') ? 'reviewed' : base.status),
    disagreements: overlaid,
  };
}

// ============================================================
// Final Explanation Synthesis Agent (Strict Zero-Fabrication)
// ============================================================
export function runSynthesisAgent({ doc, validatedExtraction, financialAnalysis, riskAnalysis, verification, ragMeta, redFlagStatus = null }) {
  const allMetrics = validatedExtraction?.metrics || [];
  const verifiedMetrics = filterVerifiedMetrics(allMetrics);
  const ratios = (financialAnalysis?.ratios || []).filter((r) => r.calculation_status !== 'NEEDS_REVIEW' && !r.anomaly_detected);
  const growth = financialAnalysis?.growth_metrics || [];
  const risks = riskAnalysis?.findings_8part || [];
  const confirmedRisks = risks.filter((r) => r.finding_classification !== 'EXTRACTION_DATA_ISSUE');
  const highRisks = confirmedRisks.filter((r) => r.severity === 'high' || r.severity === 'critical');

  const headline = verifiedMetrics.length
    ? `Financial summary for ${doc.filename}: ${verifiedMetrics.length} verified financial metric(s), ${ratios.length} validated ratio(s), and ${confirmedRisks.length} risk finding(s) (${highRisks.length} high-severity).`
    : allMetrics.length
      ? `Verified financial data is currently unavailable for ${doc.filename}; ${allMetrics.length} extracted item(s) require verification before headline display.`
      : `Processed ${doc.filename}, but verified structured financial metrics are currently unavailable. Check document readability and formatting.`;

  const keyHighlights = [];
  const revG = growth.find((g) => g.metric === 'operating_revenue' || g.metric === 'revenue');
  if (revG) keyHighlights.push(`Revenue changed ${revG.percentage_change >= 0 ? '+' : ''}${revG.percentage_change}% (${revG.previous_period} → ${revG.current_period}, ${revG.reporting_scope}).`);
  const patG = growth.find((g) => g.metric === 'profit_after_tax');
  if (patG) keyHighlights.push(`Profit after tax changed ${patG.percentage_change >= 0 ? '+' : ''}${patG.percentage_change}% (${patG.previous_period} → ${patG.current_period}, ${patG.reporting_scope}).`);
  const preferredScope = ratios.some((r) => r.reporting_scope === 'consolidated') ? 'consolidated' : null;
  const pickLatestRatio = (ratioName) => {
    const candidates = ratios.filter((r) => r.name === ratioName && (!preferredScope || r.reporting_scope === preferredScope));
    const list = candidates.length ? candidates : ratios.filter((r) => r.name === ratioName);
    return list.slice().sort((a, b) => periodSortKey(b.period) - periodSortKey(a.period))[0] || null;
  };
  const roe = pickLatestRatio('return_on_equity');
  if (roe) keyHighlights.push(`ROE stands at ${roe.value}% (${roe.period}, ${roe.reporting_scope}).`);
  const de = pickLatestRatio('debt_to_equity_ratio');
  if (de) keyHighlights.push(`Debt-to-Equity stands at ${de.value}x (${de.period}, ${de.reporting_scope}).`);

  const excludedCount = Math.max(0, allMetrics.length - verifiedMetrics.length);
  const topActions = [...new Set([
    ...confirmedRisks.filter((r) => r.severity === 'high').map((r) => r.framework.recommended_action),
    ...(verification?.disagreements || []).map((d) => d.action_required),
    ...(verifiedMetrics.length ? ['Confirm all key figures and footnotes directly on the cited source pages before external decision-making.'] : ['Upload machine-readable XLSX/CSV or OCR-processed PDF statements for complete extraction.']),
  ])].slice(0, 5);

  const limitations = [
    ...(doc.warnings || []),
    ...(excludedCount ? [`${excludedCount} unverified, ambiguous, or incomplete metric record(s) excluded from headline displays.`] : []),
    ...(ragMeta?.vector_status !== 'embedded'
      ? ['Dense vector embeddings unavailable in current environment (operating in keyword search mode).']
      : []),
    ...(financialAnalysis?.anomalies || []).length
      ? [`${financialAnalysis.anomalies.length} ratio calculation(s) were withheld for verification due to plausibility/scale checks.`]
      : [],
    ...(financialAnalysis?.not_calculated || []).length
      ? [`${financialAnalysis.not_calculated.length} indicator(s) could not be calculated safely due to missing, unknown-scope, conflicting, or incompatible inputs.`]
      : [],
    'Deterministic analysis is an evidence-first research aid, not investment advice or an audit opinion.',
  ];

  const sourceReferences = verifiedMetrics.slice(0, 200).map((m) => {
    const ev = buildEvidenceObject(m, doc.filename || '', m.document_id || '');
    return {
      metric: m.name,
      value: m.value,
      period: m.period || '',
      scope: m.reporting_scope || 'unknown',
      verification_status: resolveVerificationStatus(m),
      evidence: ev,
      citation: formatEvidenceRef(ev),
    };
  });

  const resolvedRiskStatus = String(redFlagStatus || (riskAnalysis ? 'completed' : 'unavailable')).toLowerCase();
  const riskIncomplete = ['failed', 'blocked', 'unavailable', 'not_run', 'skipped'].includes(resolvedRiskStatus) || !riskAnalysis;
  const riskNeedsReview = ['partial', 'needs_review'].includes(resolvedRiskStatus);

  return {
    headline,
    key_highlights: keyHighlights,
    risk_summary: highRisks.length
      ? `${highRisks.length} high-severity financial risk finding(s) require immediate review.`
      : confirmedRisks.length
        ? `${confirmedRisks.length} finding(s) flagged for review; no high-severity financial risk alerts triggered.`
        : riskIncomplete
          ? 'Risk analysis did not complete; risk status unavailable.'
          : riskNeedsReview
            ? 'Risk analysis completed partially and requires review; no confirmed high-severity alerts.'
            : 'No high-severity financial risk alerts triggered.',
    recommended_actions: topActions,
    source_references: sourceReferences,
    disagreement_count: (verification?.disagreements || []).length,
    citation_coverage_percent: verification?.citation_coverage_percent ?? 0,
    verified_metrics_count: verifiedMetrics.length,
    excluded_metrics_count: excludedCount,
    limitations,
  };
}
