// Permanent PostgreSQL + pgvector document chunk & embedding store.
// Strictly user-isolated (user_id required on every operation — fail-closed).
// Truthfully reports retrieval_mode, semantic_search_active, embedding_status, and embedding_error.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, gte, isNotNull, lte, sql } from 'drizzle-orm';
import { db, isDbConfigured } from '../src/db/index.ts';
import { documentChunks } from '../src/db/schema.ts';
import { embedTexts, embedTextsWithProgress, isGeminiConfigured, EMBEDDING_MODEL } from './geminiClient.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LEGACY_STORE_PATH = path.resolve(__dirname, '..', 'data', 'vector_store.json');

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'our', 'their', 'its', 'which', 'into',
  'over', 'under', 'been', 'will', 'also', 'such', 'than', 'then', 'about',
]);

export function tokenizeForSearch(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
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

class PostgresVectorStore {
  async deleteDocument(userId, documentId) {
    const uid = assertValidUserId(userId);
    const docId = String(documentId || '').trim();
    if (!docId) return 0;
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

    if (options.embedFn || isGeminiConfigured()) {
      try {
        const res = await embedTextsWithProgress(
          chunks.map((c) => `${c.section_heading || ''}\n${c.text || ''}`.trim()),
          {
            batchSize: options.batchSize ?? 32,
            maxRetries: options.maxRetries ?? 2,
            baseDelayMs: options.baseDelayMs ?? 200,
            maxDelayMs: options.maxDelayMs ?? 2000,
            embedFn: options.embedFn || null,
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
    } else {
      embeddingError =
        'GEMINI_API_KEY is not configured; chunks stored in PostgreSQL for BM25 lexical retrieval only (semantic vector search inactive).';
    }

    const values = chunks.map((chunk, idx) => {
      const vec = Array.isArray(vectors[idx]) && vectors[idx].length ? vectors[idx] : null;
      return {
        id: `${uid}::${docId}::${idx}`,
        userId: uid,
        documentId: docId,
        source: String(chunk.source || 'Uploaded document'),
        section: String(
          chunk.section ||
            (chunk.page ? `Page ${chunk.page}` : chunk.sheet ? `Sheet: ${chunk.sheet}` : 'Document'),
        ),
        sectionHeading: String(chunk.section_heading || ''),
        sectionType: String(chunk.section_type || 'general').toLowerCase(),
        page: Number.isInteger(Number(chunk.page)) && chunk.page !== null ? Number(chunk.page) : null,
        sheet: chunk.sheet ? String(chunk.sheet) : null,
        companyName: chunk.company_name ? String(chunk.company_name) : null,
        periodsJson: Array.isArray(chunk.periods) ? chunk.periods.map(String) : [],
        reportingScope: String(chunk.reporting_scope || 'unknown').toLowerCase(),
        isTable: Boolean(chunk.is_table),
        chunkIndex: idx,
        text: String(chunk.text || ''),
        tokensJson: tokenizeForSearch(`${chunk.section_heading || ''} ${chunk.text || ''}`),
        embedding: vec,
        embeddingModel: vec ? embeddingModel : null,
        embeddingDimensions: vec ? vec.length : null,
      };
    });

    if (!isDbConfigured) {
      await this.deleteDocument(uid, docId);
      for (const v of values) {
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

  async search(query, { userId, filters = {}, topK = 6, mode = 'hybrid' } = {}) {
    const uid = assertValidUserId(userId);
    const safeTopK = Math.max(1, Math.min(Number(topK) || 6, 30));

    if (!isDbConfigured) {
      const docId = filters.document_id || filters.execution_id || null;
      const candidates = [...memChunks.values()].filter((rec) => {
        if (rec.user_id !== uid) return false;
        if (docId && rec.document_id !== String(docId)) return false;
        if (filters.reporting_scope && rec.reporting_scope !== String(filters.reporting_scope).trim().toLowerCase()) return false;
        if (filters.section_type && rec.section_type !== String(filters.section_type).trim().toLowerCase()) return false;
        if (Number.isFinite(Number(filters.page_min)) && (rec.page == null || rec.page < Number(filters.page_min))) return false;
        if (Number.isFinite(Number(filters.page_max)) && (rec.page == null || rec.page > Number(filters.page_max))) return false;
        return matchesSecondaryFilters(rec, filters);
      });
      if (!candidates.length) {
        return {
          results: [],
          retrieval_mode: 'no_candidates',
          bm25_engine: 'in_memory_bm25',
          semantic_search_active: false,
          vector_used: false,
          embedding_status: 'in_memory_fallback',
          embedding_error: 'PostgreSQL is not configured; using in-memory BM25 lexical retrieval.',
          embedding_model: null,
          embedded_candidates: 0,
          total_candidates: 0,
          filters_applied: filters,
          persistence: 'in_memory_fallback',
        };
      }
      const queryTokens = tokenizeForSearch(query);
      const ranked = computeBm25Scores(queryTokens, candidates)
        .sort((a, b) => b.score - a.score);
      const positive = ranked.filter((item) => item.score > 0);
      const results = (positive.length ? positive : ranked).slice(0, safeTopK).map(({ rec, score }) => ({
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
        text: rec.text,
        score: Math.round(score * 10000) / 10000,
        bm25_score: Math.round(score * 10000) / 10000,
        cosine_similarity: null,
      }));
      return {
        results,
        retrieval_mode: 'bm25_lexical_only',
        bm25_engine: 'in_memory_bm25',
        fts_prefilter_used: false,
        semantic_search_active: false,
        vector_used: false,
        embedding_status: 'in_memory_fallback',
        embedding_error: 'PostgreSQL is not configured; using in-memory BM25 lexical retrieval.',
        embedding_model: null,
        embedded_candidates: 0,
        total_candidates: candidates.length,
        total_matching_in_db: candidates.length,
        filters_applied: filters,
        persistence: 'in_memory_fallback',
      };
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
        embeddingError = `Vector similarity query failed: ${err.message}. Falling back to BM25 lexical retrieval.`;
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

    // 4. Truthful scoring: dense cosine, RRF hybrid (k=60), or BM25-only fallback
    const rrfK = 60;
    const scored = candidates.map((rec) => {
      const bm25Score = bm25ScoreMap.get(rec.id) || 0;
      const vectorScore = vectorScoreMap.get(rec.id) ?? null;
      let combinedScore = 0;

      if (vectorUsed && mode === 'vector') {
        combinedScore = vectorScore ?? 0;
      } else if (vectorUsed) {
        const vRank = vectorRankMap.get(rec.id);
        const lRank = bm25RankMap.get(rec.id);
        combinedScore =
          (vRank ? 1 / (rrfK + vRank) : 0) +
          (lRank && bm25Score > 0 ? 1 / (rrfK + lRank) : 0);
      } else {
        combinedScore = bm25Score;
      }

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
        text: rec.text,
        score: Math.round(combinedScore * 10000) / 10000,
        bm25_score: Math.round(bm25Score * 10000) / 10000,
        cosine_similarity: vectorScore !== null ? Math.round(vectorScore * 10000) / 10000 : null,
      };
    });

    scored.sort((a, b) => b.score - a.score);
    const positive = scored.filter((item) => item.score > 0);
    const results = (vectorUsed ? scored : positive.length ? positive : scored).slice(0, safeTopK);

    return {
      results,
      retrieval_mode: vectorUsed
        ? mode === 'vector'
          ? 'dense_vector_cosine'
          : 'hybrid_vector_bm25_rrf'
        : 'bm25_lexical_only',
      bm25_engine: 'postgresql_fts_plus_bm25_rerank',
      fts_prefilter_used: ftsUsed,
      semantic_search_active: vectorUsed,
      vector_used: vectorUsed,
      embedding_status: embeddingStatus,
      embedding_error: embeddingError,
      embedding_model: vectorModel,
      embedded_candidates: embeddedInDb,
      total_candidates: candidates.length,
      total_matching_in_db: totalMatchingInDb,
      filters_applied: filters,
      persistence: 'postgresql_pgvector',
    };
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
