import type {
  AiEvaluationRun,
  AuthConfigResponse,
  AuthUserSummary,
  ChartBotQueryResponse,
  ChatMessage,
  ComparisonResponse,
  EligibleComparisonDocument,
  EvaluationHistoryItem,
  EvaluationWeights,
  ExecutionHistoryItem,
  ExecutionResult,
  PageId,
  ReportPreviewDocument,
  ResearchSession,
} from '../types/marketpulse.ts';

type TokenProvider = () => Promise<string | null>;

let tokenProvider: TokenProvider = async () => null;
let authConfigCache: AuthConfigResponse | null = null;
let firebaseAppMod: typeof import('firebase/app') | null = null;
let firebaseAuthMod: typeof import('firebase/auth') | null = null;
let firebaseAuthInstance: import('firebase/auth').Auth | null = null;
let googleProvider: import('firebase/auth').GoogleAuthProvider | null = null;

export function setTokenProvider(fn: TokenProvider): void {
  tokenProvider = fn;
}

async function safeParseJson<T = unknown>(res: Response): Promise<T | null> {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const raw = await res.text();
  if (!raw.trim()) return null;
  if (ct.includes('application/json') || raw.trimStart().startsWith('{') || raw.trimStart().startsWith('[')) {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  return null;
}

export async function getAuthConfig(): Promise<AuthConfigResponse> {
  if (authConfigCache) return authConfigCache;
  const res = await fetch('/api/auth/config');
  if (!res.ok) throw new Error('Unable to load authentication configuration.');
  const data = await safeParseJson<AuthConfigResponse>(res);
  if (!data) {
    throw new Error('The server returned an unexpected response while loading configuration. Please refresh the page.');
  }
  authConfigCache = data;
  return data;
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

export async function apiFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const token = await tokenProvider();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, { ...init, headers });
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    const errBody = await safeParseJson<{ detail?: unknown; error?: unknown }>(res);
    if (errBody?.detail) message = String(errBody.detail);
    else if (errBody?.error) message = String(errBody.error);
    else if (res.status >= 502 && res.status <= 504) {
      message = 'The server is restarting or timed out. Please try again in a moment.';
    }
    const err = new Error(message) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return undefined as T;
  const data = await safeParseJson<T>(res);
  if (data === null) {
    throw new Error('The server returned an unexpected non-JSON response. Please refresh and try again.');
  }
  return data;
}

export async function downloadAuthenticatedFile(url: string, fallbackName: string): Promise<void> {
  const headers = new Headers();
  const token = await tokenProvider();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(url, { headers });
  if (!res.ok) {
    let message = `Download failed (${res.status})`;
    const errBody = await safeParseJson<{ detail?: unknown }>(res);
    if (errBody?.detail) message = String(errBody.detail);
    throw new Error(message);
  }
  const blob = await res.blob();
  const disposition = res.headers.get('Content-Disposition') || '';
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

export const uploadDocument = async (file: File, sessionId?: string | null): Promise<ExecutionResult> => {
  const form = new FormData();
  form.append('file', file);
  if (sessionId) form.append('session_id', sessionId);
  return apiFetch<ExecutionResult>('/api/documents/upload', {
    method: 'POST',
    body: form,
  });
};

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

// Research Chat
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
    },
  );

export const clearChatHistory = (executionId: string) =>
  apiFetch<{ messages: ChatMessage[] }>(`/api/research/chat/history/${encodeURIComponent(executionId)}`, {
    method: 'DELETE',
  });

// Reports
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
  });

// Automated AI Trustworthiness & Evaluation
export const getLatestAiEvaluation = () => apiFetch<AiEvaluationRun>('/api/evaluation/latest');
export const getAiEvaluationHistory = () =>
  apiFetch<{ runs: EvaluationHistoryItem[]; config?: { weights: EvaluationWeights; formula: string } }>('/api/evaluation/history');
export const runAiEvaluation = (trigger: 'manual' | 'scheduled' = 'manual') =>
  apiFetch<AiEvaluationRun>('/api/evaluation/run', {
    method: 'POST',
    body: JSON.stringify({ trigger }),
  });
export const updateAiEvaluationWeights = (weights: EvaluationWeights) =>
  apiFetch<{ status: string; weights: EvaluationWeights; formula: string }>('/api/evaluation/config', {
    method: 'PUT',
    body: JSON.stringify({ weights }),
  });

export const getInfraStatus = () => apiFetch<Record<string, unknown>>('/api/infra/status');

// Keep module import reference unused-free warning clean
void firebaseAppMod;
