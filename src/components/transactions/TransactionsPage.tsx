import DataCompleteness from '../shared/DataCompleteness';
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, SetStateAction } from 'react';
import Modal from '../shared/Modal';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp, Tags, X } from 'lucide-react';
import { useTransactions } from '../../hooks/useTransactions';
import TransactionRow from './TransactionRow';
import TransactionDetails from './TransactionDetails';
import TransactionFilters from './TransactionFilters';
import type { TransactionFilterState } from './TransactionFilters';
import { formatCurrency } from '../../utils/formatters';
import { useCategories } from '../../hooks/useCategories';
import { queryClient, trpc, trpcClient } from '../../api/trpc';
import GroupedCategorySelect, { isUncategorized } from '../shared/GroupedCategorySelect';
import './TransactionsPage.css';

const TRANSACTION_PAGE_SIZE = 100;
const TRANSACTIONS_WORKING_INDICATOR_DELAY_MS = 500;
const BULK_CATEGORY_NEW = '__add_custom__';
const BULK_CATEGORY_UNCATEGORIZED = '__bulk_category_uncategorized__';
const TRANSACTION_SORT_COLUMNS = [
  { key: 'date', label: 'Date', asc: 'date_asc', desc: 'date_desc', initial: 'date_desc' },
  {
    key: 'description',
    label: 'Description',
    asc: 'description_asc',
    desc: 'description_desc',
    initial: 'description_asc',
  },
  {
    key: 'category',
    label: 'Category',
    asc: 'category_asc',
    desc: 'category_desc',
    initial: 'category_asc',
  },
  {
    key: 'account',
    label: 'Account',
    asc: 'account_asc',
    desc: 'account_desc',
    initial: 'account_asc',
  },
  {
    key: 'amount',
    label: 'Amount',
    asc: 'amount_asc',
    desc: 'amount_desc',
    initial: 'amount_desc',
  },
] as const;

type TransactionSortColumn = (typeof TRANSACTION_SORT_COLUMNS)[number];

interface BulkCategoryUndo {
  id: string | number;
  count: number;
  categoryName?: string | null;
}

interface TransactionTotals {
  income: number;
  expenses: number;
  internalMovement: number;
  investments: number;
  net: number;
}

export default function TransactionsPage() {
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [filters, setFilters] = useState<TransactionFilterState>(() => {
    if (params.get('flowType') !== 'expense') return {};
    const startDate = params.get('startDate'),
      endDate = params.get('endDate');
    const categoryId = params.get('categoryId') ?? undefined;
    if (
      !startDate ||
      !endDate ||
      startDate > endDate ||
      ![startDate, endDate].every((s) => /^\d{4}-\d{2}-\d{2}$/.test(s)) ||
      (categoryId && !/^(uncategorized|\d+)$/.test(categoryId))
    )
      return {};
    return { startDate, endDate, categoryId, flowType: 'expense' };
  });
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkCategory, setBulkCategory] = useState('');
  const [bulkError, setBulkError] = useState('');
  const [undoError, setUndoError] = useState('');
  const [compactRows, setCompactRows] = useState(false);
  const [newBulkCategoryName, setNewBulkCategoryName] = useState('');
  const [bulkCategoryUndo, setBulkCategoryUndo] = useState<BulkCategoryUndo | null>(null);
  const [isApplyingBulkCategory, setIsApplyingBulkCategory] = useState(false);
  const [isRestoringBulkCategory, setIsRestoringBulkCategory] = useState(false);
  const [showTransactionsWorking, setShowTransactionsWorking] = useState(false);
  const [transactionsScrollElement, setTransactionsScrollElement] = useState<HTMLElement | null>(
    null,
  );
  const [transactionsListOffsetTop, setTransactionsListOffsetTop] = useState(0);
  const transactionsListRef = useRef<HTMLDivElement | null>(null);
  const deferredFilters = useDeferredValue(filters);
  const {
    transactions,
    updateTransaction,
    categorizeMatchingTransactions,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    totalCount,
    isLoading,
    isFetching,
    error,
    refetch,
    totals: serverTotals,
  } = useTransactions({
    ...deferredFilters,
    infinite: true,
    limit: TRANSACTION_PAGE_SIZE,
  });
  const { categories, addCategory } = useCategories();
  const deferredTransactions = useDeferredValue(transactions);
  const deferredCategories = useDeferredValue(categories);
  const isTransactionsWorking =
    (isFetching && !isFetchingNextPage) ||
    transactions !== deferredTransactions ||
    categories !== deferredCategories ||
    filters !== deferredFilters;
  const visibleTransactions = deferredTransactions;
  const virtualRowCount = hasNextPage ? visibleTransactions.length + 1 : visibleTransactions.length;
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual is the intended virtual scroller for this dense list.
  const rowVirtualizer = useVirtualizer({
    count: virtualRowCount,
    estimateSize: () => (compactRows ? 102 : 49),
    getScrollElement: () => transactionsScrollElement,
    getItemKey: (index) => visibleTransactions[index]?.id ?? `loader-${index}`,
    overscan: 8,
    scrollMargin: transactionsListOffsetTop,
  });
  const virtualRows = rowVirtualizer.getVirtualItems();

  useEffect(() => {
    if (!isTransactionsWorking) {
      setShowTransactionsWorking(false);
      return undefined;
    }

    const timeoutId = window.setTimeout(() => {
      setShowTransactionsWorking(true);
    }, TRANSACTIONS_WORKING_INDICATOR_DELAY_MS);

    return () => window.clearTimeout(timeoutId);
  }, [isTransactionsWorking]);

  useEffect(() => {
    let cancelled = false;

    trpcClient.transactions.latestCategoryUndo
      .query()
      .then((undoOperation) => {
        if (!cancelled && undoOperation) setBulkCategoryUndo(undoOperation as BulkCategoryUndo);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, []);

  useLayoutEffect(() => {
    const appMain = document.querySelector('.app-main');
    setTransactionsScrollElement(appMain instanceof HTMLElement ? appMain : null);
  }, []);

  useLayoutEffect(() => {
    if (!transactionsScrollElement || !transactionsListRef.current) return undefined;

    const updateOffset = () => {
      if (!transactionsListRef.current) return;
      const listRect = transactionsListRef.current.getBoundingClientRect();
      const scrollRect = transactionsScrollElement.getBoundingClientRect();
      setTransactionsListOffsetTop(
        listRect.top - scrollRect.top + transactionsScrollElement.scrollTop,
      );
      // Rows observe their own size. Clearing that cache on every list height
      // change would replace the measured heights with desktop estimates.
      setCompactRows(listRect.width <= 738);
    };

    updateOffset();

    const resizeObserver = new ResizeObserver(updateOffset);
    resizeObserver.observe(transactionsScrollElement);
    resizeObserver.observe(transactionsListRef.current);
    const header = transactionsScrollElement.querySelector('.transactions-header');
    const filters = transactionsScrollElement.querySelector('.transactions-page__header');
    const status = transactionsScrollElement.querySelector('.automatic-categorization-status');
    for (const element of [header, filters, status]) if (element) resizeObserver.observe(element);
    window.addEventListener('resize', updateOffset);

    return () => {
      resizeObserver.disconnect();
      window.removeEventListener('resize', updateOffset);
    };
  }, [transactionsScrollElement, visibleTransactions.length]);

  useEffect(() => {
    const lastVirtualRow = virtualRows[virtualRows.length - 1];
    if (
      lastVirtualRow &&
      lastVirtualRow.index >= visibleTransactions.length - 1 &&
      hasNextPage &&
      !error &&
      !isFetchingNextPage
    ) {
      void fetchNextPage();
    }
  }, [
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    virtualRows,
    visibleTransactions.length,
  ]);

  const canEdit =
    !isTransactionsWorking &&
    !error &&
    totalCount > 0 &&
    !isApplyingBulkCategory &&
    !isRestoringBulkCategory;
  const isCreatingBulkCategory = bulkCategory === BULK_CATEGORY_NEW;
  const formatTransactionCount = (count: number) =>
    `${count.toLocaleString()} matching transaction${count === 1 ? '' : 's'}`;
  const activeSortBy = filters.sortBy || 'date_desc';
  const sortColumn =
    TRANSACTION_SORT_COLUMNS.find(
      (column) => activeSortBy === column.asc || activeSortBy === column.desc,
    ) || TRANSACTION_SORT_COLUMNS[4];
  const sortDirection = activeSortBy.endsWith('_asc') ? 'asc' : 'desc';

  const setColumnSort = (column: TransactionSortColumn) => {
    const nextSortBy =
      activeSortBy === column.asc
        ? column.desc
        : activeSortBy === column.desc
          ? column.asc
          : column.initial;
    handleFilterChange((previous) => ({
      ...previous,
      sortBy: nextSortBy === 'date_desc' ? undefined : nextSortBy,
    }));
  };

  const renderSortIcon = (column: TransactionSortColumn) => {
    if (sortColumn.key !== column.key) return null;
    return sortDirection === 'asc' ? <ArrowUp size={13} /> : <ArrowDown size={13} />;
  };

  const confirmLargeBulkChange = (count: number, categoryName: string) => {
    if (count <= 50) return true;
    return window.confirm(
      `This will set the category for ${formatTransactionCount(count)} to "${categoryName}".\n\nContinue?`,
    );
  };

  const closeBulk = () => {
    setBulkOpen(false);
    setBulkCategory('');
    setNewBulkCategoryName('');
    setBulkError('');
  };

  const handleApplyBulkCategory = async (event: FormEvent) => {
    event.preventDefault();
    if (!canEdit || !bulkCategory) return;
    const name = isCreatingBulkCategory
      ? newBulkCategoryName.trim()
      : bulkCategory === BULK_CATEGORY_UNCATEGORIZED
        ? 'Uncategorized'
        : categories.find((c) => String(c.id) === bulkCategory)?.name;
    if (!name || !confirmLargeBulkChange(totalCount, name)) return;
    setIsApplyingBulkCategory(true);
    setBulkError('');
    try {
      let categoryId = bulkCategory === BULK_CATEGORY_UNCATEGORIZED ? null : Number(bulkCategory);
      if (isCreatingBulkCategory) {
        const existing = categories.find((c) => c.name.toLowerCase() === name.toLowerCase());
        categoryId = Number(
          existing?.id ??
            (await addCategory({
              name,
              type: inferBulkCategoryType(),
              color: 'var(--cat-uncategorized)',
              icon: 'tag',
            })),
        );
      }
      const result = await categorizeMatchingTransactions(categoryId);
      setBulkCategoryUndo(result.undoOperation ?? null);
      setUndoError('');
      closeBulk();
    } catch {
      setBulkError('Couldn’t apply the category. Check your selection and try again.');
    } finally {
      setIsApplyingBulkCategory(false);
    }
  };

  const handleUndoBulkCategory = async () => {
    if (!bulkCategoryUndo?.id) return;

    setUndoError('');
    setIsRestoringBulkCategory(true);
    try {
      await trpcClient.transactions.restoreCategories.mutate({
        undoOperationId: bulkCategoryUndo.id,
      });
      setBulkCategoryUndo(null);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: trpc.transactions.categorizationCoverage.queryKey(),
        }),
        queryClient.invalidateQueries({ queryKey: trpc.transactions.list.queryKey() }),
        queryClient.invalidateQueries({ queryKey: ['app', 'transactions', 'infinite'] }),
      ]);
    } catch {
      setUndoError('Couldn’t undo this change. Refresh the list and check the categories.');
    } finally {
      setIsRestoringBulkCategory(false);
    }
  };

  const inferBulkCategoryType = () => {
    const normalizedName = newBulkCategoryName.trim().toLowerCase();
    if (normalizedName === 'investment' || normalizedName === 'investments') return 'investment';
    if (filters.flowType === 'income') return 'income';
    if (filters.flowType === 'investment') return 'investment';
    if (filters.flowType === 'internal_transfer') return 'internal_transfer';
    if (filters.flowType === 'transfer' || filters.flowType === 'card_payment') return 'transfer';
    return 'expense';
  };

  const handleFilterChange = useCallback((nextFilters: SetStateAction<TransactionFilterState>) => {
    setFilters(nextFilters);
    document.querySelector('.app-main')?.scrollTo(0, 0);
  }, []);

  const totals: TransactionTotals = serverTotals ?? {
    income: 0,
    expenses: 0,
    internalMovement: 0,
    investments: 0,
    net: 0,
  };

  return (
    <div className="page transactions-page">
      <Modal
        isOpen={bulkOpen}
        title="Categorize matching transactions"
        onClose={() => {
          if (!isApplyingBulkCategory) closeBulk();
        }}
      >
        <form className="transaction-bulk-form" onSubmit={handleApplyBulkCategory}>
          <p>
            This changes <strong>{formatTransactionCount(totalCount)}</strong>, including any rows
            outside the current view.
          </p>
          <GroupedCategorySelect
            id="bulkTransactionCategory"
            className="filter-input"
            aria-label="Bulk category"
            disabled={!canEdit}
            value={bulkCategory}
            categories={categories.filter((category) => !isUncategorized(category))}
            leadingOptions={[
              { value: '', label: 'Choose a category', disabled: true },
              { value: BULK_CATEGORY_UNCATEGORIZED, label: 'Uncategorized' },
            ]}
            trailingOptions={[{ value: BULK_CATEGORY_NEW, label: '+ Add custom category' }]}
            onChange={setBulkCategory}
          />
          {isCreatingBulkCategory && (
            <input
              className="input"
              value={newBulkCategoryName}
              onChange={(e) => setNewBulkCategoryName(e.target.value)}
              aria-label="New category name"
              placeholder="New category name"
              disabled={!canEdit}
              autoFocus
            />
          )}
          {bulkError && <p role="alert">{bulkError}</p>}
          <div>
            <button
              className="btn btn--ghost"
              type="button"
              disabled={isApplyingBulkCategory}
              onClick={closeBulk}
            >
              Cancel
            </button>
            <button
              className="btn btn--primary"
              disabled={
                !canEdit || !bulkCategory || (isCreatingBulkCategory && !newBulkCategoryName.trim())
              }
            >
              {isApplyingBulkCategory ? 'Applying…' : 'Apply to ' + totalCount.toLocaleString()}
            </button>
          </div>
        </form>
      </Modal>
      {inspectedId && (
        <TransactionDetails
          ledgerTransactionId={inspectedId}
          onClose={() => setInspectedId(null)}
        />
      )}
      <div className="page__header transactions-page__header stagger-in">
        <div>
          <h1 className="page__title">Transactions</h1>
        </div>
        <TransactionFilters filters={filters} setFilters={handleFilterChange} />
        {showTransactionsWorking && (
          <div className="transactions-working" role="status" aria-live="polite">
            <span className="transactions-working__spinner" aria-hidden="true" />
            <span>Updating transactions...</span>
          </div>
        )}
      </div>

      <DataCompleteness
        accountIds={filters.accountIds}
        startDate={filters.startDate}
        endDate={filters.endDate}
      />
      <div className="stagger-in">
        <div className="transactions-container" aria-busy={isTransactionsWorking}>
          <div className="transactions-header">
            <div className="transactions-header__top">
              <div className="transactions-heading">
                <div className="transactions-meta" aria-live="polite">
                  {isLoading || error ? (
                    <span>{error ? 'Transactions unavailable' : 'Loading…'}</span>
                  ) : (
                    <>
                      <span>{formatTransactionCount(totalCount)}</span>
                      <span>
                        Income <strong>{formatCurrency(totals.income)}</strong>
                      </span>
                      <span>
                        Spending <strong>{formatCurrency(totals.expenses)}</strong>
                      </span>
                      <span>
                        Net <strong>{formatCurrency(totals.net, true)}</strong>
                      </span>
                    </>
                  )}
                </div>
              </div>
              <div className="transactions-header-actions">
                {bulkCategoryUndo && (
                  <div className="transactions-bulk-undo" role="status" aria-live="polite">
                    <span>
                      Categorized {bulkCategoryUndo.count.toLocaleString()}{' '}
                      {bulkCategoryUndo.count === 1 ? 'transaction' : 'transactions'} as{' '}
                      {bulkCategoryUndo.categoryName}.
                    </span>
                    <button
                      className="btn btn--ghost btn--sm"
                      type="button"
                      disabled={isRestoringBulkCategory}
                      onClick={handleUndoBulkCategory}
                    >
                      {isRestoringBulkCategory ? 'Undoing...' : 'Undo'}
                    </button>
                    <button
                      className="transaction-feedback-dismiss"
                      type="button"
                      aria-label="Dismiss categorization update"
                      disabled={isRestoringBulkCategory}
                      onClick={() => {
                        setBulkCategoryUndo(null);
                        setUndoError('');
                      }}
                    >
                      <X size={14} />
                    </button>
                  </div>
                )}
                <button
                  className="btn btn--secondary btn--sm"
                  type="button"
                  disabled={!canEdit}
                  onClick={() => setBulkOpen(true)}
                >
                  <Tags size={14} />
                  Categorize all…
                </button>
                <button
                  className="btn btn--secondary btn--sm"
                  type="button"
                  onClick={() => navigate('/categories?view=review&filter=uncategorized')}
                  title="Review all uncategorized merchants"
                >
                  Review categories
                </button>
              </div>
            </div>
            {undoError && <p role="alert">{undoError}</p>}
          </div>

          <div className="transactions-table-header" role="row">
            {TRANSACTION_SORT_COLUMNS.map((column) => (
              <button
                key={column.key}
                className={`transactions-table-header__cell transactions-table-header__cell--${column.key} ${sortColumn.key === column.key ? 'is-active' : ''}`}
                type="button"
                aria-pressed={sortColumn.key === column.key}
                aria-label={`Sort by ${column.label}${sortColumn.key === column.key ? ` ${sortDirection === 'asc' ? 'ascending' : 'descending'}` : ''}`}
                onClick={() => setColumnSort(column)}
              >
                <span>{column.label}</span>
                {renderSortIcon(column)}
              </button>
            ))}
          </div>

          <div
            ref={transactionsListRef}
            className="transactions-list transactions-list--virtual"
            style={{
              height: !error && virtualRowCount ? `${rowVirtualizer.getTotalSize()}px` : undefined,
            }}
          >
            {error ? (
              <div className="transactions-empty-state" role="alert">
                Couldn’t load transactions.
                <button className="btn btn--secondary" onClick={() => void refetch()}>
                  Try again
                </button>
              </div>
            ) : isLoading ? (
              <div role="status" className="transactions-empty-state">
                Loading transactions…
              </div>
            ) : visibleTransactions.length > 0 ? (
              <>
                {virtualRows.map((virtualRow) => {
                  const tx = visibleTransactions[virtualRow.index];
                  const isLoaderRow = !tx;

                  return (
                    <div
                      key={virtualRow.key}
                      ref={rowVirtualizer.measureElement}
                      className="transactions-virtual-row"
                      data-index={virtualRow.index}
                      style={{
                        transform: `translateY(${virtualRow.start - rowVirtualizer.options.scrollMargin}px)`,
                      }}
                    >
                      {isLoaderRow ? (
                        <div className="transactions-load-more" aria-live="polite">
                          {isFetchingNextPage
                            ? 'Loading more transactions...'
                            : hasNextPage
                              ? 'Loading more transactions...'
                              : 'All matching transactions loaded'}
                        </div>
                      ) : (
                        <TransactionRow
                          onInspect={setInspectedId}
                          transaction={tx}
                          onUpdate={updateTransaction}
                          categories={categories}
                          addCategory={addCategory}
                        />
                      )}
                    </div>
                  );
                })}
              </>
            ) : (
              <div className="transactions-empty-state">
                <strong>No transactions found</strong>
                {Object.values(filters).some(Boolean) ? (
                  <button className="btn btn--secondary" onClick={() => handleFilterChange({})}>
                    Clear filters
                  </button>
                ) : (
                  <Link to="/import">Import a statement to get started</Link>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
