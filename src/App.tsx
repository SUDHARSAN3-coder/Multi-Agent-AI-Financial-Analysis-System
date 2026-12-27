import { useCallback, useEffect, useState } from 'react';
import {
  getExecution,
  initializeClientAuth,
  listExecutions,
  listSessions,
  signOutClient,
} from './lib/api.ts';
import type {
  AuthUserSummary,
  ExecutionHistoryItem,
  ExecutionResult,
  PageId,
  ResearchSession,
} from './types/marketpulse.ts';
import { Layout } from './components/Layout.tsx';
import { AuthGate } from './components/AuthGate.tsx';
import { formatCompanyHeading } from './lib/format.ts';
import { OverviewPage } from './components/OverviewPage.tsx';
import { ResearchWorkspacePage } from './components/ResearchWorkspacePage.tsx';
import { FinancialAnalysisPage } from './components/FinancialAnalysisPage.tsx';
import { FinancialHealthPage } from './components/FinancialHealthPage.tsx';
import { CompanyComparisonPage } from './components/CompanyComparisonPage.tsx';
import { RiskIntelligencePage } from './components/RiskIntelligencePage.tsx';
import { ResearchInsightsPage } from './components/ResearchInsightsPage.tsx';
import { ReportsPage } from './components/ReportsPage.tsx';
import { SettingsPage } from './components/SettingsPage.tsx';

export function App() {
  const [authReady, setAuthReady] = useState(false);
  const [authMode, setAuthMode] = useState<'firebase' | 'local-demo' | 'unconfigured'>('local-demo');
  const [user, setUser] = useState<AuthUserSummary | null>(null);

  const [activePage, setActivePage] = useState<PageId>('overview');
  const [sessions, setSessions] = useState<ResearchSession[]>([]);
  const [executions, setExecutions] = useState<ExecutionHistoryItem[]>([]);
  const [activeExecutionId, setActiveExecutionId] = useState<string | null>(null);
  const [execution, setExecution] = useState<ExecutionResult | null>(null);
  const [loadingData, setLoadingData] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);

  useEffect(() => {
    let cleanup = () => {};
    void initializeClientAuth((nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
    })
      .then((res) => {
        setAuthMode(res.mode);
        cleanup = res.cleanup;
      })
      .catch((err) => {
        setBannerError(err instanceof Error ? err.message : 'Unable to initialize workspace.');
        setAuthReady(true);
      });
    return () => cleanup();
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const list = await listSessions();
      setSessions(Array.isArray(list) ? list : []);
    } catch {
      setSessions([]);
    }
  }, []);

  const loadExecutionDetails = useCallback(async (execId: string) => {
    try {
      const detail = await getExecution(execId);
      setExecution(detail);
      setActiveExecutionId(detail.execution_id);
      setBannerError(null);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not load document analysis.');
    }
  }, []);

  const refreshAll = useCallback(async () => {
    if (!user) return;
    setLoadingData(true);
    setBannerError(null);
    try {
      const [sessionList, execList] = await Promise.all([
        listSessions().catch(() => [] as ResearchSession[]),
        listExecutions().catch(() => [] as ExecutionHistoryItem[]),
      ]);
      setSessions(Array.isArray(sessionList) ? sessionList : []);
      setExecutions(Array.isArray(execList) ? execList : []);
      if (execList.length > 0) {
        const preferred =
          activeExecutionId && execList.some((e) => e.execution_id === activeExecutionId)
            ? activeExecutionId
            : execList[0].execution_id;
        await loadExecutionDetails(preferred);
      } else {
        setActiveExecutionId(null);
        setExecution(null);
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not load workspace data.');
    } finally {
      setLoadingData(false);
    }
  }, [user, activeExecutionId, loadExecutionDetails]);

  useEffect(() => {
    if (!authReady || !user) return;
    void refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authReady, user?.uid]);

  const handleSelectExecution = (execId: string) => {
    if (!execId) return;
    void loadExecutionDetails(execId);
  };

  const handleUploadComplete = async (result: ExecutionResult) => {
    setExecution(result);
    setActiveExecutionId(result.execution_id);
    const execList = await listExecutions().catch(() => []);
    setExecutions(execList);
    await refreshSessions();
    setActivePage('overview');
  };

  const handleExecutionUpdated = (patch: Partial<ExecutionResult>) => {
    setExecution((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const handleSignOut = async () => {
    await signOutClient();
    setSessions([]);
    setExecutions([]);
    setExecution(null);
    setActiveExecutionId(null);
  };

  if (!authReady) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center text-sm text-ink-muted">
        Loading MarketPulse…
      </div>
    );
  }

  if (!user && authMode !== 'local-demo') {
    return <AuthGate mode={authMode === 'firebase' ? 'firebase' : 'unconfigured'} />;
  }

  const activeCompanyLabel = formatCompanyHeading(
    execution?.document_metadata?.company_name ||
    execution?.company_name ||
    execution?.filename ||
    '',
  );

  return (
    <Layout
      activePage={activePage}
      onNavigate={setActivePage}
      user={user}
      onSignOut={() => void handleSignOut()}
      executions={executions}
      activeExecutionId={activeExecutionId}
      onSelectExecution={handleSelectExecution}
      activeCompanyLabel={activeCompanyLabel}
    >
      {bannerError && (
        <div
          role="alert"
          className="mb-5 flex items-center justify-between gap-3 rounded-md border border-danger-border bg-danger-soft px-4 py-2.5 text-[13px] text-danger"
        >
          <span>{bannerError}</span>
          <button
            type="button"
            aria-label="Dismiss message"
            onClick={() => setBannerError(null)}
            className="text-xs font-semibold hover:underline cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {loadingData && !execution ? (
        <div className="rounded-lg border border-line bg-surface p-10 text-center text-sm text-ink-muted">
          Loading workspace…
        </div>
      ) : (
        <>
          {activePage === 'overview' && (
            <OverviewPage
              execution={execution}
              executions={executions}
              sessions={sessions}
              onNavigate={setActivePage}
              onSelectExecution={handleSelectExecution}
              onExecutionUpdated={handleExecutionUpdated}
            />
          )}
          {activePage === 'workspace' && (
            <ResearchWorkspacePage
              sessions={sessions}
              executions={executions}
              activeExecutionId={activeExecutionId}
              onSessionsChanged={refreshSessions}
              onUploadComplete={handleUploadComplete}
              onSelectExecution={(id) => {
                handleSelectExecution(id);
                setActivePage('overview');
              }}
            />
          )}
          {activePage === 'statements' && (
            <FinancialAnalysisPage
              execution={execution}
              onExecutionUpdated={handleExecutionUpdated}
            />
          )}
          {activePage === 'health' && (
            <FinancialHealthPage
              execution={execution}
              onExecutionUpdated={handleExecutionUpdated}
            />
          )}
          {activePage === 'comparison' && (
            <CompanyComparisonPage execution={execution} />
          )}
          {activePage === 'risks' && (
            <RiskIntelligencePage
              execution={execution}
              onExecutionUpdated={handleExecutionUpdated}
            />
          )}
          {activePage === 'insights' && (
            <ResearchInsightsPage execution={execution} />
          )}
          {activePage === 'reports' && <ReportsPage execution={execution} />}
          {activePage === 'settings' && <SettingsPage />}
        </>
      )}
    </Layout>
  );
}
export default App;
