// Financial-document RAG & Evidence Lineage helpers:
// 1. Exact numerical tokenization & matching
// 2. Canonical evidence objects (document, document_id, page, sheet, table, table_id, row, column, original_value)
// 3. Structured financial record builder matching the canonical audit schema
// 4. Context reconstruction so no isolated figure is ever passed without full supporting evidence
// 5. Claim-grounding audit to detect unsupported numeric claims in generated answers

const PERIOD_TOKEN_RE = /\b(?:FY\s*'?\s*(?:20)?\d{2}(?:\s*[-–/]\s*(?:20)?\d{2})?|Q[1-4]\s*(?:FY\s*)?20\d{2}|20\d{2}\s*[-–]\s*(?:20)?\d{2})\b/gi;
const NUM_TOKEN_RE = /\(?[₹$€£]?\s*\d{1,3}(?:,\d{2,3})+(?:\.\d+)?\)?|\(?[₹$€£]?\s*\d+(?:\.\d+)?\)?/g;
const CURRENCY_UNIT_RE = /\b(?:INR|USD|EUR|GBP|Rs\.?|crores?|cr\.?|lakhs?|lacs?|millions?|mn\.?|billions?|bn\.?|thousands?)\b/gi;

export function canonicalizeNumberToken(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const isParenNeg = s.startsWith('(') && s.endsWith(')');
  const stripped = s.replace(/[(),₹$€£\s]/g, '');
  if (!stripped || !/^\d+(?:\.\d+)?$/.test(stripped)) return null;
  const n = Number(stripped);
  if (!Number.isFinite(n)) return null;
  const signed = isParenNeg ? -n : n;
  return Number.isInteger(signed) ? String(signed) : String(Number(signed.toFixed(4)));
}

export function extractNumericTokens(text) {
  // Remove explicit reporting-period tokens first so e.g. "FY2025" isn't counted as monetary value 2025
  const source = String(text || '').replace(PERIOD_TOKEN_RE, ' ');
  const out = new Set();
  for (const match of source.matchAll(NUM_TOKEN_RE)) {
    const canon = canonicalizeNumberToken(match[0]);
    if (canon === null) continue;
    const abs = Math.abs(Number(canon));
    const hasCurrency = /[₹$€£]/.test(match[0]);
    if (!hasCurrency && !canon.includes('.') && abs < 10) continue;
    out.add(canon);
  }
  return [...out];
}

export function extractPeriodTokens(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(PERIOD_TOKEN_RE)) {
    out.add(m[0].replace(/\s+/g, '').replace(/[–]/g, '-').toUpperCase());
  }
  return [...out];
}

export function extractCurrencyUnitTokens(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(CURRENCY_UNIT_RE)) {
    out.add(m[0].toLowerCase().replace(/\.$/, ''));
  }
  return [...out];
}

/**
 * Computes exact numerical, period, unit/currency, and financial-table relevance boost.
 */
export function computeFinancialRetrievalSignals(queryText, chunk) {
  const qNums = extractNumericTokens(queryText);
  const chunkBody = `${chunk?.text || ''} ${chunk?.table_title || ''} ${Array.isArray(chunk?.row_headings) ? chunk.row_headings.join(' ') : ''}`;
  const cNums = new Set(extractNumericTokens(chunkBody));
  const matchedNumbers = qNums.filter((n) => cNums.has(n));

  const qPeriods = extractPeriodTokens(queryText);
  const chunkPeriodText = `${Array.isArray(chunk?.periods) ? chunk.periods.join(' ') : ''} ${Array.isArray(chunk?.column_headings) ? chunk.column_headings.join(' ') : ''} ${chunk?.text || ''}`;
  const cPeriods = new Set(extractPeriodTokens(chunkPeriodText));
  const matchedPeriods = qPeriods.filter((p) => cPeriods.has(p));

  const qUnits = extractCurrencyUnitTokens(queryText);
  const chunkUnitText = `${chunk?.currency || ''} ${chunk?.unit || ''} ${chunk?.text || ''}`;
  const cUnits = new Set(extractCurrencyUnitTokens(chunkUnitText));
  const matchedUnits = qUnits.filter((u) => cUnits.has(u));

  const isFinancialTable = Boolean(chunk?.is_table) || chunk?.section_type === 'financial_table';
  const queryAsksTable = /\b(table|statement|balance sheet|profit|loss|income|cash flow|revenue|assets|liabilities|equity|debt|eps|ebitda|margin|ratio)\b/i.test(String(queryText || ''));

  const exactNumericScore = qNums.length > 0 ? matchedNumbers.length / qNums.length : 0;
  const periodScore = qPeriods.length > 0 ? matchedPeriods.length / qPeriods.length : 0;
  const unitScore = qUnits.length > 0 ? matchedUnits.length / qUnits.length : 0;
  const tableBoost = isFinancialTable && queryAsksTable ? 0.35 : 0;

  return {
    matched_numbers: matchedNumbers,
    matched_periods: matchedPeriods,
    matched_units: matchedUnits,
    exact_numeric_score: Math.round(exactNumericScore * 10000) / 10000,
    period_match_score: Math.round(periodScore * 10000) / 10000,
    unit_match_score: Math.round(unitScore * 10000) / 10000,
    table_boost: tableBoost,
    total_boost: Math.round((exactNumericScore * 2.5 + periodScore * 0.9 + unitScore * 0.4 + tableBoost) * 10000) / 10000,
  };
}

export function resolveVerificationStatus(record) {
  const existing = String(record?.verification_status || '').trim().toUpperCase();
  if (['VERIFIED', 'NEEDS_REVIEW', 'REJECTED', 'UNVERIFIED'].includes(existing)) return existing;
  const valStatus = String(record?.validation_status || '').trim().toLowerCase();
  if (valStatus === 'validated' || valStatus === 'verified' || valStatus === 'calculated_from_validated') return 'VERIFIED';
  if (valStatus === 'rejected') return 'REJECTED';
  if (valStatus === 'review_required' || valStatus === 'needs_review') return 'NEEDS_REVIEW';
  return 'UNVERIFIED';
}

function formatDisplayUnit(currency, unit) {
  const c = String(currency || '').trim().toUpperCase();
  const u = String(unit || '').trim();
  if (!c && !u) return '';
  if (!c) return u;
  if (!u) return c;
  if (u.toUpperCase().startsWith(c)) return u;
  const titleU = u.length <= 3 ? u : u.replace(/\b\w/g, (ch) => ch.toUpperCase());
  return `${c} ${titleU}`;
}

/**
 * Builds the canonical nested evidence object preserved through every pipeline stage,
 * agent handoff, RAG citation, chatbot answer, and PDF export.
 */
export function buildEvidenceObject(record, fallbackDocument = '', fallbackDocId = '') {
  if (!record || typeof record !== 'object') return null;
  const existing = record.evidence && typeof record.evidence === 'object' ? record.evidence : {};
  const document = existing.document || record.source || record.document || fallbackDocument || 'Uploaded document';
  const documentId = existing.document_id || record.document_id || fallbackDocId || null;
  const page = existing.page !== undefined ? existing.page : (record.page ?? null);
  const sheet = existing.sheet !== undefined ? existing.sheet : (record.sheet ?? null);
  const table = existing.table || record.table || record.table_title || record.section_heading || null;
  const tableId = existing.table_id || record.table_id || null;
  const row = existing.row || record.row || record.row_label || record.original_metric_name || null;
  const column = existing.column || record.column || record.column_label || record.period || record.reporting_period || null;
  const originalValue = existing.original_value ?? record.original_value ?? (record.value !== undefined ? String(record.value) : null);
  const snippet = existing.snippet || record.source_text || (typeof record.evidence === 'string' ? record.evidence : '') || '';
  const reportingScope = existing.reporting_scope || record.reporting_scope || 'unknown';

  return {
    document,
    document_id: documentId,
    page: page !== undefined ? page : null,
    sheet: sheet || null,
    table: table || null,
    table_id: tableId || null,
    row: row || null,
    column: column || null,
    original_value: originalValue !== null && originalValue !== undefined ? String(originalValue) : null,
    snippet: String(snippet).slice(0, 400),
    reporting_scope: reportingScope,
  };
}

export function formatEvidenceRef(evidence) {
  if (!evidence || typeof evidence !== 'object') return '';
  const parts = [];
  if (evidence.document) parts.push(evidence.document);
  if (evidence.page !== null && evidence.page !== undefined) parts.push(`p.${evidence.page}`);
  else if (evidence.sheet) parts.push(`Sheet "${evidence.sheet}"`);
  if (evidence.table) parts.push(evidence.table);
  if (evidence.row) parts.push(`row "${evidence.row}"`);
  if (evidence.column) parts.push(`col "${evidence.column}"`);
  if (evidence.original_value !== null && evidence.original_value !== undefined && evidence.original_value !== '') {
    parts.push(`orig "${evidence.original_value}"`);
  }
  return parts.join(', ');
}

/**
 * Formats a financial metric into the canonical structured schema preserving
 * the exact nested evidence object and verification_status.
 */
export function toStructuredFinancialRecord(metric, fallbackDocument = '', fallbackDocId = '') {
  if (!metric || typeof metric !== 'object') return null;
  const rawName = String(metric.name || metric.metric || '').trim();
  const displayMetric = rawName
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
  const val = Number(metric.value);
  const currency = String(metric.currency || '').trim().toUpperCase();
  const rawUnit = String(metric.unit || '').trim();
  const displayUnit = formatDisplayUnit(currency, rawUnit) || rawUnit;
  const evidence = buildEvidenceObject(metric, fallbackDocument, fallbackDocId);
  const verificationStatus = resolveVerificationStatus(metric);

  return {
    metric: displayMetric || rawName,
    canonical_name: rawName.toLowerCase(),
    value: Number.isFinite(val) ? val : metric.value ?? null,
    original_value: evidence.original_value,
    currency,
    unit: displayUnit,
    raw_unit: rawUnit,
    financial_year: metric.period || metric.reporting_period || metric.financial_year || '',
    reporting_scope: metric.reporting_scope || 'unknown',
    document: evidence.document,
    document_id: evidence.document_id,
    page: evidence.page,
    sheet: evidence.sheet,
    table: evidence.table,
    table_id: evidence.table_id,
    row: evidence.row,
    column: evidence.column,
    source_text: evidence.snippet,
    evidence,
    verification_status: verificationStatus,
    validation_status: metric.validation_status || 'pending',
    extraction_method: metric.extraction_method || 'deterministic',
  };
}

/**
 * Reconstructs structured, citation-grounded context blocks before passing retrieved
 * passages, structured tables, and verified metrics to an agent or Q&A LLM.
 */
export function reconstructFinancialContext({
  retrievedChunks = [],
  validatedMetrics = [],
  filename = 'Uploaded document',
  documentId = '',
  maxMetrics = 60,
} = {}) {
  const structuredMetrics = (validatedMetrics || [])
    .slice(0, maxMetrics)
    .map((m) => toStructuredFinancialRecord(m, filename, documentId))
    .filter(Boolean);

  const formattedMetricsBlock = structuredMetrics
    .map((r) => [
      `Metric: ${r.metric}`,
      `Value: ${r.value}`,
      r.currency ? `Currency: ${r.currency}` : null,
      r.raw_unit || r.unit ? `Unit: ${r.unit}` : null,
      r.financial_year ? `Financial Year: ${r.financial_year}` : null,
      r.reporting_scope && r.reporting_scope !== 'unknown' ? `Scope: ${r.reporting_scope}` : null,
      `Document: ${r.document}`,
      r.page !== null && r.page !== undefined ? `Page: ${r.page}` : (r.sheet ? `Sheet: ${r.sheet}` : null),
      r.table ? `Table: ${r.table}` : null,
      r.row ? `Row: ${r.row}` : null,
      r.column ? `Column: ${r.column}` : null,
      r.original_value ? `Original: ${r.original_value}` : null,
      `Status: ${r.verification_status}`,
    ].filter(Boolean).join(' | '))
    .join('\n');

  const reconstructedPassages = (retrievedChunks || []).map((chunk, idx) => {
    const headerParts = [
      `[S${idx + 1}] Document: ${chunk.source || filename}`,
      chunk.document_id || documentId ? `DocID: ${chunk.document_id || documentId}` : null,
      chunk.table_title || chunk.section_heading ? `Table/Section: ${chunk.table_title || chunk.section_heading}` : null,
      chunk.table_id ? `TableID: ${chunk.table_id}` : null,
      chunk.is_table ? 'Type: Financial Table' : null,
      chunk.reporting_scope && chunk.reporting_scope !== 'unknown' ? `Scope: ${chunk.reporting_scope}` : null,
      chunk.currency ? `Currency: ${chunk.currency}` : null,
      chunk.unit ? `Unit: ${chunk.unit}` : null,
      Array.isArray(chunk.periods) && chunk.periods.length ? `Financial Years: ${chunk.periods.join(', ')}` : null,
      Array.isArray(chunk.column_headings) && chunk.column_headings.length ? `Columns: ${chunk.column_headings.join(', ')}` : null,
      chunk.page !== null && chunk.page !== undefined ? `Page: ${chunk.page}` : (chunk.sheet ? `Sheet: ${chunk.sheet}` : null),
    ].filter(Boolean);
    const id = chunk.id && /^S\d+$/.test(String(chunk.id)) ? String(chunk.id) : `S${idx + 1}`;
    const supportingEvidence = {
      document: chunk.source || filename,
      document_id: chunk.document_id || documentId || null,
      page: chunk.page ?? null,
      sheet: chunk.sheet ?? null,
      table: chunk.table_title || chunk.section_heading || null,
      table_id: chunk.table_id || null,
      column_headings: Array.isArray(chunk.column_headings) ? chunk.column_headings : [],
      row_headings: Array.isArray(chunk.row_headings) ? chunk.row_headings : [],
      excerpt: String(chunk.text || '').slice(0, 600),
    };
    return {
      ...chunk,
      id,
      context_header: headerParts.join(' | '),
      supporting_evidence: supportingEvidence,
      reconstructed_text: `${headerParts.join(' | ')}\n${chunk.text || ''}`,
    };
  });

  return {
    structured_metrics: structuredMetrics,
    formatted_metrics_block: formattedMetricsBlock,
    reconstructed_passages: reconstructedPassages,
  };
}

/**
 * Checks whether significant numeric claims inside a generated answer are grounded
 * in the supplied verified metrics, calculations, or retrieved source passages.
 * Excludes citation markers like [S1], page labels like p.42, table labels like Table 3, and years.
 */
export function auditGeneratedClaims(answerText, { validatedMetrics = [], calculations = [], retrievedPassages = [] } = {}) {
  const raw = String(answerText || '');
  if (!raw.trim()) {
    return { checked_claims: 0, verified_claims: 0, unsupported_claims: [], all_supported: true };
  }

  // Strip citation indices, page refs, table refs, and year labels so we only audit financial figures
  const cleaned = raw
    .replace(/\[S\d+\]/g, ' ')
    .replace(/\b(?:page|p\.)\s*\d+\b/gi, ' ')
    .replace(/\btable\s*\d+\b/gi, ' ')
    .replace(PERIOD_TOKEN_RE, ' ');

  const claimedNums = [];
  for (const m of cleaned.matchAll(NUM_TOKEN_RE)) {
    const canon = canonicalizeNumberToken(m[0]);
    if (canon === null) continue;
    const abs = Math.abs(Number(canon));
    // Skip small integers (bullets/counts) and 4-digit calendar years (1990-2039)
    const hasDecimalOrCurrency = canon.includes('.') || /[₹$€£]/.test(m[0]);
    if (!hasDecimalOrCurrency && (abs < 10 || (abs >= 1990 && abs <= 2039 && !m[0].includes(',')))) continue;
    claimedNums.push(canon);
  }
  const uniqueClaims = [...new Set(claimedNums)];

  const allowedNums = new Set();
  for (const m of validatedMetrics || []) {
    const v = canonicalizeNumberToken(m?.value);
    const ov = canonicalizeNumberToken(m?.original_value);
    const nv = canonicalizeNumberToken(m?.normalized_value);
    if (v !== null) allowedNums.add(v);
    if (ov !== null) allowedNums.add(ov);
    if (nv !== null) allowedNums.add(nv);
  }
  for (const c of calculations || []) {
    const v = canonicalizeNumberToken(c?.value);
    if (v !== null) allowedNums.add(v);
  }
  for (const p of retrievedPassages || []) {
    for (const n of extractNumericTokens(p?.text || '')) allowedNums.add(n);
  }

  const unsupported = uniqueClaims.filter((n) => !allowedNums.has(n));
  return {
    checked_claims: uniqueClaims.length,
    verified_claims: uniqueClaims.length - unsupported.length,
    unsupported_claims: unsupported,
    all_supported: unsupported.length === 0,
  };
}

/**
 * Locale-aware exact decimal parser preserving raw text, sign, decimal precision,
 * and flagging missing or ambiguous formats without guessing or silently using float.
 */
export function parseDecimalSafe(rawInput) {
  const rawText = rawInput === null || rawInput === undefined ? '' : String(rawInput).trim();
  const base = {
    raw_value_text: rawText,
    normalized_value: null,
    is_negative: false,
    is_missing: false,
    currency: null,
    unit: null,
    locale_format: 'unknown',
    status: 'NEEDS_REVIEW',
    reason: '',
  };

  if (!rawText || /^(?:[-–—]+|n\/?a|nil|none|\.{2,}|—)$/i.test(rawText)) {
    return { ...base, is_missing: true, status: 'MISSING', reason: 'Missing or dash value indicator (not converted to zero).' };
  }

  let work = rawText;
  let isNegative = false;
  if (/^\(.*\)$/.test(work)) {
    isNegative = true;
    work = work.slice(1, -1).trim();
  }
  if (/^[-−–]/.test(work)) {
    isNegative = true;
    work = work.slice(1).trim();
  }

  // Detect currency symbol/code without dropping it from raw_value_text
  if (/(?:₹|\bINR\b|\bRs\.?\b)/i.test(work)) base.currency = 'INR';
  else if (/(?:\$|\bUSD\b)/i.test(work)) base.currency = 'USD';
  else if (/(?:€|\bEUR\b)/i.test(work)) base.currency = 'EUR';
  else if (/(?:£|\bGBP\b)/i.test(work)) base.currency = 'GBP';

  if (/\b(?:crores?|cr\.?)\b/i.test(work)) base.unit = 'crore';
  else if (/\b(?:lakhs?|lacs?)\b/i.test(work)) base.unit = 'lakh';
  else if (/\b(?:billions?|bn\.?)\b/i.test(work)) base.unit = 'billion';
  else if (/\b(?:millions?|mn\.?)\b/i.test(work)) base.unit = 'million';
  else if (/\b(?:thousands?)\b/i.test(work)) base.unit = 'thousand';
  else if (/%/.test(work)) base.unit = '%';

  const numericCore = work
    .replace(/\b(?:INR|USD|EUR|GBP|Rs\.?|crores?|cr\.?|lakhs?|lacs?|millions?|mn\.?|billions?|bn\.?|thousands?)\b/gi, '')
    .replace(/[₹$€£%\s]/g, '')
    .trim();

  if (!/^\d[\d.,]*$/.test(numericCore)) {
    return { ...base, is_negative: isNegative, status: 'NEEDS_REVIEW', reason: 'Unrecognized or mixed numeric token.' };
  }

  const hasComma = numericCore.includes(',');
  const hasDot = numericCore.includes('.');
  let plain = '';
  let localeFormat = 'plain';

  if (hasComma && hasDot) {
    const lastComma = numericCore.lastIndexOf(',');
    const lastDot = numericCore.lastIndexOf('.');
    if (lastDot > lastComma) {
      // US/UK/Indian grouping: 1,250.75 or 1,62,990.50
      if (!/^\d{1,3}(?:,\d{2,3})+\.\d+$/.test(numericCore)) {
        return { ...base, is_negative: isNegative, status: 'NEEDS_REVIEW', reason: 'Ambiguous comma/dot grouping.' };
      }
      plain = numericCore.replace(/,/g, '');
      localeFormat = /^\d{1,2}(?:,\d{2})+,\d{3}\.\d+$/.test(numericCore) ? 'indian' : 'standard';
    } else {
      // European grouping: 1.250,75
      if (!/^\d{1,3}(?:\.\d{3})+,\d+$/.test(numericCore)) {
        return { ...base, is_negative: isNegative, status: 'NEEDS_REVIEW', reason: 'Ambiguous European dot/comma grouping.' };
      }
      plain = numericCore.replace(/\./g, '').replace(',', '.');
      localeFormat = 'european';
    }
  } else if (hasComma && !hasDot) {
    const commaCount = (numericCore.match(/,/g) || []).length;
    if (/^\d{1,3}(?:,\d{2,3})+$/.test(numericCore) && (commaCount >= 2 || /,\d{3}$/.test(numericCore))) {
      plain = numericCore.replace(/,/g, '');
      localeFormat = /^\d{1,2}(?:,\d{2})+,\d{3}$/.test(numericCore) ? 'indian_integer' : 'standard_integer';
    } else if (commaCount === 1 && /,\d{1,2}$/.test(numericCore)) {
      // Ambiguous single comma with 1-2 trailing digits (could be European decimal or typo)
      return { ...base, is_negative: isNegative, status: 'NEEDS_REVIEW', reason: 'Ambiguous single comma separator (possible decimal comma).' };
    } else {
      return { ...base, is_negative: isNegative, status: 'NEEDS_REVIEW', reason: 'Ambiguous comma grouping.' };
    }
  } else if (hasDot && !hasComma) {
    const dotCount = (numericCore.match(/\./g) || []).length;
    if (dotCount > 1) {
      return { ...base, is_negative: isNegative, status: 'NEEDS_REVIEW', reason: 'Multiple decimal separators detected.' };
    }
    plain = numericCore;
    localeFormat = 'decimal';
  } else {
    plain = numericCore;
    localeFormat = 'integer';
  }

  // Strip unnecessary leading zeros while preserving exact decimal digits
  const [intPartRaw, fracPart] = plain.split('.');
  const intPart = intPartRaw.replace(/^0+(?=\d)/, '') || '0';
  const normalizedMagnitude = fracPart !== undefined ? `${intPart}.${fracPart}` : intPart;
  const isZero = /^0(?:\.0+)?$/.test(normalizedMagnitude);
  const signedDecimal = isNegative && !isZero ? `-${normalizedMagnitude}` : normalizedMagnitude;

  return {
    ...base,
    normalized_value: signedDecimal,
    is_negative: isNegative && !isZero,
    is_missing: false,
    locale_format: localeFormat,
    status: 'VERIFIED',
    reason: 'Parsed with exact decimal preservation.',
  };
}

/**
 * Generates typed context-preserving retrieval chunks across all four strategies:
 * narrative, table, observation, and evidence.
 */
export function buildTypedChunks({
  documentId = '',
  filename = 'Uploaded document',
  companyName = '',
  baseChunks = [],
  validatedMetrics = [],
} = {}) {
  const out = [];
  let idx = 0;

  // 1. Narrative & 2. Table chunks from base semantic chunks
  for (const ch of baseChunks || []) {
    const chunkType = ch.is_table ? 'table' : 'narrative';
    out.push({
      ...ch,
      chunk_id: ch.id || `${documentId || 'doc'}_${chunkType}_${idx}`,
      chunk_type: chunkType,
      document_id: ch.document_id || documentId,
      company_name: ch.company_name || companyName || null,
      chunk_index: idx++,
    });
  }

  // 3. Individual financial observation chunks & 4. Evidence chunks
  for (const m of validatedMetrics || []) {
    const ev = buildEvidenceObject(m, filename, documentId);
    const rec = toStructuredFinancialRecord(m, filename, documentId);
    if (!rec || !ev) continue;
    const obsId = `${documentId || 'doc'}_obs_${idx}`;
    const obsText = [
      companyName ? `Company: ${companyName}` : null,
      `Statement: ${rec.table || rec.reporting_scope || 'Financial Statement'}`,
      `Metric: ${rec.row || rec.metric} (${rec.canonical_name})`,
      rec.financial_year ? `Financial period: ${rec.financial_year}` : null,
      `Value as reported: ${rec.original_value ?? rec.value}`,
      rec.currency ? `Currency: ${rec.currency}` : null,
      rec.raw_unit ? `Unit: ${rec.raw_unit}` : null,
      `Source: ${ev.document}${ev.page !== null ? `, page ${ev.page}` : ev.sheet ? `, sheet ${ev.sheet}` : ''}${ev.table ? `, ${ev.table}` : ''}`,
    ].filter(Boolean).join('\n');

    out.push({
      chunk_id: obsId,
      chunk_type: 'observation',
      document_id: documentId,
      company_name: companyName || null,
      source: ev.document,
      section: rec.table || 'Financial Observation',
      section_heading: rec.table || '',
      section_type: 'financial_observation',
      page: ev.page,
      sheet: ev.sheet,
      table_id: ev.table_id,
      table_title: ev.table,
      periods: rec.financial_year ? [rec.financial_year] : [],
      reporting_scope: rec.reporting_scope,
      currency: rec.currency,
      unit: rec.raw_unit || rec.unit,
      metric_code: rec.canonical_name,
      metric_label: rec.row || rec.metric,
      is_table: Boolean(ev.table_id),
      chunk_index: idx++,
      text: obsText,
      evidence: ev,
    });

    if (ev.snippet) {
      out.push({
        chunk_id: `${documentId || 'doc'}_ev_${idx}`,
        chunk_type: 'evidence',
        document_id: documentId,
        company_name: companyName || null,
        source: ev.document,
        section: ev.table || 'Source Evidence',
        section_heading: ev.table || '',
        section_type: 'evidence',
        page: ev.page,
        sheet: ev.sheet,
        table_id: ev.table_id,
        table_title: ev.table,
        periods: rec.financial_year ? [rec.financial_year] : [],
        reporting_scope: rec.reporting_scope,
        currency: rec.currency,
        unit: rec.raw_unit || rec.unit,
        metric_code: rec.canonical_name,
        is_table: Boolean(ev.table_id),
        chunk_index: idx++,
        text: `Evidence for ${rec.metric} (${rec.financial_year || 'period'}): ${ev.snippet}`,
        evidence: ev,
      });
    }
  }

  return out;
}

