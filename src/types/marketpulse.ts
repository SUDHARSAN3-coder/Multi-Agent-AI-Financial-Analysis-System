export type PageId =
  | 'overview'
  | 'workspace'
  | 'statements'
  | 'health'
  | 'comparison'
  | 'risks'
  | 'insights'
  | 'reports'
  | 'settings';

export interface AuthConfigResponse {
  configured: boolean;
  localDemoEnabled?: boolean;
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
}

export interface AuthUserSummary {
  uid: string;
  email: string;
  displayName: string;
  isLocalDemo: boolean;
}

export interface ResearchSession {
  id: string;
  session_id?: string;
  name: string;
  description?: string | null;
  status?: string;
  created_at?: string;
  updated_at?: string;
  document_count?: number;
}

export interface FinancialMetric {
  id?: string;
  name: string;
  display_name?: string;
  category?: string;
  value?: number | string | null;
  original_value?: number | string | null;
  normalized_value?: number | string | null;
  currency?: string;
  unit?: string;
  scale?: string | number;
  period?: string;
  reporting_period?: string;
  reporting_scope?: string;
  statement_type?: string;
  source?: string;
  page?: number | null;
  sheet?: string | null;
  source_text?: string;
  evidence?: string;
  validation_status?: string;
  footnote_contaminated?: boolean;
  conflict?: boolean;
  is_conflict?: boolean;
  confidence?: number;
  extraction_method?: string;
}

export interface FinancialRatio {
  name?: string;
  metric_name?: string;
  label?: string;
  category?: string;
  group?: string;
  value?: number | string | null;
  formatted_value?: string;
  unit?: string;
  period?: string;
  reporting_scope?: string;
  formula?: string;
  calculation_status?: string;
  anomaly_detected?: boolean;
  reason?: string;
  interpretation?: string;
  validation_errors?: string[];
  required_missing_input?: string[];
}

export interface RiskFinding8Part {
  id?: string;
  title?: string;
  issue?: string;
  category?: string;
  risk_classification?: string;
  finding_classification?: string;
  finding_classification_label?: string;
  classification?: string;
  severity?: string;
  metric?: string;
  period?: string;
  reporting_scope?: string;
  summary?: string;
  what_happened?: string;
  evidence?: string | string[];
  source_reference?: string;
  page?: number | null;
  sheet?: string | null;
  why_it_matters?: string;
  possible_explanations?: string | string[];
  what_to_verify?: string | string[];
  recommended_action?: string;
  confidence?: string | number;
  data_issue_reason?: string;
  framework?: {
    what?: string;
    evidence?: string;
    why?: string;
    why_it_matters?: string;
    severity?: string;
    recommended_action?: string;
    monitoring?: string;
    limitations_and_confidence?: string;
  };
  epistemic?: {
    hypotheses?: string[];
    recommendations?: string[];
  };
}

export interface AnalystBrief {
  headline?: string;
  bullets?: string[];
  strengths?: string[];
  weaknesses?: string[];
  investigate_next?: string[];
  evidence_items?: string[];
  data_status?: string;
}

export interface AnalystSectionExplanation {
  id?: string;
  title?: string;
  context?: string;
  brief?: AnalystBrief;
  sections?: Record<string, { label?: string; text?: string; supported?: string[]; assumptions?: string[] }>;
}

export interface DisagreementItem {
  item_id?: string;
  metric?: string;
  period?: string;
  reporting_scope?: string;
  original_value?: number | string | null;
  currency?: string;
  unit?: string;
  issue_type?: string;
  issue_label?: string;
  status?: string;
  source?: string;
  page?: number | null;
  sheet?: string | null;
}

export interface DisagreementGroup {
  id?: string;
  disagreement_id?: string;
  title?: string;
  summary?: string;
  status?: string;
  review_status?: string;
  group_review?: { status?: string } | null;
  latest_review?: AnalystReviewEntry | null;
  affected_items?: DisagreementItem[];
}

export interface AnalystReviewEntry {
  review_id: string;
  disagreement_id: string;
  item_id?: string | null;
  status: 'open' | 'reviewed';
  note?: string;
  reviewed_by?: string;
  reviewed_at?: string;
}

export interface EvidenceVerification {
  status?: string;
  verified_count?: number;
  review_required_count?: number;
  rejected_count?: number;
  citation_coverage_percent?: number;
  disagreements?: DisagreementGroup[];
}

export interface CompletenessDiagnostics {
  pages_parsed?: number;
  tables_detected?: number;
  deterministic_candidates?: number;
  llm_candidates?: number;
  llm_extraction_status?: string;
  llm_provider_used?: string | null;
  llm_model_used?: string | null;
  llm_pages_scanned?: number;
  llm_repaired_json?: boolean;
  llm_error?: string | null;
  merged_unique_metrics?: number;
  validated_count?: number;
  review_required_count?: number;
  rejected_count?: number;
  normalized_count?: number;
  verified_display_count?: number;
  dropped_by_reason?: Record<string, number>;
}

export interface ExecutionHistoryItem {
  execution_id: string;
  filename: string;
  upload_timestamp?: string;
  status?: string;
  orchestration_status?: string;
  evaluation_status?: string;
  evaluation_score?: number | null;
}

export interface ExecutionResult {
  execution_id: string;
  session_id?: string | null;
  filename: string;
  file_type?: string;
  upload_timestamp?: string;
  status?: string;
  orchestration_status?: string;
  document_metadata?: {
    company_name?: string;
    company?: string;
    reporting_periods?: string[];
    [key: string]: unknown;
  };
  document_warnings?: string[];
  company_name?: string;
  validated_extraction?: {
    metrics?: FinancialMetric[];
    calculations?: FinancialRatio[];
    rejected_metrics?: FinancialMetric[];
    review_required_metrics?: FinancialMetric[];
    warnings?: string[];
  };
  extraction?: {
    metrics?: FinancialMetric[];
  };
  financial_analysis?: {
    ratios?: FinancialRatio[];
    missing_indicators?: Array<{
      indicator?: string;
      period?: string;
      reporting_scope?: string;
      reason?: string;
    }>;
  };
  red_flags?: {
    findings?: RiskFinding8Part[];
    findings_8part?: RiskFinding8Part[];
    severity_counts?: Record<string, number>;
  };
  risk_analysis?: {
    findings_8part?: RiskFinding8Part[];
    severity_counts?: Record<string, number>;
  };
  evidence_verification?: EvidenceVerification;
  analyst_explanations?: Record<string, AnalystSectionExplanation>;
  analyst_reviews?: AnalystReviewEntry[];
  synthesis?: {
    headline?: string;
    key_highlights?: string[];
    risk_summary?: string;
    recommended_actions?: string[];
    citation_coverage_percent?: number;
    limitations?: string[];
  };
  evaluation_status?: string;
  evaluation?: Record<string, unknown>;
  retrieval_evaluation?: Record<string, unknown>;
  completeness_diagnostics?: CompletenessDiagnostics;
  duplicate_upload?: boolean;
  message?: string;
  analysis_note?: string;
}

export interface ComparisonRow {
  metric: string;
  label?: string;
  status?: string;
  period?: string;
  previous_period?: string;
  current_period?: string;
  reporting_scope?: string;
  currency?: string;
  unit?: string;
  previous_value?: number | string | null;
  current_value?: number | string | null;
  absolute_change?: number | null;
  percent_change?: number | null;
  percentage_change?: number | null;
  change_reason?: string;
  reason?: string;
  source_page?: number | null;
  previous_page?: number | null;
  current_page?: number | null;
  left?: {
    value?: number | string | null;
    original_value?: number | string | null;
    period?: string;
    currency?: string;
    unit?: string;
    page?: number | null;
    sheet?: string | null;
    source?: string;
  };
  right?: {
    value?: number | string | null;
    original_value?: number | string | null;
    period?: string;
    currency?: string;
    unit?: string;
    page?: number | null;
    sheet?: string | null;
    source?: string;
  };
}

export interface ComparisonResponse {
  comparison_id?: string;
  comparison_kind?: 'year_over_year' | 'peer';
  status?: string;
  company_name?: string;
  previous_period?: string | null;
  current_period?: string | null;
  selected_scope?: string | null;
  available_periods?: string[];
  available_scopes?: string[];
  summary_text?: string;
  scope_warnings?: string[];
  comparisons?: ComparisonRow[];
  incomparable_metrics?: Array<{ metric?: string; reason?: string; details?: string }>;
  excluded_metrics?: Array<{ metric?: string; reason?: string; details?: string }>;
  analyst_explanation?: AnalystSectionExplanation;
}

export interface EligibleComparisonDocument {
  document_id: string;
  filename: string;
  company_name: string | null;
  periods: string[];
  scopes: string[];
  has_unknown_scope: boolean;
  metric_count: number;
  validation_status: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  provider?: string;
  created_at?: string;
  citations?: Array<{
    id: string;
    source: string;
    section?: string;
    page?: number | null;
    sheet?: string | null;
    reporting_scope?: string;
    score?: number;
  }>;
}

export interface ReportPreviewDocument {
  title: string;
  agent: string;
  generated_at: string;
  company_name: string;
  execution_id: string;
  filename: string;
  upload_timestamp: string | null;
  reporting_periods: string[];
  reporting_scopes: string[];
  status: string;
  include_evaluation: boolean;
  executive_summary: {
    headline?: string;
    key_highlights?: string[];
    risk_summary?: string;
    recommended_actions?: string[];
    citation_coverage_percent?: number;
    limitations?: string[];
  };
  analyst_explanations?: Record<string, AnalystSectionExplanation>;
  financial_performance: FinancialMetric[];
  financial_position: FinancialMetric[];
  key_observations: string[];
  source_references: Array<{ source: string; location: string; period?: string; scope?: string }>;
  metrics: FinancialMetric[];
  total_metrics_count: number;
  excluded_metrics_count: number;
  ratios: FinancialRatio[];
  yoy_comparison: ComparisonResponse;
  risk_analysis: {
    findings_8part: RiskFinding8Part[];
    raw_findings: RiskFinding8Part[];
    severity_counts: Record<string, number>;
  };
  missing_or_conflicting: Array<{
    type: string;
    label: string;
    period?: string;
    scope?: string;
    detail?: string;
  }>;
  evaluation: {
    status?: string;
    data?: Record<string, unknown> | null;
    retrieval_evaluation?: Record<string, unknown> | null;
  } | null;
  disclaimer: string;
}
