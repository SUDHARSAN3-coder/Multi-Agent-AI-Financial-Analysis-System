import { useState, type ReactNode } from 'react';
import {
  BarChart3,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquareText,
  Scale,
  Settings,
  ShieldAlert,
  Upload,
  X,
} from 'lucide-react';
import type { AuthUserSummary, ExecutionHistoryItem, PageId } from '../types/marketpulse.ts';
import { useTheme } from '../lib/theme.tsx';
import { FloatingChartBot } from './FloatingChartBot.tsx';

interface LayoutProps {
  activePage: PageId;
  onNavigate: (page: PageId) => void;
  user: AuthUserSummary | null;
  onSignOut: () => void;
  executions: ExecutionHistoryItem[];
  activeExecutionId: string | null;
  onSelectExecution: (executionId: string) => void;
  activeCompanyLabel: string;
  children: ReactNode;
}

const NAV_ITEMS: Array<{ id: PageId; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'workspace', label: 'Research Workspace', icon: FolderOpen },
  { id: 'statements', label: 'Financial Statements', icon: FileSpreadsheet },
  { id: 'health', label: 'Financial Health', icon: BarChart3 },
  { id: 'comparison', label: 'Company Comparison', icon: Scale },
  { id: 'risks', label: 'Risk Intelligence', icon: ShieldAlert },
  { id: 'insights', label: 'Research Insights', icon: MessageSquareText },
  { id: 'reports', label: 'Reports', icon: FileText },
  { id: 'settings', label: 'Settings', icon: Settings },
];

const PAGE_TITLES: Record<PageId, { title: string; subtitle: string }> = {
  overview: {
    title: 'Overview',
    subtitle: 'Verified financial summary, headline performance, and recent research sessions.',
  },
  workspace: {
    title: 'Research Workspace',
    subtitle: 'Organize research sessions and upload annual reports, spreadsheets, or CSV statements.',
  },
  statements: {
    title: 'Financial Statements',
    subtitle: 'Verified income statement, balance sheet, and cash flow figures with source citations.',
  },
  health: {
    title: 'Financial Health',
    subtitle: 'Liquidity, solvency, profitability, and return ratios calculated strictly from verified inputs.',
  },
  comparison: {
    title: 'Company Comparison',
    subtitle: 'Year-over-year and peer comparisons aligned by canonical period, scope, and unit.',
  },
  risks: {
    title: 'Risk Intelligence',
    subtitle: 'Source-grounded findings grouped by confirmed risks, ambiguous disclosures, and data issues.',
  },
  insights: {
    title: 'Research Insights',
    subtitle: 'Company brief and citation-grounded questions over the active financial filing.',
  },
  reports: {
    title: 'Reports',
    subtitle: 'Structured eight-section financial report preview with PDF, JSON, and CSV exports.',
  },
  settings: {
    title: 'Settings',
    subtitle: 'Manage workspace appearance and display preferences.',
  },
};

export function Layout({
  activePage,
  onNavigate,
  user,
  onSignOut,
  executions,
  activeExecutionId,
  onSelectExecution,
  activeCompanyLabel,
  children,
}: LayoutProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const meta = PAGE_TITLES[activePage];

  const handleSelect = (page: PageId) => {
    onNavigate(page);
    setDrawerOpen(false);
  };

  const renderSidebarContent = () => (
    <div className="flex h-full flex-col bg-sidebar-bg border-r border-sidebar-border">
      <div className="flex items-center justify-between px-5 h-16 border-b border-sidebar-border">
        <button
          type="button"
          onClick={() => handleSelect('overview')}
          className="flex items-center gap-2.5 text-left cursor-pointer"
        >
          <span className="flex h-8 w-8 items-center justify-center rounded-md bg-brand-mark-bg text-brand-mark-ink text-sm font-bold tracking-tight">
            M
          </span>
          <span className="leading-none">
            <span className="block text-[15px] font-bold tracking-tight text-sidebar-ink">
              Market<span className="text-brand-pulse">Pulse</span>
            </span>
            <span className="mt-1 block text-[11px] font-medium text-sidebar-subtle">
              Financial Intelligence
            </span>
          </span>
        </button>
        <button
          type="button"
          aria-label="Close navigation menu"
          onClick={() => setDrawerOpen(false)}
          className="lg:hidden rounded-md p-1.5 text-sidebar-subtle hover:bg-sidebar-hover hover:text-sidebar-ink cursor-pointer"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <nav aria-label="Primary navigation" className="flex-1 overflow-y-auto px-3 py-4 space-y-1">
        {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
          const isActive = activePage === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => handleSelect(id)}
              aria-current={isActive ? 'page' : undefined}
              className={`relative w-full flex items-center gap-3 rounded-md px-3 py-2 text-[13.5px] font-medium transition-colors cursor-pointer ${
                isActive
                  ? 'bg-sidebar-active-bg text-sidebar-active-ink'
                  : 'text-sidebar-muted hover:bg-sidebar-hover hover:text-sidebar-ink'
              }`}
            >
              {isDark && isActive && (
                <span
                  aria-hidden="true"
                  className="absolute left-0 top-1/2 -translate-y-1/2 h-5 w-[3px] rounded-r-full bg-highlight"
                />
              )}
              <Icon
                className={`h-4 w-4 shrink-0 ${
                  isActive ? 'text-sidebar-active-icon' : ''
                }`}
                strokeWidth={isActive ? 2.25 : 1.75}
              />
              <span className="truncate">{label}</span>
            </button>
          );
        })}
      </nav>

      <div className="border-t border-sidebar-border p-4 space-y-3">
        <button
          type="button"
          onClick={() => handleSelect('workspace')}
          className="w-full flex items-center justify-center gap-2 rounded-md bg-sidebar-cta-bg px-3 py-2 text-[13px] font-semibold text-sidebar-cta-ink hover:bg-sidebar-cta-hover transition-colors cursor-pointer"
        >
          <Upload className="h-3.5 w-3.5" />
          Upload Filing
        </button>

        {user && (
          <div className="flex items-center justify-between gap-2 pt-2 border-t border-sidebar-border">
            <div className="min-w-0">
              <div className="truncate text-[12.5px] font-semibold text-sidebar-ink">
                {user.displayName}
              </div>
              <div className="truncate text-[11px] text-sidebar-subtle">
                {user.isLocalDemo ? 'Local workspace' : user.email}
              </div>
            </div>
            {!user.isLocalDemo && (
              <button
                type="button"
                aria-label="Sign out"
                onClick={onSignOut}
                className="rounded-md p-1.5 text-sidebar-subtle hover:bg-sidebar-hover hover:text-sidebar-ink cursor-pointer"
              >
                <LogOut className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-canvas flex">
      {/* Desktop sidebar */}
      <aside className="hidden lg:block lg:w-64 lg:shrink-0 lg:sticky lg:top-0 lg:h-screen">
        {renderSidebarContent()}
      </aside>

      {/* Mobile drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <button
            type="button"
            aria-label="Dismiss navigation overlay"
            onClick={() => setDrawerOpen(false)}
            className="fixed inset-0 bg-overlay cursor-pointer"
          />
          <aside className="relative z-10 w-64 max-w-[82vw] h-full shadow-xl">
            {renderSidebarContent()}
          </aside>
        </div>
      )}

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-30 h-16 bg-header-bg backdrop-blur border-b border-line px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              aria-label="Open navigation menu"
              onClick={() => setDrawerOpen(true)}
              className="lg:hidden rounded-md p-2 -ml-2 text-ink-secondary hover:bg-subtle hover:text-ink cursor-pointer"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="min-w-0">
              <h1 className="truncate text-[16px] sm:text-[18px] font-bold tracking-tight text-ink leading-tight">
                {meta.title}
              </h1>
              <p className="hidden sm:block truncate text-[12px] text-ink-muted">
                {activeCompanyLabel && activePage !== 'settings'
                  ? `${activeCompanyLabel} · ${meta.subtitle}`
                  : meta.subtitle}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {executions.length > 0 && activePage !== 'settings' && (
              <div className="flex items-center gap-2">
                <label htmlFor="active-document-select" className="sr-only">
                  Active financial document
                </label>
                <select
                  id="active-document-select"
                  value={activeExecutionId || ''}
                  onChange={(e) => onSelectExecution(e.target.value)}
                  className="max-w-[170px] sm:max-w-[260px] rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] font-medium text-ink focus:border-accent"
                >
                  {executions.map((item) => (
                    <option key={item.execution_id} value={item.execution_id}>
                      {item.filename}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </header>

        <main className="flex-1 w-full max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8 py-6 pb-24">
          {children}
        </main>
      </div>

      <FloatingChartBot
        activePage={activePage}
        activeExecutionId={activeExecutionId}
        activeCompanyLabel={activeCompanyLabel}
        activeFilename={executions.find((item) => item.execution_id === activeExecutionId)?.filename}
      />
    </div>
  );
}
