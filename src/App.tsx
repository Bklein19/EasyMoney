import { useEffect, useMemo, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  BrowserRouter as Router,
  Routes,
  Route,
  Navigate,
  useLocation,
  useNavigate,
} from 'react-router';
import { Menu, PanelLeftOpen } from 'lucide-react';
import ImportPage from './components/import/ImportPage.jsx';
import TransactionsPage from './components/transactions/TransactionsPage.jsx';
import AccountsPage from './components/accounts/AccountsPage.jsx';
import CategoriesWorkspace from './components/categories/CategoriesWorkspace';
import Sidebar from './components/layout/Sidebar';
import { SidebarContextProvider } from './components/layout/SidebarContext';
import { installNavigationActions } from './components/layout/navigationActions';
import AnalyticsPage from './components/analytics/AnalyticsPage.jsx';
import BudgetingPage from './components/budgeting/BudgetingPage.jsx';
import { NetWorthPage } from './components/investments/NetWorthPage';
import { RetirementPage } from './components/investments/RetirementPage';
import { SavingsRatePage } from './components/investments/SavingsRatePage';
import { trpc, queryClient } from './api/trpc';
import './App.css';
import BackupsPage from './components/settings/BackupsPage';
import PalettePage from './components/settings/PalettePage';
import AutomaticCategorizationStatus from './components/transactions/AutomaticCategorizationStatus';

import {
  expandReportSelection,
  visibleReportAccounts,
} from './components/investments/reportAccountSelection';

interface ReportAccount {
  status?: string;
  id: number;
  name: string;
  institution: string;
  type: string;
  account_holder?: string | null;
}

interface AppRoutesProps {
  reportSelectedIds: Set<number>;
}

const getInitialSidebarCollapsed = () => {
  try {
    return window.localStorage.getItem('easymoney:sidebar-collapsed') === 'true';
  } catch {
    return false;
  }
};

function App() {
  const maintenance = useQuery({
    ...trpc.imports.parserRefreshStatus.queryOptions(),
    refetchInterval: 3000,
  });
  const wasRefreshing = useRef(false);
  useEffect(() => {
    const running = maintenance.data?.running;
    if (running === undefined) return;
    if (wasRefreshing.current && !running) void queryClient.invalidateQueries();
    wasRefreshing.current = running;
  }, [maintenance.data?.running]);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(getInitialSidebarCollapsed);
  const [isSidebarPeekOpen, setIsSidebarPeekOpen] = useState(false);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const mobileTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!isMobileSidebarOpen) return;
    const desktop = window.matchMedia('(min-width: 769px)');
    const close = () => setIsMobileSidebarOpen(false);
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !document.querySelector('.sidebar-overflow[open], [role="dialog"]')
      )
        close();
    };
    document.querySelector<HTMLButtonElement>('.sidebar-dismiss')?.focus();
    desktop.addEventListener('change', close);
    window.addEventListener('keydown', escape, true);
    return () => {
      desktop.removeEventListener('change', close);
      window.removeEventListener('keydown', escape, true);
      mobileTrigger.current?.focus();
    };
  }, [isMobileSidebarOpen]);
  const [selectedReportAccountIds, setSelectedReportAccountIds] = useState<Set<number> | null>(
    null,
  );
  // The navigation shell needs account metadata, not the entire investment report.
  const reportAccountsQuery = useQuery(trpc.accounts.list.queryOptions({ includeArchived: true }));
  const reportAccounts: ReportAccount[] = useMemo(
    () =>
      (reportAccountsQuery.data?.accounts ?? []).map((account) => ({
        ...account,
        institution: account.institution ?? '',
        account_holder: account.accountHolder,
      })),
    [reportAccountsQuery.data?.accounts],
  );
  const pickerAccounts = visibleReportAccounts(reportAccounts);

  const handleSidebarCollapsedChange = (nextValue: boolean) => {
    setIsSidebarCollapsed(nextValue);
    setIsSidebarPeekOpen(false);
    window.localStorage.setItem('easymoney:sidebar-collapsed', String(nextValue));
  };

  useEffect(() => {
    if (!isSidebarCollapsed || !isSidebarPeekOpen) return undefined;

    const handlePointerMove = (event: PointerEvent) => {
      if (document.body.classList.contains('sidebar-resizing')) return;
      const sidebar = document.querySelector('.sidebar');
      if (!sidebar) return;
      const rect = sidebar.getBoundingClientRect();
      if (event.clientX > rect.right + 16 && !sidebar.querySelector('.sidebar-overflow[open]')) {
        setIsSidebarPeekOpen(false);
      }
    };

    const handleWindowBlur = () => setIsSidebarPeekOpen(false);

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [isSidebarCollapsed, isSidebarPeekOpen]);

  const reportSelectedIds = useMemo(
    () => selectedReportAccountIds ?? new Set(reportAccounts.map((account) => account.id)),
    [reportAccounts, selectedReportAccountIds],
  );

  return (
    <Router>
      <SidebarContextProvider>
        <div
          className={`app-shell ${isSidebarCollapsed ? 'app-shell--sidebar-collapsed' : ''} ${isSidebarPeekOpen ? 'app-shell--sidebar-peek' : ''}`}
        >
          <div
            className="desktop-window-drag-strip electrobun-webkit-app-region-drag"
            aria-hidden="true"
          />
          <Sidebar
            isMobileOpen={isMobileSidebarOpen}
            onClose={() => setIsMobileSidebarOpen(false)}
            isCollapsed={isSidebarCollapsed}
            isPeekOpen={isSidebarPeekOpen}
            onCollapsedChange={handleSidebarCollapsedChange}
            reportAccounts={pickerAccounts}
            selectedReportAccountIds={
              new Set(
                pickerAccounts
                  .filter((account) => reportSelectedIds.has(account.id))
                  .map((account) => account.id),
              )
            }
            onReportAccountSelectionChange={(ids) =>
              setSelectedReportAccountIds(expandReportSelection(reportAccounts, ids))
            }
          />
          {isSidebarCollapsed && (
            <div
              className="sidebar-peek-zone"
              onPointerEnter={() => setIsSidebarPeekOpen(true)}
              onMouseEnter={() => setIsSidebarPeekOpen(true)}
              aria-hidden="true"
            />
          )}
          <div className="app-content" inert={isMobileSidebarOpen}>
            <div className="mobile-app-bar">
              <button
                ref={mobileTrigger}
                className="btn btn--ghost btn--icon"
                type="button"
                aria-label="Open navigation"
                aria-controls="navigation"
                aria-expanded={isMobileSidebarOpen}
                onClick={() => setIsMobileSidebarOpen(true)}
              >
                <Menu size={20} />
              </button>
              EasyMoney
            </div>
            {isSidebarCollapsed && (
              <button
                type="button"
                className="sidebar-restore btn btn--secondary btn--icon"
                aria-label="Show sidebar"
                title="Show sidebar"
                onClick={() => handleSidebarCollapsedChange(false)}
              >
                <PanelLeftOpen size={17} />
              </button>
            )}
            <main className="app-main">
              <AutomaticCategorizationStatus />
              <AppRoutes reportSelectedIds={reportSelectedIds} />
            </main>
          </div>
        </div>
      </SidebarContextProvider>
    </Router>
  );
}

function AppRoutes({ reportSelectedIds }: AppRoutesProps) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useLayoutEffect(() => {
    document.querySelector('.app-main')?.scrollTo(0, 0);
  }, [pathname]);
  useEffect(
    () =>
      installNavigationActions(window, (delta) => {
        void navigate(delta);
      }),
    [navigate],
  );
  useEffect(() => {
    const editAccount = (event: Event) => {
      const id: unknown = (event as CustomEvent).detail;
      if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
        navigate(`/accounts?edit=${id}`);
    };
    window.addEventListener('easymoney:edit-account', editAccount);
    return () => window.removeEventListener('easymoney:edit-account', editAccount);
  }, [navigate]);
  return (
    <Routes>
      <Route path="/" element={<AnalyticsPage />} />
      <Route path="/transactions" element={<TransactionsPage />} />
      <Route
        path="/transactions/review"
        element={<Navigate to="/categories?view=review&mode=ai" replace />}
      />
      <Route path="/accounts" element={<AccountsPage />} />
      <Route path="/categories" element={<CategoriesWorkspace />} />
      <Route path="/budgeting" element={<BudgetingPage />} />
      <Route
        path="/net-worth"
        element={<NetWorthPage view="networth" selectedIds={reportSelectedIds} />}
      />
      <Route
        path="/performance"
        element={<NetWorthPage view="performance" selectedIds={reportSelectedIds} />}
      />
      <Route path="/savings-rate" element={<SavingsRatePage selectedIds={reportSelectedIds} />} />
      <Route path="/retirement" element={<RetirementPage selectedIds={reportSelectedIds} />} />
      <Route path="/investments" element={<Navigate to="/net-worth" replace />} />
      <Route path="/import" element={<ImportPage />} />
      <Route path="/backups" element={<BackupsPage />} />
      <Route path="/debug/palette" element={<PalettePage />} />
      <Route path="/analytics" element={<Navigate to="/" replace />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export default App;
