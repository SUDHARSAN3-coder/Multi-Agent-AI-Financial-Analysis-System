import type {
  AgentStatusResponse,
  AiEvaluationRun,
  AuthConfigResponse,
  AuthUserSummary,
  ChartBotQueryResponse,
  ChatMessage,
  ComparisonResponse,
  CurrentUserProfile,
  EligibleComparisonDocument,
  EvaluationHistoryItem,
  EvaluationWeights,
  ExecutionHistoryItem,
  ExecutionResult,
  HealthStatusResponse,
  PageId,
  ReportListItem,
  ReportPreviewDocument,
  ResearchAnswerResponse,
  ResearchSearchFilters,
  ResearchSearchResponse,
  ResearchSession,
} from '../types/marketpulse.ts';

type TokenProvider = () => Promise<string | null>;

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const LONG_REQUEST_TIMEOUT_MS = 120_000;

export interface ApiFetchOptions extends RequestInit {
  timeoutMs?: number;
  skipAuth?: boolean;
}

export class ApiError extends Error {
  status: number;
  code: string;
  retryAfterSeconds: number | null;
  isTimeout: boolean;
  isNetworkError: boolean;
  detail: string;

  constructor(
    message: string,
    opts: {
      status?: number;
      code?: string;
      retryAfterSeconds?: number | null;
      isTimeout?: boolean;
      isNetworkError?: boolean;
      detail?: string;
    } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = opts.status ?? 0;
    this.code = opts.code ?? classifyStatusCode(this.status, Boolean(opts.isTimeout), Boolean(opts.isNetworkError));
    this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
    this.isTimeout = Boolean(opts.isTimeout);
    this.isNetworkError = Boolean(opts.isNetworkError);
    this.detail = opts.detail ?? message;
  }
}

let tokenProvider: TokenProvider = async () => null;
let authConfigCache: AuthConfigResponse | null = null;
let firebaseAppMod: typeof import('firebase/app') | null = null;
let firebaseAuthMod: typeof import('firebase/auth') | null = null;
let firebaseAuthInstance: import('firebase/auth').Auth | null = null;
let googleProvider: import('firebase/auth').GoogleAuthProvider | null = null;

export function setTokenProvider(fn: TokenProvider): void {
  tokenProvider = fn;
}

export function resetAuthConfigCache(): void {
  authConfigCache = null;
}

export function getApiBaseUrl(): string {
  const metaEnv = (typeof import.meta !== 'undefined' && (import.meta as { env?: Record<string, unknown> }).env) || {};
  const raw = typeof metaEnv.VITE_API_BASE_URL === 'string' ? metaEnv.VITE_API_BASE_URL.trim() : '';
  if (!raw) return '';
  return raw.replace(/\/+$/, '');
}

export function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const base = getApiBaseUrl();
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${base}${normalizedPath}`;
}

export function redactClientSecrets(input: unknown): string {
  return String(input ?? '')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/X-Internal-API-Key\s*[:=]\s*\S+/gi, 'X-Internal-API-Key: [REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]')
    .replace(/sk-[A-Za-z0-9\-_]{16,}/g, '[REDACTED_KEY]')
    .replace(/gsk_[A-Za-z0-9\-_]{16,}/g, '[REDACTED_KEY]')
    .replace(/((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)['"]?[^\s'",;&]+['"]?/gi, '$1[REDACTED]');
}

function classifyStatusCode(status: number, isTimeout: boolean, isNetworkError: boolean): string {
  if (isTimeout) return 'TIMEOUT';
  if (isNetworkError) return 'NETWORK_ERROR';
  if (status === 400) return 'BAD_REQUEST';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 422) return 'VALIDATION_ERROR';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500 && status <= 599) return 'SERVER_ERROR';
  return 'HTTP_ERROR';
}

function parseRetryAfterSeconds(res: Response): number | null {
  const raw = res.headers?.get?.('retry-after') || res.headers?.get?.('Retry-After');
  if (!raw) return null;
  const num = Number(raw);
  if (Number.isFinite(num) && num >= 0) return Math.ceil(num);
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : 0;
  }
  return null;
}

function defaultStatusMessage(status: number, retryAfterSeconds: number | null): string {
  if (status === 400) return 'The request could not be processed. Please check your input.';
  if (status === 401) return 'Authentication required. Please sign in and try again.';
  if (status === 403) return 'You do not have permission to perform this action.';
  if (status === 404) return 'The requested resource was not found.';
  if (status === 409) return 'This operation conflicts with an active or existing state. Please wait and try again.';
  if (status === 413) return 'The uploaded file exceeds the maximum allowed size.';
  if (status === 422) return 'Please check the submitted fields and try again.';
  if (status === 429) {
    return retryAfterSeconds !== null
      ? `Too many requests. Please wait ${retryAfterSeconds}s and try again.`
      : 'Too many requests. Please wait a moment and try again.';
  }
  if (status >= 502 && status <= 504) {
    return 'The server is restarting or timed out. Please try again in a moment.';
  }
  if (status >= 500) return 'A server error occurred. Please try again later.';
  return `Request failed (${status})`;
}

function extractErrorDetail(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as { detail?: unknown; error?: unknown; message?: unknown };
  const raw = record.detail ?? record.error ?? record.message;
  if (raw === undefined || raw === null) return null;
  const text = typeof raw === 'string' ? raw.trim() : JSON.stringify(raw);
  return text ? redactClientSecrets(text) : null;
}

async function safeParseResponse<T = unknown>(
  res: Response,
): Promise<{ empty: boolean; isJson: boolean; parseError: boolean; data: T | null }> {
  const ct = (res.headers?.get?.('content-type') || '').toLowerCase();
  const raw = await res.text();
  if (!raw.trim()) {
    return { empty: true, isJson: ct.includes('application/json'), parseError: false, data: null };
  }
  const looksJson = ct.includes('application/json') || raw.trimStart().startsWith('{') || raw.trimStart().startsWith('[');
  if (looksJson) {
    try {
      return { empty: false, isJson: true, parseError: false, data: JSON.parse(raw) as T };
    } catch {
      return { empty: false, isJson: true, parseError: true, data: null };
    }
  }
  return { empty: false, isJson: false, parseError: false, data: null };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const callerSignal = init.signal;
  let timedOut = false;

  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) {
      throw new ApiError('Request was cancelled.', { code: 'ABORTED', isNetworkError: false });
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
    : null;

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw new ApiError(`Request timed out after ${Math.round(timeoutMs / 1000)}s. Please try again.`, {
        code: 'TIMEOUT',
        isTimeout: true,
      });
    }
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ApiError('Request was cancelled.', { code: 'ABORTED' });
    }
    const rawMsg = err instanceof Error ? redactClientSecrets(err.message) : 'Network connection failed.';
    throw new ApiError(rawMsg || 'Unable to reach the server. Please check your connection.', {
      code: 'NETWORK_ERROR',
      isNetworkError: true,
      detail: rawMsg,
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
  }
}

export async function getAuthConfig(): Promise<AuthConfigResponse> {
  if (authConfigCache) return authConfigCache;
  const res = await fetchWithTimeout(resolveApiUrl('/api/auth/config'), {}, DEFAULT_REQUEST_TIMEOUT_MS);
  if (!res.ok) {
    const parsed = await safeParseResponse(res);
    const retryAfter = parseRetryAfterSeconds(res);
    const detail = extractErrorDetail(parsed.data) || 'Unable to load authentication configuration.';
    throw new ApiError(detail, { status: res.status, retryAfterSeconds: retryAfter, detail });
  }
  const parsed = await safeParseResponse<AuthConfigResponse>(res);
  if (!parsed.data || parsed.parseError) {
    throw new ApiError('The server returned an unexpected response while loading configuration. Please refresh the page.', {
      status: res.status,
      code: 'INVALID_RESPONSE',
    });
  }
  authConfigCache = parsed.data;
  return parsed.data;
}

export async function initializeClientAuth(
  onUserChange: (user: AuthUserSummary | null) => void,
): Promise<{ mode: 'firebase' | 'local-demo' | 'unconfigured'; cleanup: () => void }> {
  const config = await getAuthConfig();
  if (!config?.configured || !config.apiKey || !config.projectId) {
    if (config?.localDemoEnabled) {
      setTokenProvider(async () => null);
      onUserChange({
        uid: 'local-demo-user',
        email: 'demo@marketpulse.local',
        displayName: 'Local Workspace',
        isLocalDemo: true,
      });
      return { mode: 'local-demo', cleanup: () => {} };
    }
    setTokenProvider(async () => null);
    onUserChange(null);
    return { mode: 'unconfigured', cleanup: () => {} };
  }

  const [appMod, authMod] = await Promise.all([import('firebase/app'), import('firebase/auth')]);
  firebaseAppMod = appMod;
  firebaseAuthMod = authMod;
  const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(config);
  firebaseAuthInstance = authMod.getAuth(app);
  googleProvider = new authMod.GoogleAuthProvider();

  setTokenProvider(async () => {
    const user = firebaseAuthInstance?.currentUser;
    if (!user) return null;
    return user.getIdToken();
  });

  const unsubscribe = authMod.onAuthStateChanged(firebaseAuthInstance, (user) => {
    if (!user) {
      onUserChange(null);
      return;
    }
    onUserChange({
      uid: user.uid,
      email: user.email || '',
      displayName: user.displayName || user.email || 'Signed in',
      isLocalDemo: false,
    });
  });

  return { mode: 'firebase', cleanup: unsubscribe };
}

export async function signInWithGoogle(): Promise<void> {
  if (!firebaseAuthMod || !firebaseAuthInstance || !googleProvider) {
    throw new Error('Google sign-in is not configured in this environment.');
  }
  await firebaseAuthMod.signInWithPopup(firebaseAuthInstance, googleProvider);
}

export async function signOutClient(): Promise<void> {
  if (firebaseAuthMod && firebaseAuthInstance) {
    await firebaseAuthMod.signOut(firebaseAuthInstance);
  }
}

export async function apiFetch<T = unknown>(path: string, init: ApiFetchOptions = {}): Promise<T> {
  const { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, skipAuth = false, ...fetchInit } = init;
  const headers = new Headers(fetchInit.headers);
  if (!skipAuth) {
    const token = await tokenProvider();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }
  if (fetchInit.body && !(fetchInit.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetchWithTimeout(resolveApiUrl(path), { ...fetchInit, headers }, timeoutMs);
  if (!res.ok) {
    const retryAfterSeconds = parseRetryAfterSeconds(res);
    const parsed = await safeParseResponse(res);
    const serverDetail = extractErrorDetail(parsed.data);
    const message =
      res.status >= 500
        ? (res.status >= 502 && res.status <= 504
            ? defaultStatusMessage(res.status, retryAfterSeconds)
            : serverDetail || defaultStatusMessage(res.status, retryAfterSeconds))
        : serverDetail || defaultStatusMessage(res.status, retryAfterSeconds);
    throw new ApiError(redactClientSecrets(message), {
      status: res.status,
      retryAfterSeconds,
      detail: serverDetail || message,
    });
  }

  if (res.status === 204 || res.status === 205) return undefined as T;
  const parsed = await safeParseResponse<T>(res);
  if (parsed.empty) return undefined as T;
  if (parsed.parseError || !parsed.isJson || parsed.data === null) {
    throw new ApiError('The server returned an unexpected non-JSON response. Please refresh and try again.', {
      status: res.status,
      code: 'INVALID_RESPONSE',
    });
  }
  return parsed.data;
}

export async function downloadAuthenticatedFile(
  url: string,
  fallbackName: string,
  timeoutMs = LONG_REQUEST_TIMEOUT_MS,
): Promise<void> {
  const headers = new Headers();
  const token = await tokenProvider();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await fetchWithTimeout(resolveApiUrl(url), { headers }, timeoutMs);
  if (!res.ok) {
    const retryAfterSeconds = parseRetryAfterSeconds(res);
    const parsed = await safeParseResponse(res);
    const serverDetail = extractErrorDetail(parsed.data);
    const message = serverDetail || defaultStatusMessage(res.status, retryAfterSeconds);
    throw new ApiError(redactClientSecrets(message), {
      status: res.status,
      retryAfterSeconds,
      detail: serverDetail || message,
    });
  }
  const blob = await res.blob();
  const disposition = res.headers?.get?.('Content-Disposition') || '';
  const match = disposition.match(/filename="?([^";]+)"?/i);
  const filename = match?.[1] || fallbackName;
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(href);
}

// Auth
export const getCurrentUser = () => apiFetch<CurrentUserProfile>('/api/auth/me');

// Sessions
export const listSessions = () => apiFetch<ResearchSession[]>('/api/sessions');
export const createSession = (name: string, description?: string) =>
  apiFetch<ResearchSession>('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ name, description: description || null }),
  });
export const updateSession = (sessionId: string, patch: { name?: string; description?: string | null; status?: string }) =>
  apiFetch<ResearchSession>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
export const deleteSession = (sessionId: string) =>
  apiFetch<void>(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });

// Documents & Executions
export const listExecutions = async () => {
  const data = await apiFetch<{ executions: ExecutionHistoryItem[]; persistence?: string }>('/api/documents/history');
  return data.executions || [];
};
export const getExecution = (executionId: string) =>
  apiFetch<ExecutionResult>(`/api/documents/${encodeURIComponent(executionId)}/results`);
export const getLatestExecution = () => apiFetch<ExecutionResult>('/api/documents/latest/results');
export const deleteDocument = (documentId: string) =>
  apiFetch<void>(`/api/documents/${encodeURIComponent(documentId)}`, { method: 'DELETE' });

export const uploadDocument = async (file: File, sessionId?: string | null): Promise<ExecutionResult> => {
  const form = new FormData();
  form.append('file', file);
  if (sessionId) form.append('session_id', sessionId);
  return apiFetch<ExecutionResult>('/api/documents/upload', {
    method: 'POST',
    body: form,
    timeoutMs: LONG_REQUEST_TIMEOUT_MS,
  });
};

export const resumeWorkflow = (executionId: string, retryFromStage?: number) =>
  apiFetch<ExecutionResult>(`/api/documents/${encodeURIComponent(executionId)}/workflow/resume`, {
    method: 'POST',
    body: JSON.stringify(retryFromStage !== undefined ? { retry_from_stage: retryFromStage } : {}),
    timeoutMs: LONG_REQUEST_TIMEOUT_MS,
  });

export const runRetrievalEvaluation = (
  executionId: string,
  options: { top_k?: number; mode?: 'hybrid' | 'vector' | 'bm25' } = {},
) =>
  apiFetch<Record<string, unknown>>(
    `/api/documents/${encodeURIComponent(executionId)}/retrieval-evaluation/run`,
    {
      method: 'POST',
      body: JSON.stringify(options),
      timeoutMs: 60_000,
    },
  );

export const submitDisagreementReview = (
  executionId: string,
  payload: { disagreement_id: string; item_id?: string | null; status: 'open' | 'reviewed'; note?: string },
) =>
  apiFetch<{
    status: string;
    evidence_verification?: ExecutionResult['evidence_verification'];
    analyst_reviews?: ExecutionResult['analyst_reviews'];
    analyst_explanations?: ExecutionResult['analyst_explanations'];
  }>(`/api/documents/${encodeURIComponent(executionId)}/disagreements/review`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });

// Comparison
export const listComparisonDocuments = async () => {
  const data = await apiFetch<{ documents: EligibleComparisonDocument[] }>('/api/comparison/documents');
  return data.documents || [];
};

export const listComparisonResults = async (kind?: 'peer' | 'year_over_year', limit?: number) => {
  const qs = new URLSearchParams();
  if (kind) qs.set('kind', kind);
  if (limit !== undefined) qs.set('limit', String(limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const data = await apiFetch<{ comparisons: ComparisonResponse[]; persistence?: string }>(
    `/api/comparison/results${suffix}`,
  );
  return data.comparisons || [];
};

export const getYoYComparison = (
  executionId: string,
  params: { previousPeriod?: string; currentPeriod?: string; scope?: string } = {},
) => {
  const qs = new URLSearchParams();
  if (params.previousPeriod) qs.set('previous_period', params.previousPeriod);
  if (params.currentPeriod) qs.set('current_period', params.currentPeriod);
  if (params.scope) qs.set('scope', params.scope);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return apiFetch<ComparisonResponse>(`/api/comparison/year-over-year/${encodeURIComponent(executionId)}${suffix}`);
};

export const compareCompanies = (payload: {
  mode: 'companies' | 'periods';
  left_document_id: string;
  right_document_id?: string;
  period?: string;
  previous_period?: string;
  current_period?: string;
  scope?: string;
  left_company_name?: string;
  right_company_name?: string;
  confirm_company_identity?: boolean;
}) =>
  apiFetch<ComparisonResponse>('/api/comparison/compare', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

// Research Search, Ask & Chat
export const getRagStats = () => apiFetch<Record<string, unknown>>('/api/rag/stats');

export const searchResearch = (
  query: string,
  options: { filters?: ResearchSearchFilters; top_k?: number; mode?: 'hybrid' | 'vector' | 'bm25' } = {},
) =>
  apiFetch<ResearchSearchResponse>('/api/research/search', {
    method: 'POST',
    body: JSON.stringify({ query, ...options }),
  });

export const askResearch = (executionId: string, question: string) =>
  apiFetch<ResearchAnswerResponse>('/api/research/ask', {
    method: 'POST',
    body: JSON.stringify({ execution_id: executionId, question }),
    timeoutMs: 60_000,
  });

export const getChatHistory = async (executionId: string) => {
  const data = await apiFetch<{ messages: ChatMessage[] }>(
    `/api/research/chat/history/${encodeURIComponent(executionId)}`,
  );
  return data.messages || [];
};

export const sendResearchChat = (executionId: string, question: string) =>
  apiFetch<{ answer: string; provider?: string; messages: ChatMessage[]; citations?: ChatMessage['citations'] }>(
    '/api/research/chat',
    {
      method: 'POST',
      body: JSON.stringify({ execution_id: executionId, question }),
      timeoutMs: 60_000,
    },
  );

export const clearChatHistory = (executionId: string) =>
  apiFetch<{ messages: ChatMessage[] }>(`/api/research/chat/history/${encodeURIComponent(executionId)}`, {
    method: 'DELETE',
  });

// Reports
export const listReports = async (limit?: number) => {
  const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : '';
  const data = await apiFetch<{ reports: ReportListItem[]; count?: number; persistence?: string }>(
    `/api/reports${qs}`,
  );
  return data.reports || [];
};

export const generateReport = (executionId: string, sections?: string[]) =>
  apiFetch<{
    status: string;
    execution_id: string;
    filename: string;
    sections: Record<string, unknown>;
    note?: string;
  }>('/api/reports/generate', {
    method: 'POST',
    body: JSON.stringify(sections ? { execution_id: executionId, sections } : { execution_id: executionId }),
    timeoutMs: 60_000,
  });

export const getReportPreview = (executionId: string, includeEvaluation = true, agent = 'complete') =>
  apiFetch<ReportPreviewDocument>(
    `/api/documents/${encodeURIComponent(executionId)}/reports/preview?agent=${encodeURIComponent(agent)}&include_evaluation=${includeEvaluation ? 'true' : 'false'}`,
  );

// Global Floating ChartBot (LangGraph.js NL-to-SQL + Safe Charts)
export const queryChartBot = (payload: {
  question: string;
  execution_id?: string | null;
  page_context?: {
    activePage?: PageId;
    activeCompanyLabel?: string;
    activeFilename?: string;
    scope?: string;
  };
}) =>
  apiFetch<ChartBotQueryResponse>('/api/chartbot/query', {
    method: 'POST',
    body: JSON.stringify(payload),
    timeoutMs: 60_000,
  });

// Automated AI Trustworthiness & Evaluation
export const getEvaluationConfig = () =>
  apiFetch<{ weights: EvaluationWeights; formula: string }>('/api/evaluation/config');
export const getLatestAiEvaluation = () => apiFetch<AiEvaluationRun>('/api/evaluation/latest');
export const getAiEvaluationHistory = () =>
  apiFetch<{ runs: EvaluationHistoryItem[]; config?: { weights: EvaluationWeights; formula: string } }>('/api/evaluation/history');
export const runAiEvaluation = (trigger: 'manual' | 'scheduled' = 'manual') =>
  apiFetch<AiEvaluationRun>('/api/evaluation/run', {
    method: 'POST',
    body: JSON.stringify({ trigger }),
    timeoutMs: 90_000,
  });
export const updateAiEvaluationWeights = (weights: EvaluationWeights) =>
  apiFetch<{ status: string; weights: EvaluationWeights; formula: string }>('/api/evaluation/config', {
    method: 'PUT',
    body: JSON.stringify({ weights }),
  });

// Agents & Infrastructure Health
export const getAgentStatus = (executionId?: string) =>
  apiFetch<AgentStatusResponse>(
    executionId ? `/api/agents/status/${encodeURIComponent(executionId)}` : '/api/agents/status',
  );
export const getPythonHealth = (force = false) =>
  apiFetch<HealthStatusResponse>(`/api/python/health${force ? '?force=true' : ''}`);
export const getProviderHealth = () =>
  apiFetch<HealthStatusResponse>('/api/ai/providers/health');
export const getInfraStatus = () => apiFetch<Record<string, unknown>>('/api/infra/status');
export const getObservabilityTraces = (limit = 25, executionId?: string) => {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (executionId) qs.set('execution_id', executionId);
  return apiFetch<{
    langsmith: Record<string, unknown>;
    count: number;
    traces: Array<Record<string, unknown>>;
  }>(`/api/observability/traces?${qs.toString()}`);
};

// Keep module import reference unused-free warning clean
void firebaseAppMod;
