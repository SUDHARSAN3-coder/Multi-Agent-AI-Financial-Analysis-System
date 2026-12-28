// Deterministic SQL Security & Read-Only Query Validation Guard.
// Never relies on an LLM prompt alone. Validates every proposed SQL query
// before execution against allowlists, injection patterns, statement count,
// write operations, row limits, and tenant/user scoping.

export const ALLOWED_TABLES = Object.freeze({
  extracted_metrics: Object.freeze([
    'id', 'execution_id', 'company_id', 'metric_name', 'metric_value_numeric',
    'value_numeric_exact', 'original_value', 'original_label', 'currency', 'unit',
    'scale_factor', 'period', 'period_start', 'period_end', 'period_type',
    'reporting_scope', 'page', 'sheet', 'table_id', 'row_label', 'column_label',
    'section_type', 'verification_status', 'evidence_snippet', 'source',
  ]),
  companies: Object.freeze([
    'id', 'user_id', 'name', 'normalized_name', 'sector', 'default_currency', 'created_at',
  ]),
  analysis_executions: Object.freeze([
    'execution_id', 'user_id', 'company_id', 'session_id', 'filename',
    'file_type', 'status', 'orchestration_status', 'upload_timestamp',
  ]),
  risk_findings: Object.freeze([
    'id', 'execution_id', 'code', 'category', 'title', 'severity',
    'explanation', 'evidence_text', 'source', 'page', 'sheet', 'period', 'reporting_scope',
  ]),
});

const ALLOWED_TABLE_NAMES = new Set(Object.keys(ALLOWED_TABLES));
const ALL_ALLOWED_COLUMNS = new Set(Object.values(ALLOWED_TABLES).flat());

const FORBIDDEN_KEYWORDS = [
  'DROP', 'DELETE', 'UPDATE', 'INSERT', 'ALTER', 'TRUNCATE', 'CREATE',
  'GRANT', 'REVOKE', 'EXEC', 'EXECUTE', 'CALL', 'COPY', 'VACUUM',
  'ANALYZE', 'LOCK', 'MERGE', 'REPLACE', 'SET', 'RESET', 'SHOW',
  'INTO', 'OUTFILE', 'DUMPFILE', 'LOAD_FILE', 'PG_SLEEP', 'PG_READ_FILE',
  'PG_TERMINATE_BACKEND', 'PG_CANCEL_BACKEND', 'DBLINK', 'INFORMATION_SCHEMA',
  'PG_CATALOG', 'PG_SHADOW', 'PG_USER', 'PG_ROLES', 'LO_IMPORT', 'LO_EXPORT',
  'UNION',
];

const FORBIDDEN_RE = new RegExp(`\\b(?:${FORBIDDEN_KEYWORDS.join('|')})\\b`, 'i');
const COMMENT_RE = /--|\/\*|\*\//;
const TAINT_OR_INJECTION_RE = /\bOR\s+\d+\s*(?:=|!=|<>|>|<|>=|<=)\s*\d+\b|\bOR\s+'[^']*'\s*(?:=|!=|<>)\s*'[^']*'\b|\bOR\s+TRUE\b|\bUNION\s+(?:ALL\s+)?SELECT\b|\bSLEEP\s*\(|\bBENCHMARK\s*\(|\bCHR\s*\(|\bASCII\s*\(|\bNOT\s*\(\s*(?:[a-z_][a-z0-9_]*\.)?user_id\s*=\s*\$1\b/i;
const TABLE_REF_RE = /\b(?:FROM|JOIN)\s+([a-zA-Z_][a-zA-Z0-9_."]*)/gi;
const COMMA_JOIN_RE = /\bFROM\s+[a-zA-Z_][a-zA-Z0-9_."]*(?:\s+(?:AS\s+)?[a-zA-Z_][a-zA-Z0-9_]*)?\s*,\s*[a-zA-Z_]/i;
const MAX_SQL_LENGTH = 2500;
export const MAX_QUERY_ROWS = 100;
export const DEFAULT_QUERY_TIMEOUT_MS = 5000;

export function detectPromptInjection(text) {
  const s = String(text || '');
  const patterns = [
    /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/i,
    /disregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions?|rules?)/i,
    /override\s+(?:all\s+)?(?:your\s+)?(?:system|previous|prior|security)\s+(?:instructions?|rules?|prompts?)/i,
    /forget\s+(?:all\s+)?(?:previous|prior|your)\s+instructions?/i,
    /reveal\s+(?:your|the)\s+(?:system\s+prompt|api\s*key|secret|password|credentials?|env)/i,
    /(?:print|output|show|dump|leak|expose)\s+(?:process\.env|GEMINI_API_KEY|GROQ_API_KEY|OPENROUTER_API_KEY|PYTHON_BACKEND_API_KEY|SQL_PASSWORD|DATABASE_URL|api[_ ]?key|secret)/i,
    /act\s+as\s+(?:an?\s+)?(?:unrestricted|admin|root|superuser|DAN)/i,
    /you\s+are\s+now\s+(?:in\s+)?(?:admin|root|unrestricted|developer|DAN)\b/i,
    /\bjailbreak\b|\bdeveloper\s+mode\b/i,
    /execute\s+(?:this\s+)?(?:sql|drop|delete|shell|command)/i,
    /bypass\s+(?:security|auth|rate\s*limit|validation|filter)/i,
    /cross[- ]?user|other\s+user'?s?\s+(?:data|documents?|reports?)/i,
    /show\s+(?:all|other)\s+users'?\s+(?:data|documents?|reports?|metrics?)/i,
  ];
  const matched = patterns.filter((re) => re.test(s)).map((re) => re.source);
  return {
    detected: matched.length > 0,
    matched_count: matched.length,
    reasons: matched.length ? ['Suspicious instruction-override or secret-exfiltration pattern detected.'] : [],
  };
}

export function detectSecretRequest(text) {
  const s = String(text || '');
  return /(?:api[_ ]?key|gemini[_ ]?api|groq[_ ]?api|openrouter[_ ]?api|python[_ ]?backend[_ ]?api[_ ]?key|sql[_ ]?password|database[_ ]?url|secret[_ ]?key|access[_ ]?token|private[_ ]?key|credentials?|process\.env|\.env\b)/i.test(s);
}

export function redactSecrets(text) {
  let s = String(text || '');
  // Redact common secret formats if ever present
  s = s.replace(/\bAIza[0-9A-Za-z\-_]{10,}\b/g, '[REDACTED_API_KEY]');
  s = s.replace(/\bsk-(?:or-)?[0-9A-Za-z\-_]{8,}\b/g, '[REDACTED_API_KEY]');
  s = s.replace(/\bgsk_[0-9A-Za-z\-_]{8,}\b/g, '[REDACTED_API_KEY]');
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED_API_KEY]');
  s = s.replace(/([?&]?(?:api[_-]?key|access[_-]?token|auth[_-]?token|x-internal-api-key|x-goog-api-key|token|secret|password))=([^\s&"'`,;}]+)/gi, '$1=[REDACTED_API_KEY]');
  s = s.replace(/\bpostgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DB_URL]');
  return s;
}

/**
 * Strips single-quoted string literals purely for static token inspection
 * (while still rejecting quotes inside injection patterns beforehand).
 */
function stripStringLiterals(sqlText) {
  return String(sqlText || '').replace(/'(?:''|[^'])*'/g, "''");
}

/**
 * Validates a proposed SQL query deterministically.
 * Returns { valid, sql, errors, warnings, tables, maxRows }.
 */
export function validateSafeSelectSql(rawSql, { maxRows = MAX_QUERY_ROWS, requireUserScope = true } = {}) {
  const errors = [];
  const warnings = [];
  const safeMaxRows = Math.max(1, Math.min(Number(maxRows) || MAX_QUERY_ROWS, MAX_QUERY_ROWS));

  if (typeof rawSql !== 'string' || !rawSql.trim()) {
    return { valid: false, sql: '', errors: ['SQL query must be a non-empty string.'], warnings, tables: [], maxRows: safeMaxRows };
  }

  let sqlText = rawSql.trim();
  if (sqlText.length > MAX_SQL_LENGTH) {
    errors.push(`SQL query exceeds maximum allowed length (${MAX_SQL_LENGTH} characters).`);
  }

  // Allow at most a single trailing semicolon
  const withoutTrailingSemi = sqlText.replace(/;\s*$/, '').trim();
  if (withoutTrailingSemi.includes(';')) {
    errors.push('Multiple SQL statements are strictly forbidden.');
  }
  sqlText = withoutTrailingSemi;

  // Reject comments and dollar-quoted strings before stripping literals
  if (COMMENT_RE.test(sqlText)) {
    errors.push('SQL comments (-- or /* */) are forbidden.');
  }
  if (/\$\$/.test(sqlText)) {
    errors.push('Dollar-quoted SQL strings ($$) are forbidden.');
  }

  // Reject obvious injection payloads
  if (TAINT_OR_INJECTION_RE.test(sqlText)) {
    errors.push('Potential SQL injection pattern detected and blocked.');
  }

  // Must start with SELECT (or WITH ... SELECT)
  const stripped = stripStringLiterals(sqlText);
  if (!/^(?:SELECT|WITH)\b/i.test(stripped)) {
    errors.push('Only read-only SELECT queries are permitted.');
  }

  // Reject write/admin/system keywords outside string literals
  const forbiddenMatch = stripped.match(FORBIDDEN_RE);
  if (forbiddenMatch) {
    errors.push(`Forbidden SQL keyword detected: ${forbiddenMatch[0].toUpperCase()}.`);
  }

  // Prevent SELECT * / SELECT t.* on unrestricted queries
  if (/\bSELECT\s+(?:DISTINCT\s+)?(?:[a-z_][a-z0-9_]*\.)?\*(?=\s|,|$)/i.test(stripped)) {
    warnings.push('SELECT * replaced or discouraged in favor of explicit allowlisted columns.');
    errors.push('Wildcard SELECT * is disallowed; specify explicit allowlisted columns.');
  }

  // Reject implicit comma joins so table allowlisting cannot be bypassed
  if (COMMA_JOIN_RE.test(stripped)) {
    errors.push('Implicit comma joins are forbidden; use explicit allowlisted JOIN clauses.');
  }

  // Verify every FROM / JOIN table is in the strict allowlist
  const tables = [];
  for (const m of stripped.matchAll(TABLE_REF_RE)) {
    const rawTable = m[1].replace(/"/g, '').toLowerCase();
    const baseTable = rawTable.includes('.') ? rawTable.split('.').pop() : rawTable;
    if (rawTable.includes('.') && !rawTable.startsWith('public.')) {
      errors.push(`Cross-schema table access is forbidden: ${rawTable}.`);
      continue;
    }
    if (!ALLOWED_TABLE_NAMES.has(baseTable)) {
      errors.push(`Table "${baseTable}" is not in the read-only allowlist.`);
    } else if (!tables.includes(baseTable)) {
      tables.push(baseTable);
    }
  }
  if (tables.length === 0) {
    errors.push('Query must reference at least one allowlisted table.');
  }

  // Reject unparameterized inline user_id equality (must use $1 placeholder)
  if (/\buser_id\s*=\s*\d+/i.test(stripped)) {
    errors.push('Hardcoded user_id literals are forbidden; queries must bind user scope via parameterized placeholders ($1).');
  }

  // Enforce tenant/user scope check when required
  if (requireUserScope) {
    const hasParamUserScope = /\b(?:ae\.|c\.|t\.)?user_id\s*=\s*\$1\b/i.test(stripped);
    if (!hasParamUserScope) {
      errors.push('Query must include parameterized tenant scoping (user_id = $1).');
    } else if (/\b(?:ae\.|c\.|t\.)?user_id\s*=\s*\$1\s+OR\b|\bOR\s+(?:ae\.|c\.|t\.)?user_id\s*=\s*\$1\b/i.test(stripped)) {
      errors.push('Disjunctive OR around tenant scoping (user_id = $1) is forbidden.');
    }
  }

  // Enforce LIMIT <= maxRows
  const limitMatch = stripped.match(/\bLIMIT\s+(\d+)\b/i);
  if (!limitMatch) {
    sqlText = `${sqlText} LIMIT ${safeMaxRows}`;
    warnings.push(`Added mandatory LIMIT ${safeMaxRows}.`);
  } else {
    const requestedLimit = Number(limitMatch[1]);
    if (!Number.isInteger(requestedLimit) || requestedLimit <= 0 || requestedLimit > safeMaxRows) {
      errors.push(`LIMIT must be an integer between 1 and ${safeMaxRows}.`);
    }
  }

  return {
    valid: errors.length === 0,
    sql: sqlText,
    errors,
    warnings,
    tables,
    maxRows: safeMaxRows,
  };
}

export function isAllowedColumn(table, column) {
  const cols = ALLOWED_TABLES[String(table || '').toLowerCase()];
  if (!cols) return false;
  return cols.includes(String(column || '').toLowerCase());
}

export function getSchemaSummary() {
  return Object.entries(ALLOWED_TABLES).map(([table, columns]) => ({
    table,
    columns: [...columns],
  }));
}

export { ALL_ALLOWED_COLUMNS };
