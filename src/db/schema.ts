import { relations } from 'drizzle-orm';
import {
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// PostgreSQL pgvector column type supporting variable embedding dimensions cleanly
const pgVector = customType<{ data: number[] | null; driverData: string | null }>({
  dataType() {
    return 'vector';
  },
  toDriver(value: number[] | null): string | null {
    if (!Array.isArray(value) || !value.length) return null;
    if (!value.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    return `[${value.join(',')}]`;
  },
  fromDriver(value: string | null): number[] | null {
    if (!value) return null;
    const trimmed = String(value).trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    const nums = inner.split(',').map((s) => Number(s));
    return nums.every((n) => Number.isFinite(n)) ? nums : null;
  },
});

// Users linked to Firebase Auth UIDs
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name'),
  photoUrl: text('photo_url'),
  role: text('role').notNull().default('analyst'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// Normalized company entities scoped per user
export const companies = pgTable(
  'companies',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    name: text('name').notNull(),
    normalizedName: text('normalized_name').notNull(),
    sector: text('sector'),
    defaultCurrency: text('default_currency'),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('companies_user_normalized_name_idx').on(table.userId, table.normalizedName),
  ],
);

// Research workspace sessions
export const researchSessions = pgTable(
  'research_sessions',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    name: text('name').notNull(),
    description: text('description'),
    status: text('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('research_sessions_user_updated_idx').on(table.userId, table.updatedAt)],
);

// Uploaded document execution records (full 9-agent analysis result persisted)
export const analysisExecutions = pgTable(
  'analysis_executions',
  {
    executionId: text('execution_id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: integer('company_id').references(() => companies.id, { onDelete: 'set null' }),
    sessionId: text('session_id').references(() => researchSessions.id, { onDelete: 'set null' }),
    filename: text('filename').notNull(),
    contentHash: text('content_hash'),
    fileType: text('file_type'),
    characterCount: integer('character_count'),
    status: text('status').notNull().default('partial'),
    orchestrationStatus: text('orchestration_status').notNull().default('partial'),
    extractionStatus: text('extraction_status'),
    validationStatus: text('validation_status'),
    financialAnalysisStatus: text('financial_analysis_status'),
    redFlagStatus: text('red_flag_status'),
    evaluationStatus: text('evaluation_status'),
    ragStatus: text('rag_status'),
    reportStatus: text('report_status').default('available'),
    analysisText: text('analysis_text'),
    documentMetadataJson: jsonb('document_metadata_json').$type<Record<string, unknown>>(),
    resultJson: jsonb('result_json').$type<Record<string, unknown>>().notNull(),
    uploadTimestamp: timestamp('upload_timestamp', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('executions_user_upload_idx').on(table.userId, table.uploadTimestamp),
    uniqueIndex('executions_user_content_hash_idx').on(table.userId, table.contentHash),
  ],
);

// Uploaded document metadata linked to a research session
export const documents = pgTable(
  'documents',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    sessionId: text('session_id')
      .references(() => researchSessions.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: integer('company_id').references(() => companies.id, { onDelete: 'set null' }),
    executionId: text('execution_id').references(() => analysisExecutions.executionId, {
      onDelete: 'set null',
    }),
    title: text('title').notNull(),
    company: text('company').notNull().default(''),
    documentType: text('document_type').notNull().default('other'),
    fiscalYear: text('fiscal_year').notNull().default(''),
    fiscalPeriod: text('fiscal_period').notNull().default('FY'),
    fileName: text('file_name').notNull(),
    fileSize: integer('file_size').notNull().default(0),
    fileMimeType: text('file_mime_type').notNull().default(''),
    source: text('source').notNull().default(''),
    status: text('status').notNull().default('pending'),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('documents_session_created_idx').on(table.sessionId, table.createdAt),
    index('documents_user_idx').on(table.userId),
  ],
);

// Structured extracted financial metrics
export const extractedMetrics = pgTable(
  'extracted_metrics',
  {
    id: serial('id').primaryKey(),
    executionId: text('execution_id')
      .references(() => analysisExecutions.executionId, { onDelete: 'cascade' })
      .notNull(),
    companyId: integer('company_id').references(() => companies.id, { onDelete: 'set null' }),
    metricName: text('metric_name').notNull(),
    metricValueNumeric: doublePrecision('metric_value_numeric'),
    valueNumericExact: numeric('value_numeric_exact', { precision: 24, scale: 6 }),
    originalValue: text('original_value'),
    originalLabel: text('original_label'),
    currency: text('currency'),
    unit: text('unit'),
    scaleFactor: numeric('scale_factor', { precision: 20, scale: 6 }).default('1'),
    period: text('period'),
    periodStart: text('period_start'),
    periodEnd: text('period_end'),
    periodType: text('period_type').default('annual'),
    reportingScope: text('reporting_scope'),
    page: integer('page'),
    sheet: text('sheet'),
    tableId: text('table_id'),
    rowLabel: text('row_label'),
    columnLabel: text('column_label'),
    sectionType: text('section_type'),
    verificationStatus: text('verification_status'),
    evidenceSnippet: text('evidence_snippet'),
    source: text('source'),
    numberingFormat: text('numbering_format'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('extracted_metrics_exec_idx').on(table.executionId),
    index('extracted_metrics_name_period_idx').on(table.metricName, table.period),
    index('extracted_metrics_company_scope_idx').on(table.companyId, table.reportingScope, table.period),
  ],
);

// Verbatim source evidence references linked to executions & metrics
export const evidenceReferences = pgTable(
  'evidence_references',
  {
    id: serial('id').primaryKey(),
    executionId: text('execution_id')
      .references(() => analysisExecutions.executionId, { onDelete: 'cascade' })
      .notNull(),
    metricId: integer('metric_id').references(() => extractedMetrics.id, { onDelete: 'set null' }),
    entityType: text('entity_type').notNull(),
    entityKey: text('entity_key'),
    source: text('source'),
    page: integer('page'),
    sheet: text('sheet'),
    sectionHeading: text('section_heading'),
    sectionType: text('section_type'),
    snippet: text('snippet'),
    period: text('period'),
    reportingScope: text('reporting_scope'),
    verified: boolean('verified').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('evidence_refs_exec_idx').on(table.executionId)],
);

// Structured 8-part risk findings
export const riskFindings = pgTable(
  'risk_findings',
  {
    id: serial('id').primaryKey(),
    executionId: text('execution_id')
      .references(() => analysisExecutions.executionId, { onDelete: 'cascade' })
      .notNull(),
    code: text('code'),
    category: text('category'),
    title: text('title').notNull(),
    severity: text('severity').notNull().default('medium'),
    explanation: text('explanation'),
    frameworkJson: jsonb('framework_json').$type<Record<string, unknown>>(),
    evidenceText: text('evidence_text'),
    source: text('source'),
    page: integer('page'),
    sheet: text('sheet'),
    period: text('period'),
    reportingScope: text('reporting_scope'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('risk_findings_exec_idx').on(table.executionId),
    index('risk_findings_severity_idx').on(table.severity),
  ],
);

// Company & year-over-year comparisons
export const companyComparisons = pgTable(
  'company_comparisons',
  {
    comparisonId: text('comparison_id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    comparisonKind: text('comparison_kind').notNull().default('peer'),
    leftExecutionId: text('left_execution_id').references(() => analysisExecutions.executionId, {
      onDelete: 'set null',
    }),
    rightExecutionId: text('right_execution_id').references(() => analysisExecutions.executionId, {
      onDelete: 'set null',
    }),
    period: text('period'),
    previousPeriod: text('previous_period'),
    currentPeriod: text('current_period'),
    scope: text('scope'),
    status: text('status'),
    resultJson: jsonb('result_json').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('comparisons_user_kind_idx').on(table.userId, table.comparisonKind, table.createdAt),
  ],
);

// Chat conversations (scoped per user and execution)
export const chatConversations = pgTable(
  'chat_conversations',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    executionId: text('execution_id')
      .references(() => analysisExecutions.executionId, { onDelete: 'cascade' })
      .notNull(),
    title: text('title'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('chat_conv_user_exec_idx').on(table.userId, table.executionId)],
);

// Individual chat messages inside a conversation
export const chatMessages = pgTable(
  'chat_messages',
  {
    id: serial('id').primaryKey(),
    conversationId: text('conversation_id')
      .references(() => chatConversations.id, { onDelete: 'cascade' })
      .notNull(),
    executionId: text('execution_id')
      .references(() => analysisExecutions.executionId, { onDelete: 'cascade' })
      .notNull(),
    role: text('role').notNull(),
    content: text('content').notNull(),
    provider: text('provider'),
    citationsJson: jsonb('citations_json').$type<Array<Record<string, unknown>>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('chat_messages_conv_idx').on(table.conversationId, table.id)],
);

// Audit log of exported/generated reports
export const generatedReports = pgTable(
  'generated_reports',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    executionId: text('execution_id')
      .references(() => analysisExecutions.executionId, { onDelete: 'cascade' })
      .notNull(),
    reportType: text('report_type').notNull(),
    format: text('format').notNull(),
    filename: text('filename').notNull(),
    byteSize: integer('byte_size').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('generated_reports_exec_idx').on(table.executionId)],
);

// AI provider call history & queue state persistence
export const aiExecutionHistory = pgTable(
  'ai_execution_history',
  {
    id: serial('id').primaryKey(),
    requestId: text('request_id'),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    executionId: text('execution_id'),
    task: text('task').notNull(),
    provider: text('provider'),
    model: text('model'),
    status: text('status').notNull(),
    success: boolean('success'),
    retries: integer('retries').notNull().default(0),
    tokens: integer('tokens').notNull().default(0),
    estimatedInputTokens: integer('estimated_input_tokens').notNull().default(0),
    reservedOutputTokens: integer('reserved_output_tokens').notNull().default(0),
    errorStatus: text('error_status'),
    durationSeconds: doublePrecision('duration_seconds'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('ai_history_created_idx').on(table.createdAt),
    index('ai_history_provider_idx').on(table.provider, table.createdAt),
    index('ai_history_exec_idx').on(table.executionId),
  ],
);

// Document-level usage / cache / duration counters
export const documentUsageStats = pgTable('document_usage_stats', {
  docId: text('doc_id').primaryKey(),
  userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
  totalRequests: integer('total_requests').notNull().default(0),
  successfulRequests: integer('successful_requests').notNull().default(0),
  failedRequests: integer('failed_requests').notNull().default(0),
  retryCount: integer('retry_count').notNull().default(0),
  totalTokens: integer('total_tokens').notNull().default(0),
  cacheHits: integer('cache_hits').notNull().default(0),
  cacheMisses: integer('cache_misses').notNull().default(0),
  processingDurationSeconds: doublePrecision('processing_duration_seconds').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// Persistent user-isolated document chunks & pgvector embeddings (replaces data/vector_store.json)
export const documentChunks = pgTable(
  'document_chunks',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: text('document_id').notNull(),
    source: text('source').notNull(),
    section: text('section').notNull().default('Document'),
    sectionHeading: text('section_heading').notNull().default(''),
    sectionType: text('section_type').notNull().default('general'),
    page: integer('page'),
    sheet: text('sheet'),
    companyName: text('company_name'),
    periodsJson: jsonb('periods_json').$type<string[]>().notNull().default([]),
    reportingScope: text('reporting_scope').notNull().default('unknown'),
    isTable: boolean('is_table').notNull().default(false),
    chunkType: text('chunk_type').notNull().default('narrative'),
    tableId: text('table_id'),
    currency: text('currency'),
    unit: text('unit'),
    chunkIndex: integer('chunk_index').notNull().default(0),
    text: text('text').notNull(),
    tokensJson: jsonb('tokens_json').$type<string[]>().notNull().default([]),
    embedding: pgVector('embedding'),
    embeddingModel: text('embedding_model'),
    embeddingDimensions: integer('embedding_dimensions'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('document_chunks_user_idx').on(table.userId),
    index('document_chunks_user_doc_idx').on(table.userId, table.documentId),
    index('document_chunks_user_scope_idx').on(table.userId, table.reportingScope, table.sectionType),
    index('document_chunks_user_table_idx').on(table.userId, table.tableId),
  ],
);

// AI Trustworthiness Evaluation runs (persisted history)
export const aiEvaluationRuns = pgTable(
  'ai_evaluation_runs',
  {
    runId: text('run_id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    trigger: text('trigger').notNull().default('manual'),
    status: text('status').notNull(),
    overallReliabilityScore: doublePrecision('overall_reliability_score'),
    resultJson: jsonb('result_json').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('ai_eval_runs_user_created_idx').on(table.userId, table.createdAt)],
);

// Drizzle Relations
export const usersRelations = relations(users, ({ many }) => ({
  companies: many(companies),
  sessions: many(researchSessions),
  documents: many(documents),
  documentChunks: many(documentChunks),
  executions: many(analysisExecutions),
  comparisons: many(companyComparisons),
  conversations: many(chatConversations),
  reports: many(generatedReports),
}));

export const sessionsRelations = relations(researchSessions, ({ one, many }) => ({
  owner: one(users, { fields: [researchSessions.userId], references: [users.id] }),
  documents: many(documents),
}));

export const executionsRelations = relations(analysisExecutions, ({ one, many }) => ({
  owner: one(users, { fields: [analysisExecutions.userId], references: [users.id] }),
  company: one(companies, { fields: [analysisExecutions.companyId], references: [companies.id] }),
  metrics: many(extractedMetrics),
  evidence: many(evidenceReferences),
  risks: many(riskFindings),
  conversations: many(chatConversations),
  reports: many(generatedReports),
}));

export const conversationsRelations = relations(chatConversations, ({ one, many }) => ({
  owner: one(users, { fields: [chatConversations.userId], references: [users.id] }),
  execution: one(analysisExecutions, {
    fields: [chatConversations.executionId],
    references: [analysisExecutions.executionId],
  }),
  messages: many(chatMessages),
}));
