import {
  endOfDay,
  endOfMonth,
  endOfQuarter,
  endOfWeek,
  endOfYear,
  format,
  parseISO,
  startOfDay,
  startOfMonth,
  startOfQuarter,
  startOfWeek,
  startOfYear,
} from 'date-fns';
import { addActivity, emptyFlow, statementAdjustments, summarizeFlow } from './analyticsSavings';
import { listAccounts } from './accounts.ts';
import { listCategories } from './categories.ts';
import { listTransactions, reportTransactions } from './transactions.ts';
import { resolveAutoGrouping } from './analyticsGrouping.ts';
import { buildSpendingTree } from './spendingExplorer.ts';
import {
  buildAccountMap,
  buildCategoryMap,
  getTransactionFlow,
  isExpense,
} from './transactionSemantics.ts';
import type { ListTransactionsOptions, TransactionListItem } from './types';

export type AnalyticsGroupMode = 'Auto' | 'Daily' | 'Weekly' | 'Monthly' | 'Quarterly' | 'Yearly';
export type CategoryFilterMode = 'include' | 'exclude';

export interface AnalyticsReportInput {
  accountIds?: number[];
  startDate?: string | null;
  endDate?: string | null;
  accountId?: string | number | null;
  categoryFilterIds?: Array<string | number>;
  categoryFilterMode?: CategoryFilterMode | null;
  groupMode?: AnalyticsGroupMode | null;
}

/** Display-only drilldown rows. Full evidence is loaded by transaction details. */
export interface AnalyticsTransaction {
  id: number;
  ledgerTransactionId: string | null;
  accountId: number | null;
  categoryId: number | null;
  date: string;
  amount: number;
  label: string;
  notes: string | null;
}

export function analyticsTransaction(transaction: TransactionListItem): AnalyticsTransaction {
  return {
    id: transaction.id,
    ledgerTransactionId: transaction.ledgerTransactionId,
    accountId: transaction.account?.id ?? null,
    categoryId: transaction.category?.id ?? null,
    date: transaction.date,
    amount: transaction.amount,
    label: merchantName(transaction),
    notes: transaction.notes,
  };
}

function resolveGrouping(transactions: TransactionListItem[], groupMode: AnalyticsGroupMode) {
  if (groupMode === 'Daily') return { labelFormat: 'MMM d', keyFormat: 'yyyy-MM-dd' };
  if (groupMode === 'Weekly') return { labelFormat: 'week', keyFormat: 'week' };
  if (groupMode === 'Monthly') return { labelFormat: 'MMM yyyy', keyFormat: 'yyyy-MM' };
  if (groupMode === 'Quarterly') return { labelFormat: 'QQQ yyyy', keyFormat: 'yyyy-QQQ' };
  if (groupMode === 'Yearly') return { labelFormat: 'yyyy', keyFormat: 'yyyy' };

  // The ledger query is date-descending, and filtering preserves its order.
  if (!transactions.length) return resolveAutoGrouping(0);
  const newest = new Date(transactions[0].date).getTime();
  const oldest = new Date(transactions[transactions.length - 1].date).getTime();
  return resolveAutoGrouping((newest - oldest) / 86400000);
}

function periodFor(date: string, keyFormat: string, labelFormat: string) {
  const dateObj = parseISO(date);
  const weekStart = startOfWeek(dateObj);
  const key = keyFormat === 'week' ? format(weekStart, 'yyyy-MM-dd') : format(dateObj, keyFormat);
  const label =
    keyFormat === 'week' ? `Week of ${format(weekStart, 'MMM d')}` : format(dateObj, labelFormat);
  const periodStart =
    keyFormat === 'yyyy'
      ? startOfYear(dateObj)
      : keyFormat === 'yyyy-QQQ'
        ? startOfQuarter(dateObj)
        : keyFormat === 'yyyy-MM'
          ? startOfMonth(dateObj)
          : keyFormat === 'week'
            ? weekStart
            : startOfDay(dateObj);
  const periodEnd =
    keyFormat === 'yyyy'
      ? endOfYear(dateObj)
      : keyFormat === 'yyyy-QQQ'
        ? endOfQuarter(dateObj)
        : keyFormat === 'yyyy-MM'
          ? endOfMonth(dateObj)
          : keyFormat === 'week'
            ? endOfWeek(dateObj)
            : endOfDay(dateObj);

  return {
    key,
    label,
    startDate: format(periodStart, 'yyyy-MM-dd'),
    endDate: format(periodEnd, 'yyyy-MM-dd'),
  };
}

function categoryKey(transaction: TransactionListItem) {
  return transaction.category?.id ? String(transaction.category.id) : 'uncategorized';
}

function categoryName(transaction: TransactionListItem) {
  return transaction.category?.name ?? 'Uncategorized';
}

function categoryColor(transaction: TransactionListItem) {
  return transaction.category?.color ?? '#94a3b8';
}

function merchantName(transaction: TransactionListItem) {
  return transaction.merchant || transaction.description || 'Unknown';
}

function normalizeMerchant(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim() || 'unknown'
  );
}

function applyCategoryFilter(transactions: TransactionListItem[], input: AnalyticsReportInput) {
  const selected = new Set((input.categoryFilterIds ?? []).map(String));
  if (selected.size === 0) return transactions;
  const mode = input.categoryFilterMode ?? 'include';
  return transactions.filter((transaction) => {
    const isSelected = selected.has(categoryKey(transaction));
    return mode === 'include' ? isSelected : !isSelected;
  });
}

function analyticsContext(input: AnalyticsReportInput) {
  const query: ListTransactionsOptions = {
    startDate: input.startDate,
    endDate: input.endDate,
    accountId: input.accountId,
    accountIds: input.accountIds,
  };

  const categoryScopedTransactions = applyCategoryFilter(reportTransactions(query), input);
  const accountMap = buildAccountMap(listAccounts({ includeArchived: true }).accounts);
  const categories = listCategories().categories;
  const categoryMap = buildCategoryMap(categories);
  return { categoryScopedTransactions, accountMap, categories, categoryMap };
}

/** Lazy explorer detail: the backend resolves membership, search, ordering and totals.
 * A removed node is empty, never a fallback to all transactions.
 */
export function getSpendingExplorerTransactions(input: {
  scope?: AnalyticsReportInput;
  nodeId: string;
  search?: string;
  sortBy?: 'date_desc' | 'date_asc' | 'absolute_desc' | 'absolute_asc';
  offset?: number;
}) {
  const scope = input.scope ?? {};
  const { categoryScopedTransactions, accountMap, categories, categoryMap } =
    analyticsContext(scope);
  const expenses = categoryScopedTransactions.filter((transaction) =>
    isExpense(transaction, accountMap, categoryMap),
  );
  // Legacy display IDs can overlap newer read-model row IDs. Use private indexes
  // only to resolve the tree, then query by stable ledger identity, never display ID.
  const root = buildSpendingTree(
    expenses.map((transaction, index) => ({ ...transaction, id: index + 1 })),
    categories,
  );
  const pending = [root];
  let ledgerTransactionIds: string[] = [];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.id === input.nodeId) {
      ledgerTransactionIds = node.transactionIds
        .map((index) => expenses[index - 1]!.ledgerTransactionId)
        .filter((id): id is string => Boolean(id));
      break;
    }
    pending.push(...node.children);
  }
  return listTransactions({
    accountId: scope.accountId,
    accountIds: scope.accountIds,
    startDate: scope.startDate,
    endDate: scope.endDate,
    ledgerTransactionIds,
    search: input.search,
    sortBy: input.sortBy ?? 'date_desc',
    limit: 50,
    offset: input.offset,
  });
}

export async function getAnalyticsReport(
  input: AnalyticsReportInput = {},
  includeTransactions = true,
) {
  const { categoryScopedTransactions, accountMap, categories, categoryMap } =
    analyticsContext(input);
  const analysisTransactionIds: number[] = [];
  const expenses: TransactionListItem[] = [];
  const adjustments = statementAdjustments(input, Object.values(accountMap));

  const summary = {
    internalMovement: 0,
    investments: 0,
    transactionCount: categoryScopedTransactions.length,
  };

  const { labelFormat, keyFormat } = resolveGrouping(
    categoryScopedTransactions,
    input.groupMode ?? 'Auto',
  );

  type Period = ReturnType<typeof periodFor> & {
    flow: ReturnType<typeof emptyFlow>;
    categoryAmounts: Record<string, number>;
    transactionIds: number[];
  };
  const cashFlowByPeriod = new Map<string, Period>();
  const periods = new Map<string, Period>();
  function periodForDate(date: string): Period {
    const cacheKey =
      date.length === 10 && (keyFormat === 'yyyy' || keyFormat === 'yyyy-MM')
        ? date.slice(0, keyFormat.length)
        : date;
    const known = periods.get(cacheKey);
    if (known) return known;
    const period = periodFor(date, keyFormat, labelFormat);
    const row = cashFlowByPeriod.get(period.key) ?? {
      ...period,
      flow: emptyFlow(),
      categoryAmounts: {},
      transactionIds: [],
    };
    periods.set(cacheKey, row);
    cashFlowByPeriod.set(period.key, row);
    return row;
  }
  for (const { date, cents } of adjustments) {
    periodForDate(date).flow.adjustment += cents;
  }
  const spendingByCategory = new Map<
    string,
    {
      id: string;
      name: string;
      amount: number;
      color: string;
      transactionIds: number[];
    }
  >();
  const merchants = new Map<
    string,
    {
      normalized: string;
      name: string;
      amount: number;
      count: number;
      transactionIds: number[];
    }
  >();
  const incomeStreams = new Map<
    string,
    {
      normalized: string;
      name: string;
      amount: number;
      count: number;
      transactionIds: number[];
    }
  >();
  const investmentsByPeriod = new Map<
    string,
    {
      key: string;
      label: string;
      amount: number;
      transactionIds: number[];
    }
  >();
  const incomeByCategory = new Map<
    string,
    { id: string; name: string; amount: number; transactionIds: number[] }
  >();

  let processed = 0;
  for (const transaction of categoryScopedTransactions) {
    // All ledger reads are complete. Give the desktop event loop time to process
    // navigation and other requests while aggregating a large snapshot.
    if (++processed % 512 === 0) await Bun.sleep(0);

    const flow = getTransactionFlow(transaction, accountMap, categoryMap);
    if (flow === 'investment') summary.investments += Math.abs(transaction.amount);
    else if (flow === 'transfer' || flow === 'card_payment' || flow === 'internal_transfer') {
      summary.internalMovement += Math.abs(transaction.amount);
    }
    if (
      includeTransactions &&
      flow !== 'transfer' &&
      flow !== 'card_payment' &&
      flow !== 'internal_transfer' &&
      flow !== 'investment'
    )
      analysisTransactionIds.push(transaction.id);
    const period = periodForDate(transaction.date);
    addActivity(period.flow, transaction, flow);
    period.transactionIds.push(transaction.id);
    if (flow === 'expense') {
      expenses.push(transaction);
      const name = categoryName(transaction);
      period.categoryAmounts[name] =
        (period.categoryAmounts[name] ?? 0) + Math.abs(transaction.amount);
      const key = categoryKey(transaction);
      const categoryRow = spendingByCategory.get(key) ?? {
        id: key,
        name: categoryName(transaction),
        amount: 0,
        color: categoryColor(transaction),
        transactionIds: [],
      };
      categoryRow.amount += Math.abs(transaction.amount);
      categoryRow.transactionIds.push(transaction.id);
      spendingByCategory.set(key, categoryRow);

      const normalized = normalizeMerchant(merchantName(transaction));
      const merchantRow = merchants.get(normalized) ?? {
        normalized,
        name: merchantName(transaction),
        amount: 0,
        count: 0,
        transactionIds: [],
      };
      merchantRow.amount += Math.abs(transaction.amount);
      merchantRow.count += 1;
      merchantRow.transactionIds.push(transaction.id);
      merchants.set(normalized, merchantRow);
    }

    if (flow === 'income') {
      const categoryId = categoryKey(transaction);
      const categoryIncome = incomeByCategory.get(categoryId) ?? {
        id: categoryId,
        name: categoryName(transaction),
        amount: 0,
        transactionIds: [],
      };
      categoryIncome.amount += transaction.amount;
      categoryIncome.transactionIds.push(transaction.id);
      incomeByCategory.set(categoryId, categoryIncome);
      const normalized = normalizeMerchant(merchantName(transaction));
      const incomeRow = incomeStreams.get(normalized) ?? {
        normalized,
        name: merchantName(transaction),
        amount: 0,
        count: 0,
        transactionIds: [],
      };
      incomeRow.amount += Math.abs(transaction.amount);
      incomeRow.count += 1;
      incomeRow.transactionIds.push(transaction.id);
      incomeStreams.set(normalized, incomeRow);
    }

    if (flow === 'investment') {
      const investmentRow = investmentsByPeriod.get(period.key) ?? {
        key: period.key,
        label: period.label,
        amount: 0,
        transactionIds: [],
      };
      investmentRow.amount += Math.abs(transaction.amount);
      investmentRow.transactionIds.push(transaction.id);
      investmentsByPeriod.set(period.key, investmentRow);
    }
  }

  const totals = emptyFlow();
  for (const { flow } of cashFlowByPeriod.values()) {
    for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += flow[key];
  }
  return {
    input,
    summary: { ...summary, ...summarizeFlow(totals) },
    cashFlow: [...cashFlowByPeriod.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map(({ flow, ...period }) => ({ ...period, ...summarizeFlow(flow) })),
    spendingByCategory: [...spendingByCategory.values()].sort((a, b) => b.amount - a.amount),
    spendingExplorer: buildSpendingTree(expenses, categories),
    topMerchants: [...merchants.values()].sort((a, b) => b.amount - a.amount).slice(0, 10),
    incomeStreams: [...incomeStreams.values()].sort((a, b) => b.amount - a.amount),
    incomeByCategory: [...incomeByCategory.values()].sort((a, b) => b.amount - a.amount),
    investments: [...investmentsByPeriod.values()].sort((a, b) => a.key.localeCompare(b.key)),
    transactions: includeTransactions ? categoryScopedTransactions.map(analyticsTransaction) : [],
    // Preserve backend flow decisions without sending the same rows a second time.
    analysisTransactionIds,
  };
}
