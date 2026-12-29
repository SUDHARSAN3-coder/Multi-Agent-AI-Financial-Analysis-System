import crypto from 'node:crypto';
import { and, asc, desc, eq, gte, sql } from 'drizzle-orm';
import { db, redactDbError } from './index.ts';
import {
  aiEvaluationRuns,
  aiExecutionHistory,
  analysisExecutions,
  chatConversations,
  chatMessages,
  companies,
  companyComparisons,
  disagreementReviews,
  documentUsageStats,
  documents,
  evidenceReferences,
  extractedMetrics,
  generatedReports,
  researchSessions,
  riskFindings,
} from './schema.ts';

function wrapDbError(context: string, error: unknown): never {
  console.error(`Database error [${context}]:`, redactDbError(error));
  throw new Error('Database operation failed. Please try again later.', { cause: error });
}

function assertValidOwnerId(userId: number | null | undefined, context: string): number {
  const numeric = Number(userId);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new Error(`Authenticated userId is required for ${context}.`);
  }
  return numeric;
}

function normalizeCompanyName(name: string): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function toIso(value: Date | string | null | undefined): string {
  if (!value) return new Date().toISOString();
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function formatSession(row: typeof researchSessions.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    created_at: toIso(row.createdAt),
    updated_at: toIso(row.updatedAt),
  };
}

function formatDocument(row: typeof documents.$inferSelect) {
  return {
    id: row.id,
    session_id: row.sessionId,
    execution_id: row.executionId,
    title: row.title,
    company: row.company,
    document_type: row.documentType,
    fiscal_year: row.fiscalYear,
    fiscal_period: row.fiscalPeriod,
    file_name: row.fileName,
    file_size: row.fileSize,
    file_mime_type: row.fileMimeType,
    source: row.source,
    status: row.status,
    notes: row.notes,
    created_at: toIso(row.createdAt),
  };
}

// ------------------------------------------------------------
// Companies
// ------------------------------------------------------------
export async function upsertCompany(
  userId: number,
  name: string | null | undefined,
  defaultCurrency?: string | null,
): Promise<number | null> {
  const clean = String(name || '').trim();
  if (!clean) return null;
  const normalized = normalizeCompanyName(clean);
  if (!normalized) return null;
  try {
    const rows = await db
      .insert(companies)
      .values({
        userId,
        name: clean.slice(0, 160),
        normalizedName: normalized,
        defaultCurrency: defaultCurrency ?? null,
      })
      .onConflictDoUpdate({
        target: [companies.userId, companies.normalizedName],
        set: {
          name: clean.slice(0, 160),
          defaultCurrency: defaultCurrency ?? null,
          updatedAt: new Date(),
        },
      })
      .returning({ id: companies.id });
    return rows[0]?.id ?? null;
  } catch (error) {
    wrapDbError('upsertCompany', error);
  }
}

// ------------------------------------------------------------
// Research Sessions
// ------------------------------------------------------------
export async function createSessionRecord(
  userId: number,
  name: string,
  description: string | null = null,
) {
  try {
    const now = new Date();
    const rows = await db
      .insert(researchSessions)
      .values({
        id: crypto.randomUUID(),
        userId,
        name: name.slice(0, 160),
        description,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return formatSession(rows[0]);
  } catch (error) {
    wrapDbError('createSessionRecord', error);
  }
}

export async function listSessionRecords(userId: number) {
  try {
    const rows = await db
      .select()
      .from(researchSessions)
      .where(eq(researchSessions.userId, userId))
      .orderBy(desc(researchSessions.updatedAt));
    return rows.map(formatSession);
  } catch (error) {
    wrapDbError('listSessionRecords', error);
  }
}

export async function getSessionRecord(userId: number, sessionId: string) {
  try {
    const rows = await db
      .select()
      .from(researchSessions)
      .where(and(eq(researchSessions.id, sessionId), eq(researchSessions.userId, userId)))
      .limit(1);
    return rows[0] ? formatSession(rows[0]) : null;
  } catch (error) {
    wrapDbError('getSessionRecord', error);
  }
}

export async function updateSessionRecord(
  userId: number,
  sessionId: string,
  updates: { name?: string; description?: string | null; status?: string },
) {
  try {
    const patch: Partial<typeof researchSessions.$inferInsert> = {
      updatedAt: new Date(),
    };
    if (typeof updates.name === 'string' && updates.name.trim()) {
      patch.name = updates.name.trim().slice(0, 160);
    }
    if (updates.description !== undefined) patch.description = updates.description;
    if (typeof updates.status === 'string') patch.status = updates.status;

    const rows = await db
      .update(researchSessions)
      .set(patch)
      .where(and(eq(researchSessions.id, sessionId), eq(researchSessions.userId, userId)))
      .returning();
    return rows[0] ? formatSession(rows[0]) : null;
  } catch (error) {
    wrapDbError('updateSessionRecord', error);
  }
}

export async function deleteSessionRecord(userId: number, sessionId: string): Promise<boolean> {
  try {
    const rows = await db
      .delete(researchSessions)
      .where(and(eq(researchSessions.id, sessionId), eq(researchSessions.userId, userId)))
      .returning({ id: researchSessions.id });
    return rows.length > 0;
  } catch (error) {
    wrapDbError('deleteSessionRecord', error);
  }
}

// ------------------------------------------------------------
// Documents Metadata
// ------------------------------------------------------------
export async function createDocumentRecord(
  userId: number,
  sessionId: string,
  payload: Record<string, unknown>,
) {
  try {
    const session = await getSessionRecord(userId, sessionId);
    if (!session) return null;

    const companyName = String(payload.company || '').trim().slice(0, 160);
    const companyId = companyName ? await upsertCompany(userId, companyName) : null;
    const executionId = payload.execution_id ? String(payload.execution_id) : null;

    const validExecutionId =
      executionId && (await getExecutionRecord(userId, executionId)) ? executionId : null;

    const fileName = String(payload.file_name || payload.title || '').trim().slice(0, 255);
    const rows = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(documents)
        .values({
          id: crypto.randomUUID(),
          userId,
          sessionId,
          companyId,
          executionId: validExecutionId,
          title: String(payload.title || fileName).slice(0, 200),
          company: companyName,
          documentType: String(payload.document_type || 'other').slice(0, 60),
          fiscalYear: String(payload.fiscal_year || '').slice(0, 20),
          fiscalPeriod: String(payload.fiscal_period || 'FY').slice(0, 20),
          fileName,
          fileSize: Number(payload.file_size) || 0,
          fileMimeType: String(payload.file_mime_type || '').slice(0, 120),
          source: String(payload.source || '').slice(0, 500),
          status: String(payload.status || 'pending').slice(0, 30),
          notes: payload.notes ? String(payload.notes) : null,
        })
        .returning();

      await tx
        .update(researchSessions)
        .set({ updatedAt: new Date() })
        .where(and(eq(researchSessions.id, sessionId), eq(researchSessions.userId, userId)));

      return inserted;
    });

    return formatDocument(rows[0]);
  } catch (error) {
    wrapDbError('createDocumentRecord', error);
  }
}

export async function listSessionDocumentRecords(userId: number, sessionId: string) {
  try {
    const session = await getSessionRecord(userId, sessionId);
    if (!session) return null;

    const rows = await db
      .select()
      .from(documents)
      .where(and(eq(documents.sessionId, sessionId), eq(documents.userId, userId)))
      .orderBy(desc(documents.createdAt));
    return rows.map(formatDocument);
  } catch (error) {
    wrapDbError('listSessionDocumentRecords', error);
  }
}

export async function deleteDocumentRecord(userId: number, documentId: string): Promise<boolean> {
  try {
    const rows = await db
      .delete(documents)
      .where(and(eq(documents.id, documentId), eq(documents.userId, userId)))
      .returning({ id: documents.id });
    return rows.length > 0;
  } catch (error) {
    wrapDbError('deleteDocumentRecord', error);
  }
}

// ------------------------------------------------------------
// Analysis Executions (+ Metrics, Evidence, Risks)
// ------------------------------------------------------------
export async function saveExecutionRecord(
  userId: number,
  executionId: string,
  result: Record<string, any>,
  contentHash: string | null = null,
  sessionId: string | null = null,
) {
  try {
    const docMeta = (result.document_metadata || {}) as Record<string, any>;
    const companyName = docMeta.company_name || docMeta.company || result.company_name || null;
    const validated = (result.validated_extraction || result.extraction || {}) as Record<string, any>;
    const metricsList = Array.isArray(validated.metrics) ? validated.metrics : [];
    const defaultCurrency = metricsList.find((m: any) => m?.currency)?.currency || null;
    const companyId = companyName ? await upsertCompany(userId, String(companyName), defaultCurrency) : null;
    const validSessionId =
      sessionId && (await getSessionRecord(userId, sessionId)) ? sessionId : null;

    const uploadTs = result.upload_timestamp ? new Date(result.upload_timestamp) : new Date();
    const now = new Date();

    await db.transaction(async (tx) => {
      // Verify ownership BEFORE updating or deleting normalized child rows
      const existingOwner = await tx
        .select({ userId: analysisExecutions.userId })
        .from(analysisExecutions)
        .where(eq(analysisExecutions.executionId, executionId))
        .limit(1);
      if (existingOwner[0] && existingOwner[0].userId !== userId) {
        const forbidden = new Error('Execution ID belongs to another user.');
        (forbidden as Error & { status?: number }).status = 403;
        throw forbidden;
      }

      await tx
        .insert(analysisExecutions)
        .values({
          executionId,
          userId,
          companyId,
          sessionId: validSessionId,
          filename: String(result.filename || 'Uploaded document'),
          contentHash: contentHash || null,
          fileType: result.file_type ? String(result.file_type) : null,
          characterCount: Number.isFinite(Number(result.character_count))
            ? Number(result.character_count)
            : null,
          status: String(result.status || 'partial'),
          orchestrationStatus: String(result.orchestration_status || result.status || 'partial'),
          extractionStatus: result.extraction_status ? String(result.extraction_status) : null,
          validationStatus: result.validation_status ? String(result.validation_status) : null,
          financialAnalysisStatus: result.financial_analysis_status
            ? String(result.financial_analysis_status)
            : null,
          redFlagStatus: result.red_flag_status ? String(result.red_flag_status) : null,
          evaluationStatus: result.evaluation_status ? String(result.evaluation_status) : null,
          ragStatus: result.rag_status ? String(result.rag_status) : null,
          reportStatus: String(result.report_status || 'available'),
          analysisText: result.analysis ? String(result.analysis) : null,
          documentMetadataJson: docMeta,
          resultJson: result,
          uploadTimestamp: Number.isNaN(uploadTs.getTime()) ? now : uploadTs,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: analysisExecutions.executionId,
          set: {
            companyId,
            sessionId: validSessionId ?? sql`${analysisExecutions.sessionId}`,
            filename: String(result.filename || 'Uploaded document'),
            contentHash: contentHash || null,
            status: String(result.status || 'partial'),
            orchestrationStatus: String(result.orchestration_status || result.status || 'partial'),
            extractionStatus: result.extraction_status ? String(result.extraction_status) : null,
            validationStatus: result.validation_status ? String(result.validation_status) : null,
            financialAnalysisStatus: result.financial_analysis_status
              ? String(result.financial_analysis_status)
              : null,
            redFlagStatus: result.red_flag_status ? String(result.red_flag_status) : null,
            evaluationStatus: result.evaluation_status ? String(result.evaluation_status) : null,
            ragStatus: result.rag_status ? String(result.rag_status) : null,
            analysisText: result.analysis ? String(result.analysis) : null,
            documentMetadataJson: docMeta,
            resultJson: result,
            uploadTimestamp: Number.isNaN(uploadTs.getTime()) ? now : uploadTs,
            updatedAt: now,
          },
          setWhere: eq(analysisExecutions.userId, userId),
        });

      // Refresh normalized child rows cleanly within the same transaction
      await tx.delete(evidenceReferences).where(eq(evidenceReferences.executionId, executionId));
      await tx.delete(extractedMetrics).where(eq(extractedMetrics.executionId, executionId));
      await tx.delete(riskFindings).where(eq(riskFindings.executionId, executionId));

      if (metricsList.length) {
        const metricRows = await tx
          .insert(extractedMetrics)
          .values(
            metricsList.map((m: any) => ({
              executionId,
              companyId,
              metricName: String(m.name || 'unknown'),
              metricValueNumeric: Number.isFinite(Number(m.value)) ? Number(m.value) : null,
              originalValue: m.original_value != null ? String(m.original_value) : null,
              currency: m.currency ? String(m.currency) : null,
              unit: m.unit ? String(m.unit) : null,
              period: m.period ? String(m.period) : null,
              reportingScope: m.reporting_scope ? String(m.reporting_scope) : null,
              page: Number.isInteger(Number(m.page)) ? Number(m.page) : null,
              sheet: m.sheet ? String(m.sheet) : null,
              sectionType: m.section_type ? String(m.section_type) : null,
              verificationStatus: m.verification_status ? String(m.verification_status) : null,
              evidenceSnippet: m.evidence ? String(m.evidence).slice(0, 1500) : null,
              source: m.source ? String(m.source) : String(result.filename || ''),
              numberingFormat: m.numbering_format ? String(m.numbering_format) : null,
            })),
          )
          .returning({ id: extractedMetrics.id });

        const evidenceValues = metricsList
          .map((m: any, idx: number) => {
            if (!m.evidence && !m.page && !m.sheet) return null;
            return {
              executionId,
              metricId: metricRows[idx]?.id ?? null,
              entityType: 'metric',
              entityKey: String(m.name || ''),
              source: m.source ? String(m.source) : String(result.filename || ''),
              page: Number.isInteger(Number(m.page)) ? Number(m.page) : null,
              sheet: m.sheet ? String(m.sheet) : null,
              sectionHeading: m.section_heading ? String(m.section_heading) : null,
              sectionType: m.section_type ? String(m.section_type) : null,
              snippet: m.evidence ? String(m.evidence).slice(0, 1500) : null,
              period: m.period ? String(m.period) : null,
              reportingScope: m.reporting_scope ? String(m.reporting_scope) : null,
              verified:
                m.verification_status === 'verified' || m.verification_status === 'exact_match',
            };
          })
          .filter(Boolean) as Array<typeof evidenceReferences.$inferInsert>;

        if (evidenceValues.length) {
          await tx.insert(evidenceReferences).values(evidenceValues);
        }
      }

      const risksList: any[] =
        Array.isArray(result.risk_analysis?.findings_8part) && result.risk_analysis.findings_8part.length
          ? result.risk_analysis.findings_8part
          : Array.isArray(result.red_flags?.findings)
            ? result.red_flags.findings
            : [];

      if (risksList.length) {
        await tx.insert(riskFindings).values(
          risksList.map((f: any) => ({
            executionId,
            code: f.code ? String(f.code) : null,
            category: f.category ? String(f.category) : null,
            title: String(f.title || f.code || 'Risk finding'),
            severity: String(f.severity || 'medium'),
            explanation: f.explanation || f.framework?.what ? String(f.explanation || f.framework?.what) : null,
            frameworkJson: f.framework ? (f.framework as Record<string, unknown>) : null,
            evidenceText:
              typeof f.evidence === 'string'
                ? f.evidence.slice(0, 1500)
                : f.framework?.evidence
                  ? String(f.framework.evidence).slice(0, 1500)
                  : null,
            source: f.sources?.[0]?.source ? String(f.sources[0].source) : String(result.filename || ''),
            page: Number.isInteger(Number(f.sources?.[0]?.page)) ? Number(f.sources[0].page) : null,
            sheet: f.sources?.[0]?.sheet ? String(f.sources[0].sheet) : null,
            period: f.period || f.sources?.[0]?.period ? String(f.period || f.sources?.[0]?.period) : null,
            reportingScope: f.reporting_scope ? String(f.reporting_scope) : null,
          })),
        );
      }
    });
  } catch (error) {
    if ((error as Error & { status?: number })?.status === 403) throw error;
    wrapDbError('saveExecutionRecord', error);
  }
}

export async function getExecutionRecord(userId: number, executionId: string) {
  try {
    const rows = await db
      .select({ resultJson: analysisExecutions.resultJson })
      .from(analysisExecutions)
      .where(
        and(eq(analysisExecutions.executionId, executionId), eq(analysisExecutions.userId, userId)),
      )
      .limit(1);
    return (rows[0]?.resultJson as Record<string, any>) || null;
  } catch (error) {
    wrapDbError('getExecutionRecord', error);
  }
}

export async function getLatestExecutionRecord(userId: number) {
  try {
    const rows = await db
      .select({ resultJson: analysisExecutions.resultJson })
      .from(analysisExecutions)
      .where(eq(analysisExecutions.userId, userId))
      .orderBy(desc(analysisExecutions.updatedAt))
      .limit(1);
    return (rows[0]?.resultJson as Record<string, any>) || null;
  } catch (error) {
    wrapDbError('getLatestExecutionRecord', error);
  }
}

export async function listExecutionRecords(userId: number, limit = 100) {
  try {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
    const rows = await db
      .select({ resultJson: analysisExecutions.resultJson })
      .from(analysisExecutions)
      .where(eq(analysisExecutions.userId, userId))
      .orderBy(desc(analysisExecutions.updatedAt))
      .limit(safeLimit);
    return rows.map((r) => r.resultJson as Record<string, any>).filter(Boolean);
  } catch (error) {
    wrapDbError('listExecutionRecords', error);
  }
}

export async function getExecutionByHash(userId: number, contentHash: string) {
  try {
    const rows = await db
      .select({ resultJson: analysisExecutions.resultJson })
      .from(analysisExecutions)
      .where(
        and(eq(analysisExecutions.userId, userId), eq(analysisExecutions.contentHash, contentHash)),
      )
      .limit(1);
    return (rows[0]?.resultJson as Record<string, any>) || null;
  } catch (error) {
    wrapDbError('getExecutionByHash', error);
  }
}

// ------------------------------------------------------------
// Comparisons
// ------------------------------------------------------------
export async function saveComparisonRecord(
  userId: number,
  result: Record<string, any>,
  comparisonId: string | null = null,
): Promise<string> {
  const id = comparisonId || crypto.randomUUID();
  const createdAt = result.created_at ? new Date(result.created_at) : new Date();
  const stored = {
    ...result,
    comparison_id: id,
    created_at: Number.isNaN(createdAt.getTime()) ? new Date().toISOString() : createdAt.toISOString(),
  };

  try {
    const docIds = Array.isArray(result.document_ids) ? result.document_ids : [];
    const leftId = result.configuration?.execution_id || docIds[0] || null;
    const rightId = docIds[1] || null;

    const validLeft =
      leftId && (await getExecutionRecord(userId, String(leftId))) ? String(leftId) : null;
    const validRight =
      rightId && (await getExecutionRecord(userId, String(rightId))) ? String(rightId) : null;

    const updated = await db
      .insert(companyComparisons)
      .values({
        comparisonId: id,
        userId,
        comparisonKind: String(result.comparison_kind || 'peer'),
        leftExecutionId: validLeft,
        rightExecutionId: validRight,
        period: result.configuration?.period ? String(result.configuration.period) : null,
        previousPeriod: result.previous_period ? String(result.previous_period) : null,
        currentPeriod: result.current_period ? String(result.current_period) : null,
        scope: result.configuration?.scope ? String(result.configuration.scope) : null,
        status: result.status ? String(result.status) : null,
        resultJson: stored,
        createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt,
      })
      .onConflictDoUpdate({
        target: companyComparisons.comparisonId,
        set: {
          resultJson: stored,
          status: result.status ? String(result.status) : null,
          createdAt: new Date(),
        },
        setWhere: eq(companyComparisons.userId, userId),
      })
      .returning({ comparisonId: companyComparisons.comparisonId });

    if (!updated.length) {
      const forbidden = new Error('Comparison ID belongs to another user.');
      (forbidden as Error & { status?: number }).status = 403;
      throw forbidden;
    }
    return id;
  } catch (error) {
    if ((error as Error & { status?: number })?.status === 403) throw error;
    wrapDbError('saveComparisonRecord', error);
  }
}

export async function getComparisonRecord(userId: number, comparisonId: string) {
  try {
    const rows = await db
      .select({ resultJson: companyComparisons.resultJson })
      .from(companyComparisons)
      .where(
        and(eq(companyComparisons.comparisonId, comparisonId), eq(companyComparisons.userId, userId)),
      )
      .limit(1);
    return (rows[0]?.resultJson as Record<string, any>) || null;
  } catch (error) {
    wrapDbError('getComparisonRecord', error);
  }
}

export async function listComparisonRecords(
  userId: number,
  { comparisonKind = null, limit = 50 }: { comparisonKind?: string | null; limit?: number } = {},
) {
  try {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    const whereClause = comparisonKind
      ? and(
          eq(companyComparisons.userId, userId),
          eq(companyComparisons.comparisonKind, comparisonKind),
        )
      : eq(companyComparisons.userId, userId);

    const rows = await db
      .select({ resultJson: companyComparisons.resultJson })
      .from(companyComparisons)
      .where(whereClause)
      .orderBy(desc(companyComparisons.createdAt))
      .limit(safeLimit);
    return rows.map((r) => r.resultJson as Record<string, any>).filter(Boolean);
  } catch (error) {
    wrapDbError('listComparisonRecords', error);
  }
}

// ------------------------------------------------------------
// Persistent Research Chat Conversations & Messages
// ------------------------------------------------------------
export async function getChatHistoryMessages(userId: number, executionId: string) {
  try {
    const convRows = await db
      .select({ id: chatConversations.id })
      .from(chatConversations)
      .where(
        and(eq(chatConversations.userId, userId), eq(chatConversations.executionId, executionId)),
      )
      .limit(1);
    if (!convRows[0]) return [];

    const msgs = await db
      .select()
      .from(chatMessages)
      .where(eq(chatMessages.conversationId, convRows[0].id))
      .orderBy(asc(chatMessages.id));

    return msgs.map((m) => ({
      role: m.role,
      content: m.content,
      provider: m.provider || undefined,
      citations: m.citationsJson || undefined,
      created_at: toIso(m.createdAt),
    }));
  } catch (error) {
    wrapDbError('getChatHistoryMessages', error);
  }
}

export async function appendChatTurn(
  userId: number,
  executionId: string,
  userQuestion: string,
  assistantAnswer: string,
  provider: string,
  citations: Array<Record<string, unknown>>,
) {
  try {
    await db.transaction(async (tx) => {
      const existing = await tx
        .select({ id: chatConversations.id })
        .from(chatConversations)
        .where(
          and(eq(chatConversations.userId, userId), eq(chatConversations.executionId, executionId)),
        )
        .limit(1);

      let conversationId: string;
      if (existing[0]) {
        conversationId = existing[0].id;
        await tx
          .update(chatConversations)
          .set({ updatedAt: new Date() })
          .where(eq(chatConversations.id, conversationId));
      } else {
        conversationId = crypto.randomUUID();
        await tx.insert(chatConversations).values({
          id: conversationId,
          userId,
          executionId,
          title: userQuestion.slice(0, 120),
        });
      }

      const now = new Date();
      await tx.insert(chatMessages).values([
        {
          conversationId,
          executionId,
          role: 'user',
          content: userQuestion,
          createdAt: now,
        },
        {
          conversationId,
          executionId,
          role: 'assistant',
          content: assistantAnswer,
          provider,
          citationsJson: citations,
          createdAt: now,
        },
      ]);
    });

    return await getChatHistoryMessages(userId, executionId);
  } catch (error) {
    wrapDbError('appendChatTurn', error);
  }
}

export async function clearChatHistoryMessages(userId: number, executionId: string) {
  try {
    await db
      .delete(chatConversations)
      .where(
        and(eq(chatConversations.userId, userId), eq(chatConversations.executionId, executionId)),
      );
  } catch (error) {
    wrapDbError('clearChatHistoryMessages', error);
  }
}

// ------------------------------------------------------------
// Generated Reports Audit
// ------------------------------------------------------------
export async function recordGeneratedReport(
  userId: number,
  executionId: string,
  reportType: string,
  format: string,
  filename: string,
  byteSize: number,
) {
  try {
    await db.insert(generatedReports).values({
      id: crypto.randomUUID(),
      userId,
      executionId,
      reportType,
      format,
      filename,
      byteSize,
    });
    return { recorded: true, warning: null };
  } catch (error) {
    console.error('Database telemetry error [recordGeneratedReport]:', redactDbError(error));
    return { recorded: false, warning: 'Report audit log could not be persisted.' };
  }
}

// ------------------------------------------------------------
// Persistent Analyst Disagreement Reviews (audit trail)
// ------------------------------------------------------------
export async function recordDisagreementReview(
  userId: number,
  executionId: string,
  entry: {
    review_id?: string;
    disagreement_id: string;
    item_id?: string | null;
    status?: string;
    note?: string | null;
    reviewed_by?: string | null;
    reviewer_uid?: string | null;
    reviewed_at?: string | Date;
  },
) {
  const uid = assertValidOwnerId(userId, 'recordDisagreementReview');
  const reviewId = String(entry.review_id || crypto.randomUUID());
  const disagreementId = String(entry.disagreement_id);
  const itemId = entry.item_id ? String(entry.item_id) : null;
  const status = entry.status === 'open' ? 'open' : 'reviewed';
  const note = entry.note ? String(entry.note).slice(0, 2000) : null;
  const reviewedBy = entry.reviewed_by ? String(entry.reviewed_by).slice(0, 200) : null;
  const reviewerUid = entry.reviewer_uid ? String(entry.reviewer_uid).slice(0, 200) : null;
  const reviewedAt = entry.reviewed_at ? new Date(entry.reviewed_at) : new Date();
  const safeReviewedAt = Number.isNaN(reviewedAt.getTime()) ? new Date() : reviewedAt;

  const formatReview = (row: typeof disagreementReviews.$inferSelect, duplicatePrevented = false) => ({
    review_id: row.reviewId,
    execution_id: row.executionId,
    disagreement_id: row.disagreementId,
    item_id: row.itemId,
    status: row.status,
    note: row.note,
    reviewed_by: row.reviewedBy,
    reviewer_uid: row.reviewerUid,
    reviewed_at: toIso(row.reviewedAt),
    duplicate_prevented: duplicatePrevented,
  });

  try {
    return await db.transaction(async (tx) => {
      const owner = await tx
        .select({ userId: analysisExecutions.userId })
        .from(analysisExecutions)
        .where(eq(analysisExecutions.executionId, executionId))
        .limit(1);
      if (!owner[0] || owner[0].userId !== uid) {
        const forbidden = new Error('Execution not found for authenticated user.');
        (forbidden as Error & { status?: number }).status = owner[0] ? 403 : 404;
        throw forbidden;
      }

      const existingById = await tx
        .select()
        .from(disagreementReviews)
        .where(
          and(
            eq(disagreementReviews.userId, uid),
            eq(disagreementReviews.executionId, executionId),
            eq(disagreementReviews.reviewId, reviewId),
          ),
        )
        .limit(1);
      if (existingById[0]) {
        return formatReview(existingById[0], true);
      }

      const existingByContent = await tx
        .select()
        .from(disagreementReviews)
        .where(
          and(
            eq(disagreementReviews.userId, uid),
            eq(disagreementReviews.executionId, executionId),
            eq(disagreementReviews.disagreementId, disagreementId),
            itemId !== null ? eq(disagreementReviews.itemId, itemId) : sql`${disagreementReviews.itemId} IS NULL`,
            eq(disagreementReviews.status, status),
            note !== null ? eq(disagreementReviews.note, note) : sql`${disagreementReviews.note} IS NULL`,
            reviewerUid !== null ? eq(disagreementReviews.reviewerUid, reviewerUid) : sql`${disagreementReviews.reviewerUid} IS NULL`,
          ),
        )
        .limit(1);
      if (existingByContent[0]) {
        return formatReview(existingByContent[0], true);
      }

      const [saved] = await tx
        .insert(disagreementReviews)
        .values({
          reviewId,
          userId: uid,
          executionId,
          disagreementId,
          itemId,
          status,
          note,
          reviewedBy,
          reviewerUid,
          reviewedAt: safeReviewedAt,
        })
        .onConflictDoNothing({ target: disagreementReviews.reviewId })
        .returning();

      if (!saved) {
        const [reloaded] = await tx
          .select()
          .from(disagreementReviews)
          .where(
            and(
              eq(disagreementReviews.userId, uid),
              eq(disagreementReviews.executionId, executionId),
              eq(disagreementReviews.reviewId, reviewId),
            ),
          )
          .limit(1);
        if (reloaded) return formatReview(reloaded, true);
        const conflict = new Error('Review ID conflict detected.');
        (conflict as Error & { status?: number }).status = 409;
        throw conflict;
      }

      return formatReview(saved, false);
    });
  } catch (error) {
    const code = (error as Error & { status?: number })?.status;
    if (code === 403 || code === 404 || code === 409) throw error;
    wrapDbError('recordDisagreementReview', error);
  }
}

export async function listDisagreementReviews(userId: number, executionId: string) {
  const uid = assertValidOwnerId(userId, 'listDisagreementReviews');
  try {
    const rows = await db
      .select()
      .from(disagreementReviews)
      .where(
        and(
          eq(disagreementReviews.userId, uid),
          eq(disagreementReviews.executionId, executionId),
        ),
      )
      .orderBy(desc(disagreementReviews.reviewedAt));
    return rows.map((r) => ({
      review_id: r.reviewId,
      execution_id: r.executionId,
      disagreement_id: r.disagreementId,
      item_id: r.itemId,
      status: r.status,
      note: r.note,
      reviewed_by: r.reviewedBy,
      reviewer_uid: r.reviewerUid,
      reviewed_at: toIso(r.reviewedAt),
    }));
  } catch (error) {
    wrapDbError('listDisagreementReviews', error);
  }
}

// ------------------------------------------------------------
// Persistent AI Trustworthiness Evaluation Runs (existing ai_evaluation_runs schema)
// ------------------------------------------------------------
export async function saveAiEvaluationRun(
  userId: number,
  runRecord: Record<string, unknown>,
) {
  const uid = assertValidOwnerId(userId, 'saveAiEvaluationRun');
  const runId = String(runRecord.run_id || crypto.randomUUID());
  const trigger = runRecord.trigger === 'scheduled' ? 'scheduled' : 'manual';
  const status = String(runRecord.status || 'REVIEW');
  const scoreRaw = Number(runRecord.overall_reliability_score);
  const overallReliabilityScore = Number.isFinite(scoreRaw) ? scoreRaw : null;
  const createdAt = runRecord.timestamp ? new Date(String(runRecord.timestamp)) : new Date();
  const safeCreatedAt = Number.isNaN(createdAt.getTime()) ? new Date() : createdAt;

  try {
    const [inserted] = await db
      .insert(aiEvaluationRuns)
      .values({
        runId,
        userId: uid,
        trigger,
        status,
        overallReliabilityScore,
        resultJson: runRecord,
        createdAt: safeCreatedAt,
      })
      .onConflictDoNothing({ target: aiEvaluationRuns.runId })
      .returning();

    if (!inserted) {
      const [existing] = await db
        .select()
        .from(aiEvaluationRuns)
        .where(and(eq(aiEvaluationRuns.userId, uid), eq(aiEvaluationRuns.runId, runId)))
        .limit(1);
      if (existing) {
        return {
          ...(existing.resultJson as Record<string, unknown>),
          run_id: existing.runId,
          duplicate_prevented: true,
        };
      }
      const conflict = new Error('Evaluation run ID conflict detected.');
      (conflict as Error & { status?: number }).status = 409;
      throw conflict;
    }

    return {
      ...(inserted.resultJson as Record<string, unknown>),
      run_id: inserted.runId,
      duplicate_prevented: false,
    };
  } catch (error) {
    const code = (error as Error & { status?: number })?.status;
    if (code === 409) throw error;
    wrapDbError('saveAiEvaluationRun', error);
  }
}

export async function getLatestAiEvaluationRun(userId: number) {
  const uid = assertValidOwnerId(userId, 'getLatestAiEvaluationRun');
  try {
    const rows = await db
      .select()
      .from(aiEvaluationRuns)
      .where(eq(aiEvaluationRuns.userId, uid))
      .orderBy(desc(aiEvaluationRuns.createdAt))
      .limit(1);
    if (!rows[0]) return null;
    const r = rows[0];
    return {
      ...(r.resultJson as Record<string, unknown>),
      run_id: r.runId,
      timestamp: (r.resultJson as Record<string, unknown>)?.timestamp || toIso(r.createdAt),
      trigger: r.trigger,
      status: r.status,
      overall_reliability_score: r.overallReliabilityScore,
    };
  } catch (error) {
    wrapDbError('getLatestAiEvaluationRun', error);
  }
}

export async function listAiEvaluationRuns(userId: number, limit = 15) {
  const uid = assertValidOwnerId(userId, 'listAiEvaluationRuns');
  const safeLimit = Math.max(1, Math.min(Number(limit) || 15, 25));
  try {
    const rows = await db
      .select()
      .from(aiEvaluationRuns)
      .where(eq(aiEvaluationRuns.userId, uid))
      .orderBy(desc(aiEvaluationRuns.createdAt))
      .limit(safeLimit);
    return rows.map((r) => {
      const payload = (r.resultJson || {}) as Record<string, unknown>;
      return {
        ...payload,
        run_id: r.runId,
        timestamp: payload.timestamp || toIso(r.createdAt),
        trigger: r.trigger,
        status: r.status,
        overall_reliability_score: r.overallReliabilityScore,
      };
    });
  } catch (error) {
    wrapDbError('listAiEvaluationRuns', error);
  }
}

// ------------------------------------------------------------
// Persistent Usage Monitoring & AI Execution History
// ------------------------------------------------------------
export async function recordCacheEvent(hit: boolean, docId: string | null = null, userId: number | null = null) {
  if (!docId) return;
  try {
    await db
      .insert(documentUsageStats)
      .values({
        docId,
        userId,
        cacheHits: hit ? 1 : 0,
        cacheMisses: hit ? 0 : 1,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: documentUsageStats.docId,
        set: {
          cacheHits: hit ? sql`${documentUsageStats.cacheHits} + 1` : documentUsageStats.cacheHits,
          cacheMisses: hit ? documentUsageStats.cacheMisses : sql`${documentUsageStats.cacheMisses} + 1`,
          updatedAt: new Date(),
        },
        setWhere: userId != null ? eq(documentUsageStats.userId, userId) : sql`${documentUsageStats.userId} IS NULL`,
      });
  } catch (error) {
    console.error('Database error [recordCacheEvent]:', redactDbError(error));
  }
}

export async function recordDurationEvent(
  docId: string | null,
  seconds: number,
  userId: number | null = null,
) {
  if (!docId) return;
  const safe = Math.max(0, Number(seconds) || 0);
  try {
    await db
      .insert(documentUsageStats)
      .values({
        docId,
        userId,
        processingDurationSeconds: safe,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: documentUsageStats.docId,
        set: {
          processingDurationSeconds: sql`${documentUsageStats.processingDurationSeconds} + ${safe}`,
          updatedAt: new Date(),
        },
        setWhere: userId != null ? eq(documentUsageStats.userId, userId) : sql`${documentUsageStats.userId} IS NULL`,
      });
  } catch (error) {
    console.error('Database error [recordDurationEvent]:', redactDbError(error));
  }
}

export async function recordProviderCallEvent({
  provider,
  model = null,
  task = 'ai_call',
  success,
  tokens = 0,
  estimatedInput = 0,
  reservedOutput = 0,
  retries = 0,
  errorStatus = null,
  docId = null,
  userId = null,
  requestId = null,
}: {
  provider: string | null;
  model?: string | null;
  task?: string;
  success: boolean;
  tokens?: number;
  estimatedInput?: number;
  reservedOutput?: number;
  retries?: number;
  errorStatus?: string | null;
  docId?: string | null;
  userId?: number | null;
  requestId?: string | null;
}) {
  try {
    await db.insert(aiExecutionHistory).values({
      requestId,
      userId,
      executionId: docId,
      task,
      provider,
      model,
      status: success ? 'completed' : errorStatus || 'failed',
      success,
      retries,
      tokens,
      estimatedInputTokens: estimatedInput,
      reservedOutputTokens: reservedOutput,
      errorStatus,
    });

    if (docId) {
      await db
        .insert(documentUsageStats)
        .values({
          docId,
          userId,
          totalRequests: 1,
          successfulRequests: success ? 1 : 0,
          failedRequests: success ? 0 : 1,
          retryCount: retries,
          totalTokens: tokens,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: documentUsageStats.docId,
          set: {
            totalRequests: sql`${documentUsageStats.totalRequests} + 1`,
            successfulRequests: success
              ? sql`${documentUsageStats.successfulRequests} + 1`
              : documentUsageStats.successfulRequests,
            failedRequests: success
              ? documentUsageStats.failedRequests
              : sql`${documentUsageStats.failedRequests} + 1`,
            retryCount: sql`${documentUsageStats.retryCount} + ${retries}`,
            totalTokens: sql`${documentUsageStats.totalTokens} + ${tokens}`,
            updatedAt: new Date(),
          },
          setWhere: userId != null ? eq(documentUsageStats.userId, userId) : sql`${documentUsageStats.userId} IS NULL`,
        });
    }
  } catch (error) {
    console.error('Database error [recordProviderCallEvent]:', redactDbError(error));
  }
}

export async function recordQueueStateEvent(entry: {
  id: string;
  task: string;
  provider?: string | null;
  status: string;
  docId?: string | null;
  userId?: number | null;
}) {
  try {
    await db.insert(aiExecutionHistory).values({
      requestId: entry.id,
      userId: entry.userId ?? null,
      executionId: entry.docId ?? null,
      task: entry.task,
      provider: entry.provider ?? null,
      status: entry.status,
      success: null,
    });
  } catch (error) {
    console.error('Database error [recordQueueStateEvent]:', redactDbError(error));
  }
}

export async function getUsageStats(docId: string | null = null, userId: number | null = null) {
  const uid = assertValidOwnerId(userId, 'getUsageStats');
  try {
    if (docId) {
      const rows = await db
        .select()
        .from(documentUsageStats)
        .where(and(eq(documentUsageStats.docId, docId), eq(documentUsageStats.userId, uid)))
        .limit(1);
      const r = rows[0];
      return {
        total_requests: r?.totalRequests ?? 0,
        successful_requests: r?.successfulRequests ?? 0,
        failed_requests: r?.failedRequests ?? 0,
        retry_count: r?.retryCount ?? 0,
        total_tokens: r?.totalTokens ?? 0,
        cache_hits: r?.cacheHits ?? 0,
        cache_misses: r?.cacheMisses ?? 0,
        processing_duration_seconds: r?.processingDurationSeconds ?? 0,
      };
    }

    const rows = await db
      .select({
        total_requests: sql<number>`coalesce(sum(${documentUsageStats.totalRequests}), 0)::int`,
        successful_requests: sql<number>`coalesce(sum(${documentUsageStats.successfulRequests}), 0)::int`,
        failed_requests: sql<number>`coalesce(sum(${documentUsageStats.failedRequests}), 0)::int`,
        retry_count: sql<number>`coalesce(sum(${documentUsageStats.retryCount}), 0)::int`,
        total_tokens: sql<number>`coalesce(sum(${documentUsageStats.totalTokens}), 0)::int`,
        cache_hits: sql<number>`coalesce(sum(${documentUsageStats.cacheHits}), 0)::int`,
        cache_misses: sql<number>`coalesce(sum(${documentUsageStats.cacheMisses}), 0)::int`,
        processing_duration_seconds: sql<number>`coalesce(sum(${documentUsageStats.processingDurationSeconds}), 0)::float`,
      })
      .from(documentUsageStats)
      .where(eq(documentUsageStats.userId, uid));
    return (
      rows[0] || {
        total_requests: 0,
        successful_requests: 0,
        failed_requests: 0,
        retry_count: 0,
        total_tokens: 0,
        cache_hits: 0,
        cache_misses: 0,
        processing_duration_seconds: 0,
      }
    );
  } catch (error) {
    wrapDbError('getUsageStats', error);
  }
}

export async function getProviderUsageStats(userId: number | null = null) {
  const uid = assertValidOwnerId(userId, 'getProviderUsageStats');
  try {
    const dayAgo = new Date(Date.now() - 86400000);
    const minuteAgo = Date.now() - 60000;
    const rows = await db
      .select()
      .from(aiExecutionHistory)
      .where(and(eq(aiExecutionHistory.userId, uid), gte(aiExecutionHistory.createdAt, dayAgo)))
      .orderBy(desc(aiExecutionHistory.createdAt));

    const out: Record<string, any> = {};
    for (const r of rows) {
      if (!r.provider || r.success === null) continue;
      if (!out[r.provider]) {
        out[r.provider] = {
          requests: 0,
          requests_last_minute: 0,
          requests_last_24h: 0,
          estimated_input_tokens: 0,
          reserved_output_tokens: 0,
          usage_reports: 0,
          reported_tokens_last_minute: 0,
          total_tokens: 0,
          token_usage_available: false,
          successes: 0,
          failures: 0,
          retries: 0,
          status: r.success ? 'healthy' : r.errorStatus || 'error',
          remaining_requests: null,
          remaining_tokens: null,
        };
      }
      const p = out[r.provider];
      p.requests += 1;
      p.requests_last_24h += 1;
      const isRecent = r.createdAt.getTime() >= minuteAgo;
      if (isRecent) p.requests_last_minute += 1;
      p.estimated_input_tokens += r.estimatedInputTokens;
      p.reserved_output_tokens += r.reservedOutputTokens;
      if (r.tokens > 0) {
        p.total_tokens += r.tokens;
        p.usage_reports += 1;
        p.token_usage_available = true;
        if (isRecent) p.reported_tokens_last_minute += r.tokens;
      }
      if (r.success) p.successes += 1;
      else p.failures += 1;
      p.retries += r.retries;
    }
    return out;
  } catch (error) {
    wrapDbError('getProviderUsageStats', error);
  }
}

export async function listQueueStateEvents(userId: number | null = null, limit = 50) {
  const uid = assertValidOwnerId(userId, 'listQueueStateEvents');
  try {
    const rows = await db
      .select()
      .from(aiExecutionHistory)
      .where(eq(aiExecutionHistory.userId, uid))
      .orderBy(desc(aiExecutionHistory.createdAt))
      .limit(Math.max(1, Math.min(limit, 100)));

    return rows.map((r) => ({
      id: r.requestId || String(r.id),
      task: r.task,
      provider: r.provider,
      status: r.status,
      updated_at: toIso(r.createdAt),
    }));
  } catch (error) {
    wrapDbError('listQueueStateEvents', error);
  }
}
