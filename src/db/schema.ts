import { relations } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  customType,
  date,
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
  uuid,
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
    tableTitle: text('table_title'),
    tableGroupId: text('table_group_id'),
    continuedFromPage: integer('continued_from_page'),
    rowHeadingsJson: jsonb('row_headings_json').$type<string[]>().notNull().default([]),
    columnHeadingsJson: jsonb('column_headings_json').$type<string[]>().notNull().default([]),
    rowLabel: text('row_label'),
    columnLabel: text('column_label'),
    originalValue: text('original_value'),
    metricCode: text('metric_code'),
    sourceType: text('source_type'),
    extractionConfidence: doublePrecision('extraction_confidence'),
    evidenceAuthority: text('evidence_authority'),
    valueType: text('value_type'),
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

// Normalized analyst disagreement reviews (audit trail)
export const disagreementReviews = pgTable(
  'disagreement_reviews',
  {
    reviewId: text('review_id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    executionId: text('execution_id')
      .references(() => analysisExecutions.executionId, { onDelete: 'cascade' })
      .notNull(),
    disagreementId: text('disagreement_id').notNull(),
    itemId: text('item_id'),
    status: text('status').notNull().default('reviewed'),
    note: text('note'),
    reviewedBy: text('reviewed_by'),
    reviewerUid: text('reviewer_uid'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('disagreement_reviews_user_exec_idx').on(table.userId, table.executionId, table.reviewedAt),
    index('disagreement_reviews_disagreement_idx').on(table.executionId, table.disagreementId),
  ],
);

// Versioned migration tracking table
export const schemaMigrations = pgTable('schema_migrations', {
  version: text('version').primaryKey(),
  description: text('description').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).defaultNow().notNull(),
});

// Reconciled canonical financial tables shared with Python sidecar (migrations/001 + 002)
export const documentTables = pgTable(
  'document_tables',
  {
    tableId: text('table_id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    documentId: text('document_id').notNull(),
    tableGroupId: text('table_group_id'),
    title: text('title').notNull(),
    statementType: text('statement_type').notNull().default('unknown'),
    pageNumber: integer('page_number'),
    continuedFromPage: integer('continued_from_page'),
    continuedFromTableId: text('continued_from_table_id'),
    headersJson: jsonb('headers_json').$type<string[]>().notNull().default([]),
    rowHeadingsJson: jsonb('row_headings_json').$type<string[]>().notNull().default([]),
    currency: text('currency'),
    unit: text('unit'),
    parserName: text('parser_name'),
    parserVersion: text('parser_version'),
    qualityPassed: boolean('quality_passed').notNull().default(true),
    qualityWarningsJson: jsonb('quality_warnings_json').$type<string[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_document_tables_doc').on(table.documentId),
    index('idx_document_tables_user_doc').on(table.userId, table.documentId),
  ],
);

export const tableCells = pgTable(
  'table_cells',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tableId: text('table_id')
      .references(() => documentTables.tableId, { onDelete: 'cascade' })
      .notNull(),
    rowIndex: integer('row_index').notNull(),
    colIndex: integer('col_index').notNull(),
    rowLabel: text('row_label'),
    columnHeader: text('column_header'),
    period: text('period'),
    rawText: text('raw_text').notNull(),
    valueNumeric: numeric('value_numeric', { precision: 24, scale: 6 }),
    validationStatus: text('validation_status').notNull().default('NEEDS_REVIEW'),
    bboxJson: jsonb('bbox_json').$type<Record<string, unknown>>(),
  },
  (table) => [uniqueIndex('table_cells_tbl_row_col_idx').on(table.tableId, table.rowIndex, table.colIndex)],
);

export const metricDictionary = pgTable('metric_dictionary', {
  metricCode: text('metric_code').primaryKey(),
  displayName: text('display_name').notNull(),
  statementCategory: text('statement_category').notNull(),
  aliasesJson: jsonb('aliases_json').$type<string[]>().notNull().default([]),
  description: text('description'),
});

export const financialObservations = pgTable(
  'financial_observations',
  {
    observationId: uuid('observation_id').defaultRandom().primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    companyId: text('company_id').notNull(),
    documentId: text('document_id').notNull(),
    metricCode: text('metric_code').notNull(),
    metricLabel: text('metric_label').notNull(),
    financialYear: text('financial_year').notNull().default(''),
    periodStart: date('period_start'),
    periodEnd: date('period_end'),
    periodType: text('period_type').notNull().default('annual'),
    statementType: text('statement_type').notNull().default('unknown'),
    valueRawText: text('value_raw_text').notNull(),
    valueNumeric: numeric('value_numeric', { precision: 24, scale: 6 }),
    currency: text('currency'),
    unit: text('unit'),
    scaleFactor: numeric('scale_factor', { precision: 20, scale: 6 }).notNull().default('1'),
    sourcePage: integer('source_page'),
    tableId: text('table_id'),
    rowIndex: integer('row_index'),
    columnIndex: integer('column_index'),
    rowLabel: text('row_label'),
    columnHeader: text('column_header'),
    evidenceText: text('evidence_text'),
    validationStatus: text('validation_status').notNull().default('NEEDS_REVIEW'),
    reviewReason: text('review_reason'),
    extractionModel: text('extraction_model'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_financial_observation').on(
      table.companyId,
      table.documentId,
      table.metricCode,
      table.financialYear,
      table.statementType,
    ),
    index('idx_fin_obs_doc').on(table.documentId),
    index('idx_fin_obs_user_doc').on(table.userId, table.documentId),
    index('idx_fin_obs_lookup').on(
      table.companyId,
      table.metricCode,
      table.financialYear,
      table.statementType,
    ),
    index('idx_fin_obs_status').on(table.validationStatus),
  ],
);

export const validationResults = pgTable('validation_results', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  observationId: uuid('observation_id')
    .references(() => financialObservations.observationId, { onDelete: 'cascade' })
    .notNull(),
  checkName: text('check_name').notNull(),
  passed: boolean('passed').notNull(),
  severity: text('severity').notNull().default('info'),
  detail: text('detail'),
  checkedAt: timestamp('checked_at', { withTimezone: true }).defaultNow().notNull(),
});

export const agentRuns = pgTable(
  'agent_runs',
  {
    runId: uuid('run_id').defaultRandom().primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    workflowType: text('workflow_type').notNull(),
    documentId: text('document_id'),
    graphVersion: text('graph_version').notNull().default('2.0'),
    status: text('status').notNull(),
    currentNode: text('current_node'),
    retryCount: integer('retry_count').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [index('idx_agent_runs_user_doc').on(table.userId, table.documentId)],
);

export const workflowEvents = pgTable('workflow_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  runId: uuid('run_id')
    .references(() => agentRuns.runId, { onDelete: 'cascade' })
    .notNull(),
  nodeName: text('node_name').notNull(),
  status: text('status').notNull(),
  durationMs: integer('duration_ms'),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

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
  disagreementReviews: many(disagreementReviews),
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
  disagreementReviews: many(disagreementReviews),
}));

export const conversationsRelations = relations(chatConversations, ({ one, many }) => ({
  owner: one(users, { fields: [chatConversations.userId], references: [users.id] }),
  execution: one(analysisExecutions, {
    fields: [chatConversations.executionId],
    references: [analysisExecutions.executionId],
  }),
  messages: many(chatMessages),
}));
