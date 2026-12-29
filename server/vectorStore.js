// Permanent PostgreSQL + pgvector document chunk & embedding store.
// Strictly user-isolated (user_id required on every operation — fail-closed).
// Truthfully reports retrieval_mode, semantic_search_active, embedding_status, and embedding_error.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, gte, isNotNull, lte, sql } from 'drizzle-orm';
import { db, isDbConfigured, redactDbError, validateVectorDimensions } from '../src/db/index.ts';
import { documentChunks } from '../src/db/schema.ts';
import { embedTexts, embedTextsWithProgress, isGeminiConfigured, EMBEDDING_MODEL, resolveSharedEmbeddingConfig } from './geminiClient.js';
import { computeFinancialRetrievalSignals, extractNumericTokens } from './ragContext.js';
import { appCache } from './cache.js';

export function checkPgvectorCompatibility() {
  const shared = resolveSharedEmbeddingConfig();
  const warnings = [];
  if (!isDbConfigured) {
    warnings.push('PostgreSQL is not configured; pgvector storage inactive (in-memory BM25 fallback active).');
  }
  if (!shared.compatible && shared.error) {
    warnings.push(shared.error);
  }
  const compatibilityStatus = !isDbConfigured
    ? 'db_unconfigured'
    : (shared.compatible ? 'aligned' : shared.status);
  return {
    db_configured: isDbConfigured,
    store_table: 'document_chunks',
    embedding_column_type: 'vector (unconstrained)',
    node_embedding_model: shared.expected_model,
    configured_embedding_model: shared.model,
    configured_embedding_dim: shared.dimensions,
    shared_config_compatible: shared.compatible,
    embeddings_api_configured: isGeminiConfigured(),
    embedding_compatibility_status: compatibilityStatus,
    python_default_model_note: 'Both Node and Python must set matching EMBEDDING_MODEL and EMBEDDING_DIM before generating live shared vectors.',
    fixed_dim_vector_index_created: false,
    migration_required_on_change: true,
    warnings,
  };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LEGACY_STORE_PATH = path.resolve(__dirname, '..', 'data', 'vector_store.json');

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'our', 'their', 'its', 'which', 'into',
  'over', 'under', 'been', 'will', 'also', 'such', 'than', 'then', 'about',
]);

export function tokenizeForSearch(text) {
  const source = String(text || '');
  const words = source
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
  // Preserve canonical exact numbers (e.g. "1,62,990" -> "162990", "48,200.50" -> "48200.5")
  const numbers = extractNumericTokens(source);
  return [...words, ...numbers];
}

function assertValidUserId(userId) {
  const numeric = Number(userId);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new Error('Authenticated userId is required for vector store access.');
  }
  return numeric;
}

function normalizePeriod(value) {
  return String(value || '')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, '')
    .toLowerCase();
}

function toVectorLiteral(vec) {
  if (!Array.isArray(vec) || !vec.length) return null;
  if (!vec.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  return `[${vec.join(',')}]`;
}

function matchesSecondaryFilters(meta, filters = {}) {
  if (filters.company_name) {
    const target = String(filters.company_name).trim().toLowerCase();
    const actual = String(meta.company_name || '').trim().toLowerCase();
    if (!actual || !actual.includes(target)) return false;
  }
  if (filters.period) {
    const target = normalizePeriod(filters.period);
    const periods = Array.isArray(meta.periods) ? meta.periods : [];
    if (!periods.some((p) => normalizePeriod(p) === target || normalizePeriod(p).includes(target))) {
      return false;
    }
  }
  return true;
}

function buildSqlWhere(userId, filters = {}) {
  const conds = [eq(documentChunks.userId, userId)];
  const docId = filters.document_id || filters.execution_id || null;
  if (docId) conds.push(eq(documentChunks.documentId, String(docId)));
  if (filters.reporting_scope) {
    conds.push(eq(documentChunks.reportingScope, String(filters.reporting_scope).trim().toLowerCase()));
  }
  if (filters.section_type) {
    conds.push(eq(documentChunks.sectionType, String(filters.section_type).trim().toLowerCase()));
  }
  if (filters.is_table === true || filters.is_table === false) {
    conds.push(eq(documentChunks.isTable, Boolean(filters.is_table)));
  }
  if (Number.isFinite(Number(filters.page_min))) {
    conds.push(gte(documentChunks.page, Number(filters.page_min)));
  }
  if (Number.isFinite(Number(filters.page_max))) {
    conds.push(lte(documentChunks.page, Number(filters.page_max)));
  }
  return and(...conds);
}

function mapRow(row) {
  return {
    id: row.id,
    user_id: row.userId,
    document_id: row.documentId,
    source: row.source,
    section: row.section,
    section_heading: row.sectionHeading,
    section_type: row.sectionType,
    page: row.page,
    sheet: row.sheet,
    company_name: row.companyName,
    periods: Array.isArray(row.periodsJson) ? row.periodsJson : [],
    reporting_scope: row.reportingScope,
    is_table: Boolean(row.isTable),
    chunk_type: row.chunkType || 'narrative',
    table_id: row.tableId || null,
    table_title: row.tableTitle || null,
    table_group_id: row.tableGroupId || null,
    continued_from_page: row.continuedFromPage ?? null,
    row_headings: Array.isArray(row.rowHeadingsJson) ? row.rowHeadingsJson : [],
    column_headings: Array.isArray(row.columnHeadingsJson) ? row.columnHeadingsJson : [],
    row_label: row.rowLabel || null,
    column_label: row.columnLabel || null,
    original_value: row.originalValue ?? null,
    metric_code: row.metricCode || null,
    source_type: row.sourceType || null,
    extraction_confidence: row.extractionConfidence ?? null,
    evidence_authority: row.evidenceAuthority || null,
    value_type: row.valueType || null,
    currency: row.currency || '',
    unit: row.unit || '',
    chunk_index: row.chunkIndex,
    text: row.text,
    tokens: Array.isArray(row.tokensJson) ? row.tokensJson : [],
    embedding_model: row.embeddingModel || null,
    embedding_dimensions: row.embeddingDimensions ?? null,
    has_embedding: Boolean(row.embeddingModel || (Array.isArray(row.embedding) && row.embedding.length)),
  };
}

function computeBm25Scores(queryTokens, candidates) {
  if (!queryTokens.length || !candidates.length) {
    return candidates.map((rec) => ({ rec, score: 0 }));
  }
  const k1 = 1.5;
  const b = 0.75;
  const N = candidates.length;
  const docLens = candidates.map((r) => (Array.isArray(r.tokens) ? r.tokens.length : 0));
  const avgLen = docLens.reduce((s, l) => s + l, 0) / Math.max(1, N);

  const uniqueTerms = [...new Set(queryTokens)];
  const df = new Map();
  for (const term of uniqueTerms) {
    let count = 0;
    for (const rec of candidates) {
      if (rec.tokens && rec.tokens.includes(term)) count += 1;
    }
    df.set(term, count);
  }

  return candidates.map((rec, idx) => {
    const tokens = rec.tokens || [];
    const len = docLens[idx];
    const tfMap = new Map();
    for (const tok of tokens) {
      tfMap.set(tok, (tfMap.get(tok) || 0) + 1);
    }
    let score = 0;
    for (const term of uniqueTerms) {
      const tf = tfMap.get(term) || 0;
      if (tf === 0) continue;
      const termDf = df.get(term) || 0;
      const idf = Math.log((N - termDf + 0.5) / (termDf + 0.5) + 1);
      const denom = tf + k1 * (1 - b + b * (len / Math.max(1, avgLen)));
      score += idf * ((tf * (k1 + 1)) / denom);
    }
    return { rec, score };
  });
}

const memChunks = new Map();
const memChunkMeta = new Map();
const memTables = new Map();

function tableStoreKey(uid, docId) {
  return `${uid}::${docId}`;
}

function parseHeaderField(text, label) {
  const re = new RegExp(`(?:^|\\|\\s*)${label}:\\s*([^|\\n]+)`, 'i');
  const m = String(text || '').match(re);
  return m ? m[1].trim() : null;
}

function normalizeSnippetFingerprint(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9.]+/g, ' ')
    .trim()
    .slice(0, 260);
}

/**
 * Deduplicates overlapping or repeated evidence chunks while preserving the highest-ranked
 * instance and never collapsing distinct documents, pages, sheets, or reporting scopes.
 */
export function deduplicateSearchResults(results = []) {
  const seen = new Set();
  const deduped = [];
  let removedCount = 0;
  for (const item of results || []) {
    if (!item || typeof item !== 'object') continue;
    const fp = normalizeSnippetFingerprint(item.text);
    const key = [
      item.document_id || item.source || '',
      item.page ?? '',
      item.sheet ?? '',
      item.table_id || '',
      String(item.reporting_scope || 'unknown').toLowerCase(),
      fp,
    ].join('|');
    if (seen.has(key)) {
      removedCount += 1;
      continue;
    }
    seen.add(key);
    deduped.push(item);
  }
  return { results: deduped, duplicates_removed: removedCount };
}

/**
 * Shared Reciprocal Rank Fusion (RRF) + financial signal ranker used by both
 * live pgvector hybrid search and deterministic mocked hybrid tests.
 */
export function rankHybridRrf({
  candidates = [],
  bm25RankMap = new Map(),
  bm25ScoreMap = new Map(),
  vectorRankMap = new Map(),
  vectorScoreMap = new Map(),
  query = '',
  mode = 'hybrid',
  vectorUsed = false,
  rrfK = 60,
} = {}) {
  return (candidates || []).map((rec) => {
    const bm25Score = bm25ScoreMap.get(rec.id) || 0;
    const vectorScore = vectorScoreMap.get(rec.id) ?? null;
    const signals = computeFinancialRetrievalSignals(query, rec);
    let combinedScore = 0;

    if (vectorUsed && mode === 'vector') {
      combinedScore = vectorScore ?? 0;
    } else if (vectorUsed) {
      const vRank = vectorRankMap.get(rec.id);
      const lRank = bm25RankMap.get(rec.id);
      combinedScore =
        (vRank ? 1 / (rrfK + vRank) : 0) +
        (lRank && bm25Score > 0 ? 1 / (rrfK + lRank) : 0) +
        signals.exact_numeric_score * 0.03 +
        signals.period_match_score * 0.01 +
        signals.metric_specificity_score * 0.012 +
        (signals.scope_match === 'exact' ? 0.012 : signals.scope_match === 'mismatch' ? -0.02 : 0) +
        (signals.period_mismatch ? -0.015 : 0) +
        (signals.table_boost > 0 ? 0.008 : 0);
    } else {
      combinedScore = bm25Score + signals.total_boost;
    }

    return {
      rec,
      bm25Score,
      vectorScore,
      signals,
      combinedScore,
    };
  }).sort((a, b) => b.combinedScore - a.combinedScore);
}

function hydrateChunkEvidence(rec) {
  const meta = memChunkMeta.get(rec.id) || {};
  const tableId = rec.table_id || meta.table_id || parseHeaderField(rec.text, 'TableID') || null;
  const tableTitle = rec.table_title || meta.table_title || parseHeaderField(rec.text, 'Table') || rec.section_heading || null;
  const tableGroupId = rec.table_group_id || meta.table_group_id || null;
  const continuedFromPage = rec.continued_from_page ?? meta.continued_from_page ?? null;
  const currency = rec.currency || meta.currency || parseHeaderField(rec.text, 'Currency') || '';
  const unit = rec.unit || meta.unit || parseHeaderField(rec.text, 'Unit') || '';
  const headerCols = parseHeaderField(rec.text, 'Columns');
  const columnHeadings = Array.isArray(rec.column_headings) && rec.column_headings.length
    ? rec.column_headings
    : (Array.isArray(meta.column_headings) && meta.column_headings.length
      ? meta.column_headings
      : (headerCols ? headerCols.split(',').map((c) => c.trim()).filter(Boolean) : []));
  const rowHeadings = Array.isArray(rec.row_headings) && rec.row_headings.length
    ? rec.row_headings
    : (Array.isArray(meta.row_headings) ? meta.row_headings : []);
  const sourceType = rec.source_type || meta.source_type || rec.section_type || null;
  const extractionConfidence = rec.extraction_confidence ?? meta.extraction_confidence ?? null;
  const evidenceAuthority = rec.evidence_authority || meta.evidence_authority || null;
  const valueType = rec.value_type || meta.value_type || null;
  const rowLabel = rec.row_label || meta.row_label || null;
  const columnLabel = rec.column_label || meta.column_label || null;
  const originalValue = rec.original_value ?? meta.original_value ?? null;
  const metricCode = rec.metric_code || meta.metric_code || null;

  let structuredTable = null;
  if (tableId) {
    const docTables = memTables.get(tableStoreKey(rec.user_id, rec.document_id)) || [];
    structuredTable = docTables.find((t) => t.table_id === tableId) || null;
  }

  return {
    table_id: tableId,
    table_title: tableTitle,
    table_group_id: tableGroupId,
    continued_from_page: continuedFromPage,
    currency,
    unit,
    column_headings: columnHeadings,
    row_headings: rowHeadings,
    source_type: sourceType,
    extraction_confidence: extractionConfidence,
    evidence_authority: evidenceAuthority,
    value_type: valueType,
    row_label: rowLabel,
    column_label: columnLabel,
    original_value: originalValue,
    metric_code: metricCode,
    structured_table: structuredTable
      ? {
          table_id: structuredTable.table_id,
          title: structuredTable.title,
          table_group_id: structuredTable.table_group_id || null,
          page: structuredTable.page ?? null,
          sheet: structuredTable.sheet_name ?? null,
          continued_from_page: structuredTable.continued_from_page ?? null,
          headers: structuredTable.headers || [],
          column_headings: structuredTable.column_headings || structuredTable.headers || [],
          row_headings: structuredTable.row_headings || [],
          rows: Array.isArray(structuredTable.rows) ? structuredTable.rows.slice(0, 60) : [],
          row_count: structuredTable.row_count ?? (structuredTable.rows?.length || 0),
          currency: structuredTable.currency || currency,
          unit: structuredTable.unit || unit,
          periods: structuredTable.detected_periods || [],
          scope: structuredTable.scope || rec.reporting_scope || 'unknown',
        }
      : null,
    supporting_evidence: {
      document: rec.source,
      document_id: rec.document_id,
      page: rec.page ?? null,
      sheet: rec.sheet ?? null,
      table: tableTitle,
      table_id: tableId,
      row: rowLabel,
      column: columnLabel,
      original_value: originalValue,
      metric_code: metricCode,
      continued_from_page: continuedFromPage,
      column_headings: columnHeadings,
      row_headings: rowHeadings,
      currency,
      unit,
      periods: Array.isArray(rec.periods) ? rec.periods : [],
      reporting_scope: rec.reporting_scope || 'unknown',
      source_type: sourceType,
      extraction_confidence: extractionConfidence,
      evidence_authority: evidenceAuthority,
      value_type: valueType,
      excerpt: String(rec.text || '').slice(0, 600),
    },
  };
}

class PostgresVectorStore {
  async indexTables(userId, documentId, tables = []) {
    const uid = assertValidUserId(userId);
    const docId = String(documentId || '').trim();
    if (!docId) return 0;
    const key = tableStoreKey(uid, docId);
    const normalized = (Array.isArray(tables) ? tables : []).map((t, idx) => {
      const tableId = t.table_id || `tbl_${t.page ? `p${t.page}` : `s${idx + 1}`}_${idx + 1}`;
      const headers = Array.isArray(t.headers) ? t.headers.map(String) : [];
      const rows = Array.isArray(t.rows) ? t.rows.map((r) => (Array.isArray(r) ? r.map(String) : [String(r)])) : [];
      const rowHeadings = Array.isArray(t.row_headings) && t.row_headings.length
        ? t.row_headings.map(String)
        : rows.map((r) => String(r[0] || '').trim()).filter(Boolean).slice(0, 200);
      return {
        ...t,
        document_id: docId,
        table_id: tableId,
        title: t.title || t.section_heading || t.sheet_name || (t.page ? `Table ${idx + 1} (Page ${t.page})` : `Table ${idx + 1}`),
        headers,
        column_headings: Array.isArray(t.column_headings) && t.column_headings.length ? t.column_headings.map(String) : headers,
        row_headings: rowHeadings,
        rows,
        row_count: t.row_count ?? rows.length,
        column_count: t.column_count ?? headers.length,
      };
    });
    memTables.set(key, normalized);
    return normalized.length;
  }

  getStructuredTables(userId, documentId) {
    const uid = assertValidUserId(userId);
    const docId = String(documentId || '').trim();
    if (!docId) return [];
    return memTables.get(tableStoreKey(uid, docId)) || [];
  }

  async deleteDocument(userId, documentId) {
    const uid = assertValidUserId(userId);
    const docId = String(documentId || '').trim();
    if (!docId) return 0;
    memTables.delete(tableStoreKey(uid, docId));
    appCache.invalidateDocument(uid, docId);
    for (const [k, rec] of memChunkMeta.entries()) {
      if (rec.user_id === uid && rec.document_id === docId) {
        memChunkMeta.delete(k);
      }
    }
    if (!isDbConfigured) {
      let count = 0;
      for (const [k, rec] of memChunks.entries()) {
        if (rec.user_id === uid && rec.document_id === docId) {
          memChunks.delete(k);
          count += 1;
        }
      }
      return count;
    }
    const deleted = await db
      .delete(documentChunks)
      .where(and(eq(documentChunks.userId, uid), eq(documentChunks.documentId, docId)))
      .returning({ id: documentChunks.id });
    return deleted.length;
  }

  async indexChunks(userId, documentId, chunks, options = {}) {
    const uid = assertValidUserId(userId);
    const docId = String(documentId || '').trim();
    if (!docId) throw new Error('documentId is required to index chunks.');
    appCache.invalidateDocument(uid, docId);

    if (!Array.isArray(chunks) || !chunks.length) {
      await this.deleteDocument(uid, docId);
      return {
        indexed_chunks: 0,
        embedded_chunks: 0,
        failed_batches: [],
        vector_status: 'no_chunks',
        embedding_status: 'no_chunks',
        embedding_model: null,
        embedding_dimensions: null,
        embedding_error: null,
        persistence: 'postgresql_pgvector',
      };
    }

    let vectors = [];
    let embeddedCount = 0;
    let failedBatches = [];
    let embeddingModel = null;
    let embeddingDimensions = null;
    let vectorStatus = 'embeddings_unavailable';
    let embeddingError = null;

    const sharedEmbedCfg = resolveSharedEmbeddingConfig();
    if (options.embedFn) {
      try {
        const res = await embedTextsWithProgress(
          chunks.map((c) => `${c.section_heading || ''}\n${c.text || ''}`.trim()),
          {
            batchSize: options.batchSize ?? 32,
            maxRetries: options.maxRetries ?? 2,
            baseDelayMs: options.baseDelayMs ?? 200,
            maxDelayMs: options.maxDelayMs ?? 2000,
            embedFn: options.embedFn,
          },
        );
        vectors = Array.isArray(res.vectors) ? res.vectors : [];
        embeddedCount = Number(res.embedded_count) || vectors.filter((v) => Array.isArray(v) && v.length).length;
        failedBatches = Array.isArray(res.failed_batches) ? res.failed_batches : [];
        embeddingModel = embeddedCount > 0 ? (res.model || EMBEDDING_MODEL) : null;
        embeddingDimensions = embeddedCount > 0 ? res.dimensions : null;
        embeddingError = res.reason || null;
        if (embeddedCount === chunks.length && failedBatches.length === 0) {
          vectorStatus = 'embedded';
        } else if (embeddedCount > 0) {
          vectorStatus = 'partially_embedded';
        } else {
          vectorStatus = res.status || 'embeddings_failed';
        }
      } catch (err) {
        embeddingError = `Gemini embedding request failed: ${err.message}`;
        vectorStatus = 'embeddings_failed';
      }
    } else if (!isGeminiConfigured()) {
      embeddingError =
        'GEMINI_API_KEY is not configured; chunks stored in PostgreSQL for BM25 lexical retrieval only (semantic vector search inactive).';
    } else if (!sharedEmbedCfg.compatible) {
      vectorStatus = sharedEmbedCfg.status;
      embeddingError = sharedEmbedCfg.error;
    } else {
      try {
        const res = await embedTextsWithProgress(
          chunks.map((c) => `${c.section_heading || ''}\n${c.text || ''}`.trim()),
          {
            batchSize: options.batchSize ?? 32,
            maxRetries: options.maxRetries ?? 2,
            baseDelayMs: options.baseDelayMs ?? 200,
            maxDelayMs: options.maxDelayMs ?? 2000,
          },
        );
        vectors = Array.isArray(res.vectors) ? res.vectors : [];
        embeddedCount = Number(res.embedded_count) || vectors.filter((v) => Array.isArray(v) && v.length).length;
        failedBatches = Array.isArray(res.failed_batches) ? res.failed_batches : [];
        embeddingModel = embeddedCount > 0 ? (res.model || sharedEmbedCfg.model) : null;
        embeddingDimensions = embeddedCount > 0 ? res.dimensions : null;
        embeddingError = res.reason || null;
        if (embeddedCount === chunks.length && failedBatches.length === 0) {
          vectorStatus = 'embedded';
        } else if (embeddedCount > 0) {
          vectorStatus = 'partially_embedded';
        } else {
          vectorStatus = res.status || 'embeddings_failed';
        }
      } catch (err) {
        embeddingError = `Gemini embedding request failed: ${err.message}`;
        vectorStatus = 'embeddings_failed';
      }
    }

    const expectedDimRaw = Number.parseInt(String(process.env.EMBEDDING_DIM ?? ''), 10);
    const expectedDim = Number.isInteger(expectedDimRaw) && expectedDimRaw > 0 ? expectedDimRaw : null;

    const values = chunks.map((chunk, idx) => {
      const candidateVec = Array.isArray(vectors[idx]) && vectors[idx].length ? vectors[idx] : null;
      const vecCheck = candidateVec ? validateVectorDimensions(candidateVec, expectedDim) : null;
      const vec = vecCheck && vecCheck.valid ? candidateVec : null;
      if (candidateVec && vecCheck && !vecCheck.valid && !embeddingError) {
        embeddingError = `Vector validation rejected chunk ${idx}: ${vecCheck.reason}`;
      }
      const conf = chunk.extraction_confidence ?? chunk.evidence?.extraction_confidence ?? null;
      return {
        id: `${uid}::${docId}::${idx}`,
        userId: uid,
        documentId: docId,
        source: String(chunk.source || 'Uploaded document'),
        section: String(
          chunk.section ||
            (chunk.page ? `Page ${chunk.page}` : chunk.sheet ? `Sheet: ${chunk.sheet}` : 'Document'),
        ),
        sectionHeading: String(chunk.section_heading || chunk.table_title || ''),
        sectionType: String(chunk.section_type || 'general').toLowerCase(),
        page: Number.isInteger(Number(chunk.page)) && chunk.page !== null ? Number(chunk.page) : null,
        sheet: chunk.sheet ? String(chunk.sheet) : null,
        companyName: chunk.company_name ? String(chunk.company_name) : null,
        periodsJson: Array.isArray(chunk.periods) ? chunk.periods.map(String) : [],
        reportingScope: String(chunk.reporting_scope || 'unknown').toLowerCase(),
        isTable: Boolean(chunk.is_table),
        chunkType: String(chunk.chunk_type || (chunk.is_table ? 'table' : 'narrative')),
        tableId: chunk.table_id || chunk.evidence?.table_id || null,
        tableTitle: chunk.table_title || chunk.section_heading || chunk.evidence?.table || null,
        tableGroupId: chunk.table_group_id || null,
        continuedFromPage:
          chunk.continued_from_page != null && Number.isInteger(Number(chunk.continued_from_page))
            ? Number(chunk.continued_from_page)
            : null,
        rowHeadingsJson: Array.isArray(chunk.row_headings) ? chunk.row_headings.map(String) : [],
        columnHeadingsJson: Array.isArray(chunk.column_headings) ? chunk.column_headings.map(String) : [],
        rowLabel: chunk.row_label || chunk.row || chunk.evidence?.row || null,
        columnLabel: chunk.column_label || chunk.column || chunk.evidence?.column || null,
        originalValue:
          chunk.original_value != null
            ? String(chunk.original_value)
            : chunk.evidence?.original_value != null
              ? String(chunk.evidence.original_value)
              : null,
        metricCode: chunk.metric_code || null,
        sourceType: chunk.source_type || chunk.evidence?.source_type || chunk.chunk_type || null,
        extractionConfidence: conf !== null && Number.isFinite(Number(conf)) ? Number(conf) : null,
        evidenceAuthority: chunk.evidence_authority || chunk.evidence?.evidence_authority || null,
        valueType: chunk.value_type || chunk.evidence?.value_type || null,
        currency: chunk.currency ? String(chunk.currency) : null,
        unit: chunk.unit ? String(chunk.unit) : null,
        chunkIndex: idx,
        text: String(chunk.text || ''),
        tokensJson: tokenizeForSearch(`${chunk.section_heading || ''} ${chunk.table_title || ''} ${(chunk.row_headings || []).join(' ')} ${(chunk.column_headings || []).join(' ')} ${chunk.text || ''}`),
        embedding: vec,
        embeddingModel: vec ? embeddingModel : null,
        embeddingDimensions: vec ? vec.length : null,
      };
    });

    // Store rich table/evidence metadata alongside chunk IDs (never invent missing fields)
    for (let i = 0; i < values.length; i++) {
      const chunk = chunks[i];
      const v = values[i];
      const conf = chunk.extraction_confidence ?? chunk.evidence?.extraction_confidence ?? null;
      memChunkMeta.set(v.id, {
        user_id: uid,
        document_id: docId,
        table_id: chunk.table_id || chunk.evidence?.table_id || null,
        table_title: chunk.table_title || chunk.section_heading || chunk.evidence?.table || null,
        table_group_id: chunk.table_group_id || null,
        continued_from_page: chunk.continued_from_page ?? null,
        row_headings: Array.isArray(chunk.row_headings) ? chunk.row_headings.map(String) : [],
        column_headings: Array.isArray(chunk.column_headings) ? chunk.column_headings.map(String) : [],
        currency: chunk.currency || '',
        unit: chunk.unit || '',
        source_type: chunk.source_type || chunk.evidence?.source_type || chunk.chunk_type || null,
        extraction_confidence: conf !== null && Number.isFinite(Number(conf)) ? Number(conf) : null,
        evidence_authority: chunk.evidence_authority || chunk.evidence?.evidence_authority || null,
        value_type: chunk.value_type || chunk.evidence?.value_type || null,
        row_label: chunk.row_label || chunk.row || chunk.evidence?.row || null,
        column_label: chunk.column_label || chunk.column || chunk.evidence?.column || null,
        original_value: chunk.original_value ?? chunk.evidence?.original_value ?? null,
        metric_code: chunk.metric_code || null,
      });
    }
    if (Array.isArray(options.tables) && options.tables.length) {
      await this.indexTables(uid, docId, options.tables);
    }

    if (!isDbConfigured) {
      for (const [k, rec] of memChunks.entries()) {
        if (rec.user_id === uid && rec.document_id === docId) memChunks.delete(k);
      }
      for (let i = 0; i < values.length; i++) {
        const v = values[i];
        const meta = memChunkMeta.get(v.id) || {};
        memChunks.set(v.id, {
          id: v.id,
          user_id: v.userId,
          document_id: v.documentId,
          source: v.source,
          section: v.section,
          section_heading: v.sectionHeading,
          section_type: v.sectionType,
          page: v.page,
          sheet: v.sheet,
          company_name: v.companyName,
          periods: v.periodsJson,
          reporting_scope: v.reportingScope,
          is_table: v.isTable,
          chunk_index: v.chunkIndex,
          table_id: meta.table_id,
          table_title: meta.table_title,
          table_group_id: meta.table_group_id,
          continued_from_page: meta.continued_from_page,
          row_headings: meta.row_headings,
          column_headings: meta.column_headings,
          currency: meta.currency,
          unit: meta.unit,
          source_type: meta.source_type,
          extraction_confidence: meta.extraction_confidence,
          evidence_authority: meta.evidence_authority,
          value_type: meta.value_type,
          row_label: meta.row_label,
          column_label: meta.column_label,
          original_value: meta.original_value,
          metric_code: meta.metric_code,
          text: v.text,
          tokens: v.tokensJson,
          embedding: v.embedding,
          embedding_model: v.embeddingModel,
          embedding_dimensions: v.embeddingDimensions,
          has_embedding: Boolean(v.embeddingModel || (Array.isArray(v.embedding) && v.embedding.length)),
        });
      }
      return {
        indexed_chunks: values.length,
        embedded_chunks: embeddedCount,
        failed_batches: failedBatches,
        vector_status: vectorStatus,
        embedding_status: vectorStatus,
        embedding_model: embeddingModel,
        embedding_dimensions: embeddingDimensions,
        embedding_error: embeddingError,
        persistence: 'in_memory_fallback',
      };
    }

    await db.transaction(async (tx) => {
      await tx
        .delete(documentChunks)
        .where(and(eq(documentChunks.userId, uid), eq(documentChunks.documentId, docId)));
      for (let i = 0; i < values.length; i += 100) {
        await tx.insert(documentChunks).values(values.slice(i, i + 100));
      }
    });

    return {
      indexed_chunks: values.length,
      embedded_chunks: embeddedCount,
      failed_batches: failedBatches,
      vector_status: vectorStatus,
      embedding_status: vectorStatus,
      embedding_model: embeddingModel,
      embedding_dimensions: embeddingDimensions,
      embedding_error: embeddingError,
      persistence: 'postgresql_pgvector',
    };
  }

  async search(query, { userId, filters = {}, topK = 6, mode = 'hybrid', mockVectorHits = null } = {}) {
    const uid = assertValidUserId(userId);
    const safeTopK = Math.max(1, Math.min(Number(topK) || 6, 30));
    const scopedDocId = filters.document_id || filters.execution_id || null;
    const useMockVec = Array.isArray(mockVectorHits);
    const retrievalCacheKey = appCache.buildKey('retrieval', {
      userId: uid,
      docId: scopedDocId || 'all_docs',
      payload: { query: String(query || '').trim().toLowerCase(), filters, topK: safeTopK, mode },
    });
    if (!useMockVec) {
      const cachedHit = appCache.get(retrievalCacheKey, 'retrieval');
      if (cachedHit.hit) {
        return { ...cachedHit.value, cache_hit: true };
      }
    }

    if (!isDbConfigured) {
      const docId = filters.document_id || filters.execution_id || null;
      const candidates = [...memChunks.values()].filter((rec) => {
        if (rec.user_id !== uid) return false;
        if (docId && rec.document_id !== String(docId)) return false;
        if (filters.reporting_scope && String(rec.reporting_scope || 'unknown').toLowerCase() !== String(filters.reporting_scope).trim().toLowerCase()) return false;
        if (filters.section_type && String(rec.section_type || 'general').toLowerCase() !== String(filters.section_type).trim().toLowerCase()) return false;
        if ((filters.is_table === true || filters.is_table === false) && Boolean(rec.is_table) !== Boolean(filters.is_table)) return false;
        if (filters.table_id && (rec.table_id || memChunkMeta.get(rec.id)?.table_id) !== String(filters.table_id)) return false;
        if (Number.isFinite(Number(filters.page_min)) && (rec.page == null || rec.page < Number(filters.page_min))) return false;
        if (Number.isFinite(Number(filters.page_max)) && (rec.page == null || rec.page > Number(filters.page_max))) return false;
        return matchesSecondaryFilters(rec, filters);
      });
      if (!candidates.length) {
        return {
          results: [],
          retrieval_mode: 'no_candidates',
          bm25_engine: 'in_memory_bm25_plus_numeric',
          semantic_search_active: false,
          vector_used: false,
          exact_numeric_matches: 0,
          duplicates_removed: 0,
          embedding_status: 'in_memory_fallback',
          embedding_error: 'PostgreSQL is not configured; using in-memory BM25 + exact numerical retrieval.',
          embedding_model: null,
          embedded_candidates: 0,
          total_candidates: 0,
          filters_applied: filters,
          persistence: 'in_memory_fallback',
        };
      }
      const queryTokens = tokenizeForSearch(query);
      const bm25Ranked = computeBm25Scores(queryTokens, candidates).sort((a, b) => b.score - a.score);
      const bm25RankMap = new Map();
      const bm25ScoreMap = new Map();
      bm25Ranked.forEach((item, rank) => {
        bm25RankMap.set(item.rec.id, rank + 1);
        bm25ScoreMap.set(item.rec.id, item.score);
      });

      const vectorRankMap = new Map();
      const vectorScoreMap = new Map();
      let vectorUsed = false;
      if (useMockVec && mode !== 'bm25') {
        const candidateIds = new Set(candidates.map((c) => c.id));
        const validHits = mockVectorHits
          .filter((h) => h && candidateIds.has(h.id))
          .sort((a, b) => (Number(b.similarity) || 0) - (Number(a.similarity) || 0));
        validHits.forEach((h, rank) => {
          vectorRankMap.set(h.id, rank + 1);
          vectorScoreMap.set(h.id, Number(h.similarity) || 0);
        });
        vectorUsed = validHits.length > 0;
      }

      const ranked = rankHybridRrf({
        candidates,
        bm25RankMap,
        bm25ScoreMap,
        vectorRankMap,
        vectorScoreMap,
        query,
        mode,
        vectorUsed,
      });

      const positive = ranked.filter((item) => item.combinedScore > 0);
      const hasNumericHits = ranked.some((item) => item.signals.matched_numbers.length > 0);
      const hydrated = (vectorUsed ? ranked : (positive.length ? positive : ranked)).map(({ rec, bm25Score, vectorScore, signals, combinedScore }) => {
        const evidenceMeta = hydrateChunkEvidence(rec);
        return {
          id: rec.id,
          document_id: rec.document_id,
          source: rec.source,
          section: rec.section,
          section_heading: rec.section_heading,
          section_type: rec.section_type,
          page: rec.page,
          sheet: rec.sheet,
          company_name: rec.company_name,
          periods: rec.periods,
          reporting_scope: rec.reporting_scope,
          is_table: rec.is_table,
          ...evidenceMeta,
          text: rec.text,
          score: Math.round(combinedScore * 10000) / 10000,
          bm25_score: Math.round(bm25Score * 10000) / 10000,
          exact_numeric_score: signals.exact_numeric_score,
          matched_numbers: signals.matched_numbers,
          matched_periods: signals.matched_periods,
          matched_metric_phrases: signals.matched_metric_phrases,
          scope_match: signals.scope_match,
          table_boost: signals.table_boost,
          cosine_similarity: vectorScore !== null ? Math.round(vectorScore * 10000) / 10000 : null,
        };
      });
      const { results: dedupedResults, duplicates_removed: duplicatesRemoved } = deduplicateSearchResults(hydrated);
      const results = dedupedResults.slice(0, safeTopK);
      const memOut = {
        results,
        retrieval_mode: vectorUsed
          ? (mode === 'vector' ? 'dense_vector_cosine_mocked' : 'hybrid_vector_bm25_numeric_rrf_mocked')
          : (hasNumericHits ? 'bm25_numeric_lexical' : 'bm25_lexical_only'),
        bm25_engine: 'in_memory_bm25_plus_numeric',
        fts_prefilter_used: false,
        semantic_search_active: vectorUsed,
        vector_used: vectorUsed,
        exact_numeric_matches: results.reduce((sum, r) => sum + (r.matched_numbers?.length || 0), 0),
        duplicates_removed: duplicatesRemoved,
        embedding_status: vectorUsed ? 'mocked_for_test' : 'in_memory_fallback',
        embedding_error: vectorUsed ? null : 'PostgreSQL is not configured; using in-memory BM25 + exact numerical retrieval.',
        embedding_model: vectorUsed ? 'mock-vector' : null,
        embedded_candidates: vectorUsed ? vectorRankMap.size : 0,
        total_candidates: candidates.length,
        total_matching_in_db: candidates.length,
        filters_applied: filters,
        persistence: 'in_memory_fallback',
        cache_hit: false,
      };
      if (!useMockVec) {
        appCache.set(retrievalCacheKey, memOut, { namespace: 'retrieval', userId: uid, docId: scopedDocId || 'all_docs' });
      }
      return memOut;
    }

    const whereClause = buildSqlWhere(uid, filters);
    const cleanQuery = String(query || '').trim();
    const candidateLimit = Math.max(safeTopK * 8, 80);

    const baseSelect = {
      id: documentChunks.id,
      userId: documentChunks.userId,
      documentId: documentChunks.documentId,
      source: documentChunks.source,
      section: documentChunks.section,
      sectionHeading: documentChunks.sectionHeading,
      sectionType: documentChunks.sectionType,
      page: documentChunks.page,
      sheet: documentChunks.sheet,
      companyName: documentChunks.companyName,
      periodsJson: documentChunks.periodsJson,
      reportingScope: documentChunks.reportingScope,
      isTable: documentChunks.isTable,
      chunkType: documentChunks.chunkType,
      tableId: documentChunks.tableId,
      tableTitle: documentChunks.tableTitle,
      tableGroupId: documentChunks.tableGroupId,
      continuedFromPage: documentChunks.continuedFromPage,
      rowHeadingsJson: documentChunks.rowHeadingsJson,
      columnHeadingsJson: documentChunks.columnHeadingsJson,
      rowLabel: documentChunks.rowLabel,
      columnLabel: documentChunks.columnLabel,
      originalValue: documentChunks.originalValue,
      metricCode: documentChunks.metricCode,
      sourceType: documentChunks.sourceType,
      extractionConfidence: documentChunks.extractionConfidence,
      evidenceAuthority: documentChunks.evidenceAuthority,
      valueType: documentChunks.valueType,
      currency: documentChunks.currency,
      unit: documentChunks.unit,
      chunkIndex: documentChunks.chunkIndex,
      text: documentChunks.text,
      tokensJson: documentChunks.tokensJson,
      embeddingModel: documentChunks.embeddingModel,
      embeddingDimensions: documentChunks.embeddingDimensions,
    };

    // 1. Bounded PostgreSQL native FTS prefilter (avoids loading entire user corpus into Node memory)
    let ftsRows = [];
    let ftsUsed = false;
    if (cleanQuery) {
      try {
        const tsVector = sql`to_tsvector('english', coalesce(${documentChunks.sectionHeading}, '') || ' ' || ${documentChunks.text})`;
        const tsQuery = sql`websearch_to_tsquery('english', ${cleanQuery})`;
        ftsRows = await db
          .select({
            ...baseSelect,
            ftsRank: sql`ts_rank_cd(${tsVector}, ${tsQuery})`.as('fts_rank'),
          })
          .from(documentChunks)
          .where(and(whereClause, sql`${tsVector} @@ ${tsQuery}`))
          .orderBy(desc(sql`ts_rank_cd(${tsVector}, ${tsQuery})`), asc(documentChunks.chunkIndex))
          .limit(candidateLimit);
        ftsUsed = ftsRows.length > 0;
      } catch {
        ftsRows = [];
      }
    }

    let lexicalRows = ftsRows;
    if (!lexicalRows.length) {
      // Bounded fallback for exact symbols/tickers or queries with no English FTS stem match
      lexicalRows = await db
        .select(baseSelect)
        .from(documentChunks)
        .where(whereClause)
        .orderBy(asc(documentChunks.documentId), asc(documentChunks.chunkIndex))
        .limit(Math.max(safeTopK * 6, 60));
    }

    const candidateMap = new Map();
    for (const row of lexicalRows) {
      const mapped = mapRow(row);
      if (matchesSecondaryFilters(mapped, filters)) candidateMap.set(mapped.id, mapped);
    }

    // Check embedded chunk availability in DB for the scoped filter without pulling vectors
    const [countRow] = await db
      .select({
        total: sql`count(*)::int`,
        embedded: sql`count(${documentChunks.embedding})::int`,
      })
      .from(documentChunks)
      .where(whereClause);
    const totalMatchingInDb = Number(countRow?.total) || 0;
    const embeddedInDb = Number(countRow?.embedded) || 0;

    if (totalMatchingInDb === 0) {
      return {
        results: [],
        retrieval_mode: 'no_candidates',
        bm25_engine: 'postgresql_fts_plus_bm25_rerank',
        semantic_search_active: false,
        vector_used: false,
        embedding_status: isGeminiConfigured() ? 'no_candidates' : 'embeddings_unavailable',
        embedding_error: isGeminiConfigured() ? null : 'GEMINI_API_KEY is not configured.',
        embedding_model: null,
        embedded_candidates: 0,
        total_candidates: 0,
        filters_applied: filters,
        persistence: 'postgresql_pgvector',
      };
    }

    // 2. Native PostgreSQL pgvector cosine similarity ranking (ONLY when real embeddings exist)
    let vectorUsed = false;
    let vectorModel = null;
    let embeddingStatus = mode === 'bm25' ? 'bm25_requested' : 'embeddings_unavailable';
    let embeddingError = null;
    const vectorRankMap = new Map();
    const vectorScoreMap = new Map();

    if (mode === 'bm25') {
      embeddingStatus = 'bm25_requested';
    } else if (embeddedInDb === 0) {
      embeddingStatus = 'no_embedded_chunks';
      embeddingError =
        'No stored pgvector embeddings exist for matching chunks. Falling back to BM25 lexical retrieval only.';
    } else if (!isGeminiConfigured()) {
      embeddingStatus = 'embeddings_unavailable';
      embeddingError =
        'GEMINI_API_KEY is not configured; cannot embed query for dense vector similarity. Falling back to BM25 lexical retrieval only.';
    } else {
      try {
        const qEmbed = await embedTexts([query]);
        if (qEmbed.status !== 'ok' || qEmbed.vectors.length !== 1) {
          embeddingStatus = qEmbed.status || 'embeddings_partial_or_failed';
          embeddingError =
            qEmbed.reason || 'Gemini query embedding returned incomplete results. Falling back to BM25.';
        } else {
          const vecLiteral = toVectorLiteral(qEmbed.vectors[0]);
          const qDims = qEmbed.vectors[0].length;
          if (!vecLiteral) {
            embeddingStatus = 'embeddings_invalid_vector';
            embeddingError = 'Query embedding contained non-numeric values. Falling back to BM25.';
          } else {
            const vecRows = await db
              .select({
                ...baseSelect,
                similarity: sql`1 - (${documentChunks.embedding} <=> ${vecLiteral}::vector)`.as('similarity'),
              })
              .from(documentChunks)
              .where(
                and(
                  whereClause,
                  isNotNull(documentChunks.embedding),
                  eq(documentChunks.embeddingDimensions, qDims),
                ),
              )
              .orderBy(sql`${documentChunks.embedding} <=> ${vecLiteral}::vector`)
              .limit(Math.max(safeTopK * 4, 60));

            const filteredVecRows = vecRows
              .map((r) => ({ mapped: mapRow(r), similarity: Number(r.similarity) || 0 }))
              .filter(({ mapped }) => matchesSecondaryFilters(mapped, filters));

            if (filteredVecRows.length) {
              filteredVecRows.forEach(({ mapped, similarity }, rank) => {
                if (!candidateMap.has(mapped.id)) candidateMap.set(mapped.id, mapped);
                vectorRankMap.set(mapped.id, rank + 1);
                vectorScoreMap.set(mapped.id, similarity);
              });
              vectorUsed = true;
              vectorModel = qEmbed.model || EMBEDDING_MODEL;
              embeddingStatus = 'ok';
            } else {
              embeddingStatus = 'embedding_dimension_mismatch';
              embeddingError = `Stored embeddings do not match query dimension (${qDims}). Falling back to BM25.`;
            }
          }
        }
      } catch (err) {
        embeddingStatus = 'embeddings_failed';
        embeddingError = `Vector similarity query failed: ${redactDbError(err)}. Falling back to BM25 lexical retrieval.`;
      }
    }

    const candidates = [...candidateMap.values()];
    if (!candidates.length) {
      return {
        results: [],
        retrieval_mode: 'no_candidates',
        bm25_engine: 'postgresql_fts_plus_bm25_rerank',
        semantic_search_active: false,
        vector_used: false,
        embedding_status: embeddingStatus,
        embedding_error: embeddingError,
        embedding_model: vectorModel,
        embedded_candidates: embeddedInDb,
        total_candidates: 0,
        filters_applied: filters,
        persistence: 'postgresql_pgvector',
      };
    }

    // 3. BM25 lexical reranking on bounded candidate set
    const queryTokens = tokenizeForSearch(query);
    const bm25Ranked = computeBm25Scores(queryTokens, candidates).sort((a, b) => b.score - a.score);
    const bm25RankMap = new Map();
    const bm25ScoreMap = new Map();
    bm25Ranked.forEach((item, rank) => {
      bm25RankMap.set(item.rec.id, rank + 1);
      bm25ScoreMap.set(item.rec.id, item.score);
    });

    // 4. Shared RRF hybrid scoring (k=60) + financial signals + deduplication
    const rankedPg = rankHybridRrf({
      candidates,
      bm25RankMap,
      bm25ScoreMap,
      vectorRankMap,
      vectorScoreMap,
      query,
      mode,
      vectorUsed,
      rrfK: 60,
    });
    const positive = rankedPg.filter((item) => item.combinedScore > 0);
    const hasNumericHits = rankedPg.some((item) => item.signals.matched_numbers.length > 0);
    const hydratedPg = (vectorUsed ? rankedPg : positive.length ? positive : rankedPg).map(({ rec, bm25Score, vectorScore, signals, combinedScore }) => {
      const evidenceMeta = hydrateChunkEvidence(rec);
      return {
        id: rec.id,
        document_id: rec.document_id,
        source: rec.source,
        section: rec.section,
        section_heading: rec.section_heading,
        section_type: rec.section_type,
        page: rec.page,
        sheet: rec.sheet,
        company_name: rec.company_name,
        periods: rec.periods,
        reporting_scope: rec.reporting_scope,
        is_table: rec.is_table,
        ...evidenceMeta,
        text: rec.text,
        score: Math.round(combinedScore * 10000) / 10000,
        bm25_score: Math.round(bm25Score * 10000) / 10000,
        exact_numeric_score: signals.exact_numeric_score,
        matched_numbers: signals.matched_numbers,
        matched_periods: signals.matched_periods,
        matched_metric_phrases: signals.matched_metric_phrases,
        scope_match: signals.scope_match,
        table_boost: signals.table_boost,
        cosine_similarity: vectorScore !== null ? Math.round(vectorScore * 10000) / 10000 : null,
      };
    });
    const { results: dedupedPg, duplicates_removed: duplicatesRemovedPg } = deduplicateSearchResults(hydratedPg);
    const results = dedupedPg.slice(0, safeTopK);

    const pgOut = {
      results,
      retrieval_mode: vectorUsed
        ? mode === 'vector'
          ? 'dense_vector_cosine'
          : 'hybrid_vector_bm25_numeric_rrf'
        : hasNumericHits
          ? 'bm25_numeric_lexical'
          : 'bm25_lexical_only',
      bm25_engine: 'postgresql_fts_plus_bm25_numeric_rerank',
      fts_prefilter_used: ftsUsed,
      semantic_search_active: vectorUsed,
      vector_used: vectorUsed,
      exact_numeric_matches: results.reduce((sum, r) => sum + (r.matched_numbers?.length || 0), 0),
      duplicates_removed: duplicatesRemovedPg,
      embedding_status: embeddingStatus,
      embedding_error: embeddingError,
      embedding_model: vectorModel,
      embedded_candidates: embeddedInDb,
      total_candidates: candidates.length,
      total_matching_in_db: totalMatchingInDb,
      filters_applied: filters,
      persistence: 'postgresql_pgvector',
      cache_hit: false,
    };
    appCache.set(retrievalCacheKey, pgOut, { namespace: 'retrieval', userId: uid, docId: scopedDocId || 'all_docs' });
    return pgOut;
  }

  async getDocumentChunks(userId, documentId) {
    const uid = assertValidUserId(userId);
    if (!isDbConfigured) {
      return [...memChunks.values()]
        .filter((r) => r.user_id === uid && r.document_id === String(documentId))
        .sort((a, b) => a.chunk_index - b.chunk_index);
    }
    const rows = await db
      .select({
        id: documentChunks.id,
        userId: documentChunks.userId,
        documentId: documentChunks.documentId,
        source: documentChunks.source,
        section: documentChunks.section,
        sectionHeading: documentChunks.sectionHeading,
        sectionType: documentChunks.sectionType,
        page: documentChunks.page,
        sheet: documentChunks.sheet,
        companyName: documentChunks.companyName,
        periodsJson: documentChunks.periodsJson,
        reportingScope: documentChunks.reportingScope,
        isTable: documentChunks.isTable,
        chunkType: documentChunks.chunkType,
        tableId: documentChunks.tableId,
        tableTitle: documentChunks.tableTitle,
        tableGroupId: documentChunks.tableGroupId,
        continuedFromPage: documentChunks.continuedFromPage,
        rowHeadingsJson: documentChunks.rowHeadingsJson,
        columnHeadingsJson: documentChunks.columnHeadingsJson,
        rowLabel: documentChunks.rowLabel,
        columnLabel: documentChunks.columnLabel,
        originalValue: documentChunks.originalValue,
        metricCode: documentChunks.metricCode,
        sourceType: documentChunks.sourceType,
        extractionConfidence: documentChunks.extractionConfidence,
        evidenceAuthority: documentChunks.evidenceAuthority,
        valueType: documentChunks.valueType,
        currency: documentChunks.currency,
        unit: documentChunks.unit,
        chunkIndex: documentChunks.chunkIndex,
        text: documentChunks.text,
        tokensJson: documentChunks.tokensJson,
        embeddingModel: documentChunks.embeddingModel,
        embeddingDimensions: documentChunks.embeddingDimensions,
      })
      .from(documentChunks)
      .where(and(eq(documentChunks.userId, uid), eq(documentChunks.documentId, String(documentId))))
      .orderBy(asc(documentChunks.chunkIndex));
    return rows.map(mapRow);
  }

  async stats(userId) {
    const uid = assertValidUserId(userId);
    if (!isDbConfigured) {
      const userRecs = [...memChunks.values()].filter((r) => r.user_id === uid);
      const docs = new Set(userRecs.map((r) => r.document_id));
      return {
        persistence: 'in_memory_fallback',
        store_table: 'memory',
        pgvector_enabled: false,
        total_chunks: userRecs.length,
        embedded_chunks: 0,
        indexed_documents: docs.size,
        embedding_models: [],
        embeddings_configured: isGeminiConfigured(),
      };
    }
    const rows = await db
      .select({
        total_chunks: sql`count(*)::int`,
        embedded_chunks: sql`count(${documentChunks.embedding})::int`,
        indexed_documents: sql`count(distinct ${documentChunks.documentId})::int`,
      })
      .from(documentChunks)
      .where(eq(documentChunks.userId, uid));

    const modelRows = await db
      .select({ model: documentChunks.embeddingModel })
      .from(documentChunks)
      .where(and(eq(documentChunks.userId, uid), isNotNull(documentChunks.embeddingModel)))
      .groupBy(documentChunks.embeddingModel);

    return {
      persistence: 'postgresql_pgvector',
      store_table: 'document_chunks',
      pgvector_enabled: true,
      total_chunks: Number(rows[0]?.total_chunks) || 0,
      embedded_chunks: Number(rows[0]?.embedded_chunks) || 0,
      indexed_documents: Number(rows[0]?.indexed_documents) || 0,
      embedding_models: modelRows.map((r) => r.model).filter(Boolean),
      embeddings_configured: isGeminiConfigured(),
    };
  }

  // Non-destructive one-time importer if legacy data/vector_store.json contains records
  async migrateLegacyFileForUser(userId) {
    const uid = assertValidUserId(userId);
    if (!fs.existsSync(LEGACY_STORE_PATH)) return { imported: 0, skipped: true };
    const parsed = JSON.parse(fs.readFileSync(LEGACY_STORE_PATH, 'utf8'));
    const legacy = Array.isArray(parsed?.records) ? parsed.records : [];
    if (!legacy.length) return { imported: 0, skipped: true };

    const rows = legacy.map((r, idx) => {
      const vec = Array.isArray(r.embedding) && r.embedding.length ? r.embedding : null;
      return {
        id: `${uid}::${r.document_id}::${r.chunk_index ?? idx}`,
        userId: uid,
        documentId: String(r.document_id),
        source: String(r.source || 'Uploaded document'),
        section: String(r.section || 'Document'),
        sectionHeading: String(r.section_heading || ''),
        sectionType: String(r.section_type || 'general').toLowerCase(),
        page: Number.isInteger(Number(r.page)) && r.page !== null ? Number(r.page) : null,
        sheet: r.sheet ? String(r.sheet) : null,
        companyName: r.company_name ? String(r.company_name) : null,
        periodsJson: Array.isArray(r.periods) ? r.periods.map(String) : [],
        reportingScope: String(r.reporting_scope || 'unknown').toLowerCase(),
        isTable: Boolean(r.is_table),
        chunkIndex: Number(r.chunk_index) || idx,
        text: String(r.text || ''),
        tokensJson: Array.isArray(r.tokens) ? r.tokens.map(String) : tokenizeForSearch(r.text || ''),
        embedding: vec,
        embeddingModel: vec ? r.embedding_model || null : null,
        embeddingDimensions: vec ? vec.length : null,
      };
    });

    for (let i = 0; i < rows.length; i += 100) {
      await db.insert(documentChunks).values(rows.slice(i, i + 100)).onConflictDoNothing();
    }
    return { imported: rows.length, skipped: false };
  }
}

export const vectorStore = new PostgresVectorStore();
