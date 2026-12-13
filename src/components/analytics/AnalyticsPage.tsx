import DataCompleteness from '../shared/DataCompleteness';
import { useMemo, useState } from 'react';
import type { FormEvent, ReactNode, UIEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import {
  ArrowLeft,
  ChartColumn,
  ChartLine,
  ChevronDown,
  ChevronRight,
  List,
  Maximize2,
  Percent,
  Search,
  Tags,
  X,
} from 'lucide-react';
import { WindowPicker } from './WindowPicker';
import { presetWindow, windowLabel, zoomWindow, type ReportWindow } from './reportWindow';
import FilterMenu from '../shared/FilterMenu';
import { SidebarAccountList } from '../layout/SidebarContext';
import { useCategories } from '../../hooks/useCategories';
import { useAccounts } from '../../hooks/useAccounts';
import { queryClient, trpc, trpcClient } from '../../api/trpc';
import { formatCurrency, formatDate, getAmountClass } from '../../utils/formatters';

import SpendingExplorer from './SpendingExplorer';
import SpendingTransactions from './SpendingTransactions';
import {
  CategoryChangeFeedback,
  useReviewedCategories,
} from '../transactions/ReviewedTransactions';
import TransactionDetails from '../transactions/TransactionDetails';
import { formatRate, SavingsBreakdown, SavingsChart } from './Savings';
import SpendingTrends from './SpendingTrends';
import IncomeVsExpense from './IncomeVsExpense';
import TopMerchants from './TopMerchants';
import IncomeStreams from './IncomeStreams';
import InvestmentTrends from './InvestmentTrends';
import { sortAnalyticsPeriodsChronologically } from './periodOrder';
import Modal from '../shared/Modal';
import GroupedCategorySelect, { isUncategorized } from '../shared/GroupedCategorySelect';
import type { AnalyticsGroupMode, CategoryFilterMode } from '../../../server/app/analytics.ts';
import type { CategorySummary } from '../../../server/app/types.ts';
import type { AnalyticsPeriodRow } from './PeriodClickOverlay';

import './Analytics.css';

const CASH_FLOW_GROUPS = {
  AUTO: 'Auto',
  DAY: 'Daily',
  WEEK: 'Weekly',
  MONTH: 'Monthly',
  QUARTER: 'Quarterly',
  YEAR: 'Yearly',
} as const;

const DRILLDOWN_PAGE_SIZE = 20;
const CATEGORY_FILTER_MODES = {
  INCLUDE: 'include',
  EXCLUDE: 'exclude',
} as const;

type CategoryFilterModeValue = (typeof CATEGORY_FILTER_MODES)[keyof typeof CATEGORY_FILTER_MODES];
type CategoryFilterIdsByMode = Record<CategoryFilterModeValue, string[]>;
type DrilldownSort = 'date_desc' | 'date_asc' | 'amount_desc' | 'amount_asc';
const chartViews = [
  ['Cash flow', ChartColumn, ''],
  ['Spending trend', ChartLine, 'spending'],
  ['Savings rate', Percent, 'savings-rate'],
  ['By period', List, 'period'],
] as const;

interface InvestmentPeriodRow extends AnalyticsPeriodRow {
  key: string;
  label: string;
  amount: number;
  transactionIds: number[];
  displayLabel?: string;
}

interface DrilldownState {
  type: 'category' | 'merchant' | 'incomeStream' | 'period' | 'investmentPeriod';
  id?: string;
  title: string;
  ids: Set<string | number>;
  aliases?: string[];
}

interface AddCategoryFilterOptions {
  resetSelection?: boolean;
}

function isCategoryFilterMode(value: string): value is CategoryFilterModeValue {
  return value === CATEGORY_FILTER_MODES.INCLUDE || value === CATEGORY_FILTER_MODES.EXCLUDE;
}

function isAnalyticsGroupMode(value: string): value is AnalyticsGroupMode {
  return Object.values(CASH_FLOW_GROUPS).includes(value as AnalyticsGroupMode);
}

function SecondaryReport({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="analytics-secondary-details analytics-card glass-card"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{title}</summary>
      {open && children}
    </details>
  );
}

export default function AnalyticsPage() {
  const explorerChanges = useReviewedCategories();
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [range, setRange] = useState(() => presetWindow('All time'));
  const [zoomHistory, setZoomHistory] = useState<
    { range: ReportWindow; group: AnalyticsGroupMode }[]
  >([]);
  const { startDate, endDate } = range;
  const [accountIds, setAccountIds] = useState<number[]>();
  const [categoryFilterIdsByMode, setCategoryFilterIdsByMode] = useState<CategoryFilterIdsByMode>({
    [CATEGORY_FILTER_MODES.INCLUDE]: [],
    [CATEGORY_FILTER_MODES.EXCLUDE]: [],
  });
  const [categoryFilterMode, setCategoryFilterMode] = useState<CategoryFilterModeValue>(
    CATEGORY_FILTER_MODES.INCLUDE,
  );

  const [cashFlowGroup, setCashFlowGroup] = useState<AnalyticsGroupMode>(CASH_FLOW_GROUPS.AUTO);
  const [drilldown, setDrilldown] = useState<DrilldownState | null>(null);
  const [drilldownSearch, setDrilldownSearch] = useState('');
  const [drilldownSort, setDrilldownSort] = useState<DrilldownSort>('date_desc');
  const [isCreatingDrilldownCategory, setIsCreatingDrilldownCategory] = useState(false);
  const [newDrilldownCategoryName, setNewDrilldownCategoryName] = useState('');
  const [pendingDrilldownCategoryValue, setPendingDrilldownCategoryValue] = useState<string | null>(
    null,
  );
  const [drilldownVisibleCount, setDrilldownVisibleCount] = useState(DRILLDOWN_PAGE_SIZE);
  const [expanded, setExpanded] = useState(false);
  const [params, setParams] = useSearchParams();
  const [showSavings, setShowSavings] = useState(false);
  const chartView = chartViews.find(([, , key]) => key === params.get('view'))?.[0] ?? 'Cash flow';
  const setChartView = (key: string) => {
    const search = new URLSearchParams(params);
    if (key) search.set('view', key);
    else search.delete('view');
    setParams(search, { replace: true });
  };
  const [trendCategory, setTrendCategory] = useState('');
  const { categories, addCategory } = useCategories();
  const { accounts } = useAccounts();
  const categoryFilterIds = useMemo(
    () => categoryFilterIdsByMode[categoryFilterMode] || [],
    [categoryFilterIdsByMode, categoryFilterMode],
  );
  const analyticsInput = useMemo(
    () => ({
      startDate,
      endDate,
      accountIds,
      categoryFilterIds,
      categoryFilterMode: categoryFilterMode as CategoryFilterMode,
      groupMode: cashFlowGroup,
    }),
    [accountIds, cashFlowGroup, categoryFilterIds, categoryFilterMode, endDate, startDate],
  );
  // A report can span years. Keep individual names and notes out of the initial view.
  const analyticsReportQuery = useQuery(
    trpc.analytics.report.queryOptions({ ...analyticsInput, includeTransactions: false }),
  );
  const detailQuery = useQuery({
    ...trpc.analytics.report.queryOptions(analyticsInput),
    enabled: !!drilldown,
  });
  const analyticsReport = analyticsReportQuery.data;
  const reportTransactions = useMemo(
    () => detailQuery.data?.transactions ?? [],
    [detailQuery.data?.transactions],
  );
  const reportAnalysisTransactions = useMemo(() => {
    const ids = new Set(detailQuery.data?.analysisTransactionIds ?? []);
    return reportTransactions.filter((transaction) => ids.has(transaction.id));
  }, [detailQuery.data?.analysisTransactionIds, reportTransactions]);
  const incomeByCategory = analyticsReport?.incomeByCategory ?? [];
  // Create a fast map for category lookup
  const categoryMap = useMemo(() => {
    const map: Record<string, CategorySummary> = {};
    categories.forEach((c) => {
      map[c.id] = c;
    });
    return map;
  }, [categories]);

  const categoryScopedTransactions = reportTransactions;
  const analysisTransactions = reportAnalysisTransactions;
  const cashFlowRows = useMemo(
    () => sortAnalyticsPeriodsChronologically(analyticsReport?.cashFlow ?? []),
    [analyticsReport?.cashFlow],
  );
  const trendCategories = [
    ...new Set(cashFlowRows.flatMap((row) => Object.keys(row.categoryAmounts))),
  ].sort();
  const comparedTrendCategory = trendCategories.includes(trendCategory) ? trendCategory : '';
  const renderTrendCategory = () => (
    <select
      className="input input--sm analytics-trend-select"
      aria-label="Compare spending category"
      value={comparedTrendCategory}
      onChange={(event) => setTrendCategory(event.target.value)}
    >
      <option value="">Total spending only</option>
      {trendCategories.map((name) => (
        <option key={name} value={name}>
          Compare: {name}
        </option>
      ))}
    </select>
  );
  const drilldownTransactions = useMemo(() => {
    if (!drilldown) return [];
    const sourceTransactions =
      drilldown.type === 'investmentPeriod' || drilldown.type === 'period'
        ? categoryScopedTransactions
        : analysisTransactions;

    return sourceTransactions.filter((t) => drilldown.ids.has(t.id));
  }, [analysisTransactions, categoryScopedTransactions, drilldown]);

  const visibleDrilldownTransactions = useMemo(() => {
    const query = drilldownSearch.trim().toLowerCase();
    const searched = query
      ? drilldownTransactions.filter((transaction) => {
          const categoryName = transaction.categoryId
            ? categoryMap[String(transaction.categoryId)]?.name || 'Uncategorized'
            : 'Uncategorized';
          return [transaction.label, transaction.notes, categoryName, String(transaction.amount)]
            .filter(Boolean)
            .some((value) => String(value).toLowerCase().includes(query));
        })
      : drilldownTransactions;

    return [...searched].sort((a, b) => {
      switch (drilldownSort) {
        case 'amount_desc':
          return Math.abs(b.amount) - Math.abs(a.amount);
        case 'amount_asc':
          return Math.abs(a.amount) - Math.abs(b.amount);
        case 'date_asc':
          return a.date.localeCompare(b.date);
        case 'date_desc':
        default:
          return b.date.localeCompare(a.date);
      }
    });
  }, [drilldownTransactions, drilldownSearch, drilldownSort, categoryMap]);

  const drilldownCategoryValue = useMemo(() => {
    if (visibleDrilldownTransactions.length === 0) return '';
    const firstCategory = visibleDrilldownTransactions[0].categoryId || '';
    const hasMixedCategories = visibleDrilldownTransactions.some(
      (transaction) => (transaction.categoryId || '') !== firstCategory,
    );
    return hasMixedCategories ? '__mixed__' : String(firstCategory);
  }, [visibleDrilldownTransactions]);

  const drilldownCategorySelectValue = pendingDrilldownCategoryValue ?? drilldownCategoryValue;

  const loadedDrilldownTransactions = useMemo(() => {
    return visibleDrilldownTransactions.slice(0, drilldownVisibleCount);
  }, [visibleDrilldownTransactions, drilldownVisibleCount]);

  const drilldownFilteredTotal = useMemo(() => {
    return visibleDrilldownTransactions.reduce((sum, transaction) => sum + transaction.amount, 0);
  }, [visibleDrilldownTransactions]);

  const hasMoreDrilldownTransactions = drilldownVisibleCount < visibleDrilldownTransactions.length;

  const confirmLargeDrilldownChange = (count: number, categoryName: string) => {
    if (count <= 50) return true;
    return window.confirm(
      `This will set the category for ${count} visible drilldown transactions to "${categoryName}". This is a bulk edit and cannot be automatically undone.\n\nContinue?`,
    );
  };

  const handleBulkCategoryChange = async (categoryId: string | number | null) => {
    const nextCategoryId = categoryId ? Number(categoryId) : null;
    await trpcClient.transactions.categorize.mutate({
      transactionIds: visibleDrilldownTransactions.map((transaction) => transaction.id),
      categoryId: nextCategoryId,
    });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: trpc.analytics.report.queryKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.transactions.list.queryKey() }),
      queryClient.invalidateQueries({ queryKey: ['app', 'transactions', 'infinite'] }),
    ]);
  };

  const handleApplyDrilldownCategory = async (categoryValue = drilldownCategorySelectValue) => {
    if (categoryValue === '__mixed__' || visibleDrilldownTransactions.length === 0) return;

    const categoryName = categoryValue
      ? categories.find((category) => String(category.id) === String(categoryValue))?.name ||
        'selected category'
      : 'Uncategorized';

    if (!confirmLargeDrilldownChange(visibleDrilldownTransactions.length, categoryName)) return;
    await handleBulkCategoryChange(categoryValue);
    setPendingDrilldownCategoryValue(null);
  };

  const inferDrilldownCategoryType = () => {
    const normalizedName = newDrilldownCategoryName.trim().toLowerCase();
    if (normalizedName === 'investment' || normalizedName === 'investments') return 'investment';
    if (drilldown?.type === 'incomeStream') return 'income';
    return 'expense';
  };

  const resetDrilldownCategoryCreate = () => {
    setIsCreatingDrilldownCategory(false);
    setNewDrilldownCategoryName('');
  };

  const handleCreateDrilldownCategory = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const name = newDrilldownCategoryName.trim();
    if (!name) return;

    if (!confirmLargeDrilldownChange(visibleDrilldownTransactions.length, name)) return;

    const existing = categories.find(
      (category) => category.name.toLowerCase() === name.toLowerCase(),
    );
    const categoryId =
      existing?.id ||
      (await addCategory({
        name,
        type: inferDrilldownCategoryType(),
        color: 'var(--cat-uncategorized)',
        icon: 'tag',
      }));

    await handleBulkCategoryChange(categoryId);
    setPendingDrilldownCategoryValue(null);
    resetDrilldownCategoryCreate();
  };

  const openDrilldown = (nextDrilldown: DrilldownState) => {
    setDrilldownSearch('');
    setDrilldownSort('date_desc');
    setPendingDrilldownCategoryValue(null);
    setDrilldownVisibleCount(DRILLDOWN_PAGE_SIZE);
    resetDrilldownCategoryCreate();
    setDrilldown(nextDrilldown);
  };

  const changeRange = (next: ReportWindow, history: typeof zoomHistory = []) => {
    setRange(next);
    setZoomHistory(history);
    resetAnalyticsSelection();
  };
  const handlePeriodSelect = (period: AnalyticsPeriodRow) => {
    if (typeof period.startDate !== 'string' || typeof period.endDate !== 'string') return;
    const next = zoomWindow(range, period.startDate, period.endDate);
    if (next.startDate === startDate && next.endDate === endDate) return;
    changeRange(next, [...zoomHistory, { range, group: cashFlowGroup }]);
    setCashFlowGroup(CASH_FLOW_GROUPS.AUTO);
  };
  const resetAnalyticsSelection = () => {
    setPendingDrilldownCategoryValue(null);
    setDrilldown(null);
    setDrilldownSearch('');
    setDrilldownSort('date_desc');
    setDrilldownVisibleCount(DRILLDOWN_PAGE_SIZE);
  };

  const handleDrilldownScroll = (event: UIEvent<HTMLDivElement>) => {
    if (!hasMoreDrilldownTransactions) return;

    const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
    if (scrollHeight - scrollTop - clientHeight < 96) {
      setDrilldownVisibleCount((previous) =>
        Math.min(previous + DRILLDOWN_PAGE_SIZE, visibleDrilldownTransactions.length),
      );
    }
  };

  const addCategoryFilter = (
    categoryId: string,
    mode: CategoryFilterModeValue = categoryFilterMode,
    options: AddCategoryFilterOptions = {},
  ) => {
    if (!categoryId) return;
    setCategoryFilterMode(mode);
    setCategoryFilterIdsByMode((previous) => {
      const current = previous[mode] || [];
      return {
        ...previous,
        [mode]: current.includes(categoryId) ? current : [...current, categoryId],
      };
    });

    if (options.resetSelection !== false) resetAnalyticsSelection();
  };

  const removeCategoryFilter = (categoryId: string) => {
    setCategoryFilterIdsByMode((previous) => ({
      ...previous,
      [categoryFilterMode]: (previous[categoryFilterMode] || []).filter((id) => id !== categoryId),
    }));
    resetAnalyticsSelection();
  };

  const clearCategoryFilters = () => {
    setCategoryFilterIdsByMode((previous) => ({
      ...previous,
      [categoryFilterMode]: [],
    }));

    resetAnalyticsSelection();
  };

  const handleCategoryFilterModeChange = (nextMode: CategoryFilterModeValue) => {
    setCategoryFilterMode(nextMode);

    resetAnalyticsSelection();
  };

  const getCategoryFilterLabel = (categoryId: string) => {
    if (categoryId === 'uncategorized') return 'Uncategorized';
    return (
      categories.find((category) => String(category.id) === categoryId)?.name || 'Unknown category'
    );
  };

  const activeDateLabel = windowLabel(range);
  const previous = zoomHistory.at(-1);
  const filtered = Boolean(startDate || endDate || accountIds || categoryFilterIds.length);
  const resetFilters = () => {
    changeRange(presetWindow('All time'));
    setAccountIds(undefined);
    setCategoryFilterIdsByMode({ include: [], exclude: [] });
    setCategoryFilterMode('include');
  };
  const handleInvestmentPeriodSelect = (period: AnalyticsPeriodRow) => {
    const investmentPeriod = period as InvestmentPeriodRow;
    openDrilldown({
      type: 'investmentPeriod',
      title: `${investmentPeriod.displayLabel || investmentPeriod.label} Investments`,
      ids: new Set(investmentPeriod.transactionIds),
    });
  };

  const renderAnalyticsFilters = (variant = 'page') => (
    <div className={`analytics-controls analytics-controls--${variant}`}>
      {previous && (
        <button
          type="button"
          className="btn btn--ghost btn--sm zoom-back"
          onClick={() => {
            changeRange(previous.range, zoomHistory.slice(0, -1));
            setCashFlowGroup(previous.group);
          }}
        >
          <ArrowLeft size={14} />
          Back to {windowLabel(previous.range)}
        </button>
      )}
      <WindowPicker
        key={activeDateLabel}
        range={range}
        onChange={(next, shift) => changeRange(next, shift ? zoomHistory : [])}
      />
      <FilterMenu
        className="analytics-category-menu"
        label={
          <>
            <Tags size={16} />
            {categoryFilterIds.length
              ? `${categoryFilterIds.length} ${categoryFilterMode === 'exclude' ? 'excluded' : 'included'}`
              : 'Categories'}
            <ChevronDown size={14} />
          </>
        }
      >
        <div className="analytics-category-menu__content">
          <div className="category-filter-control__row">
            <select
              className="input input--sm"
              value={categoryFilterMode}
              onChange={(event) => {
                if (isCategoryFilterMode(event.target.value))
                  handleCategoryFilterModeChange(event.target.value);
              }}
              aria-label="Category filter mode"
            >
              <option value={CATEGORY_FILTER_MODES.INCLUDE}>Include categories</option>
              <option value={CATEGORY_FILTER_MODES.EXCLUDE}>Exclude categories</option>
            </select>
            <select
              className="input input--sm"
              value=""
              onChange={(event) => addCategoryFilter(event.target.value)}
              aria-label="Add category filter"
            >
              <option value="">
                {categoryFilterIds.length === 0 ? 'All Categories' : 'Add Category'}
              </option>
              <option value="uncategorized" disabled={categoryFilterIds.includes('uncategorized')}>
                Uncategorized
              </option>
              {categories
                .filter((category) => category.name.toLowerCase() !== 'uncategorized')
                .map((category) => {
                  const id = String(category.id);
                  return (
                    <option key={category.id} value={id} disabled={categoryFilterIds.includes(id)}>
                      {category.name}
                    </option>
                  );
                })}
            </select>
          </div>
          {categoryFilterIds.length > 0 && (
            <div className="category-filter-chips" aria-label="Active category filters">
              {categoryFilterIds.map((categoryId) => (
                <button
                  key={categoryId}
                  className="category-filter-chip"
                  type="button"
                  onClick={() => removeCategoryFilter(categoryId)}
                  aria-label={`Remove ${getCategoryFilterLabel(categoryId)} category filter`}
                >
                  <span>
                    {categoryFilterMode === CATEGORY_FILTER_MODES.EXCLUDE ? 'Excluding ' : ''}
                    {getCategoryFilterLabel(categoryId)}
                  </span>
                  <X size={13} />
                </button>
              ))}
              <button
                className="category-filter-clear"
                type="button"
                onClick={clearCategoryFilters}
              >
                Clear
              </button>
            </div>
          )}
        </div>
      </FilterMenu>
      {filtered && (
        <button type="button" className="btn btn--ghost btn--sm" onClick={resetFilters}>
          Reset filters
        </button>
      )}
    </div>
  );
  const grouping = (
    <label className="analytics-control analytics-control--group">
      <span className="analytics-control__label">Group by</span>
      <select
        className="input input--sm"
        value={cashFlowGroup}
        onChange={(e) => {
          if (isAnalyticsGroupMode(e.target.value)) setCashFlowGroup(e.target.value);
        }}
      >
        {Object.values(CASH_FLOW_GROUPS).map((group) => (
          <option key={group} value={group}>
            {group}
          </option>
        ))}
      </select>
    </label>
  );
  const chart =
    chartView === 'By period' ? (
      <div className="cash-flow-table">
        <div className="cash-flow-row cash-flow-labels">
          <span>Period</span>
          <span>Income</span>
          <span>Spending</span>
          <span>Net flow</span>
          <span>Savings rate</span>
          <span>Transactions</span>
        </div>
        {cashFlowRows.length > 0 ? (
          cashFlowRows.map((row) => (
            <button
              key={row.key}
              className="cash-flow-row"
              disabled={!row.transactionIds.length}
              onClick={() =>
                openDrilldown({
                  type: 'period',
                  title: `${row.label} transactions`,
                  ids: new Set(row.transactionIds),
                })
              }
            >
              <span>{row.label}</span>
              <span className="amount amount--positive">{formatCurrency(row.income)}</span>
              <span className="amount amount--negative">{formatCurrency(row.expenses)}</span>
              <span className={`amount ${getAmountClass(row.net)}`}>
                {formatCurrency(row.net, true)}
              </span>
              <span className="amount">{formatRate(row.savings.rate)}</span>
              <span>{row.transactionIds.length}</span>
            </button>
          ))
        ) : (
          <div className="empty-state-simple">No cash flow data for this period.</div>
        )}
      </div>
    ) : !cashFlowRows.length ? (
      <p className="empty-state">No income or spending in this selection.</p>
    ) : chartView === 'Savings rate' ? (
      <SavingsChart rows={cashFlowRows} onSelectPeriod={handlePeriodSelect} />
    ) : chartView === 'Cash flow' ? (
      <IncomeVsExpense
        showLegend={expanded}
        rows={cashFlowRows}
        onSelectPeriod={handlePeriodSelect}
      />
    ) : (
      <SpendingTrends
        rows={cashFlowRows}
        comparedCategory={comparedTrendCategory}
        onSelectPeriod={handlePeriodSelect}
      />
    );
  const controls = (
    <div className="analytics-chart-header">
      <div className="chart-switch" role="group" aria-label="Report view">
        {chartViews.map(([view, Icon, key]) => (
          <button
            type="button"
            key={view}
            aria-pressed={view === chartView}
            onClick={() => setChartView(key)}
          >
            <Icon size={15} />
            {view}
          </button>
        ))}
      </div>
      <div className="analytics-chart-actions">
        {chartView === 'Spending trend' && renderTrendCategory()}
        {grouping}
        {!expanded && (
          <button
            type="button"
            className="btn btn--ghost btn--icon btn--sm"
            onClick={() => setExpanded(true)}
            aria-label="Expand report"
          >
            <Maximize2 size={16} />
          </button>
        )}
      </div>
    </div>
  );
  const loading = (
    <div className="report-placeholder" role="status">
      <span className="analytics-working__spinner" />
      Loading report…
    </div>
  );
  const failure = (
    <div className="report-placeholder" role="alert">
      Couldn’t load this report.
      <button className="btn btn--secondary" onClick={() => void analyticsReportQuery.refetch()}>
        Try again
      </button>
    </div>
  );

  return (
    <div className="page analytics-page stagger-in">
      <SidebarAccountList
        accounts={accounts}
        value={accountIds}
        onChange={(value) => {
          setAccountIds(value);
          setPendingDrilldownCategoryValue(null);
          setDrilldown(null);
        }}
      />
      <div className="page__header analytics-page__header">
        <div>
          <h1 className="page__title">Analytics</h1>
          {accountIds && (
            <p className="page__subtitle">
              {accountIds.length === 1
                ? accounts.find((a) => a.id === accountIds[0])?.name
                : accountIds.length + ' accounts selected'}
            </p>
          )}
        </div>
        {renderAnalyticsFilters()}
      </div>

      <DataCompleteness accountIds={accountIds} startDate={startDate} endDate={endDate} />
      {analyticsReportQuery.isError ? (
        failure
      ) : !analyticsReport ? (
        loading
      ) : !cashFlowRows.length ? (
        <section className="glass-card report-placeholder">
          <ChartColumn size={36} />
          <h2>{filtered ? 'No matching transactions' : 'See your cash flow'}</h2>
          <p>
            {filtered
              ? 'Try another period or include more accounts and categories.'
              : 'Import a statement or activity file to explore income and spending.'}
          </p>
          {filtered ? (
            <button className="btn btn--secondary" onClick={resetFilters}>
              Show all transactions
            </button>
          ) : (
            <Link className="btn btn--primary" to="/import">
              Import a file
            </Link>
          )}
        </section>
      ) : (
        <>
          <section className="glass-card flow-report" aria-label="Cash flow report">
            <div className="analytics-summary">
              <div
                className={analyticsReport.summary.net < 0 ? 'flow-net is-negative' : 'flow-net'}
              >
                <span>Net cash flow</span>
                <strong>{formatCurrency(analyticsReport.summary.net)}</strong>
              </div>
              <div>
                <span>
                  <i className="income-dot" />
                  Income
                </span>
                <strong>{formatCurrency(analyticsReport.summary.income)}</strong>
              </div>
              <div>
                <span>
                  <i className="expense-dot" />
                  Spending
                </span>
                <strong>{formatCurrency(analyticsReport.summary.expenses)}</strong>
              </div>
              <div>
                <button
                  type="button"
                  className="savings-toggle"
                  aria-expanded={showSavings}
                  aria-controls="savings-breakdown"
                  onClick={() => setShowSavings(!showSavings)}
                >
                  <span>
                    Savings rate <ChevronDown size={15} />
                  </span>
                  <strong>{formatRate(analyticsReport.summary.savings.rate)}</strong>
                </button>
              </div>
            </div>
            {showSavings && (
              <SavingsBreakdown
                savings={analyticsReport.summary.savings}
                categoryFiltered={categoryFilterIds.length > 0}
              />
            )}
            {controls}
            <div className="report-chart">{!expanded && chart}</div>
            <div className="flow-caption">
              <span>
                {chartView === 'Savings rate' && analyticsReport.summary.savings.rate === null
                  ? 'You can still see amounts in the savings breakdown.'
                  : chartView === 'By period'
                    ? 'Choose a row to see its transactions.'
                    : 'Click a period or drag across the chart to zoom in.'}
              </span>
              <details>
                <summary>How it’s calculated</summary>
                <p>
                  Net cash flow is income minus spending, before investments. Transfers between your
                  accounts and card payments are excluded
                  {analyticsReport.summary.internalMovement > 0
                    ? ' (' + formatCurrency(analyticsReport.summary.internalMovement) + ')'
                    : ''}
                  . Savings rate is cash retained plus net investment contributions, divided by
                  income. Card purchases count as spending when charged and affect cash when paid.
                  Select the savings rate above for the breakdown. See{' '}
                  <Link to="/net-worth">Net Worth</Link> for balances.
                </p>
              </details>
            </div>
          </section>
          <div className="analytics-grid">
            <div className="analytics-card glass-card analytics-card--explorer">
              <div className="analytics-chart-header">
                <h2 className="analytics-card__title">Explore spending</h2>
                <Link className="review-link" to="/categories">
                  Review categories <ChevronRight size={14} />
                </Link>
              </div>
              <SpendingExplorer
                key={JSON.stringify(analyticsInput)}
                root={analyticsReport?.spendingExplorer}
                saving={explorerChanges.pending}
                renderTransactions={(node) => (
                  <SpendingTransactions
                    key={node.id}
                    scope={analyticsInput}
                    nodeId={node.id}
                    changes={explorerChanges}
                    onInspect={setInspectedId}
                  />
                )}
              />
              <CategoryChangeFeedback state={explorerChanges} />
            </div>
            <section className="analytics-card glass-card analytics-card--income">
              <div className="analytics-card__heading">
                <h3 className="analytics-card__title">Income sources</h3>
                <p>Cash received by category · {activeDateLabel}. Payroll shows deposited pay.</p>
              </div>
              {incomeByCategory.map((row) => (
                <button
                  className="analytics-income-row"
                  key={row.id}
                  onClick={() =>
                    openDrilldown({
                      type: 'category',
                      id: row.id,
                      title: `${row.name} income`,
                      ids: new Set(row.transactionIds),
                    })
                  }
                >
                  <span>{row.name}</span>
                  <strong>{formatCurrency(row.amount)}</strong>
                </button>
              ))}
              {!incomeByCategory.length && (
                <p className="category-workspace__hint">No income in this period.</p>
              )}
              <details>
                <summary>By payer / source</summary>
                <IncomeStreams
                  rows={analyticsReport?.incomeStreams}
                  onSelectStream={(stream) =>
                    openDrilldown({
                      type: 'incomeStream',
                      id: stream.normalized,
                      ids: new Set(stream.transactionIds),
                      title: `${stream.name} Income`,
                      aliases: stream.aliases,
                    })
                  }
                />
              </details>
              <p className="analytics-scope-note">
                Own-account transfers are excluded. Market gains are in{' '}
                <Link to="/net-worth">Net Worth</Link> /{' '}
                <Link to="/net-worth?view=performance">Performance</Link>.
              </p>
            </section>
            <SecondaryReport title="Top merchants">
              <TopMerchants
                rows={analyticsReport?.topMerchants}
                onSelectMerchant={(merchant) =>
                  openDrilldown({
                    type: 'merchant',
                    id: merchant.normalized,
                    ids: new Set(merchant.transactionIds),
                    title: `${merchant.name} Transactions`,
                    aliases: merchant.aliases,
                  })
                }
              />
            </SecondaryReport>
            <SecondaryReport title="Investment activity">
              <p>
                Investment movements are separate from cash flow. See{' '}
                <Link to="/net-worth">Net Worth</Link> and{' '}
                <Link to="/net-worth?view=performance">Performance</Link> for balances and gains.
              </p>
              <InvestmentTrends
                rows={analyticsReport?.investments}
                onSelectPeriod={handleInvestmentPeriodSelect}
              />
            </SecondaryReport>
          </div>
        </>
      )}
      <Modal
        isOpen={expanded}
        title={chartView === 'Cash flow' ? 'Income and spending' : chartView}
        onClose={() => setExpanded(false)}
        maxWidth="calc(100vw - 48px)"
        className="modal-container--fullscreen"
      >
        {renderAnalyticsFilters('modal')}
        {controls}
        <div className="analytics-expanded-chart">
          {analyticsReportQuery.isError ? failure : !analyticsReport ? loading : chart}
        </div>
      </Modal>
      {drilldown && (
        <Modal isOpen title={drilldown.title} maxWidth="940px" onClose={() => setDrilldown(null)}>
          {detailQuery.isError ? (
            <div role="alert" className="report-placeholder">
              Couldn’t load transactions.
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => void detailQuery.refetch()}
              >
                Try again
              </button>
            </div>
          ) : !detailQuery.data ? (
            <div role="status" className="report-placeholder">
              Loading transactions…
            </div>
          ) : (
            <div className="analytics-drilldown">
              <div className="analytics-drilldown__header">
                <div>
                  <p>
                    {loadedDrilldownTransactions.length} of {visibleDrilldownTransactions.length}{' '}
                    matching transaction{visibleDrilldownTransactions.length === 1 ? '' : 's'}
                  </p>
                  <div className="drilldown-total">
                    <span>Filtered total</span>
                    <strong className={`amount ${getAmountClass(drilldownFilteredTotal)}`}>
                      {formatCurrency(drilldownFilteredTotal, true)}
                    </strong>
                  </div>
                  {(drilldown.aliases?.length ?? 0) > 1 && (
                    <div className="drilldown-aliases">
                      {(drilldown.aliases ?? []).slice(0, 6).map((alias) => (
                        <span key={alias}>{alias}</span>
                      ))}
                      {(drilldown.aliases?.length ?? 0) > 6 && (
                        <span>+{(drilldown.aliases?.length ?? 0) - 6} more</span>
                      )}
                    </div>
                  )}
                </div>
                <div className="bulk-category-action drilldown-actions">
                  <div>
                    <label htmlFor="bulkCategory">Bulk category edit</label>
                    <p>
                      Applies to all {visibleDrilldownTransactions.length} matching transactions,
                      including any below.
                    </p>
                  </div>
                  <GroupedCategorySelect
                    id="bulkCategory"
                    className="input input--sm"
                    value={drilldownCategorySelectValue}
                    disabled={visibleDrilldownTransactions.length === 0}
                    categories={categories.filter((category) => !isUncategorized(category))}
                    leadingOptions={[
                      ...(drilldownCategoryValue === '__mixed__'
                        ? [{ value: '__mixed__', label: 'Mixed categories' }]
                        : []),
                      { value: '', label: 'Uncategorized' },
                    ]}
                    trailingOptions={[{ value: '__add_custom__', label: '+ Add custom category' }]}
                    onChange={(value) => {
                      if (value === '__add_custom__') {
                        setIsCreatingDrilldownCategory(true);
                        return;
                      }
                      resetDrilldownCategoryCreate();
                      setPendingDrilldownCategoryValue(value);
                    }}
                  />
                  <button
                    className="btn btn--secondary btn--sm bulk-category-action__apply"
                    type="button"
                    disabled={
                      visibleDrilldownTransactions.length === 0 ||
                      drilldownCategorySelectValue === '__mixed__' ||
                      drilldownCategorySelectValue === drilldownCategoryValue
                    }
                    onClick={() => handleApplyDrilldownCategory()}
                  >
                    Apply to {visibleDrilldownTransactions.length}
                  </button>
                  {isCreatingDrilldownCategory && (
                    <form className="inline-create" onSubmit={handleCreateDrilldownCategory}>
                      <input
                        className="input input--sm inline-create__input"
                        value={newDrilldownCategoryName}
                        onChange={(event) => setNewDrilldownCategoryName(event.target.value)}
                        placeholder="New category name"
                        autoFocus
                      />
                      <div className="inline-create__actions">
                        <button
                          className="btn btn--primary btn--sm"
                          type="submit"
                          disabled={!newDrilldownCategoryName.trim()}
                        >
                          Add
                        </button>
                        <button
                          className="btn btn--ghost btn--sm"
                          type="button"
                          onClick={resetDrilldownCategoryCreate}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </div>
              <div className="drilldown-toolbar">
                <label className="drilldown-search">
                  <Search size={14} />
                  <input
                    className="input input--sm"
                    value={drilldownSearch}
                    onChange={(event) => {
                      setDrilldownSearch(event.target.value);
                      setPendingDrilldownCategoryValue(null);
                      resetDrilldownCategoryCreate();
                      setDrilldownVisibleCount(DRILLDOWN_PAGE_SIZE);
                    }}
                    aria-label="Search matching transactions"
                    placeholder="Search matching transactions"
                  />
                </label>
                <select
                  className="input input--sm drilldown-sort"
                  aria-label="Sort matching transactions"
                  value={drilldownSort}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (
                      value === 'date_desc' ||
                      value === 'date_asc' ||
                      value === 'amount_desc' ||
                      value === 'amount_asc'
                    ) {
                      setDrilldownSort(value);
                    }
                    setDrilldownVisibleCount(DRILLDOWN_PAGE_SIZE);
                  }}
                >
                  <option value="date_desc">Newest first</option>
                  <option value="date_asc">Oldest first</option>
                  <option value="amount_desc">Highest cost first</option>
                  <option value="amount_asc">Lowest cost first</option>
                </select>
              </div>
              <div
                key={JSON.stringify([drilldownSearch, drilldownSort])}
                className="drilldown-list drilldown-list--scrollable"
                onScroll={handleDrilldownScroll}
              >
                {loadedDrilldownTransactions.map((transaction) => (
                  <div key={transaction.id} className="drilldown-row">
                    <span>{formatDate(transaction.date, 'medium')}</span>
                    <button
                      type="button"
                      className="transaction-source-button truncate"
                      onClick={() => setInspectedId(transaction.ledgerTransactionId)}
                    >
                      {transaction.label}
                    </button>
                    <span>
                      {transaction.categoryId
                        ? categoryMap[String(transaction.categoryId)]?.name || 'Uncategorized'
                        : 'Uncategorized'}
                    </span>
                    <span className={`amount ${getAmountClass(transaction.amount)}`}>
                      {formatCurrency(transaction.amount, true)}
                    </span>
                  </div>
                ))}
                {hasMoreDrilldownTransactions && (
                  <div className="drilldown-footer">Scroll to load more transactions.</div>
                )}
                {visibleDrilldownTransactions.length === 0 && (
                  <div className="drilldown-footer">No matching transactions for this filter.</div>
                )}
              </div>
            </div>
          )}
        </Modal>
      )}

      {inspectedId && (
        <TransactionDetails
          key={inspectedId}
          ledgerTransactionId={inspectedId}
          onClose={() => setInspectedId(null)}
        />
      )}
    </div>
  );
}
